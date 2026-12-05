/**
 * MCP（Model Context Protocol）工具层（2026-12-05）。
 *
 * 为什么复用 ai_tools：
 *  网页 AI 对话已经有一套「带归属校验 + 写历史版本 + 打快照 + 空节写 EMPTY_GUID」的工具实现，
 *  MCP 再写一套必然漂移。这里只补 4 个「给外部 AI 读起来更顺」的只读/轻写工具：
 *  get_classplan（把 GUID 迷宫展开成人话）、list_devices、platform_stats、send_notification。
 *
 * 能力边界（用户拍板：读 + 写，不含破坏性）：
 *  - 允许：列资源、读资源、建/改时间表与课表、建科目、建班级、绑定、改名、给班级发通知；
 *  - 不允许：重启客户端、删除任何资源、账号类操作、改策略（策略影响全体，先不开）。
 */
import { ObjectId } from "mongodb";
import {
  AI_RESOURCE_COLLECTIONS,
  AI_RESOURCE_LABELS,
  AI_TOOL_DEFINITIONS,
  pickTimelayoutSection,
  runAiTool,
  type AiCreatedItem,
} from "./ai_tools";
import { grantedClassIdsAny } from "./ci_grant";
import { isOnline } from "../grpc/clients";
import { sendNotification } from "../grpc/server";
import type { PatScope } from "./pat";

export interface McpToolContext {
  db: any;
  userId: string;
  created: AiCreatedItem[];
  updated?: AiCreatedItem[];
}

/** 需要写权限的工具（其余按只读处理） */
const WRITE_TOOLS = new Set([
  "create_timelayout",
  "create_subjects",
  "create_classplan",
  "create_class",
  "bind_class",
  "update_classplan",
  "update_timelayout",
  "rename_resource",
  "send_notification",
]);

/** 刻意不开放的（破坏性 / 全局影响），tools/list 里也不出现 */
export const MCP_BLOCKED_NOTE =
  "出于安全考虑，这里不提供重启客户端、删除资源、修改策略与账号类操作；需要请在控制台手动操作。";

const EXTRA_TOOLS = [
  {
    name: "get_classplan",
    description:
      "把一份课表展开成人类可读的表格：每个星期几、第几节上什么科目（把内部 GUID 翻译成科目名与节次时间）。看课表现状、确认改动结果时优先用它，而不是 get_resource。",
    inputSchema: {
      type: "object",
      properties: {
        classplanId: { type: "string", description: "课表 id" },
        weekday: { type: "number", description: "只看某个星期几（1=周一 … 7=周日），省略则全部" },
      },
      required: ["classplanId"],
    },
  },
  {
    name: "list_devices",
    description: "列出你名下班级的集控设备与在线状态。发通知前用它确认哪台机器在线。",
    inputSchema: {
      type: "object",
      properties: {
        classId: { type: "string", description: "只看某个班级，省略则全部" },
      },
    },
  },
  {
    name: "platform_stats",
    description: "查看你这个账号的资源与设备概况（多少班级、课表、时间表、在线设备）。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "send_notification",
    description:
      "给某个班级的在线设备发一条通知（会显示在教室大屏上）。message 尽量简短；默认停留 10 秒。发之前最好先 list_devices 看一下有没有机器在线。",
    inputSchema: {
      type: "object",
      properties: {
        classId: { type: "string", description: "班级 id" },
        message: { type: "string", description: "通知正文，200 字以内" },
        durationSeconds: { type: "number", description: "停留秒数，默认 10" },
        emergency: { type: "boolean", description: "是否紧急（红色、可能强制置顶）" },
        topmost: { type: "boolean", description: "是否置顶显示" },
        speech: { type: "boolean", description: "是否语音朗读" },
      },
      required: ["classId", "message"],
    },
  },
];

function toObjectId(v: any): ObjectId | null {
  const s = String(v || "");
  return ObjectId.isValid(s) ? new ObjectId(s) : null;
}

/** 某个班级是否归我（自己名下，或通过委托授权） */
async function classMine(ctx: McpToolContext, classId: any) {
  const oid = toObjectId(classId);
  if (!oid) return null;
  const own = await ctx.db.collection("ci_classes").findOne({ _id: oid, userId: new ObjectId(ctx.userId) });
  if (own) return own;
  const granted = await grantedClassIdsAny(ctx.db, ctx.userId);
  if (!granted.some((g) => String(g) === String(oid))) return null;
  return ctx.db.collection("ci_classes").findOne({ _id: oid });
}

/** 资源是否可见（自己的；或学校共享的） */
async function resourceVisible(ctx: McpToolContext, collection: string, id: any) {
  const oid = toObjectId(id);
  if (!oid) return null;
  const own = await ctx.db.collection(collection).findOne({ _id: oid, userId: new ObjectId(ctx.userId) });
  if (own) return own;
  // 学校共享：先看自己属于哪些学校
  const memberships = await ctx.db
    .collection("ci_school_members")
    .find({ userId: new ObjectId(ctx.userId) })
    .toArray()
    .catch(() => []);
  if (!memberships.length) return null;
  const schoolIds = memberships.map((m: any) => m.schoolId);
  return ctx.db.collection(collection).findOne({ _id: oid, schoolId: { $in: schoolIds } });
}

const WEEKDAY_LABEL = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 把课表展开成「周X / 第N节 / 科目」 */
async function expandClassplan(ctx: McpToolContext, doc: any, weekdayOnly?: number) {
  const data = doc?.data || {};
  const tlId = data.timelayoutId;
  const subId = data.subjectsId;

  const tlDoc = tlId ? await resourceVisible(ctx, "ci_timelayouts", tlId) : null;
  const subDoc = subId ? await resourceVisible(ctx, "ci_subjects", subId) : null;

  const tlSection = tlDoc ? pickTimelayoutSection(tlDoc.data) : null;
  const layouts: any[] = Array.isArray(tlSection?.section?.Layouts) ? tlSection.section.Layouts : [];

  // 科目：{小写 guid → 名称}
  const subjectNames = new Map<string, string>();
  const subjects = subDoc?.data && typeof subDoc.data === "object" ? subDoc.data : {};
  for (const key of Object.keys(subjects)) {
    const name = String(subjects[key]?.Name ?? "").trim();
    if (name) subjectNames.set(String(key).toLowerCase(), name);
  }

  // 上课时段表：第 N 节 → 起止时间
  const slots: { index: number; start: string; end: string; name: string }[] = [];
  for (const item of layouts) {
    if (Number(item?.TimeType ?? 0) !== 0) continue; // 只取上课
    slots.push({
      index: slots.length + 1,
      start: String(item?.StartTime ?? "").slice(0, 5),
      end: String(item?.EndTime ?? "").slice(0, 5),
      name: String(item?.TimePointName ?? "").trim(),
    });
  }

  const classPlans = data.classPlans && typeof data.classPlans === "object" ? data.classPlans : {};
  const days: any[] = [];
  for (const key of Object.keys(classPlans)) {
    const plan = classPlans[key];
    const rule = plan?.TimeRule || {};
    const wd = Number(rule.WeekDay ?? -1);
    if (!Number.isFinite(wd) || wd < 0 || wd > 6) continue;
    // ClassIsland 里 0 = 周日，1..6 = 周一到周六；这里统一成 1=周一 … 7=周日
    const display = wd === 0 ? 7 : wd;
    if (weekdayOnly && Number(weekdayOnly) !== display) continue;
    const parity = Number(rule.WeekCountDiv ?? 0);

    const classes: any[] = Array.isArray(plan?.Classes) ? plan.Classes : [];
    const periods: any[] = [];
    for (let i = 0; i < Math.max(classes.length, slots.length); i += 1) {
      const slot = slots[i];
      const rawId = String(classes[i]?.SubjectId ?? "");
      const empty = !rawId || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(rawId) || rawId === "00000000-0000-0000-0000-000000000000";
      periods.push({
        节次: i + 1,
        时间: slot ? `${slot.start}-${slot.end}` : null,
        科目: empty ? null : subjectNames.get(rawId.toLowerCase()) || `未知科目(${rawId.slice(0, 8)})`,
      });
    }
    days.push({
      星期: WEEKDAY_LABEL[wd] || `周${wd}`,
      周次规则: parity === 1 ? "单周" : parity === 2 ? "双周" : "每周",
      启用: plan?.IsEnabled !== false,
      节次: periods,
    });
  }

  days.sort((a, b) => {
    const rank = (s: string) => (s === "周日" ? 7 : Number(s.replace("周", "").replace("一", "1").replace("二", "2").replace("三", "3").replace("四", "4").replace("五", "5").replace("六", "6")) || 0);
    return rank(a.星期) - rank(b.星期);
  });

  return {
    ok: true,
    id: String(doc._id),
    name: doc.name,
    version: doc.version,
    时间表: tlDoc ? { id: String(tlDoc._id), name: tlDoc.name } : null,
    科目表: subDoc ? { id: String(subDoc._id), name: subDoc.name } : null,
    每日节数: slots.length,
    上课时间: slots.map((s) => `第${s.index}节 ${s.start}-${s.end}`),
    星期: days,
    提示: days.length ? undefined : "这份课表还没有任何一天的安排（或都已停用）。",
  };
}

async function listDevices(ctx: McpToolContext, classId?: string) {
  const ownClasses = await ctx.db
    .collection("ci_classes")
    .find({ userId: new ObjectId(ctx.userId) }, { projection: { name: 1, identity: 1 } })
    .toArray();
  const grantedIds = await grantedClassIdsAny(ctx.db, ctx.userId);
  const grantedClasses = grantedIds.length
    ? await ctx.db
        .collection("ci_classes")
        .find({ _id: { $in: grantedIds } }, { projection: { name: 1, identity: 1 } })
        .toArray()
    : [];
  const byId = new Map<string, any>();
  for (const c of [...ownClasses, ...grantedClasses]) byId.set(String(c._id), c);

  const filterIds = classId ? [String(classId)] : [...byId.keys()];
  const idObjects = filterIds.map((s) => toObjectId(s)).filter(Boolean) as ObjectId[];

  const clientsList = idObjects.length
    ? await ctx.db
        .collection("ci_clients")
        .find({ classId: { $in: idObjects } })
        .sort({ lastSeen: -1 })
        .limit(200)
        .toArray()
    : [];

  return {
    ok: true,
    total: clientsList.length,
    online: clientsList.filter((d: any) => isOnline(String(d.cuid)) || d.online === true).length,
    devices: clientsList.map((d: any) => {
      const cls = byId.get(String(d.classId));
      return {
        cuid: d.cuid,
        classId: d.classId ? String(d.classId) : null,
        className: cls?.name || d.className || null,
        online: isOnline(String(d.cuid)) || d.online === true,
        mac: d.mac || null,
        lastSeen: d.lastSeen || null,
        上报标识: d.identity || null,
      };
    }),
  };
}

async function platformStats(ctx: McpToolContext) {
  const uid = new ObjectId(ctx.userId);
  const ownClasses = await ctx.db.collection("ci_classes").countDocuments({ userId: uid });
  const grantedIds = await grantedClassIdsAny(ctx.db, ctx.userId);
  const byType: any[] = [];
  for (const type of Object.keys(AI_RESOURCE_COLLECTIONS)) {
    const collection = AI_RESOURCE_COLLECTIONS[type];
    const n = await ctx.db.collection(collection).countDocuments({ userId: uid });
    byType.push({ 类型: AI_RESOURCE_LABELS[type] || type, 数量: n });
  }
  const grantedClasses = grantedIds.length
    ? await ctx.db.collection("ci_clients").countDocuments({ classId: { $in: grantedIds } })
    : 0;
  const ownDeviceIds = await ctx.db
    .collection("ci_classes")
    .find({ userId: uid }, { projection: { _id: 1 } })
    .toArray();
  const deviceTotal = ownDeviceIds.length
    ? await ctx.db.collection("ci_clients").countDocuments({ classId: { $in: ownDeviceIds.map((c: any) => c._id) } })
    : 0;
  return {
    ok: true,
    班级: { 自己的: ownClasses, 受托的: grantedIds.length },
    资源: byType,
    设备: { 自己的: deviceTotal, 受托班级的: grantedClasses },
    在线连接提示: "在线状态按当前服务进程内的长连接判断，重启服务后可能短暂显示离线。",
  };
}

async function sendToClass(ctx: McpToolContext, args: any) {
  const cls = await classMine(ctx, args.classId);
  if (!cls) return { ok: false, error: "班级不存在，或不在你的管理范围内" };
  const message = String(args.message ?? "").trim();
  if (!message) return { ok: false, error: "message 不能为空" };
  if (message.length > 200) return { ok: false, error: "message 不要超过 200 字" };

  const devices = await ctx.db
    .collection("ci_clients")
    .find({ classId: cls._id }, { projection: { cuid: 1, online: 1 } })
    .toArray();
  const payload = {
    MessageContent: message,
    DurationSeconds: Number.isFinite(Number(args.durationSeconds)) ? Number(args.durationSeconds) : 10,
    IsEmergency: !!args.emergency,
    IsTopmost: !!args.topmost,
    IsSpeechEnabled: !!args.speech,
  };

  let sent = 0;
  const offline: string[] = [];
  const failed: string[] = [];
  for (const d of devices) {
    const cuid = String(d.cuid);
    if (!isOnline(cuid)) {
      offline.push(cuid);
      continue;
    }
    try {
      if (sendNotification(cuid, payload)) sent += 1;
      else failed.push(cuid);
    } catch {
      failed.push(cuid);
    }
  }

  return {
    ok: sent > 0,
    error: sent > 0 ? undefined : devices.length ? "没有在线设备，通知没有发出去" : "这个班级还没有绑定任何设备",
    班级: cls.name,
    发送成功: sent,
    离线: offline.length,
    失败: failed.length,
    设备总数: devices.length,
  };
}

/** MCP tools/list 的结果：OpenAI 风格的定义转成 MCP 的 {name, description, inputSchema} */
export function mcpToolList() {
  const forwarded = AI_TOOL_DEFINITIONS.map((t: any) => ({
    name: t.function.name,
    description: t.function.description,
    inputSchema: t.function.parameters,
  }));
  return [...forwarded, ...EXTRA_TOOLS];
}

export function toolNeedsWrite(name: string): boolean {
  return WRITE_TOOLS.has(name);
}

/** 执行一个 MCP 工具。失败一律返回 { ok:false, error }，由调用方包成 isError 的 content。 */
export async function runMcpTool(ctx: McpToolContext, name: string, args: any): Promise<any> {
  if (name === "get_classplan") {
    const oid = toObjectId(args?.classplanId);
    if (!oid) return { ok: false, error: "classplanId 不是合法的 id" };
    const doc = await resourceVisible(ctx, "ci_classplans", oid);
    if (!doc) return { ok: false, error: "课表不存在，或不在你的可见范围内" };
    return expandClassplan(ctx, doc, args?.weekday ? Number(args.weekday) : undefined);
  }

  if (name === "list_devices") return listDevices(ctx, args?.classId ? String(args.classId) : undefined);
  if (name === "platform_stats") return platformStats(ctx);
  if (name === "send_notification") return sendToClass(ctx, args || {});

  // 其余全部转发给网页 AI 用的那套实现，规则完全一致
  return runAiTool(ctx as any, name, args);
}

export function mcpScopesFor(name: string): PatScope {
  return toolNeedsWrite(name) ? "write" : "read";
}
