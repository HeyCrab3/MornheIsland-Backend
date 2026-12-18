/**
 * 看板桌面端设备鉴权中间件：Authorization: Bearer <deviceToken>。
 *
 *  - 令牌只在配对响应里出现一次；服务端只存 sha256，用哈希反查 board_devices。
 *  - 错误用真实 HTTP 状态 + {code, error, msg}（设备端约定，不是控制台的 HTTP 200 + code）。
 *
 * （2026-12-18 22:55）新建：P1.1。
 */

import { log } from "../util/log";
import { BOARD_DEVICES, hashBoardDeviceToken } from "../util/board_identity";

export async function requireBoardDevice(req: any, res: any, next: any) {
  try {
    const header = String(req.headers?.authorization || "");
    if (!header.toLowerCase().startsWith("bearer ")) {
      return res.status(401).json({ code: 401, error: "device_token_required", msg: "缺少设备凭据，请重新绑定" });
    }
    const token = header.slice(7).trim();
    if (!token || token.length > 512) {
      return res.status(401).json({ code: 401, error: "device_invalid_token", msg: "设备凭据无效，请重新绑定" });
    }
    const device = await req.db.collection(BOARD_DEVICES).findOne({ tokenHash: hashBoardDeviceToken(token) });
    if (!device) {
      return res.status(401).json({ code: 401, error: "device_invalid_token", msg: "设备凭据无效，请重新绑定" });
    }
    if (device.revoked) {
      return res.status(401).json({ code: 401, error: "device_revoked", msg: "设备已被解绑，请重新绑定" });
    }
    if (device.disabled) {
      return res.status(403).json({ code: 403, error: "device_disabled", msg: "设备已停用，请联系管理员" });
    }
    req.boardDevice = device;
    return next();
  } catch (e) {
    log(`[board] 设备鉴权异常：${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "服务器内部错误" });
  }
}
