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
  issue:close)
    count=0
    [ -f "$FAKE_GH_STATE_DIR/close.count" ] && count="$(cat "$FAKE_GH_STATE_DIR/close.count")"
    printf '%s\n' "$((count + 1))" >"$FAKE_GH_STATE_DIR/close.count"
    printf '%s' "${1:-}" >"$FAKE_GH_STATE_DIR/close.number"
    ;;
  api:*)
    # Track-push mode (#6809): gh api --paginate --slurp <endpoint>.
    endpoint=""
    for arg in "$sub" "$@"; do
      case "$arg" in
        --*) ;;
        *) endpoint="$arg" ;;
      esac
    done
    case "$endpoint" in
      repos/*/actions/runs/*/attempts/*/jobs*)
        if [ "${FAKE_GH_JOBS_FAIL:-0}" = "1" ]; then
          echo "simulated jobs api failure" >&2
          exit 1
        fi
        if [ -f "$FAKE_GH_STATE_DIR/jobs.json" ]; then
          cat "$FAKE_GH_STATE_DIR/jobs.json"
        else
          printf '[]\n'
        fi
        ;;
      repos/*/issues/*/comments*)
        if [ "${FAKE_GH_COMMENTS_FAIL:-0}" = "1" ]; then
          echo "simulated comments api failure" >&2
          exit 1
        fi
        if [ -f "$FAKE_GH_STATE_DIR/comments.json" ]; then
          cat "$FAKE_GH_STATE_DIR/comments.json"
        else
          printf '[[]]\n'
        fi
        ;;
      repos/*/actions/jobs/*/logs)
        # Track-pg mode (#7245): one shard job's log.
        job_id="${endpoint#*/actions/jobs/}"; job_id="${job_id%%/*}"
        if [ "${FAKE_GH_LOGS_FAIL:-0}" = "1" ]; then
          echo "simulated logs api failure" >&2
          exit 1
        fi
        [ ! -f "$FAKE_GH_STATE_DIR/log-$job_id.txt" ] || cat "$FAKE_GH_STATE_DIR/log-$job_id.txt"
        ;;
      repos/*/issues/[0-9]*)
        # Track-pg mode (#7245): the open issue itself (its body carries the first fingerprint).
        if [ -f "$FAKE_GH_STATE_DIR/issue.json" ]; then
          cat "$FAKE_GH_STATE_DIR/issue.json"
        else
          printf '{"body":""}\n'
        fi
        ;;
      *)
        echo "unexpected fake gh api endpoint: $endpoint" >&2
        exit 64
        ;;
    esac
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

# ── Branch 2a: open labeled bot issue exists -> 1 comment, 0 create, no prefix collision
cdir="$TMP_DIR/case-comment-labeled"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[
  {"number": 700, "title": "[nightly] security-nightly-extra 실패", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions[bot]"}},
  {"number": 701, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions[bot]"}}
]
JSON
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="security-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS=$'pg-all=failure\nguard-red-proofs=failure' >/dev/null

grep -Fq -- '--json number,title,labels,author' "$cdir/calls.log" || fail "2a: gh issue list must request author field"
[ "$(read_count "$cdir/comment.count")" = "1" ] || fail "2a: expected 1 comment"
[ "$(read_count "$cdir/create.count")" = "0" ] || fail "2a: expected 0 creates"
[ "$(cat "$cdir/comment.number")" = "701" ] || fail "2a: expected issue #701, got $(cat "$cdir/comment.number")"
expected_comment="실행 주소: ${BASE_URL} · 실패한 잡: pg-all, guard-red-proofs"
actual_comment="$(cat "$cdir/comment.body")"
[ "$actual_comment" = "$expected_comment" ] || fail "2a: unexpected comment: $actual_comment"
[ "$(wc -l <"$cdir/comment.body" | tr -d '[:space:]')" = "1" ] || fail "2a: comment must be a single line"
pass "comment 1 line on existing labeled bot issue (and ignore prefix-colliding workflow)"

# ── Branch 2b: outside user's unlabeled issue -> ignored, create 1 ────────────
cdir="$TMP_DIR/case-ignore-foreign-unlabeled"
mkdir -p "$cdir"
printf '[]\n' >"$cdir/list-label.json"
cat >"$cdir/list-search.json" <<'JSON'
[
  {"number": 9001, "title": "[nightly] perf-nightly 실패", "labels": [], "author": {"login": "outside-user"}}
]
JSON
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="perf-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS="blind-pty-loopback=failure" >/dev/null

[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "2b: foreign unlabeled issue must not be commented"
[ "$(read_count "$cdir/create.count")" = "1" ] || fail "2b: expected 1 create when only foreign unlabeled issue exists"
pass "ignore foreign unlabeled issue with matching title and create 1 new issue"

# ── Branch 2b-labeled: outside user's LABELED issue -> ignored, create 1 ──────
cdir="$TMP_DIR/case-ignore-foreign-labeled"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[
  {"number": 9002, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": {"login": "outside-user"}}
]
JSON
cp "$cdir/list-label.json" "$cdir/list-search.json"
printf '[{"name":"area:ci"}]\n' >"$cdir/labels.json"
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="security-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS="pg-all=failure" >/dev/null

[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "2b-labeled: foreign labeled issue must not be commented"
[ "$(read_count "$cdir/create.count")" = "1" ] || fail "2b-labeled: expected 1 create when only foreign labeled issue exists"
pass "ignore foreign labeled issue with matching title and create 1 new issue"

# ── Branch 2b-bot: bot-authored open issue (all 3 login forms) -> comment 1, create 0
for bot_login in "github-actions" "github-actions[bot]" "app/github-actions"; do
  safe_tag="$(printf '%s' "$bot_login" | tr -c 'A-Za-z0-9' '-')"
  cdir="$TMP_DIR/case-comment-bot-${safe_tag}"
  mkdir -p "$cdir"
  printf '[]\n' >"$cdir/list-label.json"
  cat >"$cdir/list-search.json" <<JSON
[
  {"number": 702, "title": "[nightly] perf-nightly 실패", "labels": [], "author": {"login": "${bot_login}"}}
]
JSON
  run_script_in_case "$cdir" \
    NIGHTLY_REPOSITORY="$BASE_REPO" \
    NIGHTLY_WORKFLOW_NAME="perf-nightly" \
    NIGHTLY_RUN_URL="$BASE_URL" \
    NIGHTLY_COMMIT_SHA="$BASE_SHA" \
    NIGHTLY_EVENT_NAME="schedule" \
    NIGHTLY_JOB_RESULTS="blind-pty-loopback=failure" >/dev/null

  [ "$(read_count "$cdir/comment.count")" = "1" ] || fail "2b-bot($bot_login): expected 1 comment"
  [ "$(read_count "$cdir/create.count")" = "0" ] || fail "2b-bot($bot_login): expected 0 creates"
  [ "$(cat "$cdir/comment.number")" = "702" ] || fail "2b-bot($bot_login): expected issue #702"
  pass "comment 1 / create 0 on bot-authored issue (${bot_login})"
done

# ── Branch 2b-malformed: missing or malformed author fields -> ignored, create 1
cdir="$TMP_DIR/case-ignore-malformed-author"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[
  {"number": 9010, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}]},
  {"number": 9011, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": null},
  {"number": 9012, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": "github-actions"},
  {"number": 9013, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": {}},
  {"number": 9014, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": {"login": null}},
  {"number": 9015, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": {"login": 123}},
  {"number": 9016, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions-fake"}}
]
JSON
cp "$cdir/list-label.json" "$cdir/list-search.json"
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="security-nightly" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$BASE_SHA" \
  NIGHTLY_EVENT_NAME="schedule" \
  NIGHTLY_JOB_RESULTS="pg-all=failure" >/dev/null

[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "2b-malformed: malformed author entries must not be commented"
[ "$(read_count "$cdir/create.count")" = "1" ] || fail "2b-malformed: expected 1 create when all candidates lack valid bot author"
pass "ignore entries with missing or malformed author fields and create 1 new issue"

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
[{"number": 703, "title": "[nightly] security-nightly 실패", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions"}}]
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
command -v ruby >/dev/null 2>&1 \
  || fail "ruby is required for workflow YAML structure checks (present on ubuntu-latest and macOS)"

# shellcheck disable=SC2016 # Literal GitHub Actions expressions and Ruby code, not shell expansions.
read -r -d '' NIGHTLY_CONTRACT_RB <<'RUBY' || true
require 'yaml'

wf_path = ARGV.shift
expected_jobs = ARGV.dup
exit 1 if wf_path.nil? || expected_jobs.empty?

text = File.read(wf_path)

# Fail closed on invalid YAML or duplicate mapping keys anywhere in the document.
def check_no_dup_keys(node)
  case node
  when Psych::Nodes::Mapping
    seen = {}
    node.children.each_slice(2) do |k, v|
      key_str = k.respond_to?(:value) ? k.value.to_s : k.to_ruby.to_s
      raise "duplicate YAML key: #{key_str}" if seen[key_str]
      seen[key_str] = true
      check_no_dup_keys(k)
      check_no_dup_keys(v)
    end
  when Psych::Nodes::Document, Psych::Nodes::Sequence, Psych::Nodes::Stream
    node.children&.each { |c| check_no_dup_keys(c) }
  end
end

begin
  stream = YAML.parse_stream(text)
  exit 1 unless stream.is_a?(Psych::Nodes::Stream) && stream.children.length == 1
  ast = stream.children.first
  exit 1 unless ast.is_a?(Psych::Nodes::Document)
  check_no_dup_keys(ast)
  begin
    doc = YAML.safe_load(text, permitted_classes: [], permitted_symbols: [], aliases: true)
  rescue ArgumentError
    doc = YAML.safe_load(text, [], [], true)
  end
rescue StandardError
  exit 1
end

exit 1 unless doc.is_a?(Hash)

# 1. File-wide static bans: no pull_request_target, no secrets., no write-all/pull-requests:write/contents:write.
exit 1 if text.include?('pull_request_target')
exit 1 if text.include?('secrets.')
exit 1 if text =~ /write-all|pull-requests:[ \t]*write|contents:[ \t]*write/i

on_block = doc['on'] || doc[true]
if on_block.is_a?(Hash)
  exit 1 if on_block.keys.map(&:to_s).include?('pull_request_target')
elsif on_block.is_a?(Array)
  exit 1 if on_block.map(&:to_s).include?('pull_request_target')
elsif on_block.to_s == 'pull_request_target'
  exit 1
end

# 2. Every action `uses:` in the workflow (both text lines and parsed steps) is pinned to a 40-char hex SHA.
text.lines.each do |line|
  next if line.lstrip.start_with?('#')
  if line =~ /^[ \t]*(?:-[ \t]+)?uses:/ && line !~ /@[0-9a-f]{40}(?:[ \t\r\n]|$)/
    exit 1
  end
end

# 3. Top-level permissions must be strictly { "contents" => "read" }.
top_perms = doc['permissions']
exit 1 unless top_perms.is_a?(Hash)
top_perms_norm = top_perms.each_with_object({}) { |(k, v), h| h[k.to_s] = v.to_s }
exit 1 unless top_perms_norm == { 'contents' => 'read' }

jobs = doc['jobs']
exit 1 unless jobs.is_a?(Hash)

# 4. Structural permissions audit across ALL jobs (immune to header comments/quotes/whitespace):
#    - No write-all, pull-requests: write, contents: write, or other write perms anywhere.
#    - The set of jobs holding `issues: write` must be strictly ["notify-failure"].
issues_write_jobs = []
jobs.each do |jname_raw, jdef|
  jname = jname_raw.to_s
  exit 1 unless jdef.is_a?(Hash)

  jsteps = jdef['steps']
  if jsteps.is_a?(Array)
    jsteps.each do |st|
      next unless st.is_a?(Hash) && st.key?('uses')
      exit 1 unless st['uses'].to_s =~ /@[0-9a-f]{40}\z/
    end
  end

  next unless jdef.key?('permissions')
  jperms = jdef['permissions']
  if jperms.is_a?(String)
    exit 1 if jperms.downcase.include?('write')
  elsif jperms.is_a?(Hash)
    jperms.each do |pk_raw, pv_raw|
      exit 1 unless pk_raw.is_a?(String) && pv_raw.is_a?(String)
      pk = pk_raw
      pv = pv_raw
      pv_down = pv.strip.downcase
      if pv_down == 'write' || pv_down == 'write-all' || pv_down.include?('write')
        if pk == 'issues' && pv == 'write'
          issues_write_jobs << jname
        else
          exit 1
        end
      end
    end
  else
    exit 1
  end
end

exit 1 unless issues_write_jobs == ['notify-failure']

# Existing expected jobs must exist and carry no job-level permissions override.
expected_jobs.each do |ej|
  exit 1 unless jobs.key?(ej)
  exit 1 if jobs[ej].key?('permissions')
end

# 5. Lock notify-failure job-level keys, permissions, trigger, needs, steps, run/uses counts, and env key set.
notify = jobs['notify-failure']
exit 1 unless notify.is_a?(Hash)

# Job-level key allowlist on notify-failure (blocks env, container, defaults, services, continue-on-error, etc.).
exit 1 unless notify.keys.all? { |k| k.is_a?(String) }
allowed_notify_keys = %w[if name needs permissions runs-on steps timeout-minutes].sort
exit 1 unless notify.keys.sort == allowed_notify_keys

# Exact permissions set: contents: read + issues: write only.
notify_perms = notify['permissions']
exit 1 unless notify_perms.is_a?(Hash)
notify_perms_norm = notify_perms.each_with_object({}) { |(k, v), h| h[k.to_s] = v.to_s }
exit 1 unless notify_perms_norm == { 'contents' => 'read', 'issues' => 'write' }

# No job-level env injection on notify-failure.
exit 1 if notify.key?('env')

# Needs list must match expected_jobs exactly.
raw_needs = notify['needs']
needs_list = case raw_needs
             when String then [raw_needs]
             when Array then raw_needs.map(&:to_s)
             else exit 1
             end
exit 1 unless needs_list == expected_jobs

# Trigger condition: exact expression match — failure only, never always(), restricted to schedule/workflow_dispatch.
notify_if = notify['if']
exit 1 unless notify_if.is_a?(String)
exit 1 if notify_if =~ /\balways\s*\(\s*\)/
exit 1 unless notify_if.include?('!cancelled() && failure()')
exit 1 unless notify_if.include?("(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')")

expected_jobs.each do |ej|
  exit 1 unless notify_if.include?("needs.#{ej}.result == 'failure'")
end

needs_failure_clauses = expected_jobs.map { |ej| "needs.#{ej}.result == 'failure'" }
needs_failure_expr = if needs_failure_clauses.length == 1
                       needs_failure_clauses.first
                     else
                       "(#{needs_failure_clauses.join(' || ')})"
                     end
expected_notify_if = "!cancelled() && failure() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && #{needs_failure_expr}"
exit 1 unless notify_if == expected_notify_if

# Steps must be strictly 2: [pinned checkout, script run].
steps = notify['steps']
exit 1 unless steps.is_a?(Array) && steps.length == 2
exit 1 unless steps.all? { |s| s.is_a?(Hash) }
exit 1 unless steps.count { |s| s.key?('uses') } == 1
exit 1 unless steps.count { |s| s.key?('run') } == 1

# Also count exact `uses:` and `run:` lines inside the AST line span of `notify-failure`.
root_map = ast.children.first
exit 1 unless root_map.is_a?(Psych::Nodes::Mapping)
jobs_node = nil
root_map.children.each_slice(2) do |k, v|
  if k.respond_to?(:value) && k.value.to_s == 'jobs'
    jobs_node = v
    break
  end
end
exit 1 unless jobs_node.is_a?(Psych::Nodes::Mapping)
notify_node = nil
jobs_node.children.each_slice(2) do |k, v|
  if k.respond_to?(:value) && k.value.to_s == 'notify-failure'
    notify_node = v
    break
  end
end
exit 1 unless notify_node

all_lines = text.lines
span_lines = all_lines[notify_node.start_line..notify_node.end_line] || []
non_comment_span = span_lines.reject { |l| l.lstrip.start_with?('#') }
exit 1 unless non_comment_span.count { |l| l =~ /^[ \t]*(?:-[ \t]+)?uses:/ } == 1
exit 1 unless non_comment_span.count { |l| l =~ /^[ \t]*(?:-[ \t]+)?run:/ } == 1

# Step 0: pinned actions/checkout with persist-credentials: false and no extra keys.
s0 = steps[0]
exit 1 unless s0.keys.map(&:to_s).sort == %w[uses with]
exit 1 unless s0['uses'].to_s =~ /\Aactions\/checkout@[0-9a-f]{40}\z/
s0_with = s0['with']
exit 1 unless s0_with.is_a?(Hash)
s0_with_norm = s0_with.each_with_object({}) { |(k, v), h| h[k.to_s] = v }
exit 1 unless s0_with_norm == { 'persist-credentials' => false }

# Step 1: exact script invocation + exact env key set (GH_TOKEN + 6 NIGHTLY_* keys).
s1 = steps[1]
exit 1 unless s1.keys.map(&:to_s).sort == %w[env name run]
exit 1 unless s1['run'].is_a?(String)
exit 1 if s1['run'].include?('${{')
exit 1 unless s1['run'] == 'bash scripts/nightly_failure_issue.sh'

s1_env = s1['env']
exit 1 unless s1_env.is_a?(Hash)
s1_env_norm = s1_env.each_with_object({}) { |(k, v), h| h[k.to_s] = v.to_s }
expected_env_keys = %w[
  GH_TOKEN
  NIGHTLY_COMMIT_SHA
  NIGHTLY_EVENT_NAME
  NIGHTLY_JOB_RESULTS
  NIGHTLY_REPOSITORY
  NIGHTLY_RUN_URL
  NIGHTLY_WORKFLOW_NAME
].sort
exit 1 unless s1_env_norm.keys.sort == expected_env_keys

exit 1 unless s1_env_norm['GH_TOKEN'] == '${{ github.token }}'
exit 1 unless s1_env_norm['NIGHTLY_REPOSITORY'] == '${{ github.repository }}'
exit 1 unless s1_env_norm['NIGHTLY_WORKFLOW_NAME'] == '${{ github.workflow }}'
exit 1 unless s1_env_norm['NIGHTLY_RUN_URL'] == '${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}'
exit 1 unless s1_env_norm['NIGHTLY_COMMIT_SHA'] == '${{ github.sha }}'
exit 1 unless s1_env_norm['NIGHTLY_EVENT_NAME'] == '${{ github.event_name }}'

job_result_lines = s1_env_norm['NIGHTLY_JOB_RESULTS'].lines.map(&:strip).reject(&:empty?)
expected_result_lines = expected_jobs.map { |ej| "#{ej}=${{ needs.#{ej}.result }}" }
exit 1 unless job_result_lines == expected_result_lines

exit 0
RUBY

nightly_notify_workflow_compliant() {
  ruby -e "$NIGHTLY_CONTRACT_RB" -- "$@"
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

mutate_wf_append() {
  local label="$1" wf="$2" snippet="$3"
  shift 3
  local out="$TMP_DIR/mut-${label}.yml"
  cp "$wf" "$out"
  printf '\n%s\n' "$snippet" >>"$out"
  if cmp -s "$wf" "$out"; then
    fail "mutation $label did not apply"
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
mutate_wf sec-notify-extra-read-perm "$SECURITY_WF" \
  $'s/^      issues: write$/      issues: write\\\n      packages: read/' \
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
# Fix-1 Finding #2 mutations: lock notify-failure steps, uses/run counts, env keys, and permissions.
mutate_wf sec-notify-extra-run "$SECURITY_WF" \
  $'s#^        run: bash scripts/nightly_failure_issue.sh$#        run: bash scripts/nightly_failure_issue.sh\\\n      - run: bash scripts/other.sh#' \
  pg-all guard-red-proofs
mutate_wf sec-notify-extra-uses "$SECURITY_WF" \
  $'s#^        run: bash scripts/nightly_failure_issue.sh$#        run: bash scripts/nightly_failure_issue.sh\\\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1#' \
  pg-all guard-red-proofs
mutate_wf sec-notify-extra-env "$SECURITY_WF" \
  $'s/^          NIGHTLY_EVENT_NAME:/          NIGHTLY_EXTRA: injected\\\n          NIGHTLY_EVENT_NAME:/' \
  pg-all guard-red-proofs
mutate_wf sec-notify-job-env "$SECURITY_WF" \
  $'s/^    timeout-minutes: 5$/    timeout-minutes: 5\\\n    env:\\\n      EXTRA_JOB_ENV: injected/' \
  pg-all guard-red-proofs
# Fix-1 Finding #3 mutations: job boundary formatting bypasses & malformed/duplicate YAML.
mutate_wf_append sec-evil-job-comment "$SECURITY_WF" \
$'  evil: # x\n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi' \
  pg-all guard-red-proofs
mutate_wf_append sec-evil-job-quoted "$SECURITY_WF" \
$'  "evil":\n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi' \
  pg-all guard-red-proofs
mutate_wf_append sec-evil-job-trailing-ws "$SECURITY_WF" \
$'  evil:   \n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi' \
  pg-all guard-red-proofs
mutate_wf_append sec-dup-top-perms "$SECURITY_WF" \
$'permissions:\n  issues: write' \
  pg-all guard-red-proofs
mutate_wf_append sec-invalid-yaml "$SECURITY_WF" \
$'  broken: [unclosed' \
  pg-all guard-red-proofs
# #6395 mutations: multi-document YAML, case-variant write perms, exact `if` match, job-level key allowlist.
mutate_wf_append sec-multi-doc "$SECURITY_WF" \
$'---\njobs:\n  evil:\n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi' \
  pg-all guard-red-proofs
mutate_wf_append sec-multi-doc-empty "$SECURITY_WF" \
$'---' \
  pg-all guard-red-proofs
mutate_wf_append sec-evil-job-write-case "$SECURITY_WF" \
$'  evil:\n    runs-on: ubuntu-latest\n    permissions:\n      issues: Write\n    steps:\n      - run: echo hi' \
  pg-all guard-red-proofs
mutate_wf_append sec-evil-job-write-all-case "$SECURITY_WF" \
$'  evil:\n    runs-on: ubuntu-latest\n    permissions: Write-All\n    steps:\n      - run: echo hi' \
  pg-all guard-red-proofs
mutate_wf sec-if-suffix-pr "$SECURITY_WF" \
  "s#(needs\\.pg-all\\.result == 'failure' || needs\\.guard-red-proofs\\.result == 'failure')#& || github.event_name == 'pull_request'#" \
  pg-all guard-red-proofs
mutate_wf sec-notify-container "$SECURITY_WF" \
  $'s/^    timeout-minutes: 5$/    timeout-minutes: 5\\\n    container: alpine:3.20/' \
  pg-all guard-red-proofs
mutate_wf sec-notify-defaults "$SECURITY_WF" \
  $'s/^    timeout-minutes: 5$/    timeout-minutes: 5\\\n    defaults:\\\n      run:\\\n        shell: sh/' \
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
mutate_wf_append perf-evil-job-comment "$PERF_WF" \
$'  evil: # x\n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi' \
  blind-pty-loopback
# #6395 mutations against perf-nightly.yml
mutate_wf_append perf-multi-doc "$PERF_WF" \
$'---\njobs:\n  evil:\n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi' \
  blind-pty-loopback
mutate_wf_append perf-evil-job-write-case "$PERF_WF" \
$'  evil:\n    runs-on: ubuntu-latest\n    permissions:\n      issues: Write\n    steps:\n      - run: echo hi' \
  blind-pty-loopback
mutate_wf perf-if-suffix-pr "$PERF_WF" \
  "s#needs\\.blind-pty-loopback\\.result == 'failure'#& || github.event_name == 'pull_request'#" \
  blind-pty-loopback
mutate_wf perf-notify-container "$PERF_WF" \
  $'s/^    timeout-minutes: 5$/    timeout-minutes: 5\\\n    container: alpine:3.20/' \
  blind-pty-loopback

# ══ Track-push mode (#6809, track-push-ci.yml) ═════════════════════════════════
TRACK_SHA="89abcdef0123456789abcdef0123456789abcdef"
TRACK_ENGINE_TITLE="[track-ci] track/engine 빨강"
run_track() { # <case_dir> <branch> <result> [extra env, later wins]
  local cdir="$1" br="$2" res="$3"
  shift 3
  run_script_in_case "$cdir" \
    NIGHTLY_MODE=track-push \
    NIGHTLY_REPOSITORY="$BASE_REPO" \
    NIGHTLY_WORKFLOW_NAME="track-push-ci" \
    NIGHTLY_RUN_URL="$BASE_URL" \
    NIGHTLY_RUN_ID=123456789 \
    NIGHTLY_RUN_ATTEMPT=2 \
    NIGHTLY_COMMIT_SHA="$TRACK_SHA" \
    NIGHTLY_EVENT_NAME=push \
    NIGHTLY_BRANCH="$br" \
    NIGHTLY_RUN_RESULT="$res" \
    "$@"
}
assert_no_gh() { # <case_dir> <label>
  [ ! -s "$1/calls.log" ] || fail "$2: expected 0 gh calls, got: $(cat "$1/calls.log")"
}

# ── T0: push without the explicit mode keeps the old skip; mode with another event / non-final result skips
cdir="$TMP_DIR/case-track-push-without-mode"
run_script_in_case "$cdir" \
  NIGHTLY_REPOSITORY="$BASE_REPO" \
  NIGHTLY_WORKFLOW_NAME="track-push-ci" \
  NIGHTLY_RUN_URL="$BASE_URL" \
  NIGHTLY_COMMIT_SHA="$TRACK_SHA" \
  NIGHTLY_EVENT_NAME=push \
  NIGHTLY_JOB_RESULTS="lanes=failure" >/dev/null
assert_no_gh "$cdir" "push without NIGHTLY_MODE"
pass "push event without NIGHTLY_MODE keeps the nightly skip (0 gh calls)"

for spec in "schedule|failure" "workflow_dispatch|failure" "pull_request|failure" "pull_request_target|failure" \
  "push|cancelled" "push|skipped" "push|"; do
  ev="${spec%%|*}"
  res="${spec#*|}"
  cdir="$TMP_DIR/case-track-skip-${ev}-${res:-empty}"
  run_track "$cdir" track/engine "$res" NIGHTLY_EVENT_NAME="$ev" >/dev/null
  assert_no_gh "$cdir" "track skip $ev/$res"
  pass "track-push mode: 0 gh calls on event=$ev result=${res:-empty}"
done

# ── T0b: malformed inputs fail closed before any gh call
for spec in \
  "bad-mode|NIGHTLY_MODE=track_push" \
  "branch-main|NIGHTLY_BRANCH=main" \
  "branch-suffix|NIGHTLY_BRANCH=track/engine-x" \
  "branch-empty|NIGHTLY_BRANCH=" \
  "branch-newline|NIGHTLY_BRANCH=track/engine"$'\n'"x" \
  "sha-short|NIGHTLY_COMMIT_SHA=89abcdef" \
  "sha-upper|NIGHTLY_COMMIT_SHA=89ABCDEF0123456789abcdef0123456789abcdef" \
  "run-id-text|NIGHTLY_RUN_ID=abc" \
  "run-id-newline|NIGHTLY_RUN_ID=1"$'\n'"2" \
  "attempt-zero|NIGHTLY_RUN_ATTEMPT=0"; do
  name="${spec%%|*}"
  assignment="${spec#*|}"
  cdir="$TMP_DIR/case-track-reject-$name"
  if run_track "$cdir" track/engine failure "$assignment" >/dev/null 2>&1; then
    fail "track reject $name: expected non-zero exit"
  fi
  assert_no_gh "$cdir" "track reject $name"
  pass "track-push mode rejects $name before any gh call"
done

TRACK_JOBS_JSON='[{"total_count":4,"jobs":[
  {"name":"트랙 커밋 PR CI / cargo test + 카고 라이선스 게이트","conclusion":"failure"},
  {"name":"트랙 커밋 PR CI / PR CI gate","conclusion":"failure"},
  {"name":"트랙 커밋 PR CI / TS web — 타입체크 + lint + 디자인 사전 검사 + 단위 시험","conclusion":"success"},
  {"name":"트랙 빨강 이슈 알림","conclusion":null}]}]'
TRACK_FAILED="트랙 커밋 PR CI / PR CI gate, 트랙 커밋 PR CI / cargo test + 카고 라이선스 게이트"

# ── T1: red, no open issue -> 1 create, exact 3-field body, failed jobs of this attempt only
cdir="$TMP_DIR/case-track-create"
mkdir -p "$cdir"
printf '[{"name":"area:ci"}]\n' >"$cdir/labels.json"
printf '%s\n' "$TRACK_JOBS_JSON" >"$cdir/jobs.json"
run_track "$cdir" track/engine failure >/dev/null
[ "$(read_count "$cdir/create.count")" = "1" ] || fail "T1: expected 1 create"
[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "T1: expected 0 comments"
[ "$(cat "$cdir/create.title")" = "$TRACK_ENGINE_TITLE" ] || fail "T1: unexpected title: $(cat "$cdir/create.title")"
grep -Fxq "area:ci" "$cdir/create.labels" || fail "T1: missing area:ci label"
grep -Fq "repos/$BASE_REPO/actions/runs/123456789/attempts/2/jobs" "$cdir/calls.log" \
  || fail "T1: failed jobs must be read from this run attempt"
if grep -Fq "/comments" "$cdir/calls.log"; then
  fail "T1: a red run must not read issue comments"
fi
expected_body="$(printf '트랙 push 확인 빨강\n\n- 커밋: %s\n- 깨진 줄: %s\n- 실행: %s\n' "$TRACK_SHA" "$TRACK_FAILED" "$BASE_URL")"
[ "$(cat "$cdir/create.body")" = "$expected_body" ] || fail "T1: body mismatch: $(cat "$cdir/create.body")"
if grep -Fq "oort-canary-secret-never-emit" "$cdir/create.body"; then
  fail "T1: secret canary leaked into issue body"
fi
pass "track red: create 1 issue per track with exact commit/failed-lane/run body"

# ── T2: red, open bot issue for this track -> 1 comment on it (other track and foreign issues ignored)
cdir="$TMP_DIR/case-track-comment"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[
  {"number": 800, "title": "[track-ci] track/engine 빨강", "labels": [{"name": "area:ci"}], "author": {"login": "outside-user"}},
  {"number": 801, "title": "[track-ci] track/uxui 빨강", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions[bot]"}},
  {"number": 802, "title": "[track-ci] track/engine 빨강", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions[bot]"}}
]
JSON
printf '%s\n' "$TRACK_JOBS_JSON" >"$cdir/jobs.json"
run_track "$cdir" track/engine failure >/dev/null
[ "$(read_count "$cdir/create.count")" = "0" ] || fail "T2: expected 0 creates"
[ "$(read_count "$cdir/comment.count")" = "1" ] || fail "T2: expected 1 comment"
[ "$(cat "$cdir/comment.number")" = "802" ] || fail "T2: expected #802, got $(cat "$cdir/comment.number")"
expected_comment="빨강 · 커밋: ${TRACK_SHA} · 깨진 줄: ${TRACK_FAILED} · 실행: ${BASE_URL}"
[ "$(cat "$cdir/comment.body")" = "$expected_comment" ] || fail "T2: unexpected comment: $(cat "$cdir/comment.body")"
[ "$(wc -l <"$cdir/comment.body" | tr -d '[:space:]')" = "1" ] || fail "T2: comment must be a single line"
pass "track red: comment 1 line on the open bot issue of the same track only"

# ── T3: red, jobs API fails -> still alarms with the fixed fallback text
cdir="$TMP_DIR/case-track-jobs-fail"
mkdir -p "$cdir"
FAKE_GH_JOBS_FAIL=1 run_track "$cdir" track/uxui failure >/dev/null
[ "$(read_count "$cdir/create.count")" = "1" ] || fail "T3: expected 1 create even when jobs api fails"
[ "$(cat "$cdir/create.title")" = "[track-ci] track/uxui 빨강" ] || fail "T3: unexpected title"
grep -Fq -- "- 깨진 줄: (잡 이름을 읽지 못했어요 — 실행 링크에서 확인해 주세요)" "$cdir/create.body" \
  || fail "T3: fallback text missing: $(cat "$cdir/create.body")"
pass "track red: jobs api failure still opens the issue with fallback text"

# ── T4: red on uxui while only an engine issue is open -> new uxui issue, engine untouched
cdir="$TMP_DIR/case-track-other-track"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[{"number": 810, "title": "[track-ci] track/engine 빨강", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions[bot]"}}]
JSON
cp "$cdir/list-label.json" "$cdir/list-search.json"
run_track "$cdir" track/uxui failure >/dev/null
[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "T4: engine issue must not take uxui alarms"
[ "$(read_count "$cdir/create.count")" = "1" ] || fail "T4: expected 1 create for uxui"
pass "track red: one issue per track (no cross-track comment)"

# ── T5: green, no open issue -> no write, no comment read
cdir="$TMP_DIR/case-track-green-none"
run_track "$cdir" track/engine success >/dev/null
[ "$(read_count "$cdir/create.count")" = "0" ] || fail "T5: green must not create"
[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "T5: green without issue must not comment"
if grep -q "^api " "$cdir/calls.log"; then
  fail "T5: green without issue must not call gh api"
fi
pass "track green without an open issue: 0 writes"

# ── T6..T10: green with an open issue -> 「복구됨」 exactly once
track_green_case() { # <name> <comments json> <expected comment count>
  local name="$1" comments="$2" want="$3"
  local cdir="$TMP_DIR/case-track-green-$name"
  mkdir -p "$cdir"
  cat >"$cdir/list-label.json" <<'JSON'
[{"number": 820, "title": "[track-ci] track/engine 빨강", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions[bot]"}}]
JSON
  printf '%s\n' "$comments" >"$cdir/comments.json"
  run_track "$cdir" track/engine success >/dev/null
  [ "$(read_count "$cdir/create.count")" = "0" ] || fail "green $name: must not create"
  [ "$(read_count "$cdir/comment.count")" = "$want" ] || fail "green $name: expected $want comment(s), got $(read_count "$cdir/comment.count")"
  grep -Fq "repos/$BASE_REPO/issues/820/comments" "$cdir/calls.log" || fail "green $name: must read comments of #820"
  if [ "$want" = "1" ]; then
    [ "$(cat "$cdir/comment.number")" = "820" ] || fail "green $name: wrong issue"
    [ "$(cat "$cdir/comment.body")" = "복구됨 · 커밋: ${TRACK_SHA} · 실행: ${BASE_URL}" ] \
      || fail "green $name: unexpected recovery comment: $(cat "$cdir/comment.body")"
  fi
  pass "track green ($name): $want recovery comment(s)"
}
track_green_case no-comments '[[]]' 1
track_green_case last-bot-red '[[{"user":{"login":"github-actions[bot]"},"body":"복구됨 · 커밋: a · 실행: b"}],[{"user":{"login":"github-actions[bot]"},"body":"빨강 · 커밋: c"}]]' 1
track_green_case already-recovered '[[{"user":{"login":"github-actions[bot]"},"body":"빨강 · 커밋: c"},{"user":{"login":"github-actions[bot]"},"body":"복구됨 · 커밋: d · 실행: e"},{"user":{"login":"someone"},"body":"봤어요"}]]' 0
track_green_case foreign-fake-recovery '[[{"user":{"login":"github-actions[bot]"},"body":"빨강 · 커밋: c"},{"user":{"login":"outside-user"},"body":"복구됨 (가짜)"}]]' 1

cdir="$TMP_DIR/case-track-green-comments-fail"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[{"number": 830, "title": "[track-ci] track/engine 빨강", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions[bot]"}}]
JSON
if FAKE_GH_COMMENTS_FAIL=1 run_track "$cdir" track/engine success >/dev/null 2>&1; then
  fail "green comments-fail: expected non-zero exit"
fi
[ "$(read_count "$cdir/comment.count")" = "0" ] || fail "green comments-fail: must not comment blindly"
pass "track green: unreadable comment list fails closed (0 comments)"

# ── T11: hostile job name -> literal single-line comment, nothing executed
pwn_track="$TMP_DIR/pwned-by-track-job-name"
cdir="$TMP_DIR/case-track-inject"
mkdir -p "$cdir"
cat >"$cdir/list-label.json" <<'JSON'
[{"number": 840, "title": "[track-ci] track/engine 빨강", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions"}}]
JSON
jq -n --arg n "bad"$'\n'"\"q\" \$(touch $pwn_track)" '[{"jobs":[{"name":$n,"conclusion":"failure"}]}]' >"$cdir/jobs.json"
run_track "$cdir" track/engine failure >/dev/null
[ ! -e "$pwn_track" ] || fail "T11: command inside job name was executed!"
[ "$(wc -l <"$cdir/comment.body" | tr -d '[:space:]')" = "1" ] || fail "T11: comment must stay a single line"
grep -Fq "\$(touch $pwn_track)" "$cdir/comment.body" || fail "T11: job name must be kept literally"
pass "track red: hostile job name stays literal and single-line"

# ══ Track PG nightly mode (#7245, track-pg-nightly.yml) ══════════════════════════
# The shard jobs hand nothing over by file: the script reads this run's jobs (name → track · shard, conclusion)
# and the failed jobs' logs (lines ending in TRACK_PG_FAILED=<name>). The fake gh serves both.
PG_WF="$REPO_ROOT/.github/workflows/track-pg-nightly.yml"
PG_SHA="fedcba9876543210fedcba9876543210fedcba98"
PG_UX_SHA="0011223344556677889900112233445566778899"
pg_job() { # <dir> <job name> <conclusion> <job id> [failed names…] — one job record + its log
  local d="$1" name="$2" c="$3" id="$4" n
  shift 4
  mkdir -p "$d"
  jq -n --arg n "$name" --arg c "$c" --argjson id "$id" '{name: $n, conclusion: $c, id: $id}' >"$d/job-$id.json"
  : >"$d/../log-$id.txt"
  printf '2026-12-13T20:47:00.0000000Z ##[group]Run printf %s\n' "'%s_FAILED=%s\n' \"\$mark\" \"\$name\"" >>"$d/../log-$id.txt"
  for n in "$@"; do printf '2026-12-13T21:00:00.0000000Z TRACK_PG_FAILED=%s\n' "$n" >>"$d/../log-$id.txt"; done
}
pg_res() { # <dir> <track> <shard> <conclusion> [failed names…]
  local d="$1" t="$2" s="$3" c="$4" base=100
  shift 4
  [ "$t" = track/uxui ] && base=200
  pg_job "$d" "트랙 PG 시험 전량 ($t · 조각 $s/4)" "$c" "$((base + s))" "$@"
}
pg_green() { local s; for s in 1 2 3 4; do pg_res "$1" "$2" "$s" success; done; }
run_pg() { # <case_dir> <run result> <tracks> [extra env]
  local cdir="$1" res="$2" tracks="$3"
  shift 3
  mkdir -p "$cdir/res"
  { cat "$cdir"/res/job-*.json 2>/dev/null || true; printf '{"name":"트랙 끝 커밋 고정","conclusion":"success","id":1}\n'; } \
    | jq -s '[{total_count: length, jobs: .}]' >"$cdir/jobs.json"
  run_script_in_case "$cdir" NIGHTLY_MODE=track-pg NIGHTLY_REPOSITORY="$BASE_REPO" NIGHTLY_WORKFLOW_NAME=track-pg-nightly \
    NIGHTLY_RUN_URL="$BASE_URL" NIGHTLY_COMMIT_SHA="$BASE_SHA" NIGHTLY_EVENT_NAME=schedule NIGHTLY_RUN_ID=987654321 NIGHTLY_RUN_ATTEMPT=1 \
    NIGHTLY_SHARD_TOTAL=4 NIGHTLY_RUN_RESULT="$res" NIGHTLY_TRACKS="$tracks" \
    NIGHTLY_ENGINE_SHA="$PG_SHA" NIGHTLY_UXUI_SHA="$PG_UX_SHA" "$@"
}
pg_open_issue() { # <case_dir> <track> <number>
  printf '[{"number": %s, "title": "[track-pg] %s 빨강", "labels": [{"name": "area:ci"}], "author": {"login": "github-actions[bot]"}}]\n' \
    "$3" "$2" >"$1/list-label.json"
}
assert_no_issue_write() { # <case_dir> <label>
  if grep -q '^issue \(create\|comment\|close\)' "$1/calls.log" 2>/dev/null; then fail "$2: wrote to an issue: $(cat "$1/calls.log")"; fi
}
PG_N0="momo-server/approval_pg::a_red_test"
PG_N1="momo-db/tenant_catalog_pg::b_red_test"

# P0: other events skip with 0 gh calls; cancelled / skipped runs too; malformed inputs or jobs fail closed without writing.
for ev in push pull_request pull_request_target; do
  cdir="$TMP_DIR/case-pg-skip-$ev"; pg_res "$cdir/res" track/engine 1 failure x::y
  run_pg "$cdir" failure track/engine NIGHTLY_EVENT_NAME="$ev" >/dev/null
  assert_no_gh "$cdir" "track-pg skip $ev"
done
for res in cancelled skipped ""; do
  cdir="$TMP_DIR/case-pg-skip-res-${res:-empty}"; pg_res "$cdir/res" track/engine 1 failure x::y
  run_pg "$cdir" "$res" track/engine >/dev/null
  assert_no_gh "$cdir" "track-pg skip result ${res:-empty}"
done
pass "track-pg mode: 0 gh calls on push / pull_request events and on cancelled / skipped runs"
for spec in "shard-5|shard5" "shard-0|shard0" "other-total|total3" "dup-shard|dup" "jobs-api-fail|apifail" \
  "total-0|total" "tracks-main|tracks" "pinned-sha-bad|pin" "run-id-text|runid"; do
  name="${spec%%|*}"; kind="${spec#*|}"; cdir="$TMP_DIR/case-pg-reject-$name"; extra="NIGHTLY_SHARD_TOTAL=4"
  pg_green "$cdir/res" track/engine
  case "$kind" in
    shard5) pg_job "$cdir/res" "트랙 PG 시험 전량 (track/engine · 조각 5/4)" success 150 ;;
    shard0) pg_job "$cdir/res" "트랙 PG 시험 전량 (track/engine · 조각 0/4)" success 150 ;;
    total3) pg_job "$cdir/res" "트랙 PG 시험 전량 (track/engine · 조각 4/5)" success 104 ;;
    dup) pg_job "$cdir/res" "트랙 PG 시험 전량 (track/engine · 조각 2/4)" success 150 ;;
    apifail) extra="FAKE_GH_JOBS_FAIL=1" ;;
    total) extra="NIGHTLY_SHARD_TOTAL=0" ;;
    tracks) extra="NIGHTLY_TRACKS=main" ;;
    pin) extra="NIGHTLY_ENGINE_SHA=fedcba98" ;;
    runid) extra="NIGHTLY_RUN_ID=abc" ;;
  esac
  if run_pg "$cdir" failure track/engine "$extra" >/dev/null 2>&1; then fail "track-pg reject $name: expected non-zero exit"; fi
  assert_no_issue_write "$cdir" "track-pg reject $name"
done
pass "track-pg mode fails closed (no issue write) on bad / duplicate / mis-split shard jobs, unreadable jobs, bad total · tracks · pinned commit · run id"

# P1: new red -> 1 issue with track · commit · failed test names · fingerprint; the other track is untouched.
cdir="$TMP_DIR/case-pg-create"; mkdir -p "$cdir"; printf '[{"name":"area:ci"}]\n' >"$cdir/labels.json"
pg_res "$cdir/res" track/engine 1 success; pg_res "$cdir/res" track/engine 2 failure "$PG_N0" "$PG_N1"
pg_res "$cdir/res" track/engine 3 success; pg_res "$cdir/res" track/engine 4 success
run_pg "$cdir" failure track/engine >/dev/null
[ "$(read_count "$cdir/create.count")" = 1 ] || fail "P1: expected 1 create"
[ "$(cat "$cdir/create.title")" = "[track-pg] track/engine 빨강" ] || fail "P1: unexpected title: $(cat "$cdir/create.title")"
grep -Fxq -- "- 커밋: $PG_SHA" "$cdir/create.body" || fail "P1: commit missing: $(cat "$cdir/create.body")"
grep -Fxq -- "- 실패한 시험(2): \`$PG_N1\`, \`$PG_N0\`" "$cdir/create.body" \
  || fail "P1: failed test names missing: $(cat "$cdir/create.body")"
grep -Eq -- '^- 지문: [0-9]+-[0-9]+$' "$cdir/create.body" || fail "P1: fingerprint line missing"
if grep -Fq "uxui" "$cdir/calls.log"; then fail "P1: uxui had no results but was touched"; fi
pass "track-pg red: 1 issue per track with commit, failed test names and fingerprint"
PG_BODY="$(cat "$cdir/create.body")"

# P2: same red again (fingerprint in the issue body, no bot comment) -> 0 writes.
cdir="$TMP_DIR/case-pg-same"; mkdir -p "$cdir"; pg_open_issue "$cdir" track/engine 850
jq -n --arg b "$PG_BODY" '{body: $b}' >"$cdir/issue.json"
pg_green "$cdir/res" track/engine; pg_res "$cdir/res" track/engine 3 failure "$PG_N1" "$PG_N0"
run_pg "$cdir" failure track/engine >/dev/null
[ "$(read_count "$cdir/comment.count")$(read_count "$cdir/create.count")" = 00 ] || fail "P2: same red must not be written again"
pass "track-pg red: the same failing set is not announced twice"

# P3: changed red -> 1 single-line comment with the new fingerprint; then that comment is the newest note.
cdir="$TMP_DIR/case-pg-changed"; mkdir -p "$cdir"; pg_open_issue "$cdir" track/engine 851
jq -n --arg b "$PG_BODY" '{body: $b}' >"$cdir/issue.json"
pg_green "$cdir/res" track/engine; pg_res "$cdir/res" track/engine 2 failure "$PG_N0"
run_pg "$cdir" failure track/engine >/dev/null
{ [ "$(read_count "$cdir/comment.count")" = 1 ] && [ "$(cat "$cdir/comment.number")" = 851 ]; } || fail "P3: expected 1 comment on #851"
[ "$(wc -l <"$cdir/comment.body" | tr -d ' ')" = 1 ] || fail "P3: comment must be one line"
grep -Fq "실패한 시험(1): \`$PG_N0\`" "$cdir/comment.body" || fail "P3: new failing set missing: $(cat "$cdir/comment.body")"
jq -n --arg b "$(cat "$cdir/comment.body")" '[[{"user":{"login":"github-actions[bot]"},"body":$b},{"user":{"login":"someone"},"body":"지문: 1-1"}]]' \
  >"$TMP_DIR/pg-comments.json"
cdir="$TMP_DIR/case-pg-same-comment"; mkdir -p "$cdir"; pg_open_issue "$cdir" track/engine 852
jq -n --arg b "$PG_BODY" '{body: $b}' >"$cdir/issue.json"; cp "$TMP_DIR/pg-comments.json" "$cdir/comments.json"
pg_green "$cdir/res" track/engine; pg_res "$cdir/res" track/engine 4 failure "$PG_N0"
run_pg "$cdir" failure track/engine >/dev/null
[ "$(read_count "$cdir/comment.count")" = 0 ] || fail "P3b: the newest bot comment already carries this red"
pass "track-pg red: a changed failing set comments once; the newest bot note decides (human notes ignored)"

# P4: all four shards green -> 「복구됨」 once + close; P5: a missing shard and no red -> nothing.
cdir="$TMP_DIR/case-pg-green"; mkdir -p "$cdir"; pg_open_issue "$cdir" track/engine 860; pg_green "$cdir/res" track/engine
run_pg "$cdir" success track/engine >/dev/null
[ "$(cat "$cdir/comment.body")" = "복구됨 · 커밋: ${PG_SHA} · 실행: ${BASE_URL}" ] || fail "P4: recovery comment: $(cat "$cdir/comment.body" 2>/dev/null)"
{ [ "$(read_count "$cdir/close.count")" = 1 ] && [ "$(cat "$cdir/close.number")" = 860 ]; } || fail "P4: expected #860 closed once"
cdir="$TMP_DIR/case-pg-partial"; mkdir -p "$cdir"; pg_open_issue "$cdir" track/engine 861; pg_green "$cdir/res" track/engine
rm "$cdir/res/job-103.json"
run_pg "$cdir" success track/engine >/dev/null
[ "$(read_count "$cdir/comment.count")$(read_count "$cdir/close.count")" = 00 ] || fail "P5: partial green must not close"
pass "track-pg green: every shard green closes with 「복구됨」; a missing shard closes nothing"

# P5b: the shard jobs failed and two shards have no job at all (never started) -> red, listed, still deduped; a cancelled shard job is red.
cdir="$TMP_DIR/case-pg-missing"; mkdir -p "$cdir"
pg_res "$cdir/res" track/engine 1 success; pg_res "$cdir/res" track/engine 2 success
run_pg "$cdir" failure track/engine >/dev/null
[ "$(read_count "$cdir/create.count")" = 1 ] || fail "P5b: a failed run with missing shards must alarm"
grep -Fq -- "결과가 없는 조각: 3, 4" "$cdir/create.body" || fail "P5b: missing shards not listed: $(cat "$cdir/create.body")"
if grep -Fxq -- "- 지문: none" "$cdir/create.body"; then fail "P5b: missing shards must be part of the fingerprint"; fi
grep -Fxq -- "- 커밋: $PG_SHA" "$cdir/create.body" || fail "P5b: the pinned commit must be named"
cdir2="$TMP_DIR/case-pg-missing-again"; mkdir -p "$cdir2"; pg_open_issue "$cdir2" track/engine 862
jq -n --arg b "$(cat "$cdir/create.body")" '{body: $b}' >"$cdir2/issue.json"
pg_res "$cdir2/res" track/engine 1 success; pg_res "$cdir2/res" track/engine 2 success
run_pg "$cdir2" failure track/engine >/dev/null
[ "$(read_count "$cdir2/comment.count")" = 0 ] || fail "P5b: the same missing shards must not be announced twice"
cdir="$TMP_DIR/case-pg-all-missing"; mkdir -p "$cdir/res"
run_pg "$cdir" failure "track/engine track/uxui" >/dev/null
[ "$(read_count "$cdir/create.count")" = 2 ] || fail "P5b: every shard of both tracks died -> one issue per track"
cdir="$TMP_DIR/case-pg-cancelled-job"; mkdir -p "$cdir"
pg_green "$cdir/res" track/engine; pg_res "$cdir/res" track/engine 4 cancelled
run_pg "$cdir" failure track/engine >/dev/null
[ "$(read_count "$cdir/create.count")" = 1 ] || fail "P5b: a cancelled shard job (timeout) in a failed run must alarm"
cdir="$TMP_DIR/case-pg-logs-fail"; mkdir -p "$cdir"; pg_green "$cdir/res" track/engine; pg_res "$cdir/res" track/engine 2 failure "$PG_N0"
FAKE_GH_LOGS_FAIL=1 run_pg "$cdir" failure track/engine >/dev/null
grep -Fq "시험 이름을 읽지 못했어요" "$cdir/create.body" || fail "P5b: an unreadable job log must still alarm with the fallback"
pass "track-pg red: missing or cancelled shard jobs in a failed run alarm once; an unreadable log still alarms"

# P6: engine red + uxui green with its own open issue -> engine issue created, uxui closed, no cross-talk.
cdir="$TMP_DIR/case-pg-both"; mkdir -p "$cdir"; pg_open_issue "$cdir" track/uxui 870; cp "$cdir/list-label.json" "$cdir/list-search.json"
pg_green "$cdir/res" track/engine; pg_res "$cdir/res" track/engine 1 failure; pg_green "$cdir/res" track/uxui
run_pg "$cdir" failure "track/engine track/uxui" >/dev/null
{ [ "$(read_count "$cdir/create.count")" = 1 ] && [ "$(cat "$cdir/create.title")" = "[track-pg] track/engine 빨강" ]; } || fail "P6: engine issue"
{ grep -Fq "시험 이름을 읽지 못했어요" "$cdir/create.body" && grep -Fxq -- "- 지문: none" "$cdir/create.body"; } || fail "P6: no-name fallback: $(cat "$cdir/create.body")"
{ [ "$(cat "$cdir/close.number")" = 870 ] && grep -Fq "$PG_UX_SHA" "$cdir/comment.body"; } || fail "P6: uxui recovery must use the uxui commit"
pass "track-pg: tracks are judged apart; a red without names still alarms with a fixed fallback"

# P7: hostile names from a job log are dropped, nothing executes, no mention reaches the issue.
pwn_pg="$TMP_DIR/pwned-by-track-pg-name"; cdir="$TMP_DIR/case-pg-inject"; mkdir -p "$cdir"
pg_green "$cdir/res" track/engine; pg_res "$cdir/res" track/engine 1 failure "ok_pkg/t::fine" "\$(touch $pwn_pg)" "@someone" "a b"
run_pg "$cdir" failure track/engine >/dev/null
[ ! -e "$pwn_pg" ] || fail "P7: command inside a test name was executed!"
grep -Fq -- "- 실패한 시험(1): \`ok_pkg/t::fine\`" "$cdir/create.body" || fail "P7: only the safe name may stay: $(cat "$cdir/create.body")"
if grep -Fq "@someone" "$cdir/create.body"; then fail "P7: a mention reached the issue"; fi
pass "track-pg: unsafe test names are dropped before the issue is written"

# ── Static contract of track-pg-nightly.yml: least privilege, fixed refs, no PR code, pinned actions.
read -r -d '' PG_CONTRACT_RB <<'RUBY' || true
require 'yaml'
text = File.read(ARGV[0])
errs = []
docs = begin
  YAML.load_stream(text)
rescue Psych::SyntaxError
  errs << 'YAML 을 읽지 못해요'
  []
end
errs << 'YAML 문서는 하나' unless docs.length == 1
d = docs.first.is_a?(Hash) ? docs.first : {}
on = d.key?('on') ? d['on'] : d[true]
errs << 'on 은 schedule · workflow_dispatch 뿐' unless on.is_a?(Hash) && on.keys.sort == %w[schedule workflow_dispatch]
inputs = (on.is_a?(Hash) && on['workflow_dispatch'].is_a?(Hash) && on['workflow_dispatch']['inputs']) || {}
opts = inputs.is_a?(Hash) && inputs['track'].is_a?(Hash) ? inputs['track']['options'] : nil
errs << 'dispatch 입력은 고정 목록 하나' unless inputs.is_a?(Hash) && inputs.keys == ['track'] && opts == ['both', 'track/engine', 'track/uxui']
errs << '최상위 permissions 는 contents: read 뿐' unless d['permissions'] == { 'contents' => 'read' }
text.lines.reject { |l| l.strip.start_with?('#') }.each do |l|
  errs << "secrets 사용: #{l.strip}" if l.include?('secrets.')
  errs << "PR 이벤트·PR 참조: #{l.strip}" if l =~ /pull_request|head_ref|github\.event\.pull/
  errs << "고정 안 된 uses: #{l.strip}" if l =~ /^\s*(- )?uses:\s*(\S+)/ && Regexp.last_match(2) !~ /@[0-9a-f]{40}\z/
end
jobs = d['jobs'].is_a?(Hash) ? d['jobs'] : {}
errs << '잡은 plan · pg · notify 뿐' unless jobs.keys == %w[plan pg notify]
%w[plan pg].each { |j| errs << "#{j} 에 permissions · container" if jobs[j].is_a?(Hash) && (jobs[j].key?('permissions') || jobs[j].key?('container')) }
pg = jobs['pg'].is_a?(Hash) ? jobs['pg'] : {}
mx = (pg['strategy'].is_a?(Hash) && pg['strategy']['matrix'].is_a?(Hash)) ? pg['strategy']['matrix'] : {}
want_tracks = %q(${{ fromJSON(inputs.track == 'track/engine' && '["track/engine"]' || inputs.track == 'track/uxui' && '["track/uxui"]' || '["track/engine","track/uxui"]') }})
errs << 'matrix.track 은 고정 이름에서만' unless mx['track'] == want_tracks
errs << '조각은 1..4' unless mx['shard'] == [1, 2, 3, 4] && (pg['env'] || {})['SECURITY_PACK_SHARD'] == '${{ matrix.shard }}/4'
steps = pg['steps'].is_a?(Array) ? pg['steps'] : []
s0 = steps.first.is_a?(Hash) ? steps.first : {}
want_ref = "${{ matrix.track == 'track/engine' && needs.plan.outputs.engine || needs.plan.outputs.uxui }}"
want_fetch_env = { 'REPO_URL' => '${{ github.server_url }}/${{ github.repository }}.git', 'SHA' => want_ref }
errs << 'pg 첫 단계는 plan 이 고정한 트랙 커밋을 git 으로 꺼내기' unless s0.keys.sort == %w[env name run] && s0['env'] == want_fetch_env && s0['run'].to_s.include?('git fetch -q --depth 1 --no-tags "$REPO_URL" "$SHA"') && s0['run'].to_s.include?('test "$(git rev-parse HEAD)" = "$SHA"')
errs << 'pg 는 security_pack.sh nightly 를 돌려야' unless steps.any? { |s| s.is_a?(Hash) && s['run'] == 'scripts/security_pack.sh nightly' }
errs << 'pg 잡 이름은 알림이 읽는 꼴 그대로' unless pg['name'] == '트랙 PG 시험 전량 (${{ matrix.track }} · 조각 ${{ matrix.shard }}/4)'
# 액션 0(#7245 planner 결정): 액션은 러너의 실행 토큰을 받고 잡 끝에 post 단계로 다시 돌아서(체크아웃도), 트랙 코드가
# 디스크의 액션 파일을 고쳐 둘 수 있다. pg 는 체크아웃까지 run 의 git 으로 하고 uses 가 하나도 없다.
steps.each { |s| errs << "pg 는 액션(uses)을 쓰지 않아요: #{s['uses']}" if s.is_a?(Hash) && s.key?('uses') }
errs << 'pg 에 continue-on-error' if pg.key?('continue-on-error') || steps.any? { |s| s.is_a?(Hash) && s.key?('continue-on-error') }
# 캐시 0(#7245 검수 M1): 승격 전 트랙 코드가 도는 실행이 main 범위 Actions 캐시에 쓰지 않게 — 캐시 액션 · setup-* · 캐시 설정 · gha 캐시 백엔드 없음.
jobs.each_value do |j|
  next unless j.is_a?(Hash) && j['steps'].is_a?(Array)
  j['steps'].each do |s|
    next unless s.is_a?(Hash)
    u = s['uses'].to_s
    errs << "캐시를 쓰는 액션: #{u}" if u =~ %r{\A(actions/cache|Swatinem/rust-cache|[^@]*/setup-[^@]*|[^@]*cache[^@]*)@}i
    w = s['with'].is_a?(Hash) ? s['with'].keys.map(&:to_s) : []
    errs << "캐시 설정: #{w.inspect}" unless (w & %w[cache cache-dependency-path save-if save-always cache-on-failure lookup-only]).empty?
  end
end
text.lines.reject { |l| l.strip.start_with?('#') }.each do |l|
  errs << "캐시 글자: #{l.strip}" if l =~ /actions\/cache|rust-cache|type=gha|ACTIONS_CACHE|ACTIONS_RUNTIME/i
end
n = jobs['notify'].is_a?(Hash) ? jobs['notify'] : {}
errs << 'notify 권한은 actions: read · issues: write 뿐' unless n['permissions'] == { 'actions' => 'read', 'issues' => 'write' }
errs << 'notify.if/needs' unless n['if'] == '${{ !cancelled() }}' && n['needs'] == %w[plan pg]
errs << 'notify 잡 키' unless (n.keys - %w[name needs if runs-on timeout-minutes permissions steps]).empty?
ns = n['steps'].is_a?(Array) ? n['steps'] : []
errs << 'notify 단계는 둘(체크아웃 · 알림)' unless ns.length == 2 && ns.all? { |s| s.is_a?(Hash) }
s0 = ns[0].is_a?(Hash) ? ns[0] : {}
s2 = ns[1].is_a?(Hash) ? ns[1] : {}
errs << 'notify 체크아웃은 기본 커밋 + persist-credentials: false' unless s0.keys.sort == %w[uses with] && s0['uses'].to_s.start_with?('actions/checkout@') && s0['with'] == { 'persist-credentials' => false }
errs << 'notify 는 알림 스크립트 한 줄만' unless s2['run'] == 'bash scripts/nightly_failure_issue.sh' && s2.keys.sort == %w[env name run]
env = s2['env'].is_a?(Hash) ? s2['env'] : {}
errs << 'notify 모드 · 토큰' unless env['NIGHTLY_MODE'] == 'track-pg' && env['GH_TOKEN'] == '${{ github.token }}' && env['NIGHTLY_SHARD_TOTAL'].to_s == '4'
errs << 'notify 가 이 실행 · 시도 번호를 받아야' unless env['NIGHTLY_RUN_ID'] == '${{ github.run_id }}' && env['NIGHTLY_RUN_ATTEMPT'] == '${{ github.run_attempt }}'
errs << 'notify 가 조각 잡 결과 · 고정 커밋을 받아야' unless env['NIGHTLY_RUN_RESULT'] == '${{ needs.pg.result }}' && env['NIGHTLY_ENGINE_SHA'] == '${{ needs.plan.outputs.engine }}' && env['NIGHTLY_UXUI_SHA'] == '${{ needs.plan.outputs.uxui }}'
puts errs
exit(errs.empty? ? 0 : 1)
RUBY
pg_contract() { ruby -e "$PG_CONTRACT_RB" -- "$1"; }
out="$(pg_contract "$PG_WF" 2>&1)" || fail "track-pg-nightly.yml contract: $out"
pass "track-pg-nightly.yml static contract"
pg_mut() { # <name> <expected text> <sed expression>
  local o="$TMP_DIR/pg-mut-$1.yml" res
  sed "$3" "$PG_WF" >"$o"
  if cmp -s "$PG_WF" "$o"; then fail "track-pg mutation $1 did not apply"; fi
  if res="$(pg_contract "$o" 2>&1)"; then fail "track-pg mutation $1 was accepted"; fi
  grep -Fq -- "$2" <<<"$res" || fail "track-pg mutation $1 red for another reason: $res"
}
# shellcheck disable=SC2016 # Literal GitHub Actions expressions in mutation text.
{
  pg_mut pr-trigger 'on 은' 's/^  workflow_dispatch:$/  pull_request:\n  workflow_dispatch:/'
  pg_mut top-write '최상위' 's/^  contents: read$/  contents: write/'
  pg_mut pg-issues-write 'pg 에 permissions' 's/^    needs: plan$/    needs: plan\n    permissions:\n      issues: write/'
  pg_mut notify-extra-write 'notify 권한' 's/^      issues: write$/      issues: write\n      pull-requests: write/'
  pg_mut checkout-head-ref 'PR 이벤트' 's/^          SHA: [$]{{ matrix.track == .*/          SHA: ${{ github.head_ref }}/'
  pg_mut checkout-input-ref '고정한 트랙 커밋' 's/^          SHA: [$]{{ matrix.track == .*/          SHA: ${{ inputs.track }}/'
  pg_mut checkout-unverified '고정한 트랙 커밋' '/test "[$](git rev-parse HEAD)" = "[$]SHA"/d'
  pg_mut checkout-action-back 'pg 는 액션(uses)' 's#^      - name: 고정한 트랙 커밋 꺼내기(액션 없이)$#      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          persist-credentials: false\n&#'
  pg_mut free-input '고정 목록' 's/^          - track\/uxui$/          - track\/uxui\n          - main/'
  pg_mut matrix-main 'matrix.track' 's/"track\/engine","track\/uxui"/"track\/engine","main"/'
  pg_mut secrets 'secrets' 's/GH_TOKEN: [$]{{ github.token }}/GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}/'
  pg_mut unpinned '고정 안 된' 's#actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1#actions/checkout@v7#'
  pg_mut notify-always 'notify.if' 's/^    if: [$]{{ !cancelled() }}$/    if: always()/'
  pg_mut run-interp '한 줄만' 's#run: bash scripts/nightly_failure_issue.sh#run: bash scripts/nightly_failure_issue.sh ${{ inputs.track }}#'
  pg_mut shard-dropped '조각은' 's/shard: \[1, 2, 3, 4\]/shard: [1, 2, 3]/'
  pg_mut soft-pg 'continue-on-error' 's/^        id: pg$/        id: pg\n        continue-on-error: true/'
  pg_mut result-dropped '조각 잡 결과' '/^          NIGHTLY_RUN_RESULT:/d'
  pg_mut rust-cache '캐시를 쓰는 액션' 's#^      - name: DB 준비(마이그레이션 + bootstrap_roles.sql)$#      - uses: Swatinem/rust-cache@6323deb102c322ba6fcbdcafc7e3dddab59af2b6 \# v2\n        with:\n          workspaces: server-rust\n&#'
  pg_mut actions-cache '캐시를 쓰는 액션' 's#^      - name: DB 준비(마이그레이션 + bootstrap_roles.sql)$#      - uses: actions/cache@0400d5f644dc74513175e3cd8d07132dd4860809\n        with:\n          path: server-rust/target\n          key: k\n&#'
  pg_mut setup-node-cache '캐시' 's#^      - name: DB 준비(마이그레이션 + bootstrap_roles.sql)$#      - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 \# v5\n        with:\n          cache: npm\n&#'
  pg_mut runtime-token '캐시 글자' 's#^        run: scripts/security_pack.sh setup$#        run: scripts/security_pack.sh setup \&\& echo "$ACTIONS_RUNTIME_TOKEN"#'
  pg_mut upload-after-track-code 'pg 는 액션(uses)' 's#^        run: df -h /$#        run: df -h /\n      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9\n        with:\n          name: x\n          path: x#'
  pg_mut action-between-steps 'pg 는 액션(uses)' 's#^      - name: DB 준비(마이그레이션 + bootstrap_roles.sql)$#      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: x\n&#'
  pg_mut notify-contents-read 'notify 권한' 's/^      actions: read$/      actions: read\n      contents: read/'
  pg_mut notify-no-actions 'notify 권한' 's/^      actions: read$/      checks: read/'
  pg_mut notify-download-back 'notify 단계는 둘' 's#^      - name: 트랙 PG 빨강 이슈 열기 · 댓글 · 복구 닫기$#      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333\n        with:\n          path: x\n&#'
  pg_mut job-name 'pg 잡 이름' 's/· 조각 [$]{{ matrix.shard }}\/4)$/· shard ${{ matrix.shard }})/'
  pg_mut run-id-dropped '시도 번호' '/^          NIGHTLY_RUN_ATTEMPT:/d'
}
pass "track-pg-nightly.yml: 28 contract mutants rejected for the intended reason (cache 4 · actions in the test job 3 · unverified checkout 1)"

echo "[nightly-failure-issue-test] ALL PASS ($CASES cases)"
