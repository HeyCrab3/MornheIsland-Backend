/**
 * 访问令牌管理（2026-12-05）—— MCP / 脚本用的长期凭证。
 *
 * 设计取舍：
 *  - 明文只在创建响应里出现一次，之后只能看到前缀（`mi_3f9a2c1b…`）。
 *    丢了就重新建一枚，不做「查看已有令牌」——那种功能等于把密码存明文。
 *  - 创建要过 `checkReauth`：令牌是长期凭证，属于敏感操作。
 *  - 吊销立即生效（verifyPat 每次都查库，没有缓存）。
 *  - 每账号最多 20 枚，防止把这里当记事本。
 */
import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../util/log";
import { authLog } from "../../util/auth_log";
import { checkReauth, rejectReauth } from "../../util/reauth";
import { API_TOKENS, PAT_SCOPES, ensurePatIndexes, mintToken, shapePat, type PatScope } from "../../util/pat";

const router = express.Router();

const MAX_TOKENS = 20;
const MAX_NAME = 40;

function normalizeScopes(raw: any): PatScope[] {
  const list = Array.isArray(raw) ? raw.map((s) => String(s)) : [];
  const clean = list.filter((s): s is PatScope => (PAT_SCOPES as string[]).includes(s));
  if (!clean.length) return ["read"];
  // write 已经隐含 read，避免库里出现 ["read","write"] 这种冗余组合
  return clean.includes("write") ? ["write"] : ["read"];
}

/** GET /v1/console/pat —— 我的令牌列表（不含 hash） */
router.get("/v1/console/pat", async (req: any, res: any) => {
  try {
    const userId = String(req.auth?.userId || "");
    if (!userId) return res.json({ code: 401, msg: "请先登录" });
    await ensurePatIndexes(req.db);
    const list = await req.db
      .collection(API_TOKENS)
      .find({ userId }, { sort: { createdAt: -1 }, limit: 100 })
      .toArray();
    return res.json({
      code: 0,
      msg: "ok",
      data: {
        tokens: list.map(shapePat),
        scopes: PAT_SCOPES,
        max: MAX_TOKENS,
        // 端点地址给前端拼接配置示例，避免用户手抄错
        mcpPath: "/api/v1/mcp",
      },
    });
  } catch (e) {
    log(`读取访问令牌失败：${e}`, "error", "auth");
    return res.json({ code: 500, msg: "读取访问令牌失败" });
  }
});

/** POST /v1/console/pat —— 新建（body: { name, scopes: ["read"]|["write"], expiresInDays? }） */
router.post("/v1/console/pat", async (req: any, res: any) => {
  try {
    const userId = String(req.auth?.userId || "");
    if (!userId) return res.json({ code: 401, msg: "请先登录" });
    if (!checkReauth(req).ok) return rejectReauth(res, "创建访问令牌需要重新验证账户");

    await ensurePatIndexes(req.db);
    const count = await req.db.collection(API_TOKENS).countDocuments({ userId, revokedAt: null });
    if (count >= MAX_TOKENS) {
      return res.json({ code: 409, msg: `最多只能同时有 ${MAX_TOKENS} 枚有效令牌，请先吊销一些。` });
    }

    const name = String(req.body?.name ?? "").trim().slice(0, MAX_NAME) || "未命名令牌";
    const scopes = normalizeScopes(req.body?.scopes);
    const days = Number(req.body?.expiresInDays);
    const expiresAt = Number.isFinite(days) && days > 0 ? new Date(Date.now() + days * 86400000) : null;

    const { token, doc } = mintToken({ userId, name, scopes, expiresAt });
    await req.db.collection(API_TOKENS).insertOne(doc as any);

    await authLog(
      req.db,
      {
        userId,
        userName: req.auth?.userName || "",
        event: "sensitive",
        detail: `创建访问令牌「${name}」（范围：${scopes.join("/")}${expiresAt ? `，${days} 天后过期` : "，长期"}）`,
        target: { tokenId: String(doc._id), prefix: doc.prefix },
      },
      req,
    ).catch(() => null);

    log(`[pat] ${req.auth?.userName || userId} 创建令牌 ${doc.prefix}…（${scopes.join("/")}）`, "warn", "auth");
    return res.json({
      code: 0,
      msg: "令牌已创建，请立刻复制保存 —— 之后不会再显示。",
      data: { token, item: shapePat(doc) },
    });
  } catch (e) {
    log(`创建访问令牌失败：${e}`, "error", "auth");
    return res.json({ code: 500, msg: "创建访问令牌失败" });
  }
});

/** DELETE /v1/console/pat/:id —— 吊销（保留记录，便于审计） */
router.delete("/v1/console/pat/:id", async (req: any, res: any) => {
  try {
    const userId = String(req.auth?.userId || "");
    if (!userId) return res.json({ code: 401, msg: "请先登录" });
    const id = String(req.params?.id || "");
    if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "令牌不存在" });

    const doc = await req.db.collection(API_TOKENS).findOne({ _id: new ObjectId(id), userId });
    if (!doc) return res.json({ code: 404, msg: "令牌不存在" });
    if (doc.revokedAt) {
      return res.json({ code: 0, msg: "这枚令牌已经吊销过了", data: { item: shapePat(doc) } });
    }

    await req.db
      .collection(API_TOKENS)
      .updateOne({ _id: doc._id }, { $set: { revokedAt: new Date(), revokedBy: userId } });

    await authLog(
      req.db,
      {
        userId,
        userName: req.auth?.userName || "",
        event: "sensitive",
        detail: `吊销访问令牌「${doc.name}」`,
        target: { tokenId: id, prefix: doc.prefix },
      },
      req,
    ).catch(() => null);

    return res.json({ code: 0, msg: "已吊销", data: { item: shapePat({ ...doc, revokedAt: new Date() }) } });
  } catch (e) {
    log(`吊销访问令牌失败：${e}`, "error", "auth");
    return res.json({ code: 500, msg: "吊销访问令牌失败" });
  }
});

export default router;
