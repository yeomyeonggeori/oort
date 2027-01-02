#!/usr/bin/env bash
# Isolated red proofs for SH-3a / #1955 (scripts/oort doctor).
#
# Fixture-driven: materialized env files live in a temp dir. The committed
# template under scripts/tests/fixtures/oort-doctor/ has no live secrets.
# Green on a stub is not evidence — every case below names the mutation.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
OORT="$REPO_ROOT/scripts/oort"
TEMPLATE="$SCRIPT_DIR/fixtures/oort-doctor/valid.env.template"
OVERLAY="$SCRIPT_DIR/fixtures/oort-doctor/doorbell-true.env.overlay"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/oort-doctor-test.XXXXXX")"
PG_CID=""
# #5606: removed by name, so a `docker run` that created the container and then
# failed to start it (no id printed) cannot leave a Created container behind.
PG_NAME="oort-doctor-pg-$$"
HTTP_PID=""
cleanup() {
  [ -n "$HTTP_PID" ] && kill "$HTTP_PID" >/dev/null 2>&1 || true
  # #5606: `--rm` does not help a forced removal — without `-v` the postgres
  # image's VOLUME outlives the container.
  docker rm -f -v "$PG_NAME" >/dev/null 2>&1 || true
  case "$SANDBOX" in "${TMPDIR:-/tmp}"/oort-doctor-test.*) rm -rf -- "$SANDBOX" ;; esac
}
trap cleanup EXIT INT TERM
cd "$REPO_ROOT"

CASES=0
fail() { echo "[oort-doctor-test] FAIL: $*" >&2; exit 1; }
pass() { CASES=$((CASES + 1)); echo "[oort-doctor-test] ok: $*"; }

[ -x "$OORT" ] || chmod +x "$OORT"
[ -f "$TEMPLATE" ] || fail "missing fixture template: $TEMPLATE"
command -v jq >/dev/null 2>&1 || fail "jq is required"
command -v openssl >/dev/null 2>&1 || fail "openssl is required"
command -v python3 >/dev/null 2>&1 || fail "python3 is required"

port_busy() {
  local port="$1"
  (exec 3<>"/dev/tcp/127.0.0.1/$port") >/dev/null 2>&1 && { exec 3>&- 3<&-; return 0; }
  return 1
}

# Only for ports this test never binds (the fixture env's web/api/centrifugo
# ports, which the doctor merely needs to find free). A port this test binds is
# assigned by whoever binds it — Docker for postgres, the kernel for the mock —
# never picked ahead: a docs gate running beside this one could pick the same
# free port and bind it first (#5623).
pick_port() {
  local port="$1" limit=$(($1 + 40))
  [ "$limit" -le 65536 ] || limit=65536
  while [ "$port" -lt "$limit" ]; do
    port_busy "$port" || { printf '%s' "$port"; return 0; }
    port=$((port + 1))
  done
  fail "no free port near $1"
}

# #5623: after teardown nothing may still listen on a port this run bound.
assert_ports_released() {
  local left="$*" still p i=0
  while [ -n "$left" ] && [ "$i" -lt 20 ]; do
    [ "$i" -eq 0 ] || sleep 0.1
    still=""
    for p in $left; do
      if port_busy "$p"; then still="$still $p"; fi
    done
    left="${still# }"
    i=$((i + 1))
  done
  [ -z "$left" ] || fail "a listener is still on port(s) ${left} after teardown"
}

validate_schema() {
  local file="$1"
  jq -e '
    (.summary | type == "object")
    and (.summary.pass | type == "number")
    and (.summary.fail | type == "number")
    and (.summary.skip | type == "number")
    and (.summary.verdict == "PASS" or .summary.verdict == "FAIL")
    and (.checks | type == "array")
    and (
      .checks | all(
        (.id | type == "string" and length > 0)
        and (.severity == "blocker" or .severity == "major" or .severity == "minor")
        and (.status == "pass" or .status == "fail" or .status == "skip" or .status == "info")
        and (.detail | type == "string")
        and (.fix | type == "string")
      )
    )
  ' "$file" >/dev/null
}

check_field() {
  local file="$1" id="$2" field="$3"
  # first() rather than `| head -1`: no reader that can exit before the writer
  # is done, so no SIGPIPE under pipefail (#5623). Details are one TSV line.
  jq -r --arg id "$id" --arg field "$field" '
    first(.checks[] | select(.id == $id) | .[$field])
  ' "$file"
}

has_check() {
  local file="$1" id="$2"
  jq -e --arg id "$id" '.checks[] | select(.id == $id)' "$file" >/dev/null
}

# Tokens are unique per run so the leak grep cannot match a committed literal.
TOKEN_PG="$(openssl rand -hex 12)"
TOKEN_APP="$(openssl rand -hex 12)"
TOKEN_RELAY="$(openssl rand -hex 12)"
TOKEN_WORKER="$(openssl rand -hex 12)"
TOKEN_NOTIFIER="$(openssl rand -hex 12)"
TOKEN_JWT="$(openssl rand -hex 12)"
TOKEN_CENT_TOKEN="$(openssl rand -hex 12)"
TOKEN_CENT_API="$(openssl rand -hex 12)"
TOKEN_CENT_PROXY="$(openssl rand -hex 12)"
TOKEN_PLINK="$(openssl rand -hex 12)"
# #2066 — 웹훅 마스터키 2종. 서로 다르고 JWT 와도 다르다: 같은 값이면
# doctor 가 이행 창 경고를 내므로 정상 경로 픽스처로 쓸 수 없다.
TOKEN_WHIN="$(openssl rand -hex 12)"
TOKEN_WHOUT="$(openssl rand -hex 12)"
TOKEN_OWNER="$(openssl rand -hex 12)"
WEB_PORT="$(pick_port 18088)"
API_PORT="$(pick_port 18080)"
CENT_PORT="$(pick_port 18000)"

materialize() {
  local dest="$1"
  python3 - "$TEMPLATE" "$dest" <<PY
import sys
src, dest = sys.argv[1], sys.argv[2]
text = open(src, encoding="utf-8").read()
repl = {
    "__TOKEN_PG__": "${TOKEN_PG}",
    "__TOKEN_APP__": "${TOKEN_APP}",
    "__TOKEN_RELAY__": "${TOKEN_RELAY}",
    "__TOKEN_WORKER__": "${TOKEN_WORKER}",
    "__TOKEN_NOTIFIER__": "${TOKEN_NOTIFIER}",
    "__TOKEN_JWT__": "${TOKEN_JWT}",
    "__TOKEN_CENT_TOKEN__": "${TOKEN_CENT_TOKEN}",
    "__TOKEN_CENT_API__": "${TOKEN_CENT_API}",
    "__TOKEN_CENT_PROXY__": "${TOKEN_CENT_PROXY}",
    "__TOKEN_PLINK__": "${TOKEN_PLINK}",
    "__TOKEN_WHIN__": "${TOKEN_WHIN}",
    "__TOKEN_WHOUT__": "${TOKEN_WHOUT}",
    "__TOKEN_OWNER__": "${TOKEN_OWNER}",
    "__TOKEN_WEB_PORT__": "${WEB_PORT}",
    "__TOKEN_API_PORT__": "${API_PORT}",
    "__TOKEN_CENT_PORT__": "${CENT_PORT}",
}
for k, v in repl.items():
    text = text.replace(k, v)
open(dest, "w", encoding="utf-8").write(text)
PY
  chmod 600 "$dest"
}

run_doctor() {
  # usage: run_doctor <env> <stdout> <stderr> [extra args...]
  local env="$1" stdout="$2" stderr="$3"
  shift 3
  set +e
  "$OORT" doctor --env "$env" "$@" >"$stdout" 2>"$stderr"
  echo $?
  set -e
}

assert_no_secret_leak() {
  local label="$1" file="$2"
  local token
  for token in \
    "$TOKEN_PG" "$TOKEN_APP" "$TOKEN_RELAY" "$TOKEN_WORKER" "$TOKEN_NOTIFIER" \
    "$TOKEN_JWT" "$TOKEN_CENT_TOKEN" "$TOKEN_CENT_API" "$TOKEN_CENT_PROXY" \
    "$TOKEN_PLINK" "$TOKEN_WHIN" "$TOKEN_WHOUT" "$TOKEN_OWNER"
  do
    if grep -F -- "$token" "$file" >/dev/null 2>&1; then
      fail "$label leaked secret token"
    fi
  done
}

VALID="$SANDBOX/valid.env"
materialize "$VALID"

# -----------------------------------------------------------------------------
# 1. valid fixture → PASS, stack checks skip, JSON schema, no secret leak
# -----------------------------------------------------------------------------
OUT="$SANDBOX/valid.json"
ERR="$SANDBOX/valid.err"
code="$(run_doctor "$VALID" "$OUT" "$ERR" --json)"
[ "$code" = "0" ] || fail "valid fixture exit $code (want 0); stderr=$(cat "$ERR")"
validate_schema "$OUT" || fail "valid fixture JSON schema"
verdict="$(jq -r '.summary.verdict' "$OUT")"
[ "$verdict" = "PASS" ] || fail "valid fixture verdict $verdict (want PASS)"
has_check "$OUT" env.bool.doorbell || fail "valid fixture missing env.bool.doorbell"
[ "$(check_field "$OUT" env.bool.doorbell status)" = "pass" ] || \
  fail "valid doorbell should pass when unset"
has_check "$OUT" env.bool.work_item_handoff || fail "valid fixture missing env.bool.work_item_handoff"
[ "$(check_field "$OUT" env.bool.work_item_handoff status)" = "pass" ] || \
  fail "valid work_item_handoff should pass when unset"
has_check "$OUT" env.platform_admin_emails || fail "missing env.platform_admin_emails"
[ "$(check_field "$OUT" env.platform_admin_emails status)" = "pass" ] || \
  fail "valid PLATFORM_ADMIN_EMAILS should pass"
has_check "$OUT" env.role_passwords || fail "missing env.role_passwords"
[ "$(check_field "$OUT" env.role_passwords status)" = "pass" ] || \
  fail "valid role passwords should pass"

for id in stack.compose_ps stack.healthz stack.agent_port stack.join_page stack.outbox stack.scheduler stack.work_item_follow stack.migrate_idempotency roles.momo_notifier; do
  has_check "$OUT" "$id" || fail "missing $id"
  [ "$(check_field "$OUT" "$id" status)" = "skip" ] || \
    fail "$id should skip when stack is down: $(check_field "$OUT" "$id" status)"
  detail="$(check_field "$OUT" "$id" detail)"
  fix="$(check_field "$OUT" "$id" fix)"
  printf '%s %s' "$detail" "$fix" | grep -qi 'compose up\|self_host_env\|기동\|not running\|스택' || \
    fail "$id skip lacks guidance: $detail / $fix"
done
assert_no_secret_leak "valid json" "$OUT"
assert_no_secret_leak "valid stderr" "$ERR"
pass "valid fixture PASS; stack checks skip with guidance; schema; no secret leak"

HUM="$SANDBOX/valid.human"
HUMERR="$SANDBOX/valid.human.err"
hcode="$(run_doctor "$VALID" "$HUM" "$HUMERR")"
[ "$hcode" = "0" ] || fail "valid human exit $hcode"
assert_no_secret_leak "valid human" "$HUM"
assert_no_secret_leak "valid human stderr" "$HUMERR"
pass "valid human output has no secret tokens"

# Generator does not backfill MOMO_LIVEKIT_NODE_IP on existing env (#1856).
NOLK="$SANDBOX/nolivekit.env"
awk 'index($0, "MOMO_LIVEKIT_NODE_IP=") != 1 { print }' "$VALID" >"$NOLK"
chmod 600 "$NOLK"
OUT="$SANDBOX/nolivekit.json"
ERR="$SANDBOX/nolivekit.err"
code="$(run_doctor "$NOLK" "$OUT" "$ERR" --json)"
[ "$code" = "0" ] || fail "missing LIVEKIT exit $code (want 0); stderr=$(cat "$ERR")"
[ "$(jq -r '.summary.verdict' "$OUT")" = "PASS" ] || fail "missing LIVEKIT should not FAIL verdict"
[ "$(check_field "$OUT" env.required_keys status)" = "pass" ] || \
  fail "LIVEKIT must not be a required-keys blocker"
[ "$(check_field "$OUT" env.livekit_node_ip status)" = "skip" ] || \
  fail "LIVEKIT missing should skip: $(check_field "$OUT" env.livekit_node_ip status)"
pass "MOMO_LIVEKIT_NODE_IP absent on old env is skip, not blocker"

# #2438 — claim env: MOMO_BOOTSTRAP_CLAIM=1 stands in for the password key.
CLAIM="$SANDBOX/claim.env"
awk '
  index($0, "MOMO_INITIAL_OWNER_PASSWORD=") == 1 { next }
  { print }
  END { print "MOMO_BOOTSTRAP_CLAIM=1" }
' "$VALID" >"$CLAIM"
chmod 600 "$CLAIM"
grep -Fxq 'MOMO_BOOTSTRAP_CLAIM=1' "$CLAIM" || fail "claim fixture missing claim key"
if grep -q '^MOMO_INITIAL_OWNER_PASSWORD=' "$CLAIM"; then
  fail "claim fixture still has password key"
fi
OUT="$SANDBOX/claim.json"
ERR="$SANDBOX/claim.err"
code="$(run_doctor "$CLAIM" "$OUT" "$ERR" --json)"
[ "$code" = "0" ] || fail "claim fixture exit $code (want 0); stderr=$(cat "$ERR")"
validate_schema "$OUT" || fail "claim fixture JSON schema"
[ "$(jq -r '.summary.verdict' "$OUT")" = "PASS" ] || \
  fail "claim fixture verdict $(jq -r '.summary.verdict' "$OUT") (want PASS)"
[ "$(check_field "$OUT" env.required_keys status)" = "pass" ] || \
  fail "claim env.required_keys $(check_field "$OUT" env.required_keys status) detail=$(check_field "$OUT" env.required_keys detail)"
printf '%s' "$(check_field "$OUT" env.required_keys detail)" | grep -Fq 'claim 키' || \
  fail "claim required_keys detail should name the swap: $(check_field "$OUT" env.required_keys detail)"
CLAIM_COUNT="$(jq -r '.checks[].id' "$OUT" | wc -l | tr -d '[:space:]')"
VALID_COUNT="$(jq -r '.checks[].id' "$SANDBOX/valid.json" | wc -l | tr -d '[:space:]')"
[ "$CLAIM_COUNT" = "$VALID_COUNT" ] || \
  fail "claim check id count ${CLAIM_COUNT} != valid ${VALID_COUNT}"
assert_no_secret_leak "claim json" "$OUT"
pass "claim fixture PASS env.required_keys (claim key in place of password); checks=$CLAIM_COUNT"

# Both keys → env.required_keys fail (ADR-0166).
BOTH="$SANDBOX/claim-and-password.env"
cp "$VALID" "$BOTH"
printf '\nMOMO_BOOTSTRAP_CLAIM=1\n' >>"$BOTH"
chmod 600 "$BOTH"
OUT="$SANDBOX/claim-and-password.json"
ERR="$SANDBOX/claim-and-password.err"
code="$(run_doctor "$BOTH" "$OUT" "$ERR" --json)"
[ "$code" = "2" ] || fail "claim+password doctor exit $code (want 2); stderr=$(cat "$ERR")"
[ "$(check_field "$OUT" env.required_keys status)" = "fail" ] || \
  fail "claim+password required_keys $(check_field "$OUT" env.required_keys status)"
printf '%s' "$(check_field "$OUT" env.required_keys detail)" | grep -Fq '상호 배타' || \
  fail "claim+password detail: $(check_field "$OUT" env.required_keys detail)"
pass "claim+password fixture → env.required_keys fail (ADR-0166)"

# -----------------------------------------------------------------------------
# 2. MOMO_DOORBELL_ENABLED=True → fail major, fix mentions lowercase true
# -----------------------------------------------------------------------------
DOORBELL="$SANDBOX/doorbell.env"
cp "$VALID" "$DOORBELL"
cat "$OVERLAY" >>"$DOORBELL"
chmod 600 "$DOORBELL"
OUT="$SANDBOX/doorbell.json"
ERR="$SANDBOX/doorbell.err"
code="$(run_doctor "$DOORBELL" "$OUT" "$ERR" --json)"
[ "$code" = "1" ] || fail "doorbell True exit $code (want 1 major-only); stderr=$(cat "$ERR")"
validate_schema "$OUT" || fail "doorbell JSON schema"
[ "$(jq -r '.summary.verdict' "$OUT")" = "FAIL" ] || fail "doorbell verdict not FAIL"
[ "$(check_field "$OUT" env.bool.doorbell status)" = "fail" ] || \
  fail "doorbell check status $(check_field "$OUT" env.bool.doorbell status)"
[ "$(check_field "$OUT" env.bool.doorbell severity)" = "major" ] || \
  fail "doorbell severity $(check_field "$OUT" env.bool.doorbell severity)"
fix="$(check_field "$OUT" env.bool.doorbell fix)"
printf '%s' "$fix" | grep -q 'true' || fail "doorbell fix must mention lowercase true: $fix"
printf '%s' "$fix" | grep -Eqi 'lowercase|소문자' || \
  fail "doorbell fix must say lowercase/소문자: $fix"
assert_no_secret_leak "doorbell json" "$OUT"
pass "doorbell True → fail(major), fix mentions lowercase true, exit 1"

# --strict promotes major to 2
code="$(run_doctor "$DOORBELL" "$SANDBOX/doorbell-strict.json" "$SANDBOX/doorbell-strict.err" --json --strict)"
[ "$code" = "2" ] || fail "--strict doorbell exit $code (want 2)"
pass "--strict promotes major to exit 2"

# hosted-delivery / work-item handoff / unfurl misspellings from the same overlay
[ "$(check_field "$OUT" env.bool.hosted_delivery status)" = "fail" ] || \
  fail "hosted_delivery True should fail"
[ "$(check_field "$OUT" env.bool.work_item_handoff status)" = "fail" ] || \
  fail "work_item_handoff True should fail"
[ "$(check_field "$OUT" env.bool.work_item_from_run status)" = "fail" ] || \
  fail "work_item_from_run True should fail"
[ "$(check_field "$OUT" env.bool.unfurl status)" = "fail" ] || \
  fail "unfurl=yes should fail"
pass "hosted_delivery True, work_item_handoff True, and unfurl=yes also fail"

# Sticker sets (#8090): the switch takes only lowercase true, and a block entry that blocks nothing is a failure.
STICKERS="$SANDBOX/stickers.env"
for row in 'True|cats/3|fail|pass' 'true|cats/3, dog-s/12|pass|pass' 'true|cats/3,cats-4|pass|fail' 'true|Cats/3|pass|fail' 'true|cats/03|pass|fail' '||pass|pass'; do
  IFS='|' read -r switch blocked want_switch want_blocked <<<"$row"
  cp "$VALID" "$STICKERS"
  printf '\nMOMO_STICKER_SETS_ENABLED=%s\nMOMO_STICKERS_BLOCKED=%s\n' "$switch" "$blocked" >>"$STICKERS"
  chmod 600 "$STICKERS"
  run_doctor "$STICKERS" "$SANDBOX/stickers.json" "$SANDBOX/stickers.err" --json >/dev/null
  [ "$(check_field "$SANDBOX/stickers.json" env.bool.sticker_sets status)" = "$want_switch" ] || fail "sticker switch: $row"
  [ "$(check_field "$SANDBOX/stickers.json" env.stickers_blocked status)" = "$want_blocked" ] || fail "sticker blocks: $row"
done
pass "sticker switch and block list are read the way the server reads them"

# Positive control: lowercase MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true passes (#6564)
HANDOFF_ON="$SANDBOX/handoff-on.env"
cp "$VALID" "$HANDOFF_ON"
printf '\nMOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true\n' >>"$HANDOFF_ON"
chmod 600 "$HANDOFF_ON"
OUT_HO="$SANDBOX/handoff-on.json"
ERR_HO="$SANDBOX/handoff-on.err"
code="$(run_doctor "$HANDOFF_ON" "$OUT_HO" "$ERR_HO" --json)"
[ "$code" = "0" ] || fail "handoff=true doctor exit $code (want 0); stderr=$(cat "$ERR_HO")"
[ "$(check_field "$OUT_HO" env.bool.work_item_handoff status)" = "pass" ] || \
  fail "handoff=true status $(check_field "$OUT_HO" env.bool.work_item_handoff status)"
pass "MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true passes env.bool.work_item_handoff"

# -----------------------------------------------------------------------------
# 3. PLATFORM_ADMIN_EMAILS removed → fail blocker, exit 2
# -----------------------------------------------------------------------------
NOADMIN="$SANDBOX/noadmin.env"
awk 'index($0, "PLATFORM_ADMIN_EMAILS=") != 1 { print }' "$VALID" >"$NOADMIN"
chmod 600 "$NOADMIN"
grep -q '^PLATFORM_ADMIN_EMAILS=' "$NOADMIN" && fail "overlay did not drop PLATFORM_ADMIN_EMAILS"
OUT="$SANDBOX/noadmin.json"
ERR="$SANDBOX/noadmin.err"
code="$(run_doctor "$NOADMIN" "$OUT" "$ERR" --json)"
[ "$code" = "2" ] || fail "missing PLATFORM_ADMIN_EMAILS exit $code (want 2); stderr=$(cat "$ERR")"
validate_schema "$OUT" || fail "noadmin JSON schema"
[ "$(jq -r '.summary.verdict' "$OUT")" = "FAIL" ] || fail "noadmin verdict not FAIL"
[ "$(check_field "$OUT" env.platform_admin_emails status)" = "fail" ] || \
  fail "platform_admin_emails status $(check_field "$OUT" env.platform_admin_emails status)"
[ "$(check_field "$OUT" env.platform_admin_emails severity)" = "blocker" ] || \
  fail "platform_admin_emails severity $(check_field "$OUT" env.platform_admin_emails severity)"
assert_no_secret_leak "noadmin json" "$OUT"
pass "PLATFORM_ADMIN_EMAILS removed → fail(blocker), exit 2"

# -----------------------------------------------------------------------------
# 3b. #2066 / ADR-0004 증보 4 — env.webhook_master_keys 의 네 분기.
#     ① 두 키 미설정        → blocker fail, exit 2 (api 가 기동하지 않는 상태)
#     ② 두 키 동일·JWT 아님 → blocker fail, exit 2 (회전이 두 방향을 합쳤다)
#     ③ 두 키 == JWT        → minor info + verdict PASS + exit 0 (D2(a) 이행 창)
#     ④ PROVIDER_LINK == 웹훅 키 → blocker fail, exit 2 (boot_error 와 동형)
#     SELF_HOST.md §시크릿 회전이 ③의 출력·판정·종료코드를 문장으로 단정하고,
#     모든 업그레이드 설치가 반드시 ③을 지나간다 — 그래서 여기서 잰다.
# -----------------------------------------------------------------------------
webhook_env() {
  # usage: webhook_env <dest> <ingress-value|-> <outbound-value|-> [plink-value]
  local dest="$1" ingress="$2" outbound="$3" plink="${4:-}"
  awk -v ing="$ingress" -v out="$outbound" -v pl="$plink" '
    index($0, "WEBHOOK_INGRESS_MASTER_KEY=") == 1 {
      if (ing != "-") { print "WEBHOOK_INGRESS_MASTER_KEY=" ing }
      next
    }
    index($0, "OUTBOUND_WEBHOOK_MASTER_KEY=") == 1 {
      if (out != "-") { print "OUTBOUND_WEBHOOK_MASTER_KEY=" out }
      next
    }
    index($0, "PROVIDER_LINK_MASTER_KEY=") == 1 && pl != "" {
      print "PROVIDER_LINK_MASTER_KEY=" pl
      next
    }
    { print }
  ' "$VALID" >"$dest"
  chmod 600 "$dest"
}

assert_webhook_case() {
  # usage: assert_webhook_case <label> <env> <want-exit> <want-status> <want-severity> <needle>
  local label="$1" env="$2" want_exit="$3" want_status="$4" want_sev="$5" needle="$6"
  local out="$SANDBOX/${label}.json" err="$SANDBOX/${label}.err" code status sev detail fix
  code="$(run_doctor "$env" "$out" "$err" --json)"
  validate_schema "$out" || fail "$label JSON schema"
  [ "$code" = "$want_exit" ] || \
    fail "$label exit $code (want $want_exit); stderr=$(cat "$err")"
  status="$(check_field "$out" env.webhook_master_keys status)"
  sev="$(check_field "$out" env.webhook_master_keys severity)"
  detail="$(check_field "$out" env.webhook_master_keys detail)"
  fix="$(check_field "$out" env.webhook_master_keys fix)"
  [ "$status" = "$want_status" ] || fail "$label status $status (want $want_status); detail=$detail"
  [ "$sev" = "$want_sev" ] || fail "$label severity $sev (want $want_sev)"
  printf '%s %s' "$detail" "$fix" | grep -Fq "$needle" || \
    fail "$label detail/fix lacks '$needle': $detail / $fix"
  # exactly one record for this id, whichever branch fired
  local n
  n="$(jq -r '[.checks[] | select(.id == "env.webhook_master_keys")] | length' "$out")"
  [ "$n" = "1" ] || fail "$label emitted $n env.webhook_master_keys records (want 1)"
  assert_no_secret_leak "$label json" "$out"
  assert_no_secret_leak "$label stderr" "$err"
}

# ① 두 키 미설정 → blocker fail, exit 2. (env.required_keys 도 함께 붉어지지만,
#    여기서 재는 것은 「api 가 기동을 거부하는 상태를 doctor 가 같은 계급으로
#    드러내고, 문장이 백필 명령을 들고 있는가」다.)
webhook_env "$SANDBOX/whk-missing.env" - -
assert_webhook_case whk-missing "$SANDBOX/whk-missing.env" 2 fail blocker 'ensure-managed-keys'
grep -q '^WEBHOOK_INGRESS_MASTER_KEY=' "$SANDBOX/whk-missing.env" && fail "① fixture still has the key"
pass "① 웹훅 마스터키 2종 미설정 → env.webhook_master_keys fail(blocker), exit 2, 백필 명령 포함"

# ② 두 키가 서로 같고 JWT 와 다름 → blocker fail, exit 2 (api boot_error 와 동형)
TOKEN_WHSAME="$(openssl rand -hex 12)"
webhook_env "$SANDBOX/whk-same.env" "$TOKEN_WHSAME" "$TOKEN_WHSAME"
assert_webhook_case whk-same "$SANDBOX/whk-same.env" 2 fail blocker '같은 값'
if grep -F -- "$TOKEN_WHSAME" "$SANDBOX/whk-same.json" "$SANDBOX/whk-same.err" >/dev/null 2>&1; then
  fail "② leaked the shared master key value"
fi
pass "② 웹훅 마스터키 2종이 서로 같고 JWT 와 다름 → fail(blocker), exit 2, 값 비출력"

# ③ 두 키 == JWT (백필 직후 = 모든 업그레이드 설치가 지나는 상태) → minor info,
#    verdict PASS, exit 0. SELF_HOST.md 가 문장으로 단정하는 그 출력.
webhook_env "$SANDBOX/whk-jwt.env" "$TOKEN_JWT" "$TOKEN_JWT"
assert_webhook_case whk-jwt "$SANDBOX/whk-jwt.env" 0 info minor '회전 권고'
[ "$(jq -r '.summary.verdict' "$SANDBOX/whk-jwt.json")" = "PASS" ] || \
  fail "③ 이행 창 verdict $(jq -r '.summary.verdict' "$SANDBOX/whk-jwt.json") (want PASS)"
[ "$(jq -r '[.checks[] | select(.status == "fail")] | length' "$SANDBOX/whk-jwt.json")" = "0" ] || \
  fail "③ 이행 창에서 다른 검사가 붉어졌다: $(jq -r '[.checks[] | select(.status == "fail") | .id] | join(",")' "$SANDBOX/whk-jwt.json")"
pass "③ 두 키 == JWT_HMAC (D2(a) 이행 창) → minor info, verdict PASS, exit 0"

# ④ PROVIDER_LINK_MASTER_KEY 가 웹훅 키를 재사용 → blocker fail, exit 2.
#    api SettingsConfig::boot_error 가 거부하는 조합이므로 doctor 도 blocker 다.
webhook_env "$SANDBOX/whk-plink.env" "$TOKEN_WHIN" "$TOKEN_WHOUT" "$TOKEN_WHIN"
grep -Fxq "PROVIDER_LINK_MASTER_KEY=${TOKEN_WHIN}" "$SANDBOX/whk-plink.env" || \
  fail "④ fixture did not alias PROVIDER_LINK_MASTER_KEY to the ingress key"
assert_webhook_case whk-plink "$SANDBOX/whk-plink.env" 2 fail blocker 'PROVIDER_LINK_MASTER_KEY'
pass "④ PROVIDER_LINK_MASTER_KEY == 웹훅 마스터키 → fail(blocker), exit 2 (boot_error 동형)"

# #7223 (#6665 검수) — env.model_vault_internal_auth_key: 없음 · 빈 값은 경고(minor info),
# PROVIDER_LINK_MASTER_KEY 재사용은 blocker fail, 값은 출력에 넣지 않는다.
TOKEN_MVAUTH="$(openssl rand -hex 24)"
mvauth_env() {
  # usage: mvauth_env <dest> <key-value|->
  local dest="$1" val="$2"
  awk -v v="$val" '{ print } END { if (v != "-") print "MODEL_VAULT_INTERNAL_AUTH_KEY=" v }' \
    "$VALID" >"$dest"
  chmod 600 "$dest"
}
assert_mvauth_case() {
  # usage: assert_mvauth_case <label> <env> <want-exit|*> <want-status> <want-severity>
  local label="$1" env="$2" want_exit="$3" want_status="$4" want_sev="$5"
  local out="$SANDBOX/${label}.json" err="$SANDBOX/${label}.err" code status sev
  code="$(run_doctor "$env" "$out" "$err" --json)"
  validate_schema "$out" || fail "$label JSON schema"
  [ "$want_exit" = "*" ] || [ "$code" = "$want_exit" ] || fail "$label exit $code (want $want_exit); stderr=$(cat "$err")"
  status="$(check_field "$out" env.model_vault_internal_auth_key status)"
  sev="$(check_field "$out" env.model_vault_internal_auth_key severity)"
  [ "$status" = "$want_status" ] || fail "$label status $status (want $want_status)"
  [ "$sev" = "$want_sev" ] || fail "$label severity $sev (want $want_sev)"
  if grep -F -- "$TOKEN_MVAUTH" "$out" "$err" >/dev/null; then
    fail "$label leaked the MODEL_VAULT_INTERNAL_AUTH_KEY value"
  fi
  assert_no_secret_leak "$label json" "$out"
}
assert_mvauth_case mvauth-absent "$VALID" 0 info minor
mvauth_env "$SANDBOX/mvauth-empty.env" ""
assert_mvauth_case mvauth-empty "$SANDBOX/mvauth-empty.env" '*' info minor
mvauth_env "$SANDBOX/mvauth-ok.env" "$TOKEN_MVAUTH"
assert_mvauth_case mvauth-ok "$SANDBOX/mvauth-ok.env" 0 pass minor
mvauth_env "$SANDBOX/mvauth-plink.env" "$TOKEN_PLINK"
assert_mvauth_case mvauth-plink "$SANDBOX/mvauth-plink.env" '*' fail blocker
pass "#7223 MODEL_VAULT_INTERNAL_AUTH_KEY 없음 · 빈 값 → minor info, 마스터 키 재사용 → blocker fail, 값 비유입"

# ⑤~⑧ #3947 / ADR-0205 D1·D2 — env.github_app_master_key (정확히 1 레코드).
TOKEN_GHAPP="$(openssl rand -hex 12)"
github_env() {
  # usage: github_env <dest> <key-value|-> [<MOMO_PUBLIC_BASE_URL value>]
  local dest="$1" val="$2" base="${3:-}"
  awk -v v="$val" -v b="$base" '
    { print }
    END {
      if (v != "-") print "GITHUB_APP_MASTER_KEY=" v
      if (b != "") print "MOMO_PUBLIC_BASE_URL=" b
    }
  ' "$VALID" >"$dest"
  chmod 600 "$dest"
}
assert_github_case() {
  # usage: assert_github_case <label> <env> <want-exit> <want-status> <want-severity> <needle>
  local label="$1" env="$2" want_exit="$3" want_status="$4" want_sev="$5" needle="$6"
  local out="$SANDBOX/${label}.json" err="$SANDBOX/${label}.err" code status sev detail fix n
  code="$(run_doctor "$env" "$out" "$err" --json)"
  validate_schema "$out" || fail "$label JSON schema"
  # "*" = exit not under test: a public origin makes public.* probes hit the
  # (unreachable) fake domain, which is unrelated to this record.
  [ "$want_exit" = "*" ] || [ "$code" = "$want_exit" ] || fail "$label exit $code (want $want_exit); stderr=$(cat "$err")"
  status="$(check_field "$out" env.github_app_master_key status)"
  sev="$(check_field "$out" env.github_app_master_key severity)"
  detail="$(check_field "$out" env.github_app_master_key detail)"
  fix="$(check_field "$out" env.github_app_master_key fix)"
  [ "$status" = "$want_status" ] || fail "$label status $status (want $want_status); detail=$detail"
  [ "$sev" = "$want_sev" ] || fail "$label severity $sev (want $want_sev)"
  printf '%s %s' "$detail" "$fix" | grep -Fq "$needle" || \
    fail "$label detail/fix lacks '$needle': $detail / $fix"
  n="$(jq -r '[.checks[] | select(.id == "env.github_app_master_key")] | length' "$out")"
  [ "$n" = "1" ] || fail "$label emitted $n env.github_app_master_key records (want 1)"
  if grep -F -- "$TOKEN_GHAPP" "$out" "$err" >/dev/null; then
    fail "$label leaked the GITHUB_APP_MASTER_KEY value"
  fi
  assert_no_secret_leak "$label json" "$out"
}
# ⑤ 키 없음 → minor info(PASS 판정 유지, exit 0), 503 문구 + 공개 주소 문구.
assert_github_case gh-absent "$VALID" 0 info minor '공개 주소가 없어 GitHub 알림을 받을 수 없어요'
printf '%s' "$(check_field "$SANDBOX/gh-absent.json" env.github_app_master_key detail)" | grep -Fq 'GitHub 알림 표면 503' || \
  fail "⑤ absent detail lacks 503 wording"
pass "⑤ GITHUB_APP_MASTER_KEY 없음 → minor info, 503 + 공개 주소 문구, exit 0"
# ⑥ 키 있음 + 공개 HTTPS 없음 → info, 같은 문장, 값 비유입.
github_env "$SANDBOX/gh-nopublic.env" "$TOKEN_GHAPP"
assert_github_case gh-nopublic "$SANDBOX/gh-nopublic.env" 0 info minor '공개 주소가 없어 GitHub 알림을 받을 수 없어요'
pass "⑥ 키 있음 + 공개 HTTPS 없음 → minor info, 값 비유입"
# ⑦ 키 있음 + 공개 HTTPS(MOMO_PUBLIC_BASE_URL, api 와 같은 규칙) → pass.
github_env "$SANDBOX/gh-public.env" "$TOKEN_GHAPP" "https://chat.example.test"
assert_github_case gh-public "$SANDBOX/gh-public.env" "*" pass minor '공개 HTTPS 주소(MOMO_PUBLIC_BASE_URL) 있음'
# api 가 무시하는 값(http, 상대 경로)은 doctor 도 "공개 주소 없음"으로 본다 — 거짓 안심 금지.
for bad in "http://chat.example.test" "chat.example.test" "https://"; do
  github_env "$SANDBOX/gh-badbase.env" "$TOKEN_GHAPP" "$bad"
  assert_github_case gh-badbase "$SANDBOX/gh-badbase.env" 0 info minor '공개 주소가 없어 GitHub 알림을 받을 수 없어요'
done
pass "⑦ 키 있음 + 공개 HTTPS(MOMO_PUBLIC_BASE_URL) → pass, http/비절대/호스트 없음은 공개 주소 없음"
# ⑧ 다른 마스터키 재사용 → blocker fail, exit 2 (config.rs 재사용 거부와 동형).
for reuse in "$TOKEN_JWT:JWT_HMAC" "$TOKEN_PLINK:PROVIDER_LINK_MASTER_KEY" "$TOKEN_WHIN:WEBHOOK_INGRESS_MASTER_KEY" "$TOKEN_WHOUT:OUTBOUND_WEBHOOK_MASTER_KEY"; do
  github_env "$SANDBOX/gh-reuse.env" "${reuse%%:*}"
  assert_github_case "gh-reuse-${reuse##*:}" "$SANDBOX/gh-reuse.env" 2 fail blocker "${reuse##*:}"
done
pass "⑧ GITHUB_APP_MASTER_KEY 가 JWT·PROVIDER_LINK·웹훅 두 키 중 하나를 재사용 → fail(blocker), exit 2"

# -----------------------------------------------------------------------------
# 4. role password ≠ DATABASE_URL → fail blocker
# -----------------------------------------------------------------------------
MISMATCH="$SANDBOX/mismatch.env"
awk -v newpass="mismatch-${TOKEN_APP}" '
  index($0, "MOMO_APP_DATABASE_URL=") == 1 {
    sub(/momo_app:[^@]+@/, "momo_app:" newpass "@")
  }
  { print }
' "$VALID" >"$MISMATCH"
chmod 600 "$MISMATCH"
OUT="$SANDBOX/mismatch.json"
ERR="$SANDBOX/mismatch.err"
code="$(run_doctor "$MISMATCH" "$OUT" "$ERR" --json)"
[ "$code" = "2" ] || fail "password mismatch exit $code (want 2); stderr=$(cat "$ERR")"
validate_schema "$OUT" || fail "mismatch JSON schema"
[ "$(check_field "$OUT" env.role_passwords status)" = "fail" ] || \
  fail "role_passwords status $(check_field "$OUT" env.role_passwords status)"
[ "$(check_field "$OUT" env.role_passwords severity)" = "blocker" ] || \
  fail "role_passwords severity $(check_field "$OUT" env.role_passwords severity)"
assert_no_secret_leak "mismatch json" "$OUT"
# the mutated URL password must also stay out of the report
if grep -F -- "mismatch-${TOKEN_APP}" "$OUT" "$ERR" >/dev/null 2>&1; then
  fail "mismatch password leaked"
fi
pass "role password ≠ DATABASE_URL → fail(blocker), exit 2"

# Unknown stamp → exit 1 and still emit JSON (no JSON-less oort_die).
UNK="$SANDBOX/unknown-platform.env"
cp "$VALID" "$UNK"
printf '\nMOMO_SELF_HOST_PLATFORM=not-a-platform\n' >>"$UNK"
chmod 600 "$UNK"
OUT="$SANDBOX/unknown-platform.json"
ERR="$SANDBOX/unknown-platform.err"
code="$(run_doctor "$UNK" "$OUT" "$ERR" --json)"
[ "$code" = "1" ] || fail "unknown platform exit $code (want 1); stderr=$(cat "$ERR") stdout=$(head -c 200 "$OUT")"
[ -s "$OUT" ] || fail "unknown platform emitted no JSON"
validate_schema "$OUT" || fail "unknown platform JSON schema: $(head -c 400 "$OUT")"
[ "$(check_field "$OUT" env.platform status)" = "fail" ] || \
  fail "unknown platform env.platform status=$(check_field "$OUT" env.platform status) detail=$(check_field "$OUT" env.platform detail)"
UNK_COUNT="$(jq -r '.checks[].id' "$OUT" | wc -l | tr -d '[:space:]')"
[ "$UNK_COUNT" = "45" ] || \
  fail "unknown platform check id count ${UNK_COUNT} != 45 (env.platform extra on the normal 44)"
if grep -F -- "$TOKEN_PG" "$OUT" "$ERR" >/dev/null; then
  fail "unknown platform leaked password"
fi
pass "unknown MOMO_SELF_HOST_PLATFORM → exit 1 + JSON env.platform fail; 44 ids"

# -----------------------------------------------------------------------------
# 5. outbox oracle: push_candidate|pending is non-failing without a push relay
#    (fixture TSV / mocked query — no live postgres). Other kinds unchanged.
# -----------------------------------------------------------------------------
# shellcheck source=../lib/oort_doctor.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/oort_doctor.sh"

OUTBOX_PUSH_PENDING="$(printf 'push_candidate\tpending\t5\nbroadcast\tdone\t5\n')"

oort_doctor_classify_outbox 0 <<EOF
$OUTBOX_PUSH_PENDING
EOF
[ "$OORT_DOCTOR_OUTBOX_STATUS" = "info" ] || \
  fail "push_candidate|pending + no relay want info, got $OORT_DOCTOR_OUTBOX_STATUS"
printf '%s' "$OORT_DOCTOR_OUTBOX_DETAIL" | grep -Eq '5|pending' || \
  fail "no-relay info detail must name the pending count: $OORT_DOCTOR_OUTBOX_DETAIL"
printf '%s' "$OORT_DOCTOR_OUTBOX_DETAIL" | grep -Eqi 'push relay|push-relay|PUSH_RELAY|docker-compose.push' || \
  fail "no-relay info detail must state the rule: $OORT_DOCTOR_OUTBOX_DETAIL"
pass "push_candidate|pending + no relay → info (detail names count)"

oort_doctor_classify_outbox 1 <<EOF
$OUTBOX_PUSH_PENDING
EOF
[ "$OORT_DOCTOR_OUTBOX_STATUS" = "fail" ] || \
  fail "push_candidate|pending + relay configured want fail, got $OORT_DOCTOR_OUTBOX_STATUS"
pass "push_candidate|pending + relay configured → fail"

oort_doctor_classify_outbox 0 <<EOF
$(printf 'broadcast\tpending\t2\n')
EOF
[ "$OORT_DOCTOR_OUTBOX_STATUS" = "fail" ] || \
  fail "broadcast|pending without relay must still fail, got $OORT_DOCTOR_OUTBOX_STATUS"
pass "other kinds keep failing when not done"

# Env/compose facts: overlay keys from infra/rust/push-relay.env.example
OORT_DOCTOR_ENV_NORM="$(mktemp "$SANDBOX/env-norm.XXXXXX")"
export OORT_DOCTOR_ENV_NORM
oort_doctor_load_env "$VALID"
if oort_doctor_push_relay_configured ""; then
  fail "valid fixture must not look like a configured push relay"
fi
pass "self-host env without overlay keys → push relay not configured"

RELAY_ENV="$SANDBOX/with-push-relay.env"
cp "$VALID" "$RELAY_ENV"
printf '\nPUSH_RELAY_URL=http://push-relay:28195/v1/push\n' >>"$RELAY_ENV"
chmod 600 "$RELAY_ENV"
oort_doctor_load_env "$RELAY_ENV"
if ! oort_doctor_push_relay_configured ""; then
  fail "PUSH_RELAY_URL must count as push relay configured"
fi
pass "PUSH_RELAY_URL set → push relay configured"

if ! oort_doctor_push_relay_configured "$(printf 'api running healthy\npush-relay running healthy\n')"; then
  fail "compose service push-relay must count as configured"
fi
oort_doctor_load_env "$VALID"
if ! oort_doctor_push_relay_configured "$(printf 'notifier running healthy\n')"; then
  fail "compose service notifier must count as configured"
fi
pass "compose push-relay/notifier services → push relay configured"

# -----------------------------------------------------------------------------
# 6. status is live (SH-3b): doctor reuse + image object, not a stub
# -----------------------------------------------------------------------------
set +e
"$OORT" status --env "$VALID" --json >"$SANDBOX/status.out" 2>"$SANDBOX/status.err"
sc=$?
set -e
[ "$sc" = "0" ] || fail "status live exit $sc (want 0); stderr=$(cat "$SANDBOX/status.err")"
validate_schema "$SANDBOX/status.out" || fail "status --json schema"
jq -e '.image.state == "local"' "$SANDBOX/status.out" >/dev/null || \
  fail "status --json missing local image.state: $(head -c 200 "$SANDBOX/status.out")"
if grep -q 'SH-3b에서' "$SANDBOX/status.err" "$SANDBOX/status.out"; then
  fail "status still a stub"
fi
assert_no_secret_leak "status json" "$SANDBOX/status.out"
assert_no_secret_leak "status stderr" "$SANDBOX/status.err"
pass "status is live (doctor reuse + image); not a stub"

# -----------------------------------------------------------------------------
# 7. T2 stack.* v2 (local PG URL + HTTP origin fixture)
# -----------------------------------------------------------------------------
command -v docker >/dev/null 2>&1 || fail "docker is required for T2 doctor proofs"
docker info >/dev/null 2>&1 || fail "docker daemon is required for T2 doctor proofs"
# shellcheck source=../lib/oort_common.sh
# shellcheck disable=SC1091
OORT_ROOT="$REPO_ROOT"
export OORT_ROOT
. "$REPO_ROOT/scripts/lib/oort_doctor.sh"
. "$REPO_ROOT/scripts/lib/oort_common.sh"

EXPECTED_MIG="$(oort_doctor_expected_migration_count)"
printf '%s' "$EXPECTED_MIG" | grep -Eq '^[1-9][0-9]*$' || \
  fail "expected migration count is not a positive integer: ${EXPECTED_MIG}"
MIG_INFO="$SANDBOX/migrate-files.tsv"
: >"$MIG_INFO"
OORT_DOCTOR_CHECKS="$MIG_INFO"
saved_root="$OORT_ROOT"
OORT_ROOT="$SANDBOX/no-mig-root"
mkdir -p "$OORT_ROOT"
mig_n="$(oort_doctor_expected_migration_count)"
OORT_ROOT="$saved_root"
unset OORT_DOCTOR_CHECKS
[ "$mig_n" = "0" ] || fail "missing migrations dir count want 0 got ${mig_n}"
grep -Fq 'stack.migrate_files' "$MIG_INFO" || fail "missing dir did not record stack.migrate_files"
grep -Fq 'migrations dir 없음' "$MIG_INFO" || fail "missing dir info reason: $(cat "$MIG_INFO")"
pass "missing migrations dir → info (not silent 0)"
SQL_FN="$(oort_doctor_migrate_idempotency_sql "$EXPECTED_MIG")"
printf '%s' "$SQL_FN" | grep -Fq 'schema_migrations' || \
  fail "migrate SQL does not observe schema_migrations: $SQL_FN"
printf '%s' "$SQL_FN" | grep -Eq '^SELECT 1;?$' && \
  fail "migrate SQL is a tautology SELECT 1"

T1_IDS="$SANDBOX/t1.ids"
jq -r '.checks[].id' "$SANDBOX/status.out" | sort >"$T1_IDS"
# status --json includes the same checks as doctor plus image; ids come from doctor.
# Normal case is 38 (#2066 added env.webhook_master_keys, #3947 env.github_app_master_key, #4214 stack.scheduler, #6564 env.bool.work_item_handoff, #7223 env.model_vault_internal_auth_key, #8071 env.bool.work_item_from_run + stack.work_item_follow brought it to 40, #4253 stack.join_page + public.join_page to 42, #8090 env.bool.sticker_sets + env.stickers_blocked to 44). 45 is not the happy path:
#   - stack.migrate_files (info) when server/Migrations and /opt/momo/migrations
#     are both missing (see the missing-dir probe above)
#   - env.platform (fail) when MOMO_SELF_HOST_PLATFORM is not a platform_profiles row
T1_COUNT="$(wc -l <"$T1_IDS" | tr -d '[:space:]')"
[ "$T1_COUNT" = "44" ] || fail "T1 check id count ${T1_COUNT} != 44 (normal case)"

# #5623: Docker assigns the postgres host port at `docker run` and the mock
# binds port 0 below. Both used to be picked here by probing, seconds before the
# bind, so a docs gate running beside this one picked the same free 25432/18765
# and took it first.
PG_CID="$(docker run -d --rm --name "$PG_NAME" \
  --label "com.momo.gate-run=${LOCAL_GATE_RUN_ID:-manual-$$}" \
  -e POSTGRES_USER=momo \
  -e POSTGRES_PASSWORD="$TOKEN_PG" \
  -e POSTGRES_DB=momo \
  -p "127.0.0.1::5432" \
  postgres:18)"
PG_PORT="$(docker port "$PG_CID" 5432/tcp)"
PG_PORT="${PG_PORT%%$'\n'*}"
PG_PORT="${PG_PORT##*:}"
[[ "$PG_PORT" =~ ^[0-9]+$ ]] || fail "T2 doctor postgres host port unreadable: ${PG_PORT}"
i=0
while [ "$i" -lt 40 ]; do
  docker exec "$PG_CID" pg_isready -U momo >/dev/null 2>&1 && break
  i=$((i + 1))
  sleep 1
done
docker exec "$PG_CID" pg_isready -U momo >/dev/null 2>&1 || fail "T2 doctor postgres not ready"
T2_URL="postgres://momo:${TOKEN_PG}@127.0.0.1:${PG_PORT}/momo"

docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 <<SQL
CREATE TABLE outbox (
  kind text NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_acquired_at timestamptz
);
-- the two tables stack.scheduler reads (only the columns its query names)
CREATE TABLE workspace (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deleted_at timestamptz
);
CREATE TABLE scheduled_message (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id),
  status text NOT NULL,
  failure_reason text,
  send_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- the table stack.work_item_follow reads (only the columns its query names)
CREATE TABLE work_item_follow_signal (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 0
);
CREATE TABLE schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE ROLE momo_notifier LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
SQL
# The runtime bootstrap grants these two verbs dynamically. No other table or verb follows.
role_sql="$(oort_doctor_notifier_role_sql)"
verdicts="$(docker exec -i "$PG_CID" psql -U momo -d momo -XqAt -v ON_ERROR_STOP=1 <<SQL
BEGIN;
CREATE TABLE hosted_channel_call_policy (id uuid);
GRANT SELECT ON hosted_channel_call_policy TO momo_notifier;
GRANT INSERT ON work_item_follow_signal TO momo_notifier;
$role_sql
GRANT SELECT ON work_item_follow_signal TO momo_notifier;
$role_sql
REVOKE SELECT ON work_item_follow_signal FROM momo_notifier;
GRANT SELECT ON scheduled_message TO momo_notifier;
$role_sql
ROLLBACK;
SQL
)"
[ "$verdicts" = "$(printf 'ok\nextra\nextra')" ] || fail "notifier grant verdicts: $verdicts"
pass "only the two dynamic notifier grants pass the role check"

MIG_SQL="$SANDBOX/schema_migrations.sql"
{
  echo "BEGIN;"
  find "$REPO_ROOT/server/Migrations" -maxdepth 1 -name '[0-9][0-9][0-9]_*.sql' \
    | sort | while IFS= read -r f; do
    printf "INSERT INTO schema_migrations(version) VALUES ('%s');\n" "$(basename "$f")"
  done
  echo "COMMIT;"
} >"$MIG_SQL"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 <"$MIG_SQL" >/dev/null
APPLIED_N="$(docker exec -i "$PG_CID" psql -U momo -d momo -At -c "SELECT count(*)::text FROM schema_migrations;")"
[ "$APPLIED_N" = "$EXPECTED_MIG" ] || \
  fail "seeded schema_migrations count ${APPLIED_N} != expected ${EXPECTED_MIG}"

# #2205: the mock also answers the public WebSocket upgrade the way Centrifugo
# v6 does — 101 when Origin is in allowed_origins, 403 when it is not, and 101
# when NO Origin is sent (the blind spot the old doctor probe sat in). Its
# allowlist and /healthz shape are read per request from MOCK_CONFIG, and every
# upgrade's Origin (or <none>) is appended to MOCK_ORIGIN_LOG.
MOCK_CONFIG="$SANDBOX/mock-config.json"
MOCK_ORIGIN_LOG="$SANDBOX/mock-origins.log"
# #5623: the mock binds port 0 and writes the port the kernel gave it here.
MOCK_PORT_FILE="$SANDBOX/mock.port"
: >"$MOCK_ORIGIN_LOG"
python3 - "$MOCK_PORT_FILE" "$EXPECTED_MIG" "$MOCK_CONFIG" "$MOCK_ORIGIN_LOG" <<'PY' &
import base64
import hashlib
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

port_file = sys.argv[1]
applied = int(sys.argv[2])
config_path = sys.argv[3]
origin_log = sys.argv[4]
body = json.dumps({
    "status": "ok",
    "service": "momo-server",
    "database": "ok",
    "schema": {"applied": applied, "head": "086_device_link_token.sql"},
}).encode()


def config():
    try:
        with open(config_path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/healthz":
            if config().get("healthz") == "empty":
                # A Caddy site that does not match the Host answers this.
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        # #4253: what an edge answers under /join. "page": the invite page; "ready": the api behind a new edge
        # with the page switched off; "old": an edge that knows no /join and shows the web app everywhere.
        join = config().get("join")
        if join and (path == "/join" or path.startswith("/join/")):
            art = path.startswith("/join/art/")
            if art and join != "old":
                self.send_response(404)
                self.end_headers()
                return
            said = b'<link rel="icon" href="/join/art/x.png">' if join == "page" else b"<title>oort</title>"
            self.send_response(200)
            self.send_header("Content-Length", str(len(said)))
            self.end_headers()
            self.wfile.write(said)
            return
        if path == "/connection/websocket" and self.headers.get("Upgrade", "").lower() == "websocket":
            origin = self.headers.get("Origin")
            with open(origin_log, "a", encoding="utf-8") as fh:
                fh.write((origin if origin is not None else "<none>") + "\n")
            if origin is not None and origin not in config().get("allowed_origins", []):
                self.send_response(403)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            accept = base64.b64encode(
                hashlib.sha1(
                    (self.headers.get("Sec-WebSocket-Key", "") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()
                ).digest()
            ).decode()
            self.wfile.write(
                (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                    "Sec-WebSocket-Accept: %s\r\n\r\n" % accept
                ).encode()
            )
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        if self.path.split("?")[0] == "/v1/mcp/agent-port":
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Bearer scope="agent:port:connect"')
            self.end_headers()
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, *_args):
        return

server = HTTPServer(("127.0.0.1", 0), H)
# Published only once the socket listens; rename so a reader never sees half.
with open(port_file + ".tmp", "w", encoding="utf-8") as fh:
    fh.write("%d\n" % server.server_address[1])
os.replace(port_file + ".tmp", port_file)
server.serve_forever()
PY
HTTP_PID=$!
i=0
while [ ! -s "$MOCK_PORT_FILE" ] && [ "$i" -lt 50 ]; do
  kill -0 "$HTTP_PID" 2>/dev/null || fail "T2 mock exited before it listened"
  i=$((i + 1))
  sleep 0.2
done
MOCK_PORT="$(cat "$MOCK_PORT_FILE" 2>/dev/null || true)"
[[ "$MOCK_PORT" =~ ^[0-9]+$ ]] || fail "T2 mock did not report its port: ${MOCK_PORT}"
i=0
while [ "$i" -lt 20 ]; do
  curl -sS -m 1 "http://127.0.0.1:${MOCK_PORT}/healthz" >/dev/null 2>&1 && break
  i=$((i + 1))
  sleep 0.2
done
curl -sS -m 1 "http://127.0.0.1:${MOCK_PORT}/healthz" >/dev/null || fail "T2 mock /healthz did not start"
HEALTHZ_BODY="$(curl -sS -m 2 "http://127.0.0.1:${MOCK_PORT}/healthz")"
printf '%s' "$HEALTHZ_BODY" | jq -e '.status=="ok" and .service=="momo-server" and .database=="ok" and (.schema|type=="object")' >/dev/null || \
  fail "mock /healthz missing schema or original fields: $HEALTHZ_BODY"

# Fixture-side mock: a skip-list host is not a T2 origin. Bind the HTTP
# server on 127.0.0.1 and rewrite a public fixture hostname via PATH curl.
T2_FIXTURE_HOST="t2.example.test"
T2_FIXTURE_ORIGIN="http://${T2_FIXTURE_HOST}:${MOCK_PORT}"
printf '{"allowed_origins": ["%s"], "healthz": "json", "join": "page"}\n' "$T2_FIXTURE_ORIGIN" >"$MOCK_CONFIG"
REAL_CURL="$(command -v curl)"
mkdir -p "$SANDBOX/bin"
cat >"$SANDBOX/bin/curl" <<EOF
#!/usr/bin/env bash
set -euo pipefail
args=()
for a in "\$@"; do
  # URLs only: a header such as "Origin: http://${T2_FIXTURE_HOST}:…" must reach
  # the mock exactly as the doctor wrote it (#2205).
  case "\$a" in
    http://${T2_FIXTURE_HOST}* | https://${T2_FIXTURE_HOST}*)
      a="\${a//${T2_FIXTURE_HOST}/127.0.0.1}"
      ;;
  esac
  args+=("\$a")
done
exec "$REAL_CURL" "\${args[@]}"
EOF
chmod +x "$SANDBOX/bin/curl"
export PATH="$SANDBOX/bin:$PATH"

T2_ENV="$SANDBOX/t2.env"
awk -v url="$T2_URL" -v origin="$T2_FIXTURE_ORIGIN" '
  index($0, "MIGRATE_DATABASE_URL=") == 1 { print "MIGRATE_DATABASE_URL=" url; next }
  index($0, "CENTRIFUGO_ALLOWED_ORIGINS=") == 1 {
    print "CENTRIFUGO_ALLOWED_ORIGINS=tauri://localhost http://tauri.localhost " origin
    next
  }
  { print }
' "$VALID" >"$T2_ENV"
printf '\nMOMO_SELF_HOST_PLATFORM=railway\n' >>"$T2_ENV"
chmod 600 "$T2_ENV"

OORT_DOCTOR_ENV_NORM="$(mktemp "$SANDBOX/t2-origin-norm.XXXXXX")"
export OORT_DOCTOR_ENV_NORM
oort_doctor_load_env "$T2_ENV"
picked="$(oort_doctor_t2_http_origin)"
[ "$picked" = "$T2_FIXTURE_ORIGIN" ] || \
  fail "T2 origin picker want fixture origin ${T2_FIXTURE_ORIGIN}, got ${picked}"
printf '%s' "$picked" | grep -Fq 'tauri.localhost' && \
  fail "T2 origin picker chose tauri: ${picked}"
printf '%s' "$picked" | grep -Fq '127.0.0.1' && \
  fail "T2 origin picker chose loopback: ${picked}"
pass "T2 origin picker skips tauri:// and loopback; fixture origin is picked"

LOOP_ENV="$SANDBOX/t2-loopback-only.env"
awk -v url="$T2_URL" -v origin="http://127.0.0.1:${MOCK_PORT}" '
  index($0, "MIGRATE_DATABASE_URL=") == 1 { print "MIGRATE_DATABASE_URL=" url; next }
  index($0, "CENTRIFUGO_ALLOWED_ORIGINS=") == 1 {
    print "CENTRIFUGO_ALLOWED_ORIGINS=tauri://localhost http://tauri.localhost http://localhost:18088 " origin
    next
  }
  { print }
' "$VALID" >"$LOOP_ENV"
printf '\nMOMO_SELF_HOST_PLATFORM=railway\n' >>"$LOOP_ENV"
chmod 600 "$LOOP_ENV"
OORT_DOCTOR_ENV_NORM="$(mktemp "$SANDBOX/t2-loop-norm.XXXXXX")"
export OORT_DOCTOR_ENV_NORM
oort_doctor_load_env "$LOOP_ENV"
picked="$(oort_doctor_t2_http_origin)"
[ -z "$picked" ] || \
  fail "loopback-only T2 origin picker must be empty (fail-closed), got ${picked}"
LOOP_OUT="$SANDBOX/t2-loopback.json"
LOOP_ERR="$SANDBOX/t2-loopback.err"
loop_code="$(run_doctor "$LOOP_ENV" "$LOOP_OUT" "$LOOP_ERR" --json --tier t2)"
[ "$(check_field "$LOOP_OUT" stack.healthz status)" = "fail" ] || \
  fail "loopback-only T2 healthz want fail, got $(check_field "$LOOP_OUT" stack.healthz status) $(check_field "$LOOP_OUT" stack.healthz detail)"
printf '%s' "$(check_field "$LOOP_OUT" stack.healthz detail)" | grep -Fq 'T2 공개 오리진 없음' || \
  fail "loopback-only T2 healthz should name missing public origin: $(check_field "$LOOP_OUT" stack.healthz detail)"
pass "loopback-only env: T2 origin picker fail-closed (empty); healthz fail (exit ${loop_code})"

OUT="$SANDBOX/t2-doctor.json"
ERR="$SANDBOX/t2-doctor.err"
code="$(run_doctor "$T2_ENV" "$OUT" "$ERR" --json --tier t2)"
validate_schema "$OUT" || fail "T2 doctor JSON schema: $(head -c 400 "$OUT")"
T2_IDS="$SANDBOX/t2.ids"
jq -r '.checks[].id' "$OUT" | sort >"$T2_IDS"
T2_COUNT="$(wc -l <"$T2_IDS" | tr -d '[:space:]')"
[ "$T2_COUNT" = "44" ] || fail "T2 check id count ${T2_COUNT} != 44 (normal case)"
[ "$T1_COUNT" = "$T2_COUNT" ] || \
  fail "T2 check id count ${T2_COUNT} != T1 ${T1_COUNT}"
cmp -s "$T1_IDS" "$T2_IDS" || \
  fail "T2 checks[].id set != T1: $(diff "$T1_IDS" "$T2_IDS" || true)"
[ "$(check_field "$OUT" stack.compose_ps status)" = "skip" ] || \
  fail "T2 stack.compose_ps should skip: $(check_field "$OUT" stack.compose_ps status)"
detail="$(check_field "$OUT" stack.compose_ps detail)"
printf '%s' "$detail" | grep -Fq 'T2: compose 없음, 플랫폼 서비스 상태는 레시피 CLI 소관' || \
  fail "compose_ps skip wording: $detail"
for id in stack.healthz stack.agent_port stack.outbox stack.scheduler stack.work_item_follow stack.migrate_idempotency roles.momo_notifier; do
  st="$(check_field "$OUT" "$id" status)"
  [ "$st" = "pass" ] || [ "$st" = "fail" ] || \
    fail "$id T2 status was $st (pass/fail only)"
  [ "$st" != "skip" ] || fail "$id T2 skipped (only compose_ps may skip)"
done
[ "$(check_field "$OUT" stack.healthz status)" = "pass" ] || \
  fail "T2 stack.healthz want pass: $(check_field "$OUT" stack.healthz detail)"
[ "$(check_field "$OUT" stack.agent_port status)" = "pass" ] || \
  fail "T2 stack.agent_port want pass: $(check_field "$OUT" stack.agent_port detail)"
for id in stack.join_page public.join_page; do
  [ "$(check_field "$OUT" "$id" status)" = "pass" ] || fail "T2 $id want pass: $(check_field "$OUT" "$id" detail)"
done
[ "$(check_field "$OUT" stack.outbox status)" = "pass" ] || \
  fail "T2 stack.outbox want pass: $(check_field "$OUT" stack.outbox detail)"
[ "$(check_field "$OUT" stack.scheduler status)" = "pass" ] || \
  fail "T2 stack.scheduler want pass: $(check_field "$OUT" stack.scheduler detail)"
[ "$(check_field "$OUT" stack.migrate_idempotency status)" = "pass" ] || \
  fail "T2 stack.migrate_idempotency want pass: $(check_field "$OUT" stack.migrate_idempotency detail)"
[ "$(check_field "$OUT" roles.momo_notifier status)" = "pass" ] || \
  fail "T2 roles.momo_notifier want pass: $(check_field "$OUT" roles.momo_notifier detail)"
assert_no_secret_leak "t2 doctor json" "$OUT"
assert_no_secret_leak "t2 doctor stderr" "$ERR"
if grep -Fq "$T2_URL" "$OUT" "$ERR"; then
  fail "T2 doctor leaked MIGRATE_DATABASE_URL"
fi
if grep -F -- "$TOKEN_PG" "$OUT" "$ERR" >/dev/null; then
  fail "T2 doctor leaked postgres password"
fi
pass "T2 doctor ids=${T2_COUNT} match T1; stack.* skip only compose_ps; other 5 pass"

# #2205 — public.* must be able to fail. In the run above the mock allowlist
# holds the fixture origin, so public.websocket can pass only because the
# doctor sent exactly that Origin (a real client always does).
[ "$(check_field "$OUT" public.websocket status)" = "pass" ] || \
  fail "T2 public.websocket want pass (Origin allowed): $(check_field "$OUT" public.websocket detail)"
grep -Fxq "$T2_FIXTURE_ORIGIN" "$MOCK_ORIGIN_LOG" || \
  fail "doctor WS probe did not send Origin ${T2_FIXTURE_ORIGIN}: $(tr '\n' ' ' <"$MOCK_ORIGIN_LOG")"
if grep -Fxq '<none>' "$MOCK_ORIGIN_LOG"; then
  fail "doctor WS probe sent an upgrade without Origin"
fi
[ "$(check_field "$OUT" public.healthz status)" = "pass" ] || \
  fail "T2 public.healthz want pass: $(check_field "$OUT" public.healthz detail)"
pass "public.websocket sends Origin ${T2_FIXTURE_ORIGIN} over http(s)+Upgrade (101); public.healthz sees momo-server JSON"

# Red: empty allowed_origins — what Centrifugo gets when the Railway catalog
# does not map CENTRIFUGO_ALLOWED_ORIGINS to its v6 name.
printf '{"allowed_origins": [], "healthz": "json"}\n' >"$MOCK_CONFIG"
OUT="$SANDBOX/t2-empty-origins.json"
ERR="$SANDBOX/t2-empty-origins.err"
code="$(run_doctor "$T2_ENV" "$OUT" "$ERR" --json --tier t2)"
[ "$(check_field "$OUT" public.websocket status)" = "fail" ] || \
  fail "empty allowed_origins: public.websocket status=$(check_field "$OUT" public.websocket status) (want fail)"
detail="$(check_field "$OUT" public.websocket detail)"
printf '%s' "$detail" | grep -Fq '403' || fail "empty allowed_origins detail must name 403: $detail"
printf '%s' "$detail" | grep -Fq "$T2_FIXTURE_ORIGIN" || fail "empty allowed_origins detail must name the Origin: $detail"
[ "$code" != "0" ] || fail "empty allowed_origins still exited 0"
# The pre-#2205 probe shape (no Origin) against the same empty allowlist is
# still 101 — the reason that check could not fail.
old_code="$(curl -sS --http1.1 -m 3 -o /dev/null -w '%{http_code}' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H "Sec-WebSocket-Key: $(openssl rand -base64 16 | tr -d '\n')" \
  "${T2_FIXTURE_ORIGIN}/connection/websocket" 2>/dev/null || true)"
[ "$old_code" = "101" ] || fail "no-Origin probe against empty allowlist want 101 (blind spot), got ${old_code}"
pass "sabotage empty allowed_origins → public.websocket fail (403, Origin named); a no-Origin probe still gets 101"

# Red: an empty 200 on /healthz (a Caddy site that does not match the Host).
printf '{"allowed_origins": ["%s"], "healthz": "empty"}\n' "$T2_FIXTURE_ORIGIN" >"$MOCK_CONFIG"
OUT="$SANDBOX/t2-empty-healthz.json"
ERR="$SANDBOX/t2-empty-healthz.err"
code="$(run_doctor "$T2_ENV" "$OUT" "$ERR" --json --tier t2)"
[ "$(check_field "$OUT" public.healthz status)" = "fail" ] || \
  fail "empty-200 /healthz: public.healthz status=$(check_field "$OUT" public.healthz status) (want fail)"
printf '%s' "$(check_field "$OUT" public.healthz detail)" | grep -Fq 'momo-server' || \
  fail "empty-200 /healthz detail: $(check_field "$OUT" public.healthz detail)"
pass "sabotage empty-200 /healthz → public.healthz fail (200 without momo-server JSON is not the api)"

# #4253 (ADR-0243 D15) — what the operator is told about /join, by what the edge answers and what the switch says.
# With the switch off an old edge and a new one both show the web app on /join itself, so a check that asked only
# there could not say whether the edge is ready. None of it is a failure, a switch that is on without its page
# included: invites open in the web app, and `oort upgrade` takes anything but PASS for a reason to go back.
JOIN_CHECKS="$SANDBOX/join.checks"
join_case() {
  # usage: join_case <edge: page|ready|old|gone> <switch value|-> <severity> <status> <phrase>
  local said base="http://127.0.0.1:${MOCK_PORT}"
  [ "$1" != gone ] || base="http://127.0.0.1:1"
  printf '{"join": "%s"}\n' "$1" >"$MOCK_CONFIG"
  : >"$SANDBOX/join.norm"
  [ "$2" = "-" ] || printf 'MOMO_JOIN_PAGE_ENABLED=%s\n' "$2" >"$SANDBOX/join.norm"
  : >"$JOIN_CHECKS"
  OORT_DOCTOR_CHECKS="$JOIN_CHECKS" OORT_DOCTOR_ENV_NORM="$SANDBOX/join.norm" oort_doctor_check_join_page stack.join_page "$base"
  said="$(cat "$JOIN_CHECKS")"
  case "$said" in
    "$(printf 'stack.join_page\t%s\t%s\t' "$3" "$4")"*"$5"*) ;;
    *) fail "/join: edge=$1 switch=$2 want $3 $4 '$5', got: $said" ;;
  esac
  (
    OORT_DOCTOR_CHECKS="$JOIN_CHECKS"
    oort_doctor_summarize
    [ "$OORT_DOCTOR_VERDICT" = PASS ]
  ) || fail "/join: edge=$1 switch=$2 alone turns the verdict to FAIL, and an upgrade would print its rollback"
}
join_case page true minor pass '이 서버의 /join이 초대 페이지로 답해요'
join_case ready - minor info '스위치가 꺼져 있다'
join_case ready false minor info '스위치가 꺼져 있다'
join_case ready true minor info 'api 가 페이지를 주지 않는다'
join_case ready True minor info '소문자 true 가 아니라 꺼져 있다'
join_case old - minor info '엣지가 /join 을 api 로 넘기지 않는다'
join_case old true minor info '엣지가 /join 을 api 로 넘기지 않는다'
join_case gone true minor skip '초대 페이지를 확인하지 못했다'
pass "/join: the page, a ready edge with the switch off, an old edge and a switch without its page are four different answers, and none of them fails an upgrade"
printf '{"allowed_origins": ["%s"], "healthz": "json"}\n' "$T2_FIXTURE_ORIGIN" >"$MOCK_CONFIG"

# Sabotage: GRANT DELETE ON outbox still passed attribute-only checks (N-2).
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 \
  -c "GRANT DELETE ON TABLE outbox TO momo_notifier;" >/dev/null
OUT="$SANDBOX/t2-delete-grant.json"
ERR="$SANDBOX/t2-delete-grant.err"
code="$(run_doctor "$T2_ENV" "$OUT" "$ERR" --json --tier t2)"
[ "$code" != "0" ] || fail "GRANT DELETE ON outbox still exited 0"
[ "$(check_field "$OUT" roles.momo_notifier status)" = "fail" ] || \
  fail "GRANT DELETE: roles.momo_notifier status=$(check_field "$OUT" roles.momo_notifier status) (want fail)"
printf '%s' "$(check_field "$OUT" roles.momo_notifier detail)" | grep -Fq 'momo_notifier 에 DELETE 가 있다' || \
  fail "GRANT DELETE detail: $(check_field "$OUT" roles.momo_notifier detail)"
assert_no_secret_leak "delete-grant json" "$OUT"
pass "sabotage GRANT DELETE ON outbox → roles.momo_notifier fail (blocker)"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 \
  -c "REVOKE DELETE ON TABLE outbox FROM momo_notifier;" >/dev/null

# ADR-0208 D15 — stack.scheduler reads what the api tick should already have sent. Each state below must
# change the verdict (a check that cannot fail proves nothing): overdue → fail, past the grace window → fail
# naming the grace, missed/send_error in the last day → info, a deleted workspace's rows → not counted,
# and a connection that cannot skip RLS → unknown (skip), never a quiet pass.
# #5623: no `| head -n1` here. `-At` printed the id and then `INSERT 0 1`; when
# the docker relay delivered those as two writes after head had exited, the
# second write hit a closed pipe — SIGPIPE, exit 141, and pipefail + set -e
# ended the test with no FAIL line (11-09 PR #5612 gate). `-q` drops the tag, so
# the whole output is the id, and a bad shape fails loudly below.
SCHED_WS="$(docker exec -i "$PG_CID" psql -U momo -d momo -qAt -v ON_ERROR_STOP=1 -c "INSERT INTO workspace DEFAULT VALUES RETURNING id;")"
SCHED_DEAD_WS="$(docker exec -i "$PG_CID" psql -U momo -d momo -qAt -v ON_ERROR_STOP=1 -c "INSERT INTO workspace (deleted_at) VALUES (now()) RETURNING id;")"
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
[[ "$SCHED_WS" =~ $UUID_RE ]] || fail "scheduler fixture workspace id is not one uuid: ${SCHED_WS}"
[[ "$SCHED_DEAD_WS" =~ $UUID_RE ]] || fail "scheduler fixture deleted workspace id is not one uuid: ${SCHED_DEAD_WS}"
sched_status() {
  local name="$1"
  OUT="$SANDBOX/t2-sched-${name}.json"
  ERR="$SANDBOX/t2-sched-${name}.err"
  run_doctor "${2:-$T2_ENV}" "$OUT" "$ERR" --json --tier t2 >/dev/null
}
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "INSERT INTO scheduled_message (workspace_id, status, send_at) VALUES ('${SCHED_WS}', 'pending', now() + interval '1 hour');" >/dev/null
sched_status future
[ "$(check_field "$OUT" stack.scheduler status)" = "pass" ] || \
  fail "a schedule that is not due yet must pass: $(check_field "$OUT" stack.scheduler detail)"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "INSERT INTO scheduled_message (workspace_id, status, send_at) VALUES ('${SCHED_WS}', 'pending', now() - interval '6 minutes');" >/dev/null
sched_status overdue
[ "$(check_field "$OUT" stack.scheduler status)" = "fail" ] || \
  fail "a pending schedule 6 minutes late must fail: $(check_field "$OUT" stack.scheduler status) $(check_field "$OUT" stack.scheduler detail)"
[ "$(check_field "$OUT" stack.scheduler severity)" = "major" ] || fail "overdue schedule severity"
printf '%s' "$(check_field "$OUT" stack.scheduler detail)" | grep -Fq '5분 넘게 지난 pending 예약 1건' || \
  fail "overdue detail: $(check_field "$OUT" stack.scheduler detail)"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "INSERT INTO scheduled_message (workspace_id, status, send_at) VALUES ('${SCHED_WS}', 'pending', now() - interval '2 hours');" >/dev/null
sched_status past-grace
[ "$(check_field "$OUT" stack.scheduler status)" = "fail" ] || fail "past grace must fail"
printf '%s' "$(check_field "$OUT" stack.scheduler detail)" | grep -Fq '유예(3600초)를 넘긴 pending 예약 1건' || \
  fail "past-grace detail must name the grace window and the stuck row: $(check_field "$OUT" stack.scheduler detail)"
# the operator's own grace window is honoured: with 3 hours the 2-hour-late row is merely overdue
GRACE_ENV="$SANDBOX/t2-sched-grace.env"
cp "$T2_ENV" "$GRACE_ENV"
printf '\nMOMO_SCHEDULER_GRACE_SECONDS=10800\n' >>"$GRACE_ENV"
chmod 600 "$GRACE_ENV"
sched_status long-grace "$GRACE_ENV"
printf '%s' "$(check_field "$OUT" stack.scheduler detail)" | grep -Fq '유예 10800초 안' || \
  fail "MOMO_SCHEDULER_GRACE_SECONDS must reach the check: $(check_field "$OUT" stack.scheduler detail)"
# a deleted workspace's rows are the tick's to cancel, not a stuck tick
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "DELETE FROM scheduled_message WHERE workspace_id = '${SCHED_WS}';
   INSERT INTO scheduled_message (workspace_id, status, send_at) VALUES ('${SCHED_DEAD_WS}', 'pending', now() - interval '3 hours');" >/dev/null
sched_status deleted-workspace
[ "$(check_field "$OUT" stack.scheduler status)" = "pass" ] || \
  fail "a deleted workspace's overdue row must not count: $(check_field "$OUT" stack.scheduler detail)"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "DELETE FROM scheduled_message;
   INSERT INTO scheduled_message (workspace_id, status, failure_reason, send_at) VALUES ('${SCHED_WS}', 'failed', 'missed', now() - interval '1 hour');" >/dev/null
sched_status missed
[ "$(check_field "$OUT" stack.scheduler status)" = "info" ] || \
  fail "a schedule the server missed in the last day is info: $(check_field "$OUT" stack.scheduler status) $(check_field "$OUT" stack.scheduler detail)"
# a connection that does not skip RLS counts zero without an error — the check must say "unknown"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "CREATE ROLE sched_plain LOGIN PASSWORD '${TOKEN_PG}' NOSUPERUSER NOBYPASSRLS;
   GRANT SELECT ON scheduled_message, workspace TO sched_plain;" >/dev/null
PLAIN_ENV="$SANDBOX/t2-sched-plain.env"
awk -v url="postgres://sched_plain:${TOKEN_PG}@127.0.0.1:${PG_PORT}/momo" '
  index($0, "MIGRATE_DATABASE_URL=") == 1 { print "MIGRATE_DATABASE_URL=" url; next }
  { print }
' "$T2_ENV" >"$PLAIN_ENV"
chmod 600 "$PLAIN_ENV"
sched_status plain-role "$PLAIN_ENV"
[ "$(check_field "$OUT" stack.scheduler status)" = "skip" ] || \
  fail "a role that cannot skip RLS must be reported unknown (skip), got $(check_field "$OUT" stack.scheduler status) $(check_field "$OUT" stack.scheduler detail)"
printf '%s' "$(check_field "$OUT" stack.scheduler detail)" | grep -Fq '알 수 없음' || \
  fail "unknown detail: $(check_field "$OUT" stack.scheduler detail)"
assert_no_secret_leak "scheduler json" "$OUT"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "REVOKE ALL ON scheduled_message, workspace FROM sched_plain; DROP ROLE sched_plain; DELETE FROM scheduled_message;" >/dev/null
sched_status clean
[ "$(check_field "$OUT" stack.scheduler status)" = "pass" ] || fail "clean again must pass"
# #8071 (ADR-0222 증보 K7) — a row that stopped after five tries is reported as a number and fails nothing;
# a row that is still being tried is not counted.
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "INSERT INTO work_item_follow_signal (attempts) VALUES (4);" >/dev/null
sched_status follow-trying
[ "$(check_field "$OUT" stack.work_item_follow status)" = "pass" ] || \
  fail "a row still being tried must pass: $(check_field "$OUT" stack.work_item_follow detail)"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c \
  "INSERT INTO work_item_follow_signal (attempts) VALUES (5), (5);" >/dev/null
sched_status follow-stopped
[ "$(check_field "$OUT" stack.work_item_follow status)" = "info" ] || \
  fail "stopped rows are info: $(check_field "$OUT" stack.work_item_follow status) $(check_field "$OUT" stack.work_item_follow detail)"
printf '%s' "$(check_field "$OUT" stack.work_item_follow detail)" | grep -Fq '줄 2건' || \
  fail "stopped detail must carry the count: $(check_field "$OUT" stack.work_item_follow detail)"
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 -c "DELETE FROM work_item_follow_signal;" >/dev/null
pass "stack.work_item_follow: pass · still tried pass · stopped rows info with the count"
pass "stack.scheduler: pass · overdue fail · past-grace fail (operator grace honoured) · deleted workspace ignored · missed info · non-RLS-skipping role unknown"

# Incomplete ledger (one migration missing) → migrate_idempotency fail.
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 \
  -c "DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations);" >/dev/null
OORT_DOCTOR_ENV_NORM="$(mktemp "$SANDBOX/t2-norm.XXXXXX")"
export OORT_DOCTOR_ENV_NORM
oort_doctor_load_env "$T2_ENV"
INCOMPLETE="$(oort_psql_migrate "$(oort_doctor_migrate_idempotency_sql "$EXPECTED_MIG")")"
[ "$INCOMPLETE" = "INCOMPLETE" ] || \
  fail "incomplete ledger SQL want INCOMPLETE got ${INCOMPLETE}"
OUT="$SANDBOX/t2-incomplete.json"
ERR="$SANDBOX/t2-incomplete.err"
code="$(run_doctor "$T2_ENV" "$OUT" "$ERR" --json --tier t2)"
[ "$(check_field "$OUT" stack.migrate_idempotency status)" = "fail" ] || \
  fail "incomplete ledger should fail migrate_idempotency: $(check_field "$OUT" stack.migrate_idempotency status) $(check_field "$OUT" stack.migrate_idempotency detail)"
pass "incomplete schema_migrations (1 missing) → stack.migrate_idempotency fail"

# Wrong password → stack.outbox fail (not skip/pass).
BAD_ENV="$SANDBOX/t2-badpw.env"
awk -v url="$T2_URL" '
  index($0, "MIGRATE_DATABASE_URL=") == 1 {
    sub(/:'"$TOKEN_PG"'@/, ":x'"${TOKEN_PG}"'@")
    print
    next
  }
  { print }
' "$T2_ENV" >"$BAD_ENV"
# Keep POSTGRES_PASSWORD matching the real secret so env.role_passwords is not
# the only failure; pair check compares POSTGRES_PASSWORD to URL password.
# After mutation they will mismatch — that is a blocker. Still require outbox fail.
chmod 600 "$BAD_ENV"
OUT="$SANDBOX/t2-badpw.json"
ERR="$SANDBOX/t2-badpw.err"
code="$(run_doctor "$BAD_ENV" "$OUT" "$ERR" --json --tier t2)"
[ "$(check_field "$OUT" stack.outbox status)" = "fail" ] || \
  fail "bad MIGRATE_DATABASE_URL password: outbox status=$(check_field "$OUT" stack.outbox status) (want fail)"
[ "$(check_field "$OUT" stack.outbox status)" != "skip" ] || fail "bad password outbox skipped"
[ "$(check_field "$OUT" stack.outbox status)" != "pass" ] || fail "bad password outbox passed"
if grep -F -- "$TOKEN_PG" "$OUT" "$ERR" >/dev/null; then
  fail "bad-password doctor leaked the real password"
fi
pass "bad MIGRATE_DATABASE_URL password → stack.outbox fail; password not printed"

# Sabotage: drop momo_notifier → roles.momo_notifier RED (fail-closed).
docker exec -i "$PG_CID" psql -U momo -d momo -v ON_ERROR_STOP=1 \
  -c "DROP ROLE IF EXISTS momo_notifier;" >/dev/null
OUT="$SANDBOX/t2-drop-notifier.json"
ERR="$SANDBOX/t2-drop-notifier.err"
code="$(run_doctor "$T2_ENV" "$OUT" "$ERR" --json --tier t2)"
[ "$code" != "0" ] || fail "drop momo_notifier still exited 0"
[ "$(check_field "$OUT" roles.momo_notifier status)" = "fail" ] || \
  fail "drop momo_notifier: roles.momo_notifier status=$(check_field "$OUT" roles.momo_notifier status) (want fail)"
[ "$(check_field "$OUT" roles.momo_notifier severity)" = "blocker" ] || \
  fail "drop momo_notifier severity=$(check_field "$OUT" roles.momo_notifier severity)"
printf '%s' "$(check_field "$OUT" roles.momo_notifier detail)" | grep -Fq 'momo_notifier 롤 없음' || \
  fail "drop momo_notifier detail: $(check_field "$OUT" roles.momo_notifier detail)"
assert_no_secret_leak "drop notifier json" "$OUT"
pass "sabotage DROP ROLE momo_notifier → roles.momo_notifier fail (blocker)"

# #5623: release this run's two listeners now (the EXIT trap then has nothing
# left) and prove no process still listens on their ports.
kill "$HTTP_PID" >/dev/null 2>&1 || true
wait "$HTTP_PID" 2>/dev/null || true
HTTP_PID=""
docker rm -f -v "$PG_CID" >/dev/null
PG_CID=""
assert_ports_released "$MOCK_PORT" "$PG_PORT"
pass "teardown: no listener left on mock port ${MOCK_PORT} or postgres port ${PG_PORT}"

echo "[oort-doctor-test] PASS: $CASES case(s)"
