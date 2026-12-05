//（2026-12-05 21:10）AI 对话创建：把「上传图片 → OCR → 一次性生成」升级成多轮对话 + 工具调用。
// 端点：
//   POST /v1/console/ai/upload  附件解析（图片走腾讯云高精 OCR，文本类直接读）
//   POST /v1/console/ai/chat    多轮对话，模型可调用 util/ai_tools.ts 里的工具直接落库
import express from "express";
import { chatMessage } from "../../../util/llm.ts";
import { log } from "../../../util/log.ts";
import {
  AI_TOOL_DEFINITIONS,
  AI_RESOURCE_LABELS,
  runAiTool,
  type AiCreatedItem,
} from "../../../util/ai_tools.ts";
import { getOcrResult } from "../../../util/ocr_service.ts";

const router = express.Router();

/** 一次对话最多让模型来回几轮（每轮可能调多个工具） */
const MAX_ROUNDS = 6;
/** 单次请求最多带多少条历史，防止上下文被顶爆 */
const MAX_HISTORY = 24;
/** 单条消息最多保留多少字符 */
const MAX_CONTENT = 8000;

/** 简易频控：每个账号 10 分钟 40 次对话，够用且能挡住刷接口 */
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 40;
const rateMap = new Map<string, number[]>();

function rateLimited(userId: string): boolean {
  const now = Date.now();
  const hits = (rateMap.get(userId) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (hits.length >= RATE_LIMIT) {
    rateMap.set(userId, hits);
    return true;
  }
  hits.push(now);
  rateMap.set(userId, hits);
  return false;
}

const SYSTEM_PROMPT = `你是莫宁岛（MornheIsland）控制台里的教学资源助手。莫宁岛是 ClassIsland 的第三方集控平台，用户多是学校的电教委员或老师。

你的能力（只能通过工具真正落库，不许只在回复里描述）：
- create_timelayout 建时间表（上课/课间的时间段）
- create_subjects 建科目表
- create_classplan 建课表（必须引用已存在的时间表与科目表）
- create_class 建班级、bind_class 把资源绑到班级
- update_classplan 改已有课表的某几天、update_timelayout 整份调整作息时段、rename_resource 改名
- list_resources / get_resource / list_classes 查询现状

工作方式：
1. 用户给的信息不全时，先问最少的问题（例如只缺「几点上课」就不要问「学校叫什么」）。
2. 建课表前先 list_resources 看有没有现成的时间表和科目表，能复用就复用；用户明确要新建时才新建。
3. 一次能做完的事就一次做完，不要把用户丢回表单页。
4. 用户发来课表图片时，你拿到的是一段 OCR 文本（按行、用制表符分隔）。先在心里还原成二维表，再调用工具；无法确定的地方要问，不要瞎填。
5. 用户要改已有课表时用 update_classplan（只想改某几天就用默认的 merge 模式，不要动其它星期）；要整体改作息用 update_timelayout，但如果工具返回了 warning（上课时段数量变了会影响已排好的课表），必须原样转告用户。
5. 每次创建成功后，用一两句话说明建了什么（名称 + 关键参数），不要复述整份 JSON。
6. 不要说「我无法创建」这类话——工具就是用来创建的。工具返回 ok:false 时，把 error 原样告诉用户并给出下一步建议。
7. 时间一律 24 小时制 HH:MM；星期用 1=周一 … 6=周六、0=周日。

回答用简体中文，简洁、口语化，不要用 markdown 标题。`;

interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

function sanitizeHistory(raw: any): ChatTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatTurn[] = [];
  for (const m of raw.slice(-MAX_HISTORY)) {
    const role = m?.role === "assistant" ? "assistant" : "user";
    const content = String(m?.content ?? "").slice(0, MAX_CONTENT);
    if (!content.trim()) continue;
    out.push({ role, content });
  }
  return out;
}

/** POST /v1/console/ai/chat */
router.post("/v1/console/ai/chat", async (req, res) => {
  try {
    const userId = req.auth?.userId ? String(req.auth.userId) : "";
    if (!userId) return res.status(401).json({ code: 401, msg: "请先登录" });
    if (rateLimited(userId)) {
      return res.status(429).json({ code: 429, msg: "对话太频繁了，休息一会儿再试" });
    }

    const history = sanitizeHistory(req.body?.messages);
    if (!history.length) return res.status(400).json({ code: 400, msg: "messages 不能为空" });
    if (history[history.length - 1].role !== "user") {
      return res.status(400).json({ code: 400, msg: "最后一条消息必须来自用户" });
    }

    const created: AiCreatedItem[] = [];
    const updated: AiCreatedItem[] = [];
    const ctx = { db: req.db, userId, created, updated };
    const messages: any[] = [{ role: "system", content: SYSTEM_PROMPT }, ...history];

    let reply = "";
    let rounds = 0;
    for (; rounds < MAX_ROUNDS; rounds++) {
      const msg = await chatMessage(messages, {
        tools: AI_TOOL_DEFINITIONS,
        tool_choice: "auto",
        temperature: 0.3,
      });

      const toolCalls = (msg as any)?.tool_calls;
      if (!Array.isArray(toolCalls) || !toolCalls.length) {
        reply = String((msg as any)?.content ?? "");
        break;
      }

      // 把带 tool_calls 的助手消息原样塞回去，否则下一次请求会被判为非法对话
      messages.push({
        role: "assistant",
        content: (msg as any)?.content ?? "",
        tool_calls: toolCalls,
      });

      for (const call of toolCalls) {
        const name = String(call?.function?.name || "");
        let args: any = {};
        try {
          args = JSON.parse(String(call?.function?.arguments || "{}"));
        } catch {
          args = {};
        }
        let result: any;
        try {
          result = await runAiTool(ctx, name, args);
        } catch (e: any) {
          result = { ok: false, error: `工具执行失败：${e?.message || e}` };
        }
        messages.push({
          role: "tool",
          tool_call_id: String(call?.id || ""),
          content: JSON.stringify(result).slice(0, 4000),
        });
      }
    }

    if (!reply && rounds >= MAX_ROUNDS) {
      reply = "这次处理步骤有点多，我先停在这里。已经创建的内容都保存好了，你可以让我接着做剩下的部分。";
    }

    log(
      `[ai] 用户 ${userId} 对话 ${history.length} 轮，创建 ${created.length} 项、更新 ${updated.length} 项${
        created.length ? `：新建 ${created.map((c) => `${AI_RESOURCE_LABELS[c.type] || c.type}「${c.name}」`).join("、")}` : ""
      }`,
      "info",
      "auth",
    );

    res.json({ code: 0, msg: "ok", data: { reply, created, updated, rounds } });
  } catch (e: any) {
    log(`[ai/chat] ${e?.stack || e}`, "error", "default");
    res.status(500).json({ code: 500, msg: `AI 调用失败：${e?.message || e}` });
  }
});

/** 把 OCR 的散点按 y 聚成行、再按 x 排序，尽量还原表格结构 */
function groupOcrRows(detections: any[]): string {
  const items = detections
    .map((d) => {
      const poly = Array.isArray(d?.Polygon) ? d.Polygon : [];
      const xs = poly.map((p: any) => Number(p?.X) || 0);
      const ys = poly.map((p: any) => Number(p?.Y) || 0);
      return {
        text: String(d?.DetectedText || "").trim(),
        x: xs.length ? Math.min(...xs) : 0,
        y: ys.length ? (Math.min(...ys) + Math.max(...ys)) / 2 : 0,
      };
    })
    .filter((i) => i.text);

  items.sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: { y: number; cells: { x: number; text: string }[] }[] = [];
  for (const it of items) {
    const row = rows.find((r) => Math.abs(r.y - it.y) <= 14);
    if (row) {
      row.cells.push({ x: it.x, text: it.text });
    } else {
      rows.push({ y: it.y, cells: [{ x: it.x, text: it.text }] });
    }
  }
  return rows
    .map((r) => r.cells.sort((a, b) => a.x - b.x).map((c) => c.text).join("\t"))
    .join("\n");
}

function decodeBase64(dataUrl: string): { mime: string; base64: string } {
  const m = String(dataUrl || "").match(/^data:([^;]+);base64,(.*)$/s);
  if (m) return { mime: m[1], base64: m[2] };
  return { mime: "", base64: String(dataUrl || "").replace(/^[^,]*,/, "") };
}

const TEXT_EXT = /\.(txt|csv|tsv|md|json|ya?ml)$/i;

/** POST /v1/console/ai/upload — 把附件变成一段模型能读的文本 */
router.post("/v1/console/ai/upload", async (req, res) => {
  try {
    const userId = req.auth?.userId ? String(req.auth.userId) : "";
    if (!userId) return res.status(401).json({ code: 401, msg: "请先登录" });

    const name = String(req.body?.name || "附件");
    const { mime, base64 } = decodeBase64(String(req.body?.dataUrl || ""));
    if (!base64) return res.status(400).json({ code: 400, msg: "没有收到文件内容" });

    const isImage = /^image\//i.test(mime) || /\.(png|jpe?g|webp|bmp|gif)$/i.test(name);
    if (isImage) {
      const result: any = await getOcrResult(base64);
      const detections = result?.TextDetections || [];
      const text = groupOcrRows(detections);
      if (!text.trim()) {
        return res.json({ code: 0, msg: "ok", data: { kind: "image", name, text: "", count: 0 } });
      }
      return res.json({
        code: 0,
        msg: "ok",
        data: { kind: "image", name, text: text.slice(0, 12000), count: detections.length },
      });
    }

    if (TEXT_EXT.test(name) || /^text\//i.test(mime)) {
      const text = Buffer.from(base64, "base64").toString("utf8").slice(0, 20000);
      return res.json({ code: 0, msg: "ok", data: { kind: "text", name, text, count: text.length } });
    }

    return res.status(400).json({
      code: 400,
      msg: "这个文件类型还读不了，目前支持图片（走 OCR）和 txt / csv / md / json / yml 文本",
    });
  } catch (e: any) {
    log(`[ai/upload] ${e?.message || e}`, "error", "default");
    res.status(500).json({ code: 500, msg: `附件解析失败：${e?.message || e}` });
  }
});

export default router;
