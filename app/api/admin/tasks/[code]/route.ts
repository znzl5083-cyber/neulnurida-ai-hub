import { authAdmin } from "@/lib/auth";
import { audit, exec, initDb, one } from "@/lib/db";
import { fail, json, readJson, str } from "@/lib/respond";
import { addEvent, getTaskByCode } from "@/lib/tasks";
import { stageProgress, statusOfStage } from "@/lib/stages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/tasks/[code] — 업무 한 건(대표 전용, 검수·승인 상태 포함)
 * DELETE /api/admin/tasks/[code] — 업무 한 건 삭제(테스트 정리용)
 * POST /api/admin/tasks/[code]/approve — 대표 결재 (아래 파일 참고)
 */
export async function GET(req: Request, ctx: { params: { code: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }
  const code = (ctx.params.code || "").trim().toUpperCase();
  const task = await getTaskByCode(code);
  if (!task) return fail("task_not_found", `업무 ${code} 을 찾을 수 없습니다.`, 404);
  return json({ ok: true, task });
}

/**
 * DELETE /api/admin/tasks/[code] — 업무 한 건 삭제(대표 전용)
 * 테스트로 만든 업무를 정리할 때 쓴다. 그 업무의 방·이벤트도 함께 지운다.
 */
export async function DELETE(req: Request, ctx: { params: { code: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const code = (ctx.params.code || "").trim().toUpperCase();
  if (!code) return fail("missing_code", "업무 코드가 필요합니다.");

  const task = await one<{ id: string; code: string; title: string }>(
    "SELECT id::text AS id, code, title FROM hub_tasks WHERE code = $1",
    [code],
  );
  if (!task) return fail("task_not_found", `업무 ${code} 을 찾을 수 없습니다.`, 404);

  await exec(
    "DELETE FROM hub_messages WHERE room_id IN (SELECT id FROM hub_rooms WHERE task_id = $1::bigint)",
    [task.id],
  );
  await exec("DELETE FROM hub_room_members WHERE room_id IN (SELECT id FROM hub_rooms WHERE task_id = $1::bigint)", [task.id]);
  await exec("DELETE FROM hub_rooms WHERE task_id = $1::bigint", [task.id]);
  await exec("DELETE FROM hub_task_events WHERE task_id = $1::bigint", [task.id]);
  await exec("DELETE FROM hub_tasks WHERE id = $1::bigint", [task.id]);
  await audit("task.delete", code, { title: task.title });
  return json({ ok: true, deleted: code });
}

/**
 * POST /api/admin/tasks/[code]/approve — 대표 결재 (요구 10·12)
 * body: { decision: "approved" | "revision" | "rejected" | "hold", memo? }
 *
 * - approved: owner_approved=true, approval_status=approved, 단계 6('대표 승인')에서만.
 *   이 뒤에야 '최종 완료(7)'로 갈 수 있다(외부 발송·결제·계약·게시 포함 업무도 포함).
 * - revision: '수정 및 재검수(5)'로 되돌린다.
 */
export async function POST(req: Request, ctx: { params: { code: string } }) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const code = (ctx.params.code || "").trim().toUpperCase();
  const body = await readJson(req);
  const decision = str(body.decision, 20);
  const memo = str(body.memo, 1000);

  if (!["approved", "revision", "rejected", "hold"].includes(decision)) {
    return fail("invalid_decision", "decision 은 approved / revision / rejected / hold 중 하나입니다.");
  }

  const task = await getTaskByCode(code);
  if (!task) return fail("task_not_found", `업무 ${code} 을 찾을 수 없습니다.`, 404);

  if (decision === "approved") {
    if (task.stage < 6) {
      return fail(
        "not_ready",
        `'대표 승인' 단계(검수 PASS 후)에서만 승인할 수 있습니다. 현재: ${task.stage_name}`,
        409,
      );
    }
    if (task.review_verdict !== "PASS") {
      return fail("review_not_passed", "독립 검수 PASS 없이는 대표 승인할 수 없습니다.", 409);
    }
  }

  const toStage = decision === "revision" ? 5 : task.stage;
  const approval = decision;
  const status = decision === "approved" ? "승인됨" : statusOfStage(toStage);
  const progress = Math.max(task.progress, stageProgress(toStage));

  await exec(
    `UPDATE hub_tasks SET
        approval_status = $2,
        owner_approved = CASE WHEN $2 = 'approved' THEN true ELSE false END,
        owner_approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE owner_approved_at END,
        stage = $3,
        progress = $4,
        status = $5,
        updated_at = now()
      WHERE code = $1`,
    [code, approval, toStage, progress, status],
  );

  await addEvent({
    taskId: task.id,
    taskCode: code,
    actor: "admin",
    kind: "decision",
    body: `[대표 결재 ${decision}] ${memo || "-"}${decision === "approved" ? " · 이제 최종 완료(7)로 넘길 수 있습니다." : ""}`,
  });
  await audit("task.approve", code, { decision, memo });

  const fresh = await getTaskByCode(code);
  return json({
    ok: true,
    decision,
    task: fresh,
    next:
      decision === "approved"
        ? "승인되었습니다. 담당이 '최종 완료'로 넘기면 끝납니다."
        : decision === "revision"
          ? "수정 요청으로 되돌렸습니다(수정 및 재검수)."
          : "기록했습니다.",
  });
}
