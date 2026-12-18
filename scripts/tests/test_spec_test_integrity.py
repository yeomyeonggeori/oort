#!/usr/bin/env python3
"""Regression tests for scripts/check_spec_test_integrity.py."""
from __future__ import annotations

import contextlib
import importlib.util
import io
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
INLINE_VITEST_TS = "clients/web/src/features/auth/aliasInline.ts"

INLINE_RS_SOURCE = """\
pub fn route_agent(id: &str) -> bool {
    !id.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio :: test]
    async fn rejects_empty_agent_id() {
        assert!(!route_agent(""));
    }
}
"""

INLINE_VITEST_SOURCE = """\
import * as v from 'vitest';

export function allowSlug(slug: string): boolean {
  return slug.length > 0;
}

v.test('rejects empty slug', () => {
  v.expect(allowSlug('')).toBe(false);
});
"""

INITIAL_TS_TEST = """\
import { describe, it, expect } from 'vitest';
import { checkRateLimit } from './rateLimit';

describe('rateLimit', () => {
  it('blocks requests over limit', () => {
    expect(checkRateLimit(10)).toBe(429); expect(checkRateLimit(1)).toBe(200);
    expect(checkRateLimit(5)).toBe(200);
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


def load_module():
    spec = importlib.util.spec_from_file_location("check_spec_test_integrity", SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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

        # Even if git index marks a watched file --assume-unchanged, a 1-byte change is still caught.
        self.git("reset", "--hard", "-q", self.spec_sha)
        self.git("update-index", "--assume-unchanged", SPEC_TS)
        self.write(SPEC_TS, INITIAL_TS_TEST + " ")
        hidden = self.run_checker("--base", self.spec_sha, "--files", SPEC_TS, expected_code=1)
        assert isinstance(hidden, dict)
        self.assertFalse(hidden["ok"])
        self.assertEqual(hidden["violations"][0]["path"], SPEC_TS)
        self.git("update-index", "--no-assume-unchanged", SPEC_TS)

    def test_detects_same_line_assertion_removal_and_block_comment_evasion(self):
        # Former High 4 evasion #1: removing one of two assertions on the same line
        # is now caught unconditionally because the file bytes changed.
        self.write(
            SPEC_TS,
            INITIAL_TS_TEST.replace(
                "expect(checkRateLimit(10)).toBe(429); expect(checkRateLimit(1)).toBe(200);",
                "expect(checkRateLimit(1)).toBe(200);",
            ),
        )
        same_line = self.run_checker("--base", self.spec_sha, "--files", SPEC_TS, expected_code=1)
        assert isinstance(same_line, dict)
        self.assertFalse(same_line["ok"])
        self.assertEqual(same_line["violations"][0]["path"], SPEC_TS)
        self.assertIn("file_modified(status=M)", same_line["violations"][0]["reasons"])
        self.git("checkout", "--", SPEC_TS)

        # Former High 4 evasion #2: wrapping untouched assertion lines inside /* ... */
        # is now caught unconditionally because the file bytes changed.
        self.write(
            SPEC_TS,
            INITIAL_TS_TEST.replace(
                "    expect(checkRateLimit(10)).toBe(429); expect(checkRateLimit(1)).toBe(200);\n"
                "    expect(checkRateLimit(5)).toBe(200);\n",
                "    /*\n"
                "    expect(checkRateLimit(10)).toBe(429); expect(checkRateLimit(1)).toBe(200);\n"
                "    expect(checkRateLimit(5)).toBe(200);\n"
                "    */\n",
            ),
        )
        block_comment = self.run_checker("--base", self.spec_sha, "--files", SPEC_TS, expected_code=1)
        assert isinstance(block_comment, dict)
        self.assertFalse(block_comment["ok"])
        self.assertEqual(block_comment["violations"][0]["path"], SPEC_TS)
        self.assertIn("file_modified(status=M)", block_comment["violations"][0]["reasons"])
        self.git("checkout", "--", SPEC_TS)

    def test_detects_deletion_rename_and_mode_change(self):
        # Deletion
        (self.root / SPEC_RS).unlink()
        deleted = self.run_checker("--base", self.spec_sha, "--files", SPEC_RS, expected_code=1)
        assert isinstance(deleted, dict)
        self.assertIn("file_deleted", deleted["violations"][0]["reasons"])
        self.git("checkout", "--", SPEC_RS)

        # Rename
        self.git("mv", SPEC_RS, "server-rust/crates/example/tests/renamed_spec.rs")
        renamed = self.run_checker("--base", self.spec_sha, "--files", SPEC_RS, expected_code=1)
        assert isinstance(renamed, dict)
        self.assertTrue(
            any(r.startswith("file_renamed(") for r in renamed["violations"][0]["reasons"]),
            renamed["violations"][0]["reasons"],
        )
        self.git("reset", "--hard", "-q", self.spec_sha)

        # Mode change in worktree (even when repo sets core.filemode=false)
        self.git("config", "core.filemode", "false")
        os.chmod(self.root / SPEC_RS, 0o755)
        mode_wt = self.run_checker("--base", self.spec_sha, "--files", SPEC_RS, expected_code=1)
        assert isinstance(mode_wt, dict)
        self.assertIn("file_mode_changed(100644->100755)", mode_wt["violations"][0]["reasons"])

        # Committed mode change (--head)
        self.git("config", "core.filemode", "true")
        self.git("add", SPEC_RS)
        self.git("commit", "-q", "-m", "chmod spec file")
        chmod_sha = self.git("rev-parse", "HEAD").strip()
        mode_head = self.run_checker(
            "--base", self.spec_sha, "--head", chmod_sha, "--files", SPEC_RS, expected_code=1
        )
        assert isinstance(mode_head, dict)
        self.assertIn("file_mode_changed(100644->100755)", mode_head["violations"][0]["reasons"])

    def test_removed_options_are_rejected_by_argparse(self):
        removed_cases = [
            ("--ignore-non-test", PROD_RS),
            ("--allow-modified", SPEC_TS),
            ("--allow-weakening", None),
        ]
        for flag, value in removed_cases:
            with self.subTest(flag=flag):
                extra = [flag, value] if value is not None else [flag]
                err = self.run_checker(
                    "--base", self.spec_sha, "--files", SPEC_TS, *extra, expected_code=2
                )
                self.assertIn("unrecognized arguments", str(err))
                self.assertIn(flag, str(err))

    def test_lookup_failures_fail_closed(self):
        mod = load_module()
        real_run_git = mod.run_git
        real_run_git_bytes = mod.run_git_bytes

        # 1. git diff failure -> ValueError / exit 2
        def failing_diff(repo, *args):
            if "diff" in args:
                return subprocess.CompletedProcess(
                    args=["git", *args],
                    returncode=128,
                    stdout="",
                    stderr="fatal: simulated git diff failure",
                )
            return real_run_git(repo, *args)

        with mock.patch.object(mod, "run_git", side_effect=failing_diff):
            with self.assertRaises(ValueError) as ctx:
                mod.check_integrity(repo=self.root, base=self.spec_sha, watched_files=[SPEC_TS])
            self.assertIn("git diff failed", str(ctx.exception))
            err_buf = io.StringIO()
            with contextlib.redirect_stderr(err_buf):
                code = mod.main(["--repo", str(self.root), "--base", self.spec_sha, "--files", SPEC_TS])
            self.assertEqual(code, 2)
            self.assertIn("git diff failed", err_buf.getvalue())

        # 2. git ls-tree failure -> ValueError / exit 2
        def failing_ls_tree(repo, *args):
            if args[:1] == ("ls-tree",):
                return subprocess.CompletedProcess(
                    args=["git", *args],
                    returncode=128,
                    stdout="",
                    stderr="fatal: simulated git ls-tree failure",
                )
            return real_run_git(repo, *args)

        with mock.patch.object(mod, "run_git", side_effect=failing_ls_tree):
            with self.assertRaises(ValueError) as ctx:
                mod.check_integrity(repo=self.root, base=self.spec_sha, watched_files=[SPEC_TS])
            self.assertIn("git ls-tree failed", str(ctx.exception))

        # 3. git cat-file blob failure during worktree byte comparison -> ValueError / exit 2
        def failing_cat_file(repo, *args):
            if args[:2] == ("cat-file", "blob"):
                return subprocess.CompletedProcess(
                    args=["git", *args],
                    returncode=128,
                    stdout=b"",
                    stderr=b"fatal: simulated blob read failure",
                )
            return real_run_git_bytes(repo, *args)

        with mock.patch.object(mod, "run_git_bytes", side_effect=failing_cat_file):
            with self.assertRaises(ValueError) as ctx:
                mod.check_integrity(repo=self.root, base=self.spec_sha, watched_files=[SPEC_TS])
            self.assertIn("git cat-file blob failed", str(ctx.exception))

    def test_spec_commit_watches_all_non_doc_files_including_inline_tests(self):
        # Spec commit containing a standard test file, inline Rust test with spaced attr,
        # inline Vitest aliased import (`v.test`/`v.expect`), a mixed product file, and a doc.
        self.write(INLINE_TEST_RS, INLINE_RS_SOURCE)
        self.write(INLINE_VITEST_TS, INLINE_VITEST_SOURCE)
        self.write(PROD_TS, "export function checkRateLimit(_n: number) { return 200; }\n// touched in spec\n")
        self.write(SPEC_RS, INITIAL_RS_TEST + "\n// extra spec commit touch\n")
        self.write("README.md", "# updated doc in spec commit\n")
        self.git("add", INLINE_TEST_RS, INLINE_VITEST_TS, PROD_TS, SPEC_RS, "README.md")
        self.git("commit", "-q", "-m", "lock separate and inline spec tests")
        mixed_sha = self.git("rev-parse", "HEAD").strip()

        # Every non-doc file touched in --spec-commit is watched automatically (doc excluded).
        ok_mixed = self.run_checker("--base", mixed_sha, "--spec-commit", mixed_sha, expected_code=0)
        assert isinstance(ok_mixed, dict)
        self.assertTrue(ok_mixed["ok"])
        self.assertEqual(
            sorted(ok_mixed["watched_files"]),
            sorted([SPEC_RS, INLINE_TEST_RS, INLINE_VITEST_TS, PROD_TS]),
        )

        # Editing inline Rust test (#[tokio :: test]) is caught.
        self.write(INLINE_TEST_RS, INLINE_RS_SOURCE.replace('assert!(!route_agent(""));', ""))
        tampered_rs = self.run_checker("--base", mixed_sha, "--spec-commit", mixed_sha, expected_code=1)
        assert isinstance(tampered_rs, dict)
        self.assertFalse(tampered_rs["ok"])
        self.assertEqual(tampered_rs["violations"][0]["path"], INLINE_TEST_RS)
        self.git("checkout", "--", INLINE_TEST_RS)

        # Editing inline Vitest aliased file (v.test / v.expect) is caught.
        self.write(INLINE_VITEST_TS, INLINE_VITEST_SOURCE.replace("toBe(false)", "toBe(true)"))
        tampered_ts = self.run_checker("--base", mixed_sha, "--spec-commit", mixed_sha, expected_code=1)
        assert isinstance(tampered_ts, dict)
        self.assertFalse(tampered_ts["ok"])
        self.assertEqual(tampered_ts["violations"][0]["path"], INLINE_VITEST_TS)
        self.git("checkout", "--", INLINE_VITEST_TS)

        # If a product source file was mixed into --spec-commit, editing it is blocked
        # with guidance to keep only tests in --spec-commit or use --files/--files-from.
        self.write(PROD_TS, "export function checkRateLimit(n: number) { return n >= 10 ? 429 : 200; }\n")
        blocked_prod = self.run_checker("--base", mixed_sha, "--spec-commit", mixed_sha, expected_code=1)
        assert isinstance(blocked_prod, dict)
        self.assertFalse(blocked_prod["ok"])
        self.assertEqual(blocked_prod["violations"][0]["path"], PROD_TS)
        self.assertIn("--files/--files-from", blocked_prod.get("hint", ""))

        # Non-JSON plain text output also prints the violation and guidance hint.
        plain_res = subprocess.run(
            [sys.executable, str(SCRIPT), "--repo", str(self.root), "--base", mixed_sha, "--spec-commit", mixed_sha],
            env=self.env,
            text=True,
            capture_output=True,
        )
        self.assertEqual(plain_res.returncode, 1, plain_res.stdout + plain_res.stderr)
        self.assertIn(f"SPEC_TEST_VIOLATION {PROD_TS}", plain_res.stderr)
        self.assertIn("--files/--files-from", plain_res.stderr)

        # Explicit --files watches only the listed spec files so PROD_TS can be implemented.
        ok_explicit = self.run_checker(
            "--base", mixed_sha, "--files", SPEC_RS, INLINE_TEST_RS, INLINE_VITEST_TS, expected_code=0
        )
        assert isinstance(ok_explicit, dict)
        self.assertTrue(ok_explicit["ok"])

    def test_dispute_relock_with_new_base_passes(self):
        # Independent side fixes a disputed spec test in a new commit and locks it as new --base.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "422"))
        self.git("add", SPEC_TS)
        self.git("commit", "-q", "-m", "independent side relocks spec test after dispute")
        relocked_sha = self.git("rev-parse", "HEAD").strip()

        # Against the old base, the updated spec test is still rejected.
        old_base_fail = self.run_checker(
            "--base", self.spec_sha, "--head", relocked_sha, "--files", SPEC_TS, expected_code=1
        )
        assert isinstance(old_base_fail, dict)
        self.assertFalse(old_base_fail["ok"])

        # Against the new relocked base, implementing product code passes.
        self.write(PROD_TS, "export function checkRateLimit(n: number) { return n >= 10 ? 422 : 200; }\n")
        new_base_ok = self.run_checker(
            "--base", relocked_sha, "--files", SPEC_TS, SPEC_RS, expected_code=0
        )
        assert isinstance(new_base_ok, dict)
        self.assertTrue(new_base_ok["ok"])

        # Editing the spec test again after relock is still blocked.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "200"))
        after_relock_fail = self.run_checker(
            "--base", relocked_sha, "--files", SPEC_TS, SPEC_RS, expected_code=1
        )
        assert isinstance(after_relock_fail, dict)
        self.assertFalse(after_relock_fail["ok"])

    def test_files_from_and_rejects_missing_base_paths_or_bad_inputs(self):
        list_file = self.root / "spec-files.txt"
        list_file.write_text(f"# locked spec tests\n\n{SPEC_TS}\n{SPEC_RS}\n", encoding="utf-8")
        ok = self.run_checker("--base", self.spec_sha, "--files-from", str(list_file), expected_code=0)
        assert isinstance(ok, dict)
        self.assertEqual(sorted(ok["watched_files"]), sorted([SPEC_TS, SPEC_RS]))

        # Nonexistent path in explicit list -> exit 2.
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

        # Empty watched list -> exit 2.
        self.run_checker("--base", self.spec_sha, expected_code=2)
        # Invalid base commit -> exit 2.
        self.run_checker("--base", "deadbeef999999", "--files", SPEC_TS, expected_code=2)
        # Missing files-from file -> exit 2.
        self.run_checker("--base", self.spec_sha, "--files-from", str(self.root / "nope.txt"), expected_code=2)


if __name__ == "__main__":
    unittest.main()
