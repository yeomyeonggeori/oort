#!/usr/bin/env bash
# Trusted policy-change evaluator and merge-time workflow provenance verifier.
#
# --evaluate is called only from the base-controlled pull_request_target
# workflow. It reads PR metadata through the GitHub API; it never fetches or
# executes the candidate tree.
#
# --verify-run is the local momo-main merge gate. A same-name status produced
# by the GitHub Actions bot is not sufficient: the status target must resolve
# to this exact trusted workflow, event, run attempt, PR head/base binding, and
# successful evaluator job from the separate GitHub Actions App authority.
set -euo pipefail

MODE=""
REPO=""
PR_NUMBER=""
EXPECTED_HEAD_SHA=""
EXPECTED_BASE_REF=""
EXPECTED_BASE_SHA=""
PROVENANCE_OUTPUT=""
GH_BIN="${MOMO_GH_BIN:-gh}"

POLICY_CONTEXT="Policy integrity gate"
POLICY_WORKFLOW_PATH=".github/workflows/policy-integrity.yml"
POLICY_WORKFLOW_API_NAME="policy-integrity.yml"
POLICY_WORKFLOW_NAME="policy-integrity"
POLICY_JOB_NAME="Trusted policy integrity evaluator"
POLICY_STATUS_CREATOR_LOGIN="github-actions[bot]"
POLICY_STATUS_CREATOR_ID=41898282
POLICY_STATUS_CREATOR_TYPE="Bot"
POLICY_ACTIONS_APP_ID=15368
POLICY_LABEL="policy-change-approved"
POLICY_AUTHOR="kwakseongjae"
POLICY_AUTHOR_ID=87296259
AUDIT_PREFIX="Policy-Integrity-Audit:"
CANONICAL_BASES=(main track/engine track/uxui)

usage() {
  cat <<'EOF'
Usage:
  scripts/verify_policy_integrity.sh --evaluate --repo OWNER/REPO --pr N \
    --expected-head SHA --expected-base BRANCH --expected-base-sha SHA

  scripts/verify_policy_integrity.sh --verify-run --repo OWNER/REPO --pr N \
    [--expected-base BRANCH] [--expected-base-sha SHA] [--output FILE]

`--evaluate` is for the base-controlled pull_request_target workflow only.
`--verify-run` is the required local pre-merge provenance check. It does not
trust a same-name GitHub Actions status by itself.
EOF
}

fail() {
  echo "[policy-integrity] FAIL: $*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --evaluate)
      [ -z "$MODE" ] || fail "choose exactly one mode"
      MODE="evaluate"
      shift
      ;;
    --verify-run)
      [ -z "$MODE" ] || fail "choose exactly one mode"
      MODE="verify-run"
      shift
      ;;
    --repo)
      [ "$#" -ge 2 ] || fail "--repo needs OWNER/REPO"
      REPO="$2"
      shift 2
      ;;
    --pr)
      [ "$#" -ge 2 ] || fail "--pr needs a pull request number"
      PR_NUMBER="$2"
      shift 2
      ;;
    --expected-head)
      [ "$#" -ge 2 ] || fail "--expected-head needs a SHA"
      EXPECTED_HEAD_SHA="$2"
      shift 2
      ;;
    --expected-base)
      [ "$#" -ge 2 ] || fail "--expected-base needs a branch"
      EXPECTED_BASE_REF="$2"
      shift 2
      ;;
    --expected-base-sha)
      [ "$#" -ge 2 ] || fail "--expected-base-sha needs a SHA"
      EXPECTED_BASE_SHA="$2"
      shift 2
      ;;
    --output)
      [ "$#" -ge 2 ] || fail "--output needs a file"
      PROVENANCE_OUTPUT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

[ -n "$MODE" ] || { usage >&2; exit 2; }
printf '%s\n' "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' \
  || fail "invalid repository slug: ${REPO:-<empty>}"
printf '%s\n' "$PR_NUMBER" | grep -Eq '^[1-9][0-9]*$' \
  || fail "invalid pull request number: ${PR_NUMBER:-<empty>}"
command -v "$GH_BIN" >/dev/null 2>&1 || fail "gh CLI is required"
command -v jq >/dev/null 2>&1 || fail "jq is required"
"$GH_BIN" --version >/dev/null 2>&1 || fail "gh CLI is unavailable"

if [ -n "$EXPECTED_HEAD_SHA" ]; then
  printf '%s\n' "$EXPECTED_HEAD_SHA" | grep -Eq '^[0-9a-f]{40}$' \
    || fail "--expected-head must be a lowercase 40-character SHA"
fi
if [ -n "$EXPECTED_BASE_SHA" ]; then
  printf '%s\n' "$EXPECTED_BASE_SHA" | grep -Eq '^[0-9a-f]{40}$' \
    || fail "--expected-base-sha must be a lowercase 40-character SHA"
fi

TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oort-policy-integrity.XXXXXX")"
cleanup() { rm -rf "$TEMP_ROOT"; }
trap cleanup EXIT INT TERM

api_object() {
  local endpoint="$1"
  local output="$2"
  if ! "$GH_BIN" api "$endpoint" >"$output"; then
    echo "[policy-integrity] API GET failed: $endpoint" >&2
    return 1
  fi
  if ! jq -e 'type == "object"' "$output" >/dev/null 2>&1; then
    echo "[policy-integrity] API returned malformed object: $endpoint" >&2
    return 1
  fi
}

api_pages() {
  local endpoint="$1"
  local output="$2"
  if ! "$GH_BIN" api --paginate --slurp "$endpoint" >"$output"; then
    echo "[policy-integrity] paginated API GET failed: $endpoint" >&2
    return 1
  fi
  if ! jq -e 'type == "array" and length > 0 and all(.[]; type == "array")' \
    "$output" >/dev/null 2>&1; then
    echo "[policy-integrity] paginated API returned malformed pages: $endpoint" >&2
    return 1
  fi
}

api_job_pages() {
  local endpoint="$1"
  local output="$2"
  local total_count row_count unique_count
  if ! "$GH_BIN" api --paginate --slurp "$endpoint" >"$output"; then
    echo "[policy-integrity] paginated API GET failed: $endpoint" >&2
    return 1
  fi
  if ! jq -e '
    type == "array" and length > 0 and
    all(.[];
      type == "object" and
      (.total_count | type == "number" and floor == . and . >= 0) and
      (.jobs | type == "array")) and
    ([.[].total_count] | unique | length) == 1
  ' "$output" >/dev/null 2>&1; then
    echo "[policy-integrity] paginated jobs API returned malformed pages: $endpoint" >&2
    return 1
  fi
  total_count="$(jq -r '.[0].total_count' "$output")"
  row_count="$(jq -r '[.[].jobs[]] | length' "$output")"
  unique_count="$(jq -r '[.[].jobs[].id] | unique | length' "$output")"
  if [ "$row_count" -ne "$total_count" ] || [ "$unique_count" -ne "$total_count" ]; then
    echo "[policy-integrity] jobs pagination is incomplete or duplicated: expected=$total_count rows=$row_count unique=$unique_count" >&2
    return 1
  fi
}

canonical_base() {
  local candidate="$1"
  local base
  for base in "${CANONICAL_BASES[@]}"; do
    [ "$candidate" = "$base" ] && return 0
  done
  return 1
}

validate_pr() {
  local json="$1"
  jq -e '
    type == "object" and
    (.number | type == "number" and floor == . and . > 0) and
    (.state == "open") and
    (.user.login | type == "string" and length > 0) and
    (.user.id | type == "number" and floor == . and . > 0) and
    (.head.ref | type == "string" and length > 0) and
    (.head.sha | type == "string" and test("^[0-9a-f]{40}$")) and
    (.base.ref | type == "string" and length > 0) and
    (.base.sha | type == "string" and test("^[0-9a-f]{40}$")) and
    (.changed_files | type == "number" and floor == . and . >= 0) and
    (.labels | type == "array") and
    all(.labels[]; (.name | type == "string" and length > 0))
  ' "$json" >/dev/null 2>&1
}

read_pr() {
  local output="$1"
  api_object "repos/$REPO/pulls/$PR_NUMBER" "$output" \
    || fail "pull request metadata is unavailable"
  validate_pr "$output" || fail "pull request metadata has an invalid shape or PR is not open"
  [ "$(jq -r '.number' "$output")" = "$PR_NUMBER" ] \
    || fail "pull request number mismatch"
}

policy_path_exact() {
  case "$1" in
    AGENTS.md|\
    CONTRIBUTING.md|\
    .github/workflows/*|\
    .github/labels.json|\
    deny.toml|\
    osv-scanner.toml|\
    .github/dependabot.yml|\
    scripts/check_advisories.py|\
    docs/security/claims.yaml|\
    scripts/check_security_claims.py|\
    scripts/tests/test_security_claims.sh|\
    scripts/tests/test_advisory_gate.sh|\
    scripts/tests/fixtures/advisories/*|\
    scripts/check_branch_skew.sh|\
    scripts/check_track_alignment.sh|\
    scripts/github_track_guardrails.sh|\
    scripts/hooks/pre-push|\
    scripts/install_branch_skew_hook.sh|\
    scripts/local_gate.sh|\
    scripts/verify_merge_tree.sh|\
    scripts/check_npm_licenses.mjs|\
    scripts/check_cargo_licenses.sh|\
    scripts/design_preflight_names.mjs|\
    scripts/design_preflight_names.digests|\
    scripts/rust_pr_test_targets.py|\
    scripts/github_bootstrap.sh|\
    scripts/verify_web_generated_types.sh|\
    scripts/verify_policy_integrity.sh|\
    scripts/verify_policy_integrity_from_base.sh|\
    docs/GITHUB_OPS.md|\
    docs/LOCAL_PR_GATE.md|\
    docs/TRACKS.md|\
    docs/adr/0153-ci-stack-selfhosted-runners.md|\
    scripts/tests/test_track_alignment_guard.sh|\
    scripts/tests/test_github_track_guardrails.sh|\
    scripts/tests/test_pr_ci_guardrails.sh|\
    scripts/tests/test_local_gate_hardening.sh|\
    scripts/tests/test_license_gate.sh|\
    scripts/tests/test_policy_integrity_gate.sh|\
    scripts/tests/test_trusted_policy_runner.sh|\
    scripts/tests/fixtures/policy-integrity/*|\
    packages/momo-core/src/i18n/tooling/direct-copy.mjs)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

policy_path_is_non_ascii() {
  local LC_ALL=C
  case "$1" in
    *[![:print:][:space:]]*) return 0 ;;
  esac
  return 1
}

policy_path_parent_dir_exact() {
  case "$1" in
    .github|\
    .github/workflows|\
    scripts|\
    scripts/hooks|\
    scripts/tests|\
    scripts/tests/fixtures|\
    scripts/tests/fixtures/advisories|\
    scripts/tests/fixtures/policy-integrity|\
    docs|\
    docs/security|\
    docs/adr|\
    packages|\
    packages/momo-core|\
    packages/momo-core/src|\
    packages/momo-core/src/i18n|\
    packages/momo-core/src/i18n/tooling)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

policy_path_ascii_nocase() {
  local LC_ALL=C
  local was_nocasematch=0
  local rc=1
  if shopt -q nocasematch; then
    was_nocasematch=1
  fi
  shopt -s nocasematch
  if policy_path_exact "$1"; then
    rc=0
  fi
  if [ "$was_nocasematch" -eq 0 ]; then
    shopt -u nocasematch
  fi
  return "$rc"
}

policy_path_parent_dir_nocase() {
  local LC_ALL=C
  local was_nocasematch=0
  local rc=1
  if shopt -q nocasematch; then
    was_nocasematch=1
  fi
  shopt -s nocasematch
  if policy_path_parent_dir_exact "$1"; then
    rc=0
  fi
  if [ "$was_nocasematch" -eq 0 ]; then
    shopt -u nocasematch
  fi
  return "$rc"
}

policy_path() {
  local path="$1"
  local prefix="$path"
  # Any non-ASCII (or control) byte is treated conservatively as a policy path
  # so Unicode case-folding, normalization, or ignorable code points cannot
  # overwrite protected paths on macOS case/normalization-insensitive volumes.
  if policy_path_is_non_ascii "$path"; then
    return 0
  fi
  # A leaf path colliding (case-insensitively) with a parent directory of a
  # protected policy path would occlude that directory on macOS checkouts.
  if policy_path_parent_dir_nocase "$path"; then
    return 0
  fi
  # Walk parent directory prefixes so a file placed beneath a protected file
  # path (e.g. agents.md/x) is also classified as a policy path.
  while true; do
    if policy_path_exact "$prefix" || policy_path_ascii_nocase "$prefix"; then
      return 0
    fi
    case "$prefix" in
      */*) prefix="${prefix%/*}" ;;
      *) break ;;
    esac
  done
  return 1
}

select_audit_evidence() {
  local comments="$1"
  local events="$2"
  local head="$3"
  local approval_output="$4"
  local label_output="$5"
  local approval_actor approval_actor_id approval_epoch

  if ! jq -e '
    all(.[][];
      type == "object" and
      (.id | type == "number" and floor == . and . > 0) and
      (.user.login | type == "string" and length > 0) and
      (.user.id | type == "number" and floor == . and . > 0) and
      (.author_association | type == "string") and
      (.body | type == "string") and
      (.created_at | type == "string") and
      (.updated_at | type == "string"))
  ' "$comments" >/dev/null 2>&1; then
    fail "policy audit comments response is malformed"
  fi
  if ! jq -e \
    --arg marker "$AUDIT_PREFIX $head" \
    --arg owner "$POLICY_AUTHOR" \
    --argjson owner_id "$POLICY_AUTHOR_ID" '
    [.[][]
      | select(.user.login == $owner and .user.id == $owner_id)
      | select((.body | gsub("\\r"; "") | split("\n") | index($marker)) != null)
      | {
          id,
          actor: .user.login,
          actor_id: .user.id,
          association: .author_association,
          body,
          created_at,
          updated_at,
          audit_epoch: (try (.updated_at | fromdateiso8601) catch null)
        }
      | select(.audit_epoch != null)]
    | sort_by([.audit_epoch, .id])
    | last
    | select(type == "object")
  ' "$comments" >"$approval_output"; then
    fail "missing designated policy-owner audit comment for exact current head: $AUDIT_PREFIX $head"
  fi
  approval_actor="$(jq -r '.actor' "$approval_output")"
  approval_actor_id="$(jq -r '.actor_id' "$approval_output")"
  approval_epoch="$(jq -r '.audit_epoch' "$approval_output")"

  if ! jq -e '
    all(.[][];
      type == "object" and
      (.id | type == "number" and floor == . and . > 0) and
      (.event | type == "string") and
      (.created_at | type == "string") and
      ((.actor == null) or (
        (.actor.login | type == "string" and length > 0) and
        (.actor.id | type == "number" and floor == . and . > 0))) and
      ((.label == null) or (.label.name | type == "string")))
  ' "$events" >/dev/null 2>&1; then
    fail "policy label audit events response is malformed"
  fi

  # Current-label provenance is the final transition for this exact label, not
  # any historical designated-owner event. This rejects owner label ->
  # non-owner unlabel/relabel and owner label -> later unlabel histories.
  if ! jq -e \
    --arg label "$POLICY_LABEL" \
    --arg actor "$approval_actor" \
    --argjson actor_id "$approval_actor_id" \
    --argjson approval_epoch "$approval_epoch" '
    [.[][]
      | select((.event == "labeled" or .event == "unlabeled") and .label.name == $label)
      | {
          id,
          event,
          actor: (.actor.login // null),
          actor_id: (.actor.id // null),
          label: .label.name,
          created_at,
          label_epoch: (try (.created_at | fromdateiso8601) catch null)
        }
      | select(.label_epoch != null)]
    | sort_by([.label_epoch, .id])
    | last
    | select(
        type == "object" and
        .event == "labeled" and
        .actor == $actor and
        .actor_id == $actor_id and
        .label_epoch > $approval_epoch)
  ' "$events" >"$label_output"; then
    fail "latest $POLICY_LABEL transition was not applied by the same designated policy owner after the exact-head audit comment"
  fi
}

assert_expected_binding() {
  local json="$1"
  local head base base_sha
  head="$(jq -r '.head.sha' "$json")"
  base="$(jq -r '.base.ref' "$json")"
  base_sha="$(jq -r '.base.sha' "$json")"
  canonical_base "$base" || fail "PR base is not canonical: $base"
  [ -z "$EXPECTED_HEAD_SHA" ] || [ "$head" = "$EXPECTED_HEAD_SHA" ] \
    || fail "PR head does not match the trusted event head"
  [ -z "$EXPECTED_BASE_REF" ] || [ "$base" = "$EXPECTED_BASE_REF" ] \
    || fail "PR base does not match the expected canonical branch"
  [ -z "$EXPECTED_BASE_SHA" ] || [ "$base_sha" = "$EXPECTED_BASE_SHA" ] \
    || fail "PR base SHA does not match the trusted event/base snapshot"
}

validate_git_tree() {
  local json="$1"
  local expected_sha="$2"
  local label="$3"

  if ! jq -e --arg sha "$expected_sha" '
    type == "object" and
    .sha == $sha and
    (.truncated | type == "boolean") and
    (.tree | type == "array")
  ' "$json" >/dev/null 2>&1; then
    fail "$label git tree response has an invalid shape"
  fi

  if ! jq -e '.truncated == false' "$json" >/dev/null 2>&1; then
    fail "$label git tree response was truncated; changed-file classification is incomplete"
  fi

  if ! jq -e '
    all(.tree[];
      type == "object" and
      (.path | type == "string" and length > 0 and
        (contains("\n") | not) and (contains("\r") | not) and (contains("\u0000") | not)) and
      (.sha | type == "string" and test("^[0-9a-f]{40}$")) and
      (
        (.type == "blob" and (.mode == "100644" or .mode == "100755" or .mode == "120000")) or
        (.type == "commit" and .mode == "160000") or
        (.type == "tree" and .mode == "040000")
      )
    ) and
    ((.tree | map(.path)) as $all_paths | ($all_paths | length) == ($all_paths | unique | length))
  ' "$json" >/dev/null 2>&1; then
    fail "$label git tree entries have an invalid, duplicate, or ambiguous shape"
  fi
}

branch_endpoint() {
  local encoded
  encoded="$(jq -rn --arg value "$1" '$value | @uri')"
  printf 'repos/%s/branches/%s\n' "$REPO" "$encoded"
}

read_branch_tip_sha() {
  local branch="$1"
  local output="$2"
  local label="$3"
  local endpoint tip_sha

  endpoint="$(branch_endpoint "$branch")" || exit 1
  api_object "$endpoint" "$output" \
    || fail "$label branch tip is unavailable: $branch"
  if ! tip_sha="$(jq -er --arg branch "$branch" '
    select(.name == $branch)
    | .commit.sha
    | select(type == "string" and test("^[0-9a-f]{40}$"))
  ' "$output")"; then
    fail "$label branch tip has an invalid shape: $branch"
  fi
  printf '%s\n' "$tip_sha"
}

validate_tip_compare_response() {
  local compare_json="$1"
  local tip_sha="$2"
  local head_sha="$3"

  if ! jq -e \
    --arg repo "$REPO" \
    --arg tip "$tip_sha" \
    --arg head "$head_sha" '
    "https://api.github.com/repos/" as $api_prefix |
    ("/compare/" + $tip + "..." + $head) as $api_suffix |
    (.url | type == "string") and
    (.url | startswith($api_prefix)) and
    (.url | endswith($api_suffix)) and
    ((.url | length) == (($api_prefix | length) + ($repo | length) + ($api_suffix | length))) and
    ((.url | ltrimstr($api_prefix) | rtrimstr($api_suffix) | ascii_downcase) == ($repo | ascii_downcase)) and
    (.base_commit | type == "object") and
    .base_commit.sha == $tip and
    (.merge_base_commit | type == "object") and
    (.merge_base_commit.sha | type == "string" and test("^[0-9a-f]{40}$")) and
    (.status | type == "string" and (. == "ahead" or . == "behind" or . == "diverged" or . == "identical")) and
    (.ahead_by | type == "number" and floor == . and . >= 0) and
    (.behind_by | type == "number" and floor == . and . >= 0) and
    (.total_commits | type == "number" and floor == . and . >= 0) and
    (.commits | type == "array") and
    ((.commits | length) <= .total_commits) and
    all(.commits[]; type == "object" and (.sha | type == "string" and test("^[0-9a-f]{40}$"))) and
    (
      (.total_commits == 0 and (.commits | length) == 0) or
      (.total_commits > 0 and (.commits | length) > 0 and .commits[-1].sha == $head)
    )
  ' "$compare_json" >/dev/null 2>&1; then
    fail "base branch tip compare response has an invalid shape or base/head SHA mismatch"
  fi
}

fetch_validated_tip_compare() {
  local tip_sha="$1"
  local head_sha="$2"
  local compare_json="$3"

  api_object "repos/$REPO/compare/${tip_sha}...${head_sha}" "$compare_json" \
    || fail "base branch tip compare metadata is unavailable"
  validate_tip_compare_response "$compare_json" "$tip_sha" "$head_sha"
}

compare_head_contains_base() {
  local compare_json="$1"
  local tip_sha="$2"
  local head_sha="$3"

  jq -e \
    --arg tip "$tip_sha" \
    --arg head "$head_sha" '
    .behind_by == 0 and
    .merge_base_commit.sha == $tip and
    (
      (.status == "ahead" and .ahead_by > 0 and .total_commits > 0) or
      (.status == "identical" and .ahead_by == 0 and .total_commits == 0 and $tip == $head)
    )
  ' "$compare_json" >/dev/null 2>&1
}

read_commit_tree_sha() {
  local commit_sha="$1"
  local output_json="$2"
  local label="$3"
  local tree_sha

  api_object "repos/$REPO/git/commits/$commit_sha" "$output_json" \
    || fail "$label commit metadata is unavailable"
  if ! tree_sha="$(jq -er --arg sha "$commit_sha" '
    select(
      .sha == $sha and
      (.tree | type == "object") and
      (.tree.sha | type == "string" and test("^[0-9a-f]{40}$"))
    ) | .tree.sha
  ' "$output_json")"; then
    fail "$label commit metadata has an invalid shape or SHA mismatch"
  fi
  printf '%s\n' "$tree_sha"
}

fetch_validated_commit_tree() {
  local commit_sha="$1"
  local commit_json="$2"
  local tree_json="$3"
  local label="$4"
  local tree_sha

  tree_sha="$(read_commit_tree_sha "$commit_sha" "$commit_json" "$label")" || exit 1
  api_object "repos/$REPO/git/trees/${tree_sha}?recursive=1" "$tree_json" \
    || fail "$label git tree is unavailable"
  validate_git_tree "$tree_json" "$tree_sha" "$label"
}

filter_policy_paths() {
  local input_paths="$1"
  local output_paths="$2"
  local raw_paths="$output_paths.raw"
  local path

  : >"$raw_paths"
  if [ -s "$input_paths" ]; then
    while IFS= read -r path; do
      [ -n "$path" ] || continue
      if policy_path "$path"; then
        printf '%s\n' "$path" >>"$raw_paths"
      fi
    done <"$input_paths"
  fi
  LC_ALL=C sort -u "$raw_paths" >"$output_paths"
}

find_base_ahead_policy_paths() {
  local candidate_paths="$1"
  local merge_base_tree_json="$2"
  local head_tree_json="$3"
  local pr_base_tree_json="$4"
  local base_tip_tree_json="$5"
  local output_paths="$6"

  jq -R -s -r \
    --slurpfile merge_base "$merge_base_tree_json" \
    --slurpfile head "$head_tree_json" \
    --slurpfile pr_base "$pr_base_tree_json" \
    --slurpfile base_tip "$base_tip_tree_json" '
    def leaf_map:
      map(select(.type == "blob" or .type == "commit")
        | {key: .path, value: (.type + ":" + .mode + ":" + .sha)})
      | from_entries;
    ($merge_base[0].tree | leaf_map) as $mb |
    ($head[0].tree | leaf_map) as $h |
    ($pr_base[0].tree | leaf_map) as $pb |
    ($base_tip[0].tree | leaf_map) as $bt |
    (split("\n") | map(select(length > 0)) | unique)[]
    | . as $p
    | select(
        ($h[$p] == $mb[$p]) and
        (($bt[$p] != $mb[$p]) or ($pb[$p] != $mb[$p]))
      )
  ' "$candidate_paths" >"$output_paths"
}

diff_tree_sets() {
  local head_tree_json="$1"
  local base_a_json="$2"
  local base_b_json="$3"
  local base_c_json="$4"
  local output_paths="$5"
  local extra_args=()

  if [ -n "$base_b_json" ]; then
    extra_args+=(--slurpfile base_b "$base_b_json")
  else
    extra_args+=(--argjson base_b 'null')
  fi
  if [ -n "$base_c_json" ]; then
    extra_args+=(--slurpfile base_c "$base_c_json")
  else
    extra_args+=(--argjson base_c 'null')
  fi

  jq -n -r \
    --slurpfile head "$head_tree_json" \
    --slurpfile base_a "$base_a_json" \
    "${extra_args[@]}" '
    def leaf_map:
      map(select(.type == "blob" or .type == "commit")
        | {key: .path, value: (.type + ":" + .mode + ":" + .sha)})
      | from_entries;
    def diff_maps($a; $b):
      [ $a | to_entries[] | select($b[.key] != .value) | .key ] +
      [ $b | to_entries[] | select(.key as $k | ($a | has($k)) | not) | .key ];
    ($head[0].tree | leaf_map) as $h |
    (
      diff_maps($base_a[0].tree | leaf_map; $h) +
      (if $base_b != null then diff_maps($base_b[0].tree | leaf_map; $h) else [] end) +
      (if $base_c != null then diff_maps($base_c[0].tree | leaf_map; $h) else [] end)
    ) | unique[]
  ' >"$output_paths"
}

collect_base_tree_diff_paths() {
  local base_sha="$1"
  local base_tip_sha="$2"
  local head_sha="$3"
  local pr_base_tree_json="$4"
  local base_tip_tree_json="$5"
  local head_tree_json="$6"
  local output_paths="$7"
  local base_to_tip_output_paths="$8"
  local pr_base_commit_json="$TEMP_ROOT/small-pr-base-commit.json"
  local base_tip_commit_json="$TEMP_ROOT/small-base-tip-commit.json"
  local head_commit_json="$TEMP_ROOT/small-head-commit.json"
  local base_tip_tree_arg=""

  fetch_validated_commit_tree "$base_sha" "$pr_base_commit_json" "$pr_base_tree_json" "PR base"
  fetch_validated_commit_tree "$head_sha" "$head_commit_json" "$head_tree_json" "PR head"
  if [ "$base_tip_sha" = "$base_sha" ]; then
    ln -sf "$pr_base_tree_json" "$base_tip_tree_json"
  elif [ "$base_tip_sha" = "$head_sha" ]; then
    ln -sf "$head_tree_json" "$base_tip_tree_json"
  else
    fetch_validated_commit_tree "$base_tip_sha" "$base_tip_commit_json" "$base_tip_tree_json" "base branch tip"
    base_tip_tree_arg="$base_tip_tree_json"
  fi

  if ! diff_tree_sets "$head_tree_json" "$pr_base_tree_json" "$base_tip_tree_arg" "" "$output_paths"; then
    fail "failed to diff PR base/tip and head git trees"
  fi

  : >"$base_to_tip_output_paths"
  if [ "$base_tip_sha" != "$base_sha" ]; then
    if ! diff_tree_sets "$base_tip_tree_json" "$pr_base_tree_json" "" "" "$base_to_tip_output_paths"; then
      fail "failed to diff PR base and base tip git trees"
    fi
  fi
}

collect_changed_paths_from_trees() {
  local base_sha="$1"
  local base_tip_sha="$2"
  local head_sha="$3"
  local expected_count="$4"
  local compare_json="$5"
  local base_tree_json="$6"
  local pr_base_tree_json="$7"
  local base_tip_tree_json="$8"
  local head_tree_json="$9"
  local output_paths="${10}"
  local pr_diff_output_paths="${11}"
  local base_to_tip_output_paths="${12}"
  local merge_base_commit_json="$TEMP_ROOT/merge-base-commit.json"
  local pr_base_commit_json="$TEMP_ROOT/pr-base-commit.json"
  local base_tip_commit_json="$TEMP_ROOT/base-tip-commit.json"
  local head_commit_json="$TEMP_ROOT/head-commit.json"
  local merge_base_sha path_count
  local pr_base_tree_arg=""
  local base_tip_tree_arg=""

  api_object "repos/$REPO/compare/${base_sha}...${head_sha}" "$compare_json" \
    || fail "compare metadata is unavailable for large PR"
  if ! merge_base_sha="$(jq -er \
    --arg repo "$REPO" \
    --arg base "$base_sha" \
    --arg head "$head_sha" '
    "https://api.github.com/repos/" as $api_prefix |
    ("/compare/" + $base + "..." + $head) as $api_suffix |
    select(
      (.url | type == "string") and
      (.url | startswith($api_prefix)) and
      (.url | endswith($api_suffix)) and
      ((.url | length) == (($api_prefix | length) + ($repo | length) + ($api_suffix | length))) and
      ((.url | ltrimstr($api_prefix) | rtrimstr($api_suffix) | ascii_downcase) == ($repo | ascii_downcase)) and
      (.base_commit | type == "object") and
      .base_commit.sha == $base and
      (.merge_base_commit | type == "object") and
      (.merge_base_commit.sha | type == "string" and test("^[0-9a-f]{40}$")) and
      (.total_commits | type == "number" and floor == . and . > 0) and
      (.commits | type == "array") and
      ((.commits | length) > 0) and
      ((.commits | length) <= .total_commits) and
      all(.commits[]; type == "object" and (.sha | type == "string" and test("^[0-9a-f]{40}$"))) and
      .commits[-1].sha == $head
    ) | .merge_base_commit.sha
  ' "$compare_json")"; then
    fail "compare response has an invalid shape or base/head SHA mismatch"
  fi

  fetch_validated_commit_tree "$merge_base_sha" "$merge_base_commit_json" "$base_tree_json" "merge-base"
  fetch_validated_commit_tree "$head_sha" "$head_commit_json" "$head_tree_json" "PR head"

  # On criss-cross merges, compare picks one of multiple common ancestors;
  # unioning the PR-base and current base-tip tree diffs closes policy reverts
  # hidden behind the chosen merge-base or a stale PR base snapshot.
  if [ "$merge_base_sha" != "$base_sha" ]; then
    fetch_validated_commit_tree "$base_sha" "$pr_base_commit_json" "$pr_base_tree_json" "PR base"
    pr_base_tree_arg="$pr_base_tree_json"
  else
    ln -sf "$base_tree_json" "$pr_base_tree_json"
  fi
  if [ "$base_tip_sha" = "$base_sha" ]; then
    ln -sf "$pr_base_tree_json" "$base_tip_tree_json"
  elif [ "$base_tip_sha" = "$merge_base_sha" ]; then
    ln -sf "$base_tree_json" "$base_tip_tree_json"
  elif [ "$base_tip_sha" = "$head_sha" ]; then
    ln -sf "$head_tree_json" "$base_tip_tree_json"
  else
    fetch_validated_commit_tree "$base_tip_sha" "$base_tip_commit_json" "$base_tip_tree_json" "base branch tip"
    base_tip_tree_arg="$base_tip_tree_json"
  fi

  if ! diff_tree_sets "$head_tree_json" "$base_tree_json" "$pr_base_tree_arg" "$base_tip_tree_arg" "$output_paths"; then
    fail "failed to diff base/merge-base and head git trees"
  fi
  if ! diff_tree_sets "$head_tree_json" "$base_tree_json" "" "" "$pr_diff_output_paths"; then
    fail "failed to diff merge-base and head git trees"
  fi
  : >"$base_to_tip_output_paths"
  if [ "$base_tip_sha" != "$base_sha" ]; then
    if ! diff_tree_sets "$base_tip_tree_json" "$pr_base_tree_json" "" "" "$base_to_tip_output_paths"; then
      fail "failed to diff PR base and base tip git trees"
    fi
  fi

  path_count="$(wc -l <"$output_paths" | tr -d '[:space:]')"
  if [ "$path_count" -le 0 ]; then
    fail "tree diff produced zero changed paths for large PR"
  fi
  if [ "$path_count" -lt "$expected_count" ]; then
    fail "tree diff returned fewer changed paths than PR changed_files: expected>=$expected_count actual=$path_count"
  fi
}

evaluate_policy_change() {
  [ -n "$EXPECTED_HEAD_SHA" ] || fail "--evaluate requires --expected-head"
  [ -n "$EXPECTED_BASE_REF" ] || fail "--evaluate requires --expected-base"
  [ -n "$EXPECTED_BASE_SHA" ] || fail "--evaluate requires --expected-base-sha"

  local initial="$TEMP_ROOT/pr-initial.json"
  local mid="$TEMP_ROOT/pr-mid.json"
  local final="$TEMP_ROOT/pr-final.json"
  local base_branch_initial="$TEMP_ROOT/eval-base-branch-initial.json"
  local base_branch_final="$TEMP_ROOT/eval-base-branch-final.json"
  local base_tip_compare="$TEMP_ROOT/eval-base-tip-compare.json"
  local large_compare="$TEMP_ROOT/compare.json"
  local merge_base_tree_json="$TEMP_ROOT/eval-merge-base-tree.json"
  local pr_base_tree_json="$TEMP_ROOT/eval-pr-base-tree.json"
  local base_tip_tree_json="$TEMP_ROOT/eval-base-tip-tree.json"
  local head_tree_json="$TEMP_ROOT/eval-head-tree.json"
  local tip_merge_base_commit_json="$TEMP_ROOT/eval-tip-merge-base-commit.json"
  local tip_merge_base_tree_fetched="$TEMP_ROOT/eval-tip-merge-base-tree.json"
  local pages="$TEMP_ROOT/files-pages.json"
  local paths="$TEMP_ROOT/changed-paths.txt"
  local pr_diff_paths="$TEMP_ROOT/pr-diff-paths.txt"
  local tree_paths="$TEMP_ROOT/tree-diff-paths.txt"
  local base_to_tip_paths="$TEMP_ROOT/base-to-tip-paths.txt"
  local pr_policy_paths="$TEMP_ROOT/pr-policy-paths.txt"
  local tree_policy_paths="$TEMP_ROOT/tree-policy-paths.txt"
  local base_to_tip_policy_paths="$TEMP_ROOT/base-to-tip-policy-paths.txt"
  local policy_paths="$TEMP_ROOT/policy-paths.txt"
  local tree_only_policy_paths="$TEMP_ROOT/tree-only-policy-paths.txt"
  local tree_only_base_ahead_paths="$TEMP_ROOT/tree-only-base-ahead-paths.txt"
  local base_ahead_policy_paths_raw="$TEMP_ROOT/base-ahead-policy-paths-raw.txt"
  local base_ahead_policy_paths="$TEMP_ROOT/base-ahead-policy-paths.txt"
  local comments="$TEMP_ROOT/comments-pages.json"
  local events="$TEMP_ROOT/events-pages.json"
  local approval="$TEMP_ROOT/approval.json"
  local label_event="$TEMP_ROOT/label-event.json"
  local comments_final="$TEMP_ROOT/comments-pages-final.json"
  local events_final="$TEMP_ROOT/events-pages-final.json"
  local approval_final="$TEMP_ROOT/approval-final.json"
  local label_event_final="$TEMP_ROOT/label-event-final.json"
  local expected_count row_count unique_count initial_head initial_head_ref initial_base initial_base_sha
  local initial_base_tip_sha final_base_tip_sha initial_author initial_author_id initial_changed
  local reusable_tip_compare_json="" large_merge_base_sha="" tip_compare_json tip_merge_base_sha tip_merge_base_tree_json

  read_pr "$initial"
  assert_expected_binding "$initial"
  initial_head="$(jq -r '.head.sha' "$initial")"
  initial_head_ref="$(jq -r '.head.ref' "$initial")"
  initial_base="$(jq -r '.base.ref' "$initial")"
  initial_base_sha="$(jq -r '.base.sha' "$initial")"
  initial_author="$(jq -r '.user.login' "$initial")"
  initial_author_id="$(jq -r '.user.id' "$initial")"
  initial_changed="$(jq -r '.changed_files' "$initial")"
  initial_base_tip_sha="$(read_branch_tip_sha \
    "$initial_base" "$base_branch_initial" "canonical base")" || exit 1
  expected_count="$initial_changed"
  : >"$tree_paths"
  : >"$pr_diff_paths"
  : >"$base_to_tip_paths"
  if [ "$expected_count" -lt 3000 ]; then
    api_pages "repos/$REPO/pulls/$PR_NUMBER/files?per_page=100" "$pages" \
      || fail "changed-file classification is unavailable"
    if ! jq -e '
      all(.[][];
        type == "object" and
        (.filename | type == "string" and length > 0 and (contains("\n") | not) and (contains("\r") | not)) and
        (.status | type == "string" and length > 0) and
        ((has("previous_filename") | not) or .previous_filename == null or
          (.previous_filename | type == "string" and length > 0 and
            (contains("\n") | not) and (contains("\r") | not))) and
        ((.status != "renamed") or
          (.previous_filename | type == "string" and length > 0))
      )
    ' "$pages" >/dev/null 2>&1; then
      fail "changed-files response has an invalid or ambiguous shape"
    fi
    row_count="$(jq -r '[.[][]] | length' "$pages")"
    unique_count="$(jq -r '[.[][] | .filename] | unique | length' "$pages")"
    if [ "$row_count" -ne "$expected_count" ] || [ "$unique_count" -ne "$expected_count" ]; then
      fail "incomplete or duplicate changed-files response: expected=$expected_count rows=$row_count unique=$unique_count"
    fi
    [ "$row_count" -lt 3000 ] \
      || fail "3,000-file GitHub API cap makes changed-file retrieval ambiguous"

    jq -r '[.[][] | (.filename, (.previous_filename // empty))] | unique[]' \
      "$pages" >"$paths"
    collect_base_tree_diff_paths \
      "$initial_base_sha" "$initial_base_tip_sha" "$initial_head" \
      "$pr_base_tree_json" "$base_tip_tree_json" "$head_tree_json" \
      "$tree_paths" "$base_to_tip_paths"
    filter_policy_paths "$paths" "$pr_policy_paths"
    filter_policy_paths "$tree_paths" "$tree_policy_paths"
    LC_ALL=C sort -u "$pr_policy_paths" "$tree_policy_paths" >"$policy_paths"
  else
    collect_changed_paths_from_trees \
      "$initial_base_sha" "$initial_base_tip_sha" "$initial_head" "$expected_count" \
      "$large_compare" "$merge_base_tree_json" "$pr_base_tree_json" "$base_tip_tree_json" "$head_tree_json" \
      "$paths" "$pr_diff_paths" "$base_to_tip_paths"
    large_merge_base_sha="$(jq -r '.merge_base_commit.sha' "$large_compare")"
    if [ "$initial_base_tip_sha" = "$initial_base_sha" ]; then
      reusable_tip_compare_json="$large_compare"
    fi
    filter_policy_paths "$pr_diff_paths" "$pr_policy_paths"
    filter_policy_paths "$paths" "$policy_paths"
  fi
  filter_policy_paths "$base_to_tip_paths" "$base_to_tip_policy_paths"
  LC_ALL=C comm -23 "$policy_paths" "$pr_policy_paths" >"$tree_only_policy_paths"

  if [ -s "$tree_only_policy_paths" ] || [ -s "$base_to_tip_policy_paths" ]; then
    if [ -n "$reusable_tip_compare_json" ]; then
      tip_compare_json="$reusable_tip_compare_json"
      validate_tip_compare_response "$tip_compare_json" "$initial_base_tip_sha" "$initial_head"
    else
      tip_compare_json="$base_tip_compare"
      fetch_validated_tip_compare "$initial_base_tip_sha" "$initial_head" "$tip_compare_json"
    fi

    if ! compare_head_contains_base "$tip_compare_json" "$initial_base_tip_sha" "$initial_head"; then
      : >"$base_ahead_policy_paths_raw"
      if [ -s "$base_to_tip_policy_paths" ]; then
        cat "$base_to_tip_policy_paths" >>"$base_ahead_policy_paths_raw"
      fi
      if [ -s "$tree_only_policy_paths" ]; then
        tip_merge_base_sha="$(jq -r '.merge_base_commit.sha' "$tip_compare_json")"
        if [ "$tip_merge_base_sha" = "$initial_base_sha" ]; then
          tip_merge_base_tree_json="$pr_base_tree_json"
        elif [ -n "$large_merge_base_sha" ] && [ "$tip_merge_base_sha" = "$large_merge_base_sha" ]; then
          tip_merge_base_tree_json="$merge_base_tree_json"
        elif [ "$tip_merge_base_sha" = "$initial_head" ]; then
          tip_merge_base_tree_json="$head_tree_json"
        elif [ "$tip_merge_base_sha" = "$initial_base_tip_sha" ]; then
          tip_merge_base_tree_json="$base_tip_tree_json"
        else
          fetch_validated_commit_tree "$tip_merge_base_sha" \
            "$tip_merge_base_commit_json" "$tip_merge_base_tree_fetched" \
            "base branch tip merge-base"
          tip_merge_base_tree_json="$tip_merge_base_tree_fetched"
        fi
        find_base_ahead_policy_paths \
          "$tree_only_policy_paths" \
          "$tip_merge_base_tree_json" \
          "$head_tree_json" \
          "$pr_base_tree_json" \
          "$base_tip_tree_json" \
          "$tree_only_base_ahead_paths"
        cat "$tree_only_base_ahead_paths" >>"$base_ahead_policy_paths_raw"
      fi
      LC_ALL=C sort -u "$base_ahead_policy_paths_raw" >"$base_ahead_policy_paths"
      if [ -s "$base_ahead_policy_paths" ]; then
        echo "[policy-integrity] protected policy paths changed on base/tip but missing from PR head:"
        sed 's/^/[policy-integrity]   /' "$base_ahead_policy_paths"
        fail "base 가 먼저 바꾼 정책 파일이 머리에 없어요 — 가지를 base 에 먼저 맞추세요 (base=$initial_base tip=$initial_base_tip_sha pr_base=$initial_base_sha head=$initial_head)"
      fi
    fi
  fi

  if [ -s "$policy_paths" ]; then
    echo "[policy-integrity] protected policy paths changed:"
    sed 's/^/[policy-integrity]   /' "$policy_paths"
    if [ "$initial_author" != "$POLICY_AUTHOR" ] \
      || [ "$initial_author_id" != "$POLICY_AUTHOR_ID" ]; then
      fail "protected policy changes require designated policy-owner author $POLICY_AUTHOR/$POLICY_AUTHOR_ID"
    fi

    api_pages "repos/$REPO/issues/$PR_NUMBER/comments?per_page=100" "$comments" \
      || fail "policy audit comments are unavailable"
    api_pages "repos/$REPO/issues/$PR_NUMBER/events?per_page=100" "$events" \
      || fail "policy label audit events are unavailable"
    select_audit_evidence "$comments" "$events" "$initial_head" \
      "$approval" "$label_event"
  else
    echo "[policy-integrity] no protected policy path changed"
  fi

  # Bind the first evidence read to the unchanged PR before collecting it a
  # second time. The last PR read below closes the second evidence window.
  read_pr "$mid"
  assert_expected_binding "$mid"
  jq -e \
    --arg head "$initial_head" \
    --arg head_ref "$initial_head_ref" \
    --arg base "$initial_base" \
    --arg base_sha "$initial_base_sha" \
    --arg author "$initial_author" \
    --argjson author_id "$initial_author_id" \
    --argjson changed "$initial_changed" '
    .head.sha == $head and
    .head.ref == $head_ref and
    .base.ref == $base and
    .base.sha == $base_sha and
    .user.login == $author and
    .user.id == $author_id and
    .changed_files == $changed
  ' "$mid" >/dev/null || fail "PR head/base/metadata changed during policy evaluation"
  if [ -s "$policy_paths" ]; then
    jq -e --arg label "$POLICY_LABEL" 'any(.labels[]; .name == $label)' \
      "$mid" >/dev/null \
      || fail "required current label is missing: $POLICY_LABEL"

    api_pages "repos/$REPO/issues/$PR_NUMBER/comments?per_page=100" "$comments_final" \
      || fail "final policy audit comments are unavailable"
    api_pages "repos/$REPO/issues/$PR_NUMBER/events?per_page=100" "$events_final" \
      || fail "final policy label audit events are unavailable"
    select_audit_evidence "$comments_final" "$events_final" "$initial_head" \
      "$approval_final" "$label_event_final"
    cmp -s "$approval" "$approval_final" \
      || fail "selected policy audit comment changed during evaluation"
    cmp -s "$label_event" "$label_event_final" \
      || fail "latest policy label transition changed during evaluation"
  fi

  read_pr "$final"
  assert_expected_binding "$final"
  jq -e \
    --arg head "$initial_head" \
    --arg head_ref "$initial_head_ref" \
    --arg base "$initial_base" \
    --arg base_sha "$initial_base_sha" \
    --arg author "$initial_author" \
    --argjson author_id "$initial_author_id" \
    --argjson changed "$initial_changed" '
    .head.sha == $head and
    .head.ref == $head_ref and
    .base.ref == $base and
    .base.sha == $base_sha and
    .user.login == $author and
    .user.id == $author_id and
    .changed_files == $changed
  ' "$final" >/dev/null || fail "PR head/base/metadata changed during final policy evaluation"
  if [ -s "$policy_paths" ]; then
    jq -e --arg label "$POLICY_LABEL" 'any(.labels[]; .name == $label)' \
      "$final" >/dev/null \
      || fail "required current label is missing at final read: $POLICY_LABEL"
  fi
  final_base_tip_sha="$(read_branch_tip_sha "$initial_base" "$base_branch_final" "final canonical base")" || exit 1
  [ "$final_base_tip_sha" = "$initial_base_tip_sha" ] \
    || fail "canonical base branch tip moved during policy evaluation: $initial_base ($initial_base_tip_sha -> $final_base_tip_sha)"

  echo "[policy-integrity] PASS evaluation: pr=$PR_NUMBER head=$initial_head base=$initial_base@$initial_base_sha"
}

verify_run_provenance() {
  local initial="$TEMP_ROOT/verify-pr-initial.json"
  local final="$TEMP_ROOT/verify-pr-final.json"
  local base_branch="$TEMP_ROOT/verify-base-branch.json"
  local base_branch_final="$TEMP_ROOT/verify-base-branch-final.json"
  local workflow="$TEMP_ROOT/workflow.json"
  local workflow_final="$TEMP_ROOT/workflow-final.json"
  local repo_metadata="$TEMP_ROOT/repository.json"
  local repo_metadata_final="$TEMP_ROOT/repository-final.json"
  local authority_branch="$TEMP_ROOT/authority-branch.json"
  local authority_branch_final="$TEMP_ROOT/authority-branch-final.json"
  local statuses="$TEMP_ROOT/status-pages.json"
  local status="$TEMP_ROOT/status.json"
  local run="$TEMP_ROOT/run.json"
  local suite="$TEMP_ROOT/check-suite.json"
  local jobs="$TEMP_ROOT/jobs-pages.json"
  local head head_ref base base_sha base_tip_sha base_tip_final authority_ref authority_sha workflow_id workflow_run_path run_workflow_path
  local target_url target_prefix target_rest
  local run_id attempt expected_url
  local expected_title check_suite_id app_id run_execution_sha run_execution_branch

  read_pr "$initial"
  assert_expected_binding "$initial"
  head="$(jq -r '.head.sha' "$initial")"
  head_ref="$(jq -r '.head.ref' "$initial")"
  base="$(jq -r '.base.ref' "$initial")"
  base_sha="$(jq -r '.base.sha' "$initial")"
  base_tip_sha="$(read_branch_tip_sha "$base" "$base_branch" "canonical base")" || exit 1

  api_object "repos/$REPO" "$repo_metadata" \
    || fail "repository default-branch metadata is unavailable"
  if ! authority_ref="$(jq -er '
    .default_branch
    | select(type == "string" and . == "main")
  ' "$repo_metadata")"; then
    fail "repository default branch is not canonical main"
  fi
  workflow_run_path="$POLICY_WORKFLOW_PATH@$authority_ref"
  api_object "repos/$REPO/branches/$authority_ref" "$authority_branch" \
    || fail "current default-branch authority is unavailable"
  if ! authority_sha="$(jq -er --arg branch "$authority_ref" '
    select(.name == $branch)
    | .commit.sha
    | select(type == "string" and test("^[0-9a-f]{40}$"))
  ' "$authority_branch")"; then
    fail "current default-branch authority has an invalid shape"
  fi

  api_object "repos/$REPO/actions/workflows/$POLICY_WORKFLOW_API_NAME" "$workflow" \
    || fail "trusted policy workflow is unavailable"
  if ! workflow_id="$(jq -er --arg path "$POLICY_WORKFLOW_PATH" --arg name "$POLICY_WORKFLOW_NAME" '
    select(.path == $path and .name == $name and .state == "active")
    | .id | select(type == "number" and floor == . and . > 0)
  ' "$workflow")"; then
    fail "trusted policy workflow identity/path/state is invalid"
  fi

  api_pages "repos/$REPO/commits/$head/statuses?per_page=100" "$statuses" \
    || fail "PR-head commit statuses are unavailable"
  if ! jq -e '
    all(.[][];
      type == "object" and
      (.id | type == "number" and floor == . and . > 0) and
      (.context | type == "string" and length > 0) and
      (.state | type == "string" and length > 0) and
      ((.target_url == null) or (.target_url | type == "string")) and
      (.created_at | type == "string") and
      (.creator.login | type == "string" and length > 0) and
      (.creator.id | type == "number" and floor == . and . > 0) and
      (.creator.type | type == "string" and length > 0))
  ' "$statuses" >/dev/null 2>&1; then
    fail "PR-head commit statuses response is malformed"
  fi
  if ! jq -e --arg context "$POLICY_CONTEXT" '
    [.[][] | select(.context == $context)]
    | sort_by([.created_at, .id])
    | last
    | select(type == "object")
  ' "$statuses" >"$status"; then
    fail "latest '$POLICY_CONTEXT' status is missing on current PR head"
  fi
  jq -e \
    --arg creator_login "$POLICY_STATUS_CREATOR_LOGIN" \
    --argjson creator_id "$POLICY_STATUS_CREATOR_ID" \
    --arg creator_type "$POLICY_STATUS_CREATOR_TYPE" '
    .state == "success" and
    .creator.login == $creator_login and
    .creator.id == $creator_id and
    .creator.type == $creator_type and
    (.target_url | type == "string")
  ' "$status" >/dev/null \
    || fail "latest '$POLICY_CONTEXT' status from the exact current-head endpoint is not a successful trusted GitHub Actions bot status"
  target_url="$(jq -r '.target_url' "$status")"
  case "$target_url" in
    "https://github.com/$REPO/actions/runs/"*"/attempts/"*) ;;
    *) fail "policy status target_url is not an exact GitHub Actions run attempt URL" ;;
  esac
  target_prefix="https://github.com/$REPO/actions/runs/"
  target_rest="${target_url#"$target_prefix"}"
  [ "$target_rest" != "$target_url" ] \
    || fail "policy status target_url has an invalid run prefix"
  run_id="${target_rest%%/attempts/*}"
  attempt="${target_rest#*/attempts/}"
  [ "$target_rest" = "$run_id/attempts/$attempt" ] \
    || fail "policy status target_url has an invalid run/attempt shape"
  printf '%s\n' "$run_id" | grep -Eq '^[1-9][0-9]*$' \
    || fail "policy status target_url has an invalid run id"
  printf '%s\n' "$attempt" | grep -Eq '^[1-9][0-9]*$' \
    || fail "policy status target_url has an invalid run attempt"
  expected_url="https://github.com/$REPO/actions/runs/$run_id/attempts/$attempt"
  [ "$target_url" = "$expected_url" ] || fail "policy status target_url is not canonical"

  api_object "repos/$REPO/actions/runs/$run_id/attempts/$attempt" "$run" \
    || fail "trusted workflow run attempt is unavailable"
  expected_title="policy-integrity authority=$authority_sha pr=$PR_NUMBER head=$head base=$base@$base_sha"
  # GitHub's event execution SHA and the Actions REST run head fields have
  # distinct documented/observed semantics for pull_request_target. Until the
  # first live bootstrap capture, do not guess whether these fields represent
  # PR-head or workflow authority. Require a valid internal run/suite/job
  # binding; the exact PR head/base and workflow authority are bound separately
  # by the status SHA and immutable base-controlled run-name.
  if ! jq -e \
    --argjson run_id "$run_id" \
    --argjson attempt "$attempt" \
    --argjson workflow_id "$workflow_id" \
    --arg bare_path "$POLICY_WORKFLOW_PATH" \
    --arg authority_path "$workflow_run_path" \
    --arg event "pull_request_target" \
    --arg title "$expected_title" '
    .id == $run_id and
    .run_attempt == $attempt and
    .workflow_id == $workflow_id and
    (.path == $bare_path or .path == $authority_path) and
    .event == $event and
    (.head_branch | type == "string" and length > 0) and
    (.head_sha | type == "string" and test("^[0-9a-f]{40}$")) and
    .display_title == $title and
    .status == "completed" and
    .conclusion == "success" and
    (.check_suite_id | type == "number" and floor == . and . > 0)
  ' "$run" >/dev/null; then
    fail "status target does not match the exact trusted workflow/event/attempt/current head-base binding"
  fi
  check_suite_id="$(jq -r '.check_suite_id' "$run")"
  run_workflow_path="$(jq -r '.path' "$run")"
  run_execution_sha="$(jq -r '.head_sha' "$run")"
  run_execution_branch="$(jq -r '.head_branch' "$run")"

  api_object "repos/$REPO/check-suites/$check_suite_id" "$suite" \
    || fail "trusted workflow check suite is unavailable"
  if ! app_id="$(jq -er \
    --argjson suite_id "$check_suite_id" \
    --arg run_execution_sha "$run_execution_sha" \
    --argjson expected_app_id "$POLICY_ACTIONS_APP_ID" '
    select(.id == $suite_id and .head_sha == $run_execution_sha)
    | select(.app.slug == "github-actions" and .app.id == $expected_app_id)
    | .app.id
    | select(type == "number" and floor == . and . > 0)
  ' "$suite")"; then
    fail "trusted workflow check suite GitHub Actions provenance is invalid"
  fi

  api_job_pages "repos/$REPO/actions/runs/$run_id/attempts/$attempt/jobs?per_page=100" "$jobs" \
    || fail "trusted workflow run-attempt jobs are unavailable"
  if ! jq -e '
    all(.[].jobs[];
      type == "object" and
      (.id | type == "number" and floor == . and . > 0) and
      (.run_id | type == "number" and floor == . and . > 0) and
      (.name | type == "string" and length > 0) and
      (.head_sha | type == "string" and test("^[0-9a-f]{40}$")) and
      (.status | type == "string") and
      ((.conclusion == null) or (.conclusion | type == "string")))
  ' "$jobs" >/dev/null 2>&1; then
    fail "trusted workflow jobs response is malformed"
  fi
  if ! jq -e \
    --argjson run_id "$run_id" \
    --arg job "$POLICY_JOB_NAME" \
    --arg run_execution_sha "$run_execution_sha" '
    [.[].jobs[] | select(.run_id == $run_id and .name == $job and .head_sha == $run_execution_sha)] as $matches
    | ($matches | length) == 1 and
      $matches[0].status == "completed" and
      $matches[0].conclusion == "success"
  ' "$jobs" >/dev/null; then
    fail "exact trusted evaluator job is missing, duplicated, or not successful"
  fi

  # A successful historical run is not enough: comments can be edited/deleted
  # without triggering pull_request_target, and labels can be cycled. Re-run
  # the same trusted metadata evaluator against the live head immediately
  # before the final provenance reads.
  EXPECTED_HEAD_SHA="$head"
  EXPECTED_BASE_REF="$base"
  EXPECTED_BASE_SHA="$base_sha"
  evaluate_policy_change

  # Close both PR and workflow-identity races after every provenance and live
  # policy-evidence query.
  read_pr "$final"
  jq -e \
    --arg head "$head" --arg head_ref "$head_ref" \
    --arg base "$base" --arg base_sha "$base_sha" '
    .head.sha == $head and .head.ref == $head_ref and
    .base.ref == $base and .base.sha == $base_sha
  ' "$final" >/dev/null || fail "PR head/base changed during provenance verification"
  api_object "repos/$REPO/actions/workflows/$POLICY_WORKFLOW_API_NAME" "$workflow_final" \
    || fail "trusted policy workflow disappeared during provenance verification"
  jq -e \
    --argjson id "$workflow_id" --arg path "$POLICY_WORKFLOW_PATH" \
    --arg name "$POLICY_WORKFLOW_NAME" '
    .id == $id and .path == $path and .name == $name and .state == "active"
  ' "$workflow_final" >/dev/null \
    || fail "trusted policy workflow identity changed during provenance verification"
  api_object "repos/$REPO" "$repo_metadata_final" \
    || fail "repository default-branch metadata disappeared during provenance verification"
  jq -e --arg authority_ref "$authority_ref" \
    '.default_branch == $authority_ref' "$repo_metadata_final" >/dev/null \
    || fail "repository default branch changed during provenance verification"
  api_object "repos/$REPO/branches/$authority_ref" "$authority_branch_final" \
    || fail "default-branch authority disappeared during provenance verification"
  jq -e --arg branch "$authority_ref" --arg sha "$authority_sha" '
    .name == $branch and .commit.sha == $sha
  ' "$authority_branch_final" >/dev/null \
    || fail "default-branch authority moved during provenance verification; require a fresh policy run"
  if [ "$base" = "$authority_ref" ]; then
    [ "$base_tip_sha" = "$authority_sha" ] \
      || fail "canonical base branch tip moved during provenance verification: $base ($base_tip_sha -> $authority_sha)"
  else
    base_tip_final="$(read_branch_tip_sha "$base" "$base_branch_final" "final canonical base")" || exit 1
    [ "$base_tip_final" = "$base_tip_sha" ] \
      || fail "canonical base branch tip moved during provenance verification: $base ($base_tip_sha -> $base_tip_final)"
  fi

  if [ -n "$PROVENANCE_OUTPUT" ]; then
    jq -n \
      --arg repo "$REPO" \
      --argjson pr "$PR_NUMBER" \
      --arg head "$head" \
      --arg base "$base" \
      --arg base_sha "$base_sha" \
      --arg authority_ref "$authority_ref" \
      --arg authority_sha "$authority_sha" \
      --arg context "$POLICY_CONTEXT" \
      --arg status_creator_login "$POLICY_STATUS_CREATOR_LOGIN" \
      --argjson status_creator_id "$POLICY_STATUS_CREATOR_ID" \
      --arg status_creator_type "$POLICY_STATUS_CREATOR_TYPE" \
      --argjson workflow_id "$workflow_id" \
      --arg workflow_path "$POLICY_WORKFLOW_PATH" \
      --arg workflow_run_path "$run_workflow_path" \
      --arg event "pull_request_target" \
      --argjson run_id "$run_id" \
      --argjson run_attempt "$attempt" \
      --arg run_execution_branch "$run_execution_branch" \
      --arg run_execution_sha "$run_execution_sha" \
      --argjson app_id "$app_id" '{
        repo: $repo, pr: $pr, head_sha: $head, base_ref: $base,
        base_sha: $base_sha, authority_ref: $authority_ref,
        authority_sha: $authority_sha, context: $context,
        status_creator_login: $status_creator_login,
        status_creator_id: $status_creator_id,
        status_creator_type: $status_creator_type,
        workflow_id: $workflow_id, workflow_path: $workflow_path,
        workflow_run_path: $workflow_run_path,
        event: $event, run_id: $run_id, run_attempt: $run_attempt,
        run_execution_branch: $run_execution_branch,
        run_execution_sha: $run_execution_sha,
        app_id: $app_id
      }' >"$PROVENANCE_OUTPUT"
  fi
  echo "[policy-integrity] PASS provenance: pr=$PR_NUMBER head=$head base=$base@$base_sha workflow_id=$workflow_id run=$run_id attempt=$attempt app_id=$app_id"
}

case "$MODE" in
  evaluate) evaluate_policy_change ;;
  verify-run) verify_run_provenance ;;
  *) fail "internal mode error" ;;
esac
