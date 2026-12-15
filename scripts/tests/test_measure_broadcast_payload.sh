#!/usr/bin/env bash
# Contract & isolated-PG tests for scripts/measure_broadcast_payload.sh
# (#7336 broadcast payload + #7337 remaining outbox rows) and the Centrifugo
# no-compression/no-delta config guard (#7336).
#
# Modes:
#   default        Runs offline unit/guard tests, then real isolated-PG18 tests
#                  when TEST_PG_URL or DATABASE_URL is set or Docker is available.
#   --unit-only    Runs offline unit, shim, and Centrifugo config guard tests only.
#   --require-pg   Fails closed if neither TEST_PG_URL/DATABASE_URL nor Docker
#                  is available for the isolated-PG tests.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
TOOL="$REPO_ROOT/scripts/measure_broadcast_payload.sh"
CATALOG_CHECKER="$REPO_ROOT/scripts/tests/check_railway_catalog.py"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/oort-measure-payload-test.XXXXXX")"

UNIT_ONLY=0
REQUIRE_PG=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --unit-only) UNIT_ONLY=1; shift ;;
    --require-pg) REQUIRE_PG=1; shift ;;
    -h | --help)
      echo "Usage: scripts/tests/test_measure_broadcast_payload.sh [--unit-only|--require-pg]"
      exit 0
      ;;
    *)
      echo "[measure-payload-test] unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

CASES=0
fail() { echo "[measure-payload-test] FAIL: $*" >&2; exit 1; }
pass() { CASES=$((CASES + 1)); echo "[measure-payload-test] ok: $*"; }

DISPOSABLE_DB_NAME=""
BASE_ADMIN_PG_URL=""
PG_CONTAINER_STARTED=0

cleanup() {
  if [ -n "$DISPOSABLE_DB_NAME" ] && [ -n "$BASE_ADMIN_PG_URL" ]; then
    local psql_bin
    psql_bin="$(momo_pg_client_bin psql 2>/dev/null || true)"
    if [ -n "$psql_bin" ]; then
      "$psql_bin" "$BASE_ADMIN_PG_URL" -v ON_ERROR_STOP=0 -X -q \
        -c "DROP DATABASE IF EXISTS \"${DISPOSABLE_DB_NAME}\" WITH (FORCE);" >/dev/null 2>&1 || true
    fi
  fi
  if [ "$PG_CONTAINER_STARTED" = "1" ]; then
    oort_pg_fixed_reclaim >/dev/null 2>&1 || true
  fi
  rm -rf "$SANDBOX"
}
trap cleanup EXIT INT TERM

cd "$REPO_ROOT"

[ -x "$TOOL" ] || fail "missing executable $TOOL"
[ -f "$CATALOG_CHECKER" ] || fail "missing $CATALOG_CHECKER"
command -v python3 >/dev/null 2>&1 || fail "python3 is required"

# shellcheck source=../lib/pg_dump_custom.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/pg_dump_custom.sh"

# -----------------------------------------------------------------------------
# 1. Syntax & CLI validation (offline)
# -----------------------------------------------------------------------------
bash -n "$TOOL" || fail "bash -n $TOOL"
bash -n "$0" || fail "bash -n $0"
"$TOOL" --help >/dev/null || fail "--help failed"
if "$TOOL" --today "2026-13-45" >/dev/null 2>&1; then
  fail "invalid --today date was accepted"
fi
if "$TOOL" --today "2026-12-14'; DROP TABLE outbox;--" >/dev/null 2>&1; then
  fail "injected --today string was accepted"
fi
if "$TOOL" --now "2026-12-14 12:00:00" >/dev/null 2>&1; then
  fail "invalid --now format was accepted"
fi
if "$TOOL" --now "2026-12-14T12:00:00Z'; DROP TABLE outbox;--" >/dev/null 2>&1; then
  fail "injected --now string was accepted"
fi
pass "bash -n, --help, and strict --today / --now validation"

# -----------------------------------------------------------------------------
# 2. Owner-connection enforcement (refuse DATABASE_URL alone, match stack.outbox)
# -----------------------------------------------------------------------------
if env -u MIGRATE_DATABASE_URL DATABASE_URL="postgres://momo_app:secretpw@127.0.0.1:5432/momo" \
  "$TOOL" >/dev/null 2>"$SANDBOX/no-migrate.err"; then
  fail "tool accepted DATABASE_URL without MIGRATE_DATABASE_URL"
fi
grep -Fq "MIGRATE_DATABASE_URL" "$SANDBOX/no-migrate.err" || \
  fail "refusal error must name MIGRATE_DATABASE_URL: $(cat "$SANDBOX/no-migrate.err")"
if grep -Fq "secretpw" "$SANDBOX/no-migrate.err"; then
  fail "password leaked in refusal stderr"
fi
pass "refuses DATABASE_URL alone (requires owner MIGRATE_DATABASE_URL)"

# -----------------------------------------------------------------------------
# 3. Offline shim tests: PGOPTIONS read-only, SQL structure, stderr password
#    masking, empty-DB output, defense-in-depth allowlist, T1 compose path
# -----------------------------------------------------------------------------
FAKE_BIN="$SANDBOX/fake-bin"
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/psql" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'PGOPTIONS=%s\n' "${PGOPTIONS:-}" >"${FAKE_PSQL_CAPTURE:?}"
printf 'ARGS=%s\n' "$*" >>"${FAKE_PSQL_CAPTURE}"
cat >"${FAKE_PSQL_SQL:?}"
if [ "${FAKE_PSQL_FAIL:-0}" = "1" ]; then
  echo "psql: error: connection failed for postgres://momo:top-secret-pw@db.internal:5432/momo" >&2
  exit 2
fi
cat "${FAKE_PSQL_RESPONSE:?}"
EOF
chmod +x "$FAKE_BIN/psql"

# 3a. Empty DB response via fake psql → "표본 없음" & no ratio, PGOPTIONS read-only
cat >"$SANDBOX/empty.json" <<'EOF'
{"sample_status":"empty","today_utc":"2026-12-14","oldest_day_utc":null,"newest_day_utc":null,"total_broadcast_rows":0,"total_broadcast_bytes":0,"complete_window":{"start_utc":null,"end_utc":null,"consecutive_complete_days":0,"complete_days_with_rows":0,"meets_7d_minimum":false},"members":{"registered_active_humans":2,"registered_active_agents":1,"window_active_humans":0,"window_active_agents":0},"complete_summary":{"total_rows":0,"total_bytes":0,"by_status":{"done":{"rows":0,"payload_bytes":0},"failed":{"rows":0,"payload_bytes":0},"pending":{"rows":0,"payload_bytes":0},"processing":{"rows":0,"payload_bytes":0}},"done_no_publish":{"rows":0,"payload_bytes":0},"done_retried":{"rows":0,"payload_bytes":0},"message_edited_total":{"rows":0,"payload_bytes":0},"streaming_edits":{"messages":0,"frames":0,"bytes":0,"max_frames_per_message":0,"avg_frames_per_message":null,"avg_bytes_per_message":null,"ratio_of_broadcast":null,"pct_of_broadcast":null,"ratio_of_message_edited":null,"pct_of_message_edited":null},"by_event_type":[]},"partial_days":[],"daily_cells":[],"workspaces":[],"remaining_rows":{"as_of_utc":"2026-12-14T12:00:00Z","age_basis":"created_at","age_bucket_rule":"within_1d: <=1d; within_7d: (1d, 7d]; within_30d: (7d, 30d]; over_30d: >30d","by_kind_status":[{"kind":"broadcast","status":"done","rows":0,"payload_bytes":0,"oldest_processed_at":null,"age_buckets":{"within_1d":0,"within_7d":0,"within_30d":0,"over_30d":0}}],"by_kind":[{"kind":"broadcast","rows":0,"payload_bytes":0,"done_rows":0,"done_bytes":0,"oldest_processed_at":null,"age_buckets":{"within_1d":0,"within_7d":0,"within_30d":0,"over_30d":0}}],"totals":{"rows":0,"payload_bytes":0,"oldest_processed_at":null,"age_buckets":{"within_1d":0,"within_7d":0,"within_30d":0,"over_30d":0}},"broadcast_done_ratio":{"done_rows":0,"total_rows":0,"row_ratio":null,"row_pct":null,"done_bytes":0,"total_bytes":0,"byte_ratio":null,"byte_pct":null},"hosted_inbox_pinned_agent_jobs":{"total_rows":0,"done_rows":0,"done_bytes":0},"relation_sizes":{"table_bytes":8192,"heap_bytes":8192,"toast_bytes":0,"indexes_bytes":16384,"total_bytes":24576}}}
EOF
EMPTY_OUT="$(
  PATH="$FAKE_BIN:$PATH" \
  FAKE_PSQL_CAPTURE="$SANDBOX/empty.cap" \
  FAKE_PSQL_SQL="$SANDBOX/empty.sql" \
  FAKE_PSQL_RESPONSE="$SANDBOX/empty.json" \
  MIGRATE_DATABASE_URL="postgres://momo:top-secret-pw@127.0.0.1:5432/momo" \
  "$TOOL" --today 2026-12-14 --now 2026-12-14T12:00:00Z
)"
printf '%s\n' "$EMPTY_OUT" | grep -Fq "표본 없음" || fail "empty DB output missing 표본 없음: $EMPTY_OUT"
printf '%s\n' "$EMPTY_OUT" | grep -Fq "남은 행" || fail "empty DB output missing 남은 행 section: $EMPTY_OUT"
printf '%s\n' "$EMPTY_OUT" | grep -Fq "방송 done 비율: n/a" || fail "empty DB output missing broadcast done n/a: $EMPTY_OUT"
if printf '%s\n' "$EMPTY_OUT" | grep -Fq "%"; then
  fail "empty DB output must not calculate a percentage ratio: $EMPTY_OUT"
fi
grep -Fq "default_transaction_read_only=on" "$SANDBOX/empty.cap" || \
  fail "psql was not invoked with PGOPTIONS default_transaction_read_only=on"
grep -Fq "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;" "$SANDBOX/empty.sql" || \
  fail "SQL missing READ ONLY transaction"
grep -Fq "WHERE o.kind = 'broadcast'" "$SANDBOX/empty.sql" || \
  fail "SQL missing broadcast kind filter"
grep -Fq "o.last_error = 'no audience'" "$SANDBOX/empty.sql" || \
  fail "SQL missing relay no-audience filter"
grep -Fq "pg_catalog.pg_table_size('public.outbox'::regclass)" "$SANDBOX/empty.sql" || \
  fail "SQL missing outbox table size query"
grep -Fq "pg_catalog.pg_indexes_size('public.outbox'::regclass)" "$SANDBOX/empty.sql" || \
  fail "SQL missing outbox index size query"
grep -Fq "row_age > interval '1 day' AND row_age <= interval '7 days'" "$SANDBOX/empty.sql" || \
  fail "SQL missing exact 7-day age bucket boundary"
grep -Fq "FROM hosted_agent_inbox_event e" "$SANDBOX/empty.sql" || \
  fail "SQL missing hosted_agent_inbox_event reference check"
pass "offline shim: empty DB prints 표본 없음 + 남은 행 without ratio, read-only PGOPTIONS + SQL verified"

# 3b. Defense-in-depth allowlist folds unregistered event_type and outbox kind to `other`
cat >"$SANDBOX/poison.json" <<'EOF'
{"sample_status":"ok","today_utc":"2026-12-14","oldest_day_utc":"2026-12-10","newest_day_utc":"2026-12-14","total_broadcast_rows":1,"total_broadcast_bytes":100,"complete_window":{"start_utc":"2026-12-11","end_utc":"2026-12-13","consecutive_complete_days":3,"complete_days_with_rows":1,"meets_7d_minimum":false},"members":{"registered_active_humans":1,"registered_active_agents":0,"window_active_humans":1,"window_active_agents":0},"complete_summary":{"total_rows":1,"total_bytes":100,"by_status":{"done":{"rows":1,"payload_bytes":100},"failed":{"rows":0,"payload_bytes":0},"pending":{"rows":0,"payload_bytes":0},"processing":{"rows":0,"payload_bytes":0}},"done_no_publish":{"rows":0,"payload_bytes":0},"done_retried":{"rows":0,"payload_bytes":0},"message_edited_total":{"rows":0,"payload_bytes":0},"streaming_edits":{"messages":0,"frames":0,"bytes":0,"max_frames_per_message":0,"avg_frames_per_message":null,"avg_bytes_per_message":null,"ratio_of_broadcast":0,"pct_of_broadcast":0,"ratio_of_message_edited":null,"pct_of_message_edited":null},"by_event_type":[{"event_type":"poison.unregistered_7336","rows":1,"payload_bytes":100,"done_no_publish_rows":0,"done_no_publish_bytes":0,"done_retried_rows":0,"done_retried_bytes":0}]},"partial_days":[],"daily_cells":[{"day_utc":"2026-12-12","day_kind":"complete","event_type":"poison.unregistered_7336","status":"done","rows":1,"payload_bytes":100,"done_no_publish_rows":0,"done_no_publish_bytes":0,"done_retried_rows":0,"done_retried_bytes":0}],"workspaces":[{"workspace_ordinal":1,"complete_rows":1,"complete_bytes":100,"partial_rows":0,"partial_bytes":0}],"remaining_rows":{"as_of_utc":"2026-12-14T12:00:00Z","age_basis":"created_at","age_bucket_rule":"within_1d: <=1d; within_7d: (1d, 7d]; within_30d: (7d, 30d]; over_30d: >30d","by_kind_status":[{"kind":"poison.kind_7337","status":"done","rows":1,"payload_bytes":100,"oldest_processed_at":"2026-12-12T00:00:00Z","age_buckets":{"within_1d":0,"within_7d":1,"within_30d":0,"over_30d":0}}],"by_kind":[{"kind":"poison.kind_7337","rows":1,"payload_bytes":100,"done_rows":1,"done_bytes":100,"oldest_processed_at":"2026-12-12T00:00:00Z","age_buckets":{"within_1d":0,"within_7d":1,"within_30d":0,"over_30d":0}}],"totals":{"rows":1,"payload_bytes":100,"oldest_processed_at":"2026-12-12T00:00:00Z","age_buckets":{"within_1d":0,"within_7d":1,"within_30d":0,"over_30d":0}},"broadcast_done_ratio":{"done_rows":1,"total_rows":1,"row_ratio":1,"row_pct":100,"done_bytes":100,"total_bytes":100,"byte_ratio":1,"byte_pct":100},"hosted_inbox_pinned_agent_jobs":{"total_rows":0,"done_rows":0,"done_bytes":0},"relation_sizes":{"table_bytes":8192,"heap_bytes":8192,"toast_bytes":0,"indexes_bytes":16384,"total_bytes":24576}}}
EOF
POISON_OUT="$(
  PATH="$FAKE_BIN:$PATH" \
  FAKE_PSQL_CAPTURE="$SANDBOX/poison.cap" \
  FAKE_PSQL_SQL="$SANDBOX/poison.sql" \
  FAKE_PSQL_RESPONSE="$SANDBOX/poison.json" \
  MIGRATE_DATABASE_URL="postgres://momo:top-secret-pw@127.0.0.1:5432/momo" \
  "$TOOL" --today 2026-12-14
)"
if printf '%s\n' "$POISON_OUT" | grep -Fq "poison.unregistered_7336"; then
  fail "formatter leaked unregistered event_type"
fi
if printf '%s\n' "$POISON_OUT" | grep -Fq "poison.kind_7337"; then
  fail "formatter leaked unregistered outbox kind"
fi
printf '%s\n' "$POISON_OUT" | grep -Fq "other" || fail "formatter did not fold unregistered type/kind to other"
pass "offline shim: formatter allowlist folds unregistered event types and outbox kinds to other"

# 3c. Error stderr masks postgres password
if PATH="$FAKE_BIN:$PATH" \
  FAKE_PSQL_CAPTURE="$SANDBOX/fail.cap" \
  FAKE_PSQL_SQL="$SANDBOX/fail.sql" \
  FAKE_PSQL_RESPONSE="$SANDBOX/empty.json" \
  FAKE_PSQL_FAIL=1 \
  MIGRATE_DATABASE_URL="postgres://momo:top-secret-pw@127.0.0.1:5432/momo" \
  "$TOOL" >/dev/null 2>"$SANDBOX/fail.err"; then
  fail "failing psql must exit non-zero"
fi
if grep -Fq "top-secret-pw" "$SANDBOX/fail.err"; then
  fail "postgres password leaked in stderr: $(cat "$SANDBOX/fail.err")"
fi
pass "offline shim: stderr masks postgres credentials"

# 3d. T1 compose owner connection passes PGOPTIONS read-only to docker compose exec
cat >"$FAKE_BIN/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >"${FAKE_DOCKER_CAPTURE:?}"
cat >/dev/null
cat "${FAKE_PSQL_RESPONSE:?}"
EOF
chmod +x "$FAKE_BIN/docker"
cat >"$SANDBOX/t1.env" <<'EOF'
COMPOSE_PROJECT_NAME=oort-test-7336
POSTGRES_USER=momo_owner
POSTGRES_DB=momo_db
EOF
T1_OUT="$(
  PATH="$FAKE_BIN:$PATH" \
  FAKE_DOCKER_CAPTURE="$SANDBOX/docker.cap" \
  FAKE_PSQL_RESPONSE="$SANDBOX/empty.json" \
  "$TOOL" --env "$SANDBOX/t1.env" --today 2026-12-14
)"
grep -Fq "compose -p oort-test-7336 exec -T -e PGOPTIONS=-c default_transaction_read_only=on postgres psql -U momo_owner -d momo_db" "$SANDBOX/docker.cap" || \
  fail "T1 compose invocation mismatch: $(cat "$SANDBOX/docker.cap")"
printf '%s\n' "$T1_OUT" | grep -Fq "표본 없음" || fail "T1 compose empty output mismatch"
pass "offline shim: T1 compose owner connection + read-only PGOPTIONS verified"

# -----------------------------------------------------------------------------
# 4. Centrifugo 3-location no-compression / no-delta config guard + 9 mutations
# -----------------------------------------------------------------------------
GUARD_OUT="$(python3 "$CATALOG_CHECKER" --check-centrifugo-no-compression --prove-mutations)" || \
  fail "Centrifugo no-compression/no-delta guard failed"
for mut in \
  centrifugo-json-compression centrifugo-json-allowed-delta-types centrifugo-json-delta-publish \
  compose-centrifugo-compression compose-centrifugo-allowed-delta-types compose-centrifugo-delta-publish \
  railway-centrifugo-compression railway-centrifugo-allowed-delta-types railway-centrifugo-delta-publish
do
  printf '%s\n' "$GUARD_OUT" | grep -Fq "mutation ${mut} RED" || \
    fail "missing RED mutation proof for ${mut}: $GUARD_OUT"
done
pass "Centrifugo config guard (3 files × compression/allowed_delta_types/delta_publish = 9 RED proofs)"

if [ "$UNIT_ONLY" -eq 1 ]; then
  echo "[measure-payload-test] PASS (unit-only): $CASES case(s)"
  exit 0
fi

# -----------------------------------------------------------------------------
# 5. Real isolated PostgreSQL 18 tests
# -----------------------------------------------------------------------------
PG_TARGET_URL=""
if [ -n "${TEST_PG_URL:-}" ] || [ -n "${DATABASE_URL:-}" ]; then
  BASE_ADMIN_PG_URL="${TEST_PG_URL:-${DATABASE_URL}}"
  PSQL_BIN="$(momo_pg_client_bin psql)" || fail "psql is required for isolated PG tests"
  NONCE="$(python3 -c 'import secrets; print(secrets.token_hex(6))')"
  DISPOSABLE_DB_NAME="oort_payload_7336_${NONCE}"
  "$PSQL_BIN" "$BASE_ADMIN_PG_URL" -v ON_ERROR_STOP=1 -X -q \
    -c "CREATE DATABASE \"${DISPOSABLE_DB_NAME}\";"
  PG_TARGET_URL="$(python3 - "$BASE_ADMIN_PG_URL" "$DISPOSABLE_DB_NAME" <<'PY'
import sys
from urllib.parse import urlsplit, urlunsplit
parts = urlsplit(sys.argv[1])
print(urlunsplit((parts.scheme, parts.netloc, "/" + sys.argv[2], parts.query, parts.fragment)))
PY
)"
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  PSQL_BIN="$(momo_pg_client_bin psql)" || fail "psql is required for Docker isolated PG tests"
  # shellcheck source=../lib/isolated_pg_runner.sh
  # shellcheck disable=SC1091
  . "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"
  NONCE="$(python3 -c 'import secrets; print(secrets.token_hex(6))')"
  FREE_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  PG_PW="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
  OORT_PG_FIXED_TAG="measure-payload-7336"
  OORT_PG_FIXED_CONTAINER="oort-measure-payload-7336-${NONCE}-pg"
  OORT_PG_FIXED_PORT="$FREE_PORT"
  OORT_PG_FIXED_DB="momo_measure_test"
  OORT_PG_FIXED_USER="momo"
  OORT_PG_FIXED_PASSWORD="$PG_PW"
  OORT_PG_FIXED_JANITOR_LABEL=1
  OORT_PG_FIXED_WAIT_MODE="attempts"
  PG_CONTAINER_STARTED=1
  oort_pg_fixed_start
  PG_TARGET_URL="postgres://${OORT_PG_FIXED_USER}:${OORT_PG_FIXED_PASSWORD}@127.0.0.1:${FREE_PORT}/${OORT_PG_FIXED_DB}?sslmode=disable"
else
  if [ "$REQUIRE_PG" -eq 1 ]; then
    fail "--require-pg set, but neither TEST_PG_URL/DATABASE_URL nor Docker is available"
  fi
  echo "[measure-payload-test] skip: isolated PG tests (set TEST_PG_URL/DATABASE_URL or run with Docker)"
  echo "[measure-payload-test] PASS (offline only): $CASES case(s)"
  exit 0
fi

# Create exact 001_init.sql schema subset in disposable isolated DB
"$PSQL_BIN" "$PG_TARGET_URL" -v ON_ERROR_STOP=1 -X -q <<'SQL'
CREATE TYPE member_kind   AS ENUM ('human', 'agent');
CREATE TYPE member_status AS ENUM ('active', 'suspended', 'deleted');
CREATE TYPE channel_kind  AS ENUM ('public', 'private', 'dm');
CREATE TYPE message_type  AS ENUM ('text', 'tool_call', 'tool_result', 'diff', 'artifact', 'approval_request', 'system');
CREATE TYPE message_state AS ENUM ('sent', 'edited', 'deleted');
CREATE TYPE outbox_kind   AS ENUM ('broadcast', 'agent_job', 'push_candidate', 'webhook_delivery', 'push_system');
CREATE TYPE outbox_status AS ENUM ('pending', 'processing', 'done', 'failed');

CREATE TABLE workspace (
  id         uuid PRIMARY KEY,
  slug       text NOT NULL UNIQUE,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE member (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  kind         member_kind NOT NULL,
  status       member_status NOT NULL DEFAULT 'active',
  display_name text NOT NULL,
  handle       text NOT NULL,
  deleted_at   timestamptz
);

CREATE TABLE channel (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  kind         channel_kind NOT NULL,
  name         text
);

CREATE TABLE message (
  id               uuid PRIMARY KEY,
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id       uuid NOT NULL REFERENCES channel(id) ON DELETE CASCADE,
  seq              bigint NOT NULL,
  author_member_id uuid NOT NULL REFERENCES member(id),
  body             text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox (
  id            BIGSERIAL PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  kind          outbox_kind NOT NULL,
  status        outbox_status NOT NULL DEFAULT 'pending',
  method        text NOT NULL DEFAULT 'publish',
  payload       jsonb NOT NULL,
  partition     integer NOT NULL DEFAULT 0,
  partition_key uuid,
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  available_at  timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz
);

CREATE INDEX outbox_pending_idx ON outbox (kind, available_at, id) WHERE status = 'pending';
CREATE INDEX outbox_partition_idx ON outbox (partition_key, id) WHERE status = 'pending';
CREATE UNIQUE INDEX outbox_workspace_id_id_partition_key_kind_uniq
  ON outbox (workspace_id, id, partition_key, kind);

-- Exact hosted_agent_inbox_event FK subset (migrations 070, 071, 073) for #7337
CREATE TABLE hosted_agent_inbox_event (
  id                 uuid PRIMARY KEY,
  workspace_id       uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_member_id    uuid NOT NULL REFERENCES member(id),
  event_kind         text NOT NULL,
  source_outbox_id   bigint,
  source_outbox_kind outbox_kind GENERATED ALWAYS AS (
    CASE WHEN event_kind = 'agent_job' THEN 'agent_job'::outbox_kind END
  ) STORED,
  CONSTRAINT hosted_agent_inbox_event_outbox_fk
    FOREIGN KEY (workspace_id, source_outbox_id, agent_member_id, source_outbox_kind)
    REFERENCES outbox(workspace_id, id, partition_key, kind) ON DELETE RESTRICT
);

CREATE INDEX hosted_agent_inbox_event_outbox_ref_idx
  ON hosted_agent_inbox_event (workspace_id, source_outbox_id)
  WHERE event_kind = 'agent_job';
SQL

# -----------------------------------------------------------------------------
# PG-1: Empty DB → "표본 없음" & no ratios calculated (also with only agent_job rows)
# -----------------------------------------------------------------------------
EMPTY_PG_TEXT="$(env -u DATABASE_URL MIGRATE_DATABASE_URL="$PG_TARGET_URL" "$TOOL" --today 2026-12-14)"
EMPTY_PG_JSON="$(env -u DATABASE_URL MIGRATE_DATABASE_URL="$PG_TARGET_URL" "$TOOL" --today 2026-12-14 --json)"
python3 - "$EMPTY_PG_TEXT" "$EMPTY_PG_JSON" <<'PY'
import json, sys
text, raw = sys.argv[1], sys.argv[2]
doc = json.loads(raw)
assert doc["sample_status"] == "empty", doc
assert doc["total_broadcast_rows"] == 0, doc
assert doc["total_broadcast_bytes"] == 0, doc
se = doc["complete_summary"]["streaming_edits"]
assert se["ratio_of_broadcast"] is None, se
assert se["pct_of_broadcast"] is None, se
assert se["ratio_of_message_edited"] is None, se
assert se["pct_of_message_edited"] is None, se
assert "표본 없음" in text, text
assert "%" not in text, text
PY
pass "isolated PG: empty DB prints 표본 없음 and calculates no ratios"

# Seed workspace/member/channel/message + 2 agent_job rows ONLY → still empty broadcast sample
"$PSQL_BIN" "$PG_TARGET_URL" -v ON_ERROR_STOP=1 -X -q <<'SQL'
INSERT INTO workspace (id, slug, name) VALUES
  ('11111111-2222-3333-4444-555555555555', 'canary-ws-slug-7336', 'Canary Workspace Name 7336');

INSERT INTO member (id, workspace_id, kind, status, display_name, handle) VALUES
  ('22222222-1111-1111-1111-111111111111', '11111111-2222-3333-4444-555555555555', 'human', 'active', 'Canary Human One', 'canary_h1'),
  ('22222222-2222-2222-2222-222222222222', '11111111-2222-3333-4444-555555555555', 'human', 'active', 'Canary Human Two', 'canary_h2'),
  ('33333333-1111-1111-1111-111111111111', '11111111-2222-3333-4444-555555555555', 'agent', 'active', 'Canary Agent One', 'canary_a1');

INSERT INTO channel (id, workspace_id, kind, name) VALUES
  ('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '11111111-2222-3333-4444-555555555555', 'public', 'canary-secret-channel-7336');

-- Window-active authors on complete day 2026-12-12: 1 human + 1 agent
INSERT INTO message (id, workspace_id, channel_id, seq, author_member_id, body, created_at) VALUES
  ('44444444-1111-1111-1111-111111111111', '11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, '22222222-1111-1111-1111-111111111111', 'CANARY_SECRET_BODY_ALPHA_7336', '2026-12-12T10:00:00Z'),
  ('99999999-8888-7777-6666-555555555555', '11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 2, '33333333-1111-1111-1111-111111111111', 'stream answer', '2026-12-12T10:01:00Z');

-- agent_job 2 (rows 301, 302 — MUST NOT be included in broadcast totals)
INSERT INTO outbox (id, workspace_id, kind, status, attempts, last_error, created_at, payload) VALUES
  (301, '11111111-2222-3333-4444-555555555555', 'agent_job', 'done', 1, NULL, '2026-12-12T09:00:00Z',
   '{"agent_member_id":"33333333-1111-1111-1111-111111111111","prompt":"agent-job-canary-1"}'::jsonb),
  (302, '11111111-2222-3333-4444-555555555555', 'agent_job', 'pending', 0, NULL, '2026-12-12T09:05:00Z',
   '{"agent_member_id":"33333333-1111-1111-1111-111111111111","prompt":"agent-job-canary-2"}'::jsonb);
SQL

AGENT_ONLY_TEXT="$(env -u DATABASE_URL MIGRATE_DATABASE_URL="$PG_TARGET_URL" "$TOOL" --today 2026-12-14)"
printf '%s\n' "$AGENT_ONLY_TEXT" | grep -Fq "표본 없음" || fail "agent_job-only DB must still print 표본 없음"
if printf '%s\n' "$AGENT_ONLY_TEXT" | grep -Fq "%"; then
  fail "agent_job-only DB must not calculate ratios"
fi
pass "isolated PG: agent_job-only DB still prints 표본 없음 with no ratios"

# -----------------------------------------------------------------------------
# PG-2: Seed known-byte broadcast rows + partial days + canary secrets
# -----------------------------------------------------------------------------
"$PSQL_BIN" "$PG_TARGET_URL" -v ON_ERROR_STOP=1 -X -q <<'SQL'
-- Row 101: oldest incomplete day (2026-12-10) — excluded from complete-day totals
INSERT INTO outbox (id, workspace_id, kind, status, attempts, last_error, created_at, payload) VALUES
  (101, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-10T23:50:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"44444444-0000-0000-0000-000000000101","body":"oldest-day-canary-7336"}}}'::jsonb);

-- Complete day (2026-12-12):
-- 일반 글 2 (rows 201, 202 — row 202 includes multi-byte Korean text)
INSERT INTO outbox (id, workspace_id, kind, status, attempts, last_error, created_at, payload) VALUES
  (201, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-12T01:00:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"44444444-1111-1111-1111-111111111111","body":"CANARY_SECRET_BODY_ALPHA_7336"}}}'::jsonb),
  (202, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-12T01:05:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"44444444-1111-1111-1111-111111111112","body":"CANARY_SECRET_BODY_BETA_7336 한글바이트"}}}'::jsonb),
  -- 일반 수정 1 (row 203 — no momo.stream)
  (203, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-12T02:00:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.edited","payload":{"id":"44444444-1111-1111-1111-111111111111","body":"CANARY_SECRET_EDIT_7336","props":{}}}}'::jsonb),
  -- 같은 메시지의 스트리밍 수정 3 (rows 204, 205, 206 — same message id + streaming=true)
  (204, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-12T03:00:01Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.edited","payload":{"id":"99999999-8888-7777-6666-555555555555","body":"chunk1","props":{"momo.stream":{"rev":1,"streaming":true}}}}}'::jsonb),
  (205, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-12T03:00:02Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.edited","payload":{"id":"99999999-8888-7777-6666-555555555555","body":"chunk1 chunk2","props":{"momo.stream":{"rev":2,"streaming":true}}}}}'::jsonb),
  (206, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-12T03:00:03Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.edited","payload":{"id":"99999999-8888-7777-6666-555555555555","body":"chunk1 chunk2 chunk3","props":{"momo.stream":{"rev":3,"streaming":true}}}}}'::jsonb),
  -- 스트림 닫는 프레임 1 (row 207 — streaming=false → excluded from streaming edit sum)
  (207, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-12T03:00:04Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.edited","payload":{"id":"99999999-8888-7777-6666-555555555555","body":"chunk1 chunk2 chunk3 final","props":{"momo.stream":{"rev":4,"streaming":false}}}}}'::jsonb),
  -- 발행 없이 닫힌 done 1 (row 208 — relay note last_error='no audience')
  (208, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, 'no audience', '2026-12-12T04:00:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"44444444-1111-1111-1111-111111111118","body":"no-audience-frame"}}}'::jsonb),
  -- failed 1 (row 209)
  (209, '11111111-2222-3333-4444-555555555555', 'broadcast', 'failed', 8, 'CANARY_ERROR_TEXT_7336', '2026-12-12T05:00:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"44444444-1111-1111-1111-111111111119","body":"failed-frame"}}}'::jsonb),
  -- 재시도 done 1 (row 210 — attempts=2)
  (210, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 2, NULL, '2026-12-12T06:00:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"44444444-1111-1111-1111-111111111120","body":"retried-frame"}}}'::jsonb),
  -- pending 1 (row 211)
  (211, '11111111-2222-3333-4444-555555555555', 'broadcast', 'pending', 0, NULL, '2026-12-12T07:00:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"reaction.added","payload":{"emoji":"thumbsup"}}}'::jsonb),
  -- 미등록 종류 1 (row 212 — must map to 'other' with 0 raw leakage)
  (212, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 1, NULL, '2026-12-12T08:00:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"canary.unregistered_event_7336","payload":{"body":"unregistered-body-canary-7336"}}}'::jsonb),
  -- today incomplete day (2026-12-14) — excluded from complete-day totals
  (401, '11111111-2222-3333-4444-555555555555', 'broadcast', 'processing', 1, NULL, '2026-12-14T00:10:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"44444444-0000-0000-0000-000000000401","body":"today-canary-7336"}}}'::jsonb);
SQL

# Read exact per-row octet_length(payload::text) directly from PG to compute independent hand-calculated expectations.
ROW_BYTES="$("$PSQL_BIN" "$PG_TARGET_URL" -At -F $'\t' -v ON_ERROR_STOP=1 -X -q \
  -c "SELECT id, octet_length(payload::text) FROM outbox ORDER BY id;")"

PG_OUT_TEXT="$(env -u DATABASE_URL MIGRATE_DATABASE_URL="$PG_TARGET_URL" "$TOOL" --today 2026-12-14)"
PG_OUT_JSON="$(env -u DATABASE_URL MIGRATE_DATABASE_URL="$PG_TARGET_URL" "$TOOL" --today 2026-12-14 --json)"

python3 - "$ROW_BYTES" "$PG_OUT_TEXT" "$PG_OUT_JSON" <<'PY'
import json
import sys
from decimal import Decimal, ROUND_HALF_UP

row_bytes_raw, out_text, out_json_raw = sys.argv[1], sys.argv[2], sys.argv[3]
b = {}
for line in row_bytes_raw.strip().splitlines():
    rid, sz = line.split("\t")
    b[int(rid)] = int(sz)

doc = json.loads(out_json_raw)

# Hand-calculated exact expectations
complete_ids = [201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212]
stream_ids = [204, 205, 206]
edited_ids = [203, 204, 205, 206, 207]
done_ids = [201, 202, 203, 204, 205, 206, 207, 208, 210, 212]

complete_total_bytes = sum(b[i] for i in complete_ids)
stream_total_bytes = sum(b[i] for i in stream_ids)
edited_total_bytes = sum(b[i] for i in edited_ids)
done_total_bytes = sum(b[i] for i in done_ids)
all_broadcast_bytes = complete_total_bytes + b[101] + b[401]

def pg_round(num: int, den: int, places: int) -> float:
    q = Decimal(10) ** (-places)
    return float((Decimal(num) / Decimal(den)).quantize(q, rounding=ROUND_HALF_UP))

assert doc["sample_status"] == "ok", doc
assert doc["today_utc"] == "2026-12-14", doc
assert doc["oldest_day_utc"] == "2026-12-10", doc
assert doc["newest_day_utc"] == "2026-12-14", doc
assert doc["total_broadcast_rows"] == 14, doc  # 12 complete + 1 oldest + 1 today (excludes 2 agent_job!)
assert doc["total_broadcast_bytes"] == all_broadcast_bytes, (doc["total_broadcast_bytes"], all_broadcast_bytes)

cw = doc["complete_window"]
assert cw["start_utc"] == "2026-12-11", cw
assert cw["end_utc"] == "2026-12-13", cw
assert cw["consecutive_complete_days"] == 3, cw
assert cw["complete_days_with_rows"] == 1, cw
assert cw["meets_7d_minimum"] is False, cw

members = doc["members"]
assert members == {
    "registered_active_humans": 2,
    "registered_active_agents": 1,
    "window_active_humans": 1,
    "window_active_agents": 1,
}, members

cs = doc["complete_summary"]
assert cs["total_rows"] == 12, cs
assert cs["total_bytes"] == complete_total_bytes, (cs["total_bytes"], complete_total_bytes)
assert cs["by_status"]["done"] == {"rows": 10, "payload_bytes": done_total_bytes}, cs["by_status"]
assert cs["by_status"]["failed"] == {"rows": 1, "payload_bytes": b[209]}, cs["by_status"]
assert cs["by_status"]["pending"] == {"rows": 1, "payload_bytes": b[211]}, cs["by_status"]
assert cs["by_status"]["processing"] == {"rows": 0, "payload_bytes": 0}, cs["by_status"]
assert cs["done_no_publish"] == {"rows": 1, "payload_bytes": b[208]}, cs["done_no_publish"]
assert cs["done_retried"] == {"rows": 1, "payload_bytes": b[210]}, cs["done_retried"]
assert cs["message_edited_total"] == {"rows": 5, "payload_bytes": edited_total_bytes}, cs["message_edited_total"]

se = cs["streaming_edits"]
assert se["messages"] == 1, se
assert se["frames"] == 3, se
assert se["bytes"] == stream_total_bytes, se
assert se["max_frames_per_message"] == 3, se
assert float(se["ratio_of_broadcast"]) == pg_round(stream_total_bytes, complete_total_bytes, 6), se
assert float(se["pct_of_broadcast"]) == pg_round(stream_total_bytes * 100, complete_total_bytes, 2), se
assert float(se["ratio_of_message_edited"]) == pg_round(stream_total_bytes, edited_total_bytes, 6), se
assert float(se["pct_of_message_edited"]) == pg_round(stream_total_bytes * 100, edited_total_bytes, 2), se

# Verify exact daily_cells (day x event_type x status)
cells = {
    (c["day_utc"], c["day_kind"], c["event_type"], c["status"]): c
    for c in doc["daily_cells"]
}
expected_cells = {
    ("2026-12-10", "oldest", "message.new", "done"): (1, b[101], 0, 0, 0, 0),
    ("2026-12-12", "complete", "message.edited", "done"): (5, edited_total_bytes, 0, 0, 0, 0),
    ("2026-12-12", "complete", "message.new", "done"): (4, b[201] + b[202] + b[208] + b[210], 1, b[208], 1, b[210]),
    ("2026-12-12", "complete", "message.new", "failed"): (1, b[209], 0, 0, 0, 0),
    ("2026-12-12", "complete", "other", "done"): (1, b[212], 0, 0, 0, 0),
    ("2026-12-12", "complete", "reaction.added", "pending"): (1, b[211], 0, 0, 0, 0),
    ("2026-12-14", "today", "message.new", "processing"): (1, b[401], 0, 0, 0, 0),
}
assert set(cells.keys()) == set(expected_cells.keys()), (sorted(cells.keys()), sorted(expected_cells.keys()))
for key, (rows, pbytes, np_rows, np_bytes, rt_rows, rt_bytes) in expected_cells.items():
    got = cells[key]
    assert (
        got["rows"],
        got["payload_bytes"],
        got["done_no_publish_rows"],
        got["done_no_publish_bytes"],
        got["done_retried_rows"],
        got["done_retried_bytes"],
    ) == (rows, pbytes, np_rows, np_bytes, rt_rows, rt_bytes), (key, got)

# Partial days shown separately and excluded from complete_summary
partials = {(p["day_utc"], p["day_kind"]): p for p in doc["partial_days"]}
assert set(partials.keys()) == {("2026-12-10", "oldest"), ("2026-12-14", "today")}, partials
assert partials[("2026-12-10", "oldest")]["rows"] == 1
assert partials[("2026-12-10", "oldest")]["payload_bytes"] == b[101]
assert partials[("2026-12-14", "today")]["rows"] == 1
assert partials[("2026-12-14", "today")]["payload_bytes"] == b[401]

# Workspace ordinal only (no UUID)
assert doc["workspaces"] == [
    {"workspace_ordinal": 1, "complete_rows": 12, "complete_bytes": complete_total_bytes, "partial_rows": 2, "partial_bytes": b[101] + b[401]}
], doc["workspaces"]

# Zero leakage check across BOTH human-readable text and JSON output
canaries = [
    "11111111-2222-3333-4444-555555555555",
    "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    "99999999-8888-7777-6666-555555555555",
    "canary-ws-slug-7336",
    "Canary Workspace Name 7336",
    "canary-secret-channel-7336",
    "CANARY_SECRET_BODY_ALPHA_7336",
    "CANARY_SECRET_BODY_BETA_7336",
    "CANARY_SECRET_EDIT_7336",
    "CANARY_ERROR_TEXT_7336",
    "canary.unregistered_event_7336",
    "unregistered-body-canary-7336",
    "oldest-day-canary-7336",
    "today-canary-7336",
    "agent-job-canary-1",
    "agent-job-canary-2",
]
for label, content in (("text", out_text), ("json", out_json_raw)):
    for c in canaries:
        assert c not in content, f"canary {c!r} leaked into {label} output"

assert "ws-1:" in out_text, out_text
assert "other" in out_text, out_text
PY
pass "isolated PG: known-byte fixture counts, byte sums, streaming ratio, partial-day exclusion, and zero leakage exact match"

# -----------------------------------------------------------------------------
# PG-3: Write 0 — injecting an UPDATE line into the tool must fail RED
# -----------------------------------------------------------------------------
ATTEMPTS_BEFORE="$("$PSQL_BIN" "$PG_TARGET_URL" -At -v ON_ERROR_STOP=1 -X -q -c "SELECT SUM(attempts) FROM outbox;")"
SAB_TOOL="$SANDBOX/measure_broadcast_payload_sabotaged.sh"
cp "$TOOL" "$SAB_TOOL"
chmod +x "$SAB_TOOL"
python3 - "$SAB_TOOL" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
text = p.read_text(encoding="utf-8")
needle = "SET LOCAL statement_timeout = '30s';\n"
assert text.count(needle) == 1, f"expected 1 timeout line, got {text.count(needle)}"
p.write_text(text.replace(needle, needle + "UPDATE outbox SET attempts = attempts + 1;\n", 1), encoding="utf-8")
PY

if env -u DATABASE_URL OORT_ROOT="$REPO_ROOT" MIGRATE_DATABASE_URL="$PG_TARGET_URL" \
  "$SAB_TOOL" --today 2026-12-14 >/dev/null 2>"$SANDBOX/sab.err"; then
  fail "sabotage (injected UPDATE) succeeded — read-only transaction guard is not load-bearing"
fi
grep -Eqi "read-only transaction" "$SANDBOX/sab.err" || \
  fail "sabotage failed without read-only transaction error: $(cat "$SANDBOX/sab.err")"
ATTEMPTS_AFTER="$("$PSQL_BIN" "$PG_TARGET_URL" -At -v ON_ERROR_STOP=1 -X -q -c "SELECT SUM(attempts) FROM outbox;")"
[ "$ATTEMPTS_BEFORE" = "$ATTEMPTS_AFTER" ] || \
  fail "sabotage mutated outbox (before=$ATTEMPTS_BEFORE after=$ATTEMPTS_AFTER)"
pass "isolated PG sabotage: injected UPDATE rejected by read-only transaction (writes=0)"

# -----------------------------------------------------------------------------
# PG-4 (#7337): Remaining rows inventory (5 kinds × 4 statuses, oldest
# processed_at, exact 7-day boundary, broadcast done ratio, hosted-inbox pinned
# agent_job, outbox table/index sizes, zero leakage)
# -----------------------------------------------------------------------------
"$PSQL_BIN" "$PG_TARGET_URL" -v ON_ERROR_STOP=1 -X -q <<'SQL'
DELETE FROM hosted_agent_inbox_event;
DELETE FROM outbox;

-- Reference clock for PG-4: --now 2026-12-14T12:00:00Z
-- Age bucket contract (created_at):
--   within_1d:  <= 1 day
--   within_7d:  > 1 day AND <= 7 days   (exact 7 days lands HERE)
--   within_30d: > 7 days AND <= 30 days (7 days + 1 second lands HERE)
--   over_30d:   > 30 days

INSERT INTO outbox (id, workspace_id, kind, status, method, partition_key, attempts, last_error, created_at, processed_at, payload) VALUES
  -- broadcast done: 12h (<=1d), 2d (within_7d), EXACT 7d (within_7d), 7d+1s (within_30d), 10d (within_30d), 40d (over_30d)
  (701, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-12-14T00:00:00Z', '2026-12-14T00:00:05Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"701","body":"CANARY_7337_BC_12H"}}}'::jsonb),
  (702, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-12-12T12:00:00Z', '2026-12-12T12:00:05Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"702","body":"CANARY_7337_BC_2D"}}}'::jsonb),
  (703, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-12-07T12:00:00Z', '2026-12-07T12:00:05Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.edited","payload":{"id":"703","body":"CANARY_7337_BC_EXACT_7D"}}}'::jsonb),
  (704, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-12-07T11:59:59Z', '2026-12-07T12:00:01Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.edited","payload":{"id":"704","body":"CANARY_7337_BC_7D_PLUS_1S"}}}'::jsonb),
  (705, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-12-04T12:00:00Z', '2026-12-04T12:00:05Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"705","body":"CANARY_7337_BC_10D 한글"}}}'::jsonb),
  (706, '11111111-2222-3333-4444-555555555555', 'broadcast', 'done', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-11-04T12:00:00Z', '2026-11-04T12:00:05Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"706","body":"CANARY_7337_BC_40D"}}}'::jsonb),
  -- broadcast old failed (35d), pending (2h), processing (1h)
  (707, '11111111-2222-3333-4444-555555555555', 'broadcast', 'failed', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 8, 'CANARY_7337_FAILED_ERR',
   '2026-11-09T12:00:00Z', '2026-11-09T12:01:00Z',
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"707","body":"CANARY_7337_BC_FAILED"}}}'::jsonb),
  (708, '11111111-2222-3333-4444-555555555555', 'broadcast', 'pending', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 0, NULL,
   '2026-12-14T10:00:00Z', NULL,
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"708","body":"CANARY_7337_BC_PENDING"}}}'::jsonb),
  (709, '11111111-2222-3333-4444-555555555555', 'broadcast', 'processing', 'publish', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-12-14T11:00:00Z', NULL,
   '{"channel":"ch:ws11111111-2222-3333-4444-555555555555.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","data":{"type":"message.new","payload":{"id":"709","body":"CANARY_7337_BC_PROCESSING"}}}'::jsonb),
  -- push_candidate done (5d) & push_system done (15d)
  (710, '11111111-2222-3333-4444-555555555555', 'push_candidate', 'done', 'push', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-12-09T12:00:00Z', '2026-12-09T12:00:10Z',
   '{"message_id":"44444444-1111-1111-1111-111111111111","note":"CANARY_7337_PUSH_CAND"}'::jsonb),
  (711, '11111111-2222-3333-4444-555555555555', 'push_system', 'done', 'push', '22222222-1111-1111-1111-111111111111', 1, NULL,
   '2026-11-29T12:00:00Z', '2026-11-29T12:00:10Z',
   '{"schema":"momo.push_system.v1","reason":"test_notification","note":"CANARY_7337_PUSH_SYS"}'::jsonb),
  -- webhook_delivery done (3d)
  (712, '11111111-2222-3333-4444-555555555555', 'webhook_delivery', 'done', 'post', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1, NULL,
   '2026-12-11T12:00:00Z', '2026-12-11T12:00:10Z',
   '{"schema":"momo.webhook_delivery.v1","note":"CANARY_7337_WEBHOOK"}'::jsonb),
  -- agent_job done × 2: 713 pinned by hosted_agent_inbox_event (20d), 714 unreferenced (45d)
  (713, '11111111-2222-3333-4444-555555555555', 'agent_job', 'done', 'gateway', '33333333-1111-1111-1111-111111111111', 1, NULL,
   '2026-11-24T12:00:00Z', '2026-11-24T12:00:10Z',
   '{"agent_member_id":"33333333-1111-1111-1111-111111111111","prompt":"CANARY_7337_AGENT_PINNED"}'::jsonb),
  (714, '11111111-2222-3333-4444-555555555555', 'agent_job', 'done', 'publish', '33333333-1111-1111-1111-111111111111', 1, NULL,
   '2026-10-30T12:00:00Z', '2026-10-30T12:00:10Z',
   '{"agent_member_id":"33333333-1111-1111-1111-111111111111","prompt":"CANARY_7337_AGENT_UNPINNED"}'::jsonb);

INSERT INTO hosted_agent_inbox_event (id, workspace_id, agent_member_id, event_kind, source_outbox_id) VALUES
  ('eeeeeeee-1111-2222-3333-444444444444', '11111111-2222-3333-4444-555555555555', '33333333-1111-1111-1111-111111111111', 'agent_job', 713);
SQL

ROW_BYTES_7337="$("$PSQL_BIN" "$PG_TARGET_URL" -At -F $'\t' -v ON_ERROR_STOP=1 -X -q \
  -c "SELECT id, octet_length(payload::text) FROM outbox ORDER BY id;")"
PG4_TEXT="$(env -u DATABASE_URL MIGRATE_DATABASE_URL="$PG_TARGET_URL" "$TOOL" --today 2026-12-14 --now 2026-12-14T12:00:00Z)"
PG4_JSON="$(env -u DATABASE_URL MIGRATE_DATABASE_URL="$PG_TARGET_URL" "$TOOL" --today 2026-12-14 --now 2026-12-14T12:00:00Z --json)"
PG4_SHIFT_JSON="$(env -u DATABASE_URL MIGRATE_DATABASE_URL="$PG_TARGET_URL" "$TOOL" --today 2026-12-14 --now 2026-12-14T12:00:01Z --json)"

python3 - "$ROW_BYTES_7337" "$PG4_TEXT" "$PG4_JSON" "$PG4_SHIFT_JSON" <<'PY'
import json
import sys
from decimal import Decimal, ROUND_HALF_UP

row_bytes_raw, out_text, out_json_raw, shift_json_raw = sys.argv[1:5]
b = {}
for line in row_bytes_raw.strip().splitlines():
    rid, sz = line.split("\t")
    b[int(rid)] = int(sz)

def pg_round(num: int, den: int, places: int) -> float:
    q = Decimal(10) ** (-places)
    return float((Decimal(num) / Decimal(den)).quantize(q, rounding=ROUND_HALF_UP))

doc = json.loads(out_json_raw)
rem = doc["remaining_rows"]
assert rem["as_of_utc"] == "2026-12-14T12:00:00Z", rem
assert rem["age_basis"] == "created_at", rem

# All 5 kinds × 4 statuses = 20 cells in fixed order
assert len(rem["by_kind_status"]) == 20, len(rem["by_kind_status"])
cells = {(r["kind"], r["status"]): r for r in rem["by_kind_status"]}

bc_done_ids = [701, 702, 703, 704, 705, 706]
bc_all_ids = [701, 702, 703, 704, 705, 706, 707, 708, 709]
all_ids = list(range(701, 715))

expected_nonzero = {
    ("broadcast", "done"): (6, sum(b[i] for i in bc_done_ids), "2026-11-04T12:00:05Z", {"within_1d": 1, "within_7d": 2, "within_30d": 2, "over_30d": 1}),
    ("broadcast", "failed"): (1, b[707], "2026-11-09T12:01:00Z", {"within_1d": 0, "within_7d": 0, "within_30d": 0, "over_30d": 1}),
    ("broadcast", "pending"): (1, b[708], None, {"within_1d": 1, "within_7d": 0, "within_30d": 0, "over_30d": 0}),
    ("broadcast", "processing"): (1, b[709], None, {"within_1d": 1, "within_7d": 0, "within_30d": 0, "over_30d": 0}),
    ("push_candidate", "done"): (1, b[710], "2026-12-09T12:00:10Z", {"within_1d": 0, "within_7d": 1, "within_30d": 0, "over_30d": 0}),
    ("push_system", "done"): (1, b[711], "2026-11-29T12:00:10Z", {"within_1d": 0, "within_7d": 0, "within_30d": 1, "over_30d": 0}),
    ("webhook_delivery", "done"): (1, b[712], "2026-12-11T12:00:10Z", {"within_1d": 0, "within_7d": 1, "within_30d": 0, "over_30d": 0}),
    ("agent_job", "done"): (2, b[713] + b[714], "2026-10-30T12:00:10Z", {"within_1d": 0, "within_7d": 0, "within_30d": 1, "over_30d": 1}),
}

for kind in ("broadcast", "agent_job", "push_candidate", "push_system", "webhook_delivery"):
    for status in ("done", "failed", "pending", "processing"):
        got = cells[(kind, status)]
        exp = expected_nonzero.get(
            (kind, status),
            (0, 0, None, {"within_1d": 0, "within_7d": 0, "within_30d": 0, "over_30d": 0}),
        )
        assert (got["rows"], got["payload_bytes"], got["oldest_processed_at"], got["age_buckets"]) == exp, (
            (kind, status), got, exp
        )

# Exact 7-day boundary sharpness: shifting --now by +1s moves row 703 (exact 7d) from within_7d -> within_30d
shift_rem = json.loads(shift_json_raw)["remaining_rows"]
shift_bc_done = {(r["kind"], r["status"]): r for r in shift_rem["by_kind_status"]}[("broadcast", "done")]
assert shift_bc_done["age_buckets"] == {"within_1d": 1, "within_7d": 1, "within_30d": 3, "over_30d": 1}, shift_bc_done

# Totals
assert rem["totals"] == {
    "rows": 14,
    "payload_bytes": sum(b[i] for i in all_ids),
    "oldest_processed_at": "2026-10-30T12:00:10Z",
    "age_buckets": {"within_1d": 3, "within_7d": 4, "within_30d": 4, "over_30d": 3},
}, rem["totals"]

# L1: the 20 cells must add up to the totals (a kind outside the allowlist turns this red)
assert sum(r["rows"] for r in rem["by_kind_status"]) == rem["totals"]["rows"], (rem["by_kind_status"], rem["totals"])
assert sum(r["payload_bytes"] for r in rem["by_kind_status"]) == rem["totals"]["payload_bytes"], (rem["by_kind_status"], rem["totals"])

# Broadcast done ratio (rows and bytes)
bc_done_bytes = sum(b[i] for i in bc_done_ids)
bc_all_bytes = sum(b[i] for i in bc_all_ids)
bdr = rem["broadcast_done_ratio"]
assert bdr["done_rows"] == 6, bdr
assert bdr["total_rows"] == 9, bdr
assert float(bdr["row_ratio"]) == pg_round(6, 9, 6), bdr
assert float(bdr["row_pct"]) == pg_round(600, 9, 2), bdr
assert bdr["done_bytes"] == bc_done_bytes, bdr
assert bdr["total_bytes"] == bc_all_bytes, bdr
assert float(bdr["byte_ratio"]) == pg_round(bc_done_bytes, bc_all_bytes, 6), bdr
assert float(bdr["byte_pct"]) == pg_round(bc_done_bytes * 100, bc_all_bytes, 2), bdr

print(
    "[PG-4 sample] total_rows=%d payload_bytes=%d broadcast_done=%d/%d rows (%s%%) bytes=%d/%d (%s%%) relation_sizes=%s"
    % (rem["totals"]["rows"], rem["totals"]["payload_bytes"], bdr["done_rows"], bdr["total_rows"], bdr["row_pct"],
       bdr["done_bytes"], bdr["total_bytes"], bdr["byte_pct"], rem["relation_sizes"]),
    file=sys.stderr,
)

# Hosted inbox pinned agent_job (713 pinned, 714 unpinned — neither dropped nor double-counted)
assert rem["hosted_inbox_pinned_agent_jobs"] == {
    "total_rows": 1,
    "done_rows": 1,
    "done_bytes": b[713],
}, rem["hosted_inbox_pinned_agent_jobs"]

# Relation sizes (real PG sizes: total == table + indexes, both > 0)
sz = rem["relation_sizes"]
assert sz["table_bytes"] > 0, sz
assert sz["heap_bytes"] > 0, sz
assert sz["table_bytes"] >= sz["heap_bytes"], sz
assert sz["toast_bytes"] >= 0, sz
assert sz["indexes_bytes"] > 0, sz
assert sz["total_bytes"] == sz["table_bytes"] + sz["indexes_bytes"], sz

# Zero leakage across BOTH text and JSON outputs
canaries_7337 = [
    "11111111-2222-3333-4444-555555555555",
    "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    "33333333-1111-1111-1111-111111111111",
    "eeeeeeee-1111-2222-3333-444444444444",
    "CANARY_7337_BC_12H",
    "CANARY_7337_BC_2D",
    "CANARY_7337_BC_EXACT_7D",
    "CANARY_7337_BC_7D_PLUS_1S",
    "CANARY_7337_BC_10D",
    "CANARY_7337_BC_40D",
    "CANARY_7337_FAILED_ERR",
    "CANARY_7337_BC_FAILED",
    "CANARY_7337_BC_PENDING",
    "CANARY_7337_BC_PROCESSING",
    "CANARY_7337_PUSH_CAND",
    "CANARY_7337_PUSH_SYS",
    "CANARY_7337_WEBHOOK",
    "CANARY_7337_AGENT_PINNED",
    "CANARY_7337_AGENT_UNPINNED",
]
for label, content in (("text", out_text), ("json", out_json_raw)):
    for c in canaries_7337:
        assert c not in content, f"canary {c!r} leaked into {label} output"

for required_text in (
    "-- 남은 행",
    "broadcast\tdone\trows=6",
    "push_candidate\tdone\trows=1",
    "push_system\tdone\trows=1",
    "webhook_delivery\tdone\trows=1",
    "agent_job\tdone\trows=2",
    "hosted_inbox 참조 agent_job: total=1 done=1",
    "outbox 크기(bytes): table=",
):
    assert required_text in out_text, f"missing {required_text!r} in text:\n{out_text}"
PY
pass "isolated PG (#7337): 5x4 remaining-rows matrix, exact 7d boundary, broadcast done ratio, hosted-inbox pinned agent_job, relation sizes, zero leakage"

echo "[measure-payload-test] PASS: $CASES case(s)"
