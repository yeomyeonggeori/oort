#!/usr/bin/env bash
# Open or update (comment on) a single tracking issue when a nightly workflow fails (#6382).
#
# All inputs arrive via environment variables (no shell interpolation of workflow contexts).
# Issue body contains strictly: workflow name, run URL, failed job name(s), and commit SHA.
# Never reads or appends job logs, arbitrary environment variables, or secrets.
# Compatible with bash 3.2 (macOS) and GNU bash (Linux runners).
#
# Track-push mode (#6809, `.github/workflows/track-push-ci.yml`): only when NIGHTLY_MODE=track-push
# AND NIGHTLY_EVENT_NAME=push. One issue per track ("[track-ci] <track> 빨강"); a red run opens it or
# comments on the open bot-authored one, a green run comments "복구됨" once on the open one (skipped
# when the last bot comment is already a recovery). Body/comments carry only commit, failed job
# names (read from this run's jobs API), and run URL. Without NIGHTLY_MODE the push event is skipped
# exactly as before.
#
# Track PG nightly mode (#7245): NIGHTLY_MODE=track-pg — see track_pg_main below.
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
      "$TMP_DIR/jobs.json" \
      "$TMP_DIR/comments.json" \
      "$TMP_DIR/body.md" \
      "$TMP_DIR/comment.md" \
      "$TMP_DIR/jobs.tsv" \
      "$TMP_DIR/log.txt"
    rmdir -- "$TMP_DIR" 2>/dev/null || true
  fi
}

# ── Track-push mode (#6809) ───────────────────────────────────────────────────
TRACK_PUSH_RECOVERED_MARK="복구됨"
TRACK_PUSH_JOBS_FALLBACK="(잡 이름을 읽지 못했어요 — 실행 링크에서 확인해 주세요)"

is_positive_int() {
  case "$1" in
    ''|0*|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

# Failed job names of this run attempt, comma-joined, one line. Never fails the script:
# an unreadable job list still alarms, with a fixed fallback text instead of names.
track_failed_job_names() {
  local repo="$1" run_id="$2" attempt="$3" out_file="$4" names=""
  if gh_call api --paginate --slurp \
    "repos/${repo}/actions/runs/${run_id}/attempts/${attempt}/jobs?per_page=100" \
    >"$out_file" 2>/dev/null; then
    names="$(jq -r '
      [ .[]? | objects | (.jobs // [])[]?
        | select(type == "object" and .conclusion == "failure" and (.name | type == "string"))
        | .name | gsub("[\\r\\n]+"; " ") ]
      | unique | join(", ")
    ' "$out_file" 2>/dev/null || true)"
  fi
  [ -n "$names" ] || names="$TRACK_PUSH_JOBS_FALLBACK"
  printf '%s' "$names"
}

# True (exit 0) only when the newest comment written by the workflow bot is a recovery
# comment. Human comments are ignored. An unreadable comment list fails closed.
last_bot_comment_is_recovery() {
  local repo="$1" number="$2" out_file="$3"
  if ! gh_call api --paginate --slurp \
    "repos/${repo}/issues/${number}/comments?per_page=100" >"$out_file"; then
    fail "gh api issue comments failed"
  fi
  jq -e 'type == "array" and all(.[]; type == "array")' "$out_file" >/dev/null 2>&1 \
    || fail "issue comments returned malformed JSON"
  jq -e \
    --arg mark "$TRACK_PUSH_RECOVERED_MARK" \
    --argjson allowed_authors "$ALLOWED_BOT_AUTHOR_LOGINS_JSON" '
    [ .[][]
      | select(type == "object" and (.body | type == "string"))
      | select(
          (.user | type == "object")
          and (.user.login | type == "string")
          and ((.user.login) as $login | ($allowed_authors | index($login)) != null)
        )
    ]
    | (last // null)
    | . != null and (.body | startswith($mark))
  ' "$out_file" >/dev/null 2>&1
}

track_push_main() {
  local repo="$1" run_url="$2" commit_sha="$3"
  local branch="${NIGHTLY_BRANCH:-}"
  local result="${NIGHTLY_RUN_RESULT:-}"
  local run_id="${NIGHTLY_RUN_ID:-}"
  local attempt="${NIGHTLY_RUN_ATTEMPT:-}"
  local fixed_label="${NIGHTLY_ISSUE_LABEL-area:ci}"

  case "$branch" in
    track/engine|track/uxui) ;;
    *) fail "NIGHTLY_BRANCH must be track/engine or track/uxui" ;;
  esac
  case "$commit_sha" in
    *[!0-9a-f]*) fail "NIGHTLY_COMMIT_SHA must be a 40-hex commit" ;;
  esac
  [ "${#commit_sha}" -eq 40 ] || fail "NIGHTLY_COMMIT_SHA must be a 40-hex commit"
  is_positive_int "$run_id" || fail "NIGHTLY_RUN_ID must be a positive integer"
  is_positive_int "$attempt" || fail "NIGHTLY_RUN_ATTEMPT must be a positive integer"

  case "$result" in
    success|failure) ;;
    *)
      echo "[nightly-failure-issue] skip: track run result is not success/failure"
      exit 0
      ;;
  esac

  command -v jq >/dev/null 2>&1 || fail "jq is required"
  command -v gh >/dev/null 2>&1 || fail "gh CLI is required"

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oort-nightly-issue.XXXXXX")"
  trap cleanup EXIT INT TERM

  local title_prefix="[track-ci] ${branch}"
  local title="${title_prefix} 빨강"
  local existing_number=""
  existing_number="$(find_open_issue "$repo" "$title_prefix" "$fixed_label" "$TMP_DIR/issues.json")"

  if [ "$result" = "success" ]; then
    if [ -z "$existing_number" ]; then
      echo "[nightly-failure-issue] skip: green and no open track issue (${branch})"
      return 0
    fi
    if last_bot_comment_is_recovery "$repo" "$existing_number" "$TMP_DIR/comments.json"; then
      echo "[nightly-failure-issue] skip: #${existing_number} already marked recovered (${branch})"
      return 0
    fi
    printf '%s · 커밋: %s · 실행: %s\n' "$TRACK_PUSH_RECOVERED_MARK" "$commit_sha" "$run_url" \
      >"$TMP_DIR/comment.md"
    gh_call issue comment "$existing_number" \
      --repo "$repo" \
      --body-file "$TMP_DIR/comment.md" >/dev/null
    echo "[nightly-failure-issue] recovered #${existing_number} (${branch})"
    return 0
  fi

  local failed_jobs=""
  failed_jobs="$(track_failed_job_names "$repo" "$run_id" "$attempt" "$TMP_DIR/jobs.json")"

  if [ -n "$existing_number" ]; then
    printf '빨강 · 커밋: %s · 깨진 줄: %s · 실행: %s\n' "$commit_sha" "$failed_jobs" "$run_url" \
      >"$TMP_DIR/comment.md"
    gh_call issue comment "$existing_number" \
      --repo "$repo" \
      --body-file "$TMP_DIR/comment.md" >/dev/null
    echo "[nightly-failure-issue] commented on #${existing_number} (${branch})"
    return 0
  fi

  printf '트랙 push 확인 빨강\n\n- 커밋: %s\n- 깨진 줄: %s\n- 실행: %s\n' \
    "$commit_sha" "$failed_jobs" "$run_url" >"$TMP_DIR/body.md"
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
  echo "[nightly-failure-issue] created track issue (${branch})"
}

# ── Track PG nightly mode (#7245, `.github/workflows/track-pg-nightly.yml`) ─────────
# Only when NIGHTLY_MODE=track-pg AND the event is schedule/workflow_dispatch. The test jobs run track code
# and then no action at all, so nothing is handed over by files: this reads the jobs of this run attempt
# (actions: read) — track and shard come from the job name the workflow sets ("트랙 PG 시험 전량 (<track> ·
# 조각 <n>/<total>)"), the verdict from the job conclusion, and failed test names from that job's own log
# (lines ending in "TRACK_PG_FAILED=<pkg/target::test>"). NIGHTLY_RUN_RESULT is the test jobs' aggregate
# result (cancelled/skipped -> nothing), NIGHTLY_TRACKS the tracks this run tested, NIGHTLY_ENGINE_SHA /
# NIGHTLY_UXUI_SHA the commits the run pinned. Per track: any shard job not success -> red; when the run
# failed, a shard with no job is red too; every shard (1..NIGHTLY_SHARD_TOTAL) success -> green; otherwise
# nothing. One issue
# per track ("[track-pg] <track> 빨강"). A red whose failing-test set matches the last bot note on the
# open issue (fingerprint line) is not written again; a changed set comments once; green comments
# "복구됨" and closes it. Test names are kept only when they match a fixed charset; at most 30 are listed.
TRACK_PG_MARK="지문:"
TRACK_PG_MAX_NAMES=30

# Last fingerprint the workflow bot wrote on the issue (newest bot comment, else the issue body).
track_pg_last_fingerprint() {
  local repo="$1" number="$2" out_file="$3" body=""
  if ! gh_call api --paginate --slurp "repos/${repo}/issues/${number}/comments?per_page=100" >"$out_file"; then
    fail "gh api issue comments failed"
  fi
  jq -e 'type == "array" and all(.[]; type == "array")' "$out_file" >/dev/null 2>&1 \
    || fail "issue comments returned malformed JSON"
  body="$(jq -r --argjson allowed_authors "$ALLOWED_BOT_AUTHOR_LOGINS_JSON" '
    [ .[][] | select(type == "object" and (.body | type == "string"))
      | select((.user.login? | type == "string") and ((.user.login) as $l | ($allowed_authors | index($l)) != null)) ]
    | (last // {body: ""}) | .body' "$out_file")"
  if [ -z "$body" ]; then
    gh_call api "repos/${repo}/issues/${number}" >"$out_file" || fail "gh api issue failed"
    body="$(jq -r '.body // ""' "$out_file" 2>/dev/null || true)"
  fi
  printf '%s\n' "$body" | sed -n "s/^.*${TRACK_PG_MARK} \\([0-9a-z-]*\\).*$/\\1/p" | tail -n 1
}

track_pg_one() {
  local repo="$1" run_url="$2" jobs_tsv="$3" total="$4" track="$5" fixed_label="$6" result="$7" sha="$8"
  local jtrack shard jtotal conclusion id seen=0 red=0 names="" shards=" " missing="" k
  while IFS="$(printf '\t')" read -r jtrack shard jtotal conclusion id; do
    [ "$jtrack" = "$track" ] || continue
    [ "$jtotal" = "$total" ] || fail "a shard job of $track was split into $jtotal, not $total"
    is_positive_int "$shard" && [ "$shard" -le "$total" ] || fail "a shard job of $track has a bad shard: $shard"
    is_positive_int "$id" || fail "a shard job of $track has a bad job id"
    case "$shards" in *" $shard "*) fail "shard $shard of $track reported twice" ;; esac
    shards="${shards}${shard} "
    seen=$((seen + 1))
    if [ "$conclusion" != success ]; then
      red=1
      if gh_call api "repos/${repo}/actions/jobs/${id}/logs" >"$TMP_DIR/log.txt" 2>/dev/null; then
        names="$(printf '%s\n%s\n' "$names" "$(tr -d '\r' <"$TMP_DIR/log.txt" | sed -nE 's/^.*TRACK_PG_FAILED=([^ ]*)$/\1/p' \
          | grep -E '^[A-Za-z0-9_:/.-]{1,200}$' || true)")"
      fi
    fi
  done <"$jobs_tsv"
  if [ "$result" = failure ]; then
    k=1
    while [ "$k" -le "$total" ]; do
      case "$shards" in *" $k "*) ;; *) missing="${missing:+$missing, }$k"; red=1 ;; esac
      k=$((k + 1))
    done
  fi
  names="$(printf '%s\n' "$names" | awk 'NF' | LC_ALL=C sort -u)"
  local count=0 shown="" fp="" title_prefix="[track-pg] ${track}" existing=""
  [ -z "$names" ] || count="$(printf '%s\n' "$names" | wc -l | tr -d ' ')"
  existing="$(find_open_issue "$repo" "$title_prefix" "$fixed_label" "$TMP_DIR/issues.json")"

  if [ "$red" -eq 0 ]; then
    if [ "$seen" -ne "$total" ]; then
      echo "[nightly-failure-issue] skip: ${track} has ${seen}/${total} shards and no red"
      return 0
    fi
    [ -n "$existing" ] || { echo "[nightly-failure-issue] skip: ${track} green and no open issue"; return 0; }
    printf '%s · 커밋: %s · 실행: %s\n' "$TRACK_PUSH_RECOVERED_MARK" "$sha" "$run_url" >"$TMP_DIR/comment.md"
    gh_call issue comment "$existing" --repo "$repo" --body-file "$TMP_DIR/comment.md" >/dev/null
    gh_call issue close "$existing" --repo "$repo" >/dev/null
    echo "[nightly-failure-issue] recovered and closed #${existing} (${track})"
    return 0
  fi

  if [ "$count" -eq 0 ]; then
    shown="(시험 이름을 읽지 못했어요 — 사전 단계 · 컴파일 실패일 수 있어요. 실행 링크에서 확인해 주세요)"
  else
    shown="$(printf '%s\n' "$names" | head -n "$TRACK_PG_MAX_NAMES" | awk '{printf "%s`%s`", (NR > 1 ? ", " : ""), $0}')"
    [ "$count" -le "$TRACK_PG_MAX_NAMES" ] || shown="${shown} 외 $((count - TRACK_PG_MAX_NAMES))개"
  fi
  [ -z "$missing" ] || shown="${shown} · 결과가 없는 조각: ${missing}"
  if [ "$count" -eq 0 ] && [ -z "$missing" ]; then
    fp="none"
  else
    fp="$(printf '%s\nmissing=%s\n' "$names" "$missing" | cksum | awk '{print $1 "-" $2}')"
  fi
  if [ -n "$existing" ]; then
    if [ "$(track_pg_last_fingerprint "$repo" "$existing" "$TMP_DIR/comments.json")" = "$fp" ]; then
      echo "[nightly-failure-issue] skip: #${existing} already has this red (${track})"
      return 0
    fi
    printf '빨강 · 커밋: %s · 실패한 시험(%s): %s · 실행: %s · %s %s\n' "$sha" "$count" "$shown" "$run_url" "$TRACK_PG_MARK" "$fp" \
      >"$TMP_DIR/comment.md"
    gh_call issue comment "$existing" --repo "$repo" --body-file "$TMP_DIR/comment.md" >/dev/null
    echo "[nightly-failure-issue] commented on #${existing} (${track})"
    return 0
  fi
  printf '트랙 PG 시험 전량 빨강\n\n- 트랙: %s\n- 커밋: %s\n- 실패한 시험(%s): %s\n- 실행: %s\n- %s %s\n' \
    "$track" "$sha" "$count" "$shown" "$run_url" "$TRACK_PG_MARK" "$fp" >"$TMP_DIR/body.md"
  if label_exists "$repo" "$fixed_label" "$TMP_DIR/labels.json"; then
    gh_call issue create --repo "$repo" --title "${title_prefix} 빨강" --body-file "$TMP_DIR/body.md" --label "$fixed_label" >/dev/null
  else
    gh_call issue create --repo "$repo" --title "${title_prefix} 빨강" --body-file "$TMP_DIR/body.md" >/dev/null
  fi
  echo "[nightly-failure-issue] created track-pg issue (${track})"
}

track_pg_main() {
  local repo="$1" run_url="$2"
  local total="${NIGHTLY_SHARD_TOTAL:-}" fixed_label="${NIGHTLY_ISSUE_LABEL-area:ci}" track sha
  local result="${NIGHTLY_RUN_RESULT:-}" tracks="${NIGHTLY_TRACKS:-}" run_id="${NIGHTLY_RUN_ID:-}" attempt="${NIGHTLY_RUN_ATTEMPT:-}"
  case "$result" in
    success|failure) ;;
    *)
      echo "[nightly-failure-issue] skip: track-pg run result is not success/failure"
      exit 0
      ;;
  esac
  case "$tracks" in
    "track/engine"|"track/uxui"|"track/engine track/uxui") ;;
    *) fail "NIGHTLY_TRACKS must be track/engine, track/uxui or both" ;;
  esac
  is_positive_int "$run_id" || fail "NIGHTLY_RUN_ID must be a positive integer"
  is_positive_int "$attempt" || fail "NIGHTLY_RUN_ATTEMPT must be a positive integer"
  is_positive_int "$total" || fail "NIGHTLY_SHARD_TOTAL must be a positive integer"
  for track in $tracks; do
    if [ "$track" = track/engine ]; then sha="${NIGHTLY_ENGINE_SHA:-}"; else sha="${NIGHTLY_UXUI_SHA:-}"; fi
    printf '%s' "$sha" | grep -Eq '^[0-9a-f]{40}$' || fail "pinned commit of $track must be a 40-hex commit"
  done
  command -v jq >/dev/null 2>&1 || fail "jq is required"
  command -v gh >/dev/null 2>&1 || fail "gh CLI is required"
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oort-nightly-issue.XXXXXX")"
  trap cleanup EXIT INT TERM
  # Shard jobs of this attempt: <track>\t<shard>\t<total>\t<conclusion>\t<job id>. Other jobs (plan, notify) are ignored.
  gh_call api --paginate --slurp "repos/${repo}/actions/runs/${run_id}/attempts/${attempt}/jobs?per_page=100" \
    >"$TMP_DIR/jobs.json" || fail "gh api run jobs failed"
  jq -r '
    [ .[]? | objects | (.jobs // [])[]? | select(type == "object" and (.name | type == "string")) ]
    | .[] | (.name | capture("^트랙 PG 시험 전량 \\((?<t>track/(engine|uxui)) · 조각 (?<s>[0-9]+)/(?<n>[0-9]+)\\)$")?) as $m
    | select($m != null)
    | [$m.t, $m.s, $m.n, (.conclusion // "none" | tostring | if . == "" then "none" else . end), (.id | tostring)] | @tsv' "$TMP_DIR/jobs.json" >"$TMP_DIR/jobs.tsv" \
    || fail "run jobs returned malformed JSON"
  for track in $tracks; do
    if [ "$track" = track/engine ]; then sha="$NIGHTLY_ENGINE_SHA"; else sha="$NIGHTLY_UXUI_SHA"; fi
    track_pg_one "$repo" "$run_url" "$TMP_DIR/jobs.tsv" "$total" "$track" "$fixed_label" "$result" "$sha"
  done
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

  case "${NIGHTLY_MODE:-}" in
    '') ;;
    track-push)
      if [ "$event_name" != "push" ]; then
        echo "[nightly-failure-issue] skip: track-push mode needs the push event"
        exit 0
      fi
      track_push_main "$repo" "$run_url" "$commit_sha"
      return 0
      ;;
    track-pg)
      case "$event_name" in
        schedule|workflow_dispatch) ;;
        *)
          echo "[nightly-failure-issue] skip: track-pg mode needs schedule or workflow_dispatch"
          exit 0
          ;;
      esac
      track_pg_main "$repo" "$run_url"
      return 0
      ;;
    *) fail "unknown NIGHTLY_MODE" ;;
  esac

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
