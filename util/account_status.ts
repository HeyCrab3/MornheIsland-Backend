/**
 * 账号状态：冻结（只读）与封禁（强制跳 /suspended）。
 *
 * 与前端 `middleware/auth.global.ts` 的约定（那边已经写好，不要改）：
 *   code 95000001 —— 账号被封禁，前端把用户强制送到 /suspended
 *   code 95000002 —— 账号被冻结，只读模式（写操作被拒）
 *
 * 几个刻意的设计决定：
 * 1. **封禁不吊销令牌**。吊销之后前端拿到的是 401，会清 token 跳 /login，
 *    用户只看到「请先登录」，反而不知道发生了什么；而我们要让他看到 /suspended。
 *    真正的拦截在下面的 guard 里，令牌留着也只能读到自己被封这一件事。
 * 2. 冻结只拦**写**（POST/PUT/PATCH/DELETE），读一律放行 —— 这正是「只读」的定义，
 *    也让用户能导出数据、能看公告。
 * 3. 状态带 15 秒内存缓存：guard 在每个请求上都跑，不能每次都查库；
 *    后台改状态时调 `forgetAccountState()` 立即失效，不用等缓存过期。
 * 4. `statusExpiresAt` 到期后视为 active（临时冻结/限期封禁），不需要定时任务。
 */
import { ObjectId } from "mongodb";
import { log } from "./log";

export const ACCOUNT_STATUSES = ["active", "frozen", "banned"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const CODE_BANNED = 95000001;
export const CODE_FROZEN = 95000002;

export const STATUS_LABELS: Record<AccountStatus, string> = {
  active: "正常",
  frozen: "冻结（只读）",
  banned: "封禁",
};

export interface AccountState {
  status: AccountStatus;
  reason: string;
  at: Date | null;
  expiresAt: Date | null;
}

const ACTIVE: AccountState = { status: "active", reason: "", at: null, expiresAt: null };

const CACHE_MS = 15 * 1000;
const cache = new Map<string, { readAt: number; state: AccountState }>();

/** 把任意输入收敛成合法状态；不认识的一律当正常，避免脏数据把人锁在门外 */
export function normalizeStatus(v: any): AccountStatus {
  const s = String(v ?? "").trim().toLowerCase();
  return (ACCOUNT_STATUSES as readonly string[]).includes(s) ? (s as AccountStatus) : "active";
}

/** 后台改完状态后调用，让缓存立即失效 */
export function forgetAccountState(userId: string) {
  cache.delete(String(userId));
}

/** 读账号状态（带缓存）。查不到用户时返回 active，让上层自己处理「用户不存在」 */
export async function readAccountState(db: any, userId: string): Promise<AccountState> {
  const key = String(userId);
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && now - hit.readAt < CACHE_MS) return hit.state;

  let state: AccountState = { ...ACTIVE };
  try {
    const doc = await db
      .collection("user")
      .findOne({ _id: toObjectId(key) }, { projection: { status: 1, statusReason: 1, statusAt: 1, statusExpiresAt: 1 } });
    if (doc) {
      const status = normalizeStatus(doc.status);
      const expiresAt = doc.statusExpiresAt ? new Date(doc.statusExpiresAt) : null;
      const expired = !!expiresAt && expiresAt.getTime() <= now;
      state = {
        status: expired ? "active" : status,
        reason: expired ? "" : String(doc.statusReason ?? ""),
        at: doc.statusAt ? new Date(doc.statusAt) : null,
        expiresAt,
      };
    }
  } catch (e) {
    // 查库失败时按正常放行：宁可少拦一次，也不要因为数据库抖动把所有人挡在门外
    log(`[account_status] 读取账号状态失败 ${key}: ${e}`, "error", "auth");
    state = { ...ACTIVE };
  }

  cache.set(key, { readAt: now, state });
  return state;
}

function toObjectId(s: string) {
  return ObjectId.isValid(s) ? new ObjectId(s) : null;
}

/**
 * 冻结状态下的例外：这些路径即使账号被冻结也放行。
 * `/v1/user/auth` 必须放行，否则前端连「我是谁」都问不到，会误判成未登录。
 * 冻结全部凭证属于自救操作，也应该允许。
 */
const FROZEN_ALLOW = new Set([
  "/v1/user/auth",
  "/v1/user/security/revoke-all",
  "/v1/user/security/overview",
  // （2026-12-05）冻结是只读，但「问自己为什么被冻结 / 申诉」必须能写：
  // 否则冻结算不上只读，而是把人关进一个说不了话的房间
  "/v1/user/status",
  "/v1/user/appeals",
  "/v1/user/appeal",
]);

/**
 * 封禁状态下的例外（2026-12-05 补充）。
 *
 * 原来封禁是「全拦」——连 `/v1/user/auth` 也返回 95000001。后果是 /suspended
 * 自己都问不到「我为什么被封、什么时候到期」，只能把用户弹回登录页，而他
 * 登不进去（令牌没吊销但页面全被拦）。更糟的是后端文案里写着「可以提出上诉」，
 * 却根本没有申诉入口。
 *
 * 这里放开四条：问身份、问状态、看/交申诉、自救吊销全部凭证。
 * 注意只放开这几条读路径与申诉写入，其它一律继续拦。
 */
const BANNED_ALLOW = new Set([
  "/v1/user/auth",
  "/v1/user/status",
  "/v1/user/appeals",
  "/v1/user/appeal",
  "/v1/user/security/revoke-all",
  "/v1/user/security/overview",
]);

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** 全局账号状态闸门：封禁全拦，冻结只拦写 */
export async function accountGuard(req: any, res: any, next: any) {
  const userId = req.auth?.userId;
  if (!userId) return next();

  const state = await readAccountState(req.db, String(userId));
  req.accountState = state;

  if (state.status === "banned") {
    // 申诉与「我是谁」必须放行，否则被封的人连页面都打不开（见 BANNED_ALLOW）
    if (BANNED_ALLOW.has(req.path)) return next();
    log(`[account_status] 已封禁账号 ${userId} 访问 ${req.method} ${req.path}`, "warn", "auth");
    return res.json({
      code: CODE_BANNED,
      msg: state.reason
        ? `账号已被封禁：${state.reason}`
        : "账号已被封禁。如果你认为这是误判，可以提出上诉。",
      data: { status: state.status, reason: state.reason, at: state.at },
    });
  }

  if (state.status === "frozen" && !READ_METHODS.has(String(req.method).toUpperCase())) {
    if (!FROZEN_ALLOW.has(req.path)) {
      return res.json({
        code: CODE_FROZEN,
        msg: state.reason
          ? `账号已被冻结（只读）：${state.reason}`
          : "账号已被冻结，当前为只读模式，暂时不能修改任何内容。",
        data: { status: state.status, reason: state.reason, at: state.at },
      });
    }
  }

  return next();
}

/** 管理端点专用：必须是管理员 */
export function requireAdmin(req: any, res: any, next: any) {
  if (req.auth?.admin !== true) {
    return res.json({ code: 403, msg: "需要管理员权限" });
  }
  return next();
}
