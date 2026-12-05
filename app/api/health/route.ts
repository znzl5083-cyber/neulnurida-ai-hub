import { dbConfigured, getSetting, initDb, one } from "@/lib/db";
import { json } from "@/lib/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/health
 * DB 연결 상태와 긴급 중지 여부만 알려 준다. 비밀키·토큰·직원 목록은 내보내지 않는다.
 */
export async function GET() {
  const now = new Date().toISOString();
  const base = {
    service: "neulnurida-ai-hub",
    version: process.env.HUB_VERSION || "1.1.0",
    time: now,
  };

  if (!dbConfigured()) {
    return json(
      {
        ok: false,
        ...base,
        db: { status: "not_configured" },
        emergency_stop: false,
        hint: "Vercel 환경변수에 DATABASE_URL(또는 POSTGRES_URL)을 넣고 재배포하세요.",
      },
      503,
    );
  }

  try {
    await initDb();
    await one("SELECT 1 AS ok");
    const counts = await one<{ agents: string; active_tokens: string; open_tasks: string; rooms: string; review_waiting: string; approval_waiting: string }>(
      `SELECT
         (SELECT count(*)::text FROM hub_agents) AS agents,
         (SELECT count(*)::text FROM hub_agents
           WHERE token_hash IS NOT NULL AND NOT token_revoked AND NOT is_paused
             AND (token_expires_at IS NULL OR token_expires_at > now())) AS active_tokens,
         (SELECT count(*)::text FROM hub_tasks WHERE stage < 7 AND status <> '완료') AS open_tasks,
         (SELECT count(*)::text FROM hub_rooms) AS rooms,
         (SELECT count(*)::text FROM hub_tasks WHERE stage = 4) AS review_waiting,
         (SELECT count(*)::text FROM hub_tasks WHERE stage = 6) AS approval_waiting`,
    );
    const stop = (await getSetting("emergency_stop", "0")) === "1";

    return json({
      ok: true,
      ...base,
      db: { status: "connected" },
      emergency_stop: stop,
      agents: Number(counts?.agents ?? 0),
      agents_with_token: Number(counts?.active_tokens ?? 0),
      open_tasks: Number(counts?.open_tasks ?? 0),
      rooms: Number(counts?.rooms ?? 0),
      review_waiting: Number(counts?.review_waiting ?? 0),
      approval_waiting: Number(counts?.approval_waiting ?? 0),
      event_dispatch: Boolean(process.env.GITHUB_DISPATCH_TOKEN),
    });
  } catch {
    return json(
      {
        ok: false,
        ...base,
        db: { status: "error" },
        emergency_stop: false,
        hint: "DB 연결 또는 테이블 초기화에 실패했습니다. DATABASE_URL 값과 DB 상태를 확인하세요.",
      },
      503,
    );
  }
}
