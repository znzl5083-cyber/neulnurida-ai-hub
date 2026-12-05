import { authAgent, guardRun } from "@/lib/auth";
import { exec, initDb } from "@/lib/db";
import { addAgentUsage, readExecMeta } from "@/lib/exec";
import { fail, json, readJson, str } from "@/lib/respond";
import { addEvent, getTaskByCode } from "@/lib/tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/agent/tasks/[code]/run — 실행 1회 기록 (요구 9)
 *
 * 워커가 업무를 처리하다 Gemini 오류·시간 초과로 끝났을 때, 또는 결과를 내기 전
 * 중간 실행을 남길 때 부른다. 단계는 바꾸지 않는다.
 *
 * body: { status: "ok" | "fail", note?, exec?: {ai_tokens_used, exec_cost_krw, exec_ms, ai_model} }
 *   - fail 이면 그 업무와 직원의 fail_count 가 1 올라간다.
 *   - 토큰·비용·시간은 무료 API 라도 그대로 기록한다(0 이어도 남긴다).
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
  const status = str(body.status, 10).toLowerCase() === "fail" ? "fail" : "ok";
  const note = str(body.note, 1000);
  const meta = readExecMeta(body);

  const task = await getTaskByCode(code);
  if (!task) return fail("task_not_found", `${code} 업무를 찾을 수 없습니다.`, 404);
  if (task.assignee_agent_id !== agent.id && task.reviewer_agent_id !== agent.id) {
    return fail("not_assigned", "내게 배정된 업무가 아닙니다.", 403);
  }

  const blocked = await guardRun(agent, "task.run", code);
  if (blocked) return blocked;

  await exec(
    `UPDATE hub_tasks SET
        ai_tokens_used = ai_tokens_used + $2,
        exec_cost_krw  = exec_cost_krw + $3,
        exec_ms        = $4,
        last_exec_at   = now(),
        fail_count     = fail_count + $5,
        creator_ai     = COALESCE(NULLIF(creator_ai, ''), $6),
        updated_at     = now()
      WHERE code = $1`,
    [code, meta.ai_tokens_used, meta.exec_cost_krw, meta.exec_ms, status === "fail" ? 1 : 0, agent.id],
  );
  await addAgentUsage(agent.id, meta, { fail: status === "fail" });
  await addEvent({
    taskId: task.id,
    taskCode: code,
    actor: "agent",
    agentId: agent.id,
    kind: status === "fail" ? "fail" : "run",
    body: [
      status === "fail" ? `실행 실패 (${agent.name})` : `실행 기록 (${agent.name})`,
      note,
      `토큰 ${meta.ai_tokens_used} · ${meta.exec_ms}ms${meta.ai_model ? ` · ${meta.ai_model}` : ""}`,
    ]
      .filter(Boolean)
      .join("\n"),
  });

  const fresh = await getTaskByCode(code);
  return json({
    ok: true,
    status,
    exec: meta,
    task: fresh,
    note:
      status === "fail"
        ? "실패로 기록했습니다. 다음 회차에 다시 시도할 수 있습니다. (단계는 그대로)"
        : "실행 기록을 남겼습니다. (단계는 그대로)",
  });
}
