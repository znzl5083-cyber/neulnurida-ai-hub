import { authAdmin } from "@/lib/auth";
import { audit, exec, initDb, one } from "@/lib/db";
import { fail, json } from "@/lib/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 기본 직원 8명은 지울 수 없다 (실수로 비서실이 사라지지 않게). */
const PROTECTED_AGENTS = ["nuri", "edu", "wedi", "maki", "lium", "money", "didi", "checky"];

/**
 * DELETE /api/admin/agents/[id] — 직원 삭제
 * 업무·메시지는 남기고 담당자 참조만 비운다(SET NULL / 방 멤버는 CASCADE).
 * 기본 직원 8명과 진행 중 업무가 있는 직원은 지우지 않고 409 로 알린다.
 */
export async function DELETE(req: Request, ctx: { params: { id: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const id = (ctx.params.id || "").trim().toLowerCase();
  if (!id) return fail("missing_id", "직원 ID 가 필요합니다.");
  if (PROTECTED_AGENTS.includes(id)) {
    return fail("protected_agent", `기본 직원(${id})은 삭제할 수 없습니다. 필요하면 개별 중지하세요.`, 409);
  }

  const agent = await one("SELECT id, name FROM hub_agents WHERE id = $1", [id]);
  if (!agent) return fail("agent_not_found", `직원 ${id} 을 찾을 수 없습니다.`, 404);

  const open = await one<{ n: string }>(
    "SELECT count(*)::text AS n FROM hub_tasks WHERE assignee_agent_id = $1 AND stage < 7 AND status <> '완료'",
    [id],
  );
  if (Number(open?.n ?? "0") > 0) {
    return fail(
      "agent_has_open_tasks",
      `진행 중 업무가 ${open?.n}건 있어 삭제할 수 없습니다. 업무를 재배정하거나 완료한 뒤 다시 시도하세요.`,
      409,
    );
  }

  await exec("DELETE FROM hub_room_members WHERE agent_id = $1", [id]);
  await exec("DELETE FROM hub_agents WHERE id = $1", [id]);
  await audit("agent.delete", id, { name: agent.name });
  return json({ ok: true, deleted: id });
}
