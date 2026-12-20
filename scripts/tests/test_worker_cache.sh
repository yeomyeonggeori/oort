#!/usr/bin/env bash
# No network, registry crates, or installed cache needed. --real requires sccache.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1:-}" in
  --lint)
    bash -n "$0"
    bash -n scripts/bench_worker_cache.sh
    exec shellcheck scripts/bench_worker_cache.sh "$0" ;;
  --real) exec bash scripts/bench_worker_cache.sh --require-cache ;;
  "") ;;
  *) exit 2 ;;
esac

python3 -I - <<'PY'
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import re
import subprocess
import tempfile

runner = ["bash", str(Path("scripts/bench_worker_cache.sh").resolve())]

# Both identical package names must still point at their own source after the
# other worker has finished. Exercise the same target switch as --rust-check.
build = r'''
set -eu
printf '%s\n' "$CARGO_TARGET_DIR" "$MERGE_TREE_CARGO_TARGET" > paths
barrier() {
  touch "$1"
  for ((i=0; i<300; i++)); do
    if [[ -e "../$other/$1" ]]; then return; fi
    sleep 0.1
  done
  exit 1
}
barrier ready
cargo build --offline -j 3 --quiet
CARGO_TARGET_DIR="$MERGE_TREE_CARGO_TARGET" cargo check --offline -j 3 --quiet
[[ -d "$MERGE_TREE_CARGO_TARGET/debug/deps" ]]
"$CARGO_TARGET_DIR/debug/marker"
barrier built
"$CARGO_TARGET_DIR/debug/marker"
'''


def concurrent(marker, other):
    src = root / marker
    (src / "src").mkdir(parents=True)
    (src / "Cargo.toml").write_text('[package]\nname="marker"\nversion="0.1.0"\nedition="2021"\n')
    (src / "src/main.rs").write_text(f'fn main() {{ println!("{marker}"); }}\n')
    output = subprocess.check_output(runner + ["--worker", "bash", "-c", build],
                                     cwd=src, env=dict(env, other=other), text=True)
    assert output.splitlines() == [marker, marker], output
    paths = list(map(Path, (src / "paths").read_text().splitlines()))
    assert [p.name for p in paths] == ["target", "merge-check"], paths
    assert all(p.is_absolute() and root in p.parents and not p.exists() for p in paths)
    print(f"marker={marker} rerun={marker} target={paths[0]} merge={paths[1]}")
    return paths


# A pass-through wrapper, never a performance sample. It simulates cumulative
# stats and faults while real Cargo still compiles and links the fixture.
stub = r"""#!/bin/bash
set -eu
mode=$(cat "$(dirname "$0")/mode")
[[ -z ${SCCACHE_BUCKET:-}${SCCACHE_REDIS:-}${SCCACHE_SERVER_PORT:-} ]]
[[ "$SCCACHE_DIR" == "$HOME/cache" && "$SCCACHE_SERVER_UDS" == "$HOME/sock" ]]
[[ -f "$SCCACHE_CONF" && ! -s "$SCCACHE_CONF" ]]
case "$1" in
  --start-server) echo 0 > "$HOME/requests" ;;
  --stop-server)
    touch "$(dirname "$0")/stopped"
    [[ "$mode" != compiler ]] ;;
  --show-stats)
    n=$(cat "$HOME/requests")
    echo "Cache hits                     $((n / 2))"
    echo "Cache hits (Rust)              99"
    echo "Cache misses                   $(((n + 1) / 2))"
    echo "Non-cacheable calls            $((n * 3))" ;;
  *)
    if [[ "$*" == *"src/lib.rs"* ]]; then
      case "$mode" in
        fault) echo 'sccache: error: wrapper fault' >&2; exit 1 ;;
        compiler) echo 'compiler refused input' >&2; exit 1 ;;
      esac
      echo $(( $(cat "$HOME/requests") + 1 )) > "$HOME/requests"
      echo fixture > "$SCCACHE_DIR/item"
    fi
    exec "$@" ;;
esac
"""


def simulate(mode):
    (root / "mode").write_text(mode)
    stopped = root / "stopped"
    stopped.unlink(missing_ok=True)
    result = subprocess.run(runner + ["--require-cache"], env=env, capture_output=True, text=True)
    log = result.stdout + result.stderr
    assert stopped.exists(), log
    attempts = re.findall(r"^attempt=(\w+) target=(.+) merge=(.+)$", log, re.M)
    paths = [Path(p) for _, target, merge in attempts for p in (target, merge)]
    assert len(set(paths)) == len(paths) and all(not p.exists() for p in paths), log
    assert not (root / "shared").exists(), log
    assert "phase=off " in log and "hits=n/a misses=n/a uncacheable=n/a" in log, log
    if mode == "stats":
        assert result.returncode == 0, log
        for phase, hits, misses in (("cold", 0, 1), ("reuse", 1, 0)):
            assert re.search(rf"phase={phase} seconds=[0-9.]+ hits={hits} misses={misses} "
                             r"uncacheable=3 target_KiB=[1-9]\d* cache_KiB=[1-9]\d* marker=probe-ok", log), log
    elif mode == "fault":
        assert result.returncode != 0 and "cache-error:" in log, log
        assert [a[0] for a in attempts] == ["off", "cold", "rebuild"], log
        assert re.search(r"phase=rebuild .*hits=n/a .*marker=probe-ok", log), log
        print(next(line for line in log.splitlines() if line.startswith("phase=rebuild ")))
    else:
        assert result.returncode != 0 and "compiler refused input" in log, log
        assert "cache shutdown failed:" in log and "cache-error:" not in log and "rebuild" not in log, log
    print(f"ok: simulated {mode}")


with tempfile.TemporaryDirectory(prefix="workers-") as directory:
    root = Path(directory).resolve()
    shared = str(root / "shared")
    env = dict(os.environ, TMPDIR=str(root), CARGO_HOME=str(root / "cargo"),
               CARGO_TARGET_DIR=shared, MERGE_TREE_CARGO_TARGET=shared, CARGO_BUILD_BUILD_DIR=shared,
               RUSTC_WRAPPER=shared, SCCACHE_BUCKET="disabled", SCCACHE_REDIS="disabled",
               SCCACHE_SERVER_PORT="1", SCCACHE_DIR=shared, SCCACHE_CONF=shared)
    with ThreadPoolExecutor(max_workers=2) as pool:
        pairs = list(pool.map(concurrent, ["A", "B"], ["B", "A"]))
    assert len(set(pairs[0] + pairs[1])) == 4, pairs
    assert not Path(shared).exists()
    tool = root / "sccache"
    tool.write_text(stub)
    tool.chmod(0o700)
    env["PATH"] = f"{root}:{env['PATH']}"
    for mode in ("stats", "fault", "compiler"):
        simulate(mode)
PY
