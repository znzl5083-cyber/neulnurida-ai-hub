import { authAdmin } from "@/lib/auth";
import { audit, initDb, one, withTx } from "@/lib/db";
import { fail, intOr, json, readJson, str } from "@/lib/respond";
import { ensureDirectRoom, listRooms, roomByKey } from "@/lib/rooms";
import { ensureTaskRoom, getTaskByCode } from "@/lib/tasks";
import { DEPARTMENTS, deptRoomKey } from "@/lib/stages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/rooms?kind=all|department|task|direct&dept=&agent_id=&limit=
 * POST /api/admin/rooms
 * body: { kind, dept?, task_code?, agent_ids?, key?, name?, members? }
 *
 * - all        : 전체방(이미 있음, 생성 불가)
 * - department : 부서방. dept 필수
 * - task       : 업무방. task_code 필수 (없으면 새로 만든다)
 * - direct     : 개별방. agent_ids 정확히 2명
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
  const rooms = await listRooms({
    kind: url.searchParams.get("kind") || undefined,
    dept: url.searchParams.get("dept") || undefined,
    agentId: url.searchParams.get("agent_id") || undefined,
    limit: intOr(url.searchParams.get("limit"), 100, 1, 200),
  });
  return json({ ok: true, count: rooms.length, rooms });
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
  const kind = str(body.kind, 20).toLowerCase();
  const members = Array.isArray(body.agent_ids)
    ? body.agent_ids.map((m) => str(m, 64)).filter(Boolean).slice(0, 50)
    : [];

  for (const member of members) {
    const exists = await one("SELECT 1 FROM hub_agents WHERE id = $1", [member]);
    if (!exists) return fail("agent_not_found", `직원 '${member}' 가 없습니다.`);
  }

  if (kind === "all") {
    return fail("room_exists", "전체방은 기본으로 만들어져 있습니다(all).", 409);
  }

  if (kind === "department") {
    const dept = str(body.dept, 40);
    if (!(DEPARTMENTS as readonly string[]).includes(dept)) {
      return fail("invalid_dept", `부서는 ${DEPARTMENTS.join(" / ")} 중 하나입니다.`);
    }
    const key = str(body.key, 60) || deptRoomKey(dept);
    const existing = await roomByKey(key);
    if (existing) return json({ ok: true, created: false, room: existing }, 200);
    const created = await withTx(async (client) => {
      const res = await client.query(
        `INSERT INTO hub_rooms (key, name, kind, dept) VALUES ($1, $2, 'department', $3)
         RETURNING id::text AS id`,
        [key, str(body.name, 60) || `${dept} 방`, dept],
      );
      const id = res.rows[0].id as string;
      for (const m of members) {
        await client.query(
          "INSERT INTO hub_room_members (room_id, agent_id) VALUES ($1::bigint, $2) ON CONFLICT DO NOTHING",
          [id, m],
        );
      }
      return id;
    });
    await audit("room.create", key, { kind, dept });
    return json({ ok: true, created: true, room: await roomByKey(key), id: created }, 201);
  }

  if (kind === "task") {
    const taskCode = str(body.task_code, 40).toUpperCase();
    const task = await getTaskByCode(taskCode);
    if (!task) return fail("task_not_found", `${taskCode} 업무를 찾을 수 없습니다.`, 404);
    const room = await withTx((client) =>
      ensureTaskRoom(client, task.code, task.title, [
        task.assignee_agent_id,
        task.reviewer_agent_id,
        task.next_owner_agent_id,
        ...members,
      ]),
    );
    await audit("room.create", room.key, { kind, task_code: taskCode });
    return json({ ok: true, created: true, room: await roomByKey(room.key) }, 201);
  }

  if (kind === "direct") {
    if (members.length !== 2) {
      return fail("invalid_members", "개별방은 agent_ids 에 정확히 2명이 필요합니다.");
    }
    const room = await ensureDirectRoom(members[0], members[1]);
    await audit("room.create", room.key, { kind, members });
    return json({ ok: true, created: true, room }, 201);
  }

  return fail("invalid_kind", "kind 는 all / department / task / direct 중 하나입니다.");
}
