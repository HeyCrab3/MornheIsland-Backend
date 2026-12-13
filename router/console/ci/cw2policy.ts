/**
 * CW2 策略库资源。
 *
 * 为什么要有这个集合：CW2（Class Widgets 2）的策略是「配置点路径 → 值」的覆盖表，
 * 和 ClassIsland 的 `ci_policies` 完全不是一套语义，塞进同一个集合会让 CI 客户端
 * 拿到读不懂的数据。所以在策略库页面里并列展示，底层仍然分两个集合。
 *
 * 写库前按 `util/cw2_policy_schema.ts` 的键表校验：拒绝未知键、类型不符、
 * 枚举/范围越界 —— 这些值下发出去设备端只会静默忽略，用户会以为是平台坏了。
 *（2026-12-13 17:24）新建。
 */
import express from "express";
import { ObjectId } from "mongodb";
import {
  list,
  create,
  get,
  update,
  remove,
  scopeOf,
  visibleFilter,
} from "../../../util/ci_resource";
import {
  validatePolicyOverrides,
  isValidPolicyKey,
  groupOverrides,
  policyField,
} from "../../../util/cw2_policy_schema";

const COL = "ci_cw2_policies";
const router = express.Router();

/** 把 CW2 策略数据校验一遍，返回给用户看的错误文案（空数组 = 通过） */
function checkPolicyData(data: any): string[] {
  if (data === undefined) return [];
  if (!data || typeof data !== "object") return ["策略数据必须是对象"];

  const errors = validatePolicyOverrides(data.overrides ?? {});
  if (errors.length) return errors;

  const locked = Array.isArray(data.locked_keys) ? data.locked_keys : [];
  const bad = locked.filter((k: any) => typeof k !== "string" || !isValidPolicyKey(k));
  if (bad.length) return [`锁定项格式不合法：${bad.slice(0, 3).join("、")}`];

  if (data.schedule_readonly !== undefined && typeof data.schedule_readonly !== "boolean") {
    return ["schedule_readonly 必须是布尔值"];
  }
  return [];
}

router.get("/v1/console/ci/cw2policy/list", (req, res) => list(req, res, COL));

router.post("/v1/console/ci/cw2policy", (req, res) => {
  const errors = checkPolicyData(req.body?.data);
  if (errors.length) {
    return res.status(400).json({ code: 400, msg: `策略未通过校验：${errors.slice(0, 5).join("；")}` });
  }
  return create(req, res, COL);
});

router.get("/v1/console/ci/cw2policy/:id", (req, res) => get(req, res, COL));

router.put("/v1/console/ci/cw2policy/:id", (req, res) => {
  const errors = checkPolicyData(req.body?.data);
  if (errors.length) {
    return res.status(400).json({ code: 400, msg: `策略未通过校验：${errors.slice(0, 5).join("；")}` });
  }
  return update(req, res, COL);
});

router.delete("/v1/console/ci/cw2policy/:id", (req, res) => remove(req, res, COL));

/**
 * GET /v1/console/ci/cw2policy/:id/preview — 给编辑页用的「生效后长什么样」。
 *
 * 只做一件事：把 overrides 按键表补上分组与标签，前端不用再自己拼；
 * 键不在表里的（历史数据）单独列出来，提醒用户这些不会被下发。
 */
router.get("/v1/console/ci/cw2policy/:id/preview", async (req, res) => {
  const scope = await scopeOf(req);
  if (!scope) return res.status(401).json({ code: 401, msg: "请先登录" });
  const doc = await req.db
    .collection(COL)
    .findOne({ _id: new ObjectId(req.params.id), ...visibleFilter(scope) });
  if (!doc) return res.status(404).json({ code: 404, msg: "策略不存在" });

  const overrides = doc.data?.overrides ?? {};
  const unknown = Object.keys(overrides).filter((k) => !policyField(k));
  res.json({
    code: 0,
    msg: "ok",
    data: {
      overrides,
      lockedKeys: Array.isArray(doc.data?.locked_keys) ? doc.data.locked_keys : [],
      scheduleReadonly: doc.data?.schedule_readonly !== false,
      groups: groupOverrides(overrides),
      unknownKeys: unknown,
    },
  });
});

export default router;
