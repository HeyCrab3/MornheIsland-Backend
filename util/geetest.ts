import { createHmac } from "crypto";
import { log } from "./log";
import { config } from "../config";

/**
 * 极验 v4（行为验证）服务端校验。
 *
 * 只在**没有 SSO 兜底的入口**上启用：子账户密码登录、代登录码。
 * SSO 走的是上游 Casdoor，那边自己有风控，我们重复加一层只会增加掉登录的几率。
 *
 * 配置来源（按优先级）：
 *   1. 环境变量 GEETEST_ID / GEETEST_KEY
 *   2. config.ts 的 geetest.captcha_id / geetest.captcha_key（该文件已在 .gitignore，不进仓库）
 * 两个都为空时整套逻辑短路为「未启用」，不会拦任何请求 —— 没凭据也能正常发版。
 */

export const GEETEST_VALIDATE_URL = "https://gcaptcha4.geetest.com/validate";

export interface GeetestPayload {
  lot_number: string;
  captcha_output: string;
  pass_token: string;
  gen_time: string;
}

export function geetestConfig(): { enabled: boolean; id: string; key: string } {
  const c: any = config.geetest || {};
  const id = String(process.env.GEETEST_ID || c.captcha_id || "").trim();
  const key = String(process.env.GEETEST_KEY || c.captcha_key || "").trim();
  return { enabled: !!(id && key), id, key };
}

/** 前端送来的四个字段，缺一个就无法校验 */
export function normalizeGeetestPayload(raw: any): GeetestPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const lot_number = String(raw.lot_number || "").trim();
  const captcha_output = String(raw.captcha_output || "").trim();
  const pass_token = String(raw.pass_token || "").trim();
  const gen_time = String(raw.gen_time || "").trim();
  if (!lot_number || !captcha_output || !pass_token || !gen_time) return null;
  // 极验给的是毫秒时间戳字符串；过长的值直接当脏数据拒掉
  if (gen_time.length > 20) return null;
  return { lot_number, captcha_output, pass_token, gen_time };
}

/** sign_token = HMAC-SHA256(lot_number, captcha_key) 的十六进制 */
export function geetestSignToken(lotNumber: string, key: string): string {
  return createHmac("sha256", key).update(lotNumber).digest("hex");
}

/**
 * 调用极验二次校验接口。
 *
 * 失败策略（自己定的，写在这里免得以后忘）：
 *  - **未配置**：直接放行（enabled=false 时调用方根本不该调到这里）；
 *  - **网络/超时**：放行 + 记 warn。把所有人挡在门外比放进来一个机器人更糟，
 *    而且这类故障是我们自己的问题，不该由用户承担；
 *  - **极验明确返回 result=success**：放行；
 *  - **其余**（result=fail / 签名不符 / 参数被改）：拒绝。
 */
export async function verifyGeetest(
  payload: GeetestPayload,
  opts: { timeoutMs?: number } = {}
): Promise<{ ok: boolean; reason?: string; degraded?: boolean }> {
  const { enabled, id, key } = geetestConfig();
  if (!enabled) return { ok: true, degraded: true, reason: "未配置极验" };

  const body = new URLSearchParams({
    lot_number: payload.lot_number,
    captcha_output: payload.captcha_output,
    pass_token: payload.pass_token,
    gen_time: payload.gen_time,
    sign_token: geetestSignToken(payload.lot_number, key),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 5000);
  try {
    const res = await fetch(`${GEETEST_VALIDATE_URL}?captcha_id=${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: controller.signal,
    });
    const data: any = await res.json().catch(() => null);
    if (!data) {
      log("极验校验返回了无法解析的内容，本次放行", "warn", "default");
      return { ok: true, degraded: true, reason: "极验返回不可解析" };
    }
    if (String(data.result) === "success") return { ok: true };
    // 明细写进日志：captcha_key 配错时 result 也是 fail，只有 reason 能区分
    // 「用户没通过验证」和「我们自己的签名/参数不对」，排查时全靠这一行。
    log(`极验校验未通过：${JSON.stringify(data).slice(0, 400)}`, "error", "default");
    return { ok: false, reason: String(data.reason || "人机验证未通过") };
  } catch (e: any) {
    log(`极验校验请求失败，本次放行：${e?.message || e}`, "warn", "default");
    return { ok: true, degraded: true, reason: "极验服务不可达" };
  } finally {
    clearTimeout(timer);
  }
}

/** 路由里用的语法糖：未启用时永远 true；启用时校验失败会给出可直接回给用户的文案 */
export async function geetestGate(raw: any): Promise<{ ok: boolean; msg?: string }> {
  const { enabled } = geetestConfig();
  if (!enabled) return { ok: true };
  const payload = normalizeGeetestPayload(raw);
  if (!payload) return { ok: false, msg: "请先完成人机验证" };
  const r = await verifyGeetest(payload);
  if (r.ok) return { ok: true };
  return { ok: false, msg: `人机验证未通过：${r.reason || "请重试"}` };
}
