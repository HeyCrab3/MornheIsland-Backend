/**
 * 看板控制台权限：按委托能力位（cap）分级，不沿用 CW2 的「任何 cap 都算可写」。
 *
 *  - 班级 owner：全部允许；
 *  - 受托班：view（读设备/配置/素材列表）任何 cap 都行；写操作需要对应 cap：
 *      device.control  签发配对码、停用/启用、解绑、改班、重命名
 *      resource.edit   写 class/device 层配置、上传素材
 *      resource.delete 删除素材
 *      notify.send     P2 发通知
 *  - 学校层配置（scope=school）：仅该校 owner/admin（getSchoolRole）。
 *
 * 详见 docs/board-desktop/P0-architecture.md §6.5。
 * （2026-12-18 23:20）新建：P1.1。
 */

import { ObjectId } from "mongodb";
import { activeGrantsReceived, CAP_LABELS, type GrantCap } from "./ci_grant";
import { getSchoolRole, type SchoolRole } from "./school";

export interface BoardClassAccess {
  cls: any;
  owned: boolean;
  /** 受托权限集合（owner 时视为全部） */
  caps: GrantCap[];
}

export interface BoardAccessFailure {
  ok: false;
  status: number;
  error: string;
  msg: string;
}

export function toBoardOid(v: any): ObjectId | null {
  if (v instanceof ObjectId) return v;
  const s = String(v ?? "").trim();
  return s && ObjectId.isValid(s) ? new ObjectId(s) : null;
}

/** 取当前账号对某班的看板访问权；不可见（不存在/未授权）返回 null */
export async function getBoardClassAccess(
  db: any,
  userId: any,
  classId: any,
): Promise<BoardClassAccess | null> {
  const cid = toBoardOid(classId);
  if (!cid) return null;
  const cls = await db.collection("ci_classes").findOne({ _id: cid });
  if (!cls) return null;
  const uid = String(userId ?? "");
  if (uid && String(cls.userId ?? "") === uid) {
    return { cls, owned: true, caps: ["view", "resource.edit", "resource.delete", "device.control", "device.restart", "notify.send"] };
  }
  const grants = await activeGrantsReceived(db, uid);
  const caps = new Set<GrantCap>();
  for (const g of grants) {
    if (g.classIds.some((c: any) => String(c) === String(cid))) {
      for (const c of g.caps) caps.add(c);
    }
  }
  if (!caps.size) return null;
  return { cls, owned: false, caps: [...caps] };
}

/** 是否具备某能力；"view" 表示任意受托即可读 */
export function boardHasCap(access: BoardClassAccess, cap: GrantCap): boolean {
  if (access.owned) return true;
  if (cap === "view") return true;
  return access.caps.includes(cap);
}

/** 读权限检查（设备列表/读配置：「view」） */
export async function requireBoardClassRead(
  db: any,
  userId: any,
  classId: any,
): Promise<{ ok: true; access: BoardClassAccess } | BoardAccessFailure> {
  const access = await getBoardClassAccess(db, userId, classId);
  if (!access) {
    return { ok: false, status: 404, error: "class_not_found", msg: "班级不存在或无权访问" };
  }
  return { ok: true, access };
}

/** 能力位检查；不满足 → 403 forbidden_cap（班级完全不可见 → 404） */
export async function requireBoardClassCap(
  db: any,
  userId: any,
  classId: any,
  cap: GrantCap,
): Promise<{ ok: true; access: BoardClassAccess } | BoardAccessFailure> {
  const access = await getBoardClassAccess(db, userId, classId);
  if (!access) {
    return { ok: false, status: 404, error: "class_not_found", msg: "班级不存在或无权访问" };
  }
  if (!boardHasCap(access, cap)) {
    return {
      ok: false,
      status: 403,
      error: "forbidden_cap",
      msg: `你的委托不包含「${CAP_LABELS[cap] || cap}」能力`,
    };
  }
  return { ok: true, access };
}

/** 我可见（自己的 + 受托的）的全部班级（只含看板用得到的字段） */
export async function listBoardReadableClasses(db: any, userId: any): Promise<any[]> {
  const uid = toBoardOid(userId);
  if (!uid) return [];
  const projection = { _id: 1, name: 1, identity: 1, orgName: 1, userId: 1, schoolId: 1 };
  const owned = await db.collection("ci_classes").find({ userId: uid }).project(projection).toArray();
  const grants = await activeGrantsReceived(db, uid);
  const grantedIds = new Map<string, ObjectId>();
  for (const g of grants) for (const c of g.classIds) grantedIds.set(String(c), c);
  let granted: any[] = [];
  if (grantedIds.size) {
    granted = await db
      .collection("ci_classes")
      .find({ _id: { $in: [...grantedIds.values()] } })
      .project(projection)
      .toArray();
  }
  const seen = new Set(owned.map((c: any) => String(c._id)));
  return [...owned, ...granted.filter((c: any) => !seen.has(String(c._id)))];
}

/** 学校成员角色（scope=school 的写权限判断用） */
export async function boardSchoolRole(db: any, userId: any, schoolId: any): Promise<SchoolRole | null> {
  return getSchoolRole(db, schoolId, userId);
}

/** 学校层写权限：owner/admin 才可写；member 只读 */
export async function requireBoardSchoolWriter(
  db: any,
  userId: any,
  schoolId: any,
): Promise<{ ok: true; role: SchoolRole } | BoardAccessFailure> {
  const role = await boardSchoolRole(db, userId, schoolId);
  if (!role) {
    return { ok: false, status: 403, error: "forbidden_school_role", msg: "你不是该学校的成员，无权查看或修改学校看板配置" };
  }
  if (role !== "owner" && role !== "admin") {
    return { ok: false, status: 403, error: "forbidden_school_role", msg: "只有学校管理员可以修改学校下发的看板配置" };
  }
  return { ok: true, role };
}
