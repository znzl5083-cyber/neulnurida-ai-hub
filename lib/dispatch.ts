/**
 * 이벤트 기반 자동 실행 트리거 (요구 8 — 설계·구현 가능 여부 점검 결과의 구현부)
 *
 * 지금 자동 실행은 GitHub Actions 가 5분마다 도는 방식(cron)이다.
 * 업무가 만들어지는 순간 바로 워커를 깨우려면, 허브가 GitHub REST
 * `POST /repos/{owner}/{repo}/actions/workflows/{file}/dispatches` 를 부를 수 있어야 한다.
 *
 * 필요한 것
 *   - GITHUB_DISPATCH_TOKEN : fine-grained PAT. 대상 저장소의 **Actions: Read and write** 만 주면 된다.
 *                            (만료일 지정 가능, 비용 없음). 없으면 이 기능은 꺼진 채로 조용히 지나간다.
 *   - GITHUB_REPO           : 기본 znzl5083-cyber/neulnurida-ai-hub
 *   - GITHUB_DISPATCH_REF   : 기본 main
 *   - GITHUB_DISPATCH_MAP   : (선택) {"checky":"checky-worker.yml"} 처럼 직접 지정. 비우면 기본 표를 쓴다.
 *   - GITHUB_DISPATCH_INPUTS: (선택) "1" 이면 { task_code } 입력을 함께 보낸다.
 *     워크플로에 inputs 정의가 없으면 GitHub 가 422 로 거절하므로 기본은 입력 없이 보낸다.
 *
 * 설계 원칙
 *   - 토큰이 없거나 GitHub 이 실패해도 업무 생성은 절대 실패하지 않는다(응답에 결과만 적는다).
 *   - 워크플로가 없는 직원(manual_chat)은 트리거하지 않고 이유를 돌려준다.
 *   - 트리거는 '즉시 한 번 더 도는 것'일 뿐, 5분 cron 을 대체하지 않는다(중복 실행은 업무 상태로 걸러진다).
 */

export type DispatchResult = {
  triggered: boolean;
  workflow?: string;
  reason: string;
  http_status?: number;
};

const DEFAULT_WORKFLOWS: Record<string, string> = {
  checky: "checky-worker.yml",
  wedi: "wedy-worker.yml",
  edu: "edu-worker.yml",
  maki: "maki-worker.yml",
  nuri: "nuri-worker.yml",
  lium: "lium-worker.yml",
  money: "money-worker.yml",
  didi: "didi-worker.yml",
};

function workflowMap(): Record<string, string> {
  const raw = process.env.GITHUB_DISPATCH_MAP || "";
  if (!raw) return DEFAULT_WORKFLOWS;
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    return { ...DEFAULT_WORKFLOWS, ...parsed };
  } catch {
    return DEFAULT_WORKFLOWS;
  }
}

export function dispatchEnabled(): boolean {
  return Boolean(process.env.GITHUB_DISPATCH_TOKEN);
}

/** 신규 업무 생성 직후 호출한다. 실패해도 예외를 던지지 않는다. */
export async function dispatchWorker(agentId: string, taskCode: string): Promise<DispatchResult> {
  const token = process.env.GITHUB_DISPATCH_TOKEN || "";
  if (!token) {
    return {
      triggered: false,
      reason: "GITHUB_DISPATCH_TOKEN 미설정 — 이벤트 트리거 꺼짐(5분 예약 실행만 동작)",
    };
  }
  const workflow = workflowMap()[agentId];
  if (!workflow) {
    return {
      triggered: false,
      reason: `'${agentId}' 직원은 자동 실행 워크플로가 없습니다(일반 AI 채팅·수동).`,
    };
  }

  const repo = process.env.GITHUB_REPO || "znzl5083-cyber/neulnurida-ai-hub";
  const ref = process.env.GITHUB_DISPATCH_REF || "main";
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "neulnurida-ai-hub",
      },
      body: JSON.stringify(
        process.env.GITHUB_DISPATCH_INPUTS === "1" ? { ref, inputs: { task_code: taskCode } } : { ref },
      ),
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 204) return { triggered: true, workflow, reason: "workflow_dispatch 접수", http_status: 204 };
    const text = (await res.text()).slice(0, 200);
    return {
      triggered: false,
      workflow,
      reason: `GitHub 응답 ${res.status}${text ? ` — ${text}` : ""}`,
      http_status: res.status,
    };
  } catch (err) {
    return {
      triggered: false,
      workflow,
      reason: `GitHub 호출 실패 — ${(err as Error).message?.slice(0, 160) || "unknown"}`,
    };
  }
}
