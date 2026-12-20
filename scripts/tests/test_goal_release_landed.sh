#!/usr/bin/env bash
# Isolated proofs for scripts/goal_release.sh --landed.
# A stateful fake gh stands in for GitHub: it serves PR/issue JSON from a sandbox,
# applies close/edit/comment to that JSON, and logs every write. No GitHub state is
# read or written and no network is used.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
RELEASE="$REPO_ROOT/scripts/goal_release.sh"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/oort-goal-release-landed.XXXXXX")"
BIN="$SANDBOX/bin"
DATA="$SANDBOX/data"
OUT="$SANDBOX/out"
REPO="fixture-org/oort"
ISSUE=4242
PR=901
MERGE_OID="0123456789abcdef0123456789abcdef01234567"
cleanup() { rm -rf "$SANDBOX"; }
trap cleanup EXIT INT TERM
mkdir -p "$BIN" "$DATA" "$SANDBOX/gh-config"

command -v jq >/dev/null 2>&1 || { echo "[goal-release-landed-test] missing jq" >&2; exit 1; }

fail() {
  echo "[goal-release-landed-test] FAIL: $*" >&2
  if [ -f "$OUT" ]; then sed 's/^/    | /' "$OUT" >&2; fi
  if [ -f "$DATA/calls.log" ]; then sed 's/^/    gh /' "$DATA/calls.log" >&2; fi
  exit 1
}

bash -n "$RELEASE" || fail "bash -n scripts/goal_release.sh"

# --- fake gh ---------------------------------------------------------------
cat >"$BIN/gh" <<'FAKE'
#!/usr/bin/env bash
set -u
D="$FAKE_GH_DIR"
printf '%s\n' "$*" >>"$D/calls.log"
arg_after() { # value following flag $1 in the remaining args
  local flag="$1"; shift
  while [ $# -gt 0 ]; do
    if [ "$1" = "$flag" ]; then printf '%s' "${2:-}"; return 0; fi
    shift
  done
  return 1
}
emit() { # like real gh: only the fields named by --json
  local fields
  fields="$(arg_after --json "$@" || true)"
  if [ -n "$fields" ]; then
    jq --arg f "$fields" '($f | split(",")) as $k | with_entries(select(.key as $x | $k | index($x)))' "$EMIT_FILE"
  else
    cat "$EMIT_FILE"
  fi
}
case "${1:-} ${2:-}" in
  "pr view")
    f="$D/pr-$3.json"
    [ -f "$f" ] && { EMIT_FILE="$f" emit "$@"; exit 0; }
    echo "GraphQL: Could not resolve to a PullRequest with the number of $3." >&2; exit 1 ;;
  "issue view")
    f="$D/issue-$3.json"
    [ -f "$f" ] && { EMIT_FILE="$f" emit "$@"; exit 0; }
    echo "GraphQL: Could not resolve to an issue with the number of $3." >&2; exit 1 ;;
  "issue close")
    printf '%s\n' "$*" >>"$D/writes.log"
    f="$D/issue-$3.json"; [ -f "$f" ] || exit 1
    jq '.state = "CLOSED"' "$f" >"$f.tmp" && mv "$f.tmp" "$f" ;;
  "issue edit")
    printf '%s\n' "$*" >>"$D/writes.log"
    f="$D/issue-$3.json"; [ -f "$f" ] || exit 1
    rm_csv="$(arg_after --remove-label "$@" || true)"
    jq --arg rm "$rm_csv" '($rm | split(",")) as $r | .labels |= map(select(.name as $n | ($r | index($n)) | not))' "$f" >"$f.tmp" && mv "$f.tmp" "$f" ;;
  "issue comment")
    printf '%s\n' "$*" >>"$D/writes.log"
    f="$D/issue-$3.json"; [ -f "$f" ] || exit 1
    bf="$(arg_after --body-file "$@")" || exit 1
    jq --rawfile b "$bf" '.comments += [{body: $b}]' "$f" >"$f.tmp" && mv "$f.tmp" "$f" ;;
  *)
    printf '%s\n' "$*" >>"$D/writes.log"
    echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
FAKE
chmod +x "$BIN/gh"

export PATH="$BIN:$PATH"
export FAKE_GH_DIR="$DATA"
export GH_TOKEN="fixture-not-a-token"
export GH_CONFIG_DIR="$SANDBOX/gh-config"
unset GITHUB_TOKEN GH_ENTERPRISE_TOKEN GH_HOST 2>/dev/null || true
[ "$(command -v gh)" = "$BIN/gh" ] || fail "gh does not resolve to the fake"

# --- fixtures --------------------------------------------------------------
reset_state() {
  rm -f "$DATA"/*.json
  : >"$DATA/calls.log"
  : >"$DATA/writes.log"
}

write_pr() { # state base head body
  jq -n --arg s "$1" --arg base "$2" --arg head "$3" --arg body "$4" --arg oid "$MERGE_OID" --argjson n "$PR" '{
    number: $n, url: ("https://github.com/fixture-org/oort/pull/" + ($n|tostring)),
    state: $s, baseRefName: $base, headRefName: $head, body: $body,
    mergeCommit: (if $s == "MERGED" then {oid: $oid} else null end)
  }' >"$DATA/pr-$PR.json"
}

write_issue() { # state labels_csv
  jq -n --arg s "$1" --arg l "$2" --argjson n "$ISSUE" '{
    number: $n, url: ("https://github.com/fixture-org/oort/issues/" + ($n|tostring)),
    title: "fixture issue", state: $s, assignees: [], comments: [],
    labels: ($l | split(",") | map(select(length > 0) | {name: .}))
  }' >"$DATA/issue-$ISSUE.json"
}

RC=0
run_landed() { # extra args...
  set +e
  bash "$RELEASE" --repo "$REPO" "$ISSUE" --landed --pr "$PR" "$@" >"$OUT" 2>&1
  RC=$?
  set -e
}

writes() { wc -l <"$DATA/writes.log" | tr -d ' '; }
writes_matching() { grep -c -- "$1" "$DATA/writes.log" || true; }
labels() { jq -r '[.labels[].name] | sort | join(",")' "$DATA/issue-$ISSUE.json"; }
issue_state() { jq -r '.state' "$DATA/issue-$ISSUE.json"; }
comment_count() { jq '.comments | length' "$DATA/issue-$ISSUE.json"; }
pr_was_read() { grep -q "^pr view $PR " "$DATA/calls.log" || fail "$1: the PR was never read (stopped before the checks ran?)"; }

expect_refused() { # label 2|nonzero
  local label="$1" want="$2"
  if [ "$want" = "2" ]; then
    [ "$RC" = "2" ] || fail "$label: expected exit 2, got $RC"
  else
    [ "$RC" != "0" ] || fail "$label: expected a non-zero exit"
  fi
  [ "$(writes)" = "0" ] || fail "$label: expected 0 GitHub writes, got $(writes)"
  pr_was_read "$label"
}

STATUS_LEFT="status:in-progress,status:needs-review,track:engine"

# 1. Closes #N -> close as completed, drop status labels only, one comment.
reset_state
write_pr MERGED track/engine feat/4242-landed "## 요약
- fixture

Closes #$ISSUE"
write_issue OPEN "$STATUS_LEFT"
run_landed
[ "$RC" = "0" ] || fail "close: exit $RC"
[ "$(issue_state)" = "CLOSED" ] || fail "close: issue is not closed"
[ "$(writes_matching '^issue close ')" = "1" ] || fail "close: expected one close call"
grep -q -- "^issue close $ISSUE --repo $REPO --reason completed" "$DATA/writes.log" \
  || fail "close: close must be 'completed' on the given repo"
[ "$(labels)" = "track:engine" ] || fail "close: labels left: $(labels) (only status:* may go)"
grep -q -- "--remove-label status:in-progress,status:needs-review$" "$DATA/writes.log" \
  || fail "close: remove-label must name exactly the present status labels"
[ "$(comment_count)" = "1" ] || fail "close: expected 1 comment, got $(comment_count)"
jq -r '.comments[0].body' "$DATA/issue-$ISSUE.json" >"$SANDBOX/c1"
grep -q "PR #$PR" "$SANDBOX/c1" || fail "close: comment lacks the PR number"
grep -q 'track/engine' "$SANDBOX/c1" || fail "close: comment lacks the target branch"
grep -q "${MERGE_OID:0:8}" "$SANDBOX/c1" || fail "close: comment lacks the merge commit prefix"
if grep -q "${MERGE_OID:0:9}" "$SANDBOX/c1"; then fail "close: merge commit must be cut to 8 characters"; fi
[ "$(writes)" = "3" ] || fail "close: expected exactly 3 writes (close, edit, comment), got $(writes)"

# Running it again on the now-closed issue writes nothing and adds no comment.
run_landed
[ "$RC" = "0" ] || fail "rerun: exit $RC"
[ "$(writes)" = "3" ] || fail "rerun: expected no new writes, got $(writes) total"
[ "$(comment_count)" = "1" ] || fail "rerun: comment count grew to $(comment_count)"
grep -q "already closed" "$OUT" || fail "rerun: should report the issue as already closed"

# 2. Refs #N only -> 「일부 착륙」 comment, stays open, labels untouched, exit 0.
reset_state
write_pr MERGED track/uxui chore/shared-cleanup "Refs #1, #$ISSUE"
write_issue OPEN "$STATUS_LEFT"
run_landed
[ "$RC" = "0" ] || fail "partial: exit $RC"
grep -q "일부 착륙" "$OUT" || fail "partial: output must say 일부 착륙"
[ "$(issue_state)" = "OPEN" ] || fail "partial: issue must stay open"
[ "$(labels)" = "$STATUS_LEFT" ] || fail "partial: labels changed to $(labels)"
[ "$(writes)" = "1" ] || fail "partial: expected exactly 1 write (comment), got $(writes)"
[ "$(writes_matching '^issue comment ')" = "1" ] || fail "partial: the one write must be a comment"
jq -r '.comments[0].body' "$DATA/issue-$ISSUE.json" | grep -q "일부 착륙" || fail "partial: comment must say 일부 착륙"
run_landed
[ "$RC" = "0" ] || fail "partial rerun: exit $RC"
[ "$(writes)" = "1" ] || fail "partial rerun: a second comment was written"

# A closing keyword inside a code block does not count; the Refs outside it does.
reset_state
FENCE='```'
write_pr MERGED track/engine chore/shared-cleanup "Example only:
$FENCE
Closes #$ISSUE
$FENCE
Refs #$ISSUE"
write_issue OPEN "$STATUS_LEFT"
run_landed
[ "$RC" = "0" ] || fail "fenced closes: exit $RC"
[ "$(issue_state)" = "OPEN" ] || fail "fenced closes: a keyword inside a code block closed the issue"

# 3. No keyword, tied only by branch name, no flag -> exit 2, no writes.
reset_state
write_pr MERGED track/engine fix/4242-branch-only "## 요약
- no keyword here"
write_issue OPEN "$STATUS_LEFT"
run_landed
expect_refused "branch only, no flag" 2
grep -q -- "--close" "$OUT" || fail "branch only: the message must name --close/--partial"

# A flag that contradicts the body -> exit 2, no writes.
reset_state
write_pr MERGED track/engine feat/4242-landed "Closes #$ISSUE"
write_issue OPEN "$STATUS_LEFT"
run_landed --partial
expect_refused "--partial against Closes" 2

# 4. Branch only + --close -> closed, status labels dropped, one comment.
reset_state
write_pr MERGED main fix/4242-branch-only "no keyword"
write_issue OPEN "status:ready"
run_landed --close
[ "$RC" = "0" ] || fail "--close: exit $RC"
[ "$(issue_state)" = "CLOSED" ] || fail "--close: issue is not closed"
[ "$(labels)" = "" ] || fail "--close: labels left: $(labels)"
[ "$(comment_count)" = "1" ] || fail "--close: expected 1 comment"

# Branch only + --partial -> comment only.
reset_state
write_pr MERGED track/engine fix/4242-branch-only "no keyword"
write_issue OPEN "status:in-progress"
run_landed --partial
[ "$RC" = "0" ] || fail "--partial: exit $RC"
[ "$(issue_state)" = "OPEN" ] || fail "--partial: issue must stay open"
[ "$(writes)" = "1" ] || fail "--partial: expected only a comment, got $(writes) writes"

# 5. Already closed -> only leftover status labels go, no comment, exit 0.
reset_state
write_pr MERGED track/engine feat/4242-landed "Closes #$ISSUE"
write_issue CLOSED "status:needs-review,track:engine"
run_landed
[ "$RC" = "0" ] || fail "already closed: exit $RC"
[ "$(labels)" = "track:engine" ] || fail "already closed: labels left: $(labels)"
[ "$(writes)" = "1" ] || fail "already closed: expected exactly 1 write (label edit), got $(writes)"
[ "$(writes_matching '^issue edit ')" = "1" ] || fail "already closed: the one write must be the label edit"
[ "$(comment_count)" = "0" ] || fail "already closed: a comment was added"
run_landed
[ "$RC" = "0" ] || fail "already closed rerun: exit $RC"
[ "$(writes)" = "1" ] || fail "already closed rerun: wrote again with no labels left"

# --dry-run writes nothing.
reset_state
write_pr MERGED track/engine feat/4242-landed "Closes #$ISSUE"
write_issue OPEN "$STATUS_LEFT"
run_landed --dry-run
[ "$RC" = "0" ] || fail "dry-run: exit $RC"
[ "$(writes)" = "0" ] || fail "dry-run: wrote to GitHub"
grep -q "would close #$ISSUE" "$OUT" || fail "dry-run: must say what it would close"
set +e
bash "$RELEASE" --dry-run --repo "$REPO" "$ISSUE" --landed --pr "https://github.com/$REPO/pull/$PR" >"$OUT" 2>&1; RC=$?
set -e
[ "$RC" = "0" ] || fail "dry-run with a PR URL: exit $RC"
grep -q "would close #$ISSUE" "$OUT" || fail "dry-run with a PR URL: the URL must resolve to the PR number"
[ "$(writes)" = "0" ] || fail "dry-run with a PR URL: wrote to GitHub"

# 6. Not merged -> refused, no writes.
reset_state
write_pr OPEN track/engine feat/4242-landed "Closes #$ISSUE"
write_issue OPEN "$STATUS_LEFT"
run_landed --close
expect_refused "not merged (open)" nonzero
grep -q "PR is not merged" "$OUT" || fail "not merged (open): the refusal must come from the MERGED check"
reset_state
write_pr CLOSED track/engine feat/4242-landed "Closes #$ISSUE"
write_issue OPEN "$STATUS_LEFT"
run_landed
expect_refused "not merged (closed)" nonzero
grep -q "PR is not merged" "$OUT" || fail "not merged (closed): the refusal must come from the MERGED check"

# 7. Another target branch -> refused, no writes.
for base in release/v1 develop track/ tracks/engine; do
  reset_state
  write_pr MERGED "$base" feat/4242-landed "Closes #$ISSUE"
  write_issue OPEN "$STATUS_LEFT"
  run_landed --close
  expect_refused "base $base" nonzero
  grep -q "not main or track/" "$OUT" || fail "base $base: the refusal must come from the target-branch check"
done

# 8. Not tied to the issue -> refused, no writes. Lookalike numbers, a keyword that
#    covers another number, another repo, a plain mention and an HTML comment do not count.
reset_state
write_pr MERGED track/engine feat/42420-lookalike "Closes #42420
Closes #424
Closes #1, #$ISSUE
Closes other-org/oort#$ISSUE
See #$ISSUE
<!-- Closes #$ISSUE -->"
write_issue OPEN "$STATUS_LEFT"
run_landed --close
expect_refused "not tied" nonzero
grep -q "not tied" "$OUT" || fail "not tied: the refusal must say why"

# The issue must exist.
reset_state
write_pr MERGED track/engine feat/4242-landed "Closes #$ISSUE"
run_landed
expect_refused "missing issue" nonzero

# The usage names who runs landed mode.
bash "$RELEASE" -h >"$OUT" 2>&1 || fail "-h: non-zero exit"
grep -qF "착륙 모드는 통합자가 쓴다 — 워커는 닫지 않는다" "$OUT" || fail "-h: usage must say landed mode is for the integrator only"

# Argument errors never reach GitHub.
reset_state
set +e
bash "$RELEASE" --repo "$REPO" "$ISSUE" --landed >"$OUT" 2>&1; rc_nopr=$?
bash "$RELEASE" --repo "$REPO" "$ISSUE" --landed --pr "$PR" --close --partial >"$OUT" 2>&1; rc_both=$?
bash "$RELEASE" --repo "$REPO" "$ISSUE" --review --pr "$PR" --close >"$OUT" 2>&1; rc_mixed=$?
set -e
[ "$rc_nopr" = "2" ] || fail "--landed without --pr: exit $rc_nopr"
[ "$rc_both" = "2" ] || fail "--close with --partial: exit $rc_both"
[ "$rc_mixed" = "2" ] || fail "--close outside --landed: exit $rc_mixed"
[ "$(writes)" = "0" ] || fail "argument errors wrote to GitHub"

echo "[goal-release-landed-test] PASS"
