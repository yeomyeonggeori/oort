#!/usr/bin/env bash
# Static contract for the PR trigger, retired web-legacy lane absence, and stable
# required context. ADR-0183 / #2142: the OpenAPI ↔ web-legacy generated-contract
# job must stay gone — restoring it turns this red. actionlint is the semantic
# YAML validator; these checks name the exact policy strings that must not
# quietly disappear in a later refactor.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
WORKFLOW="$REPO_ROOT/.github/workflows/pr-ci.yml"
MONITOR="$REPO_ROOT/.github/workflows/track-alignment.yml"

fail() {
  echo "[pr-ci-guard-test] FAIL: $*" >&2
  exit 1
}

job_block() {
  local workflow="$1"
  local job="$2"
  awk -v marker="  ${job}:" '
    $0 == marker { active = 1 }
    active && $0 ~ /^  [[:alnum:]_-]+:$/ && $0 != marker { exit }
    active { print }
  ' "$workflow"
}

extract_change_filter() {
  local workflow="$1"
  awk '
    $0 == "      - id: filter" { saw_filter = 1; next }
    saw_filter && $0 == "        run: |" { in_script = 1; next }
    in_script && $0 == "" { print; next }
    in_script && substr($0, 1, 10) == "          " {
      print substr($0, 11)
      next
    }
    in_script { exit }
  ' "$workflow"
}

# #7650: 트랙 push만 제외한다. PR·수동 실행에 경로 조건이나 단계별 if가 하나라도 붙으면 실패한다.
always_except_track_push() {
  [ "$(grep -F '    if:' <<<"$1")" = "    if: github.event_name != 'push'" ]
}

gitleaks_job_compliant() {
  local gitleaks="$1"
  [ -n "$gitleaks" ] || return 1
  grep -Fq '    name: gitleaks secret scan' <<<"$gitleaks" || return 1
  grep -Fq 'fetch-depth: 0' <<<"$gitleaks" || return 1
  grep -Fq 'persist-credentials: false' <<<"$gitleaks" || return 1
  grep -Fq 'GITLEAKS_VERSION: 8.30.1' <<<"$gitleaks" || return 1
  grep -Fq '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb' <<<"$gitleaks" || return 1
  grep -Fq 'sha256sum -c' <<<"$gitleaks" || return 1
  grep -Fq 'gitleaks is not installed' <<<"$gitleaks" || return 1
  grep -Fq 'missing triage baseline: .gitleaksignore' <<<"$gitleaks" || return 1
  grep -Fq -- '--gitleaks-ignore-path .gitleaksignore' <<<"$gitleaks" || return 1
  grep -Fq 'log_opts="${BASE_SHA}..${HEAD_SHA}"' <<<"$gitleaks" || return 1
  grep -Fq -- '--log-opts "$log_opts"' <<<"$gitleaks" || return 1
  grep -Fq 'log_opts="-1"' <<<"$gitleaks" || return 1
  grep -Fq -- '--redact=90' <<<"$gitleaks" || return 1
  grep -Fq 'gitleaks detect' <<<"$gitleaks" || return 1
  grep -Fq 'EVENT_NAME: ${{ github.event_name }}' <<<"$gitleaks" || return 1
  grep -Fq 'BASE_SHA: ${{ github.event.pull_request.base.sha }}' <<<"$gitleaks" || return 1
  grep -Fq 'HEAD_SHA: ${{ github.event.pull_request.head.sha }}' <<<"$gitleaks" || return 1
  grep -Fq 'gitleaks/releases/download/v${GITLEAKS_VERSION}/' <<<"$gitleaks" || return 1
  if grep -Fq -- '--all' <<<"$gitleaks"; then
    return 1
  fi
  if grep -Fq -- '--no-git' <<<"$gitleaks"; then
    return 1
  fi
  if grep -Fq -- '--report-path' <<<"$gitleaks"; then
    return 1
  fi
  if grep -Fq 'continue-on-error' <<<"$gitleaks"; then
    return 1
  fi
  if grep -Fq 'gitleaks/gitleaks-action' <<<"$gitleaks"; then
    return 1
  fi
  if grep -Fq 'GITLEAKS_LICENSE' <<<"$gitleaks"; then
    return 1
  fi
  always_except_track_push "$gitleaks" || return 1
  if grep -Fq 'needs:' <<<"$gitleaks"; then
    return 1
  fi
  return 0
}

advisories_job_compliant() {
  local advisories="$1"
  [ -n "$advisories" ] || return 1
  grep -Fq '    name: dependency advisory gate' <<<"$advisories" || return 1
  grep -Fq 'persist-credentials: false' <<<"$advisories" || return 1
  grep -Fq 'tool: cargo-deny@0.20.2' <<<"$advisories" || return 1
  grep -Fq 'OSV_VERSION: 2.7.0' <<<"$advisories" || return 1
  grep -Fq 'OSV_SHA256: 160c6253e2922e9e0a6a9771c5c4c40a4b3c6090b34a3cdd5e80c96cc2e4218b' <<<"$advisories" || return 1
  grep -Fq 'sha256sum -c -' <<<"$advisories" || return 1
  grep -Fq 'osv-scanner/releases/download/v${OSV_VERSION}/' <<<"$advisories" || return 1
  # The real scan is the whole gate (no --only), and the negative controls run after it.
  grep -Fq '        run: python3 scripts/check_advisories.py' <<<"$advisories" || return 1
  grep -Fq '        run: bash scripts/tests/test_advisory_gate.sh --online' <<<"$advisories" || return 1
  # Always on: a new advisory appears without any lockfile change, and a gate that
  # is path-filtered, soft, or waits on another lane would let it through.
  always_except_track_push "$advisories" || return 1
  if grep -Fq 'needs:' <<<"$advisories"; then
    return 1
  fi
  if grep -Fq 'continue-on-error' <<<"$advisories"; then
    return 1
  fi
  if grep -Fq -- '--only' <<<"$advisories"; then
    return 1
  fi
  return 0
}

# #4696: the Node lane is one job per tree and the gate-script regression fixtures
# are a path-selected `policy` job. These helpers pin the parts of that structure
# that decide whether a check can silently stop running. The anchors are exact
# lines (grep -x), so a comment or a longer command that merely contains the text
# cannot satisfy them.
alignment_job_compliant() {
  local alignment="$1"
  [ -n "$alignment" ] || return 1
  grep -Fq 'git show "origin/main:scripts/check_track_alignment.sh"' <<<"$alignment" || return 1
  grep -Fq '915d00bff14fda55b909fcdda72067e3d480dbda|27718c0e68715ae44fc65cdb632e70b8a347ea7c|38587b53c088049e42f9fba1f8d0118985523faf)' \
    <<<"$alignment" || return 1
  # Repo-state check, not a gate-script regression: lockfile hashes and the
  # Dockerfile COPY list can break on a PR no path filter would connect to it.
  grep -Fxq '        run: scripts/check_ghcr_notice_bundle.sh --stale-only' <<<"$alignment" || return 1
  # Always on, like gitleaks: the gate requires `success`, never `skipped`.
  always_except_track_push "$alignment" || return 1
  if grep -Fq 'needs:' <<<"$alignment"; then
    return 1
  fi
  return 0
}

policy_job_compliant() {
  local policy="$1" fixture
  [ -n "$policy" ] || return 1
  grep -Fxq "    if: needs.changes.outputs.policy == 'true'" <<<"$policy" || return 1
  grep -Fxq '    needs: changes' <<<"$policy" || return 1
  for fixture in \
    test_track_alignment_guard \
    test_pr_ci_guardrails \
    test_github_track_guardrails \
    test_policy_integrity_gate \
    test_trusted_policy_runner \
    test_ghcr_notice_bundle; do
    grep -Fxq "          scripts/tests/${fixture}.sh" <<<"$policy" || return 1
  done
  if grep -Eq 'continue-on-error|\|\| *true' <<<"$policy"; then
    return 1
  fi
  return 0
}

node_web_theme_bundle_step_compliant() {
  local node_web="$1"
  awk '
    function flush_step() {
      if (!in_step) return
      if (has_gate || has_build) {
        if (has_gate) gate_steps++
        if (has_build) build_steps++
        if (!has_if || !has_cwd || !has_build || !has_gate || build_line == 0 || gate_line == 0 || build_line >= gate_line) {
          bad = 1
        }
      }
      has_if = 0; has_cwd = 0; has_build = 0; has_gate = 0
      build_line = 0; gate_line = 0; in_run = 0
    }
    /^      - / {
      flush_step()
      in_step = 1
    }
    !in_step { next }
    {
      if ($0 == "        if: needs.changes.outputs.theme_bundle == '\''true'\''") {
        has_if = 1; in_run = 0; next
      }
      if ($0 == "        working-directory: clients/web") {
        has_cwd = 1; in_run = 0; next
      }
      if ($0 ~ /^        run: \|[[:space:]]*$/) {
        in_run = 1; next
      }
      if (in_run && $0 ~ /^        [^[:space:]]/) {
        in_run = 0
      }
      if (in_run) {
        if ($0 == "          ./node_modules/.bin/vite build") {
          has_build = 1
          if (build_line == 0) build_line = NR
        } else if ($0 == "          node gates/gate-theme-bundle.mjs") {
          has_gate = 1
          if (gate_line == 0) gate_line = NR
        }
      } else if ($0 ~ /^        run:/) {
        if (index($0, "vite build") > 0) {
          has_build = 1
          if (build_line == 0) build_line = NR
        }
        if (index($0, "gate-theme-bundle.mjs") > 0) {
          has_gate = 1
          if (gate_line == 0) gate_line = NR
        }
      }
    }
    END {
      flush_step()
      exit (gate_steps == 1 && build_steps == 1 && !bad) ? 0 : 1
    }
  ' <<<"$node_web"
}

node_jobs_compliant() {
  local node_core="$1" node_web="$2" node_mobile="$3" node_job
  for node_job in "$node_core" "$node_web" "$node_mobile"; do
    [ -n "$node_job" ] || return 1
    grep -Fxq "    if: needs.changes.outputs.node == 'true'" <<<"$node_job" || return 1
    grep -Fxq '    needs: changes' <<<"$node_job" || return 1
    # web and mobile consume @momo/core by path, whose third-party dependencies
    # resolve from the root node_modules: every tree's job installs the root first.
    grep -Fxq '        run: npm ci' <<<"$node_job" || return 1
    # #1635: G3 (#1267/#1268) retired the node-lane bandages. vitest test.env is
    # the TZ SoT — a runner TZ pin hides UTC-host local failures. inboxApproval
    # is in the suite, not excluded by filename.
    if grep -Fq 'TZ: Asia/Seoul' <<<"$node_job"; then
      return 1
    fi
    if grep -Fq 'testPathIgnorePatterns' <<<"$node_job"; then
      return 1
    fi
    if grep -Fq 'inboxApproval' <<<"$node_job"; then
      return 1
    fi
    if grep -Eq 'continue-on-error|\|\| *true' <<<"$node_job"; then
      return 1
    fi
  done
  grep -Fxq '        run: node scripts/check_npm_licenses.mjs' <<<"$node_core" || return 1
  grep -Fxq '        run: npm run typecheck --workspace @momo/core' <<<"$node_core" || return 1
  grep -Fxq '        run: npm run test --workspace @momo/core' <<<"$node_core" || return 1
  grep -Fxq '        run: npm --prefix clients/web run typecheck' <<<"$node_web" || return 1
  grep -Fxq '        run: npm --prefix clients/web run test' <<<"$node_web" || return 1
  node_web_theme_bundle_step_compliant "$node_web" || return 1
  grep -Fxq '        run: npm --prefix clients/mobile run typecheck' <<<"$node_mobile" || return 1
  grep -Fxq '        run: npm --prefix clients/mobile run test' <<<"$node_mobile" || return 1
  return 0
}

# shellcheck disable=SC2016 # Literal workflow shell contracts, not expansions.
gate_job_compliant() {
  local gate="$1" dependency wiring
  [ -n "$gate" ] || return 1
  for dependency in changes alignment gitleaks advisories policy rust security_pack node_core node_web node_mobile; do
    grep -Fxq "      - $dependency" <<<"$gate" || return 1
  done
  if grep -Fq "      - contract" <<<"$gate"; then
    return 1
  fi
  # The single `node` job no longer exists; a leftover dependency on it would
  # make the gate wait for a job nobody defines.
  if grep -Fxq "      - node" <<<"$gate"; then
    return 1
  fi
  # Every *_RESULT env var reads its OWN job, as an exact line. A result wired to a
  # neighbour (NODE_WEB_RESULT from node_core, say) keeps the job in `needs` and the
  # require_optional_lane line in place, yet lets that job fail unseen (#4696).
  for wiring in \
    CHANGES_RESULT:changes ALIGNMENT_RESULT:alignment GITLEAKS_RESULT:gitleaks \
    ADVISORIES_RESULT:advisories POLICY_RESULT:policy RUST_RESULT:rust \
    SECURITY_PACK_RESULT:security_pack NODE_CORE_RESULT:node_core \
    NODE_WEB_RESULT:node_web NODE_MOBILE_RESULT:node_mobile; do
    grep -Fxq "      ${wiring%%:*}: \${{ needs.${wiring#*:}.result }}" <<<"$gate" || return 1
  done
  grep -Fq "      POLICY_SELECTED: \${{ needs.changes.outputs.policy }}" <<<"$gate" || return 1
  grep -Fq "      RUST_SELECTED: \${{ needs.changes.outputs.rust }}" <<<"$gate" || return 1
  grep -Fq "      NODE_SELECTED: \${{ needs.changes.outputs.node }}" <<<"$gate" || return 1
  grep -Fxq "    if: always() && github.event_name != 'push'" <<<"$gate" || return 1
  grep -Fq 'test "$CHANGES_RESULT" = success' <<<"$gate" || return 1
  grep -Fq 'test "$ALIGNMENT_RESULT" = success' <<<"$gate" || return 1
  grep -Fq 'test "$GITLEAKS_RESULT" = success' <<<"$gate" || return 1
  grep -Fq 'test "$ADVISORIES_RESULT" = success' <<<"$gate" || return 1
  grep -Fq 'true:success|false:skipped) ;;' <<<"$gate" || return 1
  grep -Fq 'lane selection/result mismatch:' <<<"$gate" || return 1
  # Every optional lane's result is checked against its own selection output: a
  # selected lane that was skipped (or an unselected one that ran) is red.
  grep -Fxq '          require_optional_lane "$POLICY_SELECTED" "$POLICY_RESULT" policy' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$RUST_SELECTED" "$RUST_RESULT" rust' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$RUST_SELECTED" "$SECURITY_PACK_RESULT" security_pack' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$NODE_SELECTED" "$NODE_CORE_RESULT" node_core' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$NODE_SELECTED" "$NODE_WEB_RESULT" node_web' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$NODE_SELECTED" "$NODE_MOBILE_RESULT" node_mobile' <<<"$gate" || return 1
  return 0
}

workflow_compliant() {
  local workflow="$1"
  local changes alignment policy gitleaks advisories rust contract gate
  local node_core node_web node_mobile
  changes="$(job_block "$workflow" changes)"
  alignment="$(job_block "$workflow" alignment)"
  policy="$(job_block "$workflow" policy)"
  gitleaks="$(job_block "$workflow" gitleaks)"
  advisories="$(job_block "$workflow" advisories)"
  rust="$(job_block "$workflow" rust)"
  node_core="$(job_block "$workflow" node_core)"
  node_web="$(job_block "$workflow" node_web)"
  node_mobile="$(job_block "$workflow" node_mobile)"
  contract="$(job_block "$workflow" contract)"
  gate="$(job_block "$workflow" gate)"

  [ -n "$changes" ] && [ -n "$alignment" ] && [ -n "$policy" ] && [ -n "$gitleaks" ] \
    && [ -n "$rust" ] && [ -n "$node_core" ] && [ -n "$node_web" ] \
    && [ -n "$node_mobile" ] && [ -n "$gate" ] \
    || return 1
  # #2142 / ADR-0183 D5: the web-legacy generated-contract lane must stay gone.
  [ -z "$contract" ] || return 1
  if grep -Fq 'clients/web-legacy' "$workflow"; then
    return 1
  fi
  if grep -Fq 'OpenAPI ↔ web-legacy generated contract' "$workflow"; then
    return 1
  fi
  if grep -Fq 'verify_web_generated_types.sh' "$workflow"; then
    return 1
  fi
  if grep -Fq 'outputs.contract' "$workflow"; then
    return 1
  fi
  if grep -Fq 'CONTRACT_RESULT' "$workflow"; then
    return 1
  fi
  if grep -Fq 'CONTRACT_SELECTED' "$workflow"; then
    return 1
  fi
  always_except_track_push "$changes" || return 1
  gitleaks_job_compliant "$gitleaks" || return 1
  advisories_job_compliant "$advisories" || return 1
  if grep -Fq 'pull_request_target' "$workflow"; then
    return 1
  fi
  grep -Fq 'gitleaks는 여기 없다: 시크릿은 전 경로라 그 잡은 상시 실행한다.' \
    <<<"$changes" || return 1
  grep -Fq "gh api \"repos/\$REPO/pulls/\$PR\"" <<<"$changes" || return 1
  grep -Fq 'gh api --paginate --slurp' <<<"$changes" || return 1
  grep -Fq "\"repos/\$REPO/pulls/\$PR/files?per_page=100\"" <<<"$changes" || return 1
  grep -Fq '.changed_files' <<<"$changes" || return 1
  grep -Fq '3,000-file API cap is ambiguous' <<<"$changes" || return 1
  grep -Fq 'unique_count=' <<<"$changes" || return 1
  grep -Fq 'incomplete or duplicate changed-files response:' <<<"$changes" || return 1
  grep -Fq '(.filename, (.previous_filename // empty))' <<<"$changes" || return 1
  grep -Fq 'scripts/check_npm_licenses\.mjs$' <<<"$changes" || return 1
  grep -Fxq '      theme_bundle: ${{ steps.filter.outputs.theme_bundle }}' <<<"$changes" || return 1
  # #4696: topology + repo-state check stay in `alignment` (always on); the six
  # gate-script regression fixtures run in the path-selected `policy` job.
  alignment_job_compliant "$alignment" || return 1
  policy_job_compliant "$policy" || return 1
  grep -Fq "if: needs.changes.outputs.rust == 'true'" <<<"$rust" || return 1
  node_jobs_compliant "$node_core" "$node_web" "$node_mobile" || return 1
  gate_job_compliant "$gate" || return 1

  # Every third-party action in the required workflow is immutable.
  if grep -E '^[[:space:]]*(- )?uses:' "$workflow" \
    | grep -Ev '@[0-9a-f]{40}([[:space:]]|$)' >/dev/null; then
    return 1
  fi
}

for required in \
  '      - main' \
  '      - track/engine' \
  '      - track/uxui' \
  '  pull_request:' \
  '    name: PR CI gate' \
  '  gitleaks:' \
  '    name: gitleaks secret scan' \
  'GITLEAKS_VERSION: 8.30.1' \
  '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb' \
  'sha256sum -c' \
  '--gitleaks-ignore-path .gitleaksignore' \
  'log_opts="${BASE_SHA}..${HEAD_SHA}"' \
  '      GITLEAKS_RESULT: ${{ needs.gitleaks.result }}' \
  'scripts/check_npm_licenses\.mjs$' \
  'run: npm --prefix clients/web run test' \
  '      theme_bundle: ${{ steps.filter.outputs.theme_bundle }}' \
  '          ./node_modules/.bin/vite build' \
  '          node gates/gate-theme-bundle.mjs' \
  'run: npm --prefix clients/mobile run test' \
  'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1' \
  'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444' \
  'scripts/tests/test_ghcr_notice_bundle.sh' \
  'scripts/check_ghcr_notice_bundle.sh --stale-only' \
  '  advisories:' \
  '    name: dependency advisory gate' \
  '      ADVISORIES_RESULT: ${{ needs.advisories.result }}' \
  'OSV_SHA256: 160c6253e2922e9e0a6a9771c5c4c40a4b3c6090b34a3cdd5e80c96cc2e4218b' \
  'run: python3 scripts/check_advisories.py'; do
  grep -Fq -- "$required" "$WORKFLOW" || fail "pr-ci missing: $required"
done

workflow_compliant "$WORKFLOW" || fail "contract/gate dependency or failure propagation drift"

# Mutation proofs: the static contract must turn red when a later refactor
# drops a selected lane, the legacy license check, or failure propagation.
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cp "$WORKFLOW" "$TMP_DIR/missing-alignment.yml"
sed -i.bak '/^      - alignment$/d' "$TMP_DIR/missing-alignment.yml"
if workflow_compliant "$TMP_DIR/missing-alignment.yml"; then
  fail "missing alignment dependency was accepted"
fi

# Restoring the retired web-legacy contract lane must turn the guard red.
cp "$WORKFLOW" "$TMP_DIR/restored-legacy.yml"
cat >> "$TMP_DIR/restored-legacy.yml" <<'LEGACY_JOB'
  contract:
    name: OpenAPI ↔ web-legacy generated contract
    needs: changes
    if: needs.changes.outputs.contract == 'true'
    runs-on: ubuntu-latest
    steps:
      - run: scripts/verify_web_generated_types.sh
LEGACY_JOB
if workflow_compliant "$TMP_DIR/restored-legacy.yml"; then
  fail "restored web-legacy contract lane was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/missing-notice.yml"
sed -i.bak '/test_ghcr_notice_bundle\.sh/d' "$TMP_DIR/missing-notice.yml"
if workflow_compliant "$TMP_DIR/missing-notice.yml"; then
  fail "missing GHCR notice bundle regression was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/failure-softened.yml"
sed -i.bak 's/true:success|false:skipped) ;;/true:success|true:skipped|false:skipped) ;;/' "$TMP_DIR/failure-softened.yml"
if workflow_compliant "$TMP_DIR/failure-softened.yml"; then
  fail "selected skipped lane was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/missing-always.yml"
sed -i.bak '/^    if: always()/d' "$TMP_DIR/missing-always.yml"
if workflow_compliant "$TMP_DIR/missing-always.yml"; then
  fail "gate without always() was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/wrong-selection.yml"
sed -i.bak 's/NODE_SELECTED: \${{ needs.changes.outputs.node }}/NODE_SELECTED: ${{ needs.changes.outputs.rust }}/' "$TMP_DIR/wrong-selection.yml"
if workflow_compliant "$TMP_DIR/wrong-selection.yml"; then
  fail "wrong selected-output mapping was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/mutable-action.yml"
sed -i.bak 's#actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1#actions/checkout@v7#g' "$TMP_DIR/mutable-action.yml"
if workflow_compliant "$TMP_DIR/mutable-action.yml"; then
  fail "mutable action tag was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/rename-source-dropped.yml"
sed -i.bak 's/(.filename, (.previous_filename \/\/ empty))/.filename/' "$TMP_DIR/rename-source-dropped.yml"
if workflow_compliant "$TMP_DIR/rename-source-dropped.yml"; then
  fail "classifier without rename source path was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/wrong-bootstrap-base.yml"
sed -i.bak \
  's/38587b53c088049e42f9fba1f8d0118985523faf/38587b53c088049e42f9fba1f8d0118985523fa0/' \
  "$TMP_DIR/wrong-bootstrap-base.yml"
if workflow_compliant "$TMP_DIR/wrong-bootstrap-base.yml"; then
  fail "unreviewed #1302 bootstrap base was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/missing-gitleaks.yml"
sed -i.bak '/^      - gitleaks$/d' "$TMP_DIR/missing-gitleaks.yml"
if workflow_compliant "$TMP_DIR/missing-gitleaks.yml"; then
  fail "missing gitleaks gate dependency was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/gitleaks-optional.yml"
# shellcheck disable=SC2016 # Literal workflow contract, not a shell expansion.
sed -i.bak '/test "$GITLEAKS_RESULT" = success/d' \
  "$TMP_DIR/gitleaks-optional.yml"
if workflow_compliant "$TMP_DIR/gitleaks-optional.yml"; then
  fail "gitleaks result not required by the gate was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/gitleaks-path-filtered.yml"
sed -i.bak 's/^    name: gitleaks secret scan$/    name: gitleaks secret scan\
    if: needs.changes.outputs.rust == '\''true'\''/' \
  "$TMP_DIR/gitleaks-path-filtered.yml"
if workflow_compliant "$TMP_DIR/gitleaks-path-filtered.yml"; then
  fail "path-filtered gitleaks job was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/gitleaks-full-history.yml"
sed -i.bak 's/log_opts="${BASE_SHA}..${HEAD_SHA}"/log_opts="--all"/' \
  "$TMP_DIR/gitleaks-full-history.yml"
if workflow_compliant "$TMP_DIR/gitleaks-full-history.yml"; then
  fail "full-history gitleaks scan was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/gitleaks-unpinned.yml"
sed -i.bak 's/GITLEAKS_VERSION: 8.30.1/GITLEAKS_VERSION: latest/' \
  "$TMP_DIR/gitleaks-unpinned.yml"
if workflow_compliant "$TMP_DIR/gitleaks-unpinned.yml"; then
  fail "unpinned gitleaks version was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/gitleaks-no-checksum.yml"
sed -i.bak '/sha256sum -c/d' "$TMP_DIR/gitleaks-no-checksum.yml"
if workflow_compliant "$TMP_DIR/gitleaks-no-checksum.yml"; then
  fail "gitleaks install without checksum was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/pull-request-target.yml"
sed -i.bak 's/^  pull_request:$/  pull_request_target:/' \
  "$TMP_DIR/pull-request-target.yml"
if workflow_compliant "$TMP_DIR/pull-request-target.yml"; then
  fail "pull_request_target trigger was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/web-tz-pin.yml"
sed -i.bak 's/run: npm --prefix clients\/web run test/env:\
          TZ: Asia\/Seoul\
        run: npm --prefix clients\/web run test/' \
  "$TMP_DIR/web-tz-pin.yml"
if workflow_compliant "$TMP_DIR/web-tz-pin.yml"; then
  fail "web lane TZ: Asia/Seoul pin was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/mobile-inbox-exclude.yml"
sed -i.bak 's/run: npm --prefix clients\/mobile run test/run: npm --prefix clients\/mobile run test -- --testPathIgnorePatterns=inboxApproval/' \
  "$TMP_DIR/mobile-inbox-exclude.yml"
if workflow_compliant "$TMP_DIR/mobile-inbox-exclude.yml"; then
  fail "mobile inboxApproval filename exclusion was accepted"
fi

# Advisory lane (#4243): each way of making it unable to fail must turn the guard red.
cp "$WORKFLOW" "$TMP_DIR/missing-advisories.yml"
sed -i.bak '/^      - advisories$/d' "$TMP_DIR/missing-advisories.yml"
if workflow_compliant "$TMP_DIR/missing-advisories.yml"; then
  fail "missing advisories gate dependency was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/advisories-optional.yml"
# shellcheck disable=SC2016 # Literal workflow contract, not a shell expansion.
sed -i.bak '/test "$ADVISORIES_RESULT" = success/d' "$TMP_DIR/advisories-optional.yml"
if workflow_compliant "$TMP_DIR/advisories-optional.yml"; then
  fail "advisories result not required by the gate was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/advisories-path-filtered.yml"
sed -i.bak 's/^    name: dependency advisory gate$/    name: dependency advisory gate\
    if: needs.changes.outputs.node == '\''true'\''/' "$TMP_DIR/advisories-path-filtered.yml"
if workflow_compliant "$TMP_DIR/advisories-path-filtered.yml"; then
  fail "path-filtered advisories job was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/advisories-soft.yml"
sed -i.bak 's/^    name: dependency advisory gate$/    name: dependency advisory gate\
    continue-on-error: true/' "$TMP_DIR/advisories-soft.yml"
if workflow_compliant "$TMP_DIR/advisories-soft.yml"; then
  fail "continue-on-error advisories job was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/advisories-narrowed.yml"
sed -i.bak 's#run: python3 scripts/check_advisories.py$#run: python3 scripts/check_advisories.py --only ledger#' "$TMP_DIR/advisories-narrowed.yml"
if workflow_compliant "$TMP_DIR/advisories-narrowed.yml"; then
  fail "narrowed advisory gate (--only) was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/advisories-no-negative-control.yml"
sed -i.bak '/test_advisory_gate.sh --online/d' "$TMP_DIR/advisories-no-negative-control.yml"
if workflow_compliant "$TMP_DIR/advisories-no-negative-control.yml"; then
  fail "advisory lane without negative controls was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/advisories-osv-no-checksum.yml"
sed -i.bak '/OSV_SHA256}  /d' "$TMP_DIR/advisories-osv-no-checksum.yml"
if workflow_compliant "$TMP_DIR/advisories-osv-no-checksum.yml"; then
  fail "osv-scanner install without checksum was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/advisories-osv-unpinned.yml"
sed -i.bak 's/OSV_VERSION: 2.7.0/OSV_VERSION: latest/' "$TMP_DIR/advisories-osv-unpinned.yml"
if workflow_compliant "$TMP_DIR/advisories-osv-unpinned.yml"; then
  fail "unpinned osv-scanner version was accepted"
fi

# --- #4696: structure mutants. The Node lane is split per tree, the gate-script
# fixtures are a path-selected job, and the gate cross-checks every one of them.
# Each deletion below removes exactly one line inside one job and must turn the
# static contract red: a check that can silently stop running is what this file
# exists to prevent. (A control — the unmutated workflow — was accepted above.)
mutate_in_job() { # <name> <job> <exact line to delete>
  awk -v marker="  $2:" -v target="$3" '
    $0 == marker { active = 1; print; next }
    active && $0 ~ /^  [[:alnum:]_-]+:$/ { active = 0 }
    active && $0 == target { next }
    { print }
  ' "$WORKFLOW" > "$TMP_DIR/$1.yml"
  if cmp -s "$WORKFLOW" "$TMP_DIR/$1.yml"; then
    fail "$1 mutation did not apply (anchor line changed): $3"
  fi
  if workflow_compliant "$TMP_DIR/$1.yml"; then
    fail "$1 was accepted"
  fi
}

for gate_dependency in policy node_core node_web node_mobile; do
  mutate_in_job "gate-drops-$gate_dependency" gate "      - $gate_dependency"
done
# shellcheck disable=SC2016 # Literal workflow shell lines, not expansions.
{
  mutate_in_job gate-ignores-policy gate '          require_optional_lane "$POLICY_SELECTED" "$POLICY_RESULT" policy'
  mutate_in_job gate-ignores-node-core gate '          require_optional_lane "$NODE_SELECTED" "$NODE_CORE_RESULT" node_core'
  mutate_in_job gate-ignores-node-web gate '          require_optional_lane "$NODE_SELECTED" "$NODE_WEB_RESULT" node_web'
  mutate_in_job gate-ignores-node-mobile gate '          require_optional_lane "$NODE_SELECTED" "$NODE_MOBILE_RESULT" node_mobile'
}
for fixture in \
  test_track_alignment_guard test_pr_ci_guardrails test_github_track_guardrails \
  test_policy_integrity_gate test_trusted_policy_runner test_ghcr_notice_bundle; do
  mutate_in_job "policy-drops-$fixture" policy "          scripts/tests/${fixture}.sh"
done
mutate_in_job policy-unconditional policy "    if: needs.changes.outputs.policy == 'true'"
mutate_in_job stale-check-dropped alignment '        run: scripts/check_ghcr_notice_bundle.sh --stale-only'
mutate_in_job node-core-no-license-gate node_core '        run: node scripts/check_npm_licenses.mjs'
mutate_in_job node-core-no-typecheck node_core '        run: npm run typecheck --workspace @momo/core'
mutate_in_job node-core-no-test node_core '        run: npm run test --workspace @momo/core'
mutate_in_job node-web-no-typecheck node_web '        run: npm --prefix clients/web run typecheck'
mutate_in_job node-web-no-test node_web '        run: npm --prefix clients/web run test'
mutate_in_job node-web-no-root-install node_web '        run: npm ci'
mutate_in_job changes-no-theme-bundle-output changes '      theme_bundle: ${{ steps.filter.outputs.theme_bundle }}'
mutate_in_job node-web-no-theme-bundle-if node_web "        if: needs.changes.outputs.theme_bundle == 'true'"
mutate_in_job node-web-no-theme-bundle-cwd node_web '        working-directory: clients/web'
mutate_in_job node-web-no-theme-bundle-build node_web '          ./node_modules/.bin/vite build'
mutate_in_job node-web-no-theme-bundle-gate node_web '          node gates/gate-theme-bundle.mjs'
mutate_in_job node-mobile-no-typecheck node_mobile '        run: npm --prefix clients/mobile run typecheck'
mutate_in_job node-mobile-no-test node_mobile '        run: npm --prefix clients/mobile run test'
mutate_in_job node-mobile-no-root-install node_mobile '        run: npm ci'

mutate_in_job policy-no-needs policy '    needs: changes'
for node_job_name in node_core node_web node_mobile; do
  mutate_in_job "$node_job_name-unconditional" "$node_job_name" "    if: needs.changes.outputs.node == 'true'"
  mutate_in_job "$node_job_name-no-needs" "$node_job_name" '    needs: changes'
done
# shellcheck disable=SC2016 # Literal workflow shell lines, not expansions.
{
  mutate_in_job gate-ignores-rust gate '          require_optional_lane "$RUST_SELECTED" "$RUST_RESULT" rust'
  # The security pack is a required lane too: dropping it from `needs`, from the
  # env, or from the selection cross-check each lets it fail (or never run) unseen.
  mutate_in_job gate-drops-security-pack gate '      - security_pack'
  mutate_in_job gate-ignores-security-pack gate '          require_optional_lane "$RUST_SELECTED" "$SECURITY_PACK_RESULT" security_pack'
  mutate_in_job gate-security-pack-result-unset gate '      SECURITY_PACK_RESULT: ${{ needs.security_pack.result }}'
}

insert_after_in_job() { # <name> <job> <anchor line> <inserted line>
  awk -v marker="  $2:" -v anchor="$3" -v ins="$4" '
    $0 == marker { active = 1 }
    active && $0 ~ /^  [[:alnum:]_-]+:$/ && $0 != marker { active = 0 }
    { print }
    active && $0 == anchor { print ins }
  ' "$WORKFLOW" > "$TMP_DIR/$1.yml"
  if cmp -s "$WORKFLOW" "$TMP_DIR/$1.yml"; then
    fail "$1 mutation did not apply (anchor line changed): $3"
  fi
  if workflow_compliant "$TMP_DIR/$1.yml"; then
    fail "$1 was accepted"
  fi
}
mutate_sed() { # <name> <sed expression>
  sed "$2" "$WORKFLOW" > "$TMP_DIR/$1.yml"
  if cmp -s "$WORKFLOW" "$TMP_DIR/$1.yml"; then
    fail "$1 mutation did not apply (anchor text changed)"
  fi
  if workflow_compliant "$TMP_DIR/$1.yml"; then
    fail "$1 was accepted"
  fi
}
insert_after_in_job alignment-has-needs alignment '    name: canonical track alignment' '    needs: changes'
insert_after_in_job policy-soft policy '    name: 정책 회귀 fixtures' '    continue-on-error: true'
insert_after_in_job node-web-soft node_web '    name: TS web — 타입체크 + 단위 시험' '    continue-on-error: true'
# The trusted checker must come from main, never from the PR's own tree.
mutate_sed alignment-checker-from-pr 's#git show "origin/main:scripts/check_track_alignment.sh"#git show "HEAD:scripts/check_track_alignment.sh"#'
# The gate's own selection mapping and its two always-required results.
mutate_sed policy-selection-mapped-to-rust 's/POLICY_SELECTED: \${{ needs.changes.outputs.policy }}/POLICY_SELECTED: ${{ needs.changes.outputs.rust }}/'
mutate_sed rust-selection-mapped-to-node 's/      RUST_SELECTED: \${{ needs.changes.outputs.rust }}/      RUST_SELECTED: ${{ needs.changes.outputs.node }}/'
# Each *_RESULT env var reads its own job: wiring one to a neighbour's result keeps
# the job in `needs` and its require_optional_lane line in place, yet lets that job
# fail unseen. One mutant per variable (<VAR>:<own job>:<neighbour job>).
for wiring in \
  CHANGES_RESULT:changes:alignment ALIGNMENT_RESULT:alignment:changes GITLEAKS_RESULT:gitleaks:changes \
  ADVISORIES_RESULT:advisories:changes POLICY_RESULT:policy:alignment RUST_RESULT:rust:changes \
  SECURITY_PACK_RESULT:security_pack:rust NODE_CORE_RESULT:node_core:node_web \
  NODE_WEB_RESULT:node_web:node_core NODE_MOBILE_RESULT:node_mobile:node_core; do
  IFS=: read -r wired_var wired_job wired_other <<<"$wiring"
  mutate_sed "gate-${wired_var}-read-from-${wired_other}" \
    "s/      ${wired_var}: \\\${{ needs.${wired_job}.result }}/      ${wired_var}: \\\${{ needs.${wired_other}.result }}/"
done
# shellcheck disable=SC2016 # Literal workflow shell lines, not expansions.
{
  mutate_sed changes-result-optional '/test "$CHANGES_RESULT" = success/d'
  mutate_sed alignment-result-optional '/test "$ALIGNMENT_RESULT" = success/d'
}
mutate_sed gate-message-changed 's#lane selection/result mismatch:#lane mismatch:#'

# The node-lane bandages stay retired one by one (#1635): each string alone is red.
# (The `run:` line stays byte-identical here, so only the string guard can see it.)
insert_after_in_job mobile-path-ignore-env node_mobile '      - name: test — clients/mobile (jest)' '        env:\n          JEST_ARGS: --testPathIgnorePatterns=flaky'
insert_after_in_job mobile-name-filter-env node_mobile '      - name: test — clients/mobile (jest)' '        env:\n          SKIP_SUITE: inboxApproval'
# The retired web-legacy contract lane may not come back through the gate either.
awk '{ print } $0 == "      - node_mobile" { print "      - contract" }' "$WORKFLOW" > "$TMP_DIR/gate-needs-contract.yml"
if cmp -s "$WORKFLOW" "$TMP_DIR/gate-needs-contract.yml"; then
  fail "gate-needs-contract mutation did not apply"
fi
if workflow_compliant "$TMP_DIR/gate-needs-contract.yml"; then
  fail "a gate that needs the retired contract lane was accepted"
fi

# The always-on repo-state check must not become path-selected, and a lane must
# not quietly lose its selection condition.
awk '{ print } $0 == "    name: canonical track alignment" { print "    if: needs.changes.outputs.policy == '\''true'\''" }' \
  "$WORKFLOW" > "$TMP_DIR/alignment-conditional.yml"
if cmp -s "$WORKFLOW" "$TMP_DIR/alignment-conditional.yml"; then
  fail "alignment-conditional mutation did not apply"
fi
if workflow_compliant "$TMP_DIR/alignment-conditional.yml"; then
  fail "a path-selected alignment job was accepted"
fi
# A leftover single `node` dependency would wait on a job nobody defines.
awk '{ print } $0 == "      - node_mobile" { print "      - node" }' "$WORKFLOW" > "$TMP_DIR/gate-needs-node.yml"
if cmp -s "$WORKFLOW" "$TMP_DIR/gate-needs-node.yml"; then
  fail "gate-needs-node mutation did not apply"
fi
if workflow_compliant "$TMP_DIR/gate-needs-node.yml"; then
  fail "a gate that still needs the removed node job was accepted"
fi

# Execute the exact embedded classifier with a fake GitHub API. These fixtures
# prove behavior, rather than only asserting that policy-looking strings exist.
FILTER_SCRIPT="$TMP_DIR/change-filter.sh"
extract_change_filter "$WORKFLOW" > "$FILTER_SCRIPT"
[ -s "$FILTER_SCRIPT" ] || fail "could not extract changed-files classifier"

FAKE_BIN="$TMP_DIR/fake-bin"
mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/gh" <<'FAKE_GH'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  *'/files?per_page=100'*) cat "$FAKE_GH_FILES" ;;
  *'/pulls/'*) cat "$FAKE_GH_METADATA" ;;
  *) echo "unexpected fake gh invocation: $*" >&2; exit 64 ;;
esac
FAKE_GH
chmod +x "$FAKE_BIN/gh"

assert_filter_fixture() {
  local name="$1"
  local metadata_json="$2"
  local pages_json="$3"
  local expected_rust="$4"
  local expected_node="$5"
  local expected_policy="${6:-}"
  local expected_theme_bundle="${7:-}"
  local fixture_dir="$TMP_DIR/fixture-$name"
  local key actual expected node_actual theme_actual

  mkdir -p "$fixture_dir/runner"
  printf '%s\n' "$metadata_json" > "$fixture_dir/metadata.json"
  printf '%s\n' "$pages_json" > "$fixture_dir/pages.json"
  : > "$fixture_dir/output"

  # `bash -e` is what Actions runs for a `run:` step without `shell:`; the script's
  # own `set -uo pipefail` adds -u and pipefail but does not switch -e off.
  if ! PATH="$FAKE_BIN:$PATH" \
    FAKE_GH_METADATA="$fixture_dir/metadata.json" \
    FAKE_GH_FILES="$fixture_dir/pages.json" \
    GITHUB_OUTPUT="$fixture_dir/output" \
    RUNNER_TEMP="$fixture_dir/runner" \
    GH_TOKEN=test REPO=example/oort PR=42 \
    bash -e "$FILTER_SCRIPT" > "$fixture_dir/log" 2>&1; then
    # The log starts with the changed-path list (up to 2,999 lines for the big-PR
    # fixtures) and ends with the reason, so show the tail.
    tail -n 40 "$fixture_dir/log" | sed 's/^/[classifier] /' >&2
    fail "$name classifier fixture exited non-zero"
  fi

  node_actual="$(awk -F= '$1 == "node" { value = $2 } END { print value }' "$fixture_dir/output")"
  for key in rust node; do
    actual="$(awk -F= -v key="$key" '$1 == key { value = $2 } END { print value }' "$fixture_dir/output")"
    case "$key" in
      rust) expected="$expected_rust" ;;
      node) expected="$expected_node" ;;
    esac
    # `any` = this fixture only asserts another lane (the policy-lane row probes).
    [ "$expected" = any ] && continue
    [ "$actual" = "$expected" ] \
      || fail "$name expected $key=$expected, got ${actual:-<empty>}"
  done
  # #4696: the policy lane (gate-script regression fixtures) must be emitted, and a
  # Rust-lane PR always runs it too (test_pr_ci_guardrails.sh reads the Rust
  # sources). An explicit expectation, when given, is exact.
  actual="$(awk -F= '$1 == "policy" { value = $2 } END { print value }' "$fixture_dir/output")"
  case "$actual" in
    true|false) ;;
    *) fail "$name classifier emitted no policy lane (got ${actual:-<empty>})" ;;
  esac
  if [ "$expected_rust" = true ] && [ "$actual" != true ]; then
    fail "$name selected the rust lane but not the policy lane"
  fi
  if [ -n "$expected_policy" ] && [ "$actual" != "$expected_policy" ]; then
    fail "$name expected policy=$expected_policy, got $actual"
  fi
  # #6529: theme_bundle must always be emitted and stay a subset of node (the check
  # runs as a conditional step inside node_web, so theme_bundle=true with node=false
  # would silently skip the check).
  theme_actual="$(awk -F= '$1 == "theme_bundle" { value = $2 } END { print value }' "$fixture_dir/output")"
  case "$theme_actual" in
    true|false) ;;
    *) fail "$name classifier emitted no theme_bundle lane (got ${theme_actual:-<empty>})" ;;
  esac
  if [ "$theme_actual" = true ] && [ "$node_actual" != true ]; then
    fail "$name selected theme_bundle=true without node=true (node_web would be skipped)"
  fi
  if [ -n "$expected_theme_bundle" ] && [ "$theme_actual" != "$expected_theme_bundle" ]; then
    fail "$name expected theme_bundle=$expected_theme_bundle, got $theme_actual"
  fi
  if grep -Eq '^(contract)=' "$fixture_dir/output"; then
    fail "$name classifier still emitted a contract lane"
  fi
}

# A rename out of server-rust must still select Rust from previous_filename.
assert_filter_fixture rename-source \
  '{"changed_files":1}' \
  '[[{"filename":"docs/renamed.md","previous_filename":"server-rust/Cargo.toml","status":"renamed"}]]' \
  true false

# Rust tests read docs/api files outside server-rust (#4042). An openapi-only
# change must turn the cargo lane on; the same for a golden or vectors file.
assert_filter_fixture openapi-only \
  '{"changed_files":1}' \
  '[[{"filename":"docs/api/openapi.yaml","status":"modified"}]]' \
  true false
assert_filter_fixture api-golden-only \
  '{"changed_files":1}' \
  '[[{"filename":"docs/api/command-suggest-settings-open.golden.json","status":"modified"}]]' \
  true false
assert_filter_fixture api-vectors-only \
  '{"changed_files":1}' \
  '[[{"filename":"docs/api/human-control-signing-v4.vectors.json","status":"modified"}]]' \
  true false
assert_filter_fixture api-vector-singular \
  '{"changed_files":1}' \
  '[[{"filename":"docs/api/refresh-proof.vector.json","status":"modified"}]]' \
  true false
# A neighbouring docs file Rust never reads stays out of the cargo lane.
assert_filter_fixture api-neighbour-doc \
  '{"changed_files":1}' \
  '[[{"filename":"docs/api/notes.md","status":"modified"}]]' \
  false false

# Metadata says two files but pagination returned one: uncertainty runs all.
assert_filter_fixture incomplete-pages \
  '{"changed_files":2}' \
  '[[{"filename":"docs/only-one.md","status":"modified"}]]' \
  true true true

# Duplicate rows cannot masquerade as a complete two-file response.
assert_filter_fixture duplicate-pages \
  '{"changed_files":2}' \
  '[[{"filename":"docs/same.md"},{"filename":"docs/same.md"}]]' \
  true true true

# The API's documented maximum is ambiguous even before listing pages.
assert_filter_fixture api-cap \
  '{"changed_files":3000}' \
  '[[{"filename":"docs/not-consulted.md"}]]' \
  true true true
grep -Fq '3,000-file API cap is ambiguous' "$TMP_DIR/fixture-api-cap/log" \
  || fail "3,000-file fixture did not take the explicit cap fallback"

# A successful HTTP response with the wrong schema is still unknown, not empty.
assert_filter_fixture malformed-metadata \
  '{"changed_files":"2"}' \
  '[[{"filename":"docs/not-consulted.md"}]]' \
  true true true

assert_filter_fixture malformed-pages \
  '{"changed_files":1}' \
  '[[{"filename":17,"status":"modified"}]]' \
  true true true

# The node lane is not under test here; this only keeps its expectation honest.
node_expected_for() {
  case "$1" in
    clients/web/*|clients/mobile/*|packages/*|server/Fixtures/*) echo true ;;
    *) echo false ;;
  esac
}

# --- #4055: every file Rust reads outside its own tree must select the cargo lane.
# Derived half: pr_ci_rust_external_inputs.py scans the Rust sources for
# include_str!/include_bytes!/include! and CARGO_MANIFEST_DIR paths, so a NEW
# reference to a file outside server-rust/ and src-tauri/ turns this red until
# the rust filter covers it. A directory target is probed with a new file in it.
RUST_INPUTS="$(python3 "$SCRIPT_DIR/pr_ci_rust_external_inputs.py" "$REPO_ROOT")" \
  || fail "pr_ci_rust_external_inputs.py failed"
# The scanner must not go blind: these references exist today and must be seen.
for anchor in \
  'server/Migrations/080_hosted_agent_doorbell.sql' \
  'server/Fixtures/plugin-manifests/github.json' \
  'packages/momo-core/src/lib/http.ts' \
  'docs/api/human-control-signing.vectors.json' \
  'docs/SELF_HOST_AGENT.md' \
  'infra/rust/sql/' \
  'infra/centrifugo.json' \
  'server/Fixtures/plugin-wire/' \
  'packages/momo-core/src/features/timeline/' \
  'clients/web/src/features/settings/settingsNav.ts'; do
  grep -Fxq "$anchor" <<<"$RUST_INPUTS" \
    || fail "rust input scanner no longer reports $anchor"
done
rust_input_count=0
while IFS= read -r rust_input; do
  [ -n "$rust_input" ] || continue
  probe="$rust_input"
  case "$rust_input" in */) probe="${rust_input}new-file.probe" ;; esac
  rust_input_count=$((rust_input_count + 1))
  assert_filter_fixture "rust-input-$(printf '%s' "$rust_input" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "[[{\"filename\":\"$probe\",\"status\":\"modified\"}]]" \
    true "$(node_expected_for "$probe")"
done <<<"$RUST_INPUTS"
[ "$rust_input_count" -ge 20 ] || fail "only $rust_input_count rust inputs found"

# Pinned floor: the filter may widen, never narrow. These stay covered even if
# the Rust reference that motivated them is later deleted.
for pinned in \
  docs/api/openapi.yaml \
  docs/api/work-instruction.golden.json \
  docs/api/human-control-signing-v4.vectors.json \
  server/Migrations/080_hosted_agent_doorbell.sql \
  server/Fixtures/plugin-manifests/drive.json \
  packages/momo-core/src/lib/http.ts \
  clients/web/src/lib/session.ts \
  clients/web/src/features/settings/settingsNav.ts \
  packages/momo-core/src/features/ai/aiHubModel.ts \
  packages/momo-core/src/features/timeline/completionReport.ts \
  server/Fixtures/plugin-wire/mutation-new.json \
  infra/prod/centrifugo.prod.json \
  infra/rust/sql/new.sql; do
  assert_filter_fixture "pinned-$(printf '%s' "$pinned" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "[[{\"filename\":\"$pinned\",\"status\":\"modified\"}]]" \
    true "$(node_expected_for "$pinned")"
done
# Neighbours Rust never reads stay out (the filter must not become match-all).
for neighbour in \
  docs/README.md \
  docs/api/notes.md \
  packages/momo-core/src/lib/api.ts \
  clients/web/src/lib/other.ts \
  scripts/desktop/other.sh \
  server/other.txt \
  infra/other.yml \
  infra/rust/docker-compose.rust.yml \
  clients/mobile/src/x.ts \
  clients/web/src/features/settings/other.ts \
  packages/momo-core/src/lib/http.ts.bak; do
  assert_filter_fixture "neighbour-$(printf '%s' "$neighbour" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "[[{\"filename\":\"$neighbour\",\"status\":\"modified\"}]]" \
    false "$(node_expected_for "$neighbour")"
done

# --- #4696: the policy lane. policy=true is a superset of rust=true, plus every
# path whose change should run the six gate-script regression fixtures. The
# neighbours none of them read stay out: a web, phone or docs-only PR skips the
# ~2 minutes, which is the point of the lane. The expectations are written per
# path (rust node policy), so a drift in any one lane regex is visible.
assert_policy_lane() { # <changed path> <rust> <node> <policy>
  assert_filter_fixture "lane-$(printf '%s' "$1" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "[[{\"filename\":\"$1\",\"status\":\"modified\"}]]" \
    "$2" "$3" "$4"
}
assert_policy_lane scripts/new_gate.sh false false true
assert_policy_lane scripts/tests/test_new_gate.sh false false true
assert_policy_lane scripts/tests/fixtures/policy-integrity/case.json false false true
assert_policy_lane scripts/check_npm_licenses.mjs false true true
assert_policy_lane .github/workflows/security-nightly.yml false false true
assert_policy_lane .github/labels.json false false true
assert_policy_lane .github/ISSUE_TEMPLATE/chore.md false false true
assert_policy_lane REVIEW.md false false true
assert_policy_lane AGENTS.md false false true
assert_policy_lane CONTRIBUTING.md false false true
assert_policy_lane deny.toml true false true
assert_policy_lane osv-scanner.toml false false true
assert_policy_lane docs/security/claims.yaml false false true
assert_policy_lane docs/GITHUB_OPS.md false false true
assert_policy_lane docs/LOCAL_PR_GATE.md false false true
assert_policy_lane docs/TRACKS.md false false true
assert_policy_lane docs/adr/0153-ci-stack-selfhosted-runners.md false false true
# The direct-copy ledger's seal and counting rules (#5589): a node file and a policy file.
assert_policy_lane packages/momo-core/src/i18n/tooling/direct-copy.mjs false true true
assert_policy_lane packages/momo-core/src/i18n/tooling/direct-copy-baseline.json false true false
# A Rust-lane PR runs the policy fixtures too: test_pr_ci_guardrails.sh scans the
# Rust sources for files read from outside the tree, and test_ghcr_notice_bundle.sh
# copies legal/generated/spdx-texts.
assert_policy_lane server-rust/crates/momo-wire/src/lib.rs true false true
assert_policy_lane clients/desktop/src-tauri/src/main.rs true false true
assert_policy_lane legal/generated/spdx-texts/MIT.txt true false true
assert_policy_lane server/Migrations/999_new.sql true false true
assert_policy_lane docs/api/openapi.yaml true false true
# Neighbours none of the six fixtures read: skipped.
assert_policy_lane clients/web/src/App.tsx false true false
assert_policy_lane clients/mobile/src/App.tsx false true false
assert_policy_lane packages/momo-core/src/lib/api.ts false true false
assert_policy_lane docs/README.md false false false
assert_policy_lane docs/api/notes.md false false false
assert_policy_lane docs/adr/0214-security-claims-need-tests.md false false false
assert_policy_lane README.md false false false
assert_policy_lane CHANGELOG.md false false false
assert_policy_lane infra/other.yml false false false
# A rename out of a policy path still selects the policy lane.
assert_filter_fixture policy-rename-source \
  '{"changed_files":1}' \
  '[[{"filename":"docs/renamed.md","previous_filename":"scripts/old_gate.sh","status":"renamed"}]]' \
  false false true

# Each way the classifier can lose the policy lane must turn these fixtures red.
expect_filter_red() { # <classifier script> <assert_filter_fixture args...>
  local script="$1"
  shift
  if ( FILTER_SCRIPT="$script"; assert_filter_fixture "$@" ) >/dev/null 2>&1; then
    fail "a mutated classifier was accepted: $*"
  fi
}
mutated_classifier() { # <name> <sed expression> -> path of the extracted classifier
  sed "$2" "$WORKFLOW" > "$TMP_DIR/$1.yml"
  if cmp -s "$WORKFLOW" "$TMP_DIR/$1.yml"; then
    echo "$1 mutation did not apply (anchor text changed)" >&2
    return 1
  fi
  extract_change_filter "$TMP_DIR/$1.yml" > "$TMP_DIR/$1-filter.sh"
  [ -s "$TMP_DIR/$1-filter.sh" ] || return 1
  printf '%s\n' "$TMP_DIR/$1-filter.sh"
}
one_file_pr() { # <path> -> pages json
  printf '[[{"filename":"%s","status":"modified"}]]' "$1"
}
mutant="$(mutated_classifier policy-lane-lost-osv 's/osv-scanner\\\.toml\$|//')" \
  || fail "policy-lane-lost-osv"
expect_filter_red "$mutant" mutant-osv '{"changed_files":1}' "$(one_file_pr osv-scanner.toml)" false false true
mutant="$(mutated_classifier policy-lane-lost-review 's/|REVIEW\\\.md\$//')" \
  || fail "policy-lane-lost-review"
expect_filter_red "$mutant" mutant-review '{"changed_files":1}' "$(one_file_pr REVIEW.md)" false false true
mutant="$(mutated_classifier policy-lane-lost-github 's#|\\\.github/|REVIEW#|REVIEW#')" \
  || fail "policy-lane-lost-github"
expect_filter_red "$mutant" mutant-github '{"changed_files":1}' "$(one_file_pr .github/workflows/security-nightly.yml)" false false true
mutant="$(mutated_classifier policy-lane-ignores-rust 's/^          policy="\$rust"$/          policy=false/')" \
  || fail "policy-lane-ignores-rust"
expect_filter_red "$mutant" mutant-rust-only '{"changed_files":1}' "$(one_file_pr server-rust/crates/momo-wire/src/lib.rs)" true false true
mutant="$(mutated_classifier policy-lane-unknown-state '/^              echo "policy=true"$/d')" \
  || fail "policy-lane-unknown-state"
expect_filter_red "$mutant" mutant-unknown '{"changed_files":2}' '[[{"filename":"docs/only-one.md","status":"modified"}]]' true true true

# --- #6529 (#6501 follow-up): theme_bundle conditional step in node_web ---
# Positive controls: core theme engine, web theme runtime/appearance/theme-file-card,
# gate script, Vite/package config, and pr-ci.yml itself all turn theme_bundle on
# (and are inside node=true). Negative controls: unrelated web/core/mobile/docs/rust
# changes stay false so ordinary PRs pay 0 extra seconds.
assert_theme_bundle_lane() { # <changed path> <node> <theme_bundle>
  assert_filter_fixture "theme-bundle-$(printf '%s' "$1" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "$(one_file_pr "$1")" \
    any "$2" '' "$3"
}
for theme_path in \
  packages/momo-core/src/design/derive.ts \
  packages/momo-core/src/design/userThemeDerive.ts \
  packages/momo-core/src/design/themeCatalog.generated.ts \
  packages/momo-core/src/design/themeFileVerdict.ts \
  clients/web/src/design/themes/applyDerived.ts \
  clients/web/src/design/themes/derivedApplier.ts \
  clients/web/src/design/theme.ts \
  clients/web/src/design/themeCache.ts \
  clients/web/src/design/userThemes.ts \
  clients/web/src/design/userThemesWrite.ts \
  clients/web/src/main.tsx \
  clients/web/src/features/settings/AppearanceSection.tsx \
  clients/web/src/features/settings/appearance/ThemeGallery.tsx \
  clients/web/src/features/settings/appearance/ThisSettingBody.tsx \
  clients/web/src/features/settings/shell/ThemePreviewCard.tsx \
  clients/web/src/features/timeline/ThemeFileCard.tsx \
  clients/web/src/features/timeline/ThemeFileCardBody.tsx \
  clients/web/gates/gate-theme-bundle.mjs \
  clients/web/vite.config.ts \
  clients/web/package.json \
  clients/web/package-lock.json \
  .github/workflows/pr-ci.yml; do
  assert_theme_bundle_lane "$theme_path" true true
done
for non_theme_path in \
  clients/web/src/App.tsx \
  clients/web/src/features/chat/ChatShell.tsx \
  clients/web/src/features/settings/SettingsPage.tsx \
  clients/web/gates/gate-shell-layout.mjs \
  packages/momo-core/src/lib/api.ts \
  clients/mobile/src/App.tsx; do
  assert_theme_bundle_lane "$non_theme_path" true false
done
assert_theme_bundle_lane docs/README.md false false
assert_theme_bundle_lane server-rust/crates/momo-wire/src/lib.rs false false
# Rename out of a theme path still triggers theme_bundle=true.
assert_filter_fixture theme-bundle-rename-source \
  '{"changed_files":1}' \
  '[[{"filename":"docs/moved.md","previous_filename":"clients/web/src/features/settings/appearance/ThemeTile.tsx","status":"renamed"}]]' \
  false true false true
# Uncertain/fallback paths must turn theme_bundle=true (fail-open to running the check).
assert_filter_fixture theme-bundle-incomplete-pages \
  '{"changed_files":2}' \
  '[[{"filename":"docs/only-one.md","status":"modified"}]]' \
  true true true true

mutant="$(mutated_classifier theme-bundle-lost-core-design 's#packages/momo-core/src/design/|##')" \
  || fail "theme-bundle-lost-core-design"
expect_filter_red "$mutant" mutant-theme-core '{"changed_files":1}' "$(one_file_pr packages/momo-core/src/design/derive.ts)" any true '' true
mutant="$(mutated_classifier theme-bundle-lost-web-appearance 's#|clients/web/src/features/settings/appearance/##')" \
  || fail "theme-bundle-lost-web-appearance"
expect_filter_red "$mutant" mutant-theme-appearance '{"changed_files":1}' "$(one_file_pr clients/web/src/features/settings/appearance/ThemeGallery.tsx)" any true '' true
mutant="$(mutated_classifier theme-bundle-lost-gate 's#|clients/web/gates/gate-theme-bundle\\\.mjs\$##')" \
  || fail "theme-bundle-lost-gate"
expect_filter_red "$mutant" mutant-theme-gate '{"changed_files":1}' "$(one_file_pr clients/web/gates/gate-theme-bundle.mjs)" any true '' true
mutant="$(mutated_classifier theme-bundle-lost-main 's#|clients/web/src/main\\\.tsx\$##')" \
  || fail "theme-bundle-lost-main"
expect_filter_red "$mutant" mutant-theme-main '{"changed_files":1}' "$(one_file_pr clients/web/src/main.tsx)" any true '' true
mutant="$(mutated_classifier theme-bundle-lost-lockfile 's#|clients/web/package-lock\\\.json\$##')" \
  || fail "theme-bundle-lost-lockfile"
expect_filter_red "$mutant" mutant-theme-lockfile '{"changed_files":1}' "$(one_file_pr clients/web/package-lock.json)" any true '' true
mutant="$(mutated_classifier theme-bundle-unknown-state '/^              echo "theme_bundle=true"$/d')" \
  || fail "theme-bundle-unknown-state"
expect_filter_red "$mutant" mutant-theme-unknown '{"changed_files":2}' '[[{"filename":"docs/only-one.md","status":"modified"}]]' true true true true

# --- #6572 (#6529 검수 후속): 구조적 부분집합 불변식(theme_bundle ⊂ node) + 단계 단위 배선 단정 ---
# (1) 자료 픽스처만으로는 theme_bundle 정규식에 node 밖 앞머리가 섞여 들어오는 드리프트를 놓칠 수 있다.
#     실제 워크플로의 changes.steps[id=filter]에서 node·theme_bundle 정규식을 파싱해,
#     theme_bundle의 모든 최상위 대안이 구조적으로 node 정규식 안에 드는지 증명한다.
# (2) node_web 잡 전체 문자열 grep만으로는 if / working-directory / vite build / gate-theme-bundle.mjs가
#     서로 다른 단계로 흩어지거나 순서가 뒤바뀌는 드리프트를 놓칠 수 있다.
#     YAML 파서로 node_web의 steps 배열을 단계 단위로 읽어 넷이 같은 한 단계에 순서대로 붙었는지 단정한다.
command -v ruby >/dev/null 2>&1 || fail "ruby 가 필요해요(theme_bundle 구조·단계 단정 YAML 검사기)"
read -r -d '' THEME_BUNDLE_CONTRACT_RB <<'RUBY' || true
require 'yaml'

pr_path = ARGV[0]
pr = YAML.load_file(pr_path)
errs = []

META_CHARS = '.^$*+?()[]{}|'

def split_anchored_alternation(pat, label, errs)
  unless pat.start_with?('^(') && pat.end_with?(')')
    errs << "theme_bundle 구조: #{label} 정규식이 ^(...) 형태가 아니에요: #{pat.inspect}"
    return nil
  end
  body = pat[2...-1]
  alts = []
  cur = +''
  depth = 1
  in_class = false
  i = 0
  while i < body.length
    ch = body[i]
    if ch == '\\'
      if i + 1 >= body.length
        errs << "theme_bundle 구조: #{label} 정규식이 백슬래시로 끝나요"
        return nil
      end
      cur << ch << body[i + 1]
      i += 2
      next
    end
    if in_class
      in_class = false if ch == ']'
      cur << ch
      i += 1
      next
    end
    case ch
    when '['
      in_class = true
      cur << ch
    when '('
      depth += 1
      cur << ch
    when ')'
      depth -= 1
      if depth == 0
        errs << "theme_bundle 구조: #{label} 정규식이 최상위 ^(...) 밖으로 빠져나갔어요: #{pat.inspect}"
        return nil
      end
      cur << ch
    when '|'
      if depth == 1
        alts << cur
        cur = +''
      else
        cur << ch
      end
    else
      cur << ch
    end
    i += 1
  end
  if in_class || depth != 1
    errs << "theme_bundle 구조: #{label} 정규식의 괄호 또는 문자 클래스가 닫히지 않았어요: #{pat.inspect}"
    return nil
  end
  alts << cur
  alts
end

def analyze_ere_alt(alt)
  return { empty: true } if alt.empty?
  i = 0
  n = alt.length
  prefix = +''
  has_meta = false
  exact = false
  while i < n
    ch = alt[i]
    if ch == '\\'
      return { invalid: 'trailing backslash' } if i + 1 >= n
      nxt = alt[i + 1]
      if nxt =~ /[0-9a-zA-Z]/
        has_meta = true
        break
      end
      prefix << nxt
      i += 2
    elsif ch == '$' && i == n - 1
      exact = true
      i += 1
    elsif META_CHARS.include?(ch)
      prefix.chop! if %w[? * {].include?(ch) && !prefix.empty?
      has_meta = true
      break
    else
      prefix << ch
      i += 1
    end
  end
  { empty: false, prefix: prefix, exact: exact, has_meta: has_meta }
end

# (1) 구조적 부분집합: theme_bundle ⊂ node
change_steps = pr.dig('jobs', 'changes', 'steps')
filter_step = change_steps.is_a?(Array) ? change_steps.find { |st| st.is_a?(Hash) && st['id'] == 'filter' } : nil
if filter_step.nil?
  errs << 'theme_bundle 구조: changes 잡에 id: filter 단계가 없어요'
else
  filter_code = filter_step['run'].to_s.lines.reject { |l| l.lstrip.start_with?('#') }.join
  lanes = {}
  filter_code.scan(/lane_hit\s*(?:\\\n\s*)?'([^']+)'\s*(?:\\\n\s*)?&&\s*(\w+)=true/) do |pat, var|
    errs << "theme_bundle 구조: #{var} 레인의 lane_hit 이 두 번 이상 정의됐어요" if lanes.key?(var)
    lanes[var] = pat
  end
  node_pat = lanes['node']
  theme_pat = lanes['theme_bundle']
  if node_pat.nil? || theme_pat.nil?
    errs << "theme_bundle 구조: changes 필터에서 node 또는 theme_bundle 의 lane_hit 정규식을 찾지 못했어요(node=#{!node_pat.nil?}, theme_bundle=#{!theme_pat.nil?})"
  else
    node_alts = split_anchored_alternation(node_pat, 'node', errs)
    theme_alts = split_anchored_alternation(theme_pat, 'theme_bundle', errs)
    if node_alts && theme_alts
      errs << "theme_bundle 구조: theme_bundle 대안 수가 너무 적어요(#{theme_alts.length}개)" if theme_alts.length < 10
      node_re = Regexp.new(node_pat)
      theme_re = Regexp.new(theme_pat)
      node_prefixes = []
      node_exact = {}
      node_alts.each do |na|
        info = analyze_ere_alt(na)
        next if info[:empty] || info[:invalid] || info[:has_meta]
        if info[:exact]
          node_exact[info[:prefix]] = true
        else
          node_prefixes << info[:prefix]
        end
      end
      theme_alts.each do |ta|
        info = analyze_ere_alt(ta)
        if info[:empty] || info[:invalid]
          errs << "theme_bundle 부분집합 위반: 대안 #{ta.inspect} 를 해석할 수 없어요(#{info[:invalid] || 'empty'})"
          next
        end
        if !info[:has_meta] && info[:exact]
          sample = info[:prefix]
          struct_ok = node_exact.key?(sample) || node_prefixes.any? { |np| sample.start_with?(np) }
          regex_ok = node_re.match?(sample) && theme_re.match?(sample)
          unless struct_ok && regex_ok
            errs << "theme_bundle 부분집합 위반: 대안 '#{ta}'(경로 '#{sample}')이 node 정규식에 걸리지 않아요"
          end
        else
          struct_ok = !info[:prefix].empty? && node_prefixes.any? { |np| info[:prefix].start_with?(np) }
          regex_ok = true
          unless info[:has_meta]
            probe_a = "#{info[:prefix]}probe.ts"
            probe_b = "#{info[:prefix]}x"
            regex_ok = node_re.match?(probe_a) && node_re.match?(probe_b) && theme_re.match?(probe_a) && theme_re.match?(probe_b)
          end
          unless struct_ok && regex_ok
            errs << "theme_bundle 부분집합 위반: 대안 '#{ta}'이 node 정규식의 앞머리 안에 들지 않아요"
          end
        end
      end
    end
  end
end

# (2) 단계 단위 배선: node_web 의 같은 한 단계에 if / working-directory / vite build -> gate-theme-bundle.mjs
web_steps = pr.dig('jobs', 'node_web', 'steps')
if !web_steps.is_a?(Array) || web_steps.empty?
  errs << 'theme_bundle 단계: node_web 잡의 steps 를 찾지 못했어요'
else
  step_cmds = lambda do |st|
    st.is_a?(Hash) ? st['run'].to_s.lines.map(&:strip).reject { |l| l.empty? || l.start_with?('#') } : []
  end
  gate_steps = web_steps.select { |st| step_cmds.call(st).any? { |l| l.include?('gate-theme-bundle.mjs') } }
  build_steps = web_steps.select { |st| step_cmds.call(st).any? { |l| l.include?('vite build') } }
  if gate_steps.length != 1
    errs << "theme_bundle 단계: node_web 에 gate-theme-bundle.mjs 를 실행하는 단계가 정확히 1개여야 해요(현재 #{gate_steps.length}개)"
  else
    st = gate_steps.first
    cmds = step_cmds.call(st)
    if st['if'].to_s.strip != "needs.changes.outputs.theme_bundle == 'true'"
      errs << "theme_bundle 단계: gate-theme-bundle 단계의 if 조건이 어긋났어요(#{st['if'].inspect})"
    end
    if st['working-directory'].to_s.strip != 'clients/web'
      errs << "theme_bundle 단계: gate-theme-bundle 단계의 working-directory 가 clients/web 이 아니에요(#{st['working-directory'].inspect})"
    end
    build_idx = cmds.index('./node_modules/.bin/vite build')
    gate_idx = cmds.index('node gates/gate-theme-bundle.mjs')
    errs << 'theme_bundle 단계: 같은 단계에 ./node_modules/.bin/vite build 명령이 없어요' if build_idx.nil?
    errs << 'theme_bundle 단계: 같은 단계에 node gates/gate-theme-bundle.mjs 명령이 없어요' if gate_idx.nil?
    if build_idx && gate_idx && build_idx >= gate_idx
      errs << 'theme_bundle 단계: 같은 단계 안에서 vite build 가 gate-theme-bundle.mjs 보다 먼저 실행돼야 해요'
    end
    errs << "theme_bundle 단계: continue-on-error 를 쓰면 안 돼요(#{st['continue-on-error'].inspect})" if st.key?('continue-on-error')
    errs << 'theme_bundle 단계: 실패를 삼키는 || true 를 쓰면 안 돼요' if cmds.any? { |l| l =~ /\|\|\s*true\b/ }
    if build_steps.length != 1 || build_steps.first != st
      errs << "theme_bundle 단계: vite build 가 gate-theme-bundle.mjs 와 다른 단계에 따로 있어요(build 단계 #{build_steps.length}개)"
    end
  end
end

puts errs
exit(errs.empty? ? 0 : 1)
RUBY
theme_bundle_contract() { # <pr-ci.yml> -> 위반을 줄마다 stdout 에, 있으면 종료 1
  ruby -ryaml -e "$THEME_BUNDLE_CONTRACT_RB" -- "$1"
}
theme_bundle_contract "$WORKFLOW" > "$TMP_DIR/theme-bundle-contract-real.out" 2>&1 \
  || { sed 's/^/[theme-bundle-contract] /' "$TMP_DIR/theme-bundle-contract-real.out" >&2; fail "theme_bundle 구조 또는 단계 배선 계약이 어긋났어요"; }

TB_DIR="$TMP_DIR/theme-bundle-contract"
mkdir -p "$TB_DIR"
tb_mut() { # <이름> <기대 문구> <also_red_in_workflow_compliant: yes|no> <stdin→stdout 변이 명령…>
  local name="$1" want="$2" check_wc="$3" dst="$TB_DIR/$1.yml" out
  shift 3
  "$@" <"$WORKFLOW" >"$dst"
  cmp -s "$WORKFLOW" "$dst" && fail "theme-bundle-contract $name: 변이가 적용되지 않았어요(닻 문구가 바뀜)"
  if out="$(theme_bundle_contract "$dst" 2>&1)"; then
    fail "theme-bundle-contract $name: 변이가 통과했어요 — 검사기가 이 어긋남을 못 잡아요"
  fi
  grep -Fq -- "$want" <<<"$out" || fail "theme-bundle-contract $name: 다른 이유로 빨강이에요(기대 '$want') — $out"
  if [ "$check_wc" = yes ] && workflow_compliant "$dst"; then
    fail "theme-bundle-contract $name: workflow_compliant 가 단계 배선 변이를 통과시켰어요"
  fi
}
# 구조적 부분집합 변이: 웹 줄 밖 앞머리 · 웹 줄 밖 정확 파일 · $ 없는 루트 파일 · 형제 접두사 · 괄호 이탈
tb_mut tb-outside-prefix "theme_bundle 부분집합 위반: 대안 'docs/theme/'" no \
  sed "s#packages/momo-core/src/design/|#docs/theme/|packages/momo-core/src/design/|#"
tb_mut tb-outside-exact-file "theme_bundle 부분집합 위반: 대안 'server-rust/Cargo\\.toml\$'" no \
  sed "s#packages/momo-core/src/design/|#server-rust/Cargo\\\\.toml\$|packages/momo-core/src/design/|#"
tb_mut tb-unanchored-root-file "theme_bundle 부분집합 위반: 대안 'package\\.json'" no \
  sed "s#packages/momo-core/src/design/|#package\\\\.json|packages/momo-core/src/design/|#"
tb_mut tb-prefix-sibling-escape "theme_bundle 부분집합 위반: 대안 'clients/web-extra/'" no \
  sed "s#packages/momo-core/src/design/|#clients/web-extra/|packages/momo-core/src/design/|#"
tb_mut tb-regex-paren-escape "theme_bundle 구조: theme_bundle 정규식이 ^(...) 형태가 아니에요" no \
  sed "s#clients/web/package-lock\\\\.json\\\$|\\\\.github/workflows/pr-ci\\\\.yml\\\$)'#clients/web/package-lock\\\\.json\$|\\\\.github/workflows/pr-ci\\\\.yml\$)|docs/escape\\\\.md'#"
# 단계 단위 배선 변이: 잡 전체에는 4줄이 모두 남아 있지만 서로 다른 단계에 있거나 순서가 뒤바뀜
tb_mut tb-if-on-other-step "theme_bundle 단계: gate-theme-bundle 단계의 if 조건이 어긋났어요" yes \
  awk '
    $0 == "      - name: test — clients/web (vitest)" { print; print "        if: needs.changes.outputs.theme_bundle == '\''true'\''"; next }
    $0 == "        if: needs.changes.outputs.theme_bundle == '\''true'\''" { next }
    { print }
  '
tb_mut tb-cwd-on-other-step "theme_bundle 단계: gate-theme-bundle 단계의 working-directory 가 clients/web 이 아니에요" yes \
  awk '
    $0 == "      - name: test — clients/web (vitest)" { print; print "        working-directory: clients/web"; next }
    $0 == "        working-directory: clients/web" { next }
    { print }
  '
tb_mut tb-split-build-and-gate-steps "theme_bundle 단계: 같은 단계에 ./node_modules/.bin/vite build 명령이 없어요" yes \
  awk '
    $0 == "          ./node_modules/.bin/vite build" {
      print
      print "      - name: gate:theme-bundle split step"
      print "        if: needs.changes.outputs.theme_bundle == '\''true'\''"
      print "        working-directory: clients/web"
      print "        run: |"
      next
    }
    { print }
  '
tb_mut tb-reversed-command-order "theme_bundle 단계: 같은 단계 안에서 vite build 가 gate-theme-bundle.mjs 보다 먼저 실행돼야 해요" yes \
  awk '
    $0 == "          ./node_modules/.bin/vite build" { pending = $0; next }
    $0 == "          node gates/gate-theme-bundle.mjs" && pending != "" {
      print
      print pending
      pending = ""
      next
    }
    { print }
  '

# --- #4728: a big PR must not lose a lane, and a classifier fault is never "no match" ---
# The old lane lines were `printf '%s\n' "$files" | grep -Eq <pattern> && lane=true`.
# When grep matched an early line and exited, printf (still writing a list larger than
# the pipe buffer) died of SIGPIPE; pipefail turned that into a failed pipeline, so the
# `&&` never ran and every lane stayed false while the step still succeeded: rust, the
# security pack, node and policy were all skipped and the gate was green. These fixtures
# run the real classifier on big PRs whose FIRST path matches. The API cap (3,000) is
# handled earlier by `run_all` (fixture api-cap), so 2,999 is the largest list that
# reaches the matcher.
big_pr_pad="$(printf '%*s' 120 '' | tr ' ' p)"
big_pr_pages() { # <file count> <first path, or "" for a PR that matches no lane> -> REST pages of 100
  jq -cn --argjson n "$1" --arg first "$2" --arg pad "$big_pr_pad" '
    [ (if $first == "" then empty else $first end) ]
    + [ range(0; $n - (if $first == "" then 0 else 1 end))
        | "x-bulk/section-\(. / 100 | floor)/file-\(.)-\($pad).md" ]
    | map({filename: ., status: "modified"})
    | [ range(0; length; 100) as $i | .[$i:$i+100] ]'
}
# A fixture that is too small to fill two pipe buffers could not catch the old form.
[ "$(big_pr_pages 1000 NOTICE | jq -r '.[][].filename' | wc -c | tr -d ' ')" -gt 131072 ] \
  || fail "the 1,000-file fixture no longer exceeds two pipe buffers"
assert_big_pr() { # <file count> <first path or ""> <rust> <node> <policy> [theme_bundle]
  assert_filter_fixture "big-$1-$(printf '%s' "${2:-none}" | tr -c 'A-Za-z0-9\n' '_')" \
    "{\"changed_files\":$1}" "$(big_pr_pages "$1" "$2")" "$3" "$4" "$5" "${6:-}"
}
for big_count in 1000 2999; do
  # The workflow itself matches all patterns on the very first line.
  assert_big_pr "$big_count" .github/workflows/pr-ci.yml true true true true
  # One lane per row: the first line matches only that lane (policy always includes rust).
  assert_big_pr "$big_count" NOTICE true false true false
  assert_big_pr "$big_count" clients/web/src/early.ts false true false false
  assert_big_pr "$big_count" packages/momo-core/src/design/derive.ts false true false true
  assert_big_pr "$big_count" AGENTS.md false false true false
  # Control: a big PR that matches nothing stays false, so the classifier is not match-all.
  assert_big_pr "$big_count" '' false false false false
done

# Sabotage 1: put ONE lane line back into the old pipe form (echo and printf are both
# builtins, so the SIGPIPE is the same). Its own big-PR row must come out false.
old_form_lane_mutant() { # <name> <n> -> classifier whose n-th lane line is piped again
  awk -v nth="$2" '
    $0 == "          lane_hit \\" && ++seen == nth { print "          echo \"$files\" | grep -Eq \\"; next }
    { print }
  ' "$WORKFLOW" > "$TMP_DIR/$1.yml"
  if cmp -s "$WORKFLOW" "$TMP_DIR/$1.yml"; then
    echo "$1 mutation did not apply (lane line $2 not found)" >&2
    return 1
  fi
  extract_change_filter "$TMP_DIR/$1.yml" > "$TMP_DIR/$1-filter.sh"
  [ -s "$TMP_DIR/$1-filter.sh" ] || return 1
  printf '%s\n' "$TMP_DIR/$1-filter.sh"
}
expect_lane_lost() { # <classifier script> <lane> <assert_big_pr args...> -> red because that lane is false
  local script="$1" lane="$2" out
  shift 2
  if out="$( ( FILTER_SCRIPT="$script"; assert_big_pr "$@" ) 2>&1 )"; then
    fail "a classifier with the old pipe form for the $lane lane was accepted: $*"
  fi
  grep -Fq "expected $lane=true, got false" <<<"$out" \
    || fail "the old-form $lane mutant went red for another reason: $(tail -c 600 <<<"$out")"
}
mutant="$(old_form_lane_mutant old-form-rust 1)" || fail "old-form-rust"
expect_lane_lost "$mutant" rust 1000 NOTICE true false true
mutant="$(old_form_lane_mutant old-form-node 2)" || fail "old-form-node"
expect_lane_lost "$mutant" node 1000 clients/web/src/early.ts false true false
mutant="$(old_form_lane_mutant old-form-policy 3)" || fail "old-form-policy"
expect_lane_lost "$mutant" policy 1000 AGENTS.md false false true
mutant="$(old_form_lane_mutant old-form-theme-bundle 5)" || fail "old-form-theme-bundle"
expect_lane_lost "$mutant" theme_bundle 1000 packages/momo-core/src/design/derive.ts false true false true
mutant="$(old_form_lane_mutant old-form-rust-3k 1)" || fail "old-form-rust-3k"
expect_lane_lost "$mutant" rust 2999 .github/workflows/pr-ci.yml true true true

# A grep failure (bad regex after an edit, unreadable file) is neither a match nor "no
# match": the step must fail so the changes job, and with it the gate, goes red. The fault
# is injected with a grep that always exits 2; the caller-visible result is the step's exit
# status and the absence of any lane output.
GREP_FAULT_BIN="$TMP_DIR/grep-fault-bin"
mkdir -p "$GREP_FAULT_BIN"
printf '#!/usr/bin/env bash\nexit 2\n' > "$GREP_FAULT_BIN/grep"
chmod +x "$GREP_FAULT_BIN/grep"
assert_step_fails_on_grep_error() { # <classifier script> <name>
  local script="$1" name="$2" fixture_dir="$TMP_DIR/fixture-grep-fault-$2"
  mkdir -p "$fixture_dir/runner"
  printf '{"changed_files":1}\n' > "$fixture_dir/metadata.json"
  printf '[[{"filename":"docs/a.md","status":"modified"}]]\n' > "$fixture_dir/pages.json"
  : > "$fixture_dir/output"
  if PATH="$GREP_FAULT_BIN:$FAKE_BIN:$PATH" \
    FAKE_GH_METADATA="$fixture_dir/metadata.json" \
    FAKE_GH_FILES="$fixture_dir/pages.json" \
    GITHUB_OUTPUT="$fixture_dir/output" \
    RUNNER_TEMP="$fixture_dir/runner" \
    GH_TOKEN=test REPO=example/oort PR=42 \
    bash -e "$script" > "$fixture_dir/log" 2>&1; then
    fail "$name: the classifier step succeeded although grep failed"
  fi
  if grep -Eq '^(rust|node|policy|theme_bundle)=' "$fixture_dir/output"; then
    fail "$name: the classifier wrote lane outputs although grep failed"
  fi
}
assert_step_fails_on_grep_error "$FILTER_SCRIPT" real-classifier
# Sabotage 2: swallow the fault as "no match" (the old behaviour). Red for this reason only.
mutant="$(mutated_classifier grep-error-swallowed \
  's/lane classifier failed: grep exit \$rc"; exit 1; }/lane classifier failed: grep exit $rc"; return 1; }/')" \
  || fail "grep-error-swallowed"
if out="$( ( assert_step_fails_on_grep_error "$mutant" swallowed ) 2>&1 )"; then
  fail "a classifier that reads a grep failure as 'no match' was accepted"
fi
grep -Fq 'the classifier step succeeded although grep failed' <<<"$out" \
  || fail "the grep-error-swallowed mutant went red for another reason: $(tail -c 600 <<<"$out")"

# The gate itself, executed: it must never be green when classification failed or a lane
# output is missing. The gate step is extracted and run under a full environment (every
# variable Actions would set), so these are verdicts, not string checks.
extract_gate_step() { # <workflow> -> the shell script of the gate's check step
  job_block "$1" gate | awk '
    $0 == "      - name: required and selected lanes are green" { saw = 1; next }
    saw && $0 == "        run: |" { in_script = 1; next }
    in_script && $0 == "" { print; next }
    in_script && substr($0, 1, 10) == "          " { print substr($0, 11); next }
    in_script { exit }
  '
}
GATE_STEP="$TMP_DIR/gate-step.sh"
extract_gate_step "$WORKFLOW" > "$GATE_STEP"
[ -s "$GATE_STEP" ] || fail "could not extract the gate step"
gate_verdict() { # <gate script> [VAR=value ...] -> exit status; defaults describe a docs-only PR
  local script="$1"
  shift
  env -i PATH="$PATH" \
    CHANGES_RESULT=success ALIGNMENT_RESULT=success GITLEAKS_RESULT=success ADVISORIES_RESULT=success \
    POLICY_SELECTED=false RUST_SELECTED=false NODE_SELECTED=false \
    POLICY_RESULT=skipped RUST_RESULT=skipped SECURITY_PACK_RESULT=skipped \
    NODE_CORE_RESULT=skipped NODE_WEB_RESULT=skipped NODE_MOBILE_RESULT=skipped \
    "$@" bash -e "$script" > /dev/null 2>&1
}
gate_expect_green() { # <why> [VAR=value ...]
  gate_verdict "$GATE_STEP" "${@:2}" || fail "the gate was red for a legitimate state: $1"
}
gate_expect_red() { # <why> [VAR=value ...]
  if gate_verdict "$GATE_STEP" "${@:2}"; then fail "the gate was green for: $1"; fi
}
all_lanes_green=(
  POLICY_SELECTED=true RUST_SELECTED=true NODE_SELECTED=true
  POLICY_RESULT=success RUST_RESULT=success SECURITY_PACK_RESULT=success
  NODE_CORE_RESULT=success NODE_WEB_RESULT=success NODE_MOBILE_RESULT=success
)
gate_expect_green "docs-only PR, every optional lane unselected and skipped"
gate_expect_green "every lane selected and green" "${all_lanes_green[@]}"
for changes_result in failure cancelled skipped; do
  gate_expect_red "classification $changes_result with lane outputs that look consistent" \
    CHANGES_RESULT="$changes_result"
done
gate_expect_red "classification failed after selecting every lane" CHANGES_RESULT=failure "${all_lanes_green[@]}"
for lane_output in POLICY_SELECTED RUST_SELECTED NODE_SELECTED; do
  gate_expect_red "$lane_output empty (the classifier wrote nothing)" "$lane_output="
  gate_expect_red "$lane_output malformed" "$lane_output=maybe"
done
gate_expect_red "rust selected but its jobs were skipped" RUST_SELECTED=true
gate_expect_red "node selected but its jobs were skipped" NODE_SELECTED=true
gate_expect_red "policy selected but its job was skipped" POLICY_SELECTED=true
gate_expect_red "rust ran although it was not selected" RUST_RESULT=success
gate_expect_red "a selected lane failed" "${all_lanes_green[@]}" NODE_WEB_RESULT=failure
gate_expect_red "alignment skipped" ALIGNMENT_RESULT=skipped
gate_expect_red "gitleaks skipped" GITLEAKS_RESULT=skipped
gate_expect_red "advisories failed" ADVISORIES_RESULT=failure
# Sabotage 3: each mutated gate must turn the matching fixture green, i.e. the fixtures above
# would catch it. (Only the mutated gate is run here, and it must wrongly succeed.)
gate_mutant() { # <name> <sed expression> -> path of the mutated gate step
  sed "$2" "$WORKFLOW" > "$TMP_DIR/$1.yml"
  if cmp -s "$WORKFLOW" "$TMP_DIR/$1.yml"; then
    echo "$1 mutation did not apply (anchor text changed)" >&2
    return 1
  fi
  extract_gate_step "$TMP_DIR/$1.yml" > "$TMP_DIR/$1-gate.sh"
  [ -s "$TMP_DIR/$1-gate.sh" ] || return 1
  printf '%s\n' "$TMP_DIR/$1-gate.sh"
}
mutant="$(gate_mutant gate-ignores-classification 's/^          test "\$CHANGES_RESULT" = success$/          true/')" \
  || fail "gate-ignores-classification"
gate_verdict "$mutant" CHANGES_RESULT=failure \
  || fail "the failed-classification fixture cannot tell a gate that ignores the changes job"
mutant="$(gate_mutant gate-accepts-any-lane-state 's/true:success|false:skipped) ;;/*) ;;/')" \
  || fail "gate-accepts-any-lane-state"
gate_verdict "$mutant" RUST_SELECTED=true \
  || fail "the silent-skip fixture cannot tell a gate that accepts any lane state"
gate_verdict "$mutant" RUST_SELECTED= \
  || fail "the empty-output fixture cannot tell a gate that accepts any lane state"

# --- #4696: REVIEW.md risk table <-> policy_path() <-> the policy lane ----------
# This check reads two files and compares them; the issue asks for exactly that
# lock ("the test locks the table"), so it exists despite the usual rule against
# tests that read source. It still avoids asserting letters: the real policy_path()
# is extracted and CALLED, and the real classifier is executed.
RISK_DOC="$REPO_ROOT/REVIEW.md"
POLICY_VERIFIER="$REPO_ROOT/scripts/verify_policy_integrity.sh"

risk_table_policy_patterns() { # <doc> -> one backticked pattern per list row between the markers
  awk '
    index($0, "<!-- risk-tier:policy-paths:begin -->") { on = 1; next }
    index($0, "<!-- risk-tier:policy-paths:end -->") { on = 0 }
    on
  ' "$1" | sed -n 's/^[[:space:]]*-[[:space:]]*`\([^`][^`]*\)`.*$/\1/p'
}

risk_table_matches_policy_path() { # <doc> <verifier script> -> 0 match, 1 drift (reasons on stdout)
  local doc="$1" verifier="$2" patterns count dups files
  [ -f "$doc" ] || { echo "risk table document is missing: $doc"; return 1; }
  patterns="$(risk_table_policy_patterns "$doc")"
  count="$(printf '%s\n' "$patterns" | grep -c . || true)"
  if [ "$count" -lt 30 ]; then
    echo "risk table lists only $count policy patterns (marker block missing or parser blind)"
    return 1
  fi
  dups="$(printf '%s\n' "$patterns" | sort | uniq -d)"
  if [ -n "$dups" ]; then
    echo "risk table lists a policy pattern twice: $dups"
    return 1
  fi
  files="$(git -C "$REPO_ROOT" ls-files)"
  grep -Fxq AGENTS.md <<<"$files" || { echo "git ls-files did not list AGENTS.md (not a checkout?)"; return 1; }
  (
    src="$(sed -n '/^policy_path() {$/,/^}$/p' "$verifier")"
    [ -n "$src" ] || { echo "policy_path() is not defined in $verifier"; exit 1; }
    eval "$src"
    rc=0
    while IFS= read -r pattern; do
      probe="${pattern//\*/x}"
      if ! policy_path "$probe"; then
        echo "risk table lists '$pattern' but policy_path() does not flag '$probe'"
        rc=1
      fi
    done <<<"$patterns"
    while IFS= read -r file; do
      policy_path "$file" || continue
      matched=0
      while IFS= read -r pattern; do
        # shellcheck disable=SC2254 # the table row is a glob on purpose
        case "$file" in $pattern) matched=1; break ;; esac
      done <<<"$patterns"
      if [ "$matched" != 1 ]; then
        echo "policy_path() flags '$file' but no risk table row covers it"
        rc=1
      fi
    done <<<"$files"
    exit "$rc"
  )
}

risk_table_matches_policy_path "$RISK_DOC" "$POLICY_VERIFIER" > "$TMP_DIR/risk-real.out" 2>&1 \
  || { sed 's/^/[risk-table] /' "$TMP_DIR/risk-real.out" >&2; fail "REVIEW.md risk table and policy_path() disagree"; }

# Every row must also select the policy lane in the real classifier.
risk_rows=0
while IFS= read -r risk_pattern; do
  risk_probe="${risk_pattern//\*/x}"
  assert_filter_fixture "risk-row-$(printf '%s' "$risk_probe" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' "$(one_file_pr "$risk_probe")" any any true
  risk_rows=$((risk_rows + 1))
done < <(risk_table_policy_patterns "$RISK_DOC")
[ "$risk_rows" -ge 30 ] || fail "only $risk_rows risk table rows reached the classifier check"

# Mutation proofs: each drift is red AND red for the intended reason.
RISK_MUT="$TMP_DIR/risk-mut"
mkdir -p "$RISK_MUT"
risk_expect_red() { # <name> <doc> <verifier> <expected reason fragment>
  local out
  if out="$(risk_table_matches_policy_path "$2" "$3" 2>&1)"; then
    fail "risk table mutation '$1' was accepted"
  fi
  grep -Fq -- "$4" <<<"$out" || fail "risk table mutation '$1' went red for another reason: $out"
}
risk_mutation_applied() { # <original> <mutated> <name>
  if cmp -s "$1" "$2"; then
    fail "risk table mutation '$3' did not apply (anchor changed)"
  fi
}
grep -vF '`deny.toml`' "$RISK_DOC" > "$RISK_MUT/missing-row.md" || true
risk_mutation_applied "$RISK_DOC" "$RISK_MUT/missing-row.md" missing-row
risk_expect_red missing-row "$RISK_MUT/missing-row.md" "$POLICY_VERIFIER" "policy_path() flags 'deny.toml'"
awk '{ print } index($0, "<!-- risk-tier:policy-paths:begin -->") { print "- `docs/not-a-policy-file.md`" }' \
  "$RISK_DOC" > "$RISK_MUT/extra-row.md"
risk_mutation_applied "$RISK_DOC" "$RISK_MUT/extra-row.md" extra-row
risk_expect_red extra-row "$RISK_MUT/extra-row.md" "$POLICY_VERIFIER" \
  "risk table lists 'docs/not-a-policy-file.md' but policy_path() does not flag"
awk '{ print } index($0, "<!-- risk-tier:policy-paths:begin -->") { print "- `AGENTS.md`" }' \
  "$RISK_DOC" > "$RISK_MUT/duplicate-row.md"
risk_mutation_applied "$RISK_DOC" "$RISK_MUT/duplicate-row.md" duplicate-row
risk_expect_red duplicate-row "$RISK_MUT/duplicate-row.md" "$POLICY_VERIFIER" "lists a policy pattern twice"
grep -vF 'risk-tier:policy-paths:begin' "$RISK_DOC" > "$RISK_MUT/no-marker.md" || true
risk_mutation_applied "$RISK_DOC" "$RISK_MUT/no-marker.md" no-marker
risk_expect_red no-marker "$RISK_MUT/no-marker.md" "$POLICY_VERIFIER" "lists only 0 policy patterns"
# The probe must be a tracked file that the policy lane always has and policy_path()
# does not flag today: REVIEW.md (this very test already requires it, and the lane
# selects it). A probe outside the lane would make the proof depend on a file this
# lane never sees. Pick another probe if REVIEW.md ever becomes a policy file.
awk '{ print } /^    AGENTS\.md\|\\$/ { print "    REVIEW.md|\\" }' \
  "$POLICY_VERIFIER" > "$RISK_MUT/verifier-gains-a-path.sh"
risk_mutation_applied "$POLICY_VERIFIER" "$RISK_MUT/verifier-gains-a-path.sh" verifier-gains-a-path
risk_expect_red verifier-gains-a-path "$RISK_DOC" "$RISK_MUT/verifier-gains-a-path.sh" \
  "policy_path() flags 'REVIEW.md'"
grep -vxF '    deny.toml|\' "$POLICY_VERIFIER" > "$RISK_MUT/verifier-loses-a-path.sh" || true
risk_mutation_applied "$POLICY_VERIFIER" "$RISK_MUT/verifier-loses-a-path.sh" verifier-loses-a-path
risk_expect_red verifier-loses-a-path "$RISK_DOC" "$RISK_MUT/verifier-loses-a-path.sh" \
  "risk table lists 'deny.toml' but policy_path() does not flag 'deny.toml'"
sed 's/^policy_path() {$/policy_path_renamed() {/' "$POLICY_VERIFIER" > "$RISK_MUT/verifier-without-function.sh"
risk_mutation_applied "$POLICY_VERIFIER" "$RISK_MUT/verifier-without-function.sh" verifier-without-function
risk_expect_red verifier-without-function "$RISK_DOC" "$RISK_MUT/verifier-without-function.sh" \
  "policy_path() is not defined in"
# Not a git checkout: `git ls-files` returns nothing, which must be red, not an empty pass.
if out="$( ( REPO_ROOT="$TMP_DIR/not-a-checkout"; mkdir -p "$REPO_ROOT"; \
  risk_table_matches_policy_path "$RISK_DOC" "$POLICY_VERIFIER" ) 2>&1 )"; then
  fail "a risk table check outside a git checkout was accepted"
fi
grep -Fq "git ls-files did not list AGENTS.md" <<<"$out" || fail "not-a-checkout went red for another reason: $out"

# --- #5495 M2: 캐시 데우기(ci-cache-warm.yml)와 「PR 잡은 캐시를 저장하지 않는다」 상시 가드 -----------------------
# #5494 가 만든 불변식이 시험 없이 사람 눈에만 걸려 있었다.
#   (1) 데우기는 기준 브랜치 push 세 개에서만 돌고 권한은 `contents: read` 뿐이며 비밀값을 안 쓴다.
#   (2) PR 잡에는 캐시를 저장하는 길이 없다: rust-cache 는 `save-if` 가 PR 이벤트를 끄고, npm 은 `actions/cache/restore` 뿐이며,
#       setup-node 에는 `cache:` 가 없다(`package-manager-cache: false`).
#   (3) 데우기와 PR 잡의 키 재료(shared-key·workspaces·CARGO*/RUST* 환경·액션 핀·npm key/path)가 글자 그대로 같고, 컴파일 명령의
#       인자(`--locked`·`--manifest-path`·`-p … --test …`)가 같다. 한쪽만 바꾸면 PR 이 조용히 콜드로 돌아가서 티가 안 난다.
#   (4) nextest 는 doc 시험을 안 돌린다: rustdoc 이 시험으로 도는 문서 코드 펜스가 생기면 rust 잡에 `cargo test --doc` 단계가 있어야 한다.
# 검사기는 두 워크플로를 YAML 로 읽어 어긋남을 줄마다 낸다(없으면 종료 0). 아래에서 진짜 파일은 0건이어야 하고, 사본에 일부러 낸
# 변이 하나하나는 **의도한 이유 문구로** 빨강이어야 한다(다른 이유의 빨강이나 검사기 오류는 실패).
CACHE_WARM="$REPO_ROOT/.github/workflows/ci-cache-warm.yml"
SECURITY_PACK_SH="$REPO_ROOT/scripts/security_pack.sh"
command -v ruby >/dev/null 2>&1 || fail "ruby 가 필요해요(캐시 데우기 가드의 YAML 검사기) — ubuntu-latest(24.04 Ruby 3.2·26.04 Ruby 3.3)와 macOS 시스템 Ruby 에 있어요"
read -r -d '' CACHE_CONTRACT_RB <<'RUBY' || true
require 'yaml'
pr_path, warm_path, pack_path = ARGV
pr = YAML.load_file(pr_path)
warm = YAML.load_file(warm_path)
pr_text = File.read(pr_path)
warm_text = File.read(warm_path)
pack_text = File.read(pack_path)
errs = []

code = lambda { |t| t.lines.reject { |l| l.strip.start_with?('#') } }
jobs = lambda { |d| d['jobs'] || {} }
steps = lambda { |d, j| (jobs.call(d)[j] || {})['steps'] || [] }
with = lambda { |st| (st && st['with']) || {} }
find_use = lambda { |d, j, prefix| steps.call(d, j).find { |st| st['uses'].to_s.start_with?(prefix) } }
norm = lambda { |v| v.to_s.split("\n").map { |x| x.strip }.reject { |x| x.empty? } }
env_of = lambda do |d, j|
  e = {}
  (d['env'] || {}).each { |k, v| e[k.to_s] = v.to_s }
  ((jobs.call(d)[j] || {})['env'] || {}).each { |k, v| e[k.to_s] = v.to_s }
  e.select { |k, _| k =~ /\A(CARGO|CC|CFLAGS|CXX|CMAKE|RUST)/ }
end
run_lines = lambda { |d, j| steps.call(d, j).map { |st| st['run'].to_s }.join("\n").lines.map { |l| l.strip } }

# (1) 데우기 워크플로
on = warm['on'] || warm[true]
errs << "warm: on 은 push 하나뿐이어야 해요(pull_request·schedule·workflow_dispatch 등은 안 돼요): #{on.inspect}" unless on.is_a?(Hash) && on.keys == ['push']
push = on.is_a?(Hash) ? on['push'] : nil
unless push.is_a?(Hash) && push.keys == ['branches'] && push['branches'] == %w[main track/engine track/uxui]
  errs << "warm: push 는 branches 만 갖고 main·track/engine·track/uxui 이어야 해요(branches 가 달라요): #{push.inspect}"
end
errs << "warm: permissions 는 contents: read 뿐이어야 해요: #{warm['permissions'].inspect}" unless warm['permissions'] == { 'contents' => 'read' }
jobs.call(warm).each { |n, j| errs << "warm: 잡 #{n} 가 permissions 를 따로 가져요(넓히지 않아요)" if j.is_a?(Hash) && j.key?('permissions') }
errs << "warm: 비밀값(secrets.)을 써요" if code.call(warm_text).any? { |l| l.include?('secrets.') }
errs << "warm: pull_request 를 써요" if code.call(warm_text).any? { |l| l.include?('pull_request') }
code.call(warm_text).each do |l|
  errs << "warm: uses 가 전체 SHA(40자)로 고정되지 않았어요: #{l.strip}" if l =~ /^\s*(- )?uses:/ && l !~ /@[0-9a-f]{40}(\s|$)/
end
errs << "warm: concurrency.cancel-in-progress 는 false 여야 해요(착륙이 몰려도 도는 잡이 안 죽게)" unless (warm['concurrency'] || {})['cancel-in-progress'] == false
jobs.call(warm).each_key do |n|
  run_lines.call(warm, n).each do |l|
    errs << "warm: #{n} 의 npm ci 에 --ignore-scripts 가 없어요: #{l}" if l =~ /\bnpm ci\b/ && l !~ /--ignore-scripts/
  end
end

# (2) PR 워크플로에는 캐시를 저장하는 길이 없다
code.call(pr_text).each do |l|
  errs << "pr-ci: PR 잡이 캐시를 저장하는 액션(actions/cache 또는 actions/cache/save)을 써요: #{l.strip}" if l =~ %r{uses:\s*actions/cache(/save)?@}
end
jobs.call(pr).each do |n, j|
  ((j.is_a?(Hash) && j['steps']) || []).each do |st|
    u = st['uses'].to_s
    if u.start_with?('Swatinem/rust-cache@')
      unless with.call(st)['save-if'] == "${{ github.event_name != 'pull_request' }}"
        errs << "pr-ci: #{n} 의 rust-cache 가 PR 에서도 저장해요(save-if 가 PR 이벤트를 끄지 않아요): #{with.call(st)['save-if'].inspect}"
      end
    end
    next unless u.start_with?('actions/setup-node@')
    w = with.call(st)
    errs << "pr-ci: #{n} 의 setup-node 에 cache: 가 있어요(PR 전용 범위에 저장돼요)" if w.key?('cache')
    errs << "pr-ci: #{n} 의 setup-node 에 package-manager-cache: false 가 없어요(package.json 이 바뀌면 몰래 저장해요)" unless w['package-manager-cache'] == false
  end
end

# (3) 키 재료
%w[rust security_pack].each do |job|
  a = find_use.call(pr, job, 'Swatinem/rust-cache@')
  b = find_use.call(warm, job, 'Swatinem/rust-cache@')
  if a.nil? || b.nil?
    errs << "키 재료: #{job} 의 rust-cache 단계를 못 찾았어요(PR #{a.nil? ? '없음' : '있음'} / 데우기 #{b.nil? ? '없음' : '있음'})"
    next
  end
  errs << "키 재료: #{job} 의 rust-cache 액션 핀이 데우기와 달라요" unless a['uses'] == b['uses']
  errs << "키 재료: #{job} 의 workspaces 가 데우기와 달라요(PR #{norm.call(with.call(a)['workspaces']).inspect} / 데우기 #{norm.call(with.call(b)['workspaces']).inspect})" unless norm.call(with.call(a)['workspaces']) == norm.call(with.call(b)['workspaces'])
  errs << "키 재료: #{job} 의 shared-key 가 데우기와 달라요(PR #{with.call(a)['shared-key'].inspect} / 데우기 #{with.call(b)['shared-key'].inspect})" unless with.call(a)['shared-key'] == with.call(b)['shared-key']
  errs << "키 재료: #{job} 의 shared-key 가 비었어요" if with.call(a)['shared-key'].to_s.empty?
  ea = env_of.call(pr, job)
  eb = env_of.call(warm, job)
  errs << "키 재료: #{job} 의 CARGO*/RUST* 환경이 데우기와 달라요(PR #{ea.inspect} / 데우기 #{eb.inspect})" unless ea == eb
end
ra = find_use.call(pr, 'rust', 'Swatinem/rust-cache@')
sa = find_use.call(pr, 'security_pack', 'Swatinem/rust-cache@')
if ra && sa && with.call(ra)['shared-key'] == with.call(sa)['shared-key']
  errs << "키 재료: rust 와 security_pack 의 shared-key 가 같아요 — 컴파일 명령이 달라서 합치면 먼저 저장한 쪽 산출물만 남아요(합치려면 명령을 같게 만든 뒤 이 가드를 함께 고쳐요)"
end
%w[node_core node_web node_mobile].each do |job|
  r = find_use.call(pr, job, 'actions/cache/restore@')
  wr = find_use.call(warm, job, 'actions/cache/restore@')
  ws = find_use.call(warm, job, 'actions/cache/save@')
  if r.nil? || wr.nil? || ws.nil?
    errs << "npm 키: #{job} 의 복원(PR)·조회(데우기)·저장(데우기) 단계 중 빠진 게 있어요"
    next
  end
  errs << "npm 키: #{job} 의 PR 복원과 데우기 조회의 액션 핀이 달라요" unless r['uses'] == wr['uses']
  [[wr, '조회'], [ws, '저장']].each do |st, kind|
    errs << "npm 키: #{job} 데우기 #{kind} 의 key 가 PR 복원과 달라요" unless with.call(st)['key'] == with.call(r)['key']
    errs << "npm 키: #{job} 데우기 #{kind} 의 path 가 PR 복원과 달라요" unless with.call(st)['path'] == with.call(r)['path']
  end
  errs << "npm 키: #{job} 데우기 조회에 lookup-only: true 가 없어요" unless with.call(wr)['lookup-only'] == true
end
hf = find_use.call(pr, 'header_fit', 'actions/cache/restore@')
nw = find_use.call(pr, 'node_web', 'actions/cache/restore@')
errs << "npm 키: header_fit 의 복원 key 가 node_web 과 달라요(같은 잠금 파일을 읽어요)" unless hf && nw && with.call(hf)['key'] == with.call(nw)['key']
wb = find_use.call(pr, 'web_browser', 'actions/cache/restore@')
errs << "npm 키: web_browser 의 복원 key 가 node_web 과 달라요(같은 잠금 파일을 읽어요)" unless wb && nw && with.call(wb)['key'] == with.call(nw)['key']

# 컴파일 명령 인자 — Security pack: PR 의 run_target 한 줄 ↔ 데우기의 컴파일 줄
pack_line = pack_text.lines.find { |l| l =~ /^\s*cargo test --locked --manifest-path "\$MANIFEST" -p "\$pkg" --test "\$test" -- --ignored/ }
warm_line = run_lines.call(warm, 'security_pack').find { |l| l =~ /\bcargo test\b/ }
if pack_line.nil? || warm_line.nil?
  errs << "컴파일 명령: security_pack.sh run_target 의 cargo 줄 또는 데우기 security_pack 의 cargo 줄을 못 찾았어요"
else
  pa = pack_line.strip.split(' -- ').first.split.map { |t| t.sub('"$MANIFEST"', 'M').sub('"$pkg"', 'P').sub('"$test"', 'T') }
  wa = warm_line.sub(/\s+--no-run\b/, '').split.map { |t| t.sub('"$PWD/server-rust/Cargo.toml"', 'M').sub('"$pkg"', 'P').sub('"$target"', 'T') }
  errs << "컴파일 명령: Security pack 의 cargo 인자가 데우기와 달라요(PR #{pa.join(' ')} / 데우기 #{wa.join(' ')})" unless pa == wa
  errs << "컴파일 명령: 데우기 Security pack 의 컴파일에 --no-run 이 없어요(시험까지 돌려요)" unless warm_line.include?('--no-run')
end
# 컴파일 명령 인자 — rust: PR 의 nextest 줄 ↔ 데우기의 `cargo test --no-run` 줄(nextest 는 먼저 같은 컴파일을 한다)
pr_rust = run_lines.call(pr, 'rust').find { |l| l =~ /\Acargo (nextest run|test)\b/ }
warm_rust = run_lines.call(warm, 'rust').find { |l| l =~ /\Acargo test\b/ }
if pr_rust.nil? || warm_rust.nil?
  errs << "컴파일 명령: rust 잡의 cargo 줄 또는 데우기 rust 의 cargo 줄을 못 찾았어요"
else
  flags = lambda { |c| c.split.reject { |t| %w[cargo nextest run test --no-run --no-fail-fast].include?(t) } }
  errs << "컴파일 명령: rust 잡의 cargo 인자가 데우기와 달라요(PR #{flags.call(pr_rust).inspect} / 데우기 #{flags.call(warm_rust).inspect})" unless flags.call(pr_rust) == flags.call(warm_rust)
  errs << "컴파일 명령: 데우기 rust 의 컴파일에 --no-run 이 없어요(시험까지 돌려요)" unless warm_rust.include?('--no-run')
end

puts errs
exit(errs.empty? ? 0 : 1)
RUBY
cache_contract() { # <pr-ci.yml> <ci-cache-warm.yml> <security_pack.sh> -> 위반을 줄마다 stdout 에, 있으면 종료 1
  ruby -ryaml -e "$CACHE_CONTRACT_RB" -- "$1" "$2" "$3"
}
cache_contract "$WORKFLOW" "$CACHE_WARM" "$SECURITY_PACK_SH" > "$TMP_DIR/cache-contract-real.out" 2>&1 \
  || { sed 's/^/[cache-contract] /' "$TMP_DIR/cache-contract-real.out" >&2; fail "PR CI 와 캐시 데우기의 계약이 어긋났어요"; }

CC_DIR="$TMP_DIR/cache-contract"
mkdir -p "$CC_DIR"
cc_mut() { # <이름> <pr|warm> <기대 문구> <입력(stdin)→출력(stdout) 명령…> — 사본에 변이를 내고 의도한 이유로 빨강인지 본다
  local name="$1" which="$2" want="$3" pr="$WORKFLOW" warm="$CACHE_WARM" src dst out
  shift 3
  if [ "$which" = pr ]; then src="$WORKFLOW"; dst="$CC_DIR/$name.pr.yml"; pr="$dst"; else src="$CACHE_WARM"; dst="$CC_DIR/$name.warm.yml"; warm="$dst"; fi
  "$@" <"$src" >"$dst"
  cmp -s "$src" "$dst" && fail "cache-contract $name: 변이가 적용되지 않았어요(닻 문구가 바뀜)"
  if out="$(cache_contract "$pr" "$warm" "$SECURITY_PACK_SH" 2>&1)"; then
    fail "cache-contract $name: 변이가 통과했어요 — 검사기가 이 어긋남을 못 잡아요"
  fi
  grep -Fq -- "$want" <<<"$out" || fail "cache-contract $name: 다른 이유로 빨강이에요(기대 '$want') — $out"
}
# awk 변이 조각: 줄 뒤에 끼우기 / n 번째 같은 줄 지우기 / n 번째 같은 줄 바꾸기 / 한 잡 안에서 글자 바꾸기(정규식 아님 — 리터럴)
cc_after() { awk -v a="$1" -v i="$2" '{ print } $0 == a { print i }'; }
cc_drop() { awk -v a="$1" -v n="$2" '$0 == a { c++; if (c == n) next } { print }'; }
cc_swap() { awk -v a="$1" -v b="$2" -v n="$3" '$0 == a { c++; if (c == n) { print b; next } } { print }'; }
cc_repl_job() { awk -v job="  $1:" -v from="$2" -v to="$3" '
  $0 ~ /^  [[:alnum:]_-]+:$/ { on = ($0 == job) }
  on { i = index($0, from); if (i) { $0 = substr($0, 1, i - 1) to substr($0, i + length(from)) } }
  { print }'; }

# 데우기: 트리거·권한·비밀값·핀·동시성
cc_mut warm-pull-request warm 'on 은 push 하나뿐' cc_after 'on:' '  pull_request:'
cc_mut warm-dispatch warm 'on 은 push 하나뿐' cc_after 'on:' '  workflow_dispatch:'
cc_mut warm-schedule warm 'on 은 push 하나뿐' cc_after 'on:' '  schedule:'
cc_mut warm-extra-branch warm 'branches 가 달라요' cc_after '      - track/uxui' '      - feature/x'
cc_mut warm-write-perm warm 'permissions 는 contents: read 뿐' sed 's#^  contents: read$#  contents: write#'
cc_mut warm-extra-perm warm 'permissions 는 contents: read 뿐' cc_after '  contents: read' '  actions: write'
cc_mut warm-job-perm warm '가 permissions 를 따로 가져요' cc_after '    name: 데우기 — cargo test (Rust)' '    permissions: write-all'
cc_mut warm-secret warm '비밀값(secrets.)' cc_after '    name: 데우기 — npm 캐시 (TS core)' '    env: { X: "${{ secrets.X }}" }'
cc_mut warm-unpinned warm '전체 SHA(40자)로 고정되지 않았어요' sed 's#actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 \# v7#actions/checkout@v7#'
cc_mut warm-cancel warm 'cancel-in-progress 는 false' sed 's#cancel-in-progress: false#cancel-in-progress: true#'
cc_mut warm-npm-scripts warm '--ignore-scripts 가 없어요' sed 's#npm ci --ignore-scripts#npm ci#'
# PR 잡: 캐시를 저장하는 길
cc_mut pr-save-if-dropped pr 'rust-cache 가 PR 에서도 저장해요' cc_drop "          save-if: \${{ github.event_name != 'pull_request' }}" 1
cc_mut pr-save-if-true pr 'rust-cache 가 PR 에서도 저장해요' cc_swap "          save-if: \${{ github.event_name != 'pull_request' }}" '          save-if: true' 1
cc_mut pr-cache-save pr '캐시를 저장하는 액션' cc_after '          tool: cargo-nextest@0.9.143' '      - uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6'
cc_mut pr-cache-rw pr '캐시를 저장하는 액션' cc_after '          tool: cargo-nextest@0.9.143' '      - uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6'
cc_mut pr-setup-node-cache pr 'setup-node 에 cache: 가 있어요' cc_after '          package-manager-cache: false' '          cache: npm'
cc_mut pr-setup-node-pmc pr 'package-manager-cache: false 가 없어요' cc_drop '          package-manager-cache: false' 1
# 키 재료: 데우기 ↔ PR
cc_mut warm-shared-key warm 'rust 의 shared-key 가 데우기와 달라요' sed 's#shared-key: oort-rust-test#shared-key: oort-rust-tset#'
cc_mut warm-pack-env warm 'security_pack 의 CARGO*/RUST* 환경이 데우기와 달라요' cc_repl_job security_pack 'CARGO_PROFILE_TEST_DEBUG: line-tables-only' 'CARGO_PROFILE_TEST_DEBUG: limited'
cc_mut pr-pack-workspaces pr 'security_pack 의 workspaces 가 데우기와 달라요' sed 's#^          workspaces: server-rust$#          workspaces: server-rust/crates#'
cc_mut pr-rust-cache-pin pr 'rust 의 rust-cache 액션 핀이 데우기와 달라요' cc_repl_job rust 'rust-cache@6323deb102c322ba6fcbdcafc7e3dddab59af2b6' 'rust-cache@7323deb102c322ba6fcbdcafc7e3dddab59af2b6'
cc_mut pr-keys-merged pr 'shared-key 가 같아요' sed 's#shared-key: oort-security-pack#shared-key: oort-rust-test#'
cc_mut warm-npm-key warm 'node_web 데우기 조회 의 key 가 PR 복원과 달라요' sed 's#-web-\${{ hashFiles#-wbe-${{ hashFiles#'
cc_mut warm-npm-lookup warm 'lookup-only: true 가 없어요' sed 's#lookup-only: true#lookup-only: false#'
cc_mut pr-header-fit-key pr 'header_fit 의 복원 key 가 node_web 과 달라요' cc_repl_job header_fit '-web-' '-wbe-'
cc_mut pr-web-browser-key pr 'web_browser 의 복원 key 가 node_web 과 달라요' cc_repl_job web_browser '-web-' '-wbe-'
# 컴파일 명령 인자
cc_mut warm-pack-locked warm 'Security pack 의 cargo 인자가 데우기와 달라요' sed 's#cargo test --locked --manifest-path "\$PWD/server-rust/Cargo.toml" -p#cargo test --manifest-path "$PWD/server-rust/Cargo.toml" -p#'
cc_mut warm-pack-run warm '컴파일에 --no-run 이 없어요' sed 's#--test "\$target" --no-run#--test "$target"#'
cc_mut pr-rust-locked pr 'rust 잡의 cargo 인자가 데우기와 달라요' sed 's#cargo nextest run --workspace --locked#cargo nextest run --workspace#'
cc_mut warm-rust-manifest warm 'rust 잡의 cargo 인자가 데우기와 달라요' sed 's#--manifest-path server-rust/Cargo.toml --no-run#--manifest-path server-rust/other/Cargo.toml --no-run#'

# --- #7015: 웹 브라우저 시험 잡(`web_browser`)의 계약 -------------------------------------------------------------
# `node_web` 은 브라우저를 받지 않아 `*.browser.test.ts` 가 전부 skipIf 로 건너뛴다. `web_browser` 잡이 크로미엄 하나만 받아
# `npm run test:browser` 로 그 시험을 돌리고, 그 스크립트가 야간 러너를 「엔진 없으면 실패 · 0건 통과 파일은 실패」 스위치로 부른다.
# 잡이 사라지거나, 웹 레인 선택에서 빠지거나, 실패를 삼키거나, 엔진을 넓히거나, 스위치 환경 값이 빠지면 빨강이어야 한다.
WEB_PACKAGE_JSON="$REPO_ROOT/clients/web/package.json"
web_browser_compliant() { # <pr-ci.yml> <clients/web/package.json> — 계약을 지키면 0
  local wb script want
  wb="$(job_block "$1" web_browser | grep -Ev '^[[:space:]]*#')" || return 1
  [ -n "$wb" ] || return 1
  grep -Fxq '    needs: changes' <<<"$wb" || return 1
  grep -Fxq "    if: \${{ !cancelled() && (github.event_name == 'push' || needs.changes.outputs.node == 'true') }}" <<<"$wb" || return 1
  ruby -ryaml - "$1" <<'RUBY' || return 1
workflow = YAML.load_file(ARGV[0])
events = workflow["on"] || workflow[true]
exit 1 unless events["push"] == { "branches" => %w[track/engine track/uxui] }
exit 1 unless events.key?("workflow_dispatch") && events.dig("pull_request", "branches") == %w[main track/engine track/uxui]
steps = workflow.dig("jobs", "web_browser", "steps")
checkout = steps.find { |step| step["uses"].to_s.start_with?("actions/checkout@") }
exit 1 unless checkout.dig("with", "fetch-depth") == 2 && checkout.dig("with", "persist-credentials") == false
run = steps.find { |step| step["run"] == "npm --prefix clients/web run test:browser" }
exit 1 unless run && !run.key?("if") && run["env"] == { "WEB_BROWSER_EVENT" => '${{ github.event_name }}' }
RUBY
  grep -Fxq '          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '"'1'" <<<"$wb" || return 1
  grep -Fxq '        run: npx playwright install --with-deps chromium' <<<"$wb" || return 1
  grep -Fxq '        run: npm --prefix clients/web run test:browser' <<<"$wb" || return 1
  if grep -Fq 'continue-on-error' <<<"$wb"; then return 1; fi
  if grep -Eiq 'webkit|firefox' <<<"$wb"; then return 1; fi
  script="$(ruby -rjson -e 'print((JSON.parse(File.read(ARGV[0]))["scripts"] || {})["test:browser"].to_s)' "$2")" || return 1
  for want in WEB_NIGHTLY_ENGINES=chromium WEB_NIGHTLY_ONLY=browser-tests WEB_NIGHTLY_BROWSER_KIND=browser 'node scripts/run-web-engine-nightly.mjs'; do
    grep -Fq -- "$want" <<<"$script" || return 1
  done
  if grep -Eiq 'webkit|SKIP_BROWSER_TESTS' <<<"$script"; then return 1; fi
  return 0
}
web_browser_compliant "$WORKFLOW" "$WEB_PACKAGE_JSON" || fail "web_browser 잡(또는 clients/web 의 test:browser 스크립트)이 계약을 어겨요(#7015)"
WB_DIR="$TMP_DIR/web-browser"
mkdir -p "$WB_DIR"
wb_mut() { # <이름> <pr|pkg> <입력(stdin)→출력(stdout) 명령…> — 사본 하나에 변이를 내고 빨강인지 본다
  local name="$1" which="$2" pr="$WORKFLOW" pkg="$WEB_PACKAGE_JSON" src dst
  shift 2
  if [ "$which" = pr ]; then src="$WORKFLOW"; dst="$WB_DIR/$name.yml"; pr="$dst"; else src="$WEB_PACKAGE_JSON"; dst="$WB_DIR/$name.json"; pkg="$dst"; fi
  "$@" <"$src" >"$dst"
  cmp -s "$src" "$dst" && fail "web_browser $name: 변이가 적용되지 않았어요(닻 문구가 바뀜)"
  if web_browser_compliant "$pr" "$pkg"; then fail "web_browser $name: 변이가 통과했어요"; fi
}
wb_mut job-renamed pr sed 's#^  web_browser:$#  web_browsers:#'
wb_mut unconditional pr cc_repl_job web_browser "needs.changes.outputs.node == 'true'" "true"
wb_mut skip-push pr cc_repl_job web_browser "github.event_name == 'push'" "false"
wb_mut wrong-track pr sed 's/branches: \[track\/engine, track\/uxui\]/branches: [track\/engine]/'
wb_mut no-dispatch pr sed '/^  workflow_dispatch:$/d'
wb_mut shallow pr cc_repl_job web_browser 'fetch-depth: 2' 'fetch-depth: 1'
wb_mut force-pr pr cc_repl_job web_browser '${{ github.event_name }}' 'pull_request'
wb_mut runs-plain-test pr cc_repl_job web_browser 'run: npm --prefix clients/web run test:browser' 'run: npm --prefix clients/web run test'
wb_mut adds-webkit pr cc_repl_job web_browser 'install --with-deps chromium' 'install --with-deps chromium webkit'
wb_mut swallows-failure pr cc_after '    name: TS web — 브라우저 시험 (크로미엄)' '    continue-on-error: true'
wb_mut no-engine-switch pkg sed 's#WEB_NIGHTLY_ENGINES=chromium ##'
wb_mut no-only-switch pkg sed 's#WEB_NIGHTLY_ONLY=browser-tests ##'
wb_mut no-kind-switch pkg sed 's#WEB_NIGHTLY_BROWSER_KIND=browser ##'

# (4) nextest 는 doc 시험을 안 돌린다 — rustdoc 이 시험으로 도는 문서 주석 코드 펜스가 생기면 rust 잡에 `cargo test --doc` 가 있어야 한다.
# 실행되는 펜스 = info string 이 없거나 rust 속성(rust·no_run·should_panic·ignore·compile_fail·editionNNNN·test_harness)뿐인 것.
# ```text·```json 같은 펜스는 시험이 아니다(지금 이 레포의 문서 코드 펜스는 전부 그쪽이다). 닫는 펜스는 상태로 거른다.
read -r -d '' DOC_FENCE_AWK <<'AWK' || true
FNR == 1 { infence = 0 }
{
  if (match($0, /^[[:space:]]*\/\/[\/!]/)) {
    body = substr($0, RLENGTH + 1)
    sub(/^[[:space:]]*/, "", body)
    if (body ~ /^(```|~~~)/) {
      info = body; sub(/^(```+|~~~+)[[:space:]]*/, "", info)
      if (!infence) {
        infence = 1
        if (info == "" || info ~ /^(rust|no_run|should_panic|ignore|compile_fail|edition[0-9]+|test_harness)([, ]|$)/) {
          if (!(FILENAME in seen)) { seen[FILENAME] = 1; print FILENAME }
        }
      } else { infence = 0 }
    }
  } else { infence = 0 }
}
AWK
doc_fence_files() { # NUL 로 구분된 파일 목록을 stdin 으로 받아, 실행되는 문서 코드 펜스가 있는 파일을 낸다
  xargs -0 awk "$DOC_FENCE_AWK" 2>/dev/null || true
}
doc_tests_covered() { # <workflow> <펜스 있는 파일 목록> — 펜스가 없으면 0, 있으면 rust 잡(주석 제외)에 cargo test --doc 이 있어야 0
  [ -z "$2" ] && return 0
  job_block "$1" rust | grep -Ev '^[[:space:]]*#' | grep -Eq 'cargo test[^#]*--doc'
}
real_fences="$(git -C "$REPO_ROOT" ls-files -z -- 'server-rust/*.rs' | (cd "$REPO_ROOT" && doc_fence_files))"
doc_tests_covered "$WORKFLOW" "$real_fences" || fail "실행되는 문서 코드 펜스가 있는데 rust 잡이 cargo test --doc 을 안 돌려요(nextest 는 doc 시험을 안 돌려요): $real_fences"
DOC_FIX="$TMP_DIR/doc-fence"
mkdir -p "$DOC_FIX"
printf '/// 설명\n/// ```\n/// assert_eq!(1, 1);\n/// ```\npub fn a() {}\n' >"$DOC_FIX/with_fence.rs"
printf '//! ```rust,no_run\n//! let x = 1;\n//! ```\n' >"$DOC_FIX/inner_fence.rs"
printf '// 일반 주석 ```\nfn b() { let s = "```"; }\n/// 코드 펜스 없는 문서 주석\npub fn c() {}\n' >"$DOC_FIX/no_fence.rs"
printf '/// 예시:\n/// ```text\n/// not a test\n/// ```\npub fn d() {}\n/// ```json\n/// {}\n/// ```\npub fn e() {}\n' >"$DOC_FIX/text_fence.rs"
[ "$(printf '%s\0' "$DOC_FIX/with_fence.rs" | doc_fence_files)" = "$DOC_FIX/with_fence.rs" ] || fail "doc 펜스 탐지기가 /// 의 실행되는 코드 펜스를 못 찾아요"
[ "$(printf '%s\0' "$DOC_FIX/inner_fence.rs" | doc_fence_files)" = "$DOC_FIX/inner_fence.rs" ] || fail "doc 펜스 탐지기가 //! 의 rust,no_run 코드 펜스를 못 찾아요"
[ -z "$(printf '%s\0' "$DOC_FIX/no_fence.rs" | doc_fence_files)" ] || fail "doc 펜스 탐지기가 일반 주석·문자열의 백틱을 펜스로 오인해요"
[ -z "$(printf '%s\0' "$DOC_FIX/text_fence.rs" | doc_fence_files)" ] || fail "doc 펜스 탐지기가 ```text·```json 펜스(또는 그 닫는 펜스)를 시험으로 오인해요"
if doc_tests_covered "$WORKFLOW" "$DOC_FIX/with_fence.rs"; then fail "실행되는 문서 코드 펜스가 생겼는데 rust 잡에 cargo test --doc 이 없는 워크플로가 통과했어요"; fi
awk '{ print } $0 == "          cargo nextest run --workspace --locked --manifest-path server-rust/Cargo.toml --no-fail-fast" { print "          cargo test --doc --workspace --locked --manifest-path server-rust/Cargo.toml" }' "$WORKFLOW" >"$DOC_FIX/with-doc-step.yml"
cmp -s "$WORKFLOW" "$DOC_FIX/with-doc-step.yml" && fail "doc 단계 사본 변이가 적용되지 않았어요(닻 문구가 바뀜)"
doc_tests_covered "$DOC_FIX/with-doc-step.yml" "$DOC_FIX/with_fence.rs" || fail "rust 잡에 cargo test --doc 단계가 있는데 가드가 빨강이에요"
awk '{ print } $0 == "          df -h /" && !d { d = 1; print "          # cargo test --doc --workspace (주석이라 도는 게 아니에요)" }' "$WORKFLOW" >"$DOC_FIX/doc-in-comment.yml"
cmp -s "$WORKFLOW" "$DOC_FIX/doc-in-comment.yml" && fail "doc 주석 사본 변이가 적용되지 않았어요(닻 문구가 바뀜)"
if doc_tests_covered "$DOC_FIX/doc-in-comment.yml" "$DOC_FIX/with_fence.rs"; then fail "주석 속 cargo test --doc 이 doc 시험을 돌리는 것으로 오인돼요"; fi

for required in \
  '  push:' \
  '  schedule:' \
  '  workflow_dispatch:' \
  'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1' \
  'git show origin/main:scripts/check_track_alignment.sh'; do
  grep -Fq "$required" "$MONITOR" || fail "track monitor missing: $required"
done

echo "[pr-ci-guard-test] PASS targets, complete rename-aware classifier fixtures (rust/node/policy lanes), big-PR lane matching without SIGPIPE, classifier faults failing the step, executed gate verdicts, retired web-legacy lane absence, per-tree node jobs, path-selected policy job, gitleaks PR-range fail-closed lane, stable fail-closed gate, REVIEW.md risk table lock, mutation proofs, cache-warm contract (push-only triggers, contents:read, PR jobs never save caches, warm/PR key material and compile arguments equal, nextest doc-test guard), web_browser chromium job contract (#7015), and monitor triggers"
