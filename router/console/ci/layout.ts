import express from "express";
import { ObjectId } from "mongodb";
import { list, create, get, update, remove, scopeOf, visibleFilter, canWrite } from "../../../util/ci_resource";
import { snapshotDoc } from "../../../util/ci_snapshot";
import { getComponentSchema, refineSchema, mergeSettings } from "../../../util/setting_schema";
import { log } from "../../../util/log";

/**
 * 主页面布局（ClassIsland 的 Config/ComponentLayouts/*.json）。
 *
 * 对应客户端的 `ComponentProfile`：
 *   { Lines: [ { Children: [ { Id: 组件GUID, Settings: {...}, HideOnRule, HidingRules, 字体/颜色/宽度/边距... } ],
 *                IsVisible, IslandSeparationMode, 该行的字体/颜色/圆角/不透明度... } ] }
 *
 * 为什么当成一种「资源」而不是独立接口：它需要和课表/时间表一样具备
 * 归属、学校共享、委托授权、历史版本、数据快照、删除前引用检查，
 * 这些 ci_resource 已经全部实现，重复实现一遍只会多出五处不一致。
 */
const COL = "ci_layouts";
const router = express.Router();

router.get("/v1/console/ci/layout/list", (req, res) => list(req, res, COL));
// 必须注册在 /layout/:id 之前，否则 "components" 会被当成一个布局 id
router.get("/v1/console/ci/layout/components", componentsHandler);
// 同上：这是「按 GUID 直接取字段表」，前端刚添加、还没保存的组件也要能编辑
router.post("/v1/console/ci/layout/fields", fieldsByGuid);
router.post("/v1/console/ci/layout", (req, res) => create(req, res, COL));
router.get("/v1/console/ci/layout/:id", (req, res) => get(req, res, COL));
router.put("/v1/console/ci/layout/:id", (req, res) => update(req, res, COL));
router.delete("/v1/console/ci/layout/:id", (req, res) => remove(req, res, COL));

/** 危险键：合并时不允许被 patch 改写（原型污染） */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function cleanPatch(raw: any): { ok: true; patch: Record<string, any> } | { ok: false; msg: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, msg: "patch 必须是一个对象" };
  }
  const patch: Record<string, any> = {};
  for (const k of Object.keys(raw)) {
    if (!k.trim()) return { ok: false, msg: "字段名不能为空" };
    if (FORBIDDEN_KEYS.has(k)) return { ok: false, msg: `不允许的字段名：${k}` };
    patch[k] = raw[k];
  }
  if (!Object.keys(patch).length) return { ok: false, msg: "没有要修改的字段" };
  return { ok: true, patch };
}

/**
 * 按 GUID 取字段表，body `{ guid, settings }`。
 *
 * 存在的理由：编辑器里刚添加的组件还没保存进布局文档，走 `/layout/:id/fields`
 * 是按文档里第几行第几个去匹配的，尚未保存的组件匹配不到，界面上会显示
 * 「这个组件暂时没有可编辑字段」——而它其实有。所以这里不依赖文档，
 * 直接用前端手上这份 Settings 现场推字段表。
 */
async function fieldsByGuid(req: any, res: any) {
  if (!req.auth?.userId) return res.json({ code: 401, msg: "请先登录" });
  const guid = String(req.body?.guid || "").trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(guid)) {
    return res.json({ code: 400, msg: "组件 GUID 格式不对" });
  }
  const settings = req.body?.settings;
  const sample = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : null;
  const schema = await getComponentSchema(req.db, guid);
  const resolved = refineSchema(schema, sample, guid);
  res.json({ code: 0, msg: "ok", data: { guid, resolved } });
}

/**
 * 组件的可编辑字段表。
 *
 * 字段表来自离线提取器写进 `ci_component_schemas` 的元数据，再用这个布局里
 * **真实的 Settings JSON** 修正一遍类型 —— 光看元数据会把 `Nullable<DisplayUnit>`
 * 这类字段判成「复杂对象只能写 JSON」，而客户端实际存的是数字 3。
 */
router.get("/v1/console/ci/layout/:id/fields", async (req, res) => {
  const db = req.db;
  if (!req.auth?.userId) return res.json({ code: 401, msg: "请先登录" });
  const { id } = req.params;
  if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "参数不正确" });

  const scope = await scopeOf(req);
  if (!scope) return res.json({ code: 401, msg: "请先登录" });
  const doc = await db.collection(COL).findOne({ _id: new ObjectId(id), ...visibleFilter(scope) });
  if (!doc) return res.json({ code: 404, msg: "布局不存在" });

  const writable = (await canWrite(db, doc, scope)).ok;
  const lines: any[] = Array.isArray(doc.data?.Lines) ? doc.data.Lines : [];
  const components: any[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const children: any[] = Array.isArray(lines[lineIndex]?.Children) ? lines[lineIndex].Children : [];
    for (let childIndex = 0; childIndex < children.length; childIndex++) {
      const child = children[childIndex] || {};
      const guid = String(child.Id || "").toLowerCase();
      const schema = guid ? await getComponentSchema(db, guid) : null;
      components.push({
        lineIndex,
        childIndex,
        guid,
        name: child.NameCache || "",
        resolved: refineSchema(schema, child.Settings, guid),
      });
    }
  }

  res.json({
    code: 0,
    msg: "ok",
    data: { id: String(doc._id), version: doc.version ?? 1, writable, components },
  });
});

/**
 * 只改某一个组件的设置（PATCH 语义）。
 *
 * 为什么不接受整对象：插件的设置类里有一批属性根本不进 JSON（运行态字段、
 * 被 JsonIgnore 的、别的程序集提供的），整对象写回等于把我们不认识的东西清掉；
 * 而且 DateTime 会被重新格式化（客户端存的是 7 位小数带时区）。
 * 所以这里只把用户真正改过的键合进原有 Settings，其余键原样保留。
 */
router.post("/v1/console/ci/layout/:id/child-settings", async (req, res) => {
  const db = req.db;
  const userId = req.auth?.userId;
  if (!userId) return res.json({ code: 401, msg: "请先登录" });

  const { id } = req.params;
  if (!ObjectId.isValid(id)) return res.json({ code: 400, msg: "参数不正确" });

  const lineIndex = Number(req.body?.lineIndex);
  const childIndex = Number(req.body?.childIndex);
  if (!Number.isInteger(lineIndex) || lineIndex < 0 || !Number.isInteger(childIndex) || childIndex < 0) {
    return res.json({ code: 400, msg: "行号或列号不正确" });
  }

  const cleaned = cleanPatch(req.body?.patch);
  if (!cleaned.ok) return res.json({ code: 400, msg: cleaned.msg });

  const doc = await db.collection(COL).findOne({ _id: new ObjectId(id) });
  if (!doc) return res.json({ code: 404, msg: "布局不存在" });

  const scope = await scopeOf(req);
  if (!scope) return res.json({ code: 401, msg: "请先登录" });
  const perm = await canWrite(db, doc, scope);
  if (!perm.ok) return res.json({ code: 403, msg: perm.reason || "无权修改这份布局" });

  const data: any = JSON.parse(JSON.stringify(doc.data ?? {}));
  const line = Array.isArray(data.Lines) ? data.Lines[lineIndex] : null;
  const child = Array.isArray(line?.Children) ? line.Children[childIndex] : null;
  if (!child) return res.json({ code: 404, msg: "没有这个组件" });

  const before = child.Settings;
  const after = mergeSettings(before, cleaned.patch);

  await snapshotDoc({
    db,
    collection: COL,
    doc,
    reason: "update",
    userId,
    detail: `修改组件设置（第 ${lineIndex + 1} 行第 ${childIndex + 1} 个）`,
  });

  child.Settings = after;
  const version = (doc.version ?? 1) + 1;
  await db.collection(COL).updateOne(
    { _id: doc._id },
    { $set: { data, version, updatedAt: new Date() } }
  );

  log(
    `布局 ${id} 第 ${lineIndex + 1} 行第 ${childIndex + 1} 个组件设置已更新（v${doc.version ?? 1} → v${version}，${Object.keys(cleaned.patch).length} 个字段）`,
    "info",
    "default"
  );

  res.json({ code: 0, msg: "ok", data: { version, settings: after } });
});

/**
 * 组件库：给「添加组件」用。
 *
 * 内置组件的名字在前端 `composables/useCiComponents.ts`（来自客户端源码的
 * `[ComponentInfo]`），这里只负责把「这个账号装了哪些插件、每个插件有哪些组件」列出来。
 * 组件 GUID 与字段表来自离线提取器写入的 ci_component_schemas，按程序集名与
 * 插件库（ci_plugins）做模糊对齐：`ink.lipoly.ext.extraisland` ↔ `ExtraIsland`。
 */
async function componentsHandler(req: any, res: any) {
  try {
    const userId = String((req.auth as any)?.userId || "");
    if (!userId) return res.json({ code: 401, msg: "请先登录" });

    const schemas = await req.db.collection("ci_component_schemas").find({}).toArray();
    const plugins = await req.db
      .collection("ci_plugins")
      .find({ userId: new ObjectId(userId) })
      .project({ pluginId: 1, name: 1, version: 1 })
      .toArray();

    const pluginKeys = (plugins as any[]).map((p: any) => ({
      pluginId: String(p.pluginId || "").toLowerCase(),
      name: String(p.name || p.pluginId || "未知插件"),
      version: String(p.version || ""),
      tail: String(p.pluginId || "").toLowerCase().split(".").pop() || "",
    }));

    const groups = new Map<string, any>();
    const unmatched: any[] = [];

    for (const s of schemas as any[]) {
      const assembly = String(s.assembly || "").toLowerCase();
      const hit =
        pluginKeys.find((p) => p.pluginId === assembly) ||
        pluginKeys.find((p) => p.tail && p.tail === assembly) ||
        pluginKeys.find((p) => p.tail && assembly.includes(p.tail)) ||
        pluginKeys.find((p) => p.pluginId && p.pluginId.endsWith(assembly));

      const component = {
        guid: String(s._id || ""),
        component: String(s.component || ""),
        settingsType: s.settingsType ? String(s.settingsType) : "",
        fieldCount: Array.isArray(s.fields) ? s.fields.length : 0,
        labelCount: Array.isArray(s.fields) ? s.fields.filter((f: any) => f.label).length : 0,
        source: String(s.source || ""),
      };

      if (!hit) {
        unmatched.push(component);
        continue;
      }

      const key = hit.pluginId;
      if (!groups.has(key)) {
        groups.set(key, { pluginId: hit.pluginId, name: hit.name, version: hit.version, components: [] });
      }
      groups.get(key).components.push(component);
    }

    const list = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"));
    for (const g of list) g.components.sort((a: any, b: any) => a.component.localeCompare(b.component));
    unmatched.sort((a, b) => a.component.localeCompare(b.component));

    // 装了、但我们拿不到任何可用组件的插件。列出来是为了让用户明白「为什么我的插件不在这里」，
    // 而不是以为选择器漏了东西。原因只有两种：插件本身没有主界面组件，或组件信息读不出来。
    const matchedIds = new Set(list.map((g: any) => g.pluginId));
    const silent = pluginKeys
      .filter((p: any) => !matchedIds.has(p.pluginId))
      .map((p: any) => ({ pluginId: p.pluginId, name: p.name, version: p.version }))
      .sort((a: any, b: any) => a.name.localeCompare(b.name, "zh"));

    res.json({ code: 0, msg: "ok", data: { plugins: list, unmatched, silent } });
  } catch (e) {
    log(`[ci/layout] 组件库查询失败：${e}`, "error");
    res.json({ code: 500, msg: "内部服务器错误" });
  }
}

export default router;
