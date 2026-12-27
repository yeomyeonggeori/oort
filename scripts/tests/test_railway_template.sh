#!/usr/bin/env bash
# SH-5a / #2205 — Railway template: service catalog, --railway key-set
# equality, Caddyfile.railway adapt + 403 order (RED when swapped), missing
# public domain fail-closed. Widens the public-edge contract onto
# Caddyfile.railway via MOMO_NCP_CONTRACT_ROOT fixture (gate body untouched).
#
# #2205 team instance (ship-lanes audit §A.2–A.6), each with a RED copy:
#   * catalog (scripts/tests/check_railway_catalog.py --prove-mutations): start
#     commands name momo-rust-entrypoint, pre-deploy is `/bin/sh -c`, Centrifugo
#     v6 names, api drive volume + RAILWAY_RUN_UID + privilege drop, PG18 +
#     pgvector image service with a volume, push services on tmpfs keys,
#     `${{shared.KEY}}` ⊆ generator keys, README hand-mapped table, and (#4221,
#     ADR-0205) MOMO_PUBLIC_BASE_URL on api only, GITHUB_APP_MASTER_KEY on api +
#     agent-worker only (#6853, the worker's GitHub gate), the
#     address exactly `https://${{shared.OORT_SITE_ADDRESS}}`;
#   * X-Forwarded-Proto: adapt JSON (static) and a live echo upstream behind the
#     committed Caddyfile.railway (https) vs a copy without header_up (http);
#   * local-archive upload route: a PUT to /__momo_stub/drive/uploads/… reaches
#     the api with its path unchanged; a copy without the /__momo_stub/* block
#     gets file_server's 405 (SPA handle), a copy with `uri strip_prefix` hands
#     the api the wrong path (#2606 review Lows, fixed in #2609);
#   * Centrifugo booted from the catalog's own variables: Origin upgrade 101 and
#     API-key publish 200; without the v6 names 403 / 401.
set -euo pipefail

fail() {
  printf '[test-railway-template] FAIL %s\n' "$*" >&2
  exit 1
}

pass() {
  printf '[test-railway-template] PASS %s\n' "$*"
}

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
cd "$ROOT"

RAILWAY_JSON="$ROOT/infra/railway/railway.json"
CADDYFILE_RAILWAY="$ROOT/infra/railway/Caddyfile.railway"
GENERATOR="$ROOT/scripts/self_host_env.sh"
CONTRACT="$ROOT/scripts/verify_public_edge_centrifugo_contract.sh"
LATEST="$ROOT/releases/latest.json"
CADDY_IMAGE="${MOMO_CADDY_IMAGE:-caddy:2-alpine}"
FIXTURE_HOST="app.example.test"
FIXTURE_CSP="'self' https://${FIXTURE_HOST} wss://${FIXTURE_HOST} https://www.googleapis.com"
FIXTURE_DB_URL="postgres://momo:fixturepass@pg.example.test:5432/momo?sslmode=require"
FIXTURE_IMAGE="ghcr.io/yeomyeonggeori/oort@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
MISSING_DOMAIN_SENTENCE='RAILWAY_PUBLIC_DOMAIN 이 없다. Railway 공개 도메인 없이 env를 만들 수 없다.'
MISSING_DB_SENTENCE='DATABASE_URL 이 없다. Postgres 플러그인 변수 없이 env를 만들 수 없다.'

command -v python3 >/dev/null 2>&1 || fail "python3 없음"
command -v jq >/dev/null 2>&1 || fail "jq 없음"
command -v docker >/dev/null 2>&1 || fail "docker 없음"
command -v openssl >/dev/null 2>&1 || fail "openssl 없음"
[ -f "$RAILWAY_JSON" ] || fail "infra/railway/railway.json missing"
[ -f "$CADDYFILE_RAILWAY" ] || fail "infra/railway/Caddyfile.railway missing"
CADDY_DOCKERFILE="$ROOT/infra/railway/Dockerfile.caddy"
PIN_CHECKER="$ROOT/scripts/tests/check_railway_release_pins.py"
CATALOG_CHECKER="$ROOT/scripts/tests/check_railway_catalog.py"
COMPOSE_RUST="$ROOT/infra/rust/docker-compose.rust.yml"
CENTRIFUGO_JSON="$ROOT/infra/centrifugo.json"
README_RAILWAY="$ROOT/infra/railway/README.md"
[ -f "$CADDY_DOCKERFILE" ] || fail "infra/railway/Dockerfile.caddy missing"
[ -f "$PIN_CHECKER" ] || fail "scripts/tests/check_railway_release_pins.py missing"
[ -f "$CATALOG_CHECKER" ] || fail "scripts/tests/check_railway_catalog.py missing"
[ -f "$COMPOSE_RUST" ] || fail "infra/rust/docker-compose.rust.yml missing"
[ -f "$CENTRIFUGO_JSON" ] || fail "infra/centrifugo.json missing"
[ -f "$README_RAILWAY" ] || fail "infra/railway/README.md missing"
[ -f "$GENERATOR" ] || fail "scripts/self_host_env.sh missing"
[ -f "$CONTRACT" ] || fail "scripts/verify_public_edge_centrifugo_contract.sh missing"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oort-railway-template.XXXXXX")"
# Live probes (XFP echo, Centrifugo) use these names; files reach containers by
# `docker cp` / stdin / --env-file, never a bind mount from TMP_ROOT (Colima does
# not share $TMPDIR with the VM).
PROBE_PREFIX="oort-railway-t$$"
PROBE_NET="${PROBE_PREFIX}-net"
probe_cleanup() {
  local ids
  ids="$(docker ps -aq --filter "name=^${PROBE_PREFIX}-" 2>/dev/null || true)"
  if [ -n "$ids" ]; then
    # shellcheck disable=SC2086
    docker rm -f -v $ids >/dev/null 2>&1 || true
  fi
  docker network rm "$PROBE_NET" >/dev/null 2>&1 || true
  rm -rf "$TMP_ROOT"
}
trap probe_cleanup EXIT INT TERM

canonical_keys() {
  {
    awk '
      /^cat >"\$ENV_FILE" <<EOF$/ { grab = 1; next }
      grab && /^EOF$/ { exit }
      grab && /^[A-Za-z_][A-Za-z0-9_]*=/ {
        key = $0
        sub(/=.*/, "", key)
        print key
      }
    ' "$GENERATOR"
    awk '
      /^oort_public_edge_env_keys\(\) \{/,/^}/ {
        while (match($0, /'\''OORT_[A-Z0-9_]+'\''/)) {
          token = substr($0, RSTART + 1, RLENGTH - 2)
          print token
          $0 = substr($0, RSTART + RLENGTH)
        }
      }
    ' "$GENERATOR"
  } | LC_ALL=C sort -u
}

output_keys() {
  awk -F= '/^[A-Za-z_][A-Za-z0-9_]*=/ { print $1 }' "$1" | LC_ALL=C sort -u
}

# T2 stdout = canonical 47 + stamp outside the heredoc (#2193, #2066).
expected_keys() {
  {
    canonical_keys
    printf 'MOMO_SELF_HOST_PLATFORM\n'
  } | LC_ALL=C sort -u
}

assert_stamp_in_table() {
  local json="$1" readme="$2"
  grep -Fq 'MOMO_SELF_HOST_PLATFORM=railway' "$json" || return 1
  grep -Fq 'MOMO_SELF_HOST_PLATFORM=railway' "$readme" || return 1
  return 0
}

run_railway() {
  local out="$1"
  shift
  set +e
  "$@" >"$out" 2>"${out}.err"
  local ec=$?
  set -e
  printf '%s' "$ec"
}

# ---------------------------------------------------------------------------
# ① railway.json catalog — runs after ② below, because its `${{shared.KEY}}`
# rule needs the generator's own key set. The old `startCommand == role`
# assertion encoded the exit-127 defect (#2205 §A.4-1) and is gone; the
# #2066 webhook-sender key rule moved into the checker (sender-key-dropped).
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# ①b release pins: appImage, each app service image, Caddy ARG, web stage,
# and the COPY that ships /srv/web. Compares those sources — not a file-wide
# digest grep, and not an unused FROM ${OORT_IMAGE}. Scratch copies mutate one
# source at a time; committed files stay clean.
# ---------------------------------------------------------------------------
python3 "$PIN_CHECKER" "$RAILWAY_JSON" "$CADDY_DOCKERFILE" "$LATEST" \
  --prove-mutations \
  >"$TMP_ROOT/pins.out" 2>"$TMP_ROOT/pins.err" || {
  cat "$TMP_ROOT/pins.out" >&2
  cat "$TMP_ROOT/pins.err" >&2
  fail "Railway app/Caddy pins drifted from latest.json or mutation proof failed"
}
grep -Fq 'want_image' "$TMP_ROOT/pins.out" || fail "pin checker missing want_image"
grep -Fq 'mutation appImage RED' "$TMP_ROOT/pins.out" || fail "pin checker missing appImage mutation proof"
grep -Fq 'mutation api RED' "$TMP_ROOT/pins.out" || fail "pin checker missing api mutation proof"
grep -Fq 'mutation relay RED' "$TMP_ROOT/pins.out" || fail "pin checker missing relay mutation proof"
grep -Fq 'mutation webhook-sender RED' "$TMP_ROOT/pins.out" || fail "pin checker missing webhook-sender mutation proof"
grep -Fq 'mutation agent-worker RED' "$TMP_ROOT/pins.out" || fail "pin checker missing agent-worker mutation proof"
grep -Fq 'mutation notifier RED' "$TMP_ROOT/pins.out" || fail "pin checker missing notifier mutation proof"
grep -Fq 'mutation push-relay RED' "$TMP_ROOT/pins.out" || fail "pin checker missing push-relay mutation proof"
grep -Fq 'mutation caddy RED' "$TMP_ROOT/pins.out" || fail "pin checker missing Caddy ARG mutation proof"
grep -Fq 'mutation missing-api RED' "$TMP_ROOT/pins.out" || fail "pin checker missing missing-api proof"
grep -Fq 'mutation missing-caddy-arg RED' "$TMP_ROOT/pins.out" || fail "pin checker missing missing-caddy-arg proof"
grep -Fq 'mutation caddy-stale-web-stage RED' "$TMP_ROOT/pins.out" || fail "pin checker missing stale web-stage mutation proof"
grep -Fq 'mutation caddy-copy-from-stale RED' "$TMP_ROOT/pins.out" || fail "pin checker missing COPY --from stale mutation proof"
grep -Fq 'committed tree still pinned' "$TMP_ROOT/pins.out" || fail "pin checker missing restore proof"
pass "appImage + six oort-image service pins (incl. notifier, push-relay) + Caddy web source match latest.json; independent mutations RED"

# ---------------------------------------------------------------------------
# ② generator --railway key set == canonical; sabotage one key → RED
# ---------------------------------------------------------------------------
happy_env="$TMP_ROOT/railway.env"
happy_ec="$(
  run_railway "$happy_env" env \
    RAILWAY_PUBLIC_DOMAIN="$FIXTURE_HOST" \
    DATABASE_URL="$FIXTURE_DB_URL" \
    MOMO_RUST_IMAGE="$FIXTURE_IMAGE" \
    "$GENERATOR" --railway
)"
[ "$happy_ec" = "0" ] || {
  cat "$happy_env.err" >&2
  fail "--railway fixture env failed exit=$happy_ec"
}
grep -Fq "https://${FIXTURE_HOST}" "$happy_env" || fail "--railway output missing https://${FIXTURE_HOST}"
grep -Fxq "OORT_SITE_ADDRESS=${FIXTURE_HOST}" "$happy_env" || fail "OORT_SITE_ADDRESS not derived from RAILWAY_PUBLIC_DOMAIN"
grep -Fxq "MOMO_CENTRIFUGO_WS_URL=same-origin" "$happy_env" || fail "MOMO_CENTRIFUGO_WS_URL is not same-origin"

canon="$TMP_ROOT/canonical.keys"
got="$TMP_ROOT/railway.keys"
expected_keys >"$canon"
output_keys "$happy_env" >"$got"
if ! diff -u "$canon" "$got" >"$TMP_ROOT/keys.diff"; then
  cat "$TMP_ROOT/keys.diff" >&2
  fail "key-set diff not empty"
fi
key_count="$(wc -l <"$canon" | tr -d ' ')"
[ "$key_count" = "48" ] || fail "key-set count expected 48 got $key_count"
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=railway' "$happy_env" || \
  fail "T2 stdout missing MOMO_SELF_HOST_PLATFORM=railway stamp"
if grep -q '^PROVIDER_LINK_MASTER_KEY=' "$happy_env"; then
  fail "Railway generator exposed the service-only model master"
fi
pass "key-set equality (diff empty) count=$key_count"

# #2438 — --railway --claim swaps password ↔ claim; count stays 48 (#2066: +2, #3947: +1, #6552: +1, #6665: +1).
claim_env="$TMP_ROOT/railway-claim.env"
claim_ec="$(
  run_railway "$claim_env" env \
    RAILWAY_PUBLIC_DOMAIN="$FIXTURE_HOST" \
    DATABASE_URL="$FIXTURE_DB_URL" \
    MOMO_RUST_IMAGE="$FIXTURE_IMAGE" \
    "$GENERATOR" --railway --claim
)"
[ "$claim_ec" = "0" ] || {
  cat "$claim_env.err" >&2
  fail "--railway --claim fixture env failed exit=$claim_ec"
}
grep -Fxq 'MOMO_BOOTSTRAP_CLAIM=1' "$claim_env" || fail "--railway --claim missing MOMO_BOOTSTRAP_CLAIM=1"
if grep -q '^MOMO_INITIAL_OWNER_PASSWORD=' "$claim_env"; then
  fail "--railway --claim wrote MOMO_INITIAL_OWNER_PASSWORD"
fi
{
  canonical_keys | awk '
    $0 == "MOMO_INITIAL_OWNER_PASSWORD" { print "MOMO_BOOTSTRAP_CLAIM"; next }
    { print }
  '
  printf 'MOMO_SELF_HOST_PLATFORM\n'
} | LC_ALL=C sort -u >"$TMP_ROOT/claim.expected.keys"
output_keys "$claim_env" >"$TMP_ROOT/claim.got.keys"
if ! diff -u "$TMP_ROOT/claim.expected.keys" "$TMP_ROOT/claim.got.keys" \
  >"$TMP_ROOT/claim.keys.diff"; then
  cat "$TMP_ROOT/claim.keys.diff" >&2
  fail "--railway --claim key-set diff not empty"
fi
claim_count="$(wc -l <"$TMP_ROOT/claim.got.keys" | tr -d ' ')"
[ "$claim_count" = "48" ] || fail "--railway --claim key-set count expected 48 got $claim_count"
pass "key-set --claim equality (diff empty) count=$claim_count (password variant $key_count; 1:1 swap)"

# ---------------------------------------------------------------------------
# ① railway.json catalog (#2205). The team instance is rendered with --claim,
# so `${{shared.KEY}}` must name a key that render writes. Each rule has a
# scratch mutation that must turn RED naming it.
# ---------------------------------------------------------------------------
output_keys "$claim_env" >"$TMP_ROOT/claim.keys"
python3 "$CATALOG_CHECKER" "$RAILWAY_JSON" "$COMPOSE_RUST" "$CENTRIFUGO_JSON" \
  "$TMP_ROOT/claim.keys" "$README_RAILWAY" --prove-mutations \
  >"$TMP_ROOT/catalog.out" 2>"$TMP_ROOT/catalog.err" || {
  cat "$TMP_ROOT/catalog.out" >&2
  cat "$TMP_ROOT/catalog.err" >&2
  fail "railway.json catalog check or its mutation proof failed"
}
for mutation in start-bare-api start-bare-relay start-no-exec predeploy-raw \
  predeploy-no-privdrop centrifugo-origins-dropped centrifugo-compose-name \
  centrifugo-namespaces-drift centrifugo-online-leaks centrifugo-endpoint-drift \
  centrifugo-connection-meta-off centrifugo-subscription-token-off \
  api-volume-missing api-run-uid-missing api-keeps-superuser \
  api-keeps-postgres-password api-no-setpriv api-exec-not-last api-chown-in-echo \
  api-chown-not-recursive api-no-root-guard api-dsn-superuser postgres-plugin \
  postgres-image-drift postgres-volume-missing worker-url-drift push-sandbox \
  push-key-on-disk push-umask-after-write push-no-shm-guard push-guard-no-tmpfs \
  notifier-no-unset sealed-shared sender-key-dropped unknown-shared-ref api-public \
  push-set-x push-key-path-escape push-unset-conditional notifier-umask-skipped \
  api-chown-skipped push-key-reassigned predeploy-run-redefined relay-as-root \
  relay-superuser-dsn sender-cent-api-key hermes-no-gate hermes-gate-nonfatal \
  hermes-public hermes-public-string hermes-extra-key hermes-gate-sha-stale \
  hermes-no-sha-check hermes-guard-sha-stale hermes-config-hash-dropped hermes-config-hash-foreign hermes-config-hash-pre55 hermes-config-hash-old-team-default hermes-config-substring \
  hermes-config-check-dropped hermes-no-guard-install hermes-image-floating hermes-oort-secret hermes-cors-open \
  hermes-key-literal api-hermes-wildcard-host api-hermes-attest-dropped \
  worker-hermes-attest-dropped api-connector-apps-only worker-connector-apps-only api-connectors-locked-only \
  worker-connectors-locked-only worker-connectors-locked-zero connector-apps-differ api-connector-apps-dropped \
  worker-connector-apps-dropped both-connector-apps-set compose-api-connector-apps-dropped \
  compose-worker-connector-apps-dropped compose-worker-tools-locked-dropped compose-api-connector-apps-differs \
  compose-worker-connector-apps-differs compose-worker-connectors-locked-differs compose-worker-tools-locked-fixed \
  api-relay-key-chat-key api-relay-url-wrong worker-relay-key hermes-relay-key-chat-key hermes-relay-stale-sha \
  hermes-relay-key-not-unset hermes-relay-part-not-unset hermes-gate-part-not-joined hermes-gate-parts-too-few hermes-relay-unconditional \
  api-github-key-dropped worker-github-key-dropped relay-github-key hermes-github-key worker-github-key-renamed \
  extra-service-github-key api-public-base-dropped api-public-base-http \
  api-public-base-wrong-host worker-public-base \
  worker-self-media-dropped hermes-self-media-wrong-host relay-self-media-origin \
  worker-api-internal-dropped worker-api-internal-wrong-port worker-api-internal-public-edge \
  relay-api-internal-origin readme-row-missing-api-internal \
  api-instance-id-dropped worker-instance-id-dropped worker-instance-id-drifted hermes-instance-id \
  compose-api-instance-id-dropped compose-worker-instance-id-dropped compose-worker-instance-id-differs \
  api-model-master worker-model-master-shared compose-api-model-master compose-api-model-file \
  worker-public-seal-door api-seal-origin-dropped api-seal-origin-public-edge \
  api-seal-auth-key-dropped worker-seal-auth-key-dropped api-seal-auth-key-reuses-master hermes-seal-auth-key \
  compose-api-seal-auth-key-dropped compose-worker-seal-auth-key-dropped compose-worker-seal-auth-key-differs \
  compose-worker-public-ports readme-row-missing-seal-origin \
  readme-row-missing centrifugo-json-new-key \
  centrifugo-json-compression centrifugo-json-allowed-delta-types centrifugo-json-delta-publish \
  compose-centrifugo-compression compose-centrifugo-allowed-delta-types compose-centrifugo-delta-publish \
  railway-centrifugo-compression railway-centrifugo-allowed-delta-types railway-centrifugo-delta-publish; do
  grep -Fq "mutation ${mutation} RED" "$TMP_ROOT/catalog.out" || \
    fail "catalog checker missing mutation proof: ${mutation}"
done
grep -Fq 'committed catalog still passes' "$TMP_ROOT/catalog.out" || \
  fail "catalog checker missing restore proof"
pass "catalog: start commands = canonical command lists (operators, order, values), pre-deploy sh -c + root→momo drop, Centrifugo v6 names + infra/centrifugo.json parity and settings set, api volume/UID/chown -R/setpriv/env -u, PG18+pgvector image+volume, push tmpfs guard/umask order/unset, variables ⊆ compose twin, shared refs ⊆ --claim keys, README hand-mapped table, hermes private + digest + gate-first/sha-pinned + no oort secret, GitHub App key + public address on api only (#4221), the self-media origin on agent-worker and hermes only (#4820 C2a), the api's private address on agent-worker only and exactly api's own privateHostname:port (#4934), api and agent-worker carry the SAME THREE OORT_COHOSTED_AGENT_* declarations, MOMO_INSTANCE_ID, and private model-vault seal door wiring (0 public ports, #6665) in the catalog and compose, in both directions (ADR-0201 증보 v4 G4, K-S2 flipped, #5369, #6552, #6665); 156 mutations RED"

# ①b #4072 — the Hermes default config and the tool-lock gate's own rules. The
# catalog above pins the start command to these files' sha256, so a gate that
# is wrong here is wrong in both shapes. Stdlib only (no PyYAML skip).
(cd "$ROOT" && python3 -m unittest infra/hermes/test_default_config.py infra/hermes/test_lockgate_connectors.py infra/hermes/test_image_guard.py infra/hermes/test_lockgate_image_guard.py infra/hermes/test_lockgate_env.py infra/hermes/test_login_relay.py infra/hermes/test_render_model_config.py) \
  >"$TMP_ROOT/hermes-unit.out" 2>&1 || {
  cat "$TMP_ROOT/hermes-unit.out" >&2
  fail "infra/hermes offline tests failed"
}
pass "hermes: default config (24 toolsets off, memory and session_search among them, no model, no connector), gate rules + volume .env, image guard plugin (accept/refuse table, zero network or file access) + its pinned files, config, SSRF switches and canary, the volume's .env read like Hermes' loader (one input table for the fallback parser and python-dotenv, the file may hold only the allowed names and Hermes' own seeded lines (every other name refused by name whatever its value, the exact-name list held to a copy the oracle keeps, a .op.env refused, boot and report calling one function, #4950), the byte order marks in front read exactly as the loader strips them, the file followed through the loads Hermes makes of it (a name applied at a later load, or from a file its clean-up leaves alone, is refused), HERMES_HOME = the folder read and written out (no tilde, no HOME), the report judging the file too; #4886; the comparison against the real loader is tested offline), the config catalog (the default config, the default config with the team model fragment and a connector-mode config per model fragment, rebuilt from the repo's own pieces and held to the gate's table and to the start command's hash list, #4935), login relay sidecar (fixed argv, URL allow-list, paste rebuild, key/env separation, process-group kill; fake CLI), offline"

# ①c #4820 review — the REAL pinned Hermes image (the digest compose and railway.json share): the real lockgate.py, the oort
# image guard plugin and Hermes' own dispatch path with NO network, the start-command text of compose and railway.json up to
# the point where they would exec Hermes, and a live gateway boot whose `report` must stay clean. ~40 s, docker only.
HERMES_GUARD_PROOF="$TMP_ROOT/hermes-image-guard"
bash "$ROOT/scripts/tests/test_hermes_image_guard_docker.sh" "$HERMES_GUARD_PROOF" >"$TMP_ROOT/hermes-image-guard.out" 2>&1 || {
  cat "$TMP_ROOT/hermes-image-guard.out" >&2
  fail "in-image proof of the oort image guard failed (scripts/tests/test_hermes_image_guard_docker.sh)"
}
pass "hermes image guard in the pinned image, no network: gate passes with the plugin loaded by Hermes itself and a canary (10+1 refused before the tool, 4 accepted; with OORT_SELF_MEDIA_ORIGIN set 10+28 refused and 4+1 accepted, #4820 C2a); missing/edited/widened/prefix-only plugin, plugins.enabled, SAFE_MODE, proxy, private-url switches, a BOM .env (one mark, and two marks with a rewrite; two marks with nothing to rewrite are not), a malformed origin and the origin in the volume .env are refused; the gate matches Hermes' real loader on the named table and 4000 random .env inputs, over every load of the file and each file as it stands (env-loader-oracle, #4886); HERMES_MEDIA_DELIVERY_STRICT (#4820 C2b 3부) absent, `true` or in the volume .env is refused, and Hermes' own delivery policy keeps an old file outside its cache dirs from being delivered only when it is strict; compose and railway start commands reach exec with the flag as the shipped templates carry it, are refused by the gate without it, an edited or missing guard variable stops them before the gate; a live gateway boots with a clean report"

# ---------------------------------------------------------------------------
# ②b #2066 R2 — T2 has no env file, so the `--ensure-managed-keys` backfill
# never runs here (`oort_upgrade_t2` prints digest instructions and returns).
# The only D2(a) path a platform install has is this render: when the operator
# hands us the JWT secret already in use and no webhook keys, the two new keys
# must be an explicit **copy** of it. Fresh randoms would invalidate every
# issued native ingress secret, event subscription and doorbell secret at once.
# ---------------------------------------------------------------------------
FIXTURE_JWT="jwt-in-use-$(openssl rand -hex 8)"
transition_env="$TMP_ROOT/railway-transition.env"
transition_ec="$(
  run_railway "$transition_env" env \
    RAILWAY_PUBLIC_DOMAIN="$FIXTURE_HOST" \
    DATABASE_URL="$FIXTURE_DB_URL" \
    MOMO_RUST_IMAGE="$FIXTURE_IMAGE" \
    JWT_HMAC="$FIXTURE_JWT" \
    "$GENERATOR" --railway
)"
[ "$transition_ec" = "0" ] || {
  cat "$transition_env.err" >&2
  fail "--railway with an in-use JWT_HMAC failed exit=$transition_ec"
}
grep -Fxq "JWT_HMAC=${FIXTURE_JWT}" "$transition_env" || \
  fail "--railway did not reuse the surrounding JWT_HMAC"
grep -Fxq "WEBHOOK_INGRESS_MASTER_KEY=${FIXTURE_JWT}" "$transition_env" || \
  fail "T2 D2(a): WEBHOOK_INGRESS_MASTER_KEY is not the transition copy of JWT_HMAC — every issued native secret would die: $(grep '^WEBHOOK_INGRESS_MASTER_KEY=' "$transition_env" | sed 's/=.*/=<redacted>/')"
grep -Fxq "OUTBOUND_WEBHOOK_MASTER_KEY=${FIXTURE_JWT}" "$transition_env" || \
  fail "T2 D2(a): OUTBOUND_WEBHOOK_MASTER_KEY is not the transition copy of JWT_HMAC"
grep -Fq '이행 복사' "$transition_env.err" || {
  cat "$transition_env.err" >&2
  fail "the transition copy must be announced on stderr"
}
if grep -Fq "$FIXTURE_JWT" "$transition_env.err"; then
  fail "the transition notice leaked the key value"
fi
pass "T2 D2(a): JWT_HMAC in env + no webhook keys → both keys are its copy, announced without the value"

# Already-set keys win: a platform operator who rotated must not be reset by a
# re-render (add-only, the same rule the file backfill keeps).
PRESET_IN="rotated-in-$(openssl rand -hex 8)"
PRESET_OUT="rotated-out-$(openssl rand -hex 8)"
preset_env="$TMP_ROOT/railway-preset.env"
preset_ec="$(
  run_railway "$preset_env" env \
    RAILWAY_PUBLIC_DOMAIN="$FIXTURE_HOST" \
    DATABASE_URL="$FIXTURE_DB_URL" \
    MOMO_RUST_IMAGE="$FIXTURE_IMAGE" \
    JWT_HMAC="$FIXTURE_JWT" \
    WEBHOOK_INGRESS_MASTER_KEY="$PRESET_IN" \
    OUTBOUND_WEBHOOK_MASTER_KEY="$PRESET_OUT" \
    "$GENERATOR" --railway
)"
[ "$preset_ec" = "0" ] || {
  cat "$preset_env.err" >&2
  fail "--railway with preset webhook keys failed exit=$preset_ec"
}
grep -Fxq "WEBHOOK_INGRESS_MASTER_KEY=${PRESET_IN}" "$preset_env" || \
  fail "a rotated WEBHOOK_INGRESS_MASTER_KEY must survive a re-render"
grep -Fxq "OUTBOUND_WEBHOOK_MASTER_KEY=${PRESET_OUT}" "$preset_env" || \
  fail "a rotated OUTBOUND_WEBHOOK_MASTER_KEY must survive a re-render"
if grep -Fq '이행 복사' "$preset_env.err"; then
  fail "preset keys are not a transition copy; the notice must not fire"
fi
pass "T2: preset webhook keys survive a re-render and raise no transition notice"

sabotaged="$TMP_ROOT/sabotaged.env"
grep -v '^JWT_HMAC=' "$happy_env" >"$sabotaged" || true
output_keys "$sabotaged" >"$TMP_ROOT/sabotaged.keys"
if diff -q "$canon" "$TMP_ROOT/sabotaged.keys" >/dev/null; then
  fail "sabotage (drop JWT_HMAC) still compared equal — comparison is not load-bearing"
fi
pass "sabotage drop JWT_HMAC → key-set RED"

README_RAILWAY="$ROOT/infra/railway/README.md"
assert_stamp_in_table "$RAILWAY_JSON" "$README_RAILWAY" || \
  fail "MOMO_SELF_HOST_PLATFORM=railway missing from railway.json or README variable table"
pass "stamp listed in railway.json notes.platformStamp and README variable table"

python3 - "$RAILWAY_JSON" "$TMP_ROOT/railway.nostamp.json" <<'PY'
from pathlib import Path
import sys
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
text = src.read_text()
needle = "MOMO_SELF_HOST_PLATFORM=railway"
if needle not in text:
    raise SystemExit("railway.json missing stamp line to sabotage")
dst.write_text(text.replace(needle, "MOMO_SELF_HOST_TIER=t2", 1))
PY
if assert_stamp_in_table "$TMP_ROOT/railway.nostamp.json" "$README_RAILWAY"; then
  fail "sabotage (remove stamp from railway.json table) still asserted present"
fi
pass "sabotage remove MOMO_SELF_HOST_PLATFORM from railway.json table → RED"

# ---------------------------------------------------------------------------
# ④ missing public domain / DATABASE_URL → explicit fail sentences
# ---------------------------------------------------------------------------
miss_domain_ec="$(
  run_railway "$TMP_ROOT/missing-domain.out" env -u RAILWAY_PUBLIC_DOMAIN \
    DATABASE_URL="$FIXTURE_DB_URL" \
    MOMO_RUST_IMAGE="$FIXTURE_IMAGE" \
    "$GENERATOR" --railway
)"
[ "$miss_domain_ec" != "0" ] || fail "--railway without RAILWAY_PUBLIC_DOMAIN unexpectedly succeeded"
grep -Fq "$MISSING_DOMAIN_SENTENCE" "$TMP_ROOT/missing-domain.out.err" || {
  cat "$TMP_ROOT/missing-domain.out.err" >&2
  fail "missing-domain stderr did not contain the explicit failure sentence"
}
pass "missing RAILWAY_PUBLIC_DOMAIN fails with the explicit sentence"

miss_db_ec="$(
  run_railway "$TMP_ROOT/missing-db.out" env -u DATABASE_URL \
    RAILWAY_PUBLIC_DOMAIN="$FIXTURE_HOST" \
    MOMO_RUST_IMAGE="$FIXTURE_IMAGE" \
    "$GENERATOR" --railway
)"
[ "$miss_db_ec" != "0" ] || fail "--railway without DATABASE_URL unexpectedly succeeded"
grep -Fq "$MISSING_DB_SENTENCE" "$TMP_ROOT/missing-db.out.err" || {
  cat "$TMP_ROOT/missing-db.out.err" >&2
  fail "missing-db stderr did not contain the explicit failure sentence"
}
pass "missing DATABASE_URL fails with the explicit sentence (compose :? equivalent)"

# ---------------------------------------------------------------------------
# ③ Caddyfile.railway: caddy adapt + 403 order; broken order RED
# ---------------------------------------------------------------------------
grep -Fq 'auto_https off' "$CADDYFILE_RAILWAY" && grep -Eq '^:8080[[:space:]]+\{' "$CADDYFILE_RAILWAY" && \
  fail "Caddyfile.railway uses forbidden auto_https off + :8080 site form"
grep -Fq 'http://{$OORT_SITE_ADDRESS}' "$CADDYFILE_RAILWAY" || \
  fail "Caddyfile.railway missing http://{\$OORT_SITE_ADDRESS} site"

ADAPT_JSON="$TMP_ROOT/adapt.json"
ADAPT_ERR="$TMP_ROOT/adapt.err"
set +e
docker run --rm \
  -e "OORT_SITE_ADDRESS=${FIXTURE_HOST}" \
  -e "OORT_CSP_CONNECT_SRC=${FIXTURE_CSP}" \
  -e "PORT=8080" \
  -v "${CADDYFILE_RAILWAY}:/etc/caddy/Caddyfile:ro" \
  "$CADDY_IMAGE" \
  caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile \
  >"$ADAPT_JSON" 2>"$ADAPT_ERR"
adapt_ec=$?
set -e
[ "$adapt_ec" -eq 0 ] || {
  cat "$ADAPT_ERR" >&2
  fail "caddy adapt Caddyfile.railway failed exit=$adapt_ec"
}
pass "caddy adapt Caddyfile.railway with fixture env"

# ---------------------------------------------------------------------------
# ③b X-Forwarded-Proto and X-Forwarded-For (#2205, audit §A.4-5 + review R2).
# Railway terminates TLS, so Caddy receives plain HTTP and — with no
# trusted_proxies — forwards `http` and its own peer (the edge) as the client.
# The api then advertises ws:// and an http:// QR origin, and its per-IP rate
# limits (rate_limit::client_ip reads the first XFF value) see one client.
# Every reverse_proxy to the api must set both; Centrifugo's proxy needs neither.
# ---------------------------------------------------------------------------
XFF_FROM_EDGE='{http.request.header.X-Real-IP}'
edge_header_counts() {
  # prints "<xfp-ok> <xfp-missing> <xff-ok> <xff-missing>" over reverse_proxy
  # handlers dialing the api
  python3 - "$1" "$XFF_FROM_EDGE" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
want_xff = sys.argv[2]
counts = [0, 0, 0, 0]
def walk(node):
    if isinstance(node, dict):
        if node.get("handler") == "reverse_proxy":
            dials = [u.get("dial") for u in node.get("upstreams", [])]
            if "api.railway.internal:8080" in dials:
                header_set = ((node.get("headers") or {}).get("request") or {}).get("set") or {}
                counts[0 if header_set.get("X-Forwarded-Proto") == ["https"] else 1] += 1
                counts[2 if header_set.get("X-Forwarded-For") == [want_xff] else 3] += 1
        for value in node.values():
            walk(value)
    elif isinstance(node, list):
        for value in node:
            walk(value)
walk(doc)
print("%d %d %d %d" % tuple(counts))
PY
}

adapt_stdin() {
  # caddy adapt of an arbitrary (scratch) Caddyfile, fed on stdin.
  docker run --rm -i \
    -e "OORT_SITE_ADDRESS=${FIXTURE_HOST}" \
    -e "OORT_CSP_CONNECT_SRC=${FIXTURE_CSP}" \
    -e "PORT=8080" \
    "$CADDY_IMAGE" \
    sh -c 'cat >/tmp/Caddyfile && caddy adapt --config /tmp/Caddyfile --adapter caddyfile' \
    <"$1"
}

strip_header_line() {
  # usage: strip_header_line <line without tabs> <out>; exactly 9 must go (the four api blocks, the
  # three OAuth discovery paths, ADR-0162 증보 11 OA2 / #6793, and the invite page and its pictures, ADR-0243 D4 / #4253)
  python3 - "$CADDYFILE_RAILWAY" "$2" "$1" <<'PY'
from pathlib import Path
import sys
src, dst, line = Path(sys.argv[1]), Path(sys.argv[2]), "\t\t\t%s\n" % sys.argv[3]
text = src.read_text()
if text.count(line) != 9:
    raise SystemExit("expected 9 %r lines to strip, found %d" % (line.strip(), text.count(line)))
dst.write_text(text.replace(line, ""))
PY
}

edge_counts="$(edge_header_counts "$ADAPT_JSON")"
[ "$edge_counts" = "9 0 9 0" ] || \
  fail "Caddyfile.railway: api reverse_proxy blocks XFP ok/missing XFF ok/missing = ${edge_counts} (want 9 0 9 0)"
pass "adapt JSON: all 9 api reverse_proxy blocks set X-Forwarded-Proto https and X-Forwarded-For ${XFF_FROM_EDGE}"

XFP_STRIPPED="$TMP_ROOT/Caddyfile.no-xfp"
XFF_STRIPPED="$TMP_ROOT/Caddyfile.no-xff"
strip_header_line 'header_up X-Forwarded-Proto https' "$XFP_STRIPPED"
strip_header_line "header_up X-Forwarded-For ${XFF_FROM_EDGE}" "$XFF_STRIPPED"
for variant in no-xfp no-xff; do
  src="$XFP_STRIPPED"
  want="0 9 9 0"
  [ "$variant" = no-xff ] && { src="$XFF_STRIPPED"; want="9 0 0 9"; }
  adapt_stdin "$src" >"$TMP_ROOT/adapt-${variant}.json" 2>"$TMP_ROOT/adapt-${variant}.err" || {
    cat "$TMP_ROOT/adapt-${variant}.err" >&2
    fail "caddy adapt of the ${variant} copy failed"
  }
  got="$(edge_header_counts "$TMP_ROOT/adapt-${variant}.json")"
  [ "$got" = "$want" ] || \
    fail "sabotage (${variant}) counted ${got} (want ${want}) — the header check is not load-bearing"
done
pass "sabotage strip X-Forwarded-Proto line → adapt JSON 0/9 (RED); strip X-Forwarded-For line → 0/9 (RED)"

assert_403_order() {
  # $2 is the path the exclusive 403 guards (default: the Centrifugo subscribe callback, ADR-0002;
  # ADR-0151 증보 8 adds the agent-worker's picture write address, /v1/agent-media/*).
  local file="$1" path="${2:-/v1/centrifugo/*}"
  local deny_count deny_line api_line pattern
  pattern="^[[:space:]]*handle $(printf '%s' "$path" | sed 's/[.*]/\\&/g') \\{[[:space:]]*\$"
  deny_count="$(grep -Ec "$pattern" "$file" || true)"
  [ "$deny_count" = "1" ] || return 1
  deny_line="$(grep -En "$pattern" "$file" | cut -d: -f1)"
  api_line="$(grep -En '^[[:space:]]*handle /v1/\* \{[[:space:]]*$' "$file" | cut -d: -f1 | head -1)"
  [ -n "$deny_line" ] && [ -n "$api_line" ] || return 1
  [ "$deny_line" -lt "$api_line" ] || return 1
  # The pattern travels in the environment: `awk -v` would process its backslash escapes (`\*`, `\{`)
  # and turn the escaped metacharacters into live ones.
  PATTERN="$pattern" awk '
    $0 ~ ENVIRON["PATTERN"] {
      if (seen) exit 2
      seen = 1
      state = 1
      next
    }
    state == 1 {
      if ($0 ~ /^[[:space:]]*(#.*)?$/) next
      line = $0
      sub(/^[[:space:]]*/, "", line)
      sub(/[[:space:]]*$/, "", line)
      if (line != "respond 403") exit 3
      state = 2
      next
    }
    state == 2 {
      if ($0 ~ /^[[:space:]]*(#.*)?$/) next
      line = $0
      sub(/^[[:space:]]*/, "", line)
      sub(/[[:space:]]*$/, "", line)
      if (line != "}") exit 4
      state = 0
      closed = 1
    }
    END {
      if (!seen || !closed || state != 0) exit 5
    }
  ' "$file"
}

assert_403_order "$CADDYFILE_RAILWAY" || fail "Caddyfile.railway 403 order/shape"
pass "Caddyfile.railway /v1/centrifugo/* exclusive 403 before /v1/*"
assert_403_order "$CADDYFILE_RAILWAY" '/v1/agent-media/*' || fail "Caddyfile.railway agent-media 403 order/shape"
pass "Caddyfile.railway /v1/agent-media/* exclusive 403 before /v1/*"

# The agent-media assertion must be able to fail: the block removed, or its body turned into a proxy.
no_media="$TMP_ROOT/Caddyfile.no-agent-media"
proxy_media="$TMP_ROOT/Caddyfile.proxy-agent-media"
python3 - "$CADDYFILE_RAILWAY" "$no_media" "$proxy_media" <<'PY'
from pathlib import Path
import sys
src, gone, proxied = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
text = src.read_text()
block = "\thandle /v1/agent-media/* {\n\t\trespond 403\n\t}\n"
if text.count(block) != 1:
    raise SystemExit("could not locate the agent-media 403 block to sabotage")
gone.write_text(text.replace(block, "", 1))
proxied.write_text(text.replace(
    block,
    "\thandle /v1/agent-media/* {\n\t\treverse_proxy api.railway.internal:8080\n\t}\n",
    1,
))
PY
if assert_403_order "$no_media" '/v1/agent-media/*'; then
  fail "agent-media block removed still asserted PASS — the check is not load-bearing"
fi
if assert_403_order "$proxy_media" '/v1/agent-media/*'; then
  fail "agent-media block proxied still asserted PASS — the body check is not load-bearing"
fi
pass "sabotage agent-media 403 removed / turned into a proxy → assertion RED"

broken="$TMP_ROOT/Caddyfile.broken"
python3 - "$CADDYFILE_RAILWAY" "$broken" <<'PY'
from pathlib import Path
import sys
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
text = src.read_text()
old = """\thandle /v1/centrifugo/* {
\t\trespond 403
\t}
\thandle /v1/* {
"""
new = """\thandle /v1/* {
\t\treverse_proxy api.railway.internal:8080
\t}
\thandle /v1/centrifugo/* {
\t\trespond 403
\t}
\thandle /v1/* {
"""
if old not in text:
    raise SystemExit("could not locate 403 block to sabotage")
dst.write_text(text.replace(old, new, 1))
PY
if assert_403_order "$broken"; then
  fail "swapped 403 order still asserted PASS — order check is not load-bearing"
fi
pass "sabotage 403 after /v1/* → order assertion RED"

# ---------------------------------------------------------------------------
# Contract fixture: Caddyfile.railway as infra/rust/Caddyfile (gate unmodified)
# ---------------------------------------------------------------------------
setup_contract_tree() {
  local dest="$1" caddy_src="$2"
  mkdir -p "$dest/infra/rust" "$dest/scripts" "$dest/docs"
  cp "$caddy_src" "$dest/infra/rust/Caddyfile"
  cp "$ROOT/infra/rust/docker-compose.rust.yml" "$dest/infra/rust/docker-compose.rust.yml"
  cp "$ROOT/docs/SELF_HOST.md" "$dest/docs/SELF_HOST.md"
  cp "$ROOT/scripts/verify_public_edge_centrifugo_boundary.sh" \
    "$dest/scripts/verify_public_edge_centrifugo_boundary.sh"
}

ok_tree="$TMP_ROOT/contract-ok"
setup_contract_tree "$ok_tree" "$CADDYFILE_RAILWAY"
set +e
MOMO_NCP_CONTRACT_ROOT="$ok_tree" bash "$CONTRACT" >"$TMP_ROOT/contract-ok.out" 2>"$TMP_ROOT/contract-ok.err"
contract_ok_ec=$?
set -e
[ "$contract_ok_ec" -eq 0 ] || {
  cat "$TMP_ROOT/contract-ok.out" >&2
  cat "$TMP_ROOT/contract-ok.err" >&2
  fail "public-edge contract RED on Caddyfile.railway fixture exit=$contract_ok_ec"
}
grep -Fq 'PASS complete' "$TMP_ROOT/contract-ok.out" || fail "contract fixture missing PASS complete"
pass "verify_public_edge_centrifugo_contract.sh PASS on Caddyfile.railway fixture"

bad_tree="$TMP_ROOT/contract-bad"
setup_contract_tree "$bad_tree" "$broken"
set +e
MOMO_NCP_CONTRACT_ROOT="$bad_tree" bash "$CONTRACT" >"$TMP_ROOT/contract-bad.out" 2>"$TMP_ROOT/contract-bad.err"
contract_bad_ec=$?
set -e
[ "$contract_bad_ec" -ne 0 ] || {
  cat "$TMP_ROOT/contract-bad.out" >&2
  fail "public-edge contract PASS on swapped-403 Caddyfile.railway fixture"
}
grep -Eq 'edge_deny_order|edge_deny_count|edge_deny_shape' "$TMP_ROOT/contract-bad.err" || {
  cat "$TMP_ROOT/contract-bad.err" >&2
  fail "contract RED on broken order did not name deny order/shape"
}
pass "verify_public_edge_centrifugo_contract.sh RED when Caddyfile.railway 403 order is broken"

# ---------------------------------------------------------------------------
# ⑤ live X-Forwarded-Proto / X-Forwarded-For (#2205, review R2). What the api
# actually receives: an echo upstream aliased api.railway.internal answers
# "<X-Forwarded-Proto> <X-Forwarded-For> <request URI>". Requests carry what
# Railway's edge sends — `X-Forwarded-Proto: https` and `X-Real-IP: <client>` —
# plus a client-forged `X-Forwarded-For` that must not reach the api.
#   committed          → "https 203.0.113.7 <path>" on all four api paths
#   no X-Forwarded-Proto line → "http …"  (ws:// realtime URL, http:// QR origin)
#   no X-Forwarded-For line   → the edge's peer IP (one bucket for every client)
#   committed, no X-Real-IP   → empty XFF: rate_limit::client_ip falls back to
#                               its socket peer
# The URI is echoed so a rewrite in front of the api (`uri strip_prefix`,
# `handle_path`) is RED here (#2606 review Low, #2609): the api routes by exact path.
# Every probe edge carries a one-line /srv/web/index.html, as the Railway image
# does, so a route that falls through to the SPA handle fails the way Railway
# fails — GET gets the SPA document, PUT gets file_server's 405.
# ---------------------------------------------------------------------------
EDGE_CLIENT_IP="203.0.113.7"
FORGED_XFF="198.51.100.9"
PROBE_WEB="$TMP_ROOT/probe-web"
mkdir -p "$PROBE_WEB"
printf '<!doctype html><title>spa</title>\n' >"$PROBE_WEB/index.html"
docker network create "$PROBE_NET" >/dev/null
docker run -d --name "${PROBE_PREFIX}-echo" --network "$PROBE_NET" \
  --network-alias api.railway.internal \
  -e 'ECHO_CADDYFILE=:8080 {
	respond "{http.request.header.X-Forwarded-Proto} {http.request.header.X-Forwarded-For} {http.request.uri}"
}' \
  "$CADDY_IMAGE" \
  sh -c 'printf "%s\n" "$ECHO_CADDYFILE" >/tmp/Caddyfile && exec caddy run --config /tmp/Caddyfile --adapter caddyfile' \
  >/dev/null

start_edge() {
  # usage: start_edge <suffix> <Caddyfile>; copied in, never bind-mounted
  docker create --name "${PROBE_PREFIX}-$1" --network "$PROBE_NET" \
    -p 127.0.0.1::8080 \
    -e "OORT_SITE_ADDRESS=${FIXTURE_HOST}" \
    -e "OORT_CSP_CONNECT_SRC=${FIXTURE_CSP}" \
    -e "PORT=8080" \
    "$CADDY_IMAGE" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
  docker cp "$2" "${PROBE_PREFIX}-$1:/etc/caddy/Caddyfile" >/dev/null
  # The directory, not the file: /srv/web does not exist in the caddy image and
  # `docker cp` of a file into a missing directory fails.
  docker cp "$PROBE_WEB/." "${PROBE_PREFIX}-$1:/srv/web" >/dev/null
  docker start "${PROBE_PREFIX}-$1" >/dev/null
}

published_port() {
  docker port "$1" "$2/tcp" | head -1 | awk -F: '{ print $NF }'
}

edge_seen() {
  # usage: edge_seen <port> <path> [no-real-ip]
  if [ "${3:-}" = "no-real-ip" ]; then
    curl -sS -m 5 -H "Host: ${FIXTURE_HOST}" -H 'X-Forwarded-Proto: https' \
      -H "X-Forwarded-For: ${FORGED_XFF}" "http://127.0.0.1:$1$2" 2>/dev/null || true
  else
    curl -sS -m 5 -H "Host: ${FIXTURE_HOST}" -H 'X-Forwarded-Proto: https' \
      -H "X-Real-IP: ${EDGE_CLIENT_IP}" -H "X-Forwarded-For: ${FORGED_XFF}" \
      "http://127.0.0.1:$1$2" 2>/dev/null || true
  fi
}

start_edge edge-committed "$CADDYFILE_RAILWAY"
start_edge edge-no-xfp "$XFP_STRIPPED"
start_edge edge-no-xff "$XFF_STRIPPED"
EDGE_PORT="$(published_port "${PROBE_PREFIX}-edge-committed" 8080)"
EDGE_NOXFP_PORT="$(published_port "${PROBE_PREFIX}-edge-no-xfp" 8080)"
EDGE_NOXFF_PORT="$(published_port "${PROBE_PREFIX}-edge-no-xff" 8080)"
i=0
until [ -n "$(edge_seen "$EDGE_PORT" /healthz)" ] && [ -n "$(edge_seen "$EDGE_NOXFP_PORT" /healthz)" ] \
  && [ -n "$(edge_seen "$EDGE_NOXFF_PORT" /healthz)" ]; do
  i=$((i + 1))
  [ "$i" -lt 50 ] || fail "live edge probe: edge/echo containers did not answer"
  sleep 0.2
done
# ADR-0162 증보 11 OA2 (#6793): the three OAuth discovery documents ride the same api route.
for path in /v1/xff-probe /hooks/xff-probe /__momo_stub/drive/uploads/xff-probe /healthz \
  /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/v1/mcp/agent-port \
  /.well-known/oauth-authorization-server; do
  seen="$(edge_seen "$EDGE_PORT" "$path")"
  printf '[test-railway-template] edge committed %s → api sees XFP/XFF/URI=%s\n' "$path" "$seen"
  [ "$seen" = "https ${EDGE_CLIENT_IP} ${path}" ] || \
    fail "committed Caddyfile.railway on ${path}: api saw '${seen}' (want 'https ${EDGE_CLIENT_IP} ${path}'; a forged XFF must not pass and the path must arrive unchanged)"
  seen="$(edge_seen "$EDGE_NOXFP_PORT" "$path")"
  printf '[test-railway-template] edge no-XFP-line %s → api sees XFP/XFF/URI=%s\n' "$path" "$seen"
  case "$seen" in
    "http ${EDGE_CLIENT_IP} ${path}") ;;
    *) fail "sabotage (no X-Forwarded-Proto line) on ${path}: api saw '${seen}' — probe is not load-bearing (want http)" ;;
  esac
  seen="$(edge_seen "$EDGE_NOXFF_PORT" "$path")"
  printf '[test-railway-template] edge no-XFF-line %s → api sees XFP/XFF/URI=%s\n' "$path" "$seen"
  case "$seen" in
    "https ${EDGE_CLIENT_IP} ${path}" | "https ${FORGED_XFF}"* | "https  ${path}") \
      fail "sabotage (no X-Forwarded-For line) on ${path}: api saw '${seen}' — probe is not load-bearing (want the edge peer IP)" ;;
    "https "*" ${path}") ;;
    *) fail "sabotage (no X-Forwarded-For line) on ${path}: unexpected '${seen}'" ;;
  esac
done
seen="$(edge_seen "$EDGE_PORT" /v1/xff-probe no-real-ip)"
printf '[test-railway-template] edge committed without X-Real-IP → api sees XFP/XFF/URI=%s (empty XFF → client_ip uses its socket peer)\n' "$seen"
[ "$seen" = "https  /v1/xff-probe" ] || fail "committed edge without X-Real-IP: api saw '${seen}' (want an empty XFF, never the forged one)"
# Only those exact three (no prefix route). 증보 21 DP7 (#8092): what such a client tries beside them is
# served by nothing and answered 404, and every other address is still the app's.
for path in /.well-known/oauth-protected-resource/v1/mcp/me /.well-known/openid-configuration \
  /.well-known/oauth-authorization-server/extra /register; do
  seen="$(curl -sS -m 5 -H "Host: ${FIXTURE_HOST}" -w ' %{http_code}' "http://127.0.0.1:${EDGE_PORT}${path}" 2>/dev/null || true)"
  printf '[test-railway-template] edge committed %s →%s\n' "$path" "$seen"
  [ "$seen" = " 404" ] || fail "committed Caddyfile.railway on ${path}: '${seen}' (want a bare 404: nothing is served there)"
done
for path in /oauth/consent /.well-known/security.txt; do
  seen="$(edge_seen "$EDGE_PORT" "$path")"
  printf '[test-railway-template] edge committed %s → %s\n' "$path" "$seen"
  case "$seen" in
    *"<title>spa</title>"*) ;;
    *) fail "committed Caddyfile.railway on ${path}: '${seen}' (want the SPA document)" ;;
  esac
done
pass "live: committed edge gives the api X-Forwarded-Proto=https, X-Forwarded-For=X-Real-IP and the unchanged path on /v1, /hooks, /__momo_stub, /healthz and the three OAuth discovery paths (forged XFF dropped); the unserved discovery addresses are a bare 404 and the rest stays on the SPA; without either header line RED"

# ---------------------------------------------------------------------------
# ⑤b local-archive upload route (#2205 stage 2, measured on Railway). The
# generator sets MOMO_DRIVE_ARCHIVE_BACKEND=local, so the upload capability URL
# the client PUTs to is `$origin/__momo_stub/drive/uploads/{token}` (ADR-0169,
# momo-drive local.rs). Without a /__momo_stub/* handle the catch-all SPA handle
# takes the PUT and file_server answers 405 — measured on Railway as upload
# 405 → complete 404 → message send 409.
#
# The extraction is anchored to a top-level line (`^\thandle`, re.M): a block
# nested inside the SPA handle is "found 0" here, not a regex that swallows
# the SPA body up to the next `\t}` (#2606 review Low, #2609). Route parity with the
# other edges (sibling of /v1/*, path-only, same body) is
# scripts/tests/test_public_edge.sh ⑥.
# ---------------------------------------------------------------------------
STUB_STRIPPED="$TMP_ROOT/Caddyfile.no-stub"
python3 - "$CADDYFILE_RAILWAY" "$STUB_STRIPPED" <<'PY'
import re, sys
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
text = src.read_text()
block = re.compile(r"^\thandle /__momo_stub/\* \{\n(?:\t\t.*\n)*?\t\}\n", re.M)
found = block.findall(text)
if len(found) != 1:
    raise SystemExit("expected exactly one /__momo_stub/* handle block, found %d" % len(found))
dst.write_text(block.sub("", text))
PY
# A rewrite in front of the api keeps the route and both header lines (③b
# counts stay 4 0 4 0) but hands the api /drive/uploads/…, which it answers 404.
STUB_REWRITTEN="$TMP_ROOT/Caddyfile.stub-strip-prefix"
python3 - "$CADDYFILE_RAILWAY" "$STUB_REWRITTEN" <<'PY'
import sys
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
text = src.read_text()
opener = "\thandle /__momo_stub/* {\n"
if text.count(opener) != 1:
    raise SystemExit("could not locate the /__momo_stub/* handle to sabotage")
dst.write_text(text.replace(opener, opener + "\t\turi strip_prefix /__momo_stub\n", 1))
PY
start_edge edge-no-stub "$STUB_STRIPPED"
start_edge edge-stub-strip "$STUB_REWRITTEN"
EDGE_NOSTUB_PORT="$(published_port "${PROBE_PREFIX}-edge-no-stub" 8080)"
EDGE_STRIP_PORT="$(published_port "${PROBE_PREFIX}-edge-stub-strip" 8080)"
edge_put() {
  # usage: edge_put <port> <path> → "<body> <http code>"
  curl -sS -m 5 -X PUT -H "Host: ${FIXTURE_HOST}" -H 'Content-Type: text/plain' \
    -H "X-Real-IP: ${EDGE_CLIENT_IP}" --data-binary 'probe' \
    -w ' %{http_code}' "http://127.0.0.1:$1$2" 2>/dev/null || true
}
i=0
until [ -n "$(edge_seen "$EDGE_NOSTUB_PORT" /healthz)" ] && [ -n "$(edge_seen "$EDGE_STRIP_PORT" /healthz)" ]; do
  i=$((i + 1))
  [ "$i" -lt 50 ] || fail "live upload-route probe: the no-stub / strip-prefix edges did not answer"
  sleep 0.2
done
UPLOAD_PROBE=/__momo_stub/drive/uploads/route-probe
got="$(edge_put "$EDGE_PORT" "$UPLOAD_PROBE")"
printf '[test-railway-template] edge committed PUT %s → %s\n' "$UPLOAD_PROBE" "$got"
[ "$got" = "https ${EDGE_CLIENT_IP} ${UPLOAD_PROBE} 200" ] || \
  fail "committed Caddyfile.railway: PUT ${UPLOAD_PROBE} answered '${got}' (want the api echo 'https ${EDGE_CLIENT_IP} ${UPLOAD_PROBE}' and 200)"
got="$(edge_put "$EDGE_NOSTUB_PORT" "$UPLOAD_PROBE")"
printf '[test-railway-template] edge no-stub-block PUT %s → %s\n' "$UPLOAD_PROBE" "$got"
# The probe edge carries the SPA's index.html like the Railway image, so the
# catch-all handle's file_server answers the PUT exactly as Railway did: 405.
case "$got" in
  "https ${EDGE_CLIENT_IP} "*" 200") fail "sabotage (no /__momo_stub/* block): the PUT still reached the api — probe is not load-bearing" ;;
  " 405") ;;
  *) fail "sabotage (no /__momo_stub/* block): unexpected '${got}' (want file_server's 405, the Railway failure shape — never the api)" ;;
esac
got="$(edge_put "$EDGE_STRIP_PORT" "$UPLOAD_PROBE")"
printf '[test-railway-template] edge strip-prefix PUT %s → %s\n' "$UPLOAD_PROBE" "$got"
case "$got" in
  "https ${EDGE_CLIENT_IP} ${UPLOAD_PROBE} 200") fail "sabotage (uri strip_prefix /__momo_stub): the api still saw the full path — the URI echo is not load-bearing" ;;
  "https ${EDGE_CLIENT_IP} /drive/uploads/route-probe 200") ;;
  *) fail "sabotage (uri strip_prefix /__momo_stub): unexpected '${got}'" ;;
esac
pass "live: PUT ${UPLOAD_PROBE} reaches the api with its path unchanged (local archive upload, ADR-0169); without the block file_server answers 405, with a strip_prefix the api sees /drive/uploads/… (both RED)"

# ---------------------------------------------------------------------------
# ⑥ live Centrifugo from the catalog's own variables (#2205, audit §A.4-4).
# The pinned image boots with services.centrifugo.variables rendered against
# the --claim generator output. Origin upgrade → 101 and an API-key publish →
# 200. A scratch catalog without the two v6 names (the pre-#2205 catalog had
# none) → 403 and 401, while an upgrade with no Origin still gets 101.
# ---------------------------------------------------------------------------
render_service_env() {
  # usage: render_service_env <catalog> <service> <generator env> <out>
  python3 - "$1" "$2" "$3" "$4" <<'PY'
import json, re, sys
catalog, service, env_in, env_out = sys.argv[1:5]
shared = {}
for raw in open(env_in, encoding="utf-8"):
    match = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", raw.rstrip("\n"))
    if not match:
        continue
    value = match.group(2)
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    shared[match.group(1)] = value
variables = json.load(open(catalog))["services"][service].get("variables") or {}
def resolve(value):
    def sub(match):
        ref = match.group(1)
        if not ref.startswith("shared."):
            raise SystemExit("unsupported reference ${{%s}}" % ref)
        if ref[len("shared."):] not in shared:
            raise SystemExit("${{%s}} is not in the generator output" % ref)
        return shared[ref[len("shared."):]]
    return re.sub(r"\$\{\{([^}]*)\}\}", sub, value)
with open(env_out, "w", encoding="utf-8") as out:
    for name, value in variables.items():
        resolved = resolve(str(value))
        if "\n" in resolved:
            raise SystemExit("%s has a newline" % name)
        out.write("%s=%s\n" % (name, resolved))
PY
}

ws_upgrade_code() {
  # usage: ws_upgrade_code <port> [origin]; curl waits after a real 101 until -m
  local port="$1" origin="${2:-}" key
  key="$(openssl rand -base64 16 | tr -d '\n')"
  if [ -n "$origin" ]; then
    curl -sS --http1.1 -m 2 -o /dev/null -w '%{http_code}' \
      -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
      -H "Sec-WebSocket-Key: ${key}" -H "Origin: ${origin}" \
      "http://127.0.0.1:${port}/connection/websocket" 2>/dev/null || true
  else
    curl -sS --http1.1 -m 2 -o /dev/null -w '%{http_code}' \
      -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
      -H "Sec-WebSocket-Key: ${key}" \
      "http://127.0.0.1:${port}/connection/websocket" 2>/dev/null || true
  fi
}

publish_code() {
  # usage: publish_code <port> <api key>; the relay's publish shape
  curl -sS -m 5 -o /dev/null -w '%{http_code}' \
    -H "X-API-Key: $2" -H 'Content-Type: application/json' \
    -d '{"channel":"oort-railway-probe","data":{"probe":1}}' \
    "http://127.0.0.1:$1/api/publish" 2>/dev/null || true
}

CENT_IMAGE_PIN="$(jq -r '.services.centrifugo.image' "$RAILWAY_JSON")"
read -r -a CENT_ARGV <<<"$(jq -r '.services.centrifugo.startCommand' "$RAILWAY_JSON")"
render_service_env "$RAILWAY_JSON" centrifugo "$claim_env" "$TMP_ROOT/centrifugo.env"
jq 'del(.services.centrifugo.variables.CENTRIFUGO_CLIENT_ALLOWED_ORIGINS, .services.centrifugo.variables.CENTRIFUGO_HTTP_API_KEY)' \
  "$RAILWAY_JSON" >"$TMP_ROOT/railway.no-v6-names.json"
render_service_env "$TMP_ROOT/railway.no-v6-names.json" centrifugo "$claim_env" "$TMP_ROOT/centrifugo.no-v6.env"
docker run -d --name "${PROBE_PREFIX}-cent" -p 127.0.0.1::8000 \
  --env-file "$TMP_ROOT/centrifugo.env" "$CENT_IMAGE_PIN" "${CENT_ARGV[@]}" >/dev/null
docker run -d --name "${PROBE_PREFIX}-cent-bare" -p 127.0.0.1::8000 \
  --env-file "$TMP_ROOT/centrifugo.no-v6.env" "$CENT_IMAGE_PIN" "${CENT_ARGV[@]}" >/dev/null
CENT_PORT="$(published_port "${PROBE_PREFIX}-cent" 8000)"
CENT_BARE_PORT="$(published_port "${PROBE_PREFIX}-cent-bare" 8000)"
FIXTURE_API_KEY="$(awk 'index($0, "CENT_API_KEY=") == 1 { print substr($0, 14); exit }' "$claim_env")"
[ -n "$FIXTURE_API_KEY" ] || fail "claim env has no CENT_API_KEY"
i=0
until [ "$(publish_code "$CENT_PORT" x)" != "000" ] && [ "$(publish_code "$CENT_BARE_PORT" x)" != "000" ]; do
  i=$((i + 1))
  [ "$i" -lt 50 ] || { docker logs "${PROBE_PREFIX}-cent" 2>&1 | tail -5 >&2; fail "Centrifugo from the catalog did not start"; }
  sleep 0.2
done

origin="https://${FIXTURE_HOST}"
code="$(ws_upgrade_code "$CENT_PORT" "$origin")"
printf '[test-railway-template] centrifugo(catalog) WS upgrade Origin %s → %s\n' "$origin" "$code"
[ "$code" = "101" ] || fail "Centrifugo from the catalog refused Origin ${origin}: HTTP ${code} (want 101)"
code="$(publish_code "$CENT_PORT" "$FIXTURE_API_KEY")"
printf '[test-railway-template] centrifugo(catalog) publish with CENT_API_KEY → %s\n' "$code"
[ "$code" = "200" ] || fail "Centrifugo from the catalog refused the relay's API key: HTTP ${code} (want 200)"

code="$(ws_upgrade_code "$CENT_BARE_PORT" "$origin")"
printf '[test-railway-template] centrifugo(no v6 names) WS upgrade Origin %s → %s\n' "$origin" "$code"
[ "$code" = "403" ] || fail "sabotage (no CENTRIFUGO_CLIENT_ALLOWED_ORIGINS) still answered ${code} to Origin ${origin} (want 403)"
code="$(publish_code "$CENT_BARE_PORT" "$FIXTURE_API_KEY")"
printf '[test-railway-template] centrifugo(no v6 names) publish with CENT_API_KEY → %s\n' "$code"
[ "$code" = "401" ] || fail "sabotage (no CENTRIFUGO_HTTP_API_KEY) still answered ${code} to a publish (want 401)"
code="$(ws_upgrade_code "$CENT_BARE_PORT")"
printf '[test-railway-template] centrifugo(no v6 names) WS upgrade without Origin → %s (the pre-#2205 doctor probe)\n' "$code"
[ "$code" = "101" ] || fail "no-Origin upgrade against an empty allowlist answered ${code}; expected 101 (the blind spot)"
pass "live: Centrifugo from the catalog 101 (Origin) + 200 (publish); without the v6 names 403 + 401, and a no-Origin upgrade still 101"

printf '[test-railway-template] PASS complete\n'
