/**
 * 看板素材（壁纸）对象存储：MinIO / S3 兼容。
 *
 * - board_assets 只存元数据（sha256 → 对象 key 由 sha256 + ext 决定，天然去重）；
 * - 对象 key = `${prefix}board/assets/<sha256>.<ext>`（prefix 来自 config.minio.prefix）；
 * - 读取：GET /v1/board/assets/:id → 302 预签名 URL（1 小时有效）+ ETag/Cache-Control；
 * - 未配置凭证时抛 BoardStorageNotConfiguredError（路由层转 503 object_storage_not_configured）。
 *
 * （2026-12-19 00:30）新建：P1.2 素材库。
 */

import { createHash } from "node:crypto";
import { Client } from "minio";
import { config } from "../config";
import { log } from "./log";

export const BOARD_ASSET_MAX_BYTES = 8 * 1024 * 1024;
export const BOARD_ASSET_TYPES: Record<string, { ext: string; magic?: (b: Buffer) => boolean }> = {
  "image/png": { ext: "png", magic: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  "image/jpeg": { ext: "jpg", magic: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/webp": {
    ext: "webp",
    magic: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP",
  },
  "image/gif": { ext: "gif", magic: (b) => b.length > 6 && (b.toString("ascii", 0, 6) === "GIF87a" || b.toString("ascii", 0, 6) === "GIF89a") },
};

export class BoardStorageNotConfiguredError extends Error {
  constructor() {
    super("object_storage_not_configured");
  }
}

export class BoardAssetError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

type MinioCfg = NonNullable<NonNullable<typeof config>["minio"]>;

export function boardStorageConfig(): (MinioCfg & { prefix: string }) | null {
  const m: any = (config as any).minio;
  if (!m || !m.endpoint || !m.accessKey || !m.secretKey || !m.bucket) return null;
  //（2026-12-19 02:05）原写法把 "file/x/" 变成 "file/x//"（双斜杠），MinIO 报 Object name contains unsupported characters
  const raw = String(m.prefix || "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
  return { ...m, prefix: raw ? raw + "/" : "" } as any;
}

let cachedClient: { key: string; client: Client } | null = null;

export function boardStorageClient(): Client {
  const m: any = boardStorageConfig();
  if (!m) throw new BoardStorageNotConfiguredError();
  const key = `${m.endpoint}|${m.bucket}|${m.region || ""}`;
  if (cachedClient && cachedClient.key === key) return cachedClient.client;
  let u: URL;
  try {
    u = new URL(m.endpoint);
  } catch {
    throw new BoardStorageNotConfiguredError();
  }
  const useSSL = u.protocol === "https:";
  const port = u.port ? Number(u.port) : useSSL ? 443 : 80;
  const client = new Client({
    endPoint: u.hostname,
    port,
    useSSL,
    accessKey: m.accessKey,
    secretKey: m.secretKey,
    region: m.region || "us-east-1",
    pathStyle: true,
  });
  cachedClient = { key, client };
  return client;
}

export function boardAssetObjectKey(sha256: string, ext: string): string {
  const m: any = boardStorageConfig();
  const prefix = m ? m.prefix : "";
  return `${prefix}board/assets/${sha256}.${ext}`;
}

export function boardAssetUrl(id: string): string {
  return `/api/v1/board/assets/${id}`;
}

export function boardAssetMimeId(mime: string): string | null {
  const t = BOARD_ASSET_TYPES[String(mime || "").toLowerCase().trim()];
  return t ? String(mime).toLowerCase().trim() : null;
}

/** 解码 dataURL/base64 → Buffer；超限或非法抛 BoardAssetError */
export function decodeBoardAssetBase64(dataBase64: any): { buffer: Buffer; mimeHint: string | null } {
  if (typeof dataBase64 !== "string" || !dataBase64) {
    throw new BoardAssetError("invalid_asset_data", 400, "缺少图片数据");
  }
  let s = dataBase64.trim();
  let mimeHint: string | null = null;
  const m = /^data:([a-zA-Z0-9.+/-]+);base64,/.exec(s);
  if (m) {
    mimeHint = m[1].toLowerCase();
    s = s.slice(m[0].length);
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(s)) {
    throw new BoardAssetError("invalid_asset_data", 400, "图片数据不是合法的 base64");
  }
  const buffer = Buffer.from(s, "base64");
  if (!buffer.length) throw new BoardAssetError("invalid_asset_data", 400, "图片数据为空");
  if (buffer.length > BOARD_ASSET_MAX_BYTES) {
    throw new BoardAssetError("asset_too_large", 413, `图片不能超过 ${Math.round(BOARD_ASSET_MAX_BYTES / 1024 / 1024)} MB`);
  }
  return { buffer, mimeHint };
}

/** 按魔数嗅探图片类型（不信任客户端 mime） */
export function detectBoardAssetMime(buffer: Buffer): string | null {
  for (const [mime, t] of Object.entries(BOARD_ASSET_TYPES)) {
    if (t.magic && t.magic(buffer)) return mime;
  }
  return null;
}

export function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * 上传一张图片（先按 sha256 去重）：返回素材元数据。
 */
export async function putBoardAsset(
  db: any,
  buffer: Buffer,
  mime: string,
  uploaderId: any,
): Promise<{ id: string; sha256: string; url: string; mime: string; size: number; ext: string; deduped: boolean }> {
  const mt = boardAssetMimeId(mime);
  if (!mt) throw new BoardAssetError("unsupported_media_type", 415, "只支持 PNG / JPEG / WebP / GIF 图片");
  if (!BOARD_ASSET_TYPES[mt].magic || !BOARD_ASSET_TYPES[mt].magic!(buffer)) {
    throw new BoardAssetError("unsupported_media_type", 415, "文件内容不是合法的图片（类型校验失败）");
  }
  const ext = BOARD_ASSET_TYPES[mt].ext;
  const sha256 = sha256Buffer(buffer);
  const id = sha256;
  const col = db.collection("board_assets");

  // 已存在同 sha256：直接复用（返回既有记录）
  const existing = await col.findOne({ sha256 });
  if (existing) {
    return { id: String(existing.sha256 || id), sha256, url: boardAssetUrl(id), mime: existing.mime || mt, size: existing.size || buffer.length, ext: existing.ext || ext, deduped: true };
  }

  const storage = boardStorageConfig();
  if (!storage) throw new BoardStorageNotConfiguredError();
  const client = boardStorageClient();
  const objectKey = boardAssetObjectKey(sha256, ext);
  await client.putObject(storage.bucket, objectKey, buffer, buffer.length, { "Content-Type": mt });

  const doc = {
    _id: id as any,
    sha256,
    ext,
    size: buffer.length,
    mime: mt,
    objectKey,
    storage: "minio",
    uploaderId: uploaderId || null,
    createdAt: new Date(),
  };
  try {
    await col.insertOne(doc);
  } catch (e: any) {
    // 并发上传同一张图：忽略唯一键冲突，返回既有记录
    if (e?.code !== 11000) throw e;
    const again = await col.findOne({ sha256 });
    if (again) {
      return { id: String(again.sha256 || id), sha256, url: boardAssetUrl(id), mime: again.mime || mt, size: again.size || buffer.length, ext: again.ext || ext, deduped: true };
    }
  }
  log(`[board/assets] 上传素材 ${id.slice(0, 12)}… ${mt} ${buffer.length}B → ${objectKey}`, "info", "board");
  return { id, sha256, url: boardAssetUrl(id), mime: mt, size: buffer.length, ext, deduped: false };
}

export function isBoardAssetId(id: any): boolean {
  return typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
}

export async function getBoardAsset(db: any, id: string): Promise<any | null> {
  if (!isBoardAssetId(id)) return null;
  return db.collection("board_assets").findOne({ $or: [{ _id: id }, { sha256: id }] });
}

/** 生成预签名读取 URL（默认 1 小时） */
export async function presignBoardAsset(doc: any, expiresSeconds = 3600): Promise<string> {
  const storage = boardStorageConfig();
  if (!storage) throw new BoardStorageNotConfiguredError();
  const client = boardStorageClient();
  return client.presignedGetObject(storage.bucket, doc.objectKey, expiresSeconds);
}

/** 资产被哪些配置层引用（bgValue 含 /board/assets/<id>） */
export async function findBoardAssetReferences(db: any, id: string): Promise<Array<{ scope: string; targetId: string }>> {
  const needle = `/board/assets/${id}`;
  const docs = await db.collection("board_configs").find({}).project({ scope: 1, targetId: 1, values: 1 }).toArray();
  const refs: Array<{ scope: string; targetId: string }> = [];
  for (const d of docs) {
    const bg = d?.values?.bgValue;
    if (typeof bg === "string" && bg.includes(needle)) refs.push({ scope: String(d.scope), targetId: String(d.targetId) });
  }
  return refs;
}

export async function deleteBoardAsset(db: any, id: string): Promise<void> {
  const doc = await getBoardAsset(db, id);
  if (!doc) return;
  await db.collection("board_assets").deleteOne({ _id: doc._id });
  try {
    const storage = boardStorageConfig();
    if (storage && doc.objectKey) {
      await boardStorageClient().removeObject(storage.bucket, doc.objectKey);
    }
  } catch (e) {
    log(`[board/assets] 删除对象失败 ${id.slice(0, 12)}…：${e}`, "warn", "board");
  }
}
