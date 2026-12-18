/**
 * 看板素材公开读取：GET /v1/board/assets/:id（及 /api 别名）。
 *
 * 公开只读（无需登录/设备令牌）：id 为 64 位 sha256，不可枚举；
 * 响应 302 到 MinIO 预签名 URL（1 小时有效），带 ETag + 长缓存头。
 * 未配置对象存储时返回 503 object_storage_not_configured。
 *
 * （2026-12-19 01:00）新建：P1.2。
 */

import express from "express";
import { log } from "../../util/log";
import {
  BoardStorageNotConfiguredError,
  getBoardAsset,
  isBoardAssetId,
  presignBoardAsset,
} from "../../util/board_assets";

const router = express.Router();

async function serveBoardAsset(req: any, res: any) {
  try {
    const id = String(req.params.id || "").trim();
    if (!isBoardAssetId(id)) {
      return res.status(404).json({ code: 404, error: "asset_not_found", msg: "素材不存在" });
    }
    const db = req.db;
    const doc = await getBoardAsset(db, id);
    if (!doc) {
      return res.status(404).json({ code: 404, error: "asset_not_found", msg: "素材不存在" });
    }
    const etag = `"${String(doc.sha256 || id)}"`;
    res.set("ETag", etag);
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Access-Control-Allow-Origin", "*");
    if (req.headers["if-none-match"] === etag) {
      return res.status(304).end();
    }
    try {
      const url = await presignBoardAsset(doc, 3600);
      return res.redirect(302, url);
    } catch (e: any) {
      if (e instanceof BoardStorageNotConfiguredError) {
        return res.status(503).json({ code: 503, error: "object_storage_not_configured", msg: "对象存储未配置" });
      }
      log(`[board/assets] 生成预签名失败：${e}`, "error", "board");
      return res.status(502).json({ code: 502, error: "storage_unavailable", msg: "对象存储暂时不可用，请稍后再试" });
    }
  } catch (e) {
    log(`[board/assets GET] ${e}`, "error", "board");
    return res.status(500).json({ code: 500, error: "internal_error", msg: "内部服务器错误" });
  }
}

router.get("/v1/board/assets/:id", serveBoardAsset);
router.get("/api/v1/board/assets/:id", serveBoardAsset);

export default router;
