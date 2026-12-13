import express from "express";
import { log } from "../../../util/log";
import { ObjectId } from "mongodb";
import { isOnline } from "../../../grpc/clients";
import { safeClientIdentities } from "../../../util/ci_public";
import { grantedClassIdsAny } from "../../../util/ci_grant";
import { CC_DEVICES, DEVICE_ONLINE_TIMEOUT_SECONDS } from "../../../util/cw2_central";

const router = express.Router();

/** 客户端在静态配置（serverless）模式下会轮询的这些端点 */
const STATIC_PATHS = (id: string) => [
  `/v1/ci/${id}/manifest.json`,
  `/v1/ci/${id}/classplan.json`,
  `/v1/ci/${id}/timelayout.json`,
  `/v1/ci/${id}/subjects.json`,
  `/v1/ci/${id}/settings.json`,
  `/v1/ci/${id}/policy.json`,
];

/** 取当前账号能看到的班级（自己的 + 别人委托给我的） */
async function loadClasses(db: any, userId: ObjectId) {
  const owned = await db
    .collection("ci_classes")
    .find({ userId })
    .project({ _id: 1, name: 1, identity: 1 })
    .toArray();

  // （2026-12-06 00:02）子账号 / 受托人名下没有班级，班级来自委托授权。
  // 以前这里只查 { userId }，所以子账号的设备页永远是空的（用户反馈：子账号看不到班级在线设备）。
  // 判定与 class/list 一致：任何能力位都至少给 view，设备命令的范围由 grpc 那边的 DEVICE_CAPS 再收一次。
  const grantedIds = await grantedClassIdsAny(db, userId);
  if (!grantedIds.length) return owned;

  const granted = await db
    .collection("ci_classes")
    .find({ _id: { $in: grantedIds } })
    .project({ _id: 1, name: 1, identity: 1 })
    .toArray();

  const seen = new Set(owned.map((c: any) => String(c._id)));
  return [...owned, ...granted.filter((c: any) => !seen.has(String(c._id)))];
}

/**
 * 静态模式设备：从 request_log 里按 IP 聚合。
 * 这类客户端只轮询清单，服务端拿不到它的 cuid/MAC，只能靠 IP 识别。
 */
async function collectStaticDevices(db: any, classes: any[]) {
  // 同时兼容旧 identity 和新 ObjectId 路径
  const allIds = [
    ...classes.map((c: any) => String(c._id)),
    ...classes.map((c: any) => c.identity).filter(Boolean),
  ];
  if (!allIds.length) return [];

  const rows = await db.collection("request_log").aggregate([
    { $match: { path: { $in: allIds.flatMap((id: string) => STATIC_PATHS(id)) } } },
    { $sort: { ts: -1 } },
    {
      $group: {
        _id: "$ip",
        lastSeen: { $first: "$ts" },
        lastPath: { $first: "$path" },
        requestCount: { $sum: 1 },
      },
    },
    { $sort: { lastSeen: -1 } },
  ]).toArray();

  // 从最后请求的路径反查是哪个班，方便和集控设备一样显示班级名
  const byPath = new Map<string, any>();
  for (const c of classes) {
    for (const id of [String(c._id), c.identity].filter(Boolean)) {
      for (const p of STATIC_PATHS(id)) byPath.set(p, c);
    }
  }

  return rows.map((r: any) => {
    const cls: any = byPath.get(r.lastPath);
    return {
      mode: "static" as const,
      ip: r._id,
      className: cls?.name || "",
      identity: cls?.identity || "",
      lastSeen: r.lastSeen,
      lastPath: r.lastPath,
      requestCount: r.requestCount,
    };
  });
}

/**
 * GET /v1/console/ci/devices — 静态配置模式设备（按 IP 识别）
 * 保持原有返回结构，老调用方不受影响。
 */
router.get("/v1/console/ci/devices", async (req, res) => {
  try {
    const db = req.db;
    const userId = req.auth?.userId;
    if (!userId) return res.status(401).json({ code: 401, msg: "请先登录" });

    const classes = await loadClasses(db, new ObjectId(userId));
    if (!classes.length) return res.json({ code: 0, msg: "ok", data: [] });

    const devices = await collectStaticDevices(db, classes);
    // 兼容旧字段：老前端读的是 _id(ip) / lastSeen / lastPath / requestCount
    res.json({
      code: 0,
      msg: "ok",
      data: devices.map((d: any) => ({
        _id: d.ip,
        lastSeen: d.lastSeen,
        lastPath: d.lastPath,
        requestCount: d.requestCount,
      })),
    });
  } catch (e) {
    log(`[ci/console/devices] ${e}`, "error");
    res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

/**
 * GET /v1/console/ci/device-overview — 两种接入方式的设备总览
 *
 *  - grpc  ：集控服务器模式。有 cuid / 班级标识 / MAC，在线状态来自命令流，可下发指令。
 *  - static：静态配置模式。客户端按 ManifestUrlTemplate 轮询，只能按 IP 识别，无法下发指令。
 *
 * 两者并存（用户可能一部分班用集控、一部分班用静态清单），所以一起返回、各自标注 mode。
 */
router.get("/v1/console/ci/device-overview", async (req, res) => {
  try {
    const db = req.db;
    const userId = req.auth?.userId;
    if (!userId) return res.status(401).json({ code: 401, msg: "请先登录" });

    const classes = await loadClasses(db, new ObjectId(userId));

    // 设备归属的判定顺序：① 绑定后写回的 classId（最可信，客户端实际在拉哪份配置就看它）
    // ② 老的班级标识字符串（只接受全库唯一的，避免把别的学校同名标识的设备算进来）。
    // 只用 identity 匹配会漏掉「classIdentity 已改成 ObjectId」的那批设备——它们的 identity
    // 是 24 位 hex，跟班级的人类标识永远对不上，于是就「在线但前端看不到」。
    const { ids } = await safeClientIdentities(db, classes);
    const hex24 = /^[0-9a-f]{24}$/i;
    const objectIds = ids.filter((i: string) => hex24.test(i)).map((i: string) => new ObjectId(i));
    const idFilter = [...ids, ...objectIds];

    const byClassId = new Map<string, any>(classes.map((c: any) => [String(c._id), c]));
    const byIdentity = new Map<string, any>(
      classes.filter((c: any) => c.identity).map((c: any) => [c.identity, c]),
    );
    const resolveClass = (d: any) => {
      const cid = String(d?.classId ?? "").trim();
      if (cid && byClassId.has(cid)) return byClassId.get(cid);
      return byIdentity.get(d?.identity) || null;
    };

    // ── 集控（gRPC）──
    const clientDocs = idFilter.length
      ? await db
          .collection("ci_clients")
          .find({ $or: [{ classId: { $in: idFilter } }, { identity: { $in: idFilter } }] })
          .sort({ lastSeen: -1 })
          .toArray()
      : [];

    const grpc = clientDocs.map((d: any) => {
      const cls: any = resolveClass(d);
      // 归属漂移：identity 指向的班和 classId 指向的班不是同一个（多见于改过绑定）。
      // identity 可能是老的班级标识，也可能是改版后写进去的班级 ObjectId，两种都要认。
      const identKey = String(d.identity ?? "").trim();
      const byIdent: any = byClassId.get(identKey) || byIdentity.get(identKey) || null;
      return {
        mode: "grpc" as const,
        cuid: d.cuid,
        identity: d.identity || "",
        classId: d.classId ? String(d.classId) : "",
        className: cls?.name || "",
        drift: !!(cls && byIdent && String(cls._id) !== String(byIdent._id)),
        mac: d.mac || "",
        online: isOnline(d.cuid),
        lastSeen: d.lastSeen,
        firstSeen: d.firstSeen,
        plugins: Array.isArray(d.plugins) ? d.plugins : [],
        pluginsUpdatedAt: d.pluginsUpdatedAt || null,
      };
    });

    // ── 静态（serverless）──
    const staticDevices = await collectStaticDevices(db, classes);

    /*
     * （2026-12-12 21:06）Class Widgets 2 设备也并入这张总览。
     * 它们走完全不同的协议（HTTP 轮询 /api/v1/device/sync），在线判定靠「最近一次 sync
     * 是否在 DEVICE_ONLINE_TIMEOUT_SECONDS 内」，指令也是另一套（cc_commands），
     * 所以单独成组、并在每条上标 kind="cw2"，前端据此区分可用的操作。
     */
    const classIds = classes.map((c: any) => c._id);
    const ccDocs = classIds.length
      ? await db
          .collection(CC_DEVICES)
          .find({ classId: { $in: classIds } })
          .sort({ lastSeen: -1 })
          .toArray()
      : [];
    const ccTimeoutMs = DEVICE_ONLINE_TIMEOUT_SECONDS * 1000;
    const cc = ccDocs.map((d: any) => {
      const cls: any = byClassId.get(String(d.classId)) || null;
      const seen = d.lastSeen ? new Date(d.lastSeen).getTime() : 0;
      return {
        mode: "cw2" as const,
        id: String(d._id),
        classId: d.classId ? String(d.classId) : "",
        className: cls?.name || "",
        name: d.name || "",
        installationId: d.installationId || "",
        online: !d.revoked && !!seen && Date.now() - seen < ccTimeoutMs,
        revoked: !!d.revoked,
        lastSeen: d.lastSeen,
        createdAt: d.createdAt,
        appVersion: d.appVersion || "",
        pluginVersion: d.pluginVersion || "",
        platform: d.platform || "",
        runtimeStatus: d.runtimeStatus || "",
        runtimeTitle: d.runtimeTitle || "",
        lastError: d.lastError || "",
        scheduleRevision: Number(d.scheduleRevision) || 0,
        policyRevision: Number(d.policyRevision) || 0,
      };
    });

    res.json({
      code: 0,
      msg: "ok",
      data: {
        grpc,
        static: staticDevices,
        cc,
        summary: {
          classes: classes.length,
          grpc: grpc.length,
          grpcOnline: grpc.filter((d) => d.online).length,
          static: staticDevices.length,
          cc: cc.length,
          ccOnline: cc.filter((d) => d.online).length,
          total: grpc.length + staticDevices.length + cc.length,
        },
      },
    });
  } catch (e) {
    log(`[ci/console/device-overview] ${e}`, "error");
    res.status(500).json({ code: 500, msg: "内部服务器错误" });
  }
});

export default router;
