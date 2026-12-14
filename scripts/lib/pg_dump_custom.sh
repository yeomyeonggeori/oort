#!/usr/bin/env bash
# Unique implementation of custom-format pg_dump / pg_restore for oort.
#
# Sourced by:
#   scripts/self_host_pg_dump.sh
#   scripts/self_host_pg_restore.sh
#   scripts/verify_backup_restore_rehearsal.sh
#   scripts/verify_self_host_pg_dump_restore.sh
#
# Do not add a second `pg_dump -Fc` / `pg_restore` call site. Operators and
# gates must go through these functions so the dump contract cannot drift.
# URL variants (`momo_pg_dump_custom_url` / `momo_pg_restore_custom_url`) live
# in this same file — that is not a second call site.
#
# This file is sourced; callers already set -euo pipefail. Do not `exit` here.

# Shared T2 completion sentence (restore + upgrade). One string, two call sites.
momo_t2_done_condition_line() {
  printf '완료 조건: scripts/oort doctor --tier t2 --json 의 summary.verdict=PASS\n'
}

momo_pg_client_bin() {
  local name="$1" p
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return 0
  fi
  for p in \
    /opt/homebrew/opt/libpq/bin \
    /usr/local/opt/libpq/bin \
    /usr/lib/postgresql/18/bin \
    /usr/lib/postgresql/16/bin
  do
    if [ -x "$p/$name" ]; then
      printf '%s/%s\n' "$p" "$name"
      return 0
    fi
  done
  echo "momo_pg_client_bin: ${name} 없음 (postgresql-client 필요)" >&2
  return 1
}

momo_pg_mask_url_text() {
  printf '%s' "$1" | sed -E 's#(postgres(ql)?://)[^:/@]+:[^@]+@#\1***:***@#g'
}

# Emit a minimal valid PGDMP v1.15 custom-format archive containing one
# zstd-compressed TABLE DATA block ("1\n\.\n"). Used to probe pg_restore
# zstd decompression support without touching any database or external tools.
momo_pg_zstd_probe_archive() {
  printf '\120\107\104\115\120\001\017\000\004\010\001\003\000\000\000\000'
  printf '\000\000\000\000\000\000\000\000\000\000\000\000\001\000\000\000'
  printf '\000\000\000\000\000\000\176\000\000\000\000\000\000\000\000\000'
  printf '\005\000\000\000\160\162\157\142\145\000\004\000\000\000\061\066'
  printf '\056\060\000\004\000\000\000\061\066\056\060\000\001\000\000\000'
  printf '\000\001\000\000\000\000\001\000\000\000\000\001\000\000\000\060'
  printf '\000\001\000\000\000\060\000\005\000\000\000\160\162\157\142\145'
  printf '\000\012\000\000\000\124\101\102\114\105\040\104\101\124\101\000'
  printf '\003\000\000\000\001\001\000\000\000\001\001\000\000\000\000\042'
  printf '\000\000\000\103\117\120\131\040\160\165\142\154\151\143\056\160'
  printf '\162\157\142\145\040\050\170\051\040\106\122\117\115\040\163\164'
  printf '\144\151\156\073\012\000\006\000\000\000\160\165\142\154\151\143'
  printf '\001\001\000\000\000\001\001\000\000\000\000\010\000\000\000\160'
  printf '\157\163\164\147\162\145\163\000\005\000\000\000\146\141\154\163'
  printf '\145\001\001\000\000\000\001\000\000\000\000\000\000\000\000\001'
  printf '\000\001\000\000\000\000\022\000\000\000\050\265\057\375\004\130'
  printf '\051\000\000\061\012\134\056\012\035\005\054\171\000\000\000\000'
  printf '\000'
}

# Inspect the 12-byte PGDMP custom-format header and print the compression
# algorithm: none | gzip | lz4 | zstd | unknown.
momo_pg_dump_file_compression() {
  local infile="$1"
  local hdr b0 b1 b2 b3 b4 vmaj vmin fmt algo
  [ -r "$infile" ] || return 1
  hdr="$(od -An -tx1 -N 12 "$infile" 2>/dev/null | tr -s ' \t\r\n' ' ' | sed 's/^ //; s/ $//')"
  # shellcheck disable=SC2086
  set -- $hdr
  if [ "$#" -lt 12 ]; then
    printf 'unknown\n'
    return 0
  fi
  b0="$1"
  b1="$2"
  b2="$3"
  b3="$4"
  b4="$5"
  vmaj=$((16#$6))
  vmin=$((16#$7))
  fmt=$((16#${11}))
  algo=$((16#${12}))
  if [ "${b0}${b1}${b2}${b3}${b4}" != "5047444d50" ] || [ "$fmt" -ne 1 ]; then
    printf 'unknown\n'
    return 0
  fi
  if [ "$vmaj" -gt 1 ] || { [ "$vmaj" -eq 1 ] && [ "$vmin" -ge 15 ]; }; then
    case "$algo" in
      0) printf 'none\n' ;;
      1) printf 'gzip\n' ;;
      2) printf 'lz4\n' ;;
      3) printf 'zstd\n' ;;
      *) printf 'unknown\n' ;;
    esac
  else
    # Custom format < 1.15 (pre-PG16) supported only none or gzip.
    printf 'gzip\n'
  fi
}

momo_pg_dump_probe_output_supports_zstd() {
  local out="$1"
  if printf '%s\n' "$out" | grep -Eqi 'invalid compression|does not support compression|unrecognized compression|invalid value.*compress|invalid compression level'; then
    return 1
  fi
  printf '%s\n' "$out" | grep -Fq '/nonexistent-momo-zstd-probe'
}

# Probe host pg_dump binary for --compress=zstd support without connecting to
# any DB or network (Unix socket path under /nonexistent-momo-zstd-probe).
momo_pg_dump_bin_supports_zstd() {
  local dump_bin="$1"
  local out
  [ -n "$dump_bin" ] && [ -x "$dump_bin" ] || return 1
  out="$(
    unset PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGPASSFILE PGPORT PGDATABASE PGUSER PGPASSWORD
    LC_ALL=C "$dump_bin" -Fc --compress=zstd -w -U momo_zstd_probe \
      -h /nonexistent-momo-zstd-probe -d momo_zstd_probe -f /dev/null 2>&1 || true
  )"
  momo_pg_dump_probe_output_supports_zstd "$out"
}

# Probe host pg_restore binary for zstd decompression support using the static
# in-memory PGDMP v1.15 zstd probe archive.
momo_pg_restore_bin_supports_zstd() {
  local restore_bin="$1"
  local probef errf rc
  [ -n "$restore_bin" ] && [ -x "$restore_bin" ] || return 1
  probef="$(mktemp "${TMPDIR:-/tmp}/momo-pg-zstd-probe.XXXXXX")"
  errf="$(mktemp "${TMPDIR:-/tmp}/momo-pg-restore-zstd-probe.XXXXXX")"
  momo_pg_zstd_probe_archive >"$probef"
  rc=0
  LC_ALL=C "$restore_bin" -f /dev/null <"$probef" >/dev/null 2>"$errf" || rc=$?
  rm -f "$probef"
  if [ "$rc" -ne 0 ] || grep -Eqi 'does not support compression|cannot restore from compressed archive' "$errf" 2>/dev/null; then
    rm -f "$errf"
    return 1
  fi
  rm -f "$errf"
  return 0
}

momo_pg_container_dump_supports_zstd() {
  local container="$1"
  local out
  [ -n "$container" ] || return 1
  out="$(
    docker exec "$container" pg_dump -Fc --compress=zstd -w -U momo_zstd_probe \
      -h /nonexistent-momo-zstd-probe -d momo_zstd_probe -f /dev/null 2>&1 || true
  )"
  momo_pg_dump_probe_output_supports_zstd "$out"
}

momo_pg_container_restore_supports_zstd() {
  local container="$1"
  local probef errf rc
  [ -n "$container" ] || return 1
  probef="$(mktemp "${TMPDIR:-/tmp}/momo-pg-zstd-probe.XXXXXX")"
  errf="$(mktemp "${TMPDIR:-/tmp}/momo-pg-crestore-zstd-probe.XXXXXX")"
  momo_pg_zstd_probe_archive >"$probef"
  rc=0
  docker exec -i "$container" pg_restore -f /dev/null <"$probef" >/dev/null 2>"$errf" || rc=$?
  rm -f "$probef"
  if [ "$rc" -ne 0 ] || grep -Eqi 'does not support compression|cannot restore from compressed archive' "$errf" 2>/dev/null; then
    rm -f "$errf"
    return 1
  fi
  rm -f "$errf"
  return 0
}

# Choose dump compression from separate pg_dump / pg_restore zstd probes.
# Prints "zstd" or "gzip" to stdout; on fallback emits a single notice line to stderr.
momo_pg_choose_compression() {
  local dump_zstd="$1"
  local restore_zstd="$2"
  if [ "$dump_zstd" = "1" ] && [ "$restore_zstd" = "1" ]; then
    printf 'zstd\n'
    return 0
  fi
  if [ "$dump_zstd" = "1" ] && [ "$restore_zstd" != "1" ]; then
    echo "[pg-dump] notice: pg_restore가 zstd를 지원하지 않아 기본 압축(gzip)으로 진행합니다" >&2
  elif [ "$dump_zstd" != "1" ] && [ "$restore_zstd" = "1" ]; then
    echo "[pg-dump] notice: pg_dump가 zstd를 지원하지 않아 기본 압축(gzip)으로 진행합니다" >&2
  else
    echo "[pg-dump] notice: pg_dump와 pg_restore가 zstd를 지원하지 않아 기본 압축(gzip)으로 진행합니다" >&2
  fi
  printf 'gzip\n'
}

momo_pg_print_compression_line() {
  local compression="$1"
  if [ "$compression" = "zstd" ]; then
    printf '[pg-dump] compression: zstd\n'
  else
    printf '[pg-dump] compression: gzip (default)\n'
  fi
}

momo_pg_dump_custom() {
  local container="$1"
  local user="$2"
  local db="$3"
  local outfile="$4"
  local dump_zstd=0 restore_zstd=0 compression errf rc
  if [ "$#" -ne 4 ] || [ -z "$container" ] || [ -z "$user" ] || [ -z "$db" ] || [ -z "$outfile" ]; then
    echo "momo_pg_dump_custom: usage: container user db outfile" >&2
    return 2
  fi
  if momo_pg_container_dump_supports_zstd "$container"; then
    dump_zstd=1
  fi
  if momo_pg_container_restore_supports_zstd "$container"; then
    restore_zstd=1
  fi
  compression="$(momo_pg_choose_compression "$dump_zstd" "$restore_zstd")"
  errf="$(mktemp "${TMPDIR:-/tmp}/momo-pg-dump-container.XXXXXX")"
  rc=0
  if [ "$compression" = "zstd" ]; then
    docker exec "$container" pg_dump -U "$user" -d "$db" -Fc --compress=zstd >"$outfile" 2>"$errf" || rc=$?
  else
    docker exec "$container" pg_dump -U "$user" -d "$db" -Fc >"$outfile" 2>"$errf" || rc=$?
  fi
  if [ -s "$errf" ]; then
    momo_pg_mask_url_text "$(cat "$errf")" >&2
    printf '\n' >&2
  fi
  rm -f "$errf"
  if [ "$rc" -ne 0 ]; then
    rm -f "$outfile"
    echo "momo_pg_dump_custom: pg_dump -Fc 실패" >&2
    return "$rc"
  fi
  if [ ! -s "$outfile" ]; then
    rm -f "$outfile"
    echo "momo_pg_dump_custom: dump file is empty: $outfile" >&2
    return 1
  fi
  momo_pg_print_compression_line "$compression"
}

momo_pg_restore_custom() {
  local container="$1"
  local user="$2"
  local db="$3"
  local infile="$4"
  local dump_comp errf rc
  if [ "$#" -lt 4 ] || [ -z "$container" ] || [ -z "$user" ] || [ -z "$db" ] || [ -z "$infile" ]; then
    echo "momo_pg_restore_custom: usage: container user db infile [pg_restore args...]" >&2
    return 2
  fi
  shift 4
  if [ ! -s "$infile" ]; then
    echo "momo_pg_restore_custom: dump file missing or empty: $infile" >&2
    return 1
  fi
  dump_comp="$(momo_pg_dump_file_compression "$infile" || printf 'unknown')"
  if [ "$dump_comp" = "zstd" ]; then
    if ! momo_pg_container_restore_supports_zstd "$container"; then
      echo "momo_pg_restore_custom: zstd 압축 덤프이지만 이 pg_restore가 zstd를 지원하지 않아 복구할 수 없다 (zstd 지원 postgresql-client 16+ 필요)" >&2
      return 1
    fi
  fi
  errf="$(mktemp "${TMPDIR:-/tmp}/momo-pg-restore-container.XXXXXX")"
  rc=0
  docker exec -i "$container" pg_restore -U "$user" -d "$db" --no-owner "$@" <"$infile" 2>"$errf" || rc=$?
  if [ -s "$errf" ]; then
    momo_pg_mask_url_text "$(cat "$errf")" >&2
    printf '\n' >&2
  fi
  if grep -Eqi 'does not support compression.*zstd|cannot restore from compressed archive.*zstd' "$errf" 2>/dev/null; then
    rm -f "$errf"
    echo "momo_pg_restore_custom: zstd 압축 덤프이지만 이 pg_restore가 zstd를 지원하지 않아 복구할 수 없다 (zstd 지원 postgresql-client 16+ 필요)" >&2
    return 1
  fi
  rm -f "$errf"
  if [ "$rc" -ne 0 ]; then
    echo "momo_pg_restore_custom: pg_restore 실패" >&2
    return "$rc"
  fi
}

# Connection-string dump for T2 (managed PG). Never print the URL.
momo_pg_dump_custom_url() {
  local url="$1"
  local outfile="$2"
  local bin restore_bin dump_zstd=0 restore_zstd=0 compression errf rc
  if [ "$#" -ne 2 ] || [ -z "$url" ] || [ -z "$outfile" ]; then
    echo "momo_pg_dump_custom_url: usage: url outfile" >&2
    return 2
  fi
  bin="$(momo_pg_client_bin pg_dump)" || return 1
  restore_bin="$(momo_pg_client_bin pg_restore 2>/dev/null || true)"
  if momo_pg_dump_bin_supports_zstd "$bin"; then
    dump_zstd=1
  fi
  if [ -n "$restore_bin" ] && momo_pg_restore_bin_supports_zstd "$restore_bin"; then
    restore_zstd=1
  fi
  compression="$(momo_pg_choose_compression "$dump_zstd" "$restore_zstd")"
  errf="$(mktemp "${TMPDIR:-/tmp}/momo-pg-dump-url.XXXXXX")"
  rc=0
  if [ "$compression" = "zstd" ]; then
    "$bin" -Fc --compress=zstd "$url" >"$outfile" 2>"$errf" || rc=$?
  else
    "$bin" -Fc "$url" >"$outfile" 2>"$errf" || rc=$?
  fi
  if [ -s "$errf" ]; then
    momo_pg_mask_url_text "$(cat "$errf")" >&2
    printf '\n' >&2
  fi
  rm -f "$errf"
  if [ "$rc" -ne 0 ]; then
    rm -f "$outfile"
    echo "momo_pg_dump_custom_url: pg_dump -Fc 실패" >&2
    return "$rc"
  fi
  if [ ! -s "$outfile" ]; then
    rm -f "$outfile"
    echo "momo_pg_dump_custom_url: dump file is empty: $outfile" >&2
    return 1
  fi
  momo_pg_print_compression_line "$compression"
}

# Connection-string restore for T2. Never print the URL.
momo_pg_restore_custom_url() {
  local url="$1"
  local infile="$2"
  local bin dump_comp errf rc
  if [ "$#" -lt 2 ] || [ -z "$url" ] || [ -z "$infile" ]; then
    echo "momo_pg_restore_custom_url: usage: url infile [pg_restore args...]" >&2
    return 2
  fi
  shift 2
  if [ ! -s "$infile" ]; then
    echo "momo_pg_restore_custom_url: dump file missing or empty: $infile" >&2
    return 1
  fi
  bin="$(momo_pg_client_bin pg_restore)" || return 1
  dump_comp="$(momo_pg_dump_file_compression "$infile" || printf 'unknown')"
  if [ "$dump_comp" = "zstd" ]; then
    if ! momo_pg_restore_bin_supports_zstd "$bin"; then
      echo "momo_pg_restore_custom_url: zstd 압축 덤프이지만 이 pg_restore가 zstd를 지원하지 않아 복구할 수 없다 (zstd 지원 postgresql-client 16+ 필요)" >&2
      return 1
    fi
  fi
  errf="$(mktemp "${TMPDIR:-/tmp}/momo-pg-restore-url.XXXXXX")"
  rc=0
  "$bin" --no-owner "$@" -d "$url" "$infile" 2>"$errf" || rc=$?
  if [ -s "$errf" ]; then
    momo_pg_mask_url_text "$(cat "$errf")" >&2
    printf '\n' >&2
  fi
  if grep -Eqi 'does not support compression.*zstd|cannot restore from compressed archive.*zstd' "$errf" 2>/dev/null; then
    rm -f "$errf"
    echo "momo_pg_restore_custom_url: zstd 압축 덤프이지만 이 pg_restore가 zstd를 지원하지 않아 복구할 수 없다 (zstd 지원 postgresql-client 16+ 필요)" >&2
    return 1
  fi
  rm -f "$errf"
  if [ "$rc" -ne 0 ]; then
    echo "momo_pg_restore_custom_url: pg_restore 실패" >&2
    return "$rc"
  fi
}

# Read KEY=value from a Docker env file. Comments and blank lines are skipped.
# Prints the value only; callers must not log password-bearing keys.
momo_pg_env_get() {
  local file="$1" key="$2" line value
  [ -n "$file" ] && [ -n "$key" ] && [ -f "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      '' | '#'*) continue ;;
    esac
    if [ "${line%%=*}" = "$key" ]; then
      value="${line#*=}"
      value="${value%$'\r'}"
      printf '%s\n' "$value"
      return 0
    fi
  done <"$file"
  return 1
}

# Resolve the running postgres container. Flags via globals set by callers:
#   MOMO_PG_CONTAINER, MOMO_PG_COMPOSE_PROJECT, MOMO_PG_ENV_FILE
momo_pg_resolve_postgres_container() {
  local container project ids count
  container="${MOMO_PG_CONTAINER:-}"
  if [ -n "$container" ]; then
    if ! docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null | grep -qx true; then
      echo "momo_pg_resolve_postgres_container: not running: $container" >&2
      return 1
    fi
    printf '%s\n' "$container"
    return 0
  fi
  project="${MOMO_PG_COMPOSE_PROJECT:-}"
  if [ -z "$project" ] && [ -n "${MOMO_PG_ENV_FILE:-}" ] && [ -f "$MOMO_PG_ENV_FILE" ]; then
    project="$(momo_pg_env_get "$MOMO_PG_ENV_FILE" COMPOSE_PROJECT_NAME || true)"
  fi
  if [ -z "$project" ]; then
    echo "momo_pg_resolve_postgres_container: set --container, --compose-project, or --env-file with COMPOSE_PROJECT_NAME" >&2
    return 1
  fi
  ids="$(docker ps -q --filter "label=com.docker.compose.project=${project}" --filter "label=com.docker.compose.service=postgres")"
  count="$(printf '%s\n' "$ids" | awk 'NF { n++ } END { print n + 0 }')"
  if [ "$count" -ne 1 ]; then
    echo "momo_pg_resolve_postgres_container: expected 1 postgres container for project ${project}, found ${count}" >&2
    return 1
  fi
  printf '%s\n' "$ids"
}
