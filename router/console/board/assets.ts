/**
 * 看板控制台：素材库（壁纸）上传 / 列表 / 删除。
 * 存储走 MinIO（见 util/board_assets.ts）；未配置凭证时 503 object_storage_not_configured。
 *
 *   POST   /v1/console/board/assets            { classId, dataBase64, mime?, filename? }
 *   GET    /v1/console/board/assets            我的上传
 *   DELETE /v1/console/board/assets/:id?classId=
 *
 * 权限：上传需 resource.edit；删除需 resource.delete（且只能删自己上传的素材）。
 * （2026-12-19 00:55）新建：P1.2。
 */

import express from "express";
import { log } from "../../../util/log";
import {
  BoardAssetError,
  BoardStorageNotConfiguredError,
  boardAssetUrl,
  decodeBoardAssetBase64,
  deleteBoardAsset,
  findBoardAssetReferences,
  getBoardAsset,
  putBoardAsset,
} from "../../../util/board_assets";
import {
  boardHasCap,
  getBoardClassAccess,
  listBoardReadableClasses,
  requireBoardClassCap,
  toBoardOid,
} from "../../../util/board_access";

const router = express.Router();

function ok(res: any, data: any) {
  return res.json({ code: 0, msg: "ok", data });
}
function fail(res: any, status: number, error: string, msg: string, extra?: any) {
  return res.status(status).json({ code: status, error, msg, ...(extra || {}) });
}

// POST /v1/console/board/assets
router.post("/v1/console/board/assets", async (req: any, res: any) => {
  try {
    const db = req.db;
    const uid = toBoardOid(req.auth?.userId);
    if (!uid) return fail(res, 401, "unauthorized", "请先登录");
    const classId = String(req.body?.classId || "").trim();
    const gate = await requireBoardClassCap(db, uid, classId, "resource.edit");
    if (!gate.ok) return fail(res, gate.status, gate.error, gate.msg);

    let decoded: { buffer: Buffer; mimeHint: string | null };
    try {
      decoded = decodeBoardAssetBase64(req.body?.dataBase64);
    } catch (e: any) {
      if (e instanceof BoardAssetError) return fail(res, e.status, e.code, e.message);
      throw e;
    }

    try {
      const r = await putBoardAsset(db, decoded.buffer, req.body?.mime || decoded.mimeHint || "", uid);
      log(`[board/assets] ${req.auth?.userName || uid} 上传素材 ${r.id.slice(0, 12)}…（${r.mime}, ${r.size}B, ${r.deduped ? "去重" : "新建"}）`, "info", "board");
      return ok(res, {
        id: r.id,
        sha256: r.sha256,
        url: r.url,
        mime: r.mime,
        size: r.size,
        ext: r.ext,
        deduped: r.deduped,
        filename: typeof req.body?.filename === "string" ? req.body.filename.slice(0, 120) : "",
      });
    } catch (e: any) {
      if (e instanceof BoardStorageNotConfiguredError) {
        return fail(res, 503, "object_storage_not_configured", "对象存储未配置，暂时无法上传素材（请联系管理员配置 MinIO）");
      }
      if (e instanceof BoardAssetError) return fail(res, e.status, e.code, e.message);
      throw e;
    }
  } catch (e) {
    log(`[console/board/assets POST] ${e}`, "error", "board");
    return fail(res, 500, "internal_error", "内部服务器错误");
  }
});

// GET /v1/console/board/assets
router.get("/v1/console/board/assets", async (req: any, res: any) => {
  try {
    const db = req.db;
    const uid = toBoardOid(req.auth?.userId);
    if (!uid) return fail(res, 401, "unauthorized", "请先登录");
    const rows = await db
      .collection("board_assets")
      .find({ uploaderId: uid })
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();
    const assets = rows.map((d: any) => ({
      id: String(d.sha256 || d._id),
      url: boardAssetUrl(String(d.sha256 || d._id)),
      mime: d.mime || "",
      size: Number(d.size) || 0,
      ext: d.ext || "",
      createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
    }));
    return ok(res, { assets });
  } catch (e) {
    log(`[console/board/assets GET] ${e}`, "error", "board");
    return fail(res, 500, "internal_error", "内部服务器错误");
  }
});

/** 是否至少在一个「自己的班」或带 resource.delete 的受托班上有删除能力 */
async function canDeleteAnywhere(db: any, uid: any): Promise<boolean> {
  const classes = await listBoardReadableClasses(db, uid);
  for (const c of classes) {
    if (String(c.userId || "") === String(uid)) return true;
    const acc = await getBoardClassAccess(db, uid, c._id);
    if (acc && boardHasCap(acc, "resource.delete")) return true;
  }
  return false;
}

// DELETE /v1/console/board/assets/:id?classId=
router.delete("/v1/console/board/assets/:id", async (req: any, res: any) => {
  try {
    const db = req.db;
    const uid = toBoardOid(req.auth?.userId);
    if (!uid) return fail(res, 401, "unauthorized", "请先登录");
    const id = String(req.params.id || "").trim();
    const asset = await getBoardAsset(db, id);
    if (!asset) return fail(res, 404, "asset_not_found", "素材不存在");

    const classId = String(req.query.classId || req.body?.classId || "").trim();
    let allowed = false;
    if (classId) {
      const gate = await requireBoardClassCap(db, uid, classId, "resource.delete");
      if (!gate.ok) return fail(res, gate.status, gate.error, gate.msg);
      allowed = true;
    } else {
      allowed = await canDeleteAnywhere(db, uid);
    }
    if (!allowed) return fail(res, 403, "forbidden_cap", "你的委托不包含「删除资源」能力");
    if (String(asset.uploaderId || "") !== String(uid)) {
      return fail(res, 403, "forbidden_asset_owner", "只能删除自己上传的素材");
    }
    const refs = await findBoardAssetReferences(db, String(asset.sha256 || asset._id));
    if (refs.length) {
      return fail(res, 409, "asset_in_use", "这张壁纸仍在被看板配置引用，请先在对应配置里更换壁纸再删除", { references: refs });
    }
    await deleteBoardAsset(db, String(asset._id));
    log(`[board/assets] ${req.auth?.userName || uid} 删除素材 ${id.slice(0, 12)}…`, "info", "board");
    return ok(res, { id, deleted: true });
  } catch (e) {
    log(`[console/board/assets DELETE] ${e}`, "error", "board");
    return fail(res, 500, "internal_error", "内部服务器错误");
  }
});

export default router;
