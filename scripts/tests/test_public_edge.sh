#!/usr/bin/env bash
# SH-2 / #1926 — public edge template: site address + CSP connect-src env,
# ACME fail-closed when unset, wildcard rejection, local deny order.
# #2609 ⑥ — local-archive upload route parity on every edge Caddyfile.
# #6793 · #8092 ⑦ — the three OAuth discovery paths, exactly, and a 404 beside them, on every edge Caddyfile.
# #6857 ⑧ — /metrics* is an explicit 403 on every edge Caddyfile.
# #4253 ⑨ — what an edge logs by itself names no address past its first path segment and no header.
# #4253 ⑩ — /join is the api's page, and the web app when the api has no page to give, on every edge.
# bats is not in the toolchain; this file is the suite.
set -euo pipefail

fail() {
  printf '[test-public-edge] FAIL %s\n' "$*" >&2
  exit 1
}

pass() {
  printf '[test-public-edge] PASS %s\n' "$*"
}

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
cd "$ROOT"

CADDYFILE="$ROOT/infra/rust/Caddyfile"
CADDYFILE_LOCAL="$ROOT/infra/rust/Caddyfile.local"
CADDY_IMAGE="${MOMO_CADDY_IMAGE:-caddy:2-alpine}"
FIXTURE_HOST="edge.example.test"
FIXTURE_ORIGIN="https://${FIXTURE_HOST}"
FIXTURE_CSP="'self' ${FIXTURE_ORIGIN} wss://${FIXTURE_HOST} https://www.googleapis.com"
WILDCARD_SENTENCE='와일드카드를 허용하지 않는다'

command -v docker >/dev/null 2>&1 || fail "docker 없음"
command -v python3 >/dev/null 2>&1 || fail "python3 없음"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oort-public-edge.XXXXXX")"
# #5606: remove only the directory mktemp made (never an empty value or /).
rm_tmp_root() { case "$TMP_ROOT" in "${TMPDIR:-/tmp}"/oort-public-edge.*) rm -rf -- "$TMP_ROOT" ;; esac; }
trap rm_tmp_root EXIT INT TERM

# ---------------------------------------------------------------------------
# ① fixture env → caddy adapt: site host, CSP tokens, no wildcard, no oor7
# ---------------------------------------------------------------------------
ADAPT_JSON="$TMP_ROOT/adapt-set.json"
ADAPT_ERR="$TMP_ROOT/adapt-set.err"
set +e
docker run --rm \
  -e "OORT_SITE_ADDRESS=${FIXTURE_HOST}" \
  -e "OORT_CSP_CONNECT_SRC=${FIXTURE_CSP}" \
  -v "${CADDYFILE}:/etc/caddy/Caddyfile:ro" \
  "$CADDY_IMAGE" \
  caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile \
  >"$ADAPT_JSON" 2>"$ADAPT_ERR"
adapt_set_ec=$?
set -e
[ "$adapt_set_ec" -eq 0 ] || {
  cat "$ADAPT_ERR" >&2
  fail "caddy adapt with fixture env failed exit=$adapt_set_ec"
}

python3 - "$ADAPT_JSON" "$FIXTURE_HOST" "$FIXTURE_ORIGIN" <<'PY'
import json, sys
path, host, origin = sys.argv[1], sys.argv[2], sys.argv[3]
wss = "wss://" + host
with open(path) as f:
    data = json.load(f)
hosts = []
csp_values = []

def walk(obj):
    if isinstance(obj, dict):
        match = obj.get("match")
        if isinstance(match, list):
            for item in match:
                if isinstance(item, dict):
                    for h in item.get("host") or []:
                        hosts.append(h)
        resp = obj.get("response") or {}
        sett = resp.get("set") if isinstance(resp, dict) else None
        if isinstance(sett, dict):
            for key, vals in sett.items():
                if key.lower() == "content-security-policy":
                    if isinstance(vals, list):
                        csp_values.extend(vals)
                    elif isinstance(vals, str):
                        csp_values.append(vals)
        for v in obj.values():
            walk(v)
    elif isinstance(obj, list):
        for item in obj:
            walk(item)

walk(data)
# The site renders once for its routes and once for its error routes (#4253), so the one host may repeat.
if not hosts or set(hosts) != {host}:
    raise SystemExit("site host mismatch expected=%s actual=%s" % (host, hosts))
if not csp_values:
    raise SystemExit("no Content-Security-Policy in adapt JSON")
joined = " ".join(csp_values)
# Isolate the connect-src token list (print for the PR body).
connect = None
for policy in csp_values:
    parts = [p.strip() for p in policy.split(";") if p.strip()]
    for part in parts:
        if part.startswith("connect-src "):
            connect = part[len("connect-src "):]
            break
if connect is None:
    raise SystemExit("connect-src directive missing")
tokens = connect.split()
print("connect-src tokens:", " ".join(tokens))
if origin not in tokens:
    raise SystemExit("connect-src missing %s tokens=%s" % (origin, tokens))
if wss not in tokens:
    raise SystemExit("connect-src missing %s tokens=%s" % (wss, tokens))
if "*" in tokens:
    raise SystemExit("connect-src contains wildcard token: %s" % tokens)
if "app.oor7.com" in json.dumps(data):
    raise SystemExit("adapt JSON still names app.oor7.com")
print("site_host", hosts[0])
PY

pass "caddy adapt fixture host=$FIXTURE_HOST and CSP tokens include https/wss twins"

# ---------------------------------------------------------------------------
# ② unset public-edge keys → compose `:?` refuses to render (load-bearing)
#    caddy adapt/validate also fail, but that is incidental: a site block
#    without an address is a second nameless block, and only the first
#    (the global options) may be nameless.
# ---------------------------------------------------------------------------
COMPOSE_UNSET_ERR="$TMP_ROOT/compose-unset.err"
set +e
env -u OORT_SITE_ADDRESS -u OORT_CSP_CONNECT_SRC -u COMPOSE_FILE \
  docker compose --env-file "$ROOT/infra/rust/rust-smoke.env.example" \
    -f "$ROOT/infra/rust/docker-compose.rust.yml" \
    -f "$ROOT/infra/rust/caddy.override.yml" \
    config >"$TMP_ROOT/compose-unset.out" 2>"$COMPOSE_UNSET_ERR"
compose_unset_ec=$?
set -e
printf '[test-public-edge] compose-unset exit=%s\n' "$compose_unset_ec"
[ "$compose_unset_ec" -ne 0 ] || fail "compose config without OORT_SITE_ADDRESS unexpectedly succeeded"
grep -Fq 'set OORT_SITE_ADDRESS' "$COMPOSE_UNSET_ERR" || {
  cat "$COMPOSE_UNSET_ERR" >&2
  fail "compose unset stderr did not contain set OORT_SITE_ADDRESS"
}
pass "unset OORT_SITE_ADDRESS / OORT_CSP_CONNECT_SRC refuses compose config via :?"

# Incidental: caddy adapt/validate with the two keys unset also exit ≠ 0.
# They fail because the site block is left nameless, not because compose
# `:?` ran. The compose case above is the guard.
UNSET_ERR="$TMP_ROOT/adapt-unset.err"
set +e
docker run --rm \
  -v "${CADDYFILE}:/etc/caddy/Caddyfile:ro" \
  "$CADDY_IMAGE" \
  caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile \
  >"$TMP_ROOT/adapt-unset.json" 2>"$UNSET_ERR"
adapt_unset_ec=$?
docker run --rm \
  -v "${CADDYFILE}:/etc/caddy/Caddyfile:ro" \
  "$CADDY_IMAGE" \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile \
  >"$TMP_ROOT/validate-unset.out" 2>"$TMP_ROOT/validate-unset.err"
validate_unset_ec=$?
set -e
printf '[test-public-edge] adapt-unset exit=%s (incidental)\n' "$adapt_unset_ec"
printf '[test-public-edge] validate-unset exit=%s (incidental)\n' "$validate_unset_ec"
[ "$adapt_unset_ec" -ne 0 ] || fail "caddy adapt without OORT_SITE_ADDRESS unexpectedly succeeded"
[ "$validate_unset_ec" -ne 0 ] || fail "caddy validate without OORT_SITE_ADDRESS unexpectedly succeeded"
pass "unset OORT_SITE_ADDRESS / OORT_CSP_CONNECT_SRC refuses adapt/validate (incidental)"

# ---------------------------------------------------------------------------
# Generator fixture (fake docker/openssl — never writes the worktree env)
# ---------------------------------------------------------------------------
make_fixture() {
  local name="$1"
  local fixture="$TMP_ROOT/$name"
  mkdir -p "$fixture/scripts" "$fixture/infra/rust" "$fixture/fake-bin"
  cp "$ROOT/scripts/self_host_env.sh" "$fixture/scripts/self_host_env.sh"
  cp "$ROOT/infra/rust/docker-compose.rust.yml" "$fixture/infra/rust/docker-compose.rust.yml"
  cp "$ROOT/infra/rust/docker-compose.rust.build.yml" "$fixture/infra/rust/docker-compose.rust.build.yml"
  cp "$ROOT/infra/rust/local.override.yml" "$fixture/infra/rust/local.override.yml"
  cat >"$fixture/fake-bin/docker" <<'EOF'
#!/usr/bin/env sh
exit 0
EOF
  cat >"$fixture/fake-bin/openssl" <<'EOF'
#!/usr/bin/env sh
if [ "${1:-}" = "rand" ] && [ "${2:-}" = "-hex" ]; then
  count=$((${3:-1} * 2))
  i=0
  while [ "$i" -lt "$count" ]; do
    printf 'a'
    i=$((i + 1))
  done
  printf '\n'
  exit 0
fi
exit 2
EOF
  chmod +x "$fixture/fake-bin/docker" "$fixture/fake-bin/openssl" "$fixture/scripts/self_host_env.sh"
  printf '%s\n' "$fixture"
}

run_generator() {
  local fixture="$1" output="$2" web_port="$3"
  shift 3
  (
    cd "$fixture"
    PATH="$fixture/fake-bin:/usr/bin:/bin" \
      MOMO_WEB_PORT="$web_port" \
      MOMO_RUST_API_PORT="$((web_port + 1))" \
      CENT_HOST_PORT="$((web_port + 2))" \
      bash scripts/self_host_env.sh "$@"
  ) >"$output" 2>&1
}

edge_key_count() {
  local env_file="$1"
  grep -Ec '^OORT_SITE_ADDRESS=|^OORT_CSP_CONNECT_SRC=' "$env_file" || true
}

# ---------------------------------------------------------------------------
# ③ wildcard origin is rejected with the #1792 sentence
# ---------------------------------------------------------------------------
star_fixture="$(make_fixture public-origin-wildcard)"
set +e
run_generator "$star_fixture" "$TMP_ROOT/wildcard.out" 49810 \
  --local-build --public-origin "https://*.example.test"
wildcard_ec=$?
set -e
printf '[test-public-edge] wildcard --public-origin exit=%s\n' "$wildcard_ec"
[ "$wildcard_ec" -ne 0 ] || fail "--public-origin https://*.example.test unexpectedly succeeded"
grep -Fq "$WILDCARD_SENTENCE" "$TMP_ROOT/wildcard.out" || {
  cat "$TMP_ROOT/wildcard.out" >&2
  fail "wildcard rejection did not contain the wildcard sentence"
}
pass "wildcard --public-origin fails with the #1792 sentence"

# ---------------------------------------------------------------------------
# ④ --public-origin absent → generated env has neither public-edge key
# ---------------------------------------------------------------------------
local_fixture="$(make_fixture local-no-public)"
run_generator "$local_fixture" "$local_fixture/output" 49820 --local-build
local_env="$local_fixture/infra/rust/local.secrets.env"
[ -f "$local_env" ] || fail "local-build did not write env"
absent_count="$(edge_key_count "$local_env")"
printf '[test-public-edge] keys without --public-origin count=%s\n' "$absent_count"
[ "$absent_count" = "0" ] || fail "local env without --public-origin wrote public-edge keys ($absent_count)"
pass "--public-origin absent writes 0 OORT_SITE_ADDRESS / OORT_CSP_CONNECT_SRC lines"

# --public-origin present → keys derived from the origin (not hand-typed)
pub_fixture="$(make_fixture public-origin-keys)"
run_generator "$pub_fixture" "$pub_fixture/output" 49830 \
  --local-build --public-origin "$FIXTURE_ORIGIN"
pub_env="$pub_fixture/infra/rust/local.secrets.env"
grep -Fxq "OORT_SITE_ADDRESS=${FIXTURE_HOST}" "$pub_env" || {
  grep '^OORT_SITE_ADDRESS=' "$pub_env" >&2 || true
  fail "OORT_SITE_ADDRESS was not derived as ${FIXTURE_HOST}"
}
# Docker env-file: wrap the CSP value so a leading 'self' token is not stripped.
csp_line="$(awk -F= '$1 == "OORT_CSP_CONNECT_SRC" { print substr($0, index($0, "=") + 1) }' "$pub_env")"
csp_value="$csp_line"
case "$csp_value" in
  \"*\") csp_value="${csp_value#\"}"; csp_value="${csp_value%\"}" ;;
esac
[ "$csp_value" = "$FIXTURE_CSP" ] || fail "OORT_CSP_CONNECT_SRC mismatch actual=${csp_value}"
pass "--public-origin derives both public-edge keys from the origin"

# LiveKit URL, if present, is appended as its origin.
lk_fixture="$(make_fixture public-origin-livekit)"
run_generator "$lk_fixture" "$lk_fixture/first" 49840 --local-build
printf '\nMOMO_LIVEKIT_URL=wss://livekit.example.test/rtc\n' >>"$lk_fixture/infra/rust/local.secrets.env"
run_generator "$lk_fixture" "$lk_fixture/origin" 49840 \
  --public-origin "$FIXTURE_ORIGIN"
lk_csp="$(awk -F= '$1 == "OORT_CSP_CONNECT_SRC" { print substr($0, index($0, "=") + 1) }' "$lk_fixture/infra/rust/local.secrets.env")"
case "$lk_csp" in
  \"*\") lk_csp="${lk_csp#\"}"; lk_csp="${lk_csp%\"}" ;;
esac
case " $lk_csp " in
  *" wss://livekit.example.test "*) ;;
  *) fail "LiveKit origin missing from CSP actual=${lk_csp}" ;;
esac
pass "MOMO_LIVEKIT_URL origin is appended to OORT_CSP_CONNECT_SRC"

# ---------------------------------------------------------------------------
# Caddyfile.local deny sits in front of /v1/* (same order as the public file)
# ---------------------------------------------------------------------------
deny_before_v1() {
  local file="$1"
  local deny api
  deny="$(grep -En '^[[:space:]]*handle /v1/centrifugo/\* \{[[:space:]]*$' "$file" | head -1 | cut -d: -f1)"
  api="$(grep -En '^[[:space:]]*handle /v1/\* \{[[:space:]]*$' "$file" | head -1 | cut -d: -f1)"
  [ -n "$deny" ] && [ -n "$api" ] && [ "$deny" -lt "$api" ]
}

deny_before_v1 "$CADDYFILE" || fail "infra/rust/Caddyfile deny is missing or after /v1/*"
deny_before_v1 "$CADDYFILE_LOCAL" || fail "infra/rust/Caddyfile.local deny is missing or after /v1/*"
pass "both Caddyfiles deny /v1/centrifugo/* before /v1/*"

# ADR-0151 증보 8 (#5371): the agent-worker's picture write address is a private-network hop. Every
# tracked edge denies it before /v1/* with a bare `respond 403` (the worker never passes the edge).
agent_media_denied() {
  local file="$1"
  local deny api
  deny="$(grep -En '^[[:space:]]*handle /v1/agent-media/\* \{[[:space:]]*$' "$file" | head -1 | cut -d: -f1)"
  api="$(grep -En '^[[:space:]]*handle /v1/\* \{[[:space:]]*$' "$file" | head -1 | cut -d: -f1)"
  [ -n "$deny" ] && [ -n "$api" ] && [ "$deny" -lt "$api" ] || return 1
  [ "$(sed -n "$((deny + 1))p" "$file" | tr -d '[:space:]')" = "respond403" ]
}
agent_media_edges=0
while IFS= read -r edge_file; do
  agent_media_denied "$edge_file" || fail "$edge_file does not deny /v1/agent-media/* before /v1/*"
  agent_media_edges=$((agent_media_edges + 1))
done < <(git ls-files -- infra | awk -F/ '$NF ~ /^Caddyfile/')
[ "$agent_media_edges" -ge 4 ] || fail "expected at least 4 tracked edge Caddyfiles, found ${agent_media_edges}"
pass "all ${agent_media_edges} tracked edge Caddyfiles deny /v1/agent-media/* before /v1/*"

# Real 403 on the loopback file — :80 so automatic HTTPS/ACME stays off.
EDGE_NAME="oort-sh2-local-edge-$$"
cleanup_local_edge() {
  # #5606: by name, and armed before `docker run`. A run that creates the container
  # and then fails to start it prints no id, and an id-based cleanup left a Created
  # container (two such, from 10-22 and 10-27). The caddy image declares VOLUME
  # /data and /config; `-v` takes them along.
  docker rm -f -v "$EDGE_NAME" >/dev/null 2>&1 || true
}
trap 'cleanup_local_edge; rm_tmp_root' EXIT INT TERM
# #5623: Docker assigns the host port at `docker run`. A port taken from a
# closed bind(0) socket is free only until someone else binds it first.
docker run -d --name "$EDGE_NAME" \
  --label "com.momo.gate-run=${LOCAL_GATE_RUN_ID:-manual-$$}" \
  -p "127.0.0.1::80" \
  -v "${CADDYFILE_LOCAL}:/etc/caddy/Caddyfile:ro" \
  "$CADDY_IMAGE" >/dev/null
# A failed read leaves LOCAL_PORT empty; the numeric check below (after the trap
# is armed) turns that into a named FAIL instead of curl falling back to this
# host's :80.
LOCAL_PORT="$(docker port "$EDGE_NAME" 80/tcp 2>/dev/null || true)"
LOCAL_PORT="${LOCAL_PORT%%$'\n'*}"
LOCAL_PORT="${LOCAL_PORT##*:}"
[[ "$LOCAL_PORT" =~ ^[0-9]+$ ]] || fail "local edge host port unreadable: ${LOCAL_PORT:-none}"
deadline=$(( $(date -u +%s) + 30 ))
local_code=""
until local_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 \
  -X POST "http://127.0.0.1:${LOCAL_PORT}/v1/centrifugo/subscribe" || true)"; do
  [ "$(date -u +%s)" -lt "$deadline" ] || break
  sleep 1
done
until [ -n "$local_code" ] && [ "$local_code" != "000" ]; do
  [ "$(date -u +%s)" -lt "$deadline" ] || break
  local_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 \
    -X POST "http://127.0.0.1:${LOCAL_PORT}/v1/centrifugo/subscribe" || true)"
  sleep 1
done
printf '[test-public-edge] Caddyfile.local /v1/centrifugo/subscribe HTTP %s\n' "$local_code"
[ "$local_code" = "403" ] || fail "Caddyfile.local /v1/centrifugo/* expected 403 got ${local_code:-none}"
# The same running edge: a PUT at the worker's write address is refused here too (ADR-0151 증보 8).
agent_media_token="$(printf 'A%.0s' $(seq 1 43))"
agent_media_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
  -X PUT --data-binary 'x' \
  "http://127.0.0.1:${LOCAL_PORT}/v1/agent-media/00000000-0000-4000-8000-000000000000/${agent_media_token}" || true)"
printf '[test-public-edge] Caddyfile.local PUT /v1/agent-media/{ws}/{token} HTTP %s\n' "$agent_media_code"
[ "$agent_media_code" = "403" ] || fail "Caddyfile.local /v1/agent-media/* expected 403 got ${agent_media_code:-none}"
cleanup_local_edge
trap rm_tmp_root EXIT INT TERM
pass "Caddyfile.local loopback edge returns 403 for /v1/centrifugo/*"
# #5623: the edge container is gone, so no process may still listen on its port.
i=0
while (exec 3<>"/dev/tcp/127.0.0.1/${LOCAL_PORT}") >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -lt 20 ] || fail "a listener is still on port ${LOCAL_PORT} after the local edge was removed"
  sleep 0.1
done
pass "teardown: no listener left on local edge port ${LOCAL_PORT}"

# ---------------------------------------------------------------------------
# ⑤ app.oor7.com: public template + local twin have 0 operational hits.
#    Repo-wide remainder is printed for the PR (banner/archive / out of scope).
# ---------------------------------------------------------------------------
if grep -F 'app.oor7.com' "$CADDYFILE"; then
  fail "infra/rust/Caddyfile still names app.oor7.com"
fi
if grep -E '^[^#]*app\.oor7\.com' "$CADDYFILE_LOCAL"; then
  fail "infra/rust/Caddyfile.local still names app.oor7.com outside comments"
fi
grep_count="$( { git grep -n 'app.oor7.com' || true; } | wc -l | tr -d ' ')"
printf '[test-public-edge] repo grep app.oor7.com count=%s\n' "$grep_count"
pass "public Caddyfile template has 0 app.oor7.com hits (repo count printed)"

# ---------------------------------------------------------------------------
# ⑥ local-archive upload route parity on every edge Caddyfile (#2609).
#
# The generator writes MOMO_DRIVE_ARCHIVE_BACKEND=local for every install —
# loopback, T1 public origin (fly · aws-lightsail · gcp-vm · VPS),
# host-network and Railway — so the upload capability URL is always
# `$origin/__momo_stub/drive/uploads/{token}` (ADR-0169, momo-drive local.rs).
# An edge without a /__momo_stub/* route hands that PUT to the SPA catch-all,
# whose file_server answers 405: upload 405 → complete 404 → send 409, and
# the desktop's preflight OPTIONS 405. Measured on Railway (#2205) and then on
# this T1 template (#2609); each time the edge files were guarded by different
# tests and none of them asserted this route.
#
# What this section asserts, on the rendered `caddy adapt` JSON (what Caddy
# actually serves from, so file order and formatting do not matter):
#   * the edge set is DISCOVERED — every tracked `infra/**/Caddyfile*` — not
#     listed, so a new platform edge cannot sit outside the table (the #2297
#     blind spot);
#   * on every edge /__momo_stub/* is a sibling of /v1/* in the site's handle
#     table (not nested in the SPA handle), matched by path alone — any method,
#     because the desktop (tauri origin) PUT is cross-origin and its OPTIONS
#     preflight must reach the api's CORS layer — and its route body is the
#     /v1/* body: same upstream, same header_up lines, no rewrite;
#   * every edge routes the same set of paths the way it routes /v1/*.
# Each property has a scratch-copy RED below; committed files are untouched.
#
# Neighbouring guards own the rest and are deliberately not repeated here:
#   clients/web/gates/gate-csp-deploy.mjs TARGETS   response headers + CSP
#     (web lane, a listed set: infra/rust/Caddyfile · Caddyfile.local ·
#      Caddyfile.railway — Caddyfile.host-network is not in it)
#   scripts/tests/test_webhook_inbound_contract.sh  /hooks/* line shape and
#     the per-file X-Forwarded-For allowlist (the same three files)
#   scripts/verify_public_edge_centrifugo_contract.sh  /v1/centrifugo/* is an
#     exclusive 403 before /v1/* (infra/rust/Caddyfile; Railway via the
#     fixture root in test_railway_template.sh)
# ---------------------------------------------------------------------------
EDGE_ENV_ARGS=(
  -e "OORT_SITE_ADDRESS=${FIXTURE_HOST}"
  -e "OORT_CSP_CONNECT_SRC=${FIXTURE_CSP}"
  -e "PORT=8080"
  -e "MOMO_WEB_PORT=18088"
  -e "MOMO_RUST_API_PORT=18080"
  -e "CENT_HOST_PORT=18000"
)
edge_adapt() {
  # usage: edge_adapt <Caddyfile> <out.json>. Fed on stdin: scratch copies live
  # in TMPDIR, which Colima does not share into its VM.
  docker run --rm -i "${EDGE_ENV_ARGS[@]}" "$CADDY_IMAGE" \
    sh -c 'cat >/tmp/Caddyfile && caddy adapt --config /tmp/Caddyfile --adapter caddyfile' \
    <"$1" >"$2" 2>"$2.err"
}

EDGE_DIR="$TMP_ROOT/edge-parity"
mkdir -p "$EDGE_DIR"
EDGE_MANIFEST="$EDGE_DIR/committed.tsv"
: >"$EDGE_MANIFEST"
edge_count=0
while IFS= read -r edge_file; do
  [ -n "$edge_file" ] || continue
  edge_count=$((edge_count + 1))
  edge_json="$EDGE_DIR/committed-${edge_count}.json"
  edge_adapt "$ROOT/$edge_file" "$edge_json" || {
    cat "$edge_json.err" >&2
    fail "caddy adapt of ${edge_file} failed (the fixture env must cover every placeholder an edge reads)"
  }
  printf '%s\t%s\n' "$edge_file" "$edge_json" >>"$EDGE_MANIFEST"
done <<EOF
$(git ls-files -- infra | awk -F/ '$NF ~ /^Caddyfile/' | LC_ALL=C sort)
EOF
[ "$edge_count" -ge 4 ] || fail "edge discovery found ${edge_count} tracked infra/**/Caddyfile* (expected ≥ 4: rust ×3 + railway)"
grep -Fq "$(printf 'infra/rust/Caddyfile\t')" "$EDGE_MANIFEST" || fail "edge discovery missed infra/rust/Caddyfile"

cat >"$EDGE_DIR/edge_parity.py" <<'PY'
"""Verdict over rendered `caddy adapt` JSON; argv[1] = TSV of <label>\t<json>."""
import json
import sys

STUB = "/__momo_stub/*"
API = "/v1/*"


def path_only(route):
    """The one path of a route matched by path alone, else None."""
    match = route.get("match")
    if not isinstance(match, list) or len(match) != 1:
        return None
    only = match[0]
    if not isinstance(only, dict) or set(only) != {"path"} or len(only["path"]) != 1:
        return None
    return only["path"][0]


def mentions(route, path):
    return any(path in (m.get("path") or []) for m in route.get("match") or [] if isinstance(m, dict))


def body(route):
    return {key: value for key, value in route.items() if key != "match"}


def route_lists(node):
    """Every `routes` array in the document, outermost first."""
    if isinstance(node, dict):
        if isinstance(node.get("routes"), list):
            yield node["routes"]
        for value in node.values():
            yield from route_lists(value)
    elif isinstance(node, list):
        for value in node:
            yield from route_lists(value)


def handlers(route):
    """(handler chain, reverse_proxy upstreams, reverse_proxy header ops) of a route."""
    chain, dials, header_ops = [], [], []

    def walk(node):
        if isinstance(node, dict):
            if "handler" in node:
                chain.append(node["handler"])
            if node.get("handler") == "reverse_proxy":
                dials.extend(u.get("dial") for u in node.get("upstreams") or [])
                header_ops.append(node.get("headers") or {})
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(route.get("handle"))
    return chain, dials, header_ops


def upstreams(route):
    return handlers(route)[1]


def body_difference(stub, api):
    names = ("handlers", "upstream", "header_up")
    parts = ["%s %s vs %s" % (name, json.dumps(mine), json.dumps(theirs))
             for name, mine, theirs in zip(names, handlers(stub), handlers(api)) if mine != theirs]
    if stub.get("group") != api.get("group"):
        parts.append("handle group %r vs %r" % (stub.get("group"), api.get("group")))
    return "; ".join(parts) or "other route keys"


def verdict(label, doc):
    problems = []
    tables = [routes for routes in route_lists(doc) if any(path_only(r) == API for r in routes)]
    if len(tables) != 1:
        return ["%s: expected one site handle table holding %s, found %d" % (label, API, len(tables))], None
    routes = tables[0]
    api = next(r for r in routes if path_only(r) == API)
    siblings = [r for r in routes if mentions(r, STUB)]
    anywhere = [r for table in route_lists(doc) for r in table if mentions(r, STUB)]
    if not siblings:
        if anywhere:
            problems.append(
                "%s: %s is nested, not a sibling of %s in the site handle table — the SPA "
                "handle's try_files/file_server run around it" % (label, STUB, API))
        else:
            problems.append(
                "%s: %s is missing — the SPA catch-all answers the upload PUT 405 "
                "(upload 405 → complete 404 → send 409, #2609)" % (label, STUB))
    elif len(siblings) != 1:
        problems.append("%s: %d routes mention %s (want exactly 1)" % (label, len(siblings), STUB))
    else:
        stub = siblings[0]
        if path_only(stub) != STUB:
            problems.append(
                "%s: %s matcher is not path-only: %s — a method/host restriction drops the "
                "desktop preflight (OPTIONS) onto the SPA handle" % (label, STUB, json.dumps(stub.get("match"))))
        if body(stub) != body(api):
            problems.append(
                "%s: %s route body differs from %s — %s (required: same upstream, same header_up, no rewrite)"
                % (label, STUB, API, body_difference(stub, api)))
    api_paths = sorted(path_only(r) for r in routes if path_only(r) and body(r) == body(api))
    return problems, {"api_paths": api_paths, "upstream": upstreams(api)}


problems = []
views = []
for raw in open(sys.argv[1], encoding="utf-8"):
    label, path = raw.rstrip("\n").split("\t", 1)
    found, view = verdict(label, json.load(open(path, encoding="utf-8")))
    problems.extend(found)
    if view is not None:
        views.append((label, view))
        if not found:
            print("[edge-parity] %s: %s → %s, sibling of %s, path-only, same route body; api paths %s"
                  % (label, STUB, ",".join(view["upstream"]), API, " ".join(view["api_paths"])))
if views:
    reference_label, reference = views[0]
    for label, view in views[1:]:
        if view["api_paths"] != reference["api_paths"]:
            problems.append(
                "parity: %s routes %s like %s, %s routes %s" % (
                    label, view["api_paths"], API, reference_label, reference["api_paths"]))
for problem in problems:
    print("[edge-parity] RED %s" % problem)
if problems:
    raise SystemExit(1)
print("[edge-parity] %d edges route the same api paths: %s" % (len(views), " ".join(views[0][1]["api_paths"])))
PY

python3 "$EDGE_DIR/edge_parity.py" "$EDGE_MANIFEST" || \
  fail "local-archive upload route parity RED on the committed edges (see [edge-parity] lines)"
pass "every tracked edge Caddyfile (${edge_count}) routes /__momo_stub/* like /v1/*: sibling, path-only, same upstream and header_up; same api path set on every edge"

cat >"$EDGE_DIR/sabotage.py" <<'PY'
"""Write one sabotaged copy of an edge file: argv = mode src dst."""
import re
import sys
from pathlib import Path

mode, src, dst = sys.argv[1:4]
text = Path(src).read_text(encoding="utf-8")
block_re = re.compile(r"^\thandle /__momo_stub/\* \{\n(?:\t\t.*\n)*?\t\}\n", re.M)
blocks = block_re.findall(text)
if len(blocks) != 1:
    raise SystemExit("sabotage anchor: %s holds %d top-level /__momo_stub/* blocks (want 1)" % (src, len(blocks)))
block = blocks[0]
opener = "\thandle /__momo_stub/* {\n"
if mode == "removed":
    out = block_re.sub("", text)
elif mode == "nested":
    spa = "\thandle {\n\t\troot * /srv/web\n"
    if text.count(spa) != 1:
        raise SystemExit("sabotage anchor: SPA handle not found in %s" % src)
    moved = "".join("\t" + line for line in block.splitlines(True))
    out = block_re.sub("", text).replace(spa, spa + moved, 1)
elif mode == "method-put":
    out = text.replace(opener, "\t@momo_stub_put {\n\t\tpath /__momo_stub/*\n\t\tmethod PUT\n\t}\n"
                       "\thandle @momo_stub_put {\n", 1)
elif mode == "strip-prefix":
    out = text.replace(opener, opener + "\t\turi strip_prefix /__momo_stub\n", 1)
elif mode == "wrong-upstream":
    moved = re.sub(r"reverse_proxy \S+", "reverse_proxy centrifugo:8000", block, count=1)
    out = text.replace(block, moved, 1)
elif mode == "no-header_up":
    moved = re.sub(r"^\t\t\theader_up .*\n", "", block, flags=re.M)
    if moved == block:
        raise SystemExit("sabotage anchor: no header_up lines in the %s block" % src)
    out = text.replace(block, moved, 1)
else:
    raise SystemExit("unknown sabotage mode %s" % mode)
if out == text:
    raise SystemExit("sabotage %s changed nothing in %s" % (mode, src))
Path(dst).write_text(out, encoding="utf-8")
PY

edge_sabotage() {
  # usage: edge_sabotage <edge file> <mode> <phrase the RED must name> [<second phrase>]
  local target="$1" mode="$2" want="$3" want2="${4:-}" tag variant out ec
  tag="$(printf '%s-%s' "$target" "$mode" | tr '/.' '__')"
  variant="$EDGE_DIR/${tag}.Caddyfile"
  python3 "$EDGE_DIR/sabotage.py" "$mode" "$ROOT/$target" "$variant" || \
    fail "sabotage ${mode} on ${target}: could not build the scratch copy"
  edge_adapt "$variant" "$EDGE_DIR/${tag}.json" || {
    cat "$EDGE_DIR/${tag}.json.err" >&2
    fail "sabotage ${mode} on ${target}: caddy adapt of the scratch copy failed"
  }
  awk -F'\t' -v target="$target" -v json="$EDGE_DIR/${tag}.json" \
    'BEGIN { OFS = "\t" } $1 == target { $2 = json } { print }' \
    "$EDGE_MANIFEST" >"$EDGE_DIR/${tag}.tsv"
  set +e
  out="$(python3 "$EDGE_DIR/edge_parity.py" "$EDGE_DIR/${tag}.tsv" 2>&1)"
  ec=$?
  set -e
  [ "$ec" -ne 0 ] || fail "sabotage ${mode} on ${target} still PASSED — the parity check is not load-bearing"
  for phrase in "$want" ${want2:+"$want2"}; do
    printf '%s\n' "$out" | grep -F "RED" | grep -Fq "$phrase" || {
      printf '%s\n' "$out" >&2
      fail "sabotage ${mode} on ${target} went RED without naming '${phrase}'"
    }
  done
  printf '[test-public-edge] sabotage %-14s %-33s → %s\n' "$mode" "$target" \
    "$(printf '%s\n' "$out" | grep -F "RED" | grep -F "$want" | head -1 | sed 's/^\[edge-parity\] //')"
}

sabotage_count=0
while IFS="$(printf '\t')" read -r edge_file _json; do
  # Removing the block must fail both the per-edge check and the cross-edge set.
  edge_sabotage "$edge_file" removed "is missing" "parity:"
  sabotage_count=$((sabotage_count + 1))
  if grep -Eq "$(printf '^\t\t\theader_up ')" "$ROOT/$edge_file"; then
    edge_sabotage "$edge_file" no-header_up "route body differs"
    sabotage_count=$((sabotage_count + 1))
  fi
done <"$EDGE_MANIFEST"
edge_sabotage infra/rust/Caddyfile nested "is nested"
edge_sabotage infra/rust/Caddyfile method-put "not path-only"
edge_sabotage infra/rust/Caddyfile strip-prefix "route body differs"
edge_sabotage infra/rust/Caddyfile wrong-upstream "route body differs"
sabotage_count=$((sabotage_count + 4))
pass "sabotage (${sabotage_count} scratch copies): block removed on each edge, header_up dropped, nested in the SPA handle, PUT-only matcher, strip_prefix, wrong upstream → RED; committed edges untouched"

# ---------------------------------------------------------------------------
# ⑦ OAuth discovery documents (ADR-0162 증보 11 OA2, #6793).
#
# An OAuth-only MCP host reads three documents before it reaches /v1/oauth/*:
# the Agent Port's protected-resource metadata at its path-ful and path-less
# addresses and the authorization-server metadata (shared with oort login's
# browser approval). Every edge must hand exactly those three paths to the api
# the way it routes /v1/* — never a /.well-known/* prefix. ⑥ already holds the
# api path set equal across edges; this holds what the set says about /.well-known.
# 증보 21 DP7 (#8092): the addresses such a client also tries, and that nothing
# serves, are a bare 404 on every edge, after the exact three and never the web
# app's 200. Every other address keeps its answer: nothing else is matched here.
# ---------------------------------------------------------------------------
cat >"$EDGE_DIR/oauth_wellknown.py" <<'PY'
"""Verdict over rendered `caddy adapt` JSON; argv[1] = TSV of <label>\t<json>."""
import json
import sys



def path_only(route):
    """The one path of a route matched by path alone, else None (as edge_parity.py)."""
    match = route.get("match")
    if not isinstance(match, list) or len(match) != 1:
        return None
    only = match[0]
    if not isinstance(only, dict) or set(only) != {"path"} or len(only["path"]) != 1:
        return None
    return only["path"][0]


def body(route):
    return {key: value for key, value in route.items() if key != "match"}


def route_lists(node):
    if isinstance(node, dict):
        if isinstance(node.get("routes"), list):
            yield node["routes"]
        for value in node.values():
            yield from route_lists(value)
    elif isinstance(node, list):
        for value in node:
            yield from route_lists(value)


def handlers(node):
    if isinstance(node, dict):
        if "handler" in node:
            yield node
        for value in node.values():
            yield from handlers(value)
    elif isinstance(node, list):
        for value in node:
            yield from handlers(value)


WANT = {
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/v1/mcp/agent-port",
    "/.well-known/oauth-authorization-server",
}
ABSENT = {
    "/.well-known/openid-configuration*",
    "/.well-known/oauth-protected-resource/*",
    "/.well-known/oauth-authorization-server/*",
    "/register",
}
API = "/v1/*"
problems = []
for raw in open(sys.argv[1], encoding="utf-8"):
    label, path = raw.rstrip("\n").split("\t", 1)
    doc = json.load(open(path, encoding="utf-8"))
    tables = [routes for routes in route_lists(doc) if any(path_only(r) == API for r in routes)]
    if len(tables) != 1:
        problems.append("%s: expected one site handle table" % label)
        continue
    routes = tables[0]
    api = next(r for r in routes if path_only(r) == API)
    routed = {path_only(r) for r in routes if path_only(r) and body(r) == body(api)}
    missing = sorted(WANT - routed)
    if missing:
        problems.append("%s: OAuth discovery path not routed like %s: %s" % (label, API, " ".join(missing)))
    order = [path_only(r) for r in routes]
    for address in sorted(ABSENT):
        found = [r for r in routes if path_only(r) == address]
        answers = [h for r in found for h in handlers(body(r)) if h["handler"] != "subroute"]
        if len(found) != 1 or answers != [{"handler": "static_response", "status_code": 404}]:
            problems.append("%s: %s is not a bare 404" % (label, address))
        elif any(p in WANT and p.startswith(address[:-1]) and address.endswith("/*") and order.index(p) > order.index(address)
                 for p in order if p):
            problems.append("%s: %s stands before an exact path it covers" % (label, address))
    mentioned = set()
    for table in route_lists(doc):
        for route in table:
            for match in route.get("match") or []:
                if isinstance(match, dict):
                    mentioned.update(p for p in match.get("path") or [] if p.startswith("/.well-known"))
    extra = sorted(mentioned - WANT - ABSENT)
    if extra:
        problems.append("%s: a well-known matcher beyond the listed paths: %s" % (label, " ".join(extra)))
    if not problems:
        print("[oauth-wellknown] %s: exactly the three OAuth discovery paths → api, the four unserved ones → 404" % label)
for problem in problems:
    print("[oauth-wellknown] RED %s" % problem)
if problems:
    raise SystemExit(1)
PY

python3 "$EDGE_DIR/oauth_wellknown.py" "$EDGE_MANIFEST" || \
  fail "OAuth discovery routes RED on the committed edges (see [oauth-wellknown] lines)"
pass "every tracked edge Caddyfile (${edge_count}) routes exactly the three OAuth discovery paths like /v1/*, answers the four unserved ones 404 and matches no other /.well-known path"

oauth_sabotage() {
  # usage: oauth_sabotage <mode> <phrase the RED must name>; on infra/rust/Caddyfile
  local mode="$1" want="$2" variant out ec
  variant="$EDGE_DIR/oauth-${mode}.Caddyfile"
  python3 - "$mode" "$ROOT/infra/rust/Caddyfile" "$variant" <<'PY'
import sys
from pathlib import Path
mode, src, dst = sys.argv[1:4]
text = Path(src).read_text(encoding="utf-8")
opener = "\thandle /.well-known/oauth-protected-resource {\n"
if text.count(opener) != 1:
    raise SystemExit("sabotage anchor: the path-less OAuth handle is not in %s once" % src)
if mode == "widened":
    out = text.replace(opener, "\thandle /.well-known/* {\n", 1)
elif mode == "removed":
    out = text.replace(opener + "\t\treverse_proxy api:8080\n\t}\n", "", 1)
elif mode == "app-page":
    out = text.replace("\thandle /register {\n\t\trespond 404\n\t}\n", "", 1)
elif mode == "one-handle":
    # The same four addresses under one name: caddy cannot tell which is the most specific and keeps
    # the order of the file, where they now stand before the exact three.
    out = text.replace(opener, "\t@unserved path /.well-known/openid-configuration* /.well-known/oauth-protected-resource/* "
                       "/.well-known/oauth-authorization-server/* /register\n\thandle @unserved {\n\t\trespond 404\n\t}\n" + opener, 1)
    for address in ("/.well-known/openid-configuration*", "/.well-known/oauth-protected-resource/*",
                    "/.well-known/oauth-authorization-server/*", "/register"):
        out = out.replace("\thandle %s {\n\t\trespond 404\n\t}\n" % address, "", 1)
else:
    raise SystemExit("unknown sabotage mode %s" % mode)
if out == text:
    raise SystemExit("sabotage %s changed nothing" % mode)
Path(dst).write_text(out, encoding="utf-8")
PY
  edge_adapt "$variant" "$EDGE_DIR/oauth-${mode}.json" || {
    cat "$EDGE_DIR/oauth-${mode}.json.err" >&2
    fail "OAuth sabotage ${mode}: caddy adapt of the scratch copy failed"
  }
  awk -F'\t' -v json="$EDGE_DIR/oauth-${mode}.json" \
    'BEGIN { OFS = "\t" } $1 == "infra/rust/Caddyfile" { $2 = json } { print }' \
    "$EDGE_MANIFEST" >"$EDGE_DIR/oauth-${mode}.tsv"
  set +e
  out="$(python3 "$EDGE_DIR/oauth_wellknown.py" "$EDGE_DIR/oauth-${mode}.tsv" 2>&1)"
  ec=$?
  set -e
  [ "$ec" -ne 0 ] || fail "OAuth sabotage ${mode} still PASSED — the check is not load-bearing"
  printf '%s\n' "$out" | grep -F "RED" | grep -Fq "$want" || {
    printf '%s\n' "$out" >&2
    fail "OAuth sabotage ${mode} went RED without naming '${want}'"
  }
  printf '[test-public-edge] OAuth sabotage %-8s → %s\n' "$mode" "$(printf '%s\n' "$out" | grep -F RED | head -1)"
}
oauth_sabotage widened "beyond the listed paths"
oauth_sabotage removed "not routed like"
oauth_sabotage app-page "/register is not a bare 404"
oauth_sabotage one-handle "is not a bare 404"
pass "OAuth sabotage (4 scratch copies): a /.well-known/* prefix, a missing path-less route, no answer at /register and one handle for the four → RED; committed edges untouched"

# Live, through the loopback edge: the three paths reach the api (a stub that answers 404 the way a
# server with its OAuth switches off does, and names itself), the unserved ones are the edge's own
# bare 404 whatever the method, and the app keeps every other address. The real server's 404 itself is pinned in the Rust suite
# (agent_port_oauth_conformance_pg every_oauth_surface_is_absent_while_the_flag_is_off).
OAUTH_NET="oort-edge-oauth-$$"
OAUTH_STUB="oort-edge-oauth-stub-$$"
OAUTH_EDGE="oort-edge-oauth-edge-$$"
cleanup_oauth_edge() {
  docker rm -f -v "$OAUTH_EDGE" "$OAUTH_STUB" >/dev/null 2>&1 || true
  docker network rm "$OAUTH_NET" >/dev/null 2>&1 || true
}
trap 'cleanup_oauth_edge; rm_tmp_root' EXIT INT TERM
docker network create --label "com.momo.gate-run=${LOCAL_GATE_RUN_ID:-manual-$$}" "$OAUTH_NET" >/dev/null
docker run -d --name "$OAUTH_STUB" --network "$OAUTH_NET" --network-alias api \
  --label "com.momo.gate-run=${LOCAL_GATE_RUN_ID:-manual-$$}" \
  -e 'STUB_CADDYFILE=:8080 {
	respond "api-stub {http.request.uri}" 404
}' \
  "$CADDY_IMAGE" \
  sh -c 'printf "%s\n" "$STUB_CADDYFILE" >/tmp/Caddyfile && exec caddy run --config /tmp/Caddyfile --adapter caddyfile' \
  >/dev/null
docker create --name "$OAUTH_EDGE" --network "$OAUTH_NET" -p "127.0.0.1::80" \
  --label "com.momo.gate-run=${LOCAL_GATE_RUN_ID:-manual-$$}" \
  "$CADDY_IMAGE" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
docker cp "$CADDYFILE_LOCAL" "${OAUTH_EDGE}:/etc/caddy/Caddyfile" >/dev/null
OAUTH_WEB="$TMP_ROOT/oauth-web"
mkdir -p "$OAUTH_WEB"
printf '<!doctype html><title>spa</title>\n' >"$OAUTH_WEB/index.html"
docker cp "$OAUTH_WEB/." "${OAUTH_EDGE}:/srv/web" >/dev/null
docker start "$OAUTH_EDGE" >/dev/null
OAUTH_PORT="$(docker port "$OAUTH_EDGE" 80/tcp 2>/dev/null | head -1 || true)"
OAUTH_PORT="${OAUTH_PORT##*:}"
[[ "$OAUTH_PORT" =~ ^[0-9]+$ ]] || fail "OAuth probe edge host port unreadable: ${OAUTH_PORT:-none}"
oauth_get() {
  # usage: oauth_get <path> [<method>] → "<body> <http code>"
  curl -sS -m 5 -X "${2:-GET}" -w ' %{http_code}' "http://127.0.0.1:${OAUTH_PORT}$1" 2>/dev/null || true
}
deadline=$(( $(date -u +%s) + 30 ))
until [ "$(oauth_get /.well-known/oauth-authorization-server)" = "api-stub /.well-known/oauth-authorization-server 404" ]; do
  [ "$(date -u +%s)" -lt "$deadline" ] || break
  sleep 1
done
for path in /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/v1/mcp/agent-port \
  /.well-known/oauth-authorization-server; do
  got="$(oauth_get "$path")"
  printf '[test-public-edge] Caddyfile.local GET %s → %s\n' "$path" "$got"
  [ "$got" = "api-stub ${path} 404" ] || fail "Caddyfile.local GET ${path}: '${got}' (want the api's 404 with the path unchanged, never the web app)"
done
for path in /.well-known/openid-configuration /.well-known/openid-configuration/v1/mcp/agent-port \
  /.well-known/oauth-protected-resource/v1/mcp/me /.well-known/oauth-protected-resource/ \
  /.well-known/oauth-authorization-server/v1/mcp/agent-port /register; do
  for method in GET POST; do
    got="$(oauth_get "$path" "$method")"
    printf '[test-public-edge] Caddyfile.local %s %s →%s\n' "$method" "$path" "$got"
    [ "$got" = " 404" ] || fail "Caddyfile.local ${method} ${path}: '${got}' (want a bare 404: nothing is served there, and the web app's page is not a document)"
  done
done
for path in / /oauth/consent /registered /.well-known/security.txt; do
  got="$(oauth_get "$path")"
  printf '[test-public-edge] Caddyfile.local GET %s → %s\n' "$path" "$got"
  case "$got" in
    *"<title>spa</title>"*" 200") ;;
    *) fail "Caddyfile.local GET ${path}: '${got}' (want the SPA document — the app keeps every address that is not listed)" ;;
  esac
done
cleanup_oauth_edge
trap rm_tmp_root EXIT INT TERM
pass "Caddyfile.local live: the three OAuth discovery paths reach the api unchanged (its 404, not the web app); the unserved ones are a bare 404 for GET and POST; the app keeps the rest"

# ---------------------------------------------------------------------------
# ⑧ /metrics is an explicit 403 on every edge (ADR-0234 D3 · H6, #6857).
#
# GET /metrics opens on the api only with the operator status token and is scraped over the
# private network. On every tracked edge the rendered site table must hold a /metrics* route
# whose only answer is a static 403 — never a proxy to the api and never the SPA fallback's 200.
# The DB-free twin of this check is momo-server tests/unit_suite/metrics_json_log_gates.rs.
# ---------------------------------------------------------------------------
cat >"$EDGE_DIR/metrics_deny.py" <<'PY'
"""Verdict over rendered `caddy adapt` JSON; argv[1] = TSV of <label>\t<json>."""
import json
import sys


def path_only(route):
    match = route.get("match")
    if not isinstance(match, list) or len(match) != 1:
        return None
    only = match[0]
    if not isinstance(only, dict) or set(only) != {"path"} or len(only["path"]) != 1:
        return None
    return only["path"][0]


def route_lists(node):
    if isinstance(node, dict):
        if isinstance(node.get("routes"), list):
            yield node["routes"]
        for value in node.values():
            yield from route_lists(value)
    elif isinstance(node, list):
        for value in node:
            yield from route_lists(value)


def handlers(node):
    if isinstance(node, dict):
        if "handler" in node:
            yield node
        for value in node.values():
            yield from handlers(value)
    elif isinstance(node, list):
        for value in node:
            yield from handlers(value)


problems = []
for raw in open(sys.argv[1], encoding="utf-8"):
    label, path = raw.rstrip("\n").split("\t", 1)
    doc = json.load(open(path, encoding="utf-8"))
    tables = [routes for routes in route_lists(doc) if any(path_only(r) == "/v1/*" for r in routes)]
    if len(tables) != 1:
        problems.append("%s: expected one site handle table" % label)
        continue
    deny = [r for r in tables[0] if path_only(r) == "/metrics*"]
    if len(deny) != 1:
        problems.append("%s: no /metrics* route in the site table" % label)
        continue
    kinds = [h.get("handler") for h in handlers({k: v for k, v in deny[0].items() if k != "match"})]
    statics = [h for h in handlers(deny[0]) if h.get("handler") == "static_response"]
    if [h.get("status_code") for h in statics] != [403] or "reverse_proxy" in kinds or "file_server" in kinds:
        problems.append("%s: /metrics* is not a bare 403 (%s)" % (label, " ".join(map(str, kinds))))
    if not problems:
        print("[metrics-deny] %s: /metrics* → 403" % label)
for problem in problems:
    print("[metrics-deny] RED %s" % problem)
if problems:
    raise SystemExit(1)
PY

python3 "$EDGE_DIR/metrics_deny.py" "$EDGE_MANIFEST" || \
  fail "/metrics deny RED on the committed edges (see [metrics-deny] lines)"
pass "every tracked edge Caddyfile (${edge_count}) answers /metrics* with an explicit 403"

metrics_variant="$EDGE_DIR/metrics-removed.Caddyfile"
python3 - "$ROOT/infra/rust/Caddyfile" "$metrics_variant" <<'PY'
import sys
from pathlib import Path
src, dst = sys.argv[1:3]
text = Path(src).read_text(encoding="utf-8")
block = "\thandle /metrics* {\n\t\trespond 403\n\t}\n"
if text.count(block) != 1:
    raise SystemExit("sabotage anchor: the /metrics block is not in %s once" % src)
Path(dst).write_text(text.replace(block, "", 1), encoding="utf-8")
PY
edge_adapt "$metrics_variant" "$EDGE_DIR/metrics-removed.json" || {
  cat "$EDGE_DIR/metrics-removed.json.err" >&2
  fail "/metrics sabotage: caddy adapt of the scratch copy failed"
}
awk -F'\t' -v json="$EDGE_DIR/metrics-removed.json" \
  'BEGIN { OFS = "\t" } $1 == "infra/rust/Caddyfile" { $2 = json } { print }' \
  "$EDGE_MANIFEST" >"$EDGE_DIR/metrics-removed.tsv"
set +e
metrics_out="$(python3 "$EDGE_DIR/metrics_deny.py" "$EDGE_DIR/metrics-removed.tsv" 2>&1)"
metrics_ec=$?
set -e
[ "$metrics_ec" -ne 0 ] || fail "/metrics sabotage still PASSED — the check is not load-bearing"
printf '%s\n' "$metrics_out" | grep -F "RED" | grep -Fq "no /metrics* route" || {
  printf '%s\n' "$metrics_out" >&2
  fail "/metrics sabotage went RED without naming the missing route"
}
pass "/metrics sabotage (scratch copy without the block) → RED; committed edges untouched"

# ---------------------------------------------------------------------------
# ⑨ what an edge writes to its own log (ADR-0243 D5, #4253).
#
# No edge keeps an access log. Caddy still writes a line of its own when an upstream is down or cuts
# an answer short, and that line carries the request. An address can hold what only its sender should
# hold (an invite in the query, a capability in the path), so every edge logs the first path segment
# and nothing after it, and no header. A request line may have the whole address in it (GET http://…, as a
# proxy is asked): the same is true of that.
# Static: the rendered logger of every tracked edge is this one filter, and no server has an access log.
# Live: each edge runs with its upstreams down and is asked for marked addresses; its log must hold
# the 502 (or the check proves nothing) and no mark. A scratch copy without the filter goes RED in both.
# ---------------------------------------------------------------------------
cat >"$EDGE_DIR/edge_log.py" <<'PY'
"""Verdict over rendered `caddy adapt` JSON; argv[1] = TSV of <label>\t<json>."""
import json
import sys

WANT = {
    "format": "filter",
    "wrap": {"format": "json"},
    "fields": {
        "request>uri": {"filter": "regexp", "regexp": "^(?:[A-Za-z][A-Za-z0-9+.-]*://[^/?]*)?(/[^/?]*)?.*$", "value": "$1/-"},
        "request>headers": {"filter": "delete"},
    },
}
problems = []
for raw in open(sys.argv[1], encoding="utf-8"):
    label, path = raw.rstrip("\n").split("\t", 1)
    doc = json.load(open(path, encoding="utf-8"))
    logs = (doc.get("logging") or {}).get("logs") or {}
    if set(logs) != {"default"} or logs["default"] != {"encoder": WANT}:
        problems.append("%s: the edge's own log is not the one address filter" % label)
    for name, server in doc["apps"]["http"]["servers"].items():
        if "logs" in server:
            problems.append("%s: server %s keeps an access log" % (label, name))
    if not problems:
        print("[edge-log] %s: first path segment only, no header, no access log" % label)
for problem in problems:
    print("[edge-log] RED %s" % problem)
if problems:
    raise SystemExit(1)
PY

python3 "$EDGE_DIR/edge_log.py" "$EDGE_MANIFEST" || fail "edge log RED on the committed edges (see [edge-log] lines)"
pass "every tracked edge Caddyfile (${edge_count}) logs a request by its first path segment, without headers, and keeps no access log"

LOG_EDGE="oort-edge-log-$$"
cleanup_log_edge() { docker rm -f -v "$LOG_EDGE" >/dev/null 2>&1 || true; }
trap 'cleanup_log_edge; rm_tmp_root' EXIT INT TERM
edge_log_marks() {
  # usage: edge_log_marks <Caddyfile> <label> <base url inside the container> <out>
  # → "<502 lines> <marked lines>". Upstream names do not resolve here, so every api request is a 502.
  # The last one goes to the edge as to a proxy: its request line has the whole address.
  local src="$1" label="$2" base="$3" out="$4" path up=0
  cleanup_log_edge
  docker create --name "$LOG_EDGE" --label "com.momo.gate-run=${LOCAL_GATE_RUN_ID:-manual-$$}" \
    -e "OORT_SITE_ADDRESS=http://127.0.0.1" -e "OORT_CSP_CONNECT_SRC=${FIXTURE_CSP}" -e PORT=80 \
    -e MOMO_WEB_PORT=8443 -e MOMO_RUST_API_PORT=18080 -e CENT_HOST_PORT=18000 \
    "$CADDY_IMAGE" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
  # Railway names its scheme itself, so its site address there would read http://http://….
  sed 's#^http://{\$OORT_SITE_ADDRESS} {#{$OORT_SITE_ADDRESS} {#' "$src" >"$EDGE_DIR/log-edge.Caddyfile"
  docker cp "$EDGE_DIR/log-edge.Caddyfile" "${LOG_EDGE}:/etc/caddy/Caddyfile" >/dev/null
  docker start "$LOG_EDGE" >/dev/null
  for _ in $(seq 1 30); do
    case "$(docker exec "$LOG_EDGE" wget -q -O /dev/null --no-check-certificate "${base}/metrics" 2>&1 || true)" in *" 403 "*) up=1; break ;; esac
    sleep 1
  done
  [ "$up" = 1 ] || { docker logs "$LOG_EDGE" >&2; fail "edge log probe: ${label} did not start"; }
  for path in /hooks/MARK-path "/v1/self-media/x/MARK-path?code=MARK-query" /__momo_stub/drive/uploads/MARK-path; do
    docker exec "$LOG_EDGE" wget -q -O /dev/null --no-check-certificate --header "X-Probe: MARK-header" "${base}${path}" >/dev/null 2>&1 || true
  done
  docker exec -e "http_proxy=${base}" "$LOG_EDGE" wget -q -O /dev/null --no-check-certificate "http://127.0.0.1/hooks/MARK-path?code=MARK-query" >/dev/null 2>&1 || true
  docker logs "$LOG_EDGE" >"$out" 2>&1
  cleanup_log_edge
  printf '%s %s' "$(grep -c '"status":502' "$out" || true)" "$(grep -c 'MARK-' "$out" || true)"
}
while IFS="$(printf '\t')" read -r edge_file _json; do
  case "$edge_file" in
    *Caddyfile.host-network) log_base="https://127.0.0.1:8443" ;; # an address without a scheme: Caddy serves it over TLS
    *) log_base="http://127.0.0.1" ;;
  esac
  got="$(edge_log_marks "$ROOT/$edge_file" "$edge_file" "$log_base" "$EDGE_DIR/live.log" </dev/null)"
  [ "$got" = "4 0" ] || { cat "$EDGE_DIR/live.log" >&2; fail "${edge_file} with its upstreams down: '${got}' (want 4 refused requests in the log and 0 marks)"; }
  printf '[test-public-edge] %s, upstreams down: 4 × 502 in the log, 0 marks\n' "$edge_file"
  # The same file without the filter: RED in the rendered config, and the marks are in its log.
  log_variant="$EDGE_DIR/log-open.Caddyfile"
  python3 - "$ROOT/$edge_file" "$log_variant" <<'PY'
import re
import sys
from pathlib import Path
src, dst = sys.argv[1:3]
text = Path(src).read_text(encoding="utf-8")
out, n = re.subn(r"\tlog default \{\n.*?\n\t\}\n", "", text, count=1, flags=re.S)
if n != 1:
    raise SystemExit("sabotage anchor: the log block is not in %s" % src)
Path(dst).write_text(out, encoding="utf-8")
PY
  edge_adapt "$log_variant" "$EDGE_DIR/log-open.json" || { cat "$EDGE_DIR/log-open.json.err" >&2; fail "edge log sabotage on ${edge_file}: caddy adapt failed"; }
  awk -F'\t' -v target="$edge_file" -v json="$EDGE_DIR/log-open.json" 'BEGIN { OFS = "\t" } $1 == target { $2 = json } { print }' \
    "$EDGE_MANIFEST" >"$EDGE_DIR/log-open.tsv"
  if log_out="$(python3 "$EDGE_DIR/edge_log.py" "$EDGE_DIR/log-open.tsv" 2>&1)"; then fail "edge log sabotage on ${edge_file} still PASSED — the check is not load-bearing"; fi
  printf '%s\n' "$log_out" | grep -F RED | grep -Fq "$edge_file" || fail "edge log sabotage went RED without naming ${edge_file}"
  got="$(edge_log_marks "$log_variant" "${edge_file} without the filter" "$log_base" "$EDGE_DIR/live-open.log" </dev/null)"
  [ "$got" = "4 4" ] || fail "${edge_file} without the filter: '${got}' (want 4 marked lines — otherwise the live check proves nothing)"
done <"$EDGE_MANIFEST"
trap rm_tmp_root EXIT INT TERM
pass "live: with the upstreams down every edge's log holds the refusals and no mark; a scratch copy without the filter holds them (RED)"

# ---------------------------------------------------------------------------
# ⑩ the page an invite link opens (ADR-0243 D4 · D5, #4253).
#
# Every edge hands /join and /join/* to the api. When the api has no page to give — a 404 (switched off,
# or an older server), a 5xx, nobody listening, a connection closed before the answer began — the edge
# answers 200 with the web app under the web app's own CSP: the app reads the same address, so the invite
# still works. A picture (/join/art/*) is the api's answer whatever it is; a web page is no picture.
# The edge says https to the api when the visitor came over https, because the card's addresses are built
# from it. And no line an edge writes while any of this happens holds what came after /join.
#
# Live, on every tracked edge, with a stand-in api inside the edge's own container that answers what the
# address asks for. One line per question; the whole table is compared, so a route that is dropped or a
# fallback that answers something else is named. Each property has a scratch-copy RED below.
# ---------------------------------------------------------------------------
cat >"$EDGE_DIR/join-api.sh" <<'SH'
#!/bin/sh
# One connection of the stand-in api (busybox nc -e). The address says how to answer (as=…).
read -r _method uri _version
proto=none
while IFS= read -r line; do
  line="$(printf '%s' "$line" | tr -d '\r')"
  [ -n "$line" ] || break
  case "$line" in [Xx]-[Ff]orwarded-[Pp]roto:*) proto="$(printf '%s' "$line" | cut -d: -f2 | tr -d ' ')" ;; esac
done
answer() {
  body="the api's answer$(printf '%2000s' '')"
  printf 'HTTP/1.1 %s\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: %s\r\nCache-Control: no-store\r\nVary: *\r\n' "$1" "$(printf '%s' "$body" | wc -c)"
  printf 'Content-Security-Policy: page-policy\r\nX-Saw-Proto: %s\r\nConnection: close\r\n\r\n%s' "$proto" "$body"
}
case "$uri" in
  *as=cut*) ;;
  *as=half*) printf 'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 100000\r\nConnection: close\r\n\r\nhalf' ;;
  *as=slow*)
    printf 'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n'
    i=0
    while [ "$i" -lt 60 ]; do head -c 20000 /dev/zero | tr '\0' x || exit 0; i=$((i + 1)); sleep 0.05; done
    ;;
  *as=404*) answer '404 Not Found' ;;
  *as=500*) answer '500 Internal Server Error' ;;
  *as=503*) answer '503 Service Unavailable' ;;
  *) answer '200 OK' ;;
esac
SH
cat >"$EDGE_DIR/join-ask.sh" <<'SH'
#!/bin/sh
# Runs inside the edge's container: join-ask.sh <base url> <up|down>. One line per question.
base="$1"
get() { wget -S -O /tmp/body --no-check-certificate "$@" 2>/tmp/head || true; }
head_of() { tr -d '\r' </tmp/head | awk -v want="$1:" 'tolower($1) == want { $1 = ""; sub(/^ /, ""); said = said (said ? " + " : "") $0 } END { print said }'; }
status() { awk '/HTTP\/1/ { for (i = 1; i <= NF; i += 1) if ($i ~ /^HTTP\/1/) code = $(i + 1) } END { print code + 0 }' /tmp/head; }
get "$base/"
app_policy="$(head_of content-security-policy)"
app_tag="$(head_of etag)"
what() {
  : >/tmp/body
  get "$@"
  policy="$(head_of content-security-policy)"
  if grep -q '<title>spa</title>' /tmp/body && [ -n "$policy" ] && [ "$policy" = "$app_policy" ]; then
    printf '%s app' "$(status)"
  elif grep -q "^the api's answer" /tmp/body && [ "$policy" = page-policy ]; then
    printf '%s api' "$(status)"
  else
    printf '%s %s' "$(status)" "$([ -s /tmp/body ] && printf 'something else' || printf 'no body')"
  fi
}
join="$base/join?code=MARK-query"
if [ "$2" = up ]; then
  echo "page: $(what "$join")"
  echo "page behind https: $(what --header 'X-Forwarded-Proto: https' "$join") proto=$(head_of x-saw-proto)"
  what --header 'Accept-Encoding: gzip' "$join" >/dev/null
  echo "page packed: $(head_of content-encoding), Vary $(head_of vary | grep -q '\*' && echo 'keeps *' || echo 'lost *')"
  for as in 404 500 503 cut; do echo "api $as: $(what "$join&as=$as")"; done
  echo "another path under it, 404: $(what "$base/join/MARK-path?code=MARK-query&as=404")"
  echo "picture: $(what "$base/join/art/MARK-path")"
  for as in 404 500; do echo "picture $as: $(what "$base/join/art/MARK-path?as=$as")"; done
  # Lines of the edge's own log: an answer cut half way, the same with the whole address in the request line, and a
  # reader who hangs up after the first bytes.
  what "$join&as=half" >/dev/null
  (export http_proxy="$base"; get "http://127.0.0.1/join?code=MARK-query&as=half")
  i=0
  while [ "$i" -lt 20 ]; do
    wget -q -O - --no-check-certificate --header 'X-Probe: MARK-header' "$join&as=slow" 2>/dev/null | head -c 100 >/dev/null || true
    i=$((i + 1))
  done
else
  echo "api down: $(what --header 'X-Probe: MARK-header' "$join")"
  echo "api down, the app seen before: $(what --header "If-None-Match: $app_tag" "$join")"
  echo "api down, a piece asked for: $(what --header 'Range: bytes=0-3' "$join")"
  echo "api down, picture: $(what "$base/join/art/MARK-path")"
  echo "api down, /v1: $(what "$base/v1/MARK-path?code=MARK-query")"
fi
SH
JOIN_WANT='page: 200 api
page behind https: 200 api proto=https
page packed: gzip, Vary keeps *
api 404: 200 app
api 500: 200 app
api 503: 200 app
api cut: 200 app
another path under it, 404: 200 app
picture: 200 api
picture 404: 404 no body
picture 500: 500 no body
api down: 200 app
api down, the app seen before: 200 app
api down, a piece asked for: 200 app
api down, picture: 502 no body
api down, /v1: 502 no body
log: answers cut short are in it, 2 refusals, 0 marks'
JOIN_EDGE="oort-edge-join-$$"
cleanup_join_edge() { docker rm -f -v "$JOIN_EDGE" >/dev/null 2>&1 || true; }
trap 'cleanup_join_edge; rm_tmp_root' EXIT INT TERM
mkdir -p "$EDGE_DIR/join-web"
printf '<!doctype html><title>spa</title>\n' >"$EDGE_DIR/join-web/index.html"
join_edge() {
  # usage: join_edge <edge file it stands for> <Caddyfile> → the table above, as this edge answers it
  local base=https://127.0.0.1 api_port=8080 up=0 cut refused marked
  case "$1" in
    *.railway | *.local) base=http://127.0.0.1 ;;
    *.host-network) base=https://127.0.0.1:8443 api_port=18080 ;;
  esac
  cleanup_join_edge
  # The address of the public template is an IP here: Caddy signs for it itself and asks nobody.
  docker create --name "$JOIN_EDGE" --label "com.momo.gate-run=${LOCAL_GATE_RUN_ID:-manual-$$}" \
    --add-host api:127.0.0.1 --add-host api.railway.internal:127.0.0.1 \
    -e OORT_SITE_ADDRESS=127.0.0.1 -e "OORT_CSP_CONNECT_SRC=${FIXTURE_CSP}" -e PORT=80 \
    -e MOMO_WEB_PORT=8443 -e MOMO_RUST_API_PORT=18080 -e CENT_HOST_PORT=18000 \
    "$CADDY_IMAGE" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
  docker cp "$2" "${JOIN_EDGE}:/etc/caddy/Caddyfile" >/dev/null
  docker cp "$EDGE_DIR/join-web/." "${JOIN_EDGE}:/srv/web" >/dev/null
  docker cp "$EDGE_DIR/join-api.sh" "${JOIN_EDGE}:/join-api.sh" >/dev/null
  docker cp "$EDGE_DIR/join-ask.sh" "${JOIN_EDGE}:/join-ask.sh" >/dev/null
  docker start "$JOIN_EDGE" >/dev/null
  docker exec -d "$JOIN_EDGE" nc -lk -p "$api_port" -e sh /join-api.sh
  for _ in $(seq 1 30); do
    case "$(docker exec "$JOIN_EDGE" wget -q -O - --no-check-certificate "${base}/v1/ready" 2>&1 || true)" in "the api's answer"*) up=1; break ;; esac
    sleep 1
  done
  [ "$up" = 1 ] || { docker logs "$JOIN_EDGE" >&2; fail "invite page probe: $1 did not start"; }
  docker exec "$JOIN_EDGE" sh /join-ask.sh "$base" up
  docker exec "$JOIN_EDGE" sh -c 'kill $(pidof nc)'
  docker exec "$JOIN_EDGE" sh /join-ask.sh "$base" down
  docker logs "$JOIN_EDGE" >"$EDGE_DIR/join.log" 2>&1
  cleanup_join_edge
  cut="$(grep 'aborting with incomplete response' "$EDGE_DIR/join.log" | grep -c '"uri":"/join' || true)"
  refused="$(grep -c '"status":502' "$EDGE_DIR/join.log" || true)"
  marked="$(grep -c 'MARK-' "$EDGE_DIR/join.log" || true)"
  # At least the two half answers and a few of the twenty hang-ups, or "0 marks" would prove nothing.
  printf 'log: answers cut short are %s, %s refusals, %s marks\n' "$([ "$cut" -ge 5 ] && printf 'in it' || printf 'missing (%s)' "$cut")" "$refused" "$marked"
}
join_diff() { diff <(printf '%s\n' "$JOIN_WANT") <(printf '%s\n' "$1") | grep '^[<>]' || true; }

while IFS="$(printf '\t')" read -r edge_file _json; do
  got="$(join_edge "$edge_file" "$ROOT/$edge_file" </dev/null)"
  [ "$got" = "$JOIN_WANT" ] || { join_diff "$got" >&2; tail -5 "$EDGE_DIR/join.log" >&2; fail "${edge_file}: /join does not answer as the table says (< wanted, > got)"; }
  printf '[test-public-edge] %s: /join → the page; 404 · 5xx · cut · down → the app; pictures → the api; 0 marks in its log\n' "$edge_file"
done <"$EDGE_MANIFEST"
pass "live: every tracked edge Caddyfile (${edge_count}) opens the invite page, falls back to the web app under its own CSP, and logs nothing after /join"

cat >"$EDGE_DIR/join_sabotage.py" <<'PY'
"""Write one sabotaged copy of an edge file: argv = mode src dst."""
import re
import sys
from pathlib import Path

mode, src, dst = sys.argv[1:4]
text = Path(src).read_text(encoding="utf-8")
CUTS = {
    # The edge before this route: everything under /join is the web app's.
    "no-route": r"\t@join path /join /join/\*\n\thandle @join \{\n.*?\n\t\}\n",
    "no-fallback": r"\t\t\t@no_page status 404 5xx\n\t\t\thandle_response @no_page \{\n.*?\n\t\t\t\}\n",
    "no-error-route": r"\n(?:\t#[^\n]*\n)*\thandle_errors \{\n.*?\n\t\}\n",
    "quiet-errors": r"\t\terror @edge_error [^\n]*\n",
    "conditional-kept": r"\t\t\trequest_header -If-\*\n",
    "range-kept": r"\t\t\trequest_header -Range\n",
    "picture-app": r"\t\t\tnot path /join/art/\*\n",
    "no-picture-route": r"\thandle /join/art/\* \{\n.*?\n\t\}\n",
    "no-scheme": r"\t\t\ttrusted_proxies private_ranges\n",
    "no-railway-scheme": r"(?<=handle @join \{\n\t\treverse_proxy api\.railway\.internal:8080 \{\n)\t\t\theader_up X-Forwarded-Proto https\n",
    "app-without-policy": r"(?<=\t\t\troot \* /srv/web\n)\t\t\theader Content-Security-Policy [^\n]*\n",
    "open-log": r"\tlog default \{\n.*?\n\t\}\n",
    # The filter that knew only a path in the request line.
    "path-lines-only": (r"\^\(\?:\S+ \$1/-", "^(/[^/?]*).*$ $1/-"),
}
cut, put = CUTS[mode] if isinstance(CUTS[mode], tuple) else (CUTS[mode], "")
out, n = re.subn(cut, lambda _: put, text, flags=re.S)
if n != 1:
    raise SystemExit("sabotage anchor: %s matched %d times in %s (want 1)" % (mode, n, src))
Path(dst).write_text(out, encoding="utf-8")
PY
join_sabotage() {
  # usage: join_sabotage <mode> <edge file> <a line the broken copy must answer instead>
  local mode="$1" target="$2" want="$3" got diff_out
  python3 "$EDGE_DIR/join_sabotage.py" "$mode" "$ROOT/$target" "$EDGE_DIR/join-broken.Caddyfile" || fail "invite page sabotage ${mode}: could not build the scratch copy"
  got="$(join_edge "$target" "$EDGE_DIR/join-broken.Caddyfile" </dev/null)"
  [ "$got" != "$JOIN_WANT" ] || fail "invite page sabotage ${mode} on ${target} still PASSED — the check is not load-bearing"
  diff_out="$(join_diff "$got")"
  printf '%s\n' "$diff_out" | grep -Fq -- "> $want" || { printf '%s\n' "$diff_out" >&2; fail "invite page sabotage ${mode} went RED without '${want}'"; }
  printf '[test-public-edge] invite page sabotage %-18s → %s\n' "$mode" "$want"
}
join_sabotage no-route infra/rust/Caddyfile.local "page: 200 app"
join_sabotage no-fallback infra/rust/Caddyfile.local "api 503: 503 no body"
join_sabotage no-error-route infra/rust/Caddyfile.local "api down: 502 no body"
join_sabotage quiet-errors infra/rust/Caddyfile.local "log: answers cut short are in it, 0 refusals, 0 marks"
join_sabotage conditional-kept infra/rust/Caddyfile.local "api down, the app seen before: 200 no body"
join_sabotage range-kept infra/rust/Caddyfile.local "api down, a piece asked for: 200 something else"
join_sabotage picture-app infra/rust/Caddyfile.local "api down, picture: 200 app"
join_sabotage no-picture-route infra/rust/Caddyfile.local "picture 500: 404 no body"
join_sabotage no-scheme infra/rust/Caddyfile.local "page behind https: 200 api proto=http"
join_sabotage no-railway-scheme infra/railway/Caddyfile.railway "page behind https: 200 api proto=http"
join_sabotage app-without-policy infra/rust/Caddyfile.local "api 404: 200 something else"
join_sabotage open-log infra/rust/Caddyfile.local "log: answers cut short are in it, 2 refusals, "
join_sabotage path-lines-only infra/rust/Caddyfile.local "log: answers cut short are in it, 2 refusals, 1 marks"
trap rm_tmp_root EXIT INT TERM
pass "invite page sabotage (13 scratch copies): the route, each fallback, the policy, the pictures, the https mark and the log filter → RED; committed edges untouched"

printf '[test-public-edge] PASS complete\n'
