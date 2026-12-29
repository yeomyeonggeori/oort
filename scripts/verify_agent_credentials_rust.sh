#!/usr/bin/env bash
# #1358 — isolated Rust/PostgreSQL agent credential lifecycle verifier.
#
# This gate never invokes the retired Swift server. It gives the ignored Rust
# conformance test a fresh pinned PostgreSQL 18 database, production-like
# momo_app NOBYPASSRLS role, and nothing else.
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

# This verifier is intentionally Docker-only. Accepting an arbitrary database
# URL makes a destructive migration/test suite impossible to distinguish from
# a production database, even with an acknowledgement flag. Keep the trust
# boundary small: every run creates one empty, high-entropy-named PG18 instance.
OORT_PG_TAG="agent-credentials-rust"
OORT_PG_EXTRA_DB_URL_VAR="AGENT_CREDENTIALS_RUST_DATABASE_URL"
OORT_PG_PORT="${AGENT_CREDENTIALS_RUST_PG_PORT:-24538}"
OORT_PG_PROJECT="${AGENT_CREDENTIALS_RUST_PROJECT:-w1358-agent-credentials-verify}"
OORT_PG_OWNERSHIP_LABEL="com.momo.agent-credentials.invocation"
OORT_PG_FORBID_KEEP_STACK_VAR="AGENT_CREDENTIALS_RUST_KEEP_STACK"
OORT_PG_PSQL_MISSING_MSG="psql not found; install PostgreSQL 18/libpq."

oort_pg_owned_init
oort_pg_owned_start

(
  cd server-rust
  cargo test -p momo-server --test momo_server_integration agent_credential_conformance_pg:: \
    -- --ignored --test-threads=1 --nocapture
)

# A green suite is not PASS until normal-path teardown proves immutable-id,
# exact-name, and nonce-label absence. EXIT cleanup remains only a backup.
oort_pg_owned_teardown
echo "[agent-credentials-rust] PASS issue/list/rotate/revoke + RLS/auth/audit contract"
