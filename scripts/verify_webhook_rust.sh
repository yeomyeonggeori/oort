#!/usr/bin/env bash
# =============================================================================
# scripts/verify_webhook_rust.sh — #1222 (T13) 웹훅·이벤트구독 Rust 런타임 검증기
#
# Swift e2e twin lived at f399e417:infra/docker-compose.e2e.yml (retired #2165).
# This file measures the same closed loop against the Rust implementation.
#
# 폐곡선:
#   설치      실제 REST 8연산 (webhook_admin_conformance_pg)
#   인바운드  HMAC·토큰 ingress (webhook_inbound_conformance_pg, #1265)
#   발생      033 mention 트리거 → outbox 행
#   전송      sender 1회 drain → 실제 소켓 POST → 실제 수신기
#   서명검증  수신기가 HMAC-SHA256("<ts>." || body) 를 독립 재계산
#   감사행    record_event_subscription_delivery 1행 (본문 없음·호스트만)
#   재시도    5xx → backoff → 실패 원장 → 임계치 자동 disable
#
# red proof (제품 소스를 실제로 깨고 빨강을 확인한 뒤 되돌린다):
#   WEBHOOK_RUST_PROVE_RED_AUDIT=1   #1204 감사 기록 제거 → 감사 단정 FAIL
#   WEBHOOK_RUST_PROVE_RED_SIGNATURE=1  서명에서 timestamp 제거 → 서명 단정 FAIL
#   WEBHOOK_RUST_PROVE_RED_INGRESS_ORDER=1  인바운드 서명 검증을 본문 파싱 뒤로 → 리플레이 케이스 FAIL
# 셋 다 "expected FAIL" 이며, 초록이 나오면 그 단정이 아무것도 재고 있지 않다는 뜻이므로
# 이 스크립트가 실패로 보고한다.
#
# Docker 실행은 오케스트레이터 몫이다. 워커는 `bash -n` 만 돌린다.
# =============================================================================
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

oort_pg_require_cmds webhook-rust docker cargo
oort_pg_resolve_psql webhook-rust export "psql not found; install the PostgreSQL 18 client / libpq."

# 프로젝트 접두는 고정이다: 이 스택은 다른 워크트리의 볼륨을 절대 건드리지 않는다.
PROJECT="${WEBHOOK_RUST_PROJECT:-w1222-webhook-verify}"
PG_CONTAINER="${PROJECT}-pg"
PG_PORT="${WEBHOOK_RUST_PG_PORT:-24522}"
KEEP_STACK="${WEBHOOK_RUST_KEEP_STACK:-0}"

# 소스를 되돌리는 것은 어떤 경로로 빠져나가든 반드시 일어나야 한다.
RESTORE_LIST=()
RED_AUDIT_SNIPPET=""
RED_SIGNATURE_SNIPPET=""
RED_INGRESS_ORDER_SNIPPET=""

restore_sources() {
  local entry file backup
  rm -f -- "${RED_AUDIT_SNIPPET:-}" "${RED_SIGNATURE_SNIPPET:-}" "${RED_INGRESS_ORDER_SNIPPET:-}" 2>/dev/null || true
  for entry in "${RESTORE_LIST[@]:-}"; do
    [ -n "$entry" ] || continue
    file="${entry%%::*}"
    backup="${entry##*::}"
    cp "$backup" "$file"
    rm -f "$backup"
    echo "[webhook-rust] restored $file"
  done
  RESTORE_LIST=()
}

OORT_PG_FIXED_TAG="webhook-rust"
OORT_PG_FIXED_CONTAINER="$PG_CONTAINER"
OORT_PG_FIXED_PORT="$PG_PORT"
OORT_PG_FIXED_KEEP="$KEEP_STACK"
OORT_PG_FIXED_KEEP_MSG="[webhook-rust] keeping ${PG_CONTAINER} (WEBHOOK_RUST_KEEP_STACK=1)"
OORT_PG_FIXED_RECLAIM_MSG="[webhook-rust] reclaiming ${PG_CONTAINER} (container + volume)"
OORT_PG_FIXED_JANITOR_LABEL=1
OORT_PG_FIXED_WAIT_MODE="attempts"
OORT_PG_FIXED_ATTEMPTS=60
OORT_PG_FIXED_EXTRA_CLEANUP_FN="restore_sources"

oort_pg_fixed_install_traps

patch_source() {
  # patch_source <file> <python-replacement-snippet-file>
  local file="$1" snippet="$2" backup
  backup="$(mktemp)"
  cp "$file" "$backup"
  RESTORE_LIST+=("${file}::${backup}")
  python3 "$snippet" "$file"
}

export DATABASE_URL="postgres://momo:momo@127.0.0.1:${PG_PORT}/momo"

run_inbound() {
  ( cd server-rust && cargo test -p momo-server --test momo_server_integration webhook_inbound_conformance_pg:: \
      -- --ignored --test-threads=1 )
}

run_suites() {
  ( cd server-rust && cargo test -p momo-server --test momo_server_integration webhook_admin_conformance_pg:: \
      -- --ignored --test-threads=1 ) || return 1
  run_inbound || return 1
  ( cd server-rust && cargo test -p momo-webhook-sender --test momo_webhook_sender_integration webhook_delivery_conformance_pg:: \
      -- --include-ignored --test-threads=1 ) || return 1
  ( cd server-rust && cargo test -p momo-webhook ) || return 1
  return 0
}

# ---- red proof snippets ------------------------------------------------------
RED_AUDIT_SNIPPET="$(mktemp)"
cat >"$RED_AUDIT_SNIPPET" <<'PY'
import sys
path = sys.argv[1]
source = open(path).read()
needle = """        if let Some(status) = result.delivered_status() {"""
assert needle in source, "red-proof anchor moved; update verify_webhook_rust.sh"
source = source.replace(needle, """        if false {""", 1)
open(path, "w").write(source)
PY

RED_SIGNATURE_SNIPPET="$(mktemp)"
cat >"$RED_SIGNATURE_SNIPPET" <<'PY'
import sys
path = sys.argv[1]
source = open(path).read()
needle = """    mac.update(timestamp.as_bytes());
    mac.update(b".");
"""
assert needle in source, "red-proof anchor moved; update verify_webhook_rust.sh"
source = source.replace(needle, "", 1)
open(path, "w").write(source)
PY

RED_INGRESS_ORDER_SNIPPET="$(mktemp)"
cat >"$RED_INGRESS_ORDER_SNIPPET" <<'PY'
import sys
path = sys.argv[1]
source = open(path).read()
sig = "                // #1265-order: signature check (must stay above parse)"
parse = "                // #1265-order: parse"
assert sig in source, "red-proof signature-order anchor moved; update verify_webhook_rust.sh"
assert parse in source, "red-proof parse-order anchor moved; update verify_webhook_rust.sh"
start_parse = source.index(parse)
end_marker = "                let client_msg_id = deterministic_client_message_id(&["
assert end_marker in source[start_parse:], "red-proof parse block end moved"
end_parse = source.index(end_marker, start_parse)
parse_block = source[start_parse:end_parse]
without = source[:start_parse] + source[end_parse:]
insert_at = without.index(sig)
source = without[:insert_at] + parse_block + without[insert_at:]
open(path, "w").write(source)
PY

SENDER_LIB="server-rust/bins/momo-webhook-sender/src/lib.rs"
CRYPTO="server-rust/crates/momo-webhook/src/crypto.rs"
INGRESS="server-rust/bins/momo-server/src/routes/webhook_ingress.rs"

oort_pg_fixed_start

if [ "${WEBHOOK_RUST_PROVE_RED_AUDIT:-0}" = "1" ]; then
  echo "[webhook-rust] RED PROOF: removing the #1204 egress audit write (expected FAIL)"
  patch_source "$SENDER_LIB" "$RED_AUDIT_SNIPPET"
  if run_suites; then
    echo "[webhook-rust] FAIL — the suites stayed green with the audit removed;" >&2
    echo "               the #1204 assertions are not measuring anything." >&2
    exit 1
  fi
  echo "[webhook-rust] PASS — the audit assertions went red as required."
  exit 0
fi

if [ "${WEBHOOK_RUST_PROVE_RED_SIGNATURE:-0}" = "1" ]; then
  echo "[webhook-rust] RED PROOF: dropping the timestamp from the delivery signature (expected FAIL)"
  patch_source "$CRYPTO" "$RED_SIGNATURE_SNIPPET"
  if run_suites; then
    echo "[webhook-rust] FAIL — the suites stayed green with an unbound timestamp;" >&2
    echo "               the signature assertions are not measuring anything." >&2
    exit 1
  fi
  echo "[webhook-rust] PASS — the signature assertions went red as required."
  exit 0
fi

if [ "${WEBHOOK_RUST_PROVE_RED_INGRESS_ORDER:-0}" = "1" ]; then
  echo "[webhook-rust] RED PROOF: moving native signature check after body parse (expected FAIL)"
  patch_source "$INGRESS" "$RED_INGRESS_ORDER_SNIPPET"
  if run_inbound; then
    echo "[webhook-rust] FAIL — inbound stayed green with parse-before-signature;" >&2
    echo "               the replay-before-parse assertion is not measuring anything." >&2
    exit 1
  fi
  echo "[webhook-rust] PASS — the replay-before-parse assertion went red as required."
  exit 0
fi

echo "[webhook-rust] running the #1222/#1265 closed loop against ${DATABASE_URL%%:*}…"
run_suites
echo "[webhook-rust] PASS — 설치·인바운드·전송·서명검증·감사행·재시도·자동disable 폐곡선 그린."
