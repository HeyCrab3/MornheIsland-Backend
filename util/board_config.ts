/**
 * 看板桌面端（Board）配置模型：字段表、校验、五层合并、学校锁定、revision bump。
 *
 * 设计见 docs/board-desktop/P0-architecture.md §7。
 *  系统默认 ← 学校（仅当班级有 schoolId）← 账号默认（班级 owner）← 班级 ← 设备
 *
 * 约定：
 *  - 层里的 values 是 Partial：缺省 / null = 继承（不覆盖）；"" 是有效值。
 *  - layout / presentation 按子键合并（layout.clock 等）；bgType/bgValue 是原子对，整对取最高层。
 *  - lockedKeys（只有学校层有）命中时，该字段强制取学校层值（没有则取默认值），低层忽略。
 *  - 生效配置永远是完整对象（BoardConfig），客户端不做 merge。
 *
 * （2026-12-18 22:40）新建：P1.2 后端五层配置。
 */

import { createHash } from "node:crypto";

export const BOARD_CONFIGS = "board_configs";
export const BOARD_CONFIG_STATE = "board_config_state";

export type BoardLayer = "default" | "school" | "account" | "class" | "device";

// （2026-12-19 19:10）新版看板设计稿：增加「必应每日一图」背景，以及日期 / 课表 / 一言 / 版本信息开关和图片版权行。
export type BoardBgType = "gradient" | "image" | "bing";

export interface BoardLayoutPos {
  x: number;
  y: number;
}

export interface BoardConfig {
  termStart: string;
  showClock: boolean;
  showSubject: boolean;
  showWeather: boolean;
  showNotice: boolean;
  showSeconds: boolean;
  showHints: boolean;
  showDate: boolean;
  showTimetable: boolean;
  showQuote: boolean;
  showVersion: boolean;
  warningSpeed: number;
  theme: "light" | "dark";
  textShadow: "auto" | "dark" | "light" | "none";
  scale: number;
  bgType: BoardBgType;
  bgValue: string;
  bgCredit: string;
  weatherLocation: string;
  weatherLocationName: string;
  notice: string;
  layout: Record<"clock" | "subject" | "weather" | "notice", BoardLayoutPos>;
  presentation: { sound: boolean; volume: number; speak: boolean };
}

export type BoardConfigLayer = {
  termStart?: string;
  showClock?: boolean;
  showSubject?: boolean;
  showWeather?: boolean;
  showNotice?: boolean;
  showSeconds?: boolean;
  showHints?: boolean;
  showDate?: boolean;
  showTimetable?: boolean;
  showQuote?: boolean;
  showVersion?: boolean;
  warningSpeed?: number;
  theme?: "light" | "dark";
  textShadow?: "auto" | "dark" | "light" | "none";
  scale?: number;
  bgType?: BoardBgType;
  bgValue?: string;
  bgCredit?: string;
  weatherLocation?: string;
  weatherLocationName?: string;
  notice?: string;
  layout?: Partial<Record<"clock" | "subject" | "weather" | "notice", BoardLayoutPos>>;
  presentation?: Partial<{ sound: boolean; volume: number; speak: boolean }>;
};

export const BOARD_CONFIG_DEFAULTS: BoardConfig = {
  termStart: "",
  showClock: true,
  showSubject: true,
  showWeather: true,
  showNotice: true,
  showSeconds: true,
  showHints: true,
  showDate: true,
  showTimetable: true,
  showQuote: true,
  showVersion: true,
  warningSpeed: 4,
  theme: "light",
  textShadow: "auto",
  scale: 100,
  bgType: "gradient",
  bgValue: "",
  bgCredit: "",
  weatherLocation: "",
  weatherLocationName: "",
  notice:
    "## 公告\n\n在**看板设置**里写点什么吧～\n\n- 支持 Markdown\n- 内容只存在本机",
  layout: {
    clock: { x: 50, y: 26 },
    subject: { x: 50, y: 58 },
    weather: { x: 20, y: 30 },
    notice: { x: 80, y: 32 },
  },
  presentation: { sound: true, volume: 0.8, speak: true },
};

/** 顶层标量字段（不含 layout — 它按子键走） */
const SCALAR_KEYS = [
  "termStart",
  "showClock",
  "showSubject",
  "showWeather",
  "showNotice",
  "showSeconds",
  "showHints",
  "showDate",
  "showTimetable",
  "showQuote",
  "showVersion",
  "warningSpeed",
  "theme",
  "textShadow",
  "scale",
  "bgType",
  "bgValue",
  "bgCredit",
  "weatherLocation",
  "weatherLocationName",
  "notice",
] as const;

const LAYOUT_KEYS = ["clock", "subject", "weather", "notice"] as const;
const PRESENTATION_KEYS = ["sound", "volume", "speak"] as const;

export const BOARD_CONFIG_TOP_KEYS: string[] = [
  ...SCALAR_KEYS,
  "layout",
  "presentation",
];

/** 所有合法的点路径键（顶层 + layout.* + presentation.*） */
export function allBoardConfigPaths(): string[] {
  return [
    ...SCALAR_KEYS,
    ...LAYOUT_KEYS.map((k) => `layout.${k}`),
    ...PRESENTATION_KEYS.map((k) => `presentation.${k}`),
  ];
}

const TOP_KEY_SET = new Set<string>(BOARD_CONFIG_TOP_KEYS);
const SCALAR_KEY_SET = new Set<string>(SCALAR_KEYS);

function isPlainObject(v: any): boolean {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function hasOwn(o: any, k: string): boolean {
  return isPlainObject(o) && Object.prototype.hasOwnProperty.call(o, k);
}

function isFiniteNumber(v: any): boolean {
  return typeof v === "number" && Number.isFinite(v);
}

/** 稳定的 JSON 序列化（对象键排序），用于配置 hash 与课表 version */
export function stableStringify(value: any): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export function sha256Short(value: string, len = 16): string {
  return createHash("sha256").update(value).digest("hex").slice(0, len);
}

function isValidDateStr(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** CSS 渐变白名单：只允许 gradient 函数 + 颜色/数字/百分号/常见分隔符，挡掉 url()/分号/花括号 */
export function isSafeGradient(value: string): boolean {
  if (typeof value !== "string" || value.length > 300) return false;
  if (!/^(repeating-)?(linear|radial|conic)-gradient\(/.test(value)) return false;
  if (/[;{}<>\\]/.test(value)) return false;
  if (/url\s*\(|expression\s*\(|@import/i.test(value)) return false;
  return /^[#a-zA-Z0-9(),.%\s\-+/]+$/.test(value);
}

function isAllowedBgImageUrl(value: string): boolean {
  if (typeof value !== "string" || value.length > 600) return false;
  if (/^\/(api\/)?v1\/board\/assets\/[A-Za-z0-9_-]+$/.test(value)) return true;
  if (!/^https?:\/\//i.test(value)) return false;
  // 禁空白/控制字符/引号/尖括号/反斜杠（防止拼进 CSS url() 注入）
  return !/[\s"'<>\\]/.test(value);
}

/**
 * 校验某一层（Partial）的 values；返回错误消息数组（空 = 通过）。
 * 只校验本层出现的键：未知键 → 报错；缺省 = 继承（合法）。
 */
export function validateBoardConfigLayer(input: any): string[] {
  const errors: string[] = [];
  if (!isPlainObject(input)) return ["values 必须是一个对象"];

  for (const key of Object.keys(input)) {
    if (!TOP_KEY_SET.has(key)) {
      errors.push(`未知配置字段：${key}`);
    }
  }

  const hasBgType = hasOwn(input, "bgType") && input.bgType !== undefined;
  const hasBgValue = hasOwn(input, "bgValue") && input.bgValue !== undefined;
  if (hasBgType !== hasBgValue) {
    errors.push("bgType 与 bgValue 必须成对提供");
  }

  for (const key of SCALAR_KEYS) {
    if (!hasOwn(input, key) || input[key] === undefined) continue;
    const v = input[key];
    switch (key) {
      case "termStart": {
        if (typeof v !== "string" || (v !== "" && !isValidDateStr(v))) {
          errors.push("termStart 必须是 YYYY-MM-DD 或空字符串");
        }
        break;
      }
      case "showClock":
      case "showSubject":
      case "showWeather":
      case "showNotice":
      case "showSeconds":
      case "showHints":
      case "showDate":
      case "showTimetable":
      case "showQuote":
      case "showVersion": {
        if (typeof v !== "boolean") errors.push(`${key} 必须是布尔值`);
        break;
      }
      case "warningSpeed": {
        if (!Number.isInteger(v) || v < 2 || v > 12) errors.push("warningSpeed 必须是 2–12 的整数");
        break;
      }
      case "theme": {
        if (v !== "light" && v !== "dark") errors.push("theme 只能是 light 或 dark");
        break;
      }
      case "textShadow": {
        if (!["auto", "dark", "light", "none"].includes(v)) {
          errors.push("textShadow 只能是 auto/dark/light/none");
        }
        break;
      }
      case "scale": {
        if (!Number.isInteger(v) || v < 60 || v > 200) errors.push("scale 必须是 60–200 的整数");
        break;
      }
      case "bgType": {
        if (v !== "gradient" && v !== "image" && v !== "bing") errors.push("bgType 只能是 gradient、image 或 bing");
        break;
      }
      case "bgValue": {
        if (typeof v !== "string") {
          errors.push("bgValue 必须是字符串");
          break;
        }
        if (v.length > 600) {
          errors.push("bgValue 过长（≤600 字符）");
          break;
        }
        // 以本层声明的 bgType 为准；本层没声明（理论上已被成对检查拦下）则按 image 兜底
        if (input.bgType === "bing") {
          // 必应每日一图不使用 bgValue（允许空串 / 任意 ≤600 字符的说明性文本）
        } else if (input.bgType === "gradient") {
          if (v !== "" && !isSafeGradient(v)) errors.push("bgValue 不是合法的 CSS 渐变（≤300 字符）");
        } else if (input.bgType === "image") {
          if (v !== "" && !isAllowedBgImageUrl(v)) {
            errors.push("bgValue 必须是 https/http 链接或 /api/v1/board/assets/<id>，且不含 data:");
          }
        } else if (!isSafeGradient(v) && !isAllowedBgImageUrl(v)) {
          errors.push("bgValue 格式不合法");
        }
        break;
      }
      case "bgCredit": {
        if (typeof v !== "string" || v.length > 200) errors.push("bgCredit 必须是 ≤200 字符的字符串");
        break;
      }
      case "weatherLocation": {
        if (typeof v !== "string" || (v !== "" && !/^\d{5,10}$/.test(v))) {
          errors.push("weatherLocation 必须是 5–10 位数字 LocationID 或空字符串");
        }
        break;
      }
      case "weatherLocationName": {
        if (typeof v !== "string" || v.length > 40) errors.push("weatherLocationName 必须是 ≤40 字符的字符串");
        break;
      }
      case "notice": {
        if (typeof v !== "string" || v.length > 4000) errors.push("notice 必须是 ≤4000 字符的字符串");
        break;
      }
      default:
        break;
    }
  }

  if (hasOwn(input, "layout") && input.layout !== undefined) {
    const l = input.layout;
    if (!isPlainObject(l)) {
      errors.push("layout 必须是对象");
    } else {
      for (const sub of Object.keys(l)) {
        if (!(LAYOUT_KEYS as readonly string[]).includes(sub)) {
          errors.push(`layout 不支持子键：${sub}`);
          continue;
        }
        const pos = l[sub];
        if (!isPlainObject(pos)) {
          errors.push(`layout.${sub} 必须是 {x,y}`);
          continue;
        }
        for (const pk of Object.keys(pos)) {
          if (pk !== "x" && pk !== "y") errors.push(`layout.${sub} 只接受 x/y`);
        }
        if (!isFiniteNumber(pos.x) || !isFiniteNumber(pos.y)) {
          errors.push(`layout.${sub} 必须同时提供数字 x 与 y`);
        } else if (pos.x < 0 || pos.x > 100 || pos.y < 0 || pos.y > 100) {
          errors.push(`layout.${sub} 的 x/y 必须在 0–100`);
        }
      }
    }
  }

  if (hasOwn(input, "presentation") && input.presentation !== undefined) {
    const p = input.presentation;
    if (!isPlainObject(p)) {
      errors.push("presentation 必须是对象");
    } else {
      for (const sub of Object.keys(p)) {
        if (!(PRESENTATION_KEYS as readonly string[]).includes(sub)) {
          errors.push(`presentation 不支持子键：${sub}`);
          continue;
        }
        if (sub === "volume") {
          if (!isFiniteNumber(p.volume) || p.volume < 0 || p.volume > 1) {
            errors.push("presentation.volume 必须在 0–1");
          }
        } else if (typeof p[sub] !== "boolean") {
          errors.push(`presentation.${sub} 必须是布尔值`);
        }
      }
    }
  }

  return errors;
}

/** 校验完整生效配置（所有字段都在，且 bg 对一致） */
export function validateEffectiveBoardConfig(eff: any): string[] {
  const errors = validateBoardConfigLayer(eff);
  if (isPlainObject(eff)) {
    for (const key of SCALAR_KEYS) {
      if (eff[key] === undefined) errors.push(`缺少字段：${key}`);
    }
    if (eff.bgType === "image" && typeof eff.bgValue === "string" && eff.bgValue === "") {
      // 空 bgValue + image = 还没选图；渲染层会回退默认渐变，不视为错误
    }
  }
  return errors;
}

/** 校验/规整 lockedKeys（学校层）；返回错误数组 */
export function validateLockedKeys(raw: any): string[] {
  const errors: string[] = [];
  if (raw === undefined || raw === null) return errors;
  if (!Array.isArray(raw)) return ["lockedKeys 必须是字符串数组"];
  const valid = new Set(allBoardConfigPaths());
  for (const k of raw) {
    if (typeof k !== "string" || !valid.has(k)) errors.push(`lockedKeys 含未知字段：${String(k)}`);
  }
  if (errors.length) return errors;
  const set = new Set(raw as string[]);
  const locksBgType = set.has("bgType");
  const locksBgValue = set.has("bgValue");
  if (locksBgType !== locksBgValue) errors.push("bgType 与 bgValue 必须一起锁定");
  return errors;
}

/** 规整 lockedKeys：去重、bg 成对、排序 */
export function normalizeLockedKeys(raw: any): string[] {
  if (!Array.isArray(raw)) return [];
  const valid = new Set(allBoardConfigPaths());
  const set = new Set<string>(raw.filter((k: any) => typeof k === "string" && valid.has(k)));
  if (set.has("bgType") || set.has("bgValue")) {
    set.add("bgType");
    set.add("bgValue");
  }
  return [...set].sort();
}

/**
 * 写进学校层的 lockedKeys 里，对"学校层 missing"的锁定字段补值（锁在当前值）。
 * `sourceValue(path)` 返回当前生效值（可能来自任意层）；undefined 时退回默认值。
 */
export function fillLockedValues(
  schoolValues: BoardConfigLayer,
  lockedKeys: string[],
  sourceValue?: (path: string) => any,
): BoardConfigLayer {
  const out: BoardConfigLayer = { ...schoolValues };
  const get = (path: string, fallback: any) => {
    const v = sourceValue ? sourceValue(path) : undefined;
    return v === undefined ? fallback : v;
  };
  for (const key of lockedKeys) {
    if (key === "bgType" || key === "bgValue") continue;
    if (key.startsWith("layout.")) {
      const sub = key.slice("layout.".length) as (typeof LAYOUT_KEYS)[number];
      const cur: any = out.layout || {};
      if (!cur[sub]) {
        const v = get(key, (BOARD_CONFIG_DEFAULTS.layout as any)[sub]);
        out.layout = { ...cur, [sub]: { x: v.x, y: v.y } };
      }
    } else if (key.startsWith("presentation.")) {
      const sub = key.slice("presentation.".length) as (typeof PRESENTATION_KEYS)[number];
      const cur: any = out.presentation || {};
      if (cur[sub] === undefined) {
        out.presentation = { ...cur, [sub]: get(key, (BOARD_CONFIG_DEFAULTS.presentation as any)[sub]) };
      }
    } else if (out[key as keyof BoardConfigLayer] === undefined) {
      (out as any)[key] = get(key, (BOARD_CONFIG_DEFAULTS as any)[key]);
    }
  }
  if (lockedKeys.includes("bgType")) {
    if (out.bgType === undefined || out.bgValue === undefined) {
      out.bgType = get("bgType", BOARD_CONFIG_DEFAULTS.bgType);
      out.bgValue = get("bgValue", BOARD_CONFIG_DEFAULTS.bgValue);
    }
  }
  return out;
}

export interface MergedBoardConfig {
  values: BoardConfig;
  sources: Record<string, BoardLayer>;
  lockedKeys: string[];
}

function cloneDefaults(): BoardConfig {
  return JSON.parse(JSON.stringify(BOARD_CONFIG_DEFAULTS));
}

/**
 * 合并各层（school → account → class → device）。入参层的 values 应已通过 validateBoardConfigLayer。
 * `lockedKeys` 为学校层的锁定集合（已 normalize）。
 */
export function mergeBoardConfig(layers: {
  school?: any;
  account?: any;
  class?: any;
  device?: any;
  lockedKeys?: string[];
}): MergedBoardConfig {
  const values = cloneDefaults();
  const sources: Record<string, BoardLayer> = {};
  for (const key of allBoardConfigPaths()) sources[key] = "default";

  const order: Array<[Exclude<BoardLayer, "default">, any]> = [
    ["school", layers.school],
    ["account", layers.account],
    ["class", layers.class],
    ["device", layers.device],
  ];

  const applyPair = (layer: any, name: BoardLayer) => {
    if (hasOwn(layer, "bgType") && hasOwn(layer, "bgValue")) {
      values.bgType = layer.bgType;
      values.bgValue = layer.bgValue;
      sources.bgType = name;
      sources.bgValue = name;
    }
  };

  for (const [name, raw] of order) {
    if (!isPlainObject(raw)) continue;
    for (const key of SCALAR_KEYS) {
      if (key === "bgType" || key === "bgValue") continue;
      if (hasOwn(raw, key) && raw[key] !== undefined && raw[key] !== null) {
        (values as any)[key] = raw[key];
        sources[key] = name;
      }
    }
    applyPair(raw, name);
    if (isPlainObject(raw.layout)) {
      for (const sub of LAYOUT_KEYS) {
        const pos = raw.layout[sub];
        if (isPlainObject(pos) && isFiniteNumber(pos.x) && isFiniteNumber(pos.y)) {
          values.layout[sub] = { x: pos.x, y: pos.y };
          sources[`layout.${sub}`] = name;
        }
      }
    }
    if (isPlainObject(raw.presentation)) {
      for (const sub of PRESENTATION_KEYS) {
        if (hasOwn(raw.presentation, sub) && raw.presentation[sub] !== undefined && raw.presentation[sub] !== null) {
          (values.presentation as any)[sub] = raw.presentation[sub];
          sources[`presentation.${sub}`] = name;
        }
      }
    }
  }

  const lockedKeys = normalizeLockedKeys(layers.lockedKeys);
  const school = isPlainObject(layers.school) ? layers.school : {};
  for (const key of lockedKeys) {
    if (key === "bgType" || key === "bgValue") {
      values.bgType = hasOwn(school, "bgType") ? school.bgType : BOARD_CONFIG_DEFAULTS.bgType;
      values.bgValue = hasOwn(school, "bgValue") ? school.bgValue : BOARD_CONFIG_DEFAULTS.bgValue;
      sources.bgType = "school";
      sources.bgValue = "school";
    } else if (key.startsWith("layout.")) {
      const sub = key.slice("layout.".length) as (typeof LAYOUT_KEYS)[number];
      const pos = isPlainObject(school.layout) ? school.layout[sub] : undefined;
      values.layout[sub] = isPlainObject(pos)
        ? { x: pos.x, y: pos.y }
        : { ...BOARD_CONFIG_DEFAULTS.layout[sub] };
      sources[key] = "school";
    } else if (key.startsWith("presentation.")) {
      const sub = key.slice("presentation.".length) as (typeof PRESENTATION_KEYS)[number];
      const v = isPlainObject(school.presentation) ? school.presentation[sub] : undefined;
      (values.presentation as any)[sub] =
        v === undefined ? (BOARD_CONFIG_DEFAULTS.presentation as any)[sub] : v;
      sources[key] = "school";
    } else if (SCALAR_KEY_SET.has(key)) {
      (values as any)[key] = hasOwn(school, key) ? school[key] : (BOARD_CONFIG_DEFAULTS as any)[key];
      sources[key] = "school";
    }
  }

  return { values, sources, lockedKeys };
}

export function boardConfigHash(values: BoardConfig | any): string {
  return sha256Short(stableStringify(values), 16);
}

function toOidStr(v: any): string {
  return String(v ?? "").trim();
}

/** 班级当前的学校 id（字符串）或 null */
export function boardSchoolIdOf(cls: any): string | null {
  const s = toOidStr(cls?.schoolId);
  return s || null;
}

/**
 * 读某班当前生效配置（五层合并），带 revision / updatedAt。
 * `deviceBoardDeviceId` 可选：只有读设备层时才传。
 */
export async function loadEffectiveBoardConfig(
  db: any,
  cls: any,
  deviceBoardDeviceId?: string,
): Promise<{
  revision: number;
  updatedAt: string | null;
  hash: string;
  values: BoardConfig;
  lockedKeys: string[];
  sources: Record<string, BoardLayer>;
  layers: { school: any | null; account: any | null; class: any | null; device: any | null };
}> {
  const classId = toOidStr(cls?._id);
  const schoolId = boardSchoolIdOf(cls);
  const ownerId = toOidStr(cls?.userId);

  const [schoolDoc, accountDoc, classDoc, deviceDoc, state] = await Promise.all([
    schoolId
      ? db.collection(BOARD_CONFIGS).findOne({ scope: "school", targetId: schoolId })
      : Promise.resolve(null),
    ownerId
      ? db.collection(BOARD_CONFIGS).findOne({ scope: "account", targetId: ownerId })
      : Promise.resolve(null),
    classId
      ? db.collection(BOARD_CONFIGS).findOne({ scope: "class", targetId: classId })
      : Promise.resolve(null),
    deviceBoardDeviceId
      ? db.collection(BOARD_CONFIGS).findOne({ scope: "device", targetId: String(deviceBoardDeviceId) })
      : Promise.resolve(null),
    classId
      ? db.collection(BOARD_CONFIG_STATE).findOne({ _id: classId as any })
      : Promise.resolve(null),
  ]);

  const lockedKeys = schoolDoc ? normalizeLockedKeys(schoolDoc.lockedKeys) : [];
  const base = {
    school: schoolDoc?.values || null,
    account: accountDoc?.values || null,
    class: classDoc?.values || null,
    device: deviceDoc?.values || null,
    lockedKeys,
  };

  // 逐级降级：若合并结果不合法（跨层组合出坏值），丢掉最高层再试，最差回退纯默认。
  let merged = mergeBoardConfig(base);
  let errors = validateEffectiveBoardConfig(merged.values);
  if (errors.length) {
    const variants = [
      { ...base, device: null },
      { ...base, device: null, class: null },
      { ...base, device: null, class: null, account: null },
      { ...base, device: null, class: null, account: null, school: null, lockedKeys: [] },
    ];
    for (const v of variants) {
      const m = mergeBoardConfig(v);
      const e = validateEffectiveBoardConfig(m.values);
      if (!e.length) {
        merged = m;
        errors = [];
        break;
      }
    }
    if (errors.length) {
      merged = mergeBoardConfig({});
      errors = validateEffectiveBoardConfig(merged.values);
    }
  }

  return {
    revision: Number(state?.revision) || 0,
    updatedAt: state?.updatedAt ? new Date(state.updatedAt).toISOString() : null,
    hash: boardConfigHash(merged.values),
    values: merged.values,
    lockedKeys: merged.lockedKeys,
    sources: merged.sources,
    layers: {
      school: schoolDoc ? { values: schoolDoc.values || {}, lockedKeys, updatedAt: schoolDoc.updatedAt || null } : null,
      account: accountDoc ? { values: accountDoc.values || {}, updatedAt: accountDoc.updatedAt || null } : null,
      class: classDoc ? { values: classDoc.values || {}, updatedAt: classDoc.updatedAt || null } : null,
      device: deviceDoc ? { values: deviceDoc.values || {}, updatedAt: deviceDoc.updatedAt || null } : null,
    },
  };
}

// ---------------------------------------------------------------------------
// revision：bump 与 CAS
// ---------------------------------------------------------------------------

function unwrap(res: any): any {
  // mongodb driver v5 返回 {value}，v6 直接返回文档
  return res && res.value !== undefined ? res.value : res;
}

/** 无条件给若干班级 revision +1（不存在的 state 文档会以 revision=1 创建） */
export async function bumpClassRevisions(db: any, classIds: Array<string | null | undefined>): Promise<void> {
  const ids = [...new Set(classIds.map((x) => String(x ?? "").trim()).filter(Boolean))];
  if (!ids.length) return;
  const col = db.collection(BOARD_CONFIG_STATE);
  const now = new Date();
  const ops = ids.map((id) => ({
    updateOne: {
      filter: { _id: id as any },
      update: { $inc: { revision: 1 }, $set: { updatedAt: now }, $setOnInsert: { createdAt: now } },
      upsert: true,
    },
  }));
  try {
    await col.bulkWrite(ops, { ordered: false });
  } catch (e: any) {
    // 并发 upsert 可能抛 E11000（同一 _id 两个 upsert 同时 insert）——重试一次 updateMany 兜底
    if (e?.code === 11000 || e?.writeErrors?.length) {
      await col.updateMany(
        { _id: { $in: ids as any } },
        { $inc: { revision: 1 }, $set: { updatedAt: now } },
      );
    } else {
      throw e;
    }
  }
}

/**
 * CAS：仅当 revision 等于 expectedRevision 时 +1。不传 expectedRevision 时自动重试（≤3 次）。
 * 返回新 revision；冲突返回 {ok:false, currentRevision}。
 */
export async function casBumpClassRevision(
  db: any,
  classId: string,
  expectedRevision?: number | null,
): Promise<{ ok: boolean; revision?: number; currentRevision?: number }> {
  const id = String(classId ?? "").trim();
  if (!id) return { ok: false, currentRevision: 0 };
  const col = db.collection(BOARD_CONFIG_STATE);
  const now = new Date();

  const tryOnce = async (expected: number): Promise<{ ok: boolean; revision?: number; currentRevision?: number }> => {
    if (expected === 0) {
      try {
        await col.insertOne({ _id: id, revision: 1, createdAt: now, updatedAt: now });
        return { ok: true, revision: 1 };
      } catch (e: any) {
        if (e?.code === 11000) {
          const cur = await col.findOne({ _id: id });
          return { ok: false, currentRevision: Number(cur?.revision) || 0 };
        }
        throw e;
      }
    }
    const res = await col.findOneAndUpdate(
      { _id: id, revision: expected },
      { $inc: { revision: 1 }, $set: { updatedAt: now } },
      { returnDocument: "after" },
    );
    const doc = unwrap(res);
    if (doc) return { ok: true, revision: Number(doc.revision) || 0 };
    const cur = await col.findOne({ _id: id });
    return { ok: false, currentRevision: Number(cur?.revision) || 0 };
  };

  if (expectedRevision === undefined || expectedRevision === null) {
    for (let i = 0; i < 3; i++) {
      const cur = await col.findOne({ _id: id });
      const r = await tryOnce(Number(cur?.revision) || 0);
      if (r.ok) return r;
    }
    const cur = await col.findOne({ _id: id });
    return { ok: false, currentRevision: Number(cur?.revision) || 0 };
  }

  return tryOnce(Number(expectedRevision));
}
