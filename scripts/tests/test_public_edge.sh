#!/usr/bin/env bash
# SH-2 / #1926 — public edge template: site address + CSP connect-src env,
# ACME fail-closed when unset, wildcard rejection, local deny order.
# #2609 ⑥ — local-archive upload route parity on every edge Caddyfile.
# #6793 ⑦ — the three OAuth discovery paths, exactly, on every edge Caddyfile.
# #6857 ⑧ — /metrics* is an explicit 403 on every edge Caddyfile.
# #4253 ⑨ — what an edge logs by itself names no address past its first path segment and no header.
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
if hosts != [host]:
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
# the way it routes /v1/* — never a /.well-known/* prefix, so every other
# well-known address keeps its old answer. ⑥ already holds the api path set
# equal across edges; this holds what the set says about /.well-known.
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


WANT = {
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/v1/mcp/agent-port",
    "/.well-known/oauth-authorization-server",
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
    mentioned = set()
    for table in route_lists(doc):
        for route in table:
            for match in route.get("match") or []:
                if isinstance(match, dict):
                    mentioned.update(p for p in match.get("path") or [] if p.startswith("/.well-known"))
    extra = sorted(mentioned - WANT)
    if extra:
        problems.append("%s: a well-known matcher beyond the three exact paths: %s" % (label, " ".join(extra)))
    if not problems:
        print("[oauth-wellknown] %s: exactly the three OAuth discovery paths → api" % label)
for problem in problems:
    print("[oauth-wellknown] RED %s" % problem)
if problems:
    raise SystemExit(1)
PY

python3 "$EDGE_DIR/oauth_wellknown.py" "$EDGE_MANIFEST" || \
  fail "OAuth discovery routes RED on the committed edges (see [oauth-wellknown] lines)"
pass "every tracked edge Caddyfile (${edge_count}) routes exactly the three OAuth discovery paths like /v1/* and no other /.well-known path"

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
oauth_sabotage widened "beyond the three exact paths"
oauth_sabotage removed "not routed like"
pass "OAuth sabotage (2 scratch copies): a /.well-known/* prefix and a missing path-less route → RED; committed edges untouched"

# Live, through the loopback edge: the three paths reach the api (a stub that answers 404 the way a
# server with its OAuth switches off does, and names itself), and a neighbouring well-known path
# does not (the SPA catch-all answers it). The real server's 404 itself is pinned in the Rust suite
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
  # usage: oauth_get <path> → "<body> <http code>"
  curl -sS -m 5 -w ' %{http_code}' "http://127.0.0.1:${OAUTH_PORT}$1" 2>/dev/null || true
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
for path in /.well-known/oauth-protected-resource/v1/mcp/me /.well-known/openid-configuration; do
  got="$(oauth_get "$path")"
  printf '[test-public-edge] Caddyfile.local GET %s → %s\n' "$path" "$got"
  case "$got" in
    *"<title>spa</title>"*" 200") ;;
    *) fail "Caddyfile.local GET ${path}: '${got}' (want the SPA document — only the three exact paths reach the api)" ;;
  esac
done
cleanup_oauth_edge
trap rm_tmp_root EXIT INT TERM
pass "Caddyfile.local live: the three OAuth discovery paths reach the api unchanged (its 404, not the web app); neighbouring well-known paths stay on the SPA"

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
# and nothing after it, and no header.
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
        "request>uri": {"filter": "regexp", "regexp": "^(/[^/?]*).*$", "value": "$1/-"},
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
  [ "$got" = "3 0" ] || { cat "$EDGE_DIR/live.log" >&2; fail "${edge_file} with its upstreams down: '${got}' (want 3 refused requests in the log and 0 marks)"; }
  printf '[test-public-edge] %s, upstreams down: 3 × 502 in the log, 0 marks\n' "$edge_file"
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
  [ "$got" = "3 3" ] || fail "${edge_file} without the filter: '${got}' (want 3 marked lines — otherwise the live check proves nothing)"
done <"$EDGE_MANIFEST"
trap rm_tmp_root EXIT INT TERM
pass "live: with the upstreams down every edge's log holds the refusals and no mark; a scratch copy without the filter holds them (RED)"

printf '[test-public-edge] PASS complete\n'
