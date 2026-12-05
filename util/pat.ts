/**
 * 个人访问令牌（PAT）—— 给 MCP 客户端、脚本、CI 用的长期凭证（2026-12-05）。
 *
 * 为什么不是复用登录 JWT：
 *  - JWT 30 天固定，泄露了只能等它过期；PAT 可以单独命名、单独吊销、单独限期；
 *  - MCP 客户端会把凭证写进配置文件（Windows 上是明文 JSON），一旦泄露，
 *    能吊销一个令牌比「把整个账号踢下线」精确得多；
 *  - 令牌里带 scope（read / write），可以给只读的 AI 客户端发只读令牌。
 *
 * 存储：只存 sha256 摘要与前缀，**明文只在创建时返回一次**。
 * 校验：按摘要查（有唯一索引），再判吊销/过期/账号状态。
 */
import crypto from "crypto";
import { ObjectId } from "mongodb";
import { log } from "./log";

export const API_TOKENS = "api_tokens";

export type PatScope = "read" | "write";
export const PAT_SCOPES: PatScope[] = ["read", "write"];

export interface PatDoc {
  _id: any;
  userId: string;
  name: string;
  /** 展示用前缀，例如 mi_3f9a2c1b */
  prefix: string;
  hash: string;
  scopes: PatScope[];
  createdAt: Date;
  lastUsedAt: Date | null;
  lastUsedIp: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

const PREFIX = "mi_";
const RANDOM_BYTES = 24;

let indexed = false;

export async function ensurePatIndexes(db: any) {
  if (indexed) return;
  indexed = true;
  try {
    await db.collection(API_TOKENS).createIndex({ hash: 1 }, { unique: true });
    await db.collection(API_TOKENS).createIndex({ userId: 1, createdAt: -1 });
  } catch (e) {
    indexed = false;
    log(`创建访问令牌索引失败：${e}`, "warn", "auth");
  }
}

export function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(String(raw)).digest("hex");
}

/** 生成一个新令牌：返回明文（只此一次）与可直接入库的文档 */
export function mintToken(input: {
  userId: string;
  name: string;
  scopes: PatScope[];
  expiresAt?: Date | null;
}): { token: string; doc: PatDoc } {
  const raw = PREFIX + crypto.randomBytes(RANDOM_BYTES).toString("base64url");
  const doc: PatDoc = {
    _id: new ObjectId(),
    userId: String(input.userId),
    name: input.name,
    prefix: raw.slice(0, 11),
    hash: hashToken(raw),
    scopes: input.scopes.length ? input.scopes : ["read"],
    createdAt: new Date(),
    lastUsedAt: null,
    lastUsedIp: null,
    expiresAt: input.expiresAt ?? null,
    revokedAt: null,
  };
  return { token: raw, doc };
}

/** 从 Authorization 头里取 Bearer 令牌 */
export function bearerOf(req: any): string {
  const raw = String(req?.headers?.authorization || "");
  const m = raw.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

export interface PatAuth {
  ok: boolean;
  reason?: string;
  doc?: PatDoc;
  userId?: string;
  scopes?: PatScope[];
}

/**
 * 校验一枚 PAT。
 * 失败原因故意分得细（内部用），对外统一回「令牌无效」——
 * 但 MCP 的 initialize 需要区分「过期」与「无效」，否则用户不知道该换哪一步。
 */
export async function verifyPat(db: any, raw: string, ip?: string): Promise<PatAuth> {
  const token = String(raw || "").trim();
  if (!token.startsWith(PREFIX) || token.length < 20) return { ok: false, reason: "格式不对" };
  await ensurePatIndexes(db);
  const hash = hashToken(token);
  const doc = await db.collection(API_TOKENS).findOne({ hash });
  if (!doc) return { ok: false, reason: "不存在" };
  if (doc.revokedAt) return { ok: false, reason: "已吊销" };
  if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now()) {
    return { ok: false, reason: "已过期" };
  }
  // 记录最后一次使用：出事时能回答「这枚令牌最后一次是从哪用的」
  db.collection(API_TOKENS)
    .updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date(), lastUsedIp: ip || null } })
    .catch(() => null);
  return {
    ok: true,
    doc,
    userId: String(doc.userId),
    scopes: Array.isArray(doc.scopes) ? (doc.scopes as PatScope[]) : ["read"],
  };
}

export function hasScope(scopes: PatScope[] | undefined, need: PatScope): boolean {
  const list = scopes || [];
  if (list.includes("write")) return true; // write 隐含 read
  return list.includes(need);
}

/** 列表投影：绝不返回 hash */
export function shapePat(d: any) {
  return {
    _id: String(d._id),
    name: d.name,
    prefix: d.prefix,
    scopes: d.scopes || [],
    createdAt: d.createdAt || null,
    lastUsedAt: d.lastUsedAt || null,
    lastUsedIp: d.lastUsedIp || null,
    expiresAt: d.expiresAt || null,
    revokedAt: d.revokedAt || null,
    revoked: !!d.revokedAt,
    expired: !!d.expiresAt && new Date(d.expiresAt).getTime() <= Date.now(),
  };
}
