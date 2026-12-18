/**
 * 看板课表数据（BoardData）的共享构建：网页看板 /v1/ci/:id/board.json 与
 * 桌面端 /v1/board/sync 共用同一份实现，保证两边看到的课表完全一致。
 *
 * （2026-12-18 22:48）新建：从 router/ci/board.ts 抽出，加上内容哈希 version 与资源更新时间。
 */

import { loadClassBundle } from "./cw2_central";
import { buildCw2Schedule } from "./cw2_schedule";
import { sha256Short, stableStringify } from "./board_config";

/** CW2 的 1=周一..7=周日 → JS 的 0=周日..6=周六 */
function toJsDayOfWeek(d: number): number {
  return d === 7 ? 0 : d;
}

export type BoardScheduleError = "classplan_missing" | "timelayout_missing";

export type BoardScheduleResult =
  | { ok: true; data: any; updatedAt: string | null }
  | { ok: false; error: BoardScheduleError };

function toDate(v: any): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * 构建 BoardData（= 旧 board.json 的全部字段）。
 * 缺课表/时间表时不抛错，返回可枚举的 scheduleError 原因（桌面端 sync 需要）。
 */
export async function buildBoardSchedule(db: any, cls: any): Promise<BoardScheduleResult> {
  const bundle = await loadClassBundle(db, cls);
  if (!bundle.classplan) return { ok: false, error: "classplan_missing" };
  if (!bundle.timelayout) return { ok: false, error: "timelayout_missing" };

  const { schedule, warnings } = buildCw2Schedule({
    classplanData: bundle.classplan.data,
    timelayoutData: bundle.timelayout.data,
    subjectsData: bundle.subjects?.data || {},
    metaId: String(bundle.classplan._id),
    startDate: cls.cw2StartDate || undefined,
  });

  const subjectById = new Map<string, any>(schedule.subjects.map((s: any) => [s.id, s]));
  const subjectByEntry = new Map<string, string>();
  for (const a of schedule.assignments) {
    if (a.subjectId) subjectByEntry.set(a.entryId, a.subjectId);
  }

  /*
   * 单双周用 weekDiv（0=每周，1=单周，2=双周）直接下发，而不是只给 weeks 数组。
   * weeks 是 [1]/[2] 这种**有限周次数组**，一旦学期往后走超出这个范围，
   * 客户端会把整天都过滤掉，表现就是"双周上课时看板说今天没有课"。
   * weekDiv 是无限期的奇偶规则，客户端拿真实周次算奇偶即可。
   */
  const plansRaw = bundle.classplan.data?.classPlans || bundle.classplan.data || {};
  const weekDivByCp = new Map<string, number>();
  for (const [cpId, cp] of Object.entries<any>(plansRaw)) {
    weekDivByCp.set(cpId, Number(cp?.TimeRule?.WeekCountDiv) || 0);
  }

  const days = schedule.days.map((day: any) => ({
    weekDays: (day.dayOfWeek || []).map(toJsDayOfWeek),
    weeks: day.weeks,
    weekDiv: weekDivByCp.get(day.id) ?? 0,
    entries: day.entries.map((e: any) => {
      const subjectId = subjectByEntry.get(e.id) || e.subjectId || null;
      const subject = subjectId ? subjectById.get(subjectId) : null;
      return {
        name: e.title || null,
        type: e.type,
        start: e.startTime,
        end: e.endTime,
        subject: subject?.name ?? null,
        teacher: subject?.teacher ?? null,
      };
    }),
  }));

  // 资源更新时间 = 课表 / 时间表 / 科目 三者 updatedAt 的最大值（没有则 null）
  const stamps = [bundle.classplan, bundle.timelayout, bundle.subjects]
    .map((d: any) => toDate(d?.updatedAt))
    .filter((d): d is Date => !!d);
  const resourceUpdatedAt = stamps.length
    ? new Date(Math.max(...stamps.map((d) => d.getTime()))).toISOString()
    : null;

  const data = {
    identity: cls.identity || "",
    className: cls.name || "",
    orgName: cls.orgName || "",
    weekCountDivTotal: schedule.meta?.maxWeekCycle ?? 2,
    days,
    warnings,
    updatedAt: new Date().toISOString(),
  };

  return { ok: true, data, updatedAt: resourceUpdatedAt };
}

/** schedule.version = 去掉 updatedAt 后的 BoardData 规范化 JSON 的 sha256 前 16 hex（内容不变则 version 不变） */
export function boardScheduleVersion(data: any): string {
  if (!data || typeof data !== "object") return sha256Short("null", 16);
  const { updatedAt: _drop, ...rest } = data;
  return sha256Short(stableStringify(rest), 16);
}

/** 考试安排：与 /v1/ci/:id/exams.json 同源（按班级 owner 的账号存） */
export async function loadBoardExams(db: any, cls: any): Promise<{ entries: any[]; updatedAt: string | null }> {
  const doc = await db.collection("ci_exams").findOne({ userId: cls.userId });
  const entries = Array.isArray(doc?.entries) ? doc.entries : [];
  const t = toDate(doc?.updatedAt);
  return { entries, updatedAt: t ? t.toISOString() : null };
}

export function boardExamsVersion(entries: any[]): string {
  return sha256Short(stableStringify(entries || []), 16);
}
