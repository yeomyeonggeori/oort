#!/usr/bin/env bash
# scripts/check_migration_numbers.sh --base REF (#6810): red proofs in a throwaway
# git repo. No Docker, no DB, no network. Each case starts from a green tree,
# changes one thing, and asserts the message for that reason (not just exit 1).
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
CHECK="$REPO_ROOT/scripts/check_migration_numbers.sh"

SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/oort-migration-numbers-test.XXXXXX")"
cleanup() {
  case "$SANDBOX" in
    "${TMPDIR:-/tmp}"/oort-migration-numbers-test.*) rm -rf -- "$SANDBOX" ;;
  esac
}
trap cleanup EXIT INT TERM

# Hermetic git: no caller repo, identity, signing or hooks leak in.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_CONFIG_NOSYSTEM=1
# The sandbox must not be found inside a caller repo when TMPDIR sits in a work tree.
export GIT_CEILING_DIRECTORIES="$SANDBOX"
export GIT_CONFIG_GLOBAL=/dev/null
fgit() {
  git -c user.name=fixture -c user.email=fixture@example.invalid \
    -c commit.gpgsign=false -c core.hooksPath=/dev/null -c init.defaultBranch=base "$@"
}

fail() {
  echo "[migration-numbers-test] FAIL: $*" >&2
  exit 1
}

CASE_OUT="$SANDBOX/case.out"

# expect_red <label> <expected message> <args...>
expect_red() {
  local label="$1" message="$2"
  shift 2
  if sh "$CHECK" "$@" >"$CASE_OUT" 2>&1; then
    cat "$CASE_OUT" >&2
    fail "$label: expected exit != 0, got 0"
  fi
  grep -Fq -- "$message" "$CASE_OUT" || {
    cat "$CASE_OUT" >&2
    fail "$label: message not found: $message"
  }
  echo "[migration-numbers-test] RED as expected: $label"
}

# expect_green <label> <expected message> <args...>
expect_green() {
  local label="$1" message="$2"
  shift 2
  if ! sh "$CHECK" "$@" >"$CASE_OUT" 2>&1; then
    cat "$CASE_OUT" >&2
    fail "$label: expected exit 0"
  fi
  grep -Fq -- "$message" "$CASE_OUT" || {
    cat "$CASE_OUT" >&2
    fail "$label: message not found: $message"
  }
  echo "[migration-numbers-test] green as expected: $label"
}

# new_repo <name>: base commit holds 001, 002, 004 (a gap at 003 on purpose, so
# a new 003 is "not above base max" rather than a duplicate).
new_repo() {
  local repo="$SANDBOX/$1"
  mkdir -p "$repo/server/Migrations"
  printf -- '-- init\n' >"$repo/server/Migrations/001_init.sql"
  printf -- '-- second\n' >"$repo/server/Migrations/002_second.sql"
  printf -- '-- fourth\n' >"$repo/server/Migrations/004_fourth.sql"
  fgit -C "$repo" init -q
  fgit -C "$repo" add server/Migrations
  fgit -C "$repo" commit -qm base
  printf '%s\n' "$repo"
}

# new_flat_repo <name>: base commit holds 001, 002, 003 with no gap, the shape of
# a track tree (#6835).
new_flat_repo() {
  local repo="$SANDBOX/$1"
  mkdir -p "$repo/server/Migrations"
  printf -- '-- init\n' >"$repo/server/Migrations/001_init.sql"
  printf -- '-- second\n' >"$repo/server/Migrations/002_second.sql"
  printf -- '-- third\n' >"$repo/server/Migrations/003_third.sql"
  fgit -C "$repo" init -q
  fgit -C "$repo" add server/Migrations
  fgit -C "$repo" commit -qm base
  printf '%s\n' "$repo"
}

# 0. Default mode (no --base) is unchanged and needs no git.
PLAIN="$SANDBOX/plain"
mkdir -p "$PLAIN"
: >"$PLAIN/001_init.sql"
: >"$PLAIN/002_two.sql"
expect_green "default mode" "[migration-numbers] PASS: 2 migration files have unique numeric prefixes" "$PLAIN"
grep -Fq "base" "$CASE_OUT" && fail "default mode printed a base line"
expect_red "--base outside a git work tree" "is not inside a git work tree" --base HEAD "$PLAIN"

# 1. Green: base unchanged, a new file above base max.
R="$(new_repo green)"
expect_green "unchanged base" "3 base files unchanged, 0 new file(s) above 4" --base base "$R/server/Migrations"
printf -- '-- fifth\n' >"$R/server/Migrations/005_fifth.sql"
expect_green "new file above base max" "3 base files unchanged, 1 new file(s) above 4" --base base "$R/server/Migrations"
expect_green "--base=REF form" "3 base files unchanged, 1 new file(s) above 4" --base=base "$R/server/Migrations"

# 2. The ref must resolve; a missing value is a usage error.
expect_red "missing ref" "base ref not found: no-such-ref" --base no-such-ref "$R/server/Migrations"
expect_red "--base without a value" "--base needs a git ref" --base
expect_red "--base= without a value" "--base needs a git ref" --base=

# 3. Red proof 1: two files share a number.
R="$(new_repo duplicate)"
printf -- '-- dup\n' >"$R/server/Migrations/02_also_second.sql"
expect_red "duplicate number (default mode)" "duplicate migration number prefix" "$R/server/Migrations"
expect_red "duplicate number (--base)" "duplicate migration number prefix" --base base "$R/server/Migrations"

# 4. Red proof 2: a base file is deleted.
R="$(new_repo deleted)"
rm -- "$R/server/Migrations/002_second.sql"
expect_red "base file deleted" "base migration deleted: 002_second.sql" --base base "$R/server/Migrations"

# 5. Red proof 3: a base file is renamed (same number, new name).
R="$(new_repo renamed)"
mv -- "$R/server/Migrations/002_second.sql" "$R/server/Migrations/002_second_v2.sql"
expect_red "base file renamed" "base migration renamed: 002_second.sql -> 002_second_v2.sql" --base base "$R/server/Migrations"

# 5b. #7148: the last file of a contiguous tree (the top of the run above the
#     published floor) deleted or renamed. The tree is still contiguous, so
#     only --base can see it — the reason the merged-tree check carries --base.
R="$(new_flat_repo top-deleted)"
rm -- "$R/server/Migrations/003_third.sql"
expect_green "top file deleted, --contiguous alone" "contiguous from 001 to 002" --contiguous "$R/server/Migrations"
expect_red "top file deleted, --base --contiguous" "base migration deleted: 003_third.sql" --base base --contiguous "$R/server/Migrations"
R="$(new_flat_repo top-renamed)"
mv -- "$R/server/Migrations/003_third.sql" "$R/server/Migrations/003_third_v2.sql"
expect_green "top file renamed, --contiguous alone" "contiguous from 001 to 003" --contiguous "$R/server/Migrations"
expect_red "top file renamed, --base" "base migration renamed: 003_third.sql -> 003_third_v2.sql" --base base "$R/server/Migrations"

# 6. A base file's bytes change.
R="$(new_repo changed)"
printf -- '-- edited\n' >>"$R/server/Migrations/001_init.sql"
expect_red "base file content changed" "base migration content changed: 001_init.sql" --base base "$R/server/Migrations"

# 7. Red proof 4: a new file whose number is not above the base max.
R="$(new_repo below)"
printf -- '-- late\n' >"$R/server/Migrations/003_late.sql"
expect_red "new number below base max" "new migration number not above base max 4: 003_late.sql" --base base "$R/server/Migrations"

# 8. Stale branch: base gained 005_a after the fork, branch added its own 005_b.
#    Still red (as a rename), with the hint that the tree does not contain REF.
R="$(new_repo stale)"
fgit -C "$R" checkout -qb work
fgit -C "$R" checkout -q base
printf -- '-- a\n' >"$R/server/Migrations/005_a.sql"
fgit -C "$R" add server/Migrations
fgit -C "$R" commit -qm landed
fgit -C "$R" checkout -q work
printf -- '-- b\n' >"$R/server/Migrations/005_b.sql"
expect_red "stale branch collision" "base migration renamed: 005_a.sql -> 005_b.sql" --base base "$R/server/Migrations"
grep -Fq "is not an ancestor of HEAD" "$CASE_OUT" || fail "stale branch: ancestor hint missing"

# 9. A base without the directory fails rather than passing as "nothing to compare".
R="$(new_repo nodir)"
mkdir -p "$R/other/Migrations"
printf -- '-- x\n' >"$R/other/Migrations/001_init.sql"
expect_red "base has no such directory" "has no directory other/Migrations/" --base base "$R/other/Migrations"

# 10. #6835: a gap is fine on a PR tree and red where contiguity is asked for.
#     The plain form stays duplicate-only (scripts/migrate.sh runs it on PR
#     trees); --contiguous is the track/main and landing check.
GAP="$SANDBOX/gap"
mkdir -p "$GAP"
printf -- '-- init\n' >"$GAP/001_init.sql"
printf -- '-- two\n' >"$GAP/002_two.sql"
printf -- '-- five\n' >"$GAP/005_five.sql"
# A flag after DIR would silently run the plain check; it is a usage error.
expect_red "flag after DIR" "unexpected argument after DIR: --contiguous" "$GAP" --contiguous
expect_green "gap, default mode (runner's check)" "3 migration files have unique numeric prefixes" "$GAP"
grep -Fq "contiguous" "$CASE_OUT" && fail "default mode printed a contiguity line"
expect_red "gap, --contiguous" "missing: 003 004" --contiguous "$GAP"
grep -Fq "not contiguous from 001 to 005" "$CASE_OUT" || fail "gap, --contiguous: range line missing"

# 11b. #8187: a gap that landed below a larger file is listed, never renamed.
printf '# note\n\n003 parallel lane unused\n004 parallel lane unused\n' >"$GAP/skipped_numbers.txt"
expect_green "gap on record" "skipped on record: 003 004" --contiguous "$GAP"
printf '003 parallel lane unused\n' >"$GAP/skipped_numbers.txt"
expect_red "one gap not on record" "missing: 004" --contiguous "$GAP"
printf '002 has a file\n003 a\n004 b\n' >"$GAP/skipped_numbers.txt"
expect_red "listed number has a file" "listed but has a file: 002" --contiguous "$GAP"
printf '003 a\n004 b\n006 later\n' >"$GAP/skipped_numbers.txt"
expect_red "listed above the largest" "listed above the largest migration: 006" --contiguous "$GAP"
printf '003\n004 b\n' >"$GAP/skipped_numbers.txt"
expect_red "no reason" "malformed line" --contiguous "$GAP"
printf '003 a\n003 b\n004 c\n' >"$GAP/skipped_numbers.txt"
expect_red "listed twice" "listed twice: 003" --contiguous "$GAP"
rm "$GAP/skipped_numbers.txt"

ZERO="$SANDBOX/zero"
mkdir -p "$ZERO"
printf -- '-- zero\n' >"$ZERO/000_zero.sql"
printf -- '-- init\n' >"$ZERO/001_init.sql"
expect_red "number below 001, --contiguous" "below 001: 000" --contiguous "$ZERO"

R="$(new_flat_repo flat)"
expect_green "contiguous tree, --contiguous" "contiguous from 001 to 003" --contiguous "$R/server/Migrations"
printf -- '-- fourth\n' >"$R/server/Migrations/004_fourth.sql"
expect_green "merged tree, next number" "contiguous from 001 to 004" --base base --contiguous "$R/server/Migrations"
grep -Fq "3 base files unchanged, 1 new file(s) above 3" "$CASE_OUT" || fail "merged tree, next number: base line missing"
expect_green "flag order: --contiguous before --base=REF" "contiguous from 001 to 004" --contiguous --base=base "$R/server/Migrations"

# A PR tree whose number skips one still open elsewhere: green with --base,
# red once contiguity is asked for on the merged tree.
R="$(new_flat_repo flat-gap)"
printf -- '-- fifth\n' >"$R/server/Migrations/005_fifth.sql"
expect_green "PR tree with a gap, --base" "3 base files unchanged, 1 new file(s) above 3" --base base "$R/server/Migrations"
expect_red "merged tree with a gap, --base --contiguous" "missing: 004" --base base --contiguous "$R/server/Migrations"

printf -- '-- fourth\n' >"$R/server/Migrations/004_fourth.sql"
expect_green "gap filled before landing" "3 base files unchanged, 2 new file(s) above 3" --base base --contiguous "$R/server/Migrations"
printf -- '-- altered\n' >>"$R/server/Migrations/003_third.sql"
expect_red "contiguous landing preserves bytes" "base migration content changed: 003_third.sql" --base base --contiguous "$R/server/Migrations"

# A new number not above the base max stays red with --contiguous too.
R="$(new_repo below-contiguous)"
printf -- '-- late\n' >"$R/server/Migrations/003_late.sql"
expect_red "new number below base max, --contiguous --base" "new migration number not above base max 4: 003_late.sql" --contiguous --base base "$R/server/Migrations"

echo "[migration-numbers-test] PASS"
