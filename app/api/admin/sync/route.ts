import { authAdmin } from "@/lib/auth";
import { emergencyStop, getSetting, initDb, q } from "@/lib/db";
import { fail, intOr, json } from "@/lib/respond";
import { listMessages } from "@/lib/rooms";
import { listTasks } from "@/lib/tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/sync?since=<ISO>&since_message_id=<id>&limit=
 * 미니앱(app.py)이 주기적으로 불러 '최근에 바뀐 것'만 받아 가는 창구.
 * - since 이후 바뀐 업무
 * - since_message_id 이후 새 메시지
 * - since 이후 업무 이벤트(수락·제출·단계 기록)
 * - 직원 상태·긴급 중지
 */
export async function GET(req: Request) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const url = new URL(req.url);
  const sinceParam = url.searchParams.get("since") || "";
  const sinceDate = sinceParam ? new Date(sinceParam) : new Date(Date.now() - 3_600_000);
  if (Number.isNaN(sinceDate.getTime())) {
    return fail("invalid_since", "since 는 ISO 날짜·시간(예: 2026-12-05T00:00:00Z)이어야 합니다.");
  }
  const since = sinceDate.toISOString();
  const sinceMessageId = intOr(url.searchParams.get("since_message_id"), 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = intOr(url.searchParams.get("limit"), 100, 1, 200);

  const [tasks, messages, events, agents, stop, reason, counts] = await Promise.all([
    listTasks({ since, limit }),
    sinceMessageId > 0
      ? listMessages({ sinceId: sinceMessageId, limit })
      : listMessages({ limit: Math.min(limit, 50) }),
    q(
      `SELECT e.id::text AS id, e.task_code, e.actor, e.agent_id, e.kind, e.body, e.created_at
         FROM hub_task_events e
        WHERE e.created_at > $1::timestamptz
        ORDER BY e.id ASC
        LIMIT $2`,
      [since, limit],
    ),
    q(
      `SELECT a.id, a.name, a.role, a.dept, a.is_paused, a.last_seen_at,
              a.main_ai, a.secondary_ai, a.connection_mode, a.poll_interval_min,
              a.last_exec_at, a.fail_count, a.ai_tokens_used, a.exec_cost_krw, a.connection_verified_at,
              (a.token_hash IS NOT NULL AND NOT a.token_revoked
                AND (a.token_expires_at IS NULL OR a.token_expires_at > now())) AS token_active,
              (SELECT count(*)::int FROM hub_tasks t
                WHERE t.assignee_agent_id = a.id AND t.stage < 7 AND t.status <> '완료') AS open_tasks
         FROM hub_agents a ORDER BY a.id`,
    ),
    emergencyStop(),
    getSetting("emergency_reason", ""),
    q<{ open_tasks: string; done_tasks: string; messages: string }>(
      `SELECT
         (SELECT count(*)::text FROM hub_tasks WHERE stage < 7 AND status <> '완료') AS open_tasks,
         (SELECT count(*)::text FROM hub_tasks WHERE stage >= 7 OR status = '완료') AS done_tasks,
         (SELECT count(*)::text FROM hub_messages) AS messages`,
    ),
  ]);

  return json({
    ok: true,
    server_time: new Date().toISOString(),
    since,
    emergency_stop: stop,
    emergency_reason: reason,
    counts: {
      open_tasks: Number(counts[0]?.open_tasks ?? 0),
      done_tasks: Number(counts[0]?.done_tasks ?? 0),
      messages: Number(counts[0]?.messages ?? 0),
      changed_tasks: tasks.length,
      new_messages: messages.length,
      new_events: events.length,
    },
    tasks,
    messages,
    events,
    agents,
  });
}
