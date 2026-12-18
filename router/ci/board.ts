/**
 * 看板（0.2.2）用的紧凑课表。
 *
 * 本来是给壁纸引擎里的看板页取「当前科目」用的，所以刻意做得很小：
 * 不返回 ClassIsland 那套完整档案，只返回「第几天、第几周、每节课的名称/时间/科目」，
 * 上课中/下节课的判定交给客户端，避免服务端时区问题（看板显示的是本机时间）。
 *
 * （2026-12-18 22:50）构建逻辑抽到 util/board_schedule.ts，与桌面端 /v1/board/sync 共用，
 * 防止两边各写一份导致网页看板与桌面看板课表不一致。响应形状不变。
 */

import express from "express";
import { log } from "../../util/log";
import { findClass } from "../../util/ci_public";
import { buildBoardSchedule } from "../../util/board_schedule";

const router = express.Router();

router.get("/v1/ci/:classIdentity/board.json", async (req, res) => {
  try {
    const db = req.db;
    const cls = await findClass(db, req.params.classIdentity);
    if (!cls) return res.status(404).json({ code: 404, msg: "班级不存在" });

    const out = await buildBoardSchedule(db, cls);
    if (!out.ok) {
      return res.status(409).json({ code: 409, msg: "该班级还没有关联课表或时间表" });
    }
    res.json(out.data);
  } catch (e) {
    log(`[ci/board] ${e}`, "error");
    res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

export default router;
