import { authAdmin } from "@/lib/auth";
import { audit, initDb, one } from "@/lib/db";
import { fail, intOr, json, readJson, str } from "@/lib/respond";
import {
  MESSAGE_COLUMNS,
  insertMessage,
  isRoomMember,
  listMessages,
  roomByKey,
} from "@/lib/rooms";
import { getTaskByCode } from "@/lib/tasks";
import { MESSAGE_KINDS, type MessageKind } from "@/lib/stages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/messages?room_key=&q=&kind=&agent_id=&since_id=&limit=
 * POST /api/admin/messages
 * body: { room_key? | task_code?, body, kind?: chat|notice|mention|handover, mentions?, handover_to?, idempotency_key? }
 *
 * 대표(관리자)가 보내는 메시지는 sender_type=admin 으로 남는다.
 * kind 로 공지(notice)·멘션(mention)·인수인계(handover)를 구분한다.
 */
export async function GET(req: Request) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const url = new URL(req.url);
  const messages = await listMessages({
    roomKey: url.searchParams.get("room_key") || undefined,
    search: url.searchParams.get("q") || undefined,
    kind: url.searchParams.get("kind") || undefined,
    agentId: url.searchParams.get("agent_id") || undefined,
    sinceId: url.searchParams.get("since_id")
      ? intOr(url.searchParams.get("since_id"), 0, 0, Number.MAX_SAFE_INTEGER)
      : undefined,
    beforeId: url.searchParams.get("before_id")
      ? intOr(url.searchParams.get("before_id"), 0, 0, Number.MAX_SAFE_INTEGER)
      : undefined,
    limit: intOr(url.searchParams.get("limit"), 50, 1, 200),
  });
  return json({ ok: true, count: messages.length, messages });
}

export async function POST(req: Request) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const body = await readJson(req);
  const text = str(body.body, 4000);
  if (!text) return fail("empty_message", "보낼 내용(body)이 비어 있습니다.");

  let roomKey = str(body.room_key, 120) || "all";
  let refTaskCode = "";
  const taskCode = str(body.task_code, 40).toUpperCase();
  if (taskCode) {
    const task = await getTaskByCode(taskCode);
    if (!task) return fail("task_not_found", `${taskCode} 업무를 찾을 수 없습니다.`, 404);
    roomKey = `task:${taskCode}`;
    refTaskCode = taskCode;
  }

  const room = await roomByKey(roomKey);
  if (!room) return fail("room_not_found", `방 '${roomKey}' 을 찾을 수 없습니다.`, 404);

  const kindRaw = str(body.kind, 20) as MessageKind;
  const mentions = Array.isArray(body.mentions)
    ? body.mentions.map((m) => str(m, 64)).filter(Boolean).slice(0, 20)
    : [];
  const handoverTo = str(body.handover_to, 64);
  let kind: MessageKind = MESSAGE_KINDS.includes(kindRaw) ? kindRaw : "chat";
  if (kind === "chat" && mentions.length) kind = "mention";
  if (handoverTo) kind = "handover";

  for (const target of [...mentions, handoverTo].filter(Boolean)) {
    const exists = await one("SELECT 1 FROM hub_agents WHERE id = $1", [target]);
    if (!exists) return fail("agent_not_found", `직원 '${target}' 가 없습니다.`);
    await isRoomMember(room.id, target); // 멤버가 아니어도 관리자는 보낼 수 있다
  }

  const key = str(body.idempotency_key, 128);
  if (key) {
    const existing = await one(
      `SELECT ${MESSAGE_COLUMNS} FROM hub_messages m JOIN hub_rooms r ON r.id = m.room_id
        WHERE m.sender_id = 'admin' AND m.idempotency_key = $1`,
      [key],
    );
    if (existing) return json({ ok: true, duplicate: true, message: existing }, 200, { "Idempotent-Replay": "true" });
  }

  const message = await insertMessage({
    roomId: room.id,
    senderType: "admin",
    senderId: "admin",
    senderName: str(body.sender_name, 40) || "대표",
    kind,
    body: text,
    mentions,
    handoverTo,
    refTaskCode,
    idempotencyKey: key || null,
  });

  await audit("message.send", room.key, { kind, ref_task_code: refTaskCode });
  return json({ ok: true, message, room: { key: room.key, name: room.name } }, 201);
}
