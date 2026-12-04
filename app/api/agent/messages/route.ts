import { authAgent, guardRun, idemLookup, idemSave } from "@/lib/auth";
import { emergencyStop, initDb, one } from "@/lib/db";
import { fail, intOr, json, readJson, str } from "@/lib/respond";
import {
  MESSAGE_COLUMNS,
  agentRoomKeys,
  ensureRoomAccess,
  insertMessage,
  listMessages,
  recentDuplicate,
  roomByKey,
  type MessageOut,
} from "@/lib/rooms";
import { getTaskByCode } from "@/lib/tasks";
import { MESSAGE_KINDS, type MessageKind } from "@/lib/stages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/agent/messages?room_key=all&since_id=&limit=&q=
 * 내가 들어가 있는 방의 메시지만 보인다. room_key 를 비우면 '전체' 방.
 */
export async function GET(req: Request) {
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요.", 503);
  }

  const auth = await authAgent(req);
  if (!auth.ok) return auth.response;
  const agent = auth.agent;

  const url = new URL(req.url);
  const roomKey = url.searchParams.get("room_key") || "all";
  const search = url.searchParams.get("q") || "";
  const sinceId = url.searchParams.get("since_id");
  const limit = intOr(url.searchParams.get("limit"), 50, 1, 200);

  const room = await roomByKey(roomKey);
  if (!room) return fail("room_not_found", `방 '${roomKey}' 을 찾을 수 없습니다.`, 404);
  if (!(await ensureRoomAccess(room, agent.id))) {
    return fail("not_a_member", "이 방의 멤버가 아닙니다. 관리자에게 방 초대를 요청하세요.", 403);
  }

  const messages = await listMessages({
    roomKey,
    search: search || undefined,
    sinceId: sinceId ? intOr(sinceId, 0, 0, Number.MAX_SAFE_INTEGER) : undefined,
    limit,
  });

  return json({
    ok: true,
    room,
    count: messages.length,
    messages,
    rooms: await agentRoomKeys(agent.id),
    emergency_stop: await emergencyStop(),
  });
}

/**
 * POST /api/agent/messages
 * body: { room_key? | task_code?, body, kind?, mentions?, handover_to?, idempotency_key? }
 *
 * 무한 루프 방지
 * - 같은 방에 같은 내용을 60초 안에 다시 보내면 409 duplicate.
 * - 시간당 메시지 한도(max_messages_per_hour)와 긴급 중지를 지킨다.
 * - 같은 idempotency_key 는 새 메시지를 만들지 않고 처음 결과를 돌려준다.
 */
export async function POST(req: Request) {
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요.", 503);
  }

  const auth = await authAgent(req);
  if (!auth.ok) return auth.response;
  const agent = auth.agent;

  const body = await readJson(req);
  const text = str(body.body, 4000);
  if (!text) return fail("empty_message", "보낼 내용(body)이 비어 있습니다.");

  const key = str(body.idempotency_key, 128);
  if (key) {
    const saved = await idemLookup(agent.id, "message", key);
    if (saved) return json(saved, 200, { "Idempotent-Replay": "true" });
  }

  // 방 정하기: task_code 가 오면 그 업무방, 아니면 room_key(기본 all)
  const taskCode = str(body.task_code, 40).toUpperCase();
  let roomKey = str(body.room_key, 120) || "all";
  let refTaskCode = "";
  if (taskCode) {
    const task = await getTaskByCode(taskCode);
    if (!task) return fail("task_not_found", `${taskCode} 업무를 찾을 수 없습니다.`, 404);
    if (task.assignee_agent_id !== agent.id && task.next_owner_agent_id !== agent.id) {
      return fail("not_assigned", "내게 배정된 업무가 아닙니다.", 403);
    }
    roomKey = `task:${taskCode}`;
    refTaskCode = taskCode;
  }

  const room = await roomByKey(roomKey);
  if (!room) return fail("room_not_found", `방 '${roomKey}' 을 찾을 수 없습니다.`, 404);
  if (!(await ensureRoomAccess(room, agent.id))) {
    return fail("not_a_member", "이 방의 멤버가 아닙니다.", 403);
  }

  const kindRaw = str(body.kind, 20) as MessageKind;
  const mentions = Array.isArray(body.mentions)
    ? body.mentions.map((m) => str(m, 64)).filter(Boolean).slice(0, 20)
    : [];
  const handoverTo = str(body.handover_to, 64);

  let kind: MessageKind = MESSAGE_KINDS.includes(kindRaw) ? kindRaw : "chat";
  if (kind === "chat" && mentions.length) kind = "mention";
  if (handoverTo) kind = "handover";
  if (kind === "system") {
    return fail("invalid_kind", "system 메시지는 직원이 만들 수 없습니다.", 403);
  }

  const dup = await recentDuplicate(room.id, agent.id, text);
  if (dup) {
    return fail(
      "duplicate_message",
      "1분 안에 같은 내용을 같은 방에 다시 보냈습니다. 무한 반복을 막기 위해 보내지 않았습니다.",
      409,
    );
  }

  const blocked = await guardRun(agent, "message", refTaskCode, "message");
  if (blocked) return blocked;

  let message: MessageOut | null = null;
  try {
    message = await insertMessage({
      roomId: room.id,
      senderType: "agent",
      senderId: agent.id,
      senderName: agent.name,
      kind,
      body: text,
      mentions,
      handoverTo,
      refTaskCode,
      idempotencyKey: key || null,
    });
  } catch (err) {
    // 같은 idempotency_key 로 동시에 두 번 들어온 경우: 먼저 저장된 것을 돌려준다.
    if ((err as { code?: string }).code === "23505" && key) {
      const existing = await one(
        `SELECT ${MESSAGE_COLUMNS} FROM hub_messages m JOIN hub_rooms r ON r.id = m.room_id
          WHERE m.sender_id = $1 AND m.idempotency_key = $2`,
        [agent.id, key],
      );
      if (existing) {
        const payload = { ok: true, message: existing as unknown as MessageOut, duplicate: true };
        await idemSave(agent.id, "message", key, payload);
        return json(payload, 200, { "Idempotent-Replay": "true" });
      }
    }
    throw err;
  }

  const payload = { ok: true, message, room: { key: room.key, name: room.name } };
  await idemSave(agent.id, "message", key, payload);
  return json(payload, 201);
}
