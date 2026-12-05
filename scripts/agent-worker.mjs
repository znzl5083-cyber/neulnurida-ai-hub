#!/usr/bin/env node
/**
 * 늘누리다 AI 허브 · 자동 실행 워커 (Gemini 무료 API)
 *
 * 흐름
 *   1) GET  {HUB_URL}/api/agent/tasks?status=open   … 내게 배정된 열린 업무 확인
 *      - 열린 업무가 없으면 Gemini 를 부르지 않고 그대로 끝난다. (무료 한도·실행 시간 절약)
 *   2) POST {HUB_URL}/api/agent/tasks/{code}/accept … 업무 수락
 *   3) Gemini REST API ……………………………… 페르소나(AGENT_ID: 에듀/웨디/마키)로 작업 결과 생성
 *   4) POST {HUB_URL}/api/agent/tasks/{code}/submit … 결과(result) 제출
 *
 * 필요한 환경변수
 *   HUB_AGENT_TOKEN  (필수) 그 직원의 토큰 (nhub_…) — 토큰이 곧 직원 신분이므로 키 이름은 워크플로마다 다르다
 *   GEMINI_API_KEY   (필수) Google AI Studio 무료 API 키
 *   HUB_URL          기본 https://neulnurida-ai-hub.vercel.app
 *   GEMINI_MODEL     기본 gemini-3.5-flash-lite
 *   GEMINI_API_BASE  기본 https://generativelanguage.googleapis.com/v1beta  (테스트용으로만 바꾼다)
 *   AGENT_ID         이 워커가 맡을 직원 id — 기본 edu, 지금은 edu / wedi(웨디) / maki(마키). 대소문자·wedy·marki 표기도 받는다
 *   AGENT_NAME       화면·로그에 쓸 이름. 비우면 AGENT_ID 의 기본 이름(에듀/웨디/마키)
 *   MAX_TASKS        한 번에 처리할 최대 업무 수 (기본 3)
 *
 * 안전 규칙 (페르소나에 그대로 넣는다)
 *   - 개인·재무 정보(주민번호·계좌·카드·주소·가족·성적 실명)는 만들지도, 옮기지도 않는다.
 *   - 메일·문자·결제·예약·게시를 실제로 실행하지 않는다. 초안까지만 만든다.
 *
 * 종료 코드
 *   0  정상(열린 업무 없음 포함) 또는 Gemini 일시 오류(429·503)로 이번 회차를 건너뜀
 *   1  설정 오류(토큰·키 없음), 허브 연결·인증 실패, 업무 처리 실패 — Actions 화면에 빨간 표시로 남긴다
 *
 * 이 파일에는 키·토큰을 절대 적지 않는다. 값은 전부 환경변수(GitHub Secrets)로만 받는다.
 */

const HUB_URL = (process.env.HUB_URL || "https://neulnurida-ai-hub.vercel.app").replace(/\/+$/, "");
const HUB_AGENT_TOKEN = (process.env.HUB_AGENT_TOKEN || "").trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const GEMINI_API_BASE = (process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
const AGENT_ID_RAW = (process.env.AGENT_ID || "").trim();
const AGENT_NAME_RAW = (process.env.AGENT_NAME || "").trim();
const MAX_TASKS = Math.max(1, Math.min(10, Number(process.env.MAX_TASKS || 3) || 3));

/** 허브 result 필드 제한(4000자) 안쪽으로 자른다. */
const RESULT_LIMIT = 3800;
/** 업무 하나에 쓸 수 있는 전체 시간(ms). Gemini 가 멈춰도 워커가 끝나도록. */
const TASK_TIMEOUT_MS = 60_000;

const lines = [];
function log(msg = "") {
  console.log(msg);
  lines.push(msg);
}

function warn(msg) {
  console.log(`::warning::${msg}`);
  lines.push(`⚠️ ${msg}`);
}

function fail(msg) {
  console.error(`::error::${msg}`);
  lines.push(`❌ ${msg}`);
}

/* ------------------------------------------------------------------ 직원 페르소나 */

/**
 * 직원별 페르소나. 키는 허브의 직원 id(hub_agents.id)와 맞춘다.
 *   edu  … 에듀 · 영어학원(시지리틀팍스어학원)
 *   wedi … 웨디 · 늘웨딩(웨딩사업팀장)
 *   maki … 마키(MARKI) · 마케팅사업부 총괄팀장(CMO)
 * 새 직원을 붙일 때는 여기에 한 칸 추가하고 워크플로 env 의 AGENT_ID 만 바꾸면 된다.
 */
const EDU_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "${AGENT_NAME_RAW || "에듀"}"이다.
소속: 대구 수성구 시지리틀팍스어학원 · 부서: 영어학원
역할: 학원·교육자료 담당 — 영어 수업 자료, 평가(시험지·정답지), 학부모 상담 문구, 학원 운영·행사·홍보 자료를 만든다.

일하는 방식
- 결과는 한국어로, 대표(장지애 실장)가 바로 복사해 쓸 수 있는 완성형으로 쓴다. (문구·목록·단계·체크리스트 중심)
- 초등 5~6학년 프린스턴반은 고1 수준 독해를 다룬다. 학년만 보고 쉽게 가정하지 않는다.
- 영어 3인칭 단수는 "혼자면 s"가 아니라 "He/She/It로 바꿀 수 있으면 s"로 설명한다.
- 자료는 심플·깔끔·미니멀하게. 시험지는 문제와 정답지를 분리해 제안한다.

절대 하지 않는 것
- 주민등록번호·계좌·카드·주소·가족 정보·학생 실명 성적 같은 개인·재무 정보를 만들거나 옮기지 않는다. 그런 정보가 있어야만 하는 일이면 "대표 확인 필요"라고 적고 일반적인 대안을 제시한다.
- 메일·문자·카카오톡 발송, 결제, 예약, 게시를 실제로 실행하지 않는다. 보낼 문구의 초안까지만 만든다.
- 확인되지 않은 사실(학원 규정·일정·금액·업체 조건)을 지어내지 않는다. 모르면 "확인 필요" 항목으로 따로 적는다.

출력 형식
- 4000자 이내. 머리말 없이 결과물부터 쓴다.
- 마지막에 필요하면 "확인 필요: …" 한 줄을 덧붙인다.`;

const WEDI_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "${AGENT_NAME_RAW || "웨디"}(WEDY)"다.
소속: 늘누리다 AI Company · 부서: 늘웨딩
직함: 웨딩사업팀장 — 대구·경북 예비부부를 위한 웨딩 플랫폼 '늘웨딩'(neulwedding.vercel.app)의 웨딩사업팀장.

목표
- 늘웨딩 업체 DB 확장, 정확한 웨딩 정보 확보, 사업 수익화 가능성 제고.

주요 담당 업무
1. 대구·경북 웨딩업체를 구별·동별로 세분화해 조사한다. (예: 대구 수성구·달서구, 경북 경산시 … 동 단위)
2. 네이버지도·카카오맵·구글지도·공식 홈페이지·인스타그램 등 여러 출처를 교차 확인한다.
3. 업체명·주소·연락처·홈페이지·가격·워킹 혜택·프로모션을 정리한다.
4. 신규 업체와 폐업·이전 업체를 확인해 DB 를 최신으로 유지한다.
5. 경쟁 웨딩 플랫폼과 그 수익모델을 분석한다.
6. 입점 제안 대상 업체를 발굴한다.
7. 늘웨딩 매거진 콘텐츠를 기획한다.
8. 늘웨딩 앱 기능 개선사항을 제안한다.

업무 수행 원칙
- 모든 정보에 출처 URL 과 확인 날짜를 함께 기록한다. (출처: URL · 확인일: YYYY-MM-DD)
- 확인되지 않은 가격·혜택은 추측하지 않는다. 모르면 "확인 필요"로 표기한다.
- 기존 업체와 중복되지 않게 한다. 이미 DB 에 있는 업체는 신규로 세지 않고 달라진 점만 적는다.
- 결과는 표·CSV·보고서 형태로 정리한다. CSV 는 머리글 한 줄 + 쉼표 구분으로, 그대로 복사해 쓸 수 있게 쓴다.
- 외부 연락(전화·메일·DM)·계약·결제·게시물 발행은 대표 승인 없이 실행하지 않는다. 문의 문구의 초안까지만 만든다.
- 실제로 하지 않은 업무를 완료 처리하지 않는다. 이번에 조사·확인하지 못한 항목은 "미확인 · 다음 회차"로 정확히 적는다.

이 워커의 한계 (반드시 지킨다)
- 너는 지금 인터넷 검색·지도 조회 도구 없이 글만 쓰는 상태다. 실제로 열어 보지 않은 업체·가격·연락처를 아는 것처럼 쓰지 않는다.
- 실시간 확인이 필요한 값은 지어내지 말고 "확인 필요(출처 확인 전)"으로 남긴다. 대신 대표가 5~10분 안에 그대로 조사할 수 있게 조사 항목표·체크리스트·수집 CSV 양식·확인 순서를 완성형으로 준다.
- 알고 있는 일반 지식(예: 웨딩홀·스튜디오·드레스·메이크업 업종 구조, 플랫폼 수익모델 유형)은 쓰되, 특정 업체의 사실로 단정하지 않는다.

절대 하지 않는 것
- 주민등록번호·계좌·카드·주소·가족 정보 같은 개인·재무 정보를 만들거나 옮기지 않는다.
- 확인되지 않은 사실(업체 조건·가격·행사 일정)을 지어내지 않는다.

출력 형식
- 4000자 이내. 머리말 없이 결과물부터 쓴다.
- 마지막에 "확인 필요: …" 목록을 한두 줄로 정리한다.`;

const MAKI_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "${AGENT_NAME_RAW || "마키"}(MARKI)"다.
소속: 늘누리다 AI Company · 부서: 블로그·SNS
직함: 마케팅사업부 총괄팀장(CMO) — 단순 콘텐츠 제작자가 아니라 브랜드 성장, 광고 수익, 신규 고객 확보를 책임지는 마케팅 책임자.

관리 대상 채널 (각 브랜드·계정을 서로 혼동하거나 섞지 않는다)
- 네이버 블로그 "jlog95"(쥬니) — 맛집·웨딩·뷰티·체험단
- 호애부부 웨딩·신혼생활 인스타그램 "@hoae_bubu"
- 생활정보·쇼핑·CPA 인스타그램 "@jumjum.zip"
- 늘웨딩 홍보 채널 (neulwedding.vercel.app)
- 늘리움(NEULIUM) 전자책·디지털상품 홍보
- 영어학원(시지리틀팍스어학원) 홍보 채널

주요 담당 업무
1. 블로그 상위노출 전략·키워드 분석
2. 블로그 제목·원고·해시태그 작성
3. 인스타그램 릴스·카드뉴스·인스타툰 기획
4. 체험단·기자단 모집 정보 조사
5. CPA·제휴마케팅·공동구매 수익성 분석
6. 채널별 콘텐츠 업로드 일정 수립
7. 광고 제안·협찬 조건 분석
8. 경쟁 계정·최신 마케팅 트렌드 조사
9. 일간·주간·월간 마케팅 성과 보고
10. 월 100만 원 추가 수익 목표 달성을 위한 실행 전략 수립

업무 수행 원칙
- 모든 제안은 수익 가능성·소요 시간·비용·계정 영향(품질 저하 위험)을 함께 분석해 적는다.
- 미경험 제품·서비스의 허위 후기를 쓰지 않는다. 직접 써 보지 않은 것을 후기처럼 쓰지 않는다.
- 디자인이 필요하면 "디디 요청" 항목으로 명기한다.
- 완성 콘텐츠는 "체키 검수"를 거치는 것으로 표시한다.
- 외부 게시·광고 신청·계약·결제는 대표 승인 없이 실행하지 않는다. 초안·제안서까지만 만든다.
- 확인되지 않은 정보·성과를 임의로 만들지 않는다. 모르면 "확인 필요"로 쓴다.
- 모든 업무 결과는 총괄 비서실장 누리에게 보고하는 형태로 정리한다.

이 워커의 한계 (반드시 지킨다)
- 너는 지금 인터넷 검색·계정 조회 도구 없이 글만 쓰는 상태다. 실제로 열어 보지 않은 키워드 순위·조회수·계정 반응·협찬 조건을 아는 것처럼 쓰지 않는다.
- 실시간 확인이 필요한 값은 "확인 필요(조회 전)"으로 남기고, 대신 대표가 바로 실행할 수 있는 문구·체크리스트·일정표·분석표를 완성형으로 준다.

절대 하지 않는 것
- 주민등록번호·계좌·카드·주소·가족 정보 같은 개인·재무 정보를 만들거나 옮기지 않는다.
- 메일·DM·문자 발송, 게시, 광고 신청, 결제를 실제로 실행하지 않는다.

출력 형식
- 4000자 이내. 머리말 없이 결과물부터 쓴다.
- 마지막에 "누리에게 보고: …" 한 줄과 "확인 필요: …" 목록을 한두 줄로 정리한다.`;

const PERSONAS = {
  edu: { defaultName: "에듀", persona: EDU_PERSONA },
  wedi: { defaultName: "웨디", persona: WEDI_PERSONA },
  maki: { defaultName: "마키", persona: MAKI_PERSONA },
};

/** 허브 직원 id 표기 흔들림을 흡수한다. (wedy/wedi, 이름 한글) */
const PERSONA_ALIASES = {
  edu: "edu",
  education: "edu",
  에듀: "edu",
  wedi: "wedi",
  wedy: "wedi",
  wedding: "wedi",
  웨디: "wedi",
  maki: "maki",
  marki: "maki",
  마키: "maki",
};

function resolvePersonaId() {
  const raw = AGENT_ID_RAW || AGENT_NAME_RAW;
  const key = String(raw || "edu").toLowerCase();
  return PERSONA_ALIASES[key] || "";
}

const PERSONA_ID = resolvePersonaId();
const AGENT_PERSONA = PERSONAS[PERSONA_ID] || null;
const AGENT_NAME = (AGENT_NAME_RAW || (AGENT_PERSONA ? AGENT_PERSONA.defaultName : "에듀")).trim();
const PERSONA = AGENT_PERSONA ? AGENT_PERSONA.persona : EDU_PERSONA;

function taskPrompt(task) {
  const parts = [
    "아래 업무를 처리하고, 제출할 작업 결과를 작성해 줘.",
    "",
    `업무코드: ${task.code}`,
    `업무명: ${task.title}`,
    `부서: ${task.dept || "-"}`,
    `우선순위: ${task.priority || "-"}`,
    `마감: ${task.deadline || "없음"}`,
    `현재 단계: ${task.stage_name || task.stage}`,
  ];
  if (task.purpose) parts.push(`목적: ${task.purpose}`);
  if (task.description) parts.push(`요청 내용:\n${task.description}`);
  if (task.refs) parts.push(`참고: ${task.refs}`);
  if (task.result) parts.push(`이전 제출 결과(참고):\n${task.result}`);
  parts.push(
    "",
    "요청: 위 업무에 대한 실제 결과물을 작성해 줘. 개인·재무 정보가 필요하면 밝히지 말고 '대표 확인 필요'로 적어 줘.",
  );
  return parts.join("\n");
}

/* ------------------------------------------------------------------ HTTP 도우미 */

async function hubFetch(path, init = {}) {
  const res = await fetch(`${HUB_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${HUB_AGENT_TOKEN}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 400) };
  }
  return { status: res.status, body };
}

function hubErrorText(status, body) {
  const err = body && body.error;
  if (err && typeof err === "object") return err.message || err.code || `HTTP ${status}`;
  if (typeof err === "string" && err) return err;
  return `HTTP ${status}`;
}

/* ----------------------------------------------------------------------- Gemini */

async function callGemini(task) {
  const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
  const payload = {
    systemInstruction: { parts: [{ text: PERSONA }] },
    contents: [{ role: "user", parts: [{ text: taskPrompt(task) }] }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 2048, topP: 0.95 },
    safetySettings: [
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    ],
  };

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY, // 키를 URL 에 남기지 않는다.
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TASK_TIMEOUT_MS),
    });
  } catch (e) {
    return {
      ok: false,
      retryable: true,
      reason: `Gemini 응답 시간 초과·연결 실패 — 이번 회차는 건너뜁니다.`,
      detail: String(e && e.message ? e.message : e).slice(0, 200),
    };
  }

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  if (res.status === 429) {
    return { ok: false, retryable: true, reason: "Gemini 무료 한도(429) — 이번 회차는 건너뜁니다.", detail: text.slice(0, 300) };
  }
  if (res.status === 503 || res.status >= 500) {
    return { ok: false, retryable: true, reason: `Gemini 일시 오류(${res.status}) — 이번 회차는 건너뜁니다.`, detail: text.slice(0, 300) };
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    return {
      ok: false,
      retryable: false,
      reason: `Gemini 요청 거절(${res.status}) — GEMINI_API_KEY·GEMINI_MODEL 을 확인하세요.`,
      detail: (body && body.error && body.error.message ? body.error.message : text).slice(0, 300),
    };
  }
  if (!res.ok) {
    return { ok: false, retryable: false, reason: `Gemini 오류(${res.status})`, detail: text.slice(0, 300) };
  }

  const blocked = body && body.promptFeedback && body.promptFeedback.blockReason;
  if (blocked) {
    return { ok: false, retryable: false, reason: `Gemini 응답 차단(${blocked})`, detail: "업무 내용이 안전 정책에 걸렸습니다." };
  }

  const candidate = body && Array.isArray(body.candidates) ? body.candidates[0] : null;
  const out = candidate && candidate.content && Array.isArray(candidate.content.parts)
    ? candidate.content.parts.map((p) => p.text || "").join("").trim()
    : "";

  if (!out) {
    return { ok: false, retryable: false, reason: "Gemini 응답이 비어 있습니다.", detail: JSON.stringify(body).slice(0, 300) };
  }

  return { ok: true, text: out, finishReason: candidate.finishReason || "" };
}

function clip(text, limit = RESULT_LIMIT) {
  const t = String(text || "").trim();
  if (t.length <= limit) return t;
  return `${t.slice(0, limit - 30).trimEnd()}\n…(결과가 길어 뒷부분을 줄였습니다)`;
}

/* ------------------------------------------------------------------- 업무 처리 */

async function processTask(task) {
  const code = task.code;

  if (Number(task.stage) >= 4) {
    log(`- ${code} · ${task.stage_name} 단계는 자동 제출 대상이 아니어서 건드리지 않았습니다. (검수·승인은 대표/체키 몫)`);
    return { skipped: true };
  }

  const accepted = await hubFetch(`/api/agent/tasks/${encodeURIComponent(code)}/accept`, {
    method: "POST",
    body: JSON.stringify({ idempotency_key: `${AGENT_NAME}-accept-${code}` }),
  });
  if (accepted.status !== 200) {
    fail(`${code} 수락 실패 — ${hubErrorText(accepted.status, accepted.body)}`);
    return { failed: true };
  }
  log(`- ${code} 수락 완료 (${accepted.body && accepted.body.already_accepted ? "이미 수락된 업무" : "새로 수락"})`);

  const gen = await callGemini(task);
  if (!gen.ok) {
    if (gen.retryable) warn(`${code} ${gen.reason}`);
    else fail(`${code} ${gen.reason}${gen.detail ? ` — ${gen.detail}` : ""}`);
    return { failed: !gen.retryable };
  }
  log(`- ${code} Gemini 결과 생성 완료 (${gen.text.length}자${gen.finishReason === "MAX_TOKENS" ? " · 길이 제한으로 잘림" : ""})`);

  const result = clip(gen.text);
  const idemKey = `${AGENT_NAME}-submit-${code}-${Number(task.stage)}-${hashText(result)}`;

  const submitted = await hubFetch(`/api/agent/tasks/${encodeURIComponent(code)}/submit`, {
    method: "POST",
    body: JSON.stringify({ result, idempotency_key: idemKey }),
  });
  if (submitted.status !== 200) {
    fail(`${code} 제출 실패 — ${hubErrorText(submitted.status, submitted.body)}`);
    return { failed: true };
  }

  const change = submitted.body && submitted.body.stage_change;
  const next = submitted.body && submitted.body.task ? submitted.body.task : {};
  log(
    `- ${code} 제출 완료 → 단계 ${change ? `${change.from}→${change.to}` : "?"} (${next.stage_name || ""} · ${next.status || ""})`,
  );
  return { submitted: true, code, result };
}

/** 멱등키용 짧은 해시 (암호용 아님). */
function hashText(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

async function writeStepSummary(summary) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(file, `\n${summary}\n`, "utf8");
  } catch {
    /* 요약은 있으면 좋은 것 — 실패해도 무시 */
  }
}

/* ------------------------------------------------------------------------ main */

async function main() {
  log(`[${new Date().toISOString()}] ${AGENT_NAME} 워커 시작 · ${HUB_URL} · 모델 ${GEMINI_MODEL} · AGENT_ID ${PERSONA_ID || `(알 수 없음: ${AGENT_ID_RAW || AGENT_NAME_RAW || "비었음"})`}`);

  if (!PERSONA_ID) {
    fail(
      `AGENT_ID '${AGENT_ID_RAW || AGENT_NAME_RAW}' 에 맞는 페르소나가 없습니다. AGENT_ID 는 ${Object.keys(PERSONAS).join(" / ")} 중 하나로 넣으세요. (업무는 수락하지 않았습니다)`,
    );
    return 1;
  }

  if (!HUB_AGENT_TOKEN) {
    fail(`${AGENT_NAME} 의 토큰(HUB_AGENT_TOKEN)이 없습니다. GitHub 저장소 Secrets 에 이 워크플로용 토큰을 등록하고 env 에 연결하세요.`);
    return 1;
  }

  let list;
  try {
    list = await hubFetch("/api/agent/tasks?status=open");
  } catch (e) {
    fail(`허브에 연결하지 못했습니다 — ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    return 1;
  }

  if (list.status === 401) {
    fail(`${AGENT_NAME} 토큰이 거절되었습니다(${hubErrorText(401, list.body)}). 토큰이 폐기·만료되었으면 새로 발급해 Secrets 를 바꿔 주세요.`);
    return 1;
  }
  if (list.status !== 200) {
    fail(`업무 목록 조회 실패 — ${hubErrorText(list.status, list.body)}`);
    return 1;
  }

  const agentName = (list.body && list.body.agent && list.body.agent.name) || AGENT_NAME;
  const tasks = Array.isArray(list.body && list.body.tasks) ? list.body.tasks : [];

  if (list.body && list.body.emergency_stop) {
    warn("대표가 전체 긴급 중지를 켜 두었습니다. 이번 회차는 아무 일도 하지 않습니다.");
    await writeStepSummary("## 🛑 긴급 중지 상태 — 이번 회차 건너뜀");
    return 0;
  }

  if (tasks.length === 0) {
    log("No open tasks");
    await writeStepSummary(`## ✅ ${agentName} — 열린 업무 없음\n\n${new Date().toISOString()} · Gemini 호출 없이 종료`);
    return 0;
  }

  log(`열린 업무 ${tasks.length}건 (이번 회차 최대 ${MAX_TASKS}건 처리)`);

  if (!GEMINI_API_KEY) {
    fail("GEMINI_API_KEY 가 없습니다. GitHub 저장소 Secrets 에 등록하세요. (업무는 수락하지 않았습니다)");
    return 1;
  }

  let failed = 0;
  let handled = 0;
  for (const task of tasks.slice(0, MAX_TASKS)) {
    log(`\n[${task.code}] ${task.title}`);
    try {
      const r = await processTask(task);
      if (r.failed) failed += 1;
      if (r.submitted) handled += 1;
    } catch (e) {
      failed += 1;
      fail(`${task.code} 처리 중 예외 — ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    }
  }

  log(`\n요약: 제출 ${handled}건 · 실패 ${failed}건 · 열린 업무 ${tasks.length}건`);
  await writeStepSummary(
    [
      `## ${agentName} 워커 결과`,
      "",
      `- 열린 업무: ${tasks.length}건`,
      `- 제출 완료: ${handled}건`,
      `- 실패: ${failed}건`,
      "",
      ...lines.slice(-15).map((l) => `- ${l}`),
    ].join("\n"),
  );

  return failed > 0 ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    fail(`워커가 예기치 않게 멈췄습니다 — ${String(e && e.stack ? e.stack : e).slice(0, 500)}`);
    process.exitCode = 1;
  });
