import { authAdmin } from "@/lib/auth";
import { audit, initDb, one, withTx } from "@/lib/db";
import { dispatchWorker, dispatchEnabled } from "@/lib/dispatch";
import { bool, fail, intOr, json, readJson, str } from "@/lib/respond";
import { getTaskByCode, listTasks, nextTaskCode, ensureTaskRoom, shapeTask } from "@/lib/tasks";
import { DEPARTMENTS, PRIORITIES, clampStage, stageProgress, statusOfStage } from "@/lib/stages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/admin/tasks?status=&dept=&assignee=&stage=&open=1&since=&q=&limit= */
export async function GET(req: Request) {
  const denied = authAdmin(req);
  if (denied) return denied;
  try {
    await initDb();
  } catch {
    return fail("db_error", "DB 에 연결할 수 없습니다.", 503);
  }

  const url = new URL(req.url);
  const stageParam = url.searchParams.get("stage");
  const tasks = await listTasks({
    assignee: url.searchParams.get("assignee") || undefined,
    dept: url.searchParams.get("dept") || undefined,
    status: url.searchParams.get("status") || undefined,
    stage: stageParam === null ? undefined : intOr(stageParam, 0, 0, 7),
    openOnly: url.searchParams.get("open") === "1",
    since: url.searchParams.get("since") || undefined,
    search: url.searchParams.get("q") || undefined,
    limit: intOr(url.searchParams.get("limit"), 50, 1, 200),
  });

  return json({ ok: true, count: tasks.length, tasks });
}

/**
 * POST /api/admin/tasks — 업무 만들기 (미니앱의 '업무 접수'와 같은 규격)
 * body: { title, dept?, assignee_agent_id?, reviewer_agent_id?, purpose?, description?,
 *         deadline?, priority?, refs?, requires_approval?, stage?, is_example? }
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
  const title = str(body.title, 200);
  if (!title) return fail("missing_title", "업무명(title)이 필요합니다.");

  const dept = str(body.dept, 40) || "늘누리다 공통";
  if (!(DEPARTMENTS as readonly string[]).includes(dept)) {
    return fail("invalid_dept", `부서는 ${DEPARTMENTS.join(" / ")} 중 하나입니다.`);
  }

  const assignee = str(body.assignee_agent_id, 64) || "nuri";
  const reviewer = str(body.reviewer_agent_id, 64) || "checky";
  for (const [label, id] of [
    ["담당", assignee],
    ["검수", reviewer],
  ] as const) {
    const exists = await one("SELECT 1 FROM hub_agents WHERE id = $1", [id]);
    if (!exists) return fail("agent_not_found", `${label} 직원 '${id}' 가 없습니다.`);
  }

  const priority = str(body.priority, 10) || "보통";
  if (!(PRIORITIES as readonly string[]).includes(priority)) {
    return fail("invalid_priority", `우선순위는 ${PRIORITIES.join(" / ")} 중 하나입니다.`);
  }

  const stage = clampStage(intOr(body.stage, 3, 0, 7));
  const deadlineRaw = str(body.deadline, 10);
  const deadline = /^\d{4}-\d{2}-\d{2}$/.test(deadlineRaw) ? deadlineRaw : null;
  if (deadlineRaw && !deadline) {
    return fail("invalid_deadline", "마감일은 YYYY-MM-DD 형식입니다.");
  }
  const requiresApproval = bool(body.requires_owner_approval ?? body.requires_approval, false);
  const approvalStatus = requiresApproval && stage >= 6 ? "pending" : "none";
  const progress = stageProgress(stage);
  const externalAction = str(body.external_action, 40);
  const creatorAi = str(body.creator_ai, 60);

  const created = await withTx(async (client) => {
    const year = Number((deadlineRaw || new Date().toISOString()).slice(0, 4));
    const code = await nextTaskCode(client, year);
    const res = await client.query(
      `INSERT INTO hub_tasks
         (code, title, dept, assignee_agent_id, reviewer_agent_id, stage, status, priority, deadline,
          progress, purpose, description, refs, requires_approval, requires_owner_approval,
          approval_status, is_example, creator_ai, external_action)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10,$11,$12,$13,$14,$14,$15,$16,$17,$18)
       RETURNING id::text AS id`,
      [
        code,
        title,
        dept,
        assignee,
        reviewer,
        stage,
        statusOfStage(stage),
        priority,
        deadline,
        progress,
        str(body.purpose, 200),
        str(body.description, 4000),
        str(body.refs, 1000),
        requiresApproval,
        approvalStatus,
        bool(body.is_example, false),
        creatorAi || assignee,
        externalAction,
      ],
    );
    const id = res.rows[0].id as string;
    await client.query(
      `INSERT INTO hub_task_events (task_id, task_code, actor, kind, body)
       VALUES ($1::bigint, $2, 'admin', 'create', $3)`,
      [id, code, `업무 접수: ${title}${requiresApproval ? " (외부 발송·결제·계약·게시 — 대표 승인 필수)" : ""}`],
    );
    await ensureTaskRoom(client, code, title, [assignee, reviewer]);
    return code;
  });

  await audit("task.create", created, { title, dept, assignee, requires_owner_approval: requiresApproval });

  // 이벤트 기반 트리거: 토큰이 있으면 그 직원의 워커를 바로 깨운다(없으면 조용히 건너뜀).
  const dispatch = await dispatchWorker(assignee, created);

  const task = await getTaskByCode(created);
  return json(
    {
      ok: true,
      task: task ? shapeTask(task) : null,
      room_key: `task:${created}`,
      dispatch: { enabled: dispatchEnabled(), ...dispatch },
      message: "업무를 만들었습니다. 직원에게는 GET /api/agent/tasks 로 보입니다.",
    },
    201,
  );
}
