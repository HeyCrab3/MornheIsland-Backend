// （2026-12-19 17:42）看板扫码通知：看板本机生成通道 key（不要求绑定集控），
// 手机扫看板上的二维码打开 /bn?k=<key> → 填写并发送 → 看板轮询显示。
// 集合：
//   board_notify_channels  { key, name, className, classCode, bound, classId, createdAt, updatedAt, lastSeenAt, sentCount, pinHash? }
//   board_notifications    { key, title, body, urgent, pinned, duration, createdAt, byKind, byUserId, byUserName }
// （2026-12-19 20:10）发送认证改为：管理二级密码（电教委员在看板端设置，服务端只存 scrypt 哈希）
//   或「当前集控绑定的莫宁岛账号」（该班主人 / 被委托了该班的账号），不再要求老师注册登录。
import { FixedWindowLimiter } from "./board_identity";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { ObjectId } from "mongodb";
import { config } from "../config";
import { grantedClassIdsAny } from "./ci_grant";
import { readTokenVersion } from "./token_guard";

export const BOARD_NOTIFY_CHANNELS = "board_notify_channels";
export const BOARD_NOTIFY_ITEMS = "board_notifications";

/** 通道 key：看板本机 randomBytes(18) → base64url（24 字符）；只允许 URL 安全字符 */
export const NOTIFY_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** 通知保留 7 天（TTL 索引），之后自动清理 */
export const NOTIFY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** 看板 45 秒内轮询过即视为在线（用于发送页显示「看板在线」） */
export const NOTIFY_ONLINE_MS = 45 * 1000;

export const NOTIFY_TITLE_MAX = 60;
export const NOTIFY_BODY_MAX = 600;
export const NOTIFY_DEFAULT_DURATION = 10;
export const NOTIFY_MIN_DURATION = 3;
export const NOTIFY_MAX_DURATION = 120;

export function normalizeNotifyKey(raw: any): string | null {
  const s = String(raw ?? "").trim();
  return NOTIFY_KEY_RE.test(s) ? s : null;
}

export interface NotifyInput {
  title: string;
  body: string;
  urgent: boolean;
  pinned: boolean;
  duration: number;
}

export type NotifyValidation = { ok: true; value: NotifyInput } | { ok: false; msg: string };

/** 发送表单校验（标题必填；正文可空；时长 3–120 秒，默认 10；紧急 / 置顶布尔） */
export function validateNotifyInput(raw: any): NotifyValidation {
  const b = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const title = String(b.title ?? "").trim();
  const body = String(b.body ?? "").trim();
  if (!title) return { ok: false, msg: "请填写通知标题" };
  if (title.length > NOTIFY_TITLE_MAX) return { ok: false, msg: `标题不能超过 ${NOTIFY_TITLE_MAX} 个字` };
  if (body.length > NOTIFY_BODY_MAX) return { ok: false, msg: `正文不能超过 ${NOTIFY_BODY_MAX} 个字` };
  let duration = NOTIFY_DEFAULT_DURATION;
  if (b.duration !== undefined && b.duration !== null && b.duration !== "") {
    duration = Number(b.duration);
    if (!Number.isFinite(duration)) return { ok: false, msg: "显示时长需为数字" };
    duration = Math.round(duration);
    if (duration < NOTIFY_MIN_DURATION || duration > NOTIFY_MAX_DURATION) {
      return { ok: false, msg: `显示时长需在 ${NOTIFY_MIN_DURATION}–${NOTIFY_MAX_DURATION} 秒之间` };
    }
  }
  return {
    ok: true,
    value: {
      title,
      body,
      urgent: b.urgent === true,
      pinned: b.pinned === true,
      duration,
    },
  };
}

/** 发送限流：同一登录用户 12 次/分钟；同一看板通道 6 次/分钟 */
export const notifySendUserLimiter = new FixedWindowLimiter(60 * 1000);
export const notifySendChannelLimiter = new FixedWindowLimiter(60 * 1000);
/** 轮询限流：同一 key 90 次/分钟（正常 10s 一次 = 6 次/分钟） */
export const notifyPollLimiter = new FixedWindowLimiter(60 * 1000);
/** 通道注册（看板启动/绑定变化时上报）3 次/秒/key */
export const notifyChannelLimiter = new FixedWindowLimiter(1000);

// ───────────── 管理二级密码（扫码通知） ─────────────

/** 管理二级密码：4–12 位字母或数字（建议 6 位数字，方便老师手机输入） */
export const NOTIFY_PIN_MIN = 4;
export const NOTIFY_PIN_MAX = 12;
export const NOTIFY_PIN_RE = /^[A-Za-z0-9]{4,12}$/;

/** 同一通道 5 分钟内允许输错 10 次；超过后需等窗口过期（防在线穷举 4–6 位短密码） */
export const NOTIFY_PIN_FAIL_LIMIT = 10;
export const notifyPinFailLimiter = new FixedWindowLimiter(5 * 60 * 1000);

export function normalizeNotifyPin(raw: any): string | null {
  const s = String(raw ?? "").trim();
  return NOTIFY_PIN_RE.test(s) ? s : null;
}

/** scrypt 哈希：`scrypt$<saltHex>$<hashHex>`；库中永不存明文 */
export function hashNotifyPin(pin: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pin, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyNotifyPin(pin: string, stored: any): boolean {
  const s = String(stored || "");
  const parts = s.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[1], "hex");
    const want = Buffer.from(parts[2], "hex");
    if (!salt.length || want.length !== 32) return false;
    const got = crypto.scryptSync(pin, salt, 32, { N: 16384, r: 8, p: 1 });
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

export interface NotifyAccount {
  userId: string;
  userName: string;
}

/**
 * 公开端点上的「可选登录」：带 Authorization: Bearer <JWT> 时解析出账号（并校验令牌版本），
 * 没带 / 无效 / 被吊销一律返回 null。公开端点本身不强制登录。
 */
export async function readNotifyAccount(db: any, req: any): Promise<NotifyAccount | null> {
  const h = String(req.headers?.authorization || "");
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  try {
    const payload: any = jwt.verify(m[1].trim(), config.jwt.secret, { algorithms: ["HS256"] });
    const userId = String(payload?.userId || "");
    if (!userId) return null;
    // 与 tokenGuard 一致：tokenVersion 不一致 = 已被「下线所有设备」吊销
    const cur = await readTokenVersion(db, userId);
    const tv = Number(payload?.tv ?? 0) || 0;
    if (tv !== cur) return null;
    return { userId, userName: String(payload?.userName || "") };
  } catch {
    return null;
  }
}

/**
 * 账号能否代表这块看板发通知：看板已绑定集控，且该账号是 bind 班级的主人，
 * 或者被委托（grant）了该班。未绑定 / 独立使用的看板只能走管理二级密码。
 */
export async function canNotifyAsAccount(db: any, ch: any, acct: NotifyAccount | null): Promise<boolean> {
  if (!acct || ch?.bound !== true) return false;
  const cid = String(ch.classId || "");
  if (!/^[0-9a-fA-F]{24}$/.test(cid)) return false;
  let cls: any = null;
  try {
    cls = await db.collection("ci_classes").findOne({ _id: new ObjectId(cid) }, { projection: { userId: 1 } });
  } catch {
    return false;
  }
  if (!cls) return false;
  if (String(cls.userId) === acct.userId) return true;
  try {
    const granted = await grantedClassIdsAny(db, acct.userId);
    return granted.some((g: any) => String(g) === cid);
  } catch {
    return false;
  }
}
