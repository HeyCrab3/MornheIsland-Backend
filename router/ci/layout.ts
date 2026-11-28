import express from "express";
import { ObjectId } from "mongodb";
import { log } from "../../util/log";
import { findClass } from "../../util/ci_public";

/**
 * 主页面布局的公开拉取端点。
 *
 * 标准集控协议（ClassIsland ManagementServer）只有 ClassPlan / TimeLayout / Subjects /
 * DefaultSettings / Policy 五个数据源，**没有组件布局**。所以布局走的是莫宁岛自己的通道：
 * 控制台下发 201 号命令（LayoutUpdated）→ 客户端插件带 cuid 来拉这份 JSON →
 * 插件写入 Config/ComponentLayouts/Default.json 并让 ComponentsService 重新加载。
 *
 * 该端点与其它 /v1/ci/* 一样是公开的（客户端没有用户令牌）。
 */
const router = express.Router();

router.get("/v1/ci/:classIdentity/layout.json", async (req, res) => {
  try {
    const db = req.db;
    const cls = await findClass(db, req.params.classIdentity);
    if (!cls) return res.status(404).json({ code: 404, msg: "班级不存在" });
    if (!cls.layoutId) return res.status(404).json({ code: 404, msg: "这个班级还没有配置主页面布局" });

    const layout = await db.collection("ci_layouts").findOne({ _id: new ObjectId(cls.layoutId) });
    if (!layout) return res.status(404).json({ code: 404, msg: "主页面布局不存在" });

    // 客户端要的就是 ComponentProfile 本体，外面再包一层它反序列化不了
    const data = layout.data && typeof layout.data === "object" ? layout.data : {};
    res.setHeader("Cache-Control", "no-store");
    res.json({ Lines: Array.isArray(data.Lines) ? data.Lines : [] });
  } catch (e) {
    log(`[ci/layout] ${e}`, "error");
    res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

export default router;
