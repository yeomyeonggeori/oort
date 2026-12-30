#!/usr/bin/env bash
# HD-1 / ADR-0122: exercise huddles through the real Rust/Axum router.
#
# The verifier owns only a pinned PostgreSQL 18 container. The ignored Rust
# integration test starts the API on an ephemeral host port, migrates/fixtures
# the database, and proves fail-closed configuration, lifecycle, LiveKit grant,
# transactional outbox/audit, re-entry, single-active, and FORCE-RLS behavior.
# Docker/PG execution belongs to momo-main; implementation workers run bash -n.
#
# LS-1 (#2165): boots the same pgvector/PG18 digest as infra/rust/docker-compose.rust.yml
# via `docker run` (the Rust compose file interpolates every ${VAR:?} before a
# postgres-only `up`, so it cannot isolate PG without a full smoke env).
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

oort_pg_require_cmds huddle docker cargo
# The conformance test resolves psql PATH-or-Homebrew-libpq (`resolve_psql`),
# and Homebrew keeps libpq off PATH, so a bare `need psql` refused a machine
# that can run this (#4386). Same check, same fallback locations.
oort_pg_resolve_psql huddle check_dirs \
  "psql not found on PATH or in the Homebrew libpq locations the test falls back to"

PROJECT="${HUDDLE_GATE_PROJECT:-hd1-huddle-pg}"
CONTAINER="${PROJECT}-postgres"
PG_PORT="${HUDDLE_GATE_POSTGRES_PORT:-19861}"
POSTGRES_DB="${HUDDLE_GATE_POSTGRES_DB:-momo}"
POSTGRES_USER="${HUDDLE_GATE_POSTGRES_USER:-momo}"
POSTGRES_PASSWORD="${HUDDLE_GATE_POSTGRES_PASSWORD:-huddle-pg-owner}"

OORT_PG_FIXED_TAG="huddle"
OORT_PG_FIXED_CONTAINER="$CONTAINER"
OORT_PG_FIXED_PORT="$PG_PORT"
OORT_PG_FIXED_DB="$POSTGRES_DB"
OORT_PG_FIXED_USER="$POSTGRES_USER"
OORT_PG_FIXED_PASSWORD="$POSTGRES_PASSWORD"
OORT_PG_FIXED_KEEP="${HUDDLE_GATE_KEEP:-0}"
OORT_PG_FIXED_WAIT_MODE="deadline"
OORT_PG_FIXED_BOOT_TIMEOUT="${HUDDLE_GATE_BOOT_TIMEOUT:-180}"

oort_pg_fixed_install_traps

echo "[huddle] booting isolated PostgreSQL 18 container '$CONTAINER'"
oort_pg_fixed_start

DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@127.0.0.1:$PG_PORT/$POSTGRES_DB" \
MOMO_APP_PASSWORD=momo_app_dev_pw \
  cargo test --manifest-path server-rust/Cargo.toml \
    -p momo-server --test momo_server_integration huddle_conformance_pg:: -- --ignored --nocapture

echo "HD-1 Rust huddle fail-closed + grant + lifecycle + outbox/audit + RLS PASS"
