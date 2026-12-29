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
NIGHTLY="$REPO_ROOT/.github/workflows/security-nightly.yml"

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
  if grep -Fq '    if:' <<<"$gitleaks"; then
    return 1
  fi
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
  # The real scan is the whole gate (no --only), followed by the fast offline ledger regression.
  # Online scanner negative controls (`--online`) run nightly in security-nightly.yml (#6314).
  grep -Fxq '        run: python3 scripts/check_advisories.py' <<<"$advisories" || return 1
  grep -Fxq '        run: bash scripts/tests/test_advisory_gate.sh' <<<"$advisories" || return 1
  if grep -Ev '^[[:space:]]*#' <<<"$advisories" | grep -Fq -- '--online'; then
    return 1
  fi
  # Always on: a new advisory appears without any lockfile change, and a gate that
  # is path-filtered, soft, or waits on another lane would let it through.
  if grep -Fq '    if:' <<<"$advisories"; then
    return 1
  fi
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

nightly_red_proofs_compliant() {
  local nightly_wf="$1"
  local guard_job
  guard_job="$(job_block "$nightly_wf" guard-red-proofs)"
  [ -n "$guard_job" ] || return 1
  if grep -Fq 'pull_request_target' "$nightly_wf"; then
    return 1
  fi
  if grep -Fq 'secrets.' "$nightly_wf"; then
    return 1
  fi
  if grep -E '^[[:space:]]*(- )?uses:' "$nightly_wf" \
    | grep -Ev '@[0-9a-f]{40}([[:space:]]|$)' >/dev/null; then
    return 1
  fi
  if grep -Eq '^    permissions:' <<<"$guard_job"; then
    return 1
  fi
  grep -Fq 'tool: cargo-deny@0.20.2' <<<"$guard_job" || return 1
  grep -Fq 'OSV_VERSION: 2.7.0' <<<"$guard_job" || return 1
  grep -Fq 'OSV_SHA256: 160c6253e2922e9e0a6a9771c5c4c40a4b3c6090b34a3cdd5e80c96cc2e4218b' <<<"$guard_job" || return 1
  grep -Fq 'sha256sum -c -' <<<"$guard_job" || return 1
  grep -Fxq '        run: bash scripts/tests/test_advisory_gate.sh --online' <<<"$guard_job" || return 1
  grep -Fxq '        run: bash scripts/tests/test_security_pack.sh' <<<"$guard_job" || return 1
  grep -Fxq '        run: bash scripts/tests/test_github_track_guardrails.sh' <<<"$guard_job" || return 1
  grep -Fxq '          bash scripts/tests/test_security_claims.sh' <<<"$guard_job" || return 1
  grep -Fxq '          bash scripts/tests/test_unsafe_policy_gate.sh' <<<"$guard_job" || return 1
  if grep -Eq 'continue-on-error|\|\| *true' <<<"$guard_job"; then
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
  grep -Fxq '        run: python3 scripts/check_oort_plugin.py' <<<"$alignment" || return 1
  # #7148: the merged tree is compared with the base it was built from (first
  # parent), every run; track pushes also require contiguous numbers.
  grep -Fxq "          base_oid=\"\$(git rev-parse --verify 'HEAD^1')\"" <<<"$alignment" || return 1
  grep -Fxq '            sh scripts/check_migration_numbers.sh --base "$base_oid" server/Migrations' <<<"$alignment" || return 1
  grep -Fxq '            sh scripts/check_migration_numbers.sh --contiguous --base "$base_oid" server/Migrations' <<<"$alignment" || return 1
  # Always on, like gitleaks: the gate requires `success`, never `skipped`.
  if grep -Fq '    if:' <<<"$alignment"; then
    return 1
  fi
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
    test_policy_integrity_gate \
    test_trusted_policy_runner \
    test_ghcr_notice_bundle \
    test_check_migration_numbers \
    test_migration_number \
    test_verify_merge_tree_lanes; do
    grep -Fxq "          scripts/tests/${fixture}.sh" <<<"$policy" || return 1
  done
  # #7148: the merge-tree lanes test needs cargo and node; a missing tool is red, never a skip.
  grep -Fxq '          for tool in git node npm cargo; do' <<<"$policy" || return 1
  # #6314: the long branch-protection apply/TOCTOU red proof moved to nightly.
  if grep -Ev '^[[:space:]]*#' <<<"$policy" | grep -Fq 'test_github_track_guardrails.sh'; then
    return 1
  fi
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

rust_job_compliant() {
  local rust="$1"
  [ -n "$rust" ] || return 1
  grep -Fxq "    if: needs.changes.outputs.rust == 'true'" <<<"$rust" || return 1
  grep -Fxq '    needs: [changes, rust_build]' <<<"$rust" || return 1
  local builder="$2"
  grep -Fxq '    needs: changes' <<<"$builder" || return 1
  grep -Fxq "    if: needs.changes.outputs.rust == 'true'" <<<"$builder" || return 1
  grep -Fq 'cargo nextest archive --workspace --locked --manifest-path server-rust/Cargo.toml --all-targets ' <<<"$builder" || return 1
  if grep -Eq 'continue-on-error|\|\| *true' <<<"$builder"; then return 1; fi
  [[ "$rust" == *'
      - name: OpenAPI 조립본과 계약 확인
        run: |
          /usr/bin/python3 scripts/openapi_parts.py --check
          /usr/bin/python3 scripts/tests/test_openapi_parts.py
'* ]] || return 1
  grep -Fxq '        run: python3 scripts/tests/pr_ci_rust_external_inputs.py --check-pr-ci .github/workflows/pr-ci.yml .' <<<"$rust" || return 1
  grep -Fxq '        run: python3 scripts/rust_pr_test_targets.py --check --manifest-path server-rust/Cargo.toml' <<<"$rust" || return 1
  grep -Fxq '          scripts/security_pack.sh verify-parts' <<<"$rust" || return 1
  grep -Fxq '          cargo nextest run --cargo-metadata server-rust/target/nextest/cargo-metadata.json --binaries-metadata server-rust/target/nextest/binaries-metadata.json --no-fail-fast' <<<"$rust" || return 1
  grep -Fxq '        run: scripts/check_cargo_licenses.sh' <<<"$rust" || return 1
  if grep -Eq 'continue-on-error|\|\| *true' <<<"$rust"; then
    return 1
  fi
  return 0
}

security_pack_jobs_compliant() {
  local pack pack2="$2" neg_cnt index=0
  for pack in "$@"; do
    index=$((index + 1))
    grep -Fxq "    name: Security pack ($index/5)" <<<"$pack" || return 1
    grep -Fxq "          SECURITY_PACK_SHARD=$index/5 SECURITY_PACK_RAN_FILE=\"\$ran_file\" scripts/security_pack.sh run" <<<"$pack" || return 1
    grep -Fxq "    if: needs.changes.outputs.rust == 'true'" <<<"$pack" || return 1
    grep -Fxq '    needs: [changes, rust_build]' <<<"$pack" || return 1
    grep -Fxq '      ran: ${{ steps.run_pack.outputs.ran }}' <<<"$pack" || return 1
    grep -Fxq '      expected: ${{ steps.run_pack.outputs.expected }}' <<<"$pack" || return 1
    grep -Fxq '        run: scripts/security_pack.sh lint' <<<"$pack" || return 1
    grep -Fxq "      SECURITY_PACK_PREBUILT: '1'" <<<"$pack" || return 1
    grep -Fq 'scripts/security_pack.sh setup' <<<"$pack" || return 1
    grep -Fq "SECURITY_PACK_SHARD='' scripts/security_pack.sh list" <<<"$pack" || return 1
    # #6314: the 50s+ script mutation suite runs in nightly guard-red-proofs, not every Rust PR.
    if grep -Ev '^[[:space:]]*#' <<<"$pack" | grep -Fq 'test_security_pack.sh'; then
      return 1
    fi
    if grep -Eq 'continue-on-error|\|\| *true' <<<"$pack"; then
      return 1
    fi
  done
  # #6389: negative control runs strictly once across all shards (in security_pack_2).
  neg_cnt="$(grep -Ev '^[[:space:]]*#' <<<"$*" | grep -Fc 'scripts/security_pack.sh negative' || true)"
  [ "$neg_cnt" = 1 ] || return 1
  grep -Fxq '        run: scripts/security_pack.sh negative' <<<"$pack2" || return 1
  # #7148: the verify_rls.sh catalog red proof needs PG, so it runs once, in shard 2, after the pack.
  grep -Fxq '        run: bash scripts/tests/test_verify_rls_catalog.sh' <<<"$pack2" || return 1
  [ "$(grep -Ev '^[[:space:]]*#' <<<"$*" | grep -Fc 'test_verify_rls_catalog.sh' || true)" = 1 ] || return 1
  return 0
}

# #6443: security_pack_1 / security_pack_2 must never override SECURITY_PACK_JOBS (<2)
# or SECURITY_PACK_TARGET_DB (!=1) via workflow/job/step env or run scripts, because
# serial/single-DB execution mutates the template source DB that `negative` clones.
read -r -d '' SECURITY_PACK_ISOLATED_DB_RB <<'RUBY' || true
require 'yaml'
wf = YAML.load_file(ARGV[0])
exit 1 unless wf.is_a?(Hash)
jobs = wf['jobs']
exit 1 unless jobs.is_a?(Hash)

valid_jobs = lambda { |v| v.to_s =~ /\A([2-9]|[1-9][0-9]+)\z/ }
valid_target_db = lambda { |v| v.to_s == '1' }

check_env = lambda do |env_map|
  return true unless env_map.is_a?(Hash)
  return false if env_map.key?('SECURITY_PACK_JOBS') && !valid_jobs.call(env_map['SECURITY_PACK_JOBS'])
  return false if env_map.key?('SECURITY_PACK_TARGET_DB') && !valid_target_db.call(env_map['SECURITY_PACK_TARGET_DB'])
  true
end

exit 1 unless check_env.call(wf['env'])

%w[security_pack_1 security_pack_2 security_pack_3 security_pack_4 security_pack_5].each do |jname|
  job = jobs[jname]
  exit 1 unless job.is_a?(Hash)
  exit 1 unless check_env.call(job['env'])
  steps = job['steps']
  exit 1 unless steps.is_a?(Array)
  steps.each do |st|
    next unless st.is_a?(Hash)
    exit 1 unless check_env.call(st['env'])
    run_src = st['run']
    next unless run_src.is_a?(String)
    run_src.each_line do |line|
      next if line =~ /\A\s*#/
      line.scan(/(?<![A-Za-z0-9_])(SECURITY_PACK_JOBS|SECURITY_PACK_TARGET_DB)=([^\s;#&|)]*)/) do |k, raw|
        val = raw.sub(/\A["']/, '').sub(/["']\z/, '')
        if k == 'SECURITY_PACK_JOBS'
          exit 1 unless valid_jobs.call(val)
        else
          exit 1 unless valid_target_db.call(val)
        end
      end
    end
  end
end
exit 0
RUBY

security_pack_isolated_db_compliant() {
  local workflow="$1"
  command -v ruby >/dev/null 2>&1 || fail "ruby is required for security_pack isolated-DB YAML guard"
  ruby -ryaml -e "$SECURITY_PACK_ISOLATED_DB_RB" -- "$workflow"
}

# #8031 review: the two web shards report their own "undivided" list, so anything that changes what both
# of them see (an `env` on the job or the workflow, `defaults`, a write to GITHUB_ENV, an extra step)
# shrinks both lists together and the union still matches. Their shape is therefore fixed: these job
# keys, these commands in this order, and one env entry on the install step.
read -r -d '' WEB_SHARD_SHAPE_RB <<'RUBY' || true
require 'yaml'
wf = YAML.load_file(ARGV[0])
exit 1 if wf.key?('env') || wf.key?('defaults')
[1, 2].each do |i|
  job = wf.dig('jobs', "node_web_test_#{i}")
  exit 1 unless job.is_a?(Hash)
  exit 1 unless job.keys.sort == %w[if name needs outputs runs-on steps timeout-minutes]
  exit 1 unless job['runs-on'] == 'ubuntu-latest'
  steps = job['steps']
  exit 1 unless steps.map { |s| s['run'] }.compact == [
    'npm ci', 'npm ci --prefix clients/web', "npm --prefix clients/web run test:shard -- #{i}/2"
  ]
  exit 1 unless steps.map { |s| s['uses'].to_s.split('@').first }.compact.reject(&:empty?) ==
                %w[actions/checkout actions/setup-node actions/cache/restore]
  steps.each do |s|
    exit 1 if (s.keys - %w[name id uses with run env]).any?
    next unless s.key?('env')
    exit 1 unless s['run'] == 'npm ci --prefix clients/web' && s['env'] == { 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD' => '1' }
  end
end
%w[node_mobile node_mobile_2 node_mobile_3].each_with_index do |name, i|
  job = wf.dig('jobs', name)
  exit 1 unless job && job.keys.sort == %w[if name needs outputs runs-on steps timeout-minutes]
  title = i.zero? ? '타입체크 + 단위 시험' : "단위 시험 (#{i+1}/3)"
  exit 1 unless job['name'] == "TS mobile — #{title}"
  exit 1 unless job['needs'] == 'changes' && job['if'] == "needs.changes.outputs.node == 'true'"
  exit 1 unless job['runs-on'] == 'ubuntu-latest'
  exit 1 unless job['outputs'] == { 'ran' => '${{ steps.lists.outputs.ran }}', 'expected' => '${{ steps.lists.outputs.expected }}' }
  steps = job['steps']
  exit 1 unless steps.all? { |st| (st.keys - %w[name id uses with run]).empty? }
  exit 1 unless steps.map { |st| st['uses'].to_s.split('@').first }.compact.reject(&:empty?) ==
                %w[actions/checkout actions/setup-node actions/cache/restore]
  commands = ['npm ci', 'npm ci --prefix clients/mobile']
  commands += ['npm --prefix clients/mobile run typecheck', 'npm --prefix clients/mobile run lint -- --quiet'] if i.zero?
  commands << %Q(npm --prefix clients/mobile run test -- --silent --shard=#{i+1}/3 --json --outputFile="$RUNNER_TEMP/mobile.json")
  commands << 'node scripts/mobile_test_lists.mjs'
  exit 1 unless steps.last['id'] == 'lists' && steps.map { |st| st['run'] }.compact == commands
end
RUBY
web_shard_shape_compliant() { ruby -e "$WEB_SHARD_SHAPE_RB" -- "$1"; }

node_jobs_compliant() {
  local node_core="$1" node_web="$2" node_mobile="$3" node_web_test_1="$4" node_web_test_2="$5" node_job shard=0
  for node_job in "$node_core" "$node_web" "$node_mobile" "$node_web_test_1" "$node_web_test_2"; do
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
  grep -Fxq '        run: npm run lint --workspace @momo/core' <<<"$node_core" || return 1
  grep -Fxq '        run: npm run test --workspace @momo/core' <<<"$node_core" || return 1
  grep -Fxq '        run: npm --prefix clients/web run typecheck' <<<"$node_web" || return 1
  grep -Fxq '        run: npm --prefix clients/web run lint' <<<"$node_web" || return 1
  grep -Fxq '        run: bash scripts/design_preflight_web.sh' <<<"$node_web" || return 1
  # #8031: the web unit tests run as two shards, each naming its own number once. The gate compares
  # what they ran with the undivided list, so both outputs must come from the test step.
  for node_job in "$node_web_test_1" "$node_web_test_2"; do
    shard=$((shard + 1))
    grep -Fxq "    name: TS web — 단위 시험 ($shard/2)" <<<"$node_job" || return 1
    grep -Fxq "        run: npm --prefix clients/web run test:shard -- $shard/2" <<<"$node_job" || return 1
    [ "$(grep -Fc 'test:shard' <<<"$node_job")" = 1 ] || return 1
    grep -Fxq '      ran: ${{ steps.run_tests.outputs.ran }}' <<<"$node_job" || return 1
    grep -Fxq '      expected: ${{ steps.run_tests.outputs.expected }}' <<<"$node_job" || return 1
    [[ "$node_job" == *'
        id: run_tests
        run: npm --prefix clients/web run test:shard '* ]] || return 1
  done
  node_web_theme_bundle_step_compliant "$node_web" || return 1
  grep -Fxq '        run: npm --prefix clients/mobile run typecheck' <<<"$node_mobile" || return 1
  grep -Fxq '        run: npm --prefix clients/mobile run test -- --silent --shard=1/3 --json --outputFile="$RUNNER_TEMP/mobile.json"' <<<"$node_mobile" || return 1
  # #6314: Maestro syntax check moved out of node_mobile into its own path-filtered job.
  if grep -Ev '^[[:space:]]*#' <<<"$node_mobile" | grep -Eq 'check-maestro-syntax|MAESTRO_VERSION'; then
    return 1
  fi
  return 0
}

maestro_syntax_job_compliant() {
  local maestro="$1"
  [ -n "$maestro" ] || return 1
  grep -Fxq "    if: needs.changes.outputs.maestro == 'true'" <<<"$maestro" || return 1
  grep -Fxq '    needs: changes' <<<"$maestro" || return 1
  grep -Fq 'persist-credentials: false' <<<"$maestro" || return 1
  grep -Fq 'MAESTRO_VERSION: 2.8.0' <<<"$maestro" || return 1
  grep -Fq 'MAESTRO_SHA256: b3e561161904fb391875ca5834d5b22cf0b01c052dd1b408ad83e30d8f8951b3' <<<"$maestro" || return 1
  grep -Fq 'sha256sum -c -' <<<"$maestro" || return 1
  grep -Fxq '        run: bash clients/mobile/scripts/check-maestro-syntax.sh' <<<"$maestro" || return 1
  if grep -Fq 'secrets.' <<<"$maestro"; then
    return 1
  fi
  if grep -Eq 'continue-on-error|\|\| *true' <<<"$maestro"; then
    return 1
  fi
  return 0
}

guard_red_proof_jobs_compliant() {
  local g_pack="$1" g_track="$2" g_adv="$3" g_claims="$4" g_unsafe="$5"
  local pair key job
  for pair in \
    "guard_security_pack:$g_pack" \
    "guard_track_guardrails:$g_track" \
    "guard_advisories_online:$g_adv" \
    "guard_security_claims:$g_claims" \
    "guard_unsafe_policy:$g_unsafe"; do
    key="${pair%%:*}"
    job="${pair#*:}"
    [ -n "$job" ] || return 1
    grep -Fxq '    needs: changes' <<<"$job" || return 1
    grep -Fxq "    if: needs.changes.outputs.${key} == 'true'" <<<"$job" || return 1
    grep -Fq 'persist-credentials: false' <<<"$job" || return 1
    if grep -Eq '^    permissions:' <<<"$job"; then
      return 1
    fi
    if grep -Ev '^[[:space:]]*#' <<<"$job" | grep -Fq 'secrets.'; then
      return 1
    fi
    if grep -Eq '^        if:' <<<"$job"; then
      return 1
    fi
    if grep -Ev '^[[:space:]]*#' <<<"$job" | grep -Eq 'continue-on-error|\|\| *true'; then
      return 1
    fi
  done
  grep -Fxq '        run: bash scripts/tests/test_security_pack.sh' <<<"$g_pack" || return 1
  grep -Fxq '        run: bash scripts/tests/test_github_track_guardrails.sh' <<<"$g_track" || return 1
  grep -Fq 'tool: cargo-deny@0.20.2' <<<"$g_adv" || return 1
  grep -Fq 'OSV_VERSION: 2.7.0' <<<"$g_adv" || return 1
  grep -Fq 'OSV_SHA256: 160c6253e2922e9e0a6a9771c5c4c40a4b3c6090b34a3cdd5e80c96cc2e4218b' <<<"$g_adv" || return 1
  grep -Fq 'sha256sum -c -' <<<"$g_adv" || return 1
  grep -Fq 'osv-scanner/releases/download/v${OSV_VERSION}/' <<<"$g_adv" || return 1
  grep -Fxq '        run: bash scripts/tests/test_advisory_gate.sh --online' <<<"$g_adv" || return 1
  grep -Fxq '        run: bash scripts/tests/test_security_claims.sh' <<<"$g_claims" || return 1
  grep -Fxq '        run: bash scripts/tests/test_unsafe_policy_gate.sh' <<<"$g_unsafe" || return 1
  return 0
}

# shellcheck disable=SC2016 # Literal workflow shell contracts, not expansions.
gate_job_compliant() {
  local gate="$1" dependency wiring upper
  [ -n "$gate" ] || return 1
  for dependency in \
    changes alignment gitleaks advisories policy \
    guard_security_pack guard_track_guardrails guard_advisories_online \
    guard_security_claims guard_unsafe_policy \
    rust_build security_pack_4 security_pack_5 web_browser_1 web_browser_2 web_browser_3 web_browser_4 rust rust_inputs security_pack_1 security_pack_2 security_pack_3 \
    node_core node_web node_web_test_1 node_web_test_2 node_mobile node_mobile_2 node_mobile_3 maestro_syntax; do
    grep -Fxq "      - $dependency" <<<"$gate" || return 1
  done
  if grep -Fq "      - contract" <<<"$gate"; then
    return 1
  fi
  # The single `node` and single `security_pack` jobs no longer exist; a leftover
  # dependency on either would make the gate wait for a job nobody defines.
  if grep -Fxq "      - node" <<<"$gate"; then
    return 1
  fi
  if grep -Fxq "      - security_pack" <<<"$gate"; then
    return 1
  fi
  # Every *_RESULT env var reads its OWN job, as an exact line. A result wired to a
  # neighbour (NODE_WEB_RESULT from node_core, say) keeps the job in `needs` and the
  # require_optional_lane line in place, yet lets that job fail unseen (#4696).
  for wiring in \
    CHANGES_RESULT:changes ALIGNMENT_RESULT:alignment GITLEAKS_RESULT:gitleaks \
    ADVISORIES_RESULT:advisories POLICY_RESULT:policy \
    GUARD_SECURITY_PACK_RESULT:guard_security_pack \
    GUARD_TRACK_GUARDRAILS_RESULT:guard_track_guardrails \
    GUARD_ADVISORIES_ONLINE_RESULT:guard_advisories_online \
    GUARD_SECURITY_CLAIMS_RESULT:guard_security_claims \
    GUARD_UNSAFE_POLICY_RESULT:guard_unsafe_policy \
    RUST_BUILD_RESULT:rust_build SECURITY_PACK_4_RESULT:security_pack_4 SECURITY_PACK_5_RESULT:security_pack_5 WEB_BROWSER_1_RESULT:web_browser_1 WEB_BROWSER_2_RESULT:web_browser_2 WEB_BROWSER_3_RESULT:web_browser_3 WEB_BROWSER_4_RESULT:web_browser_4 \
    RUST_INPUTS_RESULT:rust_inputs RUST_RESULT:rust SECURITY_PACK_1_RESULT:security_pack_1 SECURITY_PACK_2_RESULT:security_pack_2 SECURITY_PACK_3_RESULT:security_pack_3 \
    NODE_CORE_RESULT:node_core NODE_WEB_RESULT:node_web NODE_MOBILE_RESULT:node_mobile NODE_MOBILE_2_RESULT:node_mobile_2 NODE_MOBILE_3_RESULT:node_mobile_3 \
    NODE_WEB_TEST_1_RESULT:node_web_test_1 NODE_WEB_TEST_2_RESULT:node_web_test_2 \
    MAESTRO_SYNTAX_RESULT:maestro_syntax; do
    grep -Fxq "      ${wiring%%:*}: \${{ needs.${wiring#*:}.result }}" <<<"$gate" || return 1
  done
  for wiring in security_pack_1 security_pack_2 security_pack_3 security_pack_4 security_pack_5 node_web_test_1 node_web_test_2 node_mobile node_mobile_2 node_mobile_3; do
    upper="$(tr '[:lower:]' '[:upper:]' <<<"$wiring")"
    grep -Fxq "      ${upper}_RAN: \${{ needs.${wiring}.outputs.ran }}" <<<"$gate" || return 1
    grep -Fxq "      ${upper}_EXPECTED: \${{ needs.${wiring}.outputs.expected }}" <<<"$gate" || return 1
  done
  grep -Fq "      POLICY_SELECTED: \${{ needs.changes.outputs.policy }}" <<<"$gate" || return 1
  grep -Fq "      GUARD_SECURITY_PACK_SELECTED: \${{ needs.changes.outputs.guard_security_pack }}" <<<"$gate" || return 1
  grep -Fq "      GUARD_TRACK_GUARDRAILS_SELECTED: \${{ needs.changes.outputs.guard_track_guardrails }}" <<<"$gate" || return 1
  grep -Fq "      GUARD_ADVISORIES_ONLINE_SELECTED: \${{ needs.changes.outputs.guard_advisories_online }}" <<<"$gate" || return 1
  grep -Fq "      GUARD_SECURITY_CLAIMS_SELECTED: \${{ needs.changes.outputs.guard_security_claims }}" <<<"$gate" || return 1
  grep -Fq "      GUARD_UNSAFE_POLICY_SELECTED: \${{ needs.changes.outputs.guard_unsafe_policy }}" <<<"$gate" || return 1
  grep -Fxq '      RUST_INPUTS_SELECTED: ${{ needs.changes.outputs.rust_inputs }}' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$RUST_INPUTS_SELECTED" "$RUST_INPUTS_RESULT" rust_inputs' <<<"$gate" || return 1
  grep -Fq "      RUST_SELECTED: \${{ needs.changes.outputs.rust }}" <<<"$gate" || return 1
  grep -Fq "      NODE_SELECTED: \${{ needs.changes.outputs.node }}" <<<"$gate" || return 1
  grep -Fq "      MAESTRO_SELECTED: \${{ needs.changes.outputs.maestro }}" <<<"$gate" || return 1
  grep -Fxq '    if: always()' <<<"$gate" || return 1
  grep -Fq 'test "$CHANGES_RESULT" = success' <<<"$gate" || return 1
  grep -Fq 'test "$ALIGNMENT_RESULT" = success' <<<"$gate" || return 1
  grep -Fq 'test "$GITLEAKS_RESULT" = success' <<<"$gate" || return 1
  grep -Fq 'test "$ADVISORIES_RESULT" = success' <<<"$gate" || return 1
  grep -Fq 'true:success|false:skipped) ;;' <<<"$gate" || return 1
  grep -Fq 'lane selection/result mismatch:' <<<"$gate" || return 1
  # Every optional lane's result is checked against its own selection output: a
  # selected lane that was skipped (or an unselected one that ran) is red.
  grep -Fxq '          require_optional_lane "$POLICY_SELECTED" "$POLICY_RESULT" policy' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$GUARD_SECURITY_PACK_SELECTED" "$GUARD_SECURITY_PACK_RESULT" guard_security_pack' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$GUARD_TRACK_GUARDRAILS_SELECTED" "$GUARD_TRACK_GUARDRAILS_RESULT" guard_track_guardrails' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$GUARD_ADVISORIES_ONLINE_SELECTED" "$GUARD_ADVISORIES_ONLINE_RESULT" guard_advisories_online' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$GUARD_SECURITY_CLAIMS_SELECTED" "$GUARD_SECURITY_CLAIMS_RESULT" guard_security_claims' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$GUARD_UNSAFE_POLICY_SELECTED" "$GUARD_UNSAFE_POLICY_RESULT" guard_unsafe_policy' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$RUST_SELECTED" "$RUST_RESULT" rust' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$RUST_SELECTED" "$RUST_BUILD_RESULT" rust_build' <<<"$gate" || return 1
  for dependency in 1 2 3 4; do
    grep -Fxq "          require_optional_lane \"\$NODE_SELECTED\" \"\$WEB_BROWSER_${dependency}_RESULT\" web_browser_${dependency}" <<<"$gate" || return 1
  done
  for dependency in 1 2 3 4 5; do
    grep -Fxq "          require_optional_lane \"\$RUST_SELECTED\" \"\$SECURITY_PACK_${dependency}_RESULT\" security_pack_${dependency}" <<<"$gate" || return 1
  done
  for dependency in 1 2; do
    grep -Fxq "          require_optional_lane \"\$NODE_SELECTED\" \"\$NODE_WEB_TEST_${dependency}_RESULT\" node_web_test_${dependency}" <<<"$gate" || return 1
  done
  [[ "$gate" == *'
          if [ "$RUST_SELECTED" = true ]; then
            verify_shard_union security_pack '*' 5 \
              "$SECURITY_PACK_1_EXPECTED" "$SECURITY_PACK_2_EXPECTED" "$SECURITY_PACK_3_EXPECTED" "$SECURITY_PACK_4_EXPECTED" "$SECURITY_PACK_5_EXPECTED" \
              "$SECURITY_PACK_1_RAN" "$SECURITY_PACK_2_RAN" "$SECURITY_PACK_3_RAN" "$SECURITY_PACK_4_RAN" "$SECURITY_PACK_5_RAN"
          fi
          if [ "$NODE_SELECTED" = true ]; then
            verify_shard_union node_web_test '*' 2 \
              "$(unpack_list "$NODE_WEB_TEST_1_EXPECTED")" "$(unpack_list "$NODE_WEB_TEST_2_EXPECTED")" \
              "$(unpack_list "$NODE_WEB_TEST_1_RAN")" "$(unpack_list "$NODE_WEB_TEST_2_RAN")"
            verify_shard_union node_mobile '*' 3 \
              "$(unpack_list "$NODE_MOBILE_EXPECTED")" "$(unpack_list "$NODE_MOBILE_2_EXPECTED")" "$(unpack_list "$NODE_MOBILE_3_EXPECTED")" \
              "$(unpack_list "$NODE_MOBILE_RAN")" "$(unpack_list "$NODE_MOBILE_2_RAN")" "$(unpack_list "$NODE_MOBILE_3_RAN")"
          fi
'* ]] || return 1
  grep -Fxq '          require_optional_lane "$NODE_SELECTED" "$NODE_CORE_RESULT" node_core' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$NODE_SELECTED" "$NODE_WEB_RESULT" node_web' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$NODE_SELECTED" "$NODE_MOBILE_RESULT" node_mobile' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$NODE_SELECTED" "$NODE_MOBILE_2_RESULT" node_mobile_2' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$NODE_SELECTED" "$NODE_MOBILE_3_RESULT" node_mobile_3' <<<"$gate" || return 1
  grep -Fxq '          require_optional_lane "$MAESTRO_SELECTED" "$MAESTRO_SYNTAX_RESULT" maestro_syntax' <<<"$gate" || return 1
  return 0
}

workflow_compliant() {
  local workflow="$1"
  local changes alignment policy gitleaks advisories rust security_pack security_pack_1 security_pack_2 security_pack_3 contract gate
  local node_core node_web node_web_test_1 node_web_test_2 node_mobile maestro_syntax
  local guard_security_pack guard_track_guardrails guard_advisories_online guard_security_claims guard_unsafe_policy
  changes="$(job_block "$workflow" changes)"
  alignment="$(job_block "$workflow" alignment)"
  policy="$(job_block "$workflow" policy)"
  guard_security_pack="$(job_block "$workflow" guard_security_pack)"
  guard_track_guardrails="$(job_block "$workflow" guard_track_guardrails)"
  guard_advisories_online="$(job_block "$workflow" guard_advisories_online)"
  guard_security_claims="$(job_block "$workflow" guard_security_claims)"
  guard_unsafe_policy="$(job_block "$workflow" guard_unsafe_policy)"
  gitleaks="$(job_block "$workflow" gitleaks)"
  advisories="$(job_block "$workflow" advisories)"
  rust="$(job_block "$workflow" rust)"
  security_pack="$(job_block "$workflow" security_pack)"
  security_pack_1="$(job_block "$workflow" security_pack_1)"
  security_pack_2="$(job_block "$workflow" security_pack_2)"
  security_pack_3="$(job_block "$workflow" security_pack_3)"
  node_core="$(job_block "$workflow" node_core)"
  node_web="$(job_block "$workflow" node_web)"
  node_web_test_1="$(job_block "$workflow" node_web_test_1)"
  node_web_test_2="$(job_block "$workflow" node_web_test_2)"
  node_mobile="$(job_block "$workflow" node_mobile)"
  maestro_syntax="$(job_block "$workflow" maestro_syntax)"
  contract="$(job_block "$workflow" contract)"
  gate="$(job_block "$workflow" gate)"

  [ -n "$changes" ] && [ -n "$alignment" ] && [ -n "$policy" ] && [ -n "$gitleaks" ] \
    && [ -n "$guard_security_pack" ] && [ -n "$guard_track_guardrails" ] \
    && [ -n "$guard_advisories_online" ] && [ -n "$guard_security_claims" ] \
    && [ -n "$guard_unsafe_policy" ] \
    && [ -n "$rust" ] && [ -z "$security_pack" ] && [ -n "$security_pack_1" ] && [ -n "$security_pack_2" ] \
    && [ -n "$node_core" ] && [ -n "$node_web" ] \
    && [ -n "$node_mobile" ] && [ -n "$maestro_syntax" ] && [ -n "$gate" ] \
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
  if grep -Fq '    if:' <<<"$changes"; then
    return 1
  fi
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
  grep -Fq 'scripts/design_preflight_' <<<"$changes" || return 1
  grep -Fq 'clients/mobile/maestro/' <<<"$changes" || return 1
  # #4696 / #6314: topology + repo-state check stay in `alignment` (always on); the
  # fast core policy fixtures run in the path-selected `policy` job (decoupled from rust);
  # each guard red proof runs in its own path-selected job when that guard/config/test changes;
  # Maestro syntax runs in its own path-selected `maestro_syntax` job.
  alignment_job_compliant "$alignment" || return 1
  policy_job_compliant "$policy" || return 1
  guard_red_proof_jobs_compliant \
    "$guard_security_pack" "$guard_track_guardrails" "$guard_advisories_online" \
    "$guard_security_claims" "$guard_unsafe_policy" || return 1
  rust_job_compliant "$rust" "$(job_block "$workflow" rust_build)" || return 1
  local inputs
  inputs="$(job_block "$workflow" rust_inputs)"
  grep -Fxq '      rust_inputs: ${{ steps.filter.outputs.rust_inputs }}' <<<"$changes" || return 1
  grep -Fxq '      push_inputs: ${{ steps.filter.outputs.push_inputs }}' <<<"$changes" || return 1
  grep -Fxq "    if: needs.changes.outputs.rust_inputs == 'true'" <<<"$inputs" || return 1
  grep -Fxq "        if: needs.changes.outputs.push_inputs == 'true'" <<<"$inputs" || return 1
  grep -Fxq '      - run: python3 scripts/tests/test_rotation_bound.py' <<<"$inputs" || return 1
  grep -Fxq '        run: cargo test --locked --manifest-path server-rust/Cargo.toml -p momo-push --test vocabulary_parity' <<<"$inputs" || return 1
  if grep -Eq 'continue-on-error|\|\| *true' <<<"$inputs"; then return 1; fi
  security_pack_jobs_compliant "$security_pack_1" "$security_pack_2" "$security_pack_3" \
    "$(job_block "$workflow" security_pack_4)" "$(job_block "$workflow" security_pack_5)" || return 1
  node_jobs_compliant "$node_core" "$node_web" "$node_mobile" "$node_web_test_1" "$node_web_test_2" || return 1
  maestro_syntax_job_compliant "$maestro_syntax" || return 1
  gate_job_compliant "$gate" || return 1

  # Every third-party action in the required workflow is immutable.
  if grep -E '^[[:space:]]*(- )?uses:' "$workflow" \
    | grep -Ev '@[0-9a-f]{40}([[:space:]]|$)' >/dev/null; then
    return 1
  fi
  security_pack_isolated_db_compliant "$workflow" || return 1
  web_shard_shape_compliant "$workflow" || return 1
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
  'run: npm --prefix clients/web run test:shard -- 1/2' \
  'run: npm --prefix clients/web run test:shard -- 2/2' \
  '      theme_bundle: ${{ steps.filter.outputs.theme_bundle }}' \
  '          ./node_modules/.bin/vite build' \
  '          node gates/gate-theme-bundle.mjs' \
  'run: npm --prefix clients/mobile run test' \
  'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1' \
  'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444' \
  'scripts/tests/test_ghcr_notice_bundle.sh' \
  'scripts/check_ghcr_notice_bundle.sh --stale-only' \
  'run: python3 scripts/check_oort_plugin.py' \
  '  advisories:' \
  '    name: dependency advisory gate' \
  '      ADVISORIES_RESULT: ${{ needs.advisories.result }}' \
  'OSV_SHA256: 160c6253e2922e9e0a6a9771c5c4c40a4b3c6090b34a3cdd5e80c96cc2e4218b' \
  'run: python3 scripts/check_advisories.py' \
  'run: bash scripts/tests/test_advisory_gate.sh' \
  '  guard_security_pack:' \
  '  guard_track_guardrails:' \
  '  guard_advisories_online:' \
  '  guard_security_claims:' \
  '  guard_unsafe_policy:' \
  'run: bash scripts/tests/test_security_pack.sh' \
  'run: bash scripts/tests/test_github_track_guardrails.sh' \
  'run: bash scripts/tests/test_advisory_gate.sh --online' \
  'run: bash scripts/tests/test_security_claims.sh' \
  'run: bash scripts/tests/test_unsafe_policy_gate.sh' \
  '      GUARD_SECURITY_PACK_RESULT: ${{ needs.guard_security_pack.result }}' \
  '      GUARD_TRACK_GUARDRAILS_RESULT: ${{ needs.guard_track_guardrails.result }}' \
  '      GUARD_ADVISORIES_ONLINE_RESULT: ${{ needs.guard_advisories_online.result }}' \
  '      GUARD_SECURITY_CLAIMS_RESULT: ${{ needs.guard_security_claims.result }}' \
  '      GUARD_UNSAFE_POLICY_RESULT: ${{ needs.guard_unsafe_policy.result }}' \
  'run: npm run lint --workspace @momo/core' \
  'run: npm --prefix clients/web run lint' \
  'run: bash scripts/design_preflight_web.sh' \
  '  maestro_syntax:' \
  '      MAESTRO_SYNTAX_RESULT: ${{ needs.maestro_syntax.result }}' \
  '      MAESTRO_SELECTED: ${{ needs.changes.outputs.maestro }}'; do
  grep -Fq -- "$required" "$WORKFLOW" || fail "pr-ci missing: $required"
done

workflow_compliant "$WORKFLOW" || fail "contract/gate dependency or failure propagation drift"
nightly_red_proofs_compliant "$NIGHTLY" || fail "security-nightly guard-red-proofs contract drift"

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

# #7148: each newly wired check must turn the contract red when its line goes.
for wired in \
  'test_check_migration_numbers\.sh' \
  'test_migration_number\.sh' \
  'test_verify_merge_tree_lanes\.sh' \
  'test_verify_rls_catalog\.sh' \
  'check_migration_numbers\.sh --base' \
  'check_migration_numbers\.sh --contiguous --base' \
  'for tool in git node npm cargo'; do
  cp "$WORKFLOW" "$TMP_DIR/missing-wired.yml"
  sed -i.bak "/$wired/d" "$TMP_DIR/missing-wired.yml"
  if cmp -s "$WORKFLOW" "$TMP_DIR/missing-wired.yml"; then
    fail "mutation for $wired changed nothing"
  fi
  if workflow_compliant "$TMP_DIR/missing-wired.yml"; then
    fail "dropped #7148 wiring was accepted: $wired"
  fi
done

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
sed -i.bak '/^    if: always()$/d' "$TMP_DIR/missing-always.yml"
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

cp "$WORKFLOW" "$TMP_DIR/advisories-no-ledger-regression.yml"
sed -i.bak '/test_advisory_gate\.sh/d' "$TMP_DIR/advisories-no-ledger-regression.yml"
if workflow_compliant "$TMP_DIR/advisories-no-ledger-regression.yml"; then
  fail "advisory lane without offline ledger regression was accepted"
fi

cp "$WORKFLOW" "$TMP_DIR/advisories-online-readded.yml"
sed -i.bak 's#run: bash scripts/tests/test_advisory_gate.sh$#run: bash scripts/tests/test_advisory_gate.sh --online#' "$TMP_DIR/advisories-online-readded.yml"
if workflow_compliant "$TMP_DIR/advisories-online-readded.yml"; then
  fail "advisory lane with --online red proofs re-added to PR was accepted"
fi

# Nightly red-proofs contract (#6314): the heavy red proofs moved out of PR CI
# must stay wired, pinned, secret-free, and non-soft in security-nightly.yml.
mutate_nightly() { # <name> <sed expression>
  sed "$2" "$NIGHTLY" > "$TMP_DIR/nightly-$1.yml"
  if cmp -s "$NIGHTLY" "$TMP_DIR/nightly-$1.yml"; then
    fail "nightly-$1 mutation did not apply (anchor text changed)"
  fi
  if nightly_red_proofs_compliant "$TMP_DIR/nightly-$1.yml"; then
    fail "nightly-$1 was accepted"
  fi
}
mutate_nightly drops-advisory-online '/test_advisory_gate\.sh --online/d'
mutate_nightly drops-security-pack-test '/test_security_pack\.sh/d'
mutate_nightly drops-github-guardrails '/test_github_track_guardrails\.sh/d'
mutate_nightly drops-claims-test '/test_security_claims\.sh/d'
mutate_nightly drops-unsafe-test '/test_unsafe_policy_gate\.sh/d'
mutate_nightly osv-no-checksum '/sha256sum -c -/d'
mutate_nightly soft 's/^    name: 게이트 빨강 증명(야간)$/    name: 게이트 빨강 증명(야간)\
    continue-on-error: true/'
mutate_nightly job-perms 's/^    name: 게이트 빨강 증명(야간)$/    name: 게이트 빨강 증명(야간)\
    permissions: write-all/'
mutate_nightly mutable-action 's#actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1#actions/checkout@v7#g'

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

for gate_dependency in \
  policy guard_security_pack guard_track_guardrails guard_advisories_online \
  guard_security_claims guard_unsafe_policy \
  rust rust_build security_pack_4 security_pack_5 web_browser_1 web_browser_2 web_browser_3 web_browser_4 \
  node_core node_web node_web_test_1 node_web_test_2 node_mobile node_mobile_2 node_mobile_3 maestro_syntax; do
  mutate_in_job "gate-drops-$gate_dependency" gate "      - $gate_dependency"
done
# shellcheck disable=SC2016 # Literal workflow shell lines, not expansions.
{
  mutate_in_job gate-ignores-policy gate '          require_optional_lane "$POLICY_SELECTED" "$POLICY_RESULT" policy'
  mutate_in_job gate-ignores-guard-security-pack gate '          require_optional_lane "$GUARD_SECURITY_PACK_SELECTED" "$GUARD_SECURITY_PACK_RESULT" guard_security_pack'
  mutate_in_job gate-ignores-guard-track-guardrails gate '          require_optional_lane "$GUARD_TRACK_GUARDRAILS_SELECTED" "$GUARD_TRACK_GUARDRAILS_RESULT" guard_track_guardrails'
  mutate_in_job gate-ignores-guard-advisories-online gate '          require_optional_lane "$GUARD_ADVISORIES_ONLINE_SELECTED" "$GUARD_ADVISORIES_ONLINE_RESULT" guard_advisories_online'
  mutate_in_job gate-ignores-guard-security-claims gate '          require_optional_lane "$GUARD_SECURITY_CLAIMS_SELECTED" "$GUARD_SECURITY_CLAIMS_RESULT" guard_security_claims'
  mutate_in_job gate-ignores-guard-unsafe-policy gate '          require_optional_lane "$GUARD_UNSAFE_POLICY_SELECTED" "$GUARD_UNSAFE_POLICY_RESULT" guard_unsafe_policy'
  mutate_in_job gate-ignores-node-core gate '          require_optional_lane "$NODE_SELECTED" "$NODE_CORE_RESULT" node_core'
  mutate_in_job gate-ignores-node-web gate '          require_optional_lane "$NODE_SELECTED" "$NODE_WEB_RESULT" node_web'
  mutate_in_job gate-ignores-node-web-test-1 gate '          require_optional_lane "$NODE_SELECTED" "$NODE_WEB_TEST_1_RESULT" node_web_test_1'
  mutate_in_job gate-ignores-node-web-test-2 gate '          require_optional_lane "$NODE_SELECTED" "$NODE_WEB_TEST_2_RESULT" node_web_test_2'
  mutate_in_job gate-web-test-2-ran-unset gate '      NODE_WEB_TEST_2_RAN: ${{ needs.node_web_test_2.outputs.ran }}'
  mutate_in_job gate-ignores-node-mobile gate '          require_optional_lane "$NODE_SELECTED" "$NODE_MOBILE_RESULT" node_mobile'
  mutate_in_job gate-ignores-maestro-syntax gate '          require_optional_lane "$MAESTRO_SELECTED" "$MAESTRO_SYNTAX_RESULT" maestro_syntax'
}
for guard_spec in \
  'guard_security_pack:        run: bash scripts/tests/test_security_pack.sh' \
  'guard_track_guardrails:        run: bash scripts/tests/test_github_track_guardrails.sh' \
  'guard_advisories_online:        run: bash scripts/tests/test_advisory_gate.sh --online' \
  'guard_security_claims:        run: bash scripts/tests/test_security_claims.sh' \
  'guard_unsafe_policy:        run: bash scripts/tests/test_unsafe_policy_gate.sh'; do
  guard_job="${guard_spec%%:*}"
  guard_run="${guard_spec#*:}"
  mutate_in_job "${guard_job}-unconditional" "$guard_job" "    if: needs.changes.outputs.${guard_job} == 'true'"
  mutate_in_job "${guard_job}-no-needs" "$guard_job" '    needs: changes'
  mutate_in_job "${guard_job}-drops-script" "$guard_job" "$guard_run"
done
mutate_in_job guard-advisories-no-checksum guard_advisories_online '          echo "${OSV_SHA256}  $RUNNER_TEMP/osv-bin/osv-scanner" | sha256sum -c -'
for fixture in \
  test_track_alignment_guard test_pr_ci_guardrails \
  test_policy_integrity_gate test_trusted_policy_runner test_ghcr_notice_bundle; do
  mutate_in_job "policy-drops-$fixture" policy "          scripts/tests/${fixture}.sh"
done
mutate_in_job policy-unconditional policy "    if: needs.changes.outputs.policy == 'true'"
mutate_in_job stale-check-dropped alignment '        run: scripts/check_ghcr_notice_bundle.sh --stale-only'
mutate_in_job oort-plugin-check-dropped alignment '        run: python3 scripts/check_oort_plugin.py'
mutate_in_job rust-drops-openapi-check rust '          /usr/bin/python3 scripts/openapi_parts.py --check'
mutate_in_job rust-drops-openapi-tests rust '          /usr/bin/python3 scripts/tests/test_openapi_parts.py'
mutate_in_job rust-drops-external-input-guard rust '        run: python3 scripts/tests/pr_ci_rust_external_inputs.py --check-pr-ci .github/workflows/pr-ci.yml .'
mutate_in_job rust-drops-pr-test-targets-guard rust '        run: python3 scripts/rust_pr_test_targets.py --check --manifest-path server-rust/Cargo.toml'
# shellcheck disable=SC2016 # Literal workflow shell lines, not expansions.
{
  mutate_in_job rust-drops-nextest-run rust '          cargo nextest run --cargo-metadata server-rust/target/nextest/cargo-metadata.json --binaries-metadata server-rust/target/nextest/binaries-metadata.json --no-fail-fast'
}
mutate_in_job rust-drops-cargo-licenses rust '        run: scripts/check_cargo_licenses.sh'
mutate_in_job security-pack-1-drops-lint security_pack_1 '        run: scripts/security_pack.sh lint'
mutate_in_job security-pack-2-drops-lint security_pack_2 '        run: scripts/security_pack.sh lint'
mutate_in_job security-pack-2-drops-negative security_pack_2 '        run: scripts/security_pack.sh negative'
mutate_in_job security-pack-1-drops-ran-output security_pack_1 '      ran: ${{ steps.run_pack.outputs.ran }}'
mutate_in_job security-pack-2-drops-expected-output security_pack_2 '      expected: ${{ steps.run_pack.outputs.expected }}'
mutate_in_job node-core-no-license-gate node_core '        run: node scripts/check_npm_licenses.mjs'
mutate_in_job node-core-no-typecheck node_core '        run: npm run typecheck --workspace @momo/core'
mutate_in_job node-core-no-lint node_core '        run: npm run lint --workspace @momo/core'
mutate_in_job node-core-no-test node_core '        run: npm run test --workspace @momo/core'
mutate_in_job node-web-no-typecheck node_web '        run: npm --prefix clients/web run typecheck'
mutate_in_job node-web-no-lint node_web '        run: npm --prefix clients/web run lint'
mutate_in_job node-web-no-design-preflight node_web '        run: bash scripts/design_preflight_web.sh'
mutate_in_job node-web-test-1-no-test node_web_test_1 '        run: npm --prefix clients/web run test:shard -- 1/2'
mutate_in_job node-web-test-2-no-test node_web_test_2 '        run: npm --prefix clients/web run test:shard -- 2/2'
mutate_in_job node-web-test-2-no-ran node_web_test_2 '      ran: ${{ steps.run_tests.outputs.ran }}'
mutate_in_job node-web-test-1-no-expected node_web_test_1 '      expected: ${{ steps.run_tests.outputs.expected }}'
mutate_in_job node-web-test-1-no-root-install node_web_test_1 '        run: npm ci'
mutate_in_job node-web-no-root-install node_web '        run: npm ci'
mutate_in_job changes-no-theme-bundle-output changes '      theme_bundle: ${{ steps.filter.outputs.theme_bundle }}'
mutate_in_job node-web-no-theme-bundle-if node_web "        if: needs.changes.outputs.theme_bundle == 'true'"
mutate_in_job node-web-no-theme-bundle-cwd node_web '        working-directory: clients/web'
mutate_in_job node-web-no-theme-bundle-build node_web '          ./node_modules/.bin/vite build'
mutate_in_job node-web-no-theme-bundle-gate node_web '          node gates/gate-theme-bundle.mjs'
mutate_in_job node-mobile-no-typecheck node_mobile '        run: npm --prefix clients/mobile run typecheck'
mutate_in_job node-mobile-no-test node_mobile '        run: npm --prefix clients/mobile run test -- --silent --shard=1/3 --json --outputFile="$RUNNER_TEMP/mobile.json"'
mutate_in_job node-mobile-no-root-install node_mobile '        run: npm ci'
mutate_in_job maestro-unconditional maestro_syntax "    if: needs.changes.outputs.maestro == 'true'"
mutate_in_job maestro-no-needs maestro_syntax '    needs: changes'
mutate_in_job maestro-no-checksum maestro_syntax '          echo "${MAESTRO_SHA256}  $tmp/maestro.zip" | sha256sum -c -'
mutate_in_job maestro-no-check-script maestro_syntax '        run: bash clients/mobile/scripts/check-maestro-syntax.sh'

mutate_in_job policy-no-needs policy '    needs: changes'
for node_job_name in node_core node_web node_web_test_1 node_web_test_2 node_mobile; do
  mutate_in_job "$node_job_name-unconditional" "$node_job_name" "    if: needs.changes.outputs.node == 'true'"
  mutate_in_job "$node_job_name-no-needs" "$node_job_name" '    needs: changes'
done
# shellcheck disable=SC2016 # Literal workflow shell lines, not expansions.
{
  mutate_in_job gate-ignores-inputs gate '          require_optional_lane "$RUST_INPUTS_SELECTED" "$RUST_INPUTS_RESULT" rust_inputs'
  mutate_in_job inputs-no-rotation rust_inputs '      - run: python3 scripts/tests/test_rotation_bound.py'
  mutate_in_job inputs-no-push rust_inputs '        run: cargo test --locked --manifest-path server-rust/Cargo.toml -p momo-push --test vocabulary_parity'
  mutate_in_job gate-ignores-rust gate '          require_optional_lane "$RUST_SELECTED" "$RUST_RESULT" rust'
  # Both security pack shards and their union check are required: dropping either
  # shard from `needs`, env, selection cross-check, or union verification is red.
  mutate_in_job gate-drops-security-pack-1 gate '      - security_pack_1'
  mutate_in_job gate-drops-security-pack-2 gate '      - security_pack_2'
  mutate_in_job gate-ignores-security-pack-1 gate '          require_optional_lane "$RUST_SELECTED" "$SECURITY_PACK_1_RESULT" security_pack_1'
  mutate_in_job gate-ignores-security-pack-2 gate '          require_optional_lane "$RUST_SELECTED" "$SECURITY_PACK_2_RESULT" security_pack_2'
  mutate_in_job gate-security-pack-1-result-unset gate '      SECURITY_PACK_1_RESULT: ${{ needs.security_pack_1.result }}'
  mutate_in_job gate-security-pack-2-result-unset gate '      SECURITY_PACK_2_RESULT: ${{ needs.security_pack_2.result }}'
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
insert_after_in_job changes-skip-push changes '    name: 변경 경로로 레인 선택' "    if: github.event_name != 'push'"
insert_after_in_job alignment-has-needs alignment '    name: canonical track alignment' '    needs: changes'
insert_after_in_job policy-soft policy '    name: 정책 회귀 fixtures' '    continue-on-error: true'
insert_after_in_job policy-readds-github-guardrails policy '          scripts/tests/test_ghcr_notice_bundle.sh' '          scripts/tests/test_github_track_guardrails.sh'
insert_after_in_job rust-soft rust '    name: cargo test + 카고 라이선스 게이트' '    continue-on-error: true'
insert_after_in_job security-pack-1-readds-test-script security_pack_1 '        run: scripts/security_pack.sh lint' '      - run: bash scripts/tests/test_security_pack.sh'
insert_after_in_job security-pack-1-adds-duplicate-negative security_pack_1 '        run: scripts/security_pack.sh lint' '      - run: scripts/security_pack.sh negative'
mutate_sed security-pack-2-duplicate-shard 's#SECURITY_PACK_SHARD=2/5 #SECURITY_PACK_SHARD=1/5 #'
mutate_sed security-pack-wrong-total 's#SECURITY_PACK_SHARD=2/5 #SECURITY_PACK_SHARD=2/4 #'
mutate_sed gate-drops-mobile-union '/^            verify_shard_union node_mobile /d'
mutate_sed gate-drops-web-test-union '/^            verify_shard_union node_web_test /d'
mutate_sed gate-drops-security-pack-union '/^            verify_shard_union security_pack /d'
mutate_sed node-mobile-duplicate-shard 's#--shard=3/3 #--shard=2/3 #'
mutate_sed node-mobile-wrong-total 's#--shard=2/3 #--shard=2/4 #'
mutate_sed node-web-test-duplicate-shard 's#test:shard -- 2/2#test:shard -- 1/2#'
mutate_sed node-web-test-wrong-total 's#test:shard -- 2/2#test:shard -- 2/3#'
mutate_sed gate-union-fewer-shards 's#^\(            verify_shard_union security_pack .*\) 5 \\$#\1 1 \\#'
# #6443: overriding SECURITY_PACK_JOBS (<2) or SECURITY_PACK_TARGET_DB (!=1) forces serial/source-DB
# execution and can contaminate the template DB cloned by `negative` (negative controls + positive control).
insert_after_in_job security-pack-1-env-jobs-1 security_pack_1 "      SECURITY_PACK_PREBUILT: '1'" '      SECURITY_PACK_JOBS: 1'
insert_after_in_job security-pack-2-env-jobs-1 security_pack_2 "      SECURITY_PACK_PREBUILT: '1'" '      SECURITY_PACK_JOBS: 1'
insert_after_in_job security-pack-1-env-target-db-0 security_pack_1 "      SECURITY_PACK_PREBUILT: '1'" '      SECURITY_PACK_TARGET_DB: 0'
insert_after_in_job security-pack-2-env-target-db-0 security_pack_2 "      SECURITY_PACK_PREBUILT: '1'" '      SECURITY_PACK_TARGET_DB: 0'
insert_after_in_job security-pack-2-env-jobs-expr security_pack_2 "      SECURITY_PACK_PREBUILT: '1'" '      SECURITY_PACK_JOBS: ${{ github.run_attempt }}'
insert_after_in_job security-pack-2-step-env-jobs-1 security_pack_2 '        id: run_pack' '        env:\n          SECURITY_PACK_JOBS: "1"'
insert_after_in_job security-pack-2-step-env-target-db-0 security_pack_2 '        id: run_pack' '        env:\n          SECURITY_PACK_TARGET_DB: "0"'
insert_after_in_job security-pack-2-run-export-jobs-1 security_pack_2 '          set -euo pipefail' '          export SECURITY_PACK_JOBS=1'
insert_after_in_job security-pack-2-run-export-target-db-0 security_pack_2 '          set -euo pipefail' '          export SECURITY_PACK_TARGET_DB=0'
insert_after_in_job security-pack-2-github-env-target-db-0 security_pack_2 '          scripts/security_pack.sh setup' '          echo "SECURITY_PACK_TARGET_DB=0" >> "$GITHUB_ENV"'
mutate_sed workflow-env-target-db-0 $'s/^jobs:$/env:\\\n  SECURITY_PACK_TARGET_DB: 0\\\n\\\njobs:/'
mutate_sed workflow-env-jobs-1 $'s/^jobs:$/env:\\\n  SECURITY_PACK_JOBS: 1\\\n\\\njobs:/'
# Positive control: explicit parallel & isolated-DB values (JOBS>=2, TARGET_DB=1) stay green.
awk -v marker="  security_pack_2:" '
  $0 == marker { active = 1 }
  active && $0 ~ /^  [[:alnum:]_-]+:$/ && $0 != marker { active = 0 }
  { print }
  active && $0 ~ /^      SECURITY_PACK_PREBUILT:/ {
    print "      SECURITY_PACK_JOBS: 2"
    print "      SECURITY_PACK_TARGET_DB: 1"
  }
' "$WORKFLOW" > "$TMP_DIR/security-pack-2-safe-parallel-env.yml"
if cmp -s "$WORKFLOW" "$TMP_DIR/security-pack-2-safe-parallel-env.yml"; then
  fail "security-pack-2-safe-parallel-env positive control did not apply"
fi
if ! workflow_compliant "$TMP_DIR/security-pack-2-safe-parallel-env.yml"; then
  fail "security-pack-2-safe-parallel-env (JOBS=2, TARGET_DB=1) positive control was wrongly rejected"
fi
for shard in 1 2 3 4 5; do
  mutate_in_job "pack-$shard-drops-prebuilt" "security_pack_$shard" "      SECURITY_PACK_PREBUILT: '1'"
done
insert_after_in_job node-web-soft node_web '    name: TS web — 타입체크 + lint + 디자인 사전 검사' '    continue-on-error: true'
# #8031 review: ways to shrink both web lists together without touching the two run lines.
insert_after_in_job node-web-test-1-job-env node_web_test_1 '    runs-on: ubuntu-latest' '    env:\n      WEB_TEST_SHARD_ROOT: /tmp/small'
insert_after_in_job node-web-test-2-defaults node_web_test_2 '    runs-on: ubuntu-latest' '    defaults:\n      run:\n        working-directory: /tmp/small'
insert_after_in_job node-web-test-2-container node_web_test_2 '    runs-on: ubuntu-latest' '    container: node:24'
insert_after_in_job node-web-test-1-step-env node_web_test_1 '        id: run_tests' '        env:\n          NODE_OPTIONS: --require=/tmp/x.js'
insert_after_in_job node-web-test-1-step-if node_web_test_1 '        id: run_tests' '        if: false'
insert_after_in_job node-web-test-2-github-env node_web_test_2 '        run: npm ci --prefix clients/web' '      - run: echo VITEST_X=1 >> "$GITHUB_ENV"'
mutate_sed node-web-test-second-argument 's#test:shard -- 1/2$#test:shard -- 1/2 /tmp/small#'
mutate_sed workflow-env-web-shards $'s/^jobs:$/env:\\\n  WEB_TEST_SHARD_ROOT: \\/tmp\\/small\\\n\\\njobs:/'
insert_after_in_job node-web-test-2-soft node_web_test_2 '    name: TS web — 단위 시험 (2/2)' '    continue-on-error: true'
insert_after_in_job node-mobile-readds-maestro node_mobile '        run: npm --prefix clients/mobile run test -- --silent --shard=1/3 --json --outputFile="$RUNNER_TEMP/mobile.json"' '      - run: bash clients/mobile/scripts/check-maestro-syntax.sh'
insert_after_in_job maestro-soft maestro_syntax '    name: Maestro — 흐름 문법 검사' '    continue-on-error: true'
insert_after_in_job guard-pack-soft guard_security_pack '    name: 가드 빨강 증명 — security_pack' '    continue-on-error: true'
insert_after_in_job guard-pack-step-if guard_security_pack '      - name: 보안 팩 스크립트 · 병렬 · 격리 빨강 증명' '        if: always()'
insert_after_in_job guard-track-soft guard_track_guardrails '    name: 가드 빨강 증명 — github_track_guardrails' '    continue-on-error: true'
insert_after_in_job guard-track-perms guard_track_guardrails '    name: 가드 빨강 증명 — github_track_guardrails' '    permissions: write-all'
insert_after_in_job guard-adv-soft guard_advisories_online '    name: 가드 빨강 증명 — advisories (--online)' '    continue-on-error: true'
insert_after_in_job guard-adv-step-if guard_advisories_online '      - name: 어드바이저리 스캐너 음성 대조 (온라인 픽스처 빨강 증명)' '        if: always()'
insert_after_in_job guard-claims-soft guard_security_claims '    name: 가드 빨강 증명 — security_claims' '    continue-on-error: true'
insert_after_in_job guard-unsafe-soft guard_unsafe_policy '    name: 가드 빨강 증명 — unsafe_policy' '    continue-on-error: true'
insert_after_in_job guard-unsafe-secrets guard_unsafe_policy '    name: 가드 빨강 증명 — unsafe_policy' '    env: { X: "${{ secrets.X }}" }'
# The trusted checker must come from main, never from the PR's own tree.
mutate_sed alignment-checker-from-pr 's#git show "origin/main:scripts/check_track_alignment.sh"#git show "HEAD:scripts/check_track_alignment.sh"#'
# Dropping --all-targets (e.g. reverting to --tests) leaves examples unchecked (#6388).
mutate_sed rust-nextest-drops-all-targets 's#--all-targets --timings#--tests --timings#'
# The gate's own selection mapping and its two always-required results.
mutate_sed policy-selection-mapped-to-rust 's/POLICY_SELECTED: \${{ needs.changes.outputs.policy }}/POLICY_SELECTED: ${{ needs.changes.outputs.rust }}/'
mutate_sed guard-pack-selection-mapped-to-policy 's/GUARD_SECURITY_PACK_SELECTED: \${{ needs.changes.outputs.guard_security_pack }}/GUARD_SECURITY_PACK_SELECTED: ${{ needs.changes.outputs.policy }}/'
mutate_sed guard-track-selection-mapped-to-policy 's/GUARD_TRACK_GUARDRAILS_SELECTED: \${{ needs.changes.outputs.guard_track_guardrails }}/GUARD_TRACK_GUARDRAILS_SELECTED: ${{ needs.changes.outputs.policy }}/'
mutate_sed guard-adv-selection-mapped-to-policy 's/GUARD_ADVISORIES_ONLINE_SELECTED: \${{ needs.changes.outputs.guard_advisories_online }}/GUARD_ADVISORIES_ONLINE_SELECTED: ${{ needs.changes.outputs.policy }}/'
mutate_sed guard-claims-selection-mapped-to-policy 's/GUARD_SECURITY_CLAIMS_SELECTED: \${{ needs.changes.outputs.guard_security_claims }}/GUARD_SECURITY_CLAIMS_SELECTED: ${{ needs.changes.outputs.policy }}/'
mutate_sed guard-unsafe-selection-mapped-to-policy 's/GUARD_UNSAFE_POLICY_SELECTED: \${{ needs.changes.outputs.guard_unsafe_policy }}/GUARD_UNSAFE_POLICY_SELECTED: ${{ needs.changes.outputs.policy }}/'
mutate_sed rust-selection-mapped-to-node 's/      RUST_SELECTED: \${{ needs.changes.outputs.rust }}/      RUST_SELECTED: ${{ needs.changes.outputs.node }}/'
mutate_sed maestro-selection-mapped-to-node 's/      MAESTRO_SELECTED: \${{ needs.changes.outputs.maestro }}/      MAESTRO_SELECTED: ${{ needs.changes.outputs.node }}/'
# Each *_RESULT env var reads its own job: wiring one to a neighbour's result keeps
# the job in `needs` and its require_optional_lane line in place, yet lets that job
# fail unseen. One mutant per variable (<VAR>:<own job>:<neighbour job>).
for wiring in \
  CHANGES_RESULT:changes:alignment ALIGNMENT_RESULT:alignment:changes GITLEAKS_RESULT:gitleaks:changes \
  ADVISORIES_RESULT:advisories:changes POLICY_RESULT:policy:alignment \
  GUARD_SECURITY_PACK_RESULT:guard_security_pack:policy \
  GUARD_TRACK_GUARDRAILS_RESULT:guard_track_guardrails:policy \
  GUARD_ADVISORIES_ONLINE_RESULT:guard_advisories_online:advisories \
  GUARD_SECURITY_CLAIMS_RESULT:guard_security_claims:policy \
  GUARD_UNSAFE_POLICY_RESULT:guard_unsafe_policy:policy \
  RUST_INPUTS_RESULT:rust_inputs:rust RUST_RESULT:rust:changes \
  SECURITY_PACK_1_RESULT:security_pack_1:rust SECURITY_PACK_2_RESULT:security_pack_2:security_pack_1 \
  NODE_WEB_TEST_1_RESULT:node_web_test_1:node_web NODE_WEB_TEST_2_RESULT:node_web_test_2:node_web_test_1 \
  NODE_CORE_RESULT:node_core:node_web \
  NODE_WEB_RESULT:node_web:node_core NODE_MOBILE_RESULT:node_mobile:node_core \
  MAESTRO_SYNTAX_RESULT:maestro_syntax:node_mobile; do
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
  local expected_maestro="${7:-}"
  local expected_g_pack="${8:-}"
  local expected_g_track="${9:-}"
  local expected_g_adv="${10:-}"
  local expected_g_claims="${11:-}"
  local expected_g_unsafe="${12:-}"
  local expected_theme_bundle="${13:-}"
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
  if [[ "$name" == pinned-* && "$expected_rust" == false ]]; then
    grep -Fxq rust_inputs=true "$fixture_dir/output" || fail "$name lost rust_inputs"
    if [[ "$pages_json" == *clients/mobile/* ]]; then
      grep -Fxq push_inputs=true "$fixture_dir/output" || fail "$name lost push_inputs"
    fi
  fi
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
  # #4696 / #6314: policy, maestro, and all 5 guard red-proof lanes must always be emitted as true|false.
  for key in policy maestro guard_security_pack guard_track_guardrails guard_advisories_online guard_security_claims guard_unsafe_policy; do
    actual="$(awk -F= -v key="$key" '$1 == key { value = $2 } END { print value }' "$fixture_dir/output")"
    case "$actual" in
      true|false) ;;
      *) fail "$name classifier emitted no $key lane (got ${actual:-<empty>})" ;;
    esac
    case "$key" in
      policy) expected="$expected_policy" ;;
      maestro) expected="$expected_maestro" ;;
      guard_security_pack) expected="$expected_g_pack" ;;
      guard_track_guardrails) expected="$expected_g_track" ;;
      guard_advisories_online) expected="$expected_g_adv" ;;
      guard_security_claims) expected="$expected_g_claims" ;;
      guard_unsafe_policy) expected="$expected_g_unsafe" ;;
    esac
    if [ -n "$expected" ] && [ "$expected" != any ] && [ "$actual" != "$expected" ]; then
      fail "$name expected $key=$expected, got $actual"
    fi
  done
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
  if [ -n "$expected_theme_bundle" ] && [ "$expected_theme_bundle" != any ] && [ "$theme_actual" != "$expected_theme_bundle" ]; then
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
  true true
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
  true true true true true true true true true

# Duplicate rows cannot masquerade as a complete two-file response.
assert_filter_fixture duplicate-pages \
  '{"changed_files":2}' \
  '[[{"filename":"docs/same.md"},{"filename":"docs/same.md"}]]' \
  true true true true true true true true true

# The API's documented maximum is ambiguous even before listing pages.
assert_filter_fixture api-cap \
  '{"changed_files":3000}' \
  '[[{"filename":"docs/not-consulted.md"}]]' \
  true true true true true true true true true
grep -Fq '3,000-file API cap is ambiguous' "$TMP_DIR/fixture-api-cap/log" \
  || fail "3,000-file fixture did not take the explicit cap fallback"

# A successful HTTP response with the wrong schema is still unknown, not empty.
assert_filter_fixture malformed-metadata \
  '{"changed_files":"2"}' \
  '[[{"filename":"docs/not-consulted.md"}]]' \
  true true true true true true true true true

assert_filter_fixture malformed-pages \
  '{"changed_files":1}' \
  '[[{"filename":17,"status":"modified"}]]' \
  true true true true true true true true true

# The node lane is not under test here; this only keeps its expectation honest.
node_expected_for() {
  case "$1" in
    docs/api/openapi.yaml) echo true ;;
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
full_rust_for() {
  case "$1" in
    packages/momo-core/src/lib/http.ts|clients/web/src/lib/session.ts|clients/mobile/src/push/contract.ts|clients/mobile/ios/MomoPushKit/PushNotification.swift|clients/mobile/modules/momo-push-action-native/ios/MomoPushActionCore.swift|clients/mobile/modules/momo-push-action-native/sim-check/main.swift) echo false ;;
    *) echo true ;;
  esac
}
rust_input_count=0
while IFS= read -r rust_input; do
  [ -n "$rust_input" ] || continue
  probe="$rust_input"
  case "$rust_input" in */) probe="${rust_input}new-file.probe" ;; esac
  rust_input_count=$((rust_input_count + 1))
  assert_filter_fixture "rust-input-$(printf '%s' "$rust_input" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "[[{\"filename\":\"$probe\",\"status\":\"modified\"}]]" \
    "$(full_rust_for "$probe")" "$(node_expected_for "$probe")"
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
  infra/rust/sql/new.sql \
  clients/mobile/ios/MomoPushKit/PushNotification.swift \
  clients/mobile/modules/momo-push-action-native/ios/MomoPushActionCore.swift \
  clients/mobile/modules/momo-push-action-native/sim-check/main.swift \
  clients/mobile/src/push/contract.ts; do
  assert_filter_fixture "pinned-$(printf '%s' "$pinned" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "[[{\"filename\":\"$pinned\",\"status\":\"modified\"}]]" \
    "$(full_rust_for "$pinned")" "$(node_expected_for "$pinned")"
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

# --- #4696 / #6314: policy, maestro & per-guard red-proof path lanes.
# Policy is decoupled from Rust: only scripts, workflows, policy files, docs/REVIEW.md,
# SPDX fixture texts, and infra/security-pack trigger the policy job. Rust-only PRs
# stay policy=false and run the fast external-input + doc-fence guard inside `rust`.
# Maestro runs only when flow files, runners, the syntax checker, or pr-ci.yml change.
# Each of the 5 guard red-proof jobs runs ONLY when its own guard/config/fixture/test
# (or pr-ci.yml) changes; normal PRs default all 5 guard outputs to false.
assert_lane_matrix() { # <path> <rust> <node> <policy> <maestro> [g_pack g_track g_adv g_claims g_unsafe]
  assert_filter_fixture "lane-$(printf '%s' "$1" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "[[{\"filename\":\"$1\",\"status\":\"modified\"}]]" \
    "$2" "$3" "$4" "$5" "${6:-false}" "${7:-false}" "${8:-false}" "${9:-false}" "${10:-false}"
}
assert_lane_matrix scripts/new_gate.sh false false true false
assert_lane_matrix scripts/tests/test_new_gate.sh false false true false
assert_lane_matrix scripts/tests/test_ghcr_notice_bundle.sh false false true false
assert_lane_matrix scripts/tests/test_security_pack.sh false false true false true false false false false
assert_lane_matrix scripts/tests/fixtures/policy-integrity/case.json false false true false
assert_lane_matrix scripts/check_npm_licenses.mjs false true true false
assert_lane_matrix scripts/design_preflight_web.sh false true true false
assert_lane_matrix scripts/design_preflight_core.mjs false true true false
assert_lane_matrix .github/workflows/security-nightly.yml false false true false false false false true false
assert_lane_matrix .github/workflows/pr-ci.yml true true true true true true true true true
assert_lane_matrix .github/labels.json false false true false
assert_lane_matrix .github/ISSUE_TEMPLATE/chore.md false false true false
assert_lane_matrix docs/REVIEW.md false false true false
assert_lane_matrix AGENTS.md false false true false
assert_lane_matrix CONTRIBUTING.md false false true false
assert_lane_matrix deny.toml true false true false false false true false false
assert_lane_matrix osv-scanner.toml false false true false false false true false false
assert_lane_matrix docs/security/claims.yaml false false true false false false false true false
assert_lane_matrix docs/GITHUB_OPS.md false false true false
assert_lane_matrix docs/LOCAL_PR_GATE.md false false true false
assert_lane_matrix docs/TRACKS.md false false true false
assert_lane_matrix docs/adr/0153-ci-stack-selfhosted-runners.md false false true false
# Guard-only PRs: each guard script turns on its own red-proof job (#6314);
# scripts/tests referenced by docs/security/claims.yaml also turn on guard_security_claims (#6339).
assert_lane_matrix scripts/security_pack.sh true false true false true false false false false
assert_lane_matrix scripts/github_track_guardrails.sh false false true false false true false false false
assert_lane_matrix scripts/check_advisories.py false false true false false false true true false
assert_lane_matrix scripts/check_security_claims.py false false true false false false false true false
assert_lane_matrix scripts/check_unsafe_policy.py false false true false false false false true true
# Guard test-only PRs: each test script turns on its own red-proof job (+ guard_security_claims when cited as sabotage evidence).
assert_lane_matrix scripts/tests/test_github_track_guardrails.sh false false true false false true false false false
assert_lane_matrix scripts/tests/test_advisory_gate.sh false false true false false false true true false
assert_lane_matrix scripts/tests/test_security_claims.sh false false true false false false false true false
assert_lane_matrix scripts/tests/test_unsafe_policy_gate.sh false false true false false false false true true
# Security claims evidence bundle (#6339): proof scripts, Rust integration/unit evidence, and TS test evidence.
assert_lane_matrix scripts/check_cargo_licenses.sh true false true false false false false true false
assert_lane_matrix scripts/rust_pr_test_targets.py true false true false
assert_lane_matrix scripts/rust_ci_cache.py true false true false
assert_lane_matrix scripts/tests/test_rust_ci_cache.py true false true false
assert_lane_matrix scripts/mobile_test_lists.mjs false true true false
# #8031 review: every security pack shard prepares its database through these three.
assert_lane_matrix scripts/migrate.sh true false true false
assert_lane_matrix scripts/check_migration_numbers.sh true false true false
assert_lane_matrix scripts/migration_number.sh true false true false
assert_lane_matrix server-rust/crates/momo-db/tests/tenant_catalog_pg.rs true false false false false false false true false
assert_lane_matrix server-rust/bins/momo-server/src/config.rs true false false false false false false true false
assert_lane_matrix packages/momo-core/src/features/timeline/markdown.test.ts true true false false false false false true false
assert_lane_matrix clients/web/src/lib/session.keychain.test.ts false true false false false false false true false
assert_lane_matrix clients/mobile/__tests__/deviceKeyContract.test.ts false true false false false false false true false
# Guard configs, fixtures, and companion inputs.
assert_lane_matrix infra/security-pack/nightly-quarantine.txt true false true false true false false false false
assert_lane_matrix scripts/verify_policy_integrity.sh false false true false false true false false false
assert_lane_matrix scripts/tests/fixtures/advisories/smallvec-1.6.0.Cargo.lock.fixture false false true false false false true false false
assert_lane_matrix SECURITY.md false false false false false false false true false
assert_lane_matrix docs/security/README.ko.md false false false false false false false true false
assert_lane_matrix scripts/local_gate.sh false false true false false false false true false
assert_lane_matrix server-rust/unsafe-allowlist.tsv true false false false false false false false true
assert_lane_matrix server-rust/Cargo.toml true false false false false false false false true
assert_lane_matrix server-rust/crates/momo-wire/Cargo.toml true false false false false false false false true
assert_lane_matrix clients/desktop/src-tauri/Cargo.toml true false false false false false false false true
# The direct-copy ledger's seal and counting rules (#5589): a node file and a policy file.
assert_lane_matrix packages/momo-core/src/i18n/tooling/direct-copy.mjs false true true false
assert_lane_matrix packages/momo-core/src/i18n/tooling/direct-copy-baseline.json false true false false
# Policy fixtures that also touch Rust inputs still trigger both rust and policy.
assert_lane_matrix legal/generated/spdx-texts/MIT.txt true false true false
assert_lane_matrix infra/security-pack/selection.txt true false true false true false false true false
# Pure Rust-lane PRs do NOT trigger policy or any guard red-proof job (#6314).
assert_lane_matrix server-rust/crates/momo-wire/src/lib.rs true false false false
assert_lane_matrix clients/desktop/src-tauri/src/main.rs true false false false
assert_lane_matrix server/Migrations/999_new.sql true false false false
# The bundle and its parts select both consumers. Only Rust runs the Python tools.
assert_lane_matrix docs/api/openapi.yaml true true false false
assert_lane_matrix docs/api/openapi.parts/paths/0040-huddles.yaml.part true true false false
assert_lane_matrix docs/api/openapi.parts/components/schemas/0040-huddles.yaml.part true true false false
assert_lane_matrix scripts/openapi_parts.py true false true false
assert_lane_matrix scripts/openapi_shape_check.py true false true false
assert_lane_matrix scripts/tests/test_openapi_parts.py true false true false
# Maestro flows, checker, installer, and runners trigger maestro_syntax (#6314).
assert_lane_matrix clients/mobile/maestro/00-login.yaml false true false true
assert_lane_matrix clients/mobile/maestro/subflows/login.yaml false true false true
assert_lane_matrix clients/mobile/scripts/check-maestro-syntax.sh false true false true
assert_lane_matrix clients/mobile/scripts/install_maestro.sh false true false true
assert_lane_matrix clients/mobile/scripts/lane-phone.sh false true false true
assert_lane_matrix clients/mobile/scripts/lane-api-ctl.mjs false true false true
assert_lane_matrix clients/mobile/scripts/measure.sh false true false true
assert_lane_matrix clients/mobile/measure/run-enter.sh false true false true
assert_lane_matrix clients/mobile/measure/sheet-drag-run.mjs false true false true
assert_lane_matrix clients/mobile/package.json false true false true
# Non-Maestro mobile/web/core/docs neighbours skip policy, maestro, and all 5 guard red-proofs.
assert_lane_matrix clients/web/src/App.tsx false true false false
assert_lane_matrix clients/mobile/src/App.tsx false true false false
assert_lane_matrix clients/mobile/__tests__/App.test.tsx false true false false
assert_lane_matrix packages/momo-core/src/lib/api.ts false true false false
assert_lane_matrix docs/README.md false false false false
assert_lane_matrix docs/api/notes.md false false false false
assert_lane_matrix docs/adr/0214-security-claims-need-tests.md false false false false
assert_lane_matrix README.md false false false false
assert_lane_matrix CHANGELOG.md false false false false
assert_lane_matrix infra/other.yml false false false false
# A rename out of a policy, maestro, or guard path still selects that lane.
assert_filter_fixture policy-rename-source \
  '{"changed_files":1}' \
  '[[{"filename":"docs/renamed.md","previous_filename":"scripts/old_gate.sh","status":"renamed"}]]' \
  false false true false false false false false false
assert_filter_fixture maestro-rename-source \
  '{"changed_files":1}' \
  '[[{"filename":"docs/renamed.md","previous_filename":"clients/mobile/maestro/old-flow.yaml","status":"renamed"}]]' \
  false true false true false false false false false
assert_filter_fixture guard-rename-source \
  '{"changed_files":1}' \
  '[[{"filename":"docs/renamed.md","previous_filename":"scripts/github_track_guardrails.sh","status":"renamed"}]]' \
  false false true false false true false false false

# Each way the classifier can lose the policy or maestro lane must turn these fixtures red.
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
expect_filter_red "$mutant" mutant-osv '{"changed_files":1}' "$(one_file_pr osv-scanner.toml)" false false true false
mutant="$(mutated_classifier policy-lane-lost-review 's#|docs/REVIEW\\\.md\$##')" \
  || fail "policy-lane-lost-review"
expect_filter_red "$mutant" mutant-review '{"changed_files":1}' "$(one_file_pr docs/REVIEW.md)" false false true false
mutant="$(mutated_classifier policy-lane-lost-github 's#|\\\.github/|docs/REVIEW#|docs/REVIEW#')" \
  || fail "policy-lane-lost-github"
expect_filter_red "$mutant" mutant-github '{"changed_files":1}' "$(one_file_pr .github/workflows/security-nightly.yml)" false false true false
mutant="$(mutated_classifier policy-lane-lost-spdx 's#|legal/generated/spdx-texts/##')" \
  || fail "policy-lane-lost-spdx"
expect_filter_red "$mutant" mutant-spdx '{"changed_files":1}' "$(one_file_pr legal/generated/spdx-texts/MIT.txt)" true false true false
mutant="$(mutated_classifier policy-lane-unknown-state '/^              echo "policy=true"$/d')" \
  || fail "policy-lane-unknown-state"
expect_filter_red "$mutant" mutant-unknown '{"changed_files":2}' '[[{"filename":"docs/only-one.md","status":"modified"}]]' true true true true
mutant="$(mutated_classifier maestro-lane-lost-flows 's#clients/mobile/maestro/|##')" \
  || fail "maestro-lane-lost-flows"
expect_filter_red "$mutant" mutant-maestro-flows '{"changed_files":1}' "$(one_file_pr clients/mobile/maestro/00-login.yaml)" false true false true
mutant="$(mutated_classifier maestro-lane-lost-checker 's#clients/mobile/scripts/check-maestro-syntax\\\.sh\$|##')" \
  || fail "maestro-lane-lost-checker"
expect_filter_red "$mutant" mutant-maestro-checker '{"changed_files":1}' "$(one_file_pr clients/mobile/scripts/check-maestro-syntax.sh)" false true false true
mutant="$(mutated_classifier maestro-lane-unknown-state '/^              echo "maestro=true"$/d')" \
  || fail "maestro-lane-unknown-state"
expect_filter_red "$mutant" mutant-maestro-unknown '{"changed_files":2}' '[[{"filename":"docs/only-one.md","status":"modified"}]]' true true true true
mutant="$(mutated_classifier node-lane-lost-design-preflight 's#|scripts/design_preflight_[^|]*##')" \
  || fail "node-lane-lost-design-preflight"
expect_filter_red "$mutant" mutant-node-preflight '{"changed_files":1}' "$(one_file_pr scripts/design_preflight_web.sh)" false true true false
# Dropping any guard script, fixture, or unknown-state output from the 5 guard lanes must go red.
mutant="$(mutated_classifier guard-pack-lost-script 's#scripts/security_pack\\\.sh\$|##')" \
  || fail "guard-pack-lost-script"
expect_filter_red "$mutant" mutant-guard-pack-script '{"changed_files":1}' "$(one_file_pr scripts/security_pack.sh)" true false true false true false false false false
mutant="$(mutated_classifier guard-pack-lost-infra 's#|infra/security-pack/##')" \
  || fail "guard-pack-lost-infra"
expect_filter_red "$mutant" mutant-guard-pack-infra '{"changed_files":1}' "$(one_file_pr infra/security-pack/nightly-quarantine.txt)" true false true false true false false false false
mutant="$(mutated_classifier guard-track-lost-script 's#scripts/github_track_guardrails\\\.sh\$|##')" \
  || fail "guard-track-lost-script"
expect_filter_red "$mutant" mutant-guard-track-script '{"changed_files":1}' "$(one_file_pr scripts/github_track_guardrails.sh)" false false true false false true false false false
mutant="$(mutated_classifier guard-adv-lost-script '/osv-scanner\\\.toml\$/s#scripts/check_advisories\\\.py\$|##')" \
  || fail "guard-adv-lost-script"
expect_filter_red "$mutant" mutant-guard-adv-script '{"changed_files":1}' "$(one_file_pr scripts/check_advisories.py)" false false true false false false true true false
mutant="$(mutated_classifier guard-adv-lost-fixtures 's#|scripts/tests/fixtures/advisories/##')" \
  || fail "guard-adv-lost-fixtures"
expect_filter_red "$mutant" mutant-guard-adv-fixtures '{"changed_files":1}' "$(one_file_pr scripts/tests/fixtures/advisories/smallvec-1.6.0.Cargo.lock.fixture)" false false true false false false true false false
mutant="$(mutated_classifier guard-claims-lost-script 's#scripts/check_security_claims\\\.py\$|##')" \
  || fail "guard-claims-lost-script"
expect_filter_red "$mutant" mutant-guard-claims-script '{"changed_files":1}' "$(one_file_pr scripts/check_security_claims.py)" false false true false false false false true false
mutant="$(mutated_classifier guard-claims-lost-yaml 's#|docs/security/claims\\\.yaml\$##')" \
  || fail "guard-claims-lost-yaml"
expect_filter_red "$mutant" mutant-guard-claims-yaml '{"changed_files":1}' "$(one_file_pr docs/security/claims.yaml)" false false true false false false false true false
mutant="$(mutated_classifier guard-claims-lost-nightly 's#|\\\.github/workflows/security-nightly\\\.yml\$##')" \
  || fail "guard-claims-lost-nightly"
expect_filter_red "$mutant" mutant-guard-claims-nightly '{"changed_files":1}' "$(one_file_pr .github/workflows/security-nightly.yml)" false false true false false false false true false
mutant="$(mutated_classifier guard-claims-lost-rust-tests 's#|server-rust/(bins|crates)/\[\^/\]+/tests/\.\*\\\.rs\$##')" \
  || fail "guard-claims-lost-rust-tests"
expect_filter_red "$mutant" mutant-guard-claims-rust-tests '{"changed_files":1}' "$(one_file_pr server-rust/crates/momo-db/tests/tenant_catalog_pg.rs)" true false false false false false false true false
mutant="$(mutated_classifier guard-claims-lost-ts-test 's#|packages/momo-core/src/features/timeline/markdown\\\.test\\\.ts\$##')" \
  || fail "guard-claims-lost-ts-test"
expect_filter_red "$mutant" mutant-guard-claims-ts-test '{"changed_files":1}' "$(one_file_pr packages/momo-core/src/features/timeline/markdown.test.ts)" true true false false false false false true false
mutant="$(mutated_classifier guard-claims-lost-rust-src 's#|server-rust/crates/momo-auth/src/dev_token\\\.rs\$##')" \
  || fail "guard-claims-lost-rust-src"
expect_filter_red "$mutant" mutant-guard-claims-rust-src '{"changed_files":1}' "$(one_file_pr server-rust/crates/momo-auth/src/dev_token.rs)" true false false false false false false true false
mutant="$(mutated_classifier guard-unsafe-lost-script '/server-rust\/unsafe-allowlist\\\.tsv\$/s#scripts/check_unsafe_policy\\\.py\$|##')" \
  || fail "guard-unsafe-lost-script"
expect_filter_red "$mutant" mutant-guard-unsafe-script '{"changed_files":1}' "$(one_file_pr scripts/check_unsafe_policy.py)" false false true false false false false true true
mutant="$(mutated_classifier guard-unsafe-lost-allowlist 's#|server-rust/unsafe-allowlist\\\.tsv\$##')" \
  || fail "guard-unsafe-lost-allowlist"
expect_filter_red "$mutant" mutant-guard-unsafe-allowlist '{"changed_files":1}' "$(one_file_pr server-rust/unsafe-allowlist.tsv)" true false false false false false false false true
for g_out in guard_security_pack guard_track_guardrails guard_advisories_online guard_security_claims guard_unsafe_policy; do
  mutant="$(mutated_classifier "${g_out}-unknown-state" "/^              echo \"${g_out}=true\"$/d")" \
    || fail "${g_out}-unknown-state"
  expect_filter_red "$mutant" "mutant-${g_out}-unknown" '{"changed_files":2}' '[[{"filename":"docs/only-one.md","status":"modified"}]]' true true true true true true true true true
done

# --- #6314: the lightweight Rust-job guard (`pr_ci_rust_external_inputs.py --check-pr-ci`)
# must pass on the real workflow and fail when either an external input drops out of the
# rust filter or an executable rustdoc fence appears without `cargo test --doc`.
python3 "$SCRIPT_DIR/pr_ci_rust_external_inputs.py" --check-pr-ci "$WORKFLOW" "$REPO_ROOT" >/dev/null \
  || fail "pr_ci_rust_external_inputs.py --check-pr-ci failed on the real repo"
sed 's#|docs/SELF_HOST_AGENT\\\.md\$##' "$WORKFLOW" > "$TMP_DIR/rust-guard-missing-input.yml"
cmp -s "$WORKFLOW" "$TMP_DIR/rust-guard-missing-input.yml" && fail "rust-guard-missing-input mutation did not apply"
if python3 "$SCRIPT_DIR/pr_ci_rust_external_inputs.py" --check-pr-ci "$TMP_DIR/rust-guard-missing-input.yml" "$REPO_ROOT" >/dev/null 2>&1; then
  fail "pr_ci_rust_external_inputs.py --check-pr-ci accepted a rust filter missing docs/SELF_HOST_AGENT.md"
fi
mkdir -p "$TMP_DIR/doc-fence-repo/server-rust/crates/demo/src" "$TMP_DIR/doc-fence-repo/clients/desktop/src-tauri/src"
for i in $(seq 1 20); do
  mkdir -p "$TMP_DIR/doc-fence-repo/docs/api"
  printf '{}\n' > "$TMP_DIR/doc-fence-repo/docs/api/f${i}.golden.json"
  printf 'const _F%s: &str = include_str!("../../../../docs/api/f%s.golden.json");\n' "$i" "$i" >> "$TMP_DIR/doc-fence-repo/server-rust/crates/demo/src/lib.rs"
done
printf '/// ```\n/// assert_eq!(1, 1);\n/// ```\npub fn demo() {}\n' >> "$TMP_DIR/doc-fence-repo/server-rust/crates/demo/src/lib.rs"
if python3 "$SCRIPT_DIR/pr_ci_rust_external_inputs.py" --check-pr-ci "$WORKFLOW" "$TMP_DIR/doc-fence-repo" >/dev/null 2>&1; then
  fail "pr_ci_rust_external_inputs.py --check-pr-ci accepted an executable doc fence without cargo test --doc"
fi

# --- #6529 (#6501 follow-up): theme_bundle conditional step in node_web ---
# Positive controls: core theme engine, web theme runtime/appearance/theme-file-card,
# gate script, Vite/package config, and pr-ci.yml itself all turn theme_bundle on
# (and are inside node=true). Negative controls: unrelated web/core/mobile/docs/rust
# changes stay false so ordinary PRs pay 0 extra seconds.
assert_theme_bundle_lane() { # <changed path> <node> <theme_bundle>
  assert_filter_fixture "theme-bundle-$(printf '%s' "$1" | tr -c 'A-Za-z0-9\n' '_')" \
    '{"changed_files":1}' \
    "$(one_file_pr "$1")" \
    any "$2" '' '' '' '' '' '' '' "$3"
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
  false true false false false false false false false true
# Uncertain/fallback paths must turn theme_bundle=true (fail-open to running the check).
assert_filter_fixture theme-bundle-incomplete-pages \
  '{"changed_files":2}' \
  '[[{"filename":"docs/only-one.md","status":"modified"}]]' \
  true true true true true true true true true true

mutant="$(mutated_classifier theme-bundle-lost-core-design 's#packages/momo-core/src/design/|##')" \
  || fail "theme-bundle-lost-core-design"
expect_filter_red "$mutant" mutant-theme-core '{"changed_files":1}' "$(one_file_pr packages/momo-core/src/design/derive.ts)" any true '' '' '' '' '' '' '' true
mutant="$(mutated_classifier theme-bundle-lost-web-appearance 's#|clients/web/src/features/settings/appearance/##')" \
  || fail "theme-bundle-lost-web-appearance"
expect_filter_red "$mutant" mutant-theme-appearance '{"changed_files":1}' "$(one_file_pr clients/web/src/features/settings/appearance/ThemeGallery.tsx)" any true '' '' '' '' '' '' '' true
mutant="$(mutated_classifier theme-bundle-lost-gate 's#|clients/web/gates/gate-theme-bundle\\\.mjs\$##')" \
  || fail "theme-bundle-lost-gate"
expect_filter_red "$mutant" mutant-theme-gate '{"changed_files":1}' "$(one_file_pr clients/web/gates/gate-theme-bundle.mjs)" any true '' '' '' '' '' '' '' true
mutant="$(mutated_classifier theme-bundle-lost-main 's#|clients/web/src/main\\\.tsx\$##')" \
  || fail "theme-bundle-lost-main"
expect_filter_red "$mutant" mutant-theme-main '{"changed_files":1}' "$(one_file_pr clients/web/src/main.tsx)" any true '' '' '' '' '' '' '' true
mutant="$(mutated_classifier theme-bundle-lost-lockfile 's#|clients/web/package-lock\\\.json\$##')" \
  || fail "theme-bundle-lost-lockfile"
expect_filter_red "$mutant" mutant-theme-lockfile '{"changed_files":1}' "$(one_file_pr clients/web/package-lock.json)" any true '' '' '' '' '' '' '' true
mutant="$(mutated_classifier theme-bundle-unknown-state '/^              echo "theme_bundle=true"$/d')" \
  || fail "theme-bundle-unknown-state"
expect_filter_red "$mutant" mutant-theme-unknown '{"changed_files":2}' '[[{"filename":"docs/only-one.md","status":"modified"}]]' true true true true true true true true true true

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
assert_big_pr() { # <file count> <first path or ""> <rust> <node> <policy> <maestro> [g_pack g_track g_adv g_claims g_unsafe theme_bundle]
  assert_filter_fixture "big-$1-$(printf '%s' "${2:-none}" | tr -c 'A-Za-z0-9\n' '_')" \
    "{\"changed_files\":$1}" "$(big_pr_pages "$1" "$2")" "$3" "$4" "$5" "$6" \
    "${7:-false}" "${8:-false}" "${9:-false}" "${10:-false}" "${11:-false}" "${12:-false}"
}
for big_count in 1000 2999; do
  # The workflow itself matches all ten patterns on the very first line.
  assert_big_pr "$big_count" .github/workflows/pr-ci.yml true true true true true true true true true true
  # One lane per row: the first line matches only that lane (policy is decoupled from rust).
  assert_big_pr "$big_count" NOTICE true false false false
  assert_big_pr "$big_count" clients/web/src/early.ts false true false false
  assert_big_pr "$big_count" packages/momo-core/src/design/derive.ts false true false false false false false false false true
  assert_big_pr "$big_count" AGENTS.md false false true false
  assert_big_pr "$big_count" clients/mobile/maestro/00-login.yaml false true false true
  assert_big_pr "$big_count" scripts/github_track_guardrails.sh false false true false false true false false false
  assert_big_pr "$big_count" scripts/check_advisories.py false false true false false false true true false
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
expect_lane_lost "$mutant" rust 1000 NOTICE true false false false
mutant="$(old_form_lane_mutant old-form-node 2)" || fail "old-form-node"
expect_lane_lost "$mutant" node 1000 clients/web/src/early.ts false true false false
mutant="$(old_form_lane_mutant old-form-policy 3)" || fail "old-form-policy"
expect_lane_lost "$mutant" policy 1000 AGENTS.md false false true false
mutant="$(old_form_lane_mutant old-form-maestro 4)" || fail "old-form-maestro"
expect_lane_lost "$mutant" maestro 1000 clients/mobile/maestro/00-login.yaml false true false true
mutant="$(old_form_lane_mutant old-form-guard-pack 5)" || fail "old-form-guard-pack"
expect_lane_lost "$mutant" guard_security_pack 1000 scripts/security_pack.sh true false true false true false false false false
mutant="$(old_form_lane_mutant old-form-guard-track 6)" || fail "old-form-guard-track"
expect_lane_lost "$mutant" guard_track_guardrails 1000 scripts/github_track_guardrails.sh false false true false false true false false false
mutant="$(old_form_lane_mutant old-form-guard-adv 7)" || fail "old-form-guard-adv"
expect_lane_lost "$mutant" guard_advisories_online 1000 scripts/check_advisories.py false false true false false false true true false
mutant="$(old_form_lane_mutant old-form-guard-claims 8)" || fail "old-form-guard-claims"
expect_lane_lost "$mutant" guard_security_claims 1000 scripts/check_security_claims.py false false true false false false false true false
mutant="$(old_form_lane_mutant old-form-guard-unsafe 9)" || fail "old-form-guard-unsafe"
expect_lane_lost "$mutant" guard_unsafe_policy 1000 scripts/check_unsafe_policy.py false false true false false false false true true
mutant="$(old_form_lane_mutant old-form-theme-bundle 11)" || fail "old-form-theme-bundle"
expect_lane_lost "$mutant" theme_bundle 1000 packages/momo-core/src/design/derive.ts false true false false false false false false false true
mutant="$(old_form_lane_mutant old-form-rust-3k 1)" || fail "old-form-rust-3k"
expect_lane_lost "$mutant" rust 2999 .github/workflows/pr-ci.yml true true true true true true true true true true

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
  if grep -Eq '^(rust|node|policy|maestro|guard_security_pack|guard_track_guardrails|guard_advisories_online|guard_security_claims|guard_unsafe_policy|theme_bundle)=' "$fixture_dir/output"; then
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
    POLICY_SELECTED=false RUST_SELECTED=false NODE_SELECTED=false MAESTRO_SELECTED=false \
    GUARD_SECURITY_PACK_SELECTED=false GUARD_TRACK_GUARDRAILS_SELECTED=false \
    GUARD_ADVISORIES_ONLINE_SELECTED=false GUARD_SECURITY_CLAIMS_SELECTED=false \
    GUARD_UNSAFE_POLICY_SELECTED=false \
    RUST_BUILD_RESULT=skipped SECURITY_PACK_4_RESULT=skipped SECURITY_PACK_5_RESULT=skipped WEB_BROWSER_1_RESULT=skipped WEB_BROWSER_2_RESULT=skipped WEB_BROWSER_3_RESULT=skipped WEB_BROWSER_4_RESULT=skipped POLICY_RESULT=skipped RUST_RESULT=skipped RUST_INPUTS_RESULT=skipped RUST_INPUTS_SELECTED=false \
    SECURITY_PACK_1_RESULT=skipped SECURITY_PACK_2_RESULT=skipped SECURITY_PACK_3_RESULT=skipped \
    SECURITY_PACK_1_RAN="" SECURITY_PACK_2_RAN="" SECURITY_PACK_3_RAN="" \
    SECURITY_PACK_1_EXPECTED="" SECURITY_PACK_2_EXPECTED="" SECURITY_PACK_3_EXPECTED="" \
    NODE_WEB_TEST_1_RESULT=skipped NODE_WEB_TEST_2_RESULT=skipped \
    NODE_WEB_TEST_1_RAN="" NODE_WEB_TEST_2_RAN="" NODE_WEB_TEST_1_EXPECTED="" NODE_WEB_TEST_2_EXPECTED="" \
    GUARD_SECURITY_PACK_RESULT=skipped GUARD_TRACK_GUARDRAILS_RESULT=skipped \
    GUARD_ADVISORIES_ONLINE_RESULT=skipped GUARD_SECURITY_CLAIMS_RESULT=skipped \
    GUARD_UNSAFE_POLICY_RESULT=skipped \
    NODE_CORE_RESULT=skipped NODE_WEB_RESULT=skipped NODE_MOBILE_RESULT=skipped NODE_MOBILE_2_RESULT=skipped NODE_MOBILE_3_RESULT=skipped \
    MAESTRO_SYNTAX_RESULT=skipped \
    "$@" bash -e "$script" > /dev/null 2>&1
}
gate_expect_green() { # <why> [VAR=value ...]
  gate_verdict "$GATE_STEP" "${@:2}" || fail "the gate was red for a legitimate state: $1"
}
gate_expect_red() { # <why> [VAR=value ...]
  if gate_verdict "$GATE_STEP" "${@:2}"; then fail "the gate was green for: $1"; fi
}
pack_list() { printf '%s\n' "$@" | gzip -c | base64 | tr -d '\n'; } # clients/web/scripts/shard.mjs packList 와 같은 꼴
all_targets="momo-db/four_pg momo-db/five_pg momo-db/conformance_pg momo-db/tenant_catalog_pg momo-server/http_smoke_pg momo-push/device_conformance_pg"
web_files=(src/a.test.ts src/b.browser.test.ts gates/c.contract.test.mjs)
mobile_files=(__tests__/a.test.ts __tests__/b.test.tsx __tests__/c.test.js)
all_mobile="$(pack_list "${mobile_files[@]}")"
all_lanes_green=(
  NODE_MOBILE_2_RESULT=success NODE_MOBILE_3_RESULT=success
  NODE_MOBILE_EXPECTED="$all_mobile" NODE_MOBILE_2_EXPECTED="$all_mobile" NODE_MOBILE_3_EXPECTED="$all_mobile"
  NODE_MOBILE_RAN="$(pack_list "${mobile_files[0]}")"
  NODE_MOBILE_2_RAN="$(pack_list "${mobile_files[1]}")" NODE_MOBILE_3_RAN="$(pack_list "${mobile_files[2]}")"
  POLICY_SELECTED=true RUST_SELECTED=true NODE_SELECTED=true MAESTRO_SELECTED=true
  GUARD_SECURITY_PACK_SELECTED=true GUARD_TRACK_GUARDRAILS_SELECTED=true
  GUARD_ADVISORIES_ONLINE_SELECTED=true GUARD_SECURITY_CLAIMS_SELECTED=true
  GUARD_UNSAFE_POLICY_SELECTED=true
  RUST_BUILD_RESULT=success SECURITY_PACK_4_RESULT=success SECURITY_PACK_5_RESULT=success WEB_BROWSER_1_RESULT=success WEB_BROWSER_2_RESULT=success WEB_BROWSER_3_RESULT=success WEB_BROWSER_4_RESULT=success POLICY_RESULT=success RUST_RESULT=success RUST_INPUTS_RESULT=success RUST_INPUTS_SELECTED=true
  SECURITY_PACK_4_EXPECTED="$all_targets" SECURITY_PACK_5_EXPECTED="$all_targets"
  SECURITY_PACK_4_RAN="momo-db/four_pg" SECURITY_PACK_5_RAN="momo-db/five_pg"
  SECURITY_PACK_1_RESULT=success SECURITY_PACK_2_RESULT=success SECURITY_PACK_3_RESULT=success
  SECURITY_PACK_1_EXPECTED="$all_targets" SECURITY_PACK_2_EXPECTED="$all_targets" SECURITY_PACK_3_EXPECTED="$all_targets"
  SECURITY_PACK_1_RAN="momo-db/conformance_pg" SECURITY_PACK_3_RAN="momo-server/http_smoke_pg"
  SECURITY_PACK_2_RAN="momo-db/tenant_catalog_pg momo-push/device_conformance_pg"
  NODE_WEB_TEST_1_RESULT=success NODE_WEB_TEST_2_RESULT=success
  NODE_WEB_TEST_1_EXPECTED="$(pack_list "${web_files[@]}")" NODE_WEB_TEST_2_EXPECTED="$(pack_list "${web_files[@]}")"
  NODE_WEB_TEST_1_RAN="$(pack_list "${web_files[0]}" "${web_files[2]}")" NODE_WEB_TEST_2_RAN="$(pack_list "${web_files[1]}")"
  GUARD_SECURITY_PACK_RESULT=success GUARD_TRACK_GUARDRAILS_RESULT=success
  GUARD_ADVISORIES_ONLINE_RESULT=success GUARD_SECURITY_CLAIMS_RESULT=success
  GUARD_UNSAFE_POLICY_RESULT=success
  NODE_CORE_RESULT=success NODE_WEB_RESULT=success NODE_MOBILE_RESULT=success
  MAESTRO_SYNTAX_RESULT=success
)
gate_expect_green "docs-only PR, every optional lane unselected and skipped"
gate_expect_green "every lane selected and green" "${all_lanes_green[@]}"
for changes_result in failure cancelled skipped; do
  gate_expect_red "classification $changes_result with lane outputs that look consistent" \
    CHANGES_RESULT="$changes_result"
done
gate_expect_red "classification failed after selecting every lane" CHANGES_RESULT=failure "${all_lanes_green[@]}"
for lane_output in \
  POLICY_SELECTED RUST_SELECTED RUST_INPUTS_SELECTED NODE_SELECTED MAESTRO_SELECTED \
  GUARD_SECURITY_PACK_SELECTED GUARD_TRACK_GUARDRAILS_SELECTED \
  GUARD_ADVISORIES_ONLINE_SELECTED GUARD_SECURITY_CLAIMS_SELECTED \
  GUARD_UNSAFE_POLICY_SELECTED; do
  gate_expect_red "$lane_output empty (the classifier wrote nothing)" "$lane_output="
  gate_expect_red "$lane_output malformed" "$lane_output=maybe"
done
gate_expect_red "shared inputs skipped" RUST_INPUTS_SELECTED=true
gate_expect_red "shared inputs failed" RUST_INPUTS_SELECTED=true RUST_INPUTS_RESULT=failure
gate_expect_red "rust selected but its jobs were skipped" RUST_SELECTED=true
gate_expect_red "node selected but its jobs were skipped" NODE_SELECTED=true
gate_expect_red "policy selected but its job was skipped" POLICY_SELECTED=true
gate_expect_red "maestro selected but its job was skipped" MAESTRO_SELECTED=true
gate_expect_red "rust ran although it was not selected" RUST_RESULT=success
gate_expect_red "security_pack_1 ran although rust was not selected" SECURITY_PACK_1_RESULT=success
gate_expect_red "security_pack_2 ran although rust was not selected" SECURITY_PACK_2_RESULT=success
gate_expect_red "duplicate mobile suite" "${all_lanes_green[@]}" NODE_MOBILE_3_RAN="$(pack_list "${mobile_files[1]}")"
gate_expect_red "missing mobile suite" "${all_lanes_green[@]}" NODE_MOBILE_2_RAN=""
for shard_job in RUST RUST_BUILD SECURITY_PACK_4 SECURITY_PACK_5 WEB_BROWSER_1 WEB_BROWSER_2 WEB_BROWSER_3 WEB_BROWSER_4 SECURITY_PACK_1 SECURITY_PACK_2 SECURITY_PACK_3 NODE_MOBILE NODE_MOBILE_2 NODE_MOBILE_3 NODE_WEB_TEST_1 NODE_WEB_TEST_2; do
  for shard_result in failure skipped cancelled; do
    gate_expect_red "$shard_job $shard_result while the other shards succeeded" "${all_lanes_green[@]}" "${shard_job}_RESULT=$shard_result"
  done
done
gate_expect_red "node_web_test_1 ran although node was not selected" NODE_WEB_TEST_1_RESULT=success
gate_expect_red "security_pack union missing one target" "${all_lanes_green[@]}" \
  SECURITY_PACK_1_EXPECTED="$all_targets momo-server/new_pg" SECURITY_PACK_2_EXPECTED="$all_targets momo-server/new_pg" SECURITY_PACK_3_EXPECTED="$all_targets momo-server/new_pg" SECURITY_PACK_4_EXPECTED="$all_targets momo-server/new_pg" SECURITY_PACK_5_EXPECTED="$all_targets momo-server/new_pg"
gate_expect_red "security_pack shard ran its neighbour's targets instead of its own" "${all_lanes_green[@]}" \
  SECURITY_PACK_2_RAN="momo-db/conformance_pg momo-server/http_smoke_pg"
gate_expect_red "security_pack union overlapping target" "${all_lanes_green[@]}" \
  SECURITY_PACK_1_RAN="momo-db/conformance_pg momo-server/http_smoke_pg momo-db/tenant_catalog_pg"
# #8031: the same comparison over the packed web test file lists.
gate_expect_red "web test file dropped by both shards" "${all_lanes_green[@]}" NODE_WEB_TEST_1_RAN="$(pack_list "${web_files[0]}")"
gate_expect_red "web shard 2 ran shard 1 again" "${all_lanes_green[@]}" NODE_WEB_TEST_2_RAN="$(pack_list "${web_files[0]}" "${web_files[2]}")"
# A red comparison names what is missing, also when the difference is longer than one pipe buffer
# (64 KiB). Linux refuses one argument over 128 KiB, so the list stays between the two.
many_web="$(for i in $(seq 1 1500); do printf 'src/features/long-directory-name/file-%s.test.ts\n' "$i"; done)"
if union_out="$(env -i PATH="$PATH" bash -e -o pipefail -c "$(sed -n '/^verify_shard_union() {/,/^}/p' "$GATE_STEP")"'
  verify_shard_union web "^src/" 2 "$1" "$1" "src/features/long-directory-name/file-1.test.ts" "src/features/long-directory-name/file-2.test.ts"' _ "$many_web" 2>&1)"; then
  fail "the shard comparison accepted 1498 missing files"
fi
grep -Fq 'web union check failed: missing 1498 entries' <<<"$union_out" || fail "the shard comparison is red without naming the missing files: ${union_out:0:200}"
gate_expect_red "web test file ran twice" "${all_lanes_green[@]}" NODE_WEB_TEST_2_RAN="$(pack_list "${web_files[@]}")"
gate_expect_red "web file outside the undivided list" "${all_lanes_green[@]}" NODE_WEB_TEST_2_RAN="$(pack_list "${web_files[1]}" src/ghost.test.ts)"
gate_expect_red "web undivided lists disagree" "${all_lanes_green[@]}" NODE_WEB_TEST_2_EXPECTED="$(pack_list "${web_files[0]}" "${web_files[1]}")"
gate_expect_red "web ran output empty" "${all_lanes_green[@]}" NODE_WEB_TEST_2_RAN=
gate_expect_red "web ran output is not packed" "${all_lanes_green[@]}" NODE_WEB_TEST_2_RAN="src/b.browser.test.ts"
gate_expect_red "web ran output malformed" "${all_lanes_green[@]}" NODE_WEB_TEST_2_RAN="$(pack_list '../../etc/passwd')"
gate_expect_red "security_pack union extra unknown target" "${all_lanes_green[@]}" \
  SECURITY_PACK_2_RAN="momo-db/tenant_catalog_pg momo-push/device_conformance_pg momo-server/ghost_pg"
gate_expect_red "security_pack expected lists disagree between shards" "${all_lanes_green[@]}" \
  SECURITY_PACK_2_EXPECTED="momo-db/conformance_pg momo-db/tenant_catalog_pg"
gate_expect_red "security_pack empty ran output" "${all_lanes_green[@]}" \
  SECURITY_PACK_2_RAN=""
gate_expect_red "security_pack empty expected output" "${all_lanes_green[@]}" \
  SECURITY_PACK_1_EXPECTED=""
gate_expect_red "security_pack duplicate target within one shard" "${all_lanes_green[@]}" \
  SECURITY_PACK_1_RAN="momo-db/conformance_pg momo-db/conformance_pg momo-server/http_smoke_pg"
gate_expect_red "security_pack malformed target token" "${all_lanes_green[@]}" \
  SECURITY_PACK_2_RAN="../evil"
gate_expect_red "maestro ran although it was not selected" MAESTRO_SYNTAX_RESULT=success
gate_expect_red "a selected lane failed" "${all_lanes_green[@]}" NODE_WEB_RESULT=failure
gate_expect_red "maestro selected and failed" "${all_lanes_green[@]}" MAESTRO_SYNTAX_RESULT=failure
for guard_prefix in \
  GUARD_SECURITY_PACK GUARD_TRACK_GUARDRAILS GUARD_ADVISORIES_ONLINE \
  GUARD_SECURITY_CLAIMS GUARD_UNSAFE_POLICY; do
  gate_expect_red "$guard_prefix selected but skipped" "${guard_prefix}_SELECTED=true"
  gate_expect_red "$guard_prefix ran although unselected" "${guard_prefix}_RESULT=success"
  gate_expect_red "$guard_prefix selected and failed" "${all_lanes_green[@]}" "${guard_prefix}_RESULT=failure"
  gate_expect_red "$guard_prefix selected and cancelled" "${all_lanes_green[@]}" "${guard_prefix}_RESULT=cancelled"
done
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
# POLICY_SELECTED=true isolates require_optional_lane from verify_shard_union
# (which independently catches empty shard outputs when RUST_SELECTED or NODE_SELECTED is true).
gate_verdict "$mutant" POLICY_SELECTED=true \
  || fail "the silent-skip fixture cannot tell a gate that accepts any lane state"
gate_verdict "$mutant" "${all_lanes_green[@]}" SECURITY_PACK_1_RESULT=failure \
  || fail "the shard-failure fixture cannot tell a gate that accepts any lane state"
gate_verdict "$mutant" RUST_SELECTED= \
  || fail "the empty-output fixture cannot tell a gate that accepts any lane state"
mutant="$(gate_mutant gate-drops-union-check 's/^            verify_shard_union \(.*\) \\$/            true \\/')" \
  || fail "gate-drops-union-check"
gate_verdict "$mutant" "${all_lanes_green[@]}" SECURITY_PACK_2_RAN="momo-db/tenant_catalog_pg" \
  || fail "the missing-target fixture cannot tell a gate that dropped verify_shard_union"
gate_verdict "$mutant" "${all_lanes_green[@]}" NODE_WEB_TEST_1_RAN="$(pack_list "${web_files[0]}")" \
  || fail "the missing-web-file fixture cannot tell a gate that dropped verify_shard_union"

# --- #4696: docs/REVIEW.md risk table <-> policy_path() <-> the policy lane ----------
# This check reads two files and compares them; the issue asks for exactly that
# lock ("the test locks the table"), so it exists despite the usual rule against
# tests that read source. It still avoids asserting letters: the real policy_path()
# is extracted and CALLED, and the real classifier is executed.
RISK_DOC="$REPO_ROOT/docs/REVIEW.md"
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
    # policy_path() 는 policy_path_* 도우미로 나뉘어 있어요. 이름이 policy_path 로 시작하는 함수를 모두 떼어요.
    src="$(awk '/^policy_path[a-z_]*\(\) \{$/{f=1} f{print} f&&/^\}$/{f=0}' "$verifier")"
    grep -q '^policy_path() {$' <<<"$src" || { echo "policy_path() is not defined in $verifier"; exit 1; }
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
  || { sed 's/^/[risk-table] /' "$TMP_DIR/risk-real.out" >&2; fail "docs/REVIEW.md risk table and policy_path() disagree"; }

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
# does not flag today: docs/REVIEW.md (this very test already requires it, and the lane
# selects it). A probe outside the lane would make the proof depend on a file this
# lane never sees. Pick another probe if docs/REVIEW.md ever becomes a policy file.
awk '{ print } /^    AGENTS\.md\|\\$/ { print "    docs/REVIEW.md|\\" }' \
  "$POLICY_VERIFIER" > "$RISK_MUT/verifier-gains-a-path.sh"
risk_mutation_applied "$POLICY_VERIFIER" "$RISK_MUT/verifier-gains-a-path.sh" verifier-gains-a-path
risk_expect_red verifier-gains-a-path "$RISK_DOC" "$RISK_MUT/verifier-gains-a-path.sh" \
  "policy_path() flags 'docs/REVIEW.md'"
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

python3 "$REPO_ROOT/scripts/tests/test_rust_ci_cache.py"

# --- #5495 M2: 캐시 데우기(ci-cache-warm.yml)와 「PR 잡은 캐시를 저장하지 않는다」 상시 가드 -----------------------
# #5494 가 만든 불변식이 시험 없이 사람 눈에만 걸려 있었다.
#   (1) 데우기는 기준 브랜치 push 세 개에서만 돌고 권한은 `contents: read` 뿐이며 비밀값을 안 쓴다.
#   (2) PR은 수동 실행에서도 actions/cache/restore만 쓴다.
#   (3) 기준 브랜치와 PR의 키·경로·빌드 환경·명령을 함께 검사한다.
#   (4) nextest 는 doc 시험을 안 돌린다: rustdoc 이 시험으로 도는 문서 코드 펜스가 생기면 rust 잡에 `cargo test --doc` 단계가 있어야 한다.
# 검사기는 두 워크플로를 YAML 로 읽어 어긋남을 줄마다 낸다(없으면 종료 0). 아래에서 진짜 파일은 0건이어야 하고, 사본에 일부러 낸
# 변이 하나하나는 **의도한 이유 문구로** 빨강이어야 한다(다른 이유의 빨강이나 검사기 오류는 실패).
CACHE_WARM="$REPO_ROOT/.github/workflows/ci-cache-warm.yml"
command -v ruby >/dev/null 2>&1 || fail "ruby 가 필요해요(캐시 데우기 가드의 YAML 검사기) — ubuntu-latest(24.04 Ruby 3.2·26.04 Ruby 3.3)와 macOS 시스템 Ruby 에 있어요"
read -r -d '' CACHE_CONTRACT_RB <<'RUBY' || true
require 'yaml'
pr_path, warm_path = ARGV
pr = YAML.load_file(pr_path)
warm = YAML.load_file(warm_path)
pr_text = File.read(pr_path)
warm_text = File.read(warm_path)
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
    errs << "pr-ci: #{n} rust-cache 저장 경로" if u.start_with?('Swatinem/rust-cache@')
    next unless u.start_with?('actions/setup-node@')
    w = with.call(st)
    errs << "pr-ci: #{n} 의 setup-node 에 cache: 가 있어요(PR 전용 범위에 저장돼요)" if w.key?('cache')
    errs << "pr-ci: #{n} 의 setup-node 에 package-manager-cache: false 가 없어요(package.json 이 바뀌면 몰래 저장해요)" unless w['package-manager-cache'] == false
  end
end

# (3) 키 재료
lookup = find_use.call(warm, 'rust', 'actions/cache/restore@')
save = find_use.call(warm, 'rust', 'actions/cache/save@')
key_cmd = 'python3 scripts/rust_ci_cache.py key >> "$GITHUB_OUTPUT"'
target = { 'path' => "server-rust/target\n~/.cargo/registry/index\n~/.cargo/registry/cache\n~/.cargo/git/db\n",
           'key' => '${{ steps.target_key.outputs.key }}' }
unless lookup && save && with.call(lookup) == target.merge('lookup-only' => true) && with.call(save) == target &&
       lookup['uses'].sub('/restore@', '/save@') == save['uses']
  errs << "warm: Rust 캐시 조회·저장 경로 또는 키가 달라요"
end
warm_steps = steps.call(warm, 'rust')
compile = warm_steps.find { |st| st['run'].to_s.start_with?("python3 scripts/rust_ci_cache.py record\n") }
unless compile && save && lookup && warm_steps.index(lookup) < warm_steps.index(compile) &&
       warm_steps.index(compile) < warm_steps.index(save) && compile['if'] == "steps.target_cache.outputs.cache-hit != 'true'" &&
       save['if'] == compile['if'] && run_lines.call(warm, 'rust').include?(key_cmd)
  errs << "warm: 깨끗한 빌드 전에 시각 기록이 필요해요"
end
builder = 'rust_build'
list = steps.call(pr, builder)
cache = find_use.call(pr, builder, 'actions/cache/restore@')
index = list.index(cache)
unless index && lookup && cache['uses'] == lookup['uses'] &&
       with.call(cache) == target.merge('restore-keys' => '${{ steps.target_key.outputs.prefix }}') &&
       list[index-1]['run'] == key_cmd && list.dig(index+1, 'run') == 'python3 scripts/rust_ci_cache.py restore'
  errs << "#{builder} Rust 캐시 복원 경로 또는 키가 달라요"
end
errs << "#{builder} 빌드 환경이 달라요" unless env_of.call(pr, builder) == env_of.call(warm, 'rust')

# Exactly one immutable, short-lived upload. No token, run-id, repository or pattern overrides.
consumers = %w[rust security_pack_1 security_pack_2 security_pack_3 security_pack_4 security_pack_5]
jobs.call(pr).each_key do |job|
  transfers = steps.call(pr, job).select { |st| st['uses'].to_s.include?('-artifact@') }
  if job == builder
    expected = { 'name' => '${{ steps.bundle.outputs.name }}', 'path' => '${{ runner.temp }}/tests.tar.zst',
                 'if-no-files-found' => 'error', 'retention-days' => 1, 'compression-level' => 0 }
    action = 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9'
    errs << "빌드 이름 범위" unless pr_text.include?('name=rust-tests-${{ github.run_id }}-${{ github.run_attempt }}-${{ github.sha }}')
  elsif consumers.include?(job)
    expected = { 'name' => '${{ needs.rust_build.outputs.bundle }}', 'path' => '${{ runner.temp }}/rust-tests' }
    action = 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333'
    lines = run_lines.call(pr, job)
    errs << "#{job} 빌드 재사용" if lines.any? { |l| l.match?(/cargo (test|build|nextest archive) /) } || find_use.call(pr, job, 'actions/cache')
    errs << "#{job} 실행 파일 확인" unless lines.include?('scripts/security_pack.sh check-archive') &&
      lines.include?(%q(test "$(sha256sum "$archive" | cut -d' ' -f1)" = "$ARCHIVE_SHA"))
  else
    errs << "#{job} 허용하지 않은 산출물" unless transfers.empty?
    next
  end
  errs << "#{job} 산출물 범위" unless transfers == [{ 'uses' => action, 'with' => expected }]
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
%w[node_mobile_2 node_mobile_3].each do |job|
  mobile = find_use.call(pr, job, 'actions/cache/restore@')
  errs << "#{job} npm 키가 달라요" unless mobile && mobile == find_use.call(pr, 'node_mobile', 'actions/cache/restore@')
end
hf = find_use.call(pr, 'header_fit', 'actions/cache/restore@')
nw = find_use.call(pr, 'node_web', 'actions/cache/restore@')
errs << "npm 키: header_fit 의 복원 key 가 node_web 과 달라요(같은 잠금 파일을 읽어요)" unless hf && nw && with.call(hf)['key'] == with.call(nw)['key']
%w[web_browser_1 web_browser_2 web_browser_3 web_browser_4 node_web_test_1 node_web_test_2].each do |job|
  wb = find_use.call(pr, job, 'actions/cache/restore@')
  errs << "npm 키: #{job} 의 복원 key 가 node_web 과 달라요(같은 잠금 파일을 읽어요)" unless wb && nw && with.call(wb)['key'] == with.call(nw)['key']
end

pr_rust = run_lines.call(pr, 'rust_build').find { |l| l.start_with?('cargo nextest archive ') }
warm_rust = run_lines.call(warm, 'rust').find { |l| l =~ /\Acargo test\b/ }
if pr_rust.nil? || warm_rust.nil?
  errs << "컴파일 명령: rust 잡의 cargo 줄 또는 데우기 rust 의 cargo 줄을 못 찾았어요"
else
  errs << "컴파일 명령: rust 전 타깃이 아니에요" unless pr_rust.split.include?('--all-targets')
  flags = lambda { |c| c.sub(' --zstd-level 1 --archive-file "$RUNNER_TEMP/tests.tar.zst"', '').split.reject { |t| %w[cargo nextest archive test --no-run].include?(t) } }
  errs << "컴파일 명령: rust 잡의 cargo 인자가 데우기와 달라요(PR #{flags.call(pr_rust).inspect} / 데우기 #{flags.call(warm_rust).inspect})" unless flags.call(pr_rust) == flags.call(warm_rust)
  errs << "컴파일 명령: 데우기 rust 의 컴파일에 --no-run 이 없어요(시험까지 돌려요)" unless warm_rust.include?('--no-run')
end

puts errs
exit(errs.empty? ? 0 : 1)
RUBY
cache_contract() { # <pr-ci.yml> <ci-cache-warm.yml> -> 위반을 줄마다 stdout 에, 있으면 종료 1
  ruby -ryaml -e "$CACHE_CONTRACT_RB" -- "$1" "$2"
}
cache_contract "$WORKFLOW" "$CACHE_WARM" > "$TMP_DIR/cache-contract-real.out" 2>&1 \
  || { sed 's/^/[cache-contract] /' "$TMP_DIR/cache-contract-real.out" >&2; fail "PR CI 와 캐시 데우기의 계약이 어긋났어요"; }

CC_DIR="$TMP_DIR/cache-contract"
mkdir -p "$CC_DIR"
cc_mut() { # <이름> <pr|warm> <기대 문구> <입력(stdin)→출력(stdout) 명령…> — 사본에 변이를 내고 의도한 이유로 빨강인지 본다
  local name="$1" which="$2" want="$3" pr="$WORKFLOW" warm="$CACHE_WARM" src dst out
  shift 3
  if [ "$which" = pr ]; then src="$WORKFLOW"; dst="$CC_DIR/$name.pr.yml"; pr="$dst"; else src="$CACHE_WARM"; dst="$CC_DIR/$name.warm.yml"; warm="$dst"; fi
  "$@" <"$src" >"$dst"
  cmp -s "$src" "$dst" && fail "cache-contract $name: 변이가 적용되지 않았어요(닻 문구가 바뀜)"
  if out="$(cache_contract "$pr" "$warm" 2>&1)"; then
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
cc_mut pr-rust-save pr 'rust-cache 저장 경로' cc_after '          tool: cargo-nextest@0.9.143' '      - uses: Swatinem/rust-cache@6323deb102c322ba6fcbdcafc7e3dddab59af2b6'
cc_mut pr-cache-save pr '캐시를 저장하는 액션' cc_after '          tool: cargo-nextest@0.9.143' '      - uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6'
cc_mut pr-cache-rw pr '캐시를 저장하는 액션' cc_after '          tool: cargo-nextest@0.9.143' '      - uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6'
cc_mut pr-setup-node-cache pr 'setup-node 에 cache: 가 있어요' cc_after '          package-manager-cache: false' '          cache: npm'
cc_mut pr-setup-node-pmc pr 'package-manager-cache: false 가 없어요' cc_drop '          package-manager-cache: false' 1
# 키 재료: 데우기 ↔ PR
cc_mut warm-key warm 'Rust 캐시 조회·저장 경로' cc_drop '          key: ${{ steps.target_key.outputs.key }}' 2
cc_mut warm-record warm '빌드 전에 시각 기록' cc_drop '          python3 scripts/rust_ci_cache.py record' 1
cc_mut warm-pack-env warm 'rust_build 빌드 환경' cc_repl_job rust "CARGO_PROFILE_TEST_DEBUG: '0'"  'CARGO_PROFILE_TEST_DEBUG: limited'
cc_mut pr-builder-path pr 'rust_build Rust 캐시 복원' cc_repl_job rust_build 'server-rust/target' 'server-rust/different'
cc_mut pr-builder-key pr 'rust_build Rust 캐시 복원' cc_repl_job rust_build 'target_key.outputs.prefix' 'target_key.outputs.key'
cc_mut pr-builder-save pr '캐시를 저장하는 액션' cc_repl_job rust_build 'actions/cache/restore@' 'actions/cache/save@'
cc_mut pr-rust-cache-pin pr 'rust_build Rust 캐시 복원' cc_repl_job rust_build 'cache/restore@55cc' 'cache/restore@65cc'
cc_mut pr-upload-retention pr 'rust_build 산출물 범위' cc_repl_job rust_build 'retention-days: 1' 'retention-days: 2'
cc_mut pr-download-run pr 'security_pack_3 산출물 범위' cc_after '          name: ${{ needs.rust_build.outputs.bundle }}' '          run-id: 42'
cc_mut pr-download-sha pr 'rust 실행 파일 확인' cc_repl_job rust 'sha256sum "$archive"' 'echo "$ARCHIVE_SHA"'
cc_mut warm-npm-key warm 'node_web 데우기 조회 의 key 가 PR 복원과 달라요' sed 's#-web-\${{ hashFiles#-wbe-${{ hashFiles#'
cc_mut warm-npm-lookup warm 'lookup-only: true 가 없어요' sed 's#lookup-only: true#lookup-only: false#'
cc_mut pr-header-fit-key pr 'header_fit 의 복원 key 가 node_web 과 달라요' cc_repl_job header_fit '-web-' '-wbe-'
for wb_job in web_browser_1 web_browser_2 web_browser_3 web_browser_4 node_web_test_1 node_web_test_2; do
  cc_mut "pr-$wb_job-key" pr "$wb_job 의 복원 key 가 node_web 과 달라요" cc_repl_job "$wb_job" '-web-' '-wbe-'
done
# 컴파일 명령 인자
cc_mut pr-rust-locked pr 'rust 잡의 cargo 인자가 데우기와 달라요' sed 's#cargo nextest archive --workspace --locked#cargo nextest archive --workspace#'
cc_mut pr-rust-drops-all-targets pr 'rust 전 타깃이 아니에요' sed 's# --all-targets # --tests #'
cc_mut warm-rust-manifest warm 'rust 잡의 cargo 인자가 데우기와 달라요' sed 's#--manifest-path server-rust/Cargo.toml --all-targets#--manifest-path server-rust/other/Cargo.toml --all-targets#'

# --- #7015 · #8031: 웹 브라우저 시험 잡(`web_browser_*`)의 계약 -----------------------------------
# `node_web_test_*` 은 브라우저를 받지 않아 `*.browser.test.ts` 가 전부 skipIf 로 건너뛴다. 네 잡이 크로미엄 하나만 받아 나눠서
# `npm run test:browser` 로 그 시험을 돌리고, 그 스크립트가 야간 러너를 「엔진 없으면 실패 · 0건 통과 파일은 실패」 스위치로 부른다.
# 잡이 사라지거나, 웹 레인 선택에서 빠지거나, 실패를 삼키거나, 엔진을 넓히거나, 스위치 환경 값이 빠지면 빨강이어야 한다.
WEB_PACKAGE_JSON="$REPO_ROOT/clients/web/package.json"
web_browser_compliant() { # <pr-ci.yml> <clients/web/package.json> — 계약을 지키면 0
  [ -z "$(job_block "$1" web_browser)" ] || return 1
  local shard
  for shard in 1 2 3 4; do web_browser_shard_compliant "$1" "$2" "$shard" || return 1; done
}
web_browser_shard_compliant() { # <pr-ci.yml> <clients/web/package.json> <조각 번호>
  local wb script want
  wb="$(job_block "$1" "web_browser_$3" | grep -Ev '^[[:space:]]*#')" || return 1
  [ -n "$wb" ] || return 1
  grep -Fxq '    needs: changes' <<<"$wb" || return 1
  grep -Fxq "    if: \${{ !cancelled() && (github.event_name == 'push' || needs.changes.outputs.node == 'true') }}" <<<"$wb" || return 1
  grep -Fxq "    name: TS web — 브라우저 시험 (크로미엄 $3/4)" <<<"$wb" || return 1
  ruby -ryaml - "$1" "$3" <<'RUBY' || return 1
workflow = YAML.load_file(ARGV[0])
events = workflow["on"] || workflow[true]
exit 1 unless events.key?("workflow_dispatch") && events.dig("pull_request", "branches") == %w[main track/engine track/uxui]
steps = workflow.dig("jobs", "web_browser_#{ARGV[1]}", "steps")
checkout = steps.find { |step| step["uses"].to_s.start_with?("actions/checkout@") }
exit 1 unless checkout.dig("with", "fetch-depth") == 2 && checkout.dig("with", "persist-credentials") == false
run = steps.find { |step| step["run"] == "npm --prefix clients/web run test:browser" }
exit 1 unless run && !run.key?("if") && run["env"] == { "WEB_BROWSER_EVENT" => '${{ github.event_name }}', "WEB_BROWSER_SHARD" => "#{ARGV[1]}/4" }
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
wb_mut job-renamed pr sed 's#^  web_browser_1:$#  web_browsers:#'
wb_mut shard-dropped pr sed 's#^  web_browser_2:$#  web_browsers:#'
wb_mut shard-repeated pr cc_repl_job web_browser_2 'WEB_BROWSER_SHARD: 2/4' 'WEB_BROWSER_SHARD: 1/4'
wb_mut shard-total pr cc_repl_job web_browser_2 'WEB_BROWSER_SHARD: 2/4' 'WEB_BROWSER_SHARD: 2/3'
wb_mut shard-unset pr cc_repl_job web_browser_1 '          WEB_BROWSER_SHARD: 1/4' ''
wb_mut unconditional pr cc_repl_job web_browser_1 "needs.changes.outputs.node == 'true'" "true"
wb_mut skip-push pr cc_repl_job web_browser_1 "github.event_name == 'push'" "false"
wb_mut no-dispatch pr sed '/^  workflow_dispatch:$/d'
wb_mut shallow pr cc_repl_job web_browser_1 'fetch-depth: 2' 'fetch-depth: 1'
wb_mut force-pr pr cc_repl_job web_browser_1 '${{ github.event_name }}' 'pull_request'
wb_mut runs-plain-test pr cc_repl_job web_browser_1 'run: npm --prefix clients/web run test:browser' 'run: npm --prefix clients/web run test'
wb_mut adds-webkit pr cc_repl_job web_browser_1 'install --with-deps chromium' 'install --with-deps chromium webkit'
wb_mut swallows-failure pr cc_after '    name: TS web — 브라우저 시험 (크로미엄 2/4)' '    continue-on-error: true'
wb_mut no-engine-switch pkg sed 's#WEB_NIGHTLY_ENGINES=chromium ##'
wb_mut no-only-switch pkg sed 's#WEB_NIGHTLY_ONLY=browser-tests ##'
wb_mut no-kind-switch pkg sed 's#WEB_NIGHTLY_BROWSER_KIND=browser ##'

# Compare the old and new partitions with a weighted path, unmeasured paths and sparse selections.
node --input-type=module - "$REPO_ROOT/clients/web/scripts/shard.mjs" <<'JS'
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const { shardOf, browserShardOf } = await import(pathToFileURL(process.argv[2]));
for (const length of [1, 3, 4, 126]) {
  const files = Array.from({ length }, (_, i) => `src/new-${i}.browser.test.ts`);
  files[0] = "src/app/signOutDrafts.browser.test.ts";
  const union = (fn, count) => Array.from({ length: count }, (_, i) =>
    fn([...files], { index: i + 1, count })).flat().sort();
  assert.deepEqual(union(browserShardOf, 4), union(shardOf, 2));
  assert.deepEqual(union(browserShardOf, 4), [...files].sort());
}
JS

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
awk '{ print } $0 == "          cargo nextest run --cargo-metadata server-rust/target/nextest/cargo-metadata.json --binaries-metadata server-rust/target/nextest/binaries-metadata.json --no-fail-fast" { print "          cargo test --doc --workspace --locked --manifest-path server-rust/Cargo.toml" }' "$WORKFLOW" >"$DOC_FIX/with-doc-step.yml"
cmp -s "$WORKFLOW" "$DOC_FIX/with-doc-step.yml" && fail "doc 단계 사본 변이가 적용되지 않았어요(닻 문구가 바뀜)"
doc_tests_covered "$DOC_FIX/with-doc-step.yml" "$DOC_FIX/with_fence.rs" || fail "rust 잡에 cargo test --doc 단계가 있는데 가드가 빨강이에요"
awk '{ print } $0 == "          df -h /" && !d { d = 1; print "          # cargo test --doc --workspace (주석이라 도는 게 아니에요)" }' "$WORKFLOW" >"$DOC_FIX/doc-in-comment.yml"
cmp -s "$WORKFLOW" "$DOC_FIX/doc-in-comment.yml" && fail "doc 주석 사본 변이가 적용되지 않았어요(닻 문구가 바뀜)"
if doc_tests_covered "$DOC_FIX/doc-in-comment.yml" "$DOC_FIX/with_fence.rs"; then fail "주석 속 cargo test --doc 이 doc 시험을 돌리는 것으로 오인돼요"; fi

# --- #6388: PR Rust 시험 대상 자동 분류 가드(정적 닫힘 + 실행 기준 대조 단위 시험) ---
python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --check --manifest-path "$REPO_ROOT/server-rust/Cargo.toml" >/dev/null \
  || fail "rust_pr_test_targets.py --check failed on the real server-rust workspace"

# A new tests/*.rs must be registered even if it only contains ignored tests.
suite="$TMP_DIR/suite"
mkdir -p "$suite/tests"
cat >"$suite/Cargo.toml" <<'TOML'
[package]
name = "sample"
version = "0.0.0"
edition = "2021"
autotests = false

[[test]]
name = "sample_integration"
path = "integration.rs"
TOML
printf '#[test]\nfn a() {}\n' >"$suite/tests/a.rs"
printf '#[path = "tests/a.rs"]\nmod a;\n' >"$suite/integration.rs"
cargo generate-lockfile --offline --manifest-path "$suite/Cargo.toml"
python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --check --manifest-path "$suite/Cargo.toml"
printf '#[test]\n#[ignore]\nfn b() {}\n' >"$suite/tests/b.rs"
if python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --check --manifest-path "$suite/Cargo.toml" >"$suite/out" 2>&1; then
  fail "unregistered test file passed"
fi
grep -Fq 'unregistered tests:' "$suite/out" && grep -Fq 'b.rs' "$suite/out" || fail "wrong registration error"

PR_TARGETS_SYNTH="$TMP_DIR/rust-pr-targets-synth"
mkdir -p "$PR_TARGETS_SYNTH/src" "$PR_TARGETS_SYNTH/tests/common"
cat >"$PR_TARGETS_SYNTH/Cargo.toml" <<'TOML'
[package]
name = "synth-pr-targets"
version = "0.0.0"
edition = "2021"

[[test]]
name = "custom_harness"
harness = false
TOML
cat >"$PR_TARGETS_SYNTH/Cargo.lock" <<'TOML'
version = 4

[[package]]
name = "synth-pr-targets"
version = "0.0.0"
TOML
printf 'pub fn lib_fn() -> u32 { 1 }\n' >"$PR_TARGETS_SYNTH/src/lib.rs"
printf '#[test]\nfn runs() { assert_eq!(1, 1); }\n' >"$PR_TARGETS_SYNTH/tests/plain_run.rs"
printf '#[tokio::test]\n#[ignore = "needs PG"]\nasync fn pg_only() {}\n\n#[test]\nfn static_guard() {}\n' >"$PR_TARGETS_SYNTH/tests/mixed_pg.rs"
printf '#[tokio::test(flavor = "multi_thread")]\n/// doc comment between test and ignore\n#[ignore = "needs PG"]\nasync fn pg_one() {}\n' >"$PR_TARGETS_SYNTH/tests/ignore_only_pg.rs"
printf '#[test]\n#[cfg_attr(not(feature = "pg"), ignore)]\nfn cond_ignore() {}\n' >"$PR_TARGETS_SYNTH/tests/cfg_attr_ignore.rs"
printf '#[cfg_attr(unix, test)]\nfn cond_test() {}\n' >"$PR_TARGETS_SYNTH/tests/cfg_attr_test.rs"
printf '#[test]\nfn child_runs() {}\n' >"$PR_TARGETS_SYNTH/tests/common/mod.rs"
printf 'mod common;\n#[test]\n#[ignore]\nfn root_ignored() {}\n' >"$PR_TARGETS_SYNTH/tests/mod_child_run.rs"
printf '#[test]\nfn path_runs() {}\n' >"$PR_TARGETS_SYNTH/tests/common/path_run.rs"
printf '#[path = "common/path_run.rs"]\nmod helper;\n#[test]\n#[ignore]\nfn root_ignored() {}\n' >"$PR_TARGETS_SYNTH/tests/path_mod_run.rs"
printf '#[test]\nfn inc_runs() {}\n' >"$PR_TARGETS_SYNTH/tests/common/inc_run.rs"
printf 'include!("common/inc_run.rs");\n#[test]\n#[ignore]\nfn root_ignored() {}\n' >"$PR_TARGETS_SYNTH/tests/include_run.rs"
printf 'macro_rules! gen { ($n:ident) => { #[tokio::test] async fn $n() {} }; }\ngen!(a);\n' >"$PR_TARGETS_SYNTH/tests/macro_run.rs"
printf 'macro_rules! gen { ($n:ident) => { #[tokio::test] #[ignore = "pg"] async fn $n() {} }; }\ngen!(a);\n' >"$PR_TARGETS_SYNTH/tests/macro_ignore_only.rs"
printf 'fn main() {}\n' >"$PR_TARGETS_SYNTH/tests/custom_harness.rs"
printf 'external_test_macro!();\n' >"$PR_TARGETS_SYNTH/tests/no_tests_macro_only.rs"
printf 'mod does_not_exist;\n#[test]\n#[ignore]\nfn root_ignored() {}\n' >"$PR_TARGETS_SYNTH/tests/unresolved_mod.rs"
printf '#[test]\n// #[ignore]\nfn fake_comment_ignore() { let _ = "#[ignore]"; }\n' >"$PR_TARGETS_SYNTH/tests/commented_ignore.rs"
printf '// #[test]\nconst _S: &str = "#[test]";\n#[test]\n#[ignore]\nfn real_ignored() {}\n' >"$PR_TARGETS_SYNTH/tests/commented_test_ignore_only.rs"
printf '#[test]\n#[ignore]\nfn ignored_one() {}\n\n#[quickcheck]\nfn prop_unknown_attr() {}\n' >"$PR_TARGETS_SYNTH/tests/unknown_attr_macro_run.rs"
printf '#[test]\n#[ignore]\nfn ignored_one() {}\n\nother_crate::my_suite! { foo, bar }\n' >"$PR_TARGETS_SYNTH/tests/external_item_macro_run.rs"
printf '#[test]\n#[ignore]\nfn child_ignored() {}\n' >"$PR_TARGETS_SYNTH/tests/common/path_ign.rs"
printf 'mod inline_outer {\n    #[path = "common/path_ign.rs"]\n    mod y;\n}\n#[test]\n#[ignore]\nfn root_ignored() {}\n' >"$PR_TARGETS_SYNTH/tests/inline_mod_path_run.rs"
# Review-r2 (a)~(e) bypass shapes — every one must close to RUN in both primary and independent --check.
printf '#[test]\n#[ignore]\nfn base_ignored() {}\n\n# [test]\nfn spaced_attr_test() {}\n' >"$PR_TARGETS_SYNTH/tests/spaced_attr_run.rs"
printf '#[test]\n#[ignore]\nfn base_ignored() {}\n\n#\n[test]\nfn newline_attr_test() {}\n' >"$PR_TARGETS_SYNTH/tests/newline_attr_run.rs"
printf '#[test]\n#[ignore]\nfn base_ignored() {}\n\nmacro_rules! m { () => { pm::mk!{} }; }\nm!{}\n' >"$PR_TARGETS_SYNTH/tests/macro_body_unknown_run.rs"
printf '#[test]\n#[ignore]\nfn base_ignored() {}\n\nmacro_rules! fwd { ($($t:tt)*) => { $($t)* }; }\nfwd!{ pm::mk!{} }\n' >"$PR_TARGETS_SYNTH/tests/local_macro_arg_unknown_run.rs"
printf '#[test]\n#[ignore]\nfn base_ignored() {}\n\n#[derive(Debug, external_crate::Suite)]\nstruct S;\n' >"$PR_TARGETS_SYNTH/tests/external_derive_run.rs"
printf 'use pm::suite as async_trait;\n#[test]\n#[ignore]\nfn base_ignored() {}\n\n#[async_trait]\nimpl Foo for Bar {}\n' >"$PR_TARGETS_SYNTH/tests/use_as_attr_alias_run.rs"
printf 'use pm::mk as concat;\n#[test]\n#[ignore]\nfn base_ignored() {}\n\nconcat!{}\n' >"$PR_TARGETS_SYNTH/tests/use_as_macro_alias_run.rs"
cat >"$PR_TARGETS_SYNTH/tests/allowlist_attrs_ignore_only.rs" <<'RS'
#![allow(dead_code)]
const _TAG: &str = concat!(env!("CARGO_PKG_NAME"), ":ok");
#[derive(Debug, Clone, Default)]
enum SampleState {
    #[default]
    Idle,
}
#[cfg(unix)]
struct UnixOnly;
#[async_trait::async_trait]
impl SampleTrait for UnixOnly {}
#[allow(unused)]
#[tokio::test]
#[ignore = "needs PG"]
async fn allowlisted_ignored() {}
RS

python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --check --manifest-path "$PR_TARGETS_SYNTH/Cargo.toml" >/dev/null \
  || fail "rust_pr_test_targets.py --check failed on synthetic workspace"

synth_run="$(python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --list-run-targets --manifest-path "$PR_TARGETS_SYNTH/Cargo.toml")"
synth_ign="$(python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --list-ignore-only --manifest-path "$PR_TARGETS_SYNTH/Cargo.toml" | awk '{print $2}')"

expected_synth_run="$(printf '%s\n' \
  cfg_attr_ignore \
  cfg_attr_test \
  commented_ignore \
  custom_harness \
  external_derive_run \
  external_item_macro_run \
  include_run \
  inline_mod_path_run \
  local_macro_arg_unknown_run \
  macro_body_unknown_run \
  macro_run \
  mixed_pg \
  mod_child_run \
  newline_attr_run \
  no_tests_macro_only \
  path_mod_run \
  plain_run \
  spaced_attr_run \
  unknown_attr_macro_run \
  unresolved_mod \
  use_as_attr_alias_run \
  use_as_macro_alias_run)"
expected_synth_ign="$(printf '%s\n' \
  allowlist_attrs_ignore_only \
  commented_test_ignore_only \
  ignore_only_pg \
  macro_ignore_only)"

[ "$synth_run" = "$expected_synth_run" ] \
  || fail "rust_pr_test_targets.py RUN mismatch on synthetic workspace: got=[$synth_run] expected=[$expected_synth_run]"
[ "$synth_ign" = "$expected_synth_ign" ] \
  || fail "rust_pr_test_targets.py IGNORE_ONLY mismatch on synthetic workspace: got=[$synth_ign] expected=[$expected_synth_ign]"

# Independent cross-check red proof: even if primary wrongly marks unknown-attr,
# external item-level macro, or inline-mod #[path] as IGNORE_ONLY, the independent
# cross-check must reject every one of them without relying on primary helpers.
python3 -B - "$REPO_ROOT/scripts/rust_pr_test_targets.py" "$PR_TARGETS_SYNTH" <<'PY' \
  || fail "independent_crosscheck_ignore_only failed to reject forged IGNORE_ONLY entries"
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location("rust_pr_test_targets", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
root = sys.argv[2]
for name, want in [
    ("unknown_attr_macro_run", "disallowed outer attribute"),
    ("external_item_macro_run", "disallowed item-level macro"),
    ("inline_mod_path_run", "nested #[path = ...]"),
    ("spaced_attr_run", "unignored test attribute group"),
    ("newline_attr_run", "unignored test attribute group"),
    ("macro_body_unknown_run", "disallowed item-level macro"),
    ("local_macro_arg_unknown_run", "disallowed item-level macro"),
    ("external_derive_run", "disallowed derive trait"),
    ("use_as_attr_alias_run", "disallowed use-as alias"),
    ("use_as_macro_alias_run", "disallowed use-as alias"),
]:
    fp = os.path.join(root, "tests", f"{name}.rs")
    err = m.independent_crosscheck_ignore_only(
        {"package": "synth-pr-targets", "target": name, "src_path": fp, "visited_files": [fp]}
    )
    assert err is not None and want in err, f"{name}: expected {want!r}, got {err!r}"
PY

# Runtime baseline cross-check (--verify-runtime-list) unit tests:
# (1) clean listing (every IGNORE_ONLY target has 0 non-ignored tests) -> PASS
# (2) leaked listing (one IGNORE_ONLY target has 1 non-ignored test) -> FAIL naming target & test
# (3) missing listing (one IGNORE_ONLY target omitted) -> FAIL naming missing target
cat >"$TMP_DIR/runtime-list-clean.json" <<'JSON'
{
  "targets": [
    {"package": "synth-pr-targets", "target": "allowlist_attrs_ignore_only", "all_tests": ["allowlisted_ignored"], "ignored_tests": ["allowlisted_ignored"]},
    {"package": "synth-pr-targets", "target": "commented_test_ignore_only", "all_tests": ["real_ignored"], "ignored_tests": ["real_ignored"]},
    {"package": "synth-pr-targets", "target": "ignore_only_pg", "all_tests": ["pg_one"], "ignored_tests": ["pg_one"]},
    {"package": "synth-pr-targets", "target": "macro_ignore_only", "all_tests": ["a"], "ignored_tests": ["a"]},
    {"package": "synth-pr-targets", "target": "plain_run", "all_tests": ["runs"], "ignored_tests": []}
  ]
}
JSON
runtime_clean_out="$(python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" \
  --verify-runtime-list \
  --manifest-path "$PR_TARGETS_SYNTH/Cargo.toml" \
  --runtime-list-json "$TMP_DIR/runtime-list-clean.json")" \
  || fail "rust_pr_test_targets.py --verify-runtime-list failed on clean synthetic listing"
grep -Fq 'RUNTIME VERIFY PASS: ignore_only_checked=4/4 (0 non-ignored tests leaked)' <<<"$runtime_clean_out" \
  || fail "unexpected clean --verify-runtime-list output: $runtime_clean_out"

cat >"$TMP_DIR/runtime-list-leaked.json" <<'JSON'
{
  "targets": [
    {"package": "synth-pr-targets", "target": "allowlist_attrs_ignore_only", "all_tests": ["allowlisted_ignored"], "ignored_tests": ["allowlisted_ignored"]},
    {"package": "synth-pr-targets", "target": "commented_test_ignore_only", "all_tests": ["real_ignored"], "ignored_tests": ["real_ignored"]},
    {"package": "synth-pr-targets", "target": "ignore_only_pg", "all_tests": ["pg_one", "sneaky_unignored_test"], "ignored_tests": ["pg_one"]},
    {"package": "synth-pr-targets", "target": "macro_ignore_only", "all_tests": ["a"], "ignored_tests": ["a"]},
    {"package": "synth-pr-targets", "target": "plain_run", "all_tests": ["runs"], "ignored_tests": []}
  ]
}
JSON
if runtime_leak_out="$(python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" \
  --verify-runtime-list \
  --manifest-path "$PR_TARGETS_SYNTH/Cargo.toml" \
  --runtime-list-json "$TMP_DIR/runtime-list-leaked.json" 2>&1)"; then
  fail "rust_pr_test_targets.py --verify-runtime-list accepted a leaked non-ignored test in IGNORE_ONLY target"
fi
grep -Fq 'synth-pr-targets::ignore_only_pg' <<<"$runtime_leak_out" \
  || fail "leaked --verify-runtime-list did not name target: $runtime_leak_out"
grep -Fq 'sneaky_unignored_test' <<<"$runtime_leak_out" \
  || fail "leaked --verify-runtime-list did not name leaked test: $runtime_leak_out"

cat >"$TMP_DIR/runtime-list-missing.json" <<'JSON'
{
  "targets": [
    {"package": "synth-pr-targets", "target": "allowlist_attrs_ignore_only", "all_tests": ["allowlisted_ignored"], "ignored_tests": ["allowlisted_ignored"]},
    {"package": "synth-pr-targets", "target": "commented_test_ignore_only", "all_tests": ["real_ignored"], "ignored_tests": ["real_ignored"]},
    {"package": "synth-pr-targets", "target": "macro_ignore_only", "all_tests": ["a"], "ignored_tests": ["a"]}
  ]
}
JSON
if runtime_miss_out="$(python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" \
  --verify-runtime-list \
  --manifest-path "$PR_TARGETS_SYNTH/Cargo.toml" \
  --runtime-list-json "$TMP_DIR/runtime-list-missing.json" 2>&1)"; then
  fail "rust_pr_test_targets.py --verify-runtime-list accepted a missing IGNORE_ONLY target listing"
fi
grep -Fq 'missing runtime listing for IGNORE_ONLY target synth-pr-targets::ignore_only_pg' <<<"$runtime_miss_out" \
  || fail "missing-target --verify-runtime-list failed for unexpected reason: $runtime_miss_out"

# Adding a brand-new runnable test file must automatically appear in RUN targets without any manual list edit.
printf '#[test]\nfn newly_added_guard() {}\n' >"$PR_TARGETS_SYNTH/tests/brand_new_unit.rs"
python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --list-run-targets --manifest-path "$PR_TARGETS_SYNTH/Cargo.toml" \
  | grep -Fxq 'brand_new_unit' \
  || fail "rust_pr_test_targets.py missed newly added runnable test file brand_new_unit"
python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --check --manifest-path "$PR_TARGETS_SYNTH/Cargo.toml" >/dev/null \
  || fail "rust_pr_test_targets.py --check failed after adding brand_new_unit"

# Negative control: a workspace with 0 runnable targets must fail --check (refuses to skip all integration tests).
PR_TARGETS_EMPTY="$TMP_DIR/rust-pr-targets-zero-run"
mkdir -p "$PR_TARGETS_EMPTY/src" "$PR_TARGETS_EMPTY/tests"
printf '[package]\nname = "zero-run"\nversion = "0.0.0"\nedition = "2021"\n' >"$PR_TARGETS_EMPTY/Cargo.toml"
printf 'version = 4\n\n[[package]]\nname = "zero-run"\nversion = "0.0.0"\n' >"$PR_TARGETS_EMPTY/Cargo.lock"
printf 'pub fn f() {}\n' >"$PR_TARGETS_EMPTY/src/lib.rs"
printf '#[test]\n#[ignore]\nfn only_ignored() {}\n' >"$PR_TARGETS_EMPTY/tests/only_ignored_pg.rs"
if python3 "$REPO_ROOT/scripts/rust_pr_test_targets.py" --check --manifest-path "$PR_TARGETS_EMPTY/Cargo.toml" >/dev/null 2>&1; then
  fail "rust_pr_test_targets.py --check accepted a workspace with 0 RUN targets"
fi

# --- #6809: 트랙 push 확인(track-push-ci.yml)과 pr-ci.yml 의 재사용 계약 ---------------------------------------------
# 트랙 push 마다 그 커밋에서 pr-ci.yml 의 줄을 그대로 돌리고(재사용 워크플로 — 명령 사본 없음) 빨강이면 이슈로 알린다. 지키는 것:
#   (1) 트리거는 track/engine·track/uxui push 뿐(main · PR 없음), 동시성은 트랙마다 한 줄이고 도는 실행을 죽이지 않는다.
#   (2) lanes 잡은 ./.github/workflows/pr-ci.yml 을 부르기만 하고 비밀값을 넘기지 않는다. 넘기는 권한은 읽기뿐이며 pr-ci 잡이
#       선언한 권한을 모두 덮는다(덮지 못하면 실행이 잡 하나 없이 시작부터 실패해 알림도 남지 않는다) — 그 밖의 권한은 넘기지 않는다.
#   (3) 쓰기 권한은 notify 잡의 issues: write 하나. notify 는 취소를 빼고 빨강 · 초록에서만 돌고, 알림 스크립트 한 줄만 고정 env 로 돌린다.
#   (4) pr-ci.yml 은 workflow_call 로만 불리고 push 트리거를 갖지 않는다(트랙 끝 커밋에 필수 상태 이름 PR CI gate 가 생기지 않게).
#       동시성은 push 로 불린 실행을 죽이지 않고, 그룹은 이벤트 · ref 마다 나뉜다.
TRACK_PUSH="$REPO_ROOT/.github/workflows/track-push-ci.yml"
read -r -d '' TRACK_PUSH_CONTRACT_RB <<'RUBY' || true
require 'yaml'
pr_path, tp_path = ARGV
errs = []
load_one = lambda do |path, label|
  docs = YAML.load_stream(File.read(path))
  errs << "#{label}: YAML 문서는 하나여야 해요(#{docs.length})" unless docs.length == 1
  docs.first.is_a?(Hash) ? docs.first : {}
rescue Psych::SyntaxError => e
  errs << "#{label}: YAML 을 읽지 못해요: #{e.message.lines.first.to_s.strip}"
  {}
end
pr = load_one.call(pr_path, 'pr-ci')
tp = load_one.call(tp_path, 'track-push')
tp_text = File.read(tp_path)
code = lambda { |t| t.lines.reject { |l| l.strip.start_with?('#') } }
on_of = lambda { |d| d.key?('on') ? d['on'] : d[true] }
hash_or = lambda { |v| v.is_a?(Hash) ? v : {} }

# (1) 트리거 · 권한 · 동시성
on = on_of.call(tp)
errs << "track-push: on 은 push 하나뿐이어야 해요(pull_request·schedule·workflow_dispatch 등은 안 돼요): #{on.inspect}" unless on.is_a?(Hash) && on.keys == ['push']
push = hash_or.call(on.is_a?(Hash) ? on['push'] : nil)
unless push.keys == ['branches'] && push['branches'] == %w[track/engine track/uxui]
  errs << "track-push: push 는 branches 만 갖고 track/engine·track/uxui 둘이어야 해요(main 은 대상이 아니에요): #{push.inspect}"
end
errs << "track-push: permissions 는 contents: read 뿐이어야 해요: #{tp['permissions'].inspect}" unless tp['permissions'] == { 'contents' => 'read' }
conc = hash_or.call(tp['concurrency'])
errs << "track-push: concurrency.cancel-in-progress 는 false 여야 해요(도는 확인을 새 push 가 죽이지 않게)" unless conc['cancel-in-progress'] == false
errs << "track-push: concurrency.group 이 트랙(github.ref)마다 나뉘어야 해요: #{conc['group'].inspect}" unless conc['group'].to_s.include?('${{ github.ref }}')
code.call(tp_text).each do |l|
  errs << "track-push: 비밀값(secrets.)을 써요: #{l.strip}" if l.include?('secrets.')
  errs << "track-push: pull_request 를 써요: #{l.strip}" if l.include?('pull_request')
  next unless l =~ /^\s*(- )?uses:\s*(\S+)/
  ref = Regexp.last_match(2)
  errs << "track-push: uses 가 pr-ci.yml 도 전체 SHA(40자) 고정도 아니에요: #{l.strip}" unless ref == './.github/workflows/pr-ci.yml' || ref =~ /@[0-9a-f]{40}\z/
end

# (2) lanes — pr-ci.yml 을 그대로 부른다
jobs = hash_or.call(tp['jobs'])
errs << "track-push: 잡은 lanes·notify 둘뿐이어야 해요: #{jobs.keys.inspect}" unless jobs.keys.sort == %w[lanes notify]
lanes = hash_or.call(jobs['lanes'])
errs << "track-push: lanes 는 ./.github/workflows/pr-ci.yml 을 불러야 해요(명령 사본 금지): #{lanes['uses'].inspect}" unless lanes['uses'] == './.github/workflows/pr-ci.yml'
errs << "track-push: lanes 가 비밀값을 넘겨요(secrets)" if lanes.key?('secrets')
extra = lanes.keys - %w[name uses permissions]
errs << "track-push: lanes 에 허용하지 않은 키가 있어요: #{extra.inspect}" unless extra.empty?
lp = lanes['permissions']
unless lp.is_a?(Hash) && lp['contents'] == 'read' && lp.values.all? { |v| v == 'read' }
  errs << "track-push: lanes 권한은 읽기뿐이어야 해요(contents: read 포함): #{lp.inspect}"
end
lp = hash_or.call(lp)
needed = { 'contents' => 'read' }
hash_or.call(pr['jobs']).each do |n, j|
  next unless j.is_a?(Hash) && j.key?('permissions')
  p = j['permissions']
  unless p.is_a?(Hash)
    errs << "pr-ci: #{n} 의 permissions 가 표 꼴이 아니에요(트랙 push 로 불릴 때의 권한을 셀 수 없어요): #{p.inspect}"
    next
  end
  p.each do |scope, lvl|
    unless %w[read none].include?(lvl)
      errs << "pr-ci: #{n} 의 #{scope}: #{lvl} 는 읽기 권한이 아니에요(트랙 push 로 불릴 때도 그 권한이 생겨요)"
      next
    end
    next unless lvl == 'read'
    needed[scope] = 'read'
    errs << "track-push: lanes 가 pr-ci #{n} 의 #{scope}: read 를 넘기지 않아요(불린 실행이 시작부터 실패해요)" unless lp[scope] == 'read'
  end
end
(lp.keys - needed.keys).each { |s| errs << "track-push: lanes 가 pr-ci 잡이 쓰지 않는 권한을 넘겨요: #{s}" }
errs << "pr-ci: 최상위 permissions 는 contents: read 뿐이어야 해요: #{pr['permissions'].inspect}" unless pr['permissions'] == { 'contents' => 'read' }

# (3) notify — 유일한 쓰기 권한
notify = hash_or.call(jobs['notify'])
extra = notify.keys - %w[name needs if runs-on timeout-minutes permissions steps]
errs << "track-push: notify 에 허용하지 않은 키가 있어요: #{extra.inspect}" unless extra.empty?
errs << "track-push: notify.needs 는 lanes 여야 해요: #{notify['needs'].inspect}" unless ['lanes', ['lanes']].include?(notify['needs'])
want_if = "${{ !cancelled() && (needs.lanes.result == 'failure' || needs.lanes.result == 'success') }}"
errs << "track-push: notify.if 는 취소를 빼고 빨강 · 초록에서만 돌아야 해요: #{notify['if'].inspect}" unless notify['if'] == want_if
want_perm = { 'contents' => 'read', 'issues' => 'write', 'actions' => 'read' }
errs << "track-push: notify 권한은 contents: read · issues: write · actions: read 뿐이어야 해요: #{notify['permissions'].inspect}" unless notify['permissions'] == want_perm
steps = notify['steps'].is_a?(Array) ? notify['steps'] : []
if steps.length != 2
  errs << "track-push: notify 단계는 체크아웃 · 알림 스크립트 둘뿐이어야 해요(#{steps.length})"
else
  s0 = hash_or.call(steps[0])
  s1 = hash_or.call(steps[1])
  unless s0.keys.sort == %w[uses with] && s0['uses'].to_s =~ %r{\Aactions/checkout@[0-9a-f]{40}\z} && s0['with'] == { 'persist-credentials' => false }
    errs << "track-push: notify 첫 단계는 고정 핀 checkout + persist-credentials: false 뿐이어야 해요: #{s0.inspect}"
  end
  errs << "track-push: notify 알림 단계의 키가 달라요: #{s1.keys.inspect}" unless s1.keys.sort == %w[env name run]
  errs << "track-push: notify 는 bash scripts/nightly_failure_issue.sh 하나만 돌려야 해요(식 끼워 넣기 금지): #{s1['run'].inspect}" unless s1['run'] == 'bash scripts/nightly_failure_issue.sh'
  want_env = {
    'GH_TOKEN' => '${{ github.token }}',
    'NIGHTLY_MODE' => 'track-push',
    'NIGHTLY_REPOSITORY' => '${{ github.repository }}',
    'NIGHTLY_WORKFLOW_NAME' => '${{ github.workflow }}',
    'NIGHTLY_RUN_URL' => '${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}',
    'NIGHTLY_RUN_ID' => '${{ github.run_id }}',
    'NIGHTLY_RUN_ATTEMPT' => '${{ github.run_attempt }}',
    'NIGHTLY_COMMIT_SHA' => '${{ github.sha }}',
    'NIGHTLY_EVENT_NAME' => '${{ github.event_name }}',
    'NIGHTLY_BRANCH' => '${{ github.ref_name }}',
    'NIGHTLY_RUN_RESULT' => '${{ needs.lanes.result }}'
  }
  env = hash_or.call(s1['env']).each_with_object({}) { |(k, v), h| h[k.to_s] = v.to_s }
  unless env == want_env
    errs << "track-push: notify 알림 단계의 env 가 달라요(남는 것 #{(env.to_a - want_env.to_a).inspect} / 빠진 것 #{(want_env.to_a - env.to_a).inspect})"
  end
end

# (4) pr-ci.yml 의 트리거 · 동시성
pon = hash_or.call(on_of.call(pr))
errs << "pr-ci: on 에 workflow_call 이 없어요(트랙 push 확인이 부를 수 없어요)" unless pon.key?('workflow_call')
errs << "pr-ci: workflow_call 이 입력이나 비밀값을 받아요(받지 않아요): #{pon['workflow_call'].inspect}" unless pon['workflow_call'].nil? || pon['workflow_call'] == {}
errs << "pr-ci: on 에 push 가 있어요 — 트랙 끝 커밋에 필수 상태 이름 PR CI gate 가 생겨요(트랙 push 는 track-push-ci.yml 이 불러요)" if pon.key?('push')
pconc = hash_or.call(pr['concurrency'])
errs << "pr-ci: concurrency.cancel-in-progress 가 트랙 push 확인(push 로 불린 실행)을 죽여요: #{pconc['cancel-in-progress'].inspect}" unless pconc['cancel-in-progress'] == "${{ github.event_name != 'push' }}"
group = pconc['group'].to_s
errs << "pr-ci: concurrency.group 이 이벤트 · ref 마다 나뉘지 않아요: #{group.inspect}" unless group.include?('${{ github.event_name }}') && group.include?('${{ github.ref }}')

puts errs
exit(errs.empty? ? 0 : 1)
RUBY
track_push_contract() { # <pr-ci.yml> <track-push-ci.yml> -> 위반을 줄마다 stdout 에, 있으면 종료 1
  ruby -ryaml -e "$TRACK_PUSH_CONTRACT_RB" -- "$1" "$2"
}
track_push_contract "$WORKFLOW" "$TRACK_PUSH" > "$TMP_DIR/track-push-contract-real.out" 2>&1 \
  || { sed 's/^/[track-push-contract] /' "$TMP_DIR/track-push-contract-real.out" >&2; fail "트랙 push 확인과 pr-ci 재사용 계약이 어긋났어요"; }

TP_DIR="$TMP_DIR/track-push-contract"
mkdir -p "$TP_DIR"
tp_mut() { # <이름> <pr|tp> <기대 문구> <입력(stdin)→출력(stdout) 명령…> — 사본에 변이를 내고 의도한 이유로 빨강인지 본다
  local name="$1" which="$2" want="$3" pr="$WORKFLOW" tp="$TRACK_PUSH" src dst out
  shift 3
  if [ "$which" = pr ]; then src="$WORKFLOW"; dst="$TP_DIR/$name.pr.yml"; pr="$dst"; else src="$TRACK_PUSH"; dst="$TP_DIR/$name.tp.yml"; tp="$dst"; fi
  "$@" <"$src" >"$dst"
  cmp -s "$src" "$dst" && fail "track-push-contract $name: 변이가 적용되지 않았어요(닻 문구가 바뀜)"
  if out="$(track_push_contract "$pr" "$tp" 2>&1)"; then
    fail "track-push-contract $name: 변이가 통과했어요 — 검사기가 이 어긋남을 못 잡아요"
  fi
  grep -Fq -- "$want" <<<"$out" || fail "track-push-contract $name: 다른 이유로 빨강이에요(기대 '$want') — $out"
}
tp_append() { cat; printf '%s\n' "$1"; }
# 트리거 · 동시성 · 권한
tp_mut tp-pull-request tp 'on 은 push 하나뿐' cc_after 'on:' '  pull_request:'
tp_mut tp-dispatch tp 'on 은 push 하나뿐' cc_after 'on:' '  workflow_dispatch:'
tp_mut tp-main-branch tp 'main 은 대상이 아니에요' cc_after '      - track/uxui' '      - main'
tp_mut tp-missing-uxui-branch tp 'track/engine·track/uxui 둘이어야 해요' cc_drop '      - track/uxui' 1
tp_mut tp-cancel tp 'cancel-in-progress 는 false' sed 's#cancel-in-progress: false#cancel-in-progress: true#'
tp_mut tp-group-shared tp 'github.ref)마다' sed 's#group: track-push-ci-\$.*#group: track-push-ci#'
tp_mut tp-top-write tp 'permissions 는 contents: read 뿐' sed 's#^  contents: read$#  contents: write#'
# lanes: pr-ci.yml 을 그대로, 비밀값 없이, 읽기 권한만
tp_mut tp-secrets-inherit tp 'lanes 가 비밀값을 넘겨요' cc_after '    uses: ./.github/workflows/pr-ci.yml' '    secrets: inherit'
tp_mut tp-lanes-with tp 'lanes 에 허용하지 않은 키' cc_after '    uses: ./.github/workflows/pr-ci.yml' '    with: { x: 1 }'
tp_mut tp-lanes-copy tp 'pr-ci.yml 을 불러야 해요' sed 's#uses: ./.github/workflows/pr-ci.yml#uses: ./.github/workflows/pr-ci-copy.yml#'
tp_mut tp-lanes-pr-write tp 'lanes 권한은 읽기뿐' cc_repl_job lanes 'pull-requests: read' 'pull-requests: write'
tp_mut tp-lanes-pr-dropped tp 'read 를 넘기지 않아요' cc_drop '      pull-requests: read' 1
tp_mut tp-lanes-extra-read tp '쓰지 않는 권한을 넘겨요' cc_after '      pull-requests: read' '      packages: read'
# notify: 유일한 쓰기 권한, 빨강 · 초록에서만, 고정 스크립트 · env
tp_mut tp-notify-if-always tp 'notify.if' cc_repl_job notify '!cancelled() && ' ''
tp_mut tp-notify-if-cancelled tp 'notify.if' cc_repl_job notify "needs.lanes.result == 'success'" "needs.lanes.result == 'cancelled'"
tp_mut tp-notify-extra-write tp 'notify 권한은' cc_after '      issues: write' '      pull-requests: write'
tp_mut tp-notify-mode-dropped tp 'env 가 달라요' cc_drop '          NIGHTLY_MODE: track-push' 1
# shellcheck disable=SC2016 # Literal GitHub Actions expressions in mutation text.
tp_mut tp-notify-token-secret tp '비밀값(secrets.)' sed 's#GH_TOKEN: \$.*#GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}#'
# shellcheck disable=SC2016 # Literal GitHub Actions expressions in mutation text.
tp_mut tp-notify-run-interp tp '하나만 돌려야' cc_swap '        run: bash scripts/nightly_failure_issue.sh' '        run: bash scripts/nightly_failure_issue.sh ${{ github.ref_name }}' 1
tp_mut tp-unpinned tp '전체 SHA(40자)' sed 's#actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1#actions/checkout@v7#'
tp_mut tp-extra-job tp '잡은 lanes·notify 둘뿐' tp_append "$(printf '  evil:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi')"
tp_mut tp-multi-doc tp 'YAML 문서는 하나' tp_append "$(printf -- '---\njobs: {}')"
# pr-ci.yml: 불리기만 하고 push 트리거 없음, 트랙 확인을 죽이지 않음, 잡 권한은 읽기뿐이고 lanes 가 덮음
tp_mut pr-push-trigger pr 'on 에 push 가 있어요' cc_after 'on:' '  push:'
tp_mut pr-no-workflow-call pr 'workflow_call 이 없어요' cc_drop '  workflow_call:' 1
tp_mut pr-call-secrets pr '입력이나 비밀값' cc_swap '  workflow_call:' '  workflow_call: { secrets: { T: { required: false } } }' 1
tp_mut pr-cancel-true pr '죽여요' sed 's#^  cancel-in-progress: \$.*#  cancel-in-progress: true#'
# shellcheck disable=SC2016 # Literal GitHub Actions expressions in mutation text.
tp_mut pr-group-shared pr '이벤트 · ref 마다' sed 's#^  group: pr-ci-.*#  group: pr-ci-${{ github.ref }}#'
tp_mut pr-job-perm-uncovered pr 'read 를 넘기지 않아요' cc_after '    name: TS mobile — 타입체크 + 단위 시험' '    permissions:\n      actions: read'
tp_mut pr-job-perm-write pr '읽기 권한이 아니에요' cc_repl_job changes 'pull-requests: read' 'pull-requests: write'
tp_mut pr-top-write pr '최상위 permissions' sed 's#^  contents: read$#  contents: write#'
echo "[pr-ci-guard-test] PASS track-push-ci reusable-call contract (#6809) + 30 mutants"

for required in \
  '  push:' \
  '  schedule:' \
  '  workflow_dispatch:' \
  'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1' \
  'git show origin/main:scripts/check_track_alignment.sh'; do
  grep -Fq "$required" "$MONITOR" || fail "track monitor missing: $required"
done

echo "[pr-ci-guard-test] PASS targets, complete rename-aware classifier fixtures (rust/node/policy/maestro/theme_bundle + 5 per-guard red-proof lanes, policy decoupled from rust), big-PR lane matching without SIGPIPE, classifier faults failing the step, executed gate verdicts, retired web-legacy lane absence, per-tree node jobs with core/web lint, theme-bundle step, and web design pre-flight, web_browser chromium job contract (#7015), path-selected policy, maestro_syntax, and 5 guard red-proof jobs, lightweight Rust external-input/doc-fence guard, automatic PR Rust test target classifier/zero-leak guard (#6388), nightly guard-red-proofs contract, gitleaks PR-range fail-closed lane, stable fail-closed gate, REVIEW.md risk table lock, mutation proofs, cache-warm contract, and monitor triggers"
