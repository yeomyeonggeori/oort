#!/usr/bin/env bash
# Shared isolated PostgreSQL 18 runner helpers for scripts/verify_*.sh (#6347).
#
# Sourced by thin verifier wrappers; never executed directly.
# Preserves three verifier families without weakening ownership, secret-argv,
# or volume-reclaim (#5606) contracts:
#   1. oort_pg_owned_*  — nonce-labeled single PG18 container, tri-state
#                         inspect/list absence proof, 0600 env-file, external
#                         DATABASE_URL refusal, optional daemon-free self-test.
#   2. oort_pg_net_*    — multi-resource tri-state Docker helpers (container /
#                         network / volume / image) + private-file helpers for
#                         network-isolated ephemeral-port verifiers.
#   3. oort_pg_fixed_*  — fixed-name PG18 container with pre-clean, 0600
#                         env-file, deadline/attempts readiness, and -f -v
#                         cleanup trap.

# Guard against accidental double sourcing.
if [ "${OORT_ISOLATED_PG_RUNNER_LOADED:-0}" = "1" ]; then
  return 0
fi
OORT_ISOLATED_PG_RUNNER_LOADED=1

OORT_PG_DEFAULT_IMAGE="pgvector/pgvector:0.8.7-pg18-trixie@sha256:9d9c930220cb9bf2f956d10a8f909cf9973d9672ca0278aef2c1e6facccad2e0"
DOCKER_BIN="${DOCKER_BIN:-docker}"
GREP_BIN="${GREP_BIN:-grep}"

# ---------------------------------------------------------------------------
# Common prerequisite and private-file helpers
# ---------------------------------------------------------------------------

oort_pg_require_cmds() {
  local tag="$1" cmd
  shift
  for cmd in "$@"; do
    command -v "$cmd" >/dev/null 2>&1 || {
      echo "[$tag] missing required command: $cmd" >&2
      exit 1
    }
  done
}

# Modes:
#   export     — locate psql on PATH or Homebrew libpq dirs and prepend to PATH
#   check_dirs — verify psql on PATH or MOMO_LIBPQ_BIN_DIRS without mutating PATH
#   path_only  — require psql directly on PATH
oort_pg_resolve_psql() {
  local tag="$1" mode="${2:-export}" msg="${3:-}" psql_dir candidate found=0
  case "$mode" in
    export)
      if command -v psql >/dev/null 2>&1; then
        psql_dir="$(dirname "$(command -v psql)")"
      elif [ -x /opt/homebrew/opt/libpq/bin/psql ]; then
        psql_dir=/opt/homebrew/opt/libpq/bin
      elif [ -x /usr/local/opt/libpq/bin/psql ]; then
        psql_dir=/usr/local/opt/libpq/bin
      else
        echo "[$tag] ${msg:-psql not found}" >&2
        exit 1
      fi
      export PATH="$psql_dir:$PATH"
      ;;
    check_dirs)
      if ! command -v psql >/dev/null 2>&1; then
        for candidate in ${MOMO_LIBPQ_BIN_DIRS:-/opt/homebrew/opt/libpq/bin /usr/local/opt/libpq/bin}; do
          if [ -x "$candidate/psql" ]; then
            found=1
            break
          fi
        done
        if [ "$found" != "1" ]; then
          echo "[$tag] ${msg:-psql not found on PATH or in the Homebrew libpq locations the test falls back to}" >&2
          exit 1
        fi
      fi
      ;;
    path_only)
      command -v psql >/dev/null 2>&1 || {
        echo "[$tag] ${msg:-missing psql}" >&2
        exit 1
      }
      ;;
    *)
      echo "[$tag] internal error: unknown psql mode '$mode'" >&2
      exit 1
      ;;
  esac
}

file_identity() {
  stat -f '%d:%i:%u:%Lp' -- "$1" 2>/dev/null || stat -c '%d:%i:%u:%a' -- "$1" 2>/dev/null
}

file_uid() {
  stat -f '%u' -- "$1" 2>/dev/null || stat -c '%u' -- "$1" 2>/dev/null
}

file_mode() {
  stat -f '%Lp' -- "$1" 2>/dev/null || stat -c '%a' -- "$1" 2>/dev/null
}

private_file_is_safe() {
  local path="$1"
  [ -f "$path" ] &&
    [ ! -L "$path" ] &&
    [ "$(file_uid "$path")" = "$(id -u)" ] &&
    [ "$(file_mode "$path")" = "600" ]
}

write_private_lines() {
  local path="$1"
  shift
  [ ! -e "$path" ] && [ ! -L "$path" ] || return 1
  (umask 077; : >"$path") || return 1
  local line
  for line in "$@"; do
    printf '%s\n' "$line" >>"$path" || return 1
  done
  chmod 600 "$path" || return 1
  private_file_is_safe "$path"
}

# ---------------------------------------------------------------------------
# Family 1: nonce-labeled single PG18 container with tri-state ownership proof
# ---------------------------------------------------------------------------

OORT_PG_TAG=""
OORT_PG_EXTRA_DB_URL_VAR=""
OORT_PG_PORT=""
OORT_PG_PROJECT=""
OORT_PG_OWNERSHIP_LABEL=""
OORT_PG_IMAGE="$OORT_PG_DEFAULT_IMAGE"
OORT_PG_INVOCATION_ID_TOOL="openssl"
OORT_PG_CHECK_DOCKER_VERSION=0
OORT_PG_FORBID_KEEP_STACK_VAR=""
OORT_PG_EXTRA_CLEANUP_FN=""
OORT_PG_PSQL_MISSING_MSG=""

INVOCATION_ID=""
PG_CONTAINER=""
PG_CONTAINER_ID=""
MUTATION_STARTED=0
CLEANUP_DONE=0
ENV_FILE=""
ENV_FILE_ID=""

oort_pg_owned_label_refs() {
  "$DOCKER_BIN" ps -aq --no-trunc --filter "label=$OORT_PG_OWNERSHIP_LABEL=$INVOCATION_ID"
}

oort_pg_owned_verify_binding() {
  local binding='' by_name='' labels='' rc=0
  docker_query_state container "$PG_CONTAINER_ID" \
    "{{.Id}}|{{.Name}}|{{index .Config.Labels \"$OORT_PG_OWNERSHIP_LABEL\"}}" binding || rc=$?
  [ "$rc" -eq 0 ] || return 1
  [ "$binding" = "$PG_CONTAINER_ID|/$PG_CONTAINER|$INVOCATION_ID" ] || return 1
  rc=0
  docker_query_state container "$PG_CONTAINER" '{{.Id}}' by_name || rc=$?
  [ "$rc" -eq 0 ] && [ "$by_name" = "$PG_CONTAINER_ID" ] || return 1
  labels="$(oort_pg_owned_label_refs)" || return 1
  [ "$labels" = "$PG_CONTAINER_ID" ]
}

oort_pg_owned_remove() {
  local labels=''
  oort_pg_owned_verify_binding || {
    echo "[$OORT_PG_TAG] cleanup ownership check failed; refusing container removal" >&2
    return 1
  }
  "$DOCKER_BIN" rm -f -v "$PG_CONTAINER_ID" >/dev/null || return 1
  docker_require_absent container "$PG_CONTAINER_ID" || return 1
  docker_require_absent container "$PG_CONTAINER" || return 1
  labels="$(oort_pg_owned_label_refs)" || return 1
  [ -z "$labels" ]
}

oort_pg_owned_remove_env_file() {
  [ -n "$ENV_FILE" ] || return 0
  case "$ENV_FILE" in "${TMPDIR:-/tmp}/momo-${OORT_PG_TAG}-env."*) ;; *) return 1 ;; esac
  if [ -e "$ENV_FILE" ] || [ -L "$ENV_FILE" ]; then
    [ -f "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ] && [ "$(file_identity "$ENV_FILE")" = "$ENV_FILE_ID" ] || return 1
    rm -f -- "$ENV_FILE" || return 1
  fi
  ENV_FILE=""
  ENV_FILE_ID=""
}

oort_pg_owned_init() {
  local extra_db_val='' keep_val='0'
  if [ -n "$OORT_PG_EXTRA_DB_URL_VAR" ]; then
    extra_db_val="${!OORT_PG_EXTRA_DB_URL_VAR:-}"
  fi
  if [ -n "${DATABASE_URL:-}" ] || [ -n "$extra_db_val" ]; then
    echo "[$OORT_PG_TAG] external DATABASE_URL is forbidden; isolated Docker is mandatory" >&2
    exit 1
  fi

  oort_pg_require_cmds "$OORT_PG_TAG" cargo docker
  case "$OORT_PG_INVOCATION_ID_TOOL" in
    openssl) oort_pg_require_cmds "$OORT_PG_TAG" openssl ;;
    python3) oort_pg_require_cmds "$OORT_PG_TAG" python3 ;;
    *)
      echo "[$OORT_PG_TAG] internal error: unsupported invocation id tool" >&2
      exit 1
      ;;
  esac
  oort_pg_resolve_psql "$OORT_PG_TAG" export "$OORT_PG_PSQL_MISSING_MSG"

  if ! [[ "$OORT_PG_PROJECT" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,70}$ ]]; then
    echo "[$OORT_PG_TAG] project prefix must be 1..71 safe name characters" >&2
    exit 1
  fi
  case "$OORT_PG_PORT" in
    ''|*[!0-9]*)
      echo "[$OORT_PG_TAG] PG port must be decimal: $OORT_PG_PORT" >&2
      exit 1
      ;;
  esac
  if [ -n "$OORT_PG_FORBID_KEEP_STACK_VAR" ]; then
    keep_val="${!OORT_PG_FORBID_KEEP_STACK_VAR:-0}"
    if [ "$keep_val" != "0" ]; then
      echo "[$OORT_PG_TAG] KEEP_STACK is forbidden: retained stacks are non-evidence and cannot produce PASS" >&2
      exit 1
    fi
  fi

  case "$OORT_PG_INVOCATION_ID_TOOL" in
    openssl) INVOCATION_ID="$(openssl rand -hex 16)" ;;
    python3) INVOCATION_ID="$(python3 -c 'import secrets; print(secrets.token_hex(16))')" ;;
  esac
  if ! [[ "$INVOCATION_ID" =~ ^[0-9a-f]{32}$ ]]; then
    echo "[$OORT_PG_TAG] failed to create invocation identity" >&2
    exit 1
  fi
  PG_CONTAINER="${OORT_PG_PROJECT}-${INVOCATION_ID}-pg"
  PG_CONTAINER_ID=""
  MUTATION_STARTED=0
  CLEANUP_DONE=0
  ENV_FILE=""
  ENV_FILE_ID=""
}

oort_pg_owned_verify_cleanup_contract() {
  local fake="$1" id_char="$2"
  local original_docker="$DOCKER_BIN" state rc=0 ignored=''
  state="$(mktemp -d "${TMPDIR:-/tmp}/momo-${OORT_PG_TAG}-cleanup.XXXXXX")"
  [ -x "$fake" ] || chmod 755 "$fake"
  export FAKE_DOCKER_STATE="$state"
  FAKE_DOCKER_ID="$(printf '%64s' '' | tr ' ' "$id_char")"
  export FAKE_DOCKER_ID
  export FAKE_DOCKER_NAME="$PG_CONTAINER" FAKE_DOCKER_NONCE="$INVOCATION_ID"
  DOCKER_BIN="$fake"
  PG_CONTAINER_ID="$FAKE_DOCKER_ID"

  touch "$state/present" "$state/inspect_error"
  docker_query_state container "$PG_CONTAINER_ID" '{{.Id}}' ignored || rc=$?
  [ "$rc" -eq 2 ] || { DOCKER_BIN="$original_docker"; rm -f "$state"/*; rmdir "$state"; return 1; }
  touch "$state/list_error"
  rc=0
  docker_query_state container "$PG_CONTAINER" '{{.Id}}' ignored || rc=$?
  [ "$rc" -eq 2 ] || { DOCKER_BIN="$original_docker"; rm -f "$state"/*; rmdir "$state"; return 1; }
  rm -f "$state/inspect_error" "$state/list_error"
  oort_pg_owned_verify_binding
  touch "$state/remove_lie"
  ! oort_pg_owned_remove 2>/dev/null
  rm -f "$state/remove_lie"
  oort_pg_owned_remove
  [ ! -e "$state/present" ]
  DOCKER_BIN="$original_docker"
  rmdir "$state"
  echo "[$OORT_PG_TAG] PASS daemon-free cleanup tri-state/removal contract"
}

oort_pg_owned_cleanup_trap() {
  local rc=$? labels=''
  trap - EXIT INT TERM
  if ! oort_pg_owned_remove_env_file; then
    [ "$rc" -ne 0 ] || rc=1
  fi
  if [ -n "$OORT_PG_EXTRA_CLEANUP_FN" ]; then
    "$OORT_PG_EXTRA_CLEANUP_FN" || { [ "$rc" -ne 0 ] || rc=1; }
  fi
  if [ "$CLEANUP_DONE" -eq 0 ] && [ "$MUTATION_STARTED" -eq 1 ]; then
    if [ -z "$PG_CONTAINER_ID" ]; then
      labels="$(oort_pg_owned_label_refs 2>/dev/null)" || { [ "$rc" -ne 0 ] || rc=1; exit "$rc"; }
      if [ -n "$labels" ]; then
        if [ "$(printf '%s\n' "$labels" | wc -l | tr -d ' ')" -eq 1 ]; then
          PG_CONTAINER_ID="$labels"
        else
          [ "$rc" -ne 0 ] || rc=1
          exit "$rc"
        fi
      fi
    fi
    if [ -n "$PG_CONTAINER_ID" ] && ! oort_pg_owned_remove; then
      [ "$rc" -ne 0 ] || rc=1
    else
      CLEANUP_DONE=1
    fi
  fi
  exit "$rc"
}

oort_pg_owned_start() {
  if [ "$OORT_PG_CHECK_DOCKER_VERSION" -eq 1 ]; then
    "$DOCKER_BIN" version >/dev/null 2>&1 || {
      echo "[$OORT_PG_TAG] docker daemon is unavailable" >&2
      exit 1
    }
  fi

  trap oort_pg_owned_cleanup_trap EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  ENV_FILE="$(mktemp "${TMPDIR:-/tmp}/momo-${OORT_PG_TAG}-env.XXXXXX")"
  chmod 600 "$ENV_FILE"
  ENV_FILE_ID="$(file_identity "$ENV_FILE")"
  printf '%s\n' 'POSTGRES_DB=momo' 'POSTGRES_USER=momo' 'POSTGRES_PASSWORD=momo' >"$ENV_FILE"
  MUTATION_STARTED=1
  PG_CONTAINER_ID="$("$DOCKER_BIN" run -d --name "$PG_CONTAINER" \
    --label com.momo.janitor.managed=true \
    --label "$OORT_PG_OWNERSHIP_LABEL=$INVOCATION_ID" \
    --env-file "$ENV_FILE" \
    -p "127.0.0.1:${OORT_PG_PORT}:5432" \
    "$OORT_PG_IMAGE")"
  oort_pg_owned_remove_env_file
  if ! valid_docker_object_id "$PG_CONTAINER_ID"; then
    echo "[$OORT_PG_TAG] docker run returned an invalid container id" >&2
    PG_CONTAINER_ID=""
    exit 1
  fi
  oort_pg_owned_verify_binding || {
    echo "[$OORT_PG_TAG] created container ownership could not be proven" >&2
    exit 1
  }

  local attempt
  for attempt in $(seq 1 60); do
    : "$attempt"
    if "$DOCKER_BIN" exec "$PG_CONTAINER_ID" pg_isready -U momo -d momo >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  "$DOCKER_BIN" exec "$PG_CONTAINER_ID" pg_isready -U momo -d momo >/dev/null

  export DATABASE_URL="postgres://momo:momo@127.0.0.1:${OORT_PG_PORT}/momo"
  export MOMO_APP_PASSWORD="momo_app_dev_pw"
  export PGHOST="127.0.0.1"
  export PGPORT="$OORT_PG_PORT"
  export PGDATABASE="momo"
  export PGUSER="momo"
  export PGPASSWORD="momo"
}

oort_pg_owned_teardown() {
  oort_pg_owned_remove
  CLEANUP_DONE=1
}

# ---------------------------------------------------------------------------
# Family 2: multi-resource tri-state Docker helpers (network + ephemeral PG)
# ---------------------------------------------------------------------------

owned_resource_matches() {
  local expected_id="$1" actual_id="$2" expected_label="$3" actual_label="$4"
  local expected_name="$5" actual_name="$6"
  [ -n "$expected_id" ] &&
    [ "$actual_id" = "$expected_id" ] &&
    [ "$actual_label" = "$expected_label" ] &&
    [ "$actual_name" = "$expected_name" ]
}

valid_docker_object_id() { [[ "$1" =~ ^[0-9a-f]{64}$ ]]; }
valid_docker_image_id() { [[ "$1" =~ ^sha256:[0-9a-f]{64}$ ]]; }

# Pipe-free exact membership: `printf | grep -q` is unsafe under pipefail when
# grep finds an early line and printf exits 141/SIGPIPE. Return 0=found,
# 1=not found, 2=grep/read failure.
exact_ref_membership() {
  local refs="$1" ref="$2" grep_rc=0
  "$GREP_BIN" -Fqx -- "$ref" <<<"$refs" || grep_rc=$?
  case "$grep_rc" in
    0) return 0 ;;
    1) return 1 ;;
    *) return 2 ;;
  esac
}

docker_full_refs() {
  local kind="$1"
  case "$kind" in
    container) "$DOCKER_BIN" ps -aq --no-trunc ;;
    network) "$DOCKER_BIN" network ls -q --no-trunc ;;
    volume) "$DOCKER_BIN" volume ls -q ;;
    image) "$DOCKER_BIN" image ls -aq --no-trunc ;;
    *) return 2 ;;
  esac
}

# 0=present/readable, 1=proven absent by full list, 2=daemon/read/parse ambiguity.
docker_query_state() {
  local kind="$1" ref="$2" format="$3" output_var="$4"
  local output refs membership_rc=0
  case "$kind" in
    container) output="$("$DOCKER_BIN" inspect --format "$format" "$ref" 2>/dev/null)" && {
      printf -v "$output_var" '%s' "$output"; return 0;
    } ;;
    network) output="$("$DOCKER_BIN" network inspect --format "$format" "$ref" 2>/dev/null)" && {
      printf -v "$output_var" '%s' "$output"; return 0;
    } ;;
    volume) output="$("$DOCKER_BIN" volume inspect --format "$format" "$ref" 2>/dev/null)" && {
      printf -v "$output_var" '%s' "$output"; return 0;
    } ;;
    image) output="$("$DOCKER_BIN" image inspect --format "$format" "$ref" 2>/dev/null)" && {
      printf -v "$output_var" '%s' "$output"; return 0;
    } ;;
    *) return 2 ;;
  esac
  refs="$(docker_full_refs "$kind" 2>/dev/null)" || return 2
  exact_ref_membership "$refs" "$ref" || membership_rc=$?
  case "$membership_rc" in
    0) return 2 ;;
    1) ;;
    *) return 2 ;;
  esac
  printf -v "$output_var" '%s' ''
  return 1
}

docker_image_ref_query_state() {
  local ref="$1" format="$2" output_var="$3" output ids
  output="$("$DOCKER_BIN" image inspect --format "$format" "$ref" 2>/dev/null)" && {
    printf -v "$output_var" '%s' "$output"
    return 0
  }
  ids="$("$DOCKER_BIN" image ls -q --no-trunc "$ref" 2>/dev/null)" || return 2
  [ -z "$ids" ] || return 2
  printf -v "$output_var" '%s' ''
  return 1
}

docker_require_absent() {
  local kind="$1" ref="$2" ignored='' rc=0
  docker_query_state "$kind" "$ref" '{{.Id}}' ignored || rc=$?
  : "$ignored"
  [ "$rc" -eq 1 ]
}

docker_remove_and_verify() {
  local kind="$1" ref="$2"
  case "$kind" in
    container) "$DOCKER_BIN" rm -f -v "$ref" >/dev/null 2>&1 || return 1 ;;  # #5606: -v takes the image VOLUME
    network) "$DOCKER_BIN" network rm "$ref" >/dev/null 2>&1 || return 1 ;;
    volume) "$DOCKER_BIN" volume rm "$ref" >/dev/null 2>&1 || return 1 ;;
    image) "$DOCKER_BIN" image rm "$ref" >/dev/null 2>&1 || return 1 ;;
    *) return 1 ;;
  esac
  docker_require_absent "$kind" "$ref"
}

docker_named_ids() {
  local kind="$1" name="$2"
  case "$kind" in
    container) "$DOCKER_BIN" ps -aq --no-trunc --filter "name=^${name}$" ;;
    network) "$DOCKER_BIN" network ls -q --no-trunc --filter "name=^${name}$" ;;
    image) "$DOCKER_BIN" image ls -q --no-trunc "$name" ;;
    *) return 2 ;;
  esac
}

prove_name_absent() {
  local kind="$1" name="$2" ids
  ids="$(docker_named_ids "$kind" "$name" 2>/dev/null)" || return 1
  [ -z "$ids" ]
}

oort_pg_net_cleanup_container() {
  local acquired_id="$1" expected_name="$2" label_key="$3" run_tag="$4" tag="$5"
  local binding='' rc=0 actual_id actual_name actual_label
  [ -n "$acquired_id" ] || return 0
  docker_query_state container "$acquired_id" \
    "{{.Id}}|{{.Name}}|{{ index .Config.Labels \"$label_key\" }}" binding || rc=$?
  case "$rc" in
    1) return 0 ;;
    0) ;;
    *) return 1 ;;
  esac
  IFS='|' read -r actual_id actual_name actual_label <<EOF
$binding
EOF
  if owned_resource_matches "$acquired_id" "$actual_id" "$run_tag" "$actual_label" \
    "/$expected_name" "$actual_name"; then
    docker_remove_and_verify container "$acquired_id"
  else
    printf '[%s] refusing foreign/replaced container cleanup: %s\n' "$tag" "$expected_name" >&2
    return 1
  fi
}

oort_pg_net_cleanup_network() {
  local network_id="$1" expected_name="$2" label_key="$3" run_tag="$4" tag="$5"
  local binding='' rc=0 actual_id actual_name actual_label
  [ -n "$network_id" ] || return 0
  docker_query_state network "$network_id" \
    "{{.Id}}|{{.Name}}|{{ index .Labels \"$label_key\" }}" binding || rc=$?
  case "$rc" in
    1) return 0 ;;
    0) ;;
    *) return 1 ;;
  esac
  IFS='|' read -r actual_id actual_name actual_label <<EOF
$binding
EOF
  if owned_resource_matches "$network_id" "$actual_id" "$run_tag" "$actual_label" \
    "$expected_name" "$actual_name"; then
    docker_remove_and_verify network "$network_id"
  else
    printf '[%s] refusing foreign/replaced network cleanup: %s\n' "$tag" "$expected_name" >&2
    return 1
  fi
}

oort_pg_net_wait_ready() {
  local container_id="$1" attempts="${2:-90}"
  local i
  for i in $(seq 1 "$attempts"); do
    : "$i"
    if "$DOCKER_BIN" exec "$container_id" pg_isready -U momo -d momo >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  "$DOCKER_BIN" exec "$container_id" pg_isready -U momo -d momo >/dev/null 2>&1
}

oort_pg_net_resolve_port() {
  local container_id="$1" output_var="$2" binding port
  binding="$("$DOCKER_BIN" port "$container_id" 5432/tcp | head -1)"
  port="${binding##*:}"
  case "$port" in
    ''|*[!0-9]*) return 1 ;;
  esac
  printf -v "$output_var" '%s' "$port"
}

# ---------------------------------------------------------------------------
# Family 3: fixed-name PG18 container (pre-clean, 0600 env-file, -f -v trap)
# ---------------------------------------------------------------------------

OORT_PG_FIXED_TAG=""
OORT_PG_FIXED_CONTAINER=""
OORT_PG_FIXED_PORT=""
OORT_PG_FIXED_IMAGE="$OORT_PG_DEFAULT_IMAGE"
OORT_PG_FIXED_DB="momo"
OORT_PG_FIXED_USER="momo"
OORT_PG_FIXED_PASSWORD="momo"
OORT_PG_FIXED_KEEP=0
OORT_PG_FIXED_KEEP_MSG=""
OORT_PG_FIXED_RECLAIM_MSG=""
OORT_PG_FIXED_JANITOR_LABEL=0
OORT_PG_FIXED_WAIT_MODE="deadline"
OORT_PG_FIXED_BOOT_TIMEOUT=180
OORT_PG_FIXED_ATTEMPTS=60
OORT_PG_FIXED_EXTRA_CLEANUP_FN=""
OORT_PG_FIXED_ENV_FILE=""

oort_pg_fixed_reclaim() {
  if [ -n "$OORT_PG_FIXED_ENV_FILE" ] && [ -f "$OORT_PG_FIXED_ENV_FILE" ]; then
    rm -f -- "$OORT_PG_FIXED_ENV_FILE" || true
    OORT_PG_FIXED_ENV_FILE=""
  fi
  if [ "$OORT_PG_FIXED_KEEP" = "1" ]; then
    if [ -n "$OORT_PG_FIXED_KEEP_MSG" ]; then
      echo "$OORT_PG_FIXED_KEEP_MSG"
    else
      echo "[$OORT_PG_FIXED_TAG] leaving container '$OORT_PG_FIXED_CONTAINER' up"
    fi
    return 0
  fi
  if [ -n "$OORT_PG_FIXED_RECLAIM_MSG" ]; then
    echo "$OORT_PG_FIXED_RECLAIM_MSG"
  fi
  "$DOCKER_BIN" rm -f -v "$OORT_PG_FIXED_CONTAINER" >/dev/null 2>&1 || true  # #5606: with its PG VOLUME
}

oort_pg_fixed_cleanup_trap() {
  local rc=$?
  trap - EXIT INT TERM
  if [ -n "$OORT_PG_FIXED_EXTRA_CLEANUP_FN" ]; then
    "$OORT_PG_FIXED_EXTRA_CLEANUP_FN" || true
  fi
  oort_pg_fixed_reclaim
  exit "$rc"
}

oort_pg_fixed_install_traps() {
  trap oort_pg_fixed_cleanup_trap EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

oort_pg_fixed_start() {
  local -a run_args=(run -d --name "$OORT_PG_FIXED_CONTAINER")
  if [ "$OORT_PG_FIXED_JANITOR_LABEL" = "1" ]; then
    run_args+=(--label com.momo.janitor.managed=true)
  fi

  OORT_PG_FIXED_ENV_FILE="$(mktemp "${TMPDIR:-/tmp}/momo-${OORT_PG_FIXED_TAG}-env.XXXXXX")"
  chmod 600 "$OORT_PG_FIXED_ENV_FILE"
  printf 'POSTGRES_DB=%s\nPOSTGRES_USER=%s\nPOSTGRES_PASSWORD=%s\n' \
    "$OORT_PG_FIXED_DB" "$OORT_PG_FIXED_USER" "$OORT_PG_FIXED_PASSWORD" >"$OORT_PG_FIXED_ENV_FILE"

  run_args+=(--env-file "$OORT_PG_FIXED_ENV_FILE" -p "127.0.0.1:${OORT_PG_FIXED_PORT}:5432" "$OORT_PG_FIXED_IMAGE")
  "$DOCKER_BIN" rm -f -v "$OORT_PG_FIXED_CONTAINER" >/dev/null 2>&1 || true
  "$DOCKER_BIN" "${run_args[@]}" >/dev/null
  rm -f -- "$OORT_PG_FIXED_ENV_FILE"
  OORT_PG_FIXED_ENV_FILE=""

  if [ "$OORT_PG_FIXED_WAIT_MODE" = "attempts" ]; then
    local attempt
    for attempt in $(seq 1 "$OORT_PG_FIXED_ATTEMPTS"); do
      : "$attempt"
      if "$DOCKER_BIN" exec "$OORT_PG_FIXED_CONTAINER" pg_isready -U "$OORT_PG_FIXED_USER" -d "$OORT_PG_FIXED_DB" >/dev/null 2>&1; then
        echo "[$OORT_PG_FIXED_TAG] postgres ready on 127.0.0.1:${OORT_PG_FIXED_PORT}"
        return 0
      fi
      sleep 1
    done
    echo "[$OORT_PG_FIXED_TAG] postgres did not become ready" >&2
    return 1
  fi

  local deadline
  deadline=$(( $(date -u +%s) + OORT_PG_FIXED_BOOT_TIMEOUT ))
  until "$DOCKER_BIN" exec "$OORT_PG_FIXED_CONTAINER" pg_isready -U "$OORT_PG_FIXED_USER" -d "$OORT_PG_FIXED_DB" >/dev/null 2>&1; do
    if [ "$(date -u +%s)" -ge "$deadline" ]; then
      "$DOCKER_BIN" logs --tail 120 "$OORT_PG_FIXED_CONTAINER" >&2 || true
      echo "[$OORT_PG_FIXED_TAG] PostgreSQL readiness timeout" >&2
      exit 1
    fi
    if [ "$("$DOCKER_BIN" inspect -f '{{.State.Status}}' "$OORT_PG_FIXED_CONTAINER" 2>/dev/null)" = "exited" ]; then
      "$DOCKER_BIN" logs --tail 120 "$OORT_PG_FIXED_CONTAINER" >&2 || true
      echo "[$OORT_PG_FIXED_TAG] PostgreSQL exited" >&2
      exit 1
    fi
    sleep 2
  done
}
