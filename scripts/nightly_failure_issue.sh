#!/usr/bin/env bash
# Open or update (comment on) a single tracking issue when a nightly workflow fails (#6382).
#
# All inputs arrive via environment variables (no shell interpolation of workflow contexts).
# Issue body contains strictly: workflow name, run URL, failed job name(s), and commit SHA.
# Never reads or appends job logs, arbitrary environment variables, or secrets.
# Compatible with bash 3.2 (macOS) and GNU bash (Linux runners).
set -euo pipefail

fail() {
  echo "[nightly-failure-issue] FAIL: $*" >&2
  exit 1
}

# Single wrapper for all gh CLI calls so unit tests can stub `gh` on PATH.
gh_call() {
  gh "$@"
}

# Workflow token (GITHUB_TOKEN) issue author logins accepted for deduplication.
# `gh issue list --json author` may emit any of these forms depending on CLI/API version.
ALLOWED_BOT_AUTHOR_LOGINS_JSON='["github-actions","github-actions[bot]","app/github-actions"]'

is_single_line() {
  case "$1" in
    *$'\n'*|*$'\r'*) return 1 ;;
    *) return 0 ;;
  esac
}

collect_failed_jobs() {
  local line="" job="" res="" out=""
  if [ -n "${NIGHTLY_JOB_RESULTS:-}" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      [ -n "$line" ] || continue
      case "$line" in
        *=*) ;;
        *) continue ;;
      esac
      res="${line##*=}"
      job="${line%=*}"
      if [ "$res" = "failure" ] && [ -n "$job" ]; then
        if [ -n "$out" ]; then
          out="${out}, ${job}"
        else
          out="$job"
        fi
      fi
    done <<<"$NIGHTLY_JOB_RESULTS"
    printf '%s' "$out"
    return 0
  fi

  if [ -n "${NIGHTLY_FAILED_JOBS:-}" ]; then
    local non_ws=""
    non_ws="$(printf '%s' "$NIGHTLY_FAILED_JOBS" | tr -d '[:space:]')"
    if [ -n "$non_ws" ]; then
      printf '%s' "$NIGHTLY_FAILED_JOBS"
    fi
  fi
}

select_matching_issue_number() {
  local json_file="$1"
  local prefix="$2"
  local label="$3"
  jq -r \
    --arg prefix "$prefix" \
    --arg label "$label" \
    --argjson allowed_authors "$ALLOWED_BOT_AUTHOR_LOGINS_JSON" '
    [ .[]
      | select(type == "object")
      | select((.title | type == "string") and (.number | type == "number" and floor == . and . > 0))
      | select(
          (.author | type == "object")
          and (.author.login | type == "string")
          and ((.author.login) as $login | ($allowed_authors | index($login)) != null)
        )
      | select(.title == $prefix or (.title | startswith($prefix + " ")))
    ] as $matches
    | if ($matches | length) == 0 then
        ""
      else
        (
          [ $matches[]
            | select($label != "" and ((.labels // []) | type == "array") and any((.labels // [])[]; (.name // "") == $label))
          ] | sort_by(.number)
        ) as $labeled
        | if ($labeled | length) > 0 then
            ($labeled[0].number | tostring)
          else
            ($matches | sort_by(.number) | .[0].number | tostring)
          end
      end
  ' "$json_file"
}

find_open_issue() {
  local repo="$1"
  local title_prefix="$2"
  local fixed_label="$3"
  local list_file="$4"
  local found=""
  local search_term=""

  if [ -n "$fixed_label" ]; then
    if gh_call issue list \
      --repo "$repo" \
      --state open \
      --label "$fixed_label" \
      --limit 100 \
      --json number,title,labels,author >"$list_file" 2>/dev/null; then
      if jq -e 'type == "array"' "$list_file" >/dev/null 2>&1; then
        found="$(select_matching_issue_number "$list_file" "$title_prefix" "$fixed_label")"
      fi
    fi
  fi

  if [ -z "$found" ]; then
    search_term="$(printf '%s' "$title_prefix" | tr -d '"\r\n')"
    if ! gh_call issue list \
      --repo "$repo" \
      --state open \
      --search "in:title \"${search_term}\"" \
      --limit 100 \
      --json number,title,labels,author >"$list_file"; then
      fail "gh issue list failed"
    fi
    jq -e 'type == "array"' "$list_file" >/dev/null 2>&1 \
      || fail "gh issue list returned non-array JSON"
    found="$(select_matching_issue_number "$list_file" "$title_prefix" "$fixed_label")"
  fi

  printf '%s' "$found"
}

label_exists() {
  local repo="$1"
  local label="$2"
  local labels_file="$3"
  [ -n "$label" ] || return 1
  if ! gh_call label list \
    --repo "$repo" \
    --search "$label" \
    --limit 100 \
    --json name >"$labels_file" 2>/dev/null; then
    return 1
  fi
  jq -e --arg label "$label" 'type == "array" and any(.[]; (.name // "") == $label)' \
    "$labels_file" >/dev/null 2>&1
}

TMP_DIR=""
cleanup() {
  if [ -n "${TMP_DIR:-}" ]; then
    rm -f -- \
      "$TMP_DIR/issues.json" \
      "$TMP_DIR/labels.json" \
      "$TMP_DIR/body.md" \
      "$TMP_DIR/comment.md"
    rmdir -- "$TMP_DIR" 2>/dev/null || true
  fi
}

main() {
  local repo="${NIGHTLY_REPOSITORY:-}"
  local workflow_name="${NIGHTLY_WORKFLOW_NAME:-}"
  local run_url="${NIGHTLY_RUN_URL:-}"
  local commit_sha="${NIGHTLY_COMMIT_SHA:-}"
  local event_name="${NIGHTLY_EVENT_NAME:-}"
  local fixed_label="${NIGHTLY_ISSUE_LABEL-area:ci}"

  [ -n "$repo" ] || fail "NIGHTLY_REPOSITORY is required"
  printf '%s\n' "$repo" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' \
    || fail "invalid NIGHTLY_REPOSITORY"
  [ -n "$workflow_name" ] || fail "NIGHTLY_WORKFLOW_NAME is required"
  is_single_line "$workflow_name" || fail "NIGHTLY_WORKFLOW_NAME must be single-line"
  [ -n "$run_url" ] || fail "NIGHTLY_RUN_URL is required"
  is_single_line "$run_url" || fail "NIGHTLY_RUN_URL must be single-line"
  case "$run_url" in
    https://*) ;;
    *) fail "NIGHTLY_RUN_URL must start with https://" ;;
  esac
  [ -n "$commit_sha" ] || fail "NIGHTLY_COMMIT_SHA is required"
  is_single_line "$commit_sha" || fail "NIGHTLY_COMMIT_SHA must be single-line"

  if [ -n "$event_name" ]; then
    case "$event_name" in
      schedule|workflow_dispatch) ;;
      *)
        echo "[nightly-failure-issue] skip: unsupported event"
        exit 0
        ;;
    esac
  fi

  local failed_jobs=""
  failed_jobs="$(collect_failed_jobs)"
  if [ -z "$failed_jobs" ]; then
    echo "[nightly-failure-issue] skip: no failed jobs"
    exit 0
  fi

  command -v jq >/dev/null 2>&1 || fail "jq is required"
  command -v gh >/dev/null 2>&1 || fail "gh CLI is required"

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oort-nightly-issue.XXXXXX")"
  trap cleanup EXIT INT TERM

  local title_prefix="[nightly] ${workflow_name}"
  local title="[nightly] ${workflow_name} 실패"
  local existing_number=""
  existing_number="$(find_open_issue "$repo" "$title_prefix" "$fixed_label" "$TMP_DIR/issues.json")"

  if [ -n "$existing_number" ]; then
    printf '실행 주소: %s · 실패한 잡: %s\n' "$run_url" "$failed_jobs" >"$TMP_DIR/comment.md"
    gh_call issue comment "$existing_number" \
      --repo "$repo" \
      --body-file "$TMP_DIR/comment.md" >/dev/null
    echo "[nightly-failure-issue] commented on #${existing_number} (${workflow_name})"
    return 0
  fi

  printf '야간 워크플로 실패 알림\n\n- 워크플로: %s\n- 실행 주소: %s\n- 실패한 잡: %s\n- 커밋: %s\n' \
    "$workflow_name" "$run_url" "$failed_jobs" "$commit_sha" >"$TMP_DIR/body.md"

  if label_exists "$repo" "$fixed_label" "$TMP_DIR/labels.json"; then
    gh_call issue create \
      --repo "$repo" \
      --title "$title" \
      --body-file "$TMP_DIR/body.md" \
      --label "$fixed_label" >/dev/null
  else
    gh_call issue create \
      --repo "$repo" \
      --title "$title" \
      --body-file "$TMP_DIR/body.md" >/dev/null
  fi
  echo "[nightly-failure-issue] created issue (${workflow_name})"
}

main "$@"
