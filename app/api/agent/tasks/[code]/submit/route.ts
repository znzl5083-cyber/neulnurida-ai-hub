import { authAgent, guardRun, idemLookup, idemSave } from "@/lib/auth";
import { exec, initDb, one } from "@/lib/db";
import { fail, intOr, json, readJson, str } from "@/lib/respond";
import { addEvent, getTaskByCode, planStageChange } from "@/lib/tasks";
import { addMember, roomByKey } from "@/lib/rooms";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/agent/tasks/[code]/submit
 * 작업 결과·결과물 링크·다음 단계를 함께 제출한다.
 * body: { result, deliverable_url?, next_stage?, next_owner_agent_id?, idempotency_key? }
 *
 * 규칙
 * - result 나 deliverable_url 중 하나는 있어야 한다(빈 제출 금지).
 * - 단계는 한 칸만 오르고, '독립 검수'로 가려면 결과가 있어야 한다.
 * - '최종 완료'는 대표 승인 뒤에만 가능하다(대표 승인은 관리자 API/미니앱 몫).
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
  const result = str(body.result, 4000);
  const deliverableUrl = str(body.deliverable_url, 1000);
  const nextOwner = str(body.next_owner_agent_id, 64);
  const key = str(body.idempotency_key, 128);
  const scope = `task:submit:${code}`;

  if (!result && !deliverableUrl) {
    return fail("empty_submission", "작업 결과(result)나 결과물 링크(deliverable_url) 중 하나는 필요합니다.");
  }

  if (key) {
    const saved = await idemLookup(agent.id, scope, key);
    if (saved) return json(saved, 200, { "Idempotent-Replay": "true" });
  }

  const task = await getTaskByCode(code);
  if (!task) return fail("task_not_found", `${code} 업무를 찾을 수 없습니다.`, 404);
  if (task.assignee_agent_id !== agent.id && task.next_owner_agent_id !== agent.id) {
    return fail("not_assigned", "내게 배정된 업무가 아닙니다.", 403);
  }
  if (task.stage >= 7 || task.status === "완료") {
    return fail("task_finished", "이미 끝난 업무입니다.", 409);
  }

  const requested = body.next_stage === undefined || body.next_stage === null
    ? undefined
    : intOr(body.next_stage, task.stage + 1, 0, 7);
  const plan = planStageChange(task, requested, { result, deliverable_url: deliverableUrl });
  if (!plan.ok) return fail("invalid_stage", plan.reason, 409);

  if (nextOwner) {
    const exists = await one("SELECT 1 FROM hub_agents WHERE id = $1", [nextOwner]);
    if (!exists) return fail("invalid_next_owner", `다음 담당 직원 '${nextOwner}' 를 찾을 수 없습니다.`);
  }

  const blocked = await guardRun(agent, "task.submit", code);
  if (blocked) return blocked;

  await exec(
    `UPDATE hub_tasks
        SET result = $2,
            deliverable_url = CASE WHEN $3 = '' THEN deliverable_url ELSE $3 END,
            next_owner_agent_id = CASE WHEN $4 = '' THEN next_owner_agent_id ELSE $4 END,
            stage = $5,
            progress = $6,
            status = $7,
            accepted_at = COALESCE(accepted_at, now()),
            submitted_at = now(),
            updated_at = now()
      WHERE code = $1`,
    [code, result, deliverableUrl, nextOwner, plan.stage, plan.progress, plan.status],
  );

  await addEvent({
    taskId: task.id,
    taskCode: code,
    actor: "agent",
    agentId: agent.id,
    kind: "submit",
    body: [
      `${agent.name}(${agent.id}) 작업 제출 → ${plan.stage === 4 ? "독립 검수" : `단계 ${plan.stage}`}`,
      result ? `결과: ${result}` : "",
      deliverableUrl ? `결과물: ${deliverableUrl}` : "",
      nextOwner ? `다음 담당: ${nextOwner}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  });

  if (nextOwner) {
    const room = await roomByKey(`task:${code}`);
    if (room) await addMember(room.id, nextOwner);
  }

  const fresh = await getTaskByCode(code);
  const payload = {
    ok: true,
    task: fresh,
    stage_change: { from: task.stage, to: plan.stage, progress: plan.progress, status: plan.status },
    next:
      plan.stage >= 7
        ? "업무가 완료 처리되었습니다."
        : "다음 단계는 검수·승인입니다. 관리자(대표)가 확인합니다.",
  };
  await idemSave(agent.id, scope, key, payload);
  return json(payload);
}
