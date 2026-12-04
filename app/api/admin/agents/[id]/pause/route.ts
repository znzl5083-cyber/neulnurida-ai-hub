import { authAdmin } from "@/lib/auth";
import { audit, exec, initDb, one } from "@/lib/db";
import { bool, fail, json, readJson, str } from "@/lib/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/admin/agents/[id]/pause
 * body: { paused: boolean, reason?: string }
 * 개별 중지/해제. 중지된 직원은 읽기만 되고 업무 수락·제출·메시지가 막힌다.
 */
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const id = decodeURIComponent(params.id || "");
  const agent = await one<{ id: string; name: string; is_paused: boolean }>(
    "SELECT id, name, is_paused FROM hub_agents WHERE id = $1",
    [id],
  );
  if (!agent) return fail("agent_not_found", `직원 '${id}' 를 찾을 수 없습니다.`, 404);

  const body = await readJson(req);
  if (!("paused" in body)) {
    return fail("missing_paused", "paused 값(true/false)이 필요합니다. 현재 상태는 GET /api/admin/agents 로 확인하세요.");
  }
  const paused = bool(body.paused, false);
  const reason = str(body.reason, 300);

  await exec("UPDATE hub_agents SET is_paused = $2, updated_at = now() WHERE id = $1", [id, paused]);
  await audit(paused ? "agent.pause" : "agent.resume", id, { reason });

  return json({
    ok: true,
    agent: { id, name: agent.name },
    is_paused: paused,
    message: paused ? `${agent.name} 직원을 중지했습니다.` : `${agent.name} 직원을 다시 켰습니다.`,
  });
}
