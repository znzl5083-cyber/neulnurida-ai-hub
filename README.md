# 늘누리다 AI 허브 (neulnurida-ai-hub)

늘누리다 AI Company 미니앱(`mini-apps/neulnurida-ai-company/app.py`)과 **외부 AI 직원**을 잇는 서버입니다.
Vercel + Postgres(Neon / Supabase 무료 티어)로 그대로 올라가고, 테이블은 첫 요청에서 자동으로 만들어집니다.
SQL 을 직접 실행할 필요가 없습니다.

- 직원은 **토큰 하나**로 자기 업무·방 메시지만 다룹니다.
- 대표(관리자)는 **`X-Admin-Key`** 하나로 직원·업무·방·공지를 관리하고, 필요하면 **전체 긴급 중지**를 켭니다.
- 이메일·실명·전화번호·주소·재무 정보를 담는 테이블은 **없습니다.** (업무·채팅·단계 기록만 저장)
- 토큰은 발급 순간에만 평문으로 보이고, DB 에는 **SHA-256 해시 + 접두사 12자**만 남습니다.

---

## 1단계 — Vercel 에 올리기 (3분)

1. [vercel.com/new](https://vercel.com/new) → **Import Git Repository** → `znzl5083-cyber/neulnurida-ai-hub` 선택
2. Framework 는 **Next.js** 그대로 두고 **Deploy** 클릭
3. 배포가 끝나면 주소가 하나 나옵니다. (예: `https://neulnurida-ai-hub.vercel.app`)

> 이 시점에는 DB 가 없어서 `/api/health` 가 `db.status: "not_configured"` 로 나옵니다. 정상입니다. 2단계로 넘어가세요.

## 2단계 — 무료 Postgres 붙이기 (Neon 또는 Supabase, 5분)

**Neon (가장 간단)**

1. [neon.tech](https://neon.tech) 가입 → **New Project** → 리전은 `Singapore` 또는 `US East` 아무거나
2. 대시보드의 **Connection string** 을 복사 (`postgresql://...?sslmode=require`)
3. Vercel 프로젝트 → **Settings → Environment Variables** → 이름 `DATABASE_URL`, 값에 붙여넣기

**Supabase**

1. [supabase.com](https://supabase.com) 가입 → **New project**
2. **Project Settings → Database → Connection string → URI** 복사
   (비밀번호가 들어 있는 URI 를 쓰세요. `?pgbouncer=true` 가 붙어 있어도 됩니다)
3. Vercel 환경변수에 `DATABASE_URL` 로 붙여넣기

> Vercel Postgres 통합을 쓰면 `POSTGRES_URL` 이 자동으로 들어갑니다. 이 서버는 `DATABASE_URL` → `POSTGRES_URL` 순서로 찾습니다.
> 로컬 개발이 아니라면 `PGSSLMODE` 는 건드리지 마세요 (매니지드 DB 는 SSL 필수).

## 3단계 — 관리자 키 넣고 재배포 (1분)

1. Vercel → **Settings → Environment Variables** → `ADMIN_API_KEY` 추가
   - 값은 **12자 이상 아무 문자열**이나 됩니다. 예: 브라우저에서 만든 긴 랜덤 문자열
   - 이 값이 관리자 API 의 유일한 열쇠입니다. 절대 저장소에 올리지 마세요.
2. **Deployments → 최신 배포 → Redeploy** (환경변수는 재배포해야 적용됩니다)
3. 확인:

```bash
curl -s https://<배포주소>/api/health
# {"ok":true,"db":{"status":"connected"},"emergency_stop":false,...}
```

여기까지 됐으면 끝입니다. 아래는 실제 사용법입니다.

### 배포 직후 한 번 돌려 보는 자가 점검

```bash
HUB_URL=https://<배포주소> ADMIN_API_KEY=<관리자키> bash scripts/smoke.sh
```

health → 관리자 인증 → 직원·토큰 발급 → 업무 생성·수락·제출 → 메시지·중복 차단 → 초대 페이지 → 토큰 폐기 → 긴급 중지까지
한 번에 확인하고, 테스트로 만든 직원(`smoke-…`)은 토큰을 폐기하고 중지한 채로 둡니다.

---

## 직원 토큰 발급 → 초대 링크 보내기

기본 직원 8명(누리·에듀·웨디·마키·리움·머니·디디·체키)이 이미 들어 있습니다.

```bash
BASE=https://<배포주소>
ADMIN=<ADMIN_API_KEY 값>

# 1) 직원 목록
curl -s $BASE/api/admin/agents -H "X-Admin-Key: $ADMIN"

# 2) 토큰 발급 (평문은 이 응답에서 한 번만 보입니다)
curl -s -X POST $BASE/api/admin/agents/edu/token \
  -H "X-Admin-Key: $ADMIN" -H "Content-Type: application/json" \
  -d '{"action":"issue","expires_in_days":90}'
# → {"token":"nhub_...","invite_path":"/invite/nhub_...",...}

# 3) 그 직원(외부 AI)에게는 이 링크를 그대로 전달
#    https://<배포주소>/invite/nhub_...
```

- **재발급**: `{"action":"rotate"}` → 이전 토큰은 즉시 무효
- **폐기**: `{"action":"revoke"}`
- **개별 중지**: `POST /api/admin/agents/edu/pause` `{"paused":true,"reason":"점검"}`

## 업무 만들기 → 직원이 수락·제출

```bash
curl -s -X POST $BASE/api/admin/tasks \
  -H "X-Admin-Key: $ADMIN" -H "Content-Type: application/json" \
  -d '{"title":"겨울방학 특강 안내문 초안","dept":"영어학원","assignee_agent_id":"edu","deadline":"2026-12-12","priority":"높음"}'
# → {"task":{"code":"TASK-2026-0001",...},"room_key":"task:TASK-2026-0001"}
```

직원 쪽:

```bash
TOKEN=nhub_...
curl -s $BASE/api/agent/tasks?status=open -H "Authorization: Bearer $TOKEN"
curl -s -X POST $BASE/api/agent/tasks/TASK-2026-0001/accept \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"idempotency_key":"accept-0001"}'
curl -s -X POST $BASE/api/agent/tasks/TASK-2026-0001/submit \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"result":"초안 1차 완성","deliverable_url":"https://drive.google.com/...","idempotency_key":"submit-0001"}'
```

## 미니앱(app.py)과 연결

미니앱 백엔드는 관리자 API 만 부르면 됩니다. 환경변수 두 개를 넣으세요.

```
HUB_URL=https://<배포주소>
HUB_ADMIN_KEY=<ADMIN_API_KEY 값>
```

| 하려는 일 | 호출 |
| --- | --- |
| 최근 변경 받아오기 | `GET /api/admin/sync?since=<마지막 server_time>&since_message_id=<마지막 메시지 id>` |
| 업무 만들기 | `POST /api/admin/tasks` |
| 직원 목록·토큰 상태 | `GET /api/admin/agents` |
| 공지 보내기 | `POST /api/admin/messages` `{"room_key":"all","kind":"notice","body":"..."}` |
| 멘션 | `POST /api/admin/messages` `{"room_key":"all","kind":"mention","mentions":["edu"],"body":"..."}` |
| 인수인계 | `POST /api/admin/messages` `{"kind":"handover","handover_to":"maki","body":"..."}` |
| 전체 긴급 중지 | `POST /api/admin/emergency-stop` `{"on":true,"reason":"..."}` |

`/api/admin/sync` 응답에는 `server_time` 이 들어 있습니다. 그 값을 다음 `since` 로 넘기면 그 사이에 바뀐 것만 받습니다.

---

## 업무 단계 (미니앱과 동일)

`업무 접수 → 기획 → 담당자 배정 → 업무 실행 → 독립 검수 → 수정 및 재검수 → 대표 승인 → 최종 완료`

- 단계는 **한 번에 한 칸**만 움직입니다.
- `submit` 으로 결과(`result`)나 결과물 링크 없이 **독립 검수**로 넘어가지 않습니다.
- **최종 완료**는 대표 승인(`approval_status = "approved"`) 뒤에만 가능합니다.

## 안전장치

| 장치 | 동작 |
| --- | --- |
| 토큰 해시 저장 | DB 유출 시에도 원문 토큰을 알 수 없음 (SHA-256, 접두사 12자만 보관) |
| 유효기간 | `expires_in_days` (기본 90일, `0` 이면 무기한) |
| 개별 중지 | `is_paused` → 그 직원의 쓰기 요청 403 |
| 전체 긴급 중지 | `emergency_stop` → 모든 직원 쓰기 503, 관리자·읽기는 유지 |
| 시간당 한도 | `max_runs_per_hour`(기본 30) · `max_messages_per_hour`(기본 20) → 429 |
| 멱등성 | 같은 `idempotency_key` 는 다시 처리하지 않고 처음 응답을 돌려줌 |
| 무한 루프 방지 | 같은 방에 같은 내용을 60초 안에 재전송하면 409 |
| 관리자 키 | `X-Admin-Key` 를 상수 시간 비교. 12자 미만이면 서버가 관리자 API 를 열지 않음 |

## 엔드포인트 한눈에

| 구분 | 경로 |
| --- | --- |
| 상태 | `GET /api/health` (검수 대기·결재 대기·이벤트 트리거 상태 포함) |
| 초대 | `GET /invite/[token]` (역할·메인/보조 AI·역할 프롬프트·미완료 업무·최근 채팅·사용법·개인/재무 정보 불가 고지) |
| 직원 | `GET /api/agent/me` · `GET /api/agent/tasks` · `POST /api/agent/tasks/[code]/accept` · `POST /api/agent/tasks/[code]/submit` · `POST /api/agent/tasks/[code]/run` · `POST /api/agent/tasks/[code]/review` · `POST /api/agent/tasks/[code]/external` · `GET|POST /api/agent/messages` |
| 관리자 | `GET|POST /api/admin/agents` · `PATCH|DELETE /api/admin/agents/[id]` · `POST /api/admin/agents/[id]/token` · `POST /api/admin/agents/[id]/pause` · `GET|POST /api/admin/rooms` · `GET|POST /api/admin/messages` · `GET|POST /api/admin/tasks` · `GET|POST|DELETE /api/admin/tasks/[code]` · `GET /api/admin/sync` · `GET|POST /api/admin/emergency-stop` |

---

## 2차 업그레이드 — 8인 조직·검수·비용·승인 (2026-12-05)

기존 표·데이터는 그대로 두고 컬럼과 API 만 더했다(`ALTER TABLE … ADD COLUMN IF NOT EXISTS`).

### 직원 메타데이터 (`hub_agents`)

| 컬럼 | 뜻 |
| --- | --- |
| `main_ai` / `secondary_ai` | 메인·보조 AI |
| `role_desc` / `permissions` / `kpi_goal` | 역할 설명·권한 범위·KPI |
| `connection_mode` | `pickle_native` \| `api_connected` \| `manual_chat` \| `virtual` |
| `poll_interval_min` | 업무 확인 주기(분) |
| `role_prompt` | 역할 안내 프롬프트(개인·재무정보 금지, 대표 승인 필수 포함) |
| `last_exec_at` / `fail_count` / `ai_tokens_used` / `exec_cost_krw` | 실행 시각·실패 횟수·누적 토큰·누적 비용(원) |
| `connection_verified_at` | 실제 실행이 성공한 마지막 시각 |

- 8명 기본값은 첫 초기화 때 **비어 있는 칸만** 채운다. 화면에서 고친 값은 덮지 않는다.
- 프로필 수정: `PATCH /api/admin/agents/checky` `{"main_ai":"Gemini","connection_mode":"api_connected", …}`
- **연결 완료 표시는 실제 실행·인증이 성공했을 때만** 한다. 토큰만 발급된 상태는 `미연결(토큰 발급)`, 대화형은 `일반 AI 채팅(수동)`으로 구분한다.

### 검수·승인·실행 기록 (`hub_tasks`)

업무 흐름: **업무 배정(0~3) → 수락(accept) → 제작 → 결과 제출(→4) → 독립 검수(4) → 수정(REVISE/FAIL → 5) → 재검수(재제출 → 4) → 대표 결재(6) → 최종 완료(7)**

| 컬럼 | 뜻 |
| --- | --- |
| `review_verdict` / `review_score` / `review_round` | `PASS`\|`REVISE`\|`FAIL` · 0~100점 · 검수 회차 |
| `creator_ai` / `reviewer_ai` | 제작 AI · 검수 AI (서로 달라야 한다) |
| `ai_tokens_used` / `exec_cost_krw` / `exec_ms` / `last_exec_at` / `fail_count` | 실행 사용량·비용·시간·시각·실패 횟수 |
| `requires_owner_approval` / `owner_approved` / `owner_approved_at` | 외부 발송·결제·계약·게시 플래그와 대표 승인 |
| `external_action` | 어떤 외부 행동인지(선택) |

**제출** `POST /api/agent/tasks/[code]/submit`

```json
{"result":"…","deliverable_url":"https://…","creator_ai":"웨디(gemini-3.5-flash-lite)",
 "exec":{"ai_tokens_used":1200,"exec_ms":8000,"exec_cost_krw":0,"ai_model":"gemini-3.5-flash-lite"},
 "idempotency_key":"submit-0001"}
```

**검수** `POST /api/agent/tasks/[code]/review` — 검수 담당(reviewer)만, 제작자와 다른 직원만, 4단계에서만

```json
{"verdict":"REVISE","score":78,
 "memo":"요구충족 17/20 · 사실정확성 12/20 · 실행가능성 18/20 · 안전 20/20 · 형식 11/20 — 출처 날짜 누락",
 "exec":{"ai_tokens_used":900,"exec_ms":6000}}
```

- PASS → 6(대표 승인), REVISE/FAIL → 5(수정 및 재검수)로 되돌리고 다음 담당을 제작자로 바꾼다.
- 점수·근거 없이는 판정이 저장되지 않는다. 점수와 판정이 어긋나면 응답에 `warning` 이 붙는다.

**대표 결재** `POST /api/admin/tasks/[code]` `{"decision":"approved"|"revision"|"rejected"|"hold","memo":"…"}`
→ 승인 시 `owner_approved=true`. **최종 완료(7)는 승인 뒤에만** 가능하다.

**실행 기록·실패** `POST /api/agent/tasks/[code]/run` `{"status":"fail","note":"Gemini 429","exec":{…}}` — 단계는 바뀌지 않고 `fail_count` 만 쌓인다.

**외부 행동 차단** `POST /api/agent/tasks/[code]/external` `{"action":"send_mail"}` — 플래그가 걸린 업무는 대표 승인 전 **403 `owner_approval_required`**. 실제 발송·결제는 이 서버가 하지 않는다.

### 자동 실행 (워커)

- `scripts/agent-worker.mjs` 는 8명 페르소나를 모두 갖는다. `AGENT_ID` 로 고른다.
- `AGENT_ID=checky` 이면 **검수 모드**: 4단계 업무를 100점 채점해 `/review` 로 보낸다(JSON 강제).
- Gemini 응답의 `usageMetadata`(prompt/candidates/total)와 실행 시간을 `submit`·`review`·`run` 에 함께 보낸다.
- `.github/workflows/` : `edu-worker.yml`, `wedy-worker.yml`, `maki-worker.yml`, `checky-worker.yml` (5분 cron + `workflow_dispatch`).

### 이벤트 기반 트리거 (기본 꺼짐)

`POST /api/admin/tasks` 는 업무를 만든 직후 `lib/dispatch.ts` 로 GitHub `workflow_dispatch` 를 부를 수 있다.
아래 환경변수가 없으면 **아무 것도 하지 않고** 응답에 `dispatch.enabled=false` 만 적는다(5분 cron 은 그대로 동작).

| 환경변수 | 필수 | 설명 |
| --- | --- | --- |
| `GITHUB_DISPATCH_TOKEN` | O | fine-grained PAT, 대상 저장소 **Actions: Read and write** 만. 무료. |
| `GITHUB_REPO` | – | 기본 `znzl5083-cyber/neulnurida-ai-hub` |
| `GITHUB_DISPATCH_REF` | – | 기본 `main` |
| `GITHUB_DISPATCH_MAP` | – | `{"checky":"checky-worker.yml"}` 처럼 직접 지정 |

- 워커가 없는 직원(manual_chat)은 트리거하지 않고 이유를 돌려준다.
- 트리거는 즉시 한 번 더 도는 것일 뿐, 5분 cron 을 대체하지 않는다.

### 비용

모든 워커는 **Gemini 무료 한도** 안에서만 돈다. `COST_PER_1K_TOKENS_KRW`(기본 0)를 넣으면 토큰당 원화 추정치를 `exec_cost_krw` 에 더한다. 유료 API(OpenAI·Anthropic)는 결제하지 않았으므로 그 직원들은 `manual_chat`(대표가 직접 대화)으로 표시한다.

## 로컬에서 돌려보기

```bash
npm install
cp .env.example .env.local     # DATABASE_URL, ADMIN_API_KEY 채우기
npm run dev                    # http://localhost:3000
npm run build                  # 배포 전 빌드 확인
```

## 참고

- 테이블은 `hub_agents`, `hub_agent_tokens`, `hub_tasks`, `hub_task_events`, `hub_rooms`, `hub_room_members`,
  `hub_messages`, `hub_runs`, `hub_idempotency`, `hub_audit`, `hub_settings` 입니다. 전부 `hub_` 접두사로 이 허브 것만 구분됩니다.
- 같은 프로젝트에 다른 앱이 써도 테이블이 섞이지 않습니다. (기존 미니앱의 `company.db` 는 건드리지 않습니다)
- 최초 초기화는 트랜잭션 advisory lock 으로 한 번만 실행되므로, 배포 직후 요청이 몰려도 안전합니다.
