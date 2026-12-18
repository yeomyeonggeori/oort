#!/usr/bin/env python3
"""Verify that locked spec test files did not change by a single byte after base.

Lock-file based byte-for-byte immutability checker:
  1. --write-lock <file>: independent side writes a lock file recording the base
     commit SHA, watched spec test paths, their git modes/blob SHAs, and an
     integrity digest. --spec-commit is allowed only here to build the initial
     lock file.
  2. --relock <file> --new-base <sha>: independent side updates an existing lock
     file after an approved dispute, carrying forward every previously locked
     path (tracking renames from old base to new base), optionally adding new
     paths via --add-files, and rejecting any dropped/missing path.
  3. --lock <file> [--head <sha>]: verifies byte-for-byte immutability of every
     path recorded in the lock file against the lock file's base commit.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

sys.dont_write_bytecode = True

LOCK_FORMAT_VERSION = 1
HEX_SHA_RE = re.compile(r"^[0-9a-f]{40}([0-9a-f]{24})?$")
VALID_BLOB_MODES = {"100644", "100755", "120000"}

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
    "or specify watched files explicitly via --files/--files-from with --write-lock"
)

VIOLATION_HINT = (
    "do not modify locked spec tests directly; file a dispute for independent --relock, "
    "or re-create the lock with --write-lock --files/--files-from if non-test files were captured"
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


def compute_lock_sha256(version: int, base_sha: str, files: list[dict[str, str]]) -> str:
    canonical = json.dumps(
        {"version": version, "base": base_sha, "files": files},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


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


def write_lock_file(
    repo: Path,
    lock_path: Path,
    base: str,
    watched_files: list[str],
) -> dict:
    base_sha = verify_rev(repo, base)
    watched = sorted({normalize_relpath(p) for p in watched_files if normalize_relpath(p)})
    if not watched:
        raise ValueError(f"no spec test files specified to watch ({SPEC_COMMIT_HINT})")

    file_entries: list[dict[str, str]] = []
    missing: list[str] = []
    for rel in watched:
        entry = read_tree_blob(repo, base_sha, rel)
        if entry is None:
            missing.append(rel)
        else:
            mode, blob_sha = entry
            file_entries.append({"path": rel, "mode": mode, "blob_sha": blob_sha})
    if missing:
        raise ValueError(
            f"watched spec test path not found as a file in base commit {base_sha[:12]}: "
            + ", ".join(missing)
        )

    lock_sha256 = compute_lock_sha256(LOCK_FORMAT_VERSION, base_sha, file_entries)
    payload = {
        "version": LOCK_FORMAT_VERSION,
        "base": base_sha,
        "files": file_entries,
        "lock_sha256": lock_sha256,
    }
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    except OSError as exc:
        raise ValueError(f"cannot write lock file '{lock_path}': {exc}") from exc

    return {
        "ok": True,
        "action": "write-lock",
        "lock_file": str(lock_path),
        "base": base_sha,
        "watched_files": watched,
        "lock_sha256": lock_sha256,
    }


def load_lock_file(repo: Path, lock_path: Path) -> dict:
    if not lock_path.is_file():
        raise ValueError(f"lock file not found: {lock_path}")
    try:
        raw_text = lock_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise ValueError(f"cannot read lock file '{lock_path}': {exc}") from exc

    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON in lock file '{lock_path}': {exc}") from exc

    if not isinstance(data, dict):
        raise ValueError(f"invalid lock file format in '{lock_path}': expected JSON object")

    expected_keys = {"version", "base", "files", "lock_sha256"}
    if set(data.keys()) != expected_keys:
        raise ValueError(
            f"invalid lock file keys in '{lock_path}': expected {sorted(expected_keys)}, "
            f"got {sorted(data.keys())}"
        )

    version = data["version"]
    if type(version) is not int or version != LOCK_FORMAT_VERSION:
        raise ValueError(f"unsupported lock file version in '{lock_path}': {version!r}")

    base_raw = data["base"]
    if not isinstance(base_raw, str) or not HEX_SHA_RE.match(base_raw):
        raise ValueError(f"invalid base commit SHA in lock file '{lock_path}': {base_raw!r}")

    files_raw = data["files"]
    if not isinstance(files_raw, list) or not files_raw:
        raise ValueError(f"lock file '{lock_path}' must contain a non-empty files list")

    lock_sha256 = data["lock_sha256"]
    if not isinstance(lock_sha256, str) or not re.match(r"^[0-9a-f]{64}$", lock_sha256):
        raise ValueError(f"invalid lock_sha256 in lock file '{lock_path}'")

    seen_paths: set[str] = set()
    validated_entries: list[dict[str, str]] = []
    for entry in files_raw:
        if not isinstance(entry, dict) or set(entry.keys()) != {"path", "mode", "blob_sha"}:
            raise ValueError(f"invalid file entry in lock file '{lock_path}': {entry!r}")
        raw_path = entry["path"]
        mode = entry["mode"]
        blob_sha = entry["blob_sha"]
        if not isinstance(raw_path, str) or not raw_path or normalize_relpath(raw_path) != raw_path:
            raise ValueError(f"invalid path in lock file '{lock_path}': {raw_path!r}")
        if raw_path in seen_paths:
            raise ValueError(f"duplicate path in lock file '{lock_path}': {raw_path}")
        if not isinstance(mode, str) or mode not in VALID_BLOB_MODES:
            raise ValueError(f"invalid mode for '{raw_path}' in lock file '{lock_path}': {mode!r}")
        if not isinstance(blob_sha, str) or not HEX_SHA_RE.match(blob_sha):
            raise ValueError(
                f"invalid blob_sha for '{raw_path}' in lock file '{lock_path}': {blob_sha!r}"
            )
        seen_paths.add(raw_path)
        validated_entries.append({"path": raw_path, "mode": mode, "blob_sha": blob_sha})

    expected_digest = compute_lock_sha256(version, base_raw, validated_entries)
    if lock_sha256 != expected_digest:
        raise ValueError(
            f"lock file integrity check failed (tampered lock file): '{lock_path}'"
        )

    base_sha = verify_rev(repo, base_raw)
    if base_sha != base_raw:
        raise ValueError(
            f"lock file base SHA mismatch: recorded {base_raw}, resolved {base_sha}"
        )

    base_blobs: dict[str, tuple[str, str]] = {}
    missing: list[str] = []
    mismatched: list[str] = []
    for entry in validated_entries:
        rel = entry["path"]
        tree_entry = read_tree_blob(repo, base_sha, rel)
        if tree_entry is None:
            missing.append(rel)
            continue
        actual_mode, actual_blob = tree_entry
        if actual_mode != entry["mode"] or actual_blob != entry["blob_sha"]:
            mismatched.append(
                f"{rel} (lock={entry['mode']}:{entry['blob_sha'][:12]}, "
                f"base={actual_mode}:{actual_blob[:12]})"
            )
            continue
        base_blobs[rel] = tree_entry

    if missing:
        raise ValueError(
            f"locked spec test path not found as a file in base commit {base_sha[:12]}: "
            + ", ".join(missing)
        )
    if mismatched:
        raise ValueError(
            f"lock file does not match base commit {base_sha[:12]}: " + ", ".join(mismatched)
        )

    watched = sorted(base_blobs.keys())
    return {
        "lock_file": str(lock_path),
        "base": base_sha,
        "watched_files": watched,
        "base_blobs": base_blobs,
        "lock_sha256": lock_sha256,
    }


def relock_file(
    repo: Path,
    lock_path: Path,
    new_base: str,
    add_files: list[str] | None = None,
) -> dict:
    old_lock = load_lock_file(repo, lock_path)
    old_base_sha = old_lock["base"]
    old_watched: list[str] = old_lock["watched_files"]
    new_base_sha = verify_rev(repo, new_base)

    diff_res = run_git(
        repo,
        "-c",
        "core.filemode=true",
        "diff",
        "--raw",
        "-M",
        "--no-ext-diff",
        old_base_sha,
        new_base_sha,
    )
    if diff_res.returncode != 0:
        raise ValueError(f"git diff failed during relock: {diff_res.stderr.strip()}")

    rename_map: dict[str, str] = {}
    for row in diff_res.stdout.splitlines():
        if not row.strip():
            continue
        parts = row.split("\t")
        meta_tokens = parts[0].lstrip(":").split()
        if len(meta_tokens) < 5:
            continue
        status = meta_tokens[4]
        if status.startswith("R") and len(parts) >= 3:
            old_path = normalize_relpath(parts[1])
            new_path = normalize_relpath(parts[2])
            if old_path and new_path:
                rename_map[old_path] = new_path

    mapped: dict[str, str] = {}
    renamed: list[dict[str, str]] = []
    missing: list[str] = []
    for old_path in old_watched:
        target = rename_map.get(old_path, old_path)
        if read_tree_blob(repo, new_base_sha, target) is None:
            missing.append(old_path)
            continue
        mapped[old_path] = target
        if target != old_path:
            renamed.append({"from": old_path, "to": target})

    if missing:
        raise ValueError(
            f"cannot relock: previously watched spec test path(s) missing from new base "
            f"{new_base_sha[:12]} (re-create lock from scratch with --write-lock to drop files): "
            + ", ".join(missing)
        )

    if len(set(mapped.values())) != len(old_watched):
        raise ValueError(
            f"cannot relock: watched path collision in new base {new_base_sha[:12]} "
            "would drop a previously locked file"
        )

    inherited = set(mapped.values())
    added: list[str] = []
    missing_added: list[str] = []
    for raw_path in add_files or []:
        rel = normalize_relpath(raw_path)
        if not rel:
            continue
        if read_tree_blob(repo, new_base_sha, rel) is None:
            missing_added.append(rel)
            continue
        if rel not in inherited and rel not in added:
            added.append(rel)

    if missing_added:
        raise ValueError(
            f"added spec test path not found as a file in new base {new_base_sha[:12]}: "
            + ", ".join(missing_added)
        )

    new_watched = sorted(inherited | set(added))
    written = write_lock_file(
        repo=repo,
        lock_path=lock_path,
        base=new_base_sha,
        watched_files=new_watched,
    )
    return {
        "ok": True,
        "action": "relock",
        "lock_file": written["lock_file"],
        "old_base": old_base_sha,
        "base": written["base"],
        "watched_files": written["watched_files"],
        "renamed": renamed,
        "added": sorted(added),
        "lock_sha256": written["lock_sha256"],
    }


def check_integrity(
    repo: Path,
    base: str,
    watched_files: list[str],
    head: str | None = None,
    base_blobs: dict[str, tuple[str, str]] | None = None,
) -> dict:
    base_sha = verify_rev(repo, base)
    head_sha = verify_rev(repo, head) if head else None
    watched = sorted({normalize_relpath(p) for p in watched_files if normalize_relpath(p)})
    watched_set = set(watched)

    if not watched:
        raise ValueError(
            f"no spec test files specified to watch ({SPEC_COMMIT_HINT})"
        )

    if base_blobs is None:
        base_blobs = {}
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


def check_lock_integrity(
    repo: Path,
    lock_path: Path,
    head: str | None = None,
) -> dict:
    lock = load_lock_file(repo, lock_path)
    result = check_integrity(
        repo=repo,
        base=lock["base"],
        watched_files=lock["watched_files"],
        head=head,
        base_blobs=lock["base_blobs"],
    )
    result["lock_file"] = lock["lock_file"]
    result["lock_sha256"] = lock["lock_sha256"]
    return result


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Lock spec test files in a lock file and verify byte-for-byte immutability."
        )
    )
    parser.add_argument("--repo", default=".", help="Path to git repository (default: current directory).")

    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--lock",
        default=None,
        help="Verify immutability using the base commit SHA and full file list recorded in this lock file.",
    )
    mode.add_argument(
        "--write-lock",
        default=None,
        help="Write a new lock file from --spec-commit and/or explicit --files/--files-from.",
    )
    mode.add_argument(
        "--relock",
        default=None,
        help=(
            "Update an existing lock file to --new-base, carrying forward all previously locked paths "
            "(tracking renames) and rejecting any dropped path."
        ),
    )

    parser.add_argument(
        "--base",
        default=None,
        help="Base git commit/ref for --write-lock (defaults to --spec-commit when omitted).",
    )
    parser.add_argument(
        "--head",
        default=None,
        help="Target git commit/ref to compare in --lock mode (default: working tree).",
    )
    parser.add_argument(
        "--files",
        nargs="+",
        default=[],
        help="Explicit list of file paths to lock in --write-lock mode (each must exist in --base).",
    )
    parser.add_argument(
        "--files-from",
        default=None,
        help="File containing paths to lock in --write-lock mode (one per line; '#' comments and blank lines ignored).",
    )
    parser.add_argument(
        "--spec-commit",
        default=None,
        help=(
            "Only valid with --write-lock: watch all non-doc files added/modified/renamed in this commit "
            "(keep only spec tests in this commit, or pass --files/--files-from explicitly)."
        ),
    )
    parser.add_argument(
        "--spec-parent",
        default=None,
        help="Optional parent ref for --spec-commit diff range (<spec-parent>..<spec-commit>) in --write-lock mode.",
    )
    parser.add_argument(
        "--new-base",
        default=None,
        help="New base git commit/ref for --relock mode after an approved dispute.",
    )
    parser.add_argument(
        "--add-files",
        nargs="+",
        default=[],
        help="Explicit new file paths to add to the watched list during --relock (must exist in --new-base).",
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON result to stdout.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    repo = Path(args.repo).resolve()

    if args.write_lock:
        if args.head or args.new_base or args.add_files:
            print(
                "error: --write-lock cannot be combined with --head, --new-base, or --add-files",
                file=sys.stderr,
            )
            return 2
        if args.spec_parent and not args.spec_commit:
            print("error: --spec-parent requires --spec-commit", file=sys.stderr)
            return 2
        base_ref = args.base or args.spec_commit
        if not base_ref:
            print(
                "error: --write-lock requires --spec-commit or --base",
                file=sys.stderr,
            )
            return 2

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
            result = write_lock_file(
                repo=repo,
                lock_path=Path(args.write_lock),
                base=base_ref,
                watched_files=watched,
            )
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(
                f"SPEC_TEST_LOCK_WRITTEN base={result['base'][:12]} "
                f"watched={len(result['watched_files'])} lock={result['lock_file']}"
            )
        return 0

    if args.relock:
        if (
            args.base
            or args.head
            or args.spec_commit
            or args.spec_parent
            or args.files
            or args.files_from
        ):
            print(
                "error: --relock only accepts --new-base and optional --add-files "
                "(do not pass --base/--head/--spec-commit/--files/--files-from)",
                file=sys.stderr,
            )
            return 2
        if not args.new_base:
            print("error: --relock requires --new-base", file=sys.stderr)
            return 2

        try:
            result = relock_file(
                repo=repo,
                lock_path=Path(args.relock),
                new_base=args.new_base,
                add_files=list(args.add_files),
            )
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(
                f"SPEC_TEST_RELOCKED old_base={result['old_base'][:12]} base={result['base'][:12]} "
                f"watched={len(result['watched_files'])} renamed={len(result['renamed'])} "
                f"added={len(result['added'])} lock={result['lock_file']}"
            )
        return 0

    # --lock verification mode
    if (
        args.base
        or args.spec_commit
        or args.spec_parent
        or args.files
        or args.files_from
        or args.new_base
        or args.add_files
    ):
        print(
            "error: --lock verifies using only the lock file's base and file list "
            "(do not pass --base/--spec-commit/--files/--files-from/--new-base/--add-files)",
            file=sys.stderr,
        )
        return 2

    try:
        result = check_lock_integrity(
            repo=repo,
            lock_path=Path(args.lock),
            head=args.head,
        )
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if not result["ok"]:
        result["hint"] = VIOLATION_HINT

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result["ok"]:
            print(
                f"SPEC_TEST_INTEGRITY_OK base={result['base'][:12]} head={result['head'][:12]} "
                f"watched={len(result['watched_files'])} lock={result['lock_file']}"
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
