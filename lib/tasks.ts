import type { PoolClient } from "pg";
import { exec, one, q } from "./db";
import { STAGES, clampStage, stageName, stageProgress, statusOfStage } from "./stages";

/** API 로 내보내는 업무 모양 (미니앱 app.py 의 tasks 필드와 이름을 맞춘다) */
export type TaskOut = {
  id: string;
  code: string;
  task_code: string;
  title: string;
  dept: string;
  assignee_agent_id: string | null;
  reviewer_agent_id: string | null;
  next_owner_agent_id: string | null;
  stage: number;
  stage_name: string;
  status: string;
  priority: string;
  deadline: string | null;
  progress: number;
  purpose: string;
  description: string;
  deliverable_url: string;
  refs: string;
  requires_approval: boolean;
  approval_status: string;
  result: string;
  review_result: string;
  review_verdict: string;
  review_score: number | null;
  review_round: number;
  creator_ai: string;
  reviewer_ai: string;
  ai_tokens_used: number;
  exec_cost_krw: number;
  exec_ms: number;
  last_exec_at: string | null;
  fail_count: number;
  requires_owner_approval: boolean;
  owner_approved: boolean;
  owner_approved_at: string | null;
  external_action: string;
  is_example: boolean;
  accepted_at: string | null;
  submitted_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

export const TASK_COLUMNS = `
  t.id::text          AS id,
  t.code,
  t.title,
  t.dept,
  t.assignee_agent_id,
  t.reviewer_agent_id,
  t.next_owner_agent_id,
  t.stage,
  t.status,
  t.priority,
  to_char(t.deadline, 'YYYY-MM-DD') AS deadline,
  t.progress,
  t.purpose,
  t.description,
  t.deliverable_url,
  t.refs,
  t.requires_approval,
  t.approval_status,
  t.result,
  t.review_result,
  t.review_verdict,
  t.review_score,
  t.review_round,
  t.creator_ai,
  t.reviewer_ai,
  t.ai_tokens_used,
  t.exec_cost_krw,
  t.exec_ms,
  t.last_exec_at,
  t.fail_count,
  t.requires_owner_approval,
  t.owner_approved,
  t.owner_approved_at,
  t.external_action,
  t.is_example,
  t.accepted_at,
  t.submitted_at,
  t.completed_at,
  t.created_at,
  t.updated_at
`;

type TaskRow = Omit<TaskOut, "task_code" | "stage_name"> & { stage: number };

export function shapeTask(row: Record<string, unknown>): TaskOut {
  const r = row as unknown as TaskRow;
  const stage = clampStage(Number(r.stage ?? 0));
  return {
    ...r,
    stage,
    stage_name: STAGES[stage],
    task_code: String(r.code),
  };
}

export async function getTaskByCode(code: string): Promise<TaskOut | null> {
  const row = await one(`SELECT ${TASK_COLUMNS} FROM hub_tasks t WHERE t.code = $1`, [code.toUpperCase()]);
  return row ? shapeTask(row) : null;
}

export async function listTasks(filter: {
  assignee?: string;
  dept?: string;
  status?: string;
  stage?: number;
  openOnly?: boolean;
  since?: string;
  search?: string;
  limit?: number;
}): Promise<TaskOut[]> {
  const where: string[] = [];
  const params: unknown[] = [];

  if (filter.assignee) {
    params.push(filter.assignee);
    where.push(
      `(t.assignee_agent_id = $${params.length} OR t.next_owner_agent_id = $${params.length} OR t.reviewer_agent_id = $${params.length})`,
    );
  }
  if (filter.dept) {
    params.push(filter.dept);
    where.push(`t.dept = $${params.length}`);
  }
  if (filter.status) {
    params.push(filter.status);
    where.push(`t.status = $${params.length}`);
  }
  if (typeof filter.stage === "number") {
    params.push(filter.stage);
    where.push(`t.stage = $${params.length}`);
  }
  if (filter.openOnly) {
    where.push("t.stage < 7 AND t.status <> '완료'");
  }
  if (filter.since) {
    params.push(filter.since);
    where.push(`t.updated_at > $${params.length}::timestamptz`);
  }
  if (filter.search) {
    params.push(`%${filter.search}%`);
    where.push(`(t.title ILIKE $${params.length} OR t.description ILIKE $${params.length} OR t.code ILIKE $${params.length})`);
  }

  params.push(Math.max(1, Math.min(200, filter.limit ?? 50)));
  const sql = `
    SELECT ${TASK_COLUMNS}
      FROM hub_tasks t
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY t.updated_at DESC
     LIMIT $${params.length}`;
  const rows = await q(sql, params);
  return rows.map(shapeTask);
}

/** 업무 코드 발급: TASK-YYYY-NNNN (동시 생성에도 겹치지 않게 advisory lock 안에서) */
export async function nextTaskCode(client: PoolClient, year: number): Promise<string> {
  const prefix = `TASK-${year}-`;
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`task-code:${year}`]);
  const res = await client.query(
    `SELECT code FROM hub_tasks WHERE code LIKE $1 ORDER BY code DESC LIMIT 1`,
    [`${prefix}%`],
  );
  let next = 1;
  if (res.rowCount) {
    const last = String(res.rows[0].code).split("-").pop() || "";
    const n = Number.parseInt(last, 10);
    if (Number.isFinite(n)) next = n + 1;
  }
  return `${prefix}${String(next).padStart(4, "0")}`;
}

/** 업무방 만들기(없으면). 모든 업무는 자기 방을 가진다. */
export async function ensureTaskRoom(
  client: PoolClient,
  code: string,
  title: string,
  members: Array<string | null | undefined>,
): Promise<{ id: string; key: string; name: string }> {
  const key = `task:${code}`;
  const existing = await client.query("SELECT id::text AS id, key, name FROM hub_rooms WHERE key = $1", [key]);
  let room = existing.rows[0] as { id: string; key: string; name: string } | undefined;
  if (!room) {
    const created = await client.query(
      `INSERT INTO hub_rooms (key, name, kind, task_id)
       VALUES ($1, $2, 'task', (SELECT id FROM hub_tasks WHERE code = $3))
       ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name
       RETURNING id::text AS id, key, name`,
      [key, `${code} ${title}`.slice(0, 120), code],
    );
    room = created.rows[0] as { id: string; key: string; name: string };
  }
  for (const agentId of members) {
    if (!agentId) continue;
    await client.query(
      "INSERT INTO hub_room_members (room_id, agent_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [room.id, agentId],
    );
  }
  return room;
}

export async function addEvent(input: {
  taskId: string | null;
  taskCode: string;
  actor: string;
  agentId?: string | null;
  kind: string;
  body: string;
}): Promise<void> {
  await exec(
    `INSERT INTO hub_task_events (task_id, task_code, actor, agent_id, kind, body)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [input.taskId, input.taskCode, input.actor, input.agentId ?? null, input.kind, input.body.slice(0, 4000)],
  );
}

export type StageChange = { ok: true; stage: number; progress: number; status: string } | { ok: false; reason: string };

/**
 * 단계 이동은 한 칸씩만, 그리고 근거(작업 결과)가 있을 때만.
 * 흐름: 업무 배정(0~3) → 수락(accept) → 제작/결과 제출(3→4) → 독립 검수(4)
 *       → 수정·재검수(4→5, REVISE/FAIL) → 재제출(5→4) → 대표 결재(6) → 최종 완료(7)
 * - '독립 검수'(4)로 가려면 이번 제출에 결과나 결과물 링크가 있어야 한다.
 * - '대표 승인'(6)은 검수 PASS 뒤에만.
 * - '최종 완료'(7)는 대표 승인(approval_status = 'approved') 뒤에만.
 *   외부 발송·결제·계약·게시 플래그(requires_owner_approval)가 있는 업무는
 *   대표 승인(owner_approved = true) 없이는 완료로 넘어가지 못한다.
 */
export function planStageChange(
  task: TaskOut,
  toStage?: number | null,
  incoming?: { result?: string; deliverable_url?: string },
): StageChange {
  const from = clampStage(task.stage);
  const to = clampStage(typeof toStage === "number" ? toStage : from + 1);
  if (to === from) return { ok: false, reason: `이미 ${stageName(from)} 단계입니다.` };
  if (Math.abs(to - from) !== 1) return { ok: false, reason: "단계는 한 칸씩만 이동할 수 있습니다." };
  if (to > from) {
    const hasEvidence = Boolean(
      incoming?.result || incoming?.deliverable_url || task.result || task.deliverable_url,
    );
    if (to === 4 && !hasEvidence) {
      return { ok: false, reason: "'독립 검수'로 넘기려면 작업 결과(result)나 결과물 링크가 있어야 합니다." };
    }
    if (to === 6 && task.review_result !== "PASS") {
      return { ok: false, reason: "'대표 승인'은 독립 검수 PASS 뒤에만 가능합니다. 체키 검수를 먼저 받으세요." };
    }
    if (to === 7) {
      if (!task.result && !task.deliverable_url) {
        return { ok: false, reason: "결과물(작업 결과나 결과물 링크)이 없는 업무는 완료할 수 없습니다." };
      }
      if (task.approval_status !== "approved") {
        return { ok: false, reason: "'최종 완료'는 대표 승인(approval_status=approved) 뒤에만 가능합니다." };
      }
      if (task.requires_owner_approval && !task.owner_approved) {
        return {
          ok: false,
          reason: "외부 발송·결제·계약·게시가 포함된 업무는 대표 승인(owner_approved) 뒤에만 완료할 수 있습니다.",
        };
      }
    }
  }
  return { ok: true, stage: to, progress: stageProgress(to), status: statusOfStage(to) };
}
