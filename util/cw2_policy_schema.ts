/**
 * Class Widgets 2 策略（policy）的键表与校验。
 *
 * 依据：CW2 的配置模型 `src/core/config/model.py`（ClassWidgets 2 仓库）。
 * CW2 的 `configs.json` 顶层是 app / preferences / interactions / schedule /
 * notifications / network / plugins / locale 等几块，`ConfigBaseModel.__setattr__`
 * 按 **点路径**（如 `interactions.hide.in_class`）比对 `_locked_keys` 决定是否拦下
 * 本地修改 —— 所以集控下发的策略就是「点路径 → 值」的覆盖表 + 被锁键列表。
 *
 * 这里维护的是「我们允许控制台改哪些键」的白名单：
 *   · 只收**安全、与教学场景相关**的项（外观、小组件交互、课表时长、通知、网络只读项）；
 *   · 明确不收 plugins.*（能装/卸插件等于远程执行）、不收 app.version/channel、
 *     不收 preferences.widgets_presets（结构复杂，改坏了小组件会消失）；
 *   · 每个键都带类型/枚举/范围，前端据此生成表单，后端据此拒绝脏值。
 */

export type Cw2PolicyKind = "bool" | "int" | "number" | "string" | "enum";

export interface Cw2PolicyField {
  key: string;
  kind: Cw2PolicyKind;
  group: string;
  /** 中文标签（控制台用；界面语言为 zh-TW 时同样可用） */
  label: string;
  labelEn: string;
  enum?: string[];
  min?: number;
  max?: number;
  /** 默认值，仅供前端展示「未覆盖」时的提示 */
  default?: any;
  hint?: string;
}

export interface Cw2PolicyGroup {
  key: string;
  label: string;
  labelEn: string;
}

export const CW2_POLICY_GROUPS: Cw2PolicyGroup[] = [
  { key: "preferences", label: "外观与小组件", labelEn: "Appearance & widgets" },
  { key: "interactions", label: "交互与隐藏", labelEn: "Interaction & hiding" },
  { key: "schedule", label: "课表时长", labelEn: "Schedule timing" },
  { key: "notifications", label: "通知", labelEn: "Notifications" },
  { key: "network", label: "网络", labelEn: "Network" },
  { key: "app", label: "应用", labelEn: "Application" },
];

const ANCHORS = ["top_left", "top_center", "top_right", "bottom_left", "bottom_center", "bottom_right"];
const LAYERS = ["top", "bottom", "normal"];
const TAP_ACTIONS = ["hide", "mini_mode", "floating_widget"];
const PRECISIONS = ["second", "minute"];
const MIRRORS = ["gh_proxy", "gitfast"];

export const CW2_POLICY_FIELDS: Cw2PolicyField[] = [
  // ── 外观与小组件（preferences）──
  { key: "preferences.opacity", kind: "number", group: "preferences", label: "不透明度", labelEn: "Opacity", min: 0, max: 1, default: 1, hint: "0.1 到 1，越小越透明" },
  { key: "preferences.scale_factor", kind: "number", group: "preferences", label: "缩放比例", labelEn: "Scale", min: 0.5, max: 3, default: 1 },
  { key: "preferences.widget_corner_radius", kind: "number", group: "preferences", label: "圆角半径", labelEn: "Corner radius", min: 0, max: 60, default: 22 },
  { key: "preferences.widgets_anchor", kind: "enum", group: "preferences", label: "贴边方式", labelEn: "Anchor", enum: ANCHORS, default: "top_center" },
  { key: "preferences.widgets_offset_x", kind: "int", group: "preferences", label: "水平偏移", labelEn: "Offset X", min: -4000, max: 4000, default: 0 },
  { key: "preferences.widgets_offset_y", kind: "int", group: "preferences", label: "垂直偏移", labelEn: "Offset Y", min: -4000, max: 4000, default: 24 },
  { key: "preferences.widgets_layer", kind: "enum", group: "preferences", label: "层级", labelEn: "Layer", enum: LAYERS, default: "top" },
  { key: "preferences.lighting_effect", kind: "bool", group: "preferences", label: "光影效果", labelEn: "Lighting effect", default: true },
  { key: "preferences.mini_mode", kind: "bool", group: "preferences", label: "迷你模式", labelEn: "Mini mode", default: false },
  { key: "preferences.countdown_precision", kind: "enum", group: "preferences", label: "倒计时精度", labelEn: "Countdown precision", enum: PRECISIONS, default: "second" },
  { key: "preferences.font", kind: "string", group: "preferences", label: "字体", labelEn: "Font", default: "Microsoft YaHei" },
  { key: "preferences.font_weight", kind: "int", group: "preferences", label: "字重", labelEn: "Font weight", min: 100, max: 900, default: 600 },
  { key: "preferences.current_theme", kind: "string", group: "preferences", label: "主题 ID", labelEn: "Theme id", hint: "形如 com.classwidgets.default" },

  // ── 交互与隐藏（interactions）──
  { key: "interactions.hover_fade", kind: "bool", group: "interactions", label: "悬停淡出", labelEn: "Hover fade", default: false },
  { key: "interactions.tapped_action", kind: "enum", group: "interactions", label: "点击行为", labelEn: "Tap action", enum: TAP_ACTIONS, default: "hide" },
  { key: "interactions.hide.state", kind: "bool", group: "interactions", label: "启用自动隐藏", labelEn: "Auto hide", default: false },
  { key: "interactions.hide.in_class", kind: "bool", group: "interactions", label: "上课时隐藏", labelEn: "Hide in class", default: false },
  { key: "interactions.hide.clicked", kind: "bool", group: "interactions", label: "点击后隐藏", labelEn: "Hide on click", default: true },
  { key: "interactions.hide.maximized", kind: "bool", group: "interactions", label: "最大化时隐藏", labelEn: "Hide when maximized", default: false },
  { key: "interactions.hide.fullscreen", kind: "bool", group: "interactions", label: "全屏时隐藏", labelEn: "Hide when fullscreen", default: false },
  { key: "interactions.hide.action", kind: "enum", group: "interactions", label: "隐藏后的行为", labelEn: "Action on hide", enum: TAP_ACTIONS, default: "hide" },

  // ── 课表时长（schedule）──
  { key: "schedule.preparation_time", kind: "int", group: "schedule", label: "预备时间（分钟）", labelEn: "Preparation (min)", min: 0, max: 60, default: 2 },
  { key: "schedule.time_offset", kind: "int", group: "schedule", label: "时差偏移（分钟）", labelEn: "Time offset (min)", min: -180, max: 180, default: 0 },
  { key: "schedule.default_duration.class_", kind: "int", group: "schedule", label: "默认课时长（分钟）", labelEn: "Default class (min)", min: 1, max: 240, default: 40 },
  { key: "schedule.default_duration.break_", kind: "int", group: "schedule", label: "默认课间长（分钟）", labelEn: "Default break (min)", min: 0, max: 120, default: 10 },
  { key: "schedule.default_duration.activity", kind: "int", group: "schedule", label: "默认活动长（分钟）", labelEn: "Default activity (min)", min: 1, max: 240, default: 30 },

  // ── 通知（notifications）──
  { key: "notifications.enabled", kind: "bool", group: "notifications", label: "启用通知", labelEn: "Notifications", default: true },
  { key: "notifications.volume", kind: "number", group: "notifications", label: "通知音量", labelEn: "Volume", min: 0, max: 1, default: 0.7 },
  { key: "notifications.default_duration", kind: "int", group: "notifications", label: "默认停留（毫秒）", labelEn: "Default duration (ms)", min: 0, max: 120000, default: 8000 },
  { key: "notifications.default_sound", kind: "string", group: "notifications", label: "默认铃声", labelEn: "Default sound", hint: "留空则用系统默认" },

  // ── 网络（network，只放不影响安全的开关）──
  { key: "network.mirror_enabled", kind: "bool", group: "network", label: "启用镜像源", labelEn: "Mirror enabled", default: true },
  { key: "network.current_mirror", kind: "enum", group: "network", label: "当前镜像", labelEn: "Current mirror", enum: MIRRORS, default: "gh_proxy" },
  { key: "network.auto_check_updates", kind: "bool", group: "network", label: "自动检查更新", labelEn: "Auto check updates", default: true },

  // ── 应用（app，仅这三项安全）──
  { key: "app.debug_mode", kind: "bool", group: "app", label: "调试模式", labelEn: "Debug mode", default: false },
  { key: "app.no_logs", kind: "bool", group: "app", label: "不写日志", labelEn: "No logs", default: false },
  { key: "app.auto_startup", kind: "bool", group: "app", label: "开机自启", labelEn: "Auto startup", default: false },
];

const FIELD_MAP = new Map(CW2_POLICY_FIELDS.map((f) => [f.key, f]));

export function policyField(key: string): Cw2PolicyField | undefined {
  return FIELD_MAP.get(key);
}

/** 供控制台渲染策略编辑器 */
export function policySchema() {
  //（2026-12-13 17:20）groups 里带上该组的字段：前端按组渲染表单时直接用
  // g.fields，不必自己再按 key 过滤一遍。上一版只给了扁平的 fields，
  // 页面里访问 g.fields.length 会抛 "Cannot read properties of undefined"。
  return {
    groups: CW2_POLICY_GROUPS.map((g) => ({
      ...g,
      fields: CW2_POLICY_FIELDS.filter((f) => f.group === g.key),
    })),
    fields: CW2_POLICY_FIELDS,
    note: "键名对应 Class Widgets 2 的 configs.json（点路径）。未列出的键不允许下发。",
  };
}

/**
 * 校验 overrides 的键与值。
 *
 * 只校验「我们发了什么」；`locked_keys` 只校验语法（它可以是任意合法路径，
 * 用来锁住我们不下发但不想让本地改的键，例如 `plugins.enabled`）。
 */
export function validatePolicyOverrides(overrides: any): string[] {
  const errs: string[] = [];
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    return ["overrides 必须是对象"];
  }
  for (const [key, value] of Object.entries(overrides)) {
    const field = FIELD_MAP.get(key);
    if (!field) {
      errs.push(`不支持的策略键：${key}`);
      continue;
    }
    if (field.kind === "bool") {
      if (typeof value !== "boolean") errs.push(`${key} 必须是布尔值`);
      continue;
    }
    if (field.kind === "string") {
      if (typeof value !== "string") errs.push(`${key} 必须是字符串`);
      else if (value.length > 200) errs.push(`${key} 太长（最多 200 字符）`);
      continue;
    }
    if (field.kind === "enum") {
      if (typeof value !== "string" || !(field.enum || []).includes(value)) {
        errs.push(`${key} 只能是 ${(field.enum || []).join(" / ")} 之一`);
      }
      continue;
    }
    // int / number
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errs.push(`${key} 必须是数字`);
      continue;
    }
    if (field.kind === "int" && !Number.isInteger(value)) {
      errs.push(`${key} 必须是整数`);
      continue;
    }
    if (field.min != null && value < field.min) errs.push(`${key} 不能小于 ${field.min}`);
    if (field.max != null && value > field.max) errs.push(`${key} 不能大于 ${field.max}`);
  }
  return errs;
}

/** 键名语法：合法点路径（与参考实现的 validate_keys 一致） */
export function isValidPolicyKey(key: string): boolean {
  if (typeof key !== "string" || !key || key.length > 240) return false;
  return key.split(".").every((part) => !!part && /^[A-Za-z0-9_]+$/.test(part));
}

/** 把 overrides 里能识别的键挑出来分组，供前端展示「已覆盖 N 项」 */
export function groupOverrides(overrides: any): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of Object.keys(overrides || {})) {
    const field = FIELD_MAP.get(key);
    const group = field?.group || "other";
    (out[group] ||= []).push(key);
  }
  return out;
}
