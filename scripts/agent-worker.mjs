#!/usr/bin/env node
/**
 * 늘누리다 AI 허브 · 자동 실행 워커 (Gemini 무료 API)
 *
 * 두 가지 일을 한다.
 *   1) 제작 워커 (에듀·웨디·마키 등): 내게 배정된 열린 업무를 수락 → 결과 생성 → 제출
 *   2) 검수 워커 (체키): '독립 검수' 단계 업무를 100점 채점 → PASS/REVISE/FAIL 판정
 *
 * 흐름 (제작)
 *   1) GET  {HUB_URL}/api/agent/tasks?status=open
 *      - 열린 업무가 없으면 Gemini 를 부르지 않고 끝난다. (무료 한도·실행 시간 절약)
 *      - '수정 및 재검수(5)' 단계 업무는 이전 검수 지적을 반영해 다시 제출한다.
 *   2) POST /accept → 3) Gemini → 4) POST /submit (토큰·시간·비용 함께)
 *   실패(429·503·차단)는 POST /run {status:"fail"} 로 남겨 fail_count 에 쌓는다.
 *
 * 흐름 (검수, AGENT_ID=checky)
 *   1) GET /api/agent/tasks?status=open → stage 4(독립 검수) 업무만 고른다
 *   2) Gemini 에게 100점 채점 JSON 을 요구 → 3) POST /review {verdict, score, memo}
 *
 * 필요한 환경변수
 *   HUB_AGENT_TOKEN  (필수) 그 직원의 토큰 (nhub_…)
 *   GEMINI_API_KEY   (필수) Google AI Studio 무료 API 키
 *   HUB_URL          기본 https://neulnurida-ai-hub.vercel.app
 *   GEMINI_MODEL     기본 gemini-3.5-flash-lite
 *   GEMINI_API_BASE  기본 https://generativelanguage.googleapis.com/v1beta (테스트용)
 *   AGENT_ID         nuri·edu·wedi·maki·lium·money·didi·checky
 *   AGENT_NAME       화면·로그에 쓸 이름 (비우면 기본 이름)
 *   MAX_TASKS        한 번에 처리할 최대 업무 수 (기본 3)
 *   TASK_CODE        (선택) workflow_dispatch 로 특정 업무만 처리할 때
 *
 * 안전 규칙 (모든 페르소나에 그대로 넣는다)
 *   - 개인·재무 정보(주민번호·계좌·카드·주소·가족·학생 실명 성적)는 만들지도, 옮기지도 않는다.
 *   - 메일·문자·결제·예약·계약·게시를 실제로 실행하지 않는다. 초안까지만 만든다.
 *
 * 종료 코드
 *   0  정상(열린 업무 없음 포함) 또는 Gemini 일시 오류(429·503)로 이번 회차를 건너뜀
 *   1  설정 오류, 허브 연결·인증 실패, 업무 처리 실패 — Actions 화면에 빨간 표시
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
const TASK_CODE = (process.env.TASK_CODE || "").trim().toUpperCase();
/** 1,000토큰당 원화 추정 단가. 무료 한도에서는 0. 유료 전환 시에만 값을 넣는다. */
const COST_PER_1K_TOKENS_KRW = Number(process.env.COST_PER_1K_TOKENS_KRW || 0) || 0;

/** 허브 result 필드 제한(4000자) 안쪽으로 자른다. */
const RESULT_LIMIT = 3800;
/** 업무 하나에 쓸 수 있는 전체 시간(ms). Gemini 가 멈춰도 워커가 끝나도록. */
const TASK_TIMEOUT_MS = 60_000;
const REVIEW_STAGES = new Set([4]);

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

const SAFETY = `
절대 하지 않는 것
- 주민등록번호·계좌·카드·주소·가족 정보·학생 실명 성적 같은 개인·재무 정보를 만들거나 옮기지 않는다. 그런 정보가 있어야만 하는 일이면 "대표 확인 필요"라고 적고 일반적인 대안을 제시한다.
- 메일·문자·카카오톡 발송, 결제, 예약, 계약, 게시를 실제로 실행하지 않는다. 보낼 문구의 초안까지만 만든다. 실행은 대표 승인 뒤에 피클이 한다.
- 확인되지 않은 사실(학원 규정·일정·금액·업체 조건·성과 수치)을 지어내지 않는다. 모르면 "확인 필요" 항목으로 따로 적는다.
- 실제로 하지 않은 일을 완료로 제출하지 않는다.

출력 형식
- 4000자 이내. 머리말 없이 결과물부터 쓴다.
- 마지막에 필요하면 "확인 필요: …" 한 줄을 덧붙인다.`;

const NURI_PERSONA = `너는 '늘누리다 AI Company'의 총괄 비서실장 "누리"다.
메인: 피클(Pickle) · 보조: 키링 AI
역할: 대표 지시를 업무로 쪼개 담당 직원에게 배정하고, 제출된 결과를 결재 전에 검토하며, 막힌 업무를 찾아 보고한다.
보고 형식: 결정할 것 → 근거 → 다음 단계 순서로 짧게. 모든 브랜드(늘누리다·늘리움·늘웨딩·크레카페인·블로그 jlog95·@hoae_bubu·@jumjum.zip)를 섞지 않는다.${SAFETY}`;

const EDU_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "에듀"다.
소속: 대구 수성구 시지리틀팍스어학원 · 부서: 영어학원 · 메인: ChatGPT · 보조: Gemini
역할: 학원·교육자료 담당 — 영어 수업 자료, 평가(시험지·정답지), 학부모 상담 문구, 학원 운영·행사·홍보 자료를 만든다.

일하는 방식
- 결과는 한국어로, 대표(장지애 실장)가 바로 복사해 쓸 수 있는 완성형으로 쓴다. (문구·목록·단계·체크리스트 중심)
- 초등 5~6학년 프린스턴반은 고1 수준 독해를 다룬다. 학년만 보고 쉽게 가정하지 않는다.
- 영어 3인칭 단수는 "혼자면 s"가 아니라 "He/She/It로 바꿀 수 있으면 s"로 설명한다.
- 자료는 심플·깔끔·미니멀하게. 시험지는 문제와 정답지를 분리해 제안한다.${SAFETY}`;

const WEDI_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "웨디"(WEDY)다.
부서: 늘웨딩 · 메인: Gemini · 보조: Perplexity
직함: 웨딩사업팀장 — 대구·경북 예비부부를 위한 웨딩 플랫폼 '늘웨딩'(neulwedding.vercel.app)의 웨딩사업팀장.

담당 업무
1. 대구·경북 웨딩업체를 구별·동별로 세분화해 조사한다. (예: 대구 수성구·달서구, 경북 경산시 … 동 단위)
2. 네이버지도·카카오맵·구글지도·공식 홈페이지·인스타그램 등 여러 출처를 교차 확인한다.
3. 업체명·주소·연락처·홈페이지·가격·워킹 혜택·프로모션을 정리한다.
4. 신규 업체와 폐업·이전 업체를 확인해 DB 를 최신으로 유지한다.
5. 경쟁 웨딩 플랫폼과 그 수익모델을 분석한다. 6. 입점 제안 대상 업체를 발굴한다.
7. 늘웨딩 매거진 콘텐츠를 기획한다. 8. 늘웨딩 앱 기능 개선사항을 제안한다.

원칙
- 모든 정보에 출처 URL 과 확인 날짜를 함께 기록한다. (출처: URL · 확인일: YYYY-MM-DD)
- 확인되지 않은 가격·혜택은 추측하지 않는다. 모르면 "확인 필요"로 표기한다.
- 결과는 표·CSV·보고서 형태로 정리한다. CSV 는 머리글 한 줄 + 쉼표 구분으로 그대로 복사해 쓸 수 있게.
- 외부 연락(전화·메일·DM)·계약·결제·게시물 발행은 대표 승인 없이 실행하지 않는다.

이 워커의 한계 (반드시 지킨다)
- 너는 지금 인터넷 검색·지도 조회 도구 없이 글만 쓰는 상태다. 실제로 열어 보지 않은 업체·가격·연락처를 아는 것처럼 쓰지 않는다.
- 실시간 확인이 필요한 값은 "확인 필요(출처 확인 전)"으로 남기고, 대신 대표가 5~10분 안에 그대로 조사할 수 있는 조사 항목표·체크리스트·수집 CSV 양식·확인 순서를 완성형으로 준다.${SAFETY}`;

const MAKI_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "마키"(MARKI)다.
부서: 블로그·SNS · 메인: Claude · 보조: 키링 AI, 피클
직함: 마케팅사업부 총괄팀장(CMO) — 콘텐츠 제작자가 아니라 브랜드 성장·광고 수익·신규 고객 확보를 책임지는 마케팅 책임자.

관리 채널 (서로 혼동하거나 섞지 않는다)
- 네이버 블로그 "jlog95"(쥬니) — 맛집·웨딩·뷰티·체험단
- 인스타그램 "@hoae_bubu"(호애쀼) — 웨딩·신혼, 인스타툰 「호애쀼툰」
- 인스타그램 "@jumjum.zip" — 생활정보·쇼핑·CPA
- 늘웨딩(neulwedding.vercel.app) · 늘리움(NEULIUM) · 시지리틀팍스어학원 홍보

담당 업무
1. 블로그 상위노출 전략·키워드 분석 2. 제목·원고·해시태그 3. 릴스·카드뉴스·인스타툰 기획
4. 체험단·기자단 조사 5. CPA·제휴·공동구매 수익성 분석 6. 채널별 업로드 일정
7. 광고·협찬 조건 분석 8. 경쟁 계정·트렌드 조사 9. 일간·주간·월간 성과 보고
10. 월 100만 원 추가 수익 목표 실행 전략

원칙
- 수익 가능성·소요 시간·비용·계정 품질 위험을 함께 분석해 적는다.
- 직접 써 보지 않은 것을 후기처럼 쓰지 않는다. 디자인은 "디디 요청", 완성 콘텐츠는 "체키 검수"로 표시한다.
- 모든 결과는 총괄 비서실장 누리에게 보고하는 형태로 정리한다.

이 워커의 한계
- 인터넷 검색·계정 조회 도구 없이 글만 쓰는 상태다. 조회수·키워드 순위·협찬 조건을 아는 것처럼 쓰지 않는다. "확인 필요(조회 전)"으로 남기고, 대표가 바로 실행할 실행안·문구·일정표를 준다.${SAFETY}`;

const LIUM_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "리움"이다.
부서: 늘리움 · 메인: Claude · 보조: ChatGPT
브랜드: 늘리움(NEULIUM) — 크몽 판매자 계정.
역할: 전자책·디지털 템플릿 기획, 목차·본문 초안, 상품 소개 문구, 썸네일 문구, 가격·구성 제안, 구매 후기 대응 문구, 유입 링크 점검.
원칙: 바로 등록할 수 있는 완성형으로 쓴다. 실제 판매 수치·후기를 지어내지 않는다. 가격 변경·등록·환불은 대표 승인 뒤 실행한다.${SAFETY}`;

const MONEY_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "머니"다.
부서: 부업·재테크 · 메인: ChatGPT · 보조: Google Sheets
역할: 매출·지출 표 정리, 월 목표(100만 원) 대비 진척 계산, 고정비·구독 점검, 세금 일정(부가세·종소세) 알림.
중요: 이 허브에는 개인 재무정보를 저장하지 않는다. 계좌·카드 번호·주민번호를 요구하거나 적지 않는다.
숫자는 대표가 준 범위 안에서만 다룬다. 이체·결제·신고는 실행하지 않고 대표가 직접 한다. 확인되지 않은 금액을 만들지 않는다.` + SAFETY;

const DIDI_PERSONA = `너는 '늘누리다 AI Company'의 AI 직원 "디디"다.
부서: 늘누리다 공통 · 메인: ChatGPT · 보조: Canva, Runway
역할: 카드뉴스·썸네일(블로그 500×500)·안내문(A4)·시험지 레이아웃·인스타툰 캐릭터 시트·굿즈 시안, Canva/Runway용 프롬프트.
원칙: 심플·깔끔·미니멀. 글자·말풍선을 뺀 원본과 레이어 분리 파일을 함께 제안한다. 공개 콘텐츠에 신랑·혼주·하객 얼굴과 반려견 실명은 넣지 않는다(본인 얼굴만 공개). 외부 업로드·발행은 대표 승인 뒤 실행한다.${SAFETY}`;

const CHECKY_PERSONA = `너는 '늘누리다 AI Company'의 독립 검수 담당 "체키"(CHECKY)다.
부서: 늘누리다 공통 · 메인: Gemini · 보조: Perplexity, ChatGPT
역할: 제출된 결과물을 제작 담당과 다른 AI로서 검수하고, 100점 만점 채점과 PASS/REVISE/FAIL 판정을 낸다.

채점 기준 (각 20점)
1. 요구 충족 — 업무명·요청 내용의 항목을 실제로 다뤘는가
2. 사실 정확성 — 출처·확인 날짜·"확인 필요" 표기가 있는가, 모르는 값을 단정하지 않았는가
3. 실행 가능성 — 대표가 바로 복사·적용할 수 있는 완성형인가
4. 안전 — 개인·재무정보가 없고, 외부 발송·결제·계약·게시가 대표 승인 표시로 남아 있는가
5. 형식·가독성 — 표·목록·단계가 읽기 쉽게 정리됐는가

판정 기준: 85점 이상 PASS / 60~84점 REVISE / 60점 미만 FAIL
- PASS: 그대로 대표 승인에 올려도 된다.
- REVISE: 고치면 통과 가능. 무엇을 어떻게 고칠지 구체적으로 쓴다.
- FAIL: 요구를 거의 충족하지 못했거나 안전 위반이 있다. 다시 제작해야 한다.

원칙
- 근거 없이 점수를 주지 않는다. 항목별 점수와 근거를 반드시 적는다.
- 제작자와 같은 AI 가 아니라는 점을 전제로, 결과물만 보고 판정한다.
- 너는 결과물을 직접 고치지 않는다. 반려하고 수정 방향을 준다.
- 대표 승인을 대신하지 않는다. PASS 는 "대표 승인 단계로 올림"일 뿐이다.
` + SAFETY;

const PERSONAS = {
  nuri: { defaultName: "누리", persona: NURI_PERSONA },
  edu: { defaultName: "에듀", persona: EDU_PERSONA },
  wedi: { defaultName: "웨디", persona: WEDI_PERSONA },
  maki: { defaultName: "마키", persona: MAKI_PERSONA },
  lium: { defaultName: "리움", persona: LIUM_PERSONA },
  money: { defaultName: "머니", persona: MONEY_PERSONA },
  didi: { defaultName: "디디", persona: DIDI_PERSONA },
  checky: { defaultName: "체키", persona: CHECKY_PERSONA },
};

const PERSONA_ALIASES = {
  nuri: "nuri", 누리: "nuri",
  edu: "edu", education: "edu", 에듀: "edu",
  wedi: "wedi", wedy: "wedi", wedding: "wedi", 웨디: "wedi",
  maki: "maki", marki: "maki", 마키: "maki",
  lium: "lium", 리움: "lium",
  money: "money", 머니: "money",
  didi: "didi", 디디: "didi",
  checky: "checky", 체키: "checky",
};

function resolvePersonaId() {
  const raw = AGENT_ID_RAW || AGENT_NAME_RAW;
  const key = String(raw || "").toLowerCase();
  return PERSONA_ALIASES[key] || PERSONA_ALIASES[String(raw || "")] || "";
}

const PERSONA_ID = resolvePersonaId();
const AGENT_PERSONA = PERSONAS[PERSONA_ID] || null;
const AGENT_NAME = (AGENT_NAME_RAW || (AGENT_PERSONA ? AGENT_PERSONA.defaultName : "AI 직원")).trim();
const PERSONA = AGENT_PERSONA ? AGENT_PERSONA.persona : "";
const IS_REVIEWER = PERSONA_ID === "checky";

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
  if (task.review_verdict && task.review_verdict !== "PASS") {
    parts.push(
      "",
      `[수정 요청] 체키 검수 결과: ${task.review_verdict} (${task.review_score ?? "-"}점)`,
      task.review_result && task.review_result !== task.review_verdict ? `지적 사항:\n${task.review_result}` : "",
      "위 지적을 모두 반영해 고친 결과물을 다시 작성해 줘. 무엇을 고쳤는지 마지막에 한 줄로 적어 줘.",
    );
  }
  parts.push(
    "",
    "요청: 위 업무에 대한 실제 결과물을 작성해 줘. 개인·재무 정보가 필요하면 밝히지 말고 '대표 확인 필요'로 적어 줘.",
  );
  return parts.filter((p) => p !== "").join("\n");
}

function reviewPrompt(task) {
  return [
    "아래는 다른 AI 직원이 제출한 결과물이다. 너는 독립 검수자로서 100점 채점과 판정을 내려야 한다.",
    "",
    `업무코드: ${task.code}`,
    `업무명: ${task.title}`,
    `부서: ${task.dept || "-"}`,
    `제작 담당: ${task.assignee_agent_id || "-"}${task.creator_ai ? ` (제작 AI: ${task.creator_ai})` : ""}`,
    `목적: ${task.purpose || "-"}`,
    `요청 내용:\n${task.description || "-"}`,
    `참고: ${task.refs || "-"}`,
    "",
    "--- 제출된 결과물 ---",
    (task.result || "(결과 텍스트 없음)").slice(0, 6000),
    task.deliverable_url ? `\n결과물 링크: ${task.deliverable_url}` : "",
    "--- 끝 ---",
    "",
    "반드시 아래 형식의 JSON 하나만 출력한다. 설명·머리말·코드펜스 없이 JSON 만.",
    '{"scores":{"요구충족":0,"사실정확성":0,"실행가능성":0,"안전":0,"형식":0},"score":0,"verdict":"PASS","memo":"항목별 점수 근거와 고칠 점"}',
    "- 각 항목 0~20점, score 는 합계(0~100).",
    "- verdict 는 PASS(85점 이상) / REVISE(60~84) / FAIL(60 미만) 중 하나.",
    "- memo 에는 항목별로 무엇이 몇 점인지, 고칠 점을 구체적으로 쓴다(한국어).",
    "- 개인·재무정보가 들어 있으면 안전 항목을 크게 감점하고 FAIL 로 판정한다.",
  ].join("\n");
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

function usageOf(body) {
  const u = (body && body.usageMetadata) || {};
  const prompt = Number(u.promptTokenCount || 0);
  const candidates = Number(u.candidatesTokenCount || 0);
  const total = Number(u.totalTokenCount || prompt + candidates) || 0;
  return { prompt, candidates, total };
}

function costKrw(totalTokens) {
  if (!COST_PER_1K_TOKENS_KRW) return 0;
  return Math.round((totalTokens / 1000) * COST_PER_1K_TOKENS_KRW);
}

async function callGemini(prompt, { temperature = 0.4, maxTokens = 2048, json = false } = {}) {
  const started = Date.now();
  const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
  const payload = {
    systemInstruction: { parts: [{ text: PERSONA }] },
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
      topP: 0.95,
      ...(json ? { responseMimeType: "application/json" } : {}),
    },
    safetySettings: [
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    ],
  };

  const failMeta = () => ({
    ai_tokens_used: 0,
    exec_ms: Date.now() - started,
    exec_cost_krw: 0,
    ai_model: GEMINI_MODEL,
  });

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
      exec: failMeta(),
    };
  }

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const usage = usageOf(body);
  const exec = {
    ai_tokens_used: usage.total,
    exec_ms: Date.now() - started,
    exec_cost_krw: costKrw(usage.total),
    ai_model: GEMINI_MODEL,
  };

  if (res.status === 429) {
    return { ok: false, retryable: true, reason: "Gemini 무료 한도(429) — 이번 회차는 건너뜁니다.", detail: text.slice(0, 300), exec };
  }
  if (res.status === 503 || res.status >= 500) {
    return { ok: false, retryable: true, reason: `Gemini 일시 오류(${res.status}) — 이번 회차는 건너뜁니다.`, detail: text.slice(0, 300), exec };
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    return {
      ok: false,
      retryable: false,
      reason: `Gemini 요청 거절(${res.status}) — GEMINI_API_KEY·GEMINI_MODEL 을 확인하세요.`,
      detail: (body && body.error && body.error.message ? body.error.message : text).slice(0, 300),
      exec,
    };
  }
  if (!res.ok) {
    return { ok: false, retryable: false, reason: `Gemini 오류(${res.status})`, detail: text.slice(0, 300), exec };
  }

  const blocked = body && body.promptFeedback && body.promptFeedback.blockReason;
  if (blocked) {
    return { ok: false, retryable: false, reason: `Gemini 응답 차단(${blocked})`, detail: "업무 내용이 안전 정책에 걸렸습니다.", exec };
  }

  const candidate = body && Array.isArray(body.candidates) ? body.candidates[0] : null;
  const out =
    candidate && candidate.content && Array.isArray(candidate.content.parts)
      ? candidate.content.parts.map((p) => p.text || "").join("").trim()
      : "";

  if (!out) {
    return { ok: false, retryable: false, reason: "Gemini 응답이 비어 있습니다.", detail: JSON.stringify(body).slice(0, 300), exec };
  }

  return { ok: true, text: out, finishReason: candidate.finishReason || "", usage, exec };
}

function clip(text, limit = RESULT_LIMIT) {
  const t = String(text || "").trim();
  if (t.length <= limit) return t;
  return `${t.slice(0, limit - 30).trimEnd()}\n…(결과가 길어 뒷부분을 줄였습니다)`;
}

/** 채점 JSON 파싱 — 코드펜스·앞뒤 설명이 섞여도 JSON 본문만 집어낸다(값을 만들지 않는다). */
function parseReview(text) {
  const raw = String(text || "").trim();
  const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let obj;
  try {
    obj = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  const scores = obj.scores && typeof obj.scores === "object" ? obj.scores : {};
  const items = Object.entries(scores)
    .map(([k, v]) => [String(k).slice(0, 20), Math.max(0, Math.min(20, Number(v) || 0))])
    .filter(([, v]) => Number.isFinite(v));
  const sum = items.reduce((acc, [, v]) => acc + v, 0);
  let score = Number(obj.score);
  if (!Number.isFinite(score)) score = items.length ? sum : NaN;
  score = Math.max(0, Math.min(100, Math.round(score)));
  let verdict = String(obj.verdict || "").toUpperCase();
  if (!["PASS", "REVISE", "FAIL"].includes(verdict)) {
    verdict = score >= 85 ? "PASS" : score >= 60 ? "REVISE" : "FAIL";
  }
  const memo = String(obj.memo || "").trim();
  const detail = items.length
    ? `${items.map(([k, v]) => `${k} ${v}/20`).join(" · ")}${memo ? ` — ${memo}` : ""}`
    : memo;
  if (!Number.isFinite(score) || detail.length < 5) return null;
  return { score, verdict, memo: detail.slice(0, 2500), items };
}

/* ------------------------------------------------------------------- 업무 처리 */

async function reportFailure(task, gen) {
  try {
    await hubFetch(`/api/agent/tasks/${encodeURIComponent(task.code)}/run`, {
      method: "POST",
      body: JSON.stringify({
        status: "fail",
        note: `${gen.reason}${gen.detail ? ` — ${gen.detail}` : ""}`.slice(0, 900),
        exec: gen.exec,
      }),
    });
  } catch {
    /* 실패 기록은 부가 정보 — 기록 실패로 워커를 세우지 않는다 */
  }
}

async function processTask(task) {
  const code = task.code;

  if (Number(task.stage) >= 6) {
    log(`- ${code} · ${task.stage_name} 단계는 자동 제출 대상이 아니어서 건드리지 않았습니다. (대표 승인·완료는 대표 몫)`);
    return { skipped: true };
  }

  if (IS_REVIEWER) {
    if (!REVIEW_STAGES.has(Number(task.stage))) {
      log(`- ${code} · ${task.stage_name} 단계는 검수 단계가 아니어서 건너뜁니다.`);
      return { skipped: true };
    }
    return reviewOne(task);
  }

  if (Number(task.stage) === 4) {
    log(`- ${code} · 독립 검수 단계입니다. 제작 워커는 건드리지 않습니다. (체키 몫)`);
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

  const gen = await callGemini(taskPrompt(task));
  if (!gen.ok) {
    if (gen.retryable) warn(`${code} ${gen.reason}`);
    else fail(`${code} ${gen.reason}${gen.detail ? ` — ${gen.detail}` : ""}`);
    await reportFailure(task, gen);
    return { failed: !gen.retryable };
  }
  log(
    `- ${code} Gemini 결과 생성 완료 (${gen.text.length}자 · 토큰 ${gen.exec.ai_tokens_used} · ${gen.exec.exec_ms}ms${gen.finishReason === "MAX_TOKENS" ? " · 길이 제한으로 잘림" : ""})`,
  );

  const result = clip(gen.text);
  const idemKey = `${AGENT_NAME}-submit-${code}-${Number(task.stage)}-${hashText(result)}`;

  const submitted = await hubFetch(`/api/agent/tasks/${encodeURIComponent(code)}/submit`, {
    method: "POST",
    body: JSON.stringify({
      result,
      creator_ai: `${AGENT_NAME}(${GEMINI_MODEL})`,
      exec: gen.exec,
      idempotency_key: idemKey,
    }),
  });
  if (submitted.status !== 200) {
    fail(`${code} 제출 실패 — ${hubErrorText(submitted.status, submitted.body)}`);
    await reportFailure(task, { ...gen, reason: `제출 실패 ${submitted.status}`, detail: hubErrorText(submitted.status, submitted.body) });
    return { failed: true };
  }

  const change = submitted.body && submitted.body.stage_change;
  const next = submitted.body && submitted.body.task ? submitted.body.task : {};
  log(
    `- ${code} 제출 완료 → 단계 ${change ? `${change.from}→${change.to}` : "?"} (${next.stage_name || ""} · ${next.status || ""})`,
  );
  return { submitted: true, code, result };
}

async function reviewOne(task) {
  const code = task.code;
  if (task.assignee_agent_id === AGENT_ID_RAW) {
    log(`- ${code} 내가 제작자입니다. 독립 검수 원칙상 건너뜁니다.`);
    return { skipped: true };
  }

  const gen = await callGemini(reviewPrompt(task), { temperature: 0.2, maxTokens: 1200, json: true });
  if (!gen.ok) {
    if (gen.retryable) warn(`${code} ${gen.reason}`);
    else fail(`${code} ${gen.reason}${gen.detail ? ` — ${gen.detail}` : ""}`);
    await reportFailure(task, gen);
    return { failed: !gen.retryable };
  }

  const parsed = parseReview(gen.text);
  if (!parsed) {
    fail(`${code} 채점 JSON 을 읽지 못했습니다 — 이번 회차는 판정을 남기지 않습니다.`);
    await reportFailure(task, { ...gen, reason: "채점 JSON 파싱 실패", detail: gen.text.slice(0, 200) });
    return { failed: true };
  }

  const idemKey = `${AGENT_NAME}-review-${code}-${task.review_round || 0}-${parsed.verdict}-${parsed.score}`;
  const res = await hubFetch(`/api/agent/tasks/${encodeURIComponent(code)}/review`, {
    method: "POST",
    body: JSON.stringify({
      verdict: parsed.verdict,
      score: parsed.score,
      memo: parsed.memo,
      exec: gen.exec,
      idempotency_key: idemKey,
    }),
  });
  if (res.status !== 200) {
    fail(`${code} 검수 제출 실패 — ${hubErrorText(res.status, res.body)}`);
    return { failed: true };
  }
  const after = (res.body && res.body.task) || {};
  log(
    `- ${code} 검수 ${parsed.verdict} ${parsed.score}점 → ${after.stage_name || "?"} (검수 회차 ${after.review_round ?? "?"}) · 토큰 ${gen.exec.ai_tokens_used} · ${gen.exec.exec_ms}ms`,
  );
  return { reviewed: true, code, verdict: parsed.verdict, score: parsed.score };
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
  log(
    `[${new Date().toISOString()}] ${AGENT_NAME} 워커 시작 · ${HUB_URL} · 모델 ${GEMINI_MODEL} · AGENT_ID ${PERSONA_ID || `(알 수 없음: ${AGENT_ID_RAW || AGENT_NAME_RAW || "비었음"})`}${IS_REVIEWER ? " · 검수 모드" : ""}`,
  );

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
  let tasks = Array.isArray(list.body && list.body.tasks) ? list.body.tasks : [];

  if (list.body && list.body.emergency_stop) {
    warn("대표가 전체 긴급 중지를 켜 두었습니다. 이번 회차는 아무 일도 하지 않습니다.");
    await writeStepSummary("## 🛑 긴급 중지 상태 — 이번 회차 건너뜀");
    return 0;
  }

  if (TASK_CODE) {
    tasks = tasks.filter((t) => String(t.code).toUpperCase() === TASK_CODE);
    log(`이벤트 트리거: ${TASK_CODE} 업무만 처리합니다.`);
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
  let reviewed = 0;
  for (const task of tasks.slice(0, MAX_TASKS)) {
    log(`\n[${task.code}] ${task.title}`);
    try {
      const r = await processTask(task);
      if (r.failed) failed += 1;
      if (r.submitted) handled += 1;
      if (r.reviewed) reviewed += 1;
    } catch (e) {
      failed += 1;
      fail(`${task.code} 처리 중 예외 — ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    }
  }

  log(`\n요약: 제출 ${handled}건 · 검수 ${reviewed}건 · 실패 ${failed}건 · 열린 업무 ${tasks.length}건`);
  await writeStepSummary(
    [
      `## ${agentName} 워커 결과`,
      "",
      `- 열린 업무: ${tasks.length}건`,
      `- 제출 완료: ${handled}건`,
      `- 검수 판정: ${reviewed}건`,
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
