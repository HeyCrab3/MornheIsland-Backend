/**
 * 把离线提取器产出的组件字段表导入数据库（手动运行，不进服务端启动流程）。
 *
 * 用法：
 *   npx tsx scripts/import_component_schema.ts "L:\_ref\schema_bundle.json"
 *
 * 为什么放在离线：提取需要读 .NET 程序集的 IL 元数据（System.Reflection.Metadata），
 * 服务器是纯 Node 容器，为了「偶尔入一次库」在里面装 .NET 运行时是荒谬的。
 * 线上只读这张表。
 */
import fs from "fs";
import { client } from "../util/db";
import { config } from "../config.js";
import { COMPONENT_SCHEMAS } from "../util/setting_schema";

const KINDS = new Set([
  "bool", "string", "int", "number", "enum", "datetime",
  "timespan", "guid", "color", "collection", "complex",
]);

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error("用法：npx tsx scripts/import_component_schema.ts <schema_bundle.json>");
    process.exit(1);
  }
  if (!fs.existsSync(file)) {
    console.error(`找不到文件：${file}`);
    process.exit(1);
  }

  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(rows)) {
    console.error("文件内容应当是数组");
    process.exit(1);
  }

  const db = client.db(config.db_name);
  const col = db.collection(COMPONENT_SCHEMAS);

  let saved = 0;
  let totalFields = 0;
  let skipped = 0;

  for (const r of rows) {
    const guid = String(r?.guid || "").toLowerCase();
    if (!guid) {
      skipped++;
      continue;
    }
    const fields = (Array.isArray(r.fields) ? r.fields : []).map((f: any) => {
      const row: any = {
        name: String(f.name || ""),
        jsonName: String(f.jsonName || f.name || ""),
        kind: KINDS.has(f.kind) ? f.kind : "string",
        type: String(f.type || ""),
        readOnly: !!f.readOnly,
      };
      // 中文标签是从插件 IL 里的界面文字猜出来的，缺失属正常，别塞空字符串
      if (f.label) row.label = String(f.label);
      if (f.hint) row.hint = String(f.hint);
      return row;
    }).filter((f: any) => f.name);
    if (!fields.length) {
      skipped++;
      continue;
    }

    await col.updateOne(
      { _id: guid as any },
      {
        $set: {
          guid,
          settingsType: r.settingsType || null,
          component: r.component || null,
          assembly: r.assembly || null,
          source: r.source || null,
          enums: r.enums || {},
          fields,
          fieldCount: fields.length,
          extractorVersion: 2,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );
    saved++;
    totalFields += fields.length;
  }

  const total = await col.countDocuments({});
  console.log(`导入完成：写入 ${saved} 份字段表，跳过 ${skipped} 份，共 ${totalFields} 个字段`);
  console.log(`集合 ${COMPONENT_SCHEMAS} 现有 ${total} 份`);
  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
