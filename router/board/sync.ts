/**
 * 看板桌面端：同步 + 回执。
 *
 *  POST /v1/board/sync   —— 设备令牌；刷新在线状态、上报运行信息、增量返回配置/课表/考试
 *  POST /v1/board/acks   —— 设备令牌；通知/命令回执（≤50 条/次，幂等）
 *
 * 响应为设备端扁平信封；错误为真实 HTTP 状态 + {code, error, msg}。
 * 两个前缀：/v1/board/* 与 /api/v1/board/*。
 * （2026-12-18 23:12）新建：P1.1。
 */

import express from "express";
import { log } from "../../util/log";
import { requireBoardDevice } from "../../middleware/board_device";
import {
  BOARD_DEVICES,
  BOARD_POLL_INTERVAL_SECONDS,
  BOARD_PROTOCOL_VERSION,
  FixedWindowLimiter,
  boardSyncLimiter,
  hashMacList,
  isBoardDeviceOnline,
} from "../../util/board_identity";
import { buildBoardSyncPayload, buildRuntimeUpdate, normalizeBoardRuntime, parseBoardKnown } from "../../util/board_sync";
import { processBoardAcks } from "../../util/board_acks";

const router = express.Router();

/** 单设备 sync 粗粒度上限：4 次/秒（正常 10s 一次） */
const syncBurstLimiter = boardSyncLimiter;
/** 回执端点：30 次/分钟/设备 */
const acksLimiter = new FixedWindowLimiter(60 * 1000);

function pvOf(body: any): number {
  const v = body?.protocolVersion;
  if (v === undefined || v === null) return BOARD_PROTOCOL_VERSION;
  return Number(v);
}

async function sync(req: any, res: any) {
  try {
    const db = req.db;
    const device = req.boardDevice;
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

    if (pvOf(body) !== BOARD_PROTOCOL_VERSION) {
      return res.status(426).json({ code: 426, error: "protocol_unsupported", msg: "看板客户端协议版本不受支持，请升级客户端" });
    }

    const deviceKey = String(device.boardDeviceId || device._id);
    if (syncBurstLimiter.isLimited(deviceKey, 4)) {
      return res.status(429).json({ code: 429, error: "rate_limited", msg: "同步过于频繁，请稍后再试" });
    }
    syncBurstLimiter.record(deviceKey);

    const now = new Date();
    const wasOnline = isBoardDeviceOnline(device, now.getTime());
    const rt = normalizeBoardRuntime(body.runtime);
    const set: Record<string, any> = buildRuntimeUpdate(rt, hashMacList);
    set.lastSeen = now;
    if (!wasOnline) set.onlineSince = now;
    if (
      typeof body.appliedConfigRevision === "number" &&
      Number.isFinite(body.appliedConfigRevision) &&
      body.appliedConfigRevision >= 0
    ) {
      set.appliedConfigRevision = Math.floor(body.appliedConfigRevision);
    }
    await db.collection(BOARD_DEVICES).updateOne({ _id: device._id }, { $set: set });
    Object.assign(device, set);

    const cls = await db.collection("ci_classes").findOne({ _id: device.classId });
    if (!cls) {
      // 班级被删：设备进入 blocked，不发 schedule（但保留 lastSeen 更新）
      return res.status(409).json({ code: 409, error: "class_missing", msg: "设备所属班级已被删除，请重新绑定或改班" });
    }

    const counts = await processBoardAcks(db, device, body.acks, body.commandAcks);
    const known = parseBoardKnown(body.known);
    const payload: any = await buildBoardSyncPayload(db, device, cls, known);
    payload.acks = counts.acks;
    payload.commandAcks = counts.commandAcks;
    return res.status(200).json(payload);
  } catch (e) {
    log(`[board/sync] 异常：${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
}

async function acks(req: any, res: any) {
  try {
    const db = req.db;
    const device = req.boardDevice;
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    if (pvOf(body) !== BOARD_PROTOCOL_VERSION) {
      return res.status(426).json({ code: 426, error: "protocol_unsupported", msg: "看板客户端协议版本不受支持，请升级客户端" });
    }
    const deviceKey = String(device.boardDeviceId || device._id);
    if (acksLimiter.isLimited(deviceKey, 30)) {
      return res.status(429).json({ code: 429, error: "rate_limited", msg: "回执过于频繁，请稍后再试" });
    }
    acksLimiter.record(deviceKey);

    const now = new Date();
    // 回执也视作一次心跳（不改变 onlineSince 的连续性）
    await db.collection(BOARD_DEVICES).updateOne({ _id: device._id }, { $set: { lastSeen: now } });

    const counts = await processBoardAcks(db, device, body.acks, body.commandAcks);
    return res.status(200).json({
      protocolVersion: BOARD_PROTOCOL_VERSION,
      serverTime: now.toISOString(),
      pollIntervalSeconds: BOARD_POLL_INTERVAL_SECONDS,
      ...counts,
    });
  } catch (e) {
    log(`[board/acks] 异常：${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
}

for (const base of ["/v1/board", "/api/v1/board"]) {
  router.post(`${base}/sync`, requireBoardDevice, sync);
  router.post(`${base}/acks`, requireBoardDevice, acks);
}

export default router;
