#!/usr/bin/env bash
# scripts/migration_number.sh (#6827): next / check / move in throwaway git
# repos. No network, no Docker, no DB: a fake gh on PATH answers from fixture
# files (the open-PR list is a file in gh pr list's JSON shape).
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
TOOL="$REPO_ROOT/scripts/migration_number.sh"

SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/oort-migration-number-test.XXXXXX")"
cleanup() {
  case "$SANDBOX" in
    "${TMPDIR:-/tmp}"/oort-migration-number-test.*) rm -rf -- "$SANDBOX" ;;
  esac
}
trap cleanup EXIT INT TERM

unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_CONFIG_NOSYSTEM=1
export GIT_CEILING_DIRECTORIES="$SANDBOX"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@example.invalid
fgit() {
  git -c commit.gpgsign=false -c core.hooksPath=/dev/null -c init.defaultBranch=base "$@"
}

fail() {
  echo "[migration-number-test] FAIL: $*" >&2
  exit 1
}

# ---- fake gh ---------------------------------------------------------------
# FAKE_GH_SHA: the track tip GitHub reports. FAKE_GH_PRS: gh pr list JSON.
# FAKE_GH_FILES_<n>: pulls/<n>/files JSON. FAKE_GH_FAIL=ref|prs|files fails
# that read. Every call is logged to FAKE_GH_LOG.
FAKE_BIN="$SANDBOX/bin"
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/gh" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_GH_LOG"
case "$1 $2" in
  "pr list")
    [ "${FAKE_GH_FAIL:-}" = prs ] && { echo "HTTP 502" >&2; exit 1; }
    # Probe from a separate open file description so a missing lock fails
    # deterministically even when the scheduler serializes both processes.
    if [ -n "${FAKE_GH_QUEUE_DIR:-}" ]; then
      python3 - "$FAKE_GH_QUEUE_DIR"/migration-reservations-*.json.lock <<'PROBE' || exit 1
import fcntl
import sys
with open(sys.argv[1]) as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        sys.exit("reservation writer lock missing during remote lookup")
PROBE
    fi
    cat "$FAKE_GH_PRS"
    ;;
  "api repos/{owner}/{repo}/git/ref/heads/"*)
    [ "${FAKE_GH_FAIL:-}" = ref ] && { echo "gh: Could not resolve to a Repository" >&2; exit 1; }
    if [ -n "${FAKE_GH_ADVANCE:-}" ]; then
      if [ -f "$FAKE_GH_ADVANCE" ]; then
        FAKE_GH_SHA=$(cat "$FAKE_GH_ADVANCE")
      else
        printf '%s\n' "$FAKE_GH_NEW_SHA" >"$FAKE_GH_ADVANCE"
      fi
    fi
    printf '{"ref":"refs/heads/track/engine","object":{"sha":"%s","type":"commit"}}\n' "$FAKE_GH_SHA"
    ;;
  "api --paginate")
    [ "${FAKE_GH_FAIL:-}" = files ] && { echo "HTTP 500" >&2; exit 1; }
    pr=$(printf '%s' "$3" | sed -n 's|.*/pulls/\([0-9]*\)/files.*|\1|p')
    var="FAKE_GH_FILES_$pr"
    cat "${!var}"
    ;;
  *)
    echo "fake gh: unexpected call: $*" >&2
    exit 1
    ;;
esac
FAKE
chmod +x "$FAKE_BIN/gh"
export FAKE_GH_LOG="$SANDBOX/gh.log"
: >"$FAKE_GH_LOG"
BASE_PATH="$PATH"
export PATH="$FAKE_BIN:$BASE_PATH"

OUT="$SANDBOX/out"
ERR="$SANDBOX/err"

# run_tool <dir> <args...>: stdout -> OUT, stderr -> ERR, exit code -> RC.
run_tool() {
  local dir="$1"
  shift
  set +e
  (cd "$dir" && sh "$TOOL" "$@") >"$OUT" 2>"$ERR"
  RC=$?
  set -e
}
expect_ok() {
  local label="$1"
  [ "$RC" -eq 0 ] || { cat "$ERR" >&2; fail "$label: expected exit 0, got $RC"; }
  echo "[migration-number-test] ok: $label"
}
expect_red() {
  local label="$1" message="$2"
  [ "$RC" -ne 0 ] || { cat "$ERR" >&2; fail "$label: expected exit != 0"; }
  grep -Fq -- "$message" "$ERR" || { cat "$ERR" >&2; fail "$label: message not found: $message"; }
  [ ! -s "$OUT" ] || { cat "$OUT" >&2; fail "$label: printed a number on a failure"; }
  echo "[migration-number-test] RED as expected: $label"
}
expect_err() {
  grep -Fq -- "$2" "$ERR" || { cat "$ERR" >&2; fail "$1: message not found: $2"; }
}
snapshot() {
  (cd "$1" && find . -name .git -prune -o -type f -exec shasum {} + | LC_ALL=C sort
    git for-each-ref --format='%(refname) %(objectname)'
    git status --porcelain --untracked-files=all)
}

# ---- fixture repo ----------------------------------------------------------
# track: 001..003 (+ docs/history.md that names 003). main = track.
R="$SANDBOX/repo"
mkdir -p "$R/server/Migrations" "$R/docs"
printf -- '-- init\n' >"$R/server/Migrations/001_init.sql"
printf -- '-- second\n' >"$R/server/Migrations/002_second.sql"
printf -- '-- third\n' >"$R/server/Migrations/003_third.sql"
printf -- 'history: 003_third.sql\n' >"$R/docs/history.md"
fgit -C "$R" init -q
fgit -C "$R" add -A
fgit -C "$R" commit -qm track
TRACK_SHA=$(fgit -C "$R" rev-parse HEAD)
fgit -C "$R" update-ref refs/remotes/origin/track/engine "$TRACK_SHA"
fgit -C "$R" update-ref refs/remotes/origin/main "$TRACK_SHA"
export FAKE_GH_SHA="$TRACK_SHA"

# Open PRs into the track:
#   #11 feat/a adds 004_a.sql;
#   #12 feat/b edits 002_second.sql (a track name: no new number);
#   #13 feat/c changes 150 files: gh pr list carries 100 (no migration); the
#       paged list holds 005_c.sql.
PRS="$SANDBOX/prs.json"
{
  printf '[{"number":11,"headRefName":"feat/a","changedFiles":2,"files":[{"path":"server/Migrations/004_a.sql"},{"path":"README.md"}]},'
  printf '{"number":12,"headRefName":"feat/b","changedFiles":1,"files":[{"path":"server/Migrations/002_second.sql"}]},'
  printf '{"number":13,"headRefName":"feat/c","changedFiles":150,"files":['
  for i in $(seq 1 100); do
    [ "$i" -eq 1 ] || printf ','
    printf '{"path":"docs/f%s.md"}' "$i"
  done
  printf ']}]\n'
} >"$PRS"
FILES13="$SANDBOX/files13.json"
{
  printf '['
  for i in $(seq 1 99); do printf '{"filename":"docs/f%s.md"},' "$i"; done
  printf '{"filename":"server/Migrations/005_c.sql"}]'
  printf '['
  for i in $(seq 100 148); do printf '{"filename":"docs/f%s.md"},' "$i"; done
  printf '{"filename":"server/Migrations/sub/999_not_a_migration.sql"}]\n'
} >"$FILES13"
export FAKE_GH_PRS="$PRS" FAKE_GH_FILES_13="$FILES13"
EMPTY_PRS="$SANDBOX/empty.json"
printf '[]\n' >"$EMPTY_PRS"

# ---- next ------------------------------------------------------------------
BEFORE="$(snapshot "$R")"
run_tool "$R" next
expect_ok "next over track + open PRs"
[ "$(cat "$OUT")" = "006" ] || fail "next: expected 006 (track 003, #11 004, paged #13 005), got $(cat "$OUT")"
expect_err "next" "open PRs into track/engine add: 004 (#11 feat/a), 005 (#13 feat/c)"
grep -q 'pulls/13/files' "$FAKE_GH_LOG" || fail "next: did not page the files of a PR gh pr list cut short"
grep -q 'pulls/11/files' "$FAKE_GH_LOG" && fail "next: paged a PR whose file list was complete"

FAKE_GH_PRS="$EMPTY_PRS" run_tool "$R" next
expect_ok "next with no open PR"
[ "$(cat "$OUT")" = "004" ] || fail "next with no open PR: expected 004, got $(cat "$OUT")"

# GitHub's tip wins over a stale local ref: 004_landed landed after the fetch
# that set origin/track/engine.
fgit -C "$R" checkout -q -b landed
printf -- '-- landed\n' >"$R/server/Migrations/004_landed.sql"
fgit -C "$R" add -A
fgit -C "$R" commit -qm landed
LANDED_SHA=$(fgit -C "$R" rev-parse HEAD)
fgit -C "$R" checkout -q base
fgit -C "$R" branch -q -D landed
FAKE_GH_SHA="$LANDED_SHA" FAKE_GH_PRS="$EMPTY_PRS" run_tool "$R" next
expect_ok "next reads the track tip from GitHub"
[ "$(cat "$OUT")" = "005" ] || fail "next: expected 005 from GitHub's tip, got $(cat "$OUT")"
BEFORE="$(snapshot "$R")"

# GitHub unreadable: no number, ever.
FAKE_GH_FAIL='prs' run_tool "$R" next
expect_red "open-PR list unreadable" "cannot list open PRs into track/engine from GitHub"
FAKE_GH_FAIL=ref run_tool "$R" next
expect_red "track tip unreadable" "cannot read the tip of track/engine from GitHub"
FAKE_GH_FAIL=files run_tool "$R" next
expect_red "paged files unreadable" "cannot read the files of PR #13 from GitHub"
# No gh at all: a PATH holding only the tools the script needs.
NOGH="$SANDBOX/nogh"
mkdir -p "$NOGH"
for t in git sh awk sed jq cut tr wc head sort grep cat mktemp rm basename perl mv; do
  p=$(PATH="$BASE_PATH" command -v "$t" || true)
  [ -n "$p" ] && ln -sf "$p" "$NOGH/$t"
done
PATH="$NOGH" run_tool "$R" next
expect_red "gh missing" "gh is not on PATH"
BAD="$SANDBOX/bad.json"
printf '{"message":"Bad credentials"}\n' >"$BAD"
FAKE_GH_PRS="$BAD" run_tool "$R" next
expect_red "open-PR list not an array" "unreadable open-PR list"
FAKE_GH_SHA=0123456789abcdef0123456789abcdef01234567 run_tool "$R" next
expect_red "track tip not in this clone" "which this clone does not have"
SHORT="$SANDBOX/files13-short.json"
printf '[{"filename":"server/Migrations/005_c.sql"}]\n' >"$SHORT"
FAKE_GH_FILES_13="$SHORT" run_tool "$R" next
expect_red "paged list shorter than changedFiles" "PR #13 changes 150 files but GitHub listed 1"

[ "$(snapshot "$R")" = "$BEFORE" ] || fail "next changed the repository"
if grep -Eq -- '(^| )(-X|--method|-f|-F|--field|--raw-field|--input)( |$)' "$FAKE_GH_LOG"; then
  fail "next/check made a writing gh call: $(cat "$FAKE_GH_LOG")"
fi
grep -Ev '^(pr list |api )' "$FAKE_GH_LOG" && fail "unexpected gh subcommand"

# ---- check -----------------------------------------------------------------
add_branch() { # add_branch <name> <file>...: a branch off the track adding files
  local name="$1"
  shift
  fgit -C "$R" checkout -q -b "$name" "$TRACK_SHA"
  for f in "$@"; do
    mkdir -p "$(dirname "$R/$f")"
    printf -- '-- %s\n' "$(basename "$f")" >"$R/$f"
  done
  fgit -C "$R" add -A
  fgit -C "$R" commit -qm "$name"
  fgit -C "$R" checkout -q base
}
add_branch feat/a server/Migrations/004_a.sql
add_branch feat/d server/Migrations/004_d.sql
add_branch feat/late server/Migrations/003_late.sql
add_branch feat/far server/Migrations/007_far.sql
add_branch feat/two server/Migrations/007_x.sql server/Migrations/007_y.sql
add_branch feat/none docs/other.md
fgit -C "$R" update-ref refs/remotes/origin/feat/a "$(fgit -C "$R" rev-parse feat/a)"
BEFORE="$(snapshot "$R")"

run_tool "$R" check feat/d
expect_red "check: collides with an open PR" "004_d.sql: number also added by open PR #11 feat/a"
expect_err "check: collides with an open PR" "rename it: scripts/migration_number.sh move 004 006"

run_tool "$R" check feat/a
expect_ok "check: the branch's own PR is not a collision"
expect_err "check: own PR" "PASS: feat/a adds 004_a.sql"
run_tool "$R" check origin/feat/a
expect_ok "check: remote ref of the branch"

run_tool "$R" check feat/late
expect_red "check: not above the track" "003_late.sql: number not above track/engine's highest 003"
expect_err "check: not above the track" "move 003 006"

run_tool "$R" check feat/far
expect_ok "check: free number above a gap"
expect_err "check: gap note" "note: 004..006 are not on track/engine yet (open: 004 (#11 feat/a), 005 (#13 feat/c))"

run_tool "$R" check feat/two
expect_red "check: two files on the branch share a number" "007_y.sql: number shared with another file on this branch"
expect_err "check: two files" "rename it by hand to 008_y.sql"

run_tool "$R" check feat/none
expect_ok "check: branch adds no migration"
expect_err "check: no migration" "adds no migration"

run_tool "$R" check feat/missing
expect_red "check: unknown branch" "branch not found: feat/missing"
FAKE_GH_FAIL='prs' run_tool "$R" check feat/a
expect_red "check: GitHub unreadable" "cannot list open PRs"

[ "$(snapshot "$R")" = "$BEFORE" ] || fail "check changed the repository"

# ---- shared reservations ---------------------------------------------------
# Two processes in different worktrees must see one queue before either PR opens.
W="$SANDBOX/linked"
fgit -C "$R" worktree add -q --detach "$W" "$TRACK_SHA"
(cd "$R" && FAKE_GH_QUEUE_DIR="$R/.git" sh "$TOOL" reserve feat/one 600) >"$SANDBOX/one" &
first=$!
(cd "$W" && sh "$TOOL" reserve feat/two-live 600) >"$SANDBOX/two" &
second=$!
# Keep the fake gh and the fixture alive until both children have exited.
failed=0
wait "$first" || failed=1
wait "$second" || failed=1
[ "$failed" = 0 ] || fail "concurrent reservation process failed"
[ "$(sort "$SANDBOX/one" "$SANDBOX/two")" = $'006\n007' ] || fail "concurrent assignments"
echo "[migration-number-test] ok: concurrent assignments across worktrees"
queue=("$R"/.git/migration-reservations-*.json)
before=$(cat "${queue[0]}")
run_tool "$W" reserve feat/one 900
expect_ok "retry across worktrees"
cmp "$OUT" "$SANDBOX/one" || fail "retry changed number"
[ "$(cat "${queue[0]}")" = "$before" ] || fail "retry changed lease"
run_tool "$R" next
expect_ok "preview includes reservations"
[ "$(cat "$OUT")" = 008 ] || fail "preview missed a reservation"
run_tool "$R" check feat/d
expect_red "move suggestion skips holds" "move 004 008"

FAKE_GH_ADVANCE="$SANDBOX/advance" FAKE_GH_NEW_SHA="$LANDED_SHA" run_tool "$R" reserve feat/new 600
expect_red "track advanced during PR lookup" "advanced during lookup"
[ "$(cat "${queue[0]}")" = "$before" ] || fail "moving tip changed queue"
for endpoint in ref prs files; do
  FAKE_GH_FAIL="$endpoint" run_tool "$R" reserve feat/one 600
  expect_red "retry fails closed on $endpoint failure" "cannot"
  [ "$(cat "${queue[0]}")" = "$before" ] || fail "failed lookup changed queue"
done
run_tool "$R" cancel feat/one
expect_ok "cancel one reservation"
run_tool "$W" reserve feat/two-live 600
expect_ok "other reservation survives"
cmp "$OUT" "$SANDBOX/two" || fail "cancel released another branch"
run_tool "$R" cancel feat/two-live
expect_ok "cancel last reservation"
run_tool "$R" reserve feat/invalid 0
expect_red "no zero lifetime" "TTL_SECONDS must be positive"

# Expire a real lease deterministically, without sleeping or a production clock override.
FAKE_GH_PRS="$EMPTY_PRS" run_tool "$W" reserve feat/a 600
expect_ok "cancelled numbers available"
[ "$(cat "$OUT")" = 004 ] || fail "cancel did not free numbers"
jq '.["feat/a"][1] = 1' "${queue[0]}" >"$SANDBOX/expired"
cp "$SANDBOX/expired" "${queue[0]}"
FAKE_GH_PRS="$EMPTY_PRS" run_tool "$R" reserve feat/d 600
expect_ok "expired number reused"
[ "$(cat "$OUT")" = 004 ] || fail "expiry did not free number"
FAKE_GH_SHA="$LANDED_SHA" FAKE_GH_PRS="$EMPTY_PRS" run_tool "$R" reserve feat/d 600
expect_red "landed number blocks stale retry" "number already taken"
FAKE_GH_PRS="$EMPTY_PRS" run_tool "$W" check origin/feat/a
expect_red "check blocks another branch's reservation" "004_a.sql: number reserved by feat/d"
FAKE_GH_PRS="$EMPTY_PRS" run_tool "$W" check feat/d
expect_ok "own reservation is not a collision"

# The late PR now claims the reassigned number. Neither side can silently win.
run_tool "$R" reserve feat/d 600
expect_red "late PR blocks retry" "number already taken"
run_tool "$R" check feat/d
expect_red "late PR blocks holder" "number also added by open PR #11"
run_tool "$W" check feat/a
expect_red "late PR still sees new holder" "number reserved by feat/d"
run_tool "$R" cancel feat/d
expect_ok "release conflicting hold"
run_tool "$R" reserve feat/a 600
expect_ok "visible PR retry"
[ "$(cat "$OUT")" = 004 ] || fail "visible PR got another number"
run_tool "$R" next
expect_ok "PR still occupies released number"
[ "$(cat "$OUT")" = 006 ] || fail "wrong next after release"

# ---- move ------------------------------------------------------------------
# Work on feat/d: its own migration names itself, its own new test names it,
# and a track file (docs/history.md) names 003_third only.
fgit -C "$R" checkout -q feat/d
printf -- '-- 004_d.sql: own header\nselect 1; -- 1004_d stays\n' >"$R/server/Migrations/004_d.sql"
mkdir -p "$R/tests"
printf -- 'const M: &str = "server/Migrations/004_d.sql";\n' >"$R/tests/d_static.rs"
fgit -C "$R" add -A
fgit -C "$R" commit -qm "feat/d: header and own test"

BEFORE="$(snapshot "$R")"
run_tool "$R" move 002 008
expect_red "move: a track migration is never renamed" "002_second.sql is already on origin/track/engine or origin/main"
run_tool "$R" move 003 008
expect_red "move: a track migration named by a track doc" "003_third.sql is already on"
run_tool "$R" move 004 003
expect_red "move: NEW not above the track" "NEW 3 is not above 003"
run_tool "$R" move 004 001
expect_red "move: NEW onto a track number" "NEW 1 is not above 003"
run_tool "$R" move 009 010
expect_red "move: no such file" "has 0 files numbered 9"
run_tool "$R" move 004 x
expect_red "move: not a number" "move takes two numbers"
run_tool "$R" move 004 006 --main nosuch
expect_red "move: missing main ref" "origin/nosuch not found"
[ "$(snapshot "$R")" = "$BEFORE" ] || fail "a refused move changed the repository"

# A track file spells the branch's migration: list it and change nothing.
printf -- 'see 004_d.sql\n' >>"$R/docs/history.md"
BEFORE="$(snapshot "$R")"
run_tool "$R" move 004 006
expect_red "move: a track file names the migration" "nothing was changed"
expect_err "move: outside list" "  - docs/history.md"
[ "$(snapshot "$R")" = "$BEFORE" ] || fail "move changed files after finding a track file that names the migration"
fgit -C "$R" checkout -q -- docs/history.md

# A main-only migration (hotfix landed on main, merged into this branch).
fgit -C "$R" checkout -q -b mainfix "$TRACK_SHA"
printf -- '-- hotfix\n' >"$R/server/Migrations/009_hotfix.sql"
fgit -C "$R" add -A
fgit -C "$R" commit -qm hotfix
fgit -C "$R" update-ref refs/remotes/origin/main "$(fgit -C "$R" rev-parse HEAD)"
BEFORE="$(snapshot "$R")"
run_tool "$R" move 009 010
expect_red "move: a main migration is never renamed" "009_hotfix.sql is already on origin/track/engine or origin/main"
[ "$(snapshot "$R")" = "$BEFORE" ] || fail "a refused move (main) changed the repository"
fgit -C "$R" checkout -q feat/d
fgit -C "$R" update-ref refs/remotes/origin/main "$TRACK_SHA"

# The track gained 004_landed and was merged into this branch: two files are
# numbered 004 on disk. Only the branch's own one may move.
fgit -C "$R" checkout -q -b tracknext "$TRACK_SHA"
printf -- '-- landed\n' >"$R/server/Migrations/004_landed.sql"
fgit -C "$R" add -A
fgit -C "$R" commit -qm "track gains 004_landed"
fgit -C "$R" checkout -q feat/d
fgit -C "$R" merge -q --no-edit tracknext
fgit -C "$R" update-ref refs/remotes/origin/track/engine "$(fgit -C "$R" rev-parse tracknext)"
LANDED_BYTES="$(shasum "$R/server/Migrations/004_landed.sql")"
run_tool "$R" move 004 003
expect_red "move: NEW below the merged track" "NEW 3 is not above 004"

# Two of the branch's own files on one number: move refuses, nothing changes.
printf -- '-- extra\n' >"$R/server/Migrations/004_extra.sql"
BEFORE="$(snapshot "$R")"
run_tool "$R" move 004 006
expect_red "move: two own files on one number" "2 of this branch's files are numbered 4"
[ "$(snapshot "$R")" = "$BEFORE" ] || fail "a refused move (two own files) changed the repository"
rm -- "$R/server/Migrations/004_extra.sql"

# Green: the branch's own file moves, with its header and its own test.
run_tool "$R" move 004 006
expect_ok "move: the branch's own migration"
[ ! -e "$R/server/Migrations/004_d.sql" ] || fail "move: old file still there"
[ -f "$R/server/Migrations/006_d.sql" ] || fail "move: new file missing"
grep -Fxq -- '-- 006_d.sql: own header' "$R/server/Migrations/006_d.sql" || fail "move: header not rewritten"
grep -Fq -- '1004_d stays' "$R/server/Migrations/006_d.sql" || fail "move: rewrote a longer number"
grep -Fq -- 'server/Migrations/006_d.sql' "$R/tests/d_static.rs" || fail "move: own test not rewritten"
[ "$(shasum "$R/server/Migrations/004_landed.sql")" = "$LANDED_BYTES" ] || fail "move: touched the track's 004_landed.sql"
fgit -C "$R" diff --quiet "$TRACK_SHA" -- server/Migrations/001_init.sql server/Migrations/002_second.sql \
  server/Migrations/003_third.sql docs/history.md || fail "move touched a track file"

echo "[migration-number-test] PASS"
