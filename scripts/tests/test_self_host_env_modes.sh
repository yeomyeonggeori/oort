#!/usr/bin/env bash
# Behavioral contract for #1266's mutually exclusive self-host image modes.
set -Eeuo pipefail
# #7242: a bare `test`/`jq -e` failure used to end the run with no message
# (-E: also when it fails inside a helper function or subshell).
trap 'echo "test_self_host_env_modes.sh: FAIL at line $LINENO: $BASH_COMMAND" >&2' ERR
# xtrace lines carry the env assignments of the very commands whose captured
# stderr/2>&1 output is asserted on (the ambient-marker check, the --compose
# image lists), so a `bash -x` run goes red for reasons unrelated to the product.
case $- in *x*)
  echo "test_self_host_env_modes.sh: refuse to run under xtrace (bash -x); captured stderr would hold the trace (#7242)" >&2
  exit 2 ;;
esac

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
HUDDLE_ONLY=0
if [ "${1:-}" = "--huddle-only" ]; then
  HUDDLE_ONLY=1
fi
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oort-self-host-modes.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT INT TERM

GOOD_DIGEST="ghcr.io/yeomyeonggeori/oort@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
printf -v DOTENV_DOLLAR '\x24'

hash_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    sha256sum "$1" | awk '{ print $1 }'
  fi
}

file_mode() {
  if stat -f '%Lp' "$1" >/dev/null 2>&1; then
    stat -f '%Lp' "$1"
  else
    stat -c '%a' "$1"
  fi
}

# ---------------------------------------------------------------------------
# #4337 (ADR-0203 증보 2026-10-25, 수용 기준 8) — 도장 표 드리프트 가드.
#
# The server tells the operator's screen which platform it runs on by classifying
# MOMO_SELF_HOST_PLATFORM against a name list it carries itself
# (server-rust/bins/momo-server/src/host_platform.rs COMPOSE_STAMPS, one anchored
# line per name) rather than parsing this generator's table at run time. The two
# copies are tied here, statically (no generator run, no docker): platform_profiles()
# has exactly one T2 row, `railway`, and its T1 rows are exactly the server's anchored
# names. A new row (say `render`), a rename or a new tier is red here instead of
# becoming a silent `unknown` on an operator's screen.
# Limit: PR CI does not run this script; a PR that edits only the table or only the
# Rust list is stopped by the local gate (docs profile), not by CI.
# ---------------------------------------------------------------------------
HOST_PLATFORM_RS="$ROOT/server-rust/bins/momo-server/src/host_platform.rs"
STAMP_ANCHOR='oort:t1-platform-stamp'
if [ ! -f "$HOST_PLATFORM_RS" ]; then
  echo "platform stamp drift guard: $HOST_PLATFORM_RS is missing" >&2
  exit 1
fi
profile_rows="$(awk '
  /^platform_profiles\(\)/ { grab = 1; next }
  grab && /^EOF$/ { exit }
  grab && /^[a-z0-9-]+\|/ { print }
' "$ROOT/scripts/self_host_env.sh")"
if [ -z "$profile_rows" ]; then
  echo "platform stamp drift guard: no rows found in platform_profiles()" >&2
  exit 1
fi
profile_names_of_tier() {
  printf '%s\n' "$profile_rows" | awk -F'|' -v tier="$1" 'NF == 8 && $3 == tier { print $1 }' | sort
}
count_lines() { printf '%s\n' "$1" | grep -c . || true; }
profile_t1="$(profile_names_of_tier T1)"
profile_t2="$(profile_names_of_tier T2)"
profile_total="$(printf '%s\n' "$profile_rows" | awk -F'|' 'NF == 8' | grep -c . || true)"
server_anchor_lines="$(grep -c "$STAMP_ANCHOR" "$HOST_PLATFORM_RS" || true)"
server_t1="$(sed -n 's/^[[:space:]]*"\([a-z0-9-][a-z0-9-]*\)",[[:space:]]*\/\/ '"$STAMP_ANCHOR"'[[:space:]]*$/\1/p' "$HOST_PLATFORM_RS" | sort)"
if [ "$profile_t2" != "railway" ]; then
  echo "platform stamp drift guard: the T2 rows must be exactly {railway} (the server maps only that stamp to Railway), got: $(printf '%s' "$profile_t2" | tr '\n' ' ')" >&2
  exit 1
fi
profile_t1_count="$(count_lines "$profile_t1")"
if [ "$profile_t1_count" = "0" ]; then
  echo "platform stamp drift guard: platform_profiles() has no T1 row" >&2
  exit 1
fi
if [ "$server_anchor_lines" = "0" ] || [ "$server_anchor_lines" != "$(count_lines "$server_t1")" ]; then
  echo "platform stamp drift guard: $server_anchor_lines anchored line(s) in host_platform.rs but only $(count_lines "$server_t1") parsed as a name — one quoted name per line followed by // $STAMP_ANCHOR" >&2
  exit 1
fi
if [ "$server_t1" != "$profile_t1" ]; then
  echo "platform stamp drift guard: the server's COMPOSE_STAMPS differ from platform_profiles() T1 rows" >&2
  echo "  server: $(printf '%s' "$server_t1" | tr '\n' ' ')" >&2
  echo "  table : $(printf '%s' "$profile_t1" | tr '\n' ' ')" >&2
  exit 1
fi
if [ "$((profile_t1_count + 1))" != "$profile_total" ]; then
  echo "platform stamp drift guard: platform_profiles() has a row that is neither T1 nor the one T2 row" >&2
  exit 1
fi
echo "platform stamp drift guard: T2={railway}; T1={$(printf '%s' "$profile_t1" | tr '\n' ' ' | sed 's/ $//; s/ /, /g')} = the server's COMPOSE_STAMPS"

# ---------------------------------------------------------------------------
# #6564 (ADR-0222 F1 · ADR-0229 D3, 수용 기준 1) — 일감 인계 알림 스위치 이름 드리프트 가드.
#
# The server reads `WORK_ITEM_HANDOFF_NOTIFICATIONS_ENV` in
# `server-rust/bins/momo-server/src/config.rs`. Keep the switch name identical
# across docs/SELF_HOST.md, docs/SELF_HOST.ko.md, infra/rust/docker-compose.rust.yml
# (`api.environment` passthrough), scripts/self_host_env.sh (commented hint +
# validation), scripts/lib/oort_doctor.sh (`env.bool.work_item_handoff`), and
# the server constant, with negative controls proving a misspelled key fails.
# ---------------------------------------------------------------------------
HANDOFF_CONFIG_RS="$ROOT/server-rust/bins/momo-server/src/config.rs"
if [ ! -f "$HANDOFF_CONFIG_RS" ]; then
  echo "work-item handoff switch drift guard: $HANDOFF_CONFIG_RS is missing" >&2
  exit 1
fi

extract_doc_section_switch_name() {
  local doc_path="$1" heading_prefix="$2"
  awk -v prefix="$heading_prefix" '
    substr($0, 1, 3) == "## " {
      if (in_section) exit
      if (index($0, prefix) == 1) in_section = 1
      next
    }
    !in_section { next }
    {
      if (match($0, /`MOMO_[A-Z0-9_]+`/)) {
        print substr($0, RSTART + 1, RLENGTH - 2)
        exit
      }
    }
  ' "$doc_path"
}

extract_compose_api_env_lines() {
  local compose_path="$1"
  awk '
    $0 == "services:" { in_services = 1; next }
    !in_services { next }
    $0 ~ /^[^ #]/ { exit }
    $0 == "  api:" { in_api = 1; next }
    in_api && $0 ~ /^  [^ #]/ { exit }
    in_api && $0 == "    environment:" { in_env = 1; next }
    in_env {
      if ($0 ~ /^    [^ #]/) exit
      line = $0
      sub(/^[[:space:]]+/, "", line)
      sub(/[[:space:]]+$/, "", line)
      if (line != "" && substr(line, 1, 1) != "#") print line
    }
  ' "$compose_path"
}

check_work_item_handoff_switch_contract() {
  local en_doc="$1" ko_doc="$2" compose_yml="$3" self_host_sh="$4" doctor_sh="$5" config_rs="$6"
  local const_count server_name en_name ko_name api_env expected_compose_line compose_matches

  const_count="$(grep -Ec '^[[:space:]]*pub const WORK_ITEM_HANDOFF_NOTIFICATIONS_ENV:[[:space:]]*&str[[:space:]]*=' "$config_rs" || true)"
  if [ "$const_count" != "1" ]; then
    echo "work-item handoff switch drift guard: expected 1 WORK_ITEM_HANDOFF_NOTIFICATIONS_ENV definition in $config_rs, got $const_count" >&2
    return 1
  fi
  server_name="$(
    grep -A 1 -E '^[[:space:]]*pub const WORK_ITEM_HANDOFF_NOTIFICATIONS_ENV:[[:space:]]*&str[[:space:]]*=' "$config_rs" \
      | awk 'match($0, /"MOMO_[A-Z0-9_]+";/) { print substr($0, RSTART + 1, RLENGTH - 3); exit }'
  )"
  if [ -z "$server_name" ]; then
    echo "work-item handoff switch drift guard: could not read WORK_ITEM_HANDOFF_NOTIFICATIONS_ENV literal from $config_rs" >&2
    return 1
  fi

  en_name="$(extract_doc_section_switch_name "$en_doc" "## Work-item handoff notifications")"
  ko_name="$(extract_doc_section_switch_name "$ko_doc" "## 일감 인계 알림")"
  if [ -z "$en_name" ] || [ "$en_name" != "$server_name" ]; then
    echo "work-item handoff switch drift guard: $en_doc switch name '$en_name' != server constant '$server_name'" >&2
    return 1
  fi
  if [ -z "$ko_name" ] || [ "$ko_name" != "$server_name" ]; then
    echo "work-item handoff switch drift guard: $ko_doc switch name '$ko_name' != server constant '$server_name'" >&2
    return 1
  fi

  api_env="$(extract_compose_api_env_lines "$compose_yml")"
  expected_compose_line="${en_name}: \${${en_name}:-}"
  compose_matches="$(printf '%s\n' "$api_env" | grep -Fxc -- "$expected_compose_line" || true)"
  if [ "$compose_matches" != "1" ]; then
    echo "work-item handoff switch drift guard: $compose_yml api.environment must pass exact line '$expected_compose_line' once (got $compose_matches)" >&2
    return 1
  fi
  if printf '%s\n' "$api_env" | grep -Eq '^MOMO_WORK_ITEM_HANDOFF_TYPO:'; then
    echo "work-item handoff switch drift guard: unexpected typo key in api.environment" >&2
    return 1
  fi

  if ! grep -Fq -- "# ${server_name}=true" "$self_host_sh" \
    || ! grep -Fq -- "env_key_count ${server_name}" "$self_host_sh" \
    || ! grep -Fq -- "validate_env_scalar ${server_name}" "$self_host_sh"; then
    echo "work-item handoff switch drift guard: $self_host_sh must document (commented off) and validate '$server_name'" >&2
    return 1
  fi

  if ! grep -Fq -- "oort_doctor_check_true_gate env.bool.work_item_handoff ${server_name}" "$doctor_sh"; then
    echo "work-item handoff switch drift guard: $doctor_sh must inspect '$server_name' with oort_doctor_check_true_gate" >&2
    return 1
  fi
}

check_work_item_handoff_switch_contract \
  "$ROOT/docs/SELF_HOST.md" \
  "$ROOT/docs/SELF_HOST.ko.md" \
  "$ROOT/infra/rust/docker-compose.rust.yml" \
  "$ROOT/scripts/self_host_env.sh" \
  "$ROOT/scripts/lib/oort_doctor.sh" \
  "$HANDOFF_CONFIG_RS"

# Negative controls: a misspelled switch key in compose or docs must fail.
handoff_typo_compose="$TMP_ROOT/handoff-typo-compose.yml"
sed 's/MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED/MOMO_WORK_ITEM_HANDOFF_TYPO/g' \
  "$ROOT/infra/rust/docker-compose.rust.yml" >"$handoff_typo_compose"
if check_work_item_handoff_switch_contract \
  "$ROOT/docs/SELF_HOST.md" \
  "$ROOT/docs/SELF_HOST.ko.md" \
  "$handoff_typo_compose" \
  "$ROOT/scripts/self_host_env.sh" \
  "$ROOT/scripts/lib/oort_doctor.sh" \
  "$HANDOFF_CONFIG_RS" 2>/dev/null; then
  echo "work-item handoff switch drift guard: negative control (misspelled compose key) unexpectedly passed" >&2
  exit 1
fi
handoff_typo_doc="$TMP_ROOT/handoff-typo-doc.md"
sed 's/MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED/MOMO_WORK_ITEM_HANDOFF_TYPO/g' \
  "$ROOT/docs/SELF_HOST.ko.md" >"$handoff_typo_doc"
if check_work_item_handoff_switch_contract \
  "$ROOT/docs/SELF_HOST.md" \
  "$handoff_typo_doc" \
  "$ROOT/infra/rust/docker-compose.rust.yml" \
  "$ROOT/scripts/self_host_env.sh" \
  "$ROOT/scripts/lib/oort_doctor.sh" \
  "$HANDOFF_CONFIG_RS" 2>/dev/null; then
  echo "work-item handoff switch drift guard: negative control (misspelled doc key) unexpectedly passed" >&2
  exit 1
fi
echo "work-item handoff switch drift guard: docs (en/ko) = compose api = self_host_env.sh = oort_doctor.sh = server config.rs (negative controls RED)"

# #8071 (ADR-0222 증보 K7) — the work-items-from-runs switch travels the same way: the name in the server's
# config is the one every carrier uses, and it ships off everywhere.
check_work_item_from_run_switch_contract() {
  local compose_yml="$1" name
  name="$(sed -n 's/^pub const WORK_ITEM_FROM_RUN_ENV: &str = "\(MOMO_[A-Z0-9_]*\)";$/\1/p' "$HANDOFF_CONFIG_RS")"
  [ -n "$name" ] || { echo "from-run switch: no server constant" >&2; return 1; }
  [ "$(extract_compose_api_env_lines "$compose_yml" | grep -Fxc -- "${name}: \${${name}:-}")" = "1" ] ||
    { echo "from-run switch: compose api must pass ${name} once" >&2; return 1; }
  grep -Fq -- "# ${name}=true" "$ROOT/scripts/self_host_env.sh" &&
    grep -Fq -- "env_key_count ${name}" "$ROOT/scripts/self_host_env.sh" &&
    grep -Fq -- "oort_doctor_check_true_gate env.bool.work_item_from_run ${name}" "$ROOT/scripts/lib/oort_doctor.sh" &&
    grep -Fq -- "# ${name}=true" "$ROOT/infra/.env.example" &&
    grep -Fq -- "\"${name}\": \"false\"" "$ROOT/infra/railway/railway.json" &&
    grep -Fq -- "\`${name}\`" "$ROOT/docs/SELF_HOST.md" &&
    grep -Fq -- "\`${name}\`" "$ROOT/docs/SELF_HOST.ko.md" ||
    { echo "from-run switch: a carrier does not name ${name}" >&2; return 1; }
}
check_work_item_from_run_switch_contract "$ROOT/infra/rust/docker-compose.rust.yml"
from_run_typo_compose="$TMP_ROOT/from-run-typo-compose.yml"
sed 's/MOMO_WORK_ITEM_FROM_RUN_ENABLED/MOMO_WORK_ITEM_FROM_RUN_TYPO/g' \
  "$ROOT/infra/rust/docker-compose.rust.yml" >"$from_run_typo_compose"
if check_work_item_from_run_switch_contract "$from_run_typo_compose" 2>/dev/null; then
  echo "from-run switch: negative control (misspelled compose key) unexpectedly passed" >&2
  exit 1
fi
echo "work-items-from-runs switch: server constant = compose api = generator hint = doctor = .env.example = railway.json = docs (negative control RED)"

make_fixture() {
  local name="$1"
  local fixture="$TMP_ROOT/$name"
  mkdir -p "$fixture/scripts" "$fixture/infra/rust" "$fixture/fake-bin"
  cp "$ROOT/scripts/self_host_env.sh" "$fixture/scripts/self_host_env.sh"
  cp "$ROOT/infra/rust/docker-compose.rust.yml" "$fixture/infra/rust/docker-compose.rust.yml"
  cp "$ROOT/infra/rust/docker-compose.rust.build.yml" "$fixture/infra/rust/docker-compose.rust.build.yml"
  cp "$ROOT/infra/rust/local.override.yml" "$fixture/infra/rust/local.override.yml"
  cp "$ROOT/infra/rust/docker-compose.host-network.yml" "$fixture/infra/rust/docker-compose.host-network.yml"
  cp "$ROOT/infra/rust/Caddyfile.host-network" "$fixture/infra/rust/Caddyfile.host-network"

  cat >"$fixture/fake-bin/docker" <<'EOF'
#!/usr/bin/env sh
# Model the Compose precedence that caused #1331's review finding: process env
# wins over --env-file. The generator must remove that ambient override before
# asking for the rendered application images.
#
# #1613 — also models `docker ps`/`inspect`/`volume inspect` so the stack
# collision guard can be unit-tested without a daemon. Default: no containers,
# no volumes. Tests opt in with SELF_HOST_FAKE_*.
if [ -n "${SELF_HOST_DOCKER_ENV_TRACE:-}" ]; then
  {
    printf 'DOCKER_HOST=%s\n' "${DOCKER_HOST:-}"
    printf 'DOCKER_CONTEXT=%s\n' "${DOCKER_CONTEXT:-}"
    printf 'DOCKER_CONFIG=%s\n' "${DOCKER_CONFIG:-}"
  } >"$SELF_HOST_DOCKER_ENV_TRACE"
fi
if [ "${1:-}" = "compose" ]; then
  env_file=""
  previous=""
  is_images=0
  for argument in "$@"; do
    if [ "$previous" = "--env-file" ]; then
      env_file="$argument"
    fi
    [ "$argument" = "--images" ] && is_images=1
    previous="$argument"
  done
  if [ "$is_images" -eq 1 ]; then
    [ -n "$env_file" ] && [ -f "$env_file" ] || exit 3
    file_image="$(awk -F= '$1 == "MOMO_RUST_IMAGE" { value = substr($0, index($0, "=") + 1) } END { print value }' "$env_file")"
    effective_image="${MOMO_RUST_IMAGE:-$file_image}"
    count=0
    while [ "$count" -lt 8 ]; do
      printf '%s\n' "$effective_image"
      count=$((count + 1))
    done
  fi
  exit 0
fi
if [ "${1:-}" = "ps" ]; then
  filter=""
  previous=""
  for argument in "$@"; do
    if [ "$previous" = "--filter" ]; then
      filter="$argument"
    fi
    previous="$argument"
  done
  case "$filter" in
    label=com.docker.compose.project=*)
      want="${filter#label=com.docker.compose.project=}"
      if [ -n "${SELF_HOST_FAKE_PROJECT:-}" ] && [ "$want" = "$SELF_HOST_FAKE_PROJECT" ]; then
        [ -n "${SELF_HOST_FAKE_CONTAINER_ID:-}" ] && printf '%s\n' "$SELF_HOST_FAKE_CONTAINER_ID"
      fi
      ;;
    volume=*)
      want="${filter#volume=}"
      if [ -n "${SELF_HOST_FAKE_VOLUME_NAME:-}" ] && [ "$want" = "$SELF_HOST_FAKE_VOLUME_NAME" ]; then
        id="${SELF_HOST_FAKE_VOLUME_CONTAINER_ID:-${SELF_HOST_FAKE_CONTAINER_ID:-}}"
        [ -n "$id" ] && printf '%s\n' "$id"
      fi
      ;;
  esac
  exit 0
fi
if [ "${1:-}" = "inspect" ]; then
  format=""
  previous=""
  for argument in "$@"; do
    if [ "$previous" = "--format" ]; then
      format="$argument"
    fi
    previous="$argument"
  done
  case "$format" in
    *working_dir*)
      printf '%s\n' "${SELF_HOST_FAKE_WORKING_DIR:-}"
      ;;
    *com.docker.compose.project*)
      printf '%s\n' "${SELF_HOST_FAKE_INSPECT_PROJECT:-${SELF_HOST_FAKE_PROJECT:-}}"
      ;;
    *)
      exit 1
      ;;
  esac
  exit 0
fi
if [ "${1:-}" = "volume" ] && [ "${2:-}" = "inspect" ]; then
  name="${3:-}"
  if [ -n "$name" ] && [ "$name" = "${SELF_HOST_FAKE_VOLUME_NAME:-}" ]; then
    printf '%s\n' "$name"
    exit 0
  fi
  exit 1
fi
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

# Canonical 47 = heredoc KEY= lines + public-edge keys. --claim swaps
# MOMO_INITIAL_OWNER_PASSWORD ↔ MOMO_BOOTSTRAP_CLAIM (count stays 47).
# 43 → 45 at #2066: WEBHOOK_INGRESS_MASTER_KEY + OUTBOUND_WEBHOOK_MASTER_KEY
# became managed keys (ADR-0004 증보 4 D1); 45 → 46 at #3947 (GITHUB_APP_MASTER_KEY);
# 46 → 47 at #6552 (MOMO_INSTANCE_ID).
canonical_keys_from_generator() {
  {
    awk '
      /^cat >"\$ENV_FILE" <<EOF$/ { grab = 1; next }
      grab && /^EOF$/ { exit }
      grab && /^[A-Za-z_][A-Za-z0-9_]*=/ {
        key = $0
        sub(/=.*/, "", key)
        print key
      }
    ' "$ROOT/scripts/self_host_env.sh"
    printf '%s\n' 'OORT_SITE_ADDRESS' 'OORT_CSP_CONNECT_SRC'
  } | LC_ALL=C sort -u
}

claim_swapped_canonical_keys() {
  canonical_keys_from_generator | awk '
    $0 == "MOMO_INITIAL_OWNER_PASSWORD" { print "MOMO_BOOTSTRAP_CLAIM"; next }
    { print }
  '
}

assignment_keys() {
  awk -F= '/^[A-Za-z_][A-Za-z0-9_]*=/ { print $1 }' "$1" | LC_ALL=C sort -u
}

assert_no_password_key() {
  if awk 'index($0, "MOMO_INITIAL_OWNER_PASSWORD=") == 1 { found = 1 } END { exit !found }' "$1"; then
    echo "$2: password key present" >&2
    exit 1
  fi
}

assert_claim_key() {
  grep -Fxq 'MOMO_BOOTSTRAP_CLAIM=1' "$1" || {
    echo "$2: missing MOMO_BOOTSTRAP_CLAIM=1" >&2
    exit 1
  }
}

# ---------------------------------------------------------------------------
# #2760 (#1925 흡수, ADR-0122 증보 2026-11-30 칸 8) — --huddle knob contract.
# Proves off vs on env key-set equivalence, keypair generation + non-leak,
# COMPOSE_PROFILES=huddle, infra/livekit.yaml TURN template + 칸 1 shape,
# idempotent re-run, --with-agents coexistence, --public-origin CSP wiring,
# negative controls (external plaintext ws://, --platform railway --huddle,
# --compose --huddle), and sabotage RED when the knob is removed.
# ---------------------------------------------------------------------------
huddle_keys_from_generator() {
  awk '
    /^oort_huddle_env_keys\(\) \{/,/^}/ {
      while (match($0, /'\''[A-Z][A-Z0-9_]+'\''/)) {
        print substr($0, RSTART + 1, RLENGTH - 2)
        $0 = substr($0, RSTART + RLENGTH)
      }
    }
  ' "$1" | LC_ALL=C sort -u
}

assert_huddle_on_vs_off() {
  local gen_script="$1" prefix="$2"
  local off_fix on_fix off_env on_env off_keys on_keys expected_on_keys huddle_keys
  local lk_key lk_secret lk_yaml

  off_fix="$(make_fixture "${prefix}-off")"
  cp "$gen_script" "$off_fix/scripts/self_host_env.sh"
  chmod +x "$off_fix/scripts/self_host_env.sh"
  run_generator "$off_fix" "$off_fix/output" 49840 --local-build || return 1
  off_env="$off_fix/infra/rust/local.secrets.env"
  [ -f "$off_env" ] || { echo "$prefix: off env missing" >&2; return 1; }

  # Default (knob off): none of the 4 huddle keys exist, and infra/livekit.yaml is not created.
  if grep -Eq '^(MOMO_LIVEKIT_API_KEY|MOMO_LIVEKIT_API_SECRET|MOMO_LIVEKIT_URL|COMPOSE_PROFILES)=' "$off_env"; then
    echo "$prefix: knob-off env unexpectedly carries huddle/profile keys" >&2
    return 1
  fi
  if [ -e "$off_fix/infra/livekit.yaml" ]; then
    echo "$prefix: knob-off run unexpectedly created infra/livekit.yaml" >&2
    return 1
  fi

  on_fix="$(make_fixture "${prefix}-on")"
  cp "$gen_script" "$on_fix/scripts/self_host_env.sh"
  chmod +x "$on_fix/scripts/self_host_env.sh"
  run_generator "$on_fix" "$on_fix/output" 49844 --local-build --huddle || return 1
  on_env="$on_fix/infra/rust/local.secrets.env"
  [ -f "$on_env" ] || { echo "$prefix: on env missing" >&2; return 1; }

  # Key-set equivalence: on_keys == off_keys ∪ oort_huddle_env_keys, and off_keys ⊆ on_keys.
  off_keys="$TMP_ROOT/${prefix}.off.keys"
  on_keys="$TMP_ROOT/${prefix}.on.keys"
  huddle_keys="$TMP_ROOT/${prefix}.huddle.keys"
  expected_on_keys="$TMP_ROOT/${prefix}.expected-on.keys"
  assignment_keys "$off_env" >"$off_keys"
  assignment_keys "$on_env" >"$on_keys"
  huddle_keys_from_generator "$gen_script" >"$huddle_keys"
  [ "$(grep -c . "$huddle_keys")" -eq 4 ] || {
    echo "$prefix: oort_huddle_env_keys must list exactly 4 keys" >&2
    return 1
  }
  LC_ALL=C sort -u "$off_keys" "$huddle_keys" >"$expected_on_keys"
  if ! diff -u "$expected_on_keys" "$on_keys" >&2; then
    echo "$prefix: on_keys != off_keys ∪ oort_huddle_env_keys" >&2
    return 1
  fi
  if ! diff -u "$huddle_keys" <(comm -23 "$on_keys" "$off_keys") >&2; then
    echo "$prefix: on_keys - off_keys != oort_huddle_env_keys" >&2
    return 1
  fi
  if [ -n "$(comm -13 "$on_keys" "$off_keys")" ]; then
    echo "$prefix: --huddle dropped key(s) present when knob is off" >&2
    return 1
  fi

  grep -Fxq 'COMPOSE_PROFILES=huddle' "$on_env" || { echo "$prefix: missing COMPOSE_PROFILES=huddle" >&2; return 1; }
  grep -Fxq 'MOMO_LIVEKIT_URL=ws://127.0.0.1:7880' "$on_env" || { echo "$prefix: unexpected MOMO_LIVEKIT_URL" >&2; return 1; }
  lk_key="$(sed -n 's/^MOMO_LIVEKIT_API_KEY=//p' "$on_env")"
  lk_secret="$(sed -n 's/^MOMO_LIVEKIT_API_SECRET=//p' "$on_env")"
  [[ "$lk_key" =~ ^API[0-9a-f]{12}$ ]] || { echo "$prefix: bad MOMO_LIVEKIT_API_KEY format" >&2; return 1; }
  [ "${#lk_secret}" -ge 32 ] || { echo "$prefix: MOMO_LIVEKIT_API_SECRET too short" >&2; return 1; }
  if grep -Fq "$lk_key" "$on_fix/output" || grep -Fq "$lk_secret" "$on_fix/output"; then
    echo "$prefix: LiveKit credential leaked to stdout/stderr" >&2
    return 1
  fi

  # infra/livekit.yaml TURN block template + 칸 1 shape (D-H11 · D-H12 · D-H14).
  lk_yaml="$on_fix/infra/livekit.yaml"
  [ -f "$lk_yaml" ] || { echo "$prefix: --huddle did not create infra/livekit.yaml" >&2; return 1; }
  [ "$(file_mode "$lk_yaml")" = "644" ] || { echo "$prefix: infra/livekit.yaml mode is not 644" >&2; return 1; }
  grep -Fxq 'port: 7880' "$lk_yaml" || { echo "$prefix: livekit.yaml missing port: 7880" >&2; return 1; }
  grep -Fxq '  port_range_start: 50000' "$lk_yaml" || { echo "$prefix: livekit.yaml missing port_range_start: 50000" >&2; return 1; }
  grep -Fxq '  port_range_end: 50199' "$lk_yaml" || { echo "$prefix: livekit.yaml missing port_range_end: 50199" >&2; return 1; }
  grep -Fxq '  max_participants: 15' "$lk_yaml" || { echo "$prefix: livekit.yaml missing room.max_participants: 15" >&2; return 1; }
  grep -Fxq '# turn:' "$lk_yaml" || { echo "$prefix: livekit.yaml missing TURN template block" >&2; return 1; }
  grep -Fxq '#   enabled: true' "$lk_yaml" || { echo "$prefix: livekit.yaml TURN template missing enabled: true" >&2; return 1; }
  grep -Fxq '#   udp_port: 3478' "$lk_yaml" || { echo "$prefix: livekit.yaml TURN template missing udp_port: 3478" >&2; return 1; }
  grep -Fxq '#   tls_port: 5349' "$lk_yaml" || { echo "$prefix: livekit.yaml TURN template missing tls_port: 5349" >&2; return 1; }
  grep -Fxq '#   external_tls: true' "$lk_yaml" || { echo "$prefix: livekit.yaml TURN template missing external_tls: true" >&2; return 1; }
  grep -Fxq '#   deny_peer_cidrs:' "$lk_yaml" || { echo "$prefix: livekit.yaml TURN template missing deny_peer_cidrs" >&2; return 1; }
  grep -Fxq '#     - 0.0.0.0/8' "$lk_yaml" || { echo "$prefix: livekit.yaml TURN template missing 0.0.0.0/8" >&2; return 1; }
  grep -Fxq '#     - 100.64.0.0/10' "$lk_yaml" || { echo "$prefix: livekit.yaml TURN template missing 100.64.0.0/10" >&2; return 1; }
  if grep -Eq '^[[:space:]]*allow_restricted_peer_cidrs' "$lk_yaml"; then
    echo "$prefix: livekit.yaml enables allow_restricted_peer_cidrs" >&2
    return 1
  fi
}

run_huddle_knob_contract() {
  local canon_tmp real_fix real_env real_key real_secret real_jwt
  local idem_fix idem_env custom_yaml noturn_fix
  local combo_fix pub_fix pub_env neg_fix sab_strip sab_noop

  # Canonical 47-key set stays untouched (no huddle keys in heredoc).
  canon_tmp="$TMP_ROOT/huddle-canonical.keys"
  canonical_keys_from_generator >"$canon_tmp"
  if grep -Eq '^(MOMO_LIVEKIT_API_KEY|MOMO_LIVEKIT_API_SECRET|MOMO_LIVEKIT_URL|COMPOSE_PROFILES)$' "$canon_tmp"; then
    echo "--huddle leaked keys into oort_canonical_env_keys" >&2
    exit 1
  fi

  # Main positive check: off vs on key-set equivalence + TURN template.
  assert_huddle_on_vs_off "$ROOT/scripts/self_host_env.sh" huddle-main || exit 1

  # Real openssl check: key, secret, and JWT_HMAC are distinct randoms.
  real_fix="$(make_fixture huddle-real-openssl)"
  (
    cd "$real_fix"
    PATH="$(dirname -- "$(command -v openssl)"):$real_fix/fake-bin:/usr/bin:/bin" \
      MOMO_WEB_PORT=49848 MOMO_RUST_API_PORT=49849 CENT_HOST_PORT=49850 \
      bash scripts/self_host_env.sh --local-build --huddle
  ) >"$real_fix/output" 2>&1
  real_env="$real_fix/infra/rust/local.secrets.env"
  real_key="$(sed -n 's/^MOMO_LIVEKIT_API_KEY=//p' "$real_env")"
  real_secret="$(sed -n 's/^MOMO_LIVEKIT_API_SECRET=//p' "$real_env")"
  real_jwt="$(sed -n 's/^JWT_HMAC=//p' "$real_env")"
  [[ "$real_key" =~ ^API[0-9a-f]{12}$ ]] || { echo "real openssl key bad format" >&2; exit 1; }
  [ "${#real_secret}" -eq 48 ] || { echo "real openssl secret length != 48" >&2; exit 1; }
  [ "$real_key" != "$real_secret" ] || { echo "LiveKit key and secret collided" >&2; exit 1; }
  [ "$real_secret" != "$real_jwt" ] || { echo "LiveKit secret reused JWT_HMAC" >&2; exit 1; }
  if grep -Fq "$real_key" "$real_fix/output" || grep -Fq "$real_secret" "$real_fix/output"; then
    echo "real openssl LiveKit credential leaked to output" >&2
    exit 1
  fi

  # Re-run idempotency + existing env add-only + operator TURN config preservation.
  idem_fix="$TMP_ROOT/huddle-main-on"
  idem_env="$idem_fix/infra/rust/local.secrets.env"
  cp "$idem_env" "$idem_fix/env.before"
  cp "$idem_fix/infra/livekit.yaml" "$idem_fix/livekit.before"
  run_generator "$idem_fix" "$idem_fix/rerun-output" 49844 --local-build --huddle
  cmp -s "$idem_env" "$idem_fix/env.before" || { echo "--huddle re-run changed local.secrets.env" >&2; exit 1; }
  cmp -s "$idem_fix/infra/livekit.yaml" "$idem_fix/livekit.before" || { echo "--huddle re-run changed infra/livekit.yaml" >&2; exit 1; }

  # Existing active TURN block in infra/livekit.yaml is preserved verbatim.
  custom_yaml="$idem_fix/infra/livekit.yaml"
  cat >"$custom_yaml" <<'YAML'
port: 7880
turn:
  enabled: true
  domain: turn.operator.example
  udp_port: 3478
  tls_port: 5349
  external_tls: true
YAML
  cp "$custom_yaml" "$idem_fix/livekit.custom"
  run_generator "$idem_fix" "$idem_fix/rerun-custom-output" 49844 --huddle
  cmp -s "$custom_yaml" "$idem_fix/livekit.custom" || { echo "--huddle overwrote operator TURN block" >&2; exit 1; }

  # Existing infra/livekit.yaml without any turn block gets the template appended (add-only).
  noturn_fix="$(make_fixture huddle-noturn)"
  printf 'port: 7880\nlogging:\n  level: warn\n' >"$noturn_fix/infra/livekit.yaml"
  run_generator "$noturn_fix" "$noturn_fix/output" 49852 --local-build --huddle
  grep -Fxq '  level: warn' "$noturn_fix/infra/livekit.yaml" || { echo "--huddle dropped existing livekit.yaml setting" >&2; exit 1; }
  grep -Fxq '# turn:' "$noturn_fix/infra/livekit.yaml" || { echo "--huddle did not append TURN template" >&2; exit 1; }

  # Existing off-env upgraded with --huddle keeps all prior secrets and adds exact 4 keys.
  cp "$TMP_ROOT/huddle-main-off/infra/rust/local.secrets.env" "$TMP_ROOT/huddle-off.before"
  run_generator "$TMP_ROOT/huddle-main-off" "$TMP_ROOT/huddle-main-off/add-output" 49840 --huddle
  [ "$(sed -n 's/^JWT_HMAC=//p' "$TMP_ROOT/huddle-main-off/infra/rust/local.secrets.env")" = \
    "$(sed -n 's/^JWT_HMAC=//p' "$TMP_ROOT/huddle-off.before")" ] || {
    echo "--huddle maintenance rewrote JWT_HMAC" >&2
    exit 1
  }
  diff -u "$TMP_ROOT/huddle-main.expected-on.keys" <(assignment_keys "$TMP_ROOT/huddle-main-off/infra/rust/local.secrets.env") >&2

  # Coexistence with --with-agents: COMPOSE_PROFILES merges both without duplicate keys.
  combo_fix="$(make_fixture huddle-with-agents)"
  run_generator "$combo_fix" "$combo_fix/output" 49856 --local-build --with-agents --huddle
  [ "$(grep -c '^COMPOSE_PROFILES=' "$combo_fix/infra/rust/local.secrets.env")" -eq 1 ] || {
    echo "--with-agents --huddle wrote duplicate COMPOSE_PROFILES" >&2
    exit 1
  }
  case "$(sed -n 's/^COMPOSE_PROFILES=//p' "$combo_fix/infra/rust/local.secrets.env")" in
    huddle,agents|agents,huddle) ;;
    *) echo "--with-agents --huddle did not merge both profiles: $(grep '^COMPOSE_PROFILES=' "$combo_fix/infra/rust/local.secrets.env")" >&2; exit 1 ;;
  esac

  # --public-origin + MOMO_LIVEKIT_URL=wss://... adds the signal origin to OORT_CSP_CONNECT_SRC.
  pub_fix="$(make_fixture huddle-public)"
  (
    cd "$pub_fix"
    PATH="$pub_fix/fake-bin:/usr/bin:/bin" \
      MOMO_WEB_PORT=49860 MOMO_RUST_API_PORT=49861 CENT_HOST_PORT=49862 \
      MOMO_LIVEKIT_URL="wss://livekit.example.test" \
      bash scripts/self_host_env.sh --local-build --public-origin https://chat.example.test --huddle
  ) >"$pub_fix/output" 2>&1
  pub_env="$pub_fix/infra/rust/local.secrets.env"
  grep -Fxq 'MOMO_LIVEKIT_URL=wss://livekit.example.test' "$pub_env" || { echo "--public-origin --huddle lost MOMO_LIVEKIT_URL" >&2; exit 1; }
  grep -Fq 'wss://livekit.example.test' <(grep '^OORT_CSP_CONNECT_SRC=' "$pub_env") || {
    echo "--public-origin --huddle did not propagate MOMO_LIVEKIT_URL into OORT_CSP_CONNECT_SRC" >&2
    exit 1
  }

  # Negative controls: external plaintext URL, wildcard URL, --platform railway --huddle, --compose --huddle.
  neg_fix="$(make_fixture huddle-neg-ws)"
  if (
    cd "$neg_fix"
    PATH="$neg_fix/fake-bin:/usr/bin:/bin" \
      MOMO_WEB_PORT=49864 MOMO_RUST_API_PORT=49865 CENT_HOST_PORT=49866 \
      MOMO_LIVEKIT_URL="ws://livekit.example.test" \
      bash scripts/self_host_env.sh --local-build --huddle
  ) >"$neg_fix/output" 2>&1; then
    echo "external plaintext ws:// MOMO_LIVEKIT_URL unexpectedly succeeded" >&2
    exit 1
  fi
  if (
    cd "$(make_fixture huddle-neg-ip)"
    PATH="$PWD/fake-bin:/usr/bin:/bin" \
      MOMO_WEB_PORT=49868 MOMO_RUST_API_PORT=49869 CENT_HOST_PORT=49870 \
      MOMO_LIVEKIT_URL="http://203.0.113.10:7880" \
      bash scripts/self_host_env.sh --local-build --huddle
  ) >"$TMP_ROOT/huddle-neg-ip.out" 2>&1; then
    echo "external plaintext IP MOMO_LIVEKIT_URL unexpectedly succeeded" >&2
    exit 1
  fi
  if (
    cd "$(make_fixture huddle-neg-wild)"
    PATH="$PWD/fake-bin:/usr/bin:/bin" \
      MOMO_WEB_PORT=49872 MOMO_RUST_API_PORT=49873 CENT_HOST_PORT=49874 \
      MOMO_LIVEKIT_URL="wss://*.example.test" \
      bash scripts/self_host_env.sh --local-build --huddle
  ) >"$TMP_ROOT/huddle-neg-wild.out" 2>&1; then
    echo "wildcard MOMO_LIVEKIT_URL unexpectedly succeeded" >&2
    exit 1
  fi
  if run_generator "$(make_fixture huddle-neg-railway)" "$TMP_ROOT/huddle-neg-railway.out" 49876 \
    --platform railway --huddle; then
    echo "--platform railway --huddle unexpectedly succeeded" >&2
    exit 1
  fi
  if run_generator "$(make_fixture huddle-neg-railway-alias)" "$TMP_ROOT/huddle-neg-railway-alias.out" 49878 \
    --railway --huddle; then
    echo "--railway --huddle unexpectedly succeeded" >&2
    exit 1
  fi
  if run_generator "$idem_fix" "$TMP_ROOT/huddle-neg-compose.out" 49844 \
    --huddle --compose config; then
    echo "--huddle --compose unexpectedly succeeded" >&2
    exit 1
  fi

  # Sabotage RED proofs (Acceptance 3: removing the --huddle knob must turn RED).
  # (a) Remove the --huddle flag branch completely.
  sab_strip="$TMP_ROOT/self_host_env.sabotage-strip.sh"
  awk '
    /^[[:space:]]*--huddle\)$/ { skip = 1; next }
    skip && /^[[:space:]]*;;$/ { skip = 0; next }
    !skip { print }
  ' "$ROOT/scripts/self_host_env.sh" >"$sab_strip"
  if assert_huddle_on_vs_off "$sab_strip" huddle-sab-strip >/dev/null 2>&1; then
    echo "sabotage (strip --huddle flag) unexpectedly passed" >&2
    exit 1
  fi
  # (b) Keep the flag accepted as a no-op by disabling ensure_huddle_env.
  sab_noop="$TMP_ROOT/self_host_env.sabotage-noop.sh"
  sed 's/^[[:space:]]*ensure_huddle_env$/  :/' "$ROOT/scripts/self_host_env.sh" >"$sab_noop"
  if assert_huddle_on_vs_off "$sab_noop" huddle-sab-noop >/dev/null 2>&1; then
    echo "sabotage (no-op ensure_huddle_env) unexpectedly passed" >&2
    exit 1
  fi

  echo "huddle knob (#2760): off/on key-set equivalence, keypair + non-leak, COMPOSE_PROFILES=huddle, infra/livekit.yaml TURN template (칸 1), idempotency, --with-agents merge, --public-origin CSP, negative controls, and 2 knob-removal sabotages RED: PASS"
}

if [ "$HUDDLE_ONLY" -eq 1 ]; then
  run_huddle_knob_contract
  exit 0
fi

# ---------------------------------------------------------------------------
# Compose `MOMO_INSTANCE_ID` parity guard: `api` and `agent-worker` must each
# declare the exact `MOMO_INSTANCE_ID: ${MOMO_INSTANCE_ID:-}` line under
# `environment:` so both services share one installation identifier source.
# ---------------------------------------------------------------------------
check_compose_instance_id_parity() {
  local compose_file="$1"
  python3 - "$compose_file" <<'PY'
import sys

path = sys.argv[1]
lines = open(path, encoding="utf-8").read().splitlines()
expected_line = "      MOMO_INSTANCE_ID: ${MOMO_INSTANCE_ID:-}"


def service_env_lines(service: str) -> list[str]:
    header = f"  {service}:"
    try:
        start = lines.index(header)
    except ValueError as exc:
        raise SystemExit(f"compose service {service} missing in {path}") from exc
    in_env = False
    collected: list[str] = []
    for line in lines[start + 1 :]:
        if (line.startswith("  ") and len(line) > 2 and line[2].isalpha()) or (
            line and line[0].isalpha()
        ):
            break
        if line == "    environment:":
            in_env = True
            continue
        if in_env and line.startswith("    ") and len(line) > 4 and line[4].isalpha():
            in_env = False
        if in_env:
            collected.append(line)
    return collected


errors = []
for service in ("api", "agent-worker"):
    matches = [line for line in service_env_lines(service) if line == expected_line]
    if len(matches) != 1:
        errors.append(
            f"{service} must declare `{expected_line}` exactly once under environment (found {len(matches)})"
        )
if errors:
    sys.stderr.write("compose MOMO_INSTANCE_ID parity: " + "; ".join(errors) + "\n")
    sys.exit(1)
PY
}

check_compose_instance_id_parity "$ROOT/infra/rust/docker-compose.rust.yml"

compose_instance_id_sabotage() {
  local name="$1" service="$2" mode="$3"
  local broken="$TMP_ROOT/compose-instance-id-sabotage-${name}.yml"
  python3 - "$ROOT/infra/rust/docker-compose.rust.yml" "$broken" "$service" "$mode" <<'PY'
import sys

src, dst, target_service, mode = sys.argv[1:5]
lines = open(src, encoding="utf-8").read().splitlines(keepends=True)
target_header = f"  {target_service}:"
expected = "      MOMO_INSTANCE_ID: ${MOMO_INSTANCE_ID:-}"

in_target = False
in_env = False
mutated = 0
out = []
for line in lines:
    stripped = line.rstrip("\r\n")
    if stripped == target_header:
        in_target = True
        in_env = False
        out.append(line)
        continue
    if in_target and (
        (stripped.startswith("  ") and len(stripped) > 2 and stripped[2].isalpha())
        or (stripped and stripped[0].isalpha())
    ):
        in_target = False
        in_env = False
    if in_target and stripped == "    environment:":
        in_env = True
        out.append(line)
        continue
    if in_target and in_env and stripped.startswith("    ") and len(stripped) > 4 and stripped[4].isalpha():
        in_env = False
    if in_target and in_env and stripped == expected:
        mutated += 1
        if mode == "drop":
            continue
        if mode == "drift":
            out.append("      MOMO_INSTANCE_ID: ${MOMO_INSTANCE_ID:-drift}\n")
            continue
        raise SystemExit(f"unknown sabotage mode: {mode}")
    out.append(line)

if mutated != 1:
    raise SystemExit(f"sabotage {target_service}/{mode} expected 1 line, touched {mutated}")
open(dst, "w", encoding="utf-8").writelines(out)
PY
  if check_compose_instance_id_parity "$broken" 2>/dev/null; then
    echo "compose MOMO_INSTANCE_ID parity sabotage '$name' still passed — check is not load-bearing" >&2
    exit 1
  fi
}

compose_instance_id_sabotage api-dropped api drop
compose_instance_id_sabotage worker-dropped agent-worker drop
compose_instance_id_sabotage worker-drifted agent-worker drift
echo "compose MOMO_INSTANCE_ID parity: api and agent-worker declare identical MOMO_INSTANCE_ID: \${MOMO_INSTANCE_ID:-}; 3 sabotages RED"

local_fixture="$(make_fixture local)"
local_output="$local_fixture/output"
run_generator "$local_fixture" "$local_output" 49100 --local-build
grep -Fxq 'MOMO_SELF_HOST_MODE=local-build' "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_RUST_IMAGE=oort:local' "$local_fixture/infra/rust/local.secrets.env"
# #1613 — default identity stays oort / oort-pgdata so an existing volume is
# not silently replaced by a new empty name on upgrade.
grep -Fxq 'COMPOSE_PROJECT_NAME=oort' "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'DB_VOLUME_NAME=oort-pgdata' "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_MIGRATE_ENV=development' "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_PITR_EVIDENCE_REQUIRED=0' "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_PITR_BOOTSTRAP_EMPTY=0' "$local_fixture/infra/rust/local.secrets.env"
test "$(file_mode "$local_fixture/infra/rust/local.secrets.env")" = "600"
# #1534 — the instance-operator declaration. An env that names a first owner but
# no operator produces a stack whose AI-연결 surface is 403 for that very owner,
# which is what made "설치 → 첫 에이전트 응답" unreachable (#1526 F1).
grep -Fxq 'PLATFORM_ADMIN_EMAILS=owner@oort.local' "$local_fixture/infra/rust/local.secrets.env"
test "$(sed -n 's/^PLATFORM_ADMIN_EMAILS=//p' "$local_fixture/infra/rust/local.secrets.env")" \
   = "$(sed -n 's/^MOMO_INITIAL_OWNER_EMAIL=//p' "$local_fixture/infra/rust/local.secrets.env")"
# #1607 — packaged Tauri origins. REST CORS is comma-separated; Centrifugo
# v6 env is space-separated. Both knobs must carry the two desktop origins
# or login works and realtime 403s (or the reverse).
grep -Fxq 'MOMO_CORS_ALLOWED_ORIGINS=tauri://localhost,http://tauri.localhost' \
  "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49100 http://127.0.0.1:49100 tauri://localhost http://tauri.localhost' \
  "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_CENTRIFUGO_WS_URL=same-origin' "$local_fixture/infra/rust/local.secrets.env"
# #1926 — without --public-origin the public-edge keys stay absent.
if grep -q '^OORT_SITE_ADDRESS=' "$local_fixture/infra/rust/local.secrets.env"; then
  echo "local-build wrote OORT_SITE_ADDRESS without --public-origin" >&2
  exit 1
fi
if grep -q '^OORT_CSP_CONNECT_SRC=' "$local_fixture/infra/rust/local.secrets.env"; then
  echo "local-build wrote OORT_CSP_CONNECT_SRC without --public-origin" >&2
  exit 1
fi
# #1696 / ADR-0169 — self-host default archive is a named local volume, not
# stub (boot-refused in staging) and not Google SA.
grep -Fxq 'MOMO_DRIVE_ARCHIVE_BACKEND=local' "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_DRIVE_LOCAL_DIR=/var/lib/oort/drive' "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=same-origin' \
  "$local_fixture/infra/rust/local.secrets.env"
grep -Fxq 'DRIVE_VOLUME_NAME=oort-drive' "$local_fixture/infra/rust/local.secrets.env"
# #1856 — local huddle advertises loopback. New files only.
grep -Fxq 'MOMO_LIVEKIT_NODE_IP=127.0.0.1' "$local_fixture/infra/rust/local.secrets.env"
# #2263 — new env opens hosted Agent Port delivery. Exact lowercase true.
grep -Fxq 'MOMO_HOSTED_DELIVERY_ENABLED=true' "$local_fixture/infra/rust/local.secrets.env"
grep -Fq 'scripts/self_host_env.sh --compose' "$local_output"
grep -Fq 'production 백업/PITR가 아니다' "$local_output"
grep -Fq -- 'up -d --build --wait' "$local_output"
if grep -Fq -- '--pull missing' "$local_output"; then
  echo "local-build output unexpectedly contains pull-only argv" >&2
  exit 1
fi

# An existing local database must not be silently switched to a published image.
local_before="$(hash_file "$local_fixture/infra/rust/local.secrets.env")"
if run_generator "$local_fixture" "$local_fixture/mismatch-output" 49100 --published-image "$GOOD_DIGEST"; then
  echo "mode switch over an existing env unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq 'local-build 모드' "$local_fixture/mismatch-output"
test "$local_before" = "$(hash_file "$local_fixture/infra/rust/local.secrets.env")"

published_fixture="$(make_fixture published)"
published_output="$published_fixture/output"
run_generator "$published_fixture" "$published_output" 49200 --published-image "$GOOD_DIGEST"
grep -Fxq 'MOMO_SELF_HOST_MODE=published-digest' "$published_fixture/infra/rust/local.secrets.env"
grep -Fxq "MOMO_RUST_IMAGE=$GOOD_DIGEST" "$published_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_LIVEKIT_NODE_IP=127.0.0.1' "$published_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_HOSTED_DELIVERY_ENABLED=true' "$published_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_CORS_ALLOWED_ORIGINS=tauri://localhost,http://tauri.localhost' \
  "$published_fixture/infra/rust/local.secrets.env"
grep -Fxq 'CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49200 http://127.0.0.1:49200 tauri://localhost http://tauri.localhost' \
  "$published_fixture/infra/rust/local.secrets.env"
grep -Fq -- 'up -d --pull missing --wait' "$published_output"
grep -Fq 'scripts/self_host_env.sh --compose' "$published_output"
if grep -Fq -- '--build' "$published_output"; then
  echo "published-digest output unexpectedly contains --build" >&2
  exit 1
fi

# Re-reading the same pinned env is idempotent and prints the pull-only command.
run_generator "$published_fixture" "$published_fixture/rerun-output" 49200 --published-image "$GOOD_DIGEST"
grep -Fq -- 'up -d --pull missing --wait' "$published_fixture/rerun-output"
published_password="$(sed -n 's/^MOMO_INITIAL_OWNER_PASSWORD=//p' "$published_fixture/infra/rust/local.secrets.env")"
test -n "$published_password"
if grep -Fq "$published_password" "$published_fixture/rerun-output"; then
  echo "existing owner password leaked to stdout" >&2
  exit 1
fi

# Ambient Compose interpolation must not replace the generated env authority.
override_fixture="$(make_fixture ambient-image-override)"
(
  export MOMO_RUST_IMAGE=busybox:latest
  run_generator "$override_fixture" "$override_fixture/output" 49250 \
    --published-image "$GOOD_DIGEST"
)
grep -Fxq "MOMO_RUST_IMAGE=$GOOD_DIGEST" "$override_fixture/infra/rust/local.secrets.env"
grep -Fq 'scripts/self_host_env.sh --compose' "$override_fixture/output"

# Compose itself, not a fake/string fixture, must resolve the exact generated
# secret/URL/port/project/image values even when every category has an ambient
# collision. COMPOSE_FILE/PROFILE/ENV_FILES controls must not add another
# config source. Docker daemon/context variables remain available by design.
real_config="$published_fixture/real-compose.json"
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "local prerequisite missing: the docker CLI with the compose v2 plugin (only \`docker compose config\` renders here; no container starts)" >&2
  exit 1
fi
real_docker_dir="$(dirname -- "$(command -v docker)")"
ambient_marker="review-ambient-secret-marker"
(
  cd "$published_fixture"
  PATH="$real_docker_dir:/usr/bin:/bin" \
    JWT_HMAC="$ambient_marker" \
    MOMO_APP_DATABASE_URL="postgres://$ambient_marker@invalid/momo" \
    MOMO_CENTRIFUGO_WS_URL="wss://$ambient_marker.invalid/connection" \
    MOMO_WEB_PORT=59990 MOMO_RUST_API_PORT=59991 CENT_HOST_PORT=59992 \
    MOMO_RUST_IMAGE=busybox:latest MOMO_CADDY_IMAGE=busybox:latest \
    PROVIDER_LINK_MASTER_KEY="$ambient_marker" OORT_MODEL_VAULT_ENV_FILE=/does/not/exist \
    MOMO_INSTANCE_ID="$ambient_marker" \
    COMPOSE_PROJECT_NAME=ambient-project COMPOSE_FILE=/does/not/exist \
    COMPOSE_ENV_FILES=/also/missing COMPOSE_PROFILES=ambient-profile \
    bash scripts/self_host_env.sh --compose config --format json
) >"$real_config" 2>"$published_fixture/real-compose.stderr"
expected_jwt="$(sed -n 's/^JWT_HMAC=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_db_url="$(sed -n 's/^MOMO_APP_DATABASE_URL=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_ws_url="$(sed -n 's/^MOMO_CENTRIFUGO_WS_URL=//p' "$published_fixture/infra/rust/local.secrets.env")"
# Check the effective environment. The operator allow-list belongs to
# the API and only the worker may receive the private file's value.
expected_operator="$(sed -n 's/^PLATFORM_ADMIN_EMAILS=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_master_key="$(sed -n 's/^PROVIDER_LINK_MASTER_KEY=//p' "$published_fixture/infra/rust/local.secrets.env.model.secrets.env")"
expected_instance_id="$(sed -n 's/^MOMO_INSTANCE_ID=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_cors="$(sed -n 's/^MOMO_CORS_ALLOWED_ORIGINS=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_centrifugo="$(sed -n 's/^CENTRIFUGO_ALLOWED_ORIGINS=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_drive_backend="$(sed -n 's/^MOMO_DRIVE_ARCHIVE_BACKEND=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_drive_dir="$(sed -n 's/^MOMO_DRIVE_LOCAL_DIR=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_drive_base="$(sed -n 's/^MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=//p' "$published_fixture/infra/rust/local.secrets.env")"
expected_drive_volume="$(sed -n 's/^DRIVE_VOLUME_NAME=//p' "$published_fixture/infra/rust/local.secrets.env")"
test -n "$expected_operator"
test -n "$expected_master_key"
test -n "$expected_instance_id"
test "$expected_cors" = "tauri://localhost,http://tauri.localhost"
test "$expected_centrifugo" = "http://localhost:49200 http://127.0.0.1:49200 tauri://localhost http://tauri.localhost"
test "$expected_drive_backend" = "local"
test "$expected_drive_dir" = "/var/lib/oort/drive"
test "$expected_drive_base" = "same-origin"
test "$expected_drive_volume" = "oort-drive"
jq -e \
  --arg image "$GOOD_DIGEST" \
  --arg jwt "$expected_jwt" \
  --arg db "$expected_db_url" \
  --arg ws "$expected_ws_url" \
  --arg operator "$expected_operator" \
  --arg master "$expected_master_key" \
  --arg instance_id "$expected_instance_id" \
  --arg cors "$expected_cors" \
  --arg centrifugo "$expected_centrifugo" \
  --arg drive_backend "$expected_drive_backend" \
  --arg drive_dir "$expected_drive_dir" \
  --arg drive_base "$expected_drive_base" \
  --arg drive_volume "$expected_drive_volume" '
    .name == "oort" and
    .services.api.image == $image and
    .services.api.environment.JWT_HMAC == $jwt and
    .services.api.environment.DATABASE_URL == $db and
    .services.api.environment.MOMO_CENTRIFUGO_WS_URL == $ws and
    .services.migrate.environment.MOMO_ENV == "development" and
    .services.migrate.environment.MOMO_PITR_EVIDENCE_REQUIRED == "0" and
    .services.migrate.environment.MOMO_PITR_BOOTSTRAP_EMPTY == "0" and
    .services.api.environment.PLATFORM_ADMIN_EMAILS == $operator and
    ([.services | to_entries[] | select((.value.environment // {}) | has("PROVIDER_LINK_MASTER_KEY")) | .key] == ["agent-worker"]) and
    .services.api.environment.MOMO_INSTANCE_ID == $instance_id and
    .services.api.environment.MOMO_CORS_ALLOWED_ORIGINS == $cors and
    .services["agent-worker"].environment.PROVIDER_LINK_MASTER_KEY == $master and
    .services["agent-worker"].environment.MOMO_INSTANCE_ID == $instance_id and
    (.services.api.environment | has("GITHUB_APP_MASTER_KEY")) and
    (.services["agent-worker"].environment.GITHUB_APP_MASTER_KEY == .services.api.environment.GITHUB_APP_MASTER_KEY) and
    ([.services | to_entries[] | select(.key != "api" and .key != "agent-worker") | select(.value.environment | type == "object") | select(.value.environment | has("GITHUB_APP_MASTER_KEY"))] | length == 0) and
    .services.centrifugo.environment.CENTRIFUGO_CLIENT_ALLOWED_ORIGINS == $centrifugo and
    .services.api.environment.MOMO_DRIVE_ARCHIVE_BACKEND == $drive_backend and
    .services.api.environment.MOMO_DRIVE_LOCAL_DIR == $drive_dir and
    .services.api.environment.MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL == $drive_base and
    .volumes["drive-archive"].name == $drive_volume and
    .services["drive-init"].image == $image and
    .services.web.image == "caddy:2-alpine" and
    .services.web.ports[0].published == "49200" and
    .services.api.ports[0].published == "49201" and
    .services.centrifugo.ports[0].published == "49202"
  ' "$real_config" >/dev/null
if grep -Fq "$ambient_marker" "$real_config" "$published_fixture/real-compose.stderr"; then
  echo "ambient Compose value reached rendered output or diagnostics" >&2
  exit 1
fi
real_images="$(jq -r '.services[].image' "$real_config")"
real_count="$(printf '%s\n' "$real_images" | awk -v expected="$GOOD_DIGEST" '
  $0 == expected { count += 1 }
  END { print count + 0 }
')"
# rust image services on rust.yml + local.override.yml:
# runtime-roles migrate api relay webhook-sender agent-worker web-init drive-init
test "$real_count" -eq 8

# Caller argv cannot add a second config source or replace canonical
# env/project/profile authority. A literal service-command argument with the
# same spelling remains possible after an explicit `--` delimiter.
for bypass in \
  '-f /tmp/evil.yml config' \
  '-f/tmp/evil.yml config' \
  '-pevil config' \
  'config --file=/tmp/evil.yml' \
  'config --env-file=/tmp/evil.env' \
  'config --project-name=evil' \
  'config --project-directory=/tmp' \
  'config --profile=evil' \
  'config --all-resources' \
  'config --ansi=never' \
  'up --compatibility' \
  'up --dry-run' \
  'up --parallel=1' \
  'up --progress=plain'; do
  bypass_output="$published_fixture/bypass-$(printf '%s' "$bypass" | tr -c 'A-Za-z0-9' '_')"
  # Deliberate word splitting models shell argv from the fixed test literals.
  # shellcheck disable=SC2086
  if run_generator "$published_fixture" "$bypass_output" 49200 --compose $bypass; then
    echo "compose config-source bypass unexpectedly succeeded: $bypass" >&2
    exit 1
  fi
  grep -Eq '허용된 compose subcommand|canonical env/file/project/profile' "$bypass_output"
done
run_generator "$published_fixture" "$published_fixture/service-argv-output" 49200 \
  --compose run --rm migrate -- --file literal-service-argument

docker_env_trace="$published_fixture/docker-env.trace"
DOCKER_HOST='unix:///review-preserved.sock' \
DOCKER_CONTEXT='review-preserved-context' \
DOCKER_CONFIG='/review/preserved/config' \
SELF_HOST_DOCKER_ENV_TRACE="$docker_env_trace" \
  run_generator "$published_fixture" "$published_fixture/docker-env-output" 49200 \
    --compose ps
grep -Fxq 'DOCKER_HOST=unix:///review-preserved.sock' "$docker_env_trace"
grep -Fxq 'DOCKER_CONTEXT=review-preserved-context' "$docker_env_trace"
grep -Fxq 'DOCKER_CONFIG=/review/preserved/config' "$docker_env_trace"

invalid_fixture="$(make_fixture invalid)"
if run_generator "$invalid_fixture" "$invalid_fixture/output" 49300 \
  --published-image ghcr.io/yeomyeonggeori/oort:latest; then
  echo "mutable published tag unexpectedly succeeded" >&2
  exit 1
fi
test ! -e "$invalid_fixture/infra/rust/local.secrets.env"
grep -Fq '@sha256:<64 lowercase hex>' "$invalid_fixture/output"

# Validation must cover the complete argument, not just a valid first line.
# Otherwise the second line is written verbatim into the generated env file.
injection_fixture="$(make_fixture newline-injection)"
injected_image="$GOOD_DIGEST"$'\n''MOMO_SELF_HOST_MODE=local-build'
if run_generator "$injection_fixture" "$injection_fixture/output" 49350 \
  --published-image "$injected_image"; then
  echo "newline-injected published ref unexpectedly succeeded" >&2
  exit 1
fi
test ! -e "$injection_fixture/infra/rust/local.secrets.env"
grep -Fq 'LF/CR' "$injection_fixture/output"

local_injection_fixture="$(make_fixture local-newline-injection)"
if (
  cd "$local_injection_fixture"
  PATH="$local_injection_fixture/fake-bin:/usr/bin:/bin" \
    MOMO_WEB_PORT=49360 MOMO_RUST_API_PORT=49361 CENT_HOST_PORT=49362 \
    MOMO_RUST_IMAGE=$'oort:local\nMOMO_SELF_HOST_MODE=published-digest' \
    bash scripts/self_host_env.sh --local-build
) >"$local_injection_fixture/output" 2>&1; then
  echo "newline-injected local ref unexpectedly succeeded" >&2
  exit 1
fi
test ! -e "$local_injection_fixture/infra/rust/local.secrets.env"
grep -Fq 'LF/CR' "$local_injection_fixture/output"

# Every external env-file scalar shares the same record-separator guard. The
# secret value itself must not be copied into diagnostics.
secret_injection_fixture="$(make_fixture secret-newline-injection)"
secret_marker="review-secret-marker"
if (
  MOMO_INITIAL_OWNER_PASSWORD="$secret_marker"$'\n''MOMO_RUST_IMAGE=busybox:latest' \
    run_generator "$secret_injection_fixture" "$secret_injection_fixture/output" 49370 --local-build
); then
  echo "newline-injected owner password unexpectedly succeeded" >&2
  exit 1
fi
test ! -e "$secret_injection_fixture/infra/rust/local.secrets.env"
if grep -Fq "$secret_marker" "$secret_injection_fixture/output"; then
  echo "rejected owner password leaked to diagnostics" >&2
  exit 1
fi

cr_injection_fixture="$(make_fixture secret-cr-injection)"
if (
  MOMO_INITIAL_OWNER_PASSWORD=$'normal\rMOMO_RUST_IMAGE=busybox:latest' \
    run_generator "$cr_injection_fixture" "$cr_injection_fixture/output" 49380 --local-build
); then
  echo "CR-injected owner password unexpectedly succeeded" >&2
  exit 1
fi
test ! -e "$cr_injection_fixture/infra/rust/local.secrets.env"

# Compose dotenv metacharacters are not record separators, but they still
# expand, quote, escape, or comment the credential. Reject them before writing
# and never repeat the rejected secret in diagnostics.
metachar_index=0
for bad_password in \
  "review-${DOTENV_DOLLAR}JWT_HMAC" \
  'review secret value' \
  'review#comment-value' \
  'review-"quoted"-value' \
  "review-'single'-value" \
  'review-\backslash-value'; do
  metachar_index=$((metachar_index + 1))
  metachar_fixture="$(make_fixture "password-metachar-$metachar_index")"
  if MOMO_INITIAL_OWNER_PASSWORD="$bad_password" \
    run_generator "$metachar_fixture" "$metachar_fixture/output" "$((49410 + metachar_index * 3))" --local-build; then
    echo "dotenv metacharacter password unexpectedly succeeded" >&2
    exit 1
  fi
  test ! -e "$metachar_fixture/infra/rust/local.secrets.env"
  grep -Fq 'dotenv-safe literal' "$metachar_fixture/output"
  if grep -Fq "$bad_password" "$metachar_fixture/output"; then
    echo "rejected metacharacter password leaked to diagnostics" >&2
    exit 1
  fi
done

email_fixture="$(make_fixture email-metachar)"
bad_email="owner-${DOTENV_DOLLAR}JWT_HMAC@oort.local"
if MOMO_INITIAL_OWNER_EMAIL="$bad_email" \
  run_generator "$email_fixture" "$email_fixture/output" 49430 --local-build; then
  echo "dotenv metacharacter email unexpectedly succeeded" >&2
  exit 1
fi
test ! -e "$email_fixture/infra/rust/local.secrets.env"
grep -Fq 'dotenv-safe 소문자 이메일' "$email_fixture/output"
if grep -Fq "$bad_email" "$email_fixture/output"; then
  echo "rejected metacharacter email leaked to diagnostics" >&2
  exit 1
fi

# Safe custom credentials round-trip byte-for-byte; already-existing files get
# the same validation instead of being grandfathered into an unsafe render.
safe_fixture="$(make_fixture safe-custom-credential)"
safe_email='owner+review@oort.local'
safe_password='Safe-Alpha_123!@%=,.:/+~'
MOMO_INITIAL_OWNER_EMAIL="$safe_email" MOMO_INITIAL_OWNER_PASSWORD="$safe_password" \
  run_generator "$safe_fixture" "$safe_fixture/output" 49440 --local-build
grep -Fxq "MOMO_INITIAL_OWNER_EMAIL=$safe_email" "$safe_fixture/infra/rust/local.secrets.env"
grep -Fxq "MOMO_INITIAL_OWNER_PASSWORD=$safe_password" "$safe_fixture/infra/rust/local.secrets.env"

existing_unsafe_fixture="$(make_fixture existing-unsafe-credential)"
run_generator "$existing_unsafe_fixture" "$existing_unsafe_fixture/first-output" 49450 --local-build
existing_unsafe_marker="existing-${DOTENV_DOLLAR}JWT_HMAC-secret-marker"
awk -v replacement="MOMO_INITIAL_OWNER_PASSWORD=$existing_unsafe_marker" '
  /^MOMO_INITIAL_OWNER_PASSWORD=/ { print replacement; next }
  { print }
' "$existing_unsafe_fixture/infra/rust/local.secrets.env" >"$existing_unsafe_fixture/replacement.env"
mv "$existing_unsafe_fixture/replacement.env" "$existing_unsafe_fixture/infra/rust/local.secrets.env"
if run_generator "$existing_unsafe_fixture" "$existing_unsafe_fixture/rerun-output" 49450 --local-build; then
  echo "existing dotenv-unsafe credential unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq 'dotenv-safe literal' "$existing_unsafe_fixture/rerun-output"
if grep -Fq "$existing_unsafe_marker" "$existing_unsafe_fixture/rerun-output"; then
  echo "existing unsafe credential leaked to diagnostics" >&2
  exit 1
fi

# An already-poisoned env must be rejected by exact-once parsing. Compose uses
# the last duplicate, so validating only the first value is not a boundary.
duplicate_fixture="$(make_fixture duplicate-image-key)"
run_generator "$duplicate_fixture" "$duplicate_fixture/first-output" 49390 \
  --published-image "$GOOD_DIGEST"
printf '%s\n' 'MOMO_RUST_IMAGE=busybox:latest' >>"$duplicate_fixture/infra/rust/local.secrets.env"
duplicate_before="$(hash_file "$duplicate_fixture/infra/rust/local.secrets.env")"
if run_generator "$duplicate_fixture" "$duplicate_fixture/output" 49390 \
  --published-image "$GOOD_DIGEST"; then
  echo "duplicate critical image key unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '중복 env 키' "$duplicate_fixture/output"
test "$duplicate_before" = "$(hash_file "$duplicate_fixture/infra/rust/local.secrets.env")"

# #1856 — the same exact-once guard rejects a duplicated node_ip line.
duplicate_nodeip_fixture="$(make_fixture duplicate-node-ip-key)"
run_generator "$duplicate_nodeip_fixture" "$duplicate_nodeip_fixture/first-output" 49392 \
  --local-build
printf '%s\n' 'MOMO_LIVEKIT_NODE_IP=10.0.0.1' >>"$duplicate_nodeip_fixture/infra/rust/local.secrets.env"
duplicate_nodeip_before="$(hash_file "$duplicate_nodeip_fixture/infra/rust/local.secrets.env")"
if run_generator "$duplicate_nodeip_fixture" "$duplicate_nodeip_fixture/output" 49392 \
  --local-build; then
  echo "duplicate MOMO_LIVEKIT_NODE_IP unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '중복 env 키' "$duplicate_nodeip_fixture/output"
test "$duplicate_nodeip_before" = "$(hash_file "$duplicate_nodeip_fixture/infra/rust/local.secrets.env")"

# #1856 — an env written before the knob existed is left alone. Unlike
# PLATFORM_ADMIN_EMAILS this is not a repair key: backfilling 127.0.0.1 onto
# a LAN/remote install would advertise the wrong ICE candidate.
legacy_nodeip_fixture="$(make_fixture legacy-node-ip)"
run_generator "$legacy_nodeip_fixture" "$legacy_nodeip_fixture/first-output" 49394 \
  --local-build
legacy_nodeip_env="$legacy_nodeip_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_LIVEKIT_NODE_IP=127.0.0.1' "$legacy_nodeip_env"
awk 'index($0, "MOMO_LIVEKIT_NODE_IP=") != 1 { print }' \
  "$legacy_nodeip_env" >"$legacy_nodeip_fixture/stripped.env"
mv "$legacy_nodeip_fixture/stripped.env" "$legacy_nodeip_env"
if grep -q '^MOMO_LIVEKIT_NODE_IP=' "$legacy_nodeip_env"; then
  echo "fixture setup failed: MOMO_LIVEKIT_NODE_IP still present" >&2
  exit 1
fi
legacy_nodeip_before="$(hash_file "$legacy_nodeip_env")"
run_generator "$legacy_nodeip_fixture" "$legacy_nodeip_fixture/rerun-output" 49394 \
  --local-build
if grep -q '^MOMO_LIVEKIT_NODE_IP=' "$legacy_nodeip_env"; then
  echo "existing env was backfilled with MOMO_LIVEKIT_NODE_IP" >&2
  exit 1
fi
test "$legacy_nodeip_before" = "$(hash_file "$legacy_nodeip_env")"
grep -Fq '이미 있다' "$legacy_nodeip_fixture/rerun-output"

# #2263 — an env written before the hosted-delivery line existed is left
# alone. Unlike PLATFORM_ADMIN_EMAILS this is not a repair key: backfilling
# `true` onto an operator who closed the gate would open mention routing
# they did not ask for.
legacy_hosted_fixture="$(make_fixture legacy-hosted-delivery)"
run_generator "$legacy_hosted_fixture" "$legacy_hosted_fixture/first-output" 49396 \
  --local-build
legacy_hosted_env="$legacy_hosted_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_HOSTED_DELIVERY_ENABLED=true' "$legacy_hosted_env"
awk 'index($0, "MOMO_HOSTED_DELIVERY_ENABLED=") != 1 { print }' \
  "$legacy_hosted_env" >"$legacy_hosted_fixture/stripped.env"
mv "$legacy_hosted_fixture/stripped.env" "$legacy_hosted_env"
if grep -q '^MOMO_HOSTED_DELIVERY_ENABLED=' "$legacy_hosted_env"; then
  echo "fixture setup failed: MOMO_HOSTED_DELIVERY_ENABLED still present" >&2
  exit 1
fi
legacy_hosted_before="$(hash_file "$legacy_hosted_env")"
legacy_hosted_secrets_before="$(grep -E '^(JWT_HMAC|PROVIDER_LINK_MASTER_KEY|MOMO_APP_POSTGRES_PASSWORD|MOMO_INITIAL_OWNER_PASSWORD)=' "$legacy_hosted_env")"
run_generator "$legacy_hosted_fixture" "$legacy_hosted_fixture/rerun-output" 49396 \
  --local-build
if grep -q '^MOMO_HOSTED_DELIVERY_ENABLED=' "$legacy_hosted_env"; then
  echo "existing env was backfilled with MOMO_HOSTED_DELIVERY_ENABLED" >&2
  exit 1
fi
test "$legacy_hosted_before" = "$(hash_file "$legacy_hosted_env")"
test "$legacy_hosted_secrets_before" = "$(grep -E '^(JWT_HMAC|PROVIDER_LINK_MASTER_KEY|MOMO_APP_POSTGRES_PASSWORD|MOMO_INITIAL_OWNER_PASSWORD)=' "$legacy_hosted_env")"
grep -Fq '이미 있다' "$legacy_hosted_fixture/rerun-output"

# #2263 sabotage — dropping the key from a fresh env must make the
# happy-path assertion RED, or the grep is not load-bearing.
hosted_sabotage="$TMP_ROOT/hosted-sabotage.env"
awk 'index($0, "MOMO_HOSTED_DELIVERY_ENABLED=") != 1 { print }' \
  "$local_fixture/infra/rust/local.secrets.env" >"$hosted_sabotage"
if grep -Fxq 'MOMO_HOSTED_DELIVERY_ENABLED=true' "$hosted_sabotage"; then
  echo "sabotage (drop MOMO_HOSTED_DELIVERY_ENABLED) still matched true — assertion is not load-bearing" >&2
  exit 1
fi

# #6564 — work-item handoff notifications switch: ships OFF (commented hint only,
# not an active key), stays off on re-run, accepts lowercase `true` when opted in,
# rejects duplicate lines, and matches the compose api passthrough line.
grep -Fxq '# MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true' "$local_fixture/infra/rust/local.secrets.env"
if grep -q '^MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=' "$local_fixture/infra/rust/local.secrets.env"; then
  echo "fresh env unexpectedly enabled MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED" >&2
  exit 1
fi
grep -Eq '^[[:space:]]*MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED:[[:space:]]*\$\{MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED:-\}[[:space:]]*$' \
  "$local_fixture/infra/rust/docker-compose.rust.yml"
# #8071 — the same for the switch that makes work items from runs.
grep -Fxq '# MOMO_WORK_ITEM_FROM_RUN_ENABLED=true' "$local_fixture/infra/rust/local.secrets.env"
if grep -q '^MOMO_WORK_ITEM_FROM_RUN_ENABLED=' "$local_fixture/infra/rust/local.secrets.env"; then
  echo "fresh env unexpectedly enabled MOMO_WORK_ITEM_FROM_RUN_ENABLED" >&2
  exit 1
fi
handoff_optin_fixture="$(make_fixture handoff-optin)"
run_generator "$handoff_optin_fixture" "$handoff_optin_fixture/init-output" 49398 --local-build
handoff_optin_env="$handoff_optin_fixture/infra/rust/local.secrets.env"
printf 'MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true\n' >>"$handoff_optin_env"
run_generator "$handoff_optin_fixture" "$handoff_optin_fixture/rerun-output" 49398 --local-build
grep -Fxq 'MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true' "$handoff_optin_env"
printf 'MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true\n' >>"$handoff_optin_env"
if run_generator "$handoff_optin_fixture" "$handoff_optin_fixture/dup-output" 49398 --local-build; then
  echo "duplicate MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED unexpectedly succeeded" >&2
  exit 1
fi

# Reject arithmetic expressions before Bash arithmetic or /dev/tcp sees them.
port_fixture="$(make_fixture malicious-port)"
port_marker="$port_fixture/arithmetic-executed"
if (
  cd "$port_fixture"
  PATH="$port_fixture/fake-bin:/usr/bin:/bin" \
    MOMO_WEB_PORT="1+\$(touch $port_marker)" \
    MOMO_RUST_API_PORT=49401 CENT_HOST_PORT=49402 \
    bash scripts/self_host_env.sh --local-build
) >"$port_fixture/output" 2>&1; then
  echo "arithmetic-expression port unexpectedly succeeded" >&2
  exit 1
fi
test ! -e "$port_marker"
test ! -e "$port_fixture/infra/rust/local.secrets.env"
grep -Fq 'ASCII 10진수' "$port_fixture/output"

# #1534 — an env written before the operator line existed. The generator adds
# that one line on the next run and rotates NOTHING: a regenerated secret would
# desynchronise from the role password already inside a migrated database, which
# is the whole reason this file is never rewritten.
repair_fixture="$(make_fixture operator-allowlist-repair)"
run_generator "$repair_fixture" "$repair_fixture/first-output" 49460 --local-build
repair_env="$repair_fixture/infra/rust/local.secrets.env"
grep -Fxq 'PLATFORM_ADMIN_EMAILS=owner@oort.local' "$repair_env"
grep -v '^PLATFORM_ADMIN_EMAILS=' "$repair_env" >"$repair_fixture/stripped.env"
mv "$repair_fixture/stripped.env" "$repair_env"
if grep -q '^PLATFORM_ADMIN_EMAILS=' "$repair_env"; then
  echo "fixture setup failed: allow-list line still present" >&2
  exit 1
fi
repair_secrets_before="$(grep -E '^(JWT_HMAC|PROVIDER_LINK_MASTER_KEY|MOMO_APP_POSTGRES_PASSWORD|MOMO_INITIAL_OWNER_PASSWORD)=' "$repair_env")"
run_generator "$repair_fixture" "$repair_fixture/repair-output" 49460 --local-build
grep -Fxq 'PLATFORM_ADMIN_EMAILS=owner@oort.local' "$repair_env"
test "$repair_secrets_before" = "$(grep -E '^(JWT_HMAC|PROVIDER_LINK_MASTER_KEY|MOMO_APP_POSTGRES_PASSWORD|MOMO_INITIAL_OWNER_PASSWORD)=' "$repair_env")"
grep -Fq 'PLATFORM_ADMIN_EMAILS' "$repair_fixture/repair-output"
# Idempotent: a second run neither duplicates the key nor trips the
# duplicate-key guard the next invocation runs first.
run_generator "$repair_fixture" "$repair_fixture/repair-output-2" 49460 --local-build
test "$(grep -c '^PLATFORM_ADMIN_EMAILS=' "$repair_env")" = "1"

# The repair also fires on the `--compose` path, and that path's stdout is a
# machine surface the generator itself parses (`config --images`). A notice
# printed there would be read as a rendered image line.
grep -v '^PLATFORM_ADMIN_EMAILS=' "$repair_env" >"$repair_fixture/stripped-again.env"
mv "$repair_fixture/stripped-again.env" "$repair_env"
(
  cd "$repair_fixture"
  PATH="$repair_fixture/fake-bin:/usr/bin:/bin" \
    bash scripts/self_host_env.sh --compose config --images
) >"$repair_fixture/images.stdout" 2>"$repair_fixture/images.stderr"
grep -Fxq 'PLATFORM_ADMIN_EMAILS=owner@oort.local' "$repair_env"
if grep -Fq 'PLATFORM_ADMIN_EMAILS' "$repair_fixture/images.stdout"; then
  echo "allow-list repair notice reached the machine-parsed --compose stdout" >&2
  exit 1
fi
grep -Fq 'PLATFORM_ADMIN_EMAILS' "$repair_fixture/images.stderr"
test "$(sort -u "$repair_fixture/images.stdout")" = "oort:local"

# A value somebody chose is never overwritten — including a deliberately empty
# one, which is the only way to say "close these surfaces on this instance".
custom_fixture="$(make_fixture operator-allowlist-custom)"
run_generator "$custom_fixture" "$custom_fixture/first-output" 49470 --local-build
custom_env="$custom_fixture/infra/rust/local.secrets.env"
awk '/^PLATFORM_ADMIN_EMAILS=/ { print "PLATFORM_ADMIN_EMAILS=a@example.com,b@example.com"; next } { print }' \
  "$custom_env" >"$custom_fixture/custom.env"
mv "$custom_fixture/custom.env" "$custom_env"
run_generator "$custom_fixture" "$custom_fixture/custom-output" 49470 --local-build
grep -Fxq 'PLATFORM_ADMIN_EMAILS=a@example.com,b@example.com' "$custom_env"
test "$(grep -c '^PLATFORM_ADMIN_EMAILS=' "$custom_env")" = "1"

# #1607 — an env written before the desktop CORS line existed. Same add-only
# rule as PLATFORM_ADMIN_EMAILS: secrets do not rotate, a chosen value
# (including empty) is never overwritten, and --compose stdout stays a
# machine surface.
cors_repair_fixture="$(make_fixture desktop-cors-allowlist-repair)"
run_generator "$cors_repair_fixture" "$cors_repair_fixture/first-output" 49480 --local-build
cors_repair_env="$cors_repair_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_CORS_ALLOWED_ORIGINS=tauri://localhost,http://tauri.localhost' "$cors_repair_env"
grep -v '^MOMO_CORS_ALLOWED_ORIGINS=' "$cors_repair_env" >"$cors_repair_fixture/stripped.env"
mv "$cors_repair_fixture/stripped.env" "$cors_repair_env"
if grep -q '^MOMO_CORS_ALLOWED_ORIGINS=' "$cors_repair_env"; then
  echo "fixture setup failed: CORS allow-list line still present" >&2
  exit 1
fi
cors_secrets_before="$(grep -E '^(JWT_HMAC|PROVIDER_LINK_MASTER_KEY|MOMO_APP_POSTGRES_PASSWORD|MOMO_INITIAL_OWNER_PASSWORD)=' "$cors_repair_env")"
run_generator "$cors_repair_fixture" "$cors_repair_fixture/repair-output" 49480 --local-build
grep -Fxq 'MOMO_CORS_ALLOWED_ORIGINS=tauri://localhost,http://tauri.localhost' "$cors_repair_env"
test "$cors_secrets_before" = "$(grep -E '^(JWT_HMAC|PROVIDER_LINK_MASTER_KEY|MOMO_APP_POSTGRES_PASSWORD|MOMO_INITIAL_OWNER_PASSWORD)=' "$cors_repair_env")"
grep -Fq 'MOMO_CORS_ALLOWED_ORIGINS=tauri://localhost,http://tauri.localhost 를 추가했다' \
  "$cors_repair_fixture/repair-output"
run_generator "$cors_repair_fixture" "$cors_repair_fixture/repair-output-2" 49480 --local-build
test "$(grep -c '^MOMO_CORS_ALLOWED_ORIGINS=' "$cors_repair_env")" = "1"

grep -v '^MOMO_CORS_ALLOWED_ORIGINS=' "$cors_repair_env" >"$cors_repair_fixture/stripped-again.env"
mv "$cors_repair_fixture/stripped-again.env" "$cors_repair_env"
(
  cd "$cors_repair_fixture"
  PATH="$cors_repair_fixture/fake-bin:/usr/bin:/bin" \
    bash scripts/self_host_env.sh --compose config --images
) >"$cors_repair_fixture/images.stdout" 2>"$cors_repair_fixture/images.stderr"
grep -Fxq 'MOMO_CORS_ALLOWED_ORIGINS=tauri://localhost,http://tauri.localhost' "$cors_repair_env"
if grep -Fq 'MOMO_CORS_ALLOWED_ORIGINS' "$cors_repair_fixture/images.stdout"; then
  echo "CORS allow-list repair notice reached the machine-parsed --compose stdout" >&2
  exit 1
fi
grep -Fq 'MOMO_CORS_ALLOWED_ORIGINS=tauri://localhost,http://tauri.localhost 를 추가했다' \
  "$cors_repair_fixture/images.stderr"
test "$(sort -u "$cors_repair_fixture/images.stdout")" = "oort:local"

cors_custom_fixture="$(make_fixture desktop-cors-allowlist-custom)"
run_generator "$cors_custom_fixture" "$cors_custom_fixture/first-output" 49490 --local-build
cors_custom_env="$cors_custom_fixture/infra/rust/local.secrets.env"
awk '/^MOMO_CORS_ALLOWED_ORIGINS=/ { print "MOMO_CORS_ALLOWED_ORIGINS=https://app.example.com"; next } { print }' \
  "$cors_custom_env" >"$cors_custom_fixture/custom.env"
mv "$cors_custom_fixture/custom.env" "$cors_custom_env"
run_generator "$cors_custom_fixture" "$cors_custom_fixture/custom-output" 49490 --local-build
grep -Fxq 'MOMO_CORS_ALLOWED_ORIGINS=https://app.example.com' "$cors_custom_env"
test "$(grep -c '^MOMO_CORS_ALLOWED_ORIGINS=' "$cors_custom_env")" = "1"

cors_empty_fixture="$(make_fixture desktop-cors-allowlist-empty)"
run_generator "$cors_empty_fixture" "$cors_empty_fixture/first-output" 49500 --local-build
cors_empty_env="$cors_empty_fixture/infra/rust/local.secrets.env"
awk '/^MOMO_CORS_ALLOWED_ORIGINS=/ { print "MOMO_CORS_ALLOWED_ORIGINS="; next } { print }' \
  "$cors_empty_env" >"$cors_empty_fixture/empty.env"
mv "$cors_empty_fixture/empty.env" "$cors_empty_env"
run_generator "$cors_empty_fixture" "$cors_empty_fixture/empty-output" 49500 --local-build
grep -Fxq 'MOMO_CORS_ALLOWED_ORIGINS=' "$cors_empty_env"
test "$(grep -c '^MOMO_CORS_ALLOWED_ORIGINS=' "$cors_empty_env")" = "1"

# #1696 — an env written before the local archive lines existed. Same add-only
# rule: secrets do not rotate, a chosen backend (including empty) is never
# overwritten, and --compose stdout stays a machine surface.
drive_repair_fixture="$(make_fixture local-drive-archive-repair)"
run_generator "$drive_repair_fixture" "$drive_repair_fixture/first-output" 49520 --local-build
drive_repair_env="$drive_repair_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_DRIVE_ARCHIVE_BACKEND=local' "$drive_repair_env"
grep -vE '^(MOMO_DRIVE_ARCHIVE_BACKEND|MOMO_DRIVE_LOCAL_DIR|MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL|DRIVE_VOLUME_NAME)=' \
  "$drive_repair_env" >"$drive_repair_fixture/stripped.env"
mv "$drive_repair_fixture/stripped.env" "$drive_repair_env"
if grep -q '^MOMO_DRIVE_ARCHIVE_BACKEND=' "$drive_repair_env"; then
  echo "fixture setup failed: drive backend line still present" >&2
  exit 1
fi
drive_secrets_before="$(grep -E '^(JWT_HMAC|PROVIDER_LINK_MASTER_KEY|MOMO_APP_POSTGRES_PASSWORD|MOMO_INITIAL_OWNER_PASSWORD)=' "$drive_repair_env")"
run_generator "$drive_repair_fixture" "$drive_repair_fixture/repair-output" 49520 --local-build
grep -Fxq 'MOMO_DRIVE_ARCHIVE_BACKEND=local' "$drive_repair_env"
grep -Fxq 'MOMO_DRIVE_LOCAL_DIR=/var/lib/oort/drive' "$drive_repair_env"
grep -Fxq 'MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=same-origin' "$drive_repair_env"
grep -Fxq 'DRIVE_VOLUME_NAME=oort-drive' "$drive_repair_env"
test "$drive_secrets_before" = "$(grep -E '^(JWT_HMAC|PROVIDER_LINK_MASTER_KEY|MOMO_APP_POSTGRES_PASSWORD|MOMO_INITIAL_OWNER_PASSWORD)=' "$drive_repair_env")"
grep -Fq 'MOMO_DRIVE_ARCHIVE_BACKEND=local 를 추가했다' "$drive_repair_fixture/repair-output"
run_generator "$drive_repair_fixture" "$drive_repair_fixture/repair-output-2" 49520 --local-build
test "$(grep -c '^MOMO_DRIVE_ARCHIVE_BACKEND=' "$drive_repair_env")" = "1"

grep -vE '^(MOMO_DRIVE_ARCHIVE_BACKEND|MOMO_DRIVE_LOCAL_DIR|MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL|DRIVE_VOLUME_NAME)=' \
  "$drive_repair_env" >"$drive_repair_fixture/stripped-again.env"
mv "$drive_repair_fixture/stripped-again.env" "$drive_repair_env"
(
  cd "$drive_repair_fixture"
  PATH="$drive_repair_fixture/fake-bin:/usr/bin:/bin" \
    bash scripts/self_host_env.sh --compose config --images
) >"$drive_repair_fixture/images.stdout" 2>"$drive_repair_fixture/images.stderr"
grep -Fxq 'MOMO_DRIVE_ARCHIVE_BACKEND=local' "$drive_repair_env"
if grep -Fq 'MOMO_DRIVE_ARCHIVE_BACKEND' "$drive_repair_fixture/images.stdout"; then
  echo "local-drive repair notice reached the machine-parsed --compose stdout" >&2
  exit 1
fi
grep -Fq 'MOMO_DRIVE_ARCHIVE_BACKEND=local 를 추가했다' "$drive_repair_fixture/images.stderr"
test "$(sort -u "$drive_repair_fixture/images.stdout")" = "oort:local"

drive_empty_fixture="$(make_fixture local-drive-archive-empty)"
run_generator "$drive_empty_fixture" "$drive_empty_fixture/first-output" 49530 --local-build
drive_empty_env="$drive_empty_fixture/infra/rust/local.secrets.env"
awk '/^MOMO_DRIVE_ARCHIVE_BACKEND=/ { print "MOMO_DRIVE_ARCHIVE_BACKEND="; next } { print }' \
  "$drive_empty_env" >"$drive_empty_fixture/empty.env"
mv "$drive_empty_fixture/empty.env" "$drive_empty_env"
run_generator "$drive_empty_fixture" "$drive_empty_fixture/empty-output" 49530 --local-build
grep -Fxq 'MOMO_DRIVE_ARCHIVE_BACKEND=' "$drive_empty_env"
test "$(grep -c '^MOMO_DRIVE_ARCHIVE_BACKEND=' "$drive_empty_env")" = "1"

# Existing CENTRIFUGO_ALLOWED_ORIGINS is never rewritten. A pre-#1607 list
# without tauri origins stays byte-for-byte; the generator warns on stderr.
cent_warn_fixture="$(make_fixture centrifugo-desktop-origin-warn)"
run_generator "$cent_warn_fixture" "$cent_warn_fixture/first-output" 49510 --local-build
cent_warn_env="$cent_warn_fixture/infra/rust/local.secrets.env"
awk '/^CENTRIFUGO_ALLOWED_ORIGINS=/ { print "CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49510 http://127.0.0.1:49510"; next } { print }' \
  "$cent_warn_env" >"$cent_warn_fixture/historical.env"
mv "$cent_warn_fixture/historical.env" "$cent_warn_env"
cent_before="$(grep -E '^(CENTRIFUGO_ALLOWED_ORIGINS|JWT_HMAC|MOMO_CORS_ALLOWED_ORIGINS)=' "$cent_warn_env")"
run_generator "$cent_warn_fixture" "$cent_warn_fixture/warn-output" 49510 --local-build
test "$cent_before" = "$(grep -E '^(CENTRIFUGO_ALLOWED_ORIGINS|JWT_HMAC|MOMO_CORS_ALLOWED_ORIGINS)=' "$cent_warn_env")"
grep -Fxq 'CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49510 http://127.0.0.1:49510' "$cent_warn_env"
grep -Fq 'CENTRIFUGO_ALLOWED_ORIGINS 에 tauri://localhost 또는 http://tauri.localhost 가 없다' "$cent_warn_fixture/warn-output"
(
  cd "$cent_warn_fixture"
  PATH="$cent_warn_fixture/fake-bin:/usr/bin:/bin" \
    bash scripts/self_host_env.sh --compose config --images
) >"$cent_warn_fixture/images.stdout" 2>"$cent_warn_fixture/images.stderr"
if grep -Fq 'CENTRIFUGO_ALLOWED_ORIGINS 에 tauri://localhost 또는 http://tauri.localhost 가 없다' "$cent_warn_fixture/images.stdout"; then
  echo "Centrifugo desktop-origin warning reached the machine-parsed --compose stdout" >&2
  exit 1
fi
grep -Fq 'CENTRIFUGO_ALLOWED_ORIGINS 에 tauri://localhost 또는 http://tauri.localhost 가 없다' "$cent_warn_fixture/images.stderr"
test "$(sort -u "$cent_warn_fixture/images.stdout")" = "oort:local"

# The historical no-argument command remains a local-build alias.
legacy_fixture="$(make_fixture legacy)"
run_generator "$legacy_fixture" "$legacy_fixture/output" 49400
grep -Fxq 'MOMO_SELF_HOST_MODE=local-build' "$legacy_fixture/infra/rust/local.secrets.env"
grep -Fq -- 'up -d --build --wait' "$legacy_fixture/output"

run_compose_with_fake() {
  local fixture="$1" output="$2"
  shift 2
  (
    cd "$fixture"
    PATH="$fixture/fake-bin:/usr/bin:/bin" \
      bash scripts/self_host_env.sh --compose "$@"
  ) >"$output" 2>&1
}

# #1613 scenario 1: same compose project, different checkout working_dir.
collision_same_project="$(make_fixture collision-same-project)"
run_generator "$collision_same_project" "$collision_same_project/first-output" 49600 --local-build
grep -Fxq 'COMPOSE_PROJECT_NAME=oort' "$collision_same_project/infra/rust/local.secrets.env"
if (
  SELF_HOST_FAKE_PROJECT=oort \
  SELF_HOST_FAKE_CONTAINER_ID=ctr-foreign-checkout \
  SELF_HOST_FAKE_WORKING_DIR=/foreign/oort-checkout \
  SELF_HOST_FAKE_INSPECT_PROJECT=oort \
  SELF_HOST_FAKE_VOLUME_NAME=oort-pgdata \
    run_compose_with_fake "$collision_same_project" "$collision_same_project/up-output" up -d --wait
); then
  echo "same-project foreign checkout --compose up unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '다른 체크아웃의 살아있는 스택' "$collision_same_project/up-output"
grep -Fq '/foreign/oort-checkout' "$collision_same_project/up-output"
# config is not a start path — the guard must not fire.
# stdout is the machine-parsed image list; diagnostics (for example the fake
# openssl fixture's same-key warning, #7242) belong on stderr, so the two are
# read separately instead of through run_compose_with_fake's 2>&1.
(
  cd "$collision_same_project"
  SELF_HOST_FAKE_PROJECT=oort \
  SELF_HOST_FAKE_CONTAINER_ID=ctr-foreign-checkout \
  SELF_HOST_FAKE_WORKING_DIR=/foreign/oort-checkout \
  SELF_HOST_FAKE_INSPECT_PROJECT=oort \
  SELF_HOST_FAKE_VOLUME_NAME=oort-pgdata \
  PATH="$collision_same_project/fake-bin:/usr/bin:/bin" \
    bash scripts/self_host_env.sh --compose config --images
) >"$collision_same_project/config-output" 2>"$collision_same_project/config-stderr"
test "$(sort -u "$collision_same_project/config-output")" = "oort:local"
config_stderr_rest="$(grep -Fv 'MODEL_VAULT_INTERNAL_AUTH_KEY가 PROVIDER_LINK_MASTER_KEY와 같다' "$collision_same_project/config-stderr" || true)"
if [ -n "$config_stderr_rest" ]; then
  echo "--compose config --images wrote unexpected diagnostics: $config_stderr_rest" >&2
  exit 1
fi

# #1613 scenario 2: project names differ, pgdata volume is shared.
collision_shared_volume="$(make_fixture collision-shared-volume)"
COMPOSE_PROJECT_NAME=oort-b \
  run_generator "$collision_shared_volume" "$collision_shared_volume/first-output" 49610 --local-build
grep -Fxq 'COMPOSE_PROJECT_NAME=oort-b' "$collision_shared_volume/infra/rust/local.secrets.env"
grep -Fxq 'DB_VOLUME_NAME=oort-b-pgdata' "$collision_shared_volume/infra/rust/local.secrets.env"
awk '/^DB_VOLUME_NAME=/ { print "DB_VOLUME_NAME=oort-shared-pgdata"; next } { print }' \
  "$collision_shared_volume/infra/rust/local.secrets.env" \
  >"$collision_shared_volume/shared.env"
mv "$collision_shared_volume/shared.env" "$collision_shared_volume/infra/rust/local.secrets.env"
if (
  SELF_HOST_FAKE_PROJECT=oort-a \
  SELF_HOST_FAKE_INSPECT_PROJECT=oort-a \
  SELF_HOST_FAKE_WORKING_DIR=/foreign/oort-a \
  SELF_HOST_FAKE_VOLUME_NAME=oort-shared-pgdata \
  SELF_HOST_FAKE_VOLUME_CONTAINER_ID=ctr-shared-volume \
    run_compose_with_fake "$collision_shared_volume" "$collision_shared_volume/up-output" up -d --wait
); then
  echo "shared-volume foreign checkout --compose up unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '다른 체크아웃의 살아있는 스택' "$collision_shared_volume/up-output"
grep -Fq 'oort-shared-pgdata' "$collision_shared_volume/up-output"
grep -Fq 'project=oort-a' "$collision_shared_volume/up-output"

# Same checkout = legitimate owner: resume is silent (no collision abort).
owner_resume="$(make_fixture owner-resume)"
run_generator "$owner_resume" "$owner_resume/first-output" 49620 --local-build
owner_wd="$(CDPATH='' cd -P -- "$owner_resume" && pwd)"
SELF_HOST_FAKE_PROJECT=oort \
SELF_HOST_FAKE_CONTAINER_ID=ctr-same-checkout \
SELF_HOST_FAKE_WORKING_DIR="$owner_wd" \
SELF_HOST_FAKE_INSPECT_PROJECT=oort \
SELF_HOST_FAKE_VOLUME_NAME=oort-pgdata \
  run_compose_with_fake "$owner_resume" "$owner_resume/up-output" up -d --wait
if grep -Fq '다른 체크아웃의 살아있는 스택' "$owner_resume/up-output"; then
  echo "same-checkout resume was treated as a foreign collision" >&2
  exit 1
fi

# down from a foreign checkout is also hijacking (could -v the live volume).
if (
  SELF_HOST_FAKE_PROJECT=oort \
  SELF_HOST_FAKE_CONTAINER_ID=ctr-foreign-checkout \
  SELF_HOST_FAKE_WORKING_DIR=/foreign/oort-checkout \
  SELF_HOST_FAKE_INSPECT_PROJECT=oort \
  SELF_HOST_FAKE_VOLUME_NAME=oort-pgdata \
    run_compose_with_fake "$collision_same_project" "$collision_same_project/down-output" down -v
); then
  echo "foreign checkout --compose down -v unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '다른 체크아웃의 살아있는 스택' "$collision_same_project/down-output"

# Migration: existing oort-pgdata is adopted when the new env keeps the name.
adopt_fixture="$(make_fixture legacy-pgdata-adopt)"
SELF_HOST_FAKE_VOLUME_NAME=oort-pgdata \
  run_generator "$adopt_fixture" "$adopt_fixture/output" 49630 --local-build
grep -Fxq 'DB_VOLUME_NAME=oort-pgdata' "$adopt_fixture/infra/rust/local.secrets.env"
grep -Fq '기존 볼륨 oort-pgdata 를 이 프로젝트의 데이터로 채택한다' "$adopt_fixture/output"

# Migration: a different project name must not quietly leave oort-pgdata behind.
isolate_fixture="$(make_fixture legacy-pgdata-isolate)"
SELF_HOST_FAKE_VOLUME_NAME=oort-pgdata \
COMPOSE_PROJECT_NAME=isolated-clone \
  run_generator "$isolate_fixture" "$isolate_fixture/output" 49640 --local-build
grep -Fxq 'COMPOSE_PROJECT_NAME=isolated-clone' "$isolate_fixture/infra/rust/local.secrets.env"
grep -Fxq 'DB_VOLUME_NAME=isolated-clone-pgdata' "$isolate_fixture/infra/rust/local.secrets.env"
grep -Fq '기존 셀프호스트 볼륨 oort-pgdata 가 있다' "$isolate_fixture/output"
grep -Fq 'DB_VOLUME_NAME 은 isolated-clone-pgdata' "$isolate_fixture/output"

# ADR-0167 — --public-origin is idempotent, preserves existing tokens, and
# registers both the browser Origin and the RN websocket Origin.
public_fixture="$(make_fixture public-origin)"
run_generator "$public_fixture" "$public_fixture/first-output" 49700 --local-build
grep -Fxq 'MOMO_CENTRIFUGO_WS_URL=same-origin' "$public_fixture/infra/rust/local.secrets.env"
grep -Fxq 'CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49700 http://127.0.0.1:49700 tauri://localhost http://tauri.localhost' \
  "$public_fixture/infra/rust/local.secrets.env"
jwt_before="$(sed -n 's/^JWT_HMAC=//p' "$public_fixture/infra/rust/local.secrets.env")"
public_before="$(hash_file "$public_fixture/infra/rust/local.secrets.env")"
run_generator "$public_fixture" "$public_fixture/origin-output" 49700 \
  --public-origin https://cursor.tailb1aad3.ts.net
grep -Fxq 'CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49700 http://127.0.0.1:49700 tauri://localhost http://tauri.localhost https://cursor.tailb1aad3.ts.net wss://cursor.tailb1aad3.ts.net' \
  "$public_fixture/infra/rust/local.secrets.env"
test "$(sed -n 's/^JWT_HMAC=//p' "$public_fixture/infra/rust/local.secrets.env")" = "$jwt_before"
grep -Fq '공개 오리진을 추가했다' "$public_fixture/origin-output"
run_generator "$public_fixture" "$public_fixture/origin-again" 49700 \
  --public-origin https://cursor.tailb1aad3.ts.net
grep -Fxq 'CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49700 http://127.0.0.1:49700 tauri://localhost http://tauri.localhost https://cursor.tailb1aad3.ts.net wss://cursor.tailb1aad3.ts.net' \
  "$public_fixture/infra/rust/local.secrets.env"
grep -Fq '이미 있다 (멱등)' "$public_fixture/origin-again"
# #1926 — --public-origin maintenance writes three lines: one
# CENTRIFUGO_ALLOWED_ORIGINS containing the origin once, one
# OORT_CSP_CONNECT_SRC containing https://host and wss://host, one
# OORT_SITE_ADDRESS; no wildcard. File-wide grep -c of the origin strings
# is 2 because CSP repeats them — count per key instead.
public_env="$public_fixture/infra/rust/local.secrets.env"
test "$(grep -c '^CENTRIFUGO_ALLOWED_ORIGINS=' "$public_env")" -eq 1
test "$(grep -c '^OORT_CSP_CONNECT_SRC=' "$public_env")" -eq 1
test "$(grep -c '^OORT_SITE_ADDRESS=' "$public_env")" -eq 1
grep -Fxq 'OORT_SITE_ADDRESS=cursor.tailb1aad3.ts.net' "$public_env"
cent_line="$(grep '^CENTRIFUGO_ALLOWED_ORIGINS=' "$public_env")"
case "$cent_line" in
  *"https://cursor.tailb1aad3.ts.net"*) ;;
  *)
    echo "CENTRIFUGO_ALLOWED_ORIGINS missing https origin" >&2
    exit 1
    ;;
esac
https_in_cent="$(printf '%s\n' "$cent_line" | grep -o 'https://cursor.tailb1aad3.ts.net' | awk 'END { print NR + 0 }')"
wss_in_cent="$(printf '%s\n' "$cent_line" | grep -o 'wss://cursor.tailb1aad3.ts.net' | awk 'END { print NR + 0 }')"
test "$https_in_cent" -eq 1
test "$wss_in_cent" -eq 1
csp_raw="$(awk -F= '$1 == "OORT_CSP_CONNECT_SRC" { print substr($0, index($0, "=") + 1) }' "$public_env")"
csp_val="$csp_raw"
case "$csp_val" in
  \"*\") csp_val="${csp_val#\"}"; csp_val="${csp_val%\"}" ;;
esac
case "$csp_val" in
  *"https://cursor.tailb1aad3.ts.net"*) ;;
  *)
    echo "OORT_CSP_CONNECT_SRC missing https://host" >&2
    exit 1
    ;;
esac
case "$csp_val" in
  *"wss://cursor.tailb1aad3.ts.net"*) ;;
  *)
    echo "OORT_CSP_CONNECT_SRC missing wss://host" >&2
    exit 1
    ;;
esac
if grep -E '^(CENTRIFUGO_ALLOWED_ORIGINS|OORT_CSP_CONNECT_SRC|OORT_SITE_ADDRESS)=' "$public_env" | grep -Fq '*'; then
  echo "public-edge keys contain a wildcard" >&2
  exit 1
fi
# #1788: same-origin is not demoted to an absolute public URL.
grep -Fxq 'MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=same-origin' \
  "$public_fixture/infra/rust/local.secrets.env"

# Create-time --public-origin lands in the first write; default localhost tokens stay.
create_public="$(make_fixture public-origin-create)"
run_generator "$create_public" "$create_public/output" 49710 \
  --local-build --public-origin https://cursor.tailb1aad3.ts.net
grep -Fxq 'MOMO_CENTRIFUGO_WS_URL=same-origin' "$create_public/infra/rust/local.secrets.env"
grep -Fxq 'CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49710 http://127.0.0.1:49710 tauri://localhost http://tauri.localhost https://cursor.tailb1aad3.ts.net wss://cursor.tailb1aad3.ts.net' \
  "$create_public/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=https://cursor.tailb1aad3.ts.net' \
  "$create_public/infra/rust/local.secrets.env"

# Wildcard / path / missing env without an image mode all fail closed.
if run_generator "$(make_fixture public-origin-star)" "$TMP_ROOT/star.out" 49720 \
  --local-build --public-origin 'https://*'; then
  echo "--public-origin wildcard unexpectedly succeeded" >&2
  exit 1
fi
if run_generator "$(make_fixture public-origin-path)" "$TMP_ROOT/path.out" 49730 \
  --local-build --public-origin 'https://cursor.tailb1aad3.ts.net/connection'; then
  echo "--public-origin with a path unexpectedly succeeded" >&2
  exit 1
fi
missing_public="$(make_fixture public-origin-missing)"
if run_generator "$missing_public" "$missing_public/output" 49740 \
  --public-origin https://cursor.tailb1aad3.ts.net; then
  echo "--public-origin without an env or image mode unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq 'ENV_FILE 없음' "$missing_public/output" || grep -Fq '없음' "$missing_public/output"

# Existing env without --public-origin still does not rewrite allowed origins.
test "$public_before" != "$(hash_file "$public_fixture/infra/rust/local.secrets.env")"

# #2438 / #1790 — --claim is first-class. Password key is not written.
# --public-origin maintenance and --compose are both allowed on claim env.
# ADR-0166 refuses only when both keys are present.
canonical_keys_from_generator >"$TMP_ROOT/canonical.keys"
claim_swapped_canonical_keys >"$TMP_ROOT/claim.canonical.keys"
canon_count="$(grep -c . "$TMP_ROOT/canonical.keys" | tr -d ' ')"
claim_canon_count="$(grep -c . "$TMP_ROOT/claim.canonical.keys" | tr -d ' ')"
[ "$canon_count" = "47" ] || {
  echo "canonical key set must stay 47, got $canon_count" >&2
  exit 1
}
[ "$claim_canon_count" = "47" ] || {
  echo "claim-swapped canonical key set must stay 47, got $claim_canon_count" >&2
  exit 1
}
# #2066 — the two webhook master keys are part of the contract, not incidental.
grep -Fxq 'WEBHOOK_INGRESS_MASTER_KEY' "$TMP_ROOT/canonical.keys"
grep -Fxq 'OUTBOUND_WEBHOOK_MASTER_KEY' "$TMP_ROOT/canonical.keys"
# #3947 — GITHUB_APP_MASTER_KEY (ADR-0205 D1) is a managed key too: 45 → 46.
grep -Fxq 'GITHUB_APP_MASTER_KEY' "$TMP_ROOT/canonical.keys"
# #6552 — MOMO_INSTANCE_ID (ADR-0146 / ADR-0228 D4) is shared by api and agent-worker: 46 → 47.
grep -Fxq 'MOMO_INSTANCE_ID' "$TMP_ROOT/canonical.keys"
# #7662 moves the master out of the shared set. The internal auth key stays shared.
if grep -Fxq 'PROVIDER_LINK_MASTER_KEY' "$TMP_ROOT/canonical.keys"; then
  echo "model master in shared environment" >&2
  exit 1
fi
grep -Fxq 'MODEL_VAULT_INTERNAL_AUTH_KEY' "$TMP_ROOT/canonical.keys"
grep -Fxq 'MOMO_INITIAL_OWNER_PASSWORD' "$TMP_ROOT/canonical.keys"
grep -Fxq 'MOMO_BOOTSTRAP_CLAIM' "$TMP_ROOT/claim.canonical.keys"
if grep -Fxq 'MOMO_BOOTSTRAP_CLAIM' "$TMP_ROOT/canonical.keys"; then
  echo "default canonical set grew MOMO_BOOTSTRAP_CLAIM" >&2
  exit 1
fi
if grep -Fxq 'MOMO_INITIAL_OWNER_PASSWORD' "$TMP_ROOT/claim.canonical.keys"; then
  echo "claim-swapped set kept the password key" >&2
  exit 1
fi
echo "canonical count=$canon_count claim-swapped count=$claim_canon_count"

claim_fixture="$(make_fixture claim-public-origin)"
run_generator "$claim_fixture" "$claim_fixture/first-output" 49750 --local-build --claim
claim_env="$claim_fixture/infra/rust/local.secrets.env"
assert_claim_key "$claim_env" "--local-build --claim"
assert_no_password_key "$claim_env" "--local-build --claim"
grep -Fq 'scripts/self_host_env.sh --compose' "$claim_fixture/first-output"
grep -Fq 'grep MOMO_CLAIM_PATH' "$claim_fixture/first-output"
if grep -Fq '비밀번호 키를 요구하므로 거절한다' "$claim_fixture/first-output"; then
  echo "claim next-steps still said --compose refuses" >&2
  exit 1
fi
jwt_claim_before="$(sed -n 's/^JWT_HMAC=//p' "$claim_env")"
run_generator "$claim_fixture" "$claim_fixture/origin-output" 49750 \
  --public-origin https://example-tunnel.test
grep -Fxq 'CENTRIFUGO_ALLOWED_ORIGINS=http://localhost:49750 http://127.0.0.1:49750 tauri://localhost http://tauri.localhost https://example-tunnel.test wss://example-tunnel.test' \
  "$claim_env"
# #1788: claim-time --public-origin also leaves same-origin in place.
grep -Fxq 'MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=same-origin' "$claim_env"
test "$(sed -n 's/^JWT_HMAC=//p' "$claim_env")" = "$jwt_claim_before"
grep -Fq '공개 오리진을 추가했다' "$claim_fixture/origin-output"
grep -Fq 'MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL 은 same-origin 이라 그대로 둔다' "$claim_fixture/origin-output"
assert_claim_key "$claim_env" "claim env after --public-origin"
assert_no_password_key "$claim_env" "claim env after --public-origin"
# Re-run without --claim keeps claim (no password injected, #2433 backfill).
run_generator "$claim_fixture" "$claim_fixture/rerun-output" 49750 --local-build
assert_claim_key "$claim_env" "re-run without --claim"
assert_no_password_key "$claim_env" "re-run without --claim"
test "$(sed -n 's/^JWT_HMAC=//p' "$claim_env")" = "$jwt_claim_before"
grep -Fq 'scripts/self_host_env.sh --compose' "$claim_fixture/origin-output"
if ! run_generator "$claim_fixture" "$claim_fixture/compose-output" 49750 --compose config; then
  echo "claim-mode --compose config unexpectedly failed:
$(cat "$claim_fixture/compose-output")" >&2
  exit 1
fi
if ! run_generator "$claim_fixture" "$claim_fixture/compose-up-output" 49750 --compose up -d; then
  echo "claim-mode --compose up -d unexpectedly failed:
$(cat "$claim_fixture/compose-up-output")" >&2
  exit 1
fi
grep -Fq 'claim 경로는 migrate 로그에 있다' "$claim_fixture/compose-up-output"
grep -Fq 'grep MOMO_CLAIM_PATH' "$claim_fixture/compose-up-output"
# Hint names the key, never a token value (ADR-0004).
if grep -E 'MOMO_CLAIM_PATH=/claim/' "$claim_fixture/compose-up-output"; then
  echo "compose up hint leaked a claim token" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# #2066 / ADR-0004 증보 4 D2(a) — 웹훅 마스터키 이행 복사 백필.
#
# 이 티켓 전체가 이 함수의 출력에 걸려 있다. 백필이 JWT_HMAC 의 **원문 그대로**를
# 넣지 않으면 폴백이 사라지는 순간 발급된 webhook secret 이 전부 무효가 된다.
# 그래서 여기서 재는 것은 "키가 생겼다"가 아니라 "바이트가 같다"이다.
# ---------------------------------------------------------------------------
whk="$(make_fixture webhook-master-key-backfill)"
whk_env="$whk/infra/rust/local.secrets.env"
run_generator "$whk" "$whk/create-output" 49770 --local-build
grep -q '^WEBHOOK_INGRESS_MASTER_KEY=.' "$whk_env" || {
  echo "fresh install is missing WEBHOOK_INGRESS_MASTER_KEY" >&2
  exit 1
}
grep -q '^OUTBOUND_WEBHOOK_MASTER_KEY=.' "$whk_env" || {
  echo "fresh install is missing OUTBOUND_WEBHOOK_MASTER_KEY" >&2
  exit 1
}
# 새 설치가 처음부터 독립 난수인지는 이 픽스처가 잴 수 없다 — fake openssl 이
# 모든 호출에 같은 문자열을 돌려주기 때문이다. 대신 생성기가 두 키를 **서로 다른
# 변수에서, 각각 따로 뽑은 난수로** 쓴다는 정적 계약을 잰다. 한 변수를 두 줄에
# 재사용하는 회귀(= 두 키가 항상 같아져 api 기동 거부)가 여기서 빨개진다.
for whk_contract in \
  'WEBHOOK_INGRESS_MASTER_KEY=$WEBHOOK_INGRESS_SECRET' \
  'OUTBOUND_WEBHOOK_MASTER_KEY=$OUTBOUND_WEBHOOK_SECRET' \
  'WEBHOOK_INGRESS_SECRET="$(gen)"' \
  'OUTBOUND_WEBHOOK_SECRET="$(gen)"'
do
  grep -Fq "$whk_contract" "$ROOT/scripts/self_host_env.sh" || {
    echo "generator no longer carries: $whk_contract (두 키가 같은 난수를 공유하면 api 기동 거부)" >&2
    exit 1
  }
done

# 업그레이드 전 형상: 두 키가 아예 없고, JWT 는 다른 시크릿과 구분되는 값이다
# (fake openssl 은 모든 시크릿을 같은 문자열로 만들어 두므로, 여기서 JWT 만
# 갈아끼워야 "JWT 원문을 복사했다"가 실제로 측정된다).
whk_jwt='pre-2066-jwt-hmac-value-0a1b2c3d'
grep -v -e '^WEBHOOK_INGRESS_MASTER_KEY=' -e '^OUTBOUND_WEBHOOK_MASTER_KEY=' \
  "$whk_env" | sed -e "s/^JWT_HMAC=.*/JWT_HMAC=$whk_jwt/" >"$whk/pre2066.env"
cp "$whk/pre2066.env" "$whk_env"
grep -Fxq "JWT_HMAC=$whk_jwt" "$whk_env" || {
  echo "pre-2066 fixture did not take the distinct JWT_HMAC" >&2
  exit 1
}
run_generator "$whk" "$whk/backfill-output" 49770 --ensure-managed-keys || {
  echo "--ensure-managed-keys failed:
$(cat "$whk/backfill-output")" >&2
  exit 1
}
for whk_key in WEBHOOK_INGRESS_MASTER_KEY OUTBOUND_WEBHOOK_MASTER_KEY; do
  whk_n="$(grep -c "^${whk_key}=" "$whk_env" | tr -d ' ')"
  [ "$whk_n" = "1" ] || {
    echo "backfill wrote $whk_key $whk_n times (want exactly 1)" >&2
    exit 1
  }
  whk_got="$(sed -n "s/^${whk_key}=//p" "$whk_env")"
  [ "$whk_got" = "$whk_jwt" ] || {
    echo "backfill did not copy the value in use into $whk_key — 발급된 secret 이 무효가 된다" >&2
    exit 1
  }
done
# 백필은 JWT 도 다른 시크릿도 건드리지 않는다.
test "$(sed -n 's/^JWT_HMAC=//p' "$whk_env")" = "$whk_jwt" || {
  echo "backfill changed JWT_HMAC" >&2
  exit 1
}
# 로그는 키 이름과 개수만 말한다 — 값은 절대 아니다.
grep -Fq '웹훅 마스터키 백필: 2키 추가' "$whk/backfill-output" || {
  echo "backfill did not report exactly 2 added keys:
$(cat "$whk/backfill-output")" >&2
  exit 1
}
if grep -Fq "$whk_jwt" "$whk/backfill-output"; then
  echo "backfill log leaked the master key value" >&2
  exit 1
fi

# 멱등: 두 번째 실행은 파일을 한 바이트도 바꾸지 않는다.
whk_hash_before="$(hash_file "$whk_env")"
run_generator "$whk" "$whk/backfill-again-output" 49770 --ensure-managed-keys || {
  echo "second --ensure-managed-keys failed:
$(cat "$whk/backfill-again-output")" >&2
  exit 1
}
test "$whk_hash_before" = "$(hash_file "$whk_env")" || {
  echo "second --ensure-managed-keys rewrote the env" >&2
  exit 1
}

# add-only: 운영자가 이미 회전해 둔 키는 되돌리지 않는다. 한 키로 줄였다면
# 바로 이 형상에서 인바운드 secret 이 전량 무효가 됐을 것이다(PR 근거 2줄째).
whk_hand='hand-rotated-outbound-key-2066'
grep -v -e '^WEBHOOK_INGRESS_MASTER_KEY=' -e '^OUTBOUND_WEBHOOK_MASTER_KEY=' \
  "$whk/pre2066.env" >"$whk_env"
printf 'OUTBOUND_WEBHOOK_MASTER_KEY=%s\n' "$whk_hand" >>"$whk_env"
run_generator "$whk" "$whk/backfill-partial-output" 49770 --ensure-managed-keys || {
  echo "--ensure-managed-keys failed on a half-configured env:
$(cat "$whk/backfill-partial-output")" >&2
  exit 1
}
test "$(sed -n 's/^OUTBOUND_WEBHOOK_MASTER_KEY=//p' "$whk_env")" = "$whk_hand" || {
  echo "backfill overwrote an operator's rotated key" >&2
  exit 1
}
test "$(sed -n 's/^WEBHOOK_INGRESS_MASTER_KEY=//p' "$whk_env")" = "$whk_jwt" || {
  echo "backfill did not fill the missing key with the value in use" >&2
  exit 1
}
grep -Fq '웹훅 마스터키 백필: 1키 추가' "$whk/backfill-partial-output" || {
  echo "half-configured backfill did not report exactly 1 added key:
$(cat "$whk/backfill-partial-output")" >&2
  exit 1
}
echo "webhook master key backfill: 이행 복사 == JWT_HMAC 원문, add-only, 멱등, 값 비유입"

# #3947 / ADR-0205 D1 — GITHUB_APP_MASTER_KEY 백필: 없으면 독립 난수 1개, 있으면
# 절대 덮어쓰지 않고, 두 번째 실행은 무변경이며, 값은 로그에 나오지 않는다.
grep -Fxq 'GITHUB_APP_MASTER_KEY=$GITHUB_APP_SECRET' "$ROOT/scripts/self_host_env.sh" || {
  echo "generator heredoc no longer carries GITHUB_APP_MASTER_KEY" >&2
  exit 1
}
ghk_pre="$(sed -n 's/^GITHUB_APP_MASTER_KEY=//p' "$whk_env")"
[ -n "$ghk_pre" ] || {
  echo "fresh generator env has no GITHUB_APP_MASTER_KEY value" >&2
  exit 1
}
grep -v '^GITHUB_APP_MASTER_KEY=' "$whk_env" >"$whk/pre3947.env"
cp "$whk/pre3947.env" "$whk_env"
run_generator "$whk" "$whk/ghk-backfill-output" 49770 --ensure-managed-keys || {
  echo "--ensure-managed-keys failed (github key):
$(cat "$whk/ghk-backfill-output")" >&2
  exit 1
}
test "$(grep -c '^GITHUB_APP_MASTER_KEY=' "$whk_env" | tr -d ' ')" = "1" || {
  echo "github key backfill did not write exactly one line" >&2
  exit 1
}
ghk_new="$(sed -n 's/^GITHUB_APP_MASTER_KEY=//p' "$whk_env" | tr -d "'\"")"
[ -n "$ghk_new" ] || {
  echo "github key backfill wrote an empty value" >&2
  exit 1
}
grep -Fq 'GitHub 앱 마스터키 백필: 1키 추가' "$whk/ghk-backfill-output" || {
  echo "github key backfill did not report exactly 1 added key" >&2
  exit 1
}
if grep -Fq "$ghk_new" "$whk/ghk-backfill-output"; then
  echo "github key backfill log leaked the key value" >&2
  exit 1
fi
ghk_hash="$(hash_file "$whk_env")"
run_generator "$whk" "$whk/ghk-backfill-again" 49770 --ensure-managed-keys
test "$ghk_hash" = "$(hash_file "$whk_env")" || {
  echo "second github key backfill rewrote the env" >&2
  exit 1
}
ghk_hand='hand-set-github-app-key-3947'
grep -v '^GITHUB_APP_MASTER_KEY=' "$whk_env" >"$whk/hand3947.env"
printf 'GITHUB_APP_MASTER_KEY=%s\n' "$ghk_hand" >>"$whk/hand3947.env"
cp "$whk/hand3947.env" "$whk_env"
run_generator "$whk" "$whk/ghk-backfill-hand" 49770 --ensure-managed-keys
test "$(sed -n 's/^GITHUB_APP_MASTER_KEY=//p' "$whk_env")" = "$ghk_hand" || {
  echo "github key backfill overwrote an operator-set key" >&2
  exit 1
}
echo "github app master key backfill: 독립 난수 1개, add-only, 멱등, 값 비유입"

# #6552 / ADR-0228 D4 — MOMO_INSTANCE_ID 생성·백필: api와 agent-worker가 같은
# 출처에서 읽도록 heredoc에 들어가고, 기존 env에는 add-only 백필하며 이미 정해진
# 값은 절대 덮어쓰지 않고 줄바꿈/제어 문자는 거절한다.
grep -Fxq 'MOMO_INSTANCE_ID=$INSTANCE_ID' "$ROOT/scripts/self_host_env.sh" || {
  echo "generator heredoc no longer carries MOMO_INSTANCE_ID" >&2
  exit 1
}
iid_pre="$(sed -n 's/^MOMO_INSTANCE_ID=//p' "$whk_env")"
[ -n "$iid_pre" ] || {
  echo "fresh generator env has no MOMO_INSTANCE_ID value" >&2
  exit 1
}
grep -v '^MOMO_INSTANCE_ID=' "$whk_env" >"$whk/pre6552.env"
cp "$whk/pre6552.env" "$whk_env"
run_generator "$whk" "$whk/iid-backfill-output" 49770 --ensure-managed-keys || {
  echo "--ensure-managed-keys failed (instance id):
$(cat "$whk/iid-backfill-output")" >&2
  exit 1
}
test "$(grep -c '^MOMO_INSTANCE_ID=' "$whk_env" | tr -d ' ')" = "1" || {
  echo "instance id backfill did not write exactly one line" >&2
  exit 1
}
iid_new="$(sed -n 's/^MOMO_INSTANCE_ID=//p' "$whk_env" | tr -d "'\"")"
[ -n "$iid_new" ] || {
  echo "instance id backfill wrote an empty value" >&2
  exit 1
}
grep -Fq '설치 식별자 백필: 1키 추가(MOMO_INSTANCE_ID)' "$whk/iid-backfill-output" || {
  echo "instance id backfill did not report exactly 1 added key" >&2
  exit 1
}
iid_hash="$(hash_file "$whk_env")"
run_generator "$whk" "$whk/iid-backfill-again" 49770 --ensure-managed-keys
test "$iid_hash" = "$(hash_file "$whk_env")" || {
  echo "second instance id backfill rewrote the env" >&2
  exit 1
}
iid_hand='hand-set-instance-id-6552'
grep -v '^MOMO_INSTANCE_ID=' "$whk_env" >"$whk/hand6552.env"
printf 'MOMO_INSTANCE_ID=%s\n' "$iid_hand" >>"$whk/hand6552.env"
cp "$whk/hand6552.env" "$whk_env"
run_generator "$whk" "$whk/iid-backfill-hand" 49770 --ensure-managed-keys
test "$(sed -n 's/^MOMO_INSTANCE_ID=//p' "$whk_env")" = "$iid_hand" || {
  echo "instance id backfill overwrote an operator-set MOMO_INSTANCE_ID" >&2
  exit 1
}
# Negative control: control character (CR/LF) in MOMO_INSTANCE_ID is rejected.
iid_bad_fixture="$(make_fixture instance-id-bad)"
if (
  cd "$iid_bad_fixture"
  PATH="$iid_bad_fixture/fake-bin:/usr/bin:/bin" \
    MOMO_INSTANCE_ID=$'bad-id\n' \
    MOMO_WEB_PORT=49774 MOMO_RUST_API_PORT=49775 CENT_HOST_PORT=49776 \
    bash scripts/self_host_env.sh --local-build
) >"$iid_bad_fixture/out" 2>&1; then
  echo "MOMO_INSTANCE_ID with trailing newline unexpectedly succeeded" >&2
  exit 1
fi
echo "instance id backfill: 생성·add-only·멱등·줄바꿈 거절"

# #6665 / ADR-0228 D4 금1 ②-1 — MODEL_VAULT_INTERNAL_AUTH_KEY 생성·백필:
# 1) 정적 계약: fake openssl 픽스처는 모든 호출에 같은 문자열을 돌려주므로,
#    생성기가 모델 마스터와 MODEL_VAULT_INTERNAL_AUTH_SECRET을 서로 다른
#    독립 난수로 만들어 서로 다른 파일에 싣는지 확인한다.
for mv_contract in \
  'model_secret="$(openssl rand -hex 32)"' \
  'MODEL_VAULT_INTERNAL_AUTH_SECRET="$(gen)"' \
  'install_model_env "$model_secret"' \
  'MODEL_VAULT_INTERNAL_AUTH_KEY=$MODEL_VAULT_INTERNAL_AUTH_SECRET'
do
  grep -Fq "$mv_contract" "$ROOT/scripts/self_host_env.sh" || {
    echo "generator no longer carries: $mv_contract" >&2
    exit 1
  }
done
# 2) 실제 openssl 생성 검증: 새 설치 env에서 MODEL_VAULT_INTERNAL_AUTH_KEY가
#    48자 hex로 만들어지고 PROVIDER_LINK_MASTER_KEY 및 다른 마스터키와 겹치지 않는다.
mv_real_openssl_dir="$(dirname -- "$(command -v openssl)")"
mv_real="$(make_fixture model-vault-real-openssl)"
mkdir -p "$mv_real/docker-only-bin"
cp "$mv_real/fake-bin/docker" "$mv_real/docker-only-bin/docker"
chmod +x "$mv_real/docker-only-bin/docker"
(
  cd "$mv_real"
  PATH="$mv_real/docker-only-bin:$mv_real_openssl_dir:/usr/bin:/bin" \
    MOMO_WEB_PORT=49777 MOMO_RUST_API_PORT=49778 CENT_HOST_PORT=49779 \
    bash scripts/self_host_env.sh --local-build
) >"$mv_real/create-output" 2>&1 || {
  echo "fresh generator with real openssl failed:
$(cat "$mv_real/create-output")" >&2
  exit 1
}
mv_real_env="$mv_real/infra/rust/local.secrets.env"
mv_real_auth="$(sed -n 's/^MODEL_VAULT_INTERNAL_AUTH_KEY=//p' "$mv_real_env")"
mv_real_pl="$(sed -n 's/^PROVIDER_LINK_MASTER_KEY=//p' "$mv_real_env.model.secrets.env")"
mv_real_jwt="$(sed -n 's/^JWT_HMAC=//p' "$mv_real_env")"
mv_real_gh="$(sed -n 's/^GITHUB_APP_MASTER_KEY=//p' "$mv_real_env")"
mv_real_wi="$(sed -n 's/^WEBHOOK_INGRESS_MASTER_KEY=//p' "$mv_real_env")"
mv_real_wo="$(sed -n 's/^OUTBOUND_WEBHOOK_MASTER_KEY=//p' "$mv_real_env")"
[[ "$mv_real_auth" =~ ^[0-9a-f]{48}$ ]] || {
  echo "fresh generator env missing 48-hex MODEL_VAULT_INTERNAL_AUTH_KEY" >&2
  exit 1
}
for mv_other in "$mv_real_pl" "$mv_real_jwt" "$mv_real_gh" "$mv_real_wi" "$mv_real_wo"; do
  [ -n "$mv_other" ] && [ "$mv_real_auth" != "$mv_other" ] || {
    echo "fresh generator env missing distinct MODEL_VAULT_INTERNAL_AUTH_KEY" >&2
    exit 1
  }
done
# 3) 기존 env 백필: fake openssl 픽스처에서는 PROVIDER_LINK_MASTER_KEY를
#    구분되는 기존 값으로 두고 백필이 독립 값 추가·add-only·멱등·값 비유입을
#    지키는지 확인한다.
grep -q '^MODEL_VAULT_INTERNAL_AUTH_KEY=.' "$whk_env" || {
  echo "fresh generator env has no MODEL_VAULT_INTERNAL_AUTH_KEY value" >&2
  exit 1
}
pl_pre="pre6665-""provider-link-""master-key-""0a1b2c3d4e5f"
mv "$whk_env.model.secrets.env" "$whk/pre6665.saved"
grep -v '^MODEL_VAULT_INTERNAL_AUTH_KEY=' "$whk_env" >"$whk/pre6665.env"
printf 'PROVIDER_LINK_MASTER_KEY=%s\n' "$pl_pre" >>"$whk/pre6665.env"
cp "$whk/pre6665.env" "$whk_env"
run_generator "$whk" "$whk/mv-backfill-output" 49770 --ensure-managed-keys || {
  echo "--ensure-managed-keys failed (model vault internal auth key):
$(cat "$whk/mv-backfill-output")" >&2
  exit 1
}
test "$(grep -c '^MODEL_VAULT_INTERNAL_AUTH_KEY=' "$whk_env" | tr -d ' ')" = "1" || {
  echo "model vault internal auth key backfill did not write exactly one line" >&2
  exit 1
}
mv_new="$(sed -n 's/^MODEL_VAULT_INTERNAL_AUTH_KEY=//p' "$whk_env" | tr -d "'\"")"
[ -n "$mv_new" ] && [ "$mv_new" != "$pl_pre" ] || {
  echo "model vault internal auth key backfill wrote empty or reused PROVIDER_LINK_MASTER_KEY" >&2
  exit 1
}
grep -Fq '모델 금고 내부 인증 키 백필: 1키 추가(MODEL_VAULT_INTERNAL_AUTH_KEY)' "$whk/mv-backfill-output" || {
  echo "model vault internal auth key backfill did not report 1 added key" >&2
  exit 1
}
if grep -Fq "$mv_new" "$whk/mv-backfill-output"; then
  echo "model vault internal auth key backfill leaked secret value" >&2
  exit 1
fi
mv_hash="$(hash_file "$whk_env")"
run_generator "$whk" "$whk/mv-backfill-again" 49770 --ensure-managed-keys
test "$mv_hash" = "$(hash_file "$whk_env")" || {
  echo "second model vault internal auth key backfill rewrote the env" >&2
  exit 1
}
# add-only: 운영자가 이미 정한 값은 덮어쓰지 않는다.
mv_hand="hand-set-""model-vault-""internal-auth-""key-6665"
grep -v '^MODEL_VAULT_INTERNAL_AUTH_KEY=' "$whk_env" >"$whk/hand6665.env"
printf 'MODEL_VAULT_INTERNAL_AUTH_KEY=%s\n' "$mv_hand" >>"$whk/hand6665.env"
cp "$whk/hand6665.env" "$whk_env"
run_generator "$whk" "$whk/mv-backfill-hand" 49770 --ensure-managed-keys
test "$(sed -n 's/^MODEL_VAULT_INTERNAL_AUTH_KEY=//p' "$whk_env")" = "$mv_hand" || {
  echo "model vault internal auth key backfill overwrote an operator-set key" >&2
  exit 1
}
# 음성 대조군: 명시 env가 PROVIDER_LINK_MASTER_KEY와 같으면 백필을 거절한다.
cp "$whk/pre6665.env" "$whk_env"
if (
  cd "$whk"
  PATH="$whk/fake-bin:/usr/bin:/bin" \
    MODEL_VAULT_INTERNAL_AUTH_KEY="$pl_pre" \
    MOMO_WEB_PORT=49770 MOMO_RUST_API_PORT=49771 CENT_HOST_PORT=49772 \
    bash scripts/self_host_env.sh --ensure-managed-keys
) >"$whk/mv-same-env-output" 2>&1; then
  echo "backfill with MODEL_VAULT_INTERNAL_AUTH_KEY == PROVIDER_LINK_MASTER_KEY unexpectedly succeeded" >&2
  exit 1
fi
# 음성 대조군: RNG가 PROVIDER_LINK_MASTER_KEY와 같은 값만 계속 낼 때 무한 루프 없이 거절한다.
mv_stuck_pl="$(PATH="$whk/fake-bin:/usr/bin:/bin" openssl rand -hex 24)"
sed -e "s/^PROVIDER_LINK_MASTER_KEY=.*/PROVIDER_LINK_MASTER_KEY=$mv_stuck_pl/" \
  "$whk/pre6665.env" >"$whk_env"
if run_generator "$whk" "$whk/mv-stuck-rng-output" 49770 --ensure-managed-keys; then
  echo "backfill with stuck RNG equal to PROVIDER_LINK_MASTER_KEY unexpectedly succeeded" >&2
  exit 1
fi
# 경고(#7223): env 파일에 이미 적힌 값이 PROVIDER_LINK_MASTER_KEY와 같으면 업그레이드 단계에서
# 먼저 말한다. 실패는 아니고(가짜 openssl 픽스처는 모든 키가 같다), env는 고치지 않고 값은 찍지 않는다.
grep -v '^MODEL_VAULT_INTERNAL_AUTH_KEY=' "$whk/pre6665.env" >"$whk_env"
printf 'MODEL_VAULT_INTERNAL_AUTH_KEY=%s\n' "$pl_pre" >>"$whk_env"
grep -v '^PROVIDER_LINK_MASTER_KEY=' "$whk_env" >"$whk/mv-after.env"
mv_same_hash="$(hash_file "$whk/mv-after.env")"
run_generator "$whk" "$whk/mv-same-file-output" 49770 --ensure-managed-keys || {
  echo "backfill with an existing MODEL_VAULT_INTERNAL_AUTH_KEY == PROVIDER_LINK_MASTER_KEY failed instead of warning" >&2
  exit 1
}
grep -Fq '경고: ' "$whk/mv-same-file-output" &&
  grep -Fq 'MODEL_VAULT_INTERNAL_AUTH_KEY가 PROVIDER_LINK_MASTER_KEY와 같다' "$whk/mv-same-file-output" || {
  echo "same-as-master warning did not name the two keys" >&2
  exit 1
}
if grep -F -- "$pl_pre" "$whk/mv-same-file-output" >/dev/null; then
  echo "same-as-master warning printed the key value" >&2
  exit 1
fi
test "$mv_same_hash" = "$(hash_file "$whk_env")" || {
  echo "same-as-master warning rewrote the env" >&2
  exit 1
}
# 이전 뒤 재실행(#7751): PROVIDER_LINK_MASTER_KEY가 전용 파일에만 남은 상태에서도
# 같은 값 경고가 다시 울리고, 공용 env와 전용 파일 모두 그대로이며 값은 찍지 않는다.
mv_same_model_hash="$(hash_file "$whk_env.model.secrets.env")"
run_generator "$whk" "$whk/mv-same-file-again" 49770 --ensure-managed-keys || {
  echo "post-migration same-as-master warning failed instead of warning" >&2
  exit 1
}
grep -Fq '경고: ' "$whk/mv-same-file-again" &&
  grep -Fq 'MODEL_VAULT_INTERNAL_AUTH_KEY가 PROVIDER_LINK_MASTER_KEY와 같다' "$whk/mv-same-file-again" || {
  echo "post-migration same-as-master warning did not name the two keys" >&2
  exit 1
}
if grep -F -- "$pl_pre" "$whk/mv-same-file-again" >/dev/null; then
  echo "post-migration same-as-master warning printed the key value" >&2
  exit 1
fi
test "$mv_same_hash" = "$(hash_file "$whk_env")" || {
  echo "post-migration same-as-master warning rewrote the env" >&2
  exit 1
}
test "$mv_same_model_hash" = "$(hash_file "$whk_env.model.secrets.env")" || {
  echo "post-migration same-as-master warning rewrote the model env" >&2
  exit 1
}
echo "model vault internal auth key backfill: 독립 난수·add-only·멱등·값 비유입·동일키 거절"

# Existing password env + --claim must refuse (never silently convert).
password_to_claim="$(make_fixture password-to-claim)"
run_generator "$password_to_claim" "$password_to_claim/first-output" 49752 --local-build
if run_generator "$password_to_claim" "$password_to_claim/claim-output" 49752 --claim; then
  echo "--claim on a password env unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq -- '--claim 으로 조용히 바꾸지 않는다' "$password_to_claim/claim-output"
grep -q '^MOMO_INITIAL_OWNER_PASSWORD=' "$password_to_claim/infra/rust/local.secrets.env"
if grep -q '^MOMO_BOOTSTRAP_CLAIM=' "$password_to_claim/infra/rust/local.secrets.env"; then
  echo "--claim convert-refuse mutated the password env" >&2
  exit 1
fi

# (a)(c) red: claim env + password key by hand → --compose refuses.
# Sabotage of --claim also writing the password key is the same shape.
printf '\nMOMO_INITIAL_OWNER_PASSWORD=aabbccddeeffaabbccddeeff\n' >>"$claim_env"
if run_generator "$claim_fixture" "$claim_fixture/both-keys-output" 49750 --compose config; then
  echo "claim+password --compose unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '상호 배타다' "$claim_fixture/both-keys-output"
# Restore claim-only env for later tests that reuse the fixture? This fixture
# is done. Sabotage copy of the generator: --claim without stripping password.
claim_sab_gen="$(make_fixture claim-sabotage-generator)"
# make_fixture already copied the script; punch a hole in apply_claim_key_swap
# so --claim keeps the password line and still writes claim.
python3 - "$claim_sab_gen/scripts/self_host_env.sh" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
text = path.read_text()
needle = '    index($0, "MOMO_INITIAL_OWNER_PASSWORD=") == 1 { next }\n'
if needle not in text:
    raise SystemExit("apply_claim_key_swap password-skip line missing")
text = text.replace(needle, "", 1)
# The leftover-password fail-closed check would catch this sabotage first.
block = '''  if awk 'index($0, "MOMO_INITIAL_OWNER_PASSWORD=") == 1 { found = 1 } END { exit !found }' "$tmp"; then
    rm -f "$tmp"
    fail "내부 오류: --claim 이 비밀번호 키를 남겼다."
  fi
'''
if block not in text:
    raise SystemExit("apply_claim_key_swap leftover-password check missing")
text = text.replace(block, "", 1)
path.write_text(text)
PY
if run_generator "$claim_sab_gen" "$claim_sab_gen/output" 49754 --local-build --claim; then
  sab_env="$claim_sab_gen/infra/rust/local.secrets.env"
  if grep -q '^MOMO_INITIAL_OWNER_PASSWORD=' "$sab_env" && \
     grep -Fxq 'MOMO_BOOTSTRAP_CLAIM=1' "$sab_env"; then
    echo "sabotage --claim also wrote password (RED as required)"
  else
    echo "sabotage generator did not leave both keys" >&2
    exit 1
  fi
else
  echo "sabotage generator failed before writing:
$(cat "$claim_sab_gen/output")" >&2
  exit 1
fi
assignment_keys "$claim_sab_gen/infra/rust/local.secrets.env" \
  >"$claim_sab_gen/got.keys"
if ! grep -Fxq 'MOMO_INITIAL_OWNER_PASSWORD' "$claim_sab_gen/got.keys" || \
   ! grep -Fxq 'MOMO_BOOTSTRAP_CLAIM' "$claim_sab_gen/got.keys"; then
  echo "sabotage did not produce both owner-auth keys" >&2
  exit 1
fi
echo "sabotage --claim also wrote password → key-set RED (both keys present)"

# --claim --compose together is refused.
claim_compose_combo="$(make_fixture claim-compose-combo)"
if run_generator "$claim_compose_combo" "$claim_compose_combo/output" 49756 --claim --compose config; then
  echo "--claim --compose unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq -- '--compose 와 함께 지정할 수 없다' "$claim_compose_combo/output"

# Password absence without the claim marker is still malformed.
no_claim_fixture="$(make_fixture missing-password-no-claim)"
run_generator "$no_claim_fixture" "$no_claim_fixture/first-output" 49760 --local-build
awk '
  index($0, "MOMO_INITIAL_OWNER_PASSWORD=") == 1 { next }
  { print }
' "$no_claim_fixture/infra/rust/local.secrets.env" >"$no_claim_fixture/stripped.env"
mv "$no_claim_fixture/stripped.env" "$no_claim_fixture/infra/rust/local.secrets.env"
if run_generator "$no_claim_fixture" "$no_claim_fixture/origin-output" 49760 \
  --public-origin https://example-tunnel.test; then
  echo "password-less env without claim marker unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq 'MOMO_INITIAL_OWNER_PASSWORD 항목은 정확히 한 번 있어야 한다' \
  "$no_claim_fixture/origin-output"

# ---------------------------------------------------------------------------
# #2296 / ADR-0184 D3 — `--platform <name>` reads one row of
# platform_profiles; `--railway` is an alias for `--platform railway`.
# The generator runs the T2 path without docker, so the fixture only needs
# python3 + jq on PATH next to the fake openssl (deterministic secrets).
# ---------------------------------------------------------------------------
PLATFORM_TOOL_PATH="$(dirname "$(command -v jq)"):$(dirname "$(command -v python3)")"
PLATFORM_DB_URL="postgres://momo:fixturepass@pg.example.test:5432/momo?sslmode=require"

# stdout and stderr are kept apart: the T2 contract is "KEY=value on stdout".
run_platform_stdout() {
  local fixture="$1" stdout="$2" stderr="$3"
  shift 3
  (
    cd "$fixture"
    PATH="$fixture/fake-bin:$PLATFORM_TOOL_PATH:/usr/bin:/bin" \
      RAILWAY_PUBLIC_DOMAIN="platform.example.test" \
      DATABASE_URL="$PLATFORM_DB_URL" \
      MOMO_RUST_IMAGE="$GOOD_DIGEST" \
      bash scripts/self_host_env.sh "$@"
  ) >"$stdout" 2>"$stderr"
}

# --platform railway ≡ --railway: byte-identical stdout, same exit code.
alias_fixture="$(make_fixture platform-alias)"
run_platform_stdout "$alias_fixture" "$alias_fixture/railway.out" "$alias_fixture/railway.err" --railway || {
  cat "$alias_fixture/railway.err" >&2
  echo "--railway failed on the fixture (is the railway row still in platform_profiles?)" >&2
  exit 1
}
run_platform_stdout "$alias_fixture" "$alias_fixture/platform.out" "$alias_fixture/platform.err" --platform railway || {
  cat "$alias_fixture/platform.err" >&2
  echo "--platform railway failed on the fixture" >&2
  exit 1
}
test -s "$alias_fixture/railway.out" || { echo "--railway wrote nothing to stdout" >&2; exit 1; }
cmp "$alias_fixture/railway.out" "$alias_fixture/platform.out" || {
  echo "--platform railway is not byte-identical to --railway" >&2
  exit 1
}
grep -Fxq 'OORT_SITE_ADDRESS=platform.example.test' "$alias_fixture/platform.out"
grep -q '^MOMO_INSTANCE_ID=inst-' "$alias_fixture/platform.out" || {
  echo "--platform railway stdout missing MOMO_INSTANCE_ID" >&2
  exit 1
}
grep -Eq '^MODEL_VAULT_INTERNAL_AUTH_KEY=[0-9a-f]{48}$' "$alias_fixture/platform.out" || {
  echo "--platform railway stdout missing MODEL_VAULT_INTERNAL_AUTH_KEY" >&2
  exit 1
}
grep -Fq -e '--platform railway 키 48개를 stdout에 썼다' "$alias_fixture/platform.err"
# #2438 — --railway --claim ≡ --platform railway --claim; 1:1 key swap; count 48 (#6552: +1, #6665: +1).
run_platform_stdout "$alias_fixture" "$alias_fixture/railway-claim.out" \
  "$alias_fixture/railway-claim.err" --railway --claim || {
  cat "$alias_fixture/railway-claim.err" >&2
  echo "--railway --claim failed" >&2
  exit 1
}
run_platform_stdout "$alias_fixture" "$alias_fixture/platform-claim.out" \
  "$alias_fixture/platform-claim.err" --platform railway --claim || {
  cat "$alias_fixture/platform-claim.err" >&2
  echo "--platform railway --claim failed" >&2
  exit 1
}
cmp "$alias_fixture/railway-claim.out" "$alias_fixture/platform-claim.out" || {
  echo "--platform railway --claim is not byte-identical to --railway --claim" >&2
  exit 1
}
grep -Fxq 'MOMO_BOOTSTRAP_CLAIM=1' "$alias_fixture/platform-claim.out"
if grep -q '^MOMO_INITIAL_OWNER_PASSWORD=' "$alias_fixture/platform-claim.out"; then
  echo "--railway --claim wrote the password key" >&2
  exit 1
fi
assignment_keys "$alias_fixture/platform-claim.out" >"$alias_fixture/claim.keys"
{
  claim_swapped_canonical_keys
  printf 'MOMO_SELF_HOST_PLATFORM\n'
} | LC_ALL=C sort -u >"$alias_fixture/claim.expected.keys"
if ! diff -u "$alias_fixture/claim.expected.keys" "$alias_fixture/claim.keys" \
  >"$alias_fixture/claim.keys.diff"; then
  cat "$alias_fixture/claim.keys.diff" >&2
  echo "--railway --claim key-set diff not empty" >&2
  exit 1
fi
claim_t2_count="$(grep -c . "$alias_fixture/claim.keys" | tr -d ' ')"
[ "$claim_t2_count" = "48" ] || {
  echo "--railway --claim key-set count expected 48 got $claim_t2_count" >&2
  exit 1
}
grep -Fq -e '--platform railway 키 48개를 stdout에 썼다' "$alias_fixture/platform-claim.err"
echo "T2 --claim stdout count=$claim_t2_count (password variant 48; 1:1 swap)"
# The hand-set keys and the internal hostname suffix come from the same row.
grep -Fq 'CENT_API_URL,WORKER_DATABASE_URL,CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS' "$alias_fixture/platform.err"
grep -Fq '.railway.internal' "$alias_fixture/platform.err"
# T2 stdout is the canonical 47 plus the stamp outside the heredoc. No
# hosted-delivery key, no file. --railway is byte-identical by construction.
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=railway' "$alias_fixture/platform.out"
test "$(grep -c '^MOMO_SELF_HOST_PLATFORM=' "$alias_fixture/platform.out")" = "1"
if grep -q '^MOMO_HOSTED_DELIVERY_ENABLED=' "$alias_fixture/platform.out"; then
  echo "--platform railway leaked MOMO_HOSTED_DELIVERY_ENABLED into the canonical set" >&2
  exit 1
fi
if [ -e "$alias_fixture/infra/rust/local.secrets.env" ]; then
  echo "--platform railway wrote an env file" >&2
  exit 1
fi
# #2328: managed_role_url internals are platform-neutral. Railway-named
# env vars in the helper would survive a copy-paste into a second T2 row.
if grep -q 'RAILWAY_ROLE_' "$ROOT/scripts/self_host_env.sh"; then
  echo "managed_role_url still uses RAILWAY_ROLE_* internal names" >&2
  exit 1
fi
grep -q 'PLATFORM_ROLE_USER' "$ROOT/scripts/self_host_env.sh" || {
  echo "managed_role_url lost PLATFORM_ROLE_USER" >&2
  exit 1
}

# Unknown platform is refused before anything is read or written; the message
# names the rows that exist.
if run_platform_stdout "$alias_fixture" "$alias_fixture/unknown.out" "$alias_fixture/unknown.err" --platform heroku; then
  echo "--platform heroku unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '알 수 없는 플랫폼: heroku' "$alias_fixture/unknown.err"
grep -Fq 'railway' "$alias_fixture/unknown.err"
test ! -s "$alias_fixture/unknown.out"
if run_platform_stdout "$alias_fixture" "$alias_fixture/shape.out" "$alias_fixture/shape.err" --platform 'Rail way'; then
  echo "--platform with a space unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '알 수 없는 플랫폼' "$alias_fixture/shape.err"
if run_platform_stdout "$alias_fixture" "$alias_fixture/noname.out" "$alias_fixture/noname.err" --platform; then
  echo "--platform without a name unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq -e '--platform 뒤에 플랫폼 이름이 필요하다' "$alias_fixture/noname.err"

# T2 combination rules, independent of flag order.
for combo in \
  "--platform railway --local-build" \
  "--local-build --platform railway" \
  "--platform railway --published-image $GOOD_DIGEST" \
  "--platform railway --public-origin https://other.example.test" \
  "--public-origin https://other.example.test --platform railway" \
  "--platform railway --allow-local-provider" \
  "--allow-local-provider --platform railway" \
  "--railway --platform railway" \
  "--platform railway --platform railway" \
  "--platform railway --compose up -d"; do
  # shellcheck disable=SC2086 — the combo string is a deliberate word list.
  if run_platform_stdout "$alias_fixture" "$alias_fixture/combo.out" "$alias_fixture/combo.err" $combo; then
    echo "T2 combo unexpectedly succeeded: $combo" >&2
    exit 1
  fi
  test ! -s "$alias_fixture/combo.out" || {
    echo "T2 combo wrote stdout before failing: $combo" >&2
    exit 1
  }
done
grep -Fq -e '--platform 은 --compose 와 함께 지정할 수 없다' "$alias_fixture/combo.err"

# T1 (fly · aws-lightsail · gcp-vm): the --public-origin file path plus the
# MOMO_SELF_HOST_PLATFORM stamp outside the heredoc. Prove "same derivation"
# by diffing against a plain --public-origin env on the same ports: the only
# difference is the stamp block.
t1_plain_fixture="$(make_fixture platform-t1-plain)"
run_generator "$t1_plain_fixture" "$t1_plain_fixture/output" 49800 \
  --local-build --public-origin https://fly.example.test
t1_fly_fixture="$(make_fixture platform-t1-fly)"
run_generator "$t1_fly_fixture" "$t1_fly_fixture/output" 49800 \
  --platform fly --local-build --public-origin https://fly.example.test
t1_plain_env="$t1_plain_fixture/infra/rust/local.secrets.env"
t1_fly_env="$t1_fly_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=fly' "$t1_fly_env"
test "$(grep -c '^MOMO_SELF_HOST_PLATFORM=' "$t1_fly_env")" = "1"
grep -Fxq 'OORT_SITE_ADDRESS=fly.example.test' "$t1_fly_env"
grep -Fxq 'MOMO_HOSTED_DELIVERY_ENABLED=true' "$t1_fly_env"
grep -Fxq 'MOMO_SELF_HOST_MODE=local-build' "$t1_fly_env"
grep -Fq 'https://fly.example.test wss://fly.example.test' "$t1_fly_env"
test "$(file_mode "$t1_fly_env")" = "600"
if grep -q '^MOMO_SELF_HOST_PLATFORM=' "$t1_plain_env"; then
  echo "plain --public-origin env carries a platform stamp" >&2
  exit 1
fi
# Strip the stamp block (leading blank line + comment header + key) and the
# files must be identical. Blank lines are held so the one that introduces
# the stamp block is dropped with it, not squeezed globally.
awk '
  index($0, "# --- 플랫폼 프로파일") == 1 { skip = 1; held_blank = 0; next }
  skip { if (index($0, "MOMO_SELF_HOST_PLATFORM=") == 1) skip = 0; next }
  { if (held_blank) print ""; held_blank = 0 }
  $0 == "" { held_blank = 1; next }
  { print }
  END { if (held_blank) print "" }
' "$t1_fly_env" >"$t1_fly_fixture/stripped.env"
diff -u "$t1_plain_env" "$t1_fly_fixture/stripped.env"
# The stamp is outside the heredoc: the canonical key set does not grow.
if awk '
  /^cat >"\$ENV_FILE" <<EOF$/ { grab = 1; next }
  grab && /^EOF$/ { exit }
  grab && index($0, "MOMO_SELF_HOST_PLATFORM=") == 1 { found = 1 }
  END { exit !found }
' "$ROOT/scripts/self_host_env.sh"; then
  echo "MOMO_SELF_HOST_PLATFORM moved into the heredoc — the canonical 47-key set would grow" >&2
  exit 1
fi

# Same row again = idempotent maintenance (secrets untouched, still one stamp).
t1_jwt_before="$(sed -n 's/^JWT_HMAC=//p' "$t1_fly_env")"
run_generator "$t1_fly_fixture" "$t1_fly_fixture/again-output" 49800 \
  --platform fly --public-origin https://fly.example.test
test "$(grep -c '^MOMO_SELF_HOST_PLATFORM=' "$t1_fly_env")" = "1"
test "$(sed -n 's/^JWT_HMAC=//p' "$t1_fly_env")" = "$t1_jwt_before"
grep -Fq '시크릿은 그대로 두고 공개 오리진만 반영했다' "$t1_fly_fixture/again-output"
# A different row on the same env is refused (like a mode change).
if run_generator "$t1_fly_fixture" "$t1_fly_fixture/switch-output" 49800 \
  --platform aws-lightsail --public-origin https://fly.example.test; then
  echo "switching an existing env from fly to aws-lightsail unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '플랫폼 fly 으로 만들었다' "$t1_fly_fixture/switch-output"
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=fly' "$t1_fly_env"
# An env made without a row gets the stamp exactly once when a T1 row is named.
run_generator "$t1_plain_fixture" "$t1_plain_fixture/stamp-output" 49800 \
  --platform gcp-vm --public-origin https://fly.example.test
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=gcp-vm' "$t1_plain_env"
test "$(grep -c '^MOMO_SELF_HOST_PLATFORM=' "$t1_plain_env")" = "1"
grep -Fq 'MOMO_SELF_HOST_PLATFORM=gcp-vm 를 추가했다' "$t1_plain_fixture/stamp-output"

# #2328: an existing stamp that is not a platform_profiles row is refused
# (maintenance without --platform). Character-class is not enough.
unknown_stamp_fixture="$(make_fixture platform-unknown-stamp)"
run_generator "$unknown_stamp_fixture" "$unknown_stamp_fixture/first-output" 49805 \
  --platform fly --local-build --public-origin https://fly.example.test
awk '
  index($0, "MOMO_SELF_HOST_PLATFORM=") == 1 { print "MOMO_SELF_HOST_PLATFORM=not-a-platform"; next }
  { print }
' "$unknown_stamp_fixture/infra/rust/local.secrets.env" >"$unknown_stamp_fixture/stamped.env"
mv "$unknown_stamp_fixture/stamped.env" "$unknown_stamp_fixture/infra/rust/local.secrets.env"
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=not-a-platform' \
  "$unknown_stamp_fixture/infra/rust/local.secrets.env"
if run_generator "$unknown_stamp_fixture" "$unknown_stamp_fixture/unknown-output" 49805 \
  --public-origin https://fly.example.test; then
  echo "existing MOMO_SELF_HOST_PLATFORM=not-a-platform unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq '알 수 없는 MOMO_SELF_HOST_PLATFORM=not-a-platform' \
  "$unknown_stamp_fixture/unknown-output"
grep -Fq 'platform_profiles' "$unknown_stamp_fixture/unknown-output"

# Sabotage: strip the platform_profiles lookup from a copy. The copy must
# accept the unknown stamp — if it still refuses, this case is not testing
# that check. The original must keep the lookup (source grep).
stamp_sabotage="$unknown_stamp_fixture/scripts/self_host_env.sh"
python3 - "$ROOT/scripts/self_host_env.sh" "$stamp_sabotage" <<'PY'
from pathlib import Path
import sys
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
text = src.read_text()
start = text.find("    # #2328: a stamp that is not a platform_profiles row")
if start < 0:
    raise SystemExit("could not locate stamp vs platform_profiles check to sabotage")
end = text.find(
    '    if [ -n "$REQUESTED_PLATFORM" ] && [ "$existing" != "$REQUESTED_PLATFORM" ]; then',
    start,
)
if end < 0:
    raise SystemExit("could not locate end of stamp vs platform_profiles check")
dst.write_text(text[:start] + text[end:])
PY
chmod +x "$stamp_sabotage"
if ! grep -Fq 'platform_profile_field "$existing"' "$ROOT/scripts/self_host_env.sh"; then
  echo "ensure_platform_stamp no longer consults platform_profiles for an existing stamp" >&2
  exit 1
fi
if run_generator "$unknown_stamp_fixture" "$unknown_stamp_fixture/sabotage-output" 49805 \
  --public-origin https://fly.example.test; then
  : # copy without the check accepts the unknown stamp — the check is load-bearing
else
  echo "sabotage (strip platform_profiles lookup) still refused the unknown stamp — check is not the one under test" >&2
  cat "$unknown_stamp_fixture/sabotage-output" >&2
  exit 1
fi
# Restore the real generator for later cases in this fixture dir.
cp "$ROOT/scripts/self_host_env.sh" "$stamp_sabotage"

# T1 without --public-origin is refused: the row says the origin is the flag.
t1_noorigin_fixture="$(make_fixture platform-t1-no-origin)"
for combo in "--platform fly" "--platform fly --local-build" "--platform aws-lightsail --published-image $GOOD_DIGEST"; do
  # shellcheck disable=SC2086
  if run_generator "$t1_noorigin_fixture" "$t1_noorigin_fixture/output" 49810 $combo; then
    echo "T1 without --public-origin unexpectedly succeeded: $combo" >&2
    exit 1
  fi
  grep -Fq '공개 오리진을 --public-origin 으로 받는다' "$t1_noorigin_fixture/output"
  if [ -e "$t1_noorigin_fixture/infra/rust/local.secrets.env" ]; then
    echo "T1 without --public-origin wrote an env file: $combo" >&2
    exit 1
  fi
done
# Every T1 row creates; the stamp is the row name verbatim.
for name in aws-lightsail gcp-vm; do
  row_fixture="$(make_fixture "platform-t1-$name")"
  run_generator "$row_fixture" "$row_fixture/output" 49820 \
    --platform "$name" --published-image "$GOOD_DIGEST" --public-origin "https://$name.example.test"
  grep -Fxq "MOMO_SELF_HOST_PLATFORM=$name" "$row_fixture/infra/rust/local.secrets.env"
  grep -Fxq "OORT_SITE_ADDRESS=$name.example.test" "$row_fixture/infra/rust/local.secrets.env"
  grep -Fxq 'MOMO_SELF_HOST_MODE=published-digest' "$row_fixture/infra/rust/local.secrets.env"
done

# ---------------------------------------------------------------------------
# #2340 — host-network T1: loopback internal URLs + network_mode: host overlay.
# Existing T1/T2 rows stay byte-identical (fly vs plain already diffed above;
# railway alias already cmp'd; URL host for compose T1 stays `postgres`).
# ---------------------------------------------------------------------------
HOST_NETWORK_SERVICES=12
hn_fixture="$(make_fixture platform-host-network)"
run_generator "$hn_fixture" "$hn_fixture/output" 49830 \
  --platform host-network --local-build
hn_env="$hn_fixture/infra/rust/local.secrets.env"
hn_overlay="$hn_fixture/infra/rust/docker-compose.host-network.yml"
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=host-network' "$hn_env"
test "$(grep -c '^MOMO_SELF_HOST_PLATFORM=' "$hn_env")" = "1"
grep -Fxq 'MOMO_SELF_HOST_MODE=local-build' "$hn_env"
# Five internal URL keys (4 heredoc postgres URLs + WORKER outside heredoc).
hn_url_count="$(grep -E '^(MIGRATE_DATABASE_URL|MOMO_APP_DATABASE_URL|RELAY_DATABASE_URL|NOTIFIER_DATABASE_URL|WORKER_DATABASE_URL)=' "$hn_env" | grep -c '127\.0\.0\.1' || true)"
test "$hn_url_count" -eq 5
grep -E '^(MIGRATE_DATABASE_URL|MOMO_APP_DATABASE_URL|RELAY_DATABASE_URL|NOTIFIER_DATABASE_URL|WORKER_DATABASE_URL)=' "$hn_env" \
  | grep -q '@postgres' && {
  echo "host-network env still has @postgres in an internal URL" >&2
  exit 1
}
grep -E '^MIGRATE_DATABASE_URL=postgres://momo:[^@]+@127\.0\.0\.1:5432/momo$' "$hn_env" >/dev/null
grep -E '^MOMO_APP_DATABASE_URL=postgres://momo_app:[^@]+@127\.0\.0\.1:5432/momo$' "$hn_env" >/dev/null
grep -E '^RELAY_DATABASE_URL=postgres://momo_relay:[^@]+@127\.0\.0\.1:5432/momo$' "$hn_env" >/dev/null
grep -E '^NOTIFIER_DATABASE_URL=postgres://momo_notifier:[^@]+@127\.0\.0\.1:5432/momo$' "$hn_env" >/dev/null
grep -E '^WORKER_DATABASE_URL=postgres://momo_worker:[^@]+@127\.0\.0\.1:5432/momo$' "$hn_env" >/dev/null
# Overlay render: YAML key `network_mode: host` exactly once per service
# (12: postgres centrifugo livekit runtime-roles migrate api relay
# webhook-sender agent-worker drive-init web-init web). Header comments
# that mention the string are not counted.
test -f "$hn_overlay"
hn_nm_count="$(grep -c '^    network_mode: host$' "$hn_overlay" || true)"
test "$hn_nm_count" -eq "$HOST_NETWORK_SERVICES"
grep -Fq 'scripts/self_host_env.sh --compose' "$hn_fixture/output"
grep -Fq 'host-network: --compose' "$hn_fixture/output"
# Optional --public-origin still works (Grok Bot adds Funnel later).
hn_pub_fixture="$(make_fixture platform-host-network-origin)"
run_generator "$hn_pub_fixture" "$hn_pub_fixture/output" 49840 \
  --platform host-network --published-image "$GOOD_DIGEST" \
  --public-origin https://hn.example.test
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=host-network' "$hn_pub_fixture/infra/rust/local.secrets.env"
grep -Fxq 'OORT_SITE_ADDRESS=hn.example.test' "$hn_pub_fixture/infra/rust/local.secrets.env"
grep -E '^MIGRATE_DATABASE_URL=.*@127\.0\.0\.1:5432/' "$hn_pub_fixture/infra/rust/local.secrets.env" >/dev/null
# Regression: compose T1 rows still use the postgres service hostname.
grep -E '^MIGRATE_DATABASE_URL=.*@postgres:5432/' "$t1_fly_env" >/dev/null
grep -E '^MOMO_APP_DATABASE_URL=.*@postgres:5432/' "$t1_fly_env" >/dev/null
grep -E '^RELAY_DATABASE_URL=.*@postgres:5432/' "$t1_fly_env" >/dev/null
if grep -q '^WORKER_DATABASE_URL=' "$t1_fly_env"; then
  echo "fly env unexpectedly grew WORKER_DATABASE_URL" >&2
  exit 1
fi

# #2328 / #2373 L1: write_host_network_overlay counts anchored YAML keys
# (`^[[:space:]]*network_mode: host$`). Deleting all 12 keys (comments
# remain) must RED — unanchored grep counted the header and stayed green.
hn_sab_fixture="$(make_fixture platform-host-network-sabotage)"
grep -vE '^[[:space:]]*network_mode: host$' \
  "$hn_sab_fixture/infra/rust/docker-compose.host-network.yml" \
  >"$hn_sab_fixture/infra/rust/docker-compose.host-network.yml.stripped"
mv "$hn_sab_fixture/infra/rust/docker-compose.host-network.yml.stripped" \
  "$hn_sab_fixture/infra/rust/docker-compose.host-network.yml"
# Comments that mention the string must still be there (the old hole).
grep -Fq 'network_mode: host' "$hn_sab_fixture/infra/rust/docker-compose.host-network.yml" || {
  echo "sabotage overlay lost the header comment that unanchored grep counted" >&2
  exit 1
}
if grep -cE '^[[:space:]]*network_mode: host$' \
  "$hn_sab_fixture/infra/rust/docker-compose.host-network.yml" >/dev/null; then
  echo "sabotage failed to delete YAML network_mode keys" >&2
  exit 1
fi
if run_generator "$hn_sab_fixture" "$hn_sab_fixture/output" 49850 \
  --platform host-network --local-build; then
  echo "host-network overlay with all YAML keys deleted unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq 'network_mode: host 가 없다' "$hn_sab_fixture/output"

# #2438 — --claim composes with every image/platform/opt-in flag.
claim_pub="$(make_fixture claim-published)"
run_generator "$claim_pub" "$claim_pub/output" 49770 --published-image "$GOOD_DIGEST" --claim
assert_claim_key "$claim_pub/infra/rust/local.secrets.env" "--published-image --claim"
assert_no_password_key "$claim_pub/infra/rust/local.secrets.env" "--published-image --claim"
grep -Fq -- 'up -d --pull missing --wait' "$claim_pub/output"

claim_origin="$(make_fixture claim-public-origin-create)"
run_generator "$claim_origin" "$claim_origin/output" 49772 \
  --local-build --claim --public-origin https://claim.example.test
assert_claim_key "$claim_origin/infra/rust/local.secrets.env" "--claim --public-origin"
assert_no_password_key "$claim_origin/infra/rust/local.secrets.env" "--claim --public-origin"
grep -Fxq 'OORT_SITE_ADDRESS=claim.example.test' "$claim_origin/infra/rust/local.secrets.env"

claim_fly="$(make_fixture claim-fly)"
run_generator "$claim_fly" "$claim_fly/output" 49774 \
  --platform fly --local-build --claim --public-origin https://fly-claim.example.test
assert_claim_key "$claim_fly/infra/rust/local.secrets.env" "--platform fly --claim"
assert_no_password_key "$claim_fly/infra/rust/local.secrets.env" "--platform fly --claim"
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=fly' "$claim_fly/infra/rust/local.secrets.env"

claim_hn="$(make_fixture claim-host-network)"
run_generator "$claim_hn" "$claim_hn/output" 49776 \
  --platform host-network --local-build --claim
assert_claim_key "$claim_hn/infra/rust/local.secrets.env" "--platform host-network --claim"
assert_no_password_key "$claim_hn/infra/rust/local.secrets.env" "--platform host-network --claim"
grep -Fxq 'MOMO_SELF_HOST_PLATFORM=host-network' "$claim_hn/infra/rust/local.secrets.env"
grep -Fq 'host-network: --compose' "$claim_hn/output"

claim_optin="$(make_fixture claim-local-provider)"
run_generator "$claim_optin" "$claim_optin/output" 49778 \
  --local-build --claim --allow-local-provider
assert_claim_key "$claim_optin/infra/rust/local.secrets.env" "--claim --allow-local-provider"
assert_no_password_key "$claim_optin/infra/rust/local.secrets.env" "--claim --allow-local-provider"
grep -Fxq 'AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1' "$claim_optin/infra/rust/local.secrets.env"

# ---------------------------------------------------------------------------
# #4072 — --with-agents: the same-server Hermes (compose profile `agents`).
# Everything below is read off `docker compose config` (real docker), because
# the failure it guards is "the value is in the env file and never reaches the
# container" (#1534 F1a), and because the lock gate must be IN the rendered
# start command, not merely in a file next to it.
# ---------------------------------------------------------------------------
agents_check() {
  # $1 = compose config --format json file. Exit 0 only when the rendered stack
  # has a Hermes that is private, gate-first, and wired to api + agent-worker.
  python3 - "$1" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
svc = cfg["services"]
h = svc.get("hermes")
bad = []
if h is None:
    bad.append("no hermes service rendered")
else:
    if "ports" in h:
        bad.append("hermes publishes a host port")
    if set(h.get("networks", {})) != {"private"}:
        bad.append("hermes is not on the private network only")
    if h.get("profiles") != ["agents"]:
        bad.append("hermes profile is not exactly [agents]")
    command = " ".join(h.get("command", []))
    gate = command.find("lockgate.py gate")
    exec_at = command.find("exec /opt/hermes/docker/entrypoint-dispatch.sh")
    if gate < 0 or exec_at < 0 or gate > exec_at:
        bad.append("the lock gate does not run before the Hermes dispatcher")
    if not command.startswith("set -eu"):
        bad.append("start command is not fail-closed (set -eu first)")
    if "|| true" in command:
        bad.append("the gate result is swallowed")
    if "@sha256:" not in h.get("image", ""):
        bad.append("hermes image is not digest-pinned")
    mounts = {v["target"]: v for v in h.get("volumes", []) if v.get("type") == "bind"}
    for target in ("/oort/config.yaml", "/oort/lockgate.py", "/oort/login_relay.py", "/oort/mcp_login_probe.py",
                   "/oort/plugins/oort-image-guard"):
        if not mounts.get(target, {}).get("read_only"):
            bad.append("%s is not a read-only mount" % target)
    # #4820 review: the image guard plugin is copied into place BEFORE the gate judges (and canary-tests) it.
    guard_copy = command.find("cp /oort/plugins/oort-image-guard/__init__.py /oort/plugins/oort-image-guard/plugin.yaml /opt/data/plugins/oort-image-guard/")
    if guard_copy < 0 or not (guard_copy < gate):
        bad.append("the image guard plugin is not installed before the lock gate")
    env = h.get("environment", {})
    # #4820 C2a: OORT_SELF_MEDIA_ORIGIN is this edge's own public origin (not a secret): the one origin the image guard lets
    # `image_url` carry. It is Hermes' own variable (lockgate validates it), so it is allowed here, and only it.
    # #4820 C2b 3부: HERMES_MEDIA_DELIVERY_STRICT is Hermes' own strict media delivery flag, a literal `1` (lockgate.py refuses to
    # start the picture tool without exactly that), so it is allowed here too, and it must be there.
    leaked = sorted(k for k in env if k not in ("API_SERVER_ENABLED", "API_SERVER_HOST", "API_SERVER_KEY", "API_SERVER_PORT", "HERMES_LOGIN_RELAY_KEY", "OORT_SELF_MEDIA_ORIGIN", "HERMES_MEDIA_DELIVERY_STRICT"))
    if leaked:
        bad.append("hermes carries variables beyond its own: %s" % ",".join(leaked))
    if env.get("HERMES_MEDIA_DELIVERY_STRICT") != "1":
        bad.append("hermes does not carry HERMES_MEDIA_DELIVERY_STRICT=1 (the lock gate refuses to start the picture tool without it)")
    if env.get("API_SERVER_HOST") != "0.0.0.0":
        bad.append("API_SERVER_HOST is not 0.0.0.0")
    if len(env.get("API_SERVER_KEY", "")) < 32:
        bad.append("API_SERVER_KEY is shorter than 32 characters")
    # #4078: the login relay key is its own secret, present for the sidecar, and gone before the dispatcher.
    relay_key = env.get("HERMES_LOGIN_RELAY_KEY", "")
    if len(relay_key) < 32:
        bad.append("HERMES_LOGIN_RELAY_KEY is shorter than 32 characters")
    launch = command.find("login_relay.py launch")
    unset_at = command.find("unset HERMES_LOGIN_RELAY_KEY")
    if launch < 0 or unset_at < 0 or not (gate < launch < unset_at < exec_at):
        bad.append("the relay is not launched after the gate and unset before the dispatcher")
    if '[ -z "$${HERMES_LOGIN_RELAY_KEY:-}" ] ||' not in command:  # `config` keeps compose's `$$` escape
        bad.append("the relay starts without a key")
    api = svc["api"]["environment"]
    worker = svc["agent-worker"]["environment"]
    if api.get("HERMES_BASE_URL") != "http://hermes:8642/v1" or worker.get("HERMES_BASE_URL") != "http://hermes:8642/v1":
        bad.append("api/agent-worker HERMES_BASE_URL is not the same-server Hermes")
    if "HERMES_LOGIN_RELAY_KEY" in worker or "HERMES_LOGIN_RELAY_URL" in worker:
        bad.append("agent-worker holds the login relay key or address")
    # #4820 C2b 3부: the hosted door's worker half is the operator's attestation. Shipped empty the door is shut; only an
    # operator's exact `1` opens it. Neither half belongs to api.
    if worker.get("OORT_HOSTED_MEDIA_STRICT", ""):
        bad.append("agent-worker ships OORT_HOSTED_MEDIA_STRICT attested (the hosted door must be shut until an operator sets 1)")
    if "OORT_HOSTED_MEDIA_STRICT" in api or "HERMES_MEDIA_DELIVERY_STRICT" in api:
        bad.append("api carries a hosted-door variable (agent-worker and hermes only)")
    if api.get("HERMES_LOGIN_RELAY_KEY") != env.get("HERMES_LOGIN_RELAY_KEY"):
        bad.append("api HERMES_LOGIN_RELAY_KEY differs from the hermes service's")
    if api.get("HERMES_LOGIN_RELAY_URL") != "http://hermes:8643":
        bad.append("api HERMES_LOGIN_RELAY_URL is not the sidecar of the same-server Hermes")
    if api.get("HERMES_API_KEY") != env.get("API_SERVER_KEY") or worker.get("HERMES_API_KEY") != env.get("API_SERVER_KEY"):
        bad.append("api/agent-worker HERMES_API_KEY differs from API_SERVER_KEY")
    for name in ("api", "agent-worker"):
        e = svc[name]["environment"]
        if e.get("AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK") != "1" or "hermes" not in e.get("AGENT_PROVIDER_LOCAL_HOSTS", "").split(","):
            bad.append("%s lacks the exact-host local opt-in for hermes" % name)
        if "*" in e.get("AGENT_PROVIDER_LOCAL_HOSTS", ""):
            bad.append("%s opts in a wildcard host" % name)
    # ADR-0201 증보 v4 G4 (#5369, review RM1/RM2) FLIPS ADR-0203 K-S2's "api only": api and agent-worker carry the SAME THREE
    # declarations. Compose's own `config` renders `${VAR:-}` as a present-but-EMPTY key, so "the same" is: the key is present
    # on BOTH (a missing key is not an empty one — the worker would judge a mode api does not see) and the two values are
    # equal, whichever side differs. The generated team default mode ships TOOLS_LOCKED `1` and the two connection-mode
    # declarations EMPTY on both services.
    for var, default in (
        ("OORT_COHOSTED_AGENT_TOOLS_LOCKED", "1"),
        ("OORT_COHOSTED_AGENT_CONNECTORS_LOCKED", ""),
        ("OORT_COHOSTED_AGENT_CONNECTOR_APPS", ""),
    ):
        for role, e in (("api", api), ("agent-worker", worker)):
            if var not in e:
                bad.append("%s lacks %s (api and agent-worker carry the same three declarations)" % (role, var))
            elif e[var] != default:
                bad.append("%s %s is %r, not the team default mode's %r" % (role, var, e[var], default))
        if api.get(var) != worker.get(var):
            bad.append("api and agent-worker disagree on %s (api %r, agent-worker %r)" % (var, api.get(var), worker.get(var)))
    # The Hermes delegation stays closed as shipped because no kind is declared (the two kind declarations are present and
    # EMPTY): that is the latch (ADR-0201 증보 v4.5, #5685). The per-workspace operator ceiling ships present and EMPTY too,
    # which now means NO operator ceiling (like the two older ceilings), not closed; it is the operator's choice, not the
    # switch. A template that carried a kind declaration would make the first release with the delegation active by itself.
    for var in ("OORT_COHOSTED_AGENT_IMAGE_TOOL", "OORT_COHOSTED_AGENT_SEARCH_TOOL"):
        if worker.get(var) != "":
            bad.append("agent-worker %s is %r (the template declares no Hermes kind: present and empty)" % (var, worker.get(var)))
    for role, e in (("api", api), ("agent-worker", worker)):
        if e.get("TEAM_AI_HERMES_DAILY_CAP") != "":
            bad.append("%s TEAM_AI_HERMES_DAILY_CAP is %r (the template ships it present and EMPTY = no operator ceiling; what keeps the delegation closed is the empty kind declarations checked just above)" % (role, e.get("TEAM_AI_HERMES_DAILY_CAP")))
    # ADR-0245 (#8097): how many turns the worker runs at once, its pool (EMPTY: worked out from the seats) and its door to
    # this Hermes reach the container, and docker leaves a stopped worker the time to put its jobs back in line.
    for var, default in (("WORKER_TURN_SEATS", "1"), ("WORKER_DB_MAX_CONNECTIONS", ""), ("HERMES_CALLS_MAX", "1")):
        if worker.get(var) != default:
            bad.append("agent-worker %s is %r, not %r" % (var, worker.get(var), default))
    if svc["agent-worker"].get("stop_grace_period") != "20s":
        bad.append("agent-worker stop_grace_period is %r, not 20s" % svc["agent-worker"].get("stop_grace_period"))
    for secret in ("DATABASE_URL", "WORKER_DATABASE_URL", "PROVIDER_LINK_MASTER_KEY", "JWT_HMAC"):
        if secret in env:
            bad.append("hermes holds oort secret %s" % secret)
if bad:
    sys.stderr.write("; ".join(bad) + "\n")
    sys.exit(1)
PY
}

agents_fixture="$(make_fixture with-agents)"
run_generator "$agents_fixture" "$agents_fixture/output" 49790 --local-build --with-agents
agents_env="$agents_fixture/infra/rust/local.secrets.env"
for expected in 'COMPOSE_PROFILES=agents' 'HERMES_BASE_URL=http://hermes:8642/v1' \
  'AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1' 'AGENT_PROVIDER_LOCAL_HOSTS=hermes' \
  'OORT_COHOSTED_AGENT_TOOLS_LOCKED=1' 'HERMES_LOGIN_RELAY_URL=http://hermes:8643'; do
  grep -Fxq "$expected" "$agents_env" || { echo "--with-agents: missing $expected" >&2; exit 1; }
done
agents_key="$(sed -n 's/^HERMES_API_KEY=//p' "$agents_env")"
[ "${#agents_key}" -ge 32 ] || { echo "--with-agents: HERMES_API_KEY shorter than the gate's 32" >&2; exit 1; }
if grep -Fq "$agents_key" "$agents_fixture/output"; then
  echo "--with-agents: HERMES_API_KEY leaked to stdout/stderr" >&2
  exit 1
fi
relay_key="$(sed -n 's/^HERMES_LOGIN_RELAY_KEY=//p' "$agents_env")"
[ "${#relay_key}" -ge 32 ] || { echo "--with-agents: HERMES_LOGIN_RELAY_KEY shorter than the sidecar's 32" >&2; exit 1; }
# fake openssl returns one string for every secret, so independence is a static contract (as for the webhook keys):
# the relay key is drawn by its own gen call, never copied from HERMES_API_KEY.
grep -Fq 'rewrite_env_assignment HERMES_LOGIN_RELAY_KEY "$(gen)"' "$ROOT/scripts/self_host_env.sh" || {
  echo "generator no longer draws HERMES_LOGIN_RELAY_KEY from its own gen call" >&2
  exit 1
}
if grep -E 'HERMES_LOGIN_RELAY_KEY[^|]*(HERMES_API_KEY|API_SERVER_KEY)' "$ROOT/scripts/self_host_env.sh" | grep -v '^[[:space:]]*#' | grep -q .; then
  echo "generator derives HERMES_LOGIN_RELAY_KEY from the chat key" >&2
  exit 1
fi
if grep -Fq "$relay_key" "$agents_fixture/output"; then
  echo "--with-agents: HERMES_LOGIN_RELAY_KEY leaked to stdout/stderr" >&2
  exit 1
fi
agents_json="$agents_fixture/agents-compose.json"
(
  cd "$agents_fixture"
  PATH="$real_docker_dir:/usr/bin:/bin" COMPOSE_PROFILES=ambient-profile \
    bash scripts/self_host_env.sh --compose config --format json
) >"$agents_json" 2>"$agents_fixture/agents-compose.stderr" || {
  cat "$agents_fixture/agents-compose.stderr" >&2
  echo "--with-agents: real compose config failed" >&2
  exit 1
}
agents_check "$agents_json" || { echo "--with-agents: rendered stack is not a locked Hermes" >&2; exit 1; }

# Sabotage: each load-bearing property, broken in the rendered config, must fail agents_check.
agents_sabotage() {
  local name="$1" edit="$2" broken="$agents_fixture/sabotage-$1.json"
  python3 - "$agents_json" "$broken" "$edit" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
edit = sys.argv[3]
h = cfg["services"]["hermes"]
api = cfg["services"]["api"]["environment"]
if edit == "no-gate":
    h["command"] = [h["command"][0].replace("/opt/hermes/.venv/bin/python /oort/lockgate.py gate /opt/data/config.yaml; ", "")]
elif edit == "gate-swallowed":
    h["command"] = [h["command"][0].replace("gate /opt/data/config.yaml;", "gate /opt/data/config.yaml || true;")]
elif edit == "published-port":
    h["ports"] = [{"mode": "ingress", "target": 8642, "published": "8642", "protocol": "tcp"}]
elif edit == "oort-secret":
    h["environment"]["PROVIDER_LINK_MASTER_KEY"] = "x"
elif edit == "writable-config":
    for v in h["volumes"]:
        if v.get("target") == "/oort/config.yaml":
            v["read_only"] = False
elif edit == "floating-image":
    h["image"] = "nousresearch/hermes-agent:latest"
elif edit == "wildcard-host":
    api["AGENT_PROVIDER_LOCAL_HOSTS"] = "*"
elif edit == "no-attest":
    api["OORT_COHOSTED_AGENT_TOOLS_LOCKED"] = ""
elif edit == "worker-attest-dropped":  # K-S2 flipped: the worker lost the declaration api has
    del cfg["services"]["agent-worker"]["environment"]["OORT_COHOSTED_AGENT_TOOLS_LOCKED"]
elif edit == "api-connector-apps-only":  # connection mode on api alone
    api["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.gmail"
elif edit == "worker-connector-apps-only":  # and the other direction
    cfg["services"]["agent-worker"]["environment"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.gmail"
elif edit == "api-connectors-locked-only":
    api["OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"] = "1"
elif edit == "worker-connectors-locked-only":
    cfg["services"]["agent-worker"]["environment"]["OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"] = "1"
elif edit == "worker-connectors-locked-zero":  # a `0` is a value, not an absence
    cfg["services"]["agent-worker"]["environment"]["OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"] = "0"
elif edit == "connector-apps-differ":  # both set, not the same list
    api["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.gmail"
    cfg["services"]["agent-worker"]["environment"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.google-calendar"
elif edit == "worker-connector-apps-dropped":  # a missing key is not an empty one
    del cfg["services"]["agent-worker"]["environment"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"]
elif edit == "api-connector-apps-dropped":
    del api["OORT_COHOSTED_AGENT_CONNECTOR_APPS"]
elif edit == "hermes-cap-shipped-set":  # the ceiling ships EMPTY (an operator's choice, not the switch); a value is a drift from that shape, not an opening
    cfg["services"]["agent-worker"]["environment"]["TEAM_AI_HERMES_DAILY_CAP"] = "30"
elif edit == "hermes-kind-shipped-declared":
    cfg["services"]["agent-worker"]["environment"]["OORT_COHOSTED_AGENT_SEARCH_TOOL"] = "1"
elif edit == "worker-seats-dropped":  # set in the env file and never handed to the container (#1534 F1a)
    del cfg["services"]["agent-worker"]["environment"]["WORKER_TURN_SEATS"]
elif edit == "worker-pool-pinned":
    cfg["services"]["agent-worker"]["environment"]["WORKER_DB_MAX_CONNECTIONS"] = "4"
elif edit == "worker-grace-dropped":
    del cfg["services"]["agent-worker"]["stop_grace_period"]
elif edit == "relay-key-kept":
    h["command"] = [h["command"][0].replace("unset HERMES_LOGIN_RELAY_KEY; ", "")]
elif edit == "relay-before-gate":
    c = h["command"][0]
    relay = c[c.index("[ -z "):c.index("unset HERMES_LOGIN_RELAY_KEY; ")]
    h["command"] = [c.replace(relay, "").replace("set -eu; ", "set -eu; " + relay, 1)]
elif edit == "relay-url-elsewhere":
    api["HERMES_LOGIN_RELAY_URL"] = "http://relay.example:8643"
elif edit == "relay-key-differs-on-api":
    api["HERMES_LOGIN_RELAY_KEY"] = "x" * 40
elif edit == "relay-on-worker":
    cfg["services"]["agent-worker"]["environment"]["HERMES_LOGIN_RELAY_KEY"] = h["environment"]["HERMES_LOGIN_RELAY_KEY"]
elif edit == "guard-not-installed":
    c = h["command"][0]
    h["command"] = [c.replace("cp /oort/plugins/oort-image-guard/__init__.py /oort/plugins/oort-image-guard/plugin.yaml /opt/data/plugins/oort-image-guard/; ", "")]
elif edit == "guard-after-gate":
    c = h["command"][0]
    copy = "cp /oort/plugins/oort-image-guard/__init__.py /oort/plugins/oort-image-guard/plugin.yaml /opt/data/plugins/oort-image-guard/; "
    gate_cmd = "/opt/hermes/.venv/bin/python /oort/lockgate.py gate /opt/data/config.yaml; "
    h["command"] = [c.replace(copy, "").replace(gate_cmd, gate_cmd + copy, 1)]
elif edit == "writable-guard":
    for v in h["volumes"]:
        if v.get("target") == "/oort/plugins/oort-image-guard":
            v["read_only"] = False
elif edit == "no-media-strict":
    h["environment"].pop("HERMES_MEDIA_DELIVERY_STRICT", None)
elif edit == "media-strict-wrong":
    h["environment"]["HERMES_MEDIA_DELIVERY_STRICT"] = "true"
elif edit == "door-attested-by-default":
    cfg["services"]["agent-worker"]["environment"]["OORT_HOSTED_MEDIA_STRICT"] = "1"
elif edit == "door-var-on-api":
    api["OORT_HOSTED_MEDIA_STRICT"] = "1"
else:
    raise SystemExit("unknown sabotage " + edit)
json.dump(cfg, open(sys.argv[2], "w"))
PY
  if agents_check "$broken" 2>/dev/null; then
    echo "--with-agents sabotage '$name' still passed — the check is not load-bearing" >&2
    exit 1
  fi
}
for sab in no-gate gate-swallowed published-port oort-secret writable-config floating-image wildcard-host no-attest \
  relay-key-kept relay-before-gate relay-on-worker relay-url-elsewhere relay-key-differs-on-api \
  guard-not-installed guard-after-gate writable-guard no-media-strict media-strict-wrong door-attested-by-default door-var-on-api \
  worker-attest-dropped api-connector-apps-only worker-connector-apps-only api-connectors-locked-only \
  worker-connectors-locked-only worker-connectors-locked-zero connector-apps-differ worker-connector-apps-dropped \
  api-connector-apps-dropped hermes-cap-shipped-set hermes-kind-shipped-declared \
  worker-seats-dropped worker-pool-pinned worker-grace-dropped; do
  agents_sabotage "$sab" "$sab"
done
echo "with-agents: rendered Hermes private + gate-first + wired + relay key separate and unset before exec + image guard plugin installed before the gate from a read-only mount + strict media delivery on (hermes) and the hosted door shut by default (agent-worker) + api and agent-worker carry the SAME THREE OORT_COHOSTED_AGENT_* declarations (ADR-0201 증보 v4 G4, K-S2 flipped) and the Hermes delegation ships closed + one seat, its pool and one place at Hermes reach agent-worker, with 20 s to stop (ADR-0245); 34 sabotages RED"

# Add-only on the existing env: the generated key is never replaced, a re-run of
# --allow-local-provider alone keeps the Hermes host, and a second --with-agents
# run changes nothing.
cp "$agents_env" "$agents_fixture/env.before"
run_generator "$agents_fixture" "$agents_fixture/rerun-output" 49790 --local-build --with-agents
cmp -s "$agents_env" "$agents_fixture/env.before" || { echo "--with-agents re-run changed the env" >&2; exit 1; }
run_generator "$agents_fixture" "$agents_fixture/rerun2-output" 49790 --local-build --allow-local-provider
grep -Fxq 'AGENT_PROVIDER_LOCAL_HOSTS=host.docker.internal,hermes' "$agents_env" || {
  echo "--allow-local-provider re-run dropped the hermes host: $(grep '^AGENT_PROVIDER_LOCAL_HOSTS=' "$agents_env")" >&2
  exit 1
}
[ "$(sed -n 's/^HERMES_API_KEY=//p' "$agents_env")" = "$agents_key" ] || { echo "HERMES_API_KEY was rewritten" >&2; exit 1; }
[ "$(grep -c '^HERMES_API_KEY=' "$agents_env")" = "1" ] || { echo "duplicate HERMES_API_KEY" >&2; exit 1; }

# --allow-local-provider first, then --with-agents: both hosts, one line.
merge_fixture="$(make_fixture with-agents-merge)"
run_generator "$merge_fixture" "$merge_fixture/output" 49794 --local-build --allow-local-provider --with-agents
grep -Fxq 'AGENT_PROVIDER_LOCAL_HOSTS=host.docker.internal,hermes' "$merge_fixture/infra/rust/local.secrets.env" || {
  echo "--allow-local-provider --with-agents did not merge hosts" >&2
  exit 1
}

# Without the flag nothing about Hermes exists: no keys, no service, an empty api declaration.
plain_fixture="$(make_fixture without-agents)"
run_generator "$plain_fixture" "$plain_fixture/output" 49798 --local-build
if grep -E '^(HERMES_|COMPOSE_PROFILES=|OORT_COHOSTED_)' "$plain_fixture/infra/rust/local.secrets.env"; then
  echo "default env carries Hermes keys" >&2
  exit 1
fi
(
  cd "$plain_fixture"
  PATH="$real_docker_dir:/usr/bin:/bin" bash scripts/self_host_env.sh --compose config --services
) >"$plain_fixture/services.txt"
if grep -Fxq hermes "$plain_fixture/services.txt"; then
  echo "default stack renders the hermes service" >&2
  exit 1
fi

# An env that already declares another Hermes is refused, not overwritten.
foreign_fixture="$(make_fixture with-agents-foreign)"
run_generator "$foreign_fixture" "$foreign_fixture/output" 49802 --local-build
printf 'HERMES_BASE_URL=https://hermes.example.test/v1\n' >>"$foreign_fixture/infra/rust/local.secrets.env"
if run_generator "$foreign_fixture" "$foreign_fixture/refuse-output" 49802 --local-build --with-agents; then
  echo "--with-agents overwrote a foreign HERMES_BASE_URL" >&2
  exit 1
fi
grep -Fq 'HERMES_BASE_URL' "$foreign_fixture/refuse-output"
grep -Fxq 'HERMES_BASE_URL=https://hermes.example.test/v1' "$foreign_fixture/infra/rust/local.secrets.env"
! grep -q '^OORT_COHOSTED_AGENT_TOOLS_LOCKED=' "$foreign_fixture/infra/rust/local.secrets.env" || {
  echo "attestation written next to a foreign Hermes" >&2
  exit 1
}

# Review L2/L3: a host list that holds a glob character must not expand against the
# working directory, and a value with a backslash must stay one line.
glob_fixture="$(make_fixture with-agents-glob)"
run_generator "$glob_fixture" "$glob_fixture/output" 49810 --local-build
: >"$glob_fixture/fileA"; : >"$glob_fixture/fileB"
printf 'AGENT_PROVIDER_LOCAL_HOSTS=*,host.docker.internal\n' >>"$glob_fixture/infra/rust/local.secrets.env"
run_generator "$glob_fixture" "$glob_fixture/glob-output" 49810 --local-build --with-agents
grep -Fxq 'AGENT_PROVIDER_LOCAL_HOSTS=*,host.docker.internal,hermes' "$glob_fixture/infra/rust/local.secrets.env" || {
  echo "glob in AGENT_PROVIDER_LOCAL_HOSTS was expanded or dropped: $(grep '^AGENT_PROVIDER_LOCAL_HOSTS=' "$glob_fixture/infra/rust/local.secrets.env")" >&2
  exit 1
}
[ "$(grep -c '^AGENT_PROVIDER_LOCAL_HOSTS=' "$glob_fixture/infra/rust/local.secrets.env")" = "1" ]
bs_fixture="$(make_fixture with-agents-backslash)"
run_generator "$bs_fixture" "$bs_fixture/output" 49814 --local-build
printf 'AGENT_PROVIDER_LOCAL_HOSTS=a\\nb\n' >>"$bs_fixture/infra/rust/local.secrets.env"
run_generator "$bs_fixture" "$bs_fixture/bs-output" 49814 --local-build --with-agents
[ "$(grep -c '^AGENT_PROVIDER_LOCAL_HOSTS=' "$bs_fixture/infra/rust/local.secrets.env")" = "1" ]
! grep -qx 'b,hermes' "$bs_fixture/infra/rust/local.secrets.env" || { echo "backslash value was split into two lines" >&2; exit 1; }

# ADR-0201 증보 v4 G4: a connection-mode declaration the operator left in the env is kept untouched and only NAMED (never
# with its value) — api and agent-worker both read it, and while it is set the worker keeps the Hermes delegation shut. An
# empty one, and a default run, say nothing.
if grep -Fq '연결 모드 선언이 env 에 남아 있다' "$agents_fixture/output" "$agents_fixture/rerun-output"; then
  echo "--with-agents named a connection-mode declaration that was not set" >&2
  exit 1
fi
conn_fixture="$(make_fixture with-agents-connection)"
run_generator "$conn_fixture" "$conn_fixture/output" 49818 --local-build
printf 'OORT_COHOSTED_AGENT_CONNECTORS_LOCKED=0\nOORT_COHOSTED_AGENT_CONNECTOR_APPS=com.momo.plugins.gmail\n' \
  >>"$conn_fixture/infra/rust/local.secrets.env"
run_generator "$conn_fixture" "$conn_fixture/conn-output" 49818 --local-build --with-agents
grep -Fq '연결 모드 선언이 env 에 남아 있다: OORT_COHOSTED_AGENT_CONNECTORS_LOCKED OORT_COHOSTED_AGENT_CONNECTOR_APPS' "$conn_fixture/conn-output" || {
  echo "--with-agents did not name the leftover connection-mode declarations: $(cat "$conn_fixture/conn-output")" >&2
  exit 1
}
if grep -Fq 'com.momo.plugins.gmail' "$conn_fixture/conn-output"; then
  echo "--with-agents printed the value of a connection-mode declaration" >&2
  exit 1
fi
grep -Fxq 'OORT_COHOSTED_AGENT_CONNECTOR_APPS=com.momo.plugins.gmail' "$conn_fixture/infra/rust/local.secrets.env" || {
  echo "--with-agents rewrote the operator's connection-mode declaration" >&2
  exit 1
}
grep -Fxq 'OORT_COHOSTED_AGENT_TOOLS_LOCKED=1' "$conn_fixture/infra/rust/local.secrets.env"
conn_empty_fixture="$(make_fixture with-agents-connection-empty)"
run_generator "$conn_empty_fixture" "$conn_empty_fixture/output" 49822 --local-build
printf 'OORT_COHOSTED_AGENT_CONNECTORS_LOCKED=\nOORT_COHOSTED_AGENT_CONNECTOR_APPS=\n' >>"$conn_empty_fixture/infra/rust/local.secrets.env"
run_generator "$conn_empty_fixture" "$conn_empty_fixture/empty-output" 49822 --local-build --with-agents
if grep -Fq '연결 모드 선언이 env 에 남아 있다' "$conn_empty_fixture/empty-output"; then
  echo "--with-agents named an EMPTY connection-mode declaration" >&2
  exit 1
fi

echo "with-agents: add-only re-run, host merge both orders, foreign HERMES_BASE_URL refused, default stack has no hermes, a leftover connection-mode declaration is named (never its value) and kept"
# Railway renders the catalog (infra/railway/railway.json), not a file.
if run_generator "$(make_fixture with-agents-railway)" "$TMP_ROOT/agents-railway-output" 49806 \
  --platform railway --with-agents; then
  echo "--platform railway --with-agents unexpectedly succeeded" >&2
  exit 1
fi

run_huddle_knob_contract
# Real docker compose config: --huddle brings in livekit + huddle-notifier; off omits both.
(
  cd "$TMP_ROOT/huddle-main-on"
  PATH="$real_docker_dir:/usr/bin:/bin" COMPOSE_PROFILES=ambient-profile \
    bash scripts/self_host_env.sh --compose config --services
) >"$TMP_ROOT/huddle-main-on/services.txt"
grep -Fxq livekit "$TMP_ROOT/huddle-main-on/services.txt" || { echo "--huddle compose config missing livekit" >&2; exit 1; }
grep -Fxq huddle-notifier "$TMP_ROOT/huddle-main-on/services.txt" || { echo "--huddle compose config missing huddle-notifier" >&2; exit 1; }
if grep -Fxq livekit "$plain_fixture/services.txt" || grep -Fxq huddle-notifier "$plain_fixture/services.txt"; then
  echo "default stack unexpectedly renders livekit or huddle-notifier" >&2
  exit 1
fi

echo "self-host image mode contract: PASS"

# Real docker proof is a separate script so local_gate profiles do not each
# spend ~40s on busybox stacks. Invoke explicitly:
#   scripts/tests/test_self_host_stack_collision_docker.sh
bash -n "$ROOT/scripts/tests/test_self_host_stack_collision_docker.sh"
if [ "${SELF_HOST_RUN_DOCKER_PROOF:-}" = "1" ]; then
  bash "$ROOT/scripts/tests/test_self_host_stack_collision_docker.sh"
fi
