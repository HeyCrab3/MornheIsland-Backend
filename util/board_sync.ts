/**
 * 看板桌面端 sync 响应构建（pair 的首包与 /v1/board/sync 共用）。
 *
 * 响应是设备端**扁平信封**（不套 {code,msg,data}）：顶层直接是 payload。
 * 形状见 docs/board-desktop/P0-architecture.md §10.3。
 *
 * （2026-12-18 22:52）新建：P1.1 同步协议。
 */

import { BOARD_POLL_INTERVAL_SECONDS, BOARD_PROTOCOL_VERSION, normalizeMacList } from "./board_identity";
import { loadEffectiveBoardConfig, type BoardConfig } from "./board_config";
import {
  boardExamsVersion,
  boardScheduleVersion,
  buildBoardSchedule,
  loadBoardExams,
  type BoardScheduleError,
} from "./board_schedule";

export interface BoardKnown {
  classId?: string;
  configRevision?: number;
  scheduleVersion?: string;
  examsVersion?: string;
}

export interface BoardSyncPayload {
  protocolVersion: number;
  serverTime: string;
  pollIntervalSeconds: number;
  device: {
    boardDeviceId: string;
    name: string;
    classId: string;
    className: string;
    orgName: string;
    /** 班级代号（ci_classes.identity，老师自己填的「班级标识」）；2026-12-19 新增，看板顶部「班级名称 | 班级代号」用 */
    classCode: string;
    onlineSince: string | null;
  };
  config: {
    revision: number;
    updatedAt: string | null;
    hash: string;
    values: BoardConfig;
    lockedKeys: string[];
    sources: Record<string, string>;
  };
  schedule?: { version: string; updatedAt: string | null; data: any } | null;
  scheduleError?: BoardScheduleError;
  exams?: { version: string; updatedAt: string | null; entries: any[] };
  notifications: any[];
  commands: any[];
}

function iso(v: any): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * 构建 sync 响应。
 *  - config 始终返回（整包生效配置，客户端不做 merge）；
 *  - 若 known.classId !== 当前班级，或 known.scheduleVersion/examsVersion 与当前不一致（或缺省）→ 返回该字段；
 *    一致则**省略**（客户端保留缓存）；
 *  - 缺课表/时间表 → schedule:null + scheduleError，不影响 config/exams。
 */
export async function buildBoardSyncPayload(
  db: any,
  device: any,
  cls: any,
  known?: BoardKnown | null,
): Promise<BoardSyncPayload> {
  const classId = String(cls._id);
  const sameClass = !!known && String(known.classId ?? "") === classId;
  const effective = await loadEffectiveBoardConfig(db, cls, String(device.boardDeviceId));

  const payload: BoardSyncPayload = {
    protocolVersion: BOARD_PROTOCOL_VERSION,
    serverTime: new Date().toISOString(),
    pollIntervalSeconds: BOARD_POLL_INTERVAL_SECONDS,
    device: {
      boardDeviceId: String(device.boardDeviceId),
      name: String(device.name || ""),
      classId,
      className: String(cls.name || ""),
      orgName: String(cls.orgName || ""),
      classCode: String(cls.identity || ""),
      onlineSince: iso(device.onlineSince),
    },
    config: {
      revision: effective.revision,
      updatedAt: effective.updatedAt,
      hash: effective.hash,
      values: effective.values,
      lockedKeys: effective.lockedKeys,
      sources: effective.sources,
    },
    notifications: [],
    commands: [],
  };

  // ---- schedule ----
  const sched = await buildBoardSchedule(db, cls);
  if (!sched.ok) {
    payload.schedule = null;
    payload.scheduleError = sched.error;
  } else {
    const version = boardScheduleVersion(sched.data);
    if (!sameClass || String(known?.scheduleVersion ?? "") !== version) {
      payload.schedule = { version, updatedAt: sched.updatedAt, data: sched.data };
    }
  }

  // ---- exams ----
  const exams = await loadBoardExams(db, cls);
  const examsVersion = boardExamsVersion(exams.entries);
  if (!sameClass || String(known?.examsVersion ?? "") !== examsVersion) {
    payload.exams = { version: examsVersion, updatedAt: exams.updatedAt, entries: exams.entries };
  }

  return payload;
}

/** 解析 known（只接受安全的标量字段，其它忽略） */
export function parseBoardKnown(raw: any): BoardKnown | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: BoardKnown = {};
  if (typeof raw.classId === "string" && /^[a-fA-F0-9]{24}$/.test(raw.classId)) out.classId = raw.classId;
  if (typeof raw.configRevision === "number" && Number.isFinite(raw.configRevision)) out.configRevision = raw.configRevision;
  if (typeof raw.scheduleVersion === "string" && raw.scheduleVersion.length <= 64) out.scheduleVersion = raw.scheduleVersion;
  if (typeof raw.examsVersion === "string" && raw.examsVersion.length <= 64) out.examsVersion = raw.examsVersion;
  return out;
}

export interface NormalizedBoardRuntime {
  appVersion?: string;
  webviewVersion?: string;
  osVersion?: string;
  platform?: string;
  screen?: { width: number; height: number; scaleFactor: number; monitorName?: string };
  monitorName?: string;
  macs?: string[];
  lastError?: string;
}

function shortStr(v: any, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s) return undefined;
  return s.slice(0, max);
}

function positiveNum(v: any, max: number): number | undefined {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) return undefined;
  return n;
}

/** 规范化设备上报的 runtime（只用于展示与 MAC 匹配，不赋予权限） */
export function normalizeBoardRuntime(raw: any): NormalizedBoardRuntime {
  const out: NormalizedBoardRuntime = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  out.appVersion = shortStr(raw.appVersion, 32);
  out.webviewVersion = shortStr(raw.webviewVersion, 64);
  out.osVersion = shortStr(raw.osVersion, 64);
  out.platform = shortStr(raw.platform, 24);
  out.monitorName = shortStr(raw.monitorName, 64);
  out.lastError = shortStr(raw.lastError, 500);
  if (raw.screen && typeof raw.screen === "object" && !Array.isArray(raw.screen)) {
    const w = positiveNum(raw.screen.width, 20000);
    const h = positiveNum(raw.screen.height, 20000);
    let scaleFactor = positiveNum(raw.screen.scaleFactor, 16);
    if (scaleFactor !== undefined && scaleFactor === 0) scaleFactor = undefined;
    if (w !== undefined && h !== undefined && scaleFactor !== undefined) {
      out.screen = { width: Math.round(w), height: Math.round(h), scaleFactor };
      const mn = shortStr(raw.screen.monitorName, 64);
      if (mn) out.screen.monitorName = mn;
    }
  }
  if (Array.isArray(raw.macs)) {
    out.macs = normalizeMacList(raw.macs);
  }
  return out;
}

/** 生成针对 board_devices 的 runtime 更新；macs 无需变化时不写 macHashes */
export function buildRuntimeUpdate(rt: NormalizedBoardRuntime, hashMacs: (macs: string[]) => string[]): Record<string, any> {
  const set: Record<string, any> = {};
  if (rt.appVersion !== undefined) set.appVersion = rt.appVersion;
  if (rt.webviewVersion !== undefined) set.webviewVersion = rt.webviewVersion;
  if (rt.osVersion !== undefined) set.osVersion = rt.osVersion;
  if (rt.platform !== undefined) set.platform = rt.platform;
  if (rt.monitorName !== undefined) set.monitorName = rt.monitorName;
  if (rt.screen !== undefined) set.screen = rt.screen;
  if (rt.lastError !== undefined) set.lastError = rt.lastError === "" ? null : rt.lastError;
  if (Array.isArray(rt.macs)) set.macHashes = hashMacs(rt.macs);
  return set;
}
