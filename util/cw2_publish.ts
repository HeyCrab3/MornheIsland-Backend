/**
 * CW2 课表的「发布」动作抽成可复用函数。
 *
 * 为什么单独抽出来：以前只有 `POST /v1/console/ci/central/publish/schedule`
 * 一个入口，用户改完课表还得再进 CW2 页点一次「发布」，忘了点客户端就一直
 * 拿旧课表。现在课表资源保存后要自动发布一次，两处必须走同一段逻辑，
 * 否则版本号、校验、日志很容易出现两套行为。
 *
 *（2026-12-13 17:05）新建：`publishScheduleRevision` + `autoPublishScheduleForClassplan`。
 */
import { ObjectId } from "mongodb";
import { log } from "./log";
import { CC_REVISIONS, deriveScheduleForClass } from "./cw2_central";
import { validateCw2Schedule } from "./cw2_schedule";

export type PublishResult =
  | { ok: true; revision: number; warnings: string[] }
  | { ok: false; error: string };

/**
 * 给一个班级发布 CW2 课表 revision。
 *
 * `scheduleOverride` 给了就直接用（逃生舱，和原来的接口语义一致），
 * 不给就按班级已关联的 ClassIsland 课表/时间表/科目推导。
 */
export async function publishScheduleRevision(
  db: any,
  userId: any,
  cls: any,
  scheduleOverride?: any,
): Promise<PublishResult> {
  let schedule = scheduleOverride;
  let warnings: string[] = [];

  if (!schedule) {
    const derived = await deriveScheduleForClass(db, cls);
    if (derived.errors.length) {
      return { ok: false, error: derived.errors.join("；") };
    }
    schedule = derived.schedule;
    warnings = derived.warnings;
  }

  const errors = validateCw2Schedule(schedule);
  if (errors.length) {
    return { ok: false, error: `课表未通过校验：${errors.slice(0, 5).join("；")}` };
  }

  const current = await db.collection(CC_REVISIONS).findOne({ classId: cls._id, kind: "schedule" });
  const revision = (Number(current?.revision) || 0) + 1;
  const now = new Date();
  await db.collection(CC_REVISIONS).updateOne(
    { classId: cls._id, kind: "schedule" },
    {
      $set: {
        userId: userId ? new ObjectId(String(userId)) : null,
        classId: cls._id,
        kind: "schedule",
        revision,
        data: schedule,
        updatedAt: now,
      },
      $setOnInsert: { _id: new ObjectId(), createdAt: now },
    },
    { upsert: true },
  );
  return { ok: true, revision, warnings };
}

export interface AutoPublishSummary {
  /** 引用了这份课表的班级数 */
  classes: number;
  /** 其中真正发布了课表的（有 CW2 设备） */
  published: number;
  /** 没有 CW2 设备而跳过的 */
  skipped: number;
  /** 发布失败的原因 */
  errors: string[];
}

/**
 * 课表资源保存后调用：找到所有引用了它的班级，只对**存在未解绑 CW2 设备**的
 * 那些班级自动发布一次课表。
 *
 * 为什么不无脑给所有班级都建 revision：没有 CW2 设备的班级建了也没人读，
 * 只会让 `cc_revisions` 涨版本号，之后用户第一次配设备时会看到一个
 * 「v37」的课表，反而以为出错了。
 */
export async function autoPublishScheduleForClassplan(
  db: any,
  userId: any,
  classplanId: any,
): Promise<AutoPublishSummary> {
  const summary: AutoPublishSummary = { classes: 0, published: 0, skipped: 0, errors: [] };
  if (!classplanId || !ObjectId.isValid(String(classplanId))) return summary;

  const oid = new ObjectId(String(classplanId));
  // classplanId 在历史数据里既有 ObjectId 也有字符串形态，两种都要认
  const classes = await db
    .collection("ci_classes")
    .find({ classplanId: { $in: [oid, String(oid)] } })
    .toArray();
  summary.classes = classes.length;
  if (!classes.length) return summary;

  for (const cls of classes) {
    const deviceCount = await db
      .collection("cc_devices")
      .countDocuments({ classId: cls._id, revoked: { $ne: true } });
    if (!deviceCount) {
      summary.skipped++;
      continue;
    }
    const r = await publishScheduleRevision(db, userId || cls.userId, cls);
    if (r.ok) {
      summary.published++;
      log(
        `[cw2] 课表保存后自动下发：班级 ${cls.name || String(cls._id)} → v${r.revision}`,
        "info",
        "auth",
      );
    } else {
      summary.errors.push(`${cls.name || String(cls._id)}：${r.error}`);
      log(
        `[cw2] 课表保存后自动下发失败（班级 ${cls.name || String(cls._id)}）：${r.error}`,
        "warn",
        "auth",
      );
    }
  }
  return summary;
}
