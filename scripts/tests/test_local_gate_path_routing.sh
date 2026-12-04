#!/usr/bin/env bash
# #6289 — isolated regression for docs PR-tier / docs-full path routing,
# fail-closed base resolution, merged syntax checks, and evidence formatting.
# No network, Docker, or DB.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
LOCAL_GATE="$REPO_ROOT/scripts/local_gate.sh"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/momo-gate-path-routing.XXXXXX")"
cleanup() { rm -rf "$SANDBOX"; }
trap cleanup EXIT INT TERM

CASES=0
fail() { echo "[gate-path-routing-test] FAIL: $*" >&2; exit 1; }
pass() { CASES=$((CASES + 1)); echo "[gate-path-routing-test] PASS: $*"; }

# Strip caller gate env overrides so fixtures measure the script's real logic.
unset LOCAL_GATE_BASE_REF MOMO_GATE_SKEW_REF MOMO_GATE_SKIP_SKEW LOCAL_GATE_OUT_DIR

# Create a minimal git repo with a base commit on main + origin/main,
# and a copy of scripts/local_gate.sh so we exercise the real runner.
init_fixture_repo() {
  local dir="$SANDBOX/$1"
  rm -rf "$dir"
  mkdir -p "$dir/scripts" "$dir/docs/architecture"
  cp "$LOCAL_GATE" "$dir/scripts/local_gate.sh"
  chmod +x "$dir/scripts/local_gate.sh"
  printf '# overview\n' >"$dir/docs/architecture/overview.md"
  git -C "$dir" init -q
  git -C "$dir" config user.name "Gate Routing Test"
  git -C "$dir" config user.email "gate-routing@oort.invalid"
  git -C "$dir" add -A
  git -C "$dir" commit -qm "base"
  git -C "$dir" branch -M main
  git -C "$dir" update-ref refs/remotes/origin/main HEAD
  printf '%s\n' "$dir"
}

run_list() {
  local repo="$1"
  shift
  (cd "$repo" && scripts/local_gate.sh "$@" --list)
}

extract_planned_labels() {
  awk '
    /^planned commands:$/ { in_sec = 1; next }
    /^skipped commands:$/ { in_sec = 0; next }
    in_sec && /^  [0-9]+\. / {
      line = $0
      sub(/^  [0-9]+\. /, "", line)
      print line
    }
  '
}

extract_skipped_labels() {
  awk '
    /^skipped commands:$/ { in_sec = 1; next }
    in_sec && /^  - / {
      line = $0
      sub(/^  - /, "", line)
      print line
    }
  '
}

assert_has_line() {
  local haystack="$1" needle="$2" ctx="$3"
  printf '%s\n' "$haystack" | awk -v want="${needle}: " 'index($0, want) == 1 { ok = 1; exit } END { exit !ok }' \
    || fail "$ctx: expected step '$needle' was NOT planned"
}

assert_lacks_line() {
  local haystack="$1" needle="$2" ctx="$3"
  if printf '%s\n' "$haystack" | awk -v want="${needle}: " 'index($0, want) == 1 { ok = 1; exit } END { exit !ok }'; then
    fail "$ctx: unexpected step '$needle' WAS planned"
  fi
}

# =============================================================================
# Case 0: docs-full plan completeness, merged syntax union, staging-smoke gone
# =============================================================================
BASE_REPO="$(init_fixture_repo full-check)"
FULL_OUT="$(run_list "$BASE_REPO" --profile docs-full)"
FULL_COUNT="$(printf '%s\n' "$FULL_OUT" | awk -F': ' '/^planned_count:/ { print $2 }')"
FULL_SKIP="$(printf '%s\n' "$FULL_OUT" | awk -F': ' '/^skipped_count:/ { print $2 }')"

printf '%s\n' "$FULL_OUT" | grep -Fxq 'tier: full' \
  || fail "docs-full --list did not report tier: full"
[ "$FULL_SKIP" = "0" ] || fail "docs-full skipped $FULL_SKIP step(s); full tier must skip 0"
[ "$FULL_COUNT" -ge 75 ] || fail "docs-full planned_count too small ($FULL_COUNT)"

# Merged bash -n / py_compile steps must carry the union of former separate steps.
for union_sh in \
  scripts/publish_next_build.sh \
  scripts/check_ghcr_notice_bundle.sh \
  scripts/tests/test_image_day2_tools.sh \
  scripts/verify_pgbackrest_pitr.sh \
  scripts/verify_policy_integrity_from_base.sh \
  scripts/verify_agent_port.sh \
  scripts/verify_hosted_agent_inbox.sh \
  scripts/verify_agent_port_tools.sh \
  scripts/verify_hosted_disconnect.sh \
  scripts/verify_agent_port_oauth.sh \
  scripts/verify_display_attach.sh \
  scripts/verify_t3_migration_repair.sh \
  scripts/verify_agent_credentials_rust.sh \
  scripts/tests/test_local_gate_path_routing.sh
do
  printf '%s\n' "$FULL_OUT" | grep -E '^  [0-9]+\. shell syntax:' | grep -Fq "$union_sh" \
    || fail "merged shell syntax step is missing $union_sh"
done
for union_py in \
  scripts/generate_ghcr_notice_bundle.py \
  scripts/mock_provider.py \
  adapters/hermes/momo_adapter.py \
  adapters/prime/adapter.py
do
  printf '%s\n' "$FULL_OUT" | grep -E '^  [0-9]+\. python syntax:' | grep -Fq "$union_py" \
    || fail "merged python syntax step is missing $union_py"
done

# Removed empty profile staging-smoke must be rejected with exit 2.
set +e
(cd "$BASE_REPO" && scripts/local_gate.sh --profile staging-smoke --list >/dev/null 2>&1)
STAGING_RC=$?
set -e
[ "$STAGING_RC" -eq 2 ] || fail "removed profile staging-smoke did not exit 2 (got $STAGING_RC)"
pass "docs-full runs all $FULL_COUNT steps (0 skipped), merged syntax keeps union, staging-smoke removed"

# =============================================================================
# Case 1: Docs-only PR (general markdown file) -> always-on core 7 steps only
# Also proves every docs-full step is explicitly classified in docs_pr_step_rule
# (no accidental fail-closed leaks on a docs-only diff).
# =============================================================================
REPO_DOCS="$(init_fixture_repo docs-only)"
git -C "$REPO_DOCS" checkout -qb feat/docs-only
printf 'more docs\n' >>"$REPO_DOCS/docs/architecture/overview.md"
git -C "$REPO_DOCS" commit -qam "docs change"

DOCS_OUT="$(run_list "$REPO_DOCS" --profile docs)"
DOCS_PLANNED="$(printf '%s\n' "$DOCS_OUT" | extract_planned_labels)"
DOCS_SKIPPED="$(printf '%s\n' "$DOCS_OUT" | extract_skipped_labels)"
DOCS_PCOUNT="$(printf '%s\n' "$DOCS_OUT" | awk -F': ' '/^planned_count:/ { print $2 }')"
DOCS_SCOUNT="$(printf '%s\n' "$DOCS_OUT" | awk -F': ' '/^skipped_count:/ { print $2 }')"

printf '%s\n' "$DOCS_OUT" | grep -Fxq 'tier: pr' || fail "docs --list missing tier: pr"
printf '%s\n' "$DOCS_OUT" | grep -Fq 'path_filter: active' || fail "docs-only path_filter not active"
[ "$DOCS_PCOUNT" = "7" ] || fail "docs-only planned $DOCS_PCOUNT steps (expected 7):\n$DOCS_PLANNED"
[ "$((DOCS_PCOUNT + DOCS_SCOUNT))" -eq "$FULL_COUNT" ] \
  || fail "planned ($DOCS_PCOUNT) + skipped ($DOCS_SCOUNT) != docs-full ($FULL_COUNT)"

for core_step in \
  "canonical local track wiring preflight" \
  "branch skew preflight" \
  "worktree clean" \
  "secret scan over all refs (gitleaks + .gitleaksignore baseline)" \
  "diff whitespace" \
  "unsafe_code policy gate (every member forbids or is allowlisted with a reason)" \
  "security claims lint (every claim has a proof that resolves and runs where it says)"
do
  assert_has_line "$DOCS_PLANNED" "$core_step" "docs-only"
done

for skip_step in \
  "cargo fmt --all --check (server-rust + clients/desktop/src-tauri)" \
  "workflow lint" \
  "compose env template completeness" \
  "shell syntax" \
  "python syntax" \
  "prime adapter contracts" \
  "GitHub track guardrails isolated regression" \
  "PR CI track/contract wiring regression" \
  "self-host day-2 contract (#2124)" \
  "self-host image day-2 tools (#2346)" \
  "oort doctor contract (#2124)" \
  "pgBackRest/PITR fail-closed contract (#2157)" \
  "platform template contract — Railway (#2297 · ADR-0184 D5)"
do
  assert_lacks_line "$DOCS_PLANNED" "$skip_step" "docs-only"
  assert_has_line "$DOCS_SKIPPED" "$skip_step" "docs-only skipped"
done
pass "docs-only PR runs core 7 steps and skips $DOCS_SCOUNT path-gated steps with reasons"

# =============================================================================
# Case 2: Gated operating doc (AGENTS.md) -> core 7 + docs command drift
# =============================================================================
REPO_GATED="$(init_fixture_repo gated-doc)"
git -C "$REPO_GATED" checkout -qb feat/agents-doc
printf '# agents\n' >"$REPO_GATED/AGENTS.md"
git -C "$REPO_GATED" add AGENTS.md
git -C "$REPO_GATED" commit -qm "update AGENTS"

GATED_PLANNED="$(run_list "$REPO_GATED" --profile docs | extract_planned_labels)"
assert_has_line "$GATED_PLANNED" "docs command drift contract" "AGENTS.md"
assert_lacks_line "$GATED_PLANNED" "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)" "AGENTS.md"
assert_lacks_line "$GATED_PLANNED" "GitHub track guardrails isolated regression" "AGENTS.md"
pass "AGENTS.md change runs docs command drift without red-proof or unrelated regressions"

# =============================================================================
# Case 3: scripts/local_gate.sh changed -> gate self-regressions run, Docker stays skipped
# =============================================================================
REPO_GATE="$(init_fixture_repo local-gate)"
git -C "$REPO_GATE" checkout -qb feat/local-gate
printf '\n# touch\n' >>"$REPO_GATE/scripts/local_gate.sh"
git -C "$REPO_GATE" commit -qam "edit local_gate"

GATE_PLANNED="$(run_list "$REPO_GATE" --profile docs | extract_planned_labels)"
for want in \
  "shell syntax" \
  "python syntax" \
  "python contract tests (openapi shape + agent seed policy)" \
  "docs command drift contract" \
  "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)" \
  "Rust image publication contract" \
  "local gate drift guard isolated regression" \
  "runtime-db gate bootstrap isolated regression" \
  "container removals keep -v (#5606 lint)" \
  "leftover check regression (#5606: hung daemon, run scope, -v lint)" \
  "local gate hardening isolated regression" \
  "local gate ambient-toolchain timeout/fallback regression" \
  "local gate docs path routing regression (#6289)"
do
  assert_has_line "$GATE_PLANNED" "$want" "scripts/local_gate.sh"
done
for unwanted in \
  "self-host image day-2 tools (#2346)" \
  "self-host day-2 contract (#2124)" \
  "oort doctor contract (#2124)" \
  "pgBackRest/PITR fail-closed contract (#2157)" \
  "platform template contract — Railway (#2297 · ADR-0184 D5)" \
  "prime adapter contracts" \
  "GitHub track guardrails isolated regression" \
  "PR CI track/contract wiring regression"
do
  assert_lacks_line "$GATE_PLANNED" "$unwanted" "scripts/local_gate.sh"
done
pass "scripts/local_gate.sh change runs all local-gate self-regressions and skips Docker/unrelated suites"

# =============================================================================
# Case 4: infra/rust/ changed -> compose/edge/self-host/railway contracts run
# =============================================================================
REPO_INFRA="$(init_fixture_repo infra-rust)"
git -C "$REPO_INFRA" checkout -qb feat/infra-rust
mkdir -p "$REPO_INFRA/infra/rust"
printf 'services: {}\n' >"$REPO_INFRA/infra/rust/docker-compose.rust.yml"
git -C "$REPO_INFRA" add infra/rust/docker-compose.rust.yml
git -C "$REPO_INFRA" commit -qm "edit rust compose"

INFRA_PLANNED="$(run_list "$REPO_INFRA" --profile docs | extract_planned_labels)"
for want in \
  "compose env template completeness" \
  "self-host quickstart drift contract" \
  "public-edge Centrifugo internal-only contract" \
  "Rust image publication contract" \
  "PostgreSQL >=18.6 pin consistency (SEC-06 #4244; registry/runtime modes run in the PR gate)" \
  "self-host local-build/published-digest mode contract" \
  "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)" \
  "livekit node_ip knob contract (#1856)" \
  "public edge contract (#2124)" \
  "platform template contract — Railway (#2297 · ADR-0184 D5)" \
  "huddle media server installer contract (#2799 · ADR-0122 D-H10..D-H17)"
do
  assert_has_line "$INFRA_PLANNED" "$want" "infra/rust/"
done
for unwanted in \
  "cargo fmt --all --check (server-rust + clients/desktop/src-tauri)" \
  "workflow lint" \
  "self-host image day-2 tools (#2346)" \
  "GitHub track guardrails isolated regression" \
  "prime adapter contracts"
do
  assert_lacks_line "$INFRA_PLANNED" "$unwanted" "infra/rust/"
done
pass "infra/rust/ change activates self-host/compose/edge/platform contracts"

# =============================================================================
# Case 5: server/Migrations/ changed -> migration uniqueness + seed policy only
# =============================================================================
REPO_MIG="$(init_fixture_repo migrations)"
git -C "$REPO_MIG" checkout -qb feat/migration
mkdir -p "$REPO_MIG/server/Migrations"
printf '%s\n' '-- test' >"$REPO_MIG/server/Migrations/999_example.sql"
git -C "$REPO_MIG" add server/Migrations/999_example.sql
git -C "$REPO_MIG" commit -qm "add migration"

MIG_PLANNED="$(run_list "$REPO_MIG" --profile docs | extract_planned_labels)"
assert_has_line "$MIG_PLANNED" "migration number uniqueness" "server/Migrations/"
assert_has_line "$MIG_PLANNED" "python contract tests (openapi shape + agent seed policy)" "server/Migrations/"
assert_lacks_line "$MIG_PLANNED" "cargo fmt --all --check (server-rust + clients/desktop/src-tauri)" "server/Migrations/"
assert_lacks_line "$MIG_PLANNED" "self-host image day-2 tools (#2346)" "server/Migrations/"
assert_lacks_line "$MIG_PLANNED" "GitHub track guardrails isolated regression" "server/Migrations/"
pass "server/Migrations/ change runs migration uniqueness + seed policy contract"

# =============================================================================
# Case 6: .github/workflows/pr-ci.yml changed -> workflow lint + PR CI regression
# =============================================================================
REPO_WF="$(init_fixture_repo workflows)"
git -C "$REPO_WF" checkout -qb feat/pr-ci
mkdir -p "$REPO_WF/.github/workflows"
printf 'name: pr-ci\n' >"$REPO_WF/.github/workflows/pr-ci.yml"
git -C "$REPO_WF" add .github/workflows/pr-ci.yml
git -C "$REPO_WF" commit -qm "edit pr-ci"

WF_PLANNED="$(run_list "$REPO_WF" --profile docs | extract_planned_labels)"
for want in \
  "workflow yaml parse" \
  "workflow lint" \
  "PostgreSQL >=18.6 pin consistency (SEC-06 #4244; registry/runtime modes run in the PR gate)" \
  "PR CI track/contract wiring regression"
do
  assert_has_line "$WF_PLANNED" "$want" ".github/workflows/pr-ci.yml"
done
for unwanted in \
  "cargo fmt --all --check (server-rust + clients/desktop/src-tauri)" \
  "GitHub track guardrails isolated regression" \
  "self-host image day-2 tools (#2346)" \
  "prime adapter contracts"
do
  assert_lacks_line "$WF_PLANNED" "$unwanted" ".github/workflows/pr-ci.yml"
done
pass ".github/workflows/pr-ci.yml change runs workflow lint + PR CI wiring regression"

# =============================================================================
# Case 7: Docker-heavy targeted paths (Dockerfile, PITR, oort doctor)
# =============================================================================
REPO_DOCKER="$(init_fixture_repo docker-paths)"
git -C "$REPO_DOCKER" checkout -qb feat/dockerfile
mkdir -p "$REPO_DOCKER/server-rust" "$REPO_DOCKER/infra/rust" "$REPO_DOCKER/scripts/lib"
printf 'FROM scratch\n' >"$REPO_DOCKER/server-rust/Dockerfile"
git -C "$REPO_DOCKER" add server-rust/Dockerfile
git -C "$REPO_DOCKER" commit -qm "edit dockerfile"
DF_PLANNED="$(run_list "$REPO_DOCKER" --profile docs | extract_planned_labels)"
assert_has_line "$DF_PLANNED" "self-host image day-2 tools (#2346)" "server-rust/Dockerfile"
assert_has_line "$DF_PLANNED" "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)" "server-rust/Dockerfile"

git -C "$REPO_DOCKER" checkout -qb feat/pitr main
printf '# pitr\n' >"$REPO_DOCKER/infra/rust/pgbackrest.conf"
git -C "$REPO_DOCKER" add infra/rust/pgbackrest.conf
git -C "$REPO_DOCKER" commit -qm "edit pitr"
PITR_PLANNED="$(run_list "$REPO_DOCKER" --profile docs | extract_planned_labels)"
assert_has_line "$PITR_PLANNED" "pgBackRest/PITR fail-closed contract (#2157)" "infra/rust/pgbackrest.conf"

git -C "$REPO_DOCKER" checkout -qb feat/doctor main
printf '# doctor\n' >"$REPO_DOCKER/scripts/lib/oort_doctor.sh"
git -C "$REPO_DOCKER" add scripts/lib/oort_doctor.sh
git -C "$REPO_DOCKER" commit -qm "edit doctor"
DOC_PLANNED="$(run_list "$REPO_DOCKER" --profile docs | extract_planned_labels)"
assert_has_line "$DOC_PLANNED" "oort doctor contract (#2124)" "scripts/lib/oort_doctor.sh"
assert_has_line "$DOC_PLANNED" "oort doctor outbox verdict (#2264)" "scripts/lib/oort_doctor.sh"
pass "Docker-heavy checks activate on their matching paths (Dockerfile, PITR, oort doctor)"

# =============================================================================
# Case 8: Auto-detected canonical track base + rename cannot bypass rules
# =============================================================================
REPO_TRACK="$(init_fixture_repo track-base)"
git -C "$REPO_TRACK" checkout -qb track/engine main
mkdir -p "$REPO_TRACK/infra/railway" "$REPO_TRACK/scripts"
printf '{}\n' >"$REPO_TRACK/infra/railway/railway.json"
printf '#!/usr/bin/env bash\necho ok\n' >"$REPO_TRACK/scripts/old_helper.sh"
git -C "$REPO_TRACK" add infra/railway/railway.json scripts/old_helper.sh
git -C "$REPO_TRACK" commit -qm "prior track/engine landing"
git -C "$REPO_TRACK" update-ref refs/remotes/origin/track/engine HEAD
git -C "$REPO_TRACK" update-ref refs/remotes/origin/track/uxui main

# Feature branch cut from track/engine changing only a doc file:
git -C "$REPO_TRACK" checkout -qb feat/track-doc track/engine
printf 'track doc edit\n' >>"$REPO_TRACK/docs/architecture/overview.md"
git -C "$REPO_TRACK" commit -qam "doc edit on track"
TRACK_OUT="$(run_list "$REPO_TRACK" --profile docs)"
TRACK_PCOUNT="$(printf '%s\n' "$TRACK_OUT" | awk -F': ' '/^planned_count:/ { print $2 }')"
printf '%s\n' "$TRACK_OUT" | grep -Fq 'origin/track/engine (auto-detected track base)' \
  || fail "track feature branch did not auto-detect origin/track/engine"
[ "$TRACK_PCOUNT" = "7" ] \
  || fail "track feature doc PR leaked prior track/engine commits (planned $TRACK_PCOUNT, expected 7)"

# On track/engine itself, do NOT narrow to origin/track/engine (use origin/main):
git -C "$REPO_TRACK" checkout -q track/engine
TRACK_SELF_PLANNED="$(run_list "$REPO_TRACK" --profile docs | extract_planned_labels)"
assert_has_line "$TRACK_SELF_PLANNED" "platform template contract — Railway (#2297 · ADR-0184 D5)" "track/engine self"

# Renaming scripts/old_helper.sh -> docs/old_helper.txt must still trigger scripts/* rules:
git -C "$REPO_TRACK" checkout -qb feat/rename-escape track/engine
git -C "$REPO_TRACK" mv scripts/old_helper.sh docs/old_helper.txt
git -C "$REPO_TRACK" commit -qm "rename script to docs"
RENAME_PLANNED="$(run_list "$REPO_TRACK" --profile docs | extract_planned_labels)"
assert_has_line "$RENAME_PLANNED" "shell syntax" "rename scripts/ -> docs/"
pass "track base auto-detection narrows only on track feature branches and --no-renames blocks rename bypass"

# =============================================================================
# Case 9: Base resolution failure -> fail-closed (runs full step set)
# =============================================================================
FAIL_BASE_OUT="$(cd "$REPO_DOCS" && LOCAL_GATE_BASE_REF=refs/heads/does-not-exist scripts/local_gate.sh --profile docs --list)"
FAIL_BASE_PCOUNT="$(printf '%s\n' "$FAIL_BASE_OUT" | awk -F': ' '/^planned_count:/ { print $2 }')"
FAIL_BASE_SCOUNT="$(printf '%s\n' "$FAIL_BASE_OUT" | awk -F': ' '/^skipped_count:/ { print $2 }')"
printf '%s\n' "$FAIL_BASE_OUT" | grep -Fq 'path_filter: fail-closed' \
  || fail "unresolved LOCAL_GATE_BASE_REF did not report path_filter: fail-closed"
[ "$FAIL_BASE_PCOUNT" = "$FULL_COUNT" ] \
  || fail "fail-closed planned $FAIL_BASE_PCOUNT steps (expected $FULL_COUNT)"
[ "$FAIL_BASE_SCOUNT" = "0" ] || fail "fail-closed skipped $FAIL_BASE_SCOUNT steps (expected 0)"

# Repo with neither origin/main nor main:
REPO_NOBASE="$SANDBOX/no-base"
mkdir -p "$REPO_NOBASE/scripts"
cp "$LOCAL_GATE" "$REPO_NOBASE/scripts/local_gate.sh"
chmod +x "$REPO_NOBASE/scripts/local_gate.sh"
printf 'hello\n' >"$REPO_NOBASE/notes.md"
git -C "$REPO_NOBASE" init -q
git -C "$REPO_NOBASE" config user.name "Gate Routing Test"
git -C "$REPO_NOBASE" config user.email "gate-routing@oort.invalid"
git -C "$REPO_NOBASE" add -A
git -C "$REPO_NOBASE" commit -qm "orphan"
git -C "$REPO_NOBASE" branch -M orphan-branch
NOBASE_OUT="$(run_list "$REPO_NOBASE" --profile docs)"
NOBASE_PCOUNT="$(printf '%s\n' "$NOBASE_OUT" | awk -F': ' '/^planned_count:/ { print $2 }')"
printf '%s\n' "$NOBASE_OUT" | grep -Fq 'path_filter: fail-closed' \
  || fail "repo without main/origin/main did not fail-closed"
[ "$NOBASE_PCOUNT" = "$FULL_COUNT" ] \
  || fail "no-base fail-closed planned $NOBASE_PCOUNT steps (expected $FULL_COUNT)"
pass "unresolved or missing base ref fails closed to the full $FULL_COUNT-step set"

# =============================================================================
# Case 10: Evidence file preserves format and records tier + skipped steps/reasons
# =============================================================================
REPO_EVID="$(init_fixture_repo evidence-run)"
mkdir -p "$REPO_EVID/scripts/lib"
for stub in \
  scripts/check_track_alignment.sh \
  scripts/check_branch_skew.sh \
  scripts/check_secrets.sh \
  scripts/write_sha256_manifest.sh \
  scripts/lib/leftover_check.sh
do
  printf '#!/usr/bin/env bash\necho "stub-ok %s"\nexit 0\n' "$stub" >"$REPO_EVID/$stub"
  chmod +x "$REPO_EVID/$stub"
done
for pystub in scripts/check_unsafe_policy.py scripts/check_security_claims.py; do
  printf '#!/usr/bin/env python3\nprint("stub-ok %s")\n' "$pystub" >"$REPO_EVID/$pystub"
  chmod +x "$REPO_EVID/$pystub"
done
git -C "$REPO_EVID" add -A
git -C "$REPO_EVID" commit -qm "add core stubs"
git -C "$REPO_EVID" update-ref refs/remotes/origin/main HEAD
git -C "$REPO_EVID" checkout -qb feat/doc-evidence
printf 'evidence doc line\n' >>"$REPO_EVID/docs/architecture/overview.md"
git -C "$REPO_EVID" commit -qam "doc change for evidence"

EVID_OUT_DIR="$SANDBOX/evidence-out"
(cd "$REPO_EVID" && scripts/local_gate.sh --profile docs --output-dir "$EVID_OUT_DIR") >/dev/null \
  || fail "stubbed docs PR-tier run failed"
EVID_MD="$(find "$EVID_OUT_DIR" -maxdepth 1 -name 'local-gate-docs-*.md' | head -n 1)"
[ -s "$EVID_MD" ] || fail "evidence markdown not written"
grep -Fq '## Local Gate' "$EVID_MD" || fail "evidence missing heading"
grep -Fq -- '- Result: PASS' "$EVID_MD" || fail "evidence missing Result: PASS"
# shellcheck disable=SC2016 # literal markdown backticks in evidence output
grep -Fq -- '- Profile: `docs`' "$EVID_MD" || fail "evidence missing Profile: docs"
# shellcheck disable=SC2016 # literal markdown backticks in evidence output
grep -Fq -- '- Gate tier: `pr`' "$EVID_MD" || fail "evidence missing Gate tier: pr"
grep -Fq -- "- Skipped steps ($((FULL_COUNT - 7)), tier \`pr\`):" "$EVID_MD" \
  || fail "evidence missing Skipped steps count/tier"
grep -Fq -- 'no matching changed path' "$EVID_MD" \
  || fail "evidence missing skip reason (no matching changed path)"
pass "evidence markdown preserves format and records Gate tier + Skipped steps with reasons"

echo "[gate-path-routing-test] ALL PASS ($CASES cases)"
