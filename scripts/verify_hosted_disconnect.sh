#!/usr/bin/env bash
# #1367 — isolated PostgreSQL 18 hosted-agent disconnect verifier (HAP-E6).
#
# Ownership contract is scripts/verify_agent_port_tools.sh's, unchanged: an
# invocation nonce label, the janitor label, refusal of an external DATABASE_URL,
# trap cleanup, and a tri-state absence proof before PASS. `--verify-cleanup-
# contract` runs that proof against the same fake docker the E5 verifier uses
# (scripts/tests/fake_agent_port_tools_docker.sh — it is parameterized by env and
# is deliberately not copied per verifier), so the reclamation logic is itself
# tested without a daemon.
#
# What the fixtures prove, and why each one needs a real database:
#   * the disconnect START is one transaction — revoke, `cleanup_pending`, pause,
#     open-job suppression, lease release, manifest seed, one audit row — and a
#     forced failure inside it rolls every effect back;
#   * every old capability closes at once: all eight Agent Port tools, the
#     gateway lease verbs with a handle claimed a moment earlier, the inbox
#     cursor, and the foundation request itself;
#   * the #1344 negatives: a connector uninstall never resolves the local plugin
#     files, and an inactive routine is an observation rather than a removal;
#   * a bot resolves through BOTH legal dispositions, and no message row is
#     created or deleted by either;
#   * the terminal transition is refused while anything required is unresolved,
#     then happens exactly once and replays idempotently — and migration 072's
#     trigger refuses a false terminal written around the transition entirely;
#   * a reconnect is a new namespace: the old bearer, the old sealed lease handle
#     and the old cursor all keep failing;
#   * a disconnect racing a claim leaves one serial outcome, zero claimable jobs
#     and zero surviving leases;
#   * an out-of-band credential revoke is reconciled fail-closed by the first
#     domain guard, connection-scoped so a sibling connection is untouched;
#   * the whole surface is non-enumerable off its own workspace and principal.
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

OORT_PG_TAG="hosted-disconnect"
OORT_PG_EXTRA_DB_URL_VAR="HOSTED_DISCONNECT_DATABASE_URL"
OORT_PG_PORT="${HOSTED_DISCONNECT_PG_PORT:-24568}"
OORT_PG_PROJECT="${HOSTED_DISCONNECT_PROJECT:-w1367-hosted-disconnect}"
OORT_PG_OWNERSHIP_LABEL="com.momo.hosted-disconnect.invocation"
OORT_PG_CHECK_DOCKER_VERSION=1

oort_pg_owned_init

if [ "${1:-}" = "--verify-cleanup-contract" ]; then
  oort_pg_owned_verify_cleanup_contract "$REPO_ROOT/scripts/tests/fake_agent_port_tools_docker.sh" c
  exit 0
fi

oort_pg_owned_start

export HOSTED_INBOX_MIGRATIONS_DIR="$REPO_ROOT/server/Migrations"
# HAP-E6 removed the `#[cfg(debug_assertions)]` around the delivery gate, so the
# variable is now readable in every build. It is still NOT exported here: the
# fixtures open the selector through the synthetic `AgentPortConfig` override in
# the test binary, so this verifier proves nothing that depends on a machine-wide
# environment — and the default stays closed.
unset MOMO_HOSTED_DELIVERY_ENABLED
(
  cd server-rust
  # `oort_expression_register` spawns the isolated decoder child (`momo-expressions` bin);
  # `cargo test -p … --test …` does not build bins of other workspace packages (#4947 · #6373).
  cargo build -p momo-expressions --bins
  cargo test -p momo-server --test momo_server_integration hosted_disconnect_conformance_pg:: \
    -- --ignored --test-threads=1 --nocapture
)

oort_pg_owned_teardown
echo "[hosted-disconnect] PASS PG18 atomic-start/manifest/terminal/reconnect/race/reconcile contract"
