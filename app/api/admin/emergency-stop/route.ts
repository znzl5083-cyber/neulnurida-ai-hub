import { authAdmin } from "@/lib/auth";
import { audit, emergencyStop, getSetting, initDb, one, setSetting } from "@/lib/db";
import { bool, fail, json, readJson, str } from "@/lib/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/admin/emergency-stop — 현재 상태만 확인 */
export async function GET(req: Request) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }
  return json({
    ok: true,
    emergency_stop: await emergencyStop(),
    reason: await getSetting("emergency_reason", ""),
  });
}

/**
 * POST /api/admin/emergency-stop
 * body: { on: boolean, reason?: string }
 * 켜면 모든 AI 직원의 쓰기(수락·제출·메시지)가 503 으로 막힌다. 읽기·관리자 API 는 그대로.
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
  if (!("on" in body)) return fail("missing_on", "on 값(true/false)이 필요합니다.");
  const on = bool(body.on, false);
  const reason = str(body.reason, 300);

  await setSetting("emergency_stop", on ? "1" : "0");
  await setSetting("emergency_reason", reason);
  await audit(on ? "hub.emergency_stop.on" : "hub.emergency_stop.off", "hub", { reason });

  const active = await one<{ n: string }>(
    "SELECT count(*)::text AS n FROM hub_agents WHERE token_hash IS NOT NULL AND NOT token_revoked AND NOT is_paused",
  );

  return json({
    ok: true,
    emergency_stop: on,
    reason,
    active_agents_blocked: on ? Number(active?.n ?? 0) : 0,
    message: on
      ? "전체 긴급 중지를 켰습니다. 모든 AI 직원의 실행이 멈춥니다."
      : "긴급 중지를 해제했습니다. 직원들이 다시 실행할 수 있습니다.",
  });
}
