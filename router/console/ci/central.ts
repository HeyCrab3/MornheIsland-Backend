/**
 * Class Widgets 2 集控 —— 控制台管理侧。
 *
 * 模型映射：**班级 = CW2 的分组**。管理员给某个班级签发配对码，
 * 教室机器上的 CW2 集控插件用该码配对，之后从 /api/v1/device/sync 拉课表、策略与命令。
 *
 * 全部端点需要 JWT，且只能操作自己名下的班级（与 router/console/ci/class.ts 一致）。
 */

import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../../util/log";
import {
  CC_ACKS,
  CC_COMMANDS,
  CC_DEVICES,
  CC_PAIRING_CODES,
  CC_REVISIONS,
  deriveScheduleForClass,
  generatePairingCode,
  idStr,
  nextCommandCursor,
  sha256Hex,
  toObjectId,
  DEFAULT_POLL_INTERVAL_SECONDS,
  DEVICE_ONLINE_TIMEOUT_SECONDS,
} from "../../../util/cw2_central";
import { validateCw2Policy } from "../../../util/cw2_schedule";
import { grantedClassIdsAny } from "../../../util/ci_grant";
import {
  groupOverrides,
  isValidPolicyKey,
  policySchema,
  validatePolicyOverrides,
} from "../../../util/cw2_policy_schema";
import { publishScheduleRevision, autoPublishScheduleForClassplan } from "../../../util/cw2_publish";
import { onAfterUpdate, scopeOf, visibleFilter } from "../../../util/ci_resource";

const router = express.Router();

/**
 * （2026-12-13 17:12）课表保存后自动下发。
 *
 * 用户改完课表最容易忘的一步就是「再进 CW2 页点一次发布」，忘了客户端就一直
 * 用旧课表，看起来像平台坏了。这里挂在 ci_resource 的通用写库路径上，
 * 编辑器保存、AI 工具改课表都会触发；只对**有未解绑 CW2 设备**的班级发布。
 */
onAfterUpdate("ci_classplans", async (db, doc) => {
  const summary = await autoPublishScheduleForClassplan(db, doc?.userId, doc?._id);
  if (summary.errors.length) {
    log(
      `[cw2] 课表 ${doc?.name || ""} 自动下发有 ${summary.errors.length} 个班级失败：${summary.errors.slice(0, 3).join("；")}`,
      "warn",
      "auth",
    );
  }
});

/** 参考实现允许的命令白名单（CommandCreate.type） */
const COMMAND_TYPES = new Set([
  "refresh_status",
  "restart_app",
  "upload_diagnostics",
  "show_notification",
  "trigger_action",
  "apply_config",
  "switch_schedule",
  "request_schedule_snapshot",
  "apply_class_swap",
  "restore_class_swap",
]);

function getUserId(req: any): ObjectId | null {
  const uid = req.auth?.userId;
  if (!uid) return null;
  try {
    return new ObjectId(uid);
  } catch {
    return null;
  }
}

function ok(res: any, data: any = null) {
  res.json({ code: 0, msg: "ok", data });
}

function fail(res: any, status: number, msg: string) {
  res.status(status).json({ code: status, msg });
}

/**
 * 取班级并校验归属，避免用别人的 classId 操作。
 * （2026-12-12 20:52）子账户 / 受托人名下没有班级，班级来自委托授权，
 * 这里补上 grantedClassIdsAny，否则子账号打开 CW2 页永远「班级不存在」。
 */
async function ownedClass(req: any, res: any, classId: any): Promise<any | null> {
  const userId = getUserId(req);
  if (!userId) {
    fail(res, 401, "请先登录");
    return null;
  }
  const oid = toObjectId(classId);
  if (!oid) {
    fail(res, 400, "classId 非法");
    return null;
  }
  const cls = await req.db.collection("ci_classes").findOne({ _id: oid, userId });
  if (!cls) {
    const granted = await grantedClassIdsAny(req.db, userId);
    if (granted.some((g: any) => String(g) === String(oid))) {
      const shared = await req.db.collection("ci_classes").findOne({ _id: oid });
      if (shared) return shared;
    }
    fail(res, 404, "班级不存在");
    return null;
  }
  return cls;
}

/** 当前账号能管理的班级 id（自己的 + 受托的），用于批量查询 */
async function accessibleClassIds(req: any): Promise<ObjectId[]> {
  const userId = getUserId(req);
  if (!userId) return [];
  const owned = await req.db.collection("ci_classes").find({ userId }).project({ _id: 1 }).toArray();
  const granted = await grantedClassIdsAny(req.db, userId);
  const out = new Map<string, ObjectId>();
  for (const c of owned) out.set(String(c._id), c._id);
  for (const g of granted) {
    const id = toObjectId(g);
    if (id) out.set(String(id), id);
  }
  return [...out.values()];
}

/** GET /protocol — 供前端展示设备该填什么地址 */
router.get("/v1/console/ci/central/protocol", (_req, res) => {
  ok(res, {
    name: "Class Widgets 2 Central Control",
    protocolVersion: 1,
    pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
    endpoints: {
      pair: "/api/v1/device/pair",
      sync: "/api/v1/device/sync",
      unpair: "/api/v1/device/unpair",
      diagnostics: "/api/v1/device/diagnostics",
    },
    commandTypes: [...COMMAND_TYPES],
    note: "设备侧插件尚未公开；本实现按 contracts/ 对齐，供拿到插件后直接接入。",
  });
});

/** POST /pairing-code — 给某个班级签发一次性配对码 */
router.post("/v1/console/ci/central/pairing-code", async (req, res) => {
  try {
    const cls = await ownedClass(req, res, req.body?.classId);
    if (!cls) return;

    const minutes = Math.min(Math.max(Number(req.body?.expiresInMinutes) || 15, 1), 1440);
    const code = generatePairingCode();
    const now = new Date();
    await req.db.collection(CC_PAIRING_CODES).insertOne({
      _id: new ObjectId(),
      userId: getUserId(req),
      classId: cls._id,
      codeHash: sha256Hex(code),
      createdAt: now,
      expiresAt: new Date(now.getTime() + minutes * 60 * 1000),
      consumedAt: null,
    });
    log(`[cw2] 为班级 ${cls.name || idStr(cls._id)} 签发配对码`, "info", "auth");
    ok(res, {
      code,
      classId: idStr(cls._id),
      className: cls.name || "",
      expiresAt: new Date(now.getTime() + minutes * 60 * 1000).toISOString(),
      expiresInMinutes: minutes,
    });
  } catch (e) {
    log(`[cw2/pairing-code] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/** GET /devices — 设备列表（含在离线判定与最近错误） */
router.get("/v1/console/ci/central/devices", async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return fail(res, 401, "请先登录");

    // （2026-12-12 20:54）改成按「能管理的班级」查，而不是只按 userId。
    // 设备文档里的 userId 是签发配对码的账号，子账号/受托人看不到自己的班。
    const manageable = await accessibleClassIds(req);
    const query: any = { classId: { $in: manageable } };
    if (req.query.classId) {
      const oid = toObjectId(req.query.classId);
      if (!oid) return fail(res, 400, "classId 非法");
      if (!manageable.some((c) => String(c) === String(oid))) return fail(res, 404, "班级不存在");
      query.classId = oid;
    }
    const devices = await req.db.collection(CC_DEVICES).find(query).sort({ createdAt: -1 }).toArray();
    const deviceClassIds = [...new Set(devices.map((d: any) => idStr(d.classId)).filter(Boolean))];
    const classes = await req.db
      .collection("ci_classes")
      .find({ _id: { $in: deviceClassIds.map((x) => new ObjectId(x)) } })
      .toArray();
    const nameOf = new Map(classes.map((c: any) => [idStr(c._id), c.name || ""]));

    const now = Date.now();
    const timeoutMs = DEVICE_ONLINE_TIMEOUT_SECONDS * 1000;
    ok(
      res,
      devices.map((d: any) => ({
        id: idStr(d._id),
        classId: idStr(d.classId),
        className: nameOf.get(idStr(d.classId)) || "",
        installationId: d.installationId || "",
        name: d.name || "",
        revoked: !!d.revoked,
        online: !d.revoked && d.lastSeen && now - new Date(d.lastSeen).getTime() < timeoutMs,
        lastSeen: d.lastSeen ? new Date(d.lastSeen).toISOString() : null,
        appVersion: d.appVersion || "",
        pluginVersion: d.pluginVersion || "",
        platform: d.platform || "",
        runtimeStatus: d.runtimeStatus || "",
        runtimeTitle: d.runtimeTitle || "",
        scheduleRevision: Number(d.scheduleRevision) || 0,
        policyRevision: Number(d.policyRevision) || 0,
        lastError: d.lastError || "",
      })),
    );
  } catch (e) {
    log(`[cw2/devices] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/** POST /devices/:id/revoke */
router.post("/v1/console/ci/central/devices/:id/revoke", async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return fail(res, 401, "请先登录");
    const oid = toObjectId(req.params.id);
    if (!oid) return fail(res, 400, "设备 ID 非法");
    const result = await req.db.collection(CC_DEVICES).updateOne(
      { _id: oid, userId },
      { $set: { revoked: true, updatedAt: new Date() } },
    );
    if (!result.matchedCount) return fail(res, 404, "设备不存在");
    ok(res);
  } catch (e) {
    log(`[cw2/revoke] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/** GET /preview/schedule?classId= — 只转换不发布，用来先看警告/错误 */
router.get("/v1/console/ci/central/preview/schedule", async (req, res) => {
  try {
    const cls = await ownedClass(req, res, req.query.classId);
    if (!cls) return;
    const { schedule, warnings, errors } = await deriveScheduleForClass(req.db, cls);
    ok(res, { schedule, warnings, errors });
  } catch (e) {
    log(`[cw2/preview] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/** GET /revisions?classId= — 当前已发布的课表/策略版本 */
router.get("/v1/console/ci/central/revisions", async (req, res) => {
  try {
    const cls = await ownedClass(req, res, req.query.classId);
    if (!cls) return;
    const revisions = await req.db.collection(CC_REVISIONS).find({ classId: cls._id }).toArray();
    const pick = (kind: string) => {
      const r = revisions.find((x: any) => x.kind === kind);
      return r ? { revision: Number(r.revision) || 0, updatedAt: new Date(r.updatedAt).toISOString() } : null;
    };
    ok(res, { schedule: pick("schedule"), policy: pick("policy") });
  } catch (e) {
    log(`[cw2/revisions] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/**
 * （2026-12-12 21:02）策略键表：控制台据此渲染表单。
 * 键名与分组来自 Class Widgets 2 的 configs.json（见 util/cw2_policy_schema.ts）。
 */
router.get("/v1/console/ci/central/policy-schema", (_req, res) => {
  ok(res, policySchema());
});

/** GET /policy?classId= — 当前生效的 CW2 策略（含已覆盖的键） */
router.get("/v1/console/ci/central/policy", async (req, res) => {
  try {
    const cls = await ownedClass(req, res, req.query.classId);
    if (!cls) return;
    const rev = await req.db.collection(CC_REVISIONS).findOne({ classId: cls._id, kind: "policy" });
    const data = rev?.data || { overrides: {}, locked_keys: [], schedule_readonly: true };
    ok(res, {
      revision: Number(rev?.revision) || 0,
      updatedAt: rev?.updatedAt ? new Date(rev.updatedAt).toISOString() : null,
      overrides: data.overrides || {},
      lockedKeys: Array.isArray(data.locked_keys) ? data.locked_keys : [],
      scheduleReadonly: data.schedule_readonly !== false,
      overrideGroups: groupOverrides(data.overrides || {}),
    });
  } catch (e) {
    log(`[cw2/policy/get] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/**
 * POST /publish/schedule
 * body: { classId, schedule? }
 * 不给 schedule 就按班级已关联的 ClassIsland 资源自动转换；给了就用给的（逃生舱）。
 */
router.post("/v1/console/ci/central/publish/schedule", async (req, res) => {
  try {
    const cls = await ownedClass(req, res, req.body?.classId);
    if (!cls) return;

    // （2026-12-13 17:14）校验与版本号推进统一走 util/cw2_publish.ts，
    // 和「课表保存后自动下发」用的是同一段逻辑，避免两处行为分叉。
    const r = await publishScheduleRevision(req.db, getUserId(req), cls, req.body?.schedule);
    if (!r.ok) return fail(res, 400, r.error);

    log(`[cw2] 班级 ${cls.name || idStr(cls._id)} 发布 CW2 课表 v${r.revision}`, "info", "auth");
    ok(res, { revision: r.revision, warnings: r.warnings });
  } catch (e) {
    log(`[cw2/publish/schedule] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/**
 * POST /publish/policy
 * body: { classId, policy?: {...}, cw2PolicyId? }
 *
 * 两种来源（二选一）：
 *   - `policy`：旧的内联形态，直接从 CW2 集控页的表单提交
 *   - `cw2PolicyId`：从策略库挑一份「策略（CW2）」资源发布
 * CW2 的策略键和 ClassIsland 的策略不是一套语义，所以这里不做自动转换。
 *（2026-12-13 17:34）新增 cw2PolicyId 来源。
 */
router.post("/v1/console/ci/central/publish/policy", async (req, res) => {
  try {
    const cls = await ownedClass(req, res, req.body?.classId);
    if (!cls) return;

    let policy = req.body?.policy;

    // 从策略库发布：先按可见性取资源，再拿它存的三段数据
    if (!policy && req.body?.cw2PolicyId) {
      const scope = await scopeOf(req);
      if (!scope) return fail(res, 401, "请先登录");
      const pid = String(req.body.cw2PolicyId);
      if (!ObjectId.isValid(pid)) return fail(res, 400, "策略 id 不合法");
      const doc = await req.db
        .collection("ci_cw2_policies")
        .findOne({ _id: new ObjectId(pid), ...visibleFilter(scope) });
      if (!doc) return fail(res, 404, "策略不存在或无权访问");
      policy = {
        overrides: doc.data?.overrides ?? {},
        locked_keys: doc.data?.locked_keys ?? [],
        schedule_readonly: doc.data?.schedule_readonly !== false,
      };
    }

    const errors = validateCw2Policy(policy);
    if (errors.length) return fail(res, 400, `策略未通过校验：${errors.slice(0, 5).join("；")}`);

    // （2026-12-12 20:58）再按 CW2 真实配置键表校验一遍：
    // 拒绝未知键、类型不符、枚举/范围越界，避免下发出去被设备端静默忽略。
    const valueErrors = validatePolicyOverrides(policy.overrides ?? {});
    if (valueErrors.length) return fail(res, 400, `策略未通过校验：${valueErrors.slice(0, 5).join("；")}`);

    const badLocked = (Array.isArray(policy.locked_keys) ? policy.locked_keys : []).filter(
      (k: string) => !isValidPolicyKey(k),
    );
    if (badLocked.length) return fail(res, 400, `锁定项格式不合法：${badLocked.slice(0, 3).join("、")}`);

    const current = await req.db.collection(CC_REVISIONS).findOne({ classId: cls._id, kind: "policy" });
    const revision = (Number(current?.revision) || 0) + 1;
    const now = new Date();
    await req.db.collection(CC_REVISIONS).updateOne(
      { classId: cls._id, kind: "policy" },
      {
        $set: {
          userId: getUserId(req),
          classId: cls._id,
          kind: "policy",
          revision,
          data: {
            overrides: policy.overrides ?? {},
            locked_keys: policy.locked_keys ?? [],
            schedule_readonly: policy.schedule_readonly ?? true,
          },
          updatedAt: now,
        },
        $setOnInsert: { _id: new ObjectId(), createdAt: now },
      },
      { upsert: true },
    );
    ok(res, { revision });
  } catch (e) {
    log(`[cw2/publish/policy] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/** POST /commands — 下发命令（班级级或设备级，二选一） */
router.post("/v1/console/ci/central/commands", async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return fail(res, 401, "请先登录");

    const body = req.body || {};
    const type = String(body.type || "");
    if (!COMMAND_TYPES.has(type)) return fail(res, 400, `不支持的命令类型：${type || "空"}`);

    const hasClass = !!body.classId;
    const hasDevice = !!body.deviceId;
    if (hasClass === hasDevice) return fail(res, 400, "classId 与 deviceId 必须且只能给一个");

    const payload = { ...(body.payload || {}) };
    if (type === "trigger_action") {
      const actionId = String(payload.action_id || "").trim();
      if (!actionId || actionId.length > 240) return fail(res, 400, "trigger_action 需要非空 action_id（≤240 字符）");
      payload.action_id = actionId;
    }
    if (type === "switch_schedule") {
      const name = String(payload.name || "").trim();
      if (!name) return fail(res, 400, "switch_schedule 需要 name");
      payload.name = name;
    }
    if (type === "apply_config") {
      const overrides = payload.overrides;
      if (!overrides || typeof overrides !== "object" || !Object.keys(overrides).length) {
        return fail(res, 400, "apply_config 需要非空的 overrides");
      }
      const valueErrors = validatePolicyOverrides(overrides);
      if (valueErrors.length) return fail(res, 400, `apply_config 的 overrides 未通过校验：${valueErrors.slice(0, 5).join("；")}`);
    }

    let classId: ObjectId | null = null;
    let deviceId: ObjectId | null = null;
    if (hasClass) {
      const cls = await ownedClass(req, res, body.classId);
      if (!cls) return;
      classId = cls._id;
    } else {
      deviceId = toObjectId(body.deviceId);
      if (!deviceId) return fail(res, 400, "deviceId 非法");
      const ids = await accessibleClassIds(req);
      const device = await req.db.collection(CC_DEVICES).findOne({
        _id: deviceId,
        classId: { $in: ids },
      });
      if (!device) return fail(res, 404, "设备不存在");
    }

    const expiresInSeconds = Math.min(Math.max(Number(body.expiresInSeconds) || 300, 10), 86400);
    const rolloutPercentage = Math.min(Math.max(Number(body.rolloutPercentage) || 100, 1), 100);
    const now = new Date();
    const cursor = await nextCommandCursor(req.db);
    const doc = {
      _id: new ObjectId(),
      cursor,
      userId,
      classId,
      deviceId,
      type,
      payload,
      createdAt: now,
      expiresAt: new Date(now.getTime() + expiresInSeconds * 1000),
      rolloutPercentage,
    };
    await req.db.collection(CC_COMMANDS).insertOne(doc);
    log(`[cw2] 下发命令 ${type}（cursor=${cursor}）`, "info", "auth");
    ok(res, { commandId: idStr(doc._id), cursor, expiresAt: doc.expiresAt.toISOString() });
  } catch (e) {
    log(`[cw2/commands] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

/** GET /commands?classId= — 最近命令及各设备回执汇总 */
router.get("/v1/console/ci/central/commands", async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return fail(res, 401, "请先登录");

    /*
     * （2026-12-12 21:50）列表改成按「能管理的班级」过滤，并且把设备级命令也算进来。
     * 原来 { userId } + classId 过滤会把两类命令漏掉：子账号的、以及只指定 deviceId
     * 没有 classId 的那类（它们只是队列里的 deviceId 目标）。
     */
    const manageable = await accessibleClassIds(req);
    const classFilter: any = { $in: manageable };
    let deviceIds: ObjectId[] = [];
    if (req.query.classId) {
      const oid = toObjectId(req.query.classId);
      if (!oid) return fail(res, 400, "classId 非法");
      if (!manageable.some((c) => String(c) === String(oid))) return fail(res, 404, "班级不存在");
      classFilter.$in = [oid];
      const devs = await req.db
        .collection(CC_DEVICES)
        .find({ classId: oid })
        .project({ _id: 1 })
        .toArray();
      deviceIds = devs.map((d: any) => d._id);
    }
    const query: any = {
      $or: [{ classId: classFilter }, { deviceId: { $in: deviceIds } }],
    };
    const commands = await req.db
      .collection(CC_COMMANDS)
      .find(query)
      .sort({ cursor: -1 })
      .limit(50)
      .toArray();

    const acks = await req.db
      .collection(CC_ACKS)
      .find({ commandId: { $in: commands.map((c: any) => c._id) } })
      .toArray();

    ok(
      res,
      commands.map((c: any) => {
        const own = acks.filter((a: any) => idStr(a.commandId) === idStr(c._id));
        const byStatus: Record<string, number> = {};
        for (const a of own) byStatus[a.status] = (byStatus[a.status] || 0) + 1;
        return {
          commandId: idStr(c._id),
          cursor: Number(c.cursor) || 0,
          type: c.type,
          payload: c.payload || {},
          classId: idStr(c.classId),
          deviceId: idStr(c.deviceId),
          createdAt: new Date(c.createdAt).toISOString(),
          expiresAt: new Date(c.expiresAt).toISOString(),
          expired: new Date(c.expiresAt).getTime() < Date.now(),
          rolloutPercentage: Number(c.rolloutPercentage ?? 100),
          ackCount: own.length,
          ackByStatus: byStatus,
        };
      }),
    );
  } catch (e) {
    log(`[cw2/commands/list] ${e}`, "error");
    fail(res, 500, "内部服务器错误");
  }
});

export default router;
