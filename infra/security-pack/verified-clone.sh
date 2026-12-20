#!/usr/bin/env bash
# =============================================================================
# infra/security-pack/verified-clone.sh (#7605)
#
# Verified-clone attestation helper shared by scripts/security_pack.sh and
# infra/security-pack/nightly-target-db.sh. Produces the exact `momo-pg-clone-v1`
# SHA-256 input digest checked by `momo-test-support`.
#
# Subcommands:
#   stamp    <repo_root> <db_url> <out_dir>
#   template <repo_root> <db_url> <template_name> <out_dir>
#   attest   <admin_url> <clone_db> <expected_template> <template_token>
#
# Never prints DATABASE_URL, PGPASSWORD, host, port, or credentials.
# =============================================================================
set +x
set -euo pipefail
umask 077

cmd="${1:-}"
[ -n "$cmd" ] || { echo "[verified-clone] missing subcommand" >&2; exit 2; }
shift

psql_cmd="${PSQL_BIN:-psql}"

exec python3 -I - "$cmd" "$psql_cmd" "$@" <<'PY'
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlparse

IDENT_RE = re.compile(r"^[A-Za-z0-9_-]{1,63}$")
DIGITS_RE = re.compile(r"^[0-9]+$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
HEX_EVEN_RE = re.compile(r"^(?:[0-9a-f]{2})+$")
PG_URI_RE = re.compile(r"postgres(?:ql)?://\S+", re.IGNORECASE)
KV_SECRET_RE = re.compile(r"(?i)\b(password|passwd|secret)\s*=\s*\S+")
CONN_HOST_RE = re.compile(r'(?i)(connection to server at\s+)"[^"]*"(,\s*port\s+)\d+')
CONN_SOCKET_RE = re.compile(r'(?i)(connection to server on socket\s+)"[^"]*"')
CONN_USER_RE = re.compile(r'(?i)(for user\s+)"[^"]*"')
PORT_WORD_RE = re.compile(r"(?i)\b(port\s+)\d+")

PROBE_SQL = (
    "SELECT kind, val FROM ("
    "  SELECT 0 AS ord, 'M' AS kind,"
    "    current_database() || E'\\t' ||"
    "    (SELECT oid::text FROM pg_database WHERE datname = current_database()) || E'\\t' ||"
    "    (SELECT system_identifier::text FROM pg_control_system()) || E'\\t' ||"
    "    current_setting('server_version_num') || E'\\t' ||"
    "    COALESCE((SELECT default_version FROM pg_available_extensions WHERE name = 'vector'), '') AS val"
    "  UNION ALL"
    "  SELECT 1 AS ord, 'H' AS kind, encode(convert_to(version, 'UTF8'), 'hex') AS val"
    "  FROM schema_migrations"
    ") t "
    "ORDER BY ord, val COLLATE \"C\";"
)


def fail(msg):
    print(f"[verified-clone] {msg}", file=sys.stderr)
    sys.exit(1)


def sanitize_psql_stderr(raw_bytes, url):
    text = raw_bytes.decode("utf-8", errors="replace")
    text = PG_URI_RE.sub("<redacted-url>", text)
    text = KV_SECRET_RE.sub(r"\1=<redacted>", text)
    text = CONN_HOST_RE.sub(r'\1"<redacted-host>"\2<redacted-port>', text)
    text = CONN_SOCKET_RE.sub(r'\1"<redacted-socket>"', text)
    text = CONN_USER_RE.sub(r'\1"<redacted-user>"', text)
    text = PORT_WORD_RE.sub(r"\1<redacted-port>", text)

    parsed = urlparse(url)
    secret_tokens = []
    for candidate in (
        url,
        parsed.password,
        unquote(parsed.password) if parsed.password else None,
        os.environ.get("DATABASE_URL"),
        os.environ.get("PGPASSWORD"),
        os.environ.get("MOMO_APP_PASSWORD"),
    ):
        if candidate:
            secret_tokens.append(candidate)
    for token in sorted(set(secret_tokens), key=len, reverse=True):
        text = text.replace(token, "<redacted>")

    endpoint_tokens = []
    for candidate in (
        parsed.hostname,
        os.environ.get("PGHOST"),
    ):
        if candidate:
            endpoint_tokens.append((candidate, "<redacted-host>"))
    for port in (
        str(parsed.port) if parsed.port else None,
        os.environ.get("PGPORT"),
    ):
        if port:
            endpoint_tokens.append((f":{port}", ":<redacted-port>"))
            endpoint_tokens.append((port, "<redacted-port>"))
    for token, repl in sorted(set(endpoint_tokens), key=lambda item: len(item[0]), reverse=True):
        text = text.replace(token, repl)

    lines = [line.strip() for line in text.splitlines() if line.strip()]
    summary = " | ".join(lines)
    if len(summary) > 400:
        summary = summary[:397] + "..."
    return summary


def clean_psql_env(url):
    parsed = urlparse(url)
    keep_pgpassword = parsed.password is None
    env = {}
    for key, value in os.environ.items():
        if key.startswith("PG"):
            if key == "PGPASSWORD" and keep_pgpassword:
                env[key] = value
            continue
        env[key] = value
    return env


def run_psql(psql_bin, url, sql):
    proc = subprocess.run(
        [psql_bin, url, "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", sql],
        env=clean_psql_env(url),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        return None, proc.returncode, sanitize_psql_stderr(proc.stderr, url)
    return proc.stdout.decode("utf-8", errors="strict"), 0, ""


def discover_migrations(migrations_dir):
    found = []
    for entry in migrations_dir.iterdir():
        if not entry.is_file() or entry.suffix != ".sql":
            continue
        name = entry.name
        if "_" not in name:
            continue
        prefix, _ = name.split("_", 1)
        try:
            version = int(prefix)
        except ValueError:
            continue
        found.append((version, name, entry))
    if not found:
        raise ValueError("no versioned migrations discovered")
    found.sort(key=lambda item: item[0])
    for i in range(1, len(found)):
        if found[i - 1][0] == found[i][0]:
            raise ValueError(f"duplicate migration number {found[i][0]}")
    found.sort(key=lambda item: item[1].encode("utf-8"))
    return [(name, path) for _, name, path in found]


def compute_digest(repo_root, pg_ver, vec_ver, sorted_migrations):
    h = hashlib.sha256()
    h.update(b"momo-pg-clone-v1\0")
    h.update(f"server={pg_ver}|{vec_ver}\0seed=none\0verify=1\0".encode("utf-8"))

    roles_sql = repo_root / "infra" / "rust" / "sql" / "bootstrap_roles.sql"
    h.update(b"bootstrap_roles.sql\0")
    h.update(roles_sql.read_bytes())
    h.update(b"\0")

    for name, path in sorted_migrations:
        h.update(name.encode("utf-8"))
        h.update(b"\0")
        h.update(path.read_bytes())
        h.update(b"\0")

    return h.hexdigest()


def compute_migrate_script_hash(repo_root):
    migrate_sh = repo_root / "scripts" / "migrate.sh"
    return hashlib.sha256(migrate_sh.read_bytes()).hexdigest()


def split_strict_lf(stdout):
    if "\r" in stdout:
        return None
    body = stdout[:-1] if stdout.endswith("\n") else stdout
    if not body:
        return []
    return body.split("\n")


def parse_probe(stdout, expect_extra_meta=False):
    lines = split_strict_lf(stdout)
    if not lines or not lines[0].startswith("M|"):
        return None
    fields = lines[0][2:].split("\t")
    want = 6 if expect_extra_meta else 5
    if len(fields) != want:
        return None
    db_name, oid, cluster, pg_ver, vec_ver = fields[:5]
    if not (IDENT_RE.match(db_name) and DIGITS_RE.match(oid) and int(oid) > 0):
        return None
    if not (DIGITS_RE.match(cluster) and int(cluster) > 0):
        return None
    if not (DIGITS_RE.match(pg_ver) and vec_ver):
        return None
    versions = []
    for line in lines[1:]:
        if not line.startswith("H|"):
            return None
        hex_val = line[2:]
        if not HEX_EVEN_RE.match(hex_val):
            return None
        try:
            decoded = bytes.fromhex(hex_val).decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            return None
        if not decoded:
            return None
        versions.append(decoded)
    extra = fields[5] if expect_extra_meta else None
    return db_name, oid, cluster, pg_ver, vec_ver, versions, extra


def format_psql_err(prefix, rc, err):
    return f"{prefix} (psql rc={rc}: {err})" if err else f"{prefix} (psql rc={rc})"


def cmd_stamp(psql_bin, args):
    if len(args) != 3:
        fail("usage: stamp <repo_root> <db_url> <out_dir>")
    repo_root = Path(args[0])
    db_url = args[1]
    out_dir = Path(args[2])
    stamp_path = out_dir / "verified-clone.stamp"

    seed_mode = os.environ.get("MOMO_AGENT_SEED_MODE", "none")
    verify_check = os.environ.get("MIGRATE_IDEMPOTENCY_CHECK", "1")
    if seed_mode != "none" or verify_check != "1":
        if stamp_path.exists():
            stamp_path.unlink()
        return

    expected = discover_migrations(repo_root / "server" / "Migrations")
    expected_names = [name for name, _ in expected]

    stdout, rc, err = run_psql(psql_bin, db_url, PROBE_SQL)
    if stdout is None:
        fail(format_psql_err("stamp probe failed", rc, err))
    parsed = parse_probe(stdout, expect_extra_meta=False)
    if parsed is None:
        fail("stamp probe returned malformed metadata")
    _, oid, cluster, pg_ver, vec_ver, live_versions, _ = parsed
    if live_versions != expected_names:
        fail("stamp schema_migrations did not match discovered migration files")

    digest = compute_digest(repo_root, pg_ver, vec_ver, expected)
    migrate_sh_hash = compute_migrate_script_hash(repo_root)
    out_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".vc-stamp-", dir=str(out_dir))
    try:
        os.chmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(f"v1 {cluster} {oid} {digest} {migrate_sh_hash}\n")
        os.replace(tmp_name, stamp_path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def cmd_template(psql_bin, args):
    if len(args) != 4:
        fail("usage: template <repo_root> <db_url> <template_name> <out_dir>")
    repo_root = Path(args[0])
    db_url = args[1]
    template_name = args[2]
    out_dir = Path(args[3])
    stamp_path = out_dir / "verified-clone.stamp"

    if not stamp_path.is_file():
        print("[verified-clone] stamp file missing; falling back to normal path", file=sys.stderr)
        return
    if not IDENT_RE.match(template_name):
        print("[verified-clone] invalid template name; falling back to normal path", file=sys.stderr)
        return

    raw_stamp = stamp_path.read_text(encoding="utf-8").strip().split()
    if (
        len(raw_stamp) != 5
        or raw_stamp[0] != "v1"
        or not DIGITS_RE.match(raw_stamp[1])
        or not DIGITS_RE.match(raw_stamp[2])
        or not HEX64_RE.match(raw_stamp[3])
        or not HEX64_RE.match(raw_stamp[4])
    ):
        print("[verified-clone] malformed stamp; falling back to normal path", file=sys.stderr)
        return
    _, stamp_cluster, stamp_oid, stamp_digest, stamp_migrate_hash = raw_stamp

    # PostgreSQL casts boolean::text to 'true'/'false' (booltext), not 't'/'f'
    # (boolout). Emit explicit 'true'/'false' literals so SQL and parser cannot
    # diverge.
    sql = (
        "SELECT kind, val FROM ("
        "  SELECT 0 AS ord, 'M' AS kind,"
        "    current_database() || E'\\t' ||"
        "    (SELECT oid::text FROM pg_database WHERE datname = current_database()) || E'\\t' ||"
        "    (SELECT system_identifier::text FROM pg_control_system()) || E'\\t' ||"
        "    current_setting('server_version_num') || E'\\t' ||"
        "    COALESCE((SELECT default_version FROM pg_available_extensions WHERE name = 'vector'), '') || E'\\t' ||"
        f"    COALESCE((SELECT CASE WHEN datallowconn THEN 'true' ELSE 'false' END FROM pg_database WHERE datname = '{template_name}'), '') AS val"
        "  UNION ALL"
        "  SELECT 1 AS ord, 'H' AS kind, encode(convert_to(version, 'UTF8'), 'hex') AS val"
        "  FROM schema_migrations"
        ") t "
        "ORDER BY ord, val COLLATE \"C\";"
    )
    stdout, rc, err = run_psql(psql_bin, db_url, sql)
    if stdout is None:
        print(
            f"[verified-clone] {format_psql_err('template probe failed', rc, err)}; falling back to normal path",
            file=sys.stderr,
        )
        return
    parsed = parse_probe(stdout, expect_extra_meta=True)
    if parsed is None:
        print("[verified-clone] template metadata invalid; falling back to normal path", file=sys.stderr)
        return
    _, oid, cluster, pg_ver, vec_ver, live_versions, allow_conn = parsed
    if cluster != stamp_cluster or oid != stamp_oid:
        print("[verified-clone] source DB or cluster changed since setup; falling back", file=sys.stderr)
        return
    if allow_conn != "false":
        state = allow_conn if allow_conn in ("true", "false", "t", "f", "") else "<unexpected>"
        print(
            f"[verified-clone] template is not sealed (datallowconn={state!r}, expected 'false'); falling back",
            file=sys.stderr,
        )
        return

    expected = discover_migrations(repo_root / "server" / "Migrations")
    expected_names = [name for name, _ in expected]
    if live_versions != expected_names:
        print("[verified-clone] schema_migrations differs from disk; falling back", file=sys.stderr)
        return

    digest = compute_digest(repo_root, pg_ver, vec_ver, expected)
    migrate_sh_hash = compute_migrate_script_hash(repo_root)
    if digest != stamp_digest or migrate_sh_hash != stamp_migrate_hash:
        print("[verified-clone] input digest changed since setup; falling back", file=sys.stderr)
        return

    print(f"v1:{template_name}:{cluster}:{digest}")


def cmd_attest(psql_bin, args):
    if len(args) != 4:
        fail("usage: attest <admin_url> <clone_db> <expected_template> <template_token>")
    admin_url, clone_db, expected_tpl, token = args
    if not IDENT_RE.match(clone_db):
        fail("invalid clone db name")
    parts = token.split(":")
    if (
        len(parts) != 4
        or parts[0] != "v1"
        or parts[1] != expected_tpl
        or not DIGITS_RE.match(parts[2])
        or int(parts[2]) <= 0
        or not HEX64_RE.match(parts[3])
    ):
        fail("invalid template token")
    _, _, expected_cluster, digest = parts

    sql = (
        "SELECT oid::text || E'\\t' || "
        "(SELECT system_identifier::text FROM pg_control_system()) "
        f"FROM pg_database WHERE datname = '{clone_db}';"
    )
    stdout, rc, err = run_psql(psql_bin, admin_url, sql)
    if stdout is None:
        fail(format_psql_err("clone oid lookup failed", rc, err))
    lines = split_strict_lf(stdout)
    if not lines or len(lines) != 1 or "\t" not in lines[0]:
        fail("clone oid lookup returned unexpected rows")
    clone_oid, live_cluster = lines[0].split("\t", 1)
    if not (DIGITS_RE.match(clone_oid) and int(clone_oid) > 0):
        fail("clone oid was not a positive integer")
    if live_cluster != expected_cluster:
        fail("clone cluster mismatch")

    print(f"v1:db={clone_db}:oid={clone_oid}:cluster={expected_cluster}:digest={digest}")


subcmd = sys.argv[1]
psql_bin = sys.argv[2]
rest = sys.argv[3:]
if subcmd == "stamp":
    cmd_stamp(psql_bin, rest)
elif subcmd == "template":
    cmd_template(psql_bin, rest)
elif subcmd == "attest":
    cmd_attest(psql_bin, rest)
else:
    fail(f"unknown subcommand: {subcmd}")
PY
