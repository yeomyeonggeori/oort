#!/usr/bin/env python3
"""Verify that pre-written spec test files were not modified or weakened after a base commit.

Detects unauthorized edits, deletions, renames, and test weakening patterns
(skip/only/todo/ignore additions, trivial always-true assertions, assertion removals).
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

sys.dont_write_bytecode = True

TEST_DIRS = {
    "tests",
    "__tests__",
    "test",
    "testkit",
    "fixtures",
    "__fixtures__",
    "__mocks__",
    "e2e",
}

SKIP_OR_IGNORE_PATTERNS = (
    ("js_skip_or_only", re.compile(
        r"\b(?:it|test|describe|suite)\.(?:skip|only|todo|fixme)\s*\(")),
    ("js_x_or_f_skip", re.compile(
        r"\b(?:xit|xtest|xdescribe|fit|ftest|fdescribe)\s*\(")),
    ("rust_ignore_attr", re.compile(r"#\[\s*ignore(?:\s*=|\s*\])")),
    ("python_skip", re.compile(
        r"(?:@(?:unittest\.skip\w*|pytest\.mark\.skip\w*)\b|\bself\.skipTest\s*\()")),
)

TRIVIAL_ASSERTION_PATTERNS = (
    ("js_trivial_expect", re.compile(
        r"\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(?:true|1)\s*\)")),
    ("rust_trivial_assert", re.compile(
        r"\b(?:assert!\s*\(\s*true\s*\)|assert_eq!\s*\(\s*(?:true\s*,\s*true|1\s*,\s*1)\s*\))")),
    ("python_trivial_assert", re.compile(
        r"(?:\bself\.assertTrue\s*\(\s*True\s*\)|^\s*assert\s+True\b)")),
)

ASSERTION_TOKEN = re.compile(
    r"(?:\bexpect\s*\(|\bassert(?:\.\w+)?\s*\(|"
    r"\b(?:debug_)?assert(?:_eq|_ne|_matches)?!\s*\(|"
    r"\bself\.assert\w*\s*\(|^\s*assert\s+)"
)


def normalize_relpath(path: str) -> str:
    cleaned = path.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def is_test_file(path_str: str) -> bool:
    p = Path(path_str)
    if p.name in {"test.rs", "tests.rs"}:
        return True
    if TEST_DIRS.intersection(p.parts):
        return True
    return bool(re.search(r"(?:^test_|_tests?$|\.(?:test|spec)(?:\.|$))", p.stem))


def run_git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "--no-optional-locks", "--literal-pathspecs", *args],
        cwd=repo,
        text=True,
        capture_output=True,
    )


def verify_rev(repo: Path, rev: str) -> str:
    res = run_git(repo, "rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}")
    if res.returncode != 0:
        raise ValueError(f"cannot resolve git commit: {rev}")
    return res.stdout.strip()


def extract_spec_commit_tests(repo: Path, spec_commit: str, spec_parent: str | None) -> list[str]:
    sha = verify_rev(repo, spec_commit)
    if spec_parent:
        parent_sha = verify_rev(repo, spec_parent)
        res = run_git(repo, "diff", "--name-only", "--diff-filter=AMR", f"{parent_sha}..{sha}")
    else:
        parent_check = run_git(repo, "rev-parse", "--verify", "--quiet", f"{sha}^")
        if parent_check.returncode == 0:
            res = run_git(repo, "diff", "--name-only", "--diff-filter=AMR", f"{sha}^..{sha}")
        else:
            res = run_git(repo, "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha)
    if res.returncode != 0:
        raise ValueError(f"git diff failed for spec commit {spec_commit}: {res.stderr.strip()}")
    files = []
    for line in res.stdout.splitlines():
        rel = normalize_relpath(line)
        if rel and is_test_file(rel):
            files.append(rel)
    return files


def analyze_patch_weakening(patch: str) -> list[str]:
    signals: list[str] = []
    added_assertions = 0
    removed_assertions = 0

    for line in patch.splitlines():
        if line.startswith("+++") or line.startswith("---"):
            continue
        if line.startswith("+"):
            body = line[1:]
            for code, rx in SKIP_OR_IGNORE_PATTERNS:
                if rx.search(body) and code not in signals:
                    signals.append(code)
            for code, rx in TRIVIAL_ASSERTION_PATTERNS:
                if rx.search(body) and code not in signals:
                    signals.append(code)
            if ASSERTION_TOKEN.search(body):
                added_assertions += 1
        elif line.startswith("-"):
            body = line[1:]
            if ASSERTION_TOKEN.search(body):
                removed_assertions += 1

    if removed_assertions > added_assertions:
        signals.append(f"assertions_reduced(before={removed_assertions},after={added_assertions})")
    return signals


def check_integrity(
    repo: Path,
    base: str,
    watched_files: list[str],
    head: str | None = None,
    allow_modified: set[str] | None = None,
    allow_weakening: bool = False,
) -> dict:
    base_sha = verify_rev(repo, base)
    head_sha = verify_rev(repo, head) if head else None
    allowed = {normalize_relpath(p) for p in (allow_modified or set())}
    watched = sorted({normalize_relpath(p) for p in watched_files if normalize_relpath(p)})
    watched_set = set(watched)

    if not watched:
        raise ValueError("no spec test files specified to watch")

    diff_args = ["diff", "--name-status", "-M", base_sha]
    if head_sha:
        diff_args.append(head_sha)
    res = run_git(repo, *diff_args)
    if res.returncode != 0:
        raise ValueError(f"git diff failed: {res.stderr.strip()}")

    violations: list[dict] = []
    approved_changes: list[dict] = []

    for row in res.stdout.splitlines():
        if not row.strip():
            continue
        parts = row.split("\t")
        status = parts[0]
        if status.startswith(("R", "C")) and len(parts) >= 3:
            old_path = normalize_relpath(parts[1])
            new_path = normalize_relpath(parts[2])
        elif len(parts) >= 2:
            old_path = normalize_relpath(parts[1])
            new_path = old_path
        else:
            continue

        matched_path = None
        if old_path in watched_set:
            matched_path = old_path
        elif new_path in watched_set:
            matched_path = new_path
        if not matched_path:
            continue

        patch_args = ["diff", "-U0", base_sha]
        if head_sha:
            patch_args.append(head_sha)
        patch_targets = [old_path] if old_path == new_path else [old_path, new_path]
        patch_args.extend(["--", *patch_targets])
        patch_res = run_git(repo, *patch_args)
        weakening = analyze_patch_weakening(patch_res.stdout) if patch_res.returncode == 0 else []

        reasons: list[str] = []
        if status == "D":
            reasons.append("file_deleted")
        elif status.startswith("R"):
            reasons.append(f"file_renamed(to={new_path})")
        else:
            reasons.append(f"file_modified(status={status})")
        reasons.extend(f"weakening:{sig}" for sig in weakening)

        is_allowed = matched_path in allowed
        hard_weakening = (
            status == "D"
            or any(
                sig.startswith(("js_skip", "js_x_or_f", "rust_ignore", "python_skip",
                                "js_trivial", "rust_trivial", "python_trivial"))
                for sig in weakening
            )
        )

        entry = {
            "path": matched_path,
            "status": status,
            "new_path": new_path if new_path != matched_path else None,
            "allowed_by_dispute": is_allowed,
            "weakening": weakening,
            "reasons": reasons,
        }

        if not is_allowed:
            violations.append(entry)
        elif hard_weakening and not allow_weakening:
            entry["reasons"].append("weakening_forbidden_even_when_allowed")
            violations.append(entry)
        else:
            approved_changes.append(entry)

    return {
        "ok": len(violations) == 0,
        "base": base_sha,
        "head": head_sha or "WORKTREE",
        "watched_files": watched,
        "violations": violations,
        "approved_changes": approved_changes,
    }


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Check that pre-written spec test files were not modified or weakened after --base."
    )
    parser.add_argument("--repo", default=".", help="Path to git repository (default: current directory).")
    parser.add_argument("--base", required=True, help="Base git commit/ref where spec tests were locked.")
    parser.add_argument("--head", default=None, help="Target git commit/ref to compare (default: working tree).")
    parser.add_argument(
        "--files",
        nargs="+",
        default=[],
        help="Explicit list of spec test file paths to protect.",
    )
    parser.add_argument(
        "--files-from",
        default=None,
        help="File containing spec test paths (one per line; '#' comments and blank lines ignored).",
    )
    parser.add_argument(
        "--spec-commit",
        default=None,
        help="Extract test files added/modified in this commit as watched spec tests.",
    )
    parser.add_argument(
        "--spec-parent",
        default=None,
        help="Optional parent ref for --spec-commit diff range (<spec-parent>..<spec-commit>).",
    )
    parser.add_argument(
        "--allow-modified",
        action="append",
        default=[],
        help="Spec test path explicitly approved for modification via dispute process (repeatable).",
    )
    parser.add_argument(
        "--allow-weakening",
        action="store_true",
        help="Allow skip/ignore/trivial-assertion changes inside --allow-modified files.",
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON result to stdout.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    repo = Path(args.repo).resolve()

    watched: list[str] = list(args.files)
    if args.files_from:
        list_path = Path(args.files_from)
        if not list_path.is_file():
            print(f"error: files-from not found: {args.files_from}", file=sys.stderr)
            return 2
        for line in list_path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if stripped and not stripped.startswith("#"):
                watched.append(stripped)

    try:
        if args.spec_commit:
            watched.extend(extract_spec_commit_tests(repo, args.spec_commit, args.spec_parent))
        result = check_integrity(
            repo=repo,
            base=args.base,
            watched_files=watched,
            head=args.head,
            allow_modified=set(args.allow_modified),
            allow_weakening=args.allow_weakening,
        )
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result["ok"]:
            print(
                f"SPEC_TEST_INTEGRITY_OK base={result['base'][:12]} head={result['head'][:12]} "
                f"watched={len(result['watched_files'])} approved={len(result['approved_changes'])}"
            )
        else:
            for v in result["violations"]:
                print(
                    f"SPEC_TEST_VIOLATION {v['path']}: {', '.join(v['reasons'])}",
                    file=sys.stderr,
                )

    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
