import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { emergencyStop, exec, one } from "./db";
import { fail, bearerToken } from "./respond";

/**
 * 인증·권한·한도.
 *
 * - AI 직원 토큰: 발급 시 한 번만 평문을 돌려주고, DB 에는 SHA-256 해시와
 *   접두사(앞 12자)만 남긴다. 평문은 어디에도 저장하지 않는다.
 * - 관리자: X-Admin-Key 헤더 == ADMIN_API_KEY 환경변수 (타이밍 안전 비교).
 */

export const TOKEN_PREFIX = "nhub_";

export function newToken(): string {
  return TOKEN_PREFIX + crypto.randomBytes(24).toString("base64url");
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function tokenPrefix(token: string): string {
  return token.slice(0, 12);
}

export type AgentContext = {
  id: string;
  name: string;
  role: string;
  dept: string;
  emoji: string;
  is_paused: boolean;
  max_runs_per_hour: number;
  max_messages_per_hour: number;
  token_expires_at: string | null;
  main_ai: string;
  secondary_ai: string;
  role_desc: string;
  permissions: string;
  kpi_goal: string;
  connection_mode: string;
  poll_interval_min: number;
  role_prompt: string;
};

type AgentRow = {
  id: string;
  name: string;
  role: string;
  dept: string;
  emoji: string;
  is_paused: boolean;
  token_revoked: boolean;
  token_expires_at: string | null;
  max_runs_per_hour: number;
  max_messages_per_hour: number;
  main_ai: string;
  secondary_ai: string;
  role_desc: string;
  permissions: string;
  kpi_goal: string;
  connection_mode: string;
  poll_interval_min: number;
  role_prompt: string;
};

export type AgentAuth =
  | { ok: true; agent: AgentContext }
  | { ok: false; response: NextResponse };

export type TokenLookup =
  | { found: false }
  | { found: true; agent: AgentContext; revoked: boolean; expired: boolean };

/** 토큰 해시로 직원을 찾는다. (평문 토큰은 어디에도 저장하지 않는다) */
export async function findAgentByToken(token: string): Promise<TokenLookup> {
  if (!token) return { found: false };
  const row = await one<AgentRow>(
    `SELECT id, name, role, dept, emoji, is_paused, token_revoked, token_expires_at,
            max_runs_per_hour, max_messages_per_hour,
            main_ai, secondary_ai, role_desc, permissions, kpi_goal,
            connection_mode, poll_interval_min, role_prompt
       FROM hub_agents WHERE token_hash = $1`,
    [hashToken(token)],
  );
  if (!row) return { found: false };
  return {
    found: true,
    revoked: row.token_revoked,
    expired: Boolean(row.token_expires_at && new Date(row.token_expires_at).getTime() <= Date.now()),
    agent: {
      id: row.id,
      name: row.name,
      role: row.role,
      dept: row.dept,
      emoji: row.emoji,
      is_paused: row.is_paused,
      max_runs_per_hour: row.max_runs_per_hour,
      max_messages_per_hour: row.max_messages_per_hour,
      token_expires_at: row.token_expires_at,
      main_ai: row.main_ai,
      secondary_ai: row.secondary_ai,
      role_desc: row.role_desc,
      permissions: row.permissions,
      kpi_goal: row.kpi_goal,
      connection_mode: row.connection_mode,
      poll_interval_min: row.poll_interval_min,
      role_prompt: row.role_prompt,
    },
  };
}

/** 토큰으로 직원을 찾는다. 상태(정지 여부)는 여기서 막지 않고 guardRun 에서 판단한다. */
export async function authAgent(req: Request): Promise<AgentAuth> {
  const token = bearerToken(req);
  if (!token) {
    return {
      ok: false,
      response: fail(
        "missing_token",
        "Authorization: Bearer <직원 토큰> 헤더가 필요합니다. 토큰은 관리자에게 발급받은 뒤 한 번만 보관하세요.",
        401,
        { "WWW-Authenticate": 'Bearer realm="neulnurida-ai-hub"' },
      ),
    };
  }

  const found = await findAgentByToken(token);
  if (!found.found) {
    return { ok: false, response: fail("invalid_token", "토큰이 유효하지 않습니다. 관리자에게 재발급을 요청하세요.", 401) };
  }
  if (found.revoked) {
    return { ok: false, response: fail("token_revoked", "폐기된 토큰입니다. 관리자에게 재발급을 요청하세요.", 401) };
  }
  if (found.expired) {
    return { ok: false, response: fail("token_expired", "토큰 유효기간이 지났습니다. 관리자에게 재발급을 요청하세요.", 401) };
  }

  await exec("UPDATE hub_agents SET last_seen_at = now() WHERE id = $1", [found.agent.id]).catch(() => 0);
  return { ok: true, agent: found.agent };
}

export type RunKind = "run" | "message";

/**
 * 실행 1건을 기록하고 한도를 확인한다. 긴급 중지·개별 중지·시간당 한도를 모두 여기서 본다.
 * 한도를 넘으면 응답을 돌려주고, 그 외에는 runId 를 돌려준다.
 */
export async function guardRun(
  agent: AgentContext,
  action: string,
  taskCode = "",
  kind: RunKind = "run",
): Promise<NextResponse | null> {
  if (await emergencyStop()) {
    return fail(
      "emergency_stop",
      "대표가 전체 긴급 중지를 켰습니다. 모든 AI 직원의 실행이 멈춰 있습니다. 관리자만 해제할 수 있습니다.",
      503,
    );
  }
  if (agent.is_paused) {
    return fail("agent_paused", "이 직원은 개별 중지 상태입니다. 관리자에게 다시 켜 달라고 요청하세요.", 403);
  }

  const limit = kind === "message" ? agent.max_messages_per_hour : agent.max_runs_per_hour;
  const counted = await one<{ n: string }>(
    `SELECT count(*)::text AS n FROM hub_runs
      WHERE agent_id = $1 AND created_at > now() - interval '1 hour'
        AND (($2 = 'message' AND action = 'message') OR ($2 = 'run' AND action <> 'message'))`,
    [agent.id, kind],
  );
  const used = Number(counted?.n ?? "0");
  if (used >= limit) {
    return fail(
      "rate_limited",
      `시간당 ${kind === "message" ? "메시지" : "실행"} 한도(${limit}회)를 넘었습니다. 잠시 뒤에 다시 시도하세요.`,
      429,
      { "Retry-After": "600" },
    );
  }

  await exec("INSERT INTO hub_runs (agent_id, action, task_code) VALUES ($1, $2, $3)", [
    agent.id,
    action,
    taskCode,
  ]);
  return null;
}

/* ------------------------------------------------------------ 멱등성 처리 */

export async function idemLookup(actor: string, scope: string, key: string): Promise<unknown | null> {
  if (!key) return null;
  const row = await one<{ response: unknown }>(
    "SELECT response FROM hub_idempotency WHERE actor = $1 AND scope = $2 AND key = $3",
    [actor, scope, key],
  );
  return row ? row.response : null;
}

export async function idemSave(actor: string, scope: string, key: string, response: unknown): Promise<void> {
  if (!key) return;
  await exec(
    `INSERT INTO hub_idempotency (actor, scope, key, response) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (actor, scope, key) DO NOTHING`,
    [actor, scope, key, JSON.stringify(response)],
  );
}

/* ------------------------------------------------------------ 관리자 인증 */

export function authAdmin(req: Request): NextResponse | null {
  const expected = process.env.ADMIN_API_KEY || "";
  if (expected.length < 12) {
    return fail(
      "admin_not_configured",
      "서버에 ADMIN_API_KEY(12자 이상)가 설정되지 않았습니다. 환경변수를 넣고 재배포해 주세요.",
      503,
    );
  }
  const given = req.headers.get("x-admin-key") || "";
  const a = Buffer.from(hashToken(given), "hex");
  const b = Buffer.from(hashToken(expected), "hex");
  if (!given || !crypto.timingSafeEqual(a, b)) {
    return fail("unauthorized_admin", "X-Admin-Key 값이 올바르지 않습니다.", 401);
  }
  return null;
}

/** 외부 AI 에게 링크를 건넬 때 보여 줄 안내문 (토큰 값 자체는 절대 다시 출력하지 않는다) */
export function tokenMask(prefix: string | null): string {
  return prefix ? `${prefix}…(끝은 저장하지 않음)` : "(없음)";
}
