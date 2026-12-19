/**
 * 手机端「扫码通知」公开端点（白名单放行，不强制登录；挂在 /v1/public/board-notify/*）。
 *
 * 认证规则（2026-12-19 20:10 起）：
 *   A. 管理二级密码 —— 电教委员在看板端「定制看板 → 绑定与通知」设置；老师扫码后输入即可发送。
 *   B. 当前集控绑定的莫宁岛账号 —— 请求带 Authorization: Bearer <JWT>，且该账号是看板所绑定的
 *      班级的主人（或通过委托被授权了该班）；无需再输密码。
 *   两条任一满足即可；未绑定集控的看板只能用 A。
 *
 *  GET  /v1/public/board-notify/info?key=<通道 key>
 *  POST /v1/public/board-notify/verify  { key, pin }          → 只校验密码（让发送页先「解锁」）
 *  POST /v1/public/board-notify/send    { key, pin? | JWT, title, body, urgent, pinned, duration }
 *
 * （2026-12-19 20:10）新建：替代原 /v1/console/board-notify/*（那条路要求老师登录莫宁岛，已废弃）。
 */

import express from "express";
import { log } from "../../util/log";
import {
  BOARD_NOTIFY_CHANNELS,
  BOARD_NOTIFY_ITEMS,
  NOTIFY_ONLINE_MS,
  NOTIFY_PIN_FAIL_LIMIT,
  NOTIFY_PIN_MAX,
  NOTIFY_PIN_MIN,
  canNotifyAsAccount,
  normalizeNotifyKey,
  notifyPinFailLimiter,
  notifySendChannelLimiter,
  notifySendUserLimiter,
  readNotifyAccount,
  validateNotifyInput,
  verifyNotifyPin,
} from "../../util/board_notify";

const router = express.Router();

function ok(res: any, data: any) {
  return res.json({ code: 0, msg: "ok", data });
}

const CHANNEL_GONE = "这个二维码已失效，请在看板上重新打开「扫码通知」";

/** 通道资料 + 当前访问者的认证状态（页面据此决定是「输密码」还是「直接发」） */
router.get("/v1/public/board-notify/info", async (req: any, res: any) => {
  try {
    const db = req.db;
    const key = normalizeNotifyKey(req.query?.key);
    if (!key) return res.status(400).json({ code: 400, error: "invalid_key", msg: "二维码无效" });
    const ch = await db.collection(BOARD_NOTIFY_CHANNELS).findOne({ key });
    if (!ch) return res.status(404).json({ code: 404, error: "channel_not_found", msg: CHANNEL_GONE });

    const acct = await readNotifyAccount(db, req);
    const authorized = await canNotifyAsAccount(db, ch, acct);
    const lastSeen = ch.lastSeenAt ? new Date(ch.lastSeenAt).getTime() : 0;
    return ok(res, {
      name: String(ch.name || ""),
      className: String(ch.className || ""),
      classCode: String(ch.classCode || ""),
      bound: ch.bound === true,
      online: Date.now() - lastSeen <= NOTIFY_ONLINE_MS,
      lastSeenAt: ch.lastSeenAt ? new Date(ch.lastSeenAt).toISOString() : null,
      hasPin: !!ch.pinHash,
      pinLength: { min: NOTIFY_PIN_MIN, max: NOTIFY_PIN_MAX },
      account: acct ? { userName: acct.userName, authorized } : null,
    });
  } catch (e) {
    log(`[public/board-notify/info] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
});

/** 校验管理二级密码（不发送，只解锁发送表单） */
router.post("/v1/public/board-notify/verify", async (req: any, res: any) => {
  try {
    const db = req.db;
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const key = normalizeNotifyKey(body.key);
    if (!key) return res.status(400).json({ code: 400, error: "invalid_key", msg: "二维码无效" });
    const ch = await db.collection(BOARD_NOTIFY_CHANNELS).findOne({ key });
    if (!ch) return res.status(404).json({ code: 404, error: "channel_not_found", msg: CHANNEL_GONE });
    if (!ch.pinHash) {
      return res.status(400).json({
        code: 400,
        error: "pin_not_set",
        msg: "这块看板还没有设置管理二级密码，请电教委员在看板的「定制看板 → 绑定与通知」里设置",
      });
    }
    if (notifyPinFailLimiter.isLimited(key, NOTIFY_PIN_FAIL_LIMIT)) {
      return res.status(429).json({ code: 429, error: "pin_locked", msg: "密码输错次数太多，请 5 分钟后再试" });
    }
    const pin = String(body.pin ?? "").trim();
    if (!pin) return res.status(400).json({ code: 400, error: "pin_required", msg: "请输入管理二级密码" });
    if (!verifyNotifyPin(pin, ch.pinHash)) {
      notifyPinFailLimiter.record(key);
      log(`[public/board-notify/verify] 密码错误 key=${key.slice(0, 6)}…`, "warn", "board");
      return res.status(403).json({ code: 403, error: "pin_incorrect", msg: "管理二级密码不正确" });
    }
    return ok(res, { verified: true });
  } catch (e) {
    log(`[public/board-notify/verify] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
});

/**
 * 发送通知：密码（body.pin）或 绑定账号（Authorization）。
 * 限流：同一通道 6 次/分钟；登录账号 12 次/分钟。
 */
router.post("/v1/public/board-notify/send", async (req: any, res: any) => {
  try {
    const db = req.db;
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const key = normalizeNotifyKey(body.key);
    if (!key) return res.status(400).json({ code: 400, error: "invalid_key", msg: "二维码无效" });
    const ch = await db.collection(BOARD_NOTIFY_CHANNELS).findOne({ key });
    if (!ch) return res.status(404).json({ code: 404, error: "channel_not_found", msg: CHANNEL_GONE });

    const v = validateNotifyInput(body);
    if (!v.ok) return res.status(400).json({ code: 400, error: "invalid_notification", msg: v.msg });

    let byUserId = "";
    let byUserName = "";
    const pinRaw = typeof body.pin === "string" ? body.pin.trim() : "";

    if (pinRaw) {
      // A：管理二级密码
      if (!ch.pinHash) {
        return res.status(400).json({
          code: 400,
          error: "pin_not_set",
          msg: "这块看板还没有设置管理二级密码，请电教委员在看板的「定制看板 → 绑定与通知」里设置",
        });
      }
      if (notifyPinFailLimiter.isLimited(key, NOTIFY_PIN_FAIL_LIMIT)) {
        return res.status(429).json({ code: 429, error: "pin_locked", msg: "密码输错次数太多，请 5 分钟后再试" });
      }
      if (!verifyNotifyPin(pinRaw, ch.pinHash)) {
        notifyPinFailLimiter.record(key);
        return res.status(403).json({ code: 403, error: "pin_incorrect", msg: "管理二级密码不正确" });
      }
      byUserName = "管理二级密码";
    } else {
      // B：绑定这个班级的莫宁岛账号
      const acct = await readNotifyAccount(db, req);
      const allowed = await canNotifyAsAccount(db, ch, acct);
      if (!allowed) {
        return res.status(401).json({
          code: 401,
          error: "auth_required",
          msg: "请输入管理二级密码；或者用绑定这个班级的莫宁岛账号登录后再发送",
        });
      }
      byUserId = acct!.userId;
      byUserName = acct!.userName.slice(0, 40);
    }

    if (notifySendChannelLimiter.isLimited(key, 6) || (byUserId && notifySendUserLimiter.isLimited(`u:${byUserId}`, 12))) {
      return res.status(429).json({ code: 429, error: "too_many_requests", msg: "发送太频繁了，请稍后再试" });
    }
    notifySendChannelLimiter.record(key);
    if (byUserId) notifySendUserLimiter.record(`u:${byUserId}`);

    const doc = {
      key,
      ...v.value,
      createdAt: new Date(),
      byKind: byUserId ? "account" : "pin",
      byUserId,
      byUserName,
    };
    const r = await db.collection(BOARD_NOTIFY_ITEMS).insertOne(doc);
    await db.collection(BOARD_NOTIFY_CHANNELS).updateOne({ key }, { $set: { lastSendAt: new Date() }, $inc: { sentCount: 1 } });
    log(`[public/board-notify/send] ${byUserName || "?"} → ${key.slice(0, 6)}… 「${v.value.title}」`, "info", "board");
    return ok(res, { id: String(r.insertedId) });
  } catch (e) {
    log(`[public/board-notify/send] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
});

export default router;
