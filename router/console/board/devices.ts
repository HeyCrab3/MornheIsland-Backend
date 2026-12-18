/**
 * 看板控制台：配对码签发 + 设备列表 / 停用 / 解绑 / 改班 / 重命名。
 *
 * 鉴权：走现有 JWT（express-jwt），req.auth.userId。权限按委托能力位（device.control）。
 * 响应为控制台外壳 {code:0,msg:"ok",data}。错误带真实 HTTP 状态。
 *
 * （2026-12-18 23:28）新建：P1.1 / P1.5。
 */

import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../../util/log";
import {
  BOARD_DEVICES,
  BOARD_PAIRING_CODES,
  BOARD_PAIRING_DEFAULT_TTL_SECONDS,
  BOARD_PAIRING_MAX_TTL_SECONDS,
  BOARD_PAIRING_MIN_TTL_SECONDS,
  formatBoardPairingCode,
  generateBoardDeviceToken,
  generateBoardPairingCode,
  hashBoardDeviceToken,
  hashBoardPairingCode,
  isBoardDeviceOnline,
  pairIssueLimiter,
} from "../../../util/board_identity";
import {
  boardHasCap,
  getBoardClassAccess,
  listBoardReadableClasses,
  requireBoardClassCap,
  toBoardOid,
} from "../../../util/board_access";
import { BOARD_CONFIG_STATE, bumpClassRevisions } from "../../../util/board_config";
import { listMySchools } from "../../../util/school";

const router = express.Router();

function actorId(req: any): ObjectId | null {
  return toBoardOid(req.auth?.userId);
}

function ok(res: any, data: any) {
  return res.json({ code: 0, msg: "ok", data });
}

// ---------------------------------------------------------------------------
// POST /v1/console/board/pairing-codes
// ---------------------------------------------------------------------------
router.post("/v1/console/board/pairing-codes", async (req: any, res: any) => {
  try {
    const db = req.db;
    const uid = actorId(req);
    if (!uid) return res.status(401).json({ code: 401, msg: "请先登录" });
    const body = req.body || {};
    const classId = String(body.classId || "").trim();

    const gate = await requireBoardClassCap(db, uid, classId, "device.control");
    if (!gate.ok) return res.status(gate.status).json({ code: gate.status, error: gate.error, msg: gate.msg });
    const cls = gate.access.cls;

    const note = typeof body.note === "string" ? body.note.trim().slice(0, 60) : "";
    let ttl = Number(body.expiresInSeconds);
    if (!Number.isFinite(ttl) || ttl <= 0) ttl = BOARD_PAIRING_DEFAULT_TTL_SECONDS;
    ttl = Math.min(BOARD_PAIRING_MAX_TTL_SECONDS, Math.max(BOARD_PAIRING_MIN_TTL_SECONDS, Math.round(ttl)));

    // 签发节流：同账号 3s 一次
    const throttleKey = `issue:${String(uid)}`;
    if (pairIssueLimiter.isLimited(throttleKey, 1)) {
      return res.status(429).json({ code: 429, error: "pairing_rate_limited", msg: "生成太频繁了，请稍等几秒再试" });
    }

    const now = new Date();
    const col = db.collection(BOARD_PAIRING_CODES);
    // 未消费未过期的码上限：同账号 ≤10，同班 ≤3
    const [userPending, classPending] = await Promise.all([
      col.countDocuments({ userId: cls.userId, consumedAt: null, expiresAt: { $gt: now } }),
      col.countDocuments({ classId: cls._id, consumedAt: null, expiresAt: { $gt: now } }),
    ]);
    if (userPending >= 10) {
      return res.status(429).json({ code: 429, error: "pairing_rate_limited", msg: "未使用的配对码已有 10 个，请先使用或等待其过期" });
    }
    if (classPending >= 3) {
      return res.status(429).json({ code: 429, error: "pairing_rate_limited", msg: "这个班级已有 3 个未使用的配对码，请先使用或等待其过期" });
    }

    // 生成唯一码（碰撞重试 ≤5 次）
    let raw = "";
    let codeHash = "";
    for (let i = 0; i < 5; i++) {
      const candidate = generateBoardPairingCode().replace("-", "");
      const h = hashBoardPairingCode(candidate);
      const exists = await col.findOne({ codeHash: h });
      if (!exists) {
        raw = candidate;
        codeHash = h;
        break;
      }
    }
    if (!raw) return res.status(500).json({ code: 500, msg: "生成配对码失败，请重试" });

    const expiresAt = new Date(now.getTime() + ttl * 1000);
    await col.insertOne({
      codeHash,
      userId: cls.userId,
      classId: cls._id,
      note,
      createdBy: uid,
      createdAt: now,
      expiresAt,
      consumedAt: null,
      consumedByDeviceId: null,
    });
    pairIssueLimiter.record(throttleKey);

    log(`[board/pairing-codes] ${req.auth?.userName || uid} 为班级 ${String(cls._id)} 签发配对码（有效 ${ttl}s）`, "info", "board");

    return ok(res, {
      code: formatBoardPairingCode(raw),
      expiresAt: expiresAt.toISOString(),
      expiresInSeconds: ttl,
      classId: String(cls._id),
      className: String(cls.name || ""),
      note,
    });
  } catch (e) {
    log(`[console/board/pairing-codes] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

// ---------------------------------------------------------------------------
// GET /v1/console/board/devices?classId=
// ---------------------------------------------------------------------------
router.get("/v1/console/board/devices", async (req: any, res: any) => {
  try {
    const db = req.db;
    const uid = actorId(req);
    if (!uid) return res.status(401).json({ code: 401, msg: "请先登录" });

    const classes = await listBoardReadableClasses(db, uid);
    const byId = new Map(classes.map((c: any) => [String(c._id), c]));
    let allowed = classes;
    const filterClassId = String(req.query.classId || "").trim();
    if (filterClassId) {
      if (!byId.has(filterClassId)) {
        return res.status(404).json({ code: 404, error: "class_not_found", msg: "班级不存在或无权访问" });
      }
      allowed = [byId.get(filterClassId)];
    }
    const classIds = allowed.map((c: any) => c._id);
    const now = Date.now();

    const [devices, states] = await Promise.all([
      classIds.length
        ? db.collection(BOARD_DEVICES).find({ classId: { $in: classIds } }).sort({ createdAt: -1 }).limit(500).toArray()
        : Promise.resolve([]),
      classIds.length
        ? db.collection(BOARD_CONFIG_STATE).find({ _id: { $in: classIds.map((c: ObjectId) => String(c)) } }).toArray()
        : Promise.resolve([]),
    ]);
    const revByClass = new Map<string, number>(states.map((s: any) => [String(s._id), Number(s.revision) || 0]));

    const out = devices.map((d: any) => {
      const cls: any = byId.get(String(d.classId));
      const classRevision = revByClass.get(String(d.classId)) ?? 0;
      const applied = Number(d.appliedConfigRevision) || 0;
      return {
        boardDeviceId: String(d.boardDeviceId || ""),
        name: String(d.name || ""),
        classId: String(d.classId || ""),
        className: cls?.name || "",
        orgName: cls?.orgName || "",
        schoolId: cls?.schoolId ? String(cls.schoolId) : null,
        online: isBoardDeviceOnline(d, now),
        disabled: !!d.disabled,
        revoked: !!d.revoked,
        lastSeen: d.lastSeen ? new Date(d.lastSeen).toISOString() : null,
        onlineSince: d.onlineSince ? new Date(d.onlineSince).toISOString() : null,
        createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
        appVersion: d.appVersion || null,
        webviewVersion: d.webviewVersion || null,
        osVersion: d.osVersion || null,
        platform: d.platform || null,
        screen: d.screen || null,
        monitorName: d.monitorName || null,
        macHints: Array.isArray(d.macHashes) ? d.macHashes.map((h: string) => String(h).slice(0, 8)) : [],
        appliedConfigRevision: applied,
        configRevision: classRevision,
        configStale: applied < classRevision,
        lastError: d.lastError || null,
        installationId: d.installationId || null,
        disabledAt: d.disabledAt ? new Date(d.disabledAt).toISOString() : null,
        revokedAt: d.revokedAt ? new Date(d.revokedAt).toISOString() : null,
      };
    });

    let schools: any[] = [];
    try {
      schools = await listMySchools(db, uid);
    } catch {
      schools = [];
    }

    return ok(res, {
      devices: out,
      classes: classes.map((c: any) => ({
        id: String(c._id),
        name: c.name || "",
        identity: c.identity || "",
        orgName: c.orgName || "",
        schoolId: c.schoolId ? String(c.schoolId) : null,
      })),
      schools,
    });
  } catch (e) {
    log(`[console/board/devices] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

/** 按 boardDeviceId 取设备 + 校验当前账号对设备所在班有 device.control */
async function loadDeviceForControl(req: any, res: any): Promise<{ device: any; access: any } | null> {
  const db = req.db;
  const uid = actorId(req);
  if (!uid) {
    res.status(401).json({ code: 401, msg: "请先登录" });
    return null;
  }
  const boardDeviceId = String(req.params.boardDeviceId || "").trim();
  const device = boardDeviceId ? await db.collection(BOARD_DEVICES).findOne({ boardDeviceId }) : null;
  if (!device) {
    res.status(404).json({ code: 404, error: "device_not_found", msg: "设备不存在" });
    return null;
  }
  const access = await getBoardClassAccess(db, uid, device.classId);
  if (!access) {
    res.status(404).json({ code: 404, error: "device_not_found", msg: "设备不存在或无权访问" });
    return null;
  }
  if (!boardHasCap(access, "device.control")) {
    res.status(403).json({ code: 403, error: "forbidden_cap", msg: "你的委托不包含「设备控制」能力" });
    return null;
  }
  return { device, access };
}

// ---------------------------------------------------------------------------
// POST /v1/console/board/devices/:boardDeviceId/disable  { disabled }
// ---------------------------------------------------------------------------
router.post("/v1/console/board/devices/:boardDeviceId/disable", async (req: any, res: any) => {
  try {
    const ctx = await loadDeviceForControl(req, res);
    if (!ctx) return;
    const uid = actorId(req);
    const disabled = !!req.body?.disabled;
    const now = new Date();
    await req.db.collection(BOARD_DEVICES).updateOne(
      { _id: ctx.device._id },
      {
        $set: disabled
          ? { disabled: true, disabledAt: now, disabledBy: uid, updatedAt: now }
          : { disabled: false, disabledAt: null, disabledBy: null, updatedAt: now },
      },
    );
    return ok(res, { boardDeviceId: ctx.device.boardDeviceId, disabled });
  } catch (e) {
    log(`[console/board/disable] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

// ---------------------------------------------------------------------------
// POST /v1/console/board/devices/:boardDeviceId/revoke  解绑（令牌立即失效）
// ---------------------------------------------------------------------------
router.post("/v1/console/board/devices/:boardDeviceId/revoke", async (req: any, res: any) => {
  try {
    const ctx = await loadDeviceForControl(req, res);
    if (!ctx) return;
    if (ctx.device.revoked) {
      return ok(res, { boardDeviceId: ctx.device.boardDeviceId, revoked: true, alreadyRevoked: true });
    }
    const uid = actorId(req);
    const now = new Date();
    // tokenHash 重写为随机垃圾哈希：旧令牌立即失效（与 CW2 unpair 同法）
    const garbageHash = hashBoardDeviceToken(generateBoardDeviceToken() + ":" + String(ctx.device._id));
    await req.db.collection(BOARD_DEVICES).updateOne(
      { _id: ctx.device._id },
      {
        $set: {
          revoked: true,
          revokedAt: now,
          revokedBy: uid,
          tokenHash: garbageHash,
          tokenRotatedAt: now,
          updatedAt: now,
        },
      },
    );
    log(`[board/revoke] ${req.auth?.userName || uid} 解绑看板设备 ${ctx.device.boardDeviceId}（班级 ${String(ctx.device.classId)}）`, "info", "board");
    return ok(res, { boardDeviceId: ctx.device.boardDeviceId, revoked: true });
  } catch (e) {
    log(`[console/board/revoke] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

// ---------------------------------------------------------------------------
// POST /v1/console/board/devices/:boardDeviceId/class  { classId }
// ---------------------------------------------------------------------------
router.post("/v1/console/board/devices/:boardDeviceId/class", async (req: any, res: any) => {
  try {
    const ctx = await loadDeviceForControl(req, res);
    if (!ctx) return;
    if (ctx.device.revoked) {
      return res.status(409).json({ code: 409, error: "device_revoked", msg: "设备已解绑，不能改班；请重新绑定" });
    }
    const uid = actorId(req);
    const newClassId = String(req.body?.classId || "").trim();
    const newOid = toBoardOid(newClassId);
    if (!newOid) return res.status(400).json({ code: 400, error: "invalid_class", msg: "请选择要切换到的班级" });
    if (String(newOid) === String(ctx.device.classId)) {
      return ok(res, { boardDeviceId: ctx.device.boardDeviceId, classId: newClassId, unchanged: true });
    }
    const target = await getBoardClassAccess(req.db, uid, newOid);
    if (!target) return res.status(404).json({ code: 404, error: "class_not_found", msg: "目标班级不存在或无权访问" });
    if (!boardHasCap(target, "device.control")) {
      return res.status(403).json({ code: 403, error: "forbidden_cap", msg: "你的委托不包含「设备控制」能力，不能把设备改到这个班" });
    }
    const now = new Date();
    const oldClassId = String(ctx.device.classId);
    await req.db.collection(BOARD_DEVICES).updateOne(
      { _id: ctx.device._id },
      {
        $set: {
          classId: newOid,
          userId: target.cls.userId || ctx.device.userId,
          previousClassId: ctx.device.classId,
          lastConfigError: null,
          appliedConfigRevision: 0,
          updatedAt: now,
        },
      },
    );
    // 旧班与新班 revision 各 +1：设备下次 sync 立即看到 classId 变化 + 新班配置
    await bumpClassRevisions(req.db, [oldClassId, newClassId]);
    log(`[board/class] ${req.auth?.userName || uid} 把看板设备 ${ctx.device.boardDeviceId} 从 ${oldClassId} 改到 ${newClassId}`, "info", "board");
    return ok(res, { boardDeviceId: ctx.device.boardDeviceId, classId: newClassId, className: target.cls.name || "" });
  } catch (e) {
    log(`[console/board/class] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

// ---------------------------------------------------------------------------
// POST /v1/console/board/devices/:boardDeviceId/rename  { name }
// ---------------------------------------------------------------------------
router.post("/v1/console/board/devices/:boardDeviceId/rename", async (req: any, res: any) => {
  try {
    const ctx = await loadDeviceForControl(req, res);
    if (!ctx) return;
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name || name.length > 64) {
      return res.status(400).json({ code: 400, error: "invalid_device_name", msg: "设备名需为 1–64 个字符" });
    }
    await req.db.collection(BOARD_DEVICES).updateOne(
      { _id: ctx.device._id },
      { $set: { name, updatedAt: new Date() } },
    );
    return ok(res, { boardDeviceId: ctx.device.boardDeviceId, name });
  } catch (e) {
    log(`[console/board/rename] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

export default router;
