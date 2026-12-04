import { authAgent, guardRun, idemLookup, idemSave } from "@/lib/auth";
import { exec, initDb } from "@/lib/db";
import { fail, json, readJson, str } from "@/lib/respond";
import { addEvent, getTaskByCode } from "@/lib/tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/agent/tasks/[code]/accept
 * 업무 수락. 같은 업무를 두 번 수락해도 상태는 그대로다(멱등).
 * body: { idempotency_key?: string }
 */
export async function POST(req: Request, { params }: { params: { code: string } }) {
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요.", 503);
  }

  const auth = await authAgent(req);
  if (!auth.ok) return auth.response;
  const agent = auth.agent;

  const code = String(params.code || "").toUpperCase();
  if (!/^TASK-\d{4}-\d{4}$/.test(code)) {
    return fail("invalid_code", "업무 코드는 TASK-YYYY-NNNN 형식입니다.");
  }

  const body = await readJson(req);
  const key = str(body.idempotency_key, 128);
  const scope = `task:accept:${code}`;

  if (key) {
    const saved = await idemLookup(agent.id, scope, key);
    if (saved) return json(saved, 200, { "Idempotent-Replay": "true" });
  }

  const task = await getTaskByCode(code);
  if (!task) return fail("task_not_found", `${code} 업무를 찾을 수 없습니다.`, 404);

  if (task.assignee_agent_id !== agent.id && task.next_owner_agent_id !== agent.id) {
    return fail("not_assigned", "내게 배정된 업무가 아닙니다. 관리자에게 담당 배정을 확인하세요.", 403);
  }
  if (task.stage >= 7 || task.status === "완료") {
    return fail("task_finished", "이미 끝난 업무입니다.", 409);
  }

  const blocked = await guardRun(agent, "task.accept", code);
  if (blocked) return blocked;

  const alreadyAccepted = Boolean(task.accepted_at);
  await exec(
    "UPDATE hub_tasks SET accepted_at = COALESCE(accepted_at, now()), updated_at = now() WHERE code = $1",
    [code],
  );
  if (!alreadyAccepted) {
    await addEvent({
      taskId: task.id,
      taskCode: code,
      actor: "agent",
      agentId: agent.id,
      kind: "accept",
      body: `${agent.name}(${agent.id}) 업무 수락`,
    });
  }

  const fresh = await getTaskByCode(code);
  const payload = {
    ok: true,
    already_accepted: alreadyAccepted,
    message: alreadyAccepted ? "이미 수락한 업무입니다. 상태를 바꾸지 않았습니다." : "업무를 수락했습니다.",
    task: fresh,
    next: "작업이 끝나면 POST /api/agent/tasks/[code]/submit 으로 결과를 제출하세요.",
  };
  await idemSave(agent.id, scope, key, payload);
  return json(payload, 200);
}
