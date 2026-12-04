/**
 * 늘누리다 AI Company 의 업무 단계·상태 규격.
 * 미니앱 `mini-apps/neulnurida-ai-company/app.py` 의 STAGES / STAGE_PROGRESS /
 * status_of_stage 와 같은 값을 쓴다. (여기서 바꾸면 미니앱과 어긋난다)
 */

export const STAGES = [
  "업무 접수",
  "기획",
  "담당자 배정",
  "업무 실행",
  "독립 검수",
  "수정 및 재검수",
  "대표 승인",
  "최종 완료",
] as const;

export const STAGE_PROGRESS = [5, 15, 25, 45, 65, 80, 90, 100] as const;

export const TOTAL_STAGES = STAGES.length;

export function clampStage(stage: number): number {
  if (!Number.isFinite(stage)) return 0;
  return Math.max(0, Math.min(TOTAL_STAGES - 1, Math.trunc(stage)));
}

export function stageName(stage: number): string {
  return STAGES[clampStage(stage)];
}

export function stageProgress(stage: number): number {
  return STAGE_PROGRESS[clampStage(stage)];
}

/** 단계 → 화면 상태 표기 (app.py status_of_stage 와 동일) */
export function statusOfStage(stage: number): string {
  const s = clampStage(stage);
  if (s >= 7) return "완료";
  if (s === 6) return "승인대기";
  if (s === 5) return "수정요청";
  if (s === 4) return "검수중";
  return "진행중";
}

/** 미니앱의 사업부 구분 (app.py DEPARTMENTS) */
export const DEPARTMENTS = [
  "영어학원",
  "블로그·SNS",
  "늘웨딩",
  "늘리움",
  "크레카페인",
  "부업·재테크",
  "늘누리다 공통",
] as const;

/** 사업부 → 방 코드에 쓰는 ASCII 슬러그 */
export const DEPT_SLUG: Record<string, string> = {
  영어학원: "academy",
  "블로그·SNS": "blog-sns",
  늘웨딩: "wedding",
  늘리움: "neulium",
  크레카페인: "caffeine",
  "부업·재테크": "money",
  "늘누리다 공통": "common",
};

export function deptRoomKey(dept: string): string {
  return `dept-${DEPT_SLUG[dept] ?? "etc"}`;
}

export const PRIORITIES = ["긴급", "높음", "보통", "낮음"] as const;

export const MESSAGE_KINDS = ["chat", "notice", "mention", "handover", "system"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const TASK_CODE_PREFIX = "TASK";
