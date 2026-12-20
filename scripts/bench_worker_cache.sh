#!/usr/bin/env bash
# Local, offline Rust fixture. Use a local sccache with SCCACHE_SERVER_UDS support.
# No arguments: measure with sccache if available.
# --require-cache: incomplete measurements are errors. Zero hits are valid data.
# --worker COMMAND ...: fresh paths for one worker command, e.g.
#   bash scripts/bench_worker_cache.sh --worker bash scripts/verify_merge_tree.sh --rust-check
# The command owns both paths until it exits. Only the fixture enables sccache.
set -euo pipefail
umask 077
exec python3 -I - "$@" <<'PY'
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


def worker(root, env):
    run = Path(tempfile.mkdtemp(dir=root))
    # Cargo's intermediate files must follow the selected target, including
    # when verify_merge_tree.sh overrides CARGO_TARGET_DIR for cargo check.
    env = env.copy()
    for name in ("CARGO_BUILD_BUILD_DIR", "CARGO_BUILD_TARGET_DIR", "CARGO_BUILD_RUSTC_WRAPPER",
                 "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER"):
        env.pop(name, None)
    return dict(env, CARGO_TARGET_DIR=str(run / "target"),
                MERGE_TREE_CARGO_TARGET=str(run / "merge-check"),
                CARGO_INCREMENTAL="0", CARGO_PROFILE_DEV_DEBUG="0", CARGO_PROFILE_TEST_DEBUG="0",
                RUSTC_WRAPPER="", RUSTC_WORKSPACE_WRAPPER="")


class CacheError(Exception):
    pass


def server(env, option):
    try:
        result = subprocess.run([env["RUSTC_WRAPPER"], option], env=env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    except OSError as error:
        raise CacheError(str(error)) from error
    if result.returncode:
        raise CacheError(f"{option}: {result.stdout.strip()}")
    return result.stdout


def counters(env):
    output = server(env, "--show-stats")
    # Only the totals. Per-language rows would count the same requests twice.
    values = []
    for label in ("Cache hits", "Cache misses", "Non-cacheable calls"):
        match = re.search(rf"^{label}[ \t]+([0-9]+)[ \t]*$", output, re.M)
        if not match:
            raise CacheError(f"missing counter: {label}")
        values.append(int(match[1]))
    return values


def size(path):
    return int(subprocess.check_output(["du", "-sk", path], text=True).split()[0])


def measure(root, base, phase, wrapper=None):
    env = worker(root, base)
    target = Path(env["CARGO_TARGET_DIR"])
    if wrapper:
        env["RUSTC_WRAPPER"] = wrapper
        before = counters(env)
    print(f"attempt={phase} target={target} merge={env['MERGE_TREE_CARGO_TARGET']}", flush=True)
    started = time.monotonic()
    result = subprocess.run(["cargo", "build", "--offline", "-j", "3", "--locked", "--quiet"],
                            env=env, stderr=subprocess.PIPE, text=True)
    elapsed = time.monotonic() - started
    if result.returncode:
        sys.stderr.write(result.stderr)
        if wrapper and "sccache: error:" in result.stderr:
            raise CacheError(f"{phase} wrapper failed")
        raise SystemExit(result.returncode)
    # Keep verification outside the timer and the cache-error path.
    if subprocess.check_output([target / "debug/cache-probe"], text=True) != "probe-ok\n":
        raise SystemExit("wrong binary marker")
    hits, misses, uncacheable = ("n/a",) * 3
    if wrapper:
        hits, misses, uncacheable = [a - b for a, b in zip(counters(env), before)]
        if phase == "cold" and (any(before) or hits):
            raise CacheError("cold cache was not empty")
        if min(hits, misses, uncacheable) < 0 or hits + misses == 0:
            raise CacheError("no reliable cacheable request counts")
    print(f"phase={phase} seconds={elapsed:.4f} hits={hits} misses={misses} "
          f"uncacheable={uncacheable} target_KiB={size(target)} "
          f"cache_KiB={size(root / 'cache')} marker=probe-ok", flush=True)


def benchmark(root, required):
    # One immutable source, lockfile, compiler and profile across all attempts.
    # The library can be cached. The executable includes real link time.
    os.chdir(root)
    Path("src").mkdir()
    Path("Cargo.toml").write_text('[package]\nname="cache-probe"\nversion="0.1.0"\nedition="2021"\n')
    Path("Cargo.lock").write_text('version = 3\n[[package]]\nname = "cache-probe"\nversion = "0.1.0"\n')
    Path("src/lib.rs").write_text('pub fn marker() -> &\'static str { "probe-ok" }\n')
    Path("src/main.rs").write_text('fn main() { println!("{}", cache_probe::marker()); }\n')
    Path("cache").mkdir()
    Path("config.toml").touch()
    # No caller cache settings, cloud credentials, user config or default daemon.
    env = dict(PATH=os.environ["PATH"], HOME=str(root), TMPDIR=str(root),
               RUSTUP_HOME=os.environ.get("RUSTUP_HOME", str(Path.home() / ".rustup")),
               CARGO_HOME=str(root / "cargo"), SCCACHE_DIR=str(root / "cache"),
               SCCACHE_CONF=str(root / "config.toml"), SCCACHE_SERVER_UDS=str(root / "sock"))
    subprocess.run(["rustc", "-vV"], env=env, check=True)
    measure(root, env, "off")
    wrapper = shutil.which("sccache")
    if not wrapper:
        print("SKIP cold/reuse: sccache unavailable")
        return int(required)
    control = dict(env, RUSTC_WRAPPER=wrapper)
    try:
        server(control, "--start-server")
        try:
            measure(root, env, "cold", wrapper)
            measure(root, env, "reuse", wrapper)
        finally:
            # A shutdown error must never turn a compiler/test failure into a retry.
            failed = sys.exc_info()[0] is not None
            try:
                server(control, "--stop-server")
            except CacheError as error:
                if not failed:
                    raise
                print(f"cache shutdown failed: {error}", file=sys.stderr)
    except CacheError as error:
        print(f"cache-error: {error}", file=sys.stderr)
        measure(root, env, "rebuild")
        return 1
    return 0


args = sys.argv[1:]
with tempfile.TemporaryDirectory(prefix="wc-") as directory:
    root = Path(directory).resolve()
    if args[:1] == ["--worker"] and len(args) > 1:
        sys.exit(subprocess.call(args[1:], env=worker(root, os.environ)))
    if args not in ([], ["--require-cache"]):
        sys.exit("usage: bench_worker_cache.sh [--require-cache | --worker COMMAND ...]")
    sys.exit(benchmark(root, bool(args)))
PY
