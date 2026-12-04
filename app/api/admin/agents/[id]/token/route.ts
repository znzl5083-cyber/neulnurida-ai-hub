import { authAdmin } from "@/lib/auth";
import { audit, initDb, one } from "@/lib/db";
import { fail, intOr, json, readJson, str } from "@/lib/respond";
import { issueToken, revokeToken, tokenStatus } from "@/lib/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/admin/agents/[id]/token
 * body: { action: "issue" | "rotate" | "revoke", expires_in_days?: number }
 *
 * - issue  : 활성 토큰이 없을 때만 새로 발급. (있으면 409 → rotate 사용)
 * - rotate : 기존 토큰을 즉시 폐기하고 새 토큰 발급.
 * - revoke : 토큰 폐기(직원은 곧바로 401 을 받는다).
 * 평문 토큰은 issue/rotate 응답에서 한 번만 돌려준다.
 */
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const id = decodeURIComponent(params.id || "");
  const agent = await one<{ id: string; name: string }>("SELECT id, name FROM hub_agents WHERE id = $1", [id]);
  if (!agent) return fail("agent_not_found", `직원 '${id}' 를 찾을 수 없습니다.`, 404);

  const body = await readJson(req);
  const action = str(body.action, 20).toLowerCase() || "issue";
  const days = body.expires_in_days === undefined ? 90 : intOr(body.expires_in_days, 90, 0, 3650);
  const expiresInDays = days === 0 ? null : days;

  if (action === "issue") {
    const status = await tokenStatus(id);
    if (status?.token_prefix) {
      return fail(
        "token_exists",
        `이미 토큰(${status.token_prefix}…)이 있습니다. 새로 만들려면 action=rotate, 끊으려면 action=revoke 를 쓰세요.`,
        409,
      );
    }
    const issued = await issueToken(id, expiresInDays);
    await audit("token.issue", id, { expires_in_days: days });
    return json({
      ok: true,
      action,
      agent: { id, name: agent.name },
      token: issued.token,
      token_prefix: issued.token_prefix,
      token_expires_at: issued.token_expires_at,
      invite_path: `/invite/${issued.token}`,
      note: "토큰 평문은 이 응답에서 한 번만 보입니다. 지금 안전한 곳에 보관하세요.",
    });
  }

  if (action === "rotate") {
    await revokeToken(id);
    const issued = await issueToken(id, expiresInDays);
    await audit("token.rotate", id, { expires_in_days: days });
    return json({
      ok: true,
      action,
      agent: { id, name: agent.name },
      token: issued.token,
      token_prefix: issued.token_prefix,
      token_expires_at: issued.token_expires_at,
      invite_path: `/invite/${issued.token}`,
      note: "이전 토큰은 즉시 무효가 되었습니다. 새 토큰도 이 응답에서 한 번만 보입니다.",
    });
  }

  if (action === "revoke") {
    const changed = await revokeToken(id);
    await audit("token.revoke", id, {});
    return json({ ok: true, action, agent: { id, name: agent.name }, revoked: changed });
  }

  return fail("invalid_action", "action 은 issue / rotate / revoke 중 하나입니다.");
}
