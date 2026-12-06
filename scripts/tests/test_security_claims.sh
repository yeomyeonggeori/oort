#!/usr/bin/env bash
# Red-proof regression for scripts/check_security_claims.py (SEC-02, #4224).
# Part 1 builds a tiny fixture repo, proves it green, then breaks it one way at a time
# (every red must carry its own code, so a red for another reason fails the case).
# Part 2 runs the real tree: green, the no-PyYAML fallback parser, and two sabotages of
# the real files. Part 1 also records the one thing the lint cannot see (a gutted test body).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
GATE="$ROOT/scripts/check_security_claims.py"
T="$(mktemp -d "${TMPDIR:-/tmp}/security-claims.XXXXXX")"
trap 'rm -rf "$T"' EXIT
fail=0

fresh() {
  rm -rf "$T/f"; local f="$T/f"
  mkdir -p "$f/scripts/tests" "$f/docs/security" "$f/infra/security-pack" "$f/.github/workflows" "$f/scripts" \
    "$f/server-rust/crates/foo/src" "$f/server-rust/crates/foo/tests" "$f/packages/momo-core/src"
  printf '[package]\nname = "foo"\nversion = "0.0.0"\n' > "$f/server-rust/crates/foo/Cargo.toml"
  cat > "$f/server-rust/crates/foo/src/lib.rs" <<'RS'
// the_commented_test_name_is_not_a_test
fn a_helper_that_is_not_a_test() {}

#[cfg(test)]
mod tests {
    #[test]
    fn a_unit_test() { assert_eq!(1 + 1, 2); }
}
RS
  cat > "$f/server-rust/crates/foo/tests/iso_pg.rs" <<'RS'
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn an_ignored_pg_test() { assert!(true); }
RS
  cat > "$f/packages/momo-core/src/x.test.ts" <<'TS'
describe('x', () => {
  it("refuses the bad thing", () => { expect(1).toBe(1); });
  it.skip("a skipped one", () => {});
});
TS
  printf '#!/bin/sh\nexit 0\n' > "$f/scripts/gate.sh"
  printf '#!/bin/sh\nexit 0\n' > "$f/scripts/tests/test_control.sh"
  printf 'tenant-isolation foo iso_pg\n' > "$f/infra/security-pack/selection.txt"
  printf 'name: pr-ci\njobs:\n  x:\n    steps:\n      - run: scripts/gate.sh\n      - run: scripts/tests/test_control.sh\n      # scripts/only_in_comment.sh\n' > "$f/.github/workflows/pr-ci.yml"
  printf 'name: nightly\n' > "$f/.github/workflows/security-nightly.yml"
  printf '#!/bin/sh\nscripts/local_only.sh\n' > "$f/scripts/local_gate.sh"
  printf '#!/bin/sh\n' > "$f/scripts/local_only.sh"; printf '#!/bin/sh\n' > "$f/scripts/only_in_comment.sh"
  printf -- '- <!-- limit:LIM-1 -->**Not end-to-end encrypted.** The server reads message content.\n' > "$f/SECURITY.md"
  cat > "$f/docs/security/claims.yaml" <<'Y'
version: 1
claims:
  - id: T-1
    claim: "A unit test proves this claim in PR CI."
    scope: "Fixture claim, unit test, pr-ci lane."
    priority: P0
    runs: pr-ci
    proofs:
      - "server-rust/crates/foo/src/lib.rs#a_unit_test"
    sabotage:
      how: "Break the assertion and the unit test goes red."
      evidence: "scripts/tests/test_control.sh"
  - id: T-2
    claim: "An ignored PG test in the Security pack selection proves this."
    scope: "Fixture claim, selected PG target, pr-ci lane."
    priority: P1
    runs: pr-ci
    proofs:
      - "server-rust/crates/foo/tests/iso_pg.rs#an_ignored_pg_test"
  - id: T-3
    claim: "A vitest title and a wired script prove this claim."
    scope: "Fixture claim, TS test and script, pr-ci lane."
    priority: P1
    runs: pr-ci
    proofs:
      - "packages/momo-core/src/x.test.ts::refuses the bad thing"
      - "script:scripts/gate.sh"
  - id: T-4
    claim: "A local-only script proves this claim, honestly labelled local."
    scope: "Fixture claim, local lane."
    priority: P1
    runs: local
    proofs:
      - "script:scripts/local_only.sh"
limits:
  - id: LIM-1
    text: "Not end-to-end encrypted."
    docs:
      - "SECURITY.md"
Y
}
expect() { # name want needle [extra gate args...]
  local name="$1" want="$2" needle="$3"; shift 3
  local out rc
  out="$(python3 "$GATE" --root "$T/f" --require-limits LIM-1 "$@" 2>&1)"; rc=$?
  if [ "$rc" -ne "$want" ] || { [ -n "$needle" ] && ! grep -qF -- "$needle" <<<"$out"; }; then
    echo "FAIL $name (rc=$rc, wanted $want, needle: ${needle:-none})"; echo "$out" | sed 's/^/    /'; fail=1
  else echo "ok   $name"; fi
}
ed() { python3 - "$@" <<'P'
import sys
f,old,new=sys.argv[1:4]
s=open(f).read()
assert old in s,(f,old)
open(f,'w').write(s.replace(old,new,1))
P
}
C() { echo "$T/f/docs/security/claims.yaml"; }

fresh; expect "fixture green baseline" 0 "green: 4 claims"

# --- the four required reds, one sabotage each ---
fresh; ed "$(C)" $'    proofs:\n      - "server-rust/crates/foo/tests/iso_pg.rs#an_ignored_pg_test"\n' $'    proofs: []\n'
expect "E1 claim without any proof" 1 "E1 T-2"
fresh; ed "$(C)" "#a_unit_test" "#a_test_that_does_not_exist"
expect "E2 selector matches no test" 1 "E2 T-1"
fresh; printf '' > "$T/f/infra/security-pack/selection.txt"
expect "E3 pr-ci claim whose ignored PG test left the selection" 1 "E3 T-2"
fresh; ed "$(C)" $'    sabotage:\n      how: "Break the assertion and the unit test goes red."\n      evidence: "scripts/tests/test_control.sh"\n' ''
expect "E4 P0 claim without sabotage evidence" 1 "E4 T-1"

# --- spoofs the lint must not accept ---
fresh; ed "$(C)" "#a_unit_test" "#the_commented_test_name_is_not_a_test"
expect "E2 a comment that only names the test" 1 "E2 T-1"
fresh; ed "$(C)" "#a_unit_test" "#a_helper_that_is_not_a_test"
expect "E2 a real fn that is not a #[test]" 1 "E2 T-1"
fresh; ed "$(C)" "::refuses the bad thing" "::refuses the bad"
expect "E2 a title that is only a substring" 1 "E2 T-3"
fresh; ed "$(C)" "::refuses the bad thing" "::a skipped one"
expect "E2 a skipped TS test" 1 "E2 T-3"
fresh; ed "$(C)" "script:scripts/gate.sh" "script:scripts/only_in_comment.sh"
expect "E2 a script named only in a pr-ci.yml comment" 1 "E2 T-3"
fresh; ed "$(C)" $'runs: pr-ci\n    proofs:\n      - "script:scripts/gate.sh"' $'runs: pr-ci\n    proofs:\n      - "script:scripts/local_only.sh"' 2>/dev/null || ed "$(C)" '"script:scripts/gate.sh"' '"script:scripts/local_only.sh"'
expect "E3 runs: pr-ci but the script is local_gate only" 1 "E3 T-3"
fresh; ed "$(C)" "scripts/tests/test_control.sh" "scripts/tests/no_such_control.sh"
expect "E4 sabotage evidence path does not exist" 1 "E4 T-1"
fresh; printf 'nothing here\n' > "$T/f/SECURITY.md"
expect "E5 limit marker missing from the document" 1 "E5 LIM-1"
fresh; ed "$(C)" "id: T-2" "id: T-1"
expect "E0 duplicate id" 1 "E0 T-1: duplicate id"
fresh; ed "$(C)" "priority: P1
    runs: pr-ci
    proofs:
      - \"server-rust/crates/foo/tests" "priority: P2
    runs: pr-ci
    proofs:
      - \"server-rust/crates/foo/tests"
expect "E0 unknown priority" 1 "E0 T-2: priority"

# --- review r1 (#4224): spoofs and holes the first lint let through ---
RS="$T/f/server-rust/crates/foo/src/lib.rs"
TSF="$T/f/packages/momo-core/src/x.test.ts"
fresh; printf '/* #[test]\nfn ghost() {} */\n' >> "$RS"; ed "$(C)" "#a_unit_test" "#ghost"
expect "E2 a test that exists only in a block comment" 1 "E2 T-1"
fresh; printf 'const S: &str = r#"\n#[test]\nfn ghost() {}\n"#;\n' >> "$RS"; ed "$(C)" "#a_unit_test" "#ghost"
expect "E2 a test that exists only inside a raw string" 1 "E2 T-1"
fresh; printf '#[cfg(any())]\n#[test]\nfn ghost() {}\n' >> "$RS"; ed "$(C)" "#a_unit_test" "#ghost"
expect "E2 a test compiled out by cfg(any())" 1 "E2 T-1"
fresh; printf '#[cfg(feature = "never")]\n#[test]\nfn ghost() {}\n' >> "$RS"; ed "$(C)" "#a_unit_test" "#ghost"
expect "E2 a test behind a never-enabled feature" 1 "E2 T-1"
fresh; printf '// it("ghost", () => {});\n' >> "$TSF"; ed "$(C)" "::refuses the bad thing" "::ghost"
expect "E2 a TS test that is only a // comment" 1 "E2 T-3"
fresh; printf '/* it("ghost", () => {}); */\n' >> "$TSF"; ed "$(C)" "::refuses the bad thing" "::ghost"
expect "E2 a TS test that is only a block comment" 1 "E2 T-3"
fresh; printf 'const s = `it("ghost", () => {})`;\n' >> "$TSF"; ed "$(C)" "::refuses the bad thing" "::ghost"
expect "E2 a TS test that is only inside a string" 1 "E2 T-3"
fresh; printf 'describe.skip("off", () => { it("ghost", () => {}); });\n' >> "$TSF"; ed "$(C)" "::refuses the bad thing" "::ghost"
expect "E2 a TS test inside describe.skip" 1 "E2 T-3"
fresh; ed "$(C)" "scripts/tests/test_control.sh" "SECURITY.md"
expect "E4 sabotage evidence that is just any file" 1 "E4 T-1"
fresh; ed "$(C)" "scripts/tests/test_control.sh" "server-rust/crates/foo/src/lib.rs#a_unit_test"
expect "E4 sabotage evidence selector not named like a negative control" 1 "E4 T-1"
fresh; printf 'name: pr-ci\njobs:\n  x:\n    steps:\n      - run: scripts/gate.sh\n' > "$T/f/.github/workflows/pr-ci.yml"; printf '#!/bin/sh\nscripts/tests/test_control.sh\n' >> "$T/f/scripts/local_gate.sh"
expect "E4 sabotage evidence weaker than the claim's lane" 1 "only runs in the local lane"
fresh; ed "$(C)" "script:scripts/gate.sh" "script:scripts/gate.sh.bak"; printf '#!/bin/sh\n' > "$T/f/scripts/gate.sh.bak"
expect "E2 a suffix of an invoked script name is not an invocation" 1 "E2 T-3"
fresh; python3 - "$(C)" <<'P'
import sys
p=sys.argv[1]; s=open(p).read(); i=s.index("limits:")
open(p,"w").write(s[:i])
P
expect "E5 the limits section deleted" 1 "E5 required limit LIM-1"
fresh; ed "$(C)" "limits:" "limitz:"
expect "E0 a typo'd top-level key" 1 "E0 unknown top-level key"
fresh; printf -- '- <!-- limit:LIM-1 -->\n' > "$T/f/SECURITY.md"
expect "E5 the marker left behind without its sentence" 1 "without a sentence"
fresh; printf '```\n<!-- limit:LIM-1 -->\n```\n' > "$T/f/SECURITY.md"
expect "E5 the marker only inside a code block" 1 "code block"
fresh; ed "$(C)" "priority: P1
    runs: local" "priority: P1
    priority: P0
    runs: local"
expect "E0 a duplicate yaml key (PyYAML would keep the last silently)" 1 "duplicate key"
fresh; ed "$(C)" "server-rust/crates/foo/src/lib.rs#a_unit_test" "server-rust/crates/foo/../foo/src/lib.rs#a_unit_test"
expect "green: a ../ path is normalised, not misjudged" 0 "green"

# --- #6339: workflow job path-filter conditions and argument matching ---
# Name present in pr-ci.yml, but missing from a path-filtered job's lane regex -> RED.
fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  changes:
    steps:
      - id: filter
        run: |
          guard_gate=false
          lane_hit \
            '^(scripts/other\.sh$)' \
            && guard_gate=true
  x:
    steps:
      - run: scripts/tests/test_control.sh
  guard_gate:
    needs: changes
    if: needs.changes.outputs.guard_gate == 'true'
    steps:
      - run: bash scripts/gate.sh
Y
expect "E2 script invoked in path-filtered job whose regex omits the script" 1 "path filter for lane guard_gate omits"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  changes:
    steps:
      - id: filter
        run: |
          guard_gate=false
          lane_hit \
            '^(scripts/gate\.sh$)' \
            && guard_gate=true
  x:
    steps:
      - run: scripts/tests/test_control.sh
  guard_gate:
    needs: changes
    if: needs.changes.outputs.guard_gate == 'true'
    steps:
      - run: bash scripts/gate.sh
Y
expect "E2 script in path-filtered job whose regex omits sibling proof file of claim" 1 "omits packages/momo-core/src/x.test.ts"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  changes:
    steps:
      - id: filter
        run: |
          guard_ctrl=false
          lane_hit \
            '^(scripts/tests/test_control\.sh$)' \
            && guard_ctrl=true
  x:
    steps:
      - run: scripts/gate.sh
  guard_ctrl:
    needs: changes
    if: needs.changes.outputs.guard_ctrl == 'true'
    steps:
      - run: bash scripts/tests/test_control.sh
Y
expect "E4 sabotage evidence in path-filtered job whose regex omits claim target file" 1 "omits server-rust/crates/foo/src/lib.rs"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  changes:
    steps:
      - id: filter
        run: |
          guard_gate=false
          lane_hit \
            '^(scripts/gate\.sh$|packages/momo-core/src/x\.test\.ts$)' \
            && guard_gate=true
          guard_ctrl=false
          lane_hit \
            '^(scripts/tests/test_control\.sh$|server-rust/crates/foo/src/lib\.rs$)' \
            && guard_ctrl=true
  guard_gate:
    needs: changes
    if: needs.changes.outputs.guard_gate == 'true'
    steps:
      - run: bash scripts/gate.sh
  guard_ctrl:
    needs: changes
    if: needs.changes.outputs.guard_ctrl == 'true'
    steps:
      - run: bash scripts/tests/test_control.sh
Y
expect "green: path-filtered jobs covering both script and claim files pass" 0 "green: 4 claims"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  changes:
    steps:
      - id: filter
        run: |
          lane_hit '^(scripts/local_only\.sh$)' && some_lane=true
  x:
    steps:
      - run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
ed "$(C)" '"script:scripts/gate.sh"' '"script:scripts/local_only.sh"'
expect "E3 script named only in changes lane_hit regex is not a pr-ci invocation" 1 "E3 T-3"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    continue-on-error: true
    steps:
      - run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 continue-on-error job does not satisfy pr-ci proof" 1 "continue-on-error"

# Argument matching (--online, --only, etc.): different args -> RED.
fresh
ed "$(C)" '"script:scripts/gate.sh"' '"script:scripts/gate.sh --online"'
expect "E2 claim asks for --online but workflow runs without args" 1 "expected ['--online']"

fresh
ed "$(C)" '"script:scripts/gate.sh"' '"script:scripts/gate.sh --online"'
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: scripts/gate.sh --offline"
expect "E2 claim asks for --online but workflow runs --offline" 1 "with args ['--offline'], expected ['--online']"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: scripts/gate.sh --only ledger"
expect "E2 claim asks for full script but workflow narrows with --only ledger" 1 "with args ['--only', 'ledger'], expected []"

fresh
ed "$(C)" '"scripts/tests/test_control.sh"' '"scripts/tests/test_control.sh --online"'
expect "E4 sabotage evidence asks for --online but workflow runs without args" 1 "expected ['--online']"

fresh
ed "$(C)" '"script:scripts/gate.sh"' '"script:scripts/gate.sh --online"'
ed "$(C)" '"scripts/tests/test_control.sh"' '"scripts/tests/test_control.sh --online"'
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: bash scripts/gate.sh --online"
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/tests/test_control.sh" "run: bash scripts/tests/test_control.sh --online"
expect "green: matching --online arguments on both proof and sabotage evidence pass" 0 "green: 4 claims"

# Self-guard job path coverage check: guard_security_claims missing nightly or proof file -> RED.
fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  changes:
    steps:
      - id: filter
        run: |
          guard_security_claims=false
          lane_hit \
            '^(scripts/check_security_claims\.py$|scripts/tests/test_security_claims\.sh$|docs/security/claims\.yaml$|SECURITY\.md$|infra/security-pack/selection\.txt$|scripts/local_gate\.sh$|\.github/workflows/pr-ci\.yml$)' \
            && guard_security_claims=true
  x:
    steps:
      - run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
  guard_security_claims:
    needs: changes
    if: needs.changes.outputs.guard_security_claims == 'true'
    steps:
      - run: bash scripts/tests/test_security_claims.sh
Y
expect "E3 guard_security_claims omitting nightly workflow and proof files is RED" 1 "omits .github/workflows/security-nightly.yml"

# A script listed only inside local_gate.sh DOCS_STEP_PATTERNS is NOT a local invocation.
fresh
cat > "$T/f/scripts/local_gate.sh" <<'LG'
docs_pr_step_rule() {
  case "$1" in
    "x")
      DOCS_STEP_PATTERNS=(
        "scripts/local_only.sh"
      )
      ;;
  esac
}
LG
expect "E2 script listed only in local_gate.sh DOCS_STEP_PATTERNS is not a local invocation" 1 "E2 T-4"

# --- #6379: shell bypass shapes, expression continue-on-error, nightly conditions, and positive controls ---
fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: scripts/gate.sh || :"
expect "E2 failure swallowed with || : does not satisfy pr-ci proof" 1 "swallows failure via '||'"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: '! scripts/gate.sh'"
expect "E2 negated command (! script) does not satisfy pr-ci proof" 1 "negates exit status"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: scripts/gate.sh | true"
expect "E2 piped command (script | true) does not satisfy pr-ci proof" 1 "swallows failure in pipeline"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: '{ scripts/gate.sh; } || true'"
expect "E2 grouped failure swallow ({ script; } || true) does not satisfy pr-ci proof" 1 "swallows failure via group"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - run: |
          set +e
          scripts/gate.sh
          true
      - run: scripts/tests/test_control.sh
Y
expect "E2 command under set +e does not satisfy pr-ci proof" 1 "errexit disabled"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'if scripts/gate.sh; then true; fi'"
expect "E2 command inside if condition does not satisfy pr-ci proof" 1 "inside shell condition"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'false && scripts/gate.sh'"
expect "E2 command after false && does not satisfy pr-ci proof" 1 "always-false"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'if [ 0 = 1 ]; then scripts/gate.sh; fi'"
expect "E2 command inside always-false [ 0 = 1 ] branch does not satisfy pr-ci proof" 1 "always-false shell condition"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'if true; then echo skip; else scripts/gate.sh; fi'"
expect "E2 command inside unreachable else of if true does not satisfy pr-ci proof" 1 "always-false shell condition"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'while false; do scripts/gate.sh; done'"
expect "E2 command inside while false loop does not satisfy pr-ci proof" 1 "always-false shell condition"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - run: |
          cat <<'EOF'
          scripts/gate.sh
          EOF
      - run: scripts/tests/test_control.sh
Y
expect "E2 command inside heredoc does not satisfy pr-ci proof" 1 "E2 T-3"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - run: |
          cat <<'EOF'
          documentation note
          EOF
          if true; then
            FOO=1 bash scripts/gate.sh && echo ok
          fi
      - run: scripts/tests/test_control.sh
Y
expect "green: real invocation after heredoc and inside if true with && echo passes" 0 "green: 4 claims"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - continue-on-error: ${{ true }}
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 step expression continue-on-error: \${{ true }} does not satisfy pr-ci proof" 1 "continue-on-error"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    continue-on-error: ${{ false }}
    steps:
      - continue-on-error: false
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "green: explicit continue-on-error: false and \${{ false }} pass" 0 "green: 4 claims"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: printf '%s\n' scripts/gate.sh"
expect "E2 script named only inside printf output does not satisfy pr-ci proof" 1 "E2 T-3"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - if: false
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 step disabled with if: false does not satisfy pr-ci proof" 1 "if: false"

# Nightly job/step condition checks: positive control (unconditional) vs negative controls (if: false / event-gated).
fresh
printf '#!/bin/sh\nexit 0\n' > "$T/f/scripts/nightly_gate.sh"
ed "$(C)" $'    runs: local\n    proofs:\n      - "script:scripts/local_only.sh"' $'    runs: nightly\n    proofs:\n      - "script:scripts/nightly_gate.sh"'
cat > "$T/f/.github/workflows/security-nightly.yml" <<'Y'
name: nightly
jobs:
  nightly-check:
    steps:
      - run: bash scripts/nightly_gate.sh
Y
expect "green: unconditional nightly workflow job satisfies runs: nightly script claim" 0 "green: 4 claims"

cat > "$T/f/.github/workflows/security-nightly.yml" <<'Y'
name: nightly
jobs:
  nightly-check:
    if: false
    steps:
      - run: bash scripts/nightly_gate.sh
Y
expect "E2 nightly job disabled with if: false does not satisfy runs: nightly claim" 1 "if: false"

cat > "$T/f/.github/workflows/security-nightly.yml" <<'Y'
name: nightly
jobs:
  nightly-check:
    if: github.event_name == 'workflow_dispatch'
    steps:
      - run: bash scripts/nightly_gate.sh
Y
expect "E2 nightly job gated on workflow_dispatch does not satisfy runs: nightly claim" 1 "unconditional execution required"

cat > "$T/f/.github/workflows/security-nightly.yml" <<'Y'
name: nightly
jobs:
  nightly-check:
    steps:
      - if: ${{ false }}
        run: bash scripts/nightly_gate.sh
Y
expect "E2 nightly step disabled with if: \${{ false }} does not satisfy runs: nightly claim" 1 "if: false"

# --- #6379 r1 fix: H1 (multi-line scalar continuations), H2 (shell / defaults.run.shell), M4 (red proofs) ---
fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - run: scripts/gate.sh
          || true
      - run: scripts/tests/test_control.sh
Y
expect "E2 H1 multi-line plain-scalar run continuation (|| true) does not satisfy pr-ci proof" 1 "swallows failure via '||'"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - run: "scripts/gate.sh
          || true"
      - run: scripts/tests/test_control.sh
Y
expect "E2 H1 multi-line quoted-scalar run continuation (|| true) does not satisfy pr-ci proof" 1 "swallows failure via '||'"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - if: always()
          && false
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 H1 multi-line plain-scalar if continuation (always() && false) does not satisfy pr-ci proof" 1 "unrecognized condition"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - shell: bash {0}
        run: |
          scripts/gate.sh
          echo done
      - run: scripts/tests/test_control.sh
Y
expect "E2 H2 step shell: bash {0} without -e does not satisfy pr-ci proof" 1 "uses unsafe shell"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - shell: sh {0}
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 H2 step shell: sh {0} without -e does not satisfy pr-ci proof" 1 "uses unsafe shell"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - shell: bash -e +e {0}
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 H2 step shell: bash -e +e {0} does not satisfy pr-ci proof" 1 "uses unsafe shell"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - shell: bash -e -n {0}
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 H2 step shell: bash -e -n {0} (noexec) does not satisfy pr-ci proof" 1 "uses unsafe shell"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - shell: pwsh
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 H2 step shell: pwsh does not satisfy pr-ci proof" 1 "uses unsafe shell"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - shell: ${{ inputs.shell }}
        run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 H2 step shell expression does not satisfy pr-ci proof" 1 "uses unsafe shell"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    defaults:
      run:
        shell: bash {0}
    steps:
      - run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 H2 job defaults.run.shell: bash {0} does not satisfy pr-ci proof" 1 "uses unsafe shell"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
defaults:
  run:
    shell: sh {0}
jobs:
  x:
    steps:
      - run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 H2 workflow defaults.run.shell: sh {0} does not satisfy pr-ci proof" 1 "uses unsafe shell"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
defaults:
  run:
    shell: bash -e {0}
jobs:
  x:
    defaults:
      run:
        shell: bash --noprofile --norc -eo pipefail {0}
    steps:
      - shell: bash
        run: scripts/gate.sh
      - shell: sh
        run: scripts/tests/test_control.sh
Y
expect "green: H2 safe shell overrides (bash, sh, bash -e {0}, bash --noprofile --norc -eo pipefail {0}) pass" 0 "green: 4 claims"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
defaults:
  run:
    shell: bash {0}
jobs:
  x:
    steps:
      - shell: bash
        run: scripts/gate.sh
      - shell: bash -euo pipefail {0}
        run: scripts/tests/test_control.sh
Y
expect "green: H2 unsafe workflow default overridden per-step with safe bash shells passes" 0 "green: 4 claims"

# M4: red proofs for forms already rejected by code (&, set +o errexit, |&, until, job-level expression continue-on-error).
fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'scripts/gate.sh &'"
expect "E2 M4 backgrounded command (script &) does not satisfy pr-ci proof" 1 "runs in background via '&'"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    steps:
      - run: |
          set +o errexit
          scripts/gate.sh
          true
      - run: scripts/tests/test_control.sh
Y
expect "E2 M4 command under set +o errexit does not satisfy pr-ci proof" 1 "errexit disabled"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'scripts/gate.sh |& true'"
expect "E2 M4 |& piped command does not satisfy pr-ci proof" 1 "swallows failure in pipeline"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'until true; do scripts/gate.sh; done'"
expect "E2 M4 command inside until true loop does not satisfy pr-ci proof" 1 "always-false shell condition"

fresh
ed "$T/f/.github/workflows/pr-ci.yml" "run: scripts/gate.sh" "run: 'until scripts/gate.sh; do true; done'"
expect "E2 M4 command inside until condition does not satisfy pr-ci proof" 1 "inside shell condition"

fresh
cat > "$T/f/.github/workflows/pr-ci.yml" <<'Y'
name: pr-ci
jobs:
  x:
    continue-on-error: ${{ true }}
    steps:
      - run: scripts/gate.sh
      - run: scripts/tests/test_control.sh
Y
expect "E2 M4 job expression continue-on-error: \${{ true }} does not satisfy pr-ci proof" 1 "continue-on-error"

# --- the honest limit: the lint checks that a test exists and where it runs, not what it asserts ---
fresh; ed "$T/f/server-rust/crates/foo/src/lib.rs" "assert_eq!(1 + 1, 2);" ""
expect "LIMIT gutted test body stays green (P0 sabotage evidence, not this lint, covers it)" 0 "green"
# but deleting the proving fn itself is red
fresh; ed "$T/f/server-rust/crates/foo/src/lib.rs" "fn a_unit_test() { assert_eq!(1 + 1, 2); }" ""
expect "E2 the proving fn deleted" 1 "E2 T-1"
# the no-PyYAML fallback parser reads the same fixture
fresh
out="$(python3 -c "
import sys, runpy
sys.modules['yaml'] = None
sys.argv = ['$GATE', '--root', '$T/f', '--require-limits', 'LIM-1']
runpy.run_path('$GATE', run_name='__main__')" 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && grep -qF "green: 4 claims" <<<"$out"; then echo "ok   fallback parser (no PyYAML) green"; else echo "FAIL fallback parser rc=$rc"; echo "$out"; fail=1; fi

# --- the real tree ---
out="$(python3 "$GATE" --root "$ROOT" 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && grep -q "green:" <<<"$out"; then echo "ok   real tree green"; else echo "FAIL real tree rc=$rc"; echo "$out"|tail -5; fail=1; fi
cp "$ROOT/infra/security-pack/selection.txt" "$T/sel.txt"; sed -i.bak '/momo-db tenant_catalog_pg/d' "$T/sel.txt"
out="$(python3 "$GATE" --root "$ROOT" --selection "$T/sel.txt" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E3 TEN-1" <<<"$out"; then echo "ok   real tree: tenant_catalog_pg out of the Security pack -> TEN-1 red"; else echo "FAIL real selection sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi
cp "$ROOT/docs/security/claims.yaml" "$T/claims.yaml"
python3 - "$T/claims.yaml" <<'P'
import sys
p=sys.argv[1]; s=open(p).read()
old='      evidence: "server-rust/crates/momo-db/tests/tenant_catalog_pg.rs#control_force_missing_is_red"'
assert old in s
open(p,'w').write(s.replace(old,'      evidence: "server-rust/crates/momo-db/tests/tenant_catalog_pg.rs#control_renamed_away"',1))
P
out="$(python3 "$GATE" --root "$ROOT" --claims "$T/claims.yaml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E4 TEN-1" <<<"$out"; then echo "ok   real tree: TEN-1 sabotage control renamed away -> red"; else echo "FAIL real claims sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

python3 - "$T/claims.yaml" "$ROOT/docs/security/claims.yaml" <<'P'
import sys
s=open(sys.argv[2]).read(); i=s.index("\nlimits:")
open(sys.argv[1],'w').write(s[:i]+"\n")
P
out="$(python3 "$GATE" --root "$ROOT" --claims "$T/claims.yaml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E5 required limit LIM-1" <<<"$out"; then echo "ok   real tree: limits section deleted -> red"; else echo "FAIL real limits sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

# #6339 real-tree workflow sabotages: narrowed args, dropped lane path, self-guard path gaps, changes-only regex.
cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-narrow.yml"
ed "$T/pr-ci-narrow.yml" "run: python3 scripts/check_advisories.py" "run: python3 scripts/check_advisories.py --only ledger"
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-narrow.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out"; then echo "ok   real tree: check_advisories.py narrowed with --only ledger -> SUP-1 red"; else echo "FAIL real pr-ci arg sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-drop-lic.yml"
ed "$T/pr-ci-drop-lic.yml" 'scripts/check_cargo_licenses\.sh$|' ''
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-drop-lic.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E3 SUP-2" <<<"$out" && grep -qF "path filter for lane rust omits scripts/check_cargo_licenses.sh" <<<"$out"; then echo "ok   real tree: check_cargo_licenses.sh dropped from rust lane filter -> SUP-2 red"; else echo "FAIL real pr-ci rust filter sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-drop-nightly.yml"
ed "$T/pr-ci-drop-nightly.yml" '\.github/workflows/security-nightly\.yml$|' ''
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-drop-nightly.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "security-nightly.yml" <<<"$out"; then echo "ok   real tree: security-nightly.yml dropped from guard_security_claims -> red"; else echo "FAIL real pr-ci nightly sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-drop-proof.yml"
ed "$T/pr-ci-drop-proof.yml" 'packages/momo-core/src/features/timeline/markdown\.test\.ts$|' ''
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-drop-proof.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "markdown.test.ts" <<<"$out"; then echo "ok   real tree: proof file dropped from guard_security_claims -> red"; else echo "FAIL real pr-ci proof sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/docs/security/claims.yaml" "$T/claims-sup3-prci.yaml"
ed "$T/claims-sup3-prci.yaml" $'    priority: P0\n    runs: local\n    proofs:\n      - "script:scripts/check_unsafe_policy.py"' $'    priority: P0\n    runs: pr-ci\n    proofs:\n      - "script:scripts/check_unsafe_policy.py"'
out="$(python3 "$GATE" --root "$ROOT" --claims "$T/claims-sup3-prci.yaml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E3 SUP-3" <<<"$out"; then echo "ok   real tree: SUP-3 runs: pr-ci rejected (changes regex is not an invocation)"; else echo "FAIL real SUP-3 pr-ci sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

# #6379 real-tree workflow copy sabotages: every bypass shape and previously untested guard path.
cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-or-true.yml"
ed "$T/pr-ci-or-true.yml" "run: python3 scripts/check_advisories.py" "run: python3 scripts/check_advisories.py || true"
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-or-true.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "swallows failure via '||'" <<<"$out"; then echo "ok   real tree: check_advisories.py || true -> SUP-1 red"; else echo "FAIL real pr-ci || true sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-if-false-sh.yml"
ed "$T/pr-ci-if-false-sh.yml" "        run: python3 scripts/check_advisories.py" $'        run: |\n          if false; then\n            python3 scripts/check_advisories.py\n          fi'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-if-false-sh.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "always-false shell condition" <<<"$out"; then echo "ok   real tree: check_advisories.py inside shell if false -> SUP-1 red"; else echo "FAIL real pr-ci shell if-false sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-heredoc.yml"
ed "$T/pr-ci-heredoc.yml" "        run: python3 scripts/check_advisories.py" $'        run: |\n          cat <<'\''EOF'\''\n          python3 scripts/check_advisories.py\n          EOF'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-heredoc.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out"; then echo "ok   real tree: check_advisories.py inside heredoc -> SUP-1 red"; else echo "FAIL real pr-ci heredoc sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-coe-expr.yml"
ed "$T/pr-ci-coe-expr.yml" $'  advisories:\n    name: dependency advisory gate' $'  advisories:\n    name: dependency advisory gate\n    continue-on-error: ${{ github.event_name == '\''pull_request'\'' }}'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-coe-expr.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "continue-on-error" <<<"$out"; then echo "ok   real tree: advisories job expression continue-on-error -> SUP-1 red"; else echo "FAIL real pr-ci expression continue-on-error sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-comment-run.yml"
ed "$T/pr-ci-comment-run.yml" "        run: python3 scripts/check_advisories.py" $'        run: |\n          # python3 scripts/check_advisories.py\n          true'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-comment-run.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out"; then echo "ok   real tree: check_advisories.py commented out in run block -> SUP-1 red"; else echo "FAIL real pr-ci comment sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-echo-run.yml"
ed "$T/pr-ci-echo-run.yml" "        run: python3 scripts/check_advisories.py" '        run: echo "python3 scripts/check_advisories.py"'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-echo-run.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out"; then echo "ok   real tree: check_advisories.py inside echo output -> SUP-1 red"; else echo "FAIL real pr-ci echo sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-job-off.yml"
ed "$T/pr-ci-job-off.yml" $'  advisories:\n    name: dependency advisory gate' $'  advisories:\n    name: dependency advisory gate\n    if: false'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-job-off.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "if: false" <<<"$out"; then echo "ok   real tree: advisories job disabled with if: false -> SUP-1 red"; else echo "FAIL real pr-ci disabled job sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

# Real-tree security-nightly.yml copy: positive control (unconditional) vs disabled job (if: false).
cp "$ROOT/docs/security/claims.yaml" "$T/claims-sup3-nightly.yaml"
ed "$T/claims-sup3-nightly.yaml" $'    priority: P0\n    runs: local\n    proofs:\n      - "script:scripts/check_unsafe_policy.py"' $'    priority: P0\n    runs: nightly\n    proofs:\n      - "script:scripts/check_unsafe_policy.py"'
cp "$ROOT/.github/workflows/security-nightly.yml" "$T/nightly-ok.yml"
ed "$T/nightly-ok.yml" "          bash scripts/tests/test_security_claims.sh" $'          bash scripts/tests/test_security_claims.sh\n          python3 scripts/check_unsafe_policy.py'
out="$(python3 "$GATE" --root "$ROOT" --claims "$T/claims-sup3-nightly.yaml" --nightly "$T/nightly-ok.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && grep -q "green:" <<<"$out"; then echo "ok   real tree: SUP-3 runs: nightly satisfied by unconditional guard-red-proofs (positive control)"; else echo "FAIL real nightly positive control rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$T/nightly-ok.yml" "$T/nightly-job-off.yml"
ed "$T/nightly-job-off.yml" $'  guard-red-proofs:\n    name: 게이트 빨강 증명(야간)' $'  guard-red-proofs:\n    name: 게이트 빨강 증명(야간)\n    if: false'
out="$(python3 "$GATE" --root "$ROOT" --claims "$T/claims-sup3-nightly.yaml" --nightly "$T/nightly-job-off.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E3 SUP-3" <<<"$out" && grep -qF "if: false" <<<"$out"; then echo "ok   real tree: guard-red-proofs disabled with if: false in security-nightly.yml -> SUP-3 red"; else echo "FAIL real nightly disabled job sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

# #6379 r1 fix real-tree workflow copy sabotages: H1 (multiline run/if) and H2 (step shell / defaults.run.shell).
cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-h1-run.yml"
ed "$T/pr-ci-h1-run.yml" "        run: python3 scripts/check_advisories.py" $'        run: python3 scripts/check_advisories.py\n          || true'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-h1-run.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "swallows failure via '||'" <<<"$out"; then echo "ok   real tree: H1 multiline run continuation (|| true) -> SUP-1 red"; else echo "FAIL real pr-ci H1 multiline run sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-h1-if.yml"
ed "$T/pr-ci-h1-if.yml" "        run: python3 scripts/check_advisories.py" $'        if: always()\n          && false\n        run: python3 scripts/check_advisories.py'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-h1-if.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "unrecognized condition" <<<"$out"; then echo "ok   real tree: H1 multiline step if continuation (always() && false) -> SUP-1 red"; else echo "FAIL real pr-ci H1 multiline if sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$T/nightly-ok.yml" "$T/nightly-h1-if.yml"
ed "$T/nightly-h1-if.yml" $'  guard-red-proofs:\n    name: 게이트 빨강 증명(야간)' $'  guard-red-proofs:\n    name: 게이트 빨강 증명(야간)\n    if: always()\n      && false'
out="$(python3 "$GATE" --root "$ROOT" --claims "$T/claims-sup3-nightly.yaml" --nightly "$T/nightly-h1-if.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E3 SUP-3" <<<"$out" && grep -qF "unconditional execution required" <<<"$out"; then echo "ok   real tree: H1 multiline job if continuation in security-nightly.yml -> SUP-3 red"; else echo "FAIL real nightly H1 multiline if sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-h2-step-shell.yml"
ed "$T/pr-ci-h2-step-shell.yml" "        run: python3 scripts/check_advisories.py" $'        shell: bash {0}\n        run: |\n          python3 scripts/check_advisories.py\n          echo done'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-h2-step-shell.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "uses unsafe shell" <<<"$out"; then echo "ok   real tree: H2 step shell: bash {0} -> SUP-1 red"; else echo "FAIL real pr-ci H2 step shell sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-h2-job-defaults.yml"
ed "$T/pr-ci-h2-job-defaults.yml" $'  advisories:\n    name: dependency advisory gate' $'  advisories:\n    name: dependency advisory gate\n    defaults:\n      run:\n        shell: sh {0}'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-h2-job-defaults.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "uses unsafe shell" <<<"$out"; then echo "ok   real tree: H2 job defaults.run.shell: sh {0} -> SUP-1 red"; else echo "FAIL real pr-ci H2 job defaults.run.shell sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

cp "$ROOT/.github/workflows/pr-ci.yml" "$T/pr-ci-h2-wf-defaults.yml"
ed "$T/pr-ci-h2-wf-defaults.yml" "name: pr-ci" $'name: pr-ci\ndefaults:\n  run:\n    shell: bash {0}'
out="$(python3 "$GATE" --root "$ROOT" --pr-ci "$T/pr-ci-h2-wf-defaults.yml" 2>&1)"; rc=$?
if [ "$rc" -eq 1 ] && grep -qF "E2 SUP-1" <<<"$out" && grep -qF "uses unsafe shell" <<<"$out"; then echo "ok   real tree: H2 workflow defaults.run.shell: bash {0} -> SUP-1 red"; else echo "FAIL real pr-ci H2 workflow defaults.run.shell sabotage rc=$rc"; echo "$out"|tail -3; fail=1; fi

[ "$fail" -eq 0 ] && echo "security claims lint: all red proofs hold" || { echo "security claims lint regression FAILED"; exit 1; }
