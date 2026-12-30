#!/usr/bin/env python3
"""CI only. Pair one clean Cargo target with its checkout, before compilation."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def git(*args):
    return subprocess.check_output(["git", *args])


def inputs():
    # Include files outside the workspace too (include_str!, include_bytes!).
    # Never follow links from the checkout or use a cached path for writes.
    files = {}
    for raw in git("ls-files", "-z").split(b"\0")[:-1]:
        path = Path(os.fsdecode(raw))
        if path.is_symlink() and path.parts[:2] == (".claude", "skills"):
            continue  # agent skill aliases, never compiler inputs
        if not path.is_file() or path.resolve() != Path.cwd() / path:
            sys.exit(f"not a regular checkout file: {path}")
        files[str(path)] = [hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns]
    # rerun-if-changed can point at a directory (momo-server tests/unit_suite).
    # Cargo compares its mtime as well as the newest child.
    dirs = {parent for name in files if name.startswith("server-rust/")
            for parent in Path(name).parents if len(parent.parts) >= 2}
    return files, {str(d): d.stat().st_mtime_ns for d in dirs}


def key():
    # No fallback across toolchain, lockfile, profile, or cache protocol changes.
    config = hashlib.sha256(subprocess.check_output(["rustc", "-vV"]))
    for path in (Path(__file__), Path("server-rust/Cargo.lock")):
        config.update(path.read_bytes())
    for name in ("CARGO_PROFILE_DEV_DEBUG", "CARGO_PROFILE_TEST_DEBUG",
                 "CARGO_PROFILE_TEST_STRIP", "CARGO_INCREMENTAL", "RUSTFLAGS"):
        config.update(f"{name}={os.getenv(name)}\n".encode())
    prefix = f"oort-pr-target-{config.hexdigest()}-"
    tree = hashlib.sha256(git("ls-files", "-s", "-z", "--", "server-rust")).hexdigest()
    print(f"prefix={prefix}\nkey={prefix}{tree}")


def record(target):
    # A fresh build is essential. Never stamp an existing binary with new hashes.
    if target.exists() and any(target.iterdir()):
        sys.exit("warm target must be empty")
    target.mkdir(parents=True, exist_ok=True)
    files, dirs = inputs()
    # Actions tar can truncate target timestamps to seconds.
    if max([row[1] for row in files.values()] + list(dirs.values())) >= time.time_ns():
        sys.exit("checkout clock is ahead")
    time.sleep(1)
    (target / "checkout.json").write_text(json.dumps([files, dirs]))


def restore(target):
    if not target.exists() or not any(target.iterdir()):
        print("Cold Cargo target")
        return
    old, old_dirs = json.loads((target / "checkout.json").read_text())
    current, dirs = inputs()
    lock = "server-rust/Cargo.lock"
    if current[lock][0] != old[lock][0]:
        sys.exit("incompatible Cargo.lock in target cache")
    newest = max(p.stat().st_mtime_ns for p in target.rglob("*") if p.is_file())
    now = time.time_ns()
    if now <= newest:
        sys.exit("cached target clock is ahead")
    # A deletion or rename may leave no newer children in a scanned directory.
    affected_dirs = {parent for name in current.keys() ^ old.keys()
                     for parent in Path(name).parents}
    changed = 0
    for name, (digest, _) in current.items():
        path = Path(name)
        if name in old and old[name][0] == digest:
            stamp = old[name][1]
        else:
            stamp = now
            changed += 1
            affected_dirs.update(path.parents)
        os.utime(path, ns=(stamp, stamp), follow_symlinks=False)
        if path.stat().st_mtime_ns != stamp:
            sys.exit(f"cannot set mtime: {path}")
    for name in dirs:
        stamp = now if Path(name) in affected_dirs else old_dirs.get(name, now)
        os.utime(name, ns=(stamp, stamp), follow_symlinks=False)
    print(f"Cargo inputs: reused={len(current)-changed} fresh={changed} removed={len(old.keys()-current.keys())}")


if __name__ == "__main__":
    action, = sys.argv[1:]
    if action == "key":
        key()
    else:
        {"record": record, "restore": restore}[action](
            Path(os.getenv("CARGO_TARGET_DIR", "server-rust/target")))
