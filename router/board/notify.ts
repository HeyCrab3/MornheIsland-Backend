/**
 * 看板桌面端：扫码通知（通道注册 + 轮询）。公开端点，不要求设备令牌——看板不绑定集控也能用。
 *
 *  POST /v1/board/notify/channel  { key, name, className, classCode, bound, classId }
 *       看板启动 / 绑定状态变化时上报通道资料（手机扫码页展示「给哪块看板发通知」）。
 *       返回 data.pinSet 告诉看板「是否已设置管理二级密码」，用于设置界面显示状态。
 *  GET  /v1/board/notify/poll?key=<key>&after=<ObjectId>
 *       轮询新通知；after 为空时只返回当前游标（不回放历史通知）。
 *  POST /v1/board/notify/pin  { key, currentPin?, newPin }
 *       设置 / 修改 / 清除「管理二级密码」（看板端 定制看板 → 绑定与通知 调用）。
 *       已设置过密码时修改 / 清除必须带上当前密码；newPin 传空字符串表示清除。
 *
 * 两个前缀都挂：/v1/board/notify/* 与 /api/v1/board/notify/*。
 * （2026-12-19 17:46）新建：看板扫码通知（发送端在 router/public/board_notify.ts）。
 * （2026-12-19 20:10）发送认证改为「管理二级密码 或 集控绑定账号」；通道补 classId，新增 /pin。
 */

import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../util/log";
import {
  BOARD_NOTIFY_CHANNELS,
  BOARD_NOTIFY_ITEMS,
  NOTIFY_PIN_FAIL_LIMIT,
  NOTIFY_PIN_MAX,
  NOTIFY_PIN_MIN,
  hashNotifyPin,
  normalizeNotifyKey,
  normalizeNotifyPin,
  notifyChannelLimiter,
  notifyPinFailLimiter,
  notifyPollLimiter,
  verifyNotifyPin,
} from "../../util/board_notify";

const router = express.Router();

async function channel(req: any, res: any) {
  try {
    const db = req.db;
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const key = normalizeNotifyKey(body.key);
    if (!key) return res.status(400).json({ code: 400, error: "invalid_key", msg: "通道标识无效" });
    if (notifyChannelLimiter.isLimited(key, 3)) {
      return res.status(429).json({ code: 429, error: "too_many_requests", msg: "请求过于频繁，请稍后再试" });
    }
    notifyChannelLimiter.record(key);

    const name = String(body.name ?? "").trim().slice(0, 60);
    const className = String(body.className ?? "").trim().slice(0, 60);
    const classCode = String(body.classCode ?? "").trim().slice(0, 40);
    const bound = body.bound === true;
    // （2026-12-19 20:10）绑定集控时记下班级 id：手机端可用「该班主人 / 被委托账号」免密码发送
    const classId = bound && /^[0-9a-fA-F]{24}$/.test(String(body.classId || "")) ? String(body.classId) : "";
    const now = new Date();
    await db.collection(BOARD_NOTIFY_CHANNELS).updateOne(
      { key },
      {
        $set: { name, className, classCode, bound, classId, updatedAt: now, lastSeenAt: now },
        $setOnInsert: { key, createdAt: now, sentCount: 0 },
      },
      { upsert: true },
    );
    const ch = await db.collection(BOARD_NOTIFY_CHANNELS).findOne({ key }, { projection: { pinHash: 1 } });
    return res.json({ code: 0, msg: "ok", data: { pinSet: !!ch?.pinHash } });
  } catch (e) {
    log(`[board/notify/channel] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
}

/**
 * 设置 / 修改 / 清除管理二级密码（看板端调用；通道 key 只印在教室大屏的二维码里）。
 * · 未设置过：可直接设；· 已设置：必须带 currentPin；· newPin 为空字符串 → 清除。
 */
async function setPin(req: any, res: any) {
  try {
    const db = req.db;
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const key = normalizeNotifyKey(body.key);
    if (!key) return res.status(400).json({ code: 400, error: "invalid_key", msg: "通道标识无效" });
    const ch = await db.collection(BOARD_NOTIFY_CHANNELS).findOne({ key });
    if (!ch) return res.status(404).json({ code: 404, error: "channel_not_found", msg: "这个二维码已失效，请重新打开「扫码通知」" });

    const hasPin = !!ch.pinHash;
    if (hasPin) {
      if (notifyPinFailLimiter.isLimited(key, NOTIFY_PIN_FAIL_LIMIT)) {
        return res.status(429).json({ code: 429, error: "pin_locked", msg: "密码输错次数太多，请 5 分钟后再试" });
      }
      const current = String(body.currentPin ?? "").trim();
      if (!current || !verifyNotifyPin(current, ch.pinHash)) {
        notifyPinFailLimiter.record(key);
        return res.status(403).json({ code: 403, error: "pin_incorrect", msg: "当前管理二级密码不正确" });
      }
    }

    const rawNew = body.newPin === undefined || body.newPin === null ? "" : String(body.newPin).trim();
    const now = new Date();
    if (!rawNew) {
      // 清除密码
      await db.collection(BOARD_NOTIFY_CHANNELS).updateOne({ key }, { $unset: { pinHash: "" }, $set: { pinUpdatedAt: now } });
      log(`[board/notify/pin] 清除管理二级密码 key=${key.slice(0, 6)}…`, "info", "board");
      return res.json({ code: 0, msg: "ok", data: { pinSet: false } });
    }
    const pin = normalizeNotifyPin(rawNew);
    if (!pin) {
      return res
        .status(400)
        .json({ code: 400, error: "invalid_pin", msg: `管理二级密码需为 ${NOTIFY_PIN_MIN}–${NOTIFY_PIN_MAX} 位字母或数字` });
    }
    await db.collection(BOARD_NOTIFY_CHANNELS).updateOne({ key }, { $set: { pinHash: hashNotifyPin(pin), pinUpdatedAt: now } });
    log(`[board/notify/pin] 更新管理二级密码 key=${key.slice(0, 6)}…`, "info", "board");
    return res.json({ code: 0, msg: "ok", data: { pinSet: true } });
  } catch (e) {
    log(`[board/notify/pin] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
}

async function poll(req: any, res: any) {
  try {
    const db = req.db;
    const key = normalizeNotifyKey(req.query?.key);
    if (!key) return res.status(400).json({ code: 400, error: "invalid_key", msg: "通道标识无效" });
    if (notifyPollLimiter.isLimited(key, 90)) {
      return res.status(429).json({ code: 429, error: "too_many_requests", msg: "请求过于频繁，请稍后再试" });
    }
    notifyPollLimiter.record(key);

    const rawAfter = String(req.query?.after ?? "").trim();
    const col = db.collection(BOARD_NOTIFY_ITEMS);
    let items: any[] = [];
    let cursor = rawAfter;
    if (/^[a-fA-F0-9]{24}$/.test(rawAfter)) {
      const docs = await col
        .find({ key, _id: { $gt: new ObjectId(rawAfter) } })
        .sort({ _id: 1 })
        .limit(20)
        .toArray();
      items = docs.map((d: any) => ({
        id: String(d._id),
        title: String(d.title || ""),
        body: String(d.body || ""),
        urgent: d.urgent === true,
        pinned: d.pinned === true,
        duration: Number(d.duration) || 10,
        createdAt: d.createdAt instanceof Date ? d.createdAt.toISOString() : String(d.createdAt || ""),
        from: String(d.byUserName || ""),
      }));
      if (docs.length) cursor = String(docs[docs.length - 1]._id);
    } else {
      // （2026-12-19 18:36）首次轮询（看板刚启动 / 游标为空）时，回放最近 60 秒内的通知：
      // 原先只返回游标、不回放，导致「看板启动后发的第一条通知」会被吞掉（实测复现）。
      // 只回放 60 秒窗口，避免把历史通知一次性弹出来。
      const since = new Date(Date.now() - 60_000);
      const recent = await col
        .find({ key, createdAt: { $gte: since } })
        .sort({ _id: 1 })
        .limit(20)
        .toArray();
      items = recent.map((d: any) => ({
        id: String(d._id),
        title: String(d.title || ""),
        body: String(d.body || ""),
        urgent: d.urgent === true,
        pinned: d.pinned === true,
        duration: Number(d.duration) || 10,
        createdAt: d.createdAt instanceof Date ? d.createdAt.toISOString() : String(d.createdAt || ""),
        from: String(d.byUserName || ""),
      }));
      if (recent.length) {
        cursor = String(recent[recent.length - 1]._id);
      } else {
        const last = await col.find({ key }).sort({ _id: -1 }).limit(1).toArray();
        cursor = last.length ? String(last[0]._id) : "";
      }
    }
    await db.collection(BOARD_NOTIFY_CHANNELS).updateOne({ key }, { $set: { lastSeenAt: new Date() } });
    return res.json({ code: 0, msg: "ok", items, cursor });
  } catch (e) {
    log(`[board/notify/poll] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
}

for (const base of ["/v1/board/notify", "/api/v1/board/notify"]) {
  router.post(`${base}/channel`, channel);
  router.get(`${base}/poll`, poll);
  router.post(`${base}/pin`, setPin);
}

export default router;
