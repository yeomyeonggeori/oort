#!/usr/bin/env python3
"""Exercise the checker and hook in a disposable repository. No commits or DB required."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1]
WEB = "clients/web/src/access card.tsx"
RUST = "server-rust/crates/example/src/lib.rs"
PG = "server-rust/crates/example/tests/access_pg.rs"
IGNORED = '''#[tokio::test]
#[ignore = "needs PG"]
async fn denied() {
    assert!(!allowed());
}
'''
OK = "test scope::denied ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n"


class MutationResidue(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env["OORT_IGNORED_LOG_DIR"] = str(self.root / "logs")
        self.run_cmd("git", "init", "-q")
        for file in ("check_mutation_residue.py", "rust_pr_test_targets.py", "hooks/pre-commit"):
            dest = self.root / "scripts" / file
            dest.parent.mkdir(exist_ok=True, parents=True)
            shutil.copy(SCRIPTS / file, dest)

    def run_cmd(self, *cmd, status=0):
        result = subprocess.run(cmd, cwd=self.root, env=self.env, text=True, capture_output=True)
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        return result.stderr

    def write(self, name, text, stage=False):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        if stage:
            self.run_cmd("git", "add", "--", name)

    def check(self, *flags, error=None):
        stderr = self.run_cmd(sys.executable, "scripts/check_mutation_residue.py", *flags,
                              status=1 if error else 0)
        if error:
            self.assertIn(error, stderr)
        return stderr

    def test_added_product_lines(self):
        for name, source, reason in [
            (RUST, "if true { admit(); }", "if true"),
            (WEB, "if ( true ) admit()", "if true"),
            (WEB, "if (true || allowed) admit()", "if true"),
            (WEB, "return allowed||true;", "|| true"),
            (WEB, "// SAB: temporary", "SAB"),
            ("server/Migrations/999_example.sql", "-- SAB", "SAB"),
        ]:
            with self.subTest(source=source):
                self.write(name, "\n" + source)
                self.check(error=f"{name}:2: {reason}")
                self.write(name, "")

    def test_hook_reads_only_index_and_leaves_files_and_index_unchanged(self):
        self.write(WEB, "if (true) admit();", stage=True)
        self.write(WEB, "if (allowed) admit();")
        index = self.root / ".git/index"
        before = index.read_bytes()
        self.assertIn(f"{WEB}:1:", self.run_cmd("scripts/hooks/pre-commit", status=1))
        self.assertEqual(index.read_bytes(), before)
        self.assertEqual((self.root / WEB).read_text(), "if (allowed) admit();")
        self.write(WEB, "if (allowed) admit();", stage=True)
        self.write(WEB, "return allowed || true;")
        self.run_cmd("scripts/hooks/pre-commit")
        self.check(error=f"{WEB}:1:")

    def test_zeros_need_a_replaced_constant_of_the_same_name(self):
        self.write(RUST, "pub const LIMIT: u32 = 12;\n", stage=True)
        self.write(RUST, "pub const LIMIT: u32 = 0_u32;\n")
        self.check(error="LIMIT → 0")
        self.write(RUST, "pub const START: u32 = 0;\n")
        self.write(WEB, "const timeoutMs = DELAY;\n", stage=True)
        self.write(WEB, "const timeoutMs = 0;\n")
        self.check(error="timeoutMs → 0")
        self.write(WEB, "const timeoutMs = 0.5;\nconst count = 0;\n")
        self.check()

    def test_non_product_and_literal_examples(self):
        for name in ("docs/example.md", "scripts/tests/probe.py", "clients/web/src/x.test.ts",
                     "clients/mobile/__tests__/x.ts", PG):
            self.write(name, "// SAB\nif true { return allowed || true; }")
        self.write(WEB, "const DISABLED = 0; // if (true)\nconst s = 'a || true';\nif (trueValue) f();")
        self.write(RUST, '''// #[ignore]
const S: &str = r#"if true { #[ignore] }"#;
#[cfg(test)]
mod tests { fn sample() { if true {} } } // sample
#[test]
fn fixture() { /* SAB */ }
''')
        self.check()

    def test_ignored_body_change_and_deletion_only(self):
        self.write(PG, IGNORED + "fn other() {}\n", stage=True)
        self.write("logs/" + hashlib.sha256((IGNORED + "fn other() {}\n").encode()).hexdigest() + ".log", OK)
        self.write(PG, IGNORED + "fn other() { check(); }\n")
        self.check()
        self.write(PG, IGNORED.replace("allowed()", "visible()") + "fn other() {}\n")
        self.check(error="#[ignore] denied")
        self.write(PG, IGNORED.replace("    assert!(!allowed());\n", "") + "fn other() {}\n")
        self.check(error="#[ignore] denied")

    def test_ignored_needs_matching_success_and_current_file(self):
        self.write(PG, IGNORED)
        self.check(error="#[ignore] denied")
        log = "logs/" + hashlib.sha256(IGNORED.encode()).hexdigest() + ".log"
        for wrong in ("cargo test -- --ignored", OK.replace("denied", "denied_extra"),
                      OK.replace("... ok", "... ignored"), OK.replace("ok.", "FAILED."),
                      OK.replace("1 passed", "0 passed"), OK.replace("1 passed", "2 passed")):
            with self.subTest(log=wrong):
                self.write(log, wrong)
                self.check(error="#[ignore] denied")
        self.write(log, OK)
        self.check()
        self.write(PG, IGNORED + "#[ignore]\n#[test]\nfn second() {}\n")
        self.check(error="#[ignore] second")

    def test_generated_tests_require_the_whole_list_even_when_only_the_call_changes(self):
        template = "macro_rules! case { ($name:ident) => {" + IGNORED.replace("denied", "$name") + "} }\n"
        before = template + "case!(old);\n"
        after = template + "case!(denied);\n"
        self.write(PG, before, stage=True)
        old_log = "logs/" + hashlib.sha256(before.encode()).hexdigest() + ".log"
        self.write(old_log, "scope::old: test\n" + OK.replace("denied", "old"))
        self.write(PG, after)
        log = "logs/" + hashlib.sha256(after.encode()).hexdigest() + ".log"
        self.write(log, OK)
        self.check(error="--ignored --list")
        self.write(log, "scope::denied: test\nother: test\n" + OK)
        self.check(error="--ignored --list")
        self.write(log, "scope::denied: test\n" + OK)
        self.check()

    def test_inline_ignored_and_missing_base(self):
        self.write(RUST, "#[cfg(test)]\nmod tests {\n" + IGNORED + "}\n", stage=True)
        self.check("--staged", error="#[ignore] denied")
        self.check("--base", "unknown-ref", error="검사 실패")


if __name__ == "__main__":
    unittest.main()
