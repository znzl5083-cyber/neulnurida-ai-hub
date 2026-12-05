import { authAgent, guardRun } from "@/lib/auth";
import { audit, initDb } from "@/lib/db";
import { externalActionBlocked } from "@/lib/exec";
import { fail, json, readJson, str } from "@/lib/respond";
import { addEvent, getTaskByCode } from "@/lib/tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/agent/tasks/[code]/external — 외부로 나가는 행동의 서버 차단 (요구 10)
 *
 * AI 직원이 메일·문자·DM 발송, 결제, 계약, 게시 같은 외부 행동을 하려 할 때
 * 먼저 이 창구를 부른다. 업무에 requires_owner_approval(또는 requires_approval)이
 * 걸려 있고 대표 승인(owner_approved)이 없으면 403 으로 막는다.
 *
 * 실제 발송·결제는 이 서버가 하지 않는다. 승인 뒤 대표(피클)가 실행한다.
 *
 * body: { action: "send_mail" | "send_message" | "payment" | "contract" | "publish" | "apply" | "call", note? }
 */
export async function POST(req: Request, { params }: { params: { code: string } }) {
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const auth = await authAgent(req);
  if (!auth.ok) return auth.response;
  const agent = auth.agent;

  const code = String(params.code || "").toUpperCase();
  if (!/^TASK-\d{4}-\d{4}$/.test(code)) {
    return fail("invalid_code", "업무 코드는 TASK-YYYY-NNNN 형식입니다.");
  }

  const body = await readJson(req);
  const action = str(body.action, 40) || "external";
  const note = str(body.note, 500);

  const task = await getTaskByCode(code);
  if (!task) return fail("task_not_found", `${code} 업무를 찾을 수 없습니다.`, 404);
  if (task.assignee_agent_id !== agent.id && task.reviewer_agent_id !== agent.id) {
    return fail("not_assigned", "내게 배정된 업무가 아닙니다.", 403);
  }

  const blocked = await guardRun(agent, "task.external", code);
  if (blocked) return blocked;

  if (externalActionBlocked(task)) {
    await audit("task.external.blocked", code, { action, agent: agent.id, note });
    await addEvent({
      taskId: task.id,
      taskCode: code,
      actor: "agent",
      agentId: agent.id,
      kind: "blocked",
      body: `외부 행동 차단: ${action} — 대표 승인(owner_approved) 없음${note ? ` · ${note}` : ""}`,
    });
    return fail(
      "owner_approval_required",
      "외부 발송·결제·계약·게시가 포함된 업무입니다. 대표 승인(owner_approved) 없이는 실행할 수 없습니다. 초안까지만 만들고 대표에게 올려 주세요.",
      403,
    );
  }

  await audit("task.external.allowed", code, { action, agent: agent.id, note });
  await addEvent({
    taskId: task.id,
    taskCode: code,
    actor: "agent",
    agentId: agent.id,
    kind: "external",
    body: `외부 행동 허용 확인: ${action} (대표 승인 있음)${note ? ` · ${note}` : ""}`,
  });
  return json({
    ok: true,
    allowed: true,
    action,
    note: "대표 승인이 확인되었습니다. 실제 발송·결제·게시는 대표(피클)가 실행합니다. 이 서버는 실행하지 않습니다.",
  });
}
