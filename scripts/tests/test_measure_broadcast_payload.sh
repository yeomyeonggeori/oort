#!/usr/bin/env bash
# Contract & isolated-PG tests for scripts/measure_broadcast_payload.sh and
# the Centrifugo no-compression/no-delta config guard (#7336).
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
pass "bash -n, --help, and strict --today validation"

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
{"sample_status":"empty","today_utc":"2026-12-14","oldest_day_utc":null,"newest_day_utc":null,"total_broadcast_rows":0,"total_broadcast_bytes":0,"complete_window":{"start_utc":null,"end_utc":null,"consecutive_complete_days":0,"complete_days_with_rows":0,"meets_7d_minimum":false},"members":{"registered_active_humans":2,"registered_active_agents":1,"window_active_humans":0,"window_active_agents":0},"complete_summary":{"total_rows":0,"total_bytes":0,"by_status":{"done":{"rows":0,"payload_bytes":0},"failed":{"rows":0,"payload_bytes":0},"pending":{"rows":0,"payload_bytes":0},"processing":{"rows":0,"payload_bytes":0}},"done_no_publish":{"rows":0,"payload_bytes":0},"done_retried":{"rows":0,"payload_bytes":0},"message_edited_total":{"rows":0,"payload_bytes":0},"streaming_edits":{"messages":0,"frames":0,"bytes":0,"max_frames_per_message":0,"avg_frames_per_message":null,"avg_bytes_per_message":null,"ratio_of_broadcast":null,"pct_of_broadcast":null,"ratio_of_message_edited":null,"pct_of_message_edited":null},"by_event_type":[]},"partial_days":[],"daily_cells":[],"workspaces":[]}
EOF
EMPTY_OUT="$(
  PATH="$FAKE_BIN:$PATH" \
  FAKE_PSQL_CAPTURE="$SANDBOX/empty.cap" \
  FAKE_PSQL_SQL="$SANDBOX/empty.sql" \
  FAKE_PSQL_RESPONSE="$SANDBOX/empty.json" \
  MIGRATE_DATABASE_URL="postgres://momo:top-secret-pw@127.0.0.1:5432/momo" \
  "$TOOL" --today 2026-12-14
)"
printf '%s\n' "$EMPTY_OUT" | grep -Fq "표본 없음" || fail "empty DB output missing 표본 없음: $EMPTY_OUT"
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
pass "offline shim: empty DB prints 표본 없음 without ratio, read-only PGOPTIONS + SQL verified"

# 3b. Defense-in-depth allowlist folds unregistered event_type to `other`
cat >"$SANDBOX/poison.json" <<'EOF'
{"sample_status":"ok","today_utc":"2026-12-14","oldest_day_utc":"2026-12-10","newest_day_utc":"2026-12-14","total_broadcast_rows":1,"total_broadcast_bytes":100,"complete_window":{"start_utc":"2026-12-11","end_utc":"2026-12-13","consecutive_complete_days":3,"complete_days_with_rows":1,"meets_7d_minimum":false},"members":{"registered_active_humans":1,"registered_active_agents":0,"window_active_humans":1,"window_active_agents":0},"complete_summary":{"total_rows":1,"total_bytes":100,"by_status":{"done":{"rows":1,"payload_bytes":100},"failed":{"rows":0,"payload_bytes":0},"pending":{"rows":0,"payload_bytes":0},"processing":{"rows":0,"payload_bytes":0}},"done_no_publish":{"rows":0,"payload_bytes":0},"done_retried":{"rows":0,"payload_bytes":0},"message_edited_total":{"rows":0,"payload_bytes":0},"streaming_edits":{"messages":0,"frames":0,"bytes":0,"max_frames_per_message":0,"avg_frames_per_message":null,"avg_bytes_per_message":null,"ratio_of_broadcast":0,"pct_of_broadcast":0,"ratio_of_message_edited":null,"pct_of_message_edited":null},"by_event_type":[{"event_type":"poison.unregistered_7336","rows":1,"payload_bytes":100,"done_no_publish_rows":0,"done_no_publish_bytes":0,"done_retried_rows":0,"done_retried_bytes":0}]},"partial_days":[],"daily_cells":[{"day_utc":"2026-12-12","day_kind":"complete","event_type":"poison.unregistered_7336","status":"done","rows":1,"payload_bytes":100,"done_no_publish_rows":0,"done_no_publish_bytes":0,"done_retried_rows":0,"done_retried_bytes":0}],"workspaces":[{"workspace_ordinal":1,"complete_rows":1,"complete_bytes":100,"partial_rows":0,"partial_bytes":0}]}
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
printf '%s\n' "$POISON_OUT" | grep -Fq "other" || fail "formatter did not fold unregistered type to other"
pass "offline shim: formatter allowlist folds unregistered event types to other"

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

echo "[measure-payload-test] PASS: $CASES case(s)"
