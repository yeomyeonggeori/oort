#!/usr/bin/env sh
# Hand out migration numbers when a lane starts, and fix a collision by renaming
# one file (#6827).
#
# Usage (run from inside the repository's work tree):
#   migration_number.sh reserve BRANCH TTL_SECONDS [options]
#   migration_number.sh cancel BRANCH [options]
#   migration_number.sh next          [options]
#   migration_number.sh check BRANCH  [options]
#   migration_number.sh move OLD NEW  [options]
#
#   reserve  Hold one number per branch in this clone's shared queue.
#            A retry returns the same number without extending the lease.
#   cancel   Release only this branch's local hold (never an open PR).
#   next   Preview the next free number (stdout, NNN): one above the largest of
#          the target track's migrations and every migration number an open PR
#          into that track adds, including live reservations. Read only.
#   check  Answer whether the migrations BRANCH adds (names the track does not
#          have) (a) sit above every number the track already has and (b) do not
#          share a number with another open PR or reservation. On a problem it
#          prints one "move OLD NEW" line per file to run. Read only.
#   move   In this work tree: rename the migration numbered OLD to NEW and
#          rewrite its old name where this branch's own new files spell it
#          (the file's own header, its own tests). A file the track or main
#          already has that spells the name is listed and nothing is changed.
#          A migration the track or main already has is never renamed.
#
# Options:
#   --track NAME   target track branch (default: track/engine)
#   --main NAME    published branch move protects too (default: main)
#   --remote NAME  git remote whose refs move reads (default: origin)
#   --repo O/N     GitHub repository for gh (default: the work tree's remote)
#   --dir PATH     migrations directory, relative to the repository root
#                  (default: server/Migrations)
#
# Order is the invariant: a migration that lands on the track earlier carries a
# smaller number, so fresh databases apply files in the order the track landed
# them. reserve, next and check read the track tip from GitHub (not from a local ref that
# may be stale) and fail when GitHub cannot be read: they never answer from the
# local track alone. move works offline from REMOTE/TRACK and REMOTE/MAIN, so
# fetch both first; run check again after a move.
set -eu

PROG=migration-number
say() { printf '[%s] %s\n' "$PROG" "$*" >&2; }
die() {
  printf '[%s] FAIL: %s\n' "$PROG" "$*" >&2
  exit 1
}
usage() {
  sed -n '5,10p' "$0" >&2
  exit 2
}

CMD=${1:-}
[ -n "$CMD" ] || usage
shift
case "$CMD" in
  next | reserve | cancel | check | move) ;;
  -h | --help | help) usage ;;
  *)
    say "unknown command: $CMD"
    usage
    ;;
esac

TRACK=track/engine
MAIN=main
REMOTE=origin
REPO=
DIR=server/Migrations
NPOS=0
POS1=
POS2=
add_pos() {
  NPOS=$((NPOS + 1))
  case "$NPOS" in
    1) POS1=$1 ;;
    2) POS2=$1 ;;
    *) die "too many arguments for $CMD" ;;
  esac
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --track | --main | --remote | --repo | --dir)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"
      case "$1" in
        --track) TRACK=$2 ;;
        --main) MAIN=$2 ;;
        --remote) REMOTE=$2 ;;
        --repo) REPO=$2 ;;
        --dir) DIR=$2 ;;
      esac
      shift 2
      ;;
    --)
      shift
      for arg in "$@"; do
        add_pos "$arg"
      done
      break
      ;;
    -*) die "unknown option: $1" ;;
    *)
      add_pos "$1"
      shift
      ;;
  esac
done
case "$NPOS" in
  0) set -- ;;
  1) set -- "$POS1" ;;
  2) set -- "$POS1" "$POS2" ;;
esac
DIR=${DIR%/}
case "$DIR" in
  '' | /* | *..*) die "--dir must be a path relative to the repository root: $DIR" ;;
esac

command -v git >/dev/null 2>&1 || die "git is not on PATH"
TOP=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git work tree"
[ -n "$TOP" ] || die "not inside a git work tree"

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/momo-migration-number.XXXXXX")
cleanup() {
  case "$TMP_ROOT" in
    "${TMPDIR:-/tmp}"/momo-migration-number.*) rm -rf -- "$TMP_ROOT" ;;
  esac
}
trap cleanup EXIT INT TERM

TAB=$(printf '\t')

# number_of NAME -> the numeric value of NAME's prefix (037 -> 37), or fail.
number_of() {
  case "$1" in
    [0-9]*_*.sql) ;;
    *) return 1 ;;
  esac
  _prefix=${1%%_*}
  case "$_prefix" in
    '' | *[!0-9]*) return 1 ;;
  esac
  awk -v value="$_prefix" 'BEGIN { printf "%.0f", value + 0 }'
}

# tree_migrations COMMIT OUT: "<number>\t<name>" for every .sql blob under DIR.
tree_migrations() {
  git -C "$TOP" -c core.quotePath=false ls-tree "$1:$DIR" >"$TMP_ROOT/ls-tree" 2>/dev/null ||
    die "$1 has no directory $DIR"
  : >"$2"
  while IFS="$TAB" read -r _meta _name; do
    case "$_meta" in
      *' blob '*) ;;
      *) continue ;;
    esac
    case "$_name" in
      *.sql) ;;
      *) continue ;;
    esac
    _number=$(number_of "$_name") || die "$1 holds an invalid migration filename under $DIR: $_name"
    printf '%s\t%s\n' "$_number" "$_name" >>"$2"
  done <"$TMP_ROOT/ls-tree"
  [ -s "$2" ] || die "$1 has no .sql migrations under $DIR"
}

max_number() {
  awk -F '\t' 'BEGIN { max = 0 } $1 + 0 > max { max = $1 + 0 } END { print max }' "$@"
}

repo_path() {
  if [ -n "$REPO" ]; then
    printf 'repos/%s/%s' "$REPO" "$1"
  else
    printf 'repos/{owner}/{repo}/%s' "$1"
  fi
}

github_ready() {
  command -v gh >/dev/null 2>&1 || die "gh is not on PATH: reserve/next/check read the track tip and open PRs from GitHub and never answer from the local track alone"
  command -v jq >/dev/null 2>&1 || die "jq is not on PATH"
}

# track_from_github: TRACK_SHA (GitHub's tip of TRACK, present locally),
# $TMP_ROOT/track (its migrations) and TRACK_MAX.
track_from_github() {
  github_ready
  TRACK_SHA=$(read_tip)
  git -C "$TOP" cat-file -e "$TRACK_SHA^{commit}" 2>/dev/null ||
    die "$TRACK on GitHub is $TRACK_SHA, which this clone does not have: git fetch $REMOTE $TRACK, then run again"
  tree_migrations "$TRACK_SHA" "$TMP_ROOT/track"
  cut -f2 "$TMP_ROOT/track" >"$TMP_ROOT/track-names"
  TRACK_MAX=$(max_number "$TMP_ROOT/track")
}

read_tip() {
  gh api "$(repo_path "git/ref/heads/$TRACK")" >"$TMP_ROOT/track-ref.json" 2>"$TMP_ROOT/gh.err" ||
    die "cannot read the tip of $TRACK from GitHub: $(head -c 300 "$TMP_ROOT/gh.err")"
  jq -er '.object.sha | select(type == "string" and test("^[0-9a-f]{40}$"))' \
    <"$TMP_ROOT/track-ref.json" 2>/dev/null || die "GitHub answered no commit for $TRACK"
}

# open_pr_migrations: $TMP_ROOT/pr-migrations, one "<number>\t<name>\t<pr>\t<head>"
# per migration an open PR into TRACK adds (a name under DIR the track lacks).
open_pr_migrations() {
  if [ -n "$REPO" ]; then
    set -- --repo "$REPO"
  else
    set --
  fi
  gh pr list "$@" --base "$TRACK" --state open --limit 1000 \
    --json number,headRefName,changedFiles,files >"$TMP_ROOT/prs.json" 2>"$TMP_ROOT/gh.err" ||
    die "cannot list open PRs into $TRACK from GitHub: $(head -c 300 "$TMP_ROOT/gh.err")"
  jq -e 'type == "array" and all(.[]; (.number | type) == "number" and (.headRefName | type) == "string"
      and (.headRefName | length) > 0 and (.changedFiles | type) == "number"
      and (.files | type) == "array" and .changedFiles >= (.files | length)
      and all(.files[]; (.path | type) == "string" and (.path | length) > 0))' \
    <"$TMP_ROOT/prs.json" >/dev/null 2>&1 || die "GitHub answered an unreadable open-PR list for $TRACK"
  pr_count=$(jq 'length' <"$TMP_ROOT/prs.json")
  [ "$pr_count" -lt 1000 ] || die "1000 or more open PRs into $TRACK: the list may be cut short"

  : >"$TMP_ROOT/pr-paths"
  jq -r '.[] | [.number, .headRefName, .changedFiles, (.files | length)] | @tsv' \
    <"$TMP_ROOT/prs.json" >"$TMP_ROOT/pr-rows"
  while IFS="$TAB" read -r pr head changed listed; do
    if [ "$changed" -gt "$listed" ]; then
      # gh pr list carries the first 100 files only: page the rest.
      gh api --paginate "$(repo_path "pulls/$pr/files?per_page=100")" >"$TMP_ROOT/pr-files.json" 2>"$TMP_ROOT/gh.err" ||
        die "cannot read the files of PR #$pr from GitHub: $(head -c 300 "$TMP_ROOT/gh.err")"
      jq -r '.[] | .filename | if type == "string" and length > 0 then . else error("missing filename") end' <"$TMP_ROOT/pr-files.json" >"$TMP_ROOT/pr-files" 2>/dev/null ||
        die "GitHub answered an unreadable file list for PR #$pr"
      paged=$(wc -l <"$TMP_ROOT/pr-files" | tr -d '[:space:]')
      [ "$paged" -ge "$changed" ] ||
        die "PR #$pr changes $changed files but GitHub listed $paged: cannot see all of its migrations"
    else
      jq -r --argjson pr "$pr" '.[] | select(.number == $pr) | .files[].path' \
        <"$TMP_ROOT/prs.json" >"$TMP_ROOT/pr-files"
    fi
    while IFS= read -r path; do
      case "$path" in
        "$DIR"/*/*) continue ;;
        "$DIR"/*.sql) ;;
        *) continue ;;
      esac
      printf '%s\t%s\t%s\n' "${path#"$DIR"/}" "$pr" "$head" >>"$TMP_ROOT/pr-paths"
    done <"$TMP_ROOT/pr-files"
  done <"$TMP_ROOT/pr-rows"

  : >"$TMP_ROOT/pr-migrations"
  while IFS="$TAB" read -r name pr head; do
    # A name the track already has is an edit or a deletion, not a new number.
    if grep -Fxq -- "$name" "$TMP_ROOT/track-names"; then
      continue
    fi
    number=$(number_of "$name") || die "PR #$pr adds an invalid migration filename: $name"
    printf '%s\t%s\t%s\t%s\n' "$number" "$name" "$pr" "$head" >>"$TMP_ROOT/pr-migrations"
  done <"$TMP_ROOT/pr-paths"
}

describe_pr_numbers() {
  if [ ! -s "$1" ]; then
    printf 'none'
    return
  fi
  LANG=C sort -t "$TAB" -k1,1n "$1" |
    awk -F '\t' '{ printf "%s%03d (#%s %s)", (NR > 1 ? ", " : ""), $1, $3, $4 }'
}

# All linked worktrees share the same queue. Keep the lock on a separate
# inode: replacing the state file must not release a waiting writer.
queue_path() {
  common=$(git rev-parse --git-common-dir)
  scope=$(printf '%s\0%s' "$TRACK" "$DIR" | git hash-object --stdin)
  QUEUE="$common/migration-reservations-$scope.json"
}

# Readers see one complete snapshot. Writers hold fd 9 from before the
# remote reads through the atomic replacement, including on retries.
reservations() {
  python3 - "$QUEUE" "$CMD" "$TMP_ROOT" "${TRACK_MAX:-0}" "$@" <<'PYTHON'
import json
import os
from pathlib import Path
import sys
import tempfile
import time

path, action, root, floor, *args = sys.argv[1:]
path = Path(path)
floor = int(floor)
now = time.time()
try:
    rows = json.loads(path.read_text())
except FileNotFoundError:
    rows = {}
except ValueError:
    sys.exit("invalid reservation file")
if not isinstance(rows, dict) or not all(
    owner and isinstance(pair, list) and len(pair) == 2
    and type(pair[0]) is int and pair[0] > 0
    and type(pair[1]) in (float, int) and pair[1] > 0
    for owner, pair in rows.items()
):
    sys.exit("invalid reservation file")
active = {key: pair for key, pair in rows.items() if pair[1] > now}
if action in ("next", "check"):
    for owner, (number, _) in active.items():
        if number > floor:
            print(f"{number}\t{owner}")
    sys.exit()

owner = args[0]
if action == "cancel":
    active.pop(owner, None)
else:
    prs = []
    for line in (Path(root) / "pr-migrations").read_text().splitlines():
        number, _, _, head = line.split("\t")
        prs.append((int(number), head))
    own = [n for n, head in prs if head == owner]
    held = active.get(owner)
    if len(own) > 1 or (own and held and own[0] != held[0]):
        sys.exit("PR and reservation do not identify one number; run check")
    taken = {n for n, head in prs if head != owner}
    taken.update(n for key, (n, _) in active.items() if key != owner)
    if held:
        number = held[0]
    elif own:
        number = own[0]
    else:
        number = max(taken | {floor}) + 1
        active[owner] = [number, now + int(args[1])]
    if number <= floor or number in taken:
        sys.exit("migration number already taken; run check before reserving again")

if active != rows:
    tmp = tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False)
    try:
        with tmp:
            json.dump(active, tmp)
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
if action == "reserve":
    print(f"{number:03d}")
PYTHON
}

cmd_queue() {
  case "$CMD" in
    reserve)
      [ "$#" -eq 2 ] || die "reserve takes BRANCH TTL_SECONDS"
      case "$2" in '' | *[!0-9]*) die "invalid TTL_SECONDS" ;; esac
      [ "$2" -gt 0 ] || die "TTL_SECONDS must be positive"
      ;;
    cancel) [ "$#" -eq 1 ] || die "cancel takes BRANCH" ;;
  esac
  [ "$(head_name "$1")" = "$1" ] || die "use the short PR branch name"
  git check-ref-format "refs/heads/$1" || die "invalid branch"
  queue_path
  exec 9>>"$QUEUE.lock"
  python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX)'
  if [ "$CMD" = reserve ]; then
    track_from_github
    open_pr_migrations
    # A merge can remove a PR between the two reads.
    tip=$(read_tip)
    [ "$tip" = "$TRACK_SHA" ] || die "$TRACK advanced during lookup; retry"
  fi
  reservations "$@"
}

cmd_next() {
  [ "$#" -eq 0 ] || die "next takes no arguments"
  track_from_github
  open_pr_migrations
  queue_path
  reservations >"$TMP_ROOT/holds"
  next=$(max_number "$TMP_ROOT/track" "$TMP_ROOT/pr-migrations" "$TMP_ROOT/holds")
  say "$TRACK on GitHub @ $(printf '%.12s' "$TRACK_SHA"): highest $(printf '%03d' "$TRACK_MAX")"
  say "open PRs into $TRACK add: $(describe_pr_numbers "$TMP_ROOT/pr-migrations")"
  say "preview only; use reserve BRANCH TTL_SECONDS for assignment"
  printf '%03d\n' "$((next + 1))"
}

head_name() {
  _ref=${1#refs/heads/}
  _ref=${_ref#refs/remotes/}
  _ref=${_ref#"$REMOTE"/}
  printf '%s' "$_ref"
}

cmd_check() {
  [ "$#" -eq 1 ] || die "check takes one branch (e.g. check feat/1234-x)"
  branch=$1
  branch_commit=$(git -C "$TOP" rev-parse --verify --quiet "$branch^{commit}") ||
    die "branch not found: $branch"
  track_from_github
  open_pr_migrations
  head=$(head_name "$branch")
  queue_path
  reservations >"$TMP_ROOT/holds"
  awk -F '\t' -v head="$head" '$2 != head' "$TMP_ROOT/holds" >"$TMP_ROOT/other-holds"

  tree_migrations "$branch_commit" "$TMP_ROOT/branch"
  : >"$TMP_ROOT/added"
  while IFS="$TAB" read -r number name; do
    grep -Fxq -- "$name" "$TMP_ROOT/track-names" || printf '%s\t%s\n' "$number" "$name" >>"$TMP_ROOT/added"
  done <"$TMP_ROOT/branch"
  if [ ! -s "$TMP_ROOT/added" ]; then
    say "PASS: $branch adds no migration over $TRACK @ $(printf '%.12s' "$TRACK_SHA")"
    return 0
  fi
  LANG=C sort -t "$TAB" -k1,1n -o "$TMP_ROOT/added" "$TMP_ROOT/added"

  # Other open PRs: every PR into the track except the one whose head is BRANCH.
  awk -F '\t' -v head="$head" '$4 != head' "$TMP_ROOT/pr-migrations" >"$TMP_ROOT/others"

  : >"$TMP_ROOT/bad"
  : >"$TMP_ROOT/good"
  while IFS="$TAB" read -r number name; do
    reason=
    if [ "$number" -le "$TRACK_MAX" ]; then
      reason="number not above $TRACK's highest $(printf '%03d' "$TRACK_MAX")"
    fi
    if [ -z "$reason" ]; then
      holder=$(awk -F '\t' -v number="$number" '$1 == number { printf "%s#%s %s", (n++ ? ", " : ""), $3, $4 }' "$TMP_ROOT/others")
      [ -z "$holder" ] || reason="number also added by open PR $holder"
    fi
    if [ -z "$reason" ]; then
      owner=$(awk -F '\t' -v number="$number" '$1 == number { print $2 }' "$TMP_ROOT/other-holds")
      [ -z "$owner" ] || reason="number reserved by $owner"
    fi
    if [ -z "$reason" ] && awk -F '\t' -v number="$number" '$1 == number { found = 1 } END { exit !found }' "$TMP_ROOT/good"; then
      reason="number shared with another file on this branch"
    fi
    if [ -n "$reason" ]; then
      printf '%s\t%s\t%s\n' "$number" "$name" "$reason" >>"$TMP_ROOT/bad"
    else
      printf '%s\t%s\n' "$number" "$name" >>"$TMP_ROOT/good"
    fi
  done <"$TMP_ROOT/added"

  if [ -s "$TMP_ROOT/bad" ]; then
    free=$(max_number "$TMP_ROOT/good" "$TMP_ROOT/others" "$TMP_ROOT/other-holds")
    [ "$free" -ge "$TRACK_MAX" ] || free=$TRACK_MAX
    say "FAIL: $branch over $TRACK @ $(printf '%.12s' "$TRACK_SHA") (highest $(printf '%03d' "$TRACK_MAX")):"
    while IFS="$TAB" read -r number name reason; do
      free=$((free + 1))
      say "  - $name: $reason"
      case "$reason" in
        *"on this branch")
          say "    rename it by hand to $(printf '%03d' "$free")_${name#*_} (move needs one file per number)"
          ;;
        *)
          say "    rename it: scripts/migration_number.sh move $(printf '%03d' "$number") $(printf '%03d' "$free")"
          ;;
      esac
    done <"$TMP_ROOT/bad"
    exit 1
  fi

  lowest=$(head -n 1 "$TMP_ROOT/added" | cut -f1)
  say "PASS: $branch adds $(cut -f2 "$TMP_ROOT/added" | tr '\n' ' ')over $TRACK @ $(printf '%.12s' "$TRACK_SHA") (highest $(printf '%03d' "$TRACK_MAX")); no other open PR into $TRACK adds these numbers"
  if [ "$lowest" -gt $((TRACK_MAX + 1)) ]; then
    gap=$((TRACK_MAX + 1))
    say "note: $(printf '%03d' "$gap")..$(printf '%03d' $((lowest - 1))) are not on $TRACK yet (open: $(describe_pr_numbers "$TMP_ROOT/others")); the numbers below this branch's must land first, or this branch moves down when it lands first"
  fi
}

ref_commit() {
  git -C "$TOP" rev-parse --verify --quiet "$1^{commit}" ||
    die "$1 not found: git fetch $REMOTE ${1#"$REMOTE"/}, then run again (move never skips this guard)"
}

cmd_move() {
  [ "$#" -eq 2 ] || die "move takes OLD and NEW numbers (e.g. move 218 220)"
  [ -n "$1" ] && [ -n "$2" ] || die "move takes two numbers"
  case "$1$2" in
    *[!0-9]*) die "move takes two numbers: $1 $2" ;;
  esac
  old=$(awk -v value="$1" 'BEGIN { printf "%.0f", value + 0 }')
  new=$(awk -v value="$2" 'BEGIN { printf "%.0f", value + 0 }')
  [ "$new" -gt 0 ] || die "NEW must be above 0"
  [ "$old" != "$new" ] || die "OLD and NEW are the same number"

  track_commit=$(ref_commit "$REMOTE/$TRACK")
  main_commit=$(ref_commit "$REMOTE/$MAIN")
  tree_migrations "$track_commit" "$TMP_ROOT/track"
  tree_migrations "$main_commit" "$TMP_ROOT/main"
  cat "$TMP_ROOT/track" "$TMP_ROOT/main" | cut -f2 >"$TMP_ROOT/published-names"

  [ -d "$TOP/$DIR" ] || die "migrations directory unavailable: $DIR"
  : >"$TMP_ROOT/disk"
  for file in "$TOP/$DIR"/*.sql; do
    [ -e "$file" ] || continue
    name=$(basename "$file")
    number=$(number_of "$name") || die "invalid migration filename in $DIR: $name"
    printf '%s\t%s\n' "$number" "$name" >>"$TMP_ROOT/disk"
  done
  awk -F '\t' -v number="$old" '$1 == number { print $2 }' "$TMP_ROOT/disk" >"$TMP_ROOT/numbered"
  [ -s "$TMP_ROOT/numbered" ] || die "$DIR has 0 files numbered $old"
  # After merging the track, the track's file and this branch's may share OLD:
  # only a name neither the track nor main has can move.
  grep -Fxv -f "$TMP_ROOT/published-names" "$TMP_ROOT/numbered" >"$TMP_ROOT/movable" || true
  if [ ! -s "$TMP_ROOT/movable" ]; then
    die "$(head -n 1 "$TMP_ROOT/numbered") is already on $REMOTE/$TRACK or $REMOTE/$MAIN: a landed migration is never renamed (move this branch's own file instead)"
  fi
  movable=$(wc -l <"$TMP_ROOT/movable" | tr -d '[:space:]')
  [ "$movable" -eq 1 ] ||
    die "$movable of this branch's files are numbered $old: rename all but one by hand, then run check"
  old_name=$(cat "$TMP_ROOT/movable")
  published_max=$(max_number "$TMP_ROOT/track" "$TMP_ROOT/main")
  [ "$new" -gt "$published_max" ] ||
    die "NEW $new is not above $(printf '%03d' "$published_max"), the highest number on $REMOTE/$TRACK or $REMOTE/$MAIN"
  if awk -F '\t' -v number="$new" '$1 == number { found = 1 } END { exit !found }' "$TMP_ROOT/disk"; then
    die "$DIR already has a file numbered $new"
  fi

  old_stem=${old_name%.sql}
  rest=${old_name#*_}
  new_name=$(printf '%03d' "$new")_$rest
  new_stem=${new_name%.sql}
  case "$old_stem$new_stem" in
    *[!A-Za-z0-9_.-]*) die "unexpected characters in $old_name" ;;
  esac

  # Every file in this work tree (tracked or not, ignored files aside) that
  # spells the old name. Only files the track and main do not have may change.
  git -C "$TOP" grep -l -F --untracked -e "$old_stem" >"$TMP_ROOT/mentions" 2>/dev/null || true
  : >"$TMP_ROOT/rewrite"
  : >"$TMP_ROOT/outside"
  while IFS= read -r path; do
    if [ "$path" = "$DIR/$old_name" ]; then
      printf '%s\n' "$path" >>"$TMP_ROOT/rewrite"
    elif git -C "$TOP" cat-file -e "$track_commit:$path" 2>/dev/null ||
      git -C "$TOP" cat-file -e "$main_commit:$path" 2>/dev/null; then
      printf '%s\n' "$path" >>"$TMP_ROOT/outside"
    else
      printf '%s\n' "$path" >>"$TMP_ROOT/rewrite"
    fi
  done <"$TMP_ROOT/mentions"
  if [ -s "$TMP_ROOT/outside" ]; then
    say "FAIL: files $REMOTE/$TRACK or $REMOTE/$MAIN already has spell $old_stem; nothing was changed:"
    while IFS= read -r path; do
      say "  - $path"
    done <"$TMP_ROOT/outside"
    say "  edit those by hand (or drop the mention), then run move again"
    exit 1
  fi

  # Write only after every check above passed.
  while IFS= read -r path; do
    OLD_STEM=$old_stem NEW_STEM=$new_stem perl -pe 's/(?<![0-9])\Q$ENV{OLD_STEM}\E/$ENV{NEW_STEM}/g' \
      "$TOP/$path" >"$TMP_ROOT/rewritten" || die "cannot rewrite $path"
    cat "$TMP_ROOT/rewritten" >"$TOP/$path"
    say "rewrote $old_stem -> $new_stem in $path"
  done <"$TMP_ROOT/rewrite"
  mv -- "$TOP/$DIR/$old_name" "$TOP/$DIR/$new_name"
  say "moved $DIR/$old_name -> $DIR/$new_name; run check again before pushing"
}

case "$CMD" in
  reserve | cancel) cmd_queue "$@" ;;
  next) cmd_next "$@" ;;
  check) cmd_check "$@" ;;
  move) cmd_move "$@" ;;
esac
