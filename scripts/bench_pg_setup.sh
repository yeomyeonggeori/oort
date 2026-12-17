#!/usr/bin/env bash
# bash scripts/bench_pg_setup.sh — five rounds on a new PG18 + pgvector cluster.
# No caller database. Counts are psql invocations, not statements inside SQL files.
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ $# == 0 ]] || exit 2
# shellcheck source=scripts/lib/isolated_pg_runner.sh
source scripts/lib/isolated_pg_runner.sh

# The owned runner rejects DATABASE_URL, checks the container ID, name and nonce
# before removal and removes anonymous volumes even on an error or a signal.
OORT_PG_TAG=bench-pg-setup
OORT_PG_PROJECT=bench-pg-setup
OORT_PG_OWNERSHIP_LABEL=com.momo.bench-pg-setup.invocation
OORT_PG_PORT=0
OORT_PG_INVOCATION_ID_TOOL=python3
oort_pg_owned_init
trap 'exit 129' HUP
oort_pg_owned_start 2>/dev/null
unset DATABASE_URL
oort_pg_net_resolve_port "$PG_CONTAINER_ID" PGPORT 2>/dev/null
export PGPORT

# Wait for the final server (the image briefly starts a socket-only server).
# Match the cluster on both sides of the port mapping before any writes.
for attempt in {1..60}; do
  if "$DOCKER_BIN" exec "$PG_CONTAINER_ID" pg_isready -h 127.0.0.1 -U momo -d momo >/dev/null 2>&1; then
    break
  fi
  [[ $attempt -lt 60 ]] || exit 1
  sleep 1
done
identity='SELECT system_identifier FROM pg_control_system()'
cluster=$("$DOCKER_BIN" exec "$PG_CONTAINER_ID" psql -XqAt -U momo -d momo -c "$identity" 2>/dev/null)
[[ "$cluster" =~ ^[0-9]+$ ]] || exit 1

stop_bench() {
  trap '' HUP INT TERM
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" || true
  exit "$1"
}

python3 -I - "$cluster" <<'PY' &
import hashlib
import os
from pathlib import Path
import secrets
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import time

ROUNDS = 5
roles = Path("infra/rust/sql/bootstrap_roles.sql")
migrations = sorted(Path("server/Migrations").glob("*.sql"))
versions = [path.name for path in migrations]
owned = []
samples = {}
interrupted = 0
phase = "preflight"


def stop(signum, frame):
    # Finish the in-flight operation, including recording a successful CREATE.
    global interrupted
    interrupted = signum


for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(sig, stop)


def run(db, *args):
    result = subprocess.run(args, env=dict(env, PGDATABASE=db), stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            start_new_session=True, check=True)
    return result.stdout.decode()


def query(db, sql):
    return run(db, "psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-c", sql).strip()


def fingerprint(server):
    digest = hashlib.sha256((server + "\0seed=none\0verify=1").encode())
    for path in [Path("scripts/migrate.sh"), roles, *sorted(Path("server/Migrations").glob("*.sql"))]:
        digest.update(path.name.encode() + b"\0" + path.read_bytes() + b"\0")
    return digest.hexdigest()


def measure(label, action):
    global phase
    phase = label
    if interrupted:
        raise InterruptedError
    counts.write_bytes(b"")
    start = time.monotonic_ns()
    result = action()
    ms = (time.monotonic_ns() - start) / 1e6
    calls = counts.read_bytes()
    samples.setdefault(label, []).append((ms, len(calls), calls.count(b"p")))
    return result


def create(name, source="template0"):
    query("postgres", f'CREATE DATABASE "{name}" TEMPLATE "{source}"')
    owned.append(name)


def drop(name):
    if name not in owned:
        raise RuntimeError
    query("postgres", f'DROP DATABASE "{name}"')
    owned.remove(name)


def history(db):
    rows = query(db, 'SELECT version FROM schema_migrations ORDER BY version COLLATE "C"')
    if rows.splitlines() != versions:
        raise RuntimeError


def prepare(db, label, fresh):
    log = measure(label, lambda: run(db, "sh", "scripts/migrate.sh"))
    # Never report a skipped runner or count a repair as a recheck.
    n = len(versions)
    applied = n if fresh else 0
    if (f"(apply) 완료 — 적용 {applied}, 스킵 {n - applied}." not in log or
            f"IDEMPOTENCY_OK second-pass applied=0 skipped={n}" not in log):
        raise RuntimeError
    measure(label + "_roles", lambda: run(db, "psql", "-Xqw", "-v", "ON_ERROR_STOP=1",
                                         "-f", str(roles)))


def benchmark():
    global phase
    if query("postgres", "SELECT system_identifier FROM pg_control_system()") != sys.argv[1]:
        raise RuntimeError
    server = query("postgres", "SELECT current_setting('server_version_num'), default_version "
                               "FROM pg_available_extensions WHERE name='vector'")
    version, vector = server.split("|")
    if not 180006 <= int(version) < 190000 or not vector or not versions:
        raise RuntimeError
    digest = fingerprint(server)
    prefix = "bench_" + secrets.token_hex(10)
    seed = prefix + "_seed"
    measure("seed_create", lambda: create(seed))
    prepare(seed, "seed_prepare", True)
    measure("seed_history", lambda: history(seed))
    measure("seed_seal", lambda: query("postgres", f'ALTER DATABASE "{seed}" ALLOW_CONNECTIONS false'))

    for i in range(ROUNDS):
        fresh, copy = f"{prefix}_fresh_{i}", f"{prefix}_copy_{i}"
        # One client startup + connect + round trip, not subtracted from other phases.
        if measure("connect", lambda: query("postgres", "SELECT 1")) != "1":
            raise RuntimeError
        measure("fresh_create", lambda: create(fresh))
        prepare(fresh, "fresh_prepare", True)
        measure("fresh_history", lambda: history(fresh))
        measure("clone", lambda: create(copy, seed))
        measure("clone_history", lambda: history(copy))
        prepare(copy, "recheck", False)
        measure("copy_cleanup", lambda: drop(copy))
        measure("fresh_cleanup", lambda: drop(fresh))

    measure("seed_cleanup", lambda: drop(seed))
    phase = "verify"
    if digest != fingerprint(server) or interrupted:
        raise RuntimeError
    print(f"rounds={ROUNDS} migrations={len(versions)} inputs_sha256={digest}")
    print("phase n median_ms min_ms max_ms psql_calls_per_run history_probes_per_run ms_per_run")
    for label, rows in samples.items():
        elapsed, calls, probes = zip(*rows)
        print(label, len(rows), *(f"{v:.3f}" for v in
              (statistics.median(elapsed), min(elapsed), max(elapsed))),
              ",".join(map(str, calls)), ",".join(map(str, probes)),
              ",".join(f"{v:.3f}" for v in elapsed))


try:
    with tempfile.TemporaryDirectory() as tmp:
        # A private PATH shim observes actual calls from the unmodified runner.
        # Each byte denotes one invocation. Never save argv, SQL or child logs.
        counts = Path(tmp) / "calls"
        wrapper = Path(tmp) / "psql"
        wrapper.write_text("""#!/bin/sh
set -eu
case "$*" in
  *"SELECT 1 FROM schema_migrations WHERE version ="*) printf p ;;
  *) printf . ;;
esac >> "$BENCH_COUNTS"
exec "$BENCH_PSQL" "$@"
""")
        wrapper.chmod(0o700)
        # Whitelist libpq inputs so PGSERVICE, PGHOSTADDR etc. cannot redirect.
        env = {key: os.environ[key] for key in ("PGHOST", "PGPORT", "PGUSER", "PGPASSWORD")}
        env.update(PATH=tmp + os.pathsep + os.environ["PATH"], TMPDIR=tmp, LC_ALL="C",
                   BENCH_PSQL=shutil.which("psql"), BENCH_COUNTS=str(counts),
                   MOMO_AGENT_SEED_MODE="none", MIGRATE_IDEMPOTENCY_CHECK="1")
        try:
            benchmark()
        finally:
            for db in reversed(owned.copy()):
                try:
                    drop(db)
                except subprocess.CalledProcessError:
                    print("cleanup failed", file=sys.stderr)
except Exception:
    print(f"benchmark failed phase={phase}", file=sys.stderr)
    sys.exit(128 + interrupted if interrupted else 1)
PY
pid=$!
trap 'stop_bench 129' HUP
trap 'stop_bench 130' INT
trap 'stop_bench 143' TERM
wait "$pid"
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
oort_pg_owned_teardown
