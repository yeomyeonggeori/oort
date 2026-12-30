#!/usr/bin/env bash
# Isolated red/green proofs for the two light merge-result lanes of
# scripts/verify_merge_tree.sh (#6808): --rust-check and --i18n-check.
#
# What each case says:
#   * Each arm alone is green under the lane, and the two arms merged are RED
#     for the named reason (compiler error / stale generated file). Without the
#     per-arm greens a RED could be a lockfile, --locked or missing-tool failure
#     rather than the merge.
#   * With the lane off, the same broken merge exits 0 and the run table is the
#     pre-#6808 table, row for row (regression 0 for --typecheck-only callers).
#   * When either lane is on, the other one is listed as skip with a reason.
#   * The cargo target lives outside the throw-away merge tree and survives it.
#   * The cargo check covers exactly what the PR CI rust job compiles: the same
#     workspace, targets, lockfile and manifest as its nextest line (#8031 folded
#     the job's own cargo check into that build). The i18n lane calls the core
#     package's existing i18n:check script.
#
# The script under test is the real file, copied into a synthetic repository
# with a bare origin. No network: the gate's fetch hits the local bare origin.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
GATE="$REPO_ROOT/scripts/verify_merge_tree.sh"
ALIGN="$REPO_ROOT/scripts/check_track_alignment.sh"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/momo-merge-tree-lanes.XXXXXX")"
FIXTURE="$SANDBOX/repo"
cleanup() { rm -rf "$SANDBOX"; }
trap cleanup EXIT INT TERM

CASES=0
fail() { echo "[merge-tree-lanes-test] FAIL: $*" >&2; exit 1; }
pass() { CASES=$((CASES + 1)); echo "[merge-tree-lanes-test] ok: $*"; }

for tool in git npm node cargo; do
  command -v "$tool" >/dev/null 2>&1 || fail "missing required command: $tool"
done

# The gate's temp tree and the default cargo target both land in the sandbox.
export TMPDIR="$SANDBOX/tmp"
export XDG_CACHE_HOME="$SANDBOX/cache"
mkdir -p "$TMPDIR" "$XDG_CACHE_HOME"
unset MERGE_TREE_CARGO_TARGET MERGE_TREE_BASE MERGE_TREE_HEAD CARGO_TARGET_DIR

# ---- drift guards against the real repository --------------------------------
PR_CI="$REPO_ROOT/.github/workflows/pr-ci.yml"
rust_job="$(awk '/^  rust_build:$/{on=1; print; next} on && /^  [A-Za-z0-9_-]+:$/{exit} on{print}' "$PR_CI")"
[ -n "$rust_job" ] || fail "rust job not found in $PR_CI"
ci_line="$(grep -E '^ +cargo nextest archive ' <<<"$rust_job" || true)"
[ "$(grep -c . <<<"$ci_line")" = "1" ] || fail "expected exactly one cargo nextest archive line in the rust_build job: $ci_line"
gate_line="$(grep -E 'run_lane "rust check \(cargo check\)"' "$GATE" || true)"
[ "$(grep -c . <<<"$gate_line")" = "1" ] || fail "expected exactly one --rust-check lane in verify_merge_tree.sh: $gate_line"
# What is compiled, as sorted words. Timing and archive output options do not change target selection.
scope_words() { tr -s ' ' '\n' | grep -vxF -- '--no-fail-fast' | LC_ALL=C sort; }
ci_scope="$(sed -E 's/^ +cargo nextest archive //; s/ --timings --zstd-level 1 --archive-file "[^"]+"$//' <<<"$ci_line" | scope_words)"
gate_scope="$(sed -E 's/^.*"\$CARGO_TARGET" cargo check //' <<<"$gate_line" | scope_words)"
[ "$ci_scope" = "$gate_scope" ] \
  || fail "verify_merge_tree.sh --rust-check does not compile what the PR CI rust job compiles:
CI:   $(tr '\n' ' ' <<<"$ci_scope")
gate: $(tr '\n' ' ' <<<"$gate_scope")"
pass "--rust-check compiles what the PR CI rust job compiles"

core_check="$(node -e 'const p=require(process.argv[1]); process.stdout.write(p.scripts&&p.scripts["i18n:check"]||"")' \
  "$REPO_ROOT/packages/momo-core/package.json")"
case "$core_check" in
  *"generate.mjs --check"*"direct-copy.mjs check"*) ;;
  *) fail "core i18n:check no longer runs generated + direct-copy checks: $core_check" ;;
esac
grep -Fq '"packages/momo-core" npm run i18n:check' "$GATE" \
  || fail "verify_merge_tree.sh --i18n-check does not call the core i18n:check script"
pass "--i18n-check calls the core package's existing i18n:check (generated + direct-copy)"

# ---- synthetic repository ----------------------------------------------------
git init -q --bare "$SANDBOX/origin.git"
git init -q "$FIXTURE"
git -C "$FIXTURE" config user.name "Oort Merge Tree Fixture"
git -C "$FIXTURE" config user.email "merge-tree-fixture@oort.invalid"
git -C "$FIXTURE" config commit.gpgsign false
git -C "$FIXTURE" remote add origin "$SANDBOX/origin.git"

mkdir -p "$FIXTURE/scripts" "$FIXTURE/clients/web" "$FIXTURE/clients/mobile" \
  "$FIXTURE/packages/momo-core/tooling" "$FIXTURE/packages/momo-core/catalogs" \
  "$FIXTURE/packages/momo-core/generated" "$FIXTURE/server-rust/demo/src"
cp "$GATE" "$ALIGN" "$FIXTURE/scripts/"
printf '#!/usr/bin/env bash\nexit 0\n' >"$FIXTURE/scripts/design_preflight_web.sh"
chmod +x "$FIXTURE/scripts/"*.sh
printf 'node_modules/\nserver-rust/target/\n' >"$FIXTURE/.gitignore"

# Identical committed lockfiles keep the gate on its borrow-node_modules path.
for dir in . clients/web clients/mobile; do
  printf '{"lockfileVersion":3}\n' >"$FIXTURE/$dir/package-lock.json"
  mkdir -p "$FIXTURE/$dir/node_modules"
done
printf '{"private":true,"scripts":{"typecheck":"true","test":"true","lint":"true"}}\n' \
  >"$FIXTURE/clients/web/package.json"
printf '{"private":true,"scripts":{"typecheck":"true","test":"true"}}\n' \
  >"$FIXTURE/clients/mobile/package.json"
printf '{"private":true,"scripts":{"typecheck":"true","test":"true","i18n:check":"node tooling/check.mjs"}}\n' \
  >"$FIXTURE/packages/momo-core/package.json"

# A miniature "generated catalog" check: the generated file must equal what the
# catalogs derive (a key count header plus the sorted keys).
cat >"$FIXTURE/packages/momo-core/tooling/check.mjs" <<'EOF'
import {readFileSync, readdirSync} from 'node:fs';
const keys = readdirSync('catalogs').sort()
  .flatMap(f => Object.keys(JSON.parse(readFileSync('catalogs/' + f, 'utf8')))).sort();
const want = '// count: ' + keys.length + '\n' + keys.join('\n') + '\n';
if (readFileSync('generated/keys.txt', 'utf8') !== want) {
  console.error('Stale generated i18n file: keys.txt');
  process.exit(1);
}
EOF
printf '{"a.one":"A"}\n' >"$FIXTURE/packages/momo-core/catalogs/a.json"
printf '{"m.one":"M"}\n' >"$FIXTURE/packages/momo-core/catalogs/m.json"
printf '{"z.one":"Z"}\n' >"$FIXTURE/packages/momo-core/catalogs/z.json"
printf '// count: 3\na.one\nm.one\nz.one\n' >"$FIXTURE/packages/momo-core/generated/keys.txt"

cat >"$FIXTURE/server-rust/Cargo.toml" <<'EOF'
[workspace]
members = ["demo"]
resolver = "2"
EOF
cat >"$FIXTURE/server-rust/demo/Cargo.toml" <<'EOF'
[package]
name = "demo"
version = "0.1.0"
edition = "2021"
publish = false
EOF
cat >"$FIXTURE/server-rust/demo/src/lib.rs" <<'EOF'
pub mod caller_one;
pub mod names;
EOF
cat >"$FIXTURE/server-rust/demo/src/names.rs" <<'EOF'
pub fn greet() -> &'static str {
    "hi"
}
EOF
cat >"$FIXTURE/server-rust/demo/src/caller_one.rs" <<'EOF'
pub fn one() -> &'static str {
    crate::names::greet()
}
EOF
cargo generate-lockfile --offline --quiet --manifest-path "$FIXTURE/server-rust/Cargo.toml"

git -C "$FIXTURE" add -A
git -C "$FIXTURE" commit -qm base
git -C "$FIXTURE" branch -M main
BASE_SHA="$(git -C "$FIXTURE" rev-parse HEAD)"

commit_arm() {
  local branch="$1" msg="$2"
  git -C "$FIXTURE" add -A
  git -C "$FIXTURE" commit -qm "$msg"
  git -C "$FIXTURE" branch -f "$branch" HEAD
  git -C "$FIXTURE" checkout -q --detach "$BASE_SHA"
}
git -C "$FIXTURE" checkout -q --detach "$BASE_SHA"

# Server arms: A renames greet -> salute (and its one caller); B adds a second
# caller of greet in a new file. Each compiles; the text merge is clean; the
# merged crate does not compile.
cat >"$FIXTURE/server-rust/demo/src/names.rs" <<'EOF'
pub fn salute() -> &'static str {
    "hi"
}
EOF
cat >"$FIXTURE/server-rust/demo/src/caller_one.rs" <<'EOF'
pub fn one() -> &'static str {
    crate::names::salute()
}
EOF
commit_arm rust-a "rust arm a: rename greet"
cat >"$FIXTURE/server-rust/demo/src/lib.rs" <<'EOF'
pub mod caller_one;
pub mod caller_two;
pub mod names;
EOF
cat >"$FIXTURE/server-rust/demo/src/caller_two.rs" <<'EOF'
pub fn two() -> &'static str {
    crate::names::greet()
}
EOF
commit_arm rust-b "rust arm b: second greet caller"

# Screen arms: each adds one key in a different catalog and regenerates. Both
# rewrite the count header to the same "4", so the text merge is clean, but the
# merged catalogs hold 5 keys.
printf '{"a.one":"A","a.two":"A2"}\n' >"$FIXTURE/packages/momo-core/catalogs/a.json"
printf '// count: 4\na.one\na.two\nm.one\nz.one\n' >"$FIXTURE/packages/momo-core/generated/keys.txt"
commit_arm i18n-a "i18n arm a: add a.two"
printf '{"z.one":"Z","z.two":"Z2"}\n' >"$FIXTURE/packages/momo-core/catalogs/z.json"
printf '// count: 4\na.one\nm.one\nz.one\nz.two\n' >"$FIXTURE/packages/momo-core/generated/keys.txt"
commit_arm i18n-b "i18n arm b: add z.two"

# Tracks hold arm A on top of main, so the gate's contains-main check passes.
git -C "$FIXTURE" push -q origin \
  "$BASE_SHA:refs/heads/main" \
  "refs/heads/rust-a:refs/heads/track/engine" \
  "refs/heads/i18n-a:refs/heads/track/uxui"
git -C "$FIXTURE" checkout -q main

# Precondition: the arm pairs merge cleanly as text (otherwise RED would be a
# merge conflict, not the lane).
git -C "$FIXTURE" merge-tree --write-tree rust-a rust-b >/dev/null \
  || fail "fixture: rust arms do not merge cleanly"
git -C "$FIXTURE" merge-tree --write-tree i18n-a i18n-b >/dev/null \
  || fail "fixture: i18n arms do not merge cleanly"

OUT="$SANDBOX/out"
gate() { (cd "$FIXTURE" && scripts/verify_merge_tree.sh "$@") >"$OUT" 2>&1; }
table() {
  sed -n '/===== 실행표/,/^\[merge-tree\] =====*$/p' "$OUT" \
    | sed -e '1d' -e '$d' -e 's/^\[merge-tree\]   //'
}
no_tmp_left() {
  if compgen -G "$TMPDIR/momo-merge-tree-*" >/dev/null; then
    fail "$1: the gate left its temp tree behind: $(ls "$TMPDIR")"
  fi
}

# ---- regression 0: lanes off ---------------------------------------------------
EXPECTED_TABLE="$(cat <<'EOF'
green  core typecheck
green  web typecheck
green  phone typecheck
skip   core suite (--typecheck-only)
skip   web suite (--typecheck-only)
skip   phone suite (--typecheck-only)
green  copy scan (web + core)
green  web lint (eslint)
EOF
)"
gate --base origin/track/engine --head rust-b --typecheck-only \
  || fail "lanes off: broken rust merge must not fail the typecheck-only run: $(cat "$OUT")"
[ "$(table)" = "$EXPECTED_TABLE" ] \
  || fail "lanes off: --typecheck-only run table changed:
$(table)"
if grep -Eq 'rust check|i18n check|cargo target' "$OUT"; then
  fail "lanes off: a light lane ran or was listed: $(cat "$OUT")"
fi
pass "lanes off: broken server merge exits 0 and the --typecheck-only table is the pre-#6808 table"
gate --base origin/track/uxui --head i18n-b --typecheck-only \
  || fail "lanes off: stale-generated merge must not fail without --i18n-check: $(cat "$OUT")"
[ "$(table)" = "$EXPECTED_TABLE" ] || fail "lanes off (i18n pair): table changed: $(table)"
pass "lanes off: stale-generated screen merge exits 0 with the unchanged table"
no_tmp_left "lanes off"

# ---- --rust-check ------------------------------------------------------------
DEFAULT_TARGET="$XDG_CACHE_HOME/momo-merge-tree/cargo-target"
gate --base origin/main --head rust-a --typecheck-only --rust-check \
  || fail "rust arm A alone must be green: $(cat "$OUT")"
grep -Fxq 'green  rust check (cargo check)' <<<"$(table)" || fail "rust arm A: no green row: $(table)"
grep -Fxq 'skip   i18n check (--i18n-check 꺼짐)' <<<"$(table)" || fail "rust arm A: i18n lane not listed as skip: $(table)"
[ -d "$DEFAULT_TARGET/debug" ] || fail "default cargo target was not used or did not survive cleanup: $DEFAULT_TARGET"
no_tmp_left "rust arm A"
pass "--rust-check: arm A alone green, i18n listed as skip, default target outside the temp tree survives"

CUSTOM_TARGET="$SANDBOX/custom-target"
MERGE_TREE_CARGO_TARGET="$CUSTOM_TARGET" gate --base origin/main --head rust-b --typecheck-only --rust-check \
  || fail "rust arm B alone must be green: $(cat "$OUT")"
grep -Fxq 'green  rust check (cargo check)' <<<"$(table)" || fail "rust arm B: no green row: $(table)"
[ -d "$CUSTOM_TARGET/debug" ] || fail "MERGE_TREE_CARGO_TARGET was not used: $CUSTOM_TARGET"
pass "--rust-check: arm B alone green, MERGE_TREE_CARGO_TARGET honoured"

if gate --base origin/track/engine --head rust-b --typecheck-only --rust-check; then
  fail "--rust-check: merged arms must be RED: $(cat "$OUT")"
fi
grep -Fxq 'RED    rust check (cargo check)' <<<"$(table)" || fail "merged rust arms: no RED row: $(table)"
grep -Eq 'error\[E0425\]: cannot find function .greet.' "$OUT" \
  || fail "merged rust arms: RED for the wrong reason (no unresolved greet): $(cat "$OUT")"
for row in 'green  core typecheck' 'green  web typecheck' 'green  phone typecheck'; do
  grep -Fxq "$row" <<<"$(table)" || fail "merged rust arms: existing row lost: $row"
done
no_tmp_left "merged rust arms"
pass "--rust-check: each-green server arms are RED merged, for the unresolved function"

if MERGE_TREE_CARGO_TARGET="relative/target" gate --base origin/main --head rust-a --rust-check; then
  fail "relative MERGE_TREE_CARGO_TARGET must be refused"
fi
grep -Fq '절대 경로' "$OUT" || fail "relative target: refusal reason missing: $(cat "$OUT")"
pass "--rust-check: relative MERGE_TREE_CARGO_TARGET refused"

# ---- --i18n-check ------------------------------------------------------------
gate --base origin/main --head i18n-a --typecheck-only --i18n-check \
  || fail "i18n arm A alone must be green: $(cat "$OUT")"
grep -Fxq 'green  i18n check (generated + direct-copy ledger)' <<<"$(table)" || fail "i18n arm A: no green row: $(table)"
grep -Fxq 'skip   rust check (--rust-check 꺼짐)' <<<"$(table)" || fail "i18n arm A: rust lane not listed as skip: $(table)"
gate --base origin/main --head i18n-b --typecheck-only --i18n-check \
  || fail "i18n arm B alone must be green: $(cat "$OUT")"
grep -Fxq 'green  i18n check (generated + direct-copy ledger)' <<<"$(table)" || fail "i18n arm B: no green row: $(table)"
pass "--i18n-check: each screen arm alone green, rust listed as skip"

if gate --base origin/track/uxui --head i18n-b --typecheck-only --i18n-check; then
  fail "--i18n-check: merged arms must be RED: $(cat "$OUT")"
fi
grep -Fxq 'RED    i18n check (generated + direct-copy ledger)' <<<"$(table)" || fail "merged i18n arms: no RED row: $(table)"
grep -Fq 'Stale generated i18n file: keys.txt' "$OUT" \
  || fail "merged i18n arms: RED for the wrong reason: $(cat "$OUT")"
no_tmp_left "merged i18n arms"
pass "--i18n-check: text-clean screen arms are RED merged, for the stale generated file"

# ---- both on -------------------------------------------------------------------
if gate --base origin/track/engine --head rust-b --typecheck-only --rust-check --i18n-check; then
  fail "both lanes: broken rust merge must be RED"
fi
grep -Fxq 'RED    rust check (cargo check)' <<<"$(table)" || fail "both lanes: no rust RED row: $(table)"
grep -Fxq 'green  i18n check (generated + direct-copy ledger)' <<<"$(table)" || fail "both lanes: no i18n green row: $(table)"
pass "both lanes on: each reports its own verdict"

echo "[merge-tree-lanes-test] PASS $CASES cases"
