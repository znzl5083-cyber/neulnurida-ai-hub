#!/usr/bin/env bash
# 늘누리다 AI 허브 배포 후 자가 점검 스크립트
#
#   HUB_URL=https://<배포주소> ADMIN_API_KEY=<관리자키> bash scripts/smoke.sh
#   또는: bash scripts/smoke.sh https://<배포주소> <관리자키>
#
# 확인하는 것
#   1) /api/health  : DB 연결·테이블 자동 생성
#   2) 관리자 인증  : 잘못된 키 401 / 정상 키 200
#   3) 직원 생성 + 토큰 발급 (평문 1회 반환)
#   4) 업무 생성 → 수락 → 제출(단계 이동)
#   5) 메시지 전송 → 중복 전송 409(무한 루프 방지)
#   6) 초대 페이지 /invite/[token] 200
#   7) 토큰 폐기 후 401
#   8) 긴급 중지 on/off
#
# 테스트 직원(smoke-...)은 목록에 남습니다. 토큰은 폐기·중지 상태로 두고 끝납니다.
set -uo pipefail

BASE="${1:-${HUB_URL:-}}"
ADMIN="${2:-${ADMIN_API_KEY:-}}"

if [ -z "$BASE" ] || [ -z "$ADMIN" ]; then
  echo "사용법: HUB_URL=https://... ADMIN_API_KEY=... bash scripts/smoke.sh"
  exit 2
fi
BASE="${BASE%/}"

pass=0
failn=0
ok()   { echo "  ✓ $1"; pass=$((pass + 1)); }
bad()  { echo "  ✗ $1"; failn=$((failn + 1)); }

jget() { # jget <field.path>  (stdin: json)
  python3 -c '
import json, sys
path = sys.argv[1].split(".")
try:
    d = json.load(sys.stdin)
except Exception:
    print(""); sys.exit(0)
for k in path:
    if isinstance(d, dict):
        d = d.get(k)
    elif isinstance(d, list) and k.isdigit():
        d = d[int(k)]
    else:
        d = None
    if d is None:
        break
print("" if d is None else d)
' "$1"
}

code=$(curl -s -o /tmp/hub_health.json -w '%{http_code}' "$BASE/api/health")
echo "[1] /api/health → HTTP $code"
if [ "$code" = "200" ] && [ "$(jget db.status < /tmp/hub_health.json)" = "connected" ]; then
  ok "DB 연결됨"
else
  bad "DB 미연결 — DATABASE_URL 과 배포 로그를 확인하세요"
  cat /tmp/hub_health.json 2>/dev/null | head -5
  exit 1
fi

echo "[2] 관리자 인증"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/admin/agents" -H "X-Admin-Key: wrong-key-123456")
[ "$code" = "401" ] && ok "잘못된 키 401" || bad "잘못된 키가 $code (401 이어야 함)"
code=$(curl -s -o /tmp/hub_agents.json -w '%{http_code}' "$BASE/api/admin/agents" -H "X-Admin-Key: $ADMIN")
[ "$code" = "200" ] && ok "정상 키 200" || { bad "정상 키가 $code"; head -c 300 /tmp/hub_agents.json; exit 1; }

sid="smoke-$(date +%s)"
echo "[3] 직원 생성·토큰 발급: $sid"
curl -s -X POST "$BASE/api/admin/agents" \
  -H "X-Admin-Key: $ADMIN" -H "Content-Type: application/json" \
  -d "{\"id\":\"$sid\",\"name\":\"스모크테스트\",\"role\":\"점검\",\"dept\":\"늘누리다 공통\",\"issue_token\":true,\"expires_in_days\":1}" \
  > /tmp/hub_newagent.json
TOKEN=$(jget token.value < /tmp/hub_newagent.json)
if [ -n "$TOKEN" ]; then ok "토큰 평문 1회 반환 (${#TOKEN}자)"; else bad "토큰 발급 실패"; head -c 300 /tmp/hub_newagent.json; exit 1; fi

code=$(curl -s -o /tmp/hub_me.json -w '%{http_code}' "$BASE/api/agent/me" -H "Authorization: Bearer $TOKEN")
[ "$code" = "200" ] && ok "직원 인증 200" || bad "직원 인증 $code"

echo "[4] 업무 생성 → 수락 → 제출"
curl -s -X POST "$BASE/api/admin/tasks" \
  -H "X-Admin-Key: $ADMIN" -H "Content-Type: application/json" \
  -d "{\"title\":\"스모크테스트 업무\",\"dept\":\"늘누리다 공통\",\"assignee_agent_id\":\"$sid\",\"reviewer_agent_id\":\"checky\",\"description\":\"배포 점검용\"}" \
  > /tmp/hub_task.json
TASK=$(jget task.code < /tmp/hub_task.json)
if [ -n "$TASK" ]; then ok "업무 생성 $TASK"; else bad "업무 생성 실패"; head -c 300 /tmp/hub_task.json; fi

code=$(curl -s -o /tmp/hub_accept.json -w '%{http_code}' -X POST "$BASE/api/agent/tasks/$TASK/accept" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"idempotency_key":"smoke-accept"}')
[ "$code" = "200" ] && ok "업무 수락 200" || { bad "업무 수락 $code"; head -c 300 /tmp/hub_accept.json; }

code=$(curl -s -o /tmp/hub_accept2.json -w '%{http_code}' -X POST "$BASE/api/agent/tasks/$TASK/accept" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"idempotency_key":"smoke-accept"}')
[ "$code" = "200" ] && ok "같은 멱등키 재요청 200 (재처리 없음)" || bad "멱등 재요청 $code"

code=$(curl -s -o /tmp/hub_submit.json -w '%{http_code}' -X POST "$BASE/api/agent/tasks/$TASK/submit" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"result":"스모크테스트 제출","deliverable_url":"https://example.com/smoke","idempotency_key":"smoke-submit"}')
if [ "$code" = "200" ]; then
  st=$(jget task.stage < /tmp/hub_submit.json)
  ok "제출 200 · 단계 $st(독립 검수)"
else
  bad "제출 $code"; head -c 300 /tmp/hub_submit.json
fi

echo "[5] 메시지"
body="스모크테스트 메시지 $(date +%s)"
code=$(curl -s -o /tmp/hub_msg.json -w '%{http_code}' -X POST "$BASE/api/agent/messages" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"room_key\":\"all\",\"body\":\"$body\"}")
[ "$code" = "201" ] && ok "메시지 전송 201" || { bad "메시지 전송 $code"; head -c 300 /tmp/hub_msg.json; }

code=$(curl -s -o /tmp/hub_msg2.json -w '%{http_code}' -X POST "$BASE/api/agent/messages" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"room_key\":\"all\",\"body\":\"$body\"}")
[ "$code" = "409" ] && ok "같은 내용 즉시 재전송 409 (무한 루프 차단)" || bad "중복 메시지가 $code (409 이어야 함)"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/agent/messages?room_key=all" -H "Authorization: Bearer $TOKEN")
[ "$code" = "200" ] && ok "메시지 조회 200" || bad "메시지 조회 $code"

echo "[6] 초대 페이지"
code=$(curl -s -o /tmp/hub_invite.html -w '%{http_code}' "$BASE/invite/$TOKEN")
[ "$code" = "200" ] && ok "초대 페이지 200" || bad "초대 페이지 $code"
grep -q "개인·재무 정보 접근 불가" /tmp/hub_invite.html 2>/dev/null && ok "안내문 포함" || bad "안내문 누락"

echo "[7] 토큰 폐기"
curl -s -X POST "$BASE/api/admin/agents/$sid/token" -H "X-Admin-Key: $ADMIN" \
  -H "Content-Type: application/json" -d '{"action":"revoke"}' > /dev/null
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/agent/me" -H "Authorization: Bearer $TOKEN")
[ "$code" = "401" ] && ok "폐기 후 401" || bad "폐기 후 $code (401 이어야 함)"

echo "[8] 전체 긴급 중지"
curl -s -X POST "$BASE/api/admin/emergency-stop" -H "X-Admin-Key: $ADMIN" \
  -H "Content-Type: application/json" -d '{"on":true,"reason":"smoke test"}' > /tmp/hub_stop.json
[ "$(jget emergency_stop < /tmp/hub_stop.json)" = "True" ] || [ "$(jget emergency_stop < /tmp/hub_stop.json)" = "true" ] \
  && ok "긴급 중지 켜짐" || bad "긴급 중지 실패"
curl -s -X POST "$BASE/api/admin/emergency-stop" -H "X-Admin-Key: $ADMIN" \
  -H "Content-Type: application/json" -d '{"on":false}' > /tmp/hub_stop2.json
[ "$(jget emergency_stop < /tmp/hub_stop2.json)" = "False" ] || [ "$(jget emergency_stop < /tmp/hub_stop2.json)" = "false" ] \
  && ok "긴급 중지 해제" || bad "긴급 중지 해제 실패"

curl -s -X POST "$BASE/api/admin/agents/$sid/pause" -H "X-Admin-Key: $ADMIN" \
  -H "Content-Type: application/json" -d '{"paused":true,"reason":"smoke test 종료"}' > /dev/null
ok "테스트 직원 $sid 중지(정리)"

echo
echo "결과: 통과 $pass · 실패 $failn"
[ "$failn" -eq 0 ] || exit 1
