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
        self.root = Path(tmp.name) / "repo"
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock_dir = Path(tmp.name) / "locks"
        self.lock_dir.mkdir(parents=True, exist_ok=True)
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

    def create_lock(self, name: str, *args: str) -> Path:
        lock_file = self.lock_dir / name
        payload = self.run_checker("--write-lock", str(lock_file), *args, expected_code=0)
        assert isinstance(payload, dict)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["action"], "write-lock")
        return lock_file

    def test_passes_when_only_product_code_changes(self):
        lock_file = self.create_lock("spec.lock.json", "--spec-commit", self.spec_sha)

        self.write(PROD_TS, "export function checkRateLimit(n: number) { return n >= 10 ? 429 : 200; }\n")
        self.write(PROD_RS, "pub fn check_write(a: &str, b: &str) -> u16 { if a == b { 200 } else { 403 } }\n")
        self.write("README.md", "# updated non-test file\n")

        payload = self.run_checker("--lock", str(lock_file), expected_code=0)
        assert isinstance(payload, dict)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["base"], self.spec_sha)
        self.assertEqual(payload["head"], "WORKTREE")
        self.assertEqual(sorted(payload["watched_files"]), sorted([SPEC_TS, SPEC_RS]))
        self.assertEqual(payload["violations"], [])

        # Committed product changes checked against --head also pass.
        self.git("add", PROD_TS, PROD_RS, "README.md")
        self.git("commit", "-q", "-m", "implement product code")
        head_sha = self.git("rev-parse", "HEAD").strip()
        committed = self.run_checker("--lock", str(lock_file), "--head", head_sha, expected_code=0)
        assert isinstance(committed, dict)
        self.assertTrue(committed["ok"])
        self.assertEqual(committed["base"], self.spec_sha)
        self.assertEqual(committed["head"], head_sha)

    def test_detects_worktree_and_committed_modifications(self):
        lock_file = self.create_lock("ts-only.lock.json", "--base", self.spec_sha, "--files", SPEC_TS)

        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "200"))
        payload = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(payload, dict)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["violations"][0]["path"], SPEC_TS)

        self.git("add", SPEC_TS)
        self.git("commit", "-q", "-m", "tamper spec test")
        head_sha = self.git("rev-parse", "HEAD").strip()

        committed = self.run_checker("--lock", str(lock_file), "--head", head_sha, expected_code=1)
        assert isinstance(committed, dict)
        self.assertFalse(committed["ok"])
        self.assertEqual(committed["violations"][0]["path"], SPEC_TS)

        # Even if git index marks a watched file --assume-unchanged, a 1-byte change is still caught.
        self.git("reset", "--hard", "-q", self.spec_sha)
        self.git("update-index", "--assume-unchanged", SPEC_TS)
        self.write(SPEC_TS, INITIAL_TS_TEST + " ")
        hidden = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(hidden, dict)
        self.assertFalse(hidden["ok"])
        self.assertEqual(hidden["violations"][0]["path"], SPEC_TS)
        self.git("update-index", "--no-assume-unchanged", SPEC_TS)

    def test_detects_same_line_assertion_removal_and_block_comment_evasion(self):
        lock_file = self.create_lock("evasion.lock.json", "--base", self.spec_sha, "--files", SPEC_TS)

        # Former High 4 evasion #1: removing one of two assertions on the same line
        # is caught unconditionally because the file bytes changed.
        self.write(
            SPEC_TS,
            INITIAL_TS_TEST.replace(
                "expect(checkRateLimit(10)).toBe(429); expect(checkRateLimit(1)).toBe(200);",
                "expect(checkRateLimit(1)).toBe(200);",
            ),
        )
        same_line = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(same_line, dict)
        self.assertFalse(same_line["ok"])
        self.assertEqual(same_line["violations"][0]["path"], SPEC_TS)
        self.assertIn("file_modified(status=M)", same_line["violations"][0]["reasons"])
        self.git("checkout", "--", SPEC_TS)

        # Former High 4 evasion #2: wrapping untouched assertion lines inside /* ... */
        # is caught unconditionally because the file bytes changed.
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
        block_comment = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(block_comment, dict)
        self.assertFalse(block_comment["ok"])
        self.assertEqual(block_comment["violations"][0]["path"], SPEC_TS)
        self.assertIn("file_modified(status=M)", block_comment["violations"][0]["reasons"])
        self.git("checkout", "--", SPEC_TS)

    def test_detects_deletion_rename_and_mode_change(self):
        lock_file = self.create_lock("rs-only.lock.json", "--base", self.spec_sha, "--files", SPEC_RS)

        # Deletion
        (self.root / SPEC_RS).unlink()
        deleted = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(deleted, dict)
        self.assertIn("file_deleted", deleted["violations"][0]["reasons"])
        self.git("checkout", "--", SPEC_RS)

        # Rename
        self.git("mv", SPEC_RS, "server-rust/crates/example/tests/renamed_spec.rs")
        renamed = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(renamed, dict)
        self.assertTrue(
            any(r.startswith("file_renamed(") for r in renamed["violations"][0]["reasons"]),
            renamed["violations"][0]["reasons"],
        )
        self.git("reset", "--hard", "-q", self.spec_sha)

        # Mode change in worktree (even when repo sets core.filemode=false)
        self.git("config", "core.filemode", "false")
        os.chmod(self.root / SPEC_RS, 0o755)
        mode_wt = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(mode_wt, dict)
        self.assertIn("file_mode_changed(100644->100755)", mode_wt["violations"][0]["reasons"])

        # Committed mode change (--head)
        self.git("config", "core.filemode", "true")
        self.git("add", SPEC_RS)
        self.git("commit", "-q", "-m", "chmod spec file")
        chmod_sha = self.git("rev-parse", "HEAD").strip()
        mode_head = self.run_checker("--lock", str(lock_file), "--head", chmod_sha, expected_code=1)
        assert isinstance(mode_head, dict)
        self.assertIn("file_mode_changed(100644->100755)", mode_head["violations"][0]["reasons"])

    def test_removed_options_are_rejected_by_argparse(self):
        lock_file = self.create_lock("removed-opts.lock.json", "--base", self.spec_sha, "--files", SPEC_TS)
        removed_cases = [
            ("--ignore-non-test", PROD_RS),
            ("--allow-modified", SPEC_TS),
            ("--allow-weakening", None),
        ]
        for flag, value in removed_cases:
            with self.subTest(flag=flag):
                extra = [flag, value] if value is not None else [flag]
                err = self.run_checker("--lock", str(lock_file), *extra, expected_code=2)
                self.assertIn("unrecognized arguments", str(err))
                self.assertIn(flag, str(err))

    def test_lookup_failures_fail_closed(self):
        lock_file = self.create_lock("fail-closed.lock.json", "--base", self.spec_sha, "--files", SPEC_TS)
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
                mod.check_lock_integrity(repo=self.root, lock_path=lock_file)
            self.assertIn("git diff failed", str(ctx.exception))
            err_buf = io.StringIO()
            with contextlib.redirect_stderr(err_buf):
                code = mod.main(["--repo", str(self.root), "--lock", str(lock_file)])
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
                mod.check_lock_integrity(repo=self.root, lock_path=lock_file)
            self.assertIn("git ls-tree failed", str(ctx.exception))
            err_buf = io.StringIO()
            with contextlib.redirect_stderr(err_buf):
                code = mod.main(["--repo", str(self.root), "--lock", str(lock_file)])
            self.assertEqual(code, 2)
            self.assertIn("git ls-tree failed", err_buf.getvalue())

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
                mod.check_lock_integrity(repo=self.root, lock_path=lock_file)
            self.assertIn("git cat-file blob failed", str(ctx.exception))
            err_buf = io.StringIO()
            with contextlib.redirect_stderr(err_buf):
                code = mod.main(["--repo", str(self.root), "--lock", str(lock_file)])
            self.assertEqual(code, 2)
            self.assertIn("git cat-file blob failed", err_buf.getvalue())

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

        # Every non-doc file touched in --spec-commit is written to the lock file (doc excluded).
        mixed_lock = self.create_lock("mixed.lock.json", "--spec-commit", mixed_sha)
        ok_mixed = self.run_checker("--lock", str(mixed_lock), expected_code=0)
        assert isinstance(ok_mixed, dict)
        self.assertTrue(ok_mixed["ok"])
        self.assertEqual(
            sorted(ok_mixed["watched_files"]),
            sorted([SPEC_RS, INLINE_TEST_RS, INLINE_VITEST_TS, PROD_TS]),
        )

        # Editing inline Rust test (#[tokio :: test]) is caught.
        self.write(INLINE_TEST_RS, INLINE_RS_SOURCE.replace('assert!(!route_agent(""));', ""))
        tampered_rs = self.run_checker("--lock", str(mixed_lock), expected_code=1)
        assert isinstance(tampered_rs, dict)
        self.assertFalse(tampered_rs["ok"])
        self.assertEqual(tampered_rs["violations"][0]["path"], INLINE_TEST_RS)
        self.git("checkout", "--", INLINE_TEST_RS)

        # Editing inline Vitest aliased file (v.test / v.expect) is caught.
        self.write(INLINE_VITEST_TS, INLINE_VITEST_SOURCE.replace("toBe(false)", "toBe(true)"))
        tampered_ts = self.run_checker("--lock", str(mixed_lock), expected_code=1)
        assert isinstance(tampered_ts, dict)
        self.assertFalse(tampered_ts["ok"])
        self.assertEqual(tampered_ts["violations"][0]["path"], INLINE_VITEST_TS)
        self.git("checkout", "--", INLINE_VITEST_TS)

        # If a product source file was mixed into --spec-commit, editing it is blocked
        # with guidance mentioning --files/--files-from.
        self.write(PROD_TS, "export function checkRateLimit(n: number) { return n >= 10 ? 429 : 200; }\n")
        blocked_prod = self.run_checker("--lock", str(mixed_lock), expected_code=1)
        assert isinstance(blocked_prod, dict)
        self.assertFalse(blocked_prod["ok"])
        self.assertEqual(blocked_prod["violations"][0]["path"], PROD_TS)
        self.assertIn("--files/--files-from", blocked_prod.get("hint", ""))

        # Non-JSON plain text output also prints the violation and guidance hint.
        plain_res = subprocess.run(
            [sys.executable, str(SCRIPT), "--repo", str(self.root), "--lock", str(mixed_lock)],
            env=self.env,
            text=True,
            capture_output=True,
        )
        self.assertEqual(plain_res.returncode, 1, plain_res.stdout + plain_res.stderr)
        self.assertIn(f"SPEC_TEST_VIOLATION {PROD_TS}", plain_res.stderr)
        self.assertIn("--files/--files-from", plain_res.stderr)

        # Explicit --files lock watches only the listed spec files so PROD_TS can be implemented.
        explicit_lock = self.create_lock(
            "explicit.lock.json",
            "--base",
            mixed_sha,
            "--files",
            SPEC_RS,
            INLINE_TEST_RS,
            INLINE_VITEST_TS,
        )
        ok_explicit = self.run_checker("--lock", str(explicit_lock), expected_code=0)
        assert isinstance(ok_explicit, dict)
        self.assertTrue(ok_explicit["ok"])

    def test_dispute_relock_preserves_untouched_files_tracks_renames_and_adds_files(self):
        # r3 reproduction: lock BOTH A (SPEC_TS) and B (SPEC_RS) initially.
        lock_file = self.create_lock("dispute.lock.json", "--spec-commit", self.spec_sha)

        # Independent side fixes ONLY A (SPEC_TS) after dispute; B (SPEC_RS) is untouched.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "422"))
        self.git("add", SPEC_TS)
        self.git("commit", "-q", "-m", "independent side fixes disputed test A only")
        relocked_sha = self.git("rev-parse", "HEAD").strip()

        # Against the old lock file, the updated spec test A is still rejected.
        old_lock_fail = self.run_checker(
            "--lock", str(lock_file), "--head", relocked_sha, expected_code=1
        )
        assert isinstance(old_lock_fail, dict)
        self.assertFalse(old_lock_fail["ok"])
        self.assertEqual(old_lock_fail["violations"][0]["path"], SPEC_TS)

        # Relock carries forward BOTH A and B (B is NOT dropped even though relocked_sha only touched A).
        relocked = self.run_checker(
            "--relock", str(lock_file), "--new-base", relocked_sha, expected_code=0
        )
        assert isinstance(relocked, dict)
        self.assertTrue(relocked["ok"])
        self.assertEqual(relocked["action"], "relock")
        self.assertEqual(relocked["old_base"], self.spec_sha)
        self.assertEqual(relocked["base"], relocked_sha)
        self.assertEqual(sorted(relocked["watched_files"]), sorted([SPEC_TS, SPEC_RS]))
        self.assertEqual(relocked["renamed"], [])
        self.assertEqual(relocked["added"], [])

        # Implementing product code passes under the relocked lock file.
        self.write(PROD_TS, "export function checkRateLimit(n: number) { return n >= 10 ? 422 : 200; }\n")
        new_base_ok = self.run_checker("--lock", str(lock_file), expected_code=0)
        assert isinstance(new_base_ok, dict)
        self.assertTrue(new_base_ok["ok"])
        self.assertEqual(sorted(new_base_ok["watched_files"]), sorted([SPEC_TS, SPEC_RS]))

        # Core r3 regression check: modifying untouched file B (SPEC_RS) after relock MUST FAIL.
        self.write(SPEC_RS, "#[test]\nfn denies_cross_tenant_write() {}\n")
        untouched_tamper = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(untouched_tamper, dict)
        self.assertFalse(untouched_tamper["ok"])
        self.assertEqual(untouched_tamper["violations"][0]["path"], SPEC_RS)
        self.git("checkout", "--", SPEC_RS)

        # Modifying A (SPEC_TS) again after relock MUST ALSO FAIL.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "200"))
        after_relock_fail = self.run_checker("--lock", str(lock_file), expected_code=1)
        assert isinstance(after_relock_fail, dict)
        self.assertFalse(after_relock_fail["ok"])
        self.assertEqual(after_relock_fail["violations"][0]["path"], SPEC_TS)
        self.git("checkout", "--", SPEC_TS)

        # Relock also tracks renames from old base to new base and supports explicit --add-files.
        renamed_ts = "clients/web/src/features/auth/rateLimitRenamed.test.ts"
        self.git("mv", SPEC_TS, renamed_ts)
        self.write(INLINE_TEST_RS, INLINE_RS_SOURCE)
        self.git("add", INLINE_TEST_RS)
        self.git("commit", "-q", "-m", "independent side renames A and adds new spec test C")
        renamed_sha = self.git("rev-parse", "HEAD").strip()

        relocked_rename = self.run_checker(
            "--relock",
            str(lock_file),
            "--new-base",
            renamed_sha,
            "--add-files",
            INLINE_TEST_RS,
            expected_code=0,
        )
        assert isinstance(relocked_rename, dict)
        self.assertEqual(
            sorted(relocked_rename["watched_files"]),
            sorted([renamed_ts, SPEC_RS, INLINE_TEST_RS]),
        )
        self.assertEqual(relocked_rename["renamed"], [{"from": SPEC_TS, "to": renamed_ts}])
        self.assertEqual(relocked_rename["added"], [INLINE_TEST_RS])

        # Editing any of the three (renamed A, untouched B, added C) is caught.
        for target_path in (renamed_ts, SPEC_RS, INLINE_TEST_RS):
            with self.subTest(target=target_path):
                orig = (self.root / target_path).read_text(encoding="utf-8")
                self.write(target_path, orig + " ")
                viol = self.run_checker("--lock", str(lock_file), expected_code=1)
                assert isinstance(viol, dict)
                self.assertEqual(viol["violations"][0]["path"], target_path)
                self.git("checkout", "--", target_path)

    def test_relock_rejects_dropped_or_colliding_paths_without_modifying_lock(self):
        lock_file = self.create_lock("no-drop.lock.json", "--spec-commit", self.spec_sha)
        original_lock_text = lock_file.read_text(encoding="utf-8")

        # 1. Deleting a previously watched file B in the new base commit -> relock rejected.
        self.git("rm", "-q", SPEC_RS)
        self.git("commit", "-q", "-m", "delete spec test B")
        deleted_sha = self.git("rev-parse", "HEAD").strip()

        err_dropped = self.run_checker(
            "--relock", str(lock_file), "--new-base", deleted_sha, expected_code=2
        )
        self.assertIn("missing from new base", str(err_dropped))
        self.assertIn(SPEC_RS, str(err_dropped))
        self.assertEqual(lock_file.read_text(encoding="utf-8"), original_lock_text)

        # 2. Renaming watched file A onto watched file B (collapsing 2 files into 1) -> rejected.
        self.git("reset", "--hard", "-q", self.spec_sha)
        self.git("mv", "-f", SPEC_TS, SPEC_RS)
        self.git("commit", "-q", "-m", "overwrite B with renamed A")
        collision_sha = self.git("rev-parse", "HEAD").strip()

        err_collision = self.run_checker(
            "--relock", str(lock_file), "--new-base", collision_sha, expected_code=2
        )
        self.assertIn("cannot relock:", str(err_collision))
        self.assertIn(SPEC_TS, str(err_collision))
        self.assertEqual(lock_file.read_text(encoding="utf-8"), original_lock_text)

        # 3. --add-files with a nonexistent file -> rejected and lock file untouched.
        self.git("reset", "--hard", "-q", self.spec_sha)
        err_missing_add = self.run_checker(
            "--relock",
            str(lock_file),
            "--new-base",
            self.spec_sha,
            "--add-files",
            "does/not/exist.test.ts",
            expected_code=2,
        )
        self.assertIn("not found as a file in new base", str(err_missing_add))
        self.assertEqual(lock_file.read_text(encoding="utf-8"), original_lock_text)

    def test_check_without_lock_file_and_invalid_flag_combinations_are_rejected(self):
        lock_file = self.create_lock("combo.lock.json", "--spec-commit", self.spec_sha)

        # Checking without --lock (old --base/--spec-commit/--files paths) is rejected.
        err_spec_only = self.run_checker(
            "--base", self.spec_sha, "--spec-commit", self.spec_sha, expected_code=2
        )
        self.assertIn("--lock", str(err_spec_only))

        err_files_only = self.run_checker(
            "--base", self.spec_sha, "--files", SPEC_TS, expected_code=2
        )
        self.assertIn("--lock", str(err_files_only))

        self.run_checker("--spec-commit", self.spec_sha, expected_code=2)

        # --lock cannot be overridden with --base, --spec-commit, or --files.
        err_lock_base = self.run_checker(
            "--lock", str(lock_file), "--base", self.spec_sha, expected_code=2
        )
        self.assertIn("--lock verifies using only the lock file", str(err_lock_base))

        err_lock_spec = self.run_checker(
            "--lock", str(lock_file), "--spec-commit", self.spec_sha, expected_code=2
        )
        self.assertIn("--lock verifies using only the lock file", str(err_lock_spec))

        err_lock_files = self.run_checker(
            "--lock", str(lock_file), "--files", SPEC_TS, expected_code=2
        )
        self.assertIn("--lock verifies using only the lock file", str(err_lock_files))

        # --relock requires --new-base and rejects --spec-commit.
        err_relock_no_base = self.run_checker("--relock", str(lock_file), expected_code=2)
        self.assertIn("--relock requires --new-base", str(err_relock_no_base))

        err_relock_spec = self.run_checker(
            "--relock",
            str(lock_file),
            "--new-base",
            self.spec_sha,
            "--spec-commit",
            self.spec_sha,
            expected_code=2,
        )
        self.assertIn("--relock only accepts --new-base", str(err_relock_spec))

    def test_tampered_or_unreadable_lock_file_is_rejected(self):
        mod = load_module()
        lock_file = self.create_lock("tamper.lock.json", "--spec-commit", self.spec_sha)
        valid_data = json.loads(lock_file.read_text(encoding="utf-8"))

        # Tamper a spec test and commit it so we have a candidate fraudulent base SHA.
        self.write(SPEC_TS, INITIAL_TS_TEST.replace("429", "200"))
        self.git("add", SPEC_TS)
        self.git("commit", "-q", "-m", "tamper spec test for base spoof")
        spoof_head = self.git("rev-parse", "HEAD").strip()

        # 1. Changing base SHA in lock file directly -> rejected by integrity digest check.
        tampered_base_only = dict(valid_data, base=spoof_head)
        lock_base_only = self.lock_dir / "tampered-base.lock.json"
        lock_base_only.write_text(json.dumps(tampered_base_only), encoding="utf-8")
        err_base_only = self.run_checker(
            "--lock", str(lock_base_only), "--head", spoof_head, expected_code=2
        )
        self.assertIn("tampered lock file", str(err_base_only))

        # 2. Even if an attacker recomputes lock_sha256 after swapping base to spoof_head,
        #    blob SHAs recorded in the lock file do not match spoof_head -> rejected.
        recomputed_spoof = dict(tampered_base_only)
        recomputed_spoof["lock_sha256"] = mod.compute_lock_sha256(
            recomputed_spoof["version"], recomputed_spoof["base"], recomputed_spoof["files"]
        )
        lock_recomputed = self.lock_dir / "tampered-recomputed.lock.json"
        lock_recomputed.write_text(json.dumps(recomputed_spoof), encoding="utf-8")
        err_recomputed = self.run_checker(
            "--lock", str(lock_recomputed), "--head", spoof_head, expected_code=2
        )
        self.assertIn("does not match base commit", str(err_recomputed))

        # 3. Swapping base to init_sha (where watched paths do not exist) with valid digest -> rejected.
        recomputed_init = dict(valid_data, base=self.init_sha)
        recomputed_init["lock_sha256"] = mod.compute_lock_sha256(
            recomputed_init["version"], recomputed_init["base"], recomputed_init["files"]
        )
        lock_missing_in_base = self.lock_dir / "tampered-init.lock.json"
        lock_missing_in_base.write_text(json.dumps(recomputed_init), encoding="utf-8")
        err_init = self.run_checker(
            "--lock", str(lock_missing_in_base), "--head", spoof_head, expected_code=2
        )
        self.assertIn("not found as a file in base commit", str(err_init))

        # 4. Dropping a file entry from the lock file -> rejected.
        dropped_entry = dict(valid_data, files=valid_data["files"][:1])
        lock_dropped = self.lock_dir / "tampered-dropped.lock.json"
        lock_dropped.write_text(json.dumps(dropped_entry), encoding="utf-8")
        err_dropped = self.run_checker("--lock", str(lock_dropped), expected_code=2)
        self.assertIn("tampered lock file", str(err_dropped))

        # 5. Tampered lock file is also rejected by --relock.
        err_relock_tampered = self.run_checker(
            "--relock", str(lock_base_only), "--new-base", spoof_head, expected_code=2
        )
        self.assertIn("tampered lock file", str(err_relock_tampered))

        # 6. Missing or invalid JSON lock file -> rejected.
        self.run_checker("--lock", str(self.lock_dir / "nope.lock.json"), expected_code=2)
        bad_json = self.lock_dir / "bad.lock.json"
        bad_json.write_text("{not valid json", encoding="utf-8")
        err_bad_json = self.run_checker("--lock", str(bad_json), expected_code=2)
        self.assertIn("invalid JSON", str(err_bad_json))

    def test_files_from_and_rejects_missing_base_paths_or_bad_inputs(self):
        list_file = self.root / "spec-files.txt"
        list_file.write_text(f"# locked spec tests\n\n{SPEC_TS}\n{SPEC_RS}\n", encoding="utf-8")
        lock_from_list = self.create_lock(
            "from-list.lock.json", "--base", self.spec_sha, "--files-from", str(list_file)
        )
        ok = self.run_checker("--lock", str(lock_from_list), expected_code=0)
        assert isinstance(ok, dict)
        self.assertEqual(sorted(ok["watched_files"]), sorted([SPEC_TS, SPEC_RS]))

        # Nonexistent path in explicit list -> exit 2.
        err_missing = self.run_checker(
            "--write-lock",
            str(self.lock_dir / "bad1.lock.json"),
            "--base",
            self.spec_sha,
            "--files",
            "does/not/exist.test.ts",
            expected_code=2,
        )
        self.assertIn("not found as a file in base commit", str(err_missing))

        # Mixed valid + nonexistent path -> exit 2.
        err_mixed_missing = self.run_checker(
            "--write-lock",
            str(self.lock_dir / "bad2.lock.json"),
            "--base",
            self.spec_sha,
            "--files",
            SPEC_TS,
            "does/not/exist.test.ts",
            expected_code=2,
        )
        self.assertIn("does/not/exist.test.ts", str(err_mixed_missing))

        # Directory path instead of file -> exit 2.
        err_dir = self.run_checker(
            "--write-lock",
            str(self.lock_dir / "bad3.lock.json"),
            "--base",
            self.spec_sha,
            "--files",
            "clients/web",
            expected_code=2,
        )
        self.assertIn("not found as a file in base commit", str(err_dir))

        # Empty watched list -> exit 2.
        self.run_checker(
            "--write-lock",
            str(self.lock_dir / "bad4.lock.json"),
            "--base",
            self.spec_sha,
            expected_code=2,
        )
        # Invalid base commit -> exit 2.
        self.run_checker(
            "--write-lock",
            str(self.lock_dir / "bad5.lock.json"),
            "--base",
            "deadbeef999999",
            "--files",
            SPEC_TS,
            expected_code=2,
        )
        # Missing files-from file -> exit 2.
        self.run_checker(
            "--write-lock",
            str(self.lock_dir / "bad6.lock.json"),
            "--base",
            self.spec_sha,
            "--files-from",
            str(self.root / "nope.txt"),
            expected_code=2,
        )


if __name__ == "__main__":
    unittest.main()
