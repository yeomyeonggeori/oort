#!/usr/bin/env bash
# SEC-07 (#4245) — isolated PostgreSQL 18 runner for the Rust tests that took over
# the claims of the retired Swift verifiers (roster, channel list/management, join,
# auth/approval, Hermes gateway). Ownership/cleanup contract is
# scripts/verify_hosted_agent_inbox.sh's, minus its fake-docker self-test.
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

OORT_PG_TAG="sec07-ported"
OORT_PG_EXTRA_DB_URL_VAR="SEC07_PORTED_DATABASE_URL"
OORT_PG_PORT="${SEC07_PORTED_PG_PORT:-24575}"
OORT_PG_PROJECT="${SEC07_PORTED_PROJECT:-w4245-sec07}"
OORT_PG_OWNERSHIP_LABEL="com.momo.sec07-ported.invocation"
OORT_PG_CHECK_DOCKER_VERSION=1

oort_pg_owned_init
oort_pg_owned_start

# `--ignored` passes with 0 tests if one is deleted or renamed, so each file's
# executed count is checked against the number it had when #4245 landed.
run_ported_file() {
  local file="$1" minimum="$2" out passed
  out="$(mktemp "${TMPDIR:-/tmp}/momo-sec07-ported-out.XXXXXX")"
  if ! (cd server-rust && cargo test -p momo-server --test momo_server_integration "$file::" -- --ignored --test-threads=1 --nocapture) 2>&1 | tee "$out"; then
    rm -f -- "$out"
    return 1
  fi
  passed="$(sed -n 's/^test result: ok\. \([0-9][0-9]*\) passed.*/\1/p' "$out" | tail -1)"
  rm -f -- "$out"
  if [ -z "$passed" ] || [ "$passed" -lt "$minimum" ]; then
    echo "[sec07-ported] $file ran ${passed:-0} tests, expected at least $minimum" >&2
    return 1
  fi
}
run_ported_file sec07_roster_channels_join_pg 4
run_ported_file sec07_channel_management_pg 9
run_ported_file sec07_auth_approval_pg 7
run_ported_file sec07_gateway_pg 14

oort_pg_owned_teardown
echo "[sec07-ported] PASS PG18 ported-claims tests (roster/channels/join/channel-management/auth/approval/gateway)"
