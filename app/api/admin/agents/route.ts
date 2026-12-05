import crypto from "node:crypto";
import { authAdmin } from "@/lib/auth";
import { audit, initDb, one, q } from "@/lib/db";
import { bool, fail, intOr, json, readJson, str } from "@/lib/respond";
import { issueToken } from "@/lib/tokens";
import { DEPARTMENTS } from "@/lib/stages";
import { joinDefaultRooms } from "@/lib/rooms";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const AGENT_SELECT = `
  SELECT a.id, a.name, a.role, a.dept, a.emoji, a.note, a.is_paused,
         a.main_ai, a.secondary_ai, a.role_desc, a.permissions, a.kpi_goal,
         a.connection_mode, a.poll_interval_min, a.role_prompt,
         a.last_exec_at, a.fail_count, a.ai_tokens_used, a.exec_cost_krw,
         a.connection_verified_at,
         a.token_prefix, a.token_expires_at, a.token_revoked,
         a.max_runs_per_hour, a.max_messages_per_hour,
         a.last_seen_at, a.created_at, a.updated_at,
         (a.token_hash IS NOT NULL AND NOT a.token_revoked
           AND (a.token_expires_at IS NULL OR a.token_expires_at > now())) AS token_active,
         (SELECT count(*)::int FROM hub_tasks t
           WHERE t.assignee_agent_id = a.id AND t.stage < 7 AND t.status <> '완료') AS open_tasks
    FROM hub_agents a
`;

/** GET /api/admin/agents — 직원 목록 (토큰 해시는 절대 내보내지 않는다) */
export async function GET(req: Request) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const url = new URL(req.url);
  const dept = url.searchParams.get("dept") || "";
  const rows = await q(
    `${AGENT_SELECT} ${dept ? "WHERE a.dept = $1" : ""} ORDER BY a.created_at ASC, a.id ASC`,
    dept ? [dept] : [],
  );
  return json({
    ok: true,
    count: rows.length,
    agents: rows,
    note: "토큰 평문은 발급 응답에서 한 번만 보입니다. 잊었다면 재발급(rotate)하세요.",
  });
}

/**
 * POST /api/admin/agents — 직원 추가
 * body: { id?, name, role?, dept?, emoji?, note?, max_runs_per_hour?, max_messages_per_hour?, issue_token?, expires_in_days? }
 */
export async function POST(req: Request) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const body = await readJson(req);
  const name = str(body.name, 40);
  if (!name) return fail("missing_name", "직원 이름(name)이 필요합니다.");

  let id = str(body.id, 32).toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (!id) id = `agent-${crypto.randomBytes(3).toString("hex")}`;
  if (id.length < 2) return fail("invalid_id", "직원 ID 는 영문·숫자·-·_ 로 2자 이상이어야 합니다.");

  const dept = str(body.dept, 40) || "늘누리다 공통";
  if (!(DEPARTMENTS as readonly string[]).includes(dept)) {
    return fail("invalid_dept", `부서는 ${DEPARTMENTS.join(" / ")} 중 하나입니다.`);
  }

  const exists = await one("SELECT 1 FROM hub_agents WHERE id = $1", [id]);
  if (exists) return fail("agent_exists", `이미 있는 직원 ID 입니다: ${id}`, 409);

  await one(
    `INSERT INTO hub_agents (id, name, role, dept, emoji, note, max_runs_per_hour, max_messages_per_hour)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      id,
      name,
      str(body.role, 60) || "담당",
      dept,
      str(body.emoji, 8) || "🤖",
      str(body.note, 500),
      intOr(body.max_runs_per_hour, 30, 1, 1000),
      intOr(body.max_messages_per_hour, 20, 1, 1000),
    ],
  );
  await audit("agent.create", id, { name, dept });

  // 새 직원은 '전체' 방과 자기 부서 방에 자동으로 들어간다. (공지·부서 대화를 바로 볼 수 있게)
  let joined: { all_room: string | null; dept_room_key: string | null } = { all_room: null, dept_room_key: null };
  let joinError = "";
  try {
    joined = await joinDefaultRooms(id, dept);
    await audit("agent.rooms", id, joined as unknown as Record<string, unknown>);
  } catch (err) {
    joinError = (err as Error).message || "room_join_failed";
  }

  let issued = null;
  if (bool(body.issue_token, false)) {
    const days = body.expires_in_days === undefined ? 90 : intOr(body.expires_in_days, 90, 0, 3650);
    issued = await issueToken(id, days === 0 ? null : days);
  }

  const agent = await one(`${AGENT_SELECT} WHERE a.id = $1`, [id]);
  return json(
    {
      ok: true,
      agent,
      rooms: joined,
      rooms_error: joinError || undefined,
      token: issued
        ? {
            value: issued.token,
            prefix: issued.token_prefix,
            expires_at: issued.token_expires_at,
            note: "이 값은 지금 한 번만 보입니다. 안전한 곳에 보관하고, 직원에게는 /invite/{토큰} 링크로 전달하세요.",
          }
        : null,
    },
    201,
  );
}
