#!/usr/bin/env bash
# Move a claimed issue to review, blocked, or ready after a worktree session.
# Review mode is a worker -> momo-main handoff, not merge permission.
set -euo pipefail

ORG_REPO="${ORG_REPO:-yeomyeonggeori/oort}"
DRY_RUN=0
ISSUE=""
MODE=""
MESSAGE=""
PR_URL=""
LANDED_CLOSE=0
LANDED_PARTIAL=0

usage() {
  cat <<'EOF'
Usage:
  scripts/goal_release.sh [--dry-run] [--repo ORG/REPO] <issue> --review --pr URL_OR_NUMBER
  scripts/goal_release.sh [--dry-run] [--repo ORG/REPO] <issue> --blocked "reason"
  scripts/goal_release.sh [--dry-run] [--repo ORG/REPO] <issue> --ready "reason"
  scripts/goal_release.sh [--dry-run] [--repo ORG/REPO] <issue> --landed --pr URL_OR_NUMBER [--close|--partial]

Updates only GitHub issue state/labels/comments. It does not delete worktrees or branches.

Review mode is the worker stop line:
  PR created -> status:needs-review -> handoff to momo-main.
  Workers must not merge, close issues, run the post-merge main gate, or adjust roadmap/backlog state.

Landed mode (--landed) — 착륙 모드는 통합자가 쓴다 — 워커는 닫지 않는다.
  After a PR into main or track/* is merged, the integrator records the landing on the issue.
  Track PRs do not close issues on GitHub by themselves (closing keywords only act on the
  default branch), so this mode does it. Before any write it checks that the PR is MERGED,
  targets main or track/*, is tied to the issue (a closing keyword or Refs in the PR body
  pointing at this issue, or a head branch named <type>/<issue>-<slug>), and that the issue exists.
    - Closes/Fixes/Resolves #<issue> in the PR body: close the issue as completed, remove the
      status:* labels, and leave one comment (PR, target branch, merge commit).
    - Only Refs #<issue>: keep the issue open and leave one 「일부 착륙」 comment. Labels stay.
    - Neither (tied by branch name only): --close or --partial is required (exit 2 without it).
    - --close/--partial must not contradict the PR body (exit 2).
    - Issue already closed: only leftover status:* labels are removed; no comment.
  A comment is not repeated when the same PR already left one on the issue.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --repo) ORG_REPO="$2"; shift 2 ;;
    --review) MODE="review"; shift ;;
    --blocked) MODE="blocked"; MESSAGE="${2:-}"; shift 2 ;;
    --ready) MODE="ready"; MESSAGE="${2:-}"; shift 2 ;;
    --pr) PR_URL="$2"; shift 2 ;;
    --landed) MODE="landed"; shift ;;
    --close) LANDED_CLOSE=1; shift ;;
    --partial) LANDED_PARTIAL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*)
      echo "unknown arg: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      ISSUE="$1"
      shift
      ;;
  esac
done

if [ -z "$ISSUE" ] || [ -z "$MODE" ]; then
  usage >&2
  exit 2
fi

if [ "$MODE" != "landed" ] && { [ "$LANDED_CLOSE" = "1" ] || [ "$LANDED_PARTIAL" = "1" ]; }; then
  echo "--close/--partial only go with --landed" >&2
  usage >&2
  exit 2
fi

command -v gh >/dev/null 2>&1 || { echo "missing gh" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || { echo "missing jq" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Landed mode. Every read and check runs before the first write.
# ---------------------------------------------------------------------------
LANDED_STATUS_LABELS="status:ready status:in-progress status:needs-review status:blocked"

# Prints closes | refs | none for how the PR body points at $ISSUE.
# Code spans, fenced blocks and HTML comments are ignored. A reference counts only when it
# names this issue exactly: #N (not #N0 / a different #M), ORG/REPO#N, or the issue URL.
# A closing keyword covers only the reference right after it; Refs may list several.
landed_link_jq() {
  cat <<'JQ'
def esc: gsub("(?<c>[\\.+*?()\\[\\]{}|^$])"; "\\\(.c)");
($repo | esc) as $r
| ("(?:#|" + $r + "#|https?://github\\.com/" + $r + "/issues/)" + $issue + "(?![0-9])") as $ref
| "(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+|#[0-9]+|https?://github\\.com/[^\\s/]+/[^\\s/]+/(?:issues|pull)/[0-9]+)" as $any
| ("(?<![A-Za-z0-9_])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \\t]*:?[ \\t]*" + $ref) as $closes
| ("(?<![A-Za-z0-9_])refs?[ \\t]*:?[ \\t]*(?:" + $any + "(?:[ \\t]*[,·、][ \\t]*|[ \\t]+))*?" + $ref) as $refs
| gsub("```[\\s\\S]*?```"; " ")
| gsub("~~~[\\s\\S]*?~~~"; " ")
| gsub("<!--[\\s\\S]*?-->"; " ")
| gsub("`[^`\\n]*`"; " ")
| if test($closes; "i") then "closes" elif test($refs; "i") then "refs" else "none" end
JQ
}

landed_link_kind() {
  printf '%s' "$1" | jq -Rrs --arg issue "$ISSUE" --arg repo "$ORG_REPO" "$(landed_link_jq)"
}

run_landed() {
  local pr_ref pr_json pr_state pr_url pr_number pr_base pr_branch pr_body merge_oid merge_short
  local link_kind branch_re branch_matches issue_json issue_state issue_title issue_url
  local action decided_by marker has_marker present_labels comment_file

  case "$ISSUE" in
    ''|*[!0-9]*) echo "--landed needs a numeric issue number: $ISSUE" >&2; exit 2 ;;
  esac
  if [ -z "$PR_URL" ]; then
    echo "--landed requires --pr URL_OR_NUMBER" >&2
    exit 2
  fi
  if [ "$LANDED_CLOSE" = "1" ] && [ "$LANDED_PARTIAL" = "1" ]; then
    echo "--close and --partial cannot be used together" >&2
    exit 2
  fi
  # Same parsing as pr_ref_from_url below (that helper is defined after the shared issue read).
  pr_ref="$(printf '%s' "$PR_URL" | sed -E 's#^https://github.com/[^/]+/[^/]+/pull/([0-9]+).*$#\1#')"
  case "$pr_ref" in
    ''|*[!0-9]*) echo "--pr must be a PR number or a github.com pull URL: $PR_URL" >&2; exit 2 ;;
  esac

  # 1) The PR: merged, into main or track/*, tied to this issue.
  pr_json="$(gh pr view "$pr_ref" --repo "$ORG_REPO" --json number,url,state,baseRefName,headRefName,body,mergeCommit)"
  pr_state="$(printf '%s' "$pr_json" | jq -r '.state')"
  pr_url="$(printf '%s' "$pr_json" | jq -r '.url')"
  pr_number="$(printf '%s' "$pr_json" | jq -r '.number')"
  pr_base="$(printf '%s' "$pr_json" | jq -r '.baseRefName // ""')"
  pr_branch="$(printf '%s' "$pr_json" | jq -r '.headRefName // ""')"
  pr_body="$(printf '%s' "$pr_json" | jq -r '.body // ""')"
  merge_oid="$(printf '%s' "$pr_json" | jq -r '.mergeCommit.oid // ""')"

  if [ "$pr_state" != "MERGED" ]; then
    echo "refused: PR is not merged: $pr_url ($pr_state). Nothing written." >&2
    exit 1
  fi

  case "$pr_base" in
    main|track/?*) ;;
    *)
      echo "refused: PR targets '$pr_base', not main or track/*: $pr_url. Nothing written." >&2
      exit 1
      ;;
  esac

  link_kind="$(landed_link_kind "$pr_body")"
  branch_re="^[A-Za-z0-9._-]+/${ISSUE}-"
  if [[ $pr_branch =~ $branch_re ]]; then
    branch_matches=1
  else
    branch_matches=0
  fi
  if [ "$link_kind" = "none" ] && [ "$branch_matches" != "1" ]; then
    echo "refused: PR $pr_url is not tied to issue #$ISSUE (no Closes/Fixes/Resolves/Refs #$ISSUE in the body, head branch '$pr_branch' is not <type>/$ISSUE-<slug>). Nothing written." >&2
    exit 1
  fi

  if [ -z "$merge_oid" ]; then
    echo "refused: PR $pr_url is MERGED but has no merge commit. Nothing written." >&2
    exit 1
  fi
  merge_short="${merge_oid:0:8}"

  # 2) The issue must exist (and be an issue, not a PR).
  if ! issue_json="$(gh issue view "$ISSUE" --repo "$ORG_REPO" --json number,url,title,state,labels,comments)"; then
    echo "refused: issue #$ISSUE was not found in $ORG_REPO. Nothing written." >&2
    exit 1
  fi
  issue_url="$(printf '%s' "$issue_json" | jq -r '.url // ""')"
  case "$issue_url" in
    */pull/*) echo "refused: #$ISSUE is a pull request, not an issue. Nothing written." >&2; exit 1 ;;
  esac
  issue_state="$(printf '%s' "$issue_json" | jq -r '.state')"
  issue_title="$(printf '%s' "$issue_json" | jq -r '.title')"

  # 3) Close or partial: the PR body decides; a flag decides only when the body is silent.
  case "$link_kind" in
    closes)
      if [ "$LANDED_PARTIAL" = "1" ]; then
        echo "refused: --partial contradicts the PR body, which closes #$ISSUE. Nothing written." >&2
        exit 2
      fi
      action="close"; decided_by="PR body (closing keyword)"
      ;;
    refs)
      if [ "$LANDED_CLOSE" = "1" ]; then
        echo "refused: --close contradicts the PR body, which only Refs #$ISSUE. Nothing written." >&2
        exit 2
      fi
      action="partial"; decided_by="PR body (Refs)"
      ;;
    *)
      if [ "$LANDED_CLOSE" = "1" ]; then
        action="close"; decided_by="--close (tied by branch name only)"
      elif [ "$LANDED_PARTIAL" = "1" ]; then
        action="partial"; decided_by="--partial (tied by branch name only)"
      else
        echo "PR $pr_url is tied to #$ISSUE only by its branch name ($pr_branch); the body has no Closes/Refs for it." >&2
        echo "Say what landed: rerun with --close (the issue is done) or --partial (part of it landed). Nothing written." >&2
        exit 2
      fi
      ;;
  esac

  present_labels="$(printf '%s' "$issue_json" | jq -r --arg want "$LANDED_STATUS_LABELS" \
    '[.labels[]?.name] as $have | [($want | split(" "))[] | select(. as $l | $have | index($l))] | join(",")')"
  marker="<!-- goal_release:landed pr=$pr_number kind=$action -->"
  if printf '%s' "$issue_json" | jq -e --arg m "$marker" 'any(.comments[]?; (.body // "") | contains($m))' >/dev/null; then
    has_marker=1
  else
    has_marker=0
  fi

  echo "issue: #$ISSUE $issue_title ($issue_state)"
  echo "mode:  landed"
  echo "pr:    #$pr_number -> $pr_base (merge $merge_short) $pr_url"
  echo "link:  $decided_by"

  comment_file="$(mktemp)"
  if [ "$action" = "close" ]; then
    printf '%s\n' \
      "착륙: PR #$pr_number -> \`$pr_base\` (머지 커밋 \`$merge_short\`)." \
      "이 이슈를 완료로 닫아요. (scripts/goal_release.sh --landed)" \
      "" \
      "$marker" >"$comment_file"
  else
    printf '%s\n' \
      "일부 착륙: PR #$pr_number -> \`$pr_base\` (머지 커밋 \`$merge_short\`)." \
      "PR이 이 이슈를 닫는 낱말 없이 가리켜서 이슈는 열어 둬요. 남은 일이 착륙하면 닫아요. (scripts/goal_release.sh --landed)" \
      "" \
      "$marker" >"$comment_file"
  fi

  if [ "$issue_state" != "OPEN" ]; then
    # Already closed: only tidy leftover status labels. No comment, no reopen.
    if [ -z "$present_labels" ]; then
      echo "already closed: #$ISSUE has no status labels left. Nothing to do."
    elif [ "$DRY_RUN" = "1" ]; then
      echo "[dry-run] already closed: would remove labels: $present_labels"
    else
      gh issue edit "$ISSUE" --repo "$ORG_REPO" --remove-label "$present_labels"
      echo "already closed: removed leftover labels from #$ISSUE: $present_labels"
    fi
    rm -f "$comment_file"
    return 0
  fi

  if [ "$DRY_RUN" = "1" ]; then
    if [ "$action" = "close" ]; then
      echo "[dry-run] would close #$ISSUE as completed"
      echo "[dry-run] would remove labels: ${present_labels:-(none present)}"
    else
      echo "[dry-run] 일부 착륙: would keep #$ISSUE open; labels unchanged"
    fi
    if [ "$has_marker" = "1" ]; then
      echo "[dry-run] would skip the comment: this PR already left one"
    else
      printf '[dry-run] would comment:\n%s\n' "$(cat "$comment_file")"
    fi
    rm -f "$comment_file"
    return 0
  fi

  if [ "$action" = "close" ]; then
    gh issue close "$ISSUE" --repo "$ORG_REPO" --reason completed
    if [ -n "$present_labels" ]; then
      gh issue edit "$ISSUE" --repo "$ORG_REPO" --remove-label "$present_labels"
    fi
  fi
  if [ "$has_marker" = "1" ]; then
    echo "comment skipped: PR #$pr_number already left one on #$ISSUE"
  else
    gh issue comment "$ISSUE" --repo "$ORG_REPO" --body-file "$comment_file"
  fi
  rm -f "$comment_file"

  if [ "$action" = "close" ]; then
    echo "landed: closed #$ISSUE as completed; removed labels: ${present_labels:-(none present)}"
  else
    echo "일부 착륙: #$ISSUE stays open; labels unchanged"
  fi
  return 0
}

if [ "$MODE" = "landed" ]; then
  run_landed
  exit 0
fi

issue_json="$(gh issue view "$ISSUE" --repo "$ORG_REPO" --json title,assignees)"
issue_title="$(printf '%s' "$issue_json" | jq -r '.title')"
assignees="$(printf '%s' "$issue_json" | jq -r '[.assignees[].login] | join(",")')"
echo "issue: #$ISSUE $issue_title"
echo "mode:  $MODE"

pr_ref_from_url() {
  printf '%s' "$1" | sed -E 's#^https://github.com/[^/]+/[^/]+/pull/([0-9]+).*$#\1#'
}

# PR 본문에 요약 칸(`## 요약` 또는 `**요약**`)이 없거나 비어 있으면 경고만 한다(막지 않음, #5053).
# 판정은 scripts/collect_changes.py 한 곳에만 둔다 — 승격 때 바뀐 점을 모으는 도구와 같은 규칙이다.
warn_if_summary_missing() {
  local pr_json="$1" pr_url="$2" checker body status=0
  checker="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/collect_changes.py"
  if ! command -v python3 >/dev/null 2>&1 || [ ! -f "$checker" ]; then
    echo "warning: PR 요약 칸 검사를 건너뛰었어요(python3 또는 scripts/collect_changes.py 없음)." >&2
    return 0
  fi
  body="$(printf '%s' "$pr_json" | jq -r '.body // ""')"
  printf '%s' "$body" | python3 "$checker" --check-summary >/dev/null || status=$?
  case "$status" in
    0) ;;
    3)
      printf '%s\n' \
        "warning: PR 본문에 요약 칸이 없거나 비어 있어요: $pr_url" \
        "         「## 요약」 또는 「**요약**」 아래에 사용자·운영자가 알아야 할 변화를 1–3줄로 적어요(바뀐 것이 없으면 「N/A — 이유」)." \
        "         승격 때 CHANGELOG와 업데이트 소식의 재료예요. 막지 않아요." >&2
      ;;
    *) echo "warning: PR 요약 칸 검사가 실패했어요(exit $status). 막지 않아요." >&2 ;;
  esac
  return 0
}

validate_review_pr() {
  local pr_ref pr_json pr_state pr_url pr_branch closes_issue branch_matches

  if [ -z "$PR_URL" ]; then
    echo "--review requires --pr URL_OR_NUMBER" >&2
    exit 2
  fi

  pr_ref="$(pr_ref_from_url "$PR_URL")"
  pr_json="$(gh pr view "$pr_ref" --repo "$ORG_REPO" --json number,url,state,headRefName,closingIssuesReferences,body)"
  pr_state="$(printf '%s' "$pr_json" | jq -r '.state')"
  pr_url="$(printf '%s' "$pr_json" | jq -r '.url')"
  pr_branch="$(printf '%s' "$pr_json" | jq -r '.headRefName')"

  if [ "$pr_state" != "OPEN" ]; then
    echo "PR is not open: $pr_url ($pr_state)" >&2
    exit 1
  fi

  if printf '%s' "$pr_json" | jq -e --argjson issue "$ISSUE" 'any(.closingIssuesReferences[]?; .number == $issue)' >/dev/null; then
    closes_issue=1
  else
    closes_issue=0
  fi

  case "$pr_branch" in
    "$ISSUE"-*|*/"$ISSUE"-*) branch_matches=1 ;;
    *) branch_matches=0 ;;
  esac

  if [ "$closes_issue" != "1" ] && [ "$branch_matches" != "1" ]; then
    echo "PR must close issue #$ISSUE or use canonical issue branch '<type>/$ISSUE-<slug>': $pr_url ($pr_branch)" >&2
    exit 1
  fi

  PR_URL="$pr_url"
  warn_if_summary_missing "$pr_json" "$pr_url"
}

case "$MODE" in
  review)
    validate_review_pr
    add_label="status:needs-review"
    remove_label="status:ready,status:in-progress,status:blocked"
    body="Moved to review for momo-main handoff.\n\nPR: $PR_URL\n\nWorker stop line: do not merge, close the issue, run the post-merge main gate, or adjust roadmap/backlog state from the worker thread."
    ;;
  blocked)
    if [ -z "$MESSAGE" ]; then
      echo "--blocked requires a reason" >&2
      exit 2
    fi
    add_label="status:blocked"
    remove_label="status:ready,status:in-progress,status:needs-review"
    body="Blocked.\n\nReason: $MESSAGE"
    ;;
  ready)
    if [ -z "$MESSAGE" ]; then
      echo "--ready requires a reason" >&2
      exit 2
    fi
    add_label="status:ready"
    remove_label="status:blocked,status:in-progress,status:needs-review"
    body="Returned to ready.\n\nReason: $MESSAGE"
    ;;
  *)
    echo "unsupported mode: $MODE" >&2
    exit 2
    ;;
esac

if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] would add label: $add_label"
  echo "[dry-run] would remove labels: $remove_label"
  if [ "$MODE" = "ready" ] && [ -n "$assignees" ]; then
    echo "[dry-run] would remove assignees: $assignees"
  fi
  printf '[dry-run] would comment:\n%b\n' "$body"
  exit 0
fi

edit_args=(issue edit "$ISSUE" --repo "$ORG_REPO" --add-label "$add_label" --remove-label "$remove_label")
if [ "$MODE" = "ready" ] && [ -n "$assignees" ]; then
  edit_args+=(--remove-assignee "$assignees")
fi
gh "${edit_args[@]}"
comment_file="$(mktemp)"
printf '%b\n' "$body" > "$comment_file"
gh issue comment "$ISSUE" --repo "$ORG_REPO" --body-file "$comment_file"
rm -f "$comment_file"

echo "updated #$ISSUE -> $MODE"
if [ "$MODE" = "review" ]; then
  echo "handoff: #$ISSUE is status:needs-review; momo-main owns review, merge, issue close, main gate, and roadmap/backlog updates."
fi
