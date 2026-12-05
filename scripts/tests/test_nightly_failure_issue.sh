#!/usr/bin/env bash
# Unit and static workflow-contract tests for nightly failure issue reporting (#6382).
# Uses a fake `gh` on PATH (zero network calls). Compatible with bash 3.2 and GNU bash.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/nightly_failure_issue.sh"
SECURITY_WF="$REPO_ROOT/.github/workflows/security-nightly.yml"
PERF_WF="$REPO_ROOT/.github/workflows/perf-nightly.yml"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oort-nightly-issue-test.XXXXXX")"
cleanup() {
  case "$TMP_DIR" in
    "${TMPDIR:-/tmp}"/oort-nightly-issue-test.*) rm -rf -- "$TMP_DIR" ;;
  esac
}
trap cleanup EXIT INT TERM

CASES=0
fail() {
  echo "[nightly-failure-issue-test] FAIL: $*" >&2
  exit 1
}
pass() {
  CASES=$((CASES + 1))
  echo "[nightly-failure-issue-test] PASS: $*"
}

[ -x "$SCRIPT" ] || fail "script missing or not executable: $SCRIPT"
[ -f "$SECURITY_WF" ] || fail "workflow missing: $SECURITY_WF"
[ -f "$PERF_WF" ] || fail "workflow missing: $PERF_WF"

# ── Fake `gh` stub placed first on PATH ────────────────────────────────────────
FAKE_BIN="$TMP_DIR/bin"
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/gh" <<'FAKE_GH'
#!/usr/bin/env bash
set -euo pipefail

: "${FAKE_GH_STATE_DIR:?FAKE_GH_STATE_DIR must be set}"
printf '%s\n' "$*" >>"$FAKE_GH_STATE_DIR/calls.log"

cmd="${1:-}"
sub="${2:-}"
shift 2 || true

case "${cmd}:${sub}" in
  issue:list)
    if [ "${FAKE_GH_LIST_FAIL:-0}" = "1" ]; then
      echo "simulated gh issue list failure" >&2
      exit 1
    fi
    mode="search"
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --label)
          mode="label"
          shift 2
          ;;
        --search)
          mode="search"
          shift 2
          ;;
        *)
          shift
          ;;
      esac
    done
    if [ "$mode" = "label" ] && [ -f "$FAKE_GH_STATE_DIR/list-label.json" ]; then
      cat "$FAKE_GH_STATE_DIR/list-label.json"
    elif [ "$mode" = "label" ] && [ "${FAKE_GH_LABEL_LIST_ERR:-0}" = "1" ]; then
      echo "simulated label filter error" >&2
      exit 1
    elif [ -f "$FAKE_GH_STATE_DIR/list-search.json" ]; then
      cat "$FAKE_GH_STATE_DIR/list-search.json"
    else
      printf '[]\n'
    fi
    ;;
  label:list)
    if [ "${FAKE_GH_LABELS_FAIL:-0}" = "1" ]; then
      exit 1
    fi
    if [ -f "$FAKE_GH_STATE_DIR/labels.json" ]; then
      cat "$FAKE_GH_STATE_DIR/labels.json"
    else
      printf '[]\n'
    fi
    ;;
  label:create)
    echo "label create must never be called" >&2
    exit 99
    ;;
  issue:create)
    count=0
    [ -f "$FAKE_GH_STATE_DIR/create.count" ] && count="$(cat "$FAKE_GH_STATE_DIR/create.count")"
    count=$((count + 1))
    printf '%s\n' "$count" >"$FAKE_GH_STATE_DIR/create.count"
    : >"$FAKE_GH_STATE_DIR/create.args"
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --body-file)
          cp "$2" "$FAKE_GH_STATE_DIR/create.body"
          printf '%s\n%s\n' "$1" "$2" >>"$FAKE_GH_STATE_DIR/create.args"
          shift 2
          ;;
        --title)
          printf '%s' "$2" >"$FAKE_GH_STATE_DIR/create.title"
          printf '%s\n%s\n' "$1" "$2" >>"$FAKE_GH_STATE_DIR/create.args"
          shift 2
          ;;
        --label)
          printf '%s\n' "$2" >>"$FAKE_GH_STATE_DIR/create.labels"
          printf '%s\n%s\n' "$1" "$2" >>"$FAKE_GH_STATE_DIR/create.args"
          shift 2
          ;;
        *)
          printf '%s\n' "$1" >>"$FAKE_GH_STATE_DIR/create.args"
          shift
          ;;
      esac
    done
    printf 'https://github.com/example/repo/issues/999\n'
    ;;
  issue:comment)
    issue_num="${1:-}"
    shift || true
    count=0
    [ -f "$FAKE_GH_STATE_DIR/comment.count" ] && count="$(cat "$FAKE_GH_STATE_DIR/comment.count")"
    count=$((count + 1))
    printf '%s\n' "$count" >"$FAKE_GH_STATE_DIR/comment.count"
    printf '%s' "$issue_num" >"$FAKE_GH_STATE_DIR/comment.number"
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --body-file)
          cp "$2" "$FAKE_GH_STATE_DIR/comment.body"
          shift 2
          ;;
        *)
          shift
          ;;
      esac
    done
    ;;
  *)
    echo "unexpected fake gh invocation: ${cmd} ${sub} $*" >&2
    exit 64
    ;;
esac
FAKE_GH
chmod +x "$FAKE_BIN/gh"

read_count() {
  if [ -f "$1" ]; then
    cat "$1"
  else
    printf '0'
  fi
}

run_script_in_case() {
  local case_dir="$1"
  shift
  mkdir -p "$case_dir"
  PATH="$FAKE_BIN:$PATH" \
  FAKE_GH_STATE_DIR="$case_dir" \
  SECRET_CANARY="oort-canary-secret-never-emit" \
    env "$@" bash "$SCRIPT"
}

BASE_REPO="yeomyeonggeori/oort"
BASE_URL="https://github.com/yeomyeonggeori/oort/actions/runs/123456789"
BASE_SHA="0123456789abcdef0123456789abcdef01234567"

# ── Branch 0: success / cancelled / skipped / PR events -> 0 gh calls ─────────
for spec in \
  "all-success|schedule|pg-all=success"$'\n'"guard-red-proofs=success" \
  "all-cancelled|schedule|pg-all=cancelled"$'\n'"guard-red-proofs=cancelled" \
  "all-skipped|schedule|pg-all=skipped"$'\n'"guard-red-proofs=skipped" \
  "mixed-non-failure|schedule|pg-all=success"$'\n'"guard-red-proofs=cancelled" \
  "pr-event-blocked|pull_request|blind-pty-loopback=failure" \
  "prt-event-blocked|pull_request_target|blind-pty-loopback=failure"; do
  name="${spec%%|*}"
  rest="${spec#*|}"
  ev="${rest%%|*}"
  results="${rest#*|}"
  cdir="$TMP_DIR/case-$name"
  run_script_in_case "$cdir" \
    NIGHTLY_REPOSITORY="$BASE_REPO" \
    NIGHTLY_WORKFLOW_NAME="security-nightly" \
    NIGHTLY_RUN_URL="$BASE_URL" \
    NIGHTLY_COMMIT_SHA="$BASE_SHA" \
    NIGHTLY_EVENT_NAME="$ev" \
    NIGHTLY_JOB_RESULTS="$results" >/dev/null
  [ ! -s "$cdir/calls.log" ] || fail "$name: expected 0 gh calls, got: $(cat "$cdir/calls.log")"
  [ "$(read_count "$cdir/create.count")" = "0" ] || fail "$name: issue create was called"
  [ "$(read_count "$cdir/comment.count")" = "0" ] || fail "$name: issue comment was called"
  pass "0 issues on $name"
done

# ── Branch 1a: no open issue + label exists -> 1 create, strictly 4 fields ────
cdir="$TMP_DIR/case-create-labeled"
mkdir -p "$cdir"
printf '[{"name":"area:ci"}]\n' >"$cdir/labels.json"
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="security-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS=$'pg-all=failure\nguard-red-proofs=success' >/dev/null

[ "$(read_count "$cdir/create.count")" = "1" ] || fail "1a: expected 1 create"
[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "1a: expected 0 comments"
[ "$(cat "$cdir/create.title")" = "[nightly] security-nightly 실패" ] || fail "1a: unexpected title"
grep -Fxq "area:ci" "$cdir/create.labels" || fail "1a: missing area:ci label"
if grep -Fq "label create" "$cdir/calls.log"; then
  fail "1a: label create must never be called"
fi
expected_body="$(printf '야간 워크플로 실패 알림\n\n- 워크플로: %s\n- 실행 주소: %s\n- 실패한 잡: %s\n- 커밋: %s\n' \
  "security-nightly" "$BASE_URL" "pg-all" "$BASE_SHA")"
actual_body="$(cat "$cdir/create.body")"
[ "$actual_body" = "$expected_body" ] || fail "1a: body mismatch — expected exact 4-field template"
if grep -Fq "oort-canary-secret-never-emit" "$cdir/create.body"; then
  fail "1a: secret canary leaked into issue body"
fi
if grep -Fq "guard-red-proofs" "$cdir/create.body"; then
  fail "1a: passing job appeared in failed jobs list"
fi
pass "create 1 issue with fixed label and exact 4-field body"

# ── Branch 1b: no open issue + label missing -> create without label, no label create
cdir="$TMP_DIR/case-create-unlabeled"
mkdir -p "$cdir"
printf '[]\n' >"$cdir/labels.json"
FAKE_GH_LABEL_LIST_ERR=1 run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="perf-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="workflow_dispatch" \
  NIGHTLY_JOB_RESULTS="blind-pty-loopback=failure" >/dev/null

[ "$(read_count "$cdir/create.count")" = "1" ] || fail "1b: expected 1 create"
[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "1b: expected 0 comments"
[ ! -f "$cdir/create.labels" ] || fail "1b: --label must be omitted when label is absent"
if grep -Fq "label create" "$cdir/calls.log"; then
  fail "1b: label create must never be called"
fi
pass "create 1 issue without label when fixed label is absent (workflow_dispatch)"

# ── Branch 2a: open labeled issue exists -> 1 comment, 0 create, no prefix collision
cdir="$TMP_DIR/case-comment-labeled"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[
  {"number": 700, "title": "[nightly] security-nightly-extra 실패", "labels": [{"name": "area:ci"}]},
  {"number": 701, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}]}
]
JSON
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="security-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS=$'pg-all=failure\nguard-red-proofs=failure' >/dev/null

[ "$(read_count "$cdir/comment.count")" = "1" ] || fail "2a: expected 1 comment"
[ "$(read_count "$cdir/create.count")" = "0" ] || fail "2a: expected 0 creates"
[ "$(cat "$cdir/comment.number")" = "701" ] || fail "2a: expected issue #701, got $(cat "$cdir/comment.number")"
expected_comment="실행 주소: ${BASE_URL} · 실패한 잡: pg-all, guard-red-proofs"
actual_comment="$(cat "$cdir/comment.body")"
[ "$actual_comment" = "$expected_comment" ] || fail "2a: unexpected comment: $actual_comment"
[ "$(wc -l <"$cdir/comment.body" | tr -d '[:space:]')" = "1" ] || fail "2a: comment must be a single line"
pass "comment 1 line on existing labeled issue (and ignore prefix-colliding workflow)"

# ── Branch 2b: open unlabeled issue found by title prefix fallback ────────────
cdir="$TMP_DIR/case-comment-unlabeled"
mkdir -p "$cdir"
printf '[]\n' >"$cdir/list-label.json"
cat >"$cdir/list-search.json" <<'JSON'
[
  {"number": 702, "title": "[nightly] perf-nightly 실패", "labels": []}
]
JSON
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="perf-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS="blind-pty-loopback=failure" >/dev/null

[ "$(read_count "$cdir/comment.count")" = "1" ] || fail "2b: expected 1 comment"
[ "$(read_count "$cdir/create.count")" = "0" ] || fail "2b: expected 0 creates"
[ "$(cat "$cdir/comment.number")" = "702" ] || fail "2b: expected issue #702"
pass "comment on existing unlabeled issue found via title prefix"

# ── Branch 2c: issue list failure fails closed without creating duplicate ─────
cdir="$TMP_DIR/case-list-fail"
mkdir -p "$cdir"
if FAKE_GH_LIST_FAIL=1 run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="perf-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS="blind-pty-loopback=failure" >/dev/null 2>&1; then
  fail "2c: expected non-zero exit when gh issue list fails"
fi
[ "$(read_count "$cdir/create.count")" = "0" ] || fail "2c: must not create duplicate when list fails"
pass "fail closed when gh issue list fails (0 duplicate create)"

# ── Branch 3: malicious job name (newline + quotes + $()) -> literal, 0 exec ──
pwn_file="$TMP_DIR/pwned-by-job-name"
malicious_job="bad-job"$'\n'"\"double\" 'single' \$(touch $pwn_file)"

# 3a: create path
cdir="$TMP_DIR/case-inject-create"
mkdir -p "$cdir"
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="security-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_FAILED_JOBS="$malicious_job" >/dev/null

[ ! -e "$pwn_file" ] || fail "3a: command inside job name was executed!"
[ "$(read_count "$cdir/create.count")" = "1" ] || fail "3a: expected 1 create"
expected_inj_body="$(printf '야간 워크플로 실패 알림\n\n- 워크플로: %s\n- 실행 주소: %s\n- 실패한 잡: %s\n- 커밋: %s\n' \
  "security-nightly" "$BASE_URL" "$malicious_job" "$BASE_SHA")"
[ "$(cat "$cdir/create.body")" = "$expected_inj_body" ] || fail "3a: literal job name was altered in create body"
pass "newline/quotes/\$() job name stays literal with 0 execution (create)"

# 3b: comment path
cdir="$TMP_DIR/case-inject-comment"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[{"number": 703, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}]}]
JSON
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="security-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_FAILED_JOBS="$malicious_job" >/dev/null

[ ! -e "$pwn_file" ] || fail "3b: command inside job name was executed!"
[ "$(read_count "$cdir/comment.count")" = "1" ] || fail "3b: expected 1 comment"
expected_inj_comment="$(printf '실행 주소: %s · 실패한 잡: %s\n' "$BASE_URL" "$malicious_job")"
[ "$(cat "$cdir/comment.body")" = "$expected_inj_comment" ] || fail "3b: literal job name was altered in comment body"
pass "newline/quotes/\$() job name stays literal with 0 execution (comment)"

# 3c: NIGHTLY_JOB_RESULTS path with quotes + $()
cdir="$TMP_DIR/case-inject-results"
mkdir -p "$cdir"
malicious_job_line="job \"q\" 's' \$(touch $pwn_file)"
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="security-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS="${malicious_job_line}=failure" >/dev/null

[ ! -e "$pwn_file" ] || fail "3c: command inside NIGHTLY_JOB_RESULTS was executed!"
grep -Fq -- "$malicious_job_line" "$cdir/create.body" || fail "3c: literal job name missing from create body"
pass "quotes/\$() inside NIGHTLY_JOB_RESULTS stays literal with 0 execution"

# ── Static workflow contract & mutation proofs for both nightly workflows ─────
job_block() {
  local wf="$1" job="$2"
  awk -v marker="  ${job}:" '
    $0 == marker { active = 1 }
    active && $0 ~ /^  [[:alnum:]_-]+:$/ && $0 != marker { exit }
    active { print }
  ' "$wf"
}

top_block() {
  local wf="$1"
  awk '/^jobs:$/ { exit } { print }' "$wf"
}

non_notify_block() {
  local wf="$1"
  awk '
    /^  notify-failure:$/ { skip = 1; next }
    skip && /^  [[:alnum:]_-]+:$/ { skip = 0 }
    !skip { print }
  ' "$wf"
}

# shellcheck disable=SC2016 # Literal GitHub Actions expressions, not shell expansions.
nightly_notify_workflow_compliant() {
  local wf="$1"
  shift
  # Remaining args: expected existing jobs that must be in `needs:` and free of write permissions.
  local top non_notify notify perms_block job uses_lines

  top="$(top_block "$wf")"
  non_notify="$(non_notify_block "$wf")"
  notify="$(job_block "$wf" notify-failure)"

  [ -n "$top" ] && [ -n "$notify" ] || return 1

  # 1. No pull_request_target or secrets anywhere in the workflow.
  if grep -Fq 'pull_request_target' "$wf"; then
    return 1
  fi
  if grep -Fq 'secrets.' "$wf"; then
    return 1
  fi

  # 2. Every action in the workflow is pinned to a 40-char commit SHA.
  uses_lines="$(grep -E '^[[:space:]]*(- )?uses:' "$wf" || true)"
  if [ -n "$uses_lines" ] && printf '%s\n' "$uses_lines" | grep -Ev '@[0-9a-f]{40}([[:space:]]|$)' >/dev/null; then
    return 1
  fi

  # 3. Top-level and every non-notify job have NO issues: write or other write permissions.
  grep -Fq '  contents: read' <<<"$top" || return 1
  if grep -Eq 'write-all|issues:[[:space:]]*write|pull-requests:[[:space:]]*write|contents:[[:space:]]*write|actions:[[:space:]]*write|packages:[[:space:]]*write' <<<"$non_notify"; then
    return 1
  fi
  for job in "$@"; do
    local jb=""
    jb="$(job_block "$wf" "$job")"
    [ -n "$jb" ] || return 1
    if grep -Eq '^    permissions:' <<<"$jb"; then
      return 1
    fi
  done

  # 4. notify-failure permissions: strictly contents: read + issues: write only.
  perms_block="$(awk '
    /^    permissions:$/ { on = 1; next }
    on && /^    [[:alnum:]_-]+:/ { exit }
    on { print }
  ' <<<"$notify")"
  [ -n "$perms_block" ] || return 1
  grep -Fxq '      contents: read' <<<"$perms_block" || return 1
  grep -Fxq '      issues: write' <<<"$perms_block" || return 1
  # No other permission lines inside notify-failure permissions block.
  if grep -Ev '^[[:space:]]*(#.*)?$|^[[:space:]]*contents: read$|^[[:space:]]*issues: write$' <<<"$perms_block" >/dev/null; then
    return 1
  fi

  # 5. notify-failure trigger condition: failure only, never cancelled/skipped/PR.
  if grep -Eq '^[[:space:]]*if:[[:space:]]*always\(\)' <<<"$notify"; then
    return 1
  fi
  grep -Fq '!cancelled() && failure()' <<<"$notify" || return 1
  grep -Fq "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')" <<<"$notify" || return 1

  # 6. notify-failure depends on every existing job and checks each job's failure result + passes it via env.
  for job in "$@"; do
    grep -Fxq "      - ${job}" <<<"$notify" || return 1
    grep -Fq "needs.${job}.result == 'failure'" <<<"$notify" || return 1
    grep -Fq "${job}=\${{ needs.${job}.result }}" <<<"$notify" || return 1
  done

  # 7. No new external actions in notify-failure (only pinned actions/checkout with persist-credentials: false).
  local notify_uses=""
  notify_uses="$(grep -E '^[[:space:]]*(- )?uses:' <<<"$notify" || true)"
  [ -n "$notify_uses" ] || return 1
  if printf '%s\n' "$notify_uses" | grep -Ev 'actions/checkout@[0-9a-f]{40}([[:space:]]|$)' >/dev/null; then
    return 1
  fi
  grep -Fq 'persist-credentials: false' <<<"$notify" || return 1

  # 8. No ${{ }} interpolation inside run: lines; script invoked directly with env-only inputs.
  if grep -E '^[[:space:]]*run:' <<<"$notify" | grep -Fq '${{'; then
    return 1
  fi
  grep -Fxq '        run: bash scripts/nightly_failure_issue.sh' <<<"$notify" || return 1
  grep -Fq 'GH_TOKEN: ${{ github.token }}' <<<"$notify" || return 1
  grep -Fq 'NIGHTLY_REPOSITORY: ${{ github.repository }}' <<<"$notify" || return 1
  grep -Fq 'NIGHTLY_WORKFLOW_NAME: ${{ github.workflow }}' <<<"$notify" || return 1
  grep -Fq 'NIGHTLY_RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}' <<<"$notify" || return 1
  grep -Fq 'NIGHTLY_COMMIT_SHA: ${{ github.sha }}' <<<"$notify" || return 1
  grep -Fq 'NIGHTLY_EVENT_NAME: ${{ github.event_name }}' <<<"$notify" || return 1

  return 0
}

nightly_notify_workflow_compliant "$SECURITY_WF" pg-all guard-red-proofs \
  || fail "security-nightly.yml notify-failure contract failed"
pass "security-nightly.yml static notify-failure contract"

nightly_notify_workflow_compliant "$PERF_WF" blind-pty-loopback \
  || fail "perf-nightly.yml notify-failure contract failed"
pass "perf-nightly.yml static notify-failure contract"

mutate_wf() {
  local label="$1" wf="$2" expr="$3"
  shift 3
  local out="$TMP_DIR/mut-${label}.yml"
  sed "$expr" "$wf" >"$out"
  if cmp -s "$wf" "$out"; then
    fail "mutation $label did not apply (anchor drifted)"
  fi
  if nightly_notify_workflow_compliant "$out" "$@"; then
    fail "mutation $label was accepted!"
  fi
  pass "mutation rejected: $label"
}

# Mutations against security-nightly.yml
mutate_wf sec-top-issues-write "$SECURITY_WF" \
  $'s/^  contents: read$/  contents: read\\\n  issues: write/' \
  pg-all guard-red-proofs
mutate_wf sec-pgall-perms "$SECURITY_WF" \
  $'s/^    name: PG 시험 전량(야간)$/    name: PG 시험 전량(야간)\\\n    permissions:\\\n      issues: write/' \
  pg-all guard-red-proofs
mutate_wf sec-notify-extra-write "$SECURITY_WF" \
  $'s/^      issues: write$/      issues: write\\\n      pull-requests: write/' \
  pg-all guard-red-proofs
mutate_wf sec-if-always "$SECURITY_WF" \
  's/!cancelled() && failure()/always()/' \
  pg-all guard-red-proofs
mutate_wf sec-drop-event-guard "$SECURITY_WF" \
  "s/(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')/true/" \
  pg-all guard-red-proofs
# shellcheck disable=SC2016 # Literal GitHub Actions expressions in sed patterns.
mutate_wf sec-run-interp "$SECURITY_WF" \
  's#run: bash scripts/nightly_failure_issue.sh#run: bash scripts/nightly_failure_issue.sh ${{ github.workflow }}#' \
  pg-all guard-red-proofs
# shellcheck disable=SC2016 # Literal GitHub Actions expressions in sed patterns.
mutate_wf sec-secrets "$SECURITY_WF" \
  's/GH_TOKEN: \${{ github.token }}/GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}/' \
  pg-all guard-red-proofs

# Mutations against perf-nightly.yml
mutate_wf perf-top-issues-write "$PERF_WF" \
  $'s/^  contents: read$/  contents: read\\\n  issues: write/' \
  blind-pty-loopback
mutate_wf perf-loopback-perms "$PERF_WF" \
  $'s/^    name: blind-pty loopback 지연 측정(릴리스)$/    name: blind-pty loopback 지연 측정(릴리스)\\\n    permissions:\\\n      issues: write/' \
  blind-pty-loopback
mutate_wf perf-pull-request-target "$PERF_WF" \
  's/^  pull_request:$/  pull_request_target:/' \
  blind-pty-loopback
mutate_wf perf-drop-event-guard "$PERF_WF" \
  "s/(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')/true/" \
  blind-pty-loopback
mutate_wf perf-extra-action "$PERF_WF" \
  's#actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1#actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea#' \
  blind-pty-loopback

echo "[nightly-failure-issue-test] ALL PASS ($CASES cases)"
