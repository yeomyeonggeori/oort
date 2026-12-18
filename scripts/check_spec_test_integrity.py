#!/usr/bin/env python3
"""Verify that locked spec test files did not change by a single byte after --base.

Byte-for-byte immutability checker: detects any modification, deletion, rename,
type/mode change, or lookup failure on watched files without heuristic test or
weakening classification.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import stat
import subprocess
import sys

sys.dont_write_bytecode = True

NON_CODE_EXTENSIONS = {
    ".md",
    ".markdown",
    ".mdx",
    ".txt",
    ".rst",
    ".adoc",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".svg",
    ".webp",
    ".ico",
    ".pdf",
}

SPEC_COMMIT_HINT = (
    "keep only spec test files in --spec-commit, "
    "or specify watched files explicitly via --files/--files-from"
)


def normalize_relpath(path: str) -> str:
    cleaned = path.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def is_non_code_doc(path_str: str) -> bool:
    return Path(path_str).suffix.lower() in NON_CODE_EXTENSIONS


def run_git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "--no-optional-locks", "--literal-pathspecs", "-c", "core.quotepath=false", *args],
        cwd=repo,
        text=True,
        capture_output=True,
    )


def run_git_bytes(repo: Path, *args: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        ["git", "--no-optional-locks", "--literal-pathspecs", "-c", "core.quotepath=false", *args],
        cwd=repo,
        capture_output=True,
    )


def verify_rev(repo: Path, rev: str) -> str:
    res = run_git(repo, "rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}")
    if res.returncode != 0:
        raise ValueError(f"cannot resolve git commit: {rev}")
    return res.stdout.strip()


def read_tree_blob(repo: Path, rev_sha: str, rel: str) -> tuple[str, str] | None:
    """Return (mode, blob_sha) if rel is a blob in rev_sha, or None if absent/non-blob."""
    res = run_git(repo, "ls-tree", rev_sha, "--", rel)
    if res.returncode != 0:
        raise ValueError(f"git ls-tree failed for '{rel}' at {rev_sha[:12]}: {res.stderr.strip()}")
    lines = [line for line in res.stdout.splitlines() if line]
    if len(lines) != 1:
        return None
    meta, sep, path_out = lines[0].partition("\t")
    if not sep or normalize_relpath(path_out) != rel:
        return None
    parts = meta.split()
    if len(parts) != 3:
        raise ValueError(f"unexpected git ls-tree output for '{rel}' at {rev_sha[:12]}: {lines[0]}")
    mode, obj_type, obj_sha = parts
    if obj_type != "blob":
        return None
    return mode, obj_sha


def read_git_blob_bytes(repo: Path, blob_sha: str, rel: str) -> bytes:
    res = run_git_bytes(repo, "cat-file", "blob", blob_sha)
    if res.returncode != 0:
        raise ValueError(
            f"git cat-file blob failed for '{rel}' ({blob_sha[:12]}): "
            f"{res.stderr.decode('utf-8', errors='replace').strip()}"
        )
    return res.stdout


def extract_spec_commit_files(
    repo: Path,
    spec_commit: str,
    spec_parent: str | None,
) -> list[str]:
    sha = verify_rev(repo, spec_commit)
    if spec_parent:
        parent_sha = verify_rev(repo, spec_parent)
        res = run_git(repo, "diff", "--name-only", "--diff-filter=AMRT", f"{parent_sha}..{sha}")
    else:
        parent_check = run_git(repo, "rev-parse", "--verify", "--quiet", f"{sha}^")
        if parent_check.returncode == 0:
            res = run_git(repo, "diff", "--name-only", "--diff-filter=AMRT", f"{sha}^..{sha}")
        else:
            res = run_git(
                repo,
                "diff-tree",
                "--no-commit-id",
                "--name-only",
                "-r",
                "--root",
                "--diff-filter=AMRT",
                sha,
            )
    if res.returncode != 0:
        raise ValueError(f"git diff failed for spec commit {spec_commit}: {res.stderr.strip()}")

    files: list[str] = []
    for line in res.stdout.splitlines():
        rel = normalize_relpath(line)
        if not rel or is_non_code_doc(rel):
            continue
        files.append(rel)
    return files


def check_integrity(
    repo: Path,
    base: str,
    watched_files: list[str],
    head: str | None = None,
) -> dict:
    base_sha = verify_rev(repo, base)
    head_sha = verify_rev(repo, head) if head else None
    watched = sorted({normalize_relpath(p) for p in watched_files if normalize_relpath(p)})
    watched_set = set(watched)

    if not watched:
        raise ValueError(
            f"no spec test files specified to watch ({SPEC_COMMIT_HINT})"
        )

    base_blobs: dict[str, tuple[str, str]] = {}
    missing: list[str] = []
    for rel in watched:
        entry = read_tree_blob(repo, base_sha, rel)
        if entry is None:
            missing.append(rel)
        else:
            base_blobs[rel] = entry
    if missing:
        raise ValueError(
            f"watched spec test path not found as a file in base commit {base_sha[:12]}: "
            + ", ".join(missing)
        )

    diff_args = ["-c", "core.filemode=true", "diff", "--raw", "-M", "--no-ext-diff", base_sha]
    if head_sha:
        diff_args.append(head_sha)
    res = run_git(repo, *diff_args)
    if res.returncode != 0:
        raise ValueError(f"git diff failed: {res.stderr.strip()}")

    violations: list[dict] = []
    violated_paths: set[str] = set()

    for row in res.stdout.splitlines():
        if not row.strip():
            continue
        parts = row.split("\t")
        meta_tokens = parts[0].lstrip(":").split()
        if len(meta_tokens) < 5:
            continue
        old_mode, new_mode, old_sha, new_sha, status = meta_tokens[:5]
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
        if not matched_path or matched_path in violated_paths:
            continue

        reasons: list[str] = []
        if status == "D":
            reasons.append("file_deleted")
        elif status.startswith("R"):
            reasons.append(f"file_renamed(to={new_path})")
        elif status == "T":
            reasons.append(f"file_type_changed({old_mode}->{new_mode})")
        else:
            if old_mode != new_mode:
                reasons.append(f"file_mode_changed({old_mode}->{new_mode})")
            if old_sha != new_sha or not reasons:
                reasons.append(f"file_modified(status={status})")

        violations.append(
            {
                "path": matched_path,
                "status": status,
                "new_path": new_path if new_path != matched_path else None,
                "reasons": reasons,
            }
        )
        violated_paths.add(matched_path)

    # Direct byte/mode verification for watched files not already flagged by git diff
    # (catches changes hidden by autocrlf, .gitattributes, or assume-unchanged).
    for rel in watched:
        if rel in violated_paths:
            continue
        base_mode, base_blob_sha = base_blobs[rel]
        if head_sha:
            head_entry = read_tree_blob(repo, head_sha, rel)
            if head_entry is None:
                violations.append(
                    {
                        "path": rel,
                        "status": "D",
                        "new_path": None,
                        "reasons": ["file_deleted"],
                    }
                )
                violated_paths.add(rel)
                continue
            head_mode, head_blob_sha = head_entry
            reasons = []
            if head_mode != base_mode:
                reasons.append(f"file_mode_changed({base_mode}->{head_mode})")
            if head_blob_sha != base_blob_sha:
                reasons.append("file_content_changed")
            if reasons:
                violations.append(
                    {
                        "path": rel,
                        "status": "M",
                        "new_path": None,
                        "reasons": reasons,
                    }
                )
                violated_paths.add(rel)
        else:
            base_bytes = read_git_blob_bytes(repo, base_blob_sha, rel)
            disk_path = repo / rel
            try:
                st = disk_path.lstat()
            except FileNotFoundError:
                violations.append(
                    {
                        "path": rel,
                        "status": "D",
                        "new_path": None,
                        "reasons": ["file_deleted"],
                    }
                )
                violated_paths.add(rel)
                continue
            except OSError as exc:
                raise ValueError(f"cannot stat watched file '{rel}': {exc}") from exc

            if base_mode == "120000":
                if not stat.S_ISLNK(st.st_mode):
                    violations.append(
                        {
                            "path": rel,
                            "status": "T",
                            "new_path": None,
                            "reasons": ["file_type_changed"],
                        }
                    )
                    violated_paths.add(rel)
                    continue
                try:
                    link_bytes = os.fsencode(os.readlink(disk_path))
                except OSError as exc:
                    raise ValueError(f"cannot read symlink '{rel}': {exc}") from exc
                if link_bytes != base_bytes:
                    violations.append(
                        {
                            "path": rel,
                            "status": "M",
                            "new_path": None,
                            "reasons": ["file_content_changed"],
                        }
                    )
                    violated_paths.add(rel)
            else:
                if not stat.S_ISREG(st.st_mode):
                    violations.append(
                        {
                            "path": rel,
                            "status": "T",
                            "new_path": None,
                            "reasons": ["file_type_changed"],
                        }
                    )
                    violated_paths.add(rel)
                    continue
                reasons = []
                actual_mode = "100755" if (st.st_mode & 0o100) else "100644"
                if actual_mode != base_mode:
                    reasons.append(f"file_mode_changed({base_mode}->{actual_mode})")
                try:
                    disk_bytes = disk_path.read_bytes()
                except OSError as exc:
                    raise ValueError(f"cannot read watched file '{rel}': {exc}") from exc
                if disk_bytes != base_bytes:
                    reasons.append("file_content_changed")
                if reasons:
                    violations.append(
                        {
                            "path": rel,
                            "status": "M",
                            "new_path": None,
                            "reasons": reasons,
                        }
                    )
                    violated_paths.add(rel)

    return {
        "ok": len(violations) == 0,
        "base": base_sha,
        "head": head_sha or "WORKTREE",
        "watched_files": watched,
        "violations": violations,
    }


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Check that locked spec test files did not change by a single byte after --base."
        )
    )
    parser.add_argument("--repo", default=".", help="Path to git repository (default: current directory).")
    parser.add_argument("--base", required=True, help="Base git commit/ref where spec tests were locked.")
    parser.add_argument("--head", default=None, help="Target git commit/ref to compare (default: working tree).")
    parser.add_argument(
        "--files",
        nargs="+",
        default=[],
        help="Explicit list of file paths to protect (each must exist in --base).",
    )
    parser.add_argument(
        "--files-from",
        default=None,
        help="File containing protected paths (one per line; '#' comments and blank lines ignored).",
    )
    parser.add_argument(
        "--spec-commit",
        default=None,
        help=(
            "Watch all non-doc files added/modified/renamed in this commit "
            "(keep only spec tests in this commit, or pass --files/--files-from explicitly)."
        ),
    )
    parser.add_argument(
        "--spec-parent",
        default=None,
        help="Optional parent ref for --spec-commit diff range (<spec-parent>..<spec-commit>).",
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
            watched.extend(
                extract_spec_commit_files(
                    repo,
                    args.spec_commit,
                    args.spec_parent,
                )
            )
        result = check_integrity(
            repo=repo,
            base=args.base,
            watched_files=watched,
            head=args.head,
        )
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.spec_commit and not result["ok"]:
        result["hint"] = SPEC_COMMIT_HINT

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result["ok"]:
            print(
                f"SPEC_TEST_INTEGRITY_OK base={result['base'][:12]} head={result['head'][:12]} "
                f"watched={len(result['watched_files'])}"
            )
        else:
            for v in result["violations"]:
                print(
                    f"SPEC_TEST_VIOLATION {v['path']}: {', '.join(v['reasons'])}",
                    file=sys.stderr,
                )
            if result.get("hint"):
                print(f"hint: {result['hint']}", file=sys.stderr)

    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
