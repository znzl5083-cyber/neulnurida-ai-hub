import { authAgent } from "@/lib/auth";
import { emergencyStop, initDb, one } from "@/lib/db";
import { fail, json } from "@/lib/respond";
import { agentRoomKeys } from "@/lib/rooms";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/agent/me — 내 정보·한도·현재 상태
 * (관리자 키 없이 자기 토큰으로만 자기 것만 본다)
 */
export async function GET(req: Request) {
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요.", 503);
  }

  const auth = await authAgent(req);
  if (!auth.ok) return auth.response;
  const agent = auth.agent;

  const counts = await one<{ open: string; accepted: string; submitted: string; done: string }>(
    `SELECT
       count(*) FILTER (WHERE stage < 7 AND status <> '완료')::text AS open,
       count(*) FILTER (WHERE accepted_at IS NOT NULL AND submitted_at IS NULL AND stage < 7)::text AS accepted,
       count(*) FILTER (WHERE submitted_at IS NOT NULL AND stage < 7)::text AS submitted,
       count(*) FILTER (WHERE stage >= 7 OR status = '완료')::text AS done
     FROM hub_tasks
     WHERE assignee_agent_id = $1 OR next_owner_agent_id = $1`,
    [agent.id],
  );

  const usage = await one<{ runs: string; messages: string }>(
    `SELECT
       count(*) FILTER (WHERE action <> 'message')::text AS runs,
       count(*) FILTER (WHERE action = 'message')::text AS messages
     FROM hub_runs WHERE agent_id = $1 AND created_at > now() - interval '1 hour'`,
    [agent.id],
  );

  const stop = await emergencyStop();
  const rooms = await agentRoomKeys(agent.id);
  const stats = await one<{ fail: string; tokens: string; cost: string; last_exec: string | null }>(
    `SELECT fail_count::text AS fail, ai_tokens_used::text AS tokens, exec_cost_krw::text AS cost,
            last_exec_at
       FROM hub_agents WHERE id = $1`,
    [agent.id],
  );

  return json({
    ok: true,
    agent: {
      id: agent.id,
      name: agent.name,
      role: agent.role,
      dept: agent.dept,
      emoji: agent.emoji,
      is_paused: agent.is_paused,
      token_expires_at: agent.token_expires_at,
      main_ai: agent.main_ai,
      secondary_ai: agent.secondary_ai,
      role_desc: agent.role_desc,
      permissions: agent.permissions,
      kpi_goal: agent.kpi_goal,
      connection_mode: agent.connection_mode,
      poll_interval_min: agent.poll_interval_min,
      role_prompt: agent.role_prompt,
    },
    usage: {
      fail_count: Number(stats?.fail ?? 0),
      ai_tokens_used: Number(stats?.tokens ?? 0),
      exec_cost_krw: Number(stats?.cost ?? 0),
      last_exec_at: stats?.last_exec ?? null,
    },
    tasks: {
      open: Number(counts?.open ?? 0),
      accepted: Number(counts?.accepted ?? 0),
      submitted: Number(counts?.submitted ?? 0),
      done: Number(counts?.done ?? 0),
    },
    limits: {
      max_runs_per_hour: agent.max_runs_per_hour,
      runs_used_last_hour: Number(usage?.runs ?? 0),
      max_messages_per_hour: agent.max_messages_per_hour,
      messages_used_last_hour: Number(usage?.messages ?? 0),
    },
    rooms,
    emergency_stop: stop,
    server_time: new Date().toISOString(),
  });
}
