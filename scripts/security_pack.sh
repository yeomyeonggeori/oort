#!/usr/bin/env bash
# =============================================================================
# scripts/security_pack.sh — 공개 CI 「Security pack」 레인 (#4241, SEC-03)
#
#   lint      DB 없이: 선택 목록(infra/security-pack/selection.txt)이 실제 시험을 가리키는지
#             (파일 존재·#[ignore] 존재·여섯 영역 모두 ≥1·중복 없음). 빈 선택이 초록이 되는 것을 막는다.
#   list      선택된 `패키지 타깃` 쌍을 출력(SECURITY_PACK_SHARD 지정 시 해당 조각만).
#   setup     DATABASE_URL(슈퍼유저)에 마이그레이션 + bootstrap_roles.sql 적용.
#   run       선택 시험을 `--ignored --test-threads=1` 로 실행. 타깃마다 `N passed`(N>0)·failed 0 을 요구한다.
#             기본은 타깃 SECURITY_PACK_JOBS(4)개씩 **동시에**, 타깃마다 템플릿 복제 DB 에서 돈다(#5495). 판정은 타깃마다 남긴
#             결과 파일과 선택 목록의 집합 대조라서 한 타깃이라도 빠지면 어느 타깃인지 찍고 빨강이다. JOBS=1 은 예전 방식.
#             SECURITY_PACK_SHARD=<번호>/<전체>(예: 1/2, 4/4)로 나누면 선택 목록을 빠짐·겹침 없이 분할해 돌고(#6389 · #8031),
#             SECURITY_PACK_RAN_FILE 이 주어지면 실제로 통과가 확인된 `<패키지>/<타깃>` 목록을 정렬해 기록한다.
#   prebuild  DB 없이: 이 조각(SECURITY_PACK_SHARD)의 시험 실행 파일을 `--no-run` 으로 미리 짓는다(#8031). 패키지마다 `-p` 하나라
#             `run` 의 대상별 명령과 산출물이 같다. 시험은 돌리지 않고, 판정도 하지 않는다(컴파일이 깨지면 빨강).
#   negative  이미 setup 된 깨끗한 원본 DB 를 복제해 FORCE 없는 테넌트 테이블 픽스처를 얹고 tenant_catalog_pg 가
#             **그 테이블을 이름으로 지목하며** 빨강인지 확인한다(다른 이유의 빨강은 실패, #6389).
#   nightly   선택 밖 PG 시험까지 전부(`--workspace --ignored`) — 야간 잡용. 시험 실행 파일마다 새 DB(템플릿 복제,
#             infra/security-pack/nightly-target-db.sh)에서 돌아 타깃 간 오염이 없다. 끝에 요약(report)을 낸다.
#             SECURITY_PACK_SHARD=<번호>/<전체> 이면 실행 파일을 이름으로 조각에 나눠 제 몫만 돈다(#7245, 트랙 야간).
#             prod_role 따로 실행 · 격리 실행은 조각 1 만 하고, 통과 하한은 MIN_PASSED/(2×전체) 로 낮춘다.
#   report    야간 로그를 읽어 요약(markdown)·실패 시험 상세·격리 현황을 낸다.
#             `report <전량 로그> <prod_role 로그> <격리 로그>` — DB·cargo 없이 돌아서 시험할 수 있다.
#
# 야간 격리 (#4707): **야간이 초록이어야 그 시험이 있는 것이다.** 아무도 지키지 않는 `#[ignore]`
#   시험을 늘리지 않는다. 지금 못 고치는 시험은 infra/security-pack/nightly-quarantine.txt 에
#   `패키지 타깃 시험 #소유이슈 기한 사유` 로 올린다. 전량 실행에서는 빠지지만(--skip) 따로 계속 돌려
#   결과를 요약에 보이고, 목록이 비어 있지 않으면 야간 요약·경고 주석에 늘 보이며, 기한이 지나면
#   야간이 빨강이 된다(기한은 오늘부터 60일을 넘길 수 없다). 형식 검사는 PR 게이트(lint)가 한다.
#
# 환경: SECURITY_PACK_SELECTION(기본 infra/security-pack/selection.txt),
#       SECURITY_PACK_QUARANTINE(기본 infra/security-pack/nightly-quarantine.txt),
#       SECURITY_PACK_ROOT(기본 레포 루트, 시험 편의), SECURITY_PACK_OUT(로그 디렉터리),
#       SECURITY_PACK_TODAY(YYYY-MM-DD, 기한 판정용 오늘 — 시험 편의),
#       SECURITY_PACK_TARGET_DB(0 이면 야간도 한 DB 에서 전부, `run` 도 동시에 못 돌고 차례로 — 진단·시험 편의, 기본 1),
#       SECURITY_PACK_JOBS(`run` 이 동시에 돌 타깃 수, 기본 4. 1 이면 한 DB 에서 차례로),
#       SECURITY_PACK_SHARD(`list`·`run`·`nightly` 분할 조각 `<번호>/<전체>`, 예: `1/2`, 기본 미설정=전량),
#       SECURITY_PACK_REF·SECURITY_PACK_SHA(야간 요약에 적을 참조·커밋 — 다른 가지를 꺼내 돌 때, 기본 GITHUB_REF_NAME·GITHUB_SHA),
#       SECURITY_PACK_RAN_FILE(`run` 성공 시 통과 확인된 `<패키지>/<타깃>` 정렬 목록을 쓸 파일 경로),
#       SECURITY_PACK_MIN_PASSED(전량 실행 통과 하한, 기본 1200 — 빈 초록 방지. 2026-10-28 실측 1,855개),
#       DATABASE_URL, PSQL_BIN. 시크릿은 출력하지 않는다(DB URL은 로그에 안 찍는다).
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT="${SECURITY_PACK_ROOT:-$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)}"
SELECTION="${SECURITY_PACK_SELECTION:-$ROOT/infra/security-pack/selection.txt}"
OUT="${SECURITY_PACK_OUT:-${TMPDIR:-/tmp}/security-pack}"
MANIFEST="$ROOT/server-rust/Cargo.toml"
REQUIRED_DOMAINS="tenant-isolation auth approval push attachment webhook"
NEG_TABLE="sec03_negative_unforced"

die() { echo "[security-pack] $*" >&2; exit 1; }

# 선택 목록의 유효 줄(`영역 패키지 타깃`)만.
entries() { grep -Ev '^[[:space:]]*(#|$)' "$SELECTION"; }

# 조각 분할(#6389): SECURITY_PACK_SHARD=<번호>/<전체>(예: 1/2, 2/2).
# 손으로 적은 조각 목록 없이 선택 목록 줄 순서(0-based)로 `((NR - 1) % total) + 1 == idx` 배정한다.
#
# 넷 이상으로 나눌 때는 패키지를 본다(#8031). `cargo test -p <패키지>` 는 패키지마다 의존 기능 조합이 달라서 우리 상자들을 다시
# 컴파일한다(실측: 모두 함께면 37개 단위, 따로면 123개). 줄 순서로만 나누면 조각마다 모든 패키지의 조합을 되풀이해 짓는다. 그래서
# 기능 조합이 같은 큰 묶음(SHARD_MAIN_PACKAGES)의 대상은 앞쪽 조각들이 줄 순서로 번갈아 맡고, 그 밖의 패키지는 뒤쪽 두 조각이
# 패키지째(목록에 처음 나온 차례로 번갈아, 아래 고정한 둘은 빼고) 맡는다. 새 패키지는 저절로 뒤쪽에 들어간다. 빠짐·겹침은 `PR CI gate` 가 대조한다.
SHARD_MAIN_PACKAGES="momo-server momo-agent-worker"
# DB 서버는 조각마다 하나고 역할은 서버 전체 것이다 — 대상마다 DB 를 복제해도 역할은 서로 보인다. 그래서 역할을 잠깐 만드는 대상과
# 서버의 역할을 전부 훑는 대상은 다른 조각에 둔다(#8031 검수). momo-relay 의 room_floor_routing_pg 가 BYPASSRLS 역할을 만드는 동안
# momo-db 의 tenant_catalog_pg 가 「그런 역할은 넷뿐」을 보면 까닭 없이 빨갛다. 앞의 것은 맨 뒤 조각, 뒤의 것은 그 앞 조각에 고정한다.
# 이 짝이 갈라져 있는지, 새로 생긴 짝은 없는지는 scripts/tests/test_security_pack.sh 가 시험 소스에서 찾아 확인한다.
SHARD_ROLE_SCAN_PACKAGE="momo-db"
SHARD_ROLE_MAKER_PACKAGE="momo-relay"
SHARD_INDEX=""
SHARD_TOTAL=""
parse_shard() {
  local spec="${SECURITY_PACK_SHARD:-}"
  SHARD_INDEX=""; SHARD_TOTAL=""
  [ -n "$spec" ] || return 0
  printf '%s' "$spec" | grep -Eq '^[1-9][0-9]*/[1-9][0-9]*$' \
    || die "SECURITY_PACK_SHARD 는 '<번호>/<전체>' 형식(1 이상 양의 정수)이어야 해요: '$spec'"
  SHARD_INDEX="${spec%/*}"
  SHARD_TOTAL="${spec#*/}"
  [ "$SHARD_INDEX" -le "$SHARD_TOTAL" ] \
    || die "SECURITY_PACK_SHARD 번호($SHARD_INDEX)가 전체($SHARD_TOTAL)보다 커요: '$spec'"
}

shard_entries() {
  if [ -z "$SHARD_INDEX" ]; then
    entries
  elif [ "$SHARD_TOTAL" -lt 4 ]; then
    entries | awk -v idx="$SHARD_INDEX" -v total="$SHARD_TOTAL" '((NR - 1) % total) + 1 == idx'
  else
    entries | awk -v idx="$SHARD_INDEX" -v total="$SHARD_TOTAL" -v main="$SHARD_MAIN_PACKAGES" \
      -v scan="$SHARD_ROLE_SCAN_PACKAGE" -v maker="$SHARD_ROLE_MAKER_PACKAGE" '
      BEGIN { n = split(main, m, " "); for (i = 1; i <= n; i++) big[m[i]] = 1 }
      $2 in big { if ((b++ % (total - 2)) + 1 == idx) print; next }
      !($2 in seen) { seen[$2] = k++ }
      { at = total - 1 + seen[$2] % 2; if ($2 == scan) at = total - 1; if ($2 == maker) at = total; if (at == idx) print }'
  fi
}

QUARANTINE="${SECURITY_PACK_QUARANTINE:-$ROOT/infra/security-pack/nightly-quarantine.txt}"
QUARANTINE_MAX_DAYS=60
MIN_PASSED="${SECURITY_PACK_MIN_PASSED:-1200}"

# 격리 목록의 유효 줄(`패키지 타깃 시험 #이슈 기한 사유…`)만. 파일이 없으면 격리가 없는 것이다.
quarantine_entries() {
  [ -f "$QUARANTINE" ] || return 0
  grep -Ev '^[[:space:]]*(#|$)' "$QUARANTINE" || true
}

# YYYY-MM-DD → UTC 자정의 에포크 초(GNU·BSD date 모두). 형식이 틀리면 실패.
date_epoch() {
  printf '%s' "$1" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' || return 1
  date -u -d "$1 00:00:00" +%s 2>/dev/null \
    || date -u -j -f '%Y-%m-%d %H:%M:%S' "$1 00:00:00" +%s 2>/dev/null
}
epoch_date() { date -u -d "@$1" +%Y-%m-%d 2>/dev/null || date -u -r "$1" +%Y-%m-%d 2>/dev/null; }
today_epoch() { date_epoch "${SECURITY_PACK_TODAY:-$(date -u +%Y-%m-%d)}"; }

# 패키지 이름 → 크레이트 디렉터리 (server-rust 아래 Cargo.toml 의 name 으로 찾는다).
package_dir() {
  local pkg="$1" f
  for f in "$ROOT"/server-rust/bins/*/Cargo.toml "$ROOT"/server-rust/crates/*/Cargo.toml; do
    [ -e "$f" ] || continue
    if grep -Eq "^name[[:space:]]*=[[:space:]]*\"$pkg\"" "$f"; then
      dirname "$f"; return 0
    fi
  done
  return 1
}

cmd_lint() {
  [ -f "$SELECTION" ] || die "선택 목록이 없어요: $SELECTION"
  local seen="" domains="" n=0 domain pkg test dir file key
  while read -r domain pkg test extra; do
    [ -z "${extra:-}" ] || die "열이 3개를 넘어요: $domain $pkg $test $extra"
    [ -n "$test" ] || die "열이 모자라요: '$domain $pkg'"
    case " $REQUIRED_DOMAINS " in *" $domain "*) ;; *) die "알 수 없는 영역: $domain" ;; esac
    key="$pkg/$test"
    case " $seen " in *" $key "*) die "중복 항목: $key" ;; esac
    seen="$seen $key"
    dir="$(package_dir "$pkg")" || die "패키지를 찾을 수 없어요: $pkg"
    file="$dir/tests/$test.rs"
    [ -f "$file" ] || die "시험 파일이 없어요: ${file#"$ROOT"/}"
    # `--ignored` 로 0개를 돌리고 초록이 되는 것을 막는다.
    grep -Eq '#\[ignore' "$file" || die "#[ignore] 시험이 없어요(--ignored 가 0개를 실행해요): ${file#"$ROOT"/}"
    case " $domains " in *" $domain "*) ;; *) domains="$domains $domain" ;; esac
    n=$((n + 1))
  done < <(entries)
  for domain in $REQUIRED_DOMAINS; do
    case " $domains " in *" $domain "*) ;; *) die "영역에 시험이 하나도 없어요: $domain" ;; esac
  done
  echo "[security-pack] lint OK: ${n}개 타깃, 영역 6/6"
  cmd_quarantine_lint
}

# 야간 격리 목록 검사(#4707). 형식·존재·기한 상한만 본다 — **만료는 여기서 보지 않는다**(만료는 야간만 빨강,
# 그렇지 않으면 기한이 지난 날 모든 Rust PR 이 막힌다).
cmd_quarantine_lint() {
  local n=0 seen="" pkg target tname owner deadline reason dir file key e today hits
  today="$(today_epoch)" || die "오늘 날짜를 해석할 수 없어요: ${SECURITY_PACK_TODAY:-}"
  while read -r pkg target tname owner deadline reason; do
    [ -n "${reason:-}" ] || die "격리 열이 모자라요(패키지 타깃 시험 #이슈 기한 사유): '$pkg $target ${tname:-}'"
    [ "${#reason}" -ge 10 ] || die "격리 사유가 너무 짧아요(왜 못 고치는지 적어요): $pkg/$target $tname"
    printf '%s' "$tname" | grep -Eq '^[A-Za-z0-9_]+$' || die "격리 시험 이름은 함수 이름 하나여야 해요: '$tname'"
    printf '%s' "$owner" | grep -Eq '^#[0-9]+$' || die "격리 소유 이슈는 #번호여야 해요: $pkg/$target $tname → '$owner'"
    e="$(date_epoch "$deadline")" && [ "$(epoch_date "$e")" = "$deadline" ] \
      || die "격리 기한이 올바른 날짜(YYYY-MM-DD)가 아니에요: $pkg/$target $tname → '$deadline'"
    [ $(((e - today) / 86400)) -le "$QUARANTINE_MAX_DAYS" ] \
      || die "격리 기한이 오늘부터 ${QUARANTINE_MAX_DAYS}일을 넘어요(끝없는 격리 금지): $pkg/$target $tname → $deadline"
    key="$pkg/$target/$tname"
    case " $seen " in *" $key "*) die "격리 중복 항목: $key" ;; esac
    seen="$seen $key"
    dir="$(package_dir "$pkg")" || die "격리: 패키지를 찾을 수 없어요: $pkg"
    file="$dir/tests/$target.rs"
    [ -f "$file" ] || die "격리: 시험 파일이 없어요: ${file#"$ROOT"/}"
    grep -Eq '#\[ignore' "$file" || die "격리: #[ignore] 시험이 없어요(야간 --ignored 가 돌리지 않는 파일): ${file#"$ROOT"/}"
    grep -Eq "fn[[:space:]]+${tname}[[:space:]]*\(" "$file" \
      || die "격리: ${file#"$ROOT"/} 에 시험 함수가 없어요(이름이 바뀌었나요?): $tname"
    # 보안 주장의 증거(proofs·sabotage.evidence)는 격리할 수 없다 — 격리하면 문서의 주장이 조용히 약해진다.
    if [ -f "$ROOT/docs/security/claims.yaml" ] && grep -Fq "tests/$target.rs#$tname" "$ROOT/docs/security/claims.yaml"; then
      die "격리: 보안 주장(docs/security/claims.yaml)의 증거 시험은 격리할 수 없어요: $pkg/$target $tname"
    fi
    # --skip 은 부분 문자열이라 이름이 다른 시험(또 다른 파일의 같은 이름 함수 포함)에도 맞으면 그 시험까지
    # 조용히 빠진다 → 정의 하나에만 맞아야 한다(그래서 중복 제거(sort -u)를 하지 않는다).
    hits="$(grep -rhoE --exclude-dir=target --include='*.rs' "fn[[:space:]]+[A-Za-z0-9_]*${tname}[A-Za-z0-9_]*[[:space:]]*\(" "$ROOT/server-rust" | wc -l | tr -d ' ')"
    [ "$hits" = 1 ] || die "격리: 시험 이름 '$tname' 이(가) 워크스페이스의 함수 ${hits}개와 맞아요(정확히 1개여야 해요)"
    n=$((n + 1))
  done < <(quarantine_entries)
  echo "[security-pack] quarantine lint OK: ${n}건"
}

cmd_list() {
  parse_shard
  shard_entries | while read -r _d pkg test; do echo "$pkg $test"; done
}

psql_bin() {
  if [ -n "${PSQL_BIN:-}" ]; then echo "$PSQL_BIN"; elif command -v psql >/dev/null 2>&1; then command -v psql; else die "psql 이 없어요"; fi
}

# $1 = 대상 DB URL. 마이그레이션 + 역할 부트스트랩.
setup_db() {
  local url="$1" psql
  psql="$(psql_bin)"
  DATABASE_URL="$url" PSQL_BIN="$psql" sh "$ROOT/scripts/migrate.sh"
  "$psql" "$url" -v ON_ERROR_STOP=1 -q -f "$ROOT/infra/rust/sql/bootstrap_roles.sql"
}

cmd_setup() {
  [ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL(슈퍼유저)이 필요해요"
  # Bind the login fast path to this fresh setup, not to a database name.
  local PSQL_BIN="${PSQL_BIN:-}" key="" digest="" server
  PSQL_BIN="$(psql_bin)"
  # shellcheck source=infra/security-pack/login-template.sh
  source "$SCRIPT_DIR/../infra/security-pack/login-template.sh"
  if [ "${MOMO_AGENT_SEED_MODE:-none}" = none ] && [ "${MIGRATE_IDEMPOTENCY_CHECK:-1}" = 1 ]; then
    key="$(login_setup_key "NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public')")"
    if [[ "$key" =~ ^[0-9]+_[0-9]+$ ]]; then
      server="$(login_server)"
      digest="$(login_input_hash "$ROOT" "$server")"
    fi
  fi
  setup_db "$DATABASE_URL"
  if [ -n "$digest" ]; then
    mkdir -p "$OUT"
    (umask 077; set -C; printf '%s\n' "$digest" >"$OUT/login-$key.sha256")
  fi
  if [ -x "$VERIFIED_CLONE_HELPER" ]; then
    mkdir -p "$OUT"
    PSQL_BIN="$PSQL_BIN" "$VERIFIED_CLONE_HELPER" stamp "$ROOT" "$DATABASE_URL" "$OUT"
  fi
}

# 일부 시험은 사설 PG 클라이언트(psql)를 PGHOST·PGPORT·PGUSER·PGPASSWORD·PGDATABASE 로 띄운다
# (tool_grants_conformance_pg 등). 설정되지 않은 값만 DATABASE_URL 에서 채운다. 값은 출력하지 않는다.
export_pg_env() {
  local url="$1" rest cred hostport
  rest="${url#*://}"; cred="${rest%%@*}"; rest="${rest#*@}"
  hostport="${rest%%/*}"
  export PGUSER="${PGUSER:-${cred%%:*}}" PGPASSWORD="${PGPASSWORD:-${cred#*:}}"
  export PGHOST="${PGHOST:-${hostport%%:*}}" PGPORT="${PGPORT:-${hostport##*:}}"
  rest="${rest#*/}"; export PGDATABASE="${PGDATABASE:-${rest%%\?*}}"
}

# $1=패키지 $2=타깃 $3=로그. 통과 개수(N)를 stdout 으로.
run_target() {
  local pkg="$1" test="$2" log="$3" line passed failed
  export_pg_env "$DATABASE_URL"
  cargo test --locked --manifest-path "$MANIFEST" -p "$pkg" --test "$test" -- --ignored --test-threads=1 >"$log" 2>&1 \
    || { tail -n 40 "$log" >&2; die "빨강: $pkg/$test (전체 로그: $log)"; }
  line="$(grep -E '^test result: ' "$log" | tail -n 1)"
  passed="$(printf '%s' "$line" | sed -E 's/.* ([0-9]+) passed.*/\1/')"
  failed="$(printf '%s' "$line" | sed -E 's/.* ([0-9]+) failed.*/\1/')"
  case "$passed:$failed" in *[!0-9:]*|:*|*:) die "결과 줄을 해석할 수 없어요: $pkg/$test" ;; esac
  [ "$failed" = 0 ] || die "failed=$failed: $pkg/$test"
  [ "$passed" -gt 0 ] || die "0개를 실행했어요(빈 초록): $pkg/$test"
  echo "$passed"
}

# 측정용 출력(#4696). ok 줄의 `seconds` 는 cargo 한 번(컴파일·링크 + 시험 실행)의 합이라 「준비」와 「시험」이
# 안 갈렸다. cargo 가 로그에 남기는 두 시간을 덧붙여 CI 로그만으로 대상별 고정비를 읽게 한다:
# build = `Finished … in`(컴파일·링크, `1m 02s` 꼴도 초로), run = libtest `finished in`(시험 실행).
# 어느 쪽도 판정에 쓰지 않는다. 못 찾으면 `?`.
log_build_secs() {
  local v
  v="$(sed -nE 's/^[[:space:]]*Finished .* in (([0-9]+)m )?([0-9.]+)s$/\2 \3/p' "$1" 2>/dev/null \
    | tail -n 1 | awk 'NF == 2 { print $1 * 60 + $2; next } NF == 1 { print $1 }')" || true
  echo "${v:-?}"
}
log_run_secs() {
  local v
  v="$(sed -nE 's/^test result: .* finished in ([0-9.]+)s$/\1/p' "$1" 2>/dev/null | tail -n 1)" || true
  echo "${v:-?}"
}

# 동시에 돌 대상 수(#5495). 1 이거나 SECURITY_PACK_TARGET_DB=0 이면 예전처럼 한 DB 에서 차례로 돈다.
JOBS="${SECURITY_PACK_JOBS:-4}"

# 격리 표현 자식(#6145 · #6343). 이모티콘 그림·움직임을 디코드/조립하는 시험은 프로필 디렉터리(target/debug)의
# `momo-expression-decoder` · `momo-expression-assembler` 를 찾는다(server-rust/bins/momo-server/tests/common/expression_children.rs).
# 대상마다의 `cargo test -p … --test …` 는 다른 패키지(momo-expressions)의 bin 을 빌드하지 않고, 야간 전량 실행도
# 같은 준비 길을 쓰지 않으면 bin 준비가 워크스페이스 컴파일 순서에 기대게 된다. `run` 과 `nightly` 모두 이 함수 하나로
# `cargo build -p momo-expressions --bins` 를 먼저 실행한다(`run` 은 선택된 시험이 둘 중 하나를 쓸 때만, `nightly` 는 항상).
EXPRESSION_CHILDREN_RE='momo-expression-decoder|momo-expression-assembler'
needs_expression_children() {
  local pkg test dir
  while read -r _d pkg test; do
    dir="$(package_dir "$pkg")" || continue
    grep -Eq "$EXPRESSION_CHILDREN_RE" "$dir/tests/$test.rs" 2>/dev/null && return 0
  done < <(shard_entries)
  return 1
}
build_expression_children() {
  local mode="${1:-always}" log="$OUT/decoder-build.log"
  if [ "$mode" = "--if-selected" ]; then
    needs_expression_children || return 0
    echo "[security-pack] 선택된 시험이 디코더 자식을 써요 — 먼저 빌드해요(cargo build -p momo-expressions --bins)"
  else
    echo "[security-pack] 야간 전량 실행 전 표현 자식(momo-expression-decoder · momo-expression-assembler)을 먼저 빌드해요(cargo build -p momo-expressions --bins)"
  fi
  cargo build --locked --manifest-path "$MANIFEST" -p momo-expressions --bins >"$log" 2>&1 \
    || { tail -n 40 "$log" >&2; die "빨강: 디코더 자식 빌드 (전체 로그: $log)"; }
}

# 이 조각의 시험 실행 파일을 미리 짓는다(#8031). DB 도 결과 판정도 없다 — `run` 이 같은 명령에서 `--no-run` 만 뺀 것을 다시 부르고,
# 이미 지은 것은 그대로 쓴다. 한 `cargo` 호출에 `-p` 를 하나만 주는 까닭은 위 shard_entries 의 기능 조합 때문이다.
cmd_prebuild() {
  local pkg targets test args log
  parse_shard
  cmd_lint
  mkdir -p "$OUT"
  build_expression_children --if-selected
  while read -r pkg; do
    targets="$(shard_entries | awk -v p="$pkg" '$2 == p { print $3 }')"
    args=()
    while read -r test; do args+=(--test "$test"); done <<<"$targets"
    log="$OUT/prebuild.$pkg.log"
    cargo test --locked --manifest-path "$MANIFEST" -p "$pkg" "${args[@]}" --no-run >"$log" 2>&1 \
      || { tail -n 40 "$log" >&2; die "빨강: $pkg 선빌드 (전체 로그: $log)"; }
    echo "[security-pack] 선빌드 $pkg 대상 $((${#args[@]} / 2))개 build=$(log_build_secs "$log")"
  done < <(shard_entries | awk '!seen[$2]++ { print $2 }')
}

cmd_run() {
  local shard_count
  parse_shard
  cmd_lint
  [ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL(슈퍼유저)이 필요해요"
  case "$JOBS" in ''|*[!0-9]*|0|0[0-9]*) die "SECURITY_PACK_JOBS 는 1 이상의 정수여야 해요: '$JOBS'" ;; esac
  shard_count="$(shard_entries | wc -l | tr -d ' ')"
  [ "$shard_count" -gt 0 ] || die "조각 ${SHARD_INDEX}/${SHARD_TOTAL} 에 배정된 대상이 0개예요(빈 초록 방지)"
  mkdir -p "$OUT"
  build_expression_children --if-selected
  if [ "$JOBS" -gt 1 ] && [ "${SECURITY_PACK_TARGET_DB:-1}" = 0 ]; then
    echo "[security-pack] SECURITY_PACK_TARGET_DB=0 이면 대상끼리 DB 를 나누지 않아서 동시에 못 돌아요 — 차례로 돌아요"
  fi
  if [ "$JOBS" -gt 1 ] && [ "${SECURITY_PACK_TARGET_DB:-1}" != 0 ]; then cmd_run_parallel; else cmd_run_serial; fi
}

# 한 DB 에서 대상을 차례로(예전 방식 — 진단·비교용). 첫 빨강에서 멈춘다.
cmd_run_serial() {
  local total=0 targets=0 start now t0 pkg test n log want_n ran_list=""
  start="$(date +%s)"
  want_n="$(shard_entries | wc -l | tr -d ' ')"
  while read -r _d pkg test; do
    t0="$(date +%s)"
    log="$OUT/$pkg.$test.log"
    n="$(run_target "$pkg" "$test" "$log")"
    total=$((total + n)); targets=$((targets + 1))
    ran_list="${ran_list}${pkg}/${test}"$'\n'
    echo "[security-pack] ok $pkg/$test passed=$n seconds=$(( $(date +%s) - t0 )) build=$(log_build_secs "$log") run=$(log_run_secs "$log")"
  done < <(shard_entries)
  [ "$targets" -eq "$want_n" ] || die "직렬 실행 빨강: 예상 ${want_n}개 · 통과 ${targets}개"
  if [ -n "${SECURITY_PACK_RAN_FILE:-}" ]; then
    printf '%s' "$ran_list" | LC_ALL=C sort > "$SECURITY_PACK_RAN_FILE"
  fi
  now="$(date +%s)"
  if [ -n "$SHARD_INDEX" ]; then
    echo "[security-pack] PASS shard=${SHARD_INDEX}/${SHARD_TOTAL} targets=$targets tests=$total seconds=$((now - start))"
  else
    echo "[security-pack] PASS targets=$targets tests=$total seconds=$((now - start))"
  fi
}

# DATABASE_URL 의 DB 이름만 바꾼 URL(?옵션 보존).
url_with_db() {
  local base="${DATABASE_URL%%\?*}" query
  query="${DATABASE_URL#"$base"}"
  printf '%s/%s%s' "${base%/*}" "$1" "$query"
}

cmd_negative() {
  [ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL(슈퍼유저)이 필요해요"
  local url log curdb tries migrated
  NEG_PSQL="$(psql_bin)"; NEG_DB="sec03_negative_$$"; url="$(url_with_db "$NEG_DB")"
  curdb="${DATABASE_URL##*/}"; curdb="${curdb%%\?*}"
  [ -n "$curdb" ] || die "DATABASE_URL 에서 원본 DB 이름을 읽을 수 없어요"
  case "$curdb" in *[!A-Za-z0-9_-]*) die "원본 DB 이름에 허용되지 않은 문자가 있어요: '$curdb'" ;; esac
  mkdir -p "$OUT"; log="$OUT/negative.log"
  # #6389: 새 DB 에 마이그레이션 전체를 다시 얹지 않고 setup 이 준비한 깨끗한 원본 DB 를 복제한다.
  # parallel `run` 은 대상마다 템플릿 복제 DB 에서 돌아 원본 DB 를 건드리지 않는다.
  tries=0
  until nightly_admin "CREATE DATABASE \"$NEG_DB\" TEMPLATE \"$curdb\""; do
    tries=$((tries + 1))
    [ "$tries" -lt 3 ] || die "음성 대조용 DB 복제에 실패했어요('$curdb' → '$NEG_DB' — 다른 연결이 남아 있거나 setup 전일 수 있어요)"
    sleep 1
  done
  trap 'nightly_admin "DROP DATABASE IF EXISTS \"$NEG_DB\" WITH (FORCE)" >/dev/null 2>&1 || true' EXIT
  migrated="$("$NEG_PSQL" "$url" -qAt -v ON_ERROR_STOP=1 -c "SELECT to_regclass('public.workspace') IS NOT NULL")" \
    || die "음성 대조용 복제 DB 상태를 확인할 수 없어요: $NEG_DB"
  [ "$migrated" = t ] || die "원본 DB('$curdb')에 마이그레이션이 적용되지 않았어요 — 먼저 scripts/security_pack.sh setup 을 실행해요"
  "$NEG_PSQL" "$url" -v ON_ERROR_STOP=1 -q -f "$ROOT/infra/security-pack/negative/unforced_tenant_table.sql"
  if DATABASE_URL="$url" PGDATABASE="$NEG_DB" cargo test --locked --manifest-path "$MANIFEST" -p momo-db --test tenant_catalog_pg -- --ignored --test-threads=1 >"$log" 2>&1; then
    tail -n 30 "$log" >&2
    die "음성 대조 실패: FORCE 없는 테넌트 테이블이 있는데 tenant_catalog_pg 가 초록이에요"
  fi
  grep -Fq "public.$NEG_TABLE: RLS is not FORCEd" "$log" \
    || { tail -n 30 "$log" >&2; die "빨강이지만 'public.$NEG_TABLE: RLS is not FORCEd' 를 지목하지 않았어요 — 다른 이유의 빨강일 수 있어요"; }
  echo "[security-pack] negative OK: tenant_catalog_pg 가 $NEG_TABLE 의 FORCE 누락을 지목하며 빨강 (복제 원본: $curdb)"
}

# ── 야간 ──────────────────────────────────────────────────────────────────────
# libtest 로그의 통과·실패 합계. 출력: "통과 실패".
sum_results() {
  [ -f "$1" ] || { echo "0 0"; return 0; }
  awk '/^test result: /{for(i=2;i<=NF;i++){if($i=="passed;")p+=$(i-1); if($i=="failed;")f+=$(i-1)}} END{print p+0, f+0}' "$1"
}

# `error: N targets failed:` 아래의 `-p 패키지 --test 타깃` 줄들.
failed_targets() {
  [ -f "$1" ] || return 0
  awk '/^error: [0-9]+ targets? failed:/{f=1; next} f&&/^[[:space:]]+`-p /{print; next} f{f=0}' "$1"
}

# 실패한 시험과 첫 패닉 메시지를 타깃별로(--no-fail-fast 로그). 타깃 이름은 cargo 가 실패 뒤에 찍는
# `error: test failed, to rerun pass `-p 패키지 --test 타깃`` 줄에서 가져온다.
# 시험 실행 중 psql NOTICE 등이 끼어 `test <이름> ...` 와 `FAILED` 가 여러 줄로 갈라질 때도
# `---- <이름> stdout ----` 에서 빠진 시험을 보충한다(#6343).
failure_digest() {
  [ -f "$1" ] || return 0
  awk '
    function add_fn(name) {
      if (name == "" || (name in seen)) return
      seen[name] = 1
      fn[++nf] = name
    }
    function flush(label,   i, k) {
      if (nf == 0) return
      printf "- `%s` — 실패 %d개\n", label, nf
      for (i = 1; i <= nf; i++) {
        printf "  - `%s`", fn[i]
        if (fn[i] in msg) printf " — `%s`", msg[fn[i]]
        printf "\n"
      }
      nf = 0
      for (k in msg) delete msg[k]
      for (k in seen) delete seen[k]
    }
    /^test .* \.\.\. FAILED$/ { add_fn($2); next }
    /^---- .* stdout ----$/ { cur = $2; add_fn(cur); next }
    /^thread .* panicked at / {
      if (cur != "" && !(cur in msg)) {
        loc = $0; sub(/^thread .* panicked at /, "", loc)
        if (loc ~ /:$/) { sub(/:$/, "", loc); nxt = ""; getline nxt; loc = loc ": " nxt }
        gsub(/`/, "\047", loc)
        if (length(loc) > 240) loc = substr(loc, 1, 240) "…"
        msg[cur] = loc
      }
      next
    }
    /^error: test failed, to rerun pass / {
      l = $0; sub(/^error: test failed, to rerun pass `/, "", l); sub(/`.*$/, "", l)
      flush(l); cur = ""; next
    }
    END { flush("(타깃 미상)") }
  ' "$1"
}

# failure_digest 출력을 `<패키지>/<타깃>::<시험>` 줄로(`-p 패키지 --test 타깃` 이 아닌 이름표는 그대로 앞에 둔다).
failed_names() {
  [ -n "${1:-}" ] || return 0
  printf '%s\n' "$1" | awk -F'`' '
    /^- `/ { cur = $2; n = split($2, w, " "); if (n >= 3 && w[1] == "-p") { t = w[n]; sub(/^--/, "", t); cur = w[2] "/" t }; next }
    /^  - `/ { print cur "::" $2 }'
}

# failure_digest 출력에서 `- `<타깃>` — 실패 N개` 줄을 읽어 `<타깃>\t<N>` 으로 낸다.
digest_target_counts() {
  [ -n "${1:-}" ] || return 0
  printf '%s\n' "$1" | sed -nE 's/^- `([^`]+)` — 실패 ([0-9]+)개$/\1	\2/p'
}

# 격리 시험 하나의 이번 결과: 통과 | 빨강 | 안 돎.
quarantine_status() { # <시험> <격리 로그>
  [ -s "$2" ] || { echo "안 돎"; return 0; }
  if grep -Eq "^test [A-Za-z0-9_:]*$1 \.\.\. ok$" "$2"; then echo "통과"
  elif grep -Eq "^(test [A-Za-z0-9_:]*$1 \.\.\. FAILED|---- [A-Za-z0-9_:]*$1 stdout ----)$" "$2"; then echo "빨강"
  else echo "안 돎"; fi
}

# 야간 요약. 인자: <전량 로그> <prod_role 로그> <격리 로그>. markdown 을 stdout 과 $GITHUB_STEP_SUMMARY 에
# 쓰고, 격리·만료·실패는 GitHub 주석(::warning/::error)으로도 낸다.
# 종료 코드: 0 = 전량·별도 실행이 깨끗하고 격리 기한이 안 지남, 1 = 그 밖(빈 초록·로그 없음 포함).
cmd_report() {
  local main_log="${1:-}" role_log="${2:-}" quar_log="${3:-}"
  local rc=0 p=0 f=0 rp=0 rf=0 ft digest role_digest md="" nq=0 nexp=0 now e days status pkg target tname owner deadline reason rows="" verdict
  local counts="" tbl="" lbl cnt rerun emitted=0
  read -r p f <<<"$(sum_results "$main_log")"
  read -r rp rf <<<"$(sum_results "$role_log")"
  ft="$(failed_targets "$main_log")"
  digest="$(failure_digest "$main_log")"
  role_digest="$(failure_digest "$role_log")"
  now="$(today_epoch)" || die "오늘 날짜를 해석할 수 없어요: ${SECURITY_PACK_TODAY:-}"

  if [ ! -s "$main_log" ]; then verdict="빨강 — 전량 로그가 없어요"; rc=1
  elif [ "$f" -gt 0 ] || [ -n "$ft" ]; then verdict="빨강 — 실패 ${f}개"; rc=1
  elif grep -Eq '^error(\[E[0-9]+\])?: (could not compile|test failed)' "$main_log"; then verdict="빨강 — 컴파일 또는 실행 오류"; rc=1
  elif [ "$p" -lt "$MIN_PASSED" ]; then verdict="빨강 — 통과가 ${p}개뿐이에요(하한 ${MIN_PASSED}, 빈 초록 방지)"; rc=1
  else verdict="초록"; fi

  md="## 야간 PG 시험 전량 (security-nightly)"$'\n\n'
  md="${md}- 브랜치/참조: \`${SECURITY_PACK_REF:-${GITHUB_REF_NAME:-로컬}}\`"$'\n'
  md="${md}- 기준 커밋: \`${SECURITY_PACK_SHA:-${GITHUB_SHA:-로컬}}\`"$'\n'
  if [ -n "$SHARD_INDEX" ]; then md="${md}- 조각: ${SHARD_INDEX}/${SHARD_TOTAL}(실행 파일 이름으로 나눔, 통과 하한 ${MIN_PASSED})"$'\n'; fi
  if [ -n "${GITHUB_RUN_ID:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ]; then
    md="${md}- 실행 기록: ${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"$'\n'
  fi
  md="${md}- 전량 실행(\`--workspace --ignored\`): **${verdict}** — 통과 ${p} · 실패 ${f}"$'\n'
  if [ -n "$SHARD_INDEX" ] && [ "$SHARD_INDEX" != 1 ]; then md="${md}- 따로 도는 \`prod_role_conformance_pg\`: 조각 1 몫이에요"$'\n'
  elif [ ! -s "$role_log" ]; then md="${md}- 따로 도는 \`prod_role_conformance_pg\`: **빨강 — 로그가 없어요**"$'\n'; rc=1
  elif [ "$rf" -gt 0 ] || [ "$rp" -eq 0 ]; then md="${md}- 따로 도는 \`prod_role_conformance_pg\`: **빨강** — 통과 ${rp} · 실패 ${rf}"$'\n'; rc=1
  else md="${md}- 따로 도는 \`prod_role_conformance_pg\`: **초록** — 통과 ${rp}"$'\n'; fi

  while read -r pkg target tname owner deadline reason; do
    [ -n "${tname:-}" ] || continue
    nq=$((nq + 1))
    e="$(date_epoch "$deadline")" || e="$now"
    days=$(((e - now) / 86400))
    status="$(quarantine_status "$tname" "$quar_log")"
    if [ "$e" -lt "$now" ]; then nexp=$((nexp + 1)); days="${days}일 — **기한 지남**"; else days="${days}일 남음"; fi
    [ "$status" = "통과" ] && status="통과 — 목록에서 뺄 수 있어요"
    rows="${rows}| \`${pkg}/${target}\` \`${tname}\` | ${owner} | ${deadline} (${days}) | ${status} | ${reason//|//} |"$'\n'
  done < <(quarantine_entries)
  if [ "$nq" -gt 0 ]; then
    md="${md}- 격리: **${nq}건**(기한 지남 ${nexp}건) — 아래 표. 지키지 않는 시험이 아니라 이름·소유 이슈·기한이 있는 격리예요."$'\n\n'
    md="${md}### 격리(전량 실행에서 뺀 시험)"$'\n\n'"| 시험 | 소유 이슈 | 기한 | 이번 결과(따로 실행) | 사유 |"$'\n'"|---|---|---|---|---|"$'\n'"${rows}"
  else
    md="${md}- 격리: 없음"$'\n'
  fi
  counts="$(digest_target_counts "$digest")"
  if [ -n "$role_digest" ]; then
    counts="${counts:+${counts}$'\n'}$(digest_target_counts "$role_digest")"
  fi
  if [ -n "$counts" ]; then
    tbl="| 타깃 | 실패 수 | 로컬 재실행 |"$'\n'"|---|---:|---|"$'\n'
    while IFS=$'\t' read -r lbl cnt; do
      [ -n "${lbl:-}" ] || continue
      if [[ "$lbl" == -p\ * ]]; then
        rerun="\`cargo test --locked --manifest-path server-rust/Cargo.toml ${lbl} -- --ignored --test-threads=1\`"
      else
        rerun="—"
      fi
      tbl="${tbl}| \`${lbl}\` | ${cnt} | ${rerun} |"$'\n'
    done <<<"$counts"
  fi
  if [ -n "$ft" ] || [ -n "$digest" ] || [ -n "$role_digest" ]; then
    md="${md}"$'\n'"### 실패한 타깃과 시험"$'\n\n'
    if [ -n "$tbl" ]; then md="${md}${tbl}"$'\n'; fi
    if [ -n "$digest" ] || [ -n "$ft" ]; then md="${md}${digest:-$ft}"$'\n'; fi
    if [ -n "$role_digest" ]; then md="${md}"$'\n'"#### \`prod_role_conformance_pg\` 실패 상세"$'\n\n'"${role_digest}"$'\n'; fi
  fi

  printf '%s\n' "$md"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf '%s\n' "$md" >>"$GITHUB_STEP_SUMMARY"; fi
  if [ -d "$OUT" ]; then
    printf '%s\n' "$md" >"$OUT/nightly-summary.md"
    # 실패한 시험 이름(`<패키지>/<타깃>::<시험>`) 한 줄에 하나 — 트랙 야간 알림(#7245)이 읽는다.
    { failed_names "$digest"; failed_names "$role_digest"; } | awk 'NF' | LC_ALL=C sort -u >"$OUT/nightly-failed.txt"
  fi
  if [ "$nq" -gt 0 ]; then
    echo "::warning title=야간 격리 시험 ${nq}건::이름·소유 이슈·기한이 있는 격리예요. 목록: infra/security-pack/nightly-quarantine.txt (기한 지남 ${nexp}건)"
  fi
  if [ "$nexp" -gt 0 ]; then
    echo "::error title=야간 격리 기한이 지났어요::${nexp}건 — 고치거나, 사유를 바꿔 기한을 다시 정하거나(리뷰 필요) 시험을 지워요"
    rc=1
  fi
  if [ -n "$counts" ]; then
    while IFS=$'\t' read -r lbl cnt; do
      [ -n "${lbl:-}" ] || continue
      emitted=$((emitted + 1))
      if [ "$emitted" -le 10 ]; then
        echo "::error title=야간 실패 타깃::${lbl} (실패 ${cnt}개)"
      fi
    done <<<"$counts"
  fi
  if [ "$rc" -ne 0 ]; then
    echo "::error title=야간 PG 시험 빨강::${verdict} — 요약과 '실패한 타깃과 시험' 참고"
  fi
  return "$rc"
}

# 격리 시험을 따로 돈다 — 결과는 요약에만 쓰고 종료 코드에는 영향이 없다. 전량 실행 뒤에 돌아서 격리 시험이
# 남기는 잔여물이 야간 결과에 닿지 않는다. 한 묶음은 20분을 넘기지 않는다.
with_cap() { local secs="$1"; shift; if command -v timeout >/dev/null 2>&1; then timeout "$secs" "$@"; else "$@"; fi; }
nightly_quarantine_pass() {
  local groups pkg target filters
  : >"$OUT/nightly-quarantine.log"
  groups="$(quarantine_entries | awk '{print $1" "$2}' | sort -u)"
  [ -n "$groups" ] || return 0
  while read -r pkg target; do
    filters="$(quarantine_entries | awk -v p="$pkg" -v t="$target" '$1==p && $2==t {printf "%s ", $3}')"
    echo "##### $pkg/$target $filters" >>"$OUT/nightly-quarantine.log"
    # shellcheck disable=SC2086
    with_cap 1200 cargo test --locked --manifest-path "$MANIFEST" -p "$pkg" --test "$target" -- --ignored --test-threads=1 $filters \
      >>"$OUT/nightly-quarantine.log" 2>&1 || true
  done <<<"$groups"
}

# ── 타깃마다 새 DB (#4707) ────────────────────────────────────────────────────
# 야간 전량은 273개 실행 파일을 한 DB 에서 차례로 돌려서, 앞 타깃이 남긴 것(대기 작업·DDL 찌꺼기·테이블 팽창)이
# 뒤 타깃을 깼다. setup 이 끝난 DB 를 템플릿으로 한 번 복제해 두고, infra/security-pack/nightly-target-db.sh 를 cargo 실행기
# (`CARGO_TARGET_<TRIPLE>_RUNNER`)로 걸어 `#[ignore]` 시험이 있는 실행 파일마다 그 복제본을 새로 준다.
# SECURITY_PACK_TARGET_DB=0 이면 예전처럼 한 DB 에서 전부 돈다(진단·시험 편의).
NIGHTLY_TEMPLATE="nt_template"
NIGHTLY_RUNNER="$SCRIPT_DIR/../infra/security-pack/nightly-target-db.sh"
VERIFIED_CLONE_HELPER="$SCRIPT_DIR/../infra/security-pack/verified-clone.sh"
PSQL_SHIM_DIR="$SCRIPT_DIR/../infra/security-pack/shim"
nightly_admin() { # <SQL> — 접속 DB 와 같은 서버의 postgres DB 로 실행
  local base="${DATABASE_URL%%\?*}" query
  query="${DATABASE_URL#"$base"}"
  "$(psql_bin)" "${base%/*}/postgres${query}" -qAt -v ON_ERROR_STOP=1 -c "$1" >/dev/null
}
nightly_target_db_setup() {
  local triple var curdb
  triple="$(rustc -vV | sed -n 's/^host: //p')"
  [ -n "$triple" ] || die "rustc 호스트 트리플을 알 수 없어요"
  var="CARGO_TARGET_$(printf '%s' "$triple" | tr 'a-z-' 'A-Z_')_RUNNER"
  curdb="${DATABASE_URL##*/}"; curdb="${curdb%%\?*}"
  nightly_admin "DROP DATABASE IF EXISTS \"$NIGHTLY_TEMPLATE\" WITH (FORCE)"
  nightly_admin "CREATE DATABASE \"$NIGHTLY_TEMPLATE\" TEMPLATE \"$curdb\" ALLOW_CONNECTIONS false" \
    || die "템플릿 DB 를 만들 수 없어요('$curdb' 에 다른 연결이 있나요?)"
  export NIGHTLY_DB_TEMPLATE="$NIGHTLY_TEMPLATE" PSQL_BIN
  PSQL_BIN="$(psql_bin)"
  unset NIGHTLY_LOGIN_SETUP NIGHTLY_LOGIN_TEMPLATE_ID
  if [ -d "$OUT" ] && compgen -G "$OUT/login-*.sha256" >/dev/null; then
    # shellcheck source=infra/security-pack/login-template.sh
    source "$SCRIPT_DIR/../infra/security-pack/login-template.sh"
    login_bind_template
  fi
  unset NIGHTLY_VERIFIED_CLONE_TEMPLATE MOMO_TEST_VERIFIED_CLONE
  if [ -x "$VERIFIED_CLONE_HELPER" ] && [ -f "$OUT/verified-clone.stamp" ]; then
    local vc_token
    vc_token="$(PSQL_BIN="$PSQL_BIN" "$VERIFIED_CLONE_HELPER" template "$ROOT" "$DATABASE_URL" "$NIGHTLY_TEMPLATE" "$OUT" || true)"
    if [ -n "$vc_token" ]; then
      export NIGHTLY_VERIFIED_CLONE_TEMPLATE="$vc_token"
    fi
  fi
  [ -x "$NIGHTLY_RUNNER" ] || die "야간 실행기가 없거나 실행 권한이 없어요: $NIGHTLY_RUNNER"
  export "$var=$NIGHTLY_RUNNER"
  echo "[security-pack] 시험 실행 파일마다 새 DB 에서 돌려요(템플릿 $NIGHTLY_TEMPLATE ← $curdb, 실행기 $var)"
}
nightly_target_db_teardown() { nightly_admin "DROP DATABASE IF EXISTS \"$NIGHTLY_TEMPLATE\" WITH (FORCE)" 2>/dev/null || true; }

# ── 대상 병렬 실행 (#5495) ────────────────────────────────────────────────────
# `run` 은 선택 대상을 SECURITY_PACK_JOBS(기본 4)개씩 동시에 돈다. 대상마다 야간과 같은 「템플릿 복제 DB」(위
# nightly_target_db_setup)에서 돌아서, 동시에 도는 대상끼리 행·잠금을 보지 않고 앞 대상의 찌꺼기도 뒤 대상에 안 닿는다.
# 대상 하나의 명령은 직렬 때와 같다(`cargo test -p … --test … -- --ignored --test-threads=1` — 대상 안은 여전히 시험 하나씩).
# `cargo test` 는 시험을 실행하기 전에 빌드 디렉터리 잠금을 풀어서(cargo 1.95 실측: 느린 시험이 도는 중에 다른 `cargo test`
# 가 1초 만에 끝났다) 컴파일은 잠금에서 차례를 기다리고 시험 실행만 겹친다.
# 판정은 xargs 종료 코드가 아니라 **대상마다 남기는 결과 파일**과 선택 목록의 집합 대조로 한다 — 한 대상이라도 결과가 없으면
# (안 돌았든 죽었든) 어느 대상인지 찍고 빨강이다. 통과 개수가 0 이거나 숫자가 아닌 결과, 선택에 없는 결과도 빨강이다.
cmd_run_parallel() {
  local start res want have missing extra rc=0 total=0 targets=0 bad="" name field n f want_n shim_abs retries
  start="$(date +%s)"
  res="$(mktemp -d "$OUT/results.XXXXXX")"
  nightly_target_db_setup
  trap nightly_target_db_teardown EXIT
  # 시험 실행 파일은 시작할 때마다 bootstrap_roles.sql 을 다시 적용하는데(클러스터 전역 역할 DDL), 동시에 시작하면 서로 부딪쳐
  # `tuple concurrently updated` 로 죽는다. 그 오류 하나만 다시 시도하는 psql 대리인을 PATH 앞에 둔다(PSQL_BIN 은 위에서 확정됨).
  [ -x "$PSQL_SHIM_DIR/psql" ] || die "psql 대리인이 없거나 실행 권한이 없어요: $PSQL_SHIM_DIR/psql"
  shim_abs="$(CDPATH= cd -- "$PSQL_SHIM_DIR" && pwd)"
  export PATH="$shim_abs:$PATH"
  want_n="$(shard_entries | wc -l | tr -d ' ')"
  if [ -n "$SHARD_INDEX" ]; then
    echo "[security-pack] 조각 ${SHARD_INDEX}/${SHARD_TOTAL}: 대상 ${want_n}개를 ${JOBS}개씩 동시에 돌려요(결과 파일: $res)"
  else
    echo "[security-pack] 대상 ${want_n}개를 ${JOBS}개씩 동시에 돌려요(결과 파일: $res)"
  fi
  export SECURITY_PACK_OUT="$OUT" SECURITY_PACK_RESULTS="$res"
  shard_entries | awk '{print $2, $3}' \
    | xargs -n 2 -P "$JOBS" bash "$SCRIPT_DIR/security_pack.sh" run-one || rc=$?

  want="$(shard_entries | awk '{print $2 "/" $3}' | LC_ALL=C sort)"
  have="$(find "$res" -name '*.ok' -exec cat {} + 2>/dev/null | awk '{print $1}' | LC_ALL=C sort)"
  missing="$(LC_ALL=C comm -23 <(printf '%s\n' "$want") <(printf '%s\n' "$have") | awk 'NF')"
  extra="$(LC_ALL=C comm -13 <(printf '%s\n' "$want") <(printf '%s\n' "$have") | awk 'NF')"
  while read -r name field; do
    [ -n "$name" ] || continue
    n="${field#passed=}"
    case "$n" in ''|*[!0-9]*|0) bad="$bad $name"; continue ;; esac
    total=$((total + n)); targets=$((targets + 1))
  done < <(find "$res" -name '*.ok' -exec cat {} + 2>/dev/null)

  if [ "$rc" -ne 0 ] || [ -n "$missing" ] || [ -n "$extra" ] || [ -n "$bad" ] || [ "$targets" -ne "$want_n" ]; then
    # 실패한 대상의 꼬리 로그는 여기서 차례로 찍는다(동시에 찍으면 서로 섞인다).
    for f in "$res"/*.err; do
      if [ -s "$f" ]; then echo "──── $(basename "${f%.err}") ────" >&2; cat "$f" >&2; fi
    done
    for name in $missing; do
      echo "[security-pack] 빨강 — 결과가 없는 대상: $name" >&2; echo "::error title=Security pack 대상 빨강::$name"
    done
    for name in $bad; do
      echo "[security-pack] 빨강 — 통과 개수가 0 이거나 숫자가 아닌 대상: $name" >&2; echo "::error title=Security pack 대상 빨강::$name"
    done
    for name in $extra; do echo "[security-pack] 빨강 — 선택에 없는 결과: $name" >&2; done
    die "병렬 실행 빨강: 선택 ${want_n}개 · 통과 결과 ${targets}개 · 결과 없음 $(printf '%s\n' "$missing" | awk 'NF' | wc -l | tr -d ' ')개 · xargs 종료 코드 ${rc}"
  fi
  if [ -n "${SECURITY_PACK_RAN_FILE:-}" ]; then
    printf '%s\n' "$have" > "$SECURITY_PACK_RAN_FILE"
  fi
  # 동시 시작 충돌로 psql 대리인이 다시 시도한 횟수(대상 로그에만 남는다). 0 에서 멀어지면 병렬이 흔들린다는 신호다.
  retries="$(shard_entries | while read -r _d pkg test; do cat "$OUT/$pkg.$test.log" 2>/dev/null; done | grep -c '\[psql-retry\]' || true)"
  if [ -n "$SHARD_INDEX" ]; then
    echo "[security-pack] PASS shard=${SHARD_INDEX}/${SHARD_TOTAL} targets=$targets tests=$total seconds=$(( $(date +%s) - start )) jobs=$JOBS retries=${retries:-0}"
  else
    echo "[security-pack] PASS targets=$targets tests=$total seconds=$(( $(date +%s) - start )) jobs=$JOBS retries=${retries:-0}"
  fi
}

# `run` 의 병렬 실행기가 대상마다 한 번씩 부르는 내부 명령: `run-one <패키지> <타깃>`. 결과는 SECURITY_PACK_RESULTS 아래에 파일로
# 남긴다(`.ok` = 통과, `.err` = 실패 꼬리 로그). 통과·실패 판정은 run_target 이 직렬 때와 똑같이 한다.
cmd_run_one() {
  local pkg="${1:-}" test="${2:-}" res="${SECURITY_PACK_RESULTS:-}" log t0 n
  [ -n "$pkg" ] && [ -n "$test" ] && [ -d "$res" ] || die "run-one 은 run 이 부르는 내부 명령이에요(<패키지> <타깃>, SECURITY_PACK_RESULTS)"
  mkdir -p "$OUT"
  log="$OUT/$pkg.$test.log"; t0="$(date +%s)"
  if n="$(run_target "$pkg" "$test" "$log" 2>"$res/$pkg.$test.err")"; then
    printf '%s/%s passed=%s\n' "$pkg" "$test" "$n" >"$res/$pkg.$test.ok"
    echo "[security-pack] ok $pkg/$test passed=$n seconds=$(( $(date +%s) - t0 )) build=$(log_build_secs "$log") run=$(log_run_secs "$log")"
  else
    echo "[security-pack] 빨강 $pkg/$test (전체 로그: $log)" >&2
    return 1
  fi
}

cmd_nightly() {
  [ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL(슈퍼유저)이 필요해요"
  parse_shard
  unset NIGHTLY_SHARD
  local own_extra=1
  if [ -n "$SHARD_INDEX" ]; then
    [ "${SECURITY_PACK_TARGET_DB:-1}" != 0 ] || die "조각으로 나눈 nightly 는 타깃마다 새 DB 실행기가 있어야 해요(SECURITY_PACK_TARGET_DB=0 과 함께 못 써요)"
    MIN_PASSED=$((MIN_PASSED / (2 * SHARD_TOTAL)))
    [ "$SHARD_INDEX" = 1 ] || own_extra=0
    echo "[security-pack] 조각 ${SHARD_INDEX}/${SHARD_TOTAL}: 실행 파일 이름으로 나눈 제 몫만 돌아요(prod_role · 격리는 조각 1 몫)"
  fi
  cmd_quarantine_lint
  mkdir -p "$OUT"
  build_expression_children
  export_pg_env "$DATABASE_URL"
  local rc=0 skips t quarantined=""
  # momo-blind-pty/tests/loopback.rs 는 PG 시험이 아니라 성능 측정이다(#4696). PR CI 에서 빼며 `#[ignore]` 가
  # 됐고 perf-nightly.yml 이 릴리스 빌드로 돌린다. 여기서는 건너뛰기만 한다(디버그 빌드로 164초를 또 쓰지 않는다).
  skips=" --skip handshake_echo_latency_and_reconnect_over_loopback_tcp"
  if [ "${SECURITY_PACK_TARGET_DB:-1}" != 0 ]; then
    nightly_target_db_setup
    trap nightly_target_db_teardown EXIT
  fi
  # prod_role_conformance_pg 는 cluster-global 역할 비밀번호를 재설정해 이후 타깃을 오염시킨다.
  # 1) 그 타깃의 시험만 건너뛰고 나머지 전량을 돌린 뒤, 2) 마지막 순서로 따로 돌린다.
  for t in every_notifier_job_iteration_runs_as_its_production_role \
           a_hosted_work_run_push_and_run_status_trigger_run_as_the_notifier_role \
           the_run_stall_and_ledger_retention_sweeps_do_real_work_as_their_production_roles; do
    skips="$skips --skip $t"
  done
  # 격리 시험은 전량 실행에서 뺀다(이름이 함수 하나에만 맞는다는 것은 lint 가 보장한다). 아래에서 따로 돌린다.
  # shellcheck disable=SC2046
  for t in $(quarantine_entries | awk '{print $3}'); do
    skips="$skips --skip $t"; quarantined="$quarantined $t"
  done
  [ -z "$quarantined" ] || echo "[security-pack] 격리 시험은 전량 실행에서 빼고 따로 돌려요:$quarantined"
  # shellcheck disable=SC2086
  NIGHTLY_SHARD="${SHARD_INDEX:+$SHARD_INDEX/$SHARD_TOTAL}" \
    cargo test --locked --manifest-path "$MANIFEST" --workspace --no-fail-fast -- --ignored --test-threads=1 $skips \
    >"$OUT/nightly.log" 2>&1 || rc=1
  : >"$OUT/nightly-prod-role.log"; : >"$OUT/nightly-quarantine.log"
  if [ "$own_extra" = 1 ]; then
    cargo test --locked --manifest-path "$MANIFEST" -p momo-notifier --test prod_role_conformance_pg -- --ignored --test-threads=1 \
      >"$OUT/nightly-prod-role.log" 2>&1 || rc=1
    nightly_quarantine_pass
  fi
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    # 원문은 접어서 남긴다(요약이 놓친 것을 사람이 볼 수 있게). 시험은 가짜 자격증명만 쓰고 비밀을 찍지 않는다.
    for t in nightly.log nightly-prod-role.log nightly-quarantine.log; do
      echo "::group::$t 전문"; cat "$OUT/$t"; echo "::endgroup::"
    done
  fi
  cmd_report "$OUT/nightly.log" "$OUT/nightly-prod-role.log" "$OUT/nightly-quarantine.log" || rc=1
  return "$rc"
}

case "${1:-}" in
  lint) cmd_lint ;;
  list) cmd_list ;;
  setup) cmd_setup ;;
  prebuild) cmd_prebuild ;;
  run) cmd_run ;;
  run-one) shift; cmd_run_one "$@" ;; # 내부 명령 — `run` 의 병렬 실행기가 대상마다 부른다
  negative) cmd_negative ;;
  nightly) cmd_nightly ;;
  report) shift; cmd_report "$@" ;;
  *) die "usage: scripts/security_pack.sh {lint|list|setup|prebuild|run|negative|nightly|report}" ;;
esac
