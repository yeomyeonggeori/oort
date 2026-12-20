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

    def run_cmd(self, *cmd, status=0, cwd=None):
        result = subprocess.run(cmd, cwd=cwd or self.root, env=self.env, text=True, capture_output=True)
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

    def test_js_code_after_quotes_regex_and_jsx_text(self):
        for before, after in [
            (r'const escaped = id.replace(/["\\]/g, "\\$&");', 'const next = "ok";'),
            ('const ticks = /`/g;', 'const next = `ok`;'),
            ("const x = 'open", "close';"),
            ('const x = "open', 'close";'),
            ("const a = <p>Don't</p>;", "const b = <p>Won't</p>;"),
        ]:
            with self.subTest(before=before):
                self.write(WEB, f"{before}\nif (true) admit();\n{after}")
                self.check(error=f"{WEB}:2: if true")

    def test_template_interpolations_keep_code_only(self):
        self.write(WEB, r'''`if (true) \${ignored || true}
${allowed || true}
${render({label: "}", value: `nested ${allowed || true}`})}
|| true`;
''')
        errors = self.check(error=f"{WEB}:2: || true")
        self.assertEqual(errors.splitlines(), [f"{WEB}:{n}: || true" for n in (2, 3)])

    def test_js_literals_and_division(self):
        self.write(WEB, r'''const pattern = /if (true)[/`'"]/g;
const message = "continued \
if (true)";
const ratio = value / divisor; if (true) admit(); const half = value / 2;
''')
        self.assertEqual(self.check(error=f"{WEB}:4: if true").splitlines(), [f"{WEB}:4: if true"])

    def test_embedded_js_in_templates(self):
        self.write(WEB, '''page.evaluate(`(() => {
  const id = ${JSON.stringify(`row-${key}`)};
  if (true) admit();
})()`);
''')
        self.check(error=f"{WEB}:3: if true")

    def test_true_operands_and_python_conditions(self):
        for name, source, reason in [
            (WEB, "return true || allowed;", "true ||"),
            (RUST, "let ok = true || allowed;", "true ||"),
            ("adapters/auth.py", "if True: admit()", "if True"),
            ("adapters/auth.py", "return allowed or True", "or True"),
            ("adapters/auth.py", "return True or allowed", "True or"),
        ]:
            with self.subTest(source=source):
                self.write(name, source)
                self.check(error=f"{name}:1: {reason}")
            self.write(name, "")
        self.write(WEB, "return allowed === true || admin !== true || fallback;")
        self.check()

    def test_shell_fallback_and_non_code(self):
        for name, source in [
            ("adapters/start.sh", "cmd || true\n# if true\necho 'if true'"),
            ("adapters/auth.py", '# if true\n# if True:\ns = "if True: or True"\ntext = """\nif True:\n"""'),
            ("server/Migrations/999_example.sql", "-- || true\nSELECT 'if true'; /* if true */"),
        ]:
            with self.subTest(name=name):
                self.write(name, source)
                self.check()
            self.write(name, "")
        self.write("adapters/start.sh", "if true; then admit; fi")
        self.check(error="adapters/start.sh:1: if true")

    def test_comment_only_zero_changes(self):
        for name, comment in [(WEB, "// old"), (WEB, "/* old */;"), (WEB, "/* old\n */;"),
                              (RUST, "/* old */;")]:
            with self.subTest(name=name, comment=comment):
                old = "const COUNT = 0 " + comment
                self.write(name, old, stage=True)
                self.write(name, old.replace("old", "new"))
                self.check()
                self.write(name, old.replace("0", "5"), stage=True)
                self.write(name, old.replace("old", "new"))
                self.check(error="COUNT → 0")
            self.write(name, "", stage=True)

    def test_hook_from_subdirectory(self):
        self.write(WEB, "if (true) admit();", stage=True)
        stderr = self.run_cmd(self.root / "scripts/hooks/pre-commit", cwd=self.root / "clients", status=1)
        self.assertIn(f"{WEB}:1: if true", stderr)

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

    def test_rust_test_modules_skip_helpers_but_check_ignored(self):
        for stem in ("test", "tests"):
            with self.subTest(stem=stem):
                name = RUST.replace("lib.rs", stem + ".rs")
                self.write(name, "fn helper() { if true {} }\n")
                self.check()
                self.write(name, IGNORED)
                self.check(error=f"{name}:1: #[ignore] denied")
            self.write(name, "")

    def test_ignored_signatures(self):
        for signature in ("unsafe fn denied()", "fn denied() -> [u8; 4]"):
            with self.subTest(signature=signature):
                self.write(PG, f"#[test]\n#[ignore]\n{signature} {{ todo!() }}\n")
                self.check(error="#[ignore] denied")

    def test_ignored_first_attribute_deletion(self):
        before = "#[cfg(test)]\n" + IGNORED
        self.write(PG, before, stage=True)
        self.write("logs/" + hashlib.sha256(before.encode()).hexdigest() + ".log", OK)
        self.write(PG, IGNORED)
        self.check(error="#[ignore] denied")

    def test_should_panic_evidence(self):
        source = "#[should_panic]\n" + IGNORED
        self.write(PG, source)
        log = "logs/" + hashlib.sha256(source.encode()).hexdigest() + ".log"
        self.write(log, OK.replace("denied", "denied - should panic"))
        self.check()

    def test_base_ref_checks_worktree_and_untracked(self):
        # Borrow only Git objects. HEAD and the index belong to the temporary repo.
        def repo(*args):
            return subprocess.check_output(["git", "-C", SCRIPTS, *args], env=self.env, text=True).strip()

        head = repo("rev-parse", "HEAD")
        self.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = repo("rev-parse", "--path-format=absolute",
                                                            "--git-path", "objects")
        self.run_cmd("git", "update-ref", "HEAD", head)
        self.write(WEB, "if (true) admit();", stage=True)
        self.write(WEB, "if (allowed) admit();")
        self.check("--base", head)
        self.write(WEB, "if (true) admit();")
        self.check("--base", "HEAD", error=f"{WEB}:1: if true")
        self.write(WEB, "if (allowed) admit();")
        self.write(RUST, "if true {}")
        self.check("--base", head, error=f"{RUST}:1: if true")

    def test_inline_ignored_and_missing_base(self):
        self.write(RUST, "#[cfg(test)]\nmod tests {\n" + IGNORED + "}\n", stage=True)
        self.check("--staged", error="#[ignore] denied")
        self.check("--base", "unknown-ref", error="검사 실패")


if __name__ == "__main__":
    unittest.main()
