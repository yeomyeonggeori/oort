#!/usr/bin/env python3
"""Regression tests for scripts/check_spec_test_integrity.py."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "check_spec_test_integrity.py"

SPEC_TS = "clients/web/src/features/auth/rateLimit.test.ts"
PROD_TS = "clients/web/src/features/auth/rateLimit.ts"
SPEC_RS = "server-rust/crates/example/tests/tenant_spec.rs"
PROD_RS = "server-rust/crates/example/src/lib.rs"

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

        # Even in an --allow-modified file, adding skip/ignore is forbidden by default.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("it('blocks", "it.skip('blocks"))
        blocked_weaken = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS,
            "--allow-modified", SPEC_TS,
            expected_code=1,
        )
        assert isinstance(blocked_weaken, dict)
        self.assertIn("weakening_forbidden_even_when_allowed", blocked_weaken["violations"][0]["reasons"])

        # Explicit --allow-weakening overrides the guard when intentionally requested.
        allowed_weaken = self.run_checker(
            "--base", self.spec_sha,
            "--files", SPEC_TS,
            "--allow-modified", SPEC_TS,
            "--allow-weakening",
            expected_code=0,
        )
        assert isinstance(allowed_weaken, dict)
        self.assertTrue(allowed_weaken["ok"])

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
