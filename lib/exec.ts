import { exec } from "./db";
import { intOr, str } from "./respond";

/**
 * 실행 1회의 사용량·비용·시간 기록 (요구 9).
 *
 * - 워커(GitHub Actions)가 Gemini 응답의 usageMetadata 와 실행 시간을 보내면
 *   업무(hub_tasks)와 직원집계(hub_agents)에 함께 남긴다.
 * - 토큰은 무료 한도 안에서 쓰는 값이라도 그대로 기록한다. 비용은 워커가 계산한
 *   원화 추정치(없으면 0)를 그대로 받는다 — 허브가 임의로 만들지 않는다.
 */
export type ExecMeta = {
  ai_tokens_used: number;
  exec_cost_krw: number;
  exec_ms: number;
  ai_model: string;
};

export function readExecMeta(body: Record<string, unknown>): ExecMeta {
  // body.exec = { ... } 로 묶어 보내도, 평평하게 보내도 받는다.
  const raw = (body.exec && typeof body.exec === "object" && !Array.isArray(body.exec)
    ? (body.exec as Record<string, unknown>)
    : body) as Record<string, unknown>;
  return {
    ai_tokens_used: intOr(raw.ai_tokens_used ?? raw.total_tokens, 0, 0, 100_000_000),
    exec_cost_krw: intOr(raw.exec_cost_krw, 0, 0, 100_000_000),
    exec_ms: intOr(raw.exec_ms ?? raw.duration_ms, 0, 0, 86_400_000),
    ai_model: str(raw.ai_model ?? raw.model, 60),
  };
}

/** 직원 누적 집계에 이번 실행을 더한다. (실패면 fail_count +1) */
export async function addAgentUsage(
  agentId: string,
  meta: ExecMeta,
  opts: { fail?: boolean } = {},
): Promise<void> {
  await exec(
    `UPDATE hub_agents SET
        ai_tokens_used = ai_tokens_used + $2,
        exec_cost_krw  = exec_cost_krw + $3,
        fail_count     = fail_count + $4,
        last_exec_at   = now(),
        connection_verified_at = CASE WHEN $4 = 0 THEN now() ELSE connection_verified_at END,
        updated_at     = now()
      WHERE id = $1`,
    [agentId, meta.ai_tokens_used, meta.exec_cost_krw, opts.fail ? 1 : 0],
  );
}

/**
 * 외부로 나가는 행동(메일·문자·DM 발송, 결제, 계약, 게시)은 대표 승인 없이 막는다.
 * 업무에 플래그(requires_owner_approval)가 있으면 owner_approved 가 true 여야 한다.
 */
export function externalActionBlocked(task: {
  requires_owner_approval?: boolean;
  requires_approval?: boolean;
  owner_approved?: boolean;
}): boolean {
  const flagged = Boolean(task.requires_owner_approval || task.requires_approval);
  return flagged && !task.owner_approved;
}

/** 결과물 링크가 실제로 있는지(빈 문자열·형식 오류 구분용, 최소 검사) */
export function hasDeliverable(url: string): boolean {
  const u = url.trim();
  if (!u) return false;
  return /^(https?:\/\/|pickle:\/\/|workspace:|\/workspace\/)/i.test(u) || u.length >= 8;
}
