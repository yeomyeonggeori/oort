#!/usr/bin/env python3
"""Offline contract tests and isolated PG18 comparison benchmark for #7605.

Usage:
  python3 scripts/tests/test_pg_verified_clone.py        # offline mock suite (no PG/Docker)
  python3 scripts/tests/test_pg_verified_clone.py --pg   # isolated PG18+pgvector comparison & red proofs
"""

import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import stat
import statistics
import subprocess
import sys
import tempfile
import time
from urllib.parse import unquote, urlparse, urlunparse

REPO_ROOT = Path(__file__).resolve().parents[2]
VERIFIED_CLONE_SH = REPO_ROOT / "infra" / "security-pack" / "verified-clone.sh"
NIGHTLY_RUNNER_SH = REPO_ROOT / "infra" / "security-pack" / "nightly-target-db.sh"
ROLES_SQL = REPO_ROOT / "infra" / "rust" / "sql" / "bootstrap_roles.sql"
MIGRATE_SH = REPO_ROOT / "scripts" / "migrate.sh"
MIGRATIONS_DIR = REPO_ROOT / "server" / "Migrations"

ROUNDS = 5
PG_MIN_VERSION_NUM = 180000
BOOTSTRAP_DEFAULT_APP_PASSWORD = "momo_app_dev_pw"
BOOTSTRAP_RUNTIME_ROLES = frozenset({"momo_app", "momo_worker", "momo_relay", "momo_notifier"})
HOMEBREW_PSQL_FALLBACKS = (
    "/opt/homebrew/opt/libpq/bin/psql",
    "/usr/local/opt/libpq/bin/psql",
)
PG_URI_RE = re.compile(r"postgres(?:ql)?://\S+", re.IGNORECASE)
KV_SECRET_RE = re.compile(r"(?i)\b(password|passwd|secret)\s*=\s*\S+")


def resolve_psql_bin(env=None) -> str:
    source = os.environ if env is None else env
    explicit = source.get("PSQL_BIN")
    if explicit:
        if Path(explicit).is_file() and os.access(explicit, os.X_OK):
            return explicit
        raise SystemExit(f"preflight failed: PSQL_BIN is not executable: {explicit}")
    found = shutil.which("psql", path=source.get("PATH"))
    if found:
        return found
    for candidate in HOMEBREW_PSQL_FALLBACKS:
        if Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return candidate
    raise SystemExit("preflight failed: psql not found on PATH or Homebrew libpq locations")


def collect_secret_values(base_url: str, env: dict[str, str], extra_urls=()) -> list[str]:
    values = []
    for url in (base_url, *extra_urls):
        if not url:
            continue
        values.append(url)
        parsed = urlparse(url)
        if parsed.password:
            values.append(parsed.password)
            decoded = unquote(parsed.password)
            if decoded:
                values.append(decoded)
    for key in (
        "DATABASE_URL",
        "PGPASSWORD",
        "MOMO_APP_PASSWORD",
        "MOMO_WORKER_PASSWORD",
        "MOMO_RELAY_PASSWORD",
        "MOMO_NOTIFIER_PASSWORD",
    ):
        val = env.get(key)
        if val:
            values.append(val)
    return sorted(set(values), key=len, reverse=True)


def sanitize_secret_text(text: str, secrets_to_redact) -> str:
    if not text:
        return ""
    out = PG_URI_RE.sub("<redacted-url>", text)
    out = KV_SECRET_RE.sub(r"\1=<redacted>", out)
    for secret in secrets_to_redact:
        if secret:
            out = out.replace(secret, "<redacted>")
    return out


def format_subproc_failure(
    step: str,
    proc: subprocess.CompletedProcess,
    secrets_to_redact,
    extra: str = "",
) -> str:
    stderr_clean = sanitize_secret_text((proc.stderr or "").strip(), secrets_to_redact)
    if len(stderr_clean) > 1200:
        stderr_clean = "... " + stderr_clean[-1196:]
    parts = [f"{step} (rc={proc.returncode})"]
    if extra:
        parts.append(sanitize_secret_text(extra, secrets_to_redact))
    if stderr_clean:
        parts.append(f"stderr={stderr_clean}")
    else:
        stdout_clean = sanitize_secret_text((proc.stdout or "").strip(), secrets_to_redact)
        if stdout_clean:
            if len(stdout_clean) > 400:
                stdout_clean = "... " + stdout_clean[-396:]
            parts.append(f"stderr=<empty>; stdout={stdout_clean}")
        else:
            parts.append("stderr=<empty>")
    return "; ".join(parts)


def run_subproc(
    step: str,
    cmd: list[str],
    *,
    secrets_to_redact,
    cwd=None,
    env=None,
) -> subprocess.CompletedProcess:
    proc = subprocess.run(
        cmd,
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(format_subproc_failure(step, proc, secrets_to_redact))
    return proc


def check_pg_preflight(
    psql_bin: str,
    base_url: str,
    pg_parts: dict[str, str],
    env: dict[str, str],
    secret_values: list[str],
) -> dict[str, str]:
    if pg_parts["user"] in BOOTSTRAP_RUNTIME_ROLES:
        raise SystemExit(
            f"preflight failed: DATABASE_URL user '{pg_parts['user']}' is a runtime role reset to "
            "NOSUPERUSER by bootstrap_roles.sql; use a dedicated PostgreSQL superuser"
        )
    app_pw = env.get("MOMO_APP_PASSWORD")
    if app_pw is not None and app_pw != BOOTSTRAP_DEFAULT_APP_PASSWORD:
        raise SystemExit(
            "preflight failed: MOMO_APP_PASSWORD does not match bootstrap_roles.sql "
            f"(which resets momo_app to '{BOOTSTRAP_DEFAULT_APP_PASSWORD}'); unset MOMO_APP_PASSWORD "
            "or set it to the dev role password"
        )

    admin_url = replace_url_db(base_url, "postgres")
    preflight_sql = (
        "SELECT "
        "current_setting('is_superuser') || E'\\t' || "
        "current_setting('server_version_num') || E'\\t' || "
        "COALESCE((SELECT default_version FROM pg_available_extensions WHERE name = 'vector'), '') || E'\\t' || "
        "COALESCE((SELECT CASE WHEN datistemplate THEN 'true' ELSE 'false' END FROM pg_database WHERE datname = 'template0'), '') || E'\\t' || "
        "COALESCE((SELECT system_identifier::text FROM pg_control_system()), '') || E'\\t' || "
        "COALESCE((SELECT CASE WHEN rolsuper THEN 'super' ELSE 'nosuper' END FROM pg_roles WHERE rolname = 'momo_app'), 'absent');"
    )
    probe_env = dict(env)
    probe_env.pop("PGDATABASE", None)
    proc = subprocess.run(
        [psql_bin, admin_url, "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", preflight_sql],
        env=probe_env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise SystemExit(
            "preflight failed: cannot connect to maintenance database 'postgres' — "
            + format_subproc_failure("psql preflight", proc, secret_values)
        )

    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    if len(lines) != 1:
        raise SystemExit(
            f"preflight failed: unexpected PostgreSQL preflight response ({len(lines)} rows)"
        )
    fields = lines[0].split("\t")
    if len(fields) != 6:
        raise SystemExit(
            f"preflight failed: malformed PostgreSQL preflight row (expected 6 fields, got {len(fields)})"
        )
    is_super, pg_ver_str, vec_ver, has_template0, sys_id, momo_app_state = fields

    if is_super != "on":
        raise SystemExit(
            "preflight failed: DATABASE_URL user must be a PostgreSQL superuser "
            "(required by bootstrap_roles.sql BYPASSRLS, template sealing, FORCE database cleanup, "
            "and verified_clone_pg superuser assertions)"
        )
    if not pg_ver_str.isdigit() or int(pg_ver_str) < PG_MIN_VERSION_NUM:
        raise SystemExit(
            f"preflight failed: PostgreSQL 18+ required (server_version_num >= {PG_MIN_VERSION_NUM}, "
            f"got {pg_ver_str!r})"
        )
    if not vec_ver:
        raise SystemExit(
            "preflight failed: pgvector extension ('vector') is not installed in pg_available_extensions"
        )
    if has_template0 != "true":
        raise SystemExit(
            "preflight failed: template database 'template0' is missing or not marked datistemplate"
        )
    if not sys_id.isdigit() or int(sys_id) <= 0:
        raise SystemExit(
            "preflight failed: pg_control_system() did not return a positive system_identifier"
        )
    return {
        "pg_version_num": pg_ver_str,
        "vector_version": vec_ver,
        "system_identifier": sys_id,
        "momo_app_state": momo_app_state,
    }


def obtain_verified_template_token(
    repo_root: Path,
    seed_url: str,
    tpl_db: str,
    out_dir: Path,
    psql_bin: str,
    env: dict[str, str],
    secret_values: list[str],
    helper_path: Path = VERIFIED_CLONE_SH,
) -> str:
    tpl_env = dict(env, PSQL_BIN=psql_bin)
    tpl_env.pop("PGDATABASE", None)
    tpl_proc = run_subproc(
        "verified-clone.sh template",
        [
            str(helper_path),
            "template",
            str(repo_root),
            seed_url,
            tpl_db,
            str(out_dir),
        ],
        secrets_to_redact=secret_values,
        env=tpl_env,
    )
    tpl_token = tpl_proc.stdout.strip()
    if not tpl_token.startswith(f"v1:{tpl_db}:"):
        raise RuntimeError(
            format_subproc_failure(
                "failed to obtain verified template token",
                tpl_proc,
                secret_values,
                extra=f"expected prefix 'v1:{tpl_db}:'",
            )
        )
    return tpl_token


def write_exec(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")
    path.chmod(stat.S_IRWXU)


def discover_versioned_migrations(migrations_dir: Path):
    found = []
    for entry in migrations_dir.iterdir():
        if not entry.is_file() or entry.suffix != ".sql" or "_" not in entry.name:
            continue
        prefix, _ = entry.name.split("_", 1)
        try:
            ver = int(prefix)
        except ValueError:
            continue
        found.append((ver, entry.name, entry))
    found.sort(key=lambda item: item[1].encode("utf-8"))
    return [(name, path) for _, name, path in found]


def expected_digest(repo_root: Path, pg_ver: str, vec_ver: str) -> str:
    h = hashlib.sha256()
    h.update(b"momo-pg-clone-v1\0")
    h.update(f"server={pg_ver}|{vec_ver}\0seed=none\0verify=1\0".encode("utf-8"))
    h.update(b"migrate.sh\0" + (repo_root / "scripts" / "migrate.sh").read_bytes() + b"\0")
    h.update(
        b"bootstrap_roles.sql\0"
        + (repo_root / "infra" / "rust" / "sql" / "bootstrap_roles.sql").read_bytes()
        + b"\0"
    )
    for name, path in discover_versioned_migrations(repo_root / "server" / "Migrations"):
        h.update(name.encode("utf-8") + b"\0" + path.read_bytes() + b"\0")
    return h.hexdigest()


def run_offline_suite() -> None:
    secret_pw = "offline_secret_pw_998877"
    secret_url = f"postgres://momo:{secret_pw}@127.0.0.1:5432/momo?sslmode=disable"

    with tempfile.TemporaryDirectory(prefix="vc-offline-") as tmp_str:
        tmp = Path(tmp_str)

        # Synthetic mini repo for fast positive/negative helper tests.
        mini = tmp / "mini"
        (mini / "server" / "Migrations").mkdir(parents=True)
        (mini / "scripts").mkdir(parents=True)
        (mini / "infra" / "rust" / "sql").mkdir(parents=True)
        (mini / "server" / "Migrations" / "001_init.sql").write_text("-- 001\n", encoding="utf-8")
        (mini / "server" / "Migrations" / "002_seed.sql").write_text("-- 002\n", encoding="utf-8")
        (mini / "scripts" / "migrate.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        (mini / "infra" / "rust" / "sql" / "bootstrap_roles.sql").write_text(
            "-- roles\n", encoding="utf-8"
        )

        out_dir = tmp / "out"
        out_dir.mkdir()
        psql_out = tmp / "psql.out"
        psql_err = tmp / "psql.err"
        psql_rc = tmp / "psql.rc"
        psql_args = tmp / "psql.args"
        fake_psql = tmp / "fake_psql"
        write_exec(
            fake_psql,
            f"""#!/bin/sh
set -eu
printf '%s\\n' "$*" > "{psql_args}"
cat "{psql_out}"
if [ -s "{psql_err}" ]; then
  cat "{psql_err}" >&2
fi
exit "$(cat "{psql_rc}")"
""",
        )

        def set_psql(text: str, rc: int = 0, err: str = "") -> None:
            psql_out.write_text(text, encoding="utf-8")
            psql_err.write_text(err, encoding="utf-8")
            psql_rc.write_text(str(rc), encoding="utf-8")

        def run_helper(subcmd: str, *args: str, extra_env=None):
            env = dict(os.environ, PSQL_BIN=str(fake_psql))
            if extra_env:
                env.update(extra_env)
            proc = subprocess.run(
                [str(VERIFIED_CLONE_SH), subcmd, *args],
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                check=False,
            )
            assert secret_pw not in proc.stdout, "secret leaked to stdout"
            assert secret_pw not in proc.stderr, "secret leaked to stderr"
            return proc

        # 1. Stamp happy path
        set_psql(
            "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\n"
            "V|001_init.sql\n"
            "V|002_seed.sql\n"
        )
        proc = run_helper("stamp", str(mini), secret_url, str(out_dir))
        assert proc.returncode == 0, f"stamp failed: {proc.stderr}"
        stamp_file = out_dir / "verified-clone.stamp"
        assert stamp_file.is_file(), "stamp file was not created"
        stamp_text = stamp_file.read_text(encoding="utf-8").strip()
        assert secret_pw not in stamp_text
        want_digest = expected_digest(mini, "180006", "0.8.0")
        assert stamp_text == f"v1 7400000000000000123 16384 {want_digest}", stamp_text

        # 2. Stamp rejects missing migration, extra migration, and query failure
        for label, body, rc, err in [
            ("missing", "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\nV|001_init.sql\n", 0, ""),
            (
                "extra",
                "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\nV|001_init.sql\nV|002_seed.sql\nV|003_extra.sql\n",
                0,
                "",
            ),
            (
                "query-error",
                "",
                3,
                f'psql: error: connection to server at "127.0.0.1", port 5432 failed: '
                f"ERROR: permission denied for {secret_url} password={secret_pw}\n",
            ),
        ]:
            neg_out = tmp / f"out-{label}"
            neg_out.mkdir()
            set_psql(body, rc, err)
            p = run_helper("stamp", str(mini), secret_url, str(neg_out))
            assert p.returncode != 0, f"stamp {label} unexpectedly succeeded"
            assert not (neg_out / "verified-clone.stamp").exists()
            if label == "query-error":
                assert "psql rc=3" in p.stderr, p.stderr
                assert "permission denied" in p.stderr, p.stderr
                assert "127.0.0.1" not in p.stderr and "5432" not in p.stderr, p.stderr

        # 3. Non-default seed mode removes stale stamp and skips writing
        set_psql(
            "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\n"
            "V|001_init.sql\nV|002_seed.sql\n"
        )
        p = run_helper(
            "stamp",
            str(mini),
            secret_url,
            str(out_dir),
            extra_env={"MOMO_AGENT_SEED_MODE": "demo"},
        )
        assert p.returncode == 0
        assert not stamp_file.exists(), "demo seed mode must clear stamp"

        # Recreate valid stamp for template tests
        p = run_helper(
            "stamp",
            str(mini),
            secret_url,
            str(out_dir),
            extra_env={"MOMO_AGENT_SEED_MODE": "none", "MIGRATE_IDEMPOTENCY_CHECK": "1"},
        )
        assert p.returncode == 0 and stamp_file.is_file()

        # 4. Template happy path: PostgreSQL returns 'false' (booltext / CASE), not 'f'
        set_psql(
            "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\tfalse\n"
            "V|001_init.sql\nV|002_seed.sql\n"
        )
        p = run_helper("template", str(mini), secret_url, "nt_template", str(out_dir))
        assert p.returncode == 0
        tpl_token = p.stdout.strip()
        assert tpl_token == f"v1:nt_template:7400000000000000123:{want_digest}", tpl_token
        sent_sql = psql_args.read_text(encoding="utf-8")
        assert "CASE WHEN datallowconn THEN 'true' ELSE 'false' END" in sent_sql, sent_sql

        # 5. Template negative: unsealed ('true'), legacy mock ('f'/'t'), missing template (''),
        #    cluster mismatch, OID mismatch, extra version, and psql query error
        for label, body, rc, err, want_stderr in [
            (
                "unsealed-true",
                "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\ttrue\nV|001_init.sql\nV|002_seed.sql\n",
                0,
                "",
                "datallowconn='true', expected 'false'",
            ),
            (
                "legacy-short-f",
                "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\tf\nV|001_init.sql\nV|002_seed.sql\n",
                0,
                "",
                "datallowconn='f', expected 'false'",
            ),
            (
                "legacy-short-t",
                "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\tt\nV|001_init.sql\nV|002_seed.sql\n",
                0,
                "",
                "datallowconn='t', expected 'false'",
            ),
            (
                "missing-template-db",
                "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\t\nV|001_init.sql\nV|002_seed.sql\n",
                0,
                "",
                "datallowconn='', expected 'false'",
            ),
            (
                "cluster-mismatch",
                "M|momo\t16384\t7400000000000000999\t180006\t0.8.0\tfalse\nV|001_init.sql\nV|002_seed.sql\n",
                0,
                "",
                "source DB or cluster changed",
            ),
            (
                "oid-mismatch",
                "M|momo\t16999\t7400000000000000123\t180006\t0.8.0\tfalse\nV|001_init.sql\nV|002_seed.sql\n",
                0,
                "",
                "source DB or cluster changed",
            ),
            (
                "extra-version",
                "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\tfalse\nV|001_init.sql\nV|002_seed.sql\nV|009_bad.sql\n",
                0,
                "",
                "schema_migrations differs",
            ),
            (
                "psql-query-error",
                "",
                2,
                f"ERROR: catalog lookup failed for {secret_url} ({secret_pw})\n",
                "template probe failed (psql rc=2:",
            ),
        ]:
            set_psql(body, rc, err)
            p = run_helper("template", str(mini), secret_url, "nt_template", str(out_dir))
            assert p.returncode == 0 and p.stdout.strip() == "", f"template {label} leaked token"
            assert want_stderr in p.stderr, f"template {label} stderr={p.stderr!r}"
            assert "127.0.0.1" not in p.stderr and "5432" not in p.stderr, p.stderr

        # 5b. Regression for #7605 planner failure shape:
        #     obtain_verified_template_token surfaces rc and redacted stderr when
        #     verified-clone.sh template returns exit 0 with empty stdout OR exits non-zero.
        secret_values = collect_secret_values(secret_url, {"PGPASSWORD": secret_pw})
        set_psql(
            "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\ttrue\n"
            "V|001_init.sql\nV|002_seed.sql\n"
        )
        try:
            obtain_verified_template_token(
                mini, secret_url, "nt_template", out_dir, str(fake_psql), dict(os.environ), secret_values
            )
            raise AssertionError("obtain_verified_template_token unexpectedly succeeded on unsealed db")
        except RuntimeError as exc:
            msg = str(exc)
            assert "rc=0" in msg, msg
            assert "datallowconn='true', expected 'false'" in msg, msg
            assert secret_pw not in msg and secret_url not in msg, msg

        failing_helper = tmp / "failing_helper.sh"
        write_exec(
            failing_helper,
            f"""#!/bin/sh
echo "boom url={secret_url} password={secret_pw}" >&2
exit 17
""",
        )
        try:
            obtain_verified_template_token(
                mini,
                secret_url,
                "nt_template",
                out_dir,
                str(fake_psql),
                dict(os.environ),
                secret_values,
                helper_path=failing_helper,
            )
            raise AssertionError("obtain_verified_template_token unexpectedly succeeded on rc=17")
        except RuntimeError as exc:
            msg = str(exc)
            assert "rc=17" in msg, msg
            assert "boom" in msg, msg
            assert secret_pw not in msg and secret_url not in msg, msg

        # 5c. Attest query error surfaces psql rc and redacted stderr without secret/endpoint leak
        set_psql(
            "",
            2,
            f'psql: error: connection to server at "127.0.0.1", port 5432 failed: '
            f"FATAL: auth failed for {secret_url} ({secret_pw})\n",
        )
        p = run_helper("attest", secret_url, "nt_clone_1", "nt_template", tpl_token)
        assert p.returncode != 0
        assert "clone oid lookup failed (psql rc=2:" in p.stderr, p.stderr
        assert "FATAL: auth failed" in p.stderr, p.stderr
        assert "127.0.0.1" not in p.stderr and "5432" not in p.stderr, p.stderr

        # 6. Template negative: migration bytes changed after stamp
        (mini / "server" / "Migrations" / "002_seed.sql").write_text(
            "-- 002 mutated\n", encoding="utf-8"
        )
        set_psql(
            "M|momo\t16384\t7400000000000000123\t180006\t0.8.0\tfalse\n"
            "V|001_init.sql\nV|002_seed.sql\n"
        )
        p = run_helper("template", str(mini), secret_url, "nt_template", str(out_dir))
        assert p.returncode == 0 and p.stdout.strip() == "", "digest drift must refuse token"
        (mini / "server" / "Migrations" / "002_seed.sql").write_text("-- 002\n", encoding="utf-8")

        # 6b. Preflight environment precondition checks (superuser, PG18, pgvector, template0,
        #     pg_control_system, runtime role guard, MOMO_APP_PASSWORD guard, connect error)
        pg_parts = parse_loopback_pg_url(secret_url)
        base_env = {"PATH": os.environ.get("PATH", ""), "PGPASSWORD": secret_pw}

        # Happy path 1: fresh empty cluster (momo_app absent, MOMO_APP_PASSWORD unset)
        set_psql("on\t180006\t0.8.0\ttrue\t7400000000000000123\tabsent\n")
        pf = check_pg_preflight(str(fake_psql), secret_url, pg_parts, base_env, secret_values)
        assert pf["pg_version_num"] == "180006" and pf["momo_app_state"] == "absent", pf

        # Happy path 2: existing momo_app + matching MOMO_APP_PASSWORD
        set_psql("on\t180006\t0.8.0\ttrue\t7400000000000000123\tnosuper\n")
        pf2 = check_pg_preflight(
            str(fake_psql),
            secret_url,
            pg_parts,
            dict(base_env, MOMO_APP_PASSWORD=BOOTSTRAP_DEFAULT_APP_PASSWORD),
            secret_values,
        )
        assert pf2["momo_app_state"] == "nosuper", pf2

        for label, psql_body, rc, err, parts_override, env_override, want_msg in [
            (
                "non-superuser",
                "off\t180006\t0.8.0\ttrue\t7400000000000000123\tabsent\n",
                0,
                "",
                None,
                None,
                "PostgreSQL superuser",
            ),
            (
                "old-pg",
                "on\t170004\t0.8.0\ttrue\t7400000000000000123\tabsent\n",
                0,
                "",
                None,
                None,
                "PostgreSQL 18+ required",
            ),
            (
                "no-pgvector",
                "on\t180006\t\ttrue\t7400000000000000123\tabsent\n",
                0,
                "",
                None,
                None,
                "pgvector extension",
            ),
            (
                "no-template0",
                "on\t180006\t0.8.0\t\t7400000000000000123\tabsent\n",
                0,
                "",
                None,
                None,
                "template database 'template0'",
            ),
            (
                "bad-system-id",
                "on\t180006\t0.8.0\ttrue\t\tabsent\n",
                0,
                "",
                None,
                None,
                "pg_control_system()",
            ),
            (
                "runtime-role-user",
                "",
                0,
                "",
                dict(pg_parts, user="momo_app"),
                None,
                "runtime role reset to NOSUPERUSER",
            ),
            (
                "mismatched-app-pw",
                "",
                0,
                "",
                None,
                {"MOMO_APP_PASSWORD": "custom_secret_app_pw_12345"},
                "MOMO_APP_PASSWORD does not match bootstrap_roles.sql",
            ),
            (
                "connect-error",
                "",
                2,
                f"psql: error: FATAL: role missing for {secret_url} password={secret_pw}\n",
                None,
                None,
                "psql preflight (rc=2)",
            ),
        ]:
            set_psql(psql_body, rc, err)
            test_parts = parts_override or pg_parts
            test_env = dict(base_env, **(env_override or {}))
            test_secrets = collect_secret_values(secret_url, test_env)
            try:
                check_pg_preflight(str(fake_psql), secret_url, test_parts, test_env, test_secrets)
                raise AssertionError(f"preflight {label} unexpectedly passed")
            except SystemExit as exc:
                msg = str(exc)
                assert want_msg in msg, f"preflight {label}: {msg!r}"
                assert secret_pw not in msg and secret_url not in msg, msg
                assert "custom_secret_app_pw_12345" not in msg, msg

        # 7. Real-repo digest parity between verified-clone.sh and Python formula
        real_names = [name for name, _ in discover_versioned_migrations(MIGRATIONS_DIR)]
        real_out = tmp / "real-out"
        real_out.mkdir()
        set_psql(
            "M|momo\t20001\t7400000000000000555\t180006\t0.8.0\n"
            + "".join(f"V|{name}\n" for name in real_names)
        )
        p = run_helper(
            "stamp",
            str(REPO_ROOT),
            secret_url,
            str(real_out),
            extra_env={"MOMO_AGENT_SEED_MODE": "none", "MIGRATE_IDEMPOTENCY_CHECK": "1"},
        )
        assert p.returncode == 0, f"real-repo stamp failed: {p.stderr}"
        real_stamp = (real_out / "verified-clone.stamp").read_text(encoding="utf-8").strip()
        real_want = expected_digest(REPO_ROOT, "180006", "0.8.0")
        assert real_stamp == f"v1 7400000000000000555 20001 {real_want}"

        # 8. nightly-target-db.sh integration: positive attest, unset leak guard, and negative fail-closed
        runner_psql = tmp / "runner_psql"
        runner_log = tmp / "runner_psql.log"
        runner_exe = tmp / "runner_exe"
        exe_log = tmp / "runner_exe.log"
        write_exec(
            runner_psql,
            f"""#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "{runner_log}"
case "$*" in
  *"SELECT oid::text"*) printf '31337\\t%s\\n' "${{MOCK_CLUSTER:-7400000000000000123}}" ;;
esac
exit 0
""",
        )
        write_exec(
            runner_exe,
            f"""#!/bin/sh
set -eu
if [ "${{1:-}}" = "--list" ]; then
  echo "sample_pg_test: test"
  exit 0
fi
printf 'DB=%s|TOKEN=%s\\n' "${{PGDATABASE:-}}" "${{MOMO_TEST_VERIFIED_CLONE:-unset}}" >> "{exe_log}"
exit 0
""",
        )

        # 8a. Positive: runner passes MOMO_TEST_VERIFIED_CLONE bound to new clone DB & OID
        env_pos = dict(
            os.environ,
            NIGHTLY_DB_TEMPLATE="nt_template",
            NIGHTLY_VERIFIED_CLONE_TEMPLATE=tpl_token,
            DATABASE_URL=secret_url,
            PSQL_BIN=str(runner_psql),
        )
        p = subprocess.run(
            [str(NIGHTLY_RUNNER_SH), str(runner_exe), "--ignored"],
            env=env_pos,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        assert p.returncode == 0, f"runner positive failed: {p.stderr}"
        ran = exe_log.read_text(encoding="utf-8").strip()
        assert ran.startswith("DB=nt_") and "|TOKEN=v1:db=nt_" in ran, ran
        assert f":oid=31337:cluster=7400000000000000123:digest={want_digest}" in ran, ran
        assert "DROP DATABASE IF EXISTS" in runner_log.read_text(encoding="utf-8")

        # 8b. Unset leak guard: inherited MOMO_TEST_VERIFIED_CLONE is stripped when template token absent
        exe_log.write_text("", encoding="utf-8")
        env_strip = dict(
            os.environ,
            NIGHTLY_DB_TEMPLATE="nt_template",
            MOMO_TEST_VERIFIED_CLONE="v1:db=stale:oid=1:cluster=1:digest=" + "0" * 64,
            DATABASE_URL=secret_url,
            PSQL_BIN=str(runner_psql),
        )
        env_strip.pop("NIGHTLY_VERIFIED_CLONE_TEMPLATE", None)
        p = subprocess.run(
            [str(NIGHTLY_RUNNER_SH), str(runner_exe), "--ignored"],
            env=env_strip,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        assert p.returncode == 0, f"runner strip failed: {p.stderr}"
        assert "|TOKEN=unset" in exe_log.read_text(encoding="utf-8")

        # 8c. Negative: cluster mismatch during attest exits 98, skips exe, and drops clone DB
        exe_log.write_text("", encoding="utf-8")
        runner_log.write_text("", encoding="utf-8")
        env_bad = dict(env_pos, MOCK_CLUSTER="9999999999999999999")
        p = subprocess.run(
            [str(NIGHTLY_RUNNER_SH), str(runner_exe), "--ignored"],
            env=env_bad,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        assert p.returncode == 98, f"expected 98 on attest mismatch, got {p.returncode}"
        assert exe_log.read_text(encoding="utf-8").strip() == "", "exe must not run on attest error"
        assert "DROP DATABASE IF EXISTS" in runner_log.read_text(encoding="utf-8")

    print(
        "test_pg_verified_clone (offline): OK "
        "(stamp 5, template 10, token-err 2, attest-err 1, preflight 10, real-repo parity 1, runner 3)"
    )


def replace_url_db(url: str, db_name: str) -> str:
    parsed = urlparse(url)
    return urlunparse(parsed._replace(path=f"/{db_name}"))


def parse_loopback_pg_url(url: str):
    parsed = urlparse(url)
    if parsed.scheme not in ("postgres", "postgresql"):
        raise SystemExit("DATABASE_URL must use postgres:// or postgresql://")
    if parsed.hostname not in ("127.0.0.1", "localhost"):
        raise SystemExit("refusing non-loopback DATABASE_URL for --pg comparison")
    if parsed.query not in ("", "sslmode=disable"):
        raise SystemExit("refusing DATABASE_URL with unsupported query options")
    if not parsed.username:
        raise SystemExit("DATABASE_URL must specify a username")
    port = str(parsed.port or 5432)
    return {
        "host": parsed.hostname,
        "port": port,
        "user": parsed.username,
        "password": parsed.password or "",
    }


def build_verified_clone_pg_bin() -> Path:
    env = dict(
        os.environ,
        CARGO_PROFILE_DEV_DEBUG="0",
        CARGO_PROFILE_TEST_DEBUG="0",
        CARGO_INCREMENTAL="0",
    )
    proc = subprocess.run(
        [
            "cargo",
            "test",
            "--offline",
            "-j",
            "3",
            "-p",
            "momo-test-support",
            "--test",
            "verified_clone_pg",
            "--no-run",
            "--message-format=json",
        ],
        cwd=str(REPO_ROOT / "server-rust"),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise SystemExit(f"failed to compile verified_clone_pg:\n{proc.stderr[-1500:]}")
    for line in proc.stdout.splitlines():
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        if (
            msg.get("reason") == "compiler-artifact"
            and msg.get("target", {}).get("name") == "verified_clone_pg"
            and msg.get("executable")
        ):
            return Path(msg["executable"])
    raise SystemExit("could not locate compiled verified_clone_pg binary")


def run_pg_suite() -> None:
    base_url = os.environ.get("DATABASE_URL", "")
    if not base_url:
        raise SystemExit("set isolated loopback DATABASE_URL before running --pg")
    pg_parts = parse_loopback_pg_url(base_url)
    admin_url = replace_url_db(base_url, "postgres")
    psql_bin = resolve_psql_bin()

    prefix = "vc7605_" + secrets.token_hex(6)
    seed_db = f"{prefix}_seed"
    tpl_db = f"{prefix}_tpl"
    seed_url = replace_url_db(base_url, seed_db)
    secret_values = collect_secret_values(base_url, dict(os.environ), extra_urls=(admin_url, seed_url))

    check_pg_preflight(psql_bin, base_url, pg_parts, dict(os.environ), secret_values)

    test_bin = build_verified_clone_pg_bin()
    migration_count = len(discover_versioned_migrations(MIGRATIONS_DIR))
    owned = []
    interrupted = 0

    def handle_sig(signum, _frame):
        nonlocal interrupted
        interrupted = signum

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, handle_sig)

    base_sub_env = dict(os.environ)
    base_sub_env.pop("PGDATABASE", None)
    psql_dir = str(Path(psql_bin).parent)
    cur_path = base_sub_env.get("PATH", "")
    if psql_dir and psql_dir not in cur_path.split(os.pathsep):
        base_sub_env["PATH"] = f"{psql_dir}{os.pathsep}{cur_path}" if cur_path else psql_dir

    def psql_query(url: str, sql: str) -> str:
        proc = run_subproc(
            "psql",
            [psql_bin, url, "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", sql],
            secrets_to_redact=secret_values,
            env=base_sub_env,
        )
        return proc.stdout.strip()

    def create_db(name: str, template: str = "template0") -> None:
        psql_query(admin_url, f'CREATE DATABASE "{name}" TEMPLATE "{template}"')
        owned.append(name)

    def drop_db(name: str) -> None:
        if name not in owned:
            raise RuntimeError("refusing to drop unowned db")
        psql_query(admin_url, f'DROP DATABASE "{name}" WITH (FORCE)')
        owned.remove(name)

    try:
        with tempfile.TemporaryDirectory(prefix="vc7605-pg-") as tmp_str:
            tmp = Path(tmp_str)
            out_dir = tmp / "out"
            out_dir.mkdir()
            counts_file = tmp / "psql_calls"
            shim_dir = tmp / "shim"
            shim_dir.mkdir()
            write_exec(
                shim_dir / "psql",
                f"""#!/bin/sh
set -eu
case "$*" in
  *"SELECT 1 FROM schema_migrations WHERE version ="*) printf p ;;
  *) printf . ;;
esac >> "{counts_file}"
exec "{psql_bin}" "$@"
""",
            )

            # 1. Seed & seal isolated template DB.
            create_db(seed_db)
            mig_env = dict(
                base_sub_env,
                DATABASE_URL=seed_url,
                MOMO_AGENT_SEED_MODE="none",
                MIGRATE_IDEMPOTENCY_CHECK="1",
            )
            run_subproc(
                "migrate.sh",
                ["sh", str(MIGRATE_SH)],
                secrets_to_redact=secret_values,
                cwd=str(REPO_ROOT),
                env=mig_env,
            )
            run_subproc(
                "bootstrap_roles.sql",
                [psql_bin, seed_url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", str(ROLES_SQL)],
                secrets_to_redact=secret_values,
                env=base_sub_env,
            )
            run_subproc(
                "verified-clone.sh stamp",
                [str(VERIFIED_CLONE_SH), "stamp", str(REPO_ROOT), seed_url, str(out_dir)],
                secrets_to_redact=secret_values,
                env=dict(
                    base_sub_env,
                    PSQL_BIN=psql_bin,
                    MOMO_AGENT_SEED_MODE="none",
                    MIGRATE_IDEMPOTENCY_CHECK="1",
                ),
            )
            psql_query(
                admin_url,
                f'CREATE DATABASE "{tpl_db}" TEMPLATE "{seed_db}" ALLOW_CONNECTIONS false',
            )
            owned.append(tpl_db)

            tpl_token = obtain_verified_template_token(
                REPO_ROOT,
                seed_url,
                tpl_db,
                out_dir,
                psql_bin,
                base_sub_env,
                secret_values,
            )

            def attest_clone(db_name: str) -> str:
                proc = run_subproc(
                    "verified-clone.sh attest",
                    [str(VERIFIED_CLONE_SH), "attest", admin_url, db_name, tpl_db, tpl_token],
                    secrets_to_redact=secret_values,
                    env=dict(base_sub_env, PSQL_BIN=psql_bin),
                )
                return proc.stdout.strip()

            def run_case(test_name: str, db_name: str, token=None, override_pgdb=None):
                counts_file.write_bytes(b"")
                db_url = replace_url_db(base_url, db_name)
                env = dict(
                    os.environ,
                    PATH=f"{shim_dir}{os.pathsep}{base_sub_env['PATH']}",
                    DATABASE_URL=db_url,
                    PGHOST=pg_parts["host"],
                    PGPORT=pg_parts["port"],
                    PGUSER=pg_parts["user"],
                    PGPASSWORD=pg_parts["password"],
                    PGDATABASE=override_pgdb or db_name,
                )
                if token is None:
                    env.pop("MOMO_TEST_VERIFIED_CLONE", None)
                else:
                    env["MOMO_TEST_VERIFIED_CLONE"] = token
                t0 = time.monotonic_ns()
                proc = subprocess.run(
                    [str(test_bin), "--ignored", "--exact", test_name, "--test-threads=1"],
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    check=False,
                )
                ms = (time.monotonic_ns() - t0) / 1e6
                calls = counts_file.read_bytes()
                return proc.returncode, ms, len(calls), calls.count(b"p"), proc.stdout + proc.stderr

            # 2. Five alternating rounds for both ensure paths.
            samples = {
                "url_normal": [],
                "url_verified": [],
                "pgenv_normal": [],
                "pgenv_verified": [],
            }
            url_test = "ensure_schema_and_roles_verifies_history_and_enforces_role_boundaries"
            pgenv_test = (
                "ensure_schema_and_roles_pg_env_verifies_history_and_enforces_role_boundaries"
            )

            for idx in range(ROUNDS):
                if interrupted:
                    raise InterruptedError
                for mode_key, test_name, use_token in [
                    ("url_normal", url_test, False),
                    ("url_verified", url_test, True),
                    ("pgenv_normal", pgenv_test, False),
                    ("pgenv_verified", pgenv_test, True),
                ]:
                    db_name = f"{prefix}_{mode_key}_{idx}"
                    create_db(db_name, tpl_db)
                    try:
                        tok = attest_clone(db_name) if use_token else None
                        rc, ms, calls, probes, out = run_case(test_name, db_name, token=tok)
                        if rc != 0 or "1 passed; 0 failed" not in out:
                            tail = sanitize_secret_text(out.strip(), secret_values)[-1200:]
                            raise RuntimeError(
                                f"{mode_key} round {idx} failed (rc={rc}); output={tail}"
                            )
                        if use_token:
                            assert calls == 2 and probes == 0, (
                                f"{mode_key} expected calls=2 probes=0, got calls={calls} probes={probes}"
                            )
                        else:
                            want_calls = 1 + migration_count + 1
                            assert calls == want_calls and probes == migration_count, (
                                f"{mode_key} expected calls={want_calls} probes={migration_count}, "
                                f"got calls={calls} probes={probes}"
                            )
                        samples[mode_key].append((ms, calls, probes))
                    finally:
                        drop_db(db_name)

            # 3. Role re-application proof on verified clone (revoke -> restored by bootstrap_roles.sql).
            role_db = f"{prefix}_role_restore"
            create_db(role_db, tpl_db)
            try:
                tok = attest_clone(role_db)
                psql_query(
                    replace_url_db(base_url, role_db),
                    "REVOKE SELECT ON public.workspace FROM momo_app;",
                )
                rc, _, calls, probes, out = run_case(url_test, role_db, token=tok)
                if rc != 0 or "1 passed; 0 failed" not in out or calls != 2 or probes != 0:
                    tail = sanitize_secret_text(out.strip(), secret_values)[-1200:]
                    raise RuntimeError(
                        f"role restore check failed (rc={rc} calls={calls} probes={probes}); output={tail}"
                    )
            finally:
                drop_db(role_db)

            # 4. Real-PG negative rejection proofs (all must fail non-zero).
            def assert_rejects(label: str, mutate_fn, test_name: str = url_test):
                db_name = f"{prefix}_neg_{label}"
                create_db(db_name, tpl_db)
                try:
                    tok = attest_clone(db_name)
                    tok, override_pgdb = mutate_fn(db_name, tok)
                    rc, _, _, _, _ = run_case(
                        test_name, db_name, token=tok, override_pgdb=override_pgdb
                    )
                    if rc == 0:
                        raise RuntimeError(f"negative case '{label}' unexpectedly passed")
                finally:
                    drop_db(db_name)

            assert_rejects(
                "missing_row",
                lambda db, tok: (
                    psql_query(
                        replace_url_db(base_url, db),
                        "DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations);",
                    )
                    and tok
                    or tok,
                    None,
                ),
            )
            assert_rejects(
                "extra_row",
                lambda db, tok: (
                    psql_query(
                        replace_url_db(base_url, db),
                        "INSERT INTO schema_migrations (version) VALUES ('999_extra_neg.sql');",
                    )
                    and tok
                    or tok,
                    None,
                ),
            )
            assert_rejects(
                "dropped_table",
                lambda db, tok: (
                    psql_query(replace_url_db(base_url, db), "DROP TABLE schema_migrations;")
                    and tok
                    or tok,
                    None,
                ),
            )
            assert_rejects(
                "bad_digest",
                lambda _db, tok: (tok[:-1] + ("0" if tok[-1] != "0" else "1"), None),
            )
            assert_rejects(
                "bad_oid",
                lambda _db, tok: (tok.replace(":oid=", ":oid=999999", 1), None),
            )
            assert_rejects(
                "wrong_db",
                lambda _db, tok: (tok.replace("v1:db=", "v1:db=wrong_", 1), None),
            )
            assert_rejects(
                "pgenv_mismatch",
                lambda _db, tok: (tok, seed_db),
                test_name=pgenv_test,
            )

            print(f"rounds={ROUNDS} migrations={migration_count}")
            print("mode n median_ms min_ms max_ms psql_calls_per_run history_probes_per_run ms_per_run")
            for mode_key, rows in samples.items():
                elapsed, calls, probes = zip(*rows)
                print(
                    mode_key,
                    len(rows),
                    *(f"{v:.3f}" for v in (statistics.median(elapsed), min(elapsed), max(elapsed))),
                    ",".join(map(str, calls)),
                    ",".join(map(str, probes)),
                    ",".join(f"{v:.3f}" for v in elapsed),
                )
            print("role_restore=OK negative_rejections=7/7")
    finally:
        for db in reversed(owned.copy()):
            try:
                drop_db(db)
            except Exception as exc:
                print(
                    f"cleanup failed for {db}: {sanitize_secret_text(str(exc), secret_values)}",
                    file=sys.stderr,
                )
        if interrupted:
            sys.exit(128 + interrupted)


if __name__ == "__main__":
    if sys.argv[1:] == []:
        run_offline_suite()
    elif sys.argv[1:] == ["--pg"]:
        run_pg_suite()
    else:
        raise SystemExit("usage: test_pg_verified_clone.py [--pg]")
