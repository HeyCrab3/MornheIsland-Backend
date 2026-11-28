/**
 * 管理端：账号治理。
 *
 * 能力：
 *  - 列表 / 搜索 / 状态筛选（带真实分页）
 *  - 账号详情（资产影响面 + 两步验证方式 + 最近登录）
 *  - 改状态：active / frozen（只读）/ banned（全拦，前端跳 /suspended）
 *  - 重置两步验证（清动态码 + 删掉所有通行密钥 + 恢复码一并作废 + 踢下线）
 *  - 强制下线（只吊销令牌，不动作状态）
 *  - 单个账号的登录/操作记录（分页）
 *
 * 判定与拦截都在 `util/account_status.ts` 的 accountGuard 里，这里只负责改数据。
 * 权限：JWT 里的 `admin === true`。没有单独的角色表 —— 现存账号里 admin 是手工置位的。
 *
 * 所有写操作都写 auth_logs（event=sensitive），因为这是「对别人账号的处置」，
 * 事后必须能回答「谁在什么时候动了谁、为什么」。
 */
import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../../util/log";
import { authLog } from "../../../util/auth_log";
import { revokeAllTokens } from "../../../util/token_guard";
import { checkReauth, rejectReauth } from "../../../util/reauth";
import {
  ACCOUNT_STATUSES,
  STATUS_LABELS,
  normalizeStatus,
  forgetAccountState,
  requireAdmin,
  type AccountStatus,
} from "../../../util/account_status";

const router = express.Router();

const WEBAUTHN_CREDENTIALS = "webauthn_credentials";
const AUTH_LOGS = "auth_logs";

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function statusOf(doc: any): AccountStatus {
  const raw = normalizeStatus(doc?.status);
  if (raw === "active") return "active";
  const exp = doc?.statusExpiresAt ? new Date(doc.statusExpiresAt).getTime() : 0;
  return exp && exp <= Date.now() ? "active" : raw;
}

/**
 * 账号在列表里的展示形态：去掉所有凭证类字段（passwordHash / mfaSecret /
 * mfaRecoveryCodes / tokenVersion 一律不出去）。
 */
function present(doc: any, extra?: { lastLoginAt?: Date | null; passkeyCount?: number }) {
  const status = statusOf(doc);
  const passkeys = extra?.passkeyCount ?? 0;
  return {
    _id: String(doc._id),
    userName: doc.userName || "",
    subAccountLogin: doc.subAccountLogin || null,
    isSubAccount: !!doc.isSubAccount,
    parentId: doc.parentId ? String(doc.parentId) : null,
    isDelegate: !!doc.isDelegate,
    admin: !!doc.admin,
    status,
    statusLabel: STATUS_LABELS[status],
    statusReason: status === "active" ? "" : String(doc.statusReason || ""),
    statusAt: doc.statusAt || null,
    statusExpiresAt: doc.statusExpiresAt || null,
    // 「两步验证是否开启」是并联判定：TOTP 或通行密钥任一存在即开启
    totpEnabled: !!doc.mfaEnabled,
    passkeyCount: passkeys,
    mfaEnabled: !!doc.mfaEnabled || passkeys > 0,
    createdAt: doc.createdAt || doc._id?.getTimestamp?.() || null,
    lastLoginAt: extra?.lastLoginAt || doc.lastLoginAt || null,
  };
}

/** 一批账号的「最近一次成功登录」与「通行密钥数量」，两次聚合搞定 */
async function publicInfo(db: any, ids: string[]) {
  const lastLogin = new Map<string, Date>();
  const passkeys = new Map<string, number>();
  if (!ids.length) return { lastLogin, passkeys };
  try {
    const [logRows, keyRows] = await Promise.all([
      db
        .collection(AUTH_LOGS)
        .aggregate([
          { $match: { userId: { $in: ids }, event: "login", success: true } },
          { $group: { _id: "$userId", last: { $max: "$at" } } },
        ])
        .toArray(),
      db
        .collection(WEBAUTHN_CREDENTIALS)
        .aggregate([{ $match: { userId: { $in: ids } } }, { $group: { _id: "$userId", n: { $sum: 1 } } }])
        .toArray(),
    ]);
    for (const r of logRows) lastLogin.set(String(r._id), r.last);
    for (const r of keyRows) passkeys.set(String(r._id), r.n);
  } catch (e) {
    log(`[admin/accounts] 聚合登录信息失败 ${e}`, "warn", "auth");
  }
  return { lastLogin, passkeys };
}

/** 某个账号名下的班级 ID 列表 */
async function classIdsOf(db: any, userId: string) {
  const rows = await db.collection("ci_classes").find({ userId: new ObjectId(userId) }).project({ _id: 1 }).toArray();
  return rows.map((r: any) => r._id);
}

/** GET /v1/console/admin/accounts —— 搜索 / 筛选 / 分页 */
router.get("/v1/console/admin/accounts", requireAdmin, async (req: any, res: any) => {
  try {
    const q = String(req.query?.q || "").trim();
    const statusFilter = String(req.query?.status || "").trim();
    const page = Math.max(1, Number(req.query?.page) || 1);
    const limit = Math.min(100, Math.max(10, Number(req.query?.limit) || 20));

    const filter: any = {};
    const and: any[] = [];
    if (q) {
      const or: any[] = [
        { userName: { $regex: escapeRegex(q), $options: "i" } },
        { subAccountLogin: { $regex: escapeRegex(q), $options: "i" } },
        { subAccountName: { $regex: escapeRegex(q), $options: "i" } },
      ];
      if (/^[0-9a-f]{24}$/i.test(q)) or.push({ _id: new ObjectId(q) });
      and.push({ $or: or });
    }

    // 状态筛选要用「生效中的状态」而不是原始字段，所以带上过期时间一起算
    if (statusFilter === "active") {
      and.push({
        $or: [{ status: { $in: [null, "active"] } }, { statusExpiresAt: { $lte: new Date() } }],
      });
    } else if (statusFilter === "frozen" || statusFilter === "banned") {
      and.push({ status: statusFilter });
      and.push({
        $or: [{ statusExpiresAt: null }, { statusExpiresAt: { $exists: false } }, { statusExpiresAt: { $gt: new Date() } }],
      });
    }
    if (and.length) filter.$and = and;

    const sortKey = String(req.query?.sort || "createdAt");
    const sortDir = String(req.query?.dir || "desc") === "asc" ? 1 : -1;
    const sort: any =
      sortKey === "userName" ? { userName: sortDir } : sortKey === "_id" ? { _id: sortDir } : { _id: sortDir };

    const coll = req.db.collection("user");
    const total = await coll.countDocuments(filter);
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    const docs = await coll
      .find(filter)
      .project({
        userName: 1, subAccountLogin: 1, subAccountName: 1,
        isSubAccount: 1, parentId: 1, isDelegate: 1, admin: 1,
        status: 1, statusReason: 1, statusAt: 1, statusExpiresAt: 1,
        mfaEnabled: 1, createdAt: 1, lastLoginAt: 1,
      })
      .sort(sort)
      .skip((safePage - 1) * limit)
      .limit(limit)
      .toArray();

    const ids = docs.map((d: any) => String(d._id));
    const { lastLogin, passkeys } = await publicInfo(req.db, ids);

    // 各状态的真实数量（不受筛选影响，供顶部统计卡使用）
    const counts = { active: 0, frozen: 0, banned: 0, total: 0 };
    const all = await coll.find({}).project({ status: 1, statusExpiresAt: 1 }).toArray();
    counts.total = all.length;
    for (const d of all) counts[statusOf(d)] += 1;

    res.json({
      code: 0,
      msg: "ok",
      data: {
        total,
        page: safePage,
        limit,
        pages,
        counts,
        statusOptions: ACCOUNT_STATUSES.map((s) => ({ value: s, label: STATUS_LABELS[s] })),
        accounts: docs.map((d: any) =>
          present(d, { lastLoginAt: lastLogin.get(String(d._id)) || null, passkeyCount: passkeys.get(String(d._id)) || 0 })
        ),
      },
    });
  } catch (e) {
    log(`[admin/accounts] 列表失败 ${e}`, "error", "auth");
    res.json({ code: 500, msg: "查询失败：" + e });
  }
});

/** GET /v1/console/admin/accounts/:id —— 单个账号详情（含影响面） */
router.get("/v1/console/admin/accounts/:id", requireAdmin, async (req: any, res: any) => {
  try {
    const id = String(req.params.id || "");
    if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "账号 ID 格式不正确" });
    const oid = new ObjectId(id);
    const doc = await req.db.collection("user").findOne({ _id: oid });
    if (!doc) return res.json({ code: 404, msg: "账号不存在" });

    const classIds = await classIdsOf(req.db, id);
    const [planCount, layoutCount, subjectsCount, policyCount, deviceCount, recent] = await Promise.all([
      req.db.collection("ci_classplans").countDocuments({ userId: oid }),
      req.db.collection("ci_timelayouts").countDocuments({ userId: oid }),
      req.db.collection("ci_subjects").countDocuments({ userId: oid }),
      req.db.collection("ci_policies").countDocuments({ userId: oid }),
      classIds.length ? req.db.collection("ci_clients").countDocuments({ classId: { $in: classIds } }) : 0,
      req.db.collection(AUTH_LOGS).find({ userId: id }).sort({ at: -1 }).limit(10).toArray(),
    ]);
    const info = await publicInfo(req.db, [id]);
    const passkeyList = await req.db
      .collection(WEBAUTHN_CREDENTIALS)
      .find({ userId: id })
      .project({ name: 1, createdAt: 1, lastUsedAt: 1, counter: 1 })
      .toArray();

    res.json({
      code: 0,
      msg: "ok",
      data: {
        account: present(doc, {
          lastLoginAt: info.lastLogin.get(id) || null,
          passkeyCount: passkeyList.length,
        }),
        assets: {
          classes: classIds.length,
          classplans: planCount,
          timelayouts: layoutCount,
          subjects: subjectsCount,
          policies: policyCount,
          devices: deviceCount,
        },
        passkeys: passkeyList.map((p: any) => ({
          _id: String(p._id),
          name: p.name || "未命名",
          createdAt: p.createdAt || null,
          lastUsedAt: p.lastUsedAt || null,
        })),
        recoveryCodesLeft: Array.isArray(doc.mfaRecoveryCodes) ? doc.mfaRecoveryCodes.length : 0,
        recentEvents: recent,
      },
    });
  } catch (e) {
    log(`[admin/accounts] 详情失败 ${e}`, "error", "auth");
    res.json({ code: 500, msg: "查询失败：" + e });
  }
});

/** GET /v1/console/admin/accounts/:id/logs —— 单个账号的登录/操作记录（分页） */
router.get("/v1/console/admin/accounts/:id/logs", requireAdmin, async (req: any, res: any) => {
  try {
    const id = String(req.params.id || "");
    if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "账号 ID 格式不正确" });
    const page = Math.max(1, Number(req.query?.page) || 1);
    const limit = Math.min(200, Math.max(10, Number(req.query?.limit) || 20));
    const filter: any = { userId: id };
    const event = String(req.query?.event || "").trim();
    if (event) filter.event = event;

    const coll = req.db.collection(AUTH_LOGS);
    const total = await coll.countDocuments(filter);
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    const logs = await coll
      .find(filter)
      .sort({ at: -1 })
      .skip((safePage - 1) * limit)
      .limit(limit)
      .toArray();

    res.json({ code: 0, msg: "ok", data: { total, page: safePage, limit, pages, logs } });
  } catch (e) {
    log(`[admin/accounts] 登录记录失败 ${e}`, "error", "auth");
    res.json({ code: 500, msg: "查询失败：" + e });
  }
});

/**
 * POST /v1/console/admin/accounts/:id/status —— 改账号状态
 * body: { status: "active" | "frozen" | "banned", reason?: string, expiresInHours?: number }
 */
router.post("/v1/console/admin/accounts/:id/status", requireAdmin, async (req: any, res: any) => {
  try {
    const id = String(req.params.id || "");
    if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "账号 ID 格式不正确" });
    const oid = new ObjectId(id);

    // 冻结/封禁的破坏力等同「删除学校」，先过身份复核
    if (!checkReauth(req).ok) {
      return rejectReauth(res, "冻结或封禁账号需要先通过两步验证");
    }

    // 不允许改自己的状态：唯一的管理员把自己封了，就没人能解开了
    if (String(req.auth?.userId) === id) {
      return res.json({ code: 400, msg: "不能修改自己的账号状态" });
    }

    const status = normalizeStatus(req.body?.status);
    if (!(ACCOUNT_STATUSES as readonly string[]).includes(String(req.body?.status || ""))) {
      return res.json({ code: 400, msg: `状态只能是 ${ACCOUNT_STATUSES.join(" / ")}` });
    }

    const reason = String(req.body?.reason || "").trim().slice(0, 200);
    if (status !== "active" && !reason) {
      return res.json({ code: 400, msg: "冻结或封禁时必须填写原因" });
    }

    const hours = Number(req.body?.expiresInHours);
    const expiresAt =
      status !== "active" && Number.isFinite(hours) && hours > 0
        ? new Date(Date.now() + Math.min(hours, 24 * 365) * 3600 * 1000)
        : null;

    const target = await req.db.collection("user").findOne({ _id: oid }, { projection: { userName: 1 } });
    if (!target) return res.json({ code: 404, msg: "账号不存在" });

    await req.db.collection("user").updateOne(
      { _id: oid },
      {
        $set: {
          status,
          statusReason: status === "active" ? "" : reason,
          statusAt: new Date(),
          statusBy: String(req.auth?.userId || ""),
          statusExpiresAt: expiresAt,
        },
      }
    );

    // 缓存必须立刻失效，否则最长 15 秒内状态不生效
    forgetAccountState(id);

    await authLog(
      req.db,
      {
        userId: id,
        userName: String(target.userName || ""),
        event: "sensitive",
        success: true,
        detail:
          `管理端将账号状态改为「${STATUS_LABELS[status]}」` +
          (reason ? `，原因：${reason}` : "") +
          (expiresAt ? `，到期：${expiresAt.toISOString()}` : ""),
      },
      req
    );

    log(
      `[admin] ${req.auth?.userName || req.auth?.userId} 把 ${target.userName}(${id}) 设为 ${status}` +
        (reason ? `（${reason}）` : ""),
      "warn",
      "auth"
    );

    res.json({
      code: 0,
      msg: status === "active" ? "已恢复正常" : status === "frozen" ? "已冻结（只读）" : "已封禁",
      data: { _id: id, status, statusLabel: STATUS_LABELS[status], reason, expiresAt },
    });
  } catch (e) {
    log(`[admin/accounts] 改状态失败 ${e}`, "error", "auth");
    res.json({ code: 500, msg: "操作失败：" + e });
  }
});

/**
 * POST /v1/console/admin/accounts/:id/reset-mfa —— 重置两步验证
 *
 * 场景：用户手机丢了、验证器没了、唯一的通行密钥所在设备坏了。
 * 目前没有自助找回，只能由管理员核验身份后重置。
 *
 * 做什么：清掉 TOTP 密钥与恢复码、删除该账号名下所有通行密钥、踢掉所有会话。
 * 为什么踢会话：否则「换了新手机的那一方」和「还拿着旧令牌的人」会同时在线，
 * 重置的安全性就无从谈起。
 */
router.post("/v1/console/admin/accounts/:id/reset-mfa", requireAdmin, async (req: any, res: any) => {
  try {
    const id = String(req.params.id || "");
    if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "账号 ID 格式不正确" });
    const oid = new ObjectId(id);

    // 重置两步验证等于把该账号退回「只凭令牌就能进」，属于降级安全，必须复核
    if (!checkReauth(req).ok) {
      return rejectReauth(res, "重置别人的两步验证需要先通过两步验证");
    }

    if (String(req.auth?.userId) === id) {
      return res.json({ code: 400, msg: "不能对自己使用这个操作，请到「账号安全」自助管理" });
    }

    const target = await req.db.collection("user").findOne({ _id: oid }, { projection: { userName: 1, mfaEnabled: 1 } });
    if (!target) return res.json({ code: 404, msg: "账号不存在" });

    const keyRes = await req.db.collection(WEBAUTHN_CREDENTIALS).deleteMany({ userId: id });
    await req.db.collection("user").updateOne(
      { _id: oid },
      {
        $set: { mfaEnabled: false, mfaEnabledAt: null },
        $unset: {
          mfaSecret: "",
          mfaPendingSecret: "",
          mfaPendingRecoveryCodes: "",
          mfaRecoveryCodes: "",
          mfaLastStep: "",
        },
      }
    );
    await revokeAllTokens(req.db, id);

    const reason = String(req.body?.reason || "").trim().slice(0, 200);
    await authLog(
      req.db,
      {
        userId: id,
        userName: String(target.userName || ""),
        event: "mfa_disable",
        success: true,
        detail:
          `管理端重置了两步验证（删除通行密钥 ${keyRes.deletedCount || 0} 把，动态码已关闭，会话已全部失效）` +
          (reason ? `，原因：${reason}` : ""),
      },
      req
    );

    res.json({
      code: 0,
      msg: "已重置两步验证，该账号的所有登录会话已失效",
      data: { removedPasskeys: keyRes.deletedCount || 0 },
    });
  } catch (e) {
    log(`[admin/accounts] 重置两步验证失败 ${e}`, "error", "auth");
    res.json({ code: 500, msg: "操作失败：" + e });
  }
});

/** POST /v1/console/admin/accounts/:id/logout —— 强制下线（不动状态） */
router.post("/v1/console/admin/accounts/:id/logout", requireAdmin, async (req: any, res: any) => {
  try {
    const id = String(req.params.id || "");
    if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "账号 ID 格式不正确" });
    const oid = new ObjectId(id);

    // 强制下线会把对方正在跑的所有会话打断，同样属于敏感操作
    if (!checkReauth(req).ok) {
      return rejectReauth(res, "强制下线别人的会话需要先通过两步验证");
    }

    if (String(req.auth?.userId) === id) return res.json({ code: 400, msg: "不能对自己使用这个操作" });

    const target = await req.db.collection("user").findOne({ _id: oid }, { projection: { userName: 1 } });
    if (!target) return res.json({ code: 404, msg: "账号不存在" });

    await revokeAllTokens(req.db, id);
    await authLog(
      req.db,
      {
        userId: id,
        userName: String(target.userName || ""),
        event: "token_revoke",
        success: true,
        detail: "管理端强制下线了该账号的全部会话",
      },
      req
    );

    res.json({ code: 0, msg: "已强制下线该账号的全部会话", data: {} });
  } catch (e) {
    log(`[admin/accounts] 强制下线失败 ${e}`, "error", "auth");
    res.json({ code: 500, msg: "操作失败：" + e });
  }
});

export default router;
