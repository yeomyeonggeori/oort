#!/usr/bin/env bash
# =============================================================================
# 야간 시험 실행기 (#4707) — cargo 가 시험 실행 파일마다 `이 스크립트 <실행 파일> <인자…>` 로 부른다
# (`CARGO_TARGET_<TRIPLE>_RUNNER`, scripts/security_pack.sh nightly 가 건다). infra/security-pack/ 아래라
# 이 파일만 고쳐도 PR CI 의 Rust 레인(Security pack 잡)이 켜져 scripts/tests/test_security_pack.sh 가 돈다.
#
# 왜: 야간 전량 실행은 273개 실행 파일을 **한 DB** 에서 차례로 돌렸다. 앞 타깃이 남긴 것(대기 작업 큐·DDL 찌꺼기·
#   테이블 팽창)이 뒤 타깃을 깨서, 시험 하나의 잘못이 다른 패키지의 빨강으로 나타났다(probe_3162 →
#   tenant_catalog_pg 5개, 남은 에이전트 작업 → remote_host_r0 3개, token 팽창 → member_sweep_lock_order_pg).
#
# 무엇: 실행 파일에 `#[ignore]` 시험이 있으면 **그 실행 파일만의 새 DB**(마이그레이션·역할 준비가 끝난 템플릿의
#   복제)를 DATABASE_URL·PGDATABASE 로 주고, 끝나면(실패·중단 포함) 지운다. `#[ignore]` 시험이 없는 실행 파일은
#   그대로 실행한다. 출력·종료 코드는 건드리지 않는다(cargo 의 보고·요약 파서가 그대로 읽는다).
#
# 조각(#7245): NIGHTLY_SHARD=<번호>/<전체> 이면 실행 파일 이름(끝의 `-<해시>` 를 뗀 것)의 cksum 으로 조각을 하나 정해,
#   제 조각이 아닌 실행 파일은 돌리지 않고 0 으로 끝난다. 같은 이름은 늘 같은 조각이라 조각 1..전체를 모두 돌면 모든
#   실행 파일이 정확히 한 번 돈다(빠짐·겹침 없음). 비어 있으면 예전처럼 전부 돈다.
#
# 환경: NIGHTLY_DB_TEMPLATE(템플릿 DB 이름, 필수) · DATABASE_URL(슈퍼유저 URL) · PSQL_BIN(선택) · NIGHTLY_SHARD(선택).
#   PGUSER·PGPASSWORD·PGHOST·PGPORT 는 호출자가 이미 export 했다(security_pack.sh export_pg_env).
# =============================================================================
set -uo pipefail
unset MOMO_TEST_VERIFIED_CLONE

err() { echo "[nightly-target-db] $*" >&2; }

[ "$#" -ge 1 ] || { err "usage: nightly-target-db.sh <시험 실행 파일> [인자…]"; exit 2; }
exe="$1"; shift
[ -n "${NIGHTLY_DB_TEMPLATE:-}" ] || { err "NIGHTLY_DB_TEMPLATE 이 필요해요"; exit 2; }
[ -n "${DATABASE_URL:-}" ] || { err "DATABASE_URL 이 필요해요"; exit 2; }
psql_cmd="${PSQL_BIN:-psql}"

if [ -n "${NIGHTLY_SHARD:-}" ]; then
  grep -Eq '^[1-9][0-9]*/[1-9][0-9]*$' <<<"$NIGHTLY_SHARD" || { err "NIGHTLY_SHARD 는 '<번호>/<전체>' 꼴이어야 해요: $NIGHTLY_SHARD"; exit 2; }
  shard_idx="${NIGHTLY_SHARD%/*}"; shard_total="${NIGHTLY_SHARD#*/}"
  [ "$shard_idx" -le "$shard_total" ] || { err "NIGHTLY_SHARD 번호가 전체보다 커요: $NIGHTLY_SHARD"; exit 2; }
  exe_name="${exe##*/}"; exe_name="${exe_name%-*}"
  exe_sum="$(printf '%s' "$exe_name" | cksum | awk '{print $1}')"
  if [ $((exe_sum % shard_total + 1)) -ne "$shard_idx" ]; then
    exit 0
  fi
fi

# `#[ignore]` 시험이 하나도 없으면 DB 가 필요 없다(단위 시험·DB 없는 통합 시험). **목록 출력만** 보고 판단한다 —
# 일부 실행 파일은 `--list` 에도 0 이 아닌 코드로 끝난다(tenant_catalog_pg 는 시험 38개를 찍고 101). 종료 코드를
# 따지면(pipefail) 그런 실행 파일이 "시험 없음"으로 오판돼 새 DB 없이 공용 DB 에서 돈다.
listing="$("$exe" --list --ignored 2>/dev/null || true)"
if ! grep -Eq ': test$' <<<"$listing"; then
  exec "$exe" "$@"
fi

# DATABASE_URL = postgres://사용자:비밀번호@호스트:포트/DB[?옵션] → 같은 접속에서 DB 이름만 바꾼 URL.
base="${DATABASE_URL%%\?*}"
query="${DATABASE_URL#"$base"}"
root="${base%/*}"
url_for() { printf '%s/%s%s' "$root" "$1" "$query"; }
admin() { "$psql_cmd" "$(url_for postgres)" -XqAtw -v ON_ERROR_STOP=1 -c "$1" >/dev/null; }

exe_name="${exe##*/}"
login=0
if [ "${exe_name%-*}" = login_by_workspace_name_pg ]; then
  login=1
  [ "$NIGHTLY_DB_TEMPLATE" = nt_template ] || { err "로그인 시험 전용 틀이 아니에요"; exit 99; }
  # shellcheck source=infra/security-pack/login-template.sh
  source "$(dirname "$0")/login-template.sh" || exit 99
  PSQL_BIN="$psql_cmd"
  if [ "${NIGHTLY_LOGIN_TEMPLATE_ID+x}${NIGHTLY_LOGIN_SETUP+x}" ]; then
    repo="$(dirname "$0")/../.."
    login_verify_template "$repo" || { err "로그인 시험의 틀이나 준비 기록이 달라요"; exit 99; }
  fi
fi

created=0
# shellcheck disable=SC2329 # EXIT trap
cleanup() {
  local status=$? current
  [ "$created" = 1 ] || return 0
  if [ "$login" = 1 ]; then
    current="$(login_setup_key true)" || exit 99
    [[ "$current" =~ ^[0-9]+_[0-9]+$ && "$current" = "${owner_key:-}" ]] || exit 99
    if [ "$status" != 0 ] && [ "${NIGHTLY_LOGIN_TARGET:-}" = "$name" ]; then
      login_reap_children "$(url_for postgres)" "$name" || exit 99
    fi
    admin "DROP DATABASE \"$name\"" || exit 99
    return 0
  fi
  admin "DROP DATABASE IF EXISTS \"$name\" WITH (FORCE)" 2>/dev/null || err "새 DB 를 못 지웠어요: $name"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

for attempt in 1 2 3; do
  name="nt_$(date +%s)_$$"
  if [ "$login" = 1 ]; then name="${name}_${attempt}"; fi
  if admin "CREATE DATABASE \"$name\" TEMPLATE \"$NIGHTLY_DB_TEMPLATE\""; then
    created=1
    break
  fi
  [ "$attempt" -lt 3 ] || { err "템플릿 복제에 실패했어요: $NIGHTLY_DB_TEMPLATE → $name"; exit 99; }
  sleep 1
done

DATABASE_URL="$(url_for "$name")"
export DATABASE_URL PGDATABASE="$name"
if [ "$login" = 1 ]; then
  owner_key="$(login_setup_key true)" || exit 99
  [[ "$owner_key" =~ ^[0-9]+_[0-9]+$ ]] || exit 99
  if [ "${NIGHTLY_LOGIN_TEMPLATE_ID+x}" ]; then
    # Check the untouched sibling before the binary can migrate or seed it.
    actual="$(login_template_id "$(url_for postgres)")" || exit 99
    [ "$actual" = "$NIGHTLY_LOGIN_TEMPLATE_ID" ] || exit 99
    login_check_clean "$repo" || { err "로그인 시험의 틀이 깨끗하지 않아요"; exit 99; }
    export NIGHTLY_LOGIN_TARGET="$name"
  else
    unset NIGHTLY_DB_TEMPLATE NIGHTLY_LOGIN_TARGET
  fi
elif [ -n "${NIGHTLY_VERIFIED_CLONE_TEMPLATE:-}" ]; then
  # 로그인 시험 실행 파일은 제 DB 를 따로 준비하고 공용 확인 경로(MOMO_TEST_VERIFIED_CLONE 을 읽는 쪽)를 쓰지 않아서
  # 복제 증명을 넘기지 않는다. 그 밖의 실행 파일만 증명을 받는다.
  vc_helper="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)/verified-clone.sh"
  [ -x "$vc_helper" ] || { err "verified-clone 도우미가 없거나 실행 권한이 없어요: $vc_helper"; exit 98; }
  vc_attest="$(PSQL_BIN="$psql_cmd" "$vc_helper" attest "$(url_for postgres)" "$name" "$NIGHTLY_DB_TEMPLATE" "$NIGHTLY_VERIFIED_CLONE_TEMPLATE")" \
    || { err "복제 DB 검증 토큰을 만들 수 없어요: $name"; exit 98; }
  export MOMO_TEST_VERIFIED_CLONE="$vc_attest"
fi
"$exe" "$@"
exit $?
