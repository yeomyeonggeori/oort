#!/usr/bin/env bash
# Read-only baseline counts for agent onboarding and delegated work (#8053).
#
# Runs infra/rust/sql/agent_baseline_counts.sql, which holds every definition. This script only
# finds the connection, the same way scripts/measure_broadcast_payload.sh does: MIGRATE_DATABASE_URL
# (or --env FILE: T2 URL, T1 compose postgres). DATABASE_URL (momo_app, RLS) is never used, because
# every count would be zero. Any role that passes RLS and can SELECT is enough; no write privilege.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
OORT_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
export OORT_ROOT
SQL_FILE="$OORT_ROOT/infra/rust/sql/agent_baseline_counts.sql"

# shellcheck source=lib/oort_doctor.sh
# shellcheck disable=SC1091
. "$OORT_ROOT/scripts/lib/oort_doctor.sh"
# shellcheck source=lib/oort_common.sh
# shellcheck disable=SC1091
. "$OORT_ROOT/scripts/lib/oort_common.sh"

die() {
  printf '[measure-agent-baseline] %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  scripts/measure_agent_baseline.sh [--days N] [--env FILE] [--tier t1|t2]

Prints "key|n|of|pct|p50_s|p90_s|what" rows: counts and seconds only, no text, name, address or id.

  --days N      Window in days, 1..30 (default 28).
  --env FILE    Self-host env file (T2: MIGRATE_DATABASE_URL, T1: compose postgres).
                Without it, MIGRATE_DATABASE_URL must be set.
  --tier t1|t2  Deployment tier when the env file has no platform stamp.
EOF
}

DAYS=28
ENV_FILE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --days) [ "$#" -ge 2 ] || die "--days 뒤에 1부터 30까지의 수가 필요해요."; DAYS="$2"; shift 2 ;;
    --env) [ "$#" -ge 2 ] || die "--env 뒤에 파일 경로가 필요해요."; ENV_FILE="$2"; shift 2 ;;
    --tier) [ "$#" -ge 2 ] || die "--tier 뒤에 t1 또는 t2 가 필요해요."; oort_set_tier_override "$2"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "알 수 없는 인자예요: $1" ;;
  esac
done
[[ "$DAYS" =~ ^([1-9]|[12][0-9]|30)$ ]] || die "--days 는 1부터 30까지예요."
trap oort_release_env EXIT

URL=""
if [ -n "$ENV_FILE" ]; then
  oort_prepare_env "$ENV_FILE"
  if [ "$(oort_tier)" = "t2" ]; then
    URL="$(oort_migrate_database_url)"
  fi
elif [ -n "${MIGRATE_DATABASE_URL:-}" ]; then
  URL="$MIGRATE_DATABASE_URL"
else
  die "MIGRATE_DATABASE_URL 이나 --env FILE 이 필요해요. DATABASE_URL(momo_app, RLS)로는 세지 않아요."
fi

ARGS=(-X -q -A -F '|' -P footer=off -v ON_ERROR_STOP=1 -v "days=$DAYS" -f -)
RC=0
ERR="$(mktemp "${TMPDIR:-/tmp}/oort-agent-baseline.XXXXXX")"
if [ -n "$URL" ]; then
  PSQL_BIN="$(momo_pg_client_bin psql)" || die "psql 이 필요해요."
  PGOPTIONS="${PGOPTIONS:+$PGOPTIONS }-c default_transaction_read_only=on" \
    "$PSQL_BIN" "$URL" "${ARGS[@]}" <"$SQL_FILE" 2>"$ERR" || RC=$?
else
  PG_USER="$(oort_doctor_get POSTGRES_USER)"
  PG_DB="$(oort_doctor_get POSTGRES_DB)"
  docker compose -p "$(oort_project_name)" exec -T -e PGOPTIONS="-c default_transaction_read_only=on" \
    postgres psql -U "${PG_USER:-momo}" -d "${PG_DB:-momo}" "${ARGS[@]}" <"$SQL_FILE" 2>"$ERR" || RC=$?
fi
if [ -s "$ERR" ]; then
  momo_pg_mask_url_text "$(cat "$ERR")" >&2
  printf '\n' >&2
fi
rm -f "$ERR"
exit "$RC"
