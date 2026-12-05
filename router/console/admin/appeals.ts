/**
 * 管理端：账号申诉处理（2026-12-05）。
 *
 * 背景：`util/account_status.ts` 的封禁文案一直写着「可以提出上诉」，但此前既没有
 * 申诉入口，也没有处理台 —— 用户被封之后除了等就是去群里喊人。现在补上闭环：
 *
 *   被封/冻结 → /suspended 提交申诉 → 这里能看到 → 批准恢复 / 驳回并回话
 *
 * 两个刻意的决定：
 * 1. **批准才改状态，驳回不改**。驳回只是「说明理由并结案」，账号继续维持原状态；
 *    想解封另一个入口在 admin/accounts 的改状态接口，职责不重叠。
 * 2. 处理动作要过 `checkReauth`（敏感操作二次验证），并写 auth_logs —— 这是
 *    「对别人账号的处置」，事后必须能回答「谁批的、什么时候、给了什么理由」。
 */
import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../../util/log";
import { authLog } from "../../../util/auth_log";
import { checkReauth, rejectReauth } from "../../../util/reauth";
import { STATUS_LABELS, forgetAccountState, normalizeStatus, requireAdmin } from "../../../util/account_status";
import { ACCOUNT_APPEALS } from "../../user/status";

const router = express.Router();

const MAX_PAGE = 50;

function shape(d: any) {
  return {
    _id: String(d._id),
    userId: String(d.userId),
    userName: d.userName || "",
    message: d.message || "",
    contact: d.contact || "",
    state: d.state,
    reply: d.reply || "",
    statusAtAppeal: d.statusAtAppeal || "active",
    statusLabelAtAppeal: STATUS_LABELS[normalizeStatus(d.statusAtAppeal)] || d.statusAtAppeal,
    statusReasonAtAppeal: d.statusReasonAtAppeal || "",
    createdAt: d.at || d.createdAt || null,
    handledAt: d.handledAt || null,
    handledByName: d.handledByName || "",
  };
}

/**
 * GET /v1/console/admin/appeals?state=pending|approved|rejected|all&page=1&pageSize=20
 * 同时返回账号**当前**状态，方便判断「申诉时是封禁，现在已经被别人解了」这类情况。
 */
router.get("/v1/console/admin/appeals", requireAdmin, async (req: any, res: any) => {
  try {
    const state = String(req.query?.state || "pending").trim();
    const page = Math.max(1, Number(req.query?.page) || 1);
    const pageSize = Math.min(MAX_PAGE, Math.max(1, Number(req.query?.pageSize) || 20));

    const filter: any = {};
    if (state !== "all") filter.state = state;

    const coll = req.db.collection(ACCOUNT_APPEALS);
    const total = await coll.countDocuments(filter);
    const list = await coll
      .find(filter, { sort: { at: -1 }, skip: (page - 1) * pageSize, limit: pageSize })
      .toArray();

    // 批量取账号当前状态，避免逐条查库
    const ids = ([...new Set(list.map((d: any) => String(d.userId)))] as string[])
      .filter((s) => ObjectId.isValid(s))
      .map((s) => new ObjectId(s));
    const users = ids.length
      ? await req.db
          .collection("user")
          .find(
            { _id: { $in: ids } },
            { projection: { userName: 1, status: 1, statusReason: 1, statusExpiresAt: 1 } },
          )
          .toArray()
      : [];
    const now = Date.now();
    const currentOf = new Map<string, any>();
    for (const u of users) {
      const raw = normalizeStatus(u.status);
      const exp = u.statusExpiresAt ? new Date(u.statusExpiresAt).getTime() : 0;
      const expired = exp > 0 && exp <= now;
      const status = expired ? "active" : raw;
      currentOf.set(String(u._id), {
        userName: u.userName || "",
        status,
        statusLabel: STATUS_LABELS[status],
        statusReason: status === "active" ? "" : String(u.statusReason || ""),
      });
    }

    const counts = {
      pending: await coll.countDocuments({ state: "pending" }),
      approved: await coll.countDocuments({ state: "approved" }),
      rejected: await coll.countDocuments({ state: "rejected" }),
      all: await coll.countDocuments({}),
    };

    return res.json({
      code: 0,
      msg: "ok",
      data: {
        total,
        page,
        pageSize,
        counts,
        appeals: list.map((d: any) => ({ ...shape(d), current: currentOf.get(String(d.userId)) || null })),
      },
    });
  } catch (e) {
    log(`读取申诉列表失败：${e}`, "error", "auth");
    return res.json({ code: 500, msg: "读取申诉列表失败" });
  }
});

/**
 * POST /v1/console/admin/appeals/:id/handle
 * body: { action: "approve" | "reject", reply?: string }
 *
 * approve：把账号恢复为 active（清理由、清到期），申诉标记 approved。
 * reject ：只结案并记录理由，账号状态不动。
 */
router.post("/v1/console/admin/appeals/:id/handle", requireAdmin, async (req: any, res: any) => {
  try {
    if (!checkReauth(req).ok) return rejectReauth(res, "处理申诉需要重新验证账户");

    const id = String(req.params?.id || "");
    if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "申诉不存在" });

    const action = String(req.body?.action || "");
    if (action !== "approve" && action !== "reject") {
      return res.json({ code: 400, msg: "action 只能是 approve 或 reject" });
    }
    const reply = String(req.body?.reply ?? "").trim().slice(0, 1000);

    const appeal = await req.db.collection(ACCOUNT_APPEALS).findOne({ _id: new ObjectId(id) });
    if (!appeal) return res.json({ code: 404, msg: "申诉不存在" });
    if (appeal.state !== "pending") {
      return res.json({ code: 409, msg: "这条申诉已经处理过了" });
    }

    const now = new Date();
    await req.db.collection(ACCOUNT_APPEALS).updateOne(
      { _id: appeal._id },
      {
        $set: {
          state: action === "approve" ? "approved" : "rejected",
          reply,
          handledBy: String(req.auth?.userId || ""),
          handledByName: req.auth?.userName || "",
          handledAt: now,
        },
      },
    );

    let restored = false;
    if (action === "approve" && ObjectId.isValid(String(appeal.userId))) {
      const r = await req.db.collection("user").updateOne(
        { _id: new ObjectId(String(appeal.userId)) },
        {
          $set: {
            status: "active",
            statusReason: "",
            statusAt: now,
            statusBy: String(req.auth?.userId || ""),
            statusExpiresAt: null,
          },
        },
      );
      restored = r.modifiedCount > 0;
      // 状态缓存必须立刻失效，否则最长 15 秒内用户仍看到「已封禁」
      forgetAccountState(String(appeal.userId));
    }

    await authLog(
      req.db,
      {
        userId: String(req.auth?.userId || ""),
        userName: req.auth?.userName || "",
        event: "sensitive",
        detail:
          `处理账号申诉：${action === "approve" ? "批准恢复" : "驳回"}` +
          `（${appeal.userName || appeal.userId}）` +
          (reply ? `，回复：${reply.slice(0, 80)}` : ""),
        target: { appealId: id, userId: String(appeal.userId), restored },
      },
      req,
    ).catch(() => null);

    log(
      `[appeal] ${req.auth?.userName} ${action === "approve" ? "批准" : "驳回"} ${appeal.userName || appeal.userId} 的申诉`,
      "warn",
      "auth",
    );

    return res.json({
      code: 0,
      msg: action === "approve" ? (restored ? "已恢复账号" : "申诉已批准，但账号恢复失败") : "已驳回",
      data: { restored, appeal: { ...shape(appeal), state: action === "approve" ? "approved" : "rejected", reply } },
    });
  } catch (e) {
    log(`处理申诉失败：${e}`, "error", "auth");
    return res.json({ code: 500, msg: "处理申诉失败" });
  }
});

export default router;
