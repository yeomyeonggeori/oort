#!/usr/bin/env python3
"""Default: offline runner checks. --pg: compare both paths on a disposable PG18 cluster."""
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import statistics
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
PACK = "infra/security-pack"
RUNNER = f"{PACK}/nightly-target-db.sh"
TARGET = "login_by_workspace_name_pg"
CASES = ["every_path_compares_one_password", "a_name_no_workspace_has_signs_nobody_in"]


def environment(tmp):
    env = {k: v for k, v in os.environ.items() if not k.startswith(
        ("NIGHTLY_", "SECURITY_PACK_", "PG", "MOMO_AGENT_SEED_", "MIGRATE_"))}
    env.update(OUT=str(tmp), SECURITY_PACK_OUT=str(tmp), NIGHTLY_DB_TEMPLATE="nt_template")
    return env


def invoke(env, exe, *args, bind=True, cwd=ROOT):
    script = f'source {PACK}/login-template.sh; login_bind_template; ' if bind else ""
    return subprocess.run(["bash", "-ec", script + 'exec "$@"', "runner", RUNNER, exe, *args],
                          env=env, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          text=True)


def offline(tmp):
    for path in [RUNNER, f"{PACK}/login-template.sh", "scripts/security_pack.sh"]:
        (tmp / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / path, tmp / path)
    for path in ["scripts/migrate.sh", "infra/rust/sql/bootstrap_roles.sql",
                 "server/Migrations/001_first.sql", "server/Migrations/002_last.sql"]:
        (tmp / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp / path).write_text("")
    exe = tmp / (TARGET + "-abc")
    exe.write_text("""#!/bin/bash
if [[ $1 == --list ]]; then echo 'case: test'; exit; fi
[[ $DATABASE_URL == */"$PGDATABASE" ]] || exit 3
if [[ -n $NIGHTLY_LOGIN_TARGET ]]; then
  [[ $NIGHTLY_LOGIN_TARGET == "$PGDATABASE" && $NIGHTLY_LOGIN_TEMPLATE_ID == 11_33_44 ]] || exit 4
  echo clone
else
  [[ -z $NIGHTLY_DB_TEMPLATE ]] || exit 5
  echo fresh
fi
if [[ $MODE == replaced ]]; then touch replaced; fi
[[ $MODE != failure ]] || exit 7
""")
    psql = tmp / "psql"
    psql.write_text(r"""#!/bin/bash
case "$*" in
  *CREATE\ DATABASE*) echo "create ${!#}" >> calls; [[ $MODE != collision ]] ;;
  *DROP\ DATABASE*) echo "drop ${!#}" >> calls ;;
  *d.xmin*) [[ "$*" == *'NOT datallowconn'* ]] || exit 1
    if [[ $MODE != unsealed ]]; then echo 11_33_44; fi ;;
  *pg_control_system*) if [[ -e replaced ]]; then echo 11_23; else echo 11_22; fi ;;
  *"parent=nt_"*) grep -q shobj_description || exit 1; echo reaped >> calls ;;
  *schema_migrations*) echo 001_first.sql
    if [[ $MODE != missing ]]; then echo 002_last.sql; fi
    if [[ $MODE == extra ]]; then echo 003_extra.sql; fi ;;
  *pg_available_extensions*) echo '180006|0.8.7' ;;
  *bootstrap_roles.sql*) exit 0 ;;
  *) exit 8 ;;
esac
""")
    for path in [exe, psql]:
        path.chmod(0o700)
    env = dict(environment(tmp), PSQL_BIN=str(psql), DATABASE_URL="postgres://localhost/source")
    subprocess.run(["bash", "scripts/security_pack.sh", "setup"], env=env, cwd=tmp, check=True)
    assert (tmp / "login-11_22.sha256").is_file()
    for mode, status in [("fresh", 0), ("clone", 0), ("failure", 7), ("unsealed", 99),
                         ("missing", 99), ("extra", 99), ("foreign", 99), ("collision", 99),
                         ("replaced", 99), ("remote", 99), ("changed", 99)]:
        calls = tmp / "calls"
        calls.write_text("")
        if mode == "changed":
            (tmp / "server/Migrations/001_first.sql").write_text("-- edited")
        case = dict(env, MODE=mode)
        if mode == "foreign":
            case["NIGHTLY_DB_TEMPLATE"] = "momo"
        if mode == "remote":
            case["DATABASE_URL"] = "postgres://outside.invalid/source"
        result = invoke(case, exe, "--ignored", bind=mode != "fresh", cwd=tmp)
        assert result.returncode == status, (mode, result.stdout)
        log = calls.read_text()
        if mode == "replaced":
            assert "create " in log and "drop " not in log
            (tmp / "replaced").unlink()
            continue
        assert ("reaped" in log) == (mode == "failure")
        if mode in ("foreign", "changed", "unsealed", "remote"):
            assert not log, mode
        elif mode == "collision":
            assert log.count("create ") == 3 and "drop " not in log
        else:
            names = re.findall(r'DATABASE (?:IF EXISTS )?"(nt_[0-9_]+)"', log)
            assert len(names) == 2 and names[0] == names[1] and "drop " in log, mode
        if status == 99:
            assert "clone" not in result.stdout and "fresh" not in result.stdout
        else:
            assert result.stdout.strip() == ("fresh" if mode == "fresh" else "clone")
    print("login template: 11 offline runner checks passed")


def compare(tmp):
    # Require the planner's dedicated, local PG. Only use postgres for DDL.
    url = urlsplit(os.environ["DATABASE_URL"])
    if (url.scheme not in ("postgres", "postgresql") or url.hostname not in ("127.0.0.1", "localhost")
            or url.query not in ("", "sslmode=disable") or not url.username):
        sys.exit("requires an isolated local PG18 superuser URL")
    env = environment(tmp)
    env.update(CARGO_PROFILE_DEV_DEBUG="0", CARGO_PROFILE_TEST_DEBUG="0", CARGO_INCREMENTAL="0")
    build = subprocess.check_output(
        ["cargo", "test", "--offline", "-j", "3", "-p", "momo-server", "--test", "momo_server_integration",
         "--no-run", "--message-format=json"], cwd=ROOT / "server-rust", env=env, text=True)
    exe, = [entry["executable"] for entry in map(json.loads, build.splitlines())
            if entry.get("executable") and entry["target"]["name"] == "momo_server_integration"]
    source = "login_bench_" + secrets.token_hex(10)
    psql = shutil.which("psql", path=env["PATH"] + ":/opt/homebrew/opt/libpq/bin:/usr/local/opt/libpq/bin")
    if not psql:
        sys.exit("psql required")
    env.update(PSQL_BIN=psql, PGDATABASE=source, DATABASE_URL=url._replace(path="/" + source).geturl(),
               PATH=str(Path(psql).parent) + ":" + env["PATH"], MOMO_LOGIN_BENCH="1")

    def admin(sql, db="postgres"):
        proc = subprocess.run([psql, url._replace(path="/" + db).geturl(), "-XqAtw",
                               "-v", "ON_ERROR_STOP=1", "-c", sql], env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        if proc.returncode:
            sys.exit("isolated DB operation failed")
        return proc.stdout.strip()

    def catalog():
        return admin("SELECT oid FROM pg_database ORDER BY oid")

    original = catalog()
    owned = {}
    samples = {}
    try:
        for name, template in [(source, "template0"), ("nt_template", source)]:
            sealed = "" if name == source else " ALLOW_CONNECTIONS false"
            admin(f'CREATE DATABASE "{name}" TEMPLATE "{template}"{sealed}')
            owned[name] = admin(f"SELECT oid FROM pg_database WHERE datname='{name}'")
            if name == source:
                setup = subprocess.run(["bash", "scripts/security_pack.sh", "setup"], env=env,
                                       cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if setup.returncode or not list(tmp.glob("login-*.sha256")):
                    sys.exit("fresh setup failed or missing stamp")
        ready = catalog()
        args = ["--ignored", "--nocapture", "--test-threads=2", *(f"{TARGET}::{case}" for case in CASES)]
        for index in range(5):
            for clone in (False, True) if index % 2 == 0 else (True, False):
                result = invoke(env, exe, *args, bind=clone)
                if result.returncode or "2 passed; 0 failed" not in result.stdout or catalog() != ready:
                    sys.exit("login pair or cleanup failed")
                markers = re.findall(r"login_setup (\w+) cloned=(\w+) create_us=(\d+) ready_us=(\d+)",
                                     result.stdout)
                if sorted(x[0] for x in markers) != ["count", "placeholder"]:
                    sys.exit("missing preparation samples")
                for label, path, create, elapsed in markers:
                    if path != str(clone).lower():
                        sys.exit("wrong preparation path")
                    for phase, us in [("create", create), ("ready", elapsed)]:
                        samples.setdefault((clone, label, phase), []).append(int(us) / 1000)

        # Fail the role bootstrap only in the count database, with its sibling running.
        shim = tmp / "psql"
        shim.write_text('#!/bin/bash\ncase "$1" in */login6175_count_*) exit 71;; esac\n'
                        'exec "$PSQL_BIN" "$@"\n')
        shim.chmod(0o700)
        failed = invoke(dict(env, PATH=str(tmp) + ":" + env["PATH"]), exe, *args)
        if (not failed.returncode or "1 passed; 1 failed" not in failed.stdout
                or "prepare own database" not in failed.stdout or catalog() != ready):
            sys.exit("role failure did not isolate and clean up the failed child")
        # Even with a newly issued catalog identity, a dirty source is invalid.
        admin("ALTER DATABASE nt_template ALLOW_CONNECTIONS true")
        admin("CREATE SEQUENCE public.login6175_bcrypt_runs", "nt_template")
        admin("ALTER DATABASE nt_template ALLOW_CONNECTIONS false")
        dirty = invoke(env, exe, *args)
        if dirty.returncode != 99 or "틀이 깨끗하지 않아요" not in dirty.stdout or catalog() != ready:
            sys.exit("contaminated login template was not rejected cleanly")
    finally:
        for name, oid in reversed(owned.items()):
            if not oid or admin(f"SELECT oid FROM pg_database WHERE datname='{name}'") != oid:
                sys.exit("refusing to drop a replaced database")
            admin(f'DROP DATABASE "{name}"')
    if catalog() != original:
        sys.exit("unexpected databases after cleanup")
    print("5 alternating rounds per path, both login tests passed; role failure isolated")
    for (clone, label, phase), values in sorted(samples.items()):
        mode = "clone" if clone else "fresh"
        print(f"{mode} {label} {phase}_ms median={statistics.median(values)} "
              f"range={min(values)}..{max(values)} samples={values}")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        if sys.argv[1:] == ["--pg"]:
            compare(Path(directory))
        elif not sys.argv[1:]:
            offline(Path(directory))
        else:
            sys.exit("usage: test_login_template.py [--pg]")
