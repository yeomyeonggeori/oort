#!/usr/bin/env bash
# infra/rust/sql/agent_baseline_counts.sql + scripts/measure_agent_baseline.sh (#8053) on a real,
# isolated PostgreSQL 18 with the real migrations: once at migration 186, once at the newest.
#
#   TEST_PG_URL=postgres://...   superuser URL of a disposable server (else a container is started)
set -euo pipefail

REPO_ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
cd "$REPO_ROOT"
SQL="$REPO_ROOT/infra/rust/sql/agent_baseline_counts.sql"
TOOL="$REPO_ROOT/scripts/measure_agent_baseline.sh"
FIXTURE="$REPO_ROOT/scripts/tests/fixtures/agent_baseline_counts.sql"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/oort-agent-baseline-test.XXXXXX")"
NONCE="$(python3 -c 'import secrets; print(secrets.token_hex(5))')"
OLD_DB="baseline_old_$NONCE"
NEW_DB="baseline_new_$NONCE"
READER="baseline_reader_$NONCE"
BOUND="baseline_bound_$NONCE"
ADMIN_URL=""
CONTAINER=0

fail() { echo "[agent-baseline-test] FAIL: $*" >&2; exit 1; }
pass() { echo "[agent-baseline-test] ok: $*"; }

# shellcheck source=../lib/pg_dump_custom.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/pg_dump_custom.sh"
# shellcheck source=../lib/isolated_pg_runner.sh
# shellcheck disable=SC1091
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"
PSQL="$(momo_pg_client_bin psql)" || fail "psql is required"

cleanup() {
  if [ "$CONTAINER" = 1 ]; then
    oort_pg_fixed_reclaim >/dev/null 2>&1 || true
  elif [ -n "$ADMIN_URL" ]; then
    "$PSQL" "$ADMIN_URL" -X -q -c "DROP DATABASE IF EXISTS $OLD_DB WITH (FORCE)" -c "DROP DATABASE IF EXISTS $NEW_DB WITH (FORCE)" \
      -c "DROP ROLE IF EXISTS $READER" -c "DROP ROLE IF EXISTS $BOUND" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# shellcheck disable=SC2034  # read by isolated_pg_runner.sh
if [ -n "${TEST_PG_URL:-}" ]; then
  ADMIN_URL="$TEST_PG_URL"
else
  docker info >/dev/null 2>&1 || fail "set TEST_PG_URL or start Docker"
  OORT_PG_FIXED_TAG="agent-baseline"
  OORT_PG_FIXED_CONTAINER="oort-agent-baseline-$NONCE-pg"
  OORT_PG_FIXED_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
  OORT_PG_FIXED_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
  OORT_PG_FIXED_JANITOR_LABEL=1
  CONTAINER=1
  oort_pg_fixed_start
  ADMIN_URL="postgres://momo:$OORT_PG_FIXED_PASSWORD@127.0.0.1:$OORT_PG_FIXED_PORT/momo"
fi

# url_for <db> [user password]
url_for() {
  python3 - "$ADMIN_URL" "$@" <<'PY'
import sys
from urllib.parse import urlsplit, urlunsplit
p = urlsplit(sys.argv[1])
netloc = p.netloc if len(sys.argv) < 4 else f"{sys.argv[3]}:{sys.argv[4]}@{p.netloc.rpartition('@')[2]}"
print(urlunsplit((p.scheme, netloc, "/" + sys.argv[2], p.query, "")))
PY
}

for _ in $(seq 60); do
  "$PSQL" "$ADMIN_URL" -X -q -c 'SELECT 1' >/dev/null 2>&1 && break
  sleep 1
done

# migrate <db> <from> <to>: the real files, one transaction each, as scripts/migrate.sh applies them
migrate() {
  local f n
  for f in server/Migrations/*.sql; do
    n="$(basename "$f")"; n=$((10#${n%%_*}))
    { [ "$n" -gt "$2" ] && [ "$n" -le "$3" ]; } || continue
    "$PSQL" "$(url_for "$1")" -X -q -v ON_ERROR_STOP=1 -v MOMO_AGENT_SEED_ENABLED=0 -1 -f "$f" >/dev/null 2>"$WORK/migrate.err" \
      || fail "migration $f: $(cat "$WORK/migrate.err")"
  done
}
"$PSQL" "$ADMIN_URL" -X -q -v ON_ERROR_STOP=1 -c "CREATE DATABASE $OLD_DB"
migrate "$OLD_DB" 0 186
"$PSQL" "$ADMIN_URL" -X -q -v ON_ERROR_STOP=1 -c "CREATE DATABASE $NEW_DB TEMPLATE $OLD_DB"
migrate "$NEW_DB" 186 9999
pass "real migrations: one database at 186, one at the newest"

# An empty instance prints zeros, not errors.
"$PSQL" "$(url_for "$NEW_DB")" -X -q -A -F '|' -P footer=off -f "$SQL" >"$WORK/empty.out"
grep -q '^work.runs_call|0|0|||' "$WORK/empty.out" || fail "empty instance: $(head -5 "$WORK/empty.out")"

"$PSQL" "$(url_for "$OLD_DB")" -X -q -v with_server_template=0 -f "$FIXTURE" >/dev/null
"$PSQL" "$(url_for "$NEW_DB")" -X -q -v with_server_template=1 -f "$FIXTURE" >/dev/null

# The reader can SELECT these columns and nothing else, so a body, name, address or token that the
# SQL tried to read would be a permission error. No write privilege anywhere.
PW="$(python3 -c 'import secrets; print(secrets.token_hex(12))')"
"$PSQL" "$ADMIN_URL" -X -q -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE $READER LOGIN BYPASSRLS NOSUPERUSER PASSWORD '$PW'" \
  -c "CREATE ROLE $BOUND LOGIN NOBYPASSRLS NOSUPERUSER PASSWORD '$PW'"
for db in "$OLD_DB" "$NEW_DB"; do
  "$PSQL" "$(url_for "$db")" -X -q -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA public TO $READER, $BOUND;
GRANT SELECT (id, deleted_at) ON workspace TO $READER, $BOUND;
GRANT SELECT (id, workspace_id, kind, created_at) ON member TO $READER, $BOUND;
GRANT SELECT (id, kind) ON channel TO $READER, $BOUND;
GRANT SELECT (id, workspace_id, channel_id, seq, author_member_id, type, props, root_id, reply_to_id, run_id, sent_via, created_at) ON message TO $READER, $BOUND;
GRANT SELECT (id, workspace_id, agent_member_id, channel_id, trigger_message_id, parent_run_id, status, input, output, idempotency_key, created_at, finished_at) ON agent_run TO $READER, $BOUND;
GRANT SELECT (run_id, kind, created_at) ON agent_run_event TO $READER, $BOUND;
GRANT SELECT (id, run_id, status, action_type, decided_by, decided_at, created_at) ON approval TO $READER, $BOUND;
GRANT SELECT (id, message_id, member_id, read_at) ON inbox_item TO $READER, $BOUND;
GRANT SELECT (workspace_id, action, target_type, target_id, created_at) ON audit_log TO $READER, $BOUND;
GRANT SELECT (id, workspace_id, agent_member_id, auth_mode, created_at, detected_at, confirmed_at, proved_at, pairing_expires_at) ON hosted_agent_connection TO $READER, $BOUND;
GRANT SELECT (connection_id, registered_at) ON hosted_agent_doorbell TO $READER, $BOUND;
SQL
done

run_as() { # <db> [args...]: the tool, as the read-only role
  local db="$1"; shift
  MIGRATE_DATABASE_URL="$(url_for "$db" "$READER" "$PW")" "$TOOL" "$@"
}
run_as "$OLD_DB" >"$WORK/old.out" || fail "the read-only role could not run it at migration 186"
run_as "$NEW_DB" >"$WORK/new.out" || fail "the read-only role could not run it at the newest migration"
run_as "$NEW_DB" --days 5 >"$WORK/new5.out"
"$PSQL" "$(url_for "$NEW_DB")" -X -q -A -F '|' -P footer=off -f "$SQL" >"$WORK/owner.out"
if "$PSQL" "$(url_for "$NEW_DB" "$READER" "$PW")" -X -q -c "UPDATE agent_run SET status = 'failed'" 2>"$WORK/write.err"; then
  fail "the read-only role can write"
fi
grep -q 'permission denied' "$WORK/write.err" || fail "unexpected refusal: $(cat "$WORK/write.err")"
pass "a role with SELECT on the named columns and no write privilege runs it on both schemas"

python3 - "$SQL" "$WORK" <<'PY'
import re, sys
sql, work = open(sys.argv[1], encoding="utf-8").read(), sys.argv[2]
catalog = dict(re.findall(r"^\s*\(\d+, '([^']+)',\s*'([^']+)'\)", sql, re.M))
assert len(catalog) > 80, len(catalog)
NUMBER = re.compile(r"\d+(\.\d+)?")

def problems(text):
    """Every line must be: a listed key, five empty-or-number cells, that key's fixed text."""
    bad, lines = [], text.splitlines()
    if lines[:1] != ["key|n|of|pct|p50_s|p90_s|what"]:
        bad.append("header")
    for line in lines[1:]:
        cells = line.split("|")
        if len(cells) != 7 or catalog.get(cells[0]) != cells[6] or any(c and not NUMBER.fullmatch(c) for c in cells[1:6]):
            bad.append(line)
    if len(lines) - 1 != len(catalog):
        bad.append("line count")
    return bad

def load(name):
    text = open(f"{work}/{name}", encoding="utf-8").read()
    assert problems(text) == [], problems(text)
    assert "canary" not in text.lower()
    return {c[0]: c[1:6] for c in (line.split("|") for line in text.splitlines()[1:])}

old, new, new5, owner = (load(n) for n in ("old.out", "new.out", "new5.out", "owner.out"))
# the check itself goes red on one name, one id and one unlisted key
clean = open(f"{work}/new.out", encoding="utf-8").read().splitlines()
for poison in ("work.job|CANARY_NAME|1|||" + catalog["work.job"], "work.job|1|1|||0193c0de-0000-7000-8000-000000000001", "CANARY|1|1||||x"):
    assert problems("\n".join(clean[:-1] + [poison])), poison

def pct(n, of):
    return None if not of else round(100 * n / of + 1e-9, 1)

# Worked out by hand from the comments in the fixture: n, of, p50, p90
expected = {
    "meta.workspaces": (4, None, None, None), "meta.unlisted": (0, None, None, None), "meta.days": (28, None, None, None),
    "onboard.window.created": (7, 7, 1980, 3276), "onboard.window.created_oauth": (1, 7, None, None),
    "onboard.window.repaired": (1, 7, None, None), "onboard.window.detected": (5, 7, 30, 96),
    "onboard.window.confirmed": (4, 7, 45, 60), "onboard.window.proved": (3, 7, 30, 102),
    "onboard.window.first_text": (2, 7, 1795, 3183), "onboard.window.first_text_1h": (2, 6, 1980, 3276),
    "onboard.window.stop_created": (1, 6, None, None), "onboard.window.stop_detected": (1, 6, None, None),
    "onboard.window.stop_confirmed": (1, 6, None, None), "onboard.window.stop_proved": (1, 6, None, None),
    "onboard.window.first_call": (2, 2, 55, 67), "onboard.window.first_call_60s_bell": (1, 1, 40, 40),
    "onboard.window.first_call_60s_no_bell": (0, 1, None, None), "onboard.window.removed_24h": (1, 3, 7200, 7200),
    "onboard.all.created": (8, 8, 3600, 3600.8), "onboard.all.created_oauth": (1, 8, None, None),
    "onboard.all.repaired": (1, 8, None, None), "onboard.all.detected": (6, 8, 30, 90),
    "onboard.all.confirmed": (5, 8, 30, 60), "onboard.all.proved": (4, 8, 20, 93),
    "onboard.all.first_text": (3, 8, 3530, 3562.8), "onboard.all.first_text_1h": (2, 7, 1980, 3276),
    "onboard.all.stop_created": (1, 7, None, None), "onboard.all.stop_detected": (1, 7, None, None),
    "onboard.all.stop_confirmed": (1, 7, None, None), "onboard.all.stop_proved": (1, 7, None, None),
    "onboard.all.first_call": (2, 2, 55, 67), "onboard.all.first_call_60s_bell": (1, 1, 40, 40),
    "onboard.all.first_call_60s_no_bell": (0, 1, None, None), "onboard.all.removed_24h": (1, 4, 7200, 7200),
    "work.runs_call": (11, 18, None, None), "work.runs_held": (1, 18, None, None), "work.runs_thread_reply": (1, 18, None, None),
    "work.runs_sub": (1, 18, None, None), "work.runs_signal": (1, 18, None, None), "work.runs_welcome": (1, 18, None, None),
    "work.runs_agent_first": (1, 18, None, None), "work.runs_other": (1, 18, None, None),
    "work.call_ended": (10, 11, 40, 630), "work.call_succeeded": (7, 11, 30, 134), "work.call_failed": (1, 11, 300, 300),
    "work.call_timed_out": (1, 11, 3600, 3600), "work.call_cancelled": (1, 11, 30, 30), "work.call_open": (1, 11, 7200, 7200),
    "work.first_response": (9, 11, 10, 176), "work.first_response_10s": (5, 11, 5, 9.2),
    "work.first_response_hosted": (8, 10, 15, 229), "work.first_response_server": (1, 1, 8, 8),
    "work.progress_first_60s": (1, 5, 20, 20), "work.progress_first_60s_hosted": (1, 5, 20, 20),
    "work.progress_first_60s_server": (0, 0, None, None),
    "work.job": (8, 11, None, None), "work.job_ended": (7, 8, 90, 1620),
    "work.job_done_24h": (5, 7, 50, 156), "work.job_done_24h_evidence": (2, 7, 125, 185),
    "work.job_done_24h_evidence_kept": (1, 7, 50, 50),
    "work.approval_decided": (3, 6, 60, 492), "work.approval_approved": (2, 6, 40, 56), "work.approval_rejected": (1, 6, 600, 600),
    "work.approval_expired": (1, 6, None, None), "work.approval_cancelled": (1, 6, None, None),
    "work.approval_pending": (1, 6, 1800, 1800),
    "work.approval_decided_tool_call": (1, 1, 60, 60), "work.approval_decided_workspace_action": (2, 4, 310, 542),
    "work.approval_decided_work_spawn": (0, 0, None, None), "work.approval_decided_question": (0, 0, None, None),
    "work.approval_decided_other": (0, 1, None, None), "work.approval_done_at_once": (1, 2, None, None),
    "work.approval_resumed_60s": (1, 1, 30, 30),
    "work.answer_tracked": (5, 6, None, None), "work.answer_read": (2, 5, 54050, 97210), "work.answer_read_24h": (1, 5, 100, 100),
    "work.asked_again_running": (1, 12, None, None),
    "team.pair_first_day": (1, 2, None, None), "team.pair_week4": (1, 1, None, None), "team.call_week4": (1, 2, None, None),
}
assert set(expected) == {k for k in catalog if not k.startswith("na.")}, set(expected) ^ set(catalog)
GROWING = {"work.call_open", "work.approval_pending"}  # measured to the moment of the query

def check(name, got, want):
    errors = []
    for key, (n, of, p50, p90) in want.items():
        g = [float(c) if c else None for c in got[key]]
        w = [n, of, None if of is None else pct(n, of), p50, p90]
        for a, b, slack in zip(g, w, (0, 0, 0.051, *([600] * 2 if key in GROWING else [0.051] * 2))):
            if (a is None) != (b is None) or (a is not None and abs(a - b) > slack):
                errors.append(f"{name} {key}: got {g}, want {w}")
                break
    assert not errors, "\n".join(errors)

check("186", old, expected)
at_head = dict(expected)  # one more run, asked by nobody
for key, value in expected.items():
    if key.startswith("work.runs_"):
        at_head[key] = (value[0] + (key == "work.runs_other"), 19, None, None)
check("newest", new, at_head)
check("owner", owner, at_head)
assert all(v == ["", "", "", "", ""] for k, v in new.items() if k.startswith("na."))
assert new5["work.runs_call"][0] == "6" and new5["meta.days"][0] == "5" and new5["onboard.all.created"][0] == "8", new5
PY
pass "every number matches the hand-worked sample; every line is a listed key, numbers and fixed text"

# A role that RLS filters gets an error, not a page of zeros.
if MIGRATE_DATABASE_URL="$(url_for "$NEW_DB" "$BOUND" "$PW")" "$TOOL" >"$WORK/bound.out" 2>"$WORK/bound.err"; then
  fail "an RLS-bound role got an answer"
fi
[ ! -s "$WORK/bound.out" ] || fail "an RLS-bound role got rows"
grep -q 'RLS' "$WORK/bound.err" || fail "unclear refusal: $(cat "$WORK/bound.err")"
# The file alone (no wrapper) refuses writes, even for the superuser.
sed "s/^WITH\$/UPDATE agent_run SET status = 'failed'; WITH/" "$SQL" >"$WORK/writes.sql"
if "$PSQL" "$(url_for "$NEW_DB")" -X -q -f "$WORK/writes.sql" >/dev/null 2>"$WORK/ro.err"; then
  fail "a write inside the file went through"
fi
grep -q 'read-only transaction' "$WORK/ro.err" || fail "not refused as read-only: $(cat "$WORK/ro.err")"
for bad in 0 31 "1; SELECT 1"; do
  if run_as "$NEW_DB" --days "$bad" >/dev/null 2>&1; then fail "--days $bad was accepted"; fi
done
if "$PSQL" "$(url_for "$NEW_DB")" -X -q -v days=31 -f "$SQL" >/dev/null 2>&1; then fail "the file accepted days=31"; fi
if env -u MIGRATE_DATABASE_URL DATABASE_URL="$(url_for "$NEW_DB")" "$TOOL" >/dev/null 2>&1; then fail "DATABASE_URL alone was accepted"; fi
pass "refusals: RLS-bound role, a write in the file, a window over 30 days, DATABASE_URL"
echo "[agent-baseline-test] PASS"
