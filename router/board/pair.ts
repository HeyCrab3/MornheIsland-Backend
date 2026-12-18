/**
 * 看板桌面端：首次绑定 / 重绑（POST /v1/board/pair，公开，凭一次性配对码）。
 *
 * 流程（docs/board-desktop/P0-architecture.md §6.4）：
 *  1. 校验配对码格式 → 哈希 → 查未消费未过期的码（失败统一 pairing_invalid，不泄露原因）；
 *  2. 同 installationId 已有未解绑设备 → 409；
 *  3. 构建设备文档与首包（先构建再消费，避免构建异常时白白烧掉码）；
 *  4. 原子消费配对码 → 落 board_devices（只存 token sha256）→ 回写 consumedByDeviceId；
 *  5. 返回设备令牌 + 同 sync 形状的首包（含生效配置/课表/考试）。
 *
 * 两个前缀都挂：/v1/board/pair 与 /api/v1/board/pair。
 * （2026-12-18 23:05）新建：P1.1。
 */

import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../util/log";
import {
  BOARD_DEVICES,
  BOARD_PAIRING_CODES,
  BOARD_PROTOCOL_VERSION,
  boardClientIp,
  generateBoardDeviceId,
  generateBoardDeviceToken,
  hashBoardDeviceToken,
  hashBoardPairingCode,
  hashMacList,
  normalizeBoardPairingCode,
  pairGlobalLimiter,
  pairIpLimiter,
} from "../../util/board_identity";
import { buildBoardSyncPayload, buildRuntimeUpdate, normalizeBoardRuntime } from "../../util/board_sync";

const router = express.Router();

function unwrap(res: any): any {
  return res && res.value !== undefined ? res.value : res;
}

function failInvalid(req: any, res: any) {
  const ip = boardClientIp(req);
  pairIpLimiter.record(ip);
  pairGlobalLimiter.record("global");
  return res.status(400).json({ code: 400, error: "pairing_invalid", msg: "配对码无效或已过期，请在控制台重新生成" });
}

async function pair(req: any, res: any) {
  try {
    const db = req.db;
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

    const pv = body.protocolVersion === undefined || body.protocolVersion === null ? 1 : Number(body.protocolVersion);
    if (pv !== BOARD_PROTOCOL_VERSION) {
      return res.status(426).json({ code: 426, error: "protocol_unsupported", msg: "看板客户端协议版本不受支持，请升级客户端" });
    }

    const ip = boardClientIp(req);
    if (pairIpLimiter.isLimited(ip, 10) || pairGlobalLimiter.isLimited("global", 60)) {
      return res.status(429).json({ code: 429, error: "too_many_attempts", msg: "尝试次数过多，请稍后再试" });
    }

    const deviceName = typeof body.deviceName === "string" ? body.deviceName.trim() : "";
    if (!deviceName || deviceName.length > 64) {
      return res.status(400).json({ code: 400, error: "invalid_device_name", msg: "设备名需为 1–64 个字符" });
    }

    const rawCode = normalizeBoardPairingCode(body.pairingCode);
    if (!rawCode) return failInvalid(req, res);
    const codeHash = hashBoardPairingCode(rawCode);
    const now = new Date();
    const codeDoc = await db.collection(BOARD_PAIRING_CODES).findOne({ codeHash });
    if (!codeDoc) {
      log(`[board/pair] 配对码不存在（ip=${ip}）`, "info", "board");
      return failInvalid(req, res);
    }
    if (codeDoc.consumedAt) {
      log(`[board/pair] 配对码已被使用（codeId=${codeDoc._id}）`, "info", "board");
      return failInvalid(req, res);
    }
    const expiresAt = codeDoc.expiresAt ? new Date(codeDoc.expiresAt) : null;
    if (!expiresAt || expiresAt.getTime() <= now.getTime()) {
      log(`[board/pair] 配对码已过期（codeId=${codeDoc._id}）`, "info", "board");
      return failInvalid(req, res);
    }

    // 目标班级必须还存在
    const cls = await db.collection("ci_classes").findOne({ _id: codeDoc.classId });
    if (!cls) {
      log(`[board/pair] 配对码指向的班级不存在（codeId=${codeDoc._id}）`, "warn", "board");
      return failInvalid(req, res);
    }

    const installationId = typeof body.installationId === "string" ? body.installationId.trim().slice(0, 128) : "";
    if (installationId) {
      const existing = await db.collection(BOARD_DEVICES).findOne({ installationId, revoked: { $ne: true } });
      if (existing) {
        return res.status(409).json({
          code: 409,
          error: "installation_already_paired",
          msg: "这台电脑已经绑定过看板设备，请先在控制台解绑后再重新绑定",
        });
      }
    }

    // 规整设备上报信息
    const runtime = normalizeBoardRuntime({
      ...body,
      macs: body.macs !== undefined ? body.macs : body.runtime?.macs,
    });
    const runtimeSet = buildRuntimeUpdate(runtime, hashMacList);
    const token = generateBoardDeviceToken();
    const deviceId = new ObjectId();
    const deviceDoc: any = {
      _id: deviceId,
      boardDeviceId: generateBoardDeviceId(),
      userId: cls.userId,
      classId: cls._id,
      name: deviceName,
      tokenHash: hashBoardDeviceToken(token),
      tokenIssuedAt: now,
      tokenRotatedAt: null,
      revoked: false,
      revokedAt: null,
      revokedBy: null,
      disabled: false,
      disabledAt: null,
      disabledBy: null,
      lastSeen: now,
      onlineSince: now,
      installationId: installationId || null,
      ...runtimeSet,
      macHashes: runtime.macs !== undefined ? hashMacList(runtime.macs) : [],
      appliedConfigRevision: 0,
      lastConfigError: null,
      pairedBy: codeDoc.createdBy || codeDoc.userId,
      pairCodeId: codeDoc._id,
      createdAt: now,
      updatedAt: now,
    };

    // 先构建首包（与 sync 同形）—— 失败时不消费配对码
    const payload = await buildBoardSyncPayload(db, deviceDoc, cls, undefined);

    // 原子消费：只有 consumedAt 仍为空且未过期的那次请求能成功
    const consumed = unwrap(
      await db.collection(BOARD_PAIRING_CODES).findOneAndUpdate(
        { _id: codeDoc._id, consumedAt: null, expiresAt: { $gt: now } },
        { $set: { consumedAt: now, consumedByDeviceId: deviceId } },
        { returnDocument: "after" },
      ),
    );
    if (!consumed) {
      log(`[board/pair] 配对码并发消费失败（codeId=${codeDoc._id}）`, "info", "board");
      return failInvalid(req, res);
    }

    try {
      await db.collection(BOARD_DEVICES).insertOne(deviceDoc);
    } catch (e) {
      // 设备写入失败：尽力把配对码归还（仍可用），避免用户拿到一个已烧掉的码
      await db.collection(BOARD_PAIRING_CODES).updateOne(
        { _id: codeDoc._id },
        { $set: { consumedAt: null, consumedByDeviceId: null } },
      );
      throw e;
    }

    log(`[board/pair] 新设备绑定成功 device=${deviceDoc.boardDeviceId} class=${String(cls._id)} code=${String(codeDoc._id)}`, "info", "board");

    return res.status(200).json({
      ...payload,
      boardDeviceId: deviceDoc.boardDeviceId,
      deviceToken: token,
      class: { id: String(cls._id), name: String(cls.name || ""), orgName: String(cls.orgName || "") },
    });
  } catch (e) {
    log(`[board/pair] 异常：${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
}

for (const base of ["/v1/board", "/api/v1/board"]) {
  router.post(`${base}/pair`, pair);
}

export default router;
