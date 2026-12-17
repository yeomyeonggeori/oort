#!/usr/bin/env python3
"""Regression tests for scripts/check_spec_test_integrity.py."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "check_spec_test_integrity.py"

SPEC_TS = "clients/web/src/features/auth/rateLimit.test.ts"
PROD_TS = "clients/web/src/features/auth/rateLimit.ts"
SPEC_RS = "server-rust/crates/example/tests/tenant_spec.rs"
PROD_RS = "server-rust/crates/example/src/lib.rs"
INLINE_TEST_RS = "server-rust/crates/example/src/a2a.rs"

INLINE_RS_SOURCE = """\
pub fn route_agent(id: &str) -> bool {
    !id.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_agent_id() {
        assert!(!route_agent(""));
    }
}
"""

INITIAL_TS_TEST = """\
import { describe, it, expect } from 'vitest';
import { checkRateLimit } from './rateLimit';

describe('rateLimit', () => {
  it('blocks requests over limit', () => {
    expect(checkRateLimit(10)).toBe(429);
    expect(checkRateLimit(1)).toBe(200);
  });
});
"""

INITIAL_RS_TEST = """\
#[test]
fn denies_cross_tenant_write() {
    assert_eq!(check_write("a", "b"), 403);
    assert_eq!(check_write("a", "a"), 200);
}
"""


class SpecTestIntegrityTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.git("init", "-q")
        self.git("config", "user.email", "spec-test@example.com")
        self.git("config", "user.name", "Spec Tester")

        # Initial base commit with product stubs.
        self.write(PROD_TS, "export function checkRateLimit(_n: number) { return 200; }\n")
        self.write(PROD_RS, "pub fn check_write(_a: &str, _b: &str) -> u16 { 200 }\n")
        self.git("add", ".")
        self.git("commit", "-q", "-m", "initial stubs")
        self.init_sha = self.git("rev-parse", "HEAD").strip()

        # Spec-test commit locking contract tests.
        self.write(SPEC_TS, INITIAL_TS_TEST)
        self.write(SPEC_RS, INITIAL_RS_TEST)
        self.write("README.md", "# spec note\n")
        self.git("add", ".")
        self.git("commit", "-q", "-m", "add spec tests")
        self.spec_sha = self.git("rev-parse", "HEAD").strip()

    def git(self, *args: str) -> str:
        res = subprocess.run(
            ["git", *args],
            cwd=self.root,
            env=self.env,
            text=True,
            capture_output=True,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        return res.stdout

    def write(self, rel: str, content: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def run_checker(self, *args: str, expected_code: int = 0) -> dict | str:
        res = subprocess.run(
            [sys.executable, str(SCRIPT), "--repo", str(self.root), "--json", *args],
            env=self.env,
            text=True,
            capture_output=True,
        )
        self.assertEqual(res.returncode, expected_code, res.stdout + res.stderr)
        if res.stdout.strip().startswith("{"):
            return json.loads(res.stdout)
        return res.stderr

    def test_passes_when_only_product_code_changes(self):
        self.write(PROD_TS, "export function checkRateLimit(n: number) { return n >= 10 ? 429 : 200; }\n")
        self.write(PROD_RS, "pub fn check_write(a: &str, b: &str) -> u16 { if a == b { 200 } else { 403 } }\n")
        self.write("README.md", "# updated non-test file\n")

        payload = self.run_checker("--base", self.spec_sha, "--spec-commit", self.spec_sha, expected_code=0)
        assert isinstance(payload, dict)
        self.assertTrue(payload["ok"])
        self.assertEqual(sorted(payload["watched_files"]), sorted([SPEC_TS, SPEC_RS]))
        self.assertEqual(payload["violations"], [])

    def test_detects_worktree_and_committed_modifications(self):
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "200"))
        payload = self.run_checker("--base", self.spec_sha, "--files", SPEC_TS, expected_code=1)
        assert isinstance(payload, dict)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["violations"][0]["path"], SPEC_TS)

        self.git("add", SPEC_TS)
        self.git("commit", "-q", "-m", "tamper spec test")
        head_sha = self.git("rev-parse", "HEAD").strip()

        committed = self.run_checker(
            "--base", self.spec_sha, "--head", head_sha, "--files", SPEC_TS, expected_code=1
        )
        assert isinstance(committed, dict)
        self.assertFalse(committed["ok"])
        self.assertEqual(committed["violations"][0]["path"], SPEC_TS)

    def test_detects_deletion_and_rename(self):
        (self.root / SPEC_RS).unlink()
        deleted = self.run_checker("--base", self.spec_sha, "--files", SPEC_RS, expected_code=1)
        assert isinstance(deleted, dict)
        self.assertIn("file_deleted", deleted["violations"][0]["reasons"])

        self.git("checkout", "--", SPEC_RS)
        self.git("mv", SPEC_RS, "server-rust/crates/example/tests/renamed_spec.rs")
        renamed = self.run_checker("--base", self.spec_sha, "--files", SPEC_RS, expected_code=1)
        assert isinstance(renamed, dict)
        self.assertTrue(
            any(r.startswith("file_renamed(") for r in renamed["violations"][0]["reasons"]),
            renamed["violations"][0]["reasons"],
        )

    def test_detects_weakening_signals(self):
        cases = [
            (SPEC_TS, INITIAL_TS_TEST.replace("it('blocks", "it.skip('blocks"), "js_skip_or_only"),
            (SPEC_TS, INITIAL_TS_TEST.replace("expect(checkRateLimit(10)).toBe(429);", "expect(true).toBe(true);"),
             "js_trivial_expect"),
            (SPEC_TS, INITIAL_TS_TEST.replace("    expect(checkRateLimit(10)).toBe(429);\n", ""),
             "assertions_reduced(before=1,after=0)"),
            (SPEC_RS, "#[ignore]\n" + INITIAL_RS_TEST, "rust_ignore_attr"),
            (SPEC_RS, INITIAL_RS_TEST.replace('assert_eq!(check_write("a", "b"), 403);', "assert!(true);"),
             "rust_trivial_assert"),
        ]
        for path, mutated, expected_signal in cases:
            with self.subTest(path=path, signal=expected_signal):
                self.write(path, mutated)
                payload = self.run_checker("--base", self.spec_sha, "--files", path, expected_code=1)
                assert isinstance(payload, dict)
                self.assertIn(expected_signal, payload["violations"][0]["weakening"])
                self.git("checkout", "--", path)

    def test_allow_modified_dispute_rule_and_weakening_guard(self):
        # Legitimate expectation update approved via dispute passes.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "422"))
        ok = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS, SPEC_RS,
            "--allow-modified", SPEC_TS,
            expected_code=0,
        )
        assert isinstance(ok, dict)
        self.assertTrue(ok["ok"])
        self.assertEqual(len(ok["approved_changes"]), 1)

        # Unapproved second file modification still fails.
        self.write(SPEC_RS, INITIAL_RS_TEST.replace("403", "401"))
        fail_other = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS, SPEC_RS,
            "--allow-modified", SPEC_TS,
            expected_code=1,
        )
        assert isinstance(fail_other, dict)
        self.assertEqual([v["path"] for v in fail_other["violations"]], [SPEC_RS])
        self.git("checkout", "--", SPEC_RS)

        # Even in an --allow-modified file, adding skip/ignore is forbidden.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("it('blocks", "it.skip('blocks"))
        blocked_weaken = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS,
            "--allow-modified", SPEC_TS,
            expected_code=1,
        )
        assert isinstance(blocked_weaken, dict)
        self.assertIn("weakening_forbidden_even_when_allowed", blocked_weaken["violations"][0]["reasons"])

        # Bypass flag --allow-weakening is rejected (PIPELINE §6.3 forbids neutralization/deletion).
        self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS,
            "--allow-modified", SPEC_TS,
            "--allow-weakening",
            expected_code=2,
        )

        # Even in an --allow-modified file, removing one or all assertions is blocked.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("    expect(checkRateLimit(10)).toBe(429);\n", ""))
        blocked_reduce = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS,
            "--allow-modified", SPEC_TS,
            expected_code=1,
        )
        assert isinstance(blocked_reduce, dict)
        self.assertIn("assertions_reduced(before=1,after=0)", blocked_reduce["violations"][0]["weakening"])
        self.assertIn("weakening_forbidden_even_when_allowed", blocked_reduce["violations"][0]["reasons"])

        emptied_test = (
            "import { describe, it } from 'vitest';\n"
            "describe('rateLimit', () => {\n"
            "  it('blocks requests over limit', () => {});\n"
            "});\n"
        )
        self.write(SPEC_TS, emptied_test)
        blocked_empty = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS,
            "--allow-modified", SPEC_TS,
            expected_code=1,
        )
        assert isinstance(blocked_empty, dict)
        self.assertIn("assertions_reduced(before=2,after=0)", blocked_empty["violations"][0]["weakening"])
        self.assertIn("weakening_forbidden_even_when_allowed", blocked_empty["violations"][0]["reasons"])

        # Commenting out an assertion is also caught as assertion reduction.
        self.write(
            SPEC_TS,
            INITIAL_TS_TEST.replace(
                "    expect(checkRateLimit(10)).toBe(429);",
                "    // expect(checkRateLimit(10)).toBe(429);",
            ),
        )
        blocked_commented = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS,
            "--allow-modified", SPEC_TS,
            expected_code=1,
        )
        assert isinstance(blocked_commented, dict)
        self.assertIn("assertions_reduced(before=1,after=0)", blocked_commented["violations"][0]["weakening"])
        self.assertIn("weakening_forbidden_even_when_allowed", blocked_commented["violations"][0]["reasons"])

        # Even in an --allow-modified file, deleting the file is forbidden.
        (self.root / SPEC_TS).unlink()
        blocked_delete = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS,
            "--allow-modified", SPEC_TS,
            expected_code=1,
        )
        assert isinstance(blocked_delete, dict)
        self.assertIn("file_deleted", blocked_delete["violations"][0]["reasons"])
        self.assertIn("weakening_forbidden_even_when_allowed", blocked_delete["violations"][0]["reasons"])
        self.git("checkout", "--", SPEC_TS)

    def test_patch_lookup_failure_fails_closed_even_when_allowed(self):
        spec = importlib.util.spec_from_file_location("check_spec_test_integrity", SCRIPT)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "422"))
        real_run_git = mod.run_git

        def flaky_run_git(repo, *args):
            if args[:2] == ("diff", "-U0"):
                return subprocess.CompletedProcess(
                    args=["git", *args],
                    returncode=128,
                    stdout="",
                    stderr="fatal: simulated patch lookup error",
                )
            return real_run_git(repo, *args)

        with mock.patch.object(mod, "run_git", side_effect=flaky_run_git):
            result = mod.check_integrity(
                repo=self.root,
                base=self.spec_sha,
                watched_files=[SPEC_TS],
                allow_modified={SPEC_TS},
            )
        self.assertFalse(result["ok"], result)
        self.assertEqual(len(result["violations"]), 1)
        self.assertIn("patch_inspection_failed", result["violations"][0]["weakening"])
        self.assertIn("weakening_forbidden_even_when_allowed", result["violations"][0]["reasons"])

    def test_rejects_missing_base_paths_and_unclassified_spec_commit_code_files(self):
        # Nonexistent path in explicit list -> exit 2 (fail-closed).
        err_missing = self.run_checker("--base", self.spec_sha, "--files", "does/not/exist.test.ts", expected_code=2)
        self.assertIn("not found as a file in base commit", str(err_missing))

        # Mixed valid + nonexistent path -> exit 2.
        err_mixed_missing = self.run_checker(
            "--base", self.spec_sha, "--files", SPEC_TS, "does/not/exist.test.ts", expected_code=2
        )
        self.assertIn("does/not/exist.test.ts", str(err_mixed_missing))

        # Directory path instead of file -> exit 2.
        err_dir = self.run_checker("--base", self.spec_sha, "--files", "clients/web", expected_code=2)
        self.assertIn("not found as a file in base commit", str(err_dir))

        # Spec commit containing both a separate test file and an inline-test Rust source file.
        self.write(INLINE_TEST_RS, INLINE_RS_SOURCE)
        self.write(SPEC_RS, INITIAL_RS_TEST + "\n// extra spec commit touch\n")
        self.git("add", INLINE_TEST_RS, SPEC_RS)
        self.git("commit", "-q", "-m", "lock separate and inline rust tests")
        mixed_sha = self.git("rev-parse", "HEAD").strip()

        # Default --spec-commit fails closed because INLINE_TEST_RS is an unclassified code file.
        err_unclassified = self.run_checker(
            "--base", mixed_sha, "--spec-commit", mixed_sha, expected_code=2
        )
        self.assertIn(INLINE_TEST_RS, str(err_unclassified))

        # Explicitly adding INLINE_TEST_RS via --files locks both files and catches edits to INLINE_TEST_RS.
        ok_mixed = self.run_checker(
            "--base", mixed_sha, "--spec-commit", mixed_sha, "--files", INLINE_TEST_RS, expected_code=0
        )
        assert isinstance(ok_mixed, dict)
        self.assertTrue(ok_mixed["ok"])
        self.assertEqual(sorted(ok_mixed["watched_files"]), sorted([SPEC_RS, INLINE_TEST_RS]))

        self.write(
            INLINE_TEST_RS,
            "pub fn route_agent(id: &str) -> bool {\n    !id.is_empty()\n}\n\n"
            "#[cfg(test)]\nmod tests {\n    #[test]\n    fn rejects_empty_agent_id() {}\n}\n",
        )
        tampered_inline = self.run_checker(
            "--base", mixed_sha, "--spec-commit", mixed_sha, "--files", INLINE_TEST_RS, expected_code=1
        )
        assert isinstance(tampered_inline, dict)
        self.assertFalse(tampered_inline["ok"])
        self.assertEqual(tampered_inline["violations"][0]["path"], INLINE_TEST_RS)
        self.assertIn("assertions_reduced(before=1,after=0)", tampered_inline["violations"][0]["weakening"])
        self.git("checkout", "--", INLINE_TEST_RS)

        # --ignore-non-test MUST reject INLINE_TEST_RS because its content contains Rust test markers.
        err_inline_ignore = self.run_checker(
            "--base", mixed_sha, "--spec-commit", mixed_sha, "--ignore-non-test", INLINE_TEST_RS, expected_code=2
        )
        self.assertIn(INLINE_TEST_RS, str(err_inline_ignore))
        self.assertIn("rust_cfg_test", str(err_inline_ignore))

        # Ignoring a standard test file by path is also rejected.
        self.run_checker(
            "--base", mixed_sha, "--spec-commit", mixed_sha, "--ignore-non-test", SPEC_RS, expected_code=2
        )

    def test_ignore_non_test_inspects_content_markers_revs_and_binary(self):
        # 1. Pure code files (without test markers, even using Rust .expect() or JS RegExp .test()) pass.
        pure_rs = "server-rust/crates/example/src/helper.rs"
        pure_ts = "clients/web/src/features/auth/validator.ts"
        self.write(
            pure_rs,
            'pub fn parse_port(raw: Option<&str>) -> u16 {\n'
            '    let mut it = ["8080"].iter();\n'
            '    let _ = it.next();\n'
            '    raw.expect("port").parse().expect("u16")\n'
            '}\n',
        )
        self.write(
            pure_ts,
            "export function isSlug(v: string): boolean {\n  return /^[a-z0-9-]+$/.test(v);\n}\n",
        )
        self.write(SPEC_RS, INITIAL_RS_TEST + "\n// pure helper spec touch\n")
        self.git("add", pure_rs, pure_ts, SPEC_RS)
        self.git("commit", "-q", "-m", "spec commit with pure helper files")
        pure_sha = self.git("rev-parse", "HEAD").strip()

        ok_pure = self.run_checker(
            "--base", pure_sha,
            "--spec-commit", pure_sha,
            "--ignore-non-test", pure_rs,
            "--ignore-non-test", pure_ts,
            expected_code=0,
        )
        assert isinstance(ok_pure, dict)
        self.assertTrue(ok_pure["ok"])
        self.assertEqual(ok_pure["watched_files"], [SPEC_RS])

        # 2. Content with Rust, JS/TS, and Python test markers is rejected with file + marker info.
        marker_cases = [
            ("server-rust/crates/example/src/async_inline.rs", "#[tokio::test]\nasync fn runs() {}\n", "rust_test_attr"),
            ("server-rust/crates/example/src/unit_attr.rs", "#[test]\nfn runs() {}\n", "rust_test_attr"),
            ("clients/web/src/features/auth/inline_desc.ts", "describe('auth', () => {});\n", "js_describe"),
            ("clients/web/src/features/auth/inline_it.ts", "it('works', () => {});\n", "js_it"),
            ("clients/web/src/features/auth/inline_case.ts", "test('works', () => {});\n", "js_test"),
            ("clients/web/src/features/auth/inline_expect.ts", "export const check = () => expect(1).toBe(1);\n", "js_expect"),
            ("scripts/inline_py_def.py", "def test_contract():\n    assert True\n", "python_def_test"),
            ("scripts/inline_py_unittest.py", "import unittest\nclass C(unittest.TestCase): pass\n", "python_unittest"),
            ("scripts/inline_py_pytest.py", "import pytest\n", "python_pytest"),
        ]
        for rel, content, expected_marker in marker_cases:
            with self.subTest(rel=rel, expected_marker=expected_marker):
                self.write(rel, content)
                self.write(SPEC_RS, INITIAL_RS_TEST + f"\n// touch for {rel}\n")
                self.git("add", rel, SPEC_RS)
                self.git("commit", "-q", "-m", f"spec commit with {expected_marker}")
                case_sha = self.git("rev-parse", "HEAD").strip()

                err = self.run_checker(
                    "--base", case_sha, "--spec-commit", case_sha, "--ignore-non-test", rel, expected_code=2
                )
                self.assertIn(rel, str(err))
                self.assertIn(expected_marker, str(err))

        # 3. Inspects BOTH spec-commit AND base when they differ:
        #    a) Clean in spec-commit, test marker added in base -> rejected at base.
        staged_rs = "server-rust/crates/example/src/staged.rs"
        self.write(staged_rs, "pub fn answer() -> u32 { 42 }\n")
        self.write(SPEC_RS, INITIAL_RS_TEST + "\n// staged spec commit\n")
        self.git("add", staged_rs, SPEC_RS)
        self.git("commit", "-q", "-m", "clean helper in spec commit")
        spec_clean_sha = self.git("rev-parse", "HEAD").strip()

        self.write(staged_rs, "pub fn answer() -> u32 { 42 }\n#[cfg(test)]\nmod t { #[test] fn ok() {} }\n")
        self.git("add", staged_rs)
        self.git("commit", "-q", "-m", "add inline test before base lock")
        base_with_test_sha = self.git("rev-parse", "HEAD").strip()

        err_base_marker = self.run_checker(
            "--base", base_with_test_sha,
            "--spec-commit", spec_clean_sha,
            "--ignore-non-test", staged_rs,
            expected_code=2,
        )
        self.assertIn(staged_rs, str(err_base_marker))
        self.assertIn("base", str(err_base_marker))
        self.assertIn("rust_cfg_test", str(err_base_marker))

        #    b) Marker in spec-commit, removed in base -> rejected at spec-commit.
        self.write(staged_rs, "pub fn answer() -> u32 { 42 }\n")
        self.git("add", staged_rs)
        self.git("commit", "-q", "-m", "strip inline test in later base")
        base_stripped_sha = self.git("rev-parse", "HEAD").strip()

        err_spec_marker = self.run_checker(
            "--base", base_stripped_sha,
            "--spec-commit", base_with_test_sha,
            "--ignore-non-test", staged_rs,
            expected_code=2,
        )
        self.assertIn(staged_rs, str(err_spec_marker))
        self.assertIn("spec-commit", str(err_spec_marker))
        self.assertIn("rust_cfg_test", str(err_spec_marker))

        #    c) Missing/deleted at base -> blob lookup failure -> rejected (exit 2).
        self.git("rm", "-q", staged_rs)
        self.git("commit", "-q", "-m", "delete staged file before base")
        base_deleted_sha = self.git("rev-parse", "HEAD").strip()

        err_lookup = self.run_checker(
            "--base", base_deleted_sha,
            "--spec-commit", spec_clean_sha,
            "--ignore-non-test", staged_rs,
            expected_code=2,
        )
        self.assertIn(staged_rs, str(err_lookup))
        self.assertIn("blob lookup failed", str(err_lookup))

        # 4. Binary / non-UTF-8 content -> rejected (exit 2).
        bin_rel = "server-rust/crates/example/src/opaque.bin"
        bin_path = self.root / bin_rel
        bin_path.parent.mkdir(parents=True, exist_ok=True)
        bin_path.write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
        non_utf8_rel = "server-rust/crates/example/src/latin.dat"
        non_utf8_path = self.root / non_utf8_rel
        non_utf8_path.write_bytes(b"\xff\xfe\xfdabc")
        self.write(SPEC_RS, INITIAL_RS_TEST + "\n// binary spec touch\n")
        self.git("add", bin_rel, non_utf8_rel, SPEC_RS)
        self.git("commit", "-q", "-m", "spec commit with binary blobs")
        bin_sha = self.git("rev-parse", "HEAD").strip()

        err_bin = self.run_checker(
            "--base", bin_sha, "--spec-commit", bin_sha, "--ignore-non-test", bin_rel, expected_code=2
        )
        self.assertIn(bin_rel, str(err_bin))
        self.assertIn("binary", str(err_bin))

        err_non_utf8 = self.run_checker(
            "--base", bin_sha, "--spec-commit", bin_sha, "--ignore-non-test", non_utf8_rel, expected_code=2
        )
        self.assertIn(non_utf8_rel, str(err_non_utf8))
        self.assertIn("non-utf8", str(err_non_utf8))

    def test_files_from_and_fail_closed_on_empty_or_bad_base(self):
        list_file = self.root / "spec-files.txt"
        list_file.write_text(f"# locked spec tests\n\n{SPEC_TS}\n{SPEC_RS}\n", encoding="utf-8")
        ok = self.run_checker("--base", self.spec_sha, "--files-from", str(list_file), expected_code=0)
        assert isinstance(ok, dict)
        self.assertEqual(sorted(ok["watched_files"]), sorted([SPEC_TS, SPEC_RS]))

        # Empty watched list -> exit 2.
        self.run_checker("--base", self.spec_sha, expected_code=2)
        # Invalid base commit -> exit 2.
        self.run_checker("--base", "deadbeef999999", "--files", SPEC_TS, expected_code=2)


if __name__ == "__main__":
    unittest.main()
