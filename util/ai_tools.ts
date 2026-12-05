//（2026-12-05 21:05）AI 对话创建用到的工具集。
// 设计原则：
// 1) 所有写操作都以 `req.auth.userId` 为所有者，和后台其它接口保持同一套归属语义；
// 2) 「改」只提供追加/覆盖单个星期与调整时段，绝不提供删除资源 —— 模型误删是不可接受的；
// 3) 返回给模型的一律是精简 JSON（不要让模型把整份 7 天课表再复述一遍）。
import crypto from "crypto";
import { ObjectId } from "mongodb";
import { EMPTY_GUID } from "./ci_data.ts";
import { snapshotDoc } from "./ci_snapshot.ts";

/** 资源类型 → 集合名（与 util/ci_resource.ts 的 RESOURCE_LABELS 保持一致） */
export const AI_RESOURCE_COLLECTIONS: Record<string, string> = {
  classplan: "ci_classplans",
  timelayout: "ci_timelayouts",
  subjects: "ci_subjects",
  policy: "ci_policies",
  layout: "ci_layouts",
};

export const AI_RESOURCE_LABELS: Record<string, string> = {
  classplan: "课表",
  timelayout: "时间表",
  subjects: "科目",
  policy: "策略",
  layout: "主页面布局",
};

/** 本次对话里新建出来的东西，前端要拿它渲染「已创建」卡片 */
export interface AiCreatedItem {
  type: string;
  id: string;
  name: string;
  extra?: string;
}

export interface AiToolContext {
  db: any;
  userId: string;
  created: AiCreatedItem[];
  /** 被改动的既有资源，前端「本次已更新」用它 */
  updated?: AiCreatedItem[];
}

/** 星期几：ClassIsland 里 1=周一 … 6=周六、0=周日 */
const WEEKDAY_LABELS: Record<number, string> = {
  1: "周一",
  2: "周二",
  3: "周三",
  4: "周四",
  5: "周五",
  6: "周六",
  0: "周日",
};

/** 把 "7:00" / "07:00" / "07:00:00" 统一成 "HH:MM:SS" */
export function normalizeClock(raw: any): string | null {
  const m = String(raw ?? "").trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const s = Number(m[3] || 0);
  if (h > 23 || mi > 59 || s > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function clockSeconds(t: string): number {
  const [h, m, s] = t.split(":").map(Number);
  return h * 3600 + m * 60 + s;
}

/** 校验资源归属：只能操作自己名下的资源 */
async function ownResource(ctx: AiToolContext, type: string, id: any): Promise<any | null> {
  const collection = AI_RESOURCE_COLLECTIONS[type];
  if (!collection) return null;
  if (!ObjectId.isValid(String(id))) return null;
  return ctx.db.collection(collection).findOne({
    _id: new ObjectId(String(id)),
    userId: new ObjectId(ctx.userId),
  });
}

async function insertResource(
  ctx: AiToolContext,
  type: string,
  name: string,
  data: any,
  extra?: string,
): Promise<AiCreatedItem> {
  const collection = AI_RESOURCE_COLLECTIONS[type];
  const doc = {
    _id: new ObjectId(),
    userId: new ObjectId(ctx.userId),
    name,
    data,
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await ctx.db.collection(collection).insertOne(doc);
  const item: AiCreatedItem = { type, id: String(doc._id), name, extra };
  ctx.created.push(item);
  return item;
}

/** 取出时间表里「真正下发」的那份布局（manifest 走的是 Layouts） */
export function pickTimelayoutSection(data: any): { uuid: string; section: any } | null {
  if (!data || typeof data !== "object") return null;
  for (const [uuid, section] of Object.entries<any>(data)) {
    if (section && Array.isArray(section.Layouts) && section.Layouts.length) {
      return { uuid, section };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 工具定义（交给模型看的 schema）
// ---------------------------------------------------------------------------

const TYPE_ENUM = ["timelayout", "subjects", "classplan", "policy", "layout"];

export const AI_TOOL_DEFINITIONS = [
  {
    type: "function" as const,
    function: {
      name: "list_resources",
      description: "列出当前账号已有的教学资源（时间表 / 科目 / 课表 / 策略 / 主页面布局）。创建前先看一眼，能复用就复用。",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", enum: TYPE_ENUM, description: "资源类型" },
          keyword: { type: "string", description: "按名称模糊筛选，可省略" },
        },
        required: ["type"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_resource",
      description: "读取某个资源的完整内容（JSON）。修改前用它确认现状。",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", enum: TYPE_ENUM },
          id: { type: "string", description: "资源 id（24 位十六进制）" },
        },
        required: ["type", "id"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "create_timelayout",
      description:
        "创建一份时间表。periods 按时间顺序给出，kind=class 是上课、kind=break 是课间/午休。时间用 24 小时制 HH:MM。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "时间表名称，如「夏季作息」" },
          periods: {
            type: "array",
            description: "时间段列表，必须按开始时间升序",
            items: {
              type: "object",
              properties: {
                label: { type: "string", description: "上课时段可写「第1节」；课间可写「课间」「午休」" },
                start: { type: "string", description: "开始时间 HH:MM" },
                end: { type: "string", description: "结束时间 HH:MM" },
                kind: { type: "string", enum: ["class", "break"], description: "默认 class" },
              },
              required: ["start", "end"],
            },
          },
        },
        required: ["name", "periods"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "create_subjects",
      description: "创建一份科目表（科目名 + 可选简称 / 任课老师 / 是否室外）。课表里的每一节课都要引用这里的科目。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "科目表名称，如「高一科目表」" },
          subjects: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: "科目名，如「语文」" },
                initial: { type: "string", description: "简称，可省略（默认取第一个字）" },
                teacherName: { type: "string", description: "任课老师，可省略" },
                isOutDoor: { type: "boolean", description: "是否室外课，可省略" },
              },
              required: ["name"],
            },
          },
        },
        required: ["name", "subjects"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "create_classplan",
      description:
        "创建一份课表。必须引用已存在的时间表与科目表；days 里每天给一串科目名（按上课时段的顺序），空字符串或 null 表示该节没课。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "课表名称，如「高一 3 班课表」" },
          timelayoutId: { type: "string", description: "时间表资源 id" },
          subjectsId: { type: "string", description: "科目表资源 id" },
          days: {
            type: "array",
            items: {
              type: "object",
              properties: {
                weekday: { type: "number", description: "1=周一 … 6=周六、0=周日" },
                name: { type: "string", description: "这一天课表的名字，默认「周X」" },
                subjects: {
                  type: "array",
                  items: { type: "string" },
                  description: "按上课时段顺序的科目名，空字符串表示没课",
                },
              },
              required: ["weekday", "subjects"],
            },
          },
        },
        required: ["name", "timelayoutId", "subjectsId", "days"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "list_classes",
      description: "列出当前账号自己的班级（含已关联的资源 id）。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "create_class",
      description: "创建一个班级。identity 是班级标识（老师自己认得的编号，如「704」），可省略（默认用班级名）。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "班级名称，如「高一 3 班」" },
          identity: { type: "string", description: "班级标识，可省略" },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "bind_class",
      description: "把已有资源绑定到班级上。只传需要改的字段；传空字符串表示解除绑定。",
      parameters: {
        type: "object",
        properties: {
          classId: { type: "string", description: "班级 id" },
          classplanId: { type: "string", description: "课表 id，可省略" },
          timelayoutId: { type: "string", description: "时间表 id，可省略" },
          subjectsId: { type: "string", description: "科目表 id，可省略" },
          policyId: { type: "string", description: "策略 id，可省略" },
        },
        required: ["classId"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "update_classplan",
      description:
        "修改一份已有课表的某几天（其他星期不动）。mode=merge 只覆盖列出的星期；mode=replace 会清掉没列出的星期。每天给按上课时段顺序的科目名。",
      parameters: {
        type: "object",
        properties: {
          classplanId: { type: "string", description: "课表 id" },
          mode: { type: "string", enum: ["merge", "replace"], description: "默认 merge" },
          days: {
            type: "array",
            items: {
              type: "object",
              properties: {
                weekday: { type: "number", description: "1=周一 … 6=周六、0=周日" },
                name: { type: "string", description: "可省略，默认沿用/生成「周X」" },
                subjects: { type: "array", items: { type: "string" }, description: "按上课时段顺序的科目名，空字符串表示没课" },
              },
              required: ["weekday", "subjects"],
            },
          },
        },
        required: ["classplanId", "days"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "update_timelayout",
      description:
        "整份替换一份时间表的作息时段（原来的时段会被覆盖）。如果这份时间表已被课表引用、且上课时段数量变化，会影响那些课表的对齐——改动前先告诉用户。",
      parameters: {
        type: "object",
        properties: {
          timelayoutId: { type: "string", description: "时间表 id" },
          name: { type: "string", description: "新的时间表名称，可省略（省略则保留原名）" },
          periods: {
            type: "array",
            description: "完整的时间段列表，按开始时间升序",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                start: { type: "string" },
                end: { type: "string" },
                kind: { type: "string", enum: ["class", "break"] },
              },
              required: ["start", "end"],
            },
          },
        },
        required: ["timelayoutId", "periods"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "rename_resource",
      description: "只改资源名字，不动内容（不产生新版本）。",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", enum: TYPE_ENUM },
          id: { type: "string" },
          name: { type: "string", description: "新名字" },
        },
        required: ["type", "id", "name"],
      },
    },
  },
];

// ---------------------------------------------------------------------------
// 工具执行
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 「改」用到的公共逻辑
// ---------------------------------------------------------------------------

/** 写回时同步补 ci_history 与快照，行为与 util/ci_resource.ts 的 update() 一致 */
async function bumpResource(
  ctx: AiToolContext,
  type: string,
  doc: any,
  nextData: any,
  detail: string,
  nextName?: string,
): Promise<number> {
  const collection = AI_RESOURCE_COLLECTIONS[type];
  const prevVersion = Number(doc.version) || 1;
  const nextVersion = prevVersion + 1;

  await ctx.db.collection("ci_history").insertOne({
    resourceCollection: collection,
    resourceId: doc._id,
    version: prevVersion,
    name: doc.name,
    data: doc.data,
    userId: new ObjectId(ctx.userId),
    createdAt: new Date(),
  });
  await snapshotDoc({
    db: ctx.db,
    collection,
    doc,
    reason: "update",
    userId: ctx.userId,
    detail,
  });

  const set: any = { data: nextData, version: nextVersion, updatedAt: new Date() };
  if (nextName) set.name = nextName;
  await ctx.db.collection(collection).updateOne({ _id: doc._id }, { $set: set });
  return nextVersion;
}

/** 把 periods 参数校验并转成 ClassIsland 的 Layouts */
function buildLayouts(periodList: any[]): { ok: true; layouts: any[] } | { ok: false; error: string } {
  if (!periodList.length) return { ok: false, error: "periods 不能为空" };
  const layouts: any[] = [];
  let prevEnd = -1;
  for (const p of periodList) {
    const start = normalizeClock(p?.start);
    const end = normalizeClock(p?.end);
    if (!start || !end) return { ok: false, error: `时间格式不对：${p?.start} - ${p?.end}（需要 HH:MM）` };
    if (clockSeconds(end) <= clockSeconds(start)) {
      return { ok: false, error: `结束时间必须晚于开始时间：${start} - ${end}` };
    }
    if (clockSeconds(start) < prevEnd) {
      return { ok: false, error: `时间段必须按时间升序且不重叠：${start} 早于上一段的结束时间` };
    }
    prevEnd = clockSeconds(end);
    const kind = String(p?.kind || "class") === "break" ? 1 : 0;
    layouts.push({
      StartSecond: "",
      EndSecond: "",
      StartTime: start,
      EndTime: end,
      TimeType: kind,
      IsHideDefault: false,
      DefaultClassId: EMPTY_GUID,
      BreakName: kind === 1 ? String(p?.label || "课间") : "",
      ActionSet: null,
      AttachedObjects: {},
      IsActive: false,
    });
  }
  return { ok: true, layouts };
}

/** 科目表 data → 科目名 → GUID */
function subjectNameMap(subjectsData: any): Map<string, string> {
  const map = new Map<string, string>();
  for (const [guid, sub] of Object.entries<any>(subjectsData || {})) {
    if (sub?.Name) map.set(String(sub.Name), guid);
  }
  return map;
}

/** 课表里某一天 → 一节课的 SubjectId 列表 */
function buildClassSlots(
  slotCount: number,
  names: string[],
  nameToGuid: Map<string, string>,
  unknown: Set<string>,
): { SubjectId: string }[] {
  const out: { SubjectId: string }[] = [];
  for (let i = 0; i < slotCount; i++) {
    const raw = String(names[i] ?? "").trim();
    if (!raw) {
      out.push({ SubjectId: EMPTY_GUID });
      continue;
    }
    const guid = nameToGuid.get(raw);
    if (!guid) {
      unknown.add(raw);
      out.push({ SubjectId: EMPTY_GUID });
      continue;
    }
    out.push({ SubjectId: guid });
  }
  return out;
}

export async function runAiTool(
  ctx: AiToolContext,
  name: string,
  rawArgs: any,
): Promise<any> {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

  if (name === "list_resources") {
    const type = String(args.type || "");
    const collection = AI_RESOURCE_COLLECTIONS[type];
    if (!collection) return { ok: false, error: `未知资源类型 ${type}` };
    const filter: any = { userId: new ObjectId(ctx.userId) };
    if (args.keyword) filter.name = { $regex: String(args.keyword), $options: "i" };
    const docs = await ctx.db
      .collection(collection)
      .find(filter, { projection: { name: 1, version: 1, updatedAt: 1 } })
      .sort({ updatedAt: -1 })
      .limit(30)
      .toArray();
    return {
      ok: true,
      type,
      label: AI_RESOURCE_LABELS[type],
      items: docs.map((d: any) => ({
        id: String(d._id),
        name: d.name,
        version: d.version,
        updatedAt: d.updatedAt,
      })),
    };
  }

  if (name === "get_resource") {
    const type = String(args.type || "");
    const doc = await ownResource(ctx, type, args.id);
    if (!doc) return { ok: false, error: "资源不存在或不属于你" };
    return { ok: true, type, id: String(doc._id), name: doc.name, version: doc.version, data: doc.data };
  }

  if (name === "create_timelayout") {
    const periodList = Array.isArray(args.periods) ? args.periods : [];
    if (!periodList.length) return { ok: false, error: "periods 不能为空" };
    const layouts: any[] = [];
    let prevEnd = -1;
    for (const p of periodList) {
      const start = normalizeClock(p?.start);
      const end = normalizeClock(p?.end);
      if (!start || !end) return { ok: false, error: `时间格式不对：${p?.start} - ${p?.end}（需要 HH:MM）` };
      if (clockSeconds(end) <= clockSeconds(start)) {
        return { ok: false, error: `结束时间必须晚于开始时间：${start} - ${end}` };
      }
      if (clockSeconds(start) < prevEnd) {
        return { ok: false, error: `时间段必须按时间升序且不重叠：${start} 早于上一段的结束时间` };
      }
      prevEnd = clockSeconds(end);
      const kind = String(p?.kind || "class") === "break" ? 1 : 0;
      layouts.push({
        StartSecond: "",
        EndSecond: "",
        StartTime: start,
        EndTime: end,
        TimeType: kind,
        IsHideDefault: false,
        DefaultClassId: EMPTY_GUID,
        BreakName: kind === 1 ? String(p?.label || "课间") : "",
        ActionSet: null,
        AttachedObjects: {},
        IsActive: false,
      });
    }
    const uuid = crypto.randomUUID();
    const className = String(args.name || "时间表").trim() || "时间表";
    const data = { [uuid]: { Name: className, Layouts: layouts } };
    const item = await insertResource(ctx, "timelayout", className, data, `${layouts.length} 个时间段`);
    return {
      ok: true,
      id: item.id,
      name: className,
      uuid,
      totalPeriods: layouts.length,
      classSlots: layouts.filter((l) => l.TimeType === 0).length,
      breaks: layouts.filter((l) => l.TimeType === 1).length,
    };
  }

  if (name === "create_subjects") {
    const list = Array.isArray(args.subjects) ? args.subjects : [];
    const data: Record<string, any> = {};
    const mapping: Record<string, string> = {};
    for (const s of list) {
      const n = String(s?.name || "").trim();
      if (!n) continue;
      const uuid = crypto.randomUUID();
      data[uuid] = {
        Name: n,
        Initial: String(s?.initial || n.charAt(0)),
        TeacherName: String(s?.teacherName || ""),
        IsOutDoor: !!s?.isOutDoor,
        AttachedObjects: {},
        IsActive: false,
      };
      mapping[n] = uuid;
    }
    const subjectName = String(args.name || "科目表").trim() || "科目表";
    const item = await insertResource(ctx, "subjects", subjectName, data, `${Object.keys(data).length} 个科目`);
    return { ok: true, id: item.id, name: subjectName, subjects: mapping };
  }

  if (name === "create_classplan") {
    const timelayout = await ownResource(ctx, "timelayout", args.timelayoutId);
    if (!timelayout) return { ok: false, error: "时间表不存在或不属于你" };
    const subjects = await ownResource(ctx, "subjects", args.subjectsId);
    if (!subjects) return { ok: false, error: "科目表不存在或不属于你" };

    const picked = pickTimelayoutSection(timelayout.data);
    if (!picked) return { ok: false, error: "这份时间表里没有可用的 Layouts（可能只是空壳），请重新创建时间表" };
    const classSlots = picked.section.Layouts.filter((l: any) => Number(l?.TimeType) === 0);
    if (!classSlots.length) return { ok: false, error: "这份时间表里没有上课时段" };

    const nameToGuid = new Map<string, string>();
    for (const [guid, sub] of Object.entries<any>(subjects.data || {})) {
      if (sub?.Name) nameToGuid.set(String(sub.Name), guid);
    }
    const unknown = new Set<string>();

    const days = Array.isArray(args.days) ? args.days : [];
    if (!days.length) return { ok: false, error: "days 不能为空" };
    const classPlans: Record<string, any> = {};
    for (const d of days) {
      const weekday = Number(d?.weekday);
      if (![0, 1, 2, 3, 4, 5, 6].includes(weekday)) {
        return { ok: false, error: `weekday 只能是 0-6：${d?.weekday}` };
      }
      const list = Array.isArray(d?.subjects) ? d.subjects : [];
      if (list.length > classSlots.length) {
        return {
          ok: false,
          error: `${WEEKDAY_LABELS[weekday]}给了 ${list.length} 节课，但这份时间表只有 ${classSlots.length} 个上课时段`,
        };
      }
      const classes = classSlots.map((_: any, i: number) => {
        const raw = String(list[i] ?? "").trim();
        if (!raw) return { SubjectId: EMPTY_GUID };
        const guid = nameToGuid.get(raw);
        if (!guid) {
          unknown.add(raw);
          return { SubjectId: EMPTY_GUID };
        }
        return { SubjectId: guid };
      });
      classPlans[crypto.randomUUID()] = {
        TimeLayoutId: picked.uuid,
        TimeRule: { WeekDay: weekday, WeekCountDiv: 0 },
        Classes: classes,
        Name: String(d?.name || WEEKDAY_LABELS[weekday]),
        IsOverlay: false,
        IsEnabled: true,
      };
    }
    if (unknown.size) {
      return {
        ok: false,
        error: `这些科目不在科目表里：${[...unknown].join("、")}。先用 create_subjects 建好科目表再排课。`,
      };
    }
    const planName = String(args.name || "课表").trim() || "课表";
    const data = {
      classPlans,
      timelayoutId: new ObjectId(String(args.timelayoutId)),
      subjectsId: String(args.subjectsId),
    };
    const item = await insertResource(ctx, "classplan", planName, data, `${days.length} 天`);
    return { ok: true, id: item.id, name: planName, days: days.length, classSlots: classSlots.length };
  }

  if (name === "list_classes") {
    const docs = await ctx.db
      .collection("ci_classes")
      .find({ userId: new ObjectId(ctx.userId) })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
    return {
      ok: true,
      items: docs.map((d: any) => ({
        id: String(d._id),
        name: d.name,
        identity: d.identity,
        classplanId: d.classplanId ? String(d.classplanId) : null,
        timelayoutId: d.timelayoutId ? String(d.timelayoutId) : null,
        subjectsId: d.subjectsId ? String(d.subjectsId) : null,
        policyId: d.policyId ? String(d.policyId) : null,
      })),
    };
  }

  if (name === "create_class") {
    const className = String(args.name || "").trim();
    if (!className) return { ok: false, error: "name 不能为空" };
    const identity = String(args.identity || className).trim();
    const doc = {
      _id: new ObjectId(),
      userId: new ObjectId(ctx.userId),
      identity,
      name: className,
      orgName: "",
      classplanId: null,
      timelayoutId: null,
      subjectsId: null,
      settingsId: null,
      policyId: null,
      layoutId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await ctx.db.collection("ci_classes").insertOne(doc);
    const item: AiCreatedItem = { type: "class", id: String(doc._id), name: className, extra: identity };
    ctx.created.push(item);
    return { ok: true, id: item.id, name: className, identity };
  }

  if (name === "bind_class") {
    const classId = String(args.classId || "");
    if (!ObjectId.isValid(classId)) return { ok: false, error: "classId 非法" };
    const cls = await ctx.db
      .collection("ci_classes")
      .findOne({ _id: new ObjectId(classId), userId: new ObjectId(ctx.userId) });
    if (!cls) return { ok: false, error: "班级不存在或不属于你" };

    const set: any = {};
    const pairs: Array<[string, string]> = [
      ["classplanId", "classplan"],
      ["timelayoutId", "timelayout"],
      ["subjectsId", "subjects"],
      ["policyId", "policy"],
    ];
    for (const [field, type] of pairs) {
      const raw = args[field];
      if (raw === undefined) continue;
      const value = String(raw ?? "").trim();
      if (!value) {
        set[field] = null;
        continue;
      }
      const doc = await ownResource(ctx, type, value);
      if (!doc) return { ok: false, error: `${AI_RESOURCE_LABELS[type]} ${value} 不存在或不属于你` };
      set[field] = new ObjectId(value);
    }
    if (!Object.keys(set).length) return { ok: false, error: "没有需要修改的字段" };
    set.updatedAt = new Date();
    await ctx.db.collection("ci_classes").updateOne({ _id: cls._id }, { $set: set });
    (ctx.updated ||= []).push({ type: "class", id: classId, name: cls.name, extra: "绑定资源" });
    return { ok: true, classId, name: cls.name, updated: Object.keys(set).filter((k) => k !== "updatedAt") };
  }

  if (name === "update_classplan") {
    const doc = await ownResource(ctx, "classplan", args.classplanId);
    if (!doc) return { ok: false, error: "课表不存在或不属于你" };

    const tlId = doc.data?.timelayoutId;
    const subId = doc.data?.subjectsId;
    if (!tlId || !subId) return { ok: false, error: "这份课表没有关联时间表或科目表，请先用 bind_class 或编辑器补上" };
    const timelayout = await ownResource(ctx, "timelayout", tlId);
    if (!timelayout) return { ok: false, error: "课表引用的时间表不存在或不属于你" };
    const subjects = await ownResource(ctx, "subjects", subId);
    if (!subjects) return { ok: false, error: "课表引用的科目表不存在或不属于你" };

    const picked = pickTimelayoutSection(timelayout.data);
    if (!picked) return { ok: false, error: "这份时间表里没有可用的 Layouts" };
    const slotCount = picked.section.Layouts.filter((l: any) => Number(l?.TimeType) === 0).length;
    if (!slotCount) return { ok: false, error: "这份时间表里没有上课时段" };

    const nameToGuid = subjectNameMap(subjects.data);
    const unknown = new Set<string>();
    const days = Array.isArray(args.days) ? args.days : [];
    if (!days.length) return { ok: false, error: "days 不能为空" };
    const mode = String(args.mode || "merge") === "replace" ? "replace" : "merge";

    // 复制一份，避免就地改到数据库里的原始对象
    const classPlans: Record<string, any> = JSON.parse(JSON.stringify(doc.data?.classPlans || {}));
    const byWeekday = new Map<number, string>();
    for (const [uuid, plan] of Object.entries<any>(classPlans)) {
      byWeekday.set(Number(plan?.TimeRule?.WeekDay), uuid);
    }

    const touched: string[] = [];
    for (const d of days) {
      const weekday = Number(d?.weekday);
      if (![0, 1, 2, 3, 4, 5, 6].includes(weekday)) {
        return { ok: false, error: `weekday 只能是 0-6：${d?.weekday}` };
      }
      const list = Array.isArray(d?.subjects) ? d.subjects : [];
      if (list.length > slotCount) {
        return {
          ok: false,
          error: `${WEEKDAY_LABELS[weekday]}给了 ${list.length} 节课，但这份时间表只有 ${slotCount} 个上课时段`,
        };
      }
      const classes = buildClassSlots(slotCount, list, nameToGuid, unknown);
      const uuid = byWeekday.get(weekday);
      if (uuid) {
        classPlans[uuid] = {
          ...classPlans[uuid],
          TimeLayoutId: picked.uuid,
          Classes: classes,
          Name: String(d?.name || classPlans[uuid]?.Name || WEEKDAY_LABELS[weekday]),
          IsEnabled: true,
        };
      } else {
        const newUuid = crypto.randomUUID();
        classPlans[newUuid] = {
          TimeLayoutId: picked.uuid,
          TimeRule: { WeekDay: weekday, WeekCountDiv: 0 },
          Classes: classes,
          Name: String(d?.name || WEEKDAY_LABELS[weekday]),
          IsOverlay: false,
          IsEnabled: true,
        };
        byWeekday.set(weekday, newUuid);
      }
      touched.push(WEEKDAY_LABELS[weekday]);
    }
    if (unknown.size) {
      return {
        ok: false,
        error: `这些科目不在科目表里：${[...unknown].join("、")}。先补科目表再排课。`,
      };
    }

    let removed = 0;
    if (mode === "replace") {
      const keep = new Set(days.map((d: any) => Number(d?.weekday)));
      for (const [uuid, plan] of Object.entries<any>(classPlans)) {
        if (!keep.has(Number(plan?.TimeRule?.WeekDay))) {
          delete classPlans[uuid];
          removed++;
        }
      }
    }

    const nextData = { ...doc.data, classPlans, timelayoutId: tlId, subjectsId: subId };
    const version = await bumpResource(
      ctx,
      "classplan",
      doc,
      nextData,
      `AI 修改课表：${touched.join("、")}${mode === "replace" ? `（清掉 ${removed} 天）` : ""}`,
    );
    (ctx.updated ||= []).push({
      type: "classplan",
      id: String(doc._id),
      name: doc.name,
      extra: `v${version} · ${touched.join("、")}`,
    });
    return {
      ok: true,
      id: String(doc._id),
      name: doc.name,
      version,
      changedDays: touched,
      mode,
      removedDays: removed,
      classSlots: slotCount,
    };
  }

  if (name === "update_timelayout") {
    const doc = await ownResource(ctx, "timelayout", args.timelayoutId);
    if (!doc) return { ok: false, error: "时间表不存在或不属于你" };
    const periodList = Array.isArray(args.periods) ? args.periods : [];
    const built = buildLayouts(periodList);
    if (!built.ok) return built;

    const picked = pickTimelayoutSection(doc.data);
    if (!picked) return { ok: false, error: "这份时间表里没有可用的 Layouts，建议直接新建一份" };
    const beforeSlots = picked.section.Layouts.filter((l: any) => Number(l?.TimeType) === 0).length;
    const afterSlots = built.layouts.filter((l) => l.TimeType === 0).length;

    const nextName = args.name ? String(args.name).trim() : "";
    const section = {
      ...picked.section,
      Layouts: built.layouts,
      ...(nextName ? { Name: nextName } : {}),
    };
    const nextData = { ...doc.data, [picked.uuid]: section };
    const version = await bumpResource(
      ctx,
      "timelayout",
      doc,
      nextData,
      `AI 调整时段：${picked.section.Layouts.length} → ${built.layouts.length} 段`,
      nextName || undefined,
    );

    // 已被课表引用时，上课时段数量变化会让那些课表对不齐，必须让模型转告用户
    const referencing = await ctx.db
      .collection("ci_classplans")
      .find({ userId: new ObjectId(ctx.userId), "data.timelayoutId": doc._id }, { projection: { name: 1 } })
      .limit(10)
      .toArray();
    const warning =
      referencing.length && beforeSlots !== afterSlots
        ? `上课时段从 ${beforeSlots} 个变成 ${afterSlots} 个，以下课表需要重新排：${referencing
            .map((r: any) => r.name)
            .join("、")}`
        : undefined;

    (ctx.updated ||= []).push({
      type: "timelayout",
      id: String(doc._id),
      name: nextName || doc.name,
      extra: `v${version} · ${afterSlots} 节`,
    });

    return {
      ok: true,
      id: String(doc._id),
      name: nextName || doc.name,
      version,
      classSlots: afterSlots,
      breaks: built.layouts.filter((l) => l.TimeType === 1).length,
      referencingClassplans: referencing.length,
      warning,
    };
  }

  if (name === "rename_resource") {
    const type = String(args.type || "");
    const nextName = String(args.name || "").trim();
    if (!nextName) return { ok: false, error: "name 不能为空" };
    const doc = await ownResource(ctx, type, args.id);
    if (!doc) return { ok: false, error: "资源不存在或不属于你" };
    await ctx.db
      .collection(AI_RESOURCE_COLLECTIONS[type])
      .updateOne({ _id: doc._id }, { $set: { name: nextName, updatedAt: new Date() } });
    (ctx.updated ||= []).push({ type, id: String(doc._id), name: nextName, extra: "改名" });
    return { ok: true, id: String(doc._id), from: doc.name, to: nextName };
  }

  return { ok: false, error: `未知工具 ${name}` };
}
