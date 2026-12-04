import { authAgent } from "@/lib/auth";
import { emergencyStop, initDb } from "@/lib/db";
import { fail, intOr, json } from "@/lib/respond";
import { listTasks } from "@/lib/tasks";
import { agentRoomKeys } from "@/lib/rooms";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/agent/tasks?status=open|accepted|submitted|done|all&dept=&limit=
 * 내게 배정된 업무만 나온다(담당·다음 담당·검수).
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

  const url = new URL(req.url);
  const status = (url.searchParams.get("status") || "open").toLowerCase();
  const dept = url.searchParams.get("dept") || "";
  const limit = intOr(url.searchParams.get("limit"), 50, 1, 200);

  if (!["open", "accepted", "submitted", "done", "all"].includes(status)) {
    return fail("invalid_status", "status 는 open / accepted / submitted / done / all 중 하나입니다.");
  }

  const tasks = await listTasks({
    assignee: agent.id,
    dept: dept || undefined,
    openOnly: status === "open",
    limit: status === "all" ? limit : 200,
  });

  const filtered = tasks
    .filter((t) => {
      if (status === "accepted") return t.accepted_at !== null && t.submitted_at === null && t.stage < 7;
      if (status === "submitted") return t.submitted_at !== null && t.stage < 7;
      if (status === "done") return t.stage >= 7 || t.status === "완료";
      return true;
    })
    .slice(0, limit);

  return json({
    ok: true,
    agent: { id: agent.id, name: agent.name },
    status,
    count: filtered.length,
    tasks: filtered,
    rooms: await agentRoomKeys(agent.id),
    emergency_stop: await emergencyStop(),
  });
}
