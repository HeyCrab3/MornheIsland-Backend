/**
 * 管理端：全站认证 / 敏感操作审计查询。
 *
 * 与 `/v1/console/admin/accounts/:id/logs` 的区别：那个是「看一个人」，
 * 这个是「看全站」——用于回答「最近有没有异常登录」「某个 IP 是不是在撞库」
 * 「谁在什么时候动了别人的账号」。
 *
 * 数据源只有 `auth_logs`（长期保留，不设 TTL）。分页用 `at` 倒序 + skip/limit，
 * 因为集合量级是万级以内；真到百万级再改成 `_id` 游标。
 */
import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../../util/log";
import { requireAdmin } from "../../../util/account_status";

const router = express.Router();
const AUTH_LOGS = "auth_logs";

const EVENT_LABELS: Record<string, string> = {
  login: "登录成功",
  login_fail: "登录失败",
  logout: "退出登录",
  reauth: "敏感操作复核",
  reauth_fail: "复核失败",
  token_revoke: "令牌吊销",
  sensitive: "敏感操作",
  mfa_enable: "开启两步验证",
  mfa_disable: "关闭两步验证",
  mfa_fail: "动态码错误",
};

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 解析 "2026-11-21" 或 ISO 时间；空值返回 null */
function parseTime(v: any): Date | null {
  const s = String(v || "").trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** GET /v1/console/admin/audit —— 全站审计日志 */
router.get("/v1/console/admin/audit", requireAdmin, async (req: any, res: any) => {
  try {
    const page = Math.max(1, Number(req.query?.page) || 1);
    const limit = Math.min(200, Math.max(10, Number(req.query?.limit) || 30));
    const filter: any = {};
    const and: any[] = [];

    const q = String(req.query?.q || "").trim();
    if (q) {
      const or: any[] = [
        { userName: { $regex: escapeRegex(q), $options: "i" } },
        { ip: { $regex: escapeRegex(q), $options: "i" } },
        { detail: { $regex: escapeRegex(q), $options: "i" } },
      ];
      if (/^[0-9a-f]{24}$/i.test(q)) {
        or.push({ userId: q });
        or.push({ _id: new ObjectId(q) });
      }
      and.push({ $or: or });
    }

    const event = String(req.query?.event || "").trim();
    if (event) and.push({ event });

    const success = String(req.query?.success || "").trim();
    if (success === "1") and.push({ success: true });
    if (success === "0") and.push({ success: false });

    const onlyNewIp = String(req.query?.newIp || "").trim();
    if (onlyNewIp === "1") and.push({ newIp: true });

    const from = parseTime(req.query?.from);
    const to = parseTime(req.query?.to);
    const atRange: any = {};
    if (from) atRange.$gte = from;
    if (to) {
      // 只给日期时把整天算进去
      const endOfDay = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.to).trim());
      atRange.$lte = endOfDay ? new Date(to.getTime() + 24 * 3600 * 1000 - 1) : to;
    }
    if (Object.keys(atRange).length) and.push({ at: atRange });

    if (and.length) filter.$and = and;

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

    // 事件分布（受除 event 之外的筛选影响，用来做顶部筛选条上的角标）
    const countFilter: any = { ...filter };
    if (event) {
      // 去掉 event 条件再统计
      countFilter.$and = (filter.$and || []).filter((c: any) => !c.event);
      if (!countFilter.$and.length) delete countFilter.$and;
    }
    let eventCounts: Record<string, number> = {};
    try {
      const rows = await coll.aggregate([{ $match: countFilter }, { $group: { _id: "$event", n: { $sum: 1 } } }]).toArray();
      for (const r of rows) eventCounts[String(r._id)] = r.n;
    } catch {
      eventCounts = {};
    }

    res.json({
      code: 0,
      msg: "ok",
      data: {
        total,
        page: safePage,
        limit,
        pages,
        eventCounts,
        eventOptions: Object.entries(EVENT_LABELS).map(([value, label]) => ({
          value,
          label,
          count: eventCounts[value] || 0,
        })),
        logs,
      },
    });
  } catch (e) {
    log(`[admin/audit] 查询失败 ${e}`, "error", "auth");
    res.json({ code: 500, msg: "查询失败：" + e });
  }
});

/** GET /v1/console/admin/audit/events —— 事件类型清单 */
router.get("/v1/console/admin/audit/events", requireAdmin, async (_req: any, res: any) => {
  res.json({
    code: 0,
    msg: "ok",
    data: { events: Object.entries(EVENT_LABELS).map(([value, label]) => ({ value, label })) },
  });
});

export default router;
