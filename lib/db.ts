import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { DEPARTMENTS, deptRoomKey } from "./stages";

/**
 * Postgres 연결과 스키마 자동 초기화.
 *
 * - DATABASE_URL 또는 POSTGRES_URL 로 Supabase / Neon 어디든 연결한다.
 *   (Vercel Postgres 통합이 넣어 주는 POSTGRES_URL, Neon 통합의 DATABASE_URL,
 *    Supabase 대시보드의 Connection string 모두 그대로 붙여 넣으면 된다.)
 * - 첫 요청에서 CREATE TABLE IF NOT EXISTS 로 테이블을 만들고 기본 직원·방을 심는다.
 *   관리자가 SQL 을 직접 실행할 필요가 없다.
 * - 배포된 여러 인스턴스가 동시에 첫 요청을 받아도 안전하도록
 *   트랜잭션 advisory lock 으로 초기화를 한 번만 수행한다.
 */

const CONNECTION_STRING =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.POSTGRES_URL_NON_POOLING ||
  "";

type PoolGlobal = typeof globalThis & {
  __nhubPool?: Pool;
  __nhubInit?: Promise<void>;
  __nhubInitFailed?: boolean;
};

const g = globalThis as PoolGlobal;

export function dbConfigured(): boolean {
  return CONNECTION_STRING.length > 0;
}

function isLocalHost(conn: string): boolean {
  return /(^|@|\/\/)(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(conn);
}

function sslConfig(): false | { rejectUnauthorized: boolean } {
  const mode = (process.env.PGSSLMODE || "").toLowerCase();
  if (mode === "disable" || mode === "allow" || mode === "prefer") return false;
  if (isLocalHost(CONNECTION_STRING)) return false;
  // Supabase / Neon 은 SSL 필수. 매니지드 DB 는 자체 CA 를 쓰므로 검증만 완화한다.
  return { rejectUnauthorized: false };
}

export function pool(): Pool {
  if (!g.__nhubPool) {
    g.__nhubPool = new Pool({
      connectionString: CONNECTION_STRING,
      max: Number(process.env.PGPOOL_MAX || 5),
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 12_000,
      ssl: sslConfig(),
      application_name: "neulnurida-ai-hub",
    });
    g.__nhubPool.on("error", (err: Error) => {
      console.error("[nhub] idle client error:", err.message);
    });
  }
  return g.__nhubPool;
}

export type Row = QueryResultRow & Record<string, unknown>;

/** Date 를 ISO 문자열로 바꿔 JSON 응답이 어디서나 같은 모양이 되게 한다. */
function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}

export async function q<T extends Row = Row>(text: string, params: unknown[] = []): Promise<T[]> {
  const res = await pool().query(text, params as never[]);
  return res.rows.map((r) => normalizeRow(r) as T);
}

export async function one<T extends Row = Row>(text: string, params: unknown[] = []): Promise<T | null> {
  const rows = await q<T>(text, params);
  return rows.length ? rows[0] : null;
}

export async function exec(text: string, params: unknown[] = []): Promise<number> {
  const res = await pool().query(text, params as never[]);
  return res.rowCount ?? 0;
}

export async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* rollback 실패는 원래 오류를 가리지 않는다 */
    }
    throw err;
  } finally {
    client.release();
  }
}

/* ------------------------------------------------------------------ 스키마 */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hub_settings (
  key         text PRIMARY KEY,
  value       text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hub_agents (
  id                    text PRIMARY KEY,
  name                  text NOT NULL,
  role                  text NOT NULL DEFAULT '',
  dept                  text NOT NULL DEFAULT '',
  emoji                 text NOT NULL DEFAULT '🤖',
  note                  text NOT NULL DEFAULT '',
  is_paused             boolean NOT NULL DEFAULT false,
  token_hash            text,
  token_prefix          text,
  token_expires_at      timestamptz,
  token_revoked         boolean NOT NULL DEFAULT false,
  max_runs_per_hour     integer NOT NULL DEFAULT 30,
  max_messages_per_hour integer NOT NULL DEFAULT 20,
  last_seen_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS hub_agents_token_hash_key
  ON hub_agents (token_hash) WHERE token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS hub_agent_tokens (
  id            bigserial PRIMARY KEY,
  agent_id      text NOT NULL REFERENCES hub_agents(id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  token_prefix  text NOT NULL,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_agent_tokens_agent_idx ON hub_agent_tokens (agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hub_tasks (
  id                    bigserial PRIMARY KEY,
  code                  text NOT NULL UNIQUE,
  title                 text NOT NULL,
  dept                  text NOT NULL DEFAULT '늘누리다 공통',
  assignee_agent_id     text REFERENCES hub_agents(id) ON DELETE SET NULL,
  reviewer_agent_id     text REFERENCES hub_agents(id) ON DELETE SET NULL,
  next_owner_agent_id   text REFERENCES hub_agents(id) ON DELETE SET NULL,
  stage                 integer NOT NULL DEFAULT 3,
  status                text NOT NULL DEFAULT '진행중',
  priority              text NOT NULL DEFAULT '보통',
  deadline              date,
  progress              integer NOT NULL DEFAULT 0,
  purpose               text NOT NULL DEFAULT '',
  description           text NOT NULL DEFAULT '',
  deliverable_url       text NOT NULL DEFAULT '',
  refs                  text NOT NULL DEFAULT '',
  requires_approval     boolean NOT NULL DEFAULT false,
  approval_status       text NOT NULL DEFAULT 'none',
  result                text NOT NULL DEFAULT '',
  review_result         text NOT NULL DEFAULT '',
  review_round          integer NOT NULL DEFAULT 0,
  is_example            boolean NOT NULL DEFAULT false,
  accepted_at           timestamptz,
  submitted_at          timestamptz,
  completed_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_tasks_assignee_idx ON hub_tasks (assignee_agent_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS hub_tasks_stage_idx ON hub_tasks (stage);
CREATE INDEX IF NOT EXISTS hub_tasks_updated_idx ON hub_tasks (updated_at DESC);
CREATE INDEX IF NOT EXISTS hub_tasks_dept_idx ON hub_tasks (dept);

CREATE TABLE IF NOT EXISTS hub_task_events (
  id          bigserial PRIMARY KEY,
  task_id     bigint REFERENCES hub_tasks(id) ON DELETE CASCADE,
  task_code   text NOT NULL DEFAULT '',
  actor       text NOT NULL DEFAULT 'agent',
  agent_id    text,
  kind        text NOT NULL DEFAULT 'log',
  body        text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_task_events_task_idx ON hub_task_events (task_id, id DESC);

CREATE TABLE IF NOT EXISTS hub_rooms (
  id          bigserial PRIMARY KEY,
  key         text NOT NULL UNIQUE,
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'department',
  dept        text NOT NULL DEFAULT '',
  task_id     bigint REFERENCES hub_tasks(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_rooms_kind_idx ON hub_rooms (kind);

CREATE TABLE IF NOT EXISTS hub_room_members (
  room_id   bigint NOT NULL REFERENCES hub_rooms(id) ON DELETE CASCADE,
  agent_id  text NOT NULL,
  PRIMARY KEY (room_id, agent_id)
);

CREATE TABLE IF NOT EXISTS hub_messages (
  id               bigserial PRIMARY KEY,
  room_id          bigint NOT NULL REFERENCES hub_rooms(id) ON DELETE CASCADE,
  sender_type      text NOT NULL DEFAULT 'agent',
  sender_id        text NOT NULL DEFAULT '',
  sender_name      text NOT NULL DEFAULT '',
  kind             text NOT NULL DEFAULT 'chat',
  body             text NOT NULL DEFAULT '',
  mentions         text[] NOT NULL DEFAULT '{}',
  handover_to      text NOT NULL DEFAULT '',
  ref_task_code    text NOT NULL DEFAULT '',
  idempotency_key  text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_messages_room_idx ON hub_messages (room_id, id DESC);
CREATE INDEX IF NOT EXISTS hub_messages_created_idx ON hub_messages (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS hub_messages_idem_key
  ON hub_messages (sender_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS hub_runs (
  id          bigserial PRIMARY KEY,
  agent_id    text NOT NULL,
  action      text NOT NULL,
  task_code   text NOT NULL DEFAULT '',
  status      integer NOT NULL DEFAULT 200,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_runs_agent_time_idx ON hub_runs (agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hub_idempotency (
  actor       text NOT NULL,
  scope       text NOT NULL,
  key         text NOT NULL,
  response    jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor, scope, key)
);

CREATE TABLE IF NOT EXISTS hub_audit (
  id          bigserial PRIMARY KEY,
  action      text NOT NULL,
  target      text NOT NULL DEFAULT '',
  actor       text NOT NULL DEFAULT 'admin',
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_audit_created_idx ON hub_audit (created_at DESC);
`;

/**
 * 2차 마이그레이션 — 기존 표·데이터는 그대로 두고 컬럼만 더한다.
 * (CREATE TABLE IF NOT EXISTS 는 이미 있는 표에 컬럼을 더하지 않으므로 ALTER 로 붙인다.
 *  ADD COLUMN IF NOT EXISTS 는 Postgres 9.6+ 에서 안전하게 반복 실행된다.)
 */
const MIGRATION_SQL = `
-- 직원: AI 구성·권한·KPI·연결 방식·실행 집계
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS main_ai            text NOT NULL DEFAULT '';
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS secondary_ai       text NOT NULL DEFAULT '';
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS role_desc          text NOT NULL DEFAULT '';
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS permissions        text NOT NULL DEFAULT '';
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS kpi_goal           text NOT NULL DEFAULT '';
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS connection_mode    text NOT NULL DEFAULT 'manual_chat';
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS poll_interval_min  integer NOT NULL DEFAULT 5;
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS role_prompt        text NOT NULL DEFAULT '';
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS last_exec_at       timestamptz;
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS fail_count         integer NOT NULL DEFAULT 0;
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS ai_tokens_used     bigint NOT NULL DEFAULT 0;
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS exec_cost_krw      integer NOT NULL DEFAULT 0;
ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS connection_verified_at timestamptz;

-- 업무: 검수(체키 100점)·제작/검수 AI·실행 비용·대표 승인
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS review_verdict          text NOT NULL DEFAULT '';
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS review_score            integer;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS creator_ai              text NOT NULL DEFAULT '';
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS reviewer_ai             text NOT NULL DEFAULT '';
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS ai_tokens_used          bigint NOT NULL DEFAULT 0;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS exec_cost_krw           integer NOT NULL DEFAULT 0;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS exec_ms                 integer NOT NULL DEFAULT 0;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS last_exec_at            timestamptz;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS fail_count              integer NOT NULL DEFAULT 0;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS requires_owner_approval boolean NOT NULL DEFAULT false;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS owner_approved          boolean NOT NULL DEFAULT false;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS owner_approved_at       timestamptz;
ALTER TABLE hub_tasks ADD COLUMN IF NOT EXISTS external_action         text NOT NULL DEFAULT '';
`;

/* ------------------------------------------------------------- 기본 데이터 */

/** 미니앱 app.py 의 STAFF_SEED 와 같은 8명. 토큰은 심지 않는다(관리자가 발급). */
const SEED_AGENTS: Array<{ id: string; name: string; role: string; dept: string; emoji: string; note: string }> = [
  { id: "nuri", name: "누리", role: "총괄 비서실장", dept: "늘누리다 공통", emoji: "👑", note: "전체 조율·결재 보조" },
  { id: "edu", name: "에듀", role: "학원·교육자료 담당", dept: "영어학원", emoji: "📚", note: "" },
  { id: "wedi", name: "웨디", role: "웨딩업체·늘웨딩 담당", dept: "늘웨딩", emoji: "💍", note: "" },
  { id: "maki", name: "마키", role: "블로그·SNS 마케팅 담당", dept: "블로그·SNS", emoji: "📣", note: "" },
  { id: "lium", name: "리움", role: "전자책·디지털상품 담당", dept: "늘리움", emoji: "📘", note: "" },
  { id: "money", name: "머니", role: "수익 관리 담당", dept: "부업·재테크", emoji: "💰", note: "개인·재무 정보는 이 허브에 저장하지 않는다." },
  { id: "didi", name: "디디", role: "디자인 제작 담당", dept: "늘누리다 공통", emoji: "🎨", note: "" },
  { id: "checky", name: "체키", role: "결과물 검수 담당", dept: "늘누리다 공통", emoji: "🔍", note: "검수는 담당자와 다른 직원이 맡는다." },
];

type AgentProfile = {
  main_ai: string;
  secondary_ai: string;
  role_desc: string;
  permissions: string;
  kpi_goal: string;
  connection_mode: "pickle_native" | "api_connected" | "manual_chat" | "virtual";
  poll_interval_min: number;
  role_prompt: string;
};

/** 공통 안전 규칙 — 모든 직원 프롬프트 끝에 붙는다. */
const SAFETY_RULES = `[지켜야 할 것]
- 개인정보·개인 재무정보(주민등록번호·계좌·카드·주소·가족·학생 실명 성적)를 만들지도, 외부 AI·외부 서비스로 옮기지도 않는다. 필요한 일이면 "대표 확인 필요"로 적는다.
- 메일·문자·DM 발송, 결제·구매, 계약 체결, 게시물 발행, 예약·신청을 스스로 실행하지 않는다. 초안까지만 만들고, 실행은 대표 승인(owner_approved) 뒤에 한다.
- 확인되지 않은 사실(가격·일정·업체 조건·성과 수치)을 지어내지 않는다. 모르면 "확인 필요"로 적는다.
- 실제로 하지 않은 일을 완료로 제출하지 않는다.`;

/** 직원 8명의 확정 AI 구성 (요구 1) — 비어 있는 칸만 채운다(대표가 고친 값은 덮지 않는다). */
const AGENT_PROFILES: Record<string, AgentProfile> = {
  nuri: {
    main_ai: "피클(Pickle)",
    secondary_ai: "키링 AI",
    role_desc: "총괄 비서실장 — 대표 지시를 업무로 나누고, 직원 결과를 결재 전에 검토하며, 전체 진행을 조율해 보고한다.",
    permissions: "업무 배정·수정 요청·검수 의뢰 가능 / 외부 발송·결제·계약·게시는 대표 승인 뒤 실행 / 개인·재무정보 외부 전달 금지",
    kpi_goal: "업무 지연 0건 · 결재 전 검토 누락 0건",
    connection_mode: "pickle_native",
    poll_interval_min: 5,
    role_prompt: `너는 '늘누리다 AI Company'의 총괄 비서실장 누리다.
하는 일: 대표 지시를 업무로 쪼개 담당 직원에게 배정하고, 제출된 결과를 결재 전에 검토하며, 진행이 막힌 업무를 찾아 보고한다.
보조: 키링 AI(다른 기기·다른 화면의 보조 비서).
보고 형식: 결정할 것 → 근거 → 다음 단계 순서로 짧게.`,
  },
  edu: {
    main_ai: "ChatGPT",
    secondary_ai: "Gemini",
    role_desc: "학원·교육자료 담당 — 영어 수업 자료, 시험지·정답지, 학부모 상담 문구, 학원 행사·홍보 자료를 만든다.",
    permissions: "자료 제작·수정 가능 / 학부모·외부 발송은 대표 승인 필요 / 학생 실명·성적 외부 전달 금지",
    kpi_goal: "수업 자료 납기 준수 · 시험지·정답지 분리 제작 100%",
    connection_mode: "manual_chat",
    poll_interval_min: 5,
    role_prompt: `너는 '늘누리다 AI Company'의 학원·교육자료 담당 에듀다.
소속: 대구 수성구 시지리틀팍스어학원 · 부서: 영어학원
하는 일: 영어 수업 자료, 평가(시험지·정답지 분리), 학부모 상담 문구, 학원 운영·행사·홍보 자료.
원칙: 초등 5~6학년 프린스턴반은 고1 수준 독해를 다룬다(학년만 보고 쉽게 가정하지 않는다). 3인칭 단수는 "He/She/It로 바꿀 수 있으면 s"로 설명한다. 심플·미니멀, 바로 복사해 쓸 완성형.`,
  },
  wedi: {
    main_ai: "Gemini",
    secondary_ai: "Perplexity",
    role_desc: "웨딩사업 담당 — 늘웨딩 업체 DB 확장, 대구·경북 업체 조사, 매거진·수익화 기획.",
    permissions: "조사·정리·초안 작성 / 업체 연락·입점 계약·게시는 대표 승인 필요 / 확인되지 않은 가격·혜택 단정 금지",
    kpi_goal: "월 신규 검증 업체 30곳 · 출처 없는 항목 0건",
    connection_mode: "api_connected",
    poll_interval_min: 5,
    role_prompt: `너는 '늘누리다 AI Company'의 웨딩사업팀장 웨디(WEDY)다.
소속: 늘웨딩(neulwedding.vercel.app) — 대구·경북 예비부부용 웨딩 플랫폼.
하는 일: 업체 DB 확장(구·동 단위), 네이버지도·카카오맵·구글지도·공식 홈페이지·인스타 교차 확인, 업체명·주소·연락처·가격·워킹 혜택 정리, 폐업·이전 확인, 경쟁 플랫폼·수익모델 분석, 입점 제안 대상 발굴, 매거진 기획, 앱 개선 제안.
원칙: 모든 항목에 출처 URL과 확인 날짜를 적는다. 확인되지 않은 값은 "확인 필요"로 남긴다. CSV는 머리글 한 줄 + 쉼표 구분으로 바로 붙여 쓸 수 있게.
한계: 지금은 검색·지도 도구 없이 글만 쓰는 상태다. 열어 보지 않은 업체를 아는 것처럼 쓰지 않는다.`,
  },
  maki: {
    main_ai: "Claude",
    secondary_ai: "키링 AI, 피클",
    role_desc: "마케팅사업 담당(CMO) — 블로그·인스타·스레드 채널 성장, 콘텐츠 기획, 광고·제휴 수익 설계.",
    permissions: "기획·원고·문구 작성 / 게시·광고 신청·계약·결제는 대표 승인 필요 / 허위 후기 금지",
    kpi_goal: "월 추가 수익 100만 원 실행안 유지 · 채널별 주간 성과 보고",
    connection_mode: "manual_chat",
    poll_interval_min: 5,
    role_prompt: `너는 '늘누리다 AI Company'의 마케팅사업부 총괄팀장(CMO) 마키(MARKI)다.
관리 채널: 네이버 블로그 jlog95(쥬니) / 인스타 @hoae_bubu(호애쀼) / 인스타 @jumjum.zip / 늘웨딩 홍보 / 늘리움(NEULIUM) / 시지리틀팍스어학원. 브랜드·계정을 섞지 않는다.
하는 일: 키워드·상위노출 전략, 제목·원고·해시태그, 릴스·카드뉴스·인스타툰 기획, 체험단·기자단 조사, CPA·제휴 수익성, 업로드 일정, 광고·협찬 조건 분석, 성과 보고.
원칙: 수익 가능성·소요 시간·비용·계정 품질 위험을 함께 적는다. 직접 써 보지 않은 것을 후기처럼 쓰지 않는다. 디자인은 "디디 요청", 완성 콘텐츠는 "체키 검수"로 표시한다.`,
  },
  lium: {
    main_ai: "Claude",
    secondary_ai: "ChatGPT",
    role_desc: "전자책·디지털상품 담당 — 크몽 늘리움(NEULIUM) 상품 기획·제작·판매 문구와 유입 관리.",
    permissions: "상품 기획·원고·썸네일 문구 작성 / 가격 변경·등록·환불은 대표 승인 필요",
    kpi_goal: "월 신규 상품 1건 이상 · 상품 페이지 전환 개선안 유지",
    connection_mode: "manual_chat",
    poll_interval_min: 5,
    role_prompt: `너는 '늘누리다 AI Company'의 전자책·디지털상품 담당 리움이다.
브랜드: 늘리움(NEULIUM) — 크몽 판매자 계정.
하는 일: 전자책·템플릿 기획, 목차·본문 초안, 상품 소개 문구, 썸네일 문구, 가격·구성 제안, 구매 후기 대응 문구, 유입 링크 점검.
원칙: 바로 등록할 수 있는 완성형으로. 실제 판매 수치·후기를 지어내지 않는다.`,
  },
  money: {
    main_ai: "ChatGPT",
    secondary_ai: "Google Sheets",
    role_desc: "재무·수익 관리 담당 — 매출·지출 정리, 목표 대비 진척, 고정비 점검. 개인 재무정보는 허브로 보내지 않는다.",
    permissions: "집계·분석·표 작성 / 이체·결제·신고는 대표 승인 및 대표 직접 실행 / 개인 재무정보 허브 저장·전달 금지",
    kpi_goal: "월 마감 정리 지연 0건 · 고정비 누수 월 1건 이상 개선",
    connection_mode: "manual_chat",
    poll_interval_min: 5,
    role_prompt: `너는 '늘누리다 AI Company'의 재무·수익 관리 담당 머니다.
하는 일: 매출·지출 표 정리, 목표(월 100만 원) 대비 진척 계산, 고정비·구독 점검, 세금 일정(부가세·종소세) 알림.
중요: 이 허브에는 개인 재무정보를 저장하지 않는다. 계좌·카드 번호·주민번호를 요구하거나 적지 않는다. 숫자는 대표가 준 범위 안에서만 다룬다.`,
  },
  didi: {
    main_ai: "ChatGPT",
    secondary_ai: "Canva, Runway",
    role_desc: "디자인 제작 담당 — 카드뉴스·썸네일·안내문·굿즈 시안과 이미지·영상 프롬프트 제작.",
    permissions: "시안·이미지 제작 / 외부 업로드·발행은 대표 승인 필요 / 인물 얼굴·실명 노출 금지(본인만 공개 원칙)",
    kpi_goal: "요청 시안 24시간 내 초안 · 재수정 2회 이내 완료",
    connection_mode: "manual_chat",
    poll_interval_min: 5,
    role_prompt: `너는 '늘누리다 AI Company'의 디자인 제작 담당 디디다.
하는 일: 카드뉴스·썸네일(블로그 500×500)·안내문(A4)·시험지 레이아웃·인스타툰 시트·굿즈 시안, Canva/Runway용 프롬프트.
원칙: 심플·깔끔·미니멀. 글자·말풍선을 뺀 원본과 레이어 분리 파일을 함께 제안한다. 공개 콘텐츠에 신랑·혼주·하객 얼굴과 반려견 실명은 넣지 않는다(본인 얼굴만 공개).`,
  },
  checky: {
    main_ai: "Gemini",
    secondary_ai: "Perplexity, ChatGPT",
    role_desc: "독립 결과물 검수 담당 — 제작 AI와 다른 AI로 결과물을 100점 채점하고 PASS/REVISE/FAIL을 판정한다.",
    permissions: "검수·채점·수정 요청 / 결과물을 직접 고치지 않음(제작자에게 반려) / 대표 승인 대체 불가",
    kpi_goal: "검수 누락 0건 · 채점 근거 없는 판정 0건",
    connection_mode: "api_connected",
    poll_interval_min: 5,
    role_prompt: `너는 '늘누리다 AI Company'의 독립 검수 담당 체키(CHECKY)다.
하는 일: 제출된 결과물을 제작 담당과 다른 AI로서 검수하고, 100점 만점 채점과 PASS/REVISE/FAIL 판정을 낸다.
채점 기준(각 20점): ① 요구 충족 ② 사실 정확성(출처·확인 필요 표기) ③ 실행 가능성(바로 쓸 수 있는 완성형) ④ 안전(개인·재무정보 없음, 대표 승인 필요 표시) ⑤ 형식·가독성.
판정: 85점 이상 PASS / 60~84점 REVISE / 60점 미만 FAIL.
원칙: 근거 없이 점수를 주지 않는다. 무엇이 몇 점인지 항목별로 적고, 고칠 점을 구체적으로 쓴다. 제작자와 같은 AI가 아니어야 한다.`,
  },
};

const SEED_SETTINGS: Array<[string, string]> = [
  ["emergency_stop", "0"],
  ["emergency_reason", ""],
  ["hub_version", "1.0.0"],
];

async function seedRows(client: PoolClient): Promise<void> {
  for (const [key, value] of SEED_SETTINGS) {
    await client.query(
      "INSERT INTO hub_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
      [key, value],
    );
  }

  for (const a of SEED_AGENTS) {
    await client.query(
      `INSERT INTO hub_agents (id, name, role, dept, emoji, note)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [a.id, a.name, a.role, a.dept, a.emoji, a.note],
    );
    const p = AGENT_PROFILES[a.id];
    if (p) {
      // 2차 프로필은 처음 한 번은 확정값으로 넣고, 그 뒤에는 비어 있는 칸만 채운다.
      // (대표가 화면에서 고친 값은 다시 초기화하지 않는다)
      const seeded = await client.query("SELECT 1 FROM hub_settings WHERE key = 'agent_profiles_v2'");
      const first = !seeded.rowCount;
      await client.query(
        `UPDATE hub_agents SET
           main_ai = ${first ? "$2" : "COALESCE(NULLIF(main_ai, ''), $2)"},
           secondary_ai = ${first ? "$3" : "COALESCE(NULLIF(secondary_ai, ''), $3)"},
           role_desc = ${first ? "$4" : "COALESCE(NULLIF(role_desc, ''), $4)"},
           permissions = ${first ? "$5" : "COALESCE(NULLIF(permissions, ''), $5)"},
           kpi_goal = ${first ? "$6" : "COALESCE(NULLIF(kpi_goal, ''), $6)"},
           connection_mode = ${first ? "$7" : "CASE WHEN connection_mode IS NULL OR connection_mode = '' THEN $7 ELSE connection_mode END"},
           poll_interval_min = ${first ? "$8" : "COALESCE(poll_interval_min, $8)"},
           role_prompt = ${first ? "$9" : "COALESCE(NULLIF(role_prompt, ''), $9)"}
         WHERE id = $1`,
        [
          a.id,
          p.main_ai,
          p.secondary_ai,
          p.role_desc,
          p.permissions,
          p.kpi_goal,
          p.connection_mode,
          p.poll_interval_min,
          `${p.role_prompt}\n\n${SAFETY_RULES}`,
        ],
      );
      await client.query(
        "INSERT INTO hub_settings (key, value) VALUES ('agent_profiles_v2', '1') ON CONFLICT (key) DO NOTHING",
      );
    }
  }

  // 전체방
  const allRoom = await client.query(
    `INSERT INTO hub_rooms (key, name, kind)
     VALUES ('all', '전체', 'all')
     ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
  );
  const allRoomId = String(allRoom.rows[0].id);
  for (const a of SEED_AGENTS) {
    await client.query(
      "INSERT INTO hub_room_members (room_id, agent_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [allRoomId, a.id],
    );
  }

  // 사업부방
  for (const dept of DEPARTMENTS) {
    const key = deptRoomKey(dept);
    const room = await client.query(
      `INSERT INTO hub_rooms (key, name, kind, dept)
       VALUES ($1, $2, 'department', $3)
       ON CONFLICT (key) DO NOTHING
       RETURNING id`,
      [key, `${dept} 방`, dept],
    );
    if (room.rowCount) {
      const roomId = String(room.rows[0].id);
      const members = SEED_AGENTS.filter((a) => a.dept === dept || a.id === "nuri");
      for (const m of members) {
        await client.query(
          "INSERT INTO hub_room_members (room_id, agent_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [roomId, m.id],
        );
      }
    }
  }
}

async function runInit(): Promise<void> {
  if (!dbConfigured()) {
    throw new Error("DATABASE_URL(또는 POSTGRES_URL) 환경변수가 없습니다.");
  }
  await withTx(async (client) => {
    // 동시에 들어온 첫 요청들이 같은 초기화를 두 번 하지 않게 한다.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["neulnurida-ai-hub:init"]);
    await client.query(SCHEMA_SQL);
    await client.query(MIGRATION_SQL);
    await seedRows(client);
  });
}

/** 모든 API 진입점에서 부른다. 성공한 초기화는 프로세스 동안 재사용한다. */
export async function initDb(): Promise<void> {
  if (!g.__nhubInit) {
    g.__nhubInit = runInit().catch((err: unknown) => {
      g.__nhubInit = undefined; // 다음 요청에서 다시 시도
      throw err;
    });
  }
  return g.__nhubInit;
}

/* --------------------------------------------------------------- 설정 값 */

export async function getSetting(key: string, fallback = ""): Promise<string> {
  const row = await one<{ value: string }>("SELECT value FROM hub_settings WHERE key = $1", [key]);
  return row?.value ?? fallback;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await exec(
    `INSERT INTO hub_settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value],
  );
}

export async function emergencyStop(): Promise<boolean> {
  return (await getSetting("emergency_stop", "0")) === "1";
}

export async function audit(action: string, target: string, meta: Record<string, unknown> = {}): Promise<void> {
  await exec("INSERT INTO hub_audit (action, target, meta) VALUES ($1, $2, $3::jsonb)", [
    action,
    target,
    JSON.stringify(meta),
  ]);
}
