import { authAdmin } from "@/lib/auth";
import { audit, exec, initDb, one } from "@/lib/db";
import { fail, intOr, json, readJson, str } from "@/lib/respond";
import { CONNECTION_MODES } from "@/lib/stages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 기본 직원 8명은 지울 수 없다 (실수로 비서실이 사라지지 않게). */
const PROTECTED_AGENTS = ["nuri", "edu", "wedi", "maki", "lium", "money", "didi", "checky"];

/**
 * PATCH /api/admin/agents/[id] — 직원 프로필(메인·보조 AI, 권한, KPI, 연결 방식, 역할 프롬프트) 수정
 * body: { name?, role?, note?, emoji?, main_ai?, secondary_ai?, role_desc?, permissions?, kpi_goal?,
 *         connection_mode?, poll_interval_min?, role_prompt?, is_paused? }
 */
export async function PATCH(req: Request, ctx: { params: { id: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const id = (ctx.params.id || "").trim().toLowerCase();
  const agent = await one("SELECT id FROM hub_agents WHERE id = $1", [id]);
  if (!agent) return fail("agent_not_found", `직원 ${id} 을 찾을 수 없습니다.`, 404);

  const body = await readJson(req);
  const sets: string[] = [];
  const vals: unknown[] = [];
  const push = (col: string, value: unknown) => {
    vals.push(value);
    sets.push(`${col} = $${vals.length}`);
  };

  for (const [col, max] of [
    ["name", 40],
    ["role", 60],
    ["emoji", 8],
    ["note", 500],
    ["main_ai", 60],
    ["secondary_ai", 120],
    ["role_desc", 1000],
    ["permissions", 1000],
    ["kpi_goal", 300],
    ["role_prompt", 6000],
  ] as const) {
    if (body[col] !== undefined && body[col] !== null) push(col, str(body[col], max));
  }
  if (body.connection_mode !== undefined) {
    const mode = str(body.connection_mode, 20);
    if (!(CONNECTION_MODES as readonly string[]).includes(mode)) {
      return fail("invalid_connection_mode", `connection_mode 은 ${CONNECTION_MODES.join(" / ")} 중 하나입니다.`);
    }
    push("connection_mode", mode);
  }
  if (body.poll_interval_min !== undefined) push("poll_interval_min", intOr(body.poll_interval_min, 5, 1, 1440));
  if (body.is_paused !== undefined) push("is_paused", Boolean(body.is_paused));

  if (!sets.length) return fail("nothing_to_update", "변경할 값이 없습니다.");
  sets.push("updated_at = now()");
  vals.push(id);
  await exec(`UPDATE hub_agents SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
  await audit("agent.update", id, { fields: Object.keys(body) });
  const fresh = await one("SELECT * FROM hub_agents WHERE id = $1", [id]);
  return json({ ok: true, agent: fresh });
}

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
