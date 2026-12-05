import { authAgent, guardRun, idemLookup, idemSave } from "@/lib/auth";
import { exec, initDb } from "@/lib/db";
import { addAgentUsage, readExecMeta } from "@/lib/exec";
import { fail, intOr, json, readJson, str } from "@/lib/respond";
import { addEvent, getTaskByCode } from "@/lib/tasks";
import {
  isReviewVerdict,
  stageAfterReview,
  stageProgress,
  statusOfStage,
  verdictFromScore,
} from "@/lib/stages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/agent/tasks/[code]/review — 독립 검수 (체키 등 검수 담당 직원)
 *
 * body: { verdict: "PASS" | "REVISE" | "FAIL", score: 0~100, memo,
 *         exec?: {ai_tokens_used, exec_cost_krw, exec_ms, ai_model}, idempotency_key? }
 *
 * 규칙
 * - '독립 검수(4)' 단계에서만 판정할 수 있다. (제출 → 4, REVISE/FAIL → 5, 재제출 → 4)
 * - 검수자는 업무의 reviewer_agent_id 여야 하고, 제작자(assignee)와 같은 직원이면 안 된다.
 * - 점수(0~100)와 근거(memo) 없이는 판정을 남길 수 없다.
 * - PASS → '대표 승인(6)', REVISE/FAIL → '수정 및 재검수(5)', 다음 담당은 제작자로 되돌린다.
 * - 이 엔드포인트는 대표 승인을 대신하지 못한다. (승인은 관리자 API 몫)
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
  const verdict = str(body.verdict, 10).toUpperCase();
  const score = intOr(body.score, -1, -1, 100);
  const memo = str(body.memo, 3000);
  const key = str(body.idempotency_key, 128);
  const scope = `task:review:${code}`;

  if (!isReviewVerdict(verdict)) {
    return fail("invalid_verdict", "verdict 는 PASS / REVISE / FAIL 중 하나입니다.");
  }
  if (score < 0) {
    return fail("missing_score", "100점 만점 점수(score, 0~100)가 필요합니다.");
  }
  if (memo.length < 5) {
    return fail("missing_memo", "채점 근거(memo)를 항목별로 적어 주세요. 근거 없는 판정은 받지 않습니다.");
  }

  // 점수와 판정이 어긋나면 받되 함께 알린다(판정 근거는 검수자 기록을 그대로 남긴다).
  const expected = verdictFromScore(score);
  const warning =
    expected !== verdict
      ? `점수 ${score}점의 기본 판정은 ${expected}입니다. ${verdict} 로 기록했습니다(근거 확인 필요).`
      : "";

  if (key) {
    const saved = await idemLookup(agent.id, scope, key);
    if (saved) return json(saved, 200, { "Idempotent-Replay": "true" });
  }

  const task = await getTaskByCode(code);
  if (!task) return fail("task_not_found", `${code} 업무를 찾을 수 없습니다.`, 404);
  if (task.reviewer_agent_id !== agent.id) {
    return fail("not_reviewer", `이 업무의 검수 담당은 '${task.reviewer_agent_id ?? "-"}' 입니다.`, 403);
  }
  if (task.assignee_agent_id === agent.id) {
    return fail("self_review", "독립 검수 원칙: 제작자와 다른 직원이 검수해야 합니다.", 403);
  }
  if (task.stage !== 4) {
    return fail("invalid_stage", `'독립 검수' 단계에서만 판정할 수 있습니다. 현재 단계: ${task.stage_name}`, 409);
  }

  const blocked = await guardRun(agent, "task.review", code);
  if (blocked) return blocked;

  const meta = readExecMeta(body);
  const toStage = stageAfterReview(verdict);
  const status = statusOfStage(toStage);
  const approvalStatus =
    verdict === "PASS" && (task.requires_owner_approval || task.requires_approval)
      ? "pending"
      : task.approval_status === "pending" && verdict !== "PASS"
        ? "none"
        : task.approval_status;

  await exec(
    `UPDATE hub_tasks SET
        review_verdict = $2,
        review_score  = $3,
        review_result = $2,
        reviewer_ai   = $4,
        creator_ai    = COALESCE(NULLIF(creator_ai, ''), $5),
        review_round  = review_round + 1,
        stage         = $6,
        progress      = $7,
        status        = $8,
        approval_status = $9,
        next_owner_agent_id = CASE WHEN $2 = 'PASS' THEN next_owner_agent_id ELSE $5 END,
        ai_tokens_used = ai_tokens_used + $10,
        exec_cost_krw  = exec_cost_krw + $11,
        exec_ms        = $12,
        last_exec_at   = now(),
        updated_at     = now()
      WHERE code = $1`,
    [
      code,
      verdict,
      score,
      agent.name,
      task.assignee_agent_id,
      toStage,
      stageProgress(toStage),
      status,
      approvalStatus,
      meta.ai_tokens_used,
      meta.exec_cost_krw,
      meta.exec_ms,
    ],
  );

  await addAgentUsage(agent.id, meta);
  await addEvent({
    taskId: task.id,
    taskCode: code,
    actor: "agent",
    agentId: agent.id,
    kind: "review",
    body: [
      `[독립 검수 ${verdict}] ${score}점 · 제작 ${task.assignee_agent_id ?? "-"} / 검수 ${agent.id}`,
      memo,
      meta.ai_tokens_used ? `토큰 ${meta.ai_tokens_used} · ${meta.exec_ms}ms` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  });

  const fresh = await getTaskByCode(code);
  const payload = {
    ok: true,
    task: fresh,
    review: { verdict, score, to_stage: toStage, status, reviewer_ai: agent.name },
    warning: warning || undefined,
    next:
      verdict === "PASS"
        ? "대표 승인 단계로 넘겼습니다. 승인은 대표(관리자)만 할 수 있습니다."
        : "제작 담당에게 수정 요청으로 되돌렸습니다. 수정 후 다시 제출하면 재검수합니다.",
  };
  await idemSave(agent.id, scope, key, payload);
  return json(payload);
}
