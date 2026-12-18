/**
 * 看板设备回执处理（/v1/board/acks 与 /v1/board/sync 内的 acks / commandAcks 共用）。
 *
 * P1 阶段还没有通知/命令实体（P2 才建），这里先把回执落库到 board_acks 并做幂等/状态前进，
 * 让设备端现在就可以按最终协议上报，P2 只需要在读侧消费。
 *
 *  - 通知回执：state 只前进（received < displayed < expired|failed），重复不计数；
 *  - 命令回执：按 commandId 去重，终态 succeeded/failed，重复不计数；
 *  - 每次最多 50 条，超出部分忽略。
 *
 * （2026-12-18 23:00）新建：P1.1。
 */

export const BOARD_ACKS = "board_acks";
export const BOARD_MAX_ACKS_PER_CALL = 50;

const NOTIFY_RANK: Record<string, number> = { received: 1, displayed: 2, expired: 3, failed: 3 };
const COMMAND_STATUSES = ["succeeded", "failed"];

function clip(v: any, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
}

function parseIso(v: any): string | null {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export interface AckCounts {
  acks: { accepted: number; ignored: number };
  commandAcks: { accepted: number; ignored: number };
}

/** 处理一批回执；任何形状不对的条目计入 ignored（不抛错） */
export async function processBoardAcks(
  db: any,
  device: any,
  rawAcks: any,
  rawCommandAcks: any,
): Promise<AckCounts> {
  const out: AckCounts = {
    acks: { accepted: 0, ignored: 0 },
    commandAcks: { accepted: 0, ignored: 0 },
  };
  const col = db.collection(BOARD_ACKS);
  const deviceKey = String(device?.boardDeviceId || device?._id || "");
  if (!deviceKey) return out;
  const now = new Date();

  // ---- 通知回执 ----
  if (Array.isArray(rawAcks)) {
    let seen = 0;
    for (const item of rawAcks) {
      seen++;
      if (seen > BOARD_MAX_ACKS_PER_CALL || !item || typeof item !== "object") {
        out.acks.ignored++;
        continue;
      }
      const notifyId = clip(item.notifyId, 64);
      const state = typeof item.state === "string" ? item.state : "";
      const rank = NOTIFY_RANK[state];
      if (!notifyId || !rank) {
        out.acks.ignored++;
        continue;
      }
      try {
        const existing = await col.findOne({ kind: "notification", deviceKey, notifyId });
        if (!existing) {
          await col.insertOne({
            kind: "notification",
            deviceKey,
            notifyId,
            state,
            stateRank: rank,
            at: parseIso(item.at),
            errorCode: clip(item.errorCode, 64) || null,
            message: clip(item.message, 300) || null,
            receivedAt: now,
            updatedAt: now,
          });
          out.acks.accepted++;
        } else if (rank > (Number(existing.stateRank) || 0)) {
          const res = await col.updateOne(
            { _id: existing._id, stateRank: existing.stateRank },
            {
              $set: {
                state,
                stateRank: rank,
                at: parseIso(item.at),
                errorCode: clip(item.errorCode, 64) || null,
                message: clip(item.message, 300) || null,
                updatedAt: now,
              },
            },
          );
          if (res.modifiedCount === 1) out.acks.accepted++;
          else out.acks.ignored++;
        } else {
          out.acks.ignored++;
        }
      } catch (e) {
        out.acks.ignored++;
      }
    }
  }

  // ---- 命令回执 ----
  if (Array.isArray(rawCommandAcks)) {
    let seen = 0;
    for (const item of rawCommandAcks) {
      seen++;
      if (seen > BOARD_MAX_ACKS_PER_CALL || !item || typeof item !== "object") {
        out.commandAcks.ignored++;
        continue;
      }
      const commandId = clip(item.commandId, 64);
      const status = typeof item.status === "string" ? item.status : "";
      if (!commandId || !COMMAND_STATUSES.includes(status)) {
        out.commandAcks.ignored++;
        continue;
      }
      try {
        const existing = await col.findOne({ kind: "command", deviceKey, commandId });
        if (existing) {
          out.commandAcks.ignored++;
          continue;
        }
        await col.insertOne({
          kind: "command",
          deviceKey,
          commandId,
          status,
          message: clip(item.message, 300) || null,
          at: parseIso(item.at),
          receivedAt: now,
          updatedAt: now,
        });
        out.commandAcks.accepted++;
      } catch (e) {
        out.commandAcks.ignored++;
      }
    }
  }

  return out;
}
