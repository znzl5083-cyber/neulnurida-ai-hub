import { authAdmin } from "@/lib/auth";
import { audit, exec, initDb, one } from "@/lib/db";
import { fail, json } from "@/lib/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * DELETE /api/admin/messages/[id] — 메시지 한 건 삭제(대표 전용)
 * 테스트로 보낸 글을 정리할 때 쓴다. 업무·직원 기록은 건드리지 않는다.
 */
export async function DELETE(req: Request, ctx: { params: { id: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const raw = (ctx.params.id || "").trim();
  const id = Number.parseInt(raw, 10);
  if (!Number.isFinite(id) || id <= 0) return fail("invalid_id", "메시지 id 는 숫자입니다.");

  const row = await one<{ room_key: string; sender_id: string }>(
    `SELECT r.key AS room_key, m.sender_id FROM hub_messages m JOIN hub_rooms r ON r.id = m.room_id WHERE m.id = $1::bigint`,
    [id],
  );
  if (!row) return fail("message_not_found", `메시지 ${id} 을 찾을 수 없습니다.`, 404);

  await exec("DELETE FROM hub_messages WHERE id = $1::bigint", [id]);
  await audit("message.delete", String(id), { room_key: row.room_key, sender_id: row.sender_id });
  return json({ ok: true, deleted: id, room_key: row.room_key });
}
