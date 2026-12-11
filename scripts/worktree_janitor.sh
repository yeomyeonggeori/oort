#!/usr/bin/env bash
# List and optionally remove stale git worktrees and branches left behind by
# momo goals.
#
# Companion to scripts/compose_janitor.sh (Docker compose stacks) and
# ~/.local/bin/momo-docker-reclaim.sh (machine-level Docker safety net).
# Runbook: docs/runbooks/local-resource-reclaim.md
#
# "Landed" means one of:
#   * the tip is an ancestor of origin/main, origin/track/engine or
#     origin/track/uxui (remote-tracking refs, never the local main/track/*), or
#   * a same-repository PR from that branch is MERGED and its head commit is
#     exactly the tip (squash merges; nothing was committed after the merge).
#
# One rule order is shared by worktrees, local branches and remote branches:
#   1. protected name (main, master, track/*, gh-pages, keep-list)   -> KEEP
#   2. an open PR from or into the branch                            -> HOLD
#   3. a merged PR whose head is the tip                             -> landed
#      (even when the goal issue is still open: a slice landed)
#   4. the goal issue <kind>/<number>-... is still open              -> HOLD
#   5. no issue number in the name (fix/foo, chore/release-x,
#      a detached worktree): ancestry alone never lands it            -> HOLD
#   6. ancestor of a landing base                                    -> landed
#   7. anything else (commits after a merged PR, no PR in the --since
#      window, gh unavailable)                                       -> HOLD
#
# Classification per worktree:
#   KEEP     — protected: primary/current worktree, main/track/* branches,
#              deploy*, keep-list.
#   RECLAIM  — landed and the tree is clean. Removed by --cleanup.
#   JUNK     — landed, dirty ONLY with junk (node_modules, .DS_Store, target/,
#              dist/, *.log). Removed only with --cleanup --include-junk-dirty.
#   HOLD     — not landed, carries real uncommitted work, state unknown, or
#              (with --cleanup) a process has its working directory inside
#              the worktree or the process check (lsof) is unavailable.
#              Never removed; listed for human triage.
# Branches (--branches: local branches with no worktree; --remote-branches:
# branches on origin) are RECLAIM when landed and HOLD otherwise; they are
# deleted only together with --cleanup. A remote branch is deleted only when
# its tip, read again with git ls-remote right before each delete push, is
# still the judged tip; a moved or vanished name is skipped.
#
# gh is called at most three times per run, whatever the number of worktrees
# and branches: the open PR list, the open issue list and — only when an
# undecided candidate remains after the gh-free ancestor check — the merged
# PR list since --since. A list that comes back at its limit fails the run.
#
# Worktree removal uses `git worktree remove` (never raw rm -rf); the branch
# ref survives unless --branches --cleanup later finds it landed.
set -euo pipefail

MODE="dry-run"
INCLUDE_JUNK=0
DO_BRANCHES=0
DO_REMOTE=0
ISSUE=""
SINCE=""
REMOTE="origin"
BASES="main track/engine track/uxui"
KEEP_GLOBS="${WORKTREE_JANITOR_KEEP:-deploy*}"
MERGED_LIMIT="${WORKTREE_JANITOR_GH_LIMIT:-1000}"
OPEN_LIMIT="${WORKTREE_JANITOR_OPEN_LIMIT:-3000}"

usage() {
  cat <<'EOF'
Usage: scripts/worktree_janitor.sh [--dry-run] [--cleanup] [--include-junk-dirty]
                                   [--issue N] [--branches] [--remote-branches]
                                   [--since YYYY-MM-DD]

Default is a dry-run report. --cleanup removes RECLAIM worktrees.
--include-junk-dirty also removes JUNK worktrees (untracked junk only).
--issue N            only worktrees/branches named <kind>/N-...
--branches           also report local branches that have no worktree;
                     with --cleanup, delete the landed ones.
--remote-branches    also report branches on origin (tips read live with
                     git ls-remote); with --cleanup, delete the landed ones.
--since DATE         window for the merged PR list (default: 30 days ago).
                     Non-ancestors with no merged PR in the window are kept.
WORKTREE_JANITOR_KEEP: colon-separated globs to protect, matched against
  worktree dir basenames and branch names (default: deploy*).
WORKTREE_JANITOR_GH_LIMIT (merged PRs, default 1000) and
WORKTREE_JANITOR_OPEN_LIMIT (open PRs/issues, default 3000): a list that
  reaches its limit fails the run instead of being silently truncated.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) MODE="dry-run"; shift ;;
    --cleanup) MODE="cleanup"; shift ;;
    --include-junk-dirty) INCLUDE_JUNK=1; shift ;;
    --branches) DO_BRANCHES=1; shift ;;
    --remote-branches) DO_REMOTE=1; shift ;;
    --issue)
      [ "$#" -ge 2 ] || { echo "--issue needs a number" >&2; exit 2; }
      ISSUE="$2"; shift 2 ;;
    --since)
      [ "$#" -ge 2 ] || { echo "--since needs a date (YYYY-MM-DD)" >&2; exit 2; }
      SINCE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

is_number() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }
if [ -n "$ISSUE" ] && { ! is_number "$ISSUE" || [ "$ISSUE" = "0" ]; }; then
  echo "--issue takes a positive issue number, got: $ISSUE" >&2; exit 2
fi
is_number "$MERGED_LIMIT" && [ "$MERGED_LIMIT" -gt 0 ] \
  || { echo "WORKTREE_JANITOR_GH_LIMIT must be a positive number" >&2; exit 2; }
is_number "$OPEN_LIMIT" && [ "$OPEN_LIMIT" -gt 0 ] \
  || { echo "WORKTREE_JANITOR_OPEN_LIMIT must be a positive number" >&2; exit 2; }
if [ -z "$SINCE" ]; then
  SINCE="$(date -u -v-30d +%Y-%m-%d 2>/dev/null || date -u -d '30 days ago' +%Y-%m-%d 2>/dev/null || true)"
  [ -n "$SINCE" ] || { echo "cannot compute the default --since; pass --since YYYY-MM-DD" >&2; exit 2; }
fi
case "$SINCE" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
  *) echo "--since takes YYYY-MM-DD, got: $SINCE" >&2; exit 2 ;;
esac

command -v git >/dev/null 2>&1 || { echo "missing git" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || { echo "missing jq" >&2; exit 1; }

REPO_ROOT="$(git rev-parse --show-toplevel)"
PRIMARY="$(git -C "$REPO_ROOT" worktree list --porcelain | awk '/^worktree /{if (!seen++) print $2}')"
CURRENT="$REPO_ROOT"

BASE_REFS=""
for b in $BASES; do
  if git -C "$REPO_ROOT" rev-parse --verify -q "refs/remotes/$REMOTE/$b^{commit}" >/dev/null; then
    BASE_REFS="$BASE_REFS $b"
  fi
done
[ -n "$BASE_REFS" ] || {
  echo "no $REMOTE/main or $REMOTE/track/* refs; run 'git fetch $REMOTE' first" >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/worktree-janitor.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
: >"$WORK/open_prs.tsv"; : >"$WORK/open_issues.txt"; : >"$WORK/merged.tsv"

GH_CALLS=0
OPEN_STATE=""    # "" = not loaded, ok, failed
MERGED_STATE=""

gh_list() { # $1 = output file; rest = gh arguments. One gh process per call.
  local out="$1"; shift
  GH_CALLS=$((GH_CALLS+1))
  command -v gh >/dev/null 2>&1 || return 1
  gh "$@" >"$out" 2>"$WORK/gh.err" || return 1
  jq -e 'type == "array"' "$out" >/dev/null 2>&1
}

fail_if_truncated() { # $1 = json file, $2 = limit, $3 = what, $4 = hint
  local n
  n="$(jq length "$1")"
  if [ "$n" -ge "$2" ]; then
    echo "worktree_janitor: $3 returned $n items, the limit ($2); the list may be truncated, so nothing is judged. $4" >&2
    exit 1
  fi
}

load_open() {
  [ -z "$OPEN_STATE" ] || return 0
  OPEN_STATE="failed"
  if ! gh_list "$WORK/open_prs.json" pr list --state open --limit "$OPEN_LIMIT" --json number,headRefName,baseRefName; then
    echo "warning: gh pr list failed or gh is unavailable; every candidate stays HOLD" >&2
    return 0
  fi
  fail_if_truncated "$WORK/open_prs.json" "$OPEN_LIMIT" "open PR list" "Raise WORKTREE_JANITOR_OPEN_LIMIT."
  if ! gh_list "$WORK/open_issues.json" issue list --state open --limit "$OPEN_LIMIT" --json number; then
    echo "warning: gh issue list failed; every candidate stays HOLD" >&2
    return 0
  fi
  fail_if_truncated "$WORK/open_issues.json" "$OPEN_LIMIT" "open issue list" "Raise WORKTREE_JANITOR_OPEN_LIMIT."
  # Both ends of an open PR are protected: deleting its base branch closes it.
  jq -r '.[] | ([.headRefName, (.number | tostring), "head"], [.baseRefName, (.number | tostring), "base"]) | @tsv' \
    "$WORK/open_prs.json" >"$WORK/open_prs.tsv"
  jq -r '.[] | .number | tostring' "$WORK/open_issues.json" >"$WORK/open_issues.txt"
  OPEN_STATE="ok"
}

load_merged() {
  [ -z "$MERGED_STATE" ] || return 0
  MERGED_STATE="failed"
  if ! gh_list "$WORK/merged.json" pr list --state merged --search "merged:>=$SINCE" \
       --limit "$MERGED_LIMIT" --json number,headRefName,headRefOid,isCrossRepository; then
    echo "warning: merged PR list failed; non-ancestors stay HOLD" >&2
    return 0
  fi
  fail_if_truncated "$WORK/merged.json" "$MERGED_LIMIT" "merged PR list since $SINCE" \
    "Pass a narrower window: a later --since date."
  jq -r '.[] | [.headRefName, .headRefOid, (.isCrossRepository | tostring), (.number | tostring)] | @tsv' \
    "$WORK/merged.json" >"$WORK/merged.tsv"
  MERGED_STATE="ok"
}

# Candidates: name<TAB>tip<TAB>ancestor-base-or-"-". Output, in input order:
# name<TAB>tip<TAB>LANDED|HOLD<TAB>reason. The rule order is the header's.
# shellcheck disable=SC2016
CLASSIFY_AWK='
BEGIN { FS = OFS = "\t" }
FILENAME == ARGV[1] {
  if ($1 != "" && (!($1 in openpr) || $3 == "head")) openpr[$1] = ($3 == "base" ? "base of open PR #" : "open PR #") $2
  next
}
FILENAME == ARGV[2] { if ($1 != "") openiss[$1] = 1; next }
FILENAME == ARGV[3] { if ($3 != "true") { attip[$1 SUBSEP $2] = $4; anypr[$1] = $4 }; next }
{
  name = $1; tip = $2; anc = $3; num = ""
  if (match(name, /^[a-z][a-z-]*\/[0-9]+-/)) {
    num = substr(name, RSTART, RLENGTH); sub(/^[a-z-]*\//, "", num); sub(/-$/, "", num)
  }
  if (mode == "need") {
    if (!(name in openpr) && (anc == "-" || num == "" || (num in openiss))) need = 1
    next
  }
  if (open_ok != "ok") { v = "HOLD"; r = "gh unavailable: open PRs and issues unknown" }
  else if (name in openpr) { v = "HOLD"; r = openpr[name] }
  else if (merged_ok == "ok" && ((name SUBSEP tip) in attip)) { v = "LANDED"; r = "PR #" attip[name SUBSEP tip] " merged at this tip" }
  else if (num != "" && (num in openiss)) { v = "HOLD"; r = "goal issue #" num " still open, no merged PR at this tip since " since }
  else if (num == "") { v = "HOLD"; r = "no issue number in the name: ancestry alone does not reclaim it" }
  else if (anc != "-") { v = "LANDED"; r = "ancestor of " remote "/" anc }
  else if (merged_ok != "ok") { v = "HOLD"; r = "not an ancestor; merged PR list unavailable" }
  else if (name in anypr) { v = "HOLD"; r = "tip differs from merged PR #" anypr[name] " head: commits after the merge" }
  else { v = "HOLD"; r = "outside --since " since ": not an ancestor and no merged PR in the window" }
  print name, tip, v, r
}
END { if (mode == "need") print need + 0 }
'

classify() { # $1 = candidates tsv, $2 = verdict tsv
  : >"$2"
  [ -s "$1" ] || return 0
  load_open
  if [ "$OPEN_STATE" = "ok" ]; then
    local need
    need="$(awk -v mode=need "$CLASSIFY_AWK" "$WORK/open_prs.tsv" "$WORK/open_issues.txt" "$WORK/merged.tsv" "$1")"
    if [ "$need" = "1" ]; then load_merged; fi
  fi
  awk -v mode=classify -v open_ok="$OPEN_STATE" -v merged_ok="$MERGED_STATE" -v since="$SINCE" -v remote="$REMOTE" \
    "$CLASSIFY_AWK" "$WORK/open_prs.tsv" "$WORK/open_issues.txt" "$WORK/merged.tsv" "$1" >"$2"
}

is_kept() { # $1 = worktree dir basename or branch name
  local glob
  IFS=':' read -ra globs <<<"$KEEP_GLOBS"
  for glob in "${globs[@]}"; do
    [ -n "$glob" ] || continue
    # shellcheck disable=SC2254
    case "$1" in $glob) return 0 ;; esac
  done
  return 1
}

protected_branch() { # $1 = branch name; 0 when no flag may ever delete it
  case "$1" in main|master|HEAD|gh-pages|track/*) return 0 ;; esac
  is_kept "$1"
}

in_issue() { # $1 = branch name; with --issue N, only <kind>/N-...
  [ -n "$ISSUE" ] || return 0
  local kind="${1%%/*}" rest="${1#*/}"
  [ "$kind" != "$1" ] || return 1
  case "$kind" in ''|*[!a-z-]*) return 1 ;; esac
  case "$rest" in "$ISSUE"-*) return 0 ;; esac
  return 1
}

ancestor_of() { # $1 = commit; prints the first landing base containing it, or "-"
  local b
  for b in $BASE_REFS; do
    if git -C "$REPO_ROOT" merge-base --is-ancestor "$1" "refs/remotes/$REMOTE/$b" 2>/dev/null; then
      echo "$b"; return 0
    fi
  done
  echo "-"
}

is_junk_path() { # untracked path considered disposable build/junk output
  case "$1" in
    *node_modules/*|*/node_modules|node_modules|*.DS_Store|target/*|*/target/*|dist/*|*/dist/*|*.log)
      return 0 ;;
    *) return 1 ;;
  esac
}

# Working directories of all processes, read with one lsof call into
# $WORK/cwds.tsv (pid<TAB>cwd). Returns 1 when lsof is missing, fails or
# reports nothing; the caller then removes nothing.
read_process_cwds() {
  : >"$WORK/cwds.tsv"
  command -v lsof >/dev/null 2>&1 || return 1
  lsof -n -P -w -d cwd -Fpn >"$WORK/cwds.raw" 2>/dev/null || return 1
  awk '/^p/ { pid = substr($0, 2) } /^n/ { print pid "\t" substr($0, 2) }' "$WORK/cwds.raw" >"$WORK/cwds.tsv"
  [ -s "$WORK/cwds.tsv" ]
}

pid_inside() { # $1 = resolved dir; prints the first pid whose cwd is $1 or below it
  D="$1" awk 'BEGIN { FS = "\t"; d = ENVIRON["D"] } $2 == d || index($2, d "/") == 1 { print $1; exit }' \
    "$WORK/cwds.tsv"
}

checked_out_branches() {
  git -C "$REPO_ROOT" worktree list --porcelain \
    | awk '/^branch refs\/heads\//{ sub(/^branch refs\/heads\//, ""); print }' >"$WORK/checked_out.txt"
}

# Joins name<TAB>tip with the first base that contains it: $1 = all, $2 = merged map.
join_ancestors() {
  awk 'BEGIN { FS = OFS = "\t" }
       FNR == NR { if (!(($1 SUBSEP $2) in a)) a[$1 SUBSEP $2] = $3; next }
       { print $1, $2, ((($1 SUBSEP $2) in a) ? a[$1 SUBSEP $2] : "-") }' "$2" "$1"
}

echo "landing bases:$(for b in $BASE_REFS; do printf ' %s/%s' "$REMOTE" "$b"; done) (remote-tracking refs as of the last fetch); merged PR window: since $SINCE"
[ -z "$ISSUE" ] || echo "issue filter: <kind>/$ISSUE-..."

# --------------------------------------------------------------------------
# Worktrees
# --------------------------------------------------------------------------
wt_reclaim=0 wt_junk=0 wt_hold=0 wt_keep=0 wt_busy=0 removed=0
: >"$WORK/wt.tsv"; : >"$WORK/wt.cands"
while read -r dir; do
  [ "$dir" = "$PRIMARY" ] && continue
  [ -d "$dir" ] || continue
  branch="$(git -C "$dir" branch --show-current 2>/dev/null || true)"
  in_issue "$branch" || continue
  head="$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)"
  size="$(du -sh "$dir" 2>/dev/null | cut -f1)"

  # Dirty split: tracked modifications/staged vs untracked, junk vs real.
  tracked_dirty=0 real_untracked=0 junk_untracked=0
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    status="${line:0:2}" path="${line:3}"
    if [ "$status" = "??" ]; then
      if is_junk_path "$path"; then junk_untracked=$((junk_untracked+1)); else real_untracked=$((real_untracked+1)); fi
    else
      tracked_dirty=$((tracked_dirty+1))
    fi
  done < <(git -C "$dir" status --porcelain 2>/dev/null)

  pre=""
  if [ "$dir" = "$CURRENT" ]; then pre="current worktree"
  elif [ -n "$branch" ] && protected_branch "$branch"; then pre="protected branch"
  elif is_kept "$(basename "$dir")"; then pre="keep-list"
  elif [ -z "$head" ]; then pre="!no HEAD"
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$dir" "${branch:-(detached)}" "${head:--}" "${size:-?}" \
    "$tracked_dirty" "$real_untracked" "$junk_untracked" "${pre:--}" >>"$WORK/wt.tsv"
  if [ -z "$pre" ]; then
    printf '%s\t%s\t%s\n' "${branch:-(detached)}" "$head" "$(ancestor_of "$head")" >>"$WORK/wt.cands"
  fi
done < <(git -C "$REPO_ROOT" worktree list --porcelain | awk '/^worktree /{print $2}')

classify "$WORK/wt.cands" "$WORK/wt.verdict"

echo "== worktrees =="
printf '%-8s %-7s %-6s %s\n' CLASS SIZE DIRTY WORKTREE
exec 3<"$WORK/wt.verdict"
while IFS=$'\t' read -r dir branch head size td ru ju pre; do
  if [ "$pre" != "-" ]; then
    case "$pre" in
      '!'*) class="HOLD" reason="${pre#!}" ;;
      *) class="KEEP" reason="$pre" ;;
    esac
  else
    IFS=$'\t' read -r _vname _vtip verdict vreason <&3
    if [ "$verdict" = "LANDED" ]; then
      if [ "$td" -eq 0 ] && [ "$ru" -eq 0 ]; then
        if [ "$ju" -eq 0 ]; then class="RECLAIM" reason="landed, clean ($vreason)"
        else class="JUNK" reason="landed, junk-only dirt ($vreason)"; fi
      else
        class="HOLD" reason="landed but has real uncommitted work — triage by hand"
      fi
    else
      class="HOLD" reason="$vreason"
    fi
  fi
  # Right before a removal: never remove a worktree that a process works in.
  # One lsof read of every process's cwd; any failure keeps the worktree.
  if [ "$MODE" = "cleanup" ] && { [ "$class" = "RECLAIM" ] || { [ "$class" = "JUNK" ] && [ "$INCLUDE_JUNK" -eq 1 ]; }; }; then
    real_dir="$(cd "$dir" 2>/dev/null && pwd -P || true)"
    if read_process_cwds; then cwds_ok=1; else cwds_ok=0; fi
    if [ -z "$real_dir" ] || [ "$cwds_ok" -eq 0 ]; then
      class="HOLD" reason="process check unavailable (lsof missing or failed) — not removed"
      wt_busy=$((wt_busy+1))
    else
      busy="$(pid_inside "$real_dir")"
      if [ -n "$busy" ]; then
        class="HOLD" reason="in use: process $busy has its working directory inside — skipped"
        wt_busy=$((wt_busy+1))
      fi
    fi
  fi
  case "$class" in
    RECLAIM) wt_reclaim=$((wt_reclaim+1)) ;; JUNK) wt_junk=$((wt_junk+1)) ;;
    HOLD) wt_hold=$((wt_hold+1)) ;; KEEP) wt_keep=$((wt_keep+1)) ;;
  esac
  printf '%-8s %-7s %-6s %s  [%s] %s\n' "$class" "$size" "$td/$ru/$ju" "$dir" "$branch" "$reason"

  if [ "$MODE" = "cleanup" ]; then
    if [ "$class" = "RECLAIM" ]; then
      git -C "$REPO_ROOT" worktree remove "$dir" && removed=$((removed+1))
    elif [ "$class" = "JUNK" ] && [ "$INCLUDE_JUNK" -eq 1 ]; then
      git -C "$REPO_ROOT" worktree remove --force "$dir" && removed=$((removed+1))
    fi
  fi
done <"$WORK/wt.tsv"
exec 3<&-
[ "$MODE" != "cleanup" ] || git -C "$REPO_ROOT" worktree prune

# --------------------------------------------------------------------------
# Local branches with no worktree
# --------------------------------------------------------------------------
lb_reclaim=0 lb_hold=0 lb_deleted=0
if [ "$DO_BRANCHES" -eq 1 ]; then
  checked_out_branches
  git -C "$REPO_ROOT" for-each-ref refs/heads --format='%(refname:strip=2)%09%(objectname)' >"$WORK/lb.all"
  : >"$WORK/lb.anc"
  for b in $BASE_REFS; do
    git -C "$REPO_ROOT" for-each-ref --merged="refs/remotes/$REMOTE/$b" \
      --format="%(refname:strip=2)%09%(objectname)%09$b" refs/heads >>"$WORK/lb.anc"
  done
  : >"$WORK/lb.sel"
  while IFS=$'\t' read -r name tip; do
    protected_branch "$name" && continue
    in_issue "$name" || continue
    grep -qxF -- "$name" "$WORK/checked_out.txt" && continue
    printf '%s\t%s\n' "$name" "$tip" >>"$WORK/lb.sel"
  done <"$WORK/lb.all"
  join_ancestors "$WORK/lb.sel" "$WORK/lb.anc" >"$WORK/lb.cands"
  classify "$WORK/lb.cands" "$WORK/lb.verdict"

  echo "== local branches without a worktree =="
  printf '%-8s %-10s %s\n' CLASS TIP BRANCH
  while IFS=$'\t' read -r name tip verdict reason; do
    if [ "$verdict" = "LANDED" ]; then class="RECLAIM"; lb_reclaim=$((lb_reclaim+1))
    else class="HOLD"; lb_hold=$((lb_hold+1)); fi
    printf '%-8s %-10s %s  %s\n' "$class" "${tip:0:10}" "$name" "$reason"
    if [ "$MODE" = "cleanup" ] && [ "$class" = "RECLAIM" ]; then
      # Compare-and-delete: only if the ref still points at the judged tip.
      if git -C "$REPO_ROOT" update-ref -d "refs/heads/$name" "$tip"; then
        git -C "$REPO_ROOT" config --remove-section "branch.$name" 2>/dev/null || true
        lb_deleted=$((lb_deleted+1))
      fi
    fi
  done <"$WORK/lb.verdict"
fi

# --------------------------------------------------------------------------
# Remote branches (tips read live; a stale remote-tracking ref never decides)
# --------------------------------------------------------------------------
rb_reclaim=0 rb_hold=0 rb_deleted=0 rb_skipped=0

# Deletes one batch file of name<TAB>judged-tip lines. The heads are read
# again right before the push; a name whose live tip is no longer the judged
# tip (moved or gone) is skipped. No force of any kind; refs/heads/ prefix so
# a tag with the same name is never matched.
delete_remote_batch() {
  local name tip now
  local refs=()
  if ! git -C "$REPO_ROOT" ls-remote --heads "$REMOTE" >"$WORK/ls.now"; then
    echo "warning: re-reading $REMOTE heads failed; this batch is not deleted" >&2
    return 0
  fi
  awk 'BEGIN { FS = OFS = "\t" }
       FNR == NR { live[$2] = $1; next }
       { r = "refs/heads/" $1; print $1, $2, ((r in live) ? live[r] : "gone") }' "$WORK/ls.now" "$1" >"$WORK/rb.recheck"
  while IFS=$'\t' read -r name tip now; do
    if [ "$now" != "$tip" ]; then
      printf '%-8s %-10s %s  tip changed since the judgment (now %s) — skipped\n' SKIP "${tip:0:10}" "$name" "${now:0:10}"
      rb_skipped=$((rb_skipped+1))
      continue
    fi
    refs+=("refs/heads/$name")
  done <"$WORK/rb.recheck"
  [ "${#refs[@]}" -gt 0 ] || return 0
  if git -C "$REPO_ROOT" push "$REMOTE" --delete "${refs[@]}"; then
    rb_deleted=$((rb_deleted+${#refs[@]}))
  fi
}
if [ "$DO_REMOTE" -eq 1 ]; then
  checked_out_branches
  git -C "$REPO_ROOT" ls-remote --heads "$REMOTE" >"$WORK/ls.raw" \
    || { echo "cannot list $REMOTE heads (git ls-remote failed); nothing judged" >&2; exit 1; }
  awk 'BEGIN { OFS = "\t" } { n = $2; sub(/^refs\/heads\//, "", n); print n, $1 }' "$WORK/ls.raw" >"$WORK/rb.all"
  : >"$WORK/rb.anc"
  for b in $BASE_REFS; do
    git -C "$REPO_ROOT" for-each-ref --merged="refs/remotes/$REMOTE/$b" \
      --format="%(refname:strip=3)%09%(objectname)%09$b" "refs/remotes/$REMOTE" >>"$WORK/rb.anc"
  done
  : >"$WORK/rb.sel"; : >"$WORK/rb.pre"
  while IFS=$'\t' read -r name tip; do
    protected_branch "$name" && continue
    in_issue "$name" || continue
    if grep -qxF -- "$name" "$WORK/checked_out.txt"; then
      printf '%s\t%s\tHOLD\tchecked out in a local worktree\n' "$name" "$tip" >>"$WORK/rb.pre"
      continue
    fi
    printf '%s\t%s\n' "$name" "$tip" >>"$WORK/rb.sel"
  done <"$WORK/rb.all"
  join_ancestors "$WORK/rb.sel" "$WORK/rb.anc" >"$WORK/rb.joined"
  # A live tip that differs from the remote-tracking ref was not in the
  # --merged map; decide it here, or hold it when the commit is not local.
  : >"$WORK/rb.cands"
  while IFS=$'\t' read -r name tip anc; do
    if [ "$anc" = "-" ]; then
      tracked="$(git -C "$REPO_ROOT" rev-parse -q --verify "refs/remotes/$REMOTE/$name" 2>/dev/null || true)"
      if [ "$tracked" != "$tip" ]; then
        if ! git -C "$REPO_ROOT" cat-file -e "$tip^{commit}" 2>/dev/null; then
          printf '%s\t%s\tHOLD\tremote tip not fetched locally (git fetch %s first)\n' "$name" "$tip" "$REMOTE" >>"$WORK/rb.pre"
          continue
        fi
        anc="$(ancestor_of "$tip")"
      fi
    fi
    printf '%s\t%s\t%s\n' "$name" "$tip" "$anc" >>"$WORK/rb.cands"
  done <"$WORK/rb.joined"
  classify "$WORK/rb.cands" "$WORK/rb.verdict"

  echo "== remote branches on $REMOTE =="
  printf '%-8s %-10s %s\n' CLASS TIP BRANCH
  : >"$WORK/rb.delete"
  while IFS=$'\t' read -r name tip verdict reason; do
    if [ "$verdict" = "LANDED" ]; then
      class="RECLAIM"; rb_reclaim=$((rb_reclaim+1))
      printf '%s\t%s\n' "$name" "$tip" >>"$WORK/rb.delete"
    else class="HOLD"; rb_hold=$((rb_hold+1)); fi
    printf '%-8s %-10s %s  %s\n' "$class" "${tip:0:10}" "$name" "$reason"
  done < <(cat "$WORK/rb.pre" "$WORK/rb.verdict")
  if [ "$MODE" = "cleanup" ] && [ -s "$WORK/rb.delete" ]; then
    : >"$WORK/rb.batch"; n=0
    while IFS= read -r line; do
      printf '%s\n' "$line" >>"$WORK/rb.batch"; n=$((n+1))
      if [ "$n" -ge 50 ]; then delete_remote_batch "$WORK/rb.batch"; : >"$WORK/rb.batch"; n=0; fi
    done <"$WORK/rb.delete"
    [ "$n" -eq 0 ] || delete_remote_batch "$WORK/rb.batch"
  fi
fi

summary="summary: worktrees reclaim=$wt_reclaim junk=$wt_junk hold=$wt_hold keep=$wt_keep"
[ "$DO_BRANCHES" -eq 0 ] || summary="$summary; local branches reclaim=$lb_reclaim hold=$lb_hold"
[ "$DO_REMOTE" -eq 0 ] || summary="$summary; remote branches reclaim=$rb_reclaim hold=$rb_hold"
echo "$summary; gh calls=$GH_CALLS"
if [ "$MODE" = "cleanup" ]; then
  echo "removed worktrees=$removed (in use or unchecked, kept=$wt_busy) deleted local branches=$lb_deleted deleted remote branches=$rb_deleted (tip changed, skipped=$rb_skipped) (DIRTY column = tracked/real-untracked/junk-untracked)"
else
  echo "dry-run only. Re-run with --cleanup to remove RECLAIM (add --include-junk-dirty for JUNK)."
fi
