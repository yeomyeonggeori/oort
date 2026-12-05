#!/usr/bin/env bash
# Judgment tests for scripts/momo login smoke 429 handling (#6210, follow-up to #6175).
#
# Uses one ephemeral loopback HTTP fixture (no Docker, no external network).
# Cases:
#   1. 200                         -> ready (0), no restart, status ok
#   2. 401                         -> failure (1), restarts stale stack, status FAIL
#   3. 429                         -> login unverified (3, never 0), no restart, status unverified
#   4. 401 x 5 followed by 429     -> 1 x 5 then 3 (never 0), never falsely reported ready
#   5. health failure (500 / down) -> failure (1), login not probed, status not reachable
#   6. logout 429 after login 200  -> failure (1), not misread as login 429 (3)
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
MOMO_SCRIPT="$REPO_ROOT/scripts/momo"

SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/momo-login-429-test.XXXXXX")"
STUB_PID=""
cleanup() {
  if [ -n "$STUB_PID" ]; then
    kill "$STUB_PID" 2>/dev/null || true
    wait "$STUB_PID" 2>/dev/null || true
  fi
  case "$SANDBOX" in
    "${TMPDIR:-/tmp}"/momo-login-429-test.*)
      rm -r "$SANDBOX" 2>/dev/null || true
      ;;
  esac
}
trap cleanup EXIT INT TERM

CASES=0
fail() { echo "[momo-login-429-test] FAIL: $*" >&2; exit 1; }
pass() { CASES=$((CASES + 1)); echo "[momo-login-429-test] ok: $*"; }

bash -n "$MOMO_SCRIPT" || fail "bash -n scripts/momo"
pass "bash -n scripts/momo"

cat >"$SANDBOX/fixture_server.py" <<'PY'
import http.server
import json
import os
import sys

state_path = sys.argv[1]
counts_path = sys.argv[2]


def load_state():
    with open(state_path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def bump(key):
    if os.path.exists(counts_path):
        with open(counts_path, "r", encoding="utf-8") as fh:
            counts = json.load(fh)
    else:
        counts = {"health": 0, "login": 0, "logout": 0}
    counts[key] = counts.get(key, 0) + 1
    with open(counts_path, "w", encoding="utf-8") as fh:
        json.dump(counts, fh)
    return counts[key]


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send_json(self, code, payload, extra_headers=None):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/health":
            bump("health")
            st = load_state()
            code = int(st.get("health_status", 200))
            if code == 200:
                self._send_json(200, {"status": "ok"})
            else:
                self._send_json(code, {"status": "error"})
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or "0")
        if length > 0:
            self.rfile.read(length)
        st = load_state()
        if self.path == "/v1/auth/login":
            n = bump("login")
            seq = st.get("login_sequence") or [{"status": 200}]
            idx = min(n - 1, len(seq) - 1)
            step = seq[idx]
            code = int(step["status"])
            if code == 200:
                self._send_json(200, {"accessToken": "tok-test", "refreshToken": "ref-test"})
            elif code == 429:
                headers = {}
                if step.get("retry_after") is not None:
                    headers["Retry-After"] = str(step["retry_after"])
                self._send_json(429, {"error": {"message": "rate limit exceeded"}}, headers)
            else:
                self._send_json(code, {"error": {"message": "invalid credentials"}})
            return
        if self.path == "/v1/auth/logout":
            bump("logout")
            code = int(st.get("logout_status", 200))
            if code == 200:
                self._send_json(200, {"ok": True})
            elif code == 429:
                self._send_json(429, {"error": {"message": "rate limit exceeded"}}, {"Retry-After": "9"})
            else:
                self._send_json(code, {"error": {"message": "logout failed"}})
            return
        self._send_json(404, {"error": "not found"})


server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
print(server.server_address[1], flush=True)
server.serve_forever()
PY

STATE_JSON="$SANDBOX/scenario.json"
COUNTS_JSON="$SANDBOX/counts.json"
printf '{"health_status":200,"login_sequence":[{"status":200}],"logout_status":200}\n' >"$STATE_JSON"

python3 -I "$SANDBOX/fixture_server.py" "$STATE_JSON" "$COUNTS_JSON" >"$SANDBOX/port" 2>"$SANDBOX/server.err" &
STUB_PID=$!
for _ in $(seq 50); do
  [ -s "$SANDBOX/port" ] && break
  sleep 0.1
done
PORT="$(cat "$SANDBOX/port")"
[ -n "$PORT" ] || fail "fixture server did not start: $(cat "$SANDBOX/server.err")"
BASE="http://127.0.0.1:$PORT"

# Reserve an unused loopback port and immediately close it for the unreachable case.
CLOSED_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); p=s.getsockname()[1]; s.close(); print(p)')"

set_scenario() {
  printf '%s\n' "$1" >"$STATE_JSON"
  rm -f "$COUNTS_JSON"
}

count_of() {
  python3 - "$COUNTS_JSON" "$1" <<'PY'
import json, os, sys
p, k = sys.argv[1], sys.argv[2]
if not os.path.exists(p):
    print(0)
else:
    print(json.load(open(p, encoding="utf-8")).get(k, 0))
PY
}

# Helper: run a sourced scripts/momo function in a clean subshell with stubbed stop_stack /
# ALPHA_SCRIPT / compose_project_for_port. Records stdout, stderr, exit code, and stub counts.
run_momo_fn() {
  local fn="$1"
  local url="$2"
  local alpha_next_json="${3:-}"
  local out_file="$SANDBOX/out"
  local err_file="$SANDBOX/err"
  local stop_log="$SANDBOX/stop.calls"
  local alpha_log="$SANDBOX/alpha.calls"
  rm -f "$out_file" "$err_file" "$stop_log" "$alpha_log"

  cat >"$SANDBOX/fake_alpha.sh" <<EOF
#!/usr/bin/env bash
printf 'alpha %s\n' "\$*" >>"$alpha_log"
if [ -n '${alpha_next_json}' ]; then
  printf '%s\n' '${alpha_next_json}' >"$STATE_JSON"
  rm -f "$COUNTS_JSON"
fi
EOF
  chmod +x "$SANDBOX/fake_alpha.sh"

  local rc=0
  (
    export MOMO_BASE_URL="$url"
    export MOMO_DOGFOOD_STATE_DIR="$SANDBOX/dogfood-state"
    export LOCAL_ALPHA_EVIDENCE_ROOT="$SANDBOX/alpha-evidence"
    # shellcheck source=scripts/momo
    . "$MOMO_SCRIPT"
    ALPHA_SCRIPT="$SANDBOX/fake_alpha.sh"
    # shellcheck disable=SC2329
    stop_stack() { printf 'stop\n' >>"$stop_log"; }
    # shellcheck disable=SC2329
    compose_project_for_port() { return 1; }
    "$fn"
  ) >"$out_file" 2>"$err_file" || rc=$?

  LAST_RC="$rc"
  LAST_OUT="$(cat "$out_file")"
  LAST_ERR="$(cat "$err_file")"
  STOP_CALLS="$( [ -f "$stop_log" ] && wc -l <"$stop_log" | tr -d ' ' || echo 0 )"
  ALPHA_CALLS="$( [ -f "$alpha_log" ] && wc -l <"$alpha_log" | tr -d ' ' || echo 0 )"
}

# ---------------------------------------------------------------------------
# Case 1: 200 (healthy server, login succeeds)
# ---------------------------------------------------------------------------
set_scenario '{"health_status":200,"login_sequence":[{"status":200}],"logout_status":200}'
run_momo_fn ready_check "$BASE"
[ "$LAST_RC" -eq 0 ] || fail "200 ready_check expected 0, got $LAST_RC (err=$LAST_ERR)"
[ "$(count_of login)" -eq 1 ] || fail "200 ready_check login count != 1"
[ "$(count_of logout)" -eq 1 ] || fail "200 ready_check logout count != 1"

set_scenario '{"health_status":200,"login_sequence":[{"status":200}],"logout_status":200}'
run_momo_fn start_stack "$BASE"
[ "$LAST_RC" -eq 0 ] || fail "200 start_stack expected 0, got $LAST_RC"
[ "$STOP_CALLS" -eq 0 ] || fail "200 start_stack called stop_stack ($STOP_CALLS)"
[ "$ALPHA_CALLS" -eq 0 ] || fail "200 start_stack called ALPHA_SCRIPT ($ALPHA_CALLS)"
printf '%s\n' "$LAST_OUT" | grep -Fq "local alpha is already ready:" \
  || fail "200 start_stack missing already-ready message: $LAST_OUT"

set_scenario '{"health_status":200,"login_sequence":[{"status":200}],"logout_status":200}'
rc=0
out="$(MOMO_BASE_URL="$BASE" MOMO_DOGFOOD_STATE_DIR="$SANDBOX/dogfood-state" bash "$MOMO_SCRIPT" up 2>&1)" || rc=$?
[ "$rc" -eq 0 ] || fail "200 subprocess scripts/momo up expected 0, got $rc ($out)"

set_scenario '{"health_status":200,"login_sequence":[{"status":200}],"logout_status":200}'
run_momo_fn show_status "$BASE"
printf '%s\n' "$LAST_OUT" | grep -Fq "  login smoke: ok" \
  || fail "200 show_status missing ok line: $LAST_OUT"
pass "case 1 (200): ready_check=0, start_stack=0 (no restart), momo up=0, status=ok"

# ---------------------------------------------------------------------------
# Case 2: 401 (login rejected -> restart stale stack)
# ---------------------------------------------------------------------------
set_scenario '{"health_status":200,"login_sequence":[{"status":401}],"logout_status":200}'
run_momo_fn ready_check "$BASE"
[ "$LAST_RC" -eq 1 ] || fail "401 ready_check expected 1, got $LAST_RC"

set_scenario '{"health_status":200,"login_sequence":[{"status":401}],"logout_status":200}'
run_momo_fn show_status "$BASE"
printf '%s\n' "$LAST_OUT" | grep -Fq "  login smoke: FAIL" \
  || fail "401 show_status missing FAIL line: $LAST_OUT"

set_scenario '{"health_status":200,"login_sequence":[{"status":401}],"logout_status":200}'
run_momo_fn start_stack "$BASE" '{"health_status":200,"login_sequence":[{"status":200}],"logout_status":200}'
[ "$LAST_RC" -eq 0 ] || fail "401->200 start_stack expected 0 after restart, got $LAST_RC (err=$LAST_ERR)"
[ "$STOP_CALLS" -eq 1 ] || fail "401 start_stack must call stop_stack once, got $STOP_CALLS"
[ "$ALPHA_CALLS" -eq 1 ] || fail "401 start_stack must call ALPHA_SCRIPT once, got $ALPHA_CALLS"

set_scenario '{"health_status":200,"login_sequence":[{"status":401}],"logout_status":200}'
run_momo_fn start_stack "$BASE" '{"health_status":200,"login_sequence":[{"status":401}],"logout_status":200}'
[ "$LAST_RC" -eq 1 ] || fail "401->401 start_stack expected 1, got $LAST_RC"
[ "$STOP_CALLS" -eq 1 ] || fail "401->401 start_stack stop_stack count != 1 ($STOP_CALLS)"
[ "$ALPHA_CALLS" -eq 1 ] || fail "401->401 start_stack alpha count != 1 ($ALPHA_CALLS)"
pass "case 2 (401): ready_check=1, status=FAIL, start_stack restarts stale stack and propagates post-start result"

# ---------------------------------------------------------------------------
# Case 3: 429 (login unverified -> exit 3, never 0, no restart)
# ---------------------------------------------------------------------------
set_scenario '{"health_status":200,"login_sequence":[{"status":429,"retry_after":42}],"logout_status":200}'
run_momo_fn ready_check "$BASE"
[ "$LAST_RC" -eq 3 ] || fail "429 ready_check expected 3 (not 0 or 1), got $LAST_RC"
printf '%s\n' "$LAST_ERR" | grep -Fq "unverified (429 throttled, Retry-After 42s)" \
  || fail "429 ready_check stderr missing unverified + Retry-After 42s: $LAST_ERR"

set_scenario '{"health_status":200,"login_sequence":[{"status":429,"retry_after":42}],"logout_status":200}'
run_momo_fn start_stack "$BASE"
[ "$LAST_RC" -eq 3 ] || fail "429 start_stack expected 3 (never 0), got $LAST_RC"
[ "$STOP_CALLS" -eq 0 ] || fail "429 start_stack must not call stop_stack ($STOP_CALLS)"
[ "$ALPHA_CALLS" -eq 0 ] || fail "429 start_stack must not call ALPHA_SCRIPT ($ALPHA_CALLS)"
printf '%s\n' "$LAST_ERR" | grep -Fq "login smoke is unverified (429 throttled; not restarting)" \
  || fail "429 start_stack stderr missing unverified warning: $LAST_ERR"
if printf '%s\n' "$LAST_OUT" | grep -Eq "already ready|already up"; then
  fail "429 start_stack must not print ready/already-up wording: $LAST_OUT"
fi

set_scenario '{"health_status":200,"login_sequence":[{"status":429,"retry_after":42}],"logout_status":200}'
rc=0
out="$(MOMO_BASE_URL="$BASE" MOMO_DOGFOOD_STATE_DIR="$SANDBOX/dogfood-state" bash "$MOMO_SCRIPT" up 2>&1)" || rc=$?
[ "$rc" -eq 3 ] || fail "429 subprocess scripts/momo up expected 3 (never 0), got $rc ($out)"

# Post-start 429 must also exit 3 (unverified), never 0 (ready)
set_scenario '{"health_status":500,"login_sequence":[{"status":200}],"logout_status":200}'
run_momo_fn start_stack "$BASE" '{"health_status":200,"login_sequence":[{"status":429,"retry_after":17}],"logout_status":200}'
[ "$LAST_RC" -eq 3 ] || fail "post-start 429 start_stack expected 3 (never 0), got $LAST_RC"
[ "$STOP_CALLS" -eq 0 ] || fail "post-start 429 should not have called stop_stack ($STOP_CALLS)"
[ "$ALPHA_CALLS" -eq 1 ] || fail "post-start 429 should have called ALPHA_SCRIPT once ($ALPHA_CALLS)"
printf '%s\n' "$LAST_ERR" | grep -Fq "login smoke is unverified (429 throttled" \
  || fail "post-start 429 stderr missing unverified warning: $LAST_ERR"

set_scenario '{"health_status":200,"login_sequence":[{"status":429,"retry_after":42}],"logout_status":200}'
run_momo_fn show_status "$BASE"
printf '%s\n' "$LAST_OUT" | grep -Fq "  login smoke: unverified (429 throttled" \
  || fail "429 show_status missing unverified wording: $LAST_OUT"
if printf '%s\n' "$LAST_OUT" | grep -Eq "login smoke: (ok|FAIL)"; then
  fail "429 show_status must not say ok or FAIL: $LAST_OUT"
fi
pass "case 3 (429): ready_check=3, start_stack(pre & post)=3 (no restart), momo up=3, status=unverified"

# ---------------------------------------------------------------------------
# Case 4: 401 x 5 followed by 429 (broken server exhausting its 5/min budget)
# ---------------------------------------------------------------------------
set_scenario '{"health_status":200,"login_sequence":[{"status":401},{"status":401},{"status":401},{"status":401},{"status":401},{"status":429,"retry_after":55}],"logout_status":200}'
for attempt in 1 2 3 4 5; do
  run_momo_fn ready_check "$BASE"
  [ "$LAST_RC" -eq 1 ] || fail "401->429 attempt $attempt expected 1, got $LAST_RC"
done
# 6th check hits 429: must NEVER become exit 0 ("ready").
run_momo_fn ready_check "$BASE"
[ "$LAST_RC" -eq 3 ] || fail "401->429 6th ready_check expected 3 (never 0), got $LAST_RC"
printf '%s\n' "$LAST_ERR" | grep -Fq "Retry-After 55s" \
  || fail "401->429 6th ready_check missing Retry-After 55s: $LAST_ERR"

# Now start_stack runs while the broken server is in its 429 window: must exit 3 (unverified), never 0.
run_momo_fn start_stack "$BASE"
[ "$LAST_RC" -eq 3 ] || fail "401->429 start_stack expected 3 (never 0), got $LAST_RC"
[ "$STOP_CALLS" -eq 0 ] || fail "401->429 start_stack called stop_stack ($STOP_CALLS)"
[ "$ALPHA_CALLS" -eq 0 ] || fail "401->429 start_stack called ALPHA_SCRIPT ($ALPHA_CALLS)"
printf '%s\n' "$LAST_ERR" | grep -Fq "login smoke is unverified" \
  || fail "401->429 start_stack missing unverified warning: $LAST_ERR"
if printf '%s\n' "$LAST_OUT" | grep -Eq "already ready|already up"; then
  fail "401->429 start_stack falsely reported ready/up: $LAST_OUT"
fi

run_momo_fn show_status "$BASE"
printf '%s\n' "$LAST_OUT" | grep -Fq "  login smoke: unverified (429 throttled" \
  || fail "401->429 show_status missing unverified line: $LAST_OUT"
pass "case 4 (401 x 5 -> 429): first 5 return 1; 6th returns 3 (never 0) across ready_check/start_stack/status"

# ---------------------------------------------------------------------------
# Case 5: health failure (500 and unreachable port)
# ---------------------------------------------------------------------------
set_scenario '{"health_status":500,"login_sequence":[{"status":200}],"logout_status":200}'
run_momo_fn ready_check "$BASE"
[ "$LAST_RC" -eq 1 ] || fail "health 500 ready_check expected 1, got $LAST_RC"
[ "$(count_of login)" -eq 0 ] || fail "health 500 ready_check must not probe /v1/auth/login ($(count_of login))"

set_scenario '{"health_status":500,"login_sequence":[{"status":429,"retry_after":30}],"logout_status":200}'
run_momo_fn ready_check "$BASE"
[ "$LAST_RC" -eq 1 ] || fail "health 500 (even if login=429) ready_check expected 1, got $LAST_RC"
[ "$(count_of login)" -eq 0 ] || fail "health 500 must not probe login before health passes"

set_scenario '{"health_status":500,"login_sequence":[{"status":200}],"logout_status":200}'
run_momo_fn start_stack "$BASE" '{"health_status":500,"login_sequence":[{"status":200}],"logout_status":200}'
[ "$LAST_RC" -eq 1 ] || fail "health 500->500 start_stack expected 1, got $LAST_RC"
[ "$STOP_CALLS" -eq 0 ] || fail "health 500 start_stack should not call stop_stack ($STOP_CALLS)"
[ "$ALPHA_CALLS" -eq 1 ] || fail "health 500 start_stack should call ALPHA_SCRIPT once ($ALPHA_CALLS)"

set_scenario '{"health_status":500,"login_sequence":[{"status":200}],"logout_status":200}'
run_momo_fn show_status "$BASE"
printf '%s\n' "$LAST_OUT" | grep -Fq "  not reachable: $BASE" \
  || fail "health 500 show_status missing not-reachable line: $LAST_OUT"
if printf '%s\n' "$LAST_OUT" | grep -Fq "login smoke:"; then
  fail "health 500 show_status must not print login smoke line: $LAST_OUT"
fi

run_momo_fn ready_check "http://127.0.0.1:$CLOSED_PORT"
[ "$LAST_RC" -eq 1 ] || fail "unreachable ready_check expected 1, got $LAST_RC"
run_momo_fn show_status "http://127.0.0.1:$CLOSED_PORT"
printf '%s\n' "$LAST_OUT" | grep -Fq "  not reachable: http://127.0.0.1:$CLOSED_PORT" \
  || fail "unreachable show_status missing not-reachable line: $LAST_OUT"
pass "case 5 (health failure): 500 and unreachable return 1 without probing login, status prints not reachable"

# ---------------------------------------------------------------------------
# Case 6: /v1/auth/login 200 followed by /v1/auth/logout 429 -> exit 1 (not 3)
# ---------------------------------------------------------------------------
set_scenario '{"health_status":200,"login_sequence":[{"status":200}],"logout_status":429}'
run_momo_fn ready_check "$BASE"
[ "$LAST_RC" -eq 1 ] || fail "logout 429 ready_check expected 1 (not 3), got $LAST_RC"
pass "case 6 (logout 429 after login 200): returns 1, not misclassified as login 429 (3)"

echo "[momo-login-429-test] PASS ($CASES cases)"
