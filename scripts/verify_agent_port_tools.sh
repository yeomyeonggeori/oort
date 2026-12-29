#!/usr/bin/env bash
# #1366 — isolated PostgreSQL 18 Agent Port tool-surface verifier (HAP-E5).
#
# Ownership contract is scripts/verify_hosted_agent_inbox.sh's, unchanged: an
# invocation nonce label, the janitor label, refusal of an external DATABASE_URL,
# trap cleanup, and a tri-state absence proof before PASS. `--verify-cleanup-
# contract` runs that proof against a fake docker so the reclamation logic is
# itself tested without a daemon.
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

OORT_PG_TAG="agent-port-tools"
OORT_PG_EXTRA_DB_URL_VAR="AGENT_PORT_TOOLS_DATABASE_URL"
OORT_PG_PORT="${AGENT_PORT_TOOLS_PG_PORT:-24567}"
OORT_PG_PROJECT="${AGENT_PORT_TOOLS_PROJECT:-w1366-agent-port-tools}"
OORT_PG_OWNERSHIP_LABEL="com.momo.agent-port-tools.invocation"
OORT_PG_CHECK_DOCKER_VERSION=1

oort_pg_owned_init

if [ "${1:-}" = "--verify-cleanup-contract" ]; then
  oort_pg_owned_verify_cleanup_contract "$REPO_ROOT/scripts/tests/fake_agent_port_tools_docker.sh" b
  exit 0
fi

oort_pg_owned_start

export HOSTED_INBOX_MIGRATIONS_DIR="$REPO_ROOT/server/Migrations"
# The production delivery gate is NOT exported here. Every fixture that needs it
# opens the selector through the synthetic `AgentPortConfig` override in the test
# binary, so no environment on this machine can turn hosted delivery on by
# accident before #1367 lands.
(
  cd server-rust
  # Layer 1 — the DB-level producer closures (migration 071) plus HAP-E4's own
  # token audience/actor/connection axes.
  cargo test -p momo-messaging --test momo_messaging_integration hosted_inbox_producer_pg:: \
    -- --ignored --test-threads=1 --nocapture
  # Layer 2 — the real Axum router: catalog intersection per lifecycle state,
  # all eight tools, single write path, lease races, terminal rules, the mixed
  # managed+hosted workspace and the inactive-hosted no-fallback proof.
  # The expression cases spawn the isolated decoder/assembler children
  # (`momo-expressions` bins); `cargo test -p … --test …` does not build them (#4947).
  cargo build -p momo-expressions --bins
  cargo test -p momo-server --test momo_server_integration agent_port_tools_conformance_pg:: \
    -- --ignored --test-threads=1 --nocapture
  # Layer 3 — ADR-0162 증보 3 D10 (#3515): a work request to a hosted agent, the
  # refusals that write nothing, owner_only / Claude conservative mode unchanged.
  cargo test -p momo-server --test momo_server_integration hosted_work_request_conformance_pg:: \
    -- --ignored --test-threads=1 --nocapture
  # Layer 4 — ADR-0162 증보 5 G1~G6 (#3857): the in-place 「이 채널에서 쓰기」
  # card — held run with no job, exactly one job on approval, expiry/reject/
  # cancel write no job, who may decide.
  cargo test -p momo-server --test momo_server_integration hosted_inplace_grant_conformance_pg:: \
    -- --ignored --test-threads=1 --nocapture
)

oort_pg_owned_teardown
echo "[agent-port-tools] PASS PG18 tool catalog/scope-intersection/single-write-path/lease/run/selector contract"
