#!/usr/bin/env bash
# #3377: run every momo-notifier job iteration as its PRODUCTION database role.
#
# The other notifier *_pg suites provision roles with the development file
# (bootstrap_roles.sql: DELETE on every table for momo_notifier), which is how the
# share retention sweep passed its tests and then died in production with
# `permission denied for table work_session_share` (v0.1.16 incident). The suite
# run here, prod_role_conformance_pg, builds a fresh database the way Railway's api
# pre-deploy does (bootstrap_runtime_roles.sql, migrate, bootstrap_runtime_roles.sql)
# and fails on any permission error — including a real hosted work run through the
# push drain and the migration-120 agent_run status trigger (#3553, v0.1.18). The two-pool sweeps' behaviour suites run too.
#
# Boots its own PostgreSQL 18 container and removes it (and its volume) on exit.
# Override NOTIFIER_ROLES_GATE_IMAGE to use a locally available pgvector/PG18 image.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

oort_pg_require_cmds notifier-roles docker cargo
oort_pg_resolve_psql notifier-roles path_only "missing psql"

CONTAINER="${NOTIFIER_ROLES_GATE_CONTAINER:-notifier-roles-pg}"
PG_PORT="${NOTIFIER_ROLES_GATE_POSTGRES_PORT:-19871}"
POSTGRES_DB=momo
POSTGRES_USER=momo
POSTGRES_PASSWORD="${NOTIFIER_ROLES_GATE_POSTGRES_PASSWORD:-notifier-roles-owner}"

OORT_PG_FIXED_TAG="notifier-roles"
OORT_PG_FIXED_IMAGE="${NOTIFIER_ROLES_GATE_IMAGE:-$OORT_PG_DEFAULT_IMAGE}"
OORT_PG_FIXED_CONTAINER="$CONTAINER"
OORT_PG_FIXED_PORT="$PG_PORT"
OORT_PG_FIXED_DB="$POSTGRES_DB"
OORT_PG_FIXED_USER="$POSTGRES_USER"
OORT_PG_FIXED_PASSWORD="$POSTGRES_PASSWORD"
OORT_PG_FIXED_KEEP=0
OORT_PG_FIXED_WAIT_MODE="deadline"
OORT_PG_FIXED_BOOT_TIMEOUT="${NOTIFIER_ROLES_GATE_BOOT_TIMEOUT:-180}"

oort_pg_fixed_install_traps

echo "[notifier-roles] booting isolated PostgreSQL 18 container '$CONTAINER'"
oort_pg_fixed_start

# #3553: the static statement-vs-grant scan first (cheap, no DB) — it names the
# missing table/column before the DB suite has to.
bash scripts/tests/test_notifier_role_grants.sh >/dev/null

export DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@127.0.0.1:$PG_PORT/$POSTGRES_DB"
for module in share_retention_conformance_pg avatar_reclaim_conformance_pg attachment_reclaim_conformance_pg; do
  cargo test --manifest-path server-rust/Cargo.toml -p momo-notifier \
    --test momo_notifier_integration "${module}::" -- --ignored --test-threads=1 --nocapture
done
cargo test --manifest-path server-rust/Cargo.toml -p momo-notifier \
  --test prod_role_conformance_pg \
  -- --ignored --test-threads=1 --nocapture

echo "[notifier-roles] PASS: every notifier job iteration ran as its production role"
