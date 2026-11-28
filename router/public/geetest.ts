import express from "express";
import { geetestConfig } from "../../util/geetest";

/**
 * 极验 v4 的前端配置。
 *
 * 前端不能硬编码 captcha_id（要能一键换成公司主体的账号），也不能拿到 key，
 * 所以由后端吐一个「启用与否 + captcha_id」的小接口。
 * 未配置时 enabled=false，前端会直接跳过人机验证。
 */
const router = express.Router();

router.get("/v1/public/geetest/config", async (_req: any, res: any) => {
  const { enabled, id } = geetestConfig();
  res.json({ code: 0, msg: "ok", data: { enabled, captchaId: enabled ? id : "" } });
});

export default router;
