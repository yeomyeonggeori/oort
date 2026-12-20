#!/usr/bin/env bash
# Default: no daemon or server. --pg: run the benchmark in its own new cluster.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $# == 1 && $1 == --lint ]]; then
  bash -n "$0"
  bash -n scripts/bench_pg_setup.sh
  exec shellcheck -x scripts/bench_pg_setup.sh scripts/tests/test_bench_pg_setup.sh
fi
if [[ $# == 1 && $1 == --pg ]]; then
  unset DATABASE_URL
  exec bash scripts/bench_pg_setup.sh
fi
[[ $# == 0 ]] || exit 2
bash -n scripts/bench_pg_setup.sh
python3 -I - <<'PY'
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time

# Copy the real runner and two tiny inputs. The fake client persists the actual
# history per database, so a fresh install on the clone changes the call counts.
docker = r"""#!/bin/bash
set -eu
cd "$(dirname "$0")"
id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
case "$1" in
  run)
    [[ "$*" == *"127.0.0.1:0:5432"* ]]
    echo "$4" > name
    echo "$id" > present
    echo "$id" ;;
  exec)
    if [[ "$3" == psql ]]; then echo 1234; fi ;;
  port) echo '127.0.0.1:47111' ;;
  inspect)
    [[ -f present ]] || exit 1
    name=$(cat name)
    nonce=${name#bench-pg-setup-}
    if [[ "$3" == '{{.Id}}' ]]; then echo "$id"
    else echo "$id|/$name|${nonce%-pg}"; fi ;;
  ps) if [[ -f present ]]; then echo "$id"; fi ;;
  rm)
    [[ "$*" == "rm -f -v $id" ]]
    mv present removed ;;
  *) exit 2 ;;
esac
"""

psql = r"""#!/bin/bash
set -eu
base=$(dirname "$0")
mode=$(cat "$base/mode")
cd "$base"
[[ $PGPORT == 47111 && $PGHOST == 127.0.0.1 && -z ${DATABASE_URL:-}${PGHOSTADDR:-}${PGSERVICE:-} ]]
[[ "$*" != *'postgres://'* && "$*" != *'password='* ]]
echo 'postgres://canary:private@hidden.invalid' >&2
case "$*" in
  *pg_control_system*)
    if [[ $mode == wrong-cluster ]]; then echo 5678; else echo 1234; fi ;;
  *pg_available_extensions*) echo '180006|0.8.7' ;;
  *'-c SELECT 1') echo 1 ;;
  *'CREATE DATABASE'*)
    [[ $PGDATABASE == postgres ]]
    name=$(cut -d'"' -f2 <<< "$*")
    src=$(cut -d'"' -f4 <<< "$*")
    [[ $name == bench_* && ! -e $name ]]
    if [[ $name == *_copy_* ]]; then
      [[ $src == *_seed && -f sealed ]]
      if [[ $mode == collision ]]; then touch "$name"; exit 1; fi
      cp "$src" "$name"
      if [[ $mode == interrupt ]]; then kill -TERM "$PPID"; fi
      if [[ $mode == parent-int ]]; then touch ready; sleep 0.2; fi
    else
      [[ $src == template0 ]]
      touch "$name"
    fi
    echo "$name" >> created ;;
  *'ALTER DATABASE'*'ALLOW_CONNECTIONS false'*) touch sealed ;;
  *'DROP DATABASE'*)
    [[ $PGDATABASE == postgres && "$*" != *FORCE* ]]
    name=$(cut -d'"' -f2 <<< "$*")
    echo "$name" >> dropped
    if [[ $mode == stuck && $name == *_copy_* ]]; then exit 1; fi
    mv "$name" "gone_$name" ;;
  *'SELECT version FROM schema_migrations'*)
    cat "$PGDATABASE"
    if [[ $mode == bad-history && $PGDATABASE == *_copy_* ]]; then echo extra; fi ;;
  *'SELECT 1 FROM schema_migrations'*)
    version=$(cut -d"'" -f2 <<< "$*")
    if grep -Fxq "$version" "$PGDATABASE"; then echo 1; fi ;;
  *'INSERT INTO schema_migrations'*)
    [[ "$*" == *MOMO_AGENT_SEED_ENABLED=0* && "$*" == *--single-transaction* ]]
    cut -d"'" -f2 <<< "$*" >> "$PGDATABASE" ;;
  *bootstrap_roles.sql*)
    if [[ $mode == role-error && $PGDATABASE == *_copy_* ]]; then exit 1; fi
    echo 'postgres://canary:private@hidden.invalid'
    echo "$PGDATABASE" >> roles ;;
  *) grep -q 'CREATE TABLE IF NOT EXISTS schema_migrations' ;;
esac
"""


def lines(path):
    return path.read_text().splitlines() if path.exists() else []


def check(mode):
    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        for file in ("scripts/bench_pg_setup.sh", "scripts/lib/isolated_pg_runner.sh",
                     "scripts/migrate.sh", "scripts/check_migration_numbers.sh"):
            (root / file).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(file, root / file)
        for file in ("server/Migrations/001_a.sql", "server/Migrations/002_b.sql",
                     "infra/rust/sql/bootstrap_roles.sql"):
            (root / file).parent.mkdir(parents=True, exist_ok=True)
            (root / file).touch()
        for name, body in (("docker", docker), ("psql", psql), ("cargo", "#!/bin/sh\nexit 1\n")):
            (root / name).write_text(body)
            (root / name).chmod(0o700)
        (root / "mode").write_text(mode)
        env = dict(PATH=work + os.pathsep + os.environ["PATH"], TMPDIR=work,
                   PGHOSTADDR="hidden.invalid", PGSERVICE="canary", PGPASSWORD="private")
        if mode == "external":
            env["DATABASE_URL"] = "postgres://canary:private@hidden.invalid"
        with subprocess.Popen(["bash", "scripts/bench_pg_setup.sh"], cwd=root, env=env,
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as result:
            if mode == "parent-int":
                deadline = time.monotonic() + 30
                while not (root / "ready").exists() and result.poll() is None:
                    if time.monotonic() > deadline:
                        result.terminate()
                        raise AssertionError(mode)
                    time.sleep(0.01)
                result.send_signal(signal.SIGINT)
            stdout, stderr = result.communicate(timeout=60)
        output = stdout + stderr
        assert not any(item in output for item in
                       ("canary", "private", "hidden.invalid", "postgres://", "47111", "bench_")), mode
        created, dropped = lines(root / "created"), lines(root / "dropped")
        assert not (root / "present").exists(), mode
        assert (root / "removed").exists() == (mode != "external"), mode
        assert not list(root.glob("momo-bench-pg-setup-env.*")), mode
        if mode == "normal":
            assert result.returncode == 0, mode
            assert len(created) == len(set(created)) == 11 and sorted(created) == sorted(dropped)
            assert sorted(lines(root / "roles")) == sorted(created)
            table = {row.split()[0]: row.split()[1:] for row in stdout.splitlines()[2:]}
            for label in ("connect", "fresh_create", "fresh_prepare", "fresh_prepare_roles", "fresh_history",
                          "clone", "clone_history", "recheck", "recheck_roles", "copy_cleanup",
                          "fresh_cleanup", "seed_create", "seed_prepare", "seed_prepare_roles",
                          "seed_history", "seed_seal", "seed_cleanup"):
                n, median, low, high, calls, probes, times = table[label]
                size = 1 if label.startswith("seed_") else 5
                values = sorted(map(float, times.split(",")))
                assert int(n) == size == len(values) and values[0] >= 0
                assert [float(low), float(median), float(high)] == [values[0], values[size // 2], values[-1]]
                expected = 7 if label.endswith("_prepare") else 5 if label == "recheck" else 1
                assert calls.split(",") == [str(expected)] * size, label
                assert probes.split(",") == (["4"] if expected > 1 else ["0"]) * size, label
        else:
            assert result.returncode != 0 and "median_ms" not in output, mode
            if mode in ("external", "wrong-cluster"):
                assert not created and not dropped, mode
            elif mode == "stuck":
                assert len(created) == 3 and set(dropped) == set(created) and "cleanup failed" in output
            else:
                assert len(created) == (2 if mode == "collision" else 3), mode
                assert dropped == created[::-1], mode
                if mode == "collision":
                    assert len(list(root.glob("bench_*_copy_*"))) == 1
                if mode == "interrupt":
                    assert result.returncode == 143, mode
                if mode == "parent-int":
                    assert result.returncode == 130, mode
        print("ok", mode)


for mode in ("normal", "external", "wrong-cluster", "collision", "bad-history",
             "role-error", "interrupt", "parent-int", "stuck"):
    check(mode)
PY
