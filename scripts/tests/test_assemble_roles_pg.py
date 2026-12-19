#!/usr/bin/env python3
"""Exercise the shipped SQL on a disposable PG18 + pgvector cluster.

Requires a loopback DATABASE_URL with a superuser. The bootstrap scripts change
cluster-wide roles and passwords. Use a dedicated cluster even though we create
and drop our own databases. Run with --disposable-pg to opt in.
"""

import os
import secrets
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[2]
SQL = ROOT / "infra/rust/sql"
# Independent LA-E1 + LA-E3 allowlist. Check every non-owner ACL, including PUBLIC,
# grant options and column-only grants, before comparing installation paths.
EXPECTED = sorted(
    f"{table}|momo_app|{verb}|f"
    for table, verbs in (
        ("apns_token_purpose", ("SELECT", "INSERT")),
        ("live_activity_registration", ("SELECT", "INSERT", "UPDATE", "DELETE")),
    )
    for verb in verbs
)
EXPECTED.extend(
    f"live_activity_registration.{column}|momo_notifier|SELECT|f"
    for column in ("workspace_id", "ended_at")
)
EXPECTED.sort()
PROBE = """
SELECT c.relname, a.grantee::regrole, a.privilege_type, a.is_grantable
FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
WHERE c.oid IN ('public.live_activity_registration'::regclass,
                'public.apns_token_purpose'::regclass)
  AND a.grantee <> c.relowner AND c.relrowsecurity AND c.relforcerowsecurity
UNION ALL
SELECT c.relname || '.' || col.attname, a.grantee::regrole, a.privilege_type, a.is_grantable
FROM pg_class c JOIN pg_attribute col ON col.attrelid = c.oid
CROSS JOIN LATERAL aclexplode(col.attacl) a
WHERE c.oid IN ('public.live_activity_registration'::regclass,
                'public.apns_token_purpose'::regclass);

BEGIN;
SET LOCAL app.workspace_id = '00000000-0000-7000-8000-000000007606';
INSERT INTO workspace (id, slug, name)
VALUES (current_setting('app.workspace_id')::uuid, 'roles-7606', 'Role probe');
SET LOCAL ROLE momo_app;
INSERT INTO apns_token_purpose (workspace_id, token_hash, apns_env, purpose)
VALUES (current_setting('app.workspace_id')::uuid, decode(repeat('ab', 32), 'hex'),
        'sandbox', 'live_activity');
SELECT activity_push_token FROM live_activity_registration WHERE false;
UPDATE live_activity_registration SET ended_at = now() WHERE false;
DELETE FROM live_activity_registration WHERE false;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM apns_token_purpose WHERE token_hash = decode(repeat('ab', 32), 'hex')) THEN
    RAISE EXCEPTION 'own row invisible';
  END IF;
  BEGIN
    DELETE FROM apns_token_purpose WHERE false;
    RAISE EXCEPTION 'app could delete token purposes';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
SET LOCAL app.workspace_id = '00000000-0000-7000-8000-000000007607';
DO $$
BEGIN
  IF EXISTS (SELECT FROM apns_token_purpose WHERE token_hash = decode(repeat('ab', 32), 'hex')) THEN
    RAISE EXCEPTION 'cross-workspace row visible';
  END IF;
END $$;
RESET ROLE;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['momo_relay', 'momo_worker', 'momo_notifier'] LOOP
    EXECUTE format('SET LOCAL ROLE %I', r);
    BEGIN
      PERFORM activity_push_token FROM live_activity_registration LIMIT 1;
      RAISE EXCEPTION '% could read activity tokens', r;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      UPDATE apns_token_purpose SET purpose = 'alert' WHERE false;
      RAISE EXCEPTION '% could update token purposes', r;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RESET ROLE;
  END LOOP;
END $$;
ROLLBACK;
"""


def cluster_env():
    url = urlsplit(os.environ.get("DATABASE_URL", ""))
    if (
        url.scheme not in ("postgres", "postgresql")
        or url.hostname not in ("127.0.0.1", "::1", "localhost")
        or not url.port
        or not url.username
        or url.query not in ("", "sslmode=disable")
    ):
        raise SystemExit("Provide a dedicated loopback DATABASE_URL with explicit port and user")
    # No inherited libpq overrides or credentials in argv.
    env = dict(
        PATH=os.environ["PATH"],
        PGHOST=url.hostname,
        PGPORT=str(url.port),
        PGUSER=unquote(url.username),
        PGPASSWORD=unquote(url.password or ""),
        PGDATABASE="postgres",
        PGSSLMODE="disable",
    )
    for prefix in ("MOMO_APP", "RELAY", "WORKER", "NOTIFIER"):
        env[f"{prefix}_POSTGRES_PASSWORD"] = secrets.token_hex(20)
    return env


def psql(env, sql=None, *, file=None):
    return subprocess.run(
        ["psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-f", file or "-"],
        env=env, input=sql, cwd=ROOT, text=True, stdout=subprocess.PIPE, check=True,
    ).stdout.splitlines()


def check_access(env, phase):
    actual = sorted(psql(env, PROBE))
    if actual != EXPECTED:
        raise AssertionError(f"{phase}: unexpected ACL, column grants or RLS flags: {actual}")
    print(f"{phase}: six app grants, workspace discovery, FORCE RLS and access probes OK", flush=True)


def install(admin, runtime):
    name = "roles7606_" + secrets.token_hex(8)
    env = dict(admin, PGDATABASE=name)
    path = SQL / ("bootstrap_runtime_roles.sql" if runtime else "bootstrap_roles.sql")
    psql(admin, f"CREATE DATABASE {name} TEMPLATE template0;")
    try:
        if runtime:
            psql(env, file=path)
        subprocess.run(
            ["sh", "scripts/migrate.sh"], cwd=ROOT, env=env, check=True, stdout=subprocess.DEVNULL
        )
        if runtime:
            check_access(env, "runtime pre-migrate roles + migrations")
        for phase in ("first", "repeat"):
            psql(env, file=path)
            check_access(env, f"{path.name} {phase}")
    finally:
        psql(admin, f"DROP DATABASE {name};")


if __name__ == "__main__":
    if sys.argv[1:] != ["--disposable-pg"]:
        raise SystemExit(__doc__)
    admin = cluster_env()
    subprocess.run([sys.executable, "scripts/assemble_roles.py", "--check"], cwd=ROOT, check=True)
    install(admin, runtime=True)
    install(admin, runtime=False)
