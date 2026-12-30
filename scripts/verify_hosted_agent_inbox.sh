#!/usr/bin/env bash
# #1365 — isolated PostgreSQL 18 durable hosted-agent inbox verifier.
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

OORT_PG_TAG="hosted-inbox"
OORT_PG_EXTRA_DB_URL_VAR="HOSTED_INBOX_DATABASE_URL"
OORT_PG_PORT="${HOSTED_INBOX_PG_PORT:-24565}"
OORT_PG_PROJECT="${HOSTED_INBOX_PROJECT:-w1365-hosted-inbox}"
OORT_PG_OWNERSHIP_LABEL="com.momo.hosted-inbox.invocation"
OORT_PG_CHECK_DOCKER_VERSION=1

oort_pg_owned_init

if [ "${1:-}" = "--verify-cleanup-contract" ]; then
  oort_pg_owned_verify_cleanup_contract "$REPO_ROOT/scripts/tests/fake_hosted_inbox_docker.sh" a
  exit 0
fi

oort_pg_owned_start

export HOSTED_INBOX_MIGRATIONS_DIR="$REPO_ROOT/server/Migrations"
(
  cd server-rust
  cargo test -p momo-messaging --test momo_messaging_integration hosted_inbox_pg:: \
    -- --ignored --test-threads=1 --nocapture
)

oort_pg_owned_teardown
echo "[hosted-inbox] PASS PG18 counter/cursor/RLS/visibility/reconnect contract"
