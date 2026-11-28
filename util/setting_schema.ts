/**
 * 组件设置字段表（schema）。
 *
 * 背景：ClassIsland 的主页面组件由「内置组件 + 插件组件」组成，每个组件在布局里带一份
 * `Settings` JSON。插件作者**不会**为网页端额外声明表单结构，所以字段表只能从插件产物
 * 自身反推 —— 离线工具读 IL 元数据（不执行插件代码）得到「设置类 + 公开属性 + JSON 名 +
 * 枚举成员」，成果就是这个集合里的文档。
 *
 * 这里只做「取用 + 用真实值修正」，不做提取（提取在离线工具里做，服务器不需要 .NET）。
 *
 * 为什么要用真实值修正（refine）：
 *   - 有的字段元数据看着是 complex（如 `Nullable<DisplayUnit>`），实际序列化成数字 `3`，
 *     不修正就会被降级成「只能编辑 JSON」，用户白受罪；
 *   - 有的字段在设置类里有、真实 JSON 里没有（运行态/被忽略），按整对象写回会塞脏键；
 *   - 真实 JSON 里也可能出现 schema 里没有的键（插件自己扩展的），要按值类型兜住。
 */
import { log } from "./log";

export const COMPONENT_SCHEMAS = "ci_component_schemas";

export type FieldKind =
  | "bool"
  | "string"
  | "int"
  | "number"
  | "enum"
  | "datetime"
  | "timespan"
  | "guid"
  | "color"
  | "collection"
  | "complex";

export interface SchemaField {
  name: string;
  jsonName: string;
  kind: FieldKind;
  type: string;
  readOnly?: boolean;
  /** 从插件界面文字里推断出的中文标签（可能没有） */
  label?: string;
  /** 标签下面的说明/提示文字（可能没有） */
  hint?: string;
}

export interface ComponentSchema {
  guid: string;
  settingsType?: string;
  component?: string;
  assembly?: string;
  source?: string;
  fields: SchemaField[];
  enums?: Record<string, { name: string; value: number }[]>;
}

/** 取某个组件的字段表；没有就返回 null（调用方应该降级成 JSON 编辑） */
export async function getComponentSchema(db: any, guid: string): Promise<ComponentSchema | null> {
  if (!guid) return null;
  try {
    const doc = await db
      .collection(COMPONENT_SCHEMAS)
      .findOne({ _id: String(guid).toLowerCase() });
    if (!doc) return null;
    return {
      guid: doc._id,
      settingsType: doc.settingsType,
      component: doc.component,
      assembly: doc.assembly,
      source: doc.source,
      fields: Array.isArray(doc.fields) ? doc.fields : [],
      enums: doc.enums || {},
    };
  } catch (e: any) {
    log(`读取组件字段表失败（${guid}）：${e?.message || e}`, "warn", "default");
    return null;
  }
}

const ISO_LIKE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const TIMESPAN_LIKE = /^-?\d+\.\d{2}:\d{2}:\d{2}/;
const COLOR_LIKE = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** 用真实 JSON 的值反推一个字段应该是哪种控件 */
export function kindOfValue(v: any): FieldKind | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "number";
  if (typeof v === "string") {
    if (ISO_LIKE.test(v)) return "datetime";
    if (TIMESPAN_LIKE.test(v)) return "timespan";
    if (COLOR_LIKE.test(v)) return "color";
    return "string";
  }
  if (Array.isArray(v)) return "collection";
  if (typeof v === "object") return "complex";
  return null;
}

export interface ResolvedField extends SchemaField {
  /** 这个键在客户端当前的 JSON 里是否出现过 */
  inSample: boolean;
  /** 类型是被真实值改写过的（元数据判断不可靠） */
  refined?: boolean;
  /** schema 里没有、从真实 JSON 里发现的键 */
  observed?: boolean;
  /** 当前值（只给前端做初始显示，不回传） */
  value?: any;
}

export interface ResolvedSchema {
  guid: string;
  settingsType?: string;
  known: boolean;
  fields: ResolvedField[];
  /** 设置类里有、但当前 JSON 里没有的键（写回时不要碰） */
  absentFields: string[];
  /** 判断为什么没有字段表：not-found / empty-fields */
  reason?: string;
}

/**
 * 把字段表和真实 Settings JSON 合成前端可直接渲染的表单描述。
 *
 * patch 语义：调用方只会把「用户改动过的键」写回，所以这里标记出的
 * absentFields / readOnly / observed 只是给界面提示，不影响写回安全性。
 */
export function refineSchema(schema: ComponentSchema | null, sample: any, guid: string): ResolvedSchema {
  const obj = sample && typeof sample === "object" && !Array.isArray(sample) ? sample : null;

  if (!schema) {
    if (!obj) return { guid, known: false, fields: [], absentFields: [], reason: "not-found" };
    const fields: ResolvedField[] = Object.keys(obj).map((k) => {
      const kind = kindOfValue(obj[k]) || "complex";
      return {
        name: k,
        jsonName: k,
        kind,
        type: kind,
        inSample: true,
        observed: true,
        value: obj[k],
      };
    });
    return { guid, known: false, fields, absentFields: [], reason: "not-found" };
  }

  const fields: ResolvedField[] = [];
  const absent: string[] = [];
  const seen = new Set<string>();

  for (const f of schema.fields) {
    const key = f.jsonName || f.name;
    seen.add(key.toLowerCase());
    const has = obj ? Object.prototype.hasOwnProperty.call(obj, key) : false;
    const kindByValue = has ? kindOfValue(obj[key]) : null;

    let kind: FieldKind = f.kind;
    let refined = false;
    if (kindByValue) {
      // 元数据说 complex、真实值是数字/字符串时，以真实值为准（否则用户被迫编辑 JSON）
      if (f.kind === "complex" && kindByValue !== "complex") {
        kind = kindByValue;
        refined = true;
      } else if (f.kind === "enum" && (kindByValue === "int" || kindByValue === "number")) {
        kind = "enum";
      } else if (f.kind === "int" && kindByValue === "number") {
        kind = "number";
        refined = true;
      } else if (f.kind === "number" && kindByValue === "int") {
        kind = "int";
        refined = true;
      } else if (f.kind === "collection" || kindByValue === "collection") {
        kind = "collection";
      }
    }

    if (!has) absent.push(key);

    fields.push({
      name: f.name,
      jsonName: key,
      kind,
      type: f.type,
      readOnly: !!f.readOnly,
      label: f.label,
      hint: f.hint,
      inSample: has,
      refined,
      value: has ? obj[key] : undefined,
    });
  }

  // 真实 JSON 里 schema 没覆盖到的键
  if (obj) {
    for (const k of Object.keys(obj)) {
      if (seen.has(k.toLowerCase())) continue;
      const kind = kindOfValue(obj[k]) || "complex";
      fields.push({
        name: k,
        jsonName: k,
        kind,
        type: kind,
        inSample: true,
        observed: true,
        value: obj[k],
      });
    }
  }

  return {
    guid,
    settingsType: schema.settingsType,
    known: true,
    fields,
    absentFields: absent,
    reason: schema.fields.length ? undefined : "empty-fields",
  };
}

/**
 * 把一组「字段改动」合进原有 Settings 对象。
 *
 * 只 merge 传进来的键 —— 客户端当前 JSON 里的其它键（包括我们不知道的、运行态的）
 * 原样保留，这是 patch 而不是替换的全部意义。
 */
export function mergeSettings(current: any, patch: Record<string, any>): any {
  const base = current && typeof current === "object" && !Array.isArray(current) ? current : {};
  return { ...base, ...patch };
}
