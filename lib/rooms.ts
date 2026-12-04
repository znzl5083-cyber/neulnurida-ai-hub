import { exec, one, q } from "./db";
import { deptRoomKey } from "./stages";

export type RoomOut = {
  id: string;
  key: string;
  name: string;
  kind: string;
  dept: string;
  task_code: string;
  members: string[];
  message_count: number;
  last_message_at: string | null;
  created_at: string;
};

export type MessageOut = {
  id: string;
  room_id: string;
  room_key: string;
  room_name: string;
  sender_type: string;
  sender_id: string;
  sender_name: string;
  kind: string;
  body: string;
  mentions: string[];
  handover_to: string;
  ref_task_code: string;
  created_at: string;
};

export const MESSAGE_COLUMNS = `
  m.id::text       AS id,
  m.room_id::text  AS room_id,
  r.key            AS room_key,
  r.name           AS room_name,
  m.sender_type,
  m.sender_id,
  m.sender_name,
  m.kind,
  m.body,
  m.mentions,
  m.handover_to,
  m.ref_task_code,
  m.created_at
`;

export async function roomByKey(key: string): Promise<RoomOut | null> {
  const row = await one(
    `SELECT r.id::text AS id, r.key, r.name, r.kind, r.dept,
            COALESCE(t.code, '') AS task_code, r.created_at,
            COALESCE((SELECT count(*)::int FROM hub_messages m WHERE m.room_id = r.id), 0) AS message_count,
            (SELECT max(m.created_at) FROM hub_messages m WHERE m.room_id = r.id) AS last_message_at,
            COALESCE((SELECT array_agg(rm.agent_id ORDER BY rm.agent_id) FROM hub_room_members rm WHERE rm.room_id = r.id), '{}') AS members
       FROM hub_rooms r
       LEFT JOIN hub_tasks t ON t.id = r.task_id
      WHERE r.key = $1`,
    [key],
  );
  return (row as RoomOut | null) ?? null;
}

export async function isRoomMember(roomId: string, agentId: string): Promise<boolean> {
  const row = await one("SELECT 1 FROM hub_room_members WHERE room_id = $1 AND agent_id = $2", [roomId, agentId]);
  return Boolean(row);
}

export async function agentRoomKeys(agentId: string): Promise<string[]> {
  const rows = await q<{ key: string }>(
    `SELECT r.key FROM hub_rooms r
       JOIN hub_room_members rm ON rm.room_id = r.id
      WHERE rm.agent_id = $1 ORDER BY r.key`,
    [agentId],
  );
  return rows.map((r) => r.key);
}

export async function listRooms(filter: {
  kind?: string;
  dept?: string;
  agentId?: string;
  limit?: number;
}): Promise<RoomOut[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.kind) {
    params.push(filter.kind);
    where.push(`r.kind = $${params.length}`);
  }
  if (filter.dept) {
    params.push(filter.dept);
    where.push(`r.dept = $${params.length}`);
  }
  if (filter.agentId) {
    params.push(filter.agentId);
    where.push(`EXISTS (SELECT 1 FROM hub_room_members rm WHERE rm.room_id = r.id AND rm.agent_id = $${params.length})`);
  }
  params.push(Math.max(1, Math.min(200, filter.limit ?? 100)));
  const rows = await q(
    `SELECT r.id::text AS id, r.key, r.name, r.kind, r.dept,
            COALESCE(t.code, '') AS task_code, r.created_at,
            COALESCE((SELECT count(*)::int FROM hub_messages m WHERE m.room_id = r.id), 0) AS message_count,
            (SELECT max(m.created_at) FROM hub_messages m WHERE m.room_id = r.id) AS last_message_at,
            COALESCE((SELECT array_agg(rm.agent_id ORDER BY rm.agent_id) FROM hub_room_members rm WHERE rm.room_id = r.id), '{}') AS members
       FROM hub_rooms r
       LEFT JOIN hub_tasks t ON t.id = r.task_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY CASE r.kind WHEN 'all' THEN 0 WHEN 'department' THEN 1 WHEN 'task' THEN 2 ELSE 3 END, r.key
      LIMIT $${params.length}`,
    params,
  );
  return rows as unknown as RoomOut[];
}

export async function listMessages(filter: {
  roomKey?: string;
  roomId?: string;
  search?: string;
  kind?: string;
  sinceId?: number;
  beforeId?: number;
  agentId?: string;
  limit?: number;
}): Promise<MessageOut[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.roomKey) {
    params.push(filter.roomKey);
    where.push(`r.key = $${params.length}`);
  }
  if (filter.roomId) {
    params.push(filter.roomId);
    where.push(`m.room_id = $${params.length}::bigint`);
  }
  if (filter.kind) {
    params.push(filter.kind);
    where.push(`m.kind = $${params.length}`);
  }
  if (filter.search) {
    params.push(`%${filter.search}%`);
    where.push(`m.body ILIKE $${params.length}`);
  }
  if (filter.agentId) {
    params.push(filter.agentId);
    where.push(`(m.sender_id = $${params.length} OR $${params.length} = ANY(m.mentions) OR m.handover_to = $${params.length})`);
  }
  if (typeof filter.sinceId === "number") {
    params.push(filter.sinceId);
    where.push(`m.id > $${params.length}::bigint`);
  }
  if (typeof filter.beforeId === "number") {
    params.push(filter.beforeId);
    where.push(`m.id < $${params.length}::bigint`);
  }
  params.push(Math.max(1, Math.min(200, filter.limit ?? 50)));
  const rows = await q(
    `SELECT ${MESSAGE_COLUMNS}
       FROM hub_messages m
       JOIN hub_rooms r ON r.id = m.room_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY m.id DESC
      LIMIT $${params.length}`,
    params,
  );
  return (rows as unknown as MessageOut[]).reverse();
}

export async function insertMessage(input: {
  roomId: string;
  senderType: string;
  senderId: string;
  senderName: string;
  kind: string;
  body: string;
  mentions?: string[];
  handoverTo?: string;
  refTaskCode?: string;
  idempotencyKey?: string | null;
}): Promise<MessageOut> {
  const row = await one<{ id: string }>(
    `INSERT INTO hub_messages
       (room_id, sender_type, sender_id, sender_name, kind, body, mentions, handover_to, ref_task_code, idempotency_key)
     VALUES ($1::bigint, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10)
     RETURNING id::text AS id`,
    [
      input.roomId,
      input.senderType,
      input.senderId,
      input.senderName,
      input.kind,
      input.body,
      input.mentions ?? [],
      input.handoverTo ?? "",
      input.refTaskCode ?? "",
      input.idempotencyKey ?? null,
    ],
  );
  const message = await getMessage(row!.id);
  return message!;
}

export async function getMessage(id: string): Promise<MessageOut | null> {
  const row = await one(
    `SELECT ${MESSAGE_COLUMNS} FROM hub_messages m JOIN hub_rooms r ON r.id = m.room_id WHERE m.id = $1::bigint`,
    [id],
  );
  return (row as unknown as MessageOut | null) ?? null;
}

/** 같은 발신자가 같은 방에 같은 내용을 60초 안에 또 보내면 무한 루프로 본다. */
export async function recentDuplicate(roomId: string, senderId: string, body: string): Promise<MessageOut | null> {
  const row = await one(
    `SELECT ${MESSAGE_COLUMNS}
       FROM hub_messages m JOIN hub_rooms r ON r.id = m.room_id
      WHERE m.room_id = $1::bigint AND m.sender_id = $2 AND m.body = $3
        AND m.created_at > now() - interval '60 seconds'
      ORDER BY m.id DESC LIMIT 1`,
    [roomId, senderId, body],
  );
  return (row as unknown as MessageOut | null) ?? null;
}

export async function addMember(roomId: string, agentId: string): Promise<void> {
  await exec("INSERT INTO hub_room_members (room_id, agent_id) VALUES ($1::bigint, $2) ON CONFLICT DO NOTHING", [
    roomId,
    agentId,
  ]);
}

/**
 * 방 접근 권한.
 * - 이미 멤버면 통과시킨다.
 * - '전체'(kind='all') 방은 모든 직원의 공용방이라 멤버 기록이 없어도 읽고 쓸 수 있고,
 *   들어올 때 자동으로 멤버로 남긴다. (새 직원이 초대 전에도 공지를 볼 수 있어야 한다)
 * - 그 밖의 방(부서·업무·대화)은 멤버만.
 */
export async function ensureRoomAccess(room: RoomOut, agentId: string): Promise<boolean> {
  if (await isRoomMember(room.id, agentId)) return true;
  if (room.kind === "all") {
    await addMember(room.id, agentId);
    return true;
  }
  return false;
}

/** 부서방을 (없으면) 만들고 돌려준다. 이름은 이미 있으면 그대로 둔다. */
export async function ensureDepartmentRoom(dept: string): Promise<RoomOut> {
  const key = deptRoomKey(dept);
  const row = await one<{ id: string }>(
    `INSERT INTO hub_rooms (key, name, kind, dept) VALUES ($1, $2, 'department', $3)
     ON CONFLICT (key) DO UPDATE SET dept = EXCLUDED.dept
     RETURNING id::text AS id`,
    [key, `${dept} 방`, dept],
  );
  await addMember(row!.id, "nuri").catch(() => undefined);
  return (await roomByKey(key))!;
}

/**
 * 새 직원이 기본으로 들어갈 방: '전체' 방 + 자기 부서 방.
 * (직원 추가 API 가 이걸 부른다. 여기가 비면 새 직원이 공지·부서 대화를 못 본다)
 */
export async function joinDefaultRooms(
  agentId: string,
  dept: string,
): Promise<{ all_room: string | null; dept_room_key: string | null }> {
  const all = await roomByKey("all");
  if (all) await addMember(all.id, agentId);
  let deptKey: string | null = null;
  if (dept) {
    const room = await ensureDepartmentRoom(dept);
    await addMember(room.id, agentId);
    deptKey = room.key;
  }
  return { all_room: all ? all.key : null, dept_room_key: deptKey };
}

export async function recentMessagesForAgent(agentId: string, limit = 12): Promise<MessageOut[]> {
  const rows = await q(
    `SELECT ${MESSAGE_COLUMNS}
       FROM hub_messages m
       JOIN hub_rooms r ON r.id = m.room_id
      WHERE EXISTS (SELECT 1 FROM hub_room_members rm WHERE rm.room_id = r.id AND rm.agent_id = $1)
      ORDER BY m.id DESC
      LIMIT $2`,
    [agentId, Math.max(1, Math.min(50, limit))],
  );
  return (rows as unknown as MessageOut[]).reverse();
}

export async function directRoomKey(a: string, b: string): Promise<string> {
  return `direct:${[a, b].sort().join("-")}`;
}

export async function ensureDirectRoom(a: string, b: string): Promise<RoomOut> {
  const key = await directRoomKey(a, b);
  const existing = await roomByKey(key);
  if (existing) {
    await addMember(existing.id, a);
    await addMember(existing.id, b);
    return existing;
  }
  const row = await one<{ id: string }>(
    `INSERT INTO hub_rooms (key, name, kind) VALUES ($1, $2, 'direct')
     ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name RETURNING id::text AS id`,
    [key, `${a} ↔ ${b}`],
  );
  await addMember(row!.id, a);
  await addMember(row!.id, b);
  return (await roomByKey(key))!;
}
