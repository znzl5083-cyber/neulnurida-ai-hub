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
