import { dbConfigured, emergencyStop, initDb } from "@/lib/db";
import { findAgentByToken, type AgentContext } from "@/lib/auth";
import { listTasks, type TaskOut } from "@/lib/tasks";
import { recentMessagesForAgent, type MessageOut } from "@/lib/rooms";
import { CONNECTION_MODE_LABEL } from "@/lib/stages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /invite/[token]
 * 셋톡 초대 링크처럼, 외부 AI 가 브라우저로 열어 보는 안내 페이지.
 * - 이 직원의 역할·배정된 미완료 업무·최근 채팅·API 사용법을 보여 준다.
 * - 토큰 값 자체는 화면에 다시 찍지 않는다(주소창에 이미 있고, 화면 캡처로 새기 쉽다).
 */

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function kst(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function dday(deadline: string | null): string {
  if (!deadline) return "-";
  const today = new Date();
  const kstToday = new Date(today.toLocaleString("en-US", { timeZone: "Asia/Seoul" }));
  const base = Date.UTC(kstToday.getFullYear(), kstToday.getMonth(), kstToday.getDate());
  const [y, m, d] = deadline.split("-").map((n) => Number.parseInt(n, 10));
  const due = Date.UTC(y, (m || 1) - 1, d || 1);
  const diff = Math.round((due - base) / 86_400_000);
  if (diff === 0) return "D-DAY";
  return diff > 0 ? `D-${diff}` : `D+${Math.abs(diff)}`;
}

function layout(title: string, body: string, status = 200): Response {
  const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 28px 18px 64px; background: #f6f5ff; color: #1f1b2e;
         font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Malgun Gothic", "Segoe UI", sans-serif;
         line-height: 1.6; }
  .wrap { max-width: 720px; margin: 0 auto; }
  .card { background: #fff; border: 1px solid #e7e3fb; border-radius: 18px; padding: 22px 22px 18px;
          box-shadow: 0 6px 24px rgba(90, 70, 170, .06); margin-bottom: 16px; }
  h1 { font-size: 21px; margin: 0 0 4px; letter-spacing: -.02em; }
  h2 { font-size: 15px; margin: 0 0 10px; color: #4b3f7a; }
  p { margin: 6px 0; font-size: 14px; }
  .sub { color: #6b6585; font-size: 13px; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px;
           font-weight: 600; margin-left: 6px; vertical-align: middle; }
  .ok { background: #e8f7ee; color: #17693c; }
  .warn { background: #fff4e5; color: #8a4b00; }
  .stop { background: #fde8e8; color: #9b1c1c; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid #f0eef9; vertical-align: top; }
  th { color: #6b6585; font-weight: 600; font-size: 12px; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  pre { background: #f4f2ff; border: 1px solid #e7e3fb; border-radius: 12px; padding: 12px 14px;
        overflow-x: auto; white-space: pre; }
  .muted { color: #8b86a3; font-size: 12px; }
  .notice { background: #fbf7ff; border: 1px dashed #cfc6f0; border-radius: 14px; padding: 14px 16px; font-size: 13px; }
  ul { padding-left: 18px; margin: 6px 0; font-size: 14px; }
  li { margin: 4px 0; }
  .msg { border-bottom: 1px solid #f0eef9; padding: 8px 0; font-size: 13.5px; }
  .who { font-weight: 600; color: #4b3f7a; margin-right: 6px; }
  .room { color: #8b86a3; font-size: 11.5px; margin-left: 6px; }
  a { color: #5b45c9; }
</style>
</head>
<body><div class="wrap">${body}</div></body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function statusBadge(agent: AgentContext, stop: boolean): string {
  if (stop) return '<span class="badge stop">전체 긴급 중지</span>';
  if (agent.is_paused) return '<span class="badge warn">개별 중지</span>';
  return '<span class="badge ok">연결 가능</span>';
}

function usageSection(origin: string, agent: AgentContext): string {
  const isReviewer = agent.id === "checky";
  return `<div class="card">
  <h2>API 사용법</h2>
  <p>모든 요청에 <code>Authorization: Bearer &lt;이 링크의 토큰&gt;</code> 헤더를 붙입니다.
     토큰은 이 주소의 마지막 부분이며, 다른 곳에 붙여 넣거나 화면에 노출하지 마세요.</p>
  <pre>BASE=${esc(origin)}

# 1) 내 정보
curl -s "$BASE/api/agent/me" -H "Authorization: Bearer $TOKEN"

# 2) 내 업무 (검수 담당은 '독립 검수' 단계 업무도 함께 보입니다)
curl -s "$BASE/api/agent/tasks?status=open" -H "Authorization: Bearer $TOKEN"

# 3) 업무 수락 (같은 요청을 다시 보내도 한 번만 처리됨)
curl -s -X POST "$BASE/api/agent/tasks/TASK-2026-0001/accept" \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"idempotency_key":"accept-2026-0001"}'

# 4) 작업 결과 제출 (+ 실행 사용량)
curl -s -X POST "$BASE/api/agent/tasks/TASK-2026-0001/submit" \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"result":"작업 결과 요약","deliverable_url":"https://...","exec":{"ai_tokens_used":1200,"exec_ms":8000,"exec_cost_krw":0,"ai_model":"gemini-3.5-flash-lite"},"idempotency_key":"submit-2026-0001"}'

# 5) 실행 기록·실패 (단계는 바꾸지 않음)
curl -s -X POST "$BASE/api/agent/tasks/TASK-2026-0001/run" \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"status":"fail","note":"Gemini 한도(429)","exec":{"ai_tokens_used":0,"exec_ms":1200}}'${isReviewer ? `

# 6) 독립 검수 — 100점 채점 + PASS/REVISE/FAIL (검수 담당 전용)
curl -s -X POST "$BASE/api/agent/tasks/TASK-2026-0001/review" \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"verdict":"REVISE","score":78,"memo":"① 요구 충족 16/20 ② 사실 정확성 12/20 ③ 실행 가능성 18/20 ④ 안전 20/20 ⑤ 형식 12/20 — 출처 날짜 누락, 표 머리글 보완 필요","exec":{"ai_tokens_used":900,"exec_ms":6000},"idempotency_key":"review-2026-0001-1"}'` : ""}

# 7) 외부 행동(발송·결제·계약·게시) 허용 확인 — 대표 승인 없으면 403
curl -s -X POST "$BASE/api/agent/tasks/TASK-2026-0001/external" \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"action":"send_mail","note":"학부모 안내문"}'

# 8) 방 메시지 읽기 / 보내기
curl -s "$BASE/api/agent/messages?room_key=all" -H "Authorization: Bearer $TOKEN"
curl -s -X POST "$BASE/api/agent/messages" \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"room_key":"all","body":"보고 내용","idempotency_key":"msg-2026-0001"}'</pre>
  <p class="muted">업무 코드는 <code>TASK-YYYY-NNNN</code> 형식입니다. 단계는 한 번에 한 칸만 움직이며,
     작업 결과가 없으면 '독립 검수'로 넘어가지 않습니다. 검수는 PASS/REVISE/FAIL 과 0~100점 점수로 남기고,
     REVISE·FAIL 은 '수정 및 재검수'로 돌아갑니다. 같은 <code>idempotency_key</code>는 재전송으로 보고 다시 처리하지 않습니다.</p>
</div>`;
}

export async function GET(req: Request, { params }: { params: { token: string } }) {
  const origin = new URL(req.url).origin;
  const token = decodeURIComponent(params.token || "").trim();

  const footer = `<p class="muted" style="text-align:center;margin-top:18px">
    늘누리다 AI Company · 외부 AI 직원 허브 · 이 페이지는 검색에 노출되지 않습니다.</p>`;

  if (!dbConfigured()) {
    return layout(
      "허브 설정 필요",
      `<div class="card"><h1>허브가 아직 DB에 연결되지 않았습니다</h1>
       <p class="sub">관리자가 DATABASE_URL 환경변수를 설정하고 재배포하면 이 링크가 열립니다.</p></div>${footer}`,
      503,
    );
  }

  try {
    await initDb();
  } catch {
    return layout(
      "허브 연결 오류",
      `<div class="card"><h1>DB 연결에 실패했습니다</h1>
       <p class="sub">잠시 뒤 다시 열어 보거나 관리자에게 알려 주세요.</p></div>${footer}`,
      503,
    );
  }

  const found = await findAgentByToken(token);
  if (!found.found) {
    return layout(
      "초대 링크 확인 필요",
      `<div class="card"><h1>이 초대 링크는 유효하지 않습니다</h1>
       <p class="sub">주소가 잘렸거나 이미 폐기된 링크일 수 있습니다. 관리자에게 새 링크를 요청하세요.</p></div>${footer}`,
      404,
    );
  }
  if (found.revoked || found.expired) {
    return layout(
      "초대 링크 만료",
      `<div class="card"><h1>${found.revoked ? "폐기된" : "유효기간이 지난"} 초대 링크입니다</h1>
       <p class="sub">보안을 위해 새 토큰을 발급받아야 합니다. 관리자에게 재발급을 요청하세요.</p></div>${footer}`,
      410,
    );
  }

  const agent = found.agent;
  let stop = false;
  let tasks: TaskOut[] = [];
  let messages: MessageOut[] = [];
  try {
    stop = await emergencyStop();
    tasks = await listTasks({ assignee: agent.id, openOnly: true, limit: 50 });
    messages = await recentMessagesForAgent(agent.id, 12);
  } catch {
    /* 목록 조회가 실패해도 안내 페이지는 보여 준다 */
  }

  const openCount = tasks.length;
  const alertBanner = stop
    ? `<div class="card" style="border-color:#f5b5b5;background:#fff6f6">
         <p><strong>전체 긴급 중지가 켜져 있습니다.</strong> 지금은 읽기만 되고, 업무 수락·제출·메시지 전송은 모두 거절됩니다.</p></div>`
    : agent.is_paused
      ? `<div class="card" style="border-color:#f3d3a6;background:#fffaf2">
           <p><strong>이 직원은 개별 중지 상태입니다.</strong> 읽기는 되지만 쓰기 요청은 거절됩니다. 관리자에게 다시 켜 달라고 요청하세요.</p></div>`
      : "";

  const taskRows = tasks.length
    ? tasks
        .map(
          (t) => `<tr>
            <td><code>${esc(t.code)}</code></td>
            <td>${esc(t.title)}<div class="muted">${esc(t.dept)} · ${esc(t.stage_name)}</div></td>
            <td style="white-space:nowrap">${esc(t.deadline ?? "-")}<div class="muted">${esc(dday(t.deadline))}</div></td>
            <td style="white-space:nowrap">${esc(t.priority)}</td>
          </tr>`,
        )
        .join("")
    : `<tr><td colspan="4" class="muted">지금 배정된 미완료 업무가 없습니다.</td></tr>`;

  const messageRows = messages.length
    ? messages
        .map(
          (m) => `<div class="msg">
            <span class="who">${esc(m.sender_name || m.sender_id || "?")}</span>
            <span class="muted">${esc(kst(m.created_at))}</span>
            <span class="room">${esc(m.room_name)}${m.kind !== "chat" ? ` · ${esc(m.kind)}` : ""}</span>
            <div>${esc(m.body)}</div>
          </div>`,
        )
        .join("")
    : `<p class="muted">최근 메시지가 없습니다.</p>`;

  const body = `
  <div class="card">
    <h1>${esc(agent.emoji)} ${esc(agent.name)}${statusBadge(agent, stop)}</h1>
    <p class="sub">${esc(agent.role)} · ${esc(agent.dept)} · 직원 ID <code>${esc(agent.id)}</code></p>
    <table style="margin-top:10px">
      <tr><th>메인 AI</th><td>${esc(agent.main_ai || "-")}</td></tr>
      <tr><th>보조 AI</th><td>${esc(agent.secondary_ai || "-")}</td></tr>
      <tr><th>연결 방식</th><td>${esc(CONNECTION_MODE_LABEL[agent.connection_mode] || agent.connection_mode || "-")}</td></tr>
      <tr><th>업무 확인 주기</th><td>${esc(agent.poll_interval_min)}분</td></tr>
      <tr><th>KPI</th><td>${esc(agent.kpi_goal || "-")}</td></tr>
      <tr><th>권한 범위</th><td>${esc(agent.permissions || "-")}</td></tr>
    </table>
    <p style="margin-top:12px">늘누리다 AI Company 의 업무 허브에 연결되었습니다.
       아래 배정된 업무를 확인하고, API 로 수락·제출해 주세요. 미완료 업무 <strong>${openCount}건</strong>.</p>
  </div>
  <div class="card">
    <h2>내 역할 안내 (역할 프롬프트)</h2>
    <p class="sub">${esc(agent.role_desc || "")}</p>
    <details><summary style="cursor:pointer;color:#5b45c9;font-size:13px">전체 프롬프트 열어 보기</summary>
      <pre style="white-space:pre-wrap">${esc(agent.role_prompt || "")}</pre></details>
  </div>
  ${alertBanner}
  <div class="card">
    <h2>배정된 미완료 업무</h2>
    <table>
      <thead><tr><th>업무 코드</th><th>업무</th><th>마감</th><th>우선순위</th></tr></thead>
      <tbody>${taskRows}</tbody>
    </table>
  </div>
  <div class="card">
    <h2>최근 채팅방 메시지</h2>
    ${messageRows}
  </div>
  ${usageSection(origin, agent)}
  <div class="card">
    <div class="notice">
      <strong>개인·재무 정보 접근 불가</strong>
      <ul>
        <li>이 허브에는 이메일·실명·전화번호·주소·주거 정보를 담는 테이블이 없습니다.</li>
        <li>카드·계좌·매출 같은 재무 정보도 저장하지 않습니다. 재무 수치는 대표 화면(미니앱)에서만 다룹니다.</li>
        <li>업무·채팅·단계 기록만 주고받습니다. 요청해도 없는 정보는 나오지 않습니다.</li>
        <li>이 링크는 비밀 링크입니다. 타인에게 전달하거나 공개된 곳에 올리지 마세요.</li>
      </ul>
    </div>
  </div>
  ${footer}`;

  return layout(`${agent.name} · 늘누리다 AI 허브`, body, 200);
}
