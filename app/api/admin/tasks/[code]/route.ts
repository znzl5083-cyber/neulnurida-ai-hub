import { authAdmin } from "@/lib/auth";
import { audit, exec, initDb, one } from "@/lib/db";
import { fail, json } from "@/lib/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * DELETE /api/admin/tasks/[code] — 업무 한 건 삭제(대표 전용)
 * 테스트로 만든 업무를 정리할 때 쓴다. 그 업무의 방·이벤트도 함께 지운다.
 */
export async function DELETE(req: Request, ctx: { params: { code: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const code = (ctx.params.code || "").trim().toUpperCase();
  if (!code) return fail("missing_code", "업무 코드가 필요합니다.");

  const task = await one<{ id: string; code: string; title: string }>(
    "SELECT id::text AS id, code, title FROM hub_tasks WHERE code = $1",
    [code],
  );
  if (!task) return fail("task_not_found", `업무 ${code} 을 찾을 수 없습니다.`, 404);

  await exec(
    "DELETE FROM hub_messages WHERE room_id IN (SELECT id FROM hub_rooms WHERE task_id = $1::bigint)",
    [task.id],
  );
  await exec("DELETE FROM hub_room_members WHERE room_id IN (SELECT id FROM hub_rooms WHERE task_id = $1::bigint)", [task.id]);
  await exec("DELETE FROM hub_rooms WHERE task_id = $1::bigint", [task.id]);
  await exec("DELETE FROM hub_task_events WHERE task_id = $1::bigint", [task.id]);
  await exec("DELETE FROM hub_tasks WHERE id = $1::bigint", [task.id]);
  await audit("task.delete", code, { title: task.title });
  return json({ ok: true, deleted: code });
}
