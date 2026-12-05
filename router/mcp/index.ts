/**
 * MCP 服务端（Model Context Protocol，2026-12-05）。
 *
 * 形态：托管远程 MCP —— 单个 URL + 一枚 PAT，粘进 Claude Desktop / Cursor / Claude Code 就能用，
 * 不需要我们发布 npm 包，也不需要用户在本地跑进程。
 *
 * 传输：Streamable HTTP（MCP 2025-06-18）的「纯 JSON 响应」子集：
 *  - POST 收 JSON-RPC（单条或 batch），直接回 application/json；
 *  - 不实现 SSE 推流（GET → 405），我们的工具都是「一问一答」，没有服务端主动推送的需求；
 *  - DELETE → 204，满足客户端「结束会话」的调用。
 *
 * 认证：Authorization: Bearer mi_xxx（个人访问令牌）。**不走 JWT**，
 *  所以这个路由必须加进 middleware/router_whitelist.ts，否则会被 express-jwt 拦掉。
 *  令牌通过后仍要自己查账号状态 —— accountGuard 在 req.auth 为空时会直接放行。
 */
import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../util/log";
import { readAccountState } from "../../util/account_status";
import { bearerOf, verifyPat, hasScope, ensurePatIndexes } from "../../util/pat";
import { mcpToolList, mcpScopesFor, runMcpTool, MCP_BLOCKED_NOTE, type McpToolContext } from "../../util/mcp_tools";

const router = express.Router();

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_INFO = { name: "mornheisland", title: "MornheIsland", version: "0.6.0" };
const MAX_BODY = 1024 * 1024; // 1MB，工具参数里最大的也就是课表 JSON

interface RpcError {
  code: number;
  message: string;
  data?: any;
}

function rpcOk(id: any, result: any) {
  return { jsonrpc: "2.0", id, result };
}

function rpcErr(id: any, code: number, message: string, data?: any) {
  const error: RpcError = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

/** 认证：返回 ctx 或 null（已写响应） */
async function authenticate(req: any, res: any): Promise<{ ctx: McpToolContext; scopes: string[] } | null> {
  const raw = bearerOf(req);
  if (!raw) {
    res.status(401).json(
      rpcErr(null, -32001, "缺少访问令牌。请在请求头带 Authorization: Bearer mi_…（在控制台「开发者」页创建）"),
    );
    return null;
  }

  const auth = await verifyPat(req.db, raw, String(req.ip || req.headers?.["x-real-ip"] || ""));
  if (!auth.ok) {
    const hint =
      auth.reason === "已过期"
        ? "令牌已过期，请去控制台重新创建一枚。"
        : auth.reason === "已吊销"
          ? "这枚令牌已被吊销。"
          : "令牌无效。";
    res.status(401).json(rpcErr(null, -32001, hint));
    return null;
  }

  // 账号封禁/冻结时令牌一并失效：否则用户以为「封号了但 AI 还能操作」
  const state = await readAccountState(req.db, String(auth.userId));
  if (state.status === "banned") {
    res.status(403).json(rpcErr(null, -32003, `账号已被封禁：${state.reason || "未填写原因"}`));
    return null;
  }
  if (state.status === "frozen") {
    res.status(403).json(rpcErr(null, -32003, "账号处于冻结状态（只读），请先在控制台处理。"));
    return null;
  }

  return {
    ctx: { db: req.db, userId: String(auth.userId), created: [] },
    scopes: auth.scopes || ["read"],
  };
}

/** 处理单个 JSON-RPC 报文 */
async function handleRpc(msg: any, ctx: McpToolContext, scopes: string[]) {
  const id = msg?.id ?? null;
  const method = String(msg?.method || "");
  const params = msg?.params || {};

  // 通知：没有 id，按规范不回包
  if (id === null || id === undefined) {
    if (method === "notifications/initialized") return null;
    if (method === "notifications/cancelled") return null;
    return null;
  }

  if (method === "initialize") {
    return rpcOk(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        "莫宁岛（MornheIsland）是 ClassIsland 的集控平台。你可以查看和修改当前账号名下的教学资源" +
        "（时间表、科目、课表、班级），也可以给班级的在线设备发通知。" +
        MCP_BLOCKED_NOTE +
        "修改课表前建议先 get_classplan 看现状，再 update_classplan（merge 只改指定星期）。",
    });
  }

  if (method === "ping") return rpcOk(id, {});

  if (method === "tools/list") {
    return rpcOk(id, { tools: mcpToolList() });
  }

  if (method === "tools/call") {
    const name = String(params?.name || "");
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};

    const known = mcpToolList().some((t: any) => t.name === name);
    if (!known) return rpcErr(id, -32602, `没有这个工具：${name}`);

    const need = mcpScopesFor(name);
    if (!hasScope(scopes as any, need as any)) {
      return rpcOk(id, {
        content: [
          {
            type: "text",
            text: `这枚令牌只有读权限，${name} 需要写权限。请去控制台「开发者」新建一枚写入令牌。`,
          },
        ],
        isError: true,
      });
    }

    try {
      const result = await runMcpTool(ctx, name, args);
      const failed = result && result.ok === false;
      return rpcOk(id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        isError: !!failed,
      });
    } catch (e: any) {
      log(`[mcp] 工具 ${name} 执行失败：${e?.stack || e}`, "error", "default");
      return rpcOk(id, {
        content: [{ type: "text", text: `工具执行失败：${e?.message || e}` }],
        isError: true,
      });
    }
  }

  return rpcErr(id, -32601, `未实现的方法：${method}`);
}

/** POST /v1/mcp —— JSON-RPC 主入口 */
router.post("/v1/mcp", express.json({ limit: MAX_BODY }), async (req: any, res: any) => {
  // 有些客户端会先探一下根路径，回个说明省得他们乱猜
  const auth = await authenticate(req, res);
  if (!auth) return;

  const body = req.body;
  if (!body || (typeof body !== "object" && !Array.isArray(body))) {
    return res.status(400).json(rpcErr(null, -32700, "请求体不是合法 JSON"));
  }

  await ensurePatIndexes(req.db).catch(() => null);

  if (Array.isArray(body)) {
    if (!body.length) return res.status(400).json(rpcErr(null, -32600, "空的 batch"));
    const results = [];
    for (const msg of body) {
      const out = await handleRpc(msg, auth.ctx, auth.scopes);
      if (out) results.push(out);
    }
    // 全是通知（不回包）时按规范给 202
    if (!results.length) return res.status(202).end();
    return res.json(results);
  }

  const out = await handleRpc(body, auth.ctx, auth.scopes);
  if (!out) return res.status(202).end();
  return res.json(out);
});

/** GET —— 我们不提供服务端推送流，明确拒绝，比挂起不返回更利于客户端判断 */
router.get("/v1/mcp", (_req: any, res: any) => {
  res.status(405).json(rpcErr(null, -32000, "本服务不支持 SSE 推送；请用 POST 发送 JSON-RPC 请求。"));
});

/** DELETE —— 无状态实现，直接告诉客户端会话已结束 */
router.delete("/v1/mcp", (_req: any, res: any) => {
  res.status(204).end();
});

/** GET /v1/mcp/info —— 给人类看的自检页：这枚令牌能调哪些工具、缺什么权限 */
router.get("/v1/mcp/info", async (req: any, res: any) => {
  const auth = await authenticate(req, res);
  if (!auth) return;
  const tools = mcpToolList().map((t: any) => ({
    name: t.name,
    description: t.description,
    scope: mcpScopesFor(t.name),
    usable: hasScope(auth.scopes as any, mcpScopesFor(t.name) as any),
  }));
  const user = await req.db
    .collection("user")
    .findOne({ _id: new ObjectId(auth.ctx.userId) }, { projection: { userName: 1, isSubAccount: 1 } });
  return res.json({
    code: 0,
    msg: "ok",
    data: {
      server: SERVER_INFO,
      protocolVersion: PROTOCOL_VERSION,
      endpoint: "/v1/mcp",
      account: { userId: auth.ctx.userId, userName: user?.userName || null, isSubAccount: !!user?.isSubAccount },
      scopes: auth.scopes,
      tools,
      blocked: MCP_BLOCKED_NOTE,
    },
  });
});

export default router;
