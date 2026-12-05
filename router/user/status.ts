/**
 * 账号状态中心（2026-12-05）。
 *
 * 为什么单独开一个路由：`/suspended` 页面原来只能猜自己的处境 —— 它调
 * `/v1/user/auth`，而封禁状态下那条路径也被 accountGuard 拦住，于是前端拿到
 * 95000001 之后一律 `location.href = '/login'`，被封的人反而被弹去登录页。
 *
 * 这里的三个端点都在 `util/account_status.ts` 的 BANNED_ALLOW 白名单里，因此
 * **封禁账号也能调用**：看自己为什么被封、封到什么时候、提交申诉、查申诉进度。
 *
 * 申诉是给人看的，不是给机器看的：一条申诉带原话、联系方式、当时的账号状态快照。
 * 状态被改动时如果没写快照，事后就再也说不清「他是在什么状态下申诉的」。
 */
import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../util/log";
import { authLog } from "../../util/auth_log";
import { STATUS_LABELS, readAccountState } from "../../util/account_status";

const router = express.Router();

export const ACCOUNT_APPEALS = "account_appeals";

/** 申诉正文长度：太短说不清，太长后台看不过来 */
const MIN_MESSAGE = 10;
const MAX_MESSAGE = 2000;
const MAX_CONTACT = 120;
/** 一天最多三条，防止把申诉当聊天窗口 */
const DAILY_LIMIT = 3;

let indexed = false;

async function ensureIndexes(db: any) {
  if (indexed) return;
  indexed = true;
  try {
    await db.collection(ACCOUNT_APPEALS).createIndex({ userId: 1, at: -1 });
    await db.collection(ACCOUNT_APPEALS).createIndex({ state: 1, at: -1 });
  } catch (e) {
    indexed = false;
    log(`创建申诉索引失败：${e}`, "warn", "auth");
  }
}

function shapeAppeal(d: any) {
  return {
    _id: String(d._id),
    state: d.state,
    message: d.message,
    contact: d.contact || "",
    reply: d.reply || "",
    statusAtAppeal: d.statusAtAppeal || "active",
    statusReasonAtAppeal: d.statusReasonAtAppeal || "",
    createdAt: d.at || d.createdAt || null,
    handledAt: d.handledAt || null,
    handledByName: d.handledByName || "",
  };
}

/**
 * GET /v1/user/status —— 我现在是什么状态？
 * 前端 /suspended 与设置页都用它，封禁/冻结/正常三种情况都能调。
 */
router.get("/v1/user/status", async (req: any, res: any) => {
  try {
    const userId = String(req.auth?.userId || "");
    if (!userId) return res.json({ code: 401, msg: "请先登录" });

    // 不吃 accountGuard 的 15 秒缓存：用户点「重新检查」时期望立刻看到变化
    const state = await readAccountState(req.db, userId).catch(() => null);
    const live = state || { status: "active", reason: "", at: null, expiresAt: null };

    const doc = ObjectId.isValid(userId)
      ? await req.db
          .collection("user")
          .findOne(
            { _id: new ObjectId(userId) },
            { projection: { userName: 1, isSubAccount: 1, parentId: 1, createdAt: 1 } },
          )
      : null;

    const pending = await req.db
      .collection(ACCOUNT_APPEALS)
      .findOne({ userId, state: "pending" }, { sort: { at: -1 } });

    const lastHandled = await req.db
      .collection(ACCOUNT_APPEALS)
      .findOne({ userId, state: { $in: ["approved", "rejected"] } }, { sort: { handledAt: -1 } });

    return res.json({
      code: 0,
      msg: "ok",
      data: {
        userId,
        userName: doc?.userName || req.auth?.userName || "",
        // 子账户的封禁是跟着主账号走的，文案上要说清楚，否则他会去找自己的「管理员」
        isSubAccount: doc?.isSubAccount === true,
        status: live.status,
        statusLabel: STATUS_LABELS[live.status] || live.status,
        reason: live.reason || "",
        at: live.at || null,
        expiresAt: live.expiresAt || null,
        // 有未结申诉时前端要把表单换成「已提交，等待处理」
        pendingAppeal: pending ? shapeAppeal(pending) : null,
        lastAppeal: lastHandled ? shapeAppeal(lastHandled) : null,
        appealsAllowed: live.status !== "active",
      },
    });
  } catch (e) {
    log(`读取账号状态失败：${e}`, "error", "auth");
    return res.json({ code: 500, msg: "读取账号状态失败，请稍后再试" });
  }
});

/** GET /v1/user/appeals —— 我的申诉记录（最多 20 条） */
router.get("/v1/user/appeals", async (req: any, res: any) => {
  try {
    const userId = String(req.auth?.userId || "");
    if (!userId) return res.json({ code: 401, msg: "请先登录" });
    await ensureIndexes(req.db);
    const list = await req.db
      .collection(ACCOUNT_APPEALS)
      .find({ userId }, { sort: { at: -1 }, limit: 20 })
      .toArray();
    return res.json({ code: 0, msg: "ok", data: { appeals: list.map(shapeAppeal) } });
  } catch (e) {
    log(`读取申诉记录失败：${e}`, "error", "auth");
    return res.json({ code: 500, msg: "读取申诉记录失败" });
  }
});

/**
 * POST /v1/user/appeal —— 提交申诉
 * body: { message: string, contact?: string }
 *
 * 只有被封禁/冻结的账号可以提交；正常账号提交会被拒（否则这里就成了意见箱）。
 */
router.post("/v1/user/appeal", async (req: any, res: any) => {
  try {
    const userId = String(req.auth?.userId || "");
    if (!userId) return res.json({ code: 401, msg: "请先登录" });
    await ensureIndexes(req.db);

    const state = await readAccountState(req.db, userId).catch(() => null);
    const status = state?.status || "active";
    if (status === "active") {
      return res.json({ code: 400, msg: "你的账号状态正常，不需要申诉。" });
    }

    const message = String(req.body?.message ?? "").trim();
    const contact = String(req.body?.contact ?? "").trim().slice(0, MAX_CONTACT);
    if (message.length < MIN_MESSAGE) {
      return res.json({ code: 400, msg: `请把情况写清楚一点（至少 ${MIN_MESSAGE} 个字）。` });
    }
    if (message.length > MAX_MESSAGE) {
      return res.json({ code: 400, msg: `申诉内容最多 ${MAX_MESSAGE} 个字。` });
    }

    const pending = await req.db.collection(ACCOUNT_APPEALS).findOne({ userId, state: "pending" });
    if (pending) {
      return res.json({
        code: 409,
        msg: "你已经有一条申诉在等待处理，请耐心等一会儿。",
        data: { appeal: shapeAppeal(pending) },
      });
    }

    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const recent = await req.db
      .collection(ACCOUNT_APPEALS)
      .countDocuments({ userId, at: { $gte: since } });
    if (recent >= DAILY_LIMIT) {
      return res.json({ code: 429, msg: "今天提交的申诉有点多，明天再来吧。" });
    }

    const doc = {
      _id: new ObjectId(),
      userId,
      userName: req.auth?.userName || "",
      message,
      contact,
      // 快照：申诉当时的账号状态与理由。后台处理后如果状态变了，这里仍然保留原始依据
      statusAtAppeal: status,
      statusReasonAtAppeal: state?.reason || "",
      state: "pending" as const,
      reply: "",
      handledBy: null,
      handledByName: "",
      handledAt: null,
      at: new Date(),
      ts: Date.now(),
    };
    await req.db.collection(ACCOUNT_APPEALS).insertOne(doc);

    await authLog(
      req.db,
      {
        userId,
        userName: req.auth?.userName || "",
        event: "sensitive",
        detail: `提交账号申诉（当前状态：${STATUS_LABELS[status]}）`,
        target: { appealId: String(doc._id) },
      },
      req,
    ).catch(() => null);

    log(`[appeal] ${req.auth?.userName || userId} 提交申诉（${status}）`, "warn", "auth");
    return res.json({ code: 0, msg: "申诉已提交，我们会尽快处理。", data: { appeal: shapeAppeal(doc) } });
  } catch (e) {
    log(`提交申诉失败：${e}`, "error", "auth");
    return res.json({ code: 500, msg: "提交申诉失败，请稍后再试" });
  }
});

export default router;
