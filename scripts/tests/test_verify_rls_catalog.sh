#!/usr/bin/env bash
# =============================================================================
# scripts/tests/test_verify_rls_catalog.sh — #6811 red/green proof for the
# catalog-derived FORCE check in scripts/verify_rls.sh.
#
# Needs DATABASE_URL to a disposable PostgreSQL 18 cluster as a superuser (the
# isolated test PG). It creates its own scratch database, migrates it with
# scripts/migrate.sh, runs verify_rls.sh against it, and drops it on exit.
# verify_rls.sh re-provisions the dev runtime roles (cluster-global, the dev
# passwords), so never point this at a shared or production cluster.
#
#   green  the real schema with the committed (empty) exceptions file passes
#   red 1  a new public tenant table with RLS but no FORCE fails, by name
#   green  the same table listed as an exception, with a reason, passes
#   red 2  an exception naming a table that does not exist fails, by name
#   red 3  an exception without a reason fails
#   red 4  an exception for a table that already has FORCE (stale) fails
#   red 5  an exception for a floor table fails
# =============================================================================
set -euo pipefail

REPO_ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
VERIFY="$REPO_ROOT/scripts/verify_rls.sh"

if [ "${DATABASE_URL:-}" = "" ]; then
  echo "[rls-catalog-test] set DATABASE_URL to a disposable superuser PG18 cluster" >&2
  exit 2
fi
if command -v psql >/dev/null 2>&1; then
  PSQL=$(command -v psql)
elif [ -x /opt/homebrew/opt/libpq/bin/psql ]; then
  PSQL=/opt/homebrew/opt/libpq/bin/psql
elif [ -x /usr/local/opt/libpq/bin/psql ]; then
  PSQL=/usr/local/opt/libpq/bin/psql
else
  echo "[rls-catalog-test] psql not found" >&2
  exit 2
fi
case "$DATABASE_URL" in
  *@127.0.0.1:*|*@localhost:*|*@\[::1\]:*) ;;
  *)
    if [ "${MOMO_ALLOW_ROLE_REPROVISION:-}" != "1" ]; then
      echo "[rls-catalog-test] refusing a non-loopback cluster (verify_rls.sh re-provisions roles); set MOMO_ALLOW_ROLE_REPROVISION=1 only for a disposable one" >&2
      exit 2
    fi
    ;;
esac

BASE_URL=${DATABASE_URL%%\?*}
SERVER_URL=${BASE_URL%/*}
SCRATCH_DB="rls6811_$$_$(date +%s)"
SCRATCH_URL="$SERVER_URL/$SCRATCH_DB"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/rls-catalog-test.XXXXXX")

cleanup() {
  "$PSQL" "$DATABASE_URL" -v ON_ERROR_STOP=1 --no-psqlrc -q \
    -c "DROP DATABASE IF EXISTS $SCRATCH_DB WITH (FORCE)" >/dev/null 2>&1 || true
  rm -f "$WORK"/env "$WORK"/exceptions.txt "$WORK"/out.log
  rmdir "$WORK" 2>/dev/null || true
}
trap cleanup EXIT

fail() {
  echo "[rls-catalog-test] FAIL: $*" >&2
  if [ -f "$WORK/out.log" ]; then
    tail -n 20 "$WORK/out.log" >&2
  fi
  exit 1
}

su_scratch() {
  "$PSQL" "$SCRATCH_URL" -v ON_ERROR_STOP=1 --no-psqlrc -q -At "$@"
}

"$PSQL" "$DATABASE_URL" -v ON_ERROR_STOP=1 --no-psqlrc -q -c "CREATE DATABASE $SCRATCH_DB" >/dev/null
printf 'DATABASE_URL=%s\n' "$SCRATCH_URL" > "$WORK/env"
echo "[rls-catalog-test] migrating scratch database $SCRATCH_DB"
DATABASE_URL="$SCRATCH_URL" MIGRATE_IDEMPOTENCY_CHECK=0 MOMO_AGENT_SEED_MODE=none \
  sh "$REPO_ROOT/scripts/migrate.sh" > "$WORK/out.log" 2>&1 || fail "migrate.sh"

# run_verify <exceptions file or ''>: verify_rls.sh against the scratch DB.
run_verify() {
  if [ "$1" = "" ]; then
    ENV_FILE="$WORK/env" DATABASE_URL="$SCRATCH_URL" sh "$VERIFY" > "$WORK/out.log" 2>&1
  else
    ENV_FILE="$WORK/env" DATABASE_URL="$SCRATCH_URL" RLS_FORCE_EXCEPTIONS_FILE="$1" \
      sh "$VERIFY" > "$WORK/out.log" 2>&1
  fi
}

expect_green() {
  local label=$1 file=$2 needle=$3
  run_verify "$file" || fail "$label: expected green, got red"
  grep -qF '[rls] PASS' "$WORK/out.log" || fail "$label: no [rls] PASS line"
  grep -qF -- "$needle" "$WORK/out.log" || fail "$label: missing '$needle'"
  echo "[rls-catalog-test] ok  $label"
}

expect_red() {
  local label=$1 file=$2 needle=$3
  if run_verify "$file"; then
    fail "$label: expected red, got green"
  fi
  grep -qF -- "$needle" "$WORK/out.log" || fail "$label: red, but not for '$needle'"
  if grep -qF '[rls] PASS' "$WORK/out.log"; then
    fail "$label: printed [rls] PASS although it failed"
  fi
  echo "[rls-catalog-test] ok  $label"
}

tenant_tables=$(su_scratch -c "SELECT count(*) + 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'workspace_id' AND a.attnum > 0 AND NOT a.attisdropped)")
expect_green "green: real schema, committed exceptions file" "" \
  "FORCE RLS holds on $tenant_tables tenant tables (0 excepted)"

su_scratch -c "CREATE TABLE public.zz_rls6811_probe (id bigint PRIMARY KEY, workspace_id uuid NOT NULL); ALTER TABLE public.zz_rls6811_probe ENABLE ROW LEVEL SECURITY;" >/dev/null
expect_red "red 1: tenant table without FORCE" "" "RLS/FORCE missing on: zz_rls6811_probe"

printf '# test\nzz_rls6811_probe probe table created by this test\n' > "$WORK/exceptions.txt"
expect_green "green: the same table as a reasoned exception" "$WORK/exceptions.txt" \
  "FORCE RLS holds on $tenant_tables tenant tables (1 excepted)"
su_scratch -c "DROP TABLE public.zz_rls6811_probe" >/dev/null

printf 'zz_rls6811_no_such_table listed by mistake\n' > "$WORK/exceptions.txt"
expect_red "red 2: exception names a table that does not exist" "$WORK/exceptions.txt" \
  "zz_rls6811_no_such_table (no such public table)"

printf 'outbox\n' > "$WORK/exceptions.txt"
expect_red "red 3: exception without a reason" "$WORK/exceptions.txt" "'outbox' has no reason"

printf 'outbox stale line\n' > "$WORK/exceptions.txt"
expect_red "red 4: stale exception for a FORCEd table" "$WORK/exceptions.txt" \
  "outbox (already has RLS + FORCE; remove the stale exception)"

printf 'message excepting a floor table\n' > "$WORK/exceptions.txt"
expect_red "red 5: exception for a floor table" "$WORK/exceptions.txt" \
  "message (in the frozen floor; cannot be excepted)"

echo "[rls-catalog-test] PASS (2 green, 5 red)"
