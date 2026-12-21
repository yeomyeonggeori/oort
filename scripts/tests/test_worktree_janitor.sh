#!/usr/bin/env bash
# Isolated proofs for scripts/worktree_janitor.sh. A local bare repository
# stands in for origin and a fake gh serves fixed PR/issue lists, so no GitHub
# state is read or written and no network is used. The real script runs
# against real git worktrees and branches inside a throwaway sandbox.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
JAN="$REPO_ROOT/scripts/worktree_janitor.sh"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/oort-worktree-janitor.XXXXXX")"
FIXTURE="$SANDBOX/repo"
OTHER="$SANDBOX/other"
WT="$SANDBOX/wt"
STATE="$SANDBOX/state"
BIN="$SANDBOX/bin"
OUT="$SANDBOX/out"
BUSY_PID=""
cleanup() {
  if [ -n "$BUSY_PID" ]; then kill "$BUSY_PID" 2>/dev/null || true; fi
  rm -rf "$SANDBOX"
}
trap cleanup EXIT INT TERM
mkdir -p "$STATE" "$BIN" "$WT"

fail() {
  echo "[worktree-janitor-test] FAIL: $*" >&2
  if [ -f "$OUT" ]; then cat "$OUT" >&2; fi
  exit 1
}

bash -n "$JAN" || fail "worktree_janitor.sh does not parse"

# Fake gh: serves the three lists from files, honours --limit like the real
# one, logs every call, and refuses anything else.
cat >"$BIN/gh" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$STATE/calls.log"
[ "\${FAKE_GH_FAIL:-0}" = "1" ] && { echo "fake gh: failing on purpose" >&2; exit 1; }
kind="\$1 \$2"; shift 2
state="" limit=30
while [ "\$#" -gt 0 ]; do
  case "\$1" in
    --state) state="\$2"; shift 2 ;;
    --limit) limit="\$2"; shift 2 ;;
    --search|--json) shift 2 ;;
    *) echo "fake gh: unexpected argument \$1" >&2; exit 1 ;;
  esac
done
case "\$kind \$state" in
  "pr list open") file="$STATE/open_prs.json" ;;
  "pr list merged") file="$STATE/merged.json" ;;
  "issue list open") file="$STATE/open_issues.json" ;;
  *) echo "fake gh: unexpected call \$kind \$state" >&2; exit 1 ;;
esac
jq ".[:\$limit]" "\$file"
EOF
chmod +x "$BIN/gh"

# lsof shim: the real lsof unless FAKE_LSOF_FAIL=1, which makes the process
# check fail the way a missing or broken lsof would.
REAL_LSOF="$(command -v lsof || true)"
[ -n "$REAL_LSOF" ] || fail "lsof is required for the in-use proofs"
cat >"$BIN/lsof" <<EOF
#!/usr/bin/env bash
[ "\${FAKE_LSOF_FAIL:-0}" = "1" ] && { echo "fake lsof: failing on purpose" >&2; exit 1; }
exec "$REAL_LSOF" "\$@"
EOF
chmod +x "$BIN/lsof"

REAL_GIT="$(command -v git)"
G() { "$REAL_GIT" -C "$FIXTURE" "$@"; }

git init -q --bare "$SANDBOX/origin.git"
git init -q "$FIXTURE"
G config user.name "Oort Janitor Fixture"
G config user.email "janitor-fixture@oort.invalid"
G remote add origin "$SANDBOX/origin.git"
printf 'base\n' >"$FIXTURE/state.txt"
G add state.txt
G commit -qm base
G branch -M main
BASE="$(G rev-parse HEAD)"
TREE="$(G rev-parse "HEAD^{tree}")"
G push -q origin main main:refs/heads/track/engine main:refs/heads/track/uxui
# A local track/engine that never moves: the stale local ref the old script read.
G branch track/engine "$BASE"

c() { G commit-tree "$TREE" -p "$1" -m "$2"; }    # new commit on top of $1
ENG="$BASE"; UX="$BASE"
merge_engine() { ENG="$(G commit-tree "$TREE" -p "$ENG" -p "$1" -m "merge $1")"; }
merge_uxui() { UX="$(G commit-tree "$TREE" -p "$UX" -p "$1" -m "merge $1")"; }
squash_engine() { ENG="$(c "$ENG" "squash $1")"; }

# Worktree tips.
T101="$(c "$BASE" w101)"; merge_engine "$T101"
T102="$(c "$BASE" w102)"; merge_uxui "$T102"
T103="$(c "$BASE" w103)"; merge_engine "$T103"
T104A="$(c "$BASE" w104a)"; squash_engine "$T104A"; T104B="$(c "$T104A" w104b)"
T105="$(c "$BASE" w105)"; merge_engine "$T105"
T106="$(c "$BASE" w106)"; squash_engine "$T106"
T42="$(c "$BASE" w42)"; merge_engine "$T42"
T421="$(c "$BASE" w421)"; merge_engine "$T421"
T108="$(c "$BASE" w108)"; merge_engine "$T108"
T109="$(c "$BASE" w109)"; merge_engine "$T109"
# Local branch tips (no worktree).
T201="$(c "$BASE" b201)"; merge_engine "$T201"
T202="$(c "$BASE" b202)"; squash_engine "$T202"
T203="$(c "$BASE" b203)"
T204="$(c "$BASE" b204)"; merge_engine "$T204"
T205A="$(c "$BASE" b205a)"; squash_engine "$T205A"; T205B="$(c "$T205A" b205b)"
# Remote branch tips.
T301="$(c "$BASE" r301)"; merge_engine "$T301"
T302="$(c "$BASE" r302)"; squash_engine "$T302"
T303A="$(c "$BASE" r303a)"; squash_engine "$T303A"
T305="$(c "$BASE" r305)"; merge_engine "$T305"
T306A="$(c "$BASE" r306a)"; squash_engine "$T306A"; T306B="$(c "$T306A" r306b)"
T307="$(c "$BASE" r307)"; merge_engine "$T307"      # landed, but an open PR targets it
# Pushed only in the race proof (section 9): 310 moves between the judgment
# and the delete push, 311 stays put (and shares its name with a tag), 312
# vanishes.
T310="$(c "$BASE" r310)"; merge_engine "$T310"; T310B="$(c "$T310" r310b)"
T311="$(c "$BASE" r311)"; merge_engine "$T311"
T312="$(c "$BASE" r312)"; merge_engine "$T312"
# Worktree that a process works in (section 10).
T110="$(c "$BASE" w110)"; merge_engine "$T110"
# A numberless release branch whose merged PR head is its tip: the one way a
# name without an issue number is reclaimed.
TREL="$(c "$BASE" rel)"; squash_engine "$TREL"

G push -q origin "$ENG:refs/heads/track/engine" "$UX:refs/heads/track/uxui" \
  "$T301:refs/heads/feat/301-merged" "$T302:refs/heads/feat/302-squash" \
  "$T303A:refs/heads/feat/303-moved" "$ENG:refs/heads/feat/304-claim" \
  "$T305:refs/heads/feat/305-openpr" "$T306B:refs/heads/feat/306-after" \
  "$T307:refs/heads/feat/307-base" "$BASE:refs/heads/docs/readme-pass" \
  "$T310B:refs/park/310b"
G fetch -q origin
[ "$(G rev-parse main)" = "$BASE" ] || fail "fixture: local main must stay stale"

wt() { G worktree add -q -b "$1" "$WT/$2" "$3"; }
wt feat/101-landed 101 "$T101"
wt feat/102-uxui 102 "$T102"
wt feat/103-dirty 103 "$T103"
printf 'edited\n' >>"$WT/103/state.txt"
wt fix/104-after 104 "$T104B"
wt feat/105-open 105 "$T105"
G worktree add -q "$WT/track-engine" track/engine
wt feat/106-slice 106 "$T106"
wt feat/107-claim 107 "$ENG"
wt feat/42-alpha 42 "$T42"
wt feat/421-beta 421 "$T421"
wt feat/108-here 108 "$T108"
wt feat/109-junk 109 "$T109"
# Numberless names cut fresh from the origin/main tip: ancestors, yet HOLD.
wt chore/tidy tidy "$BASE"
G worktree add -q --detach "$WT/detached" "$BASE"
mkdir -p "$WT/109/node_modules/pkg"; printf 'x\n' >"$WT/109/node_modules/pkg/index.js"
G branch feat/201-merged "$T201"
G branch feat/202-squash "$T202"
G branch feat/203-unmerged "$T203"
G branch feat/204-openpr "$T204"
G branch feat/205-after "$T205B"
G branch chore/notes "$BASE"
G branch chore/release-0150 "$TREL"

# After the fixture's last fetch, another clone moves feat/303-moved past the
# merged PR head. The fixture's origin/feat/303-moved is now stale at T303A.
git clone -q --branch feat/303-moved "$SANDBOX/origin.git" "$OTHER" 2>/dev/null
git -C "$OTHER" -c user.name=x -c user.email=x@oort.invalid commit -q --allow-empty -m r303b
git -C "$OTHER" push -q origin HEAD:refs/heads/feat/303-moved
[ "$(git --git-dir="$SANDBOX/origin.git" rev-parse refs/heads/feat/303-moved)" != "$T303A" ] \
  || fail "fixture: origin feat/303-moved must have moved"
[ "$(G rev-parse refs/remotes/origin/feat/303-moved)" = "$T303A" ] \
  || fail "fixture: the local tracking ref for 303 must stay stale"

jq -n '[{number: 9105, headRefName: "feat/105-open", baseRefName: "track/engine"},
        {number: 9204, headRefName: "feat/204-openpr", baseRefName: "track/engine"},
        {number: 9305, headRefName: "feat/305-openpr", baseRefName: "track/engine"},
        {number: 9307, headRefName: "feat/399-stacked", baseRefName: "feat/307-base"}]' >"$STATE/open_prs.json"
jq -n '[{number: 106}, {number: 107}, {number: 304}, {number: 999}]' >"$STATE/open_issues.json"
jq -n --arg a "$T104A" --arg b "$T106" --arg c "$T202" --arg d "$T205A" \
      --arg e "$T302" --arg f "$T303A" --arg g "$T203" --arg h "$T306A" --arg i "$TREL" '[
  {number: 8104, headRefName: "fix/104-after", headRefOid: $a, isCrossRepository: false},
  {number: 8106, headRefName: "feat/106-slice", headRefOid: $b, isCrossRepository: false},
  {number: 8202, headRefName: "feat/202-squash", headRefOid: $c, isCrossRepository: false},
  {number: 8205, headRefName: "feat/205-after", headRefOid: $d, isCrossRepository: false},
  {number: 8302, headRefName: "feat/302-squash", headRefOid: $e, isCrossRepository: false},
  {number: 8303, headRefName: "feat/303-moved", headRefOid: $f, isCrossRepository: false},
  {number: 8306, headRefName: "feat/306-after", headRefOid: $h, isCrossRepository: false},
  {number: 8203, headRefName: "feat/203-unmerged", headRefOid: $g, isCrossRepository: true},
  {number: 8150, headRefName: "chore/release-0150", headRefOid: $i, isCrossRepository: false}
]' >"$STATE/merged.json"

run_jan() { # runs from inside worktree 108, so 108 is "the current worktree"
  : >"$STATE/calls.log"
  (cd "$WT/108" && PATH="$BIN:$PATH" bash "$JAN" --since 2026-01-01 "$@") >"$OUT" 2>&1
}
snapshot() {
  { G for-each-ref --format='%(refname) %(objectname)' refs/heads
    git --git-dir="$SANDBOX/origin.git" for-each-ref --format='%(refname) %(objectname)' refs/heads
    G worktree list --porcelain | grep '^worktree ' ; } >"$1"
}
expect_row() { # class, name, optional reason fragment
  local line
  line="$(grep -E "^$1 .*(\[$2\]| $2  )" "$OUT" || true)"
  [ -n "$line" ] || fail "expected a $1 row for $2"
  if [ "$#" -ge 3 ]; then
    printf '%s' "$line" | grep -Fq -- "$3" || fail "$2: reason must mention '$3' (got: $line)"
  fi
}
expect_no_reclaim() {
  if grep -Eq "^(RECLAIM|JUNK) .*(\[$1\]| $1  )" "$OUT"; then fail "$1 must never be reclaimable"; fi
}
gh_calls_at_most() {
  local n
  n="$(wc -l <"$STATE/calls.log" | tr -d ' ')"
  [ "$n" -le "$1" ] || fail "gh was called $n times (limit $1)"
}

# 1. Report only, every pass: the classification table.
snapshot "$SANDBOX/before"
run_jan --branches --remote-branches || fail "dry-run exited non-zero"
expect_row RECLAIM feat/101-landed "origin/track/engine"     # landed + clean, local main/track stale
expect_row RECLAIM feat/102-uxui "origin/track/uxui"         # landed only on the UI track
expect_row HOLD feat/103-dirty "real uncommitted work"       # tracked file changed
expect_row HOLD fix/104-after "commits after the merge"      # tip moved past the merged PR head
expect_row HOLD feat/105-open "open PR #9105"                # open PR beats ancestry
expect_row KEEP track/engine "protected branch"              # track worktree
expect_row RECLAIM feat/106-slice "PR #8106 merged"          # slice landed, issue still open
expect_row HOLD feat/107-claim "goal issue #107 still open"  # fresh claim: ancestor, no commits
expect_row KEEP feat/108-here "current worktree"
expect_row JUNK feat/109-junk
expect_row RECLAIM feat/201-merged "origin/track/engine"
expect_row RECLAIM feat/202-squash "PR #8202 merged"
expect_row HOLD feat/203-unmerged "outside --since"          # cross-repo PR does not count
expect_row HOLD feat/204-openpr "open PR #9204"
expect_row HOLD feat/205-after "commits after the merge"
expect_row RECLAIM feat/301-merged "origin/track/engine"
expect_row RECLAIM feat/302-squash "PR #8302 merged"
expect_row HOLD feat/303-moved "not fetched"                 # live tip, not the stale tracking ref
expect_row HOLD feat/304-claim "goal issue #304 still open"
expect_row HOLD feat/305-openpr "open PR #9305"
expect_row HOLD feat/306-after "commits after the merge"     # remote tip differs from PR head
expect_row HOLD feat/307-base "base of open PR #9307"        # deleting a PR's base closes the PR
expect_row HOLD chore/tidy "no issue number"                 # numberless worktree at origin/main
expect_row HOLD chore/notes "no issue number"                # numberless local branch at origin/main
expect_row HOLD docs/readme-pass "no issue number"           # numberless remote branch at origin/main
expect_row RECLAIM chore/release-0150 "PR #8150 merged"      # numberless, but a merged PR head is its tip
grep -Eq '^HOLD .*\[\(detached\)\] no issue number' "$OUT" || fail "a detached worktree must be HOLD"
for name in main track/engine track/uxui feat/103-dirty fix/104-after feat/105-open \
            chore/tidy chore/notes docs/readme-pass \
            feat/107-claim feat/108-here feat/203-unmerged feat/204-openpr feat/205-after \
            feat/303-moved feat/304-claim feat/305-openpr feat/306-after feat/307-base; do
  expect_no_reclaim "$name"
done
grep -Fq "gh calls=3" "$OUT" || fail "summary must report three gh calls"
gh_calls_at_most 3
grep -Fq "merged:>=2026-01-01" "$STATE/calls.log" || fail "merged list must be bounded by --since"
snapshot "$SANDBOX/after"
cmp -s "$SANDBOX/before" "$SANDBOX/after" || fail "dry-run must change nothing"

# 2. --branches alone (no --cleanup) deletes nothing.
run_jan --branches || fail "--branches exited non-zero"
snapshot "$SANDBOX/after"
cmp -s "$SANDBOX/before" "$SANDBOX/after" || fail "--branches without --cleanup must delete nothing"

# 3. gh failing: nothing is judged landed through gh, and --cleanup deletes nothing.
: >"$STATE/calls.log"
(cd "$WT/108" && FAKE_GH_FAIL=1 PATH="$BIN:$PATH" bash "$JAN" --cleanup --branches --remote-branches) \
  >"$OUT" 2>&1 || fail "gh failure must degrade to HOLD, not crash"
grep -Fq "gh unavailable" "$OUT" || fail "gh failure must be named"
gh_calls_at_most 3
snapshot "$SANDBOX/after"
cmp -s "$SANDBOX/before" "$SANDBOX/after" || fail "with gh failing, --cleanup must delete nothing"

# 4. A merged list that reaches its limit fails before anything is removed.
: >"$STATE/calls.log"
if (cd "$WT/108" && WORKTREE_JANITOR_GH_LIMIT=8 PATH="$BIN:$PATH" bash "$JAN" --since 2026-01-01 \
      --cleanup --branches --remote-branches) >"$OUT" 2>&1; then
  fail "a merged list at its limit must fail the run"
fi
grep -Fq "may be truncated" "$OUT" || fail "truncation must be named"
grep -Fq -- "--since" "$OUT" || fail "truncation must point at a narrower --since"
snapshot "$SANDBOX/after"
cmp -s "$SANDBOX/before" "$SANDBOX/after" || fail "a truncated list must delete nothing"

# 5. --issue 42 touches only feat/42-...; 421 and other landed worktrees stay.
run_jan --issue 42 --cleanup || fail "--issue 42 --cleanup exited non-zero"
[ ! -d "$WT/42" ] || fail "--issue 42 must remove the landed 42 worktree"
[ -d "$WT/421" ] || fail "--issue 42 must not touch feat/421-beta"
[ -d "$WT/101" ] || fail "--issue 42 must not touch other issues' worktrees"
if grep -Fq "feat/421-beta" "$OUT"; then fail "--issue 42 must not even list feat/421-beta"; fi
G rev-parse -q --verify refs/heads/feat/42-alpha >/dev/null || fail "worktree removal must keep the branch"
gh_calls_at_most 3

# 6. --cleanup --branches: landed worktrees go, then landed local branches go.
run_jan --cleanup --branches || fail "--cleanup --branches exited non-zero"
for d in 101 102 106 421; do [ ! -d "$WT/$d" ] || fail "worktree $d must be reclaimed"; done
for d in 103 104 105 107 108 109 track-engine tidy detached; do [ -d "$WT/$d" ] || fail "worktree $d must stay"; done
for b in feat/201-merged feat/202-squash feat/101-landed feat/42-alpha chore/release-0150; do
  if G rev-parse -q --verify "refs/heads/$b" >/dev/null; then fail "local branch $b must be deleted"; fi
done
for b in main track/engine feat/203-unmerged feat/204-openpr feat/205-after feat/103-dirty feat/107-claim \
         chore/notes chore/tidy; do
  G rev-parse -q --verify "refs/heads/$b" >/dev/null || fail "local branch $b must stay"
done
git --git-dir="$SANDBOX/origin.git" rev-parse -q --verify refs/heads/feat/301-merged >/dev/null \
  || fail "--branches must not touch remote branches"
gh_calls_at_most 3

# 7. --cleanup --remote-branches: only landed remote branches whose live tip matches go.
run_jan --cleanup --remote-branches || fail "--cleanup --remote-branches exited non-zero"
o() { git --git-dir="$SANDBOX/origin.git" rev-parse -q --verify "refs/heads/$1" >/dev/null; }
for b in feat/301-merged feat/302-squash; do
  if o "$b"; then fail "remote branch $b must be deleted"; fi
done
for b in main track/engine track/uxui feat/303-moved feat/304-claim feat/305-openpr feat/306-after feat/307-base \
         docs/readme-pass; do
  o "$b" || fail "remote branch $b must stay"
done
gh_calls_at_most 3

# 8. The existing junk path still works: --include-junk-dirty removes the
#    junk-only worktree, and a tracked edit still blocks removal.
run_jan --cleanup --include-junk-dirty || fail "--cleanup --include-junk-dirty exited non-zero"
[ ! -d "$WT/109" ] || fail "--include-junk-dirty must remove the junk-only worktree"
[ -d "$WT/103" ] || fail "--include-junk-dirty must keep a worktree with tracked edits"
[ -d "$WT/107" ] || fail "--include-junk-dirty must keep the fresh claim"

# 9. Remote tips are read again right before the delete push. A git shim
#    lets the first ls-remote (the judgment) return, then moves 310 and
#    deletes 312 on the origin. 310 must survive at its new tip, 312 is
#    skipped, 311 (unchanged) is deleted while its same-name tag stays.
cat >"$BIN/git" <<EOF
#!/usr/bin/env bash
if [ "\${FAKE_GIT_RACE:-0}" = "1" ] && [ ! -e "$STATE/race.done" ]; then
  for a in "\$@"; do
    if [ "\$a" = ls-remote ]; then
      "$REAL_GIT" "\$@"; rc=\$?
      : >"$STATE/race.done"
      "$REAL_GIT" --git-dir="$SANDBOX/origin.git" update-ref refs/heads/feat/310-race "$T310B"
      "$REAL_GIT" --git-dir="$SANDBOX/origin.git" update-ref -d refs/heads/feat/312-gone
      exit "\$rc"
    fi
  done
fi
exec "$REAL_GIT" "\$@"
EOF
chmod +x "$BIN/git"
G push -q origin "$T310:refs/heads/feat/310-race" "$T311:refs/heads/feat/311-steady" \
  "$T312:refs/heads/feat/312-gone" "$T311:refs/tags/feat/311-steady"
G fetch -q origin
export FAKE_GIT_RACE=1
run_jan --cleanup --remote-branches || fail "--cleanup --remote-branches (race) exited non-zero"
unset FAKE_GIT_RACE
[ -e "$STATE/race.done" ] || fail "fixture: the race shim never fired"
expect_row RECLAIM feat/310-race                              # judged on the old tip
[ "$(git --git-dir="$SANDBOX/origin.git" rev-parse -q --verify refs/heads/feat/310-race || true)" = "$T310B" ] \
  || fail "a remote branch whose tip moved after the judgment must stay at its new tip"
grep -Eq '^SKIP .* feat/310-race  tip changed' "$OUT" || fail "the moved branch must be reported as skipped"
grep -Eq '^SKIP .* feat/312-gone  tip changed' "$OUT" || fail "the vanished branch must be reported as skipped"
if o feat/311-steady; then fail "an unchanged landed remote branch must be deleted"; fi
git --git-dir="$SANDBOX/origin.git" rev-parse -q --verify refs/tags/feat/311-steady >/dev/null \
  || fail "deleting a branch must not touch a tag with the same name"
grep -Fq "skipped=2" "$OUT" || fail "summary must count two skipped remote branches"

# 10. A worktree that a process works in is never removed; a failing process
#     check also keeps it. Once the process is gone, it is removed.
wt feat/110-busy 110 "$T110"
# The process works in a subfolder (an empty one keeps the tree clean), so
# both "the folder itself" and "below it" are proven by the match.
mkdir -p "$WT/110/sub"
(cd "$WT/110/sub" && exec sleep 300) &
BUSY_PID=$!
REAL_110="$(cd "$WT/110/sub" && pwd -P)"
seen=0
for _ in $(seq 1 50); do
  if "$REAL_LSOF" -a -p "$BUSY_PID" -d cwd -Fn 2>/dev/null | grep -qxF "n$REAL_110"; then seen=1; break; fi
  sleep 0.1
done
[ "$seen" -eq 1 ] || fail "fixture: the busy process never showed its cwd"
run_jan --issue 110 --cleanup || fail "--issue 110 --cleanup (busy) exited non-zero"
[ -d "$WT/110" ] || fail "a worktree a process works in must stay"
expect_row HOLD feat/110-busy "in use: process $BUSY_PID"
kill "$BUSY_PID"; wait "$BUSY_PID" 2>/dev/null || true; BUSY_PID=""
export FAKE_LSOF_FAIL=1
run_jan --issue 110 --cleanup || fail "--issue 110 --cleanup (lsof failing) exited non-zero"
unset FAKE_LSOF_FAIL
[ -d "$WT/110" ] || fail "a failing process check must keep the worktree"
expect_row HOLD feat/110-busy "process check unavailable"
run_jan --issue 110 --cleanup || fail "--issue 110 --cleanup (idle) exited non-zero"
[ ! -d "$WT/110" ] || fail "an idle landed worktree must be removed"

echo "[worktree-janitor-test] PASS: worktree/branch reclaim proofs are green"
