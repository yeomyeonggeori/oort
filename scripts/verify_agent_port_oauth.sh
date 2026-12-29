#!/usr/bin/env bash
# #1368 — isolated PostgreSQL 18 MCP OAuth 2.1 authorization-server verifier
# (HAP-E7 / ADR-0162 증보 1).
#
# Ownership contract is scripts/verify_agent_port_tools.sh's and
# scripts/verify_hosted_disconnect.sh's, unchanged and deliberately not
# re-invented: an invocation nonce label, the janitor label, refusal of an
# external DATABASE_URL, trap cleanup, and a tri-state absence proof before PASS.
# `--verify-cleanup-contract` runs that proof against the same fake docker the
# E5/E6 verifiers use (scripts/tests/fake_agent_port_tools_docker.sh — it is
# parameterized by env and is deliberately not copied per verifier), so the
# reclamation logic is itself tested without a daemon.
#
# What the fixtures prove, and why each one needs a real database:
#   * the whole surface is 404 while the flag is off, and — the spine of #1368 —
#     the static-bearer Agent Port path is BYTE-IDENTICAL with the flag on and
#     off, challenge headers included, against two live servers;
#   * a static credential cannot be presented as an OAuth one or the reverse,
#     and migration 074's trigger refuses either class on the wrong connection;
#   * metadata names the operator's issuer and resource under Host/Forwarded
#     spoofing, and advertises no DCR, no client secret, no `plain`, and URL
#     client ids only when the operator registered one (whose document is never read);
#   * an unregistered client or redirect is refused without redirecting anywhere,
#     and `GET /v1/oauth/authorize` writes zero rows;
#   * exactly one terminal consent decision survives duplicate approve/deny, the
#     dedicated agent stays paused until the exchange, and an out-of-ceiling
#     scope is refused with a bounded, secret-free denial audit before any code;
#   * the exchange attack matrix — wrong verifier, plain-as-verifier, wrong or
#     unregistered redirect, wrong or absent resource, unknown client, foreign
#     workspace code, unknown grant — all fail closed with code-only bodies, and
#     the honest exchange still works afterwards;
#   * a replayed code and a reused refresh credential each retire the whole
#     family and leave one audit row;
#   * an OAuth access credential is a principal ONLY at `/v1/mcp/agent-port`:
#     message POST, three gateway verbs and the realtime-token REST all refuse
#     it with zero mutations;
#   * FORCE RLS hides one workspace's authorization requests from another.
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=scripts/lib/isolated_pg_runner.sh
. "$REPO_ROOT/scripts/lib/isolated_pg_runner.sh"

OORT_PG_TAG="agent-port-oauth"
OORT_PG_EXTRA_DB_URL_VAR="AGENT_PORT_OAUTH_DATABASE_URL"
OORT_PG_PORT="${AGENT_PORT_OAUTH_PG_PORT:-24569}"
OORT_PG_PROJECT="${AGENT_PORT_OAUTH_PROJECT:-w1368-agent-port-oauth}"
OORT_PG_OWNERSHIP_LABEL="com.momo.agent-port-oauth.invocation"
OORT_PG_CHECK_DOCKER_VERSION=1

oort_pg_owned_init

if [ "${1:-}" = "--verify-cleanup-contract" ]; then
  oort_pg_owned_verify_cleanup_contract "$REPO_ROOT/scripts/tests/fake_agent_port_tools_docker.sh" c
  exit 0
fi

oort_pg_owned_start

# The authorization server is opened by the synthetic `AgentPortOauthConfig`
# override inside the test binary, never by this environment. Unsetting the four
# variables here is the proof that nothing in this verifier depends on a
# machine-wide switch — and that the shipped default stays closed.
unset MOMO_AGENT_PORT_OAUTH_ENABLED
unset MOMO_AGENT_PORT_OAUTH_ISSUER
unset MOMO_AGENT_PORT_OAUTH_CONSENT_URL
unset MOMO_AGENT_PORT_OAUTH_CLIENTS
unset MOMO_HOSTED_DELIVERY_ENABLED
(
  cd server-rust
  cargo test -p momo-server --test momo_server_integration agent_port_oauth_conformance_pg:: \
    -- --ignored --test-threads=1 --nocapture
)

oort_pg_owned_teardown
echo "[agent-port-oauth] PASS PG18 metadata/consent/exchange/rotation/no-downgrade contract"
