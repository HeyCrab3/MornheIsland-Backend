/**
 * 看板桌面端设备身份工具：常量、令牌/配对码、MAC 规范化与哈希、在线判定、限流、索引。
 *
 * 设计见 docs/board-desktop/P0-architecture.md §6。要点：
 *  - boardDeviceId 公开（UUID v4，服务端生成）；deviceToken 32 字节 base64url，只存 sha256；
 *  - pairingCode 8 字符 XXXX-XXXX，只存 sha256（大写、去连字符后哈希）；
 *  - MAC 只用于「同一台物理机」的通知去重，不作身份/鉴权；服务端只存加盐哈希；
 *  - 在线 = !revoked && !disabled && lastSeen 在 35s 内（不落库 online 布尔）。
 *
 * （2026-12-18 22:45）新建：P1.1 后端身份基础。
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { log } from "./log";

export const BOARD_DEVICES = "board_devices";
export const BOARD_PAIRING_CODES = "board_pairing_codes";
export const BOARD_ASSETS = "board_assets";
export const BOARD_ACKS = "board_acks"; // P2 预留：通知/命令回执（P1 不使用）

export const BOARD_PROTOCOL_VERSION = 1;
export const BOARD_POLL_INTERVAL_SECONDS = 10;
export const BOARD_ONLINE_TIMEOUT_SECONDS = 35;
export const BOARD_MAX_MACS = 8;
export const BOARD_PAIRING_DEFAULT_TTL_SECONDS = 600;
export const BOARD_PAIRING_MIN_TTL_SECONDS = 60;
export const BOARD_PAIRING_MAX_TTL_SECONDS = 1800;

/** 与 CW2 相同的 32 字符字母表（去掉了易混淆的 0/O/1/I） */
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function generateBoardDeviceId(): string {
  return randomUUID();
}

/** 32 字节随机 base64url（设备令牌只在配对响应里出现一次） */
export function generateBoardDeviceToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashBoardDeviceToken(token: string): string {
  return sha256Hex(String(token ?? ""));
}

/** 8 字符配对码，格式 XXXX-XXXX；randomBytes 每字节 % 32 无偏（256/32 整除） */
export function generateBoardPairingCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i++) raw += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/** 规范化用户输入的配对码：只留字母数字、转大写，恰好 8 位否则 null */
export function normalizeBoardPairingCode(raw: any): string | null {
  const s = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.length !== 8) return null;
  return s;
}

/** 配对码入库哈希：大写、去连字符后 sha256 */
export function hashBoardPairingCode(normalizedNoDash: string): string {
  return sha256Hex(`mi-board-pair:${normalizedNoDash}`);
}

export function formatBoardPairingCode(normalizedNoDash: string): string {
  return `${normalizedNoDash.slice(0, 4)}-${normalizedNoDash.slice(4)}`;
}

/** 把任意常见写法（AA:BB:… / AA-BB-… / aabbccddeeff）规整为 AA:BB:CC:DD:EE:FF；非法/全零返回 null */
export function normalizeMac(raw: any): string | null {
  if (typeof raw !== "string") return null;
  const hex = raw.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  if (hex.length !== 12) return null;
  if (hex === "000000000000") return null;
  return hex.toUpperCase().match(/../g)!.join(":");
}

/** 规范化 + 去重 + 截断到 8 个（保持首次出现顺序） */
export function normalizeMacList(raw: any): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const mac = normalizeMac(item);
    if (!mac || seen.has(mac)) continue;
    seen.add(mac);
    out.push(mac);
    if (out.length >= BOARD_MAX_MACS) break;
  }
  return out;
}

/** 服务端只存哈希：sha256("mi-board-mac:" + 规范 MAC) */
export function hashMacList(macs: string[]): string[] {
  return macs.map((mac) => sha256Hex(`mi-board-mac:${mac}`));
}

/** 设备是否在线：!revoked && !disabled && lastSeen 在 35s 内 */
export function isBoardDeviceOnline(device: any, now = Date.now()): boolean {
  if (!device || device.revoked || device.disabled) return false;
  const t = device.lastSeen ? new Date(device.lastSeen).getTime() : NaN;
  if (!Number.isFinite(t)) return false;
  return now - t <= BOARD_ONLINE_TIMEOUT_SECONDS * 1000;
}

/** 从请求里取客户端 IP（与现有 request_log 同序：x-real-ip → x-forwarded-for → remoteAddress） */
export function boardClientIp(req: any): string {
  const h = req?.headers || {};
  const raw = h["x-real-ip"] || h["x-forwarded-for"] || req?.ip || req?.connection?.remoteAddress || req?.socket?.remoteAddress || "unknown";
  return String(raw).split(",")[0].trim();
}

/** 定长窗口计数器（进程内）；用于配对码失败限流、签发节流等 */
export class FixedWindowLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly windowMs: number) {}

  /** 是否已达上限（不再允许） */
  isLimited(key: string, limit: number, now = Date.now()): boolean {
    const e = this.hits.get(key);
    if (!e || e.resetAt <= now) return false;
    return e.count >= limit;
  }

  record(key: string, now = Date.now()): void {
    const e = this.hits.get(key);
    if (!e || e.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
    } else {
      e.count += 1;
    }
    if (this.hits.size > 5000) {
      for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    }
  }

  peek(key: string, now = Date.now()): number {
    const e = this.hits.get(key);
    if (!e || e.resetAt <= now) return 0;
    return e.count;
  }

  reset(): void {
    this.hits.clear();
  }
}

/** /v1/board/pair 失败计数：按 IP 10 次 / 10 分钟，全局 60 次 / 10 分钟 */
export const pairIpLimiter = new FixedWindowLimiter(10 * 60 * 1000);
export const pairGlobalLimiter = new FixedWindowLimiter(10 * 60 * 1000);

/** 签发配对码节流：同账号 3s 一次（内存级；正式约束还有 DB 里的未用码上限） */
export const pairIssueLimiter = new FixedWindowLimiter(3000);

/** 设备 sync/acks 的粗粒度上限：单设备 1s 内最多 4 次（正常 10s 一次） */
export const boardSyncLimiter = new FixedWindowLimiter(1000);

/** 确保 P1 新集合的索引存在（幂等；启动时调用） */
export async function ensureBoardIndexes(db: any): Promise<void> {
  const jobs: Array<Promise<any>> = [
    db.collection(BOARD_DEVICES).createIndex({ boardDeviceId: 1 }, { unique: true }),
    db.collection(BOARD_DEVICES).createIndex({ tokenHash: 1 }, { unique: true }),
    db.collection(BOARD_DEVICES).createIndex({ classId: 1, revoked: 1 }),
    db.collection(BOARD_DEVICES).createIndex({ userId: 1 }),
    db.collection(BOARD_DEVICES).createIndex({ installationId: 1 }),
    db.collection(BOARD_PAIRING_CODES).createIndex({ codeHash: 1 }, { unique: true }),
    // 过期码自动清理：expiresAt 之后 1 天由 TTL 索引删除（消费/审计前仍保留一段时间）
    db.collection(BOARD_PAIRING_CODES).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 86400 }),
    db.collection(BOARD_PAIRING_CODES).createIndex({ userId: 1, createdAt: -1 }),
    db.collection("board_configs").createIndex({ scope: 1, targetId: 1 }, { unique: true }),
    db.collection(BOARD_ASSETS).createIndex({ sha256: 1 }, { unique: true }),
    db.collection(BOARD_ASSETS).createIndex({ uploaderId: 1, createdAt: -1 }),
    // （2026-12-19 17:52）看板扫码通知：通道 key 唯一；通知按 key+_id 游标轮询；7 天后 TTL 清理
    db.collection("board_notify_channels").createIndex({ key: 1 }, { unique: true }),
    db.collection("board_notifications").createIndex({ key: 1, _id: 1 }),
    db.collection("board_notifications").createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 }),
  ];
  const results = await Promise.allSettled(jobs);
  for (const r of results) {
    if (r.status === "rejected") {
      log(`[board] 创建索引失败：${r.reason}`, "warn", "board");
    }
  }
}
