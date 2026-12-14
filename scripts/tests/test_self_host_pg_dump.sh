#!/usr/bin/env bash
# Daemon-free contract for scripts/self_host_pg_dump.sh / self_host_pg_restore.sh.
set -euo pipefail

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oort-self-host-pg-dump.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT INT TERM

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'ok: %s\n' "$*"; }

hash_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    sha256sum "$1" | awk '{ print $1 }'
  fi
}

make_fixture() {
  local name="$1"
  local fixture="$TMP_ROOT/$name"
  mkdir -p "$fixture/scripts/lib" "$fixture/infra/rust" "$fixture/fake-bin" "$fixture/workspace"
  cp "$ROOT/scripts/self_host_pg_dump.sh" "$fixture/scripts/self_host_pg_dump.sh"
  cp "$ROOT/scripts/self_host_pg_restore.sh" "$fixture/scripts/self_host_pg_restore.sh"
  cp "$ROOT/scripts/lib/pg_dump_custom.sh" "$fixture/scripts/lib/pg_dump_custom.sh"
  chmod +x "$fixture/scripts/self_host_pg_dump.sh" "$fixture/scripts/self_host_pg_restore.sh" \
    "$fixture/scripts/lib/pg_dump_custom.sh"

  cat >"$fixture/infra/rust/local.secrets.env" <<'EOF'
COMPOSE_PROJECT_NAME=oort-t4-fixture
POSTGRES_DB=momo
POSTGRES_USER=momo
POSTGRES_PASSWORD=super-secret-do-not-print
MOMO_INITIAL_OWNER_PASSWORD=also-secret
EOF
  chmod 600 "$fixture/infra/rust/local.secrets.env"

  cat >"$fixture/fake-bin/docker" <<'EOF'
#!/usr/bin/env sh
set -eu
log="${FAKE_DOCKER_LOG:-/tmp/fake-docker.log}"
printf '%s\n' "$*" >>"$log"
if [ "${1:-}" = "inspect" ]; then
  printf 'true\n'
  exit 0
fi
if [ "${1:-}" = "ps" ]; then
  printf 'fake-pg-container\n'
  exit 0
fi
if [ "${1:-}" = "exec" ]; then
  # docker exec [-i] CONTAINER pg_dump|pg_restore ...
  shift
  if [ "${1:-}" = "-i" ]; then
    shift
  fi
  container="$1"
  shift
  if [ "${1:-}" = "pg_dump" ]; then
    for a in "$@"; do
      if [ "$a" = "/nonexistent-momo-zstd-probe" ]; then
        if [ "${FAKE_DOCKER_DUMP_ZSTD:-1}" = "1" ]; then
          echo 'pg_dump: error: connection to server on socket "/nonexistent-momo-zstd-probe/.s.PGSQL.5432" failed: No such file or directory' >&2
        else
          echo 'pg_dump: error: invalid compression specification: this build does not support compression with ZSTD' >&2
        fi
        exit 1
      fi
    done
    printf 'FAKE-PG-DUMP-CUSTOM-FORMAT'
    exit 0
  fi
  if [ "${1:-}" = "pg_restore" ]; then
    cat >/dev/null
    for a in "$@"; do
      if [ "$a" = "/dev/null" ]; then
        if [ "${FAKE_DOCKER_RESTORE_ZSTD:-1}" = "1" ]; then
          exit 0
        fi
        echo 'pg_restore: error: cannot restore from compressed archive (this build does not support compression with zstd)' >&2
        exit 1
      fi
    done
    exit 0
  fi
  echo "unexpected docker exec: $container $*" >&2
  exit 3
fi
echo "unexpected docker invocation: $*" >&2
exit 3
EOF
  chmod +x "$fixture/fake-bin/docker"
  printf '%s\n' "$fixture"
}

run_dump() {
  local fixture="$1"
  shift
  FAKE_DOCKER_LOG="$fixture/docker.log" \
    PATH="$fixture/fake-bin:$PATH" \
    MOMO_BACKUP_WORKSPACE="$fixture/workspace" \
    "$fixture/scripts/self_host_pg_dump.sh" "$@"
}

# 1. --help
"$ROOT/scripts/self_host_pg_dump.sh" --help >/dev/null
"$ROOT/scripts/self_host_pg_restore.sh" --help >/dev/null
pass "help exits 0"

# 2. default dest is \$MOMO_BACKUP_WORKSPACE/oort-backups
fixture="$(make_fixture default-workspace)"
out="$(run_dump "$fixture")"
echo "$out" | grep -Fq "$fixture/workspace/oort-backups/" || fail "default dest was not workspace backups: $out"
echo "$out" | grep -Eqi 'super-secret|also-secret|password=' && fail "dump stdout leaked a secret: $out"
dump_path="$(printf '%s\n' "$out" | awk -F': ' '$1 == "[self-host-backup] path" { print $2; exit }')"
[ -s "$dump_path" ] || fail "dump file missing"
[ "$(cat "$dump_path")" = "FAKE-PG-DUMP-CUSTOM-FORMAT" ] || fail "dump bytes were not the fake pg_dump stdout"
mode="$(stat -f '%Lp' "$dump_path" 2>/dev/null || stat -c '%a' "$dump_path")"
[ "$mode" = "600" ] || fail "dump mode=$mode want 600"
grep -Fq "pg_dump -U momo -d momo -Fc" "$fixture/docker.log" || fail "fake docker did not see pg_dump -Fc"
pass "workspace default dest + no secret leak + pg_dump -Fc"

# 3. --output-dir override
fixture="$(make_fixture output-dir)"
alt="$fixture/alt-backups"
out="$(run_dump "$fixture" --output-dir "$alt")"
echo "$out" | grep -Fq "$alt/" || fail "--output-dir ignored: $out"
pass "--output-dir override"

# 4. missing /workspace without --output-dir fails
fixture="$(make_fixture no-workspace)"
rmdir "$fixture/workspace"
if MOMO_BACKUP_WORKSPACE="$fixture/missing" PATH="$fixture/fake-bin:$PATH" \
  "$fixture/scripts/self_host_pg_dump.sh" >/dev/null 2>"$fixture/err"; then
  fail "dump succeeded without workspace or --output-dir"
fi
grep -Fq -- "--output-dir" "$fixture/err" || fail "error did not mention --output-dir"
pass "missing workspace fails closed"

# 5. restore consumes --dump and calls pg_restore --no-owner
fixture="$(make_fixture restore)"
dump_file="$fixture/sample.dump"
printf 'FAKE-PG-DUMP-CUSTOM-FORMAT' >"$dump_file"
FAKE_DOCKER_LOG="$fixture/docker.log" PATH="$fixture/fake-bin:$PATH" \
  "$fixture/scripts/self_host_pg_restore.sh" --dump "$dump_file" --compose-project oort-t4-fixture \
  >"$fixture/restore.out"
grep -Fq "pg_restore -U momo -d momo --no-owner" "$fixture/docker.log" || fail "restore did not call shared pg_restore"
grep -Eqi 'super-secret|also-secret|password=' "$fixture/restore.out" && fail "restore stdout leaked a secret"
pass "restore uses shared --no-owner pg_restore"

# 6. --clean forwards --clean --if-exists
fixture="$(make_fixture restore-clean)"
dump_file="$fixture/sample.dump"
printf 'FAKE-PG-DUMP-CUSTOM-FORMAT' >"$dump_file"
FAKE_DOCKER_LOG="$fixture/docker.log" PATH="$fixture/fake-bin:$PATH" \
  "$fixture/scripts/self_host_pg_restore.sh" --dump "$dump_file" --clean --container fake-pg-container \
  >/dev/null
grep -Fq -- "--clean --if-exists" "$fixture/docker.log" || fail "--clean was not forwarded"
pass "restore --clean forwards pg_restore flags"

# 7. lib is the only dump implementation (rehearsal sources it)
grep -Fq 'momo_pg_dump_custom' "$ROOT/scripts/verify_backup_restore_rehearsal.sh" ||
  fail "rehearsal.sh no longer sources shared dump helper"
leaked="$(grep -n 'pg_dump -U' \
  "$ROOT/scripts/self_host_pg_dump.sh" \
  "$ROOT/scripts/self_host_pg_restore.sh" \
  "$ROOT/scripts/verify_backup_restore_rehearsal.sh" \
  "$ROOT/scripts/verify_self_host_pg_dump_restore.sh" || true)"
[ -z "$leaked" ] || fail "pg_dump -U leaked outside scripts/lib/pg_dump_custom.sh: $leaked"
pass "shared lib is the unique pg_dump -U implementation"

grep -Fq 'momo_pg_dump_custom_url' "$ROOT/scripts/lib/pg_dump_custom.sh" || \
  fail "momo_pg_dump_custom_url missing from pg_dump_custom.sh"
grep -Fq 'momo_pg_restore_custom_url' "$ROOT/scripts/lib/pg_dump_custom.sh" || \
  fail "momo_pg_restore_custom_url missing from pg_dump_custom.sh"
pass "URL dump/restore helpers live only in pg_dump_custom.sh"

# 8. URL dump failure passes pg_dump's rc through (not a hardcoded 1).
fixture="$(make_fixture url-rc)"
printf '\nMIGRATE_DATABASE_URL=postgres://momo:super-secret-do-not-print@127.0.0.1:1/momo\n' \
  >>"$fixture/infra/rust/local.secrets.env"
cat >"$fixture/fake-bin/pg_dump" <<'EOF'
#!/usr/bin/env sh
echo "pg_dump: fake fail" >&2
exit 3
EOF
chmod +x "$fixture/fake-bin/pg_dump"
url_rc=0
set +e
run_dump "$fixture" --migrate-url --output-dir "$fixture/url-out" \
  >"$fixture/url-rc.out" 2>"$fixture/url-rc.err"
url_rc=$?
set -e
[ "$url_rc" = "3" ] || fail "URL dump failure rc=$url_rc want 3 (pg_dump rc); stderr=$(cat "$fixture/url-rc.err")"
leftover="$(find "$fixture/url-out" -type f -name '*.dump' 2>/dev/null | wc -l | tr -d '[:space:]')"
[ "$leftover" = "0" ] || fail "failed URL dump left dump file(s): $(ls -la "$fixture/url-out" 2>/dev/null || true)"
grep -Eqi 'super-secret|password=' "$fixture/url-rc.out" "$fixture/url-rc.err" && \
  fail "URL dump failure leaked a secret"
pass "URL dump failure passes pg_dump rc=3; no leftover dump"

# -----------------------------------------------------------------------------
# #7341 zstd/gzip capability probing, no-retry on failure, restore guard,
# legacy gzip restore, and pre-change script compatibility proofs.
# -----------------------------------------------------------------------------
# shellcheck source=../lib/pg_dump_custom.sh
# shellcheck disable=SC1091
. "$ROOT/scripts/lib/pg_dump_custom.sh"

FIXTURE_ZSTD_DATA="$TMP_ROOT/fixture-zstd-data.dump"
FIXTURE_ZSTD_EMPTY="$TMP_ROOT/fixture-zstd-empty.dump"
FIXTURE_GZIP_V115="$TMP_ROOT/fixture-gzip-v115.dump"
FIXTURE_GZIP_V114="$TMP_ROOT/fixture-gzip-v114.dump"

momo_pg_zstd_probe_archive >"$FIXTURE_ZSTD_DATA"

python3 - "$FIXTURE_ZSTD_EMPTY" "$FIXTURE_GZIP_V115" "$FIXTURE_GZIP_V114" <<'PY'
import pathlib, struct, sys, zlib

def write_int(v):
    sign = 1 if v < 0 else 0
    if v < 0:
        v = -v
    return bytes([sign]) + struct.pack('<I', v)

def write_str(s):
    if s is None:
        return write_int(-1)
    b = s.encode('utf-8')
    return write_int(len(b)) + b

# v1.15 zstd header with 0 TOC entries (proves empty-data zstd dump cannot silently exit 0).
zstd_empty = bytearray(b'PGDMP') + bytes([1, 15, 0, 4, 8, 1, 3])
for v in (0, 0, 0, 1, 0, 126, 0):
    zstd_empty += write_int(v)
zstd_empty += write_str("empty") + write_str("18.6") + write_str("18.6") + write_int(0)
pathlib.Path(sys.argv[1]).write_bytes(bytes(zstd_empty))

# v1.15 gzip custom archive with real zlib-compressed TABLE DATA block.
gzip_v115 = bytearray(b'PGDMP') + bytes([1, 15, 0, 4, 8, 1, 1])
for v in (0, 0, 0, 1, 0, 126, 0):
    gzip_v115 += write_int(v)
gzip_v115 += write_str("probe") + write_str("16.0") + write_str("16.0") + write_int(1)
gzip_v115 += write_int(1) + write_int(1) + write_str("0") + write_str("0")
gzip_v115 += write_str("probe") + write_str("TABLE DATA") + write_int(3)
gzip_v115 += write_str(None) + write_str(None) + write_str("COPY public.probe (x) FROM stdin;\n")
gzip_v115 += write_str("public") + write_str(None) + write_str(None)
gzip_v115 += write_str("postgres") + write_str("false") + write_str(None)
gzip_v115 += bytes([1]) + struct.pack('<Q', 0)
comp = zlib.compress(b'1\n\\.\n')
gzip_v115 += bytes([1]) + write_int(1) + write_int(len(comp)) + comp + write_int(0)
pathlib.Path(sys.argv[2]).write_bytes(bytes(gzip_v115))

# v1.14 legacy (pre-PG16) gzip custom archive.
gzip_v114 = bytearray(b'PGDMP') + bytes([1, 14, 0, 4, 8, 1]) + write_int(-1)
for v in (0, 0, 0, 1, 0, 125, 0):
    gzip_v114 += write_int(v)
gzip_v114 += write_str("legacy") + write_str("15.4") + write_str("15.4") + write_int(0)
pathlib.Path(sys.argv[3]).write_bytes(bytes(gzip_v114))
PY

[ "$(momo_pg_dump_file_compression "$FIXTURE_ZSTD_DATA")" = "zstd" ] || fail "header parser did not detect zstd-data"
[ "$(momo_pg_dump_file_compression "$FIXTURE_ZSTD_EMPTY")" = "zstd" ] || fail "header parser did not detect zstd-empty"
[ "$(momo_pg_dump_file_compression "$FIXTURE_GZIP_V115")" = "gzip" ] || fail "header parser did not detect gzip v1.15"
[ "$(momo_pg_dump_file_compression "$FIXTURE_GZIP_V114")" = "gzip" ] || fail "header parser did not detect legacy gzip v1.14"
pass "PGDMP header parser distinguishes zstd, gzip v1.15, and legacy gzip v1.14"

make_zstd_matrix_fixture() {
  local name="$1"
  local dump_zstd="$2"
  local restore_zstd="$3"
  local fail_mode="${4:-none}"
  local fixture
  fixture="$(make_fixture "$name")"
  printf '\nMIGRATE_DATABASE_URL=postgres://momo:super-secret-do-not-print@db.example.test:5432/momo\n' \
    >>"$fixture/infra/rust/local.secrets.env"

  cat >"$fixture/fake-bin/pg_dump" <<EOF
#!/usr/bin/env sh
set -eu
for a in "\$@"; do
  if [ "\$a" = "/nonexistent-momo-zstd-probe" ]; then
    printf '%s\n' "\$*" >>"$fixture/probe-dump.log"
    if [ "${dump_zstd}" = "1" ]; then
      echo 'pg_dump: error: connection to server on socket "/nonexistent-momo-zstd-probe/.s.PGSQL.5432" failed: No such file or directory' >&2
    else
      echo 'pg_dump: error: invalid compression specification: this build does not support compression with ZSTD' >&2
    fi
    exit 1
  fi
done
printf '%s\n' "\$*" >>"$fixture/actual-dump.log"
want_zstd=0
for a in "\$@"; do
  case "\$a" in
    --compress=zstd) want_zstd=1 ;;
  esac
done
if [ "\$want_zstd" = "1" ] && [ "${dump_zstd}" != "1" ]; then
  echo 'pg_dump: error: invalid compression specification: this build does not support compression with ZSTD' >&2
  exit 1
fi
case "${fail_mode}" in
  auth)
    echo 'pg_dump: error: connection to server at "postgres://momo:super-secret-do-not-print@db.example.test:5432/momo" failed: FATAL: password authentication failed for user "momo"' >&2
    exit 1
    ;;
  enospc)
    printf 'PARTIAL-BYTES-BEFORE-DISK-FULL'
    echo 'pg_dump: error: could not write to output file: No space left on device' >&2
    exit 1
    ;;
  disconnect)
    echo 'pg_dump: error: server closed the connection unexpectedly' >&2
    exit 1
    ;;
esac
if [ "\$want_zstd" = "1" ]; then
  cat "$FIXTURE_ZSTD_DATA"
else
  cat "$FIXTURE_GZIP_V115"
fi
exit 0
EOF
  chmod +x "$fixture/fake-bin/pg_dump"

  cat >"$fixture/fake-bin/pg_restore" <<EOF
#!/usr/bin/env sh
set -eu
is_probe=0
infile=""
for a in "\$@"; do
  if [ "\$a" = "/dev/null" ]; then
    is_probe=1
  fi
  infile="\$a"
done
tmpf="\$(mktemp "${TMPDIR:-/tmp}/fake-pg-restore.XXXXXX")"
trap 'rm -f "\$tmpf"' EXIT
if [ "\$is_probe" = "1" ] || [ ! -f "\$infile" ]; then
  cat >"\$tmpf"
else
  cp "\$infile" "\$tmpf"
fi
hdr="\$(od -An -tx1 -N 12 "\$tmpf" 2>/dev/null | tr -s ' \t\r\n' ' ' | sed 's/^ //; s/ \$//')"
set -- \$hdr
is_zstd=0
if [ "\$#" -ge 12 ] && [ "\${1}\${2}\${3}\${4}\${5}" = "5047444d50" ] && [ "\${11}" = "01" ] && [ "\${12}" = "03" ]; then
  is_zstd=1
fi
if [ "\$is_probe" = "1" ]; then
  printf 'probe\n' >>"$fixture/probe-restore.log"
  if [ "\$is_zstd" = "1" ] && [ "${restore_zstd}" != "1" ]; then
    echo 'pg_restore: warning: archive is compressed, but this installation does not support compression (this build does not support compression with zstd) -- no data will be available' >&2
    echo 'pg_restore: error: cannot restore from compressed archive (this build does not support compression with zstd)' >&2
    exit 1
  fi
  exit 0
fi
printf 'restore\n' >>"$fixture/actual-restore.log"
if [ "\$is_zstd" = "1" ] && [ "${restore_zstd}" != "1" ]; then
  echo 'pg_restore: warning: archive is compressed, but this installation does not support compression (this build does not support compression with zstd) -- no data will be available' >&2
  echo 'pg_restore: error: cannot restore from compressed archive (this build does not support compression with zstd)' >&2
  exit 1
fi
exit 0
EOF
  chmod +x "$fixture/fake-bin/pg_restore"

  cat >"$fixture/fake-bin/docker" <<EOF
#!/usr/bin/env sh
set -eu
log="\${FAKE_DOCKER_LOG:-/tmp/fake-docker.log}"
printf '%s\n' "\$*" >>"\$log"
if [ "\${1:-}" = "inspect" ]; then
  printf 'true\n'
  exit 0
fi
if [ "\${1:-}" = "ps" ]; then
  printf 'fake-pg-container\n'
  exit 0
fi
if [ "\${1:-}" = "exec" ]; then
  shift
  if [ "\${1:-}" = "-i" ]; then
    shift
  fi
  shift
  cmd="\$1"
  shift
  if [ "\$cmd" = "pg_dump" ]; then
    exec "$fixture/fake-bin/pg_dump" "\$@"
  fi
  if [ "\$cmd" = "pg_restore" ]; then
    exec "$fixture/fake-bin/pg_restore" "\$@"
  fi
  echo "unexpected docker exec: \$cmd \$*" >&2
  exit 3
fi
echo "unexpected docker invocation: \$*" >&2
exit 3
EOF
  chmod +x "$fixture/fake-bin/docker"

  printf '%s\n' "$fixture"
}

# 9. Truth table (4 cases x container & URL paths): probe before dump, never
#    produce an unrestorable dump, emit compression line & fallback notice.
for mode in container url; do
  for combo in "1:1:zstd:none" "1:0:gzip:pg_restore" "0:1:gzip:pg_dump" "0:0:gzip:pg_dump"; do
    IFS=: read -r dz rz want_comp want_notice <<EOF
$combo
EOF
    fixture="$(make_zstd_matrix_fixture "matrix-${mode}-${dz}-${rz}" "$dz" "$rz")"
    out_f="$fixture/dump.out"
    err_f="$fixture/dump.err"
    if [ "$mode" = "url" ]; then
      run_dump "$fixture" --migrate-url --output-dir "$fixture/out" >"$out_f" 2>"$err_f"
    else
      run_dump "$fixture" --output-dir "$fixture/out" >"$out_f" 2>"$err_f"
    fi
    dump_path="$(awk -F': ' '$1 == "[self-host-backup] path" { print $2; exit }' "$out_f")"
    [ -s "$dump_path" ] || fail "matrix ${mode} (${dz},${rz}): empty dump"
    actual_comp="$(momo_pg_dump_file_compression "$dump_path")"
    [ "$actual_comp" = "$want_comp" ] || \
      fail "matrix ${mode} (${dz},${rz}): dump compression=${actual_comp} want=${want_comp}"
    actual_calls="$(wc -l <"$fixture/actual-dump.log" | tr -d '[:space:]')"
    [ "$actual_calls" = "1" ] || fail "matrix ${mode} (${dz},${rz}): actual dump calls=${actual_calls} want 1"
    [ -s "$fixture/probe-dump.log" ] || fail "matrix ${mode} (${dz},${rz}): pg_dump probe did not run"
    [ -s "$fixture/probe-restore.log" ] || fail "matrix ${mode} (${dz},${rz}): pg_restore probe did not run"
    if [ "$want_comp" = "zstd" ]; then
      grep -Fq -- '--compress=zstd' "$fixture/actual-dump.log" || \
        fail "matrix ${mode} (${dz},${rz}): missing --compress=zstd"
      grep -Fq '[pg-dump] compression: zstd' "$out_f" || \
        fail "matrix ${mode} (${dz},${rz}): missing compression line in stdout: $(cat "$out_f")"
      if grep -Fq '[pg-dump] notice:' "$err_f"; then
        fail "matrix ${mode} (${dz},${rz}): unexpected fallback notice: $(cat "$err_f")"
      fi
    else
      if grep -Fq -- '--compress=zstd' "$fixture/actual-dump.log"; then
        fail "matrix ${mode} (${dz},${rz}): passed --compress=zstd when unsupported"
      fi
      grep -Fq '[pg-dump] compression: gzip (default)' "$out_f" || \
        fail "matrix ${mode} (${dz},${rz}): missing gzip compression line in stdout: $(cat "$out_f")"
      notice_lines="$(grep -c -F '[pg-dump] notice:' "$err_f" || true)"
      [ "$notice_lines" = "1" ] || \
        fail "matrix ${mode} (${dz},${rz}): expected 1 fallback notice line, got ${notice_lines}: $(cat "$err_f")"
      grep -Fq "$want_notice" "$err_f" || \
        fail "matrix ${mode} (${dz},${rz}): notice did not name ${want_notice}: $(cat "$err_f")"
    fi
    grep -Eqi 'super-secret|also-secret|password=|db\.example\.test' "$out_f" "$err_f" && \
      fail "matrix ${mode} (${dz},${rz}): leaked secret or raw URL"
    # Verify same-host restore succeeds for every cell of the truth table.
    if [ "$mode" = "url" ]; then
      PATH="$fixture/fake-bin:$PATH" \
        "$fixture/scripts/self_host_pg_restore.sh" --dump "$dump_path" --migrate-url \
        >"$fixture/restore.out" 2>"$fixture/restore.err"
    else
      FAKE_DOCKER_LOG="$fixture/docker.log" PATH="$fixture/fake-bin:$PATH" \
        "$fixture/scripts/self_host_pg_restore.sh" --dump "$dump_path" --compose-project oort-t4-fixture \
        >"$fixture/restore.out" 2>"$fixture/restore.err"
    fi
    grep -Eqi 'super-secret|also-secret|password=' "$fixture/restore.out" "$fixture/restore.err" && \
      fail "matrix ${mode} (${dz},${rz}): restore leaked secret"
  done
done
pass "zstd capability truth table (4 cases x container & URL) + same-host restore + compression output"

# 10. No compression retry on auth failure / full disk (ENOSPC) / disconnect.
for mode in container url; do
  for fail_mode in auth enospc disconnect; do
    fixture="$(make_zstd_matrix_fixture "noretry-${mode}-${fail_mode}" 1 1 "$fail_mode")"
    out_f="$fixture/dump.out"
    err_f="$fixture/dump.err"
    rc=0
    set +e
    if [ "$mode" = "url" ]; then
      run_dump "$fixture" --migrate-url --output-dir "$fixture/out" >"$out_f" 2>"$err_f"
    else
      run_dump "$fixture" --output-dir "$fixture/out" >"$out_f" 2>"$err_f"
    fi
    rc=$?
    set -e
    [ "$rc" -ne 0 ] || fail "noretry ${mode}/${fail_mode}: exited 0"
    actual_calls="$(wc -l <"$fixture/actual-dump.log" | tr -d '[:space:]')"
    [ "$actual_calls" = "1" ] || \
      fail "noretry ${mode}/${fail_mode}: actual pg_dump calls=${actual_calls} want 1 (must not retry)"
    grep -Fq -- '--compress=zstd' "$fixture/actual-dump.log" || \
      fail "noretry ${mode}/${fail_mode}: first call was not --compress=zstd"
    if grep -Fq 'super-secret' "$fixture/probe-dump.log" "$out_f" "$err_f"; then
      fail "noretry ${mode}/${fail_mode}: leaked secret in probe or output"
    fi
    leftover="$(find "$fixture/out" -type f -name '*.dump' 2>/dev/null | wc -l | tr -d '[:space:]')"
    [ "$leftover" = "0" ] || fail "noretry ${mode}/${fail_mode}: left partial dump file(s)"
  done
done
pass "no compression retry on auth failure, ENOSPC (full disk), or disconnect (1 pg_dump call, rc!=0)"

# 11. zstd dump on non-zstd pg_restore fails with clear reason line (never silently empty DB).
for mode in container url; do
  for zstd_fixture in "$FIXTURE_ZSTD_DATA" "$FIXTURE_ZSTD_EMPTY"; do
    fixture="$(make_zstd_matrix_fixture "reject-${mode}-$(basename "$zstd_fixture" .dump)" 0 0)"
    out_f="$fixture/restore.out"
    err_f="$fixture/restore.err"
    rc=0
    set +e
    if [ "$mode" = "url" ]; then
      PATH="$fixture/fake-bin:$PATH" \
        "$fixture/scripts/self_host_pg_restore.sh" --dump "$zstd_fixture" --migrate-url \
        >"$out_f" 2>"$err_f"
    else
      FAKE_DOCKER_LOG="$fixture/docker.log" PATH="$fixture/fake-bin:$PATH" \
        "$fixture/scripts/self_host_pg_restore.sh" --dump "$zstd_fixture" --compose-project oort-t4-fixture \
        >"$out_f" 2>"$err_f"
    fi
    rc=$?
    set -e
    [ "$rc" -ne 0 ] || fail "reject zstd ${mode}/$(basename "$zstd_fixture"): exited 0"
    grep -Fq 'zstd' "$err_f" || fail "reject zstd ${mode}: stderr missing zstd reason: $(cat "$err_f")"
    grep -Fq 'pg_restore' "$err_f" || fail "reject zstd ${mode}: stderr missing pg_restore reason: $(cat "$err_f")"
    [ ! -s "$fixture/actual-restore.log" ] || \
      fail "reject zstd ${mode}: DB restore was invoked despite unsupported pg_restore"
    grep -Eqi 'super-secret|also-secret|password=' "$out_f" "$err_f" && \
      fail "reject zstd ${mode}: leaked secret"
  done
done

# Post-restore stderr safety net: even if header is unrecognized and pg_restore
# only prints a zstd unsupported warning with exit 0, restore must still fail.
fixture="$(make_fixture warn-safetynet)"
printf '\nMIGRATE_DATABASE_URL=postgres://momo:super-secret-do-not-print@db.example.test:5432/momo\n' \
  >>"$fixture/infra/rust/local.secrets.env"
cat >"$fixture/fake-bin/pg_restore" <<'EOF'
#!/usr/bin/env sh
echo 'pg_restore: warning: archive is compressed, but this installation does not support compression (this build does not support compression with zstd) -- no data will be available' >&2
exit 0
EOF
chmod +x "$fixture/fake-bin/pg_restore"
non_header_dump="$fixture/opaque.dump"
printf 'OPAQUE-DUMP-BYTES' >"$non_header_dump"
rc=0
set +e
PATH="$fixture/fake-bin:$PATH" \
  "$fixture/scripts/self_host_pg_restore.sh" --dump "$non_header_dump" --migrate-url \
  >"$fixture/warn.out" 2>"$fixture/warn.err"
rc=$?
set -e
[ "$rc" -ne 0 ] || fail "stderr zstd warning safety net still exited 0"
grep -Fq 'zstd' "$fixture/warn.err" || fail "stderr safety net missing zstd reason"
pass "zstd dump rejected with reason line by non-zstd pg_restore (data + empty + warning safety net)"

# 12. Legacy gzip dumps (v1.14 pre-PG16 and v1.15 gzip) restore on both zstd & non-zstd pg_restore.
for mode in container url; do
  for rz in 1 0; do
    for gzip_fixture in "$FIXTURE_GZIP_V114" "$FIXTURE_GZIP_V115"; do
      fixture="$(make_zstd_matrix_fixture "legacy-gzip-${mode}-${rz}-$(basename "$gzip_fixture" .dump)" "$rz" "$rz")"
      if [ "$mode" = "url" ]; then
        PATH="$fixture/fake-bin:$PATH" \
          "$fixture/scripts/self_host_pg_restore.sh" --dump "$gzip_fixture" --migrate-url \
          >"$fixture/restore.out" 2>"$fixture/restore.err"
      else
        FAKE_DOCKER_LOG="$fixture/docker.log" PATH="$fixture/fake-bin:$PATH" \
          "$fixture/scripts/self_host_pg_restore.sh" --dump "$gzip_fixture" --compose-project oort-t4-fixture \
          >"$fixture/restore.out" 2>"$fixture/restore.err"
      fi
      [ -s "$fixture/actual-restore.log" ] || fail "legacy gzip restore did not run pg_restore"
    done
  done
done
pass "legacy gzip dumps (v1.14 and v1.15) restore cleanly on container & URL paths"

# 13. Pre-change script behavior restoring a new zstd dump:
#     pg_restore with zstd succeeds; pg_restore without zstd fails with zstd error.
for rz in 1 0; do
  fixture="$(make_zstd_matrix_fixture "prechange-restore-${rz}" 1 "$rz")"
  # Produce a new zstd dump using our updated script when both support zstd.
  zstd_fixture="$FIXTURE_ZSTD_DATA"
  rc_c=0
  set +e
  FAKE_DOCKER_LOG="$fixture/docker.log" PATH="$fixture/fake-bin:$PATH" \
    docker exec -i fake-pg-container pg_restore -U momo -d momo --no-owner \
    <"$zstd_fixture" >"$fixture/pre-c.out" 2>"$fixture/pre-c.err"
  rc_c=$?
  PATH="$fixture/fake-bin:$PATH" \
    pg_restore --no-owner -d "postgres://momo:x@db.example.test:5432/momo" "$zstd_fixture" \
    >"$fixture/pre-u.out" 2>"$fixture/pre-u.err"
  rc_u=$?
  set -e
  if [ "$rz" = "1" ]; then
    [ "$rc_c" = "0" ] || fail "pre-change container restore with zstd pg_restore failed: rc=$rc_c"
    [ "$rc_u" = "0" ] || fail "pre-change URL restore with zstd pg_restore failed: rc=$rc_u"
  else
    [ "$rc_c" -ne 0 ] || fail "pre-change container restore without zstd unexpectedly exited 0"
    [ "$rc_u" -ne 0 ] || fail "pre-change URL restore without zstd unexpectedly exited 0"
    grep -Eqi 'does not support compression.*zstd|cannot restore from compressed archive' "$fixture/pre-c.err" || \
      fail "pre-change container restore error lacked zstd reason: $(cat "$fixture/pre-c.err")"
    grep -Eqi 'does not support compression.*zstd|cannot restore from compressed archive' "$fixture/pre-u.err" || \
      fail "pre-change URL restore error lacked zstd reason: $(cat "$fixture/pre-u.err")"
  fi
done
pass "pre-change restore path with new zstd dump: succeeds on zstd pg_restore, fails clearly without zstd"

# 14. Real host pg_dump / pg_restore binary check (when installed locally).
if REAL_PG_DUMP="$(momo_pg_client_bin pg_dump 2>/dev/null)" && \
   REAL_PG_RESTORE="$(momo_pg_client_bin pg_restore 2>/dev/null)"; then
  # Real pg_restore must parse our synthetic v1.15 gzip and v1.14 legacy gzip fixtures cleanly.
  "$REAL_PG_RESTORE" -f /dev/null <"$FIXTURE_GZIP_V115" >/dev/null || \
    fail "real pg_restore rejected synthetic v1.15 gzip fixture"
  "$REAL_PG_RESTORE" -f /dev/null <"$FIXTURE_GZIP_V114" >/dev/null || \
    fail "real pg_restore rejected synthetic v1.14 legacy gzip fixture"
  real_dump_zstd=0
  if momo_pg_dump_bin_supports_zstd "$REAL_PG_DUMP"; then
    real_dump_zstd=1
  fi
  if momo_pg_restore_bin_supports_zstd "$REAL_PG_RESTORE"; then
    "$REAL_PG_RESTORE" -f /dev/null <"$FIXTURE_ZSTD_DATA" >/dev/null || \
      fail "real zstd-capable pg_restore failed on zstd fixture"
    pass "real host binaries probed (pg_dump_zstd=${real_dump_zstd}, pg_restore_zstd=1) and restore fixtures"
  else
    real_err="$TMP_ROOT/real-restore-zstd.err"
    real_rc=0
    set +e
    momo_pg_restore_custom_url "postgres://momo:super-secret@127.0.0.1:1/momo" "$FIXTURE_ZSTD_DATA" \
      >/dev/null 2>"$real_err"
    real_rc=$?
    set -e
    [ "$real_rc" -ne 0 ] || fail "real non-zstd pg_restore accepted zstd dump"
    grep -Fq 'zstd' "$real_err" || fail "real non-zstd pg_restore error lacked zstd reason: $(cat "$real_err")"
    grep -Fq 'super-secret' "$real_err" && fail "real non-zstd pg_restore leaked URL secret"
    # Pre-change direct invocation on real non-zstd pg_restore also fails with zstd error.
    direct_err="$TMP_ROOT/real-direct-zstd.err"
    direct_rc=0
    set +e
    "$REAL_PG_RESTORE" -f /dev/null <"$FIXTURE_ZSTD_DATA" >/dev/null 2>"$direct_err"
    direct_rc=$?
    set -e
    [ "$direct_rc" -ne 0 ] || fail "direct real non-zstd pg_restore exited 0 on zstd data dump"
    grep -Eqi 'does not support compression.*zstd' "$direct_err" || \
      fail "direct real non-zstd pg_restore missing zstd reason: $(cat "$direct_err")"
    pass "real host binaries probed (pg_dump_zstd=${real_dump_zstd}, pg_restore_zstd=0) and reject zstd dump"
  fi
fi

echo "PASS: self-host pg_dump contract"
