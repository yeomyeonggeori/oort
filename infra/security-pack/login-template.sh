# Sourced by the isolated PG runner. Only a fresh, seed=none setup may
# authorize the two nested login databases. Never use the live target as a source.
login_setup_key() {
  "$PSQL_BIN" "$DATABASE_URL" -XqAtw -v ON_ERROR_STOP=1 -c "
    SELECT concat_ws('_', system_identifier, d.oid)
    FROM pg_control_system(), pg_database d WHERE datname=current_database()
      AND NOT datistemplate AND datname <> 'postgres' AND datdba=current_user::regrole
      AND current_setting('server_version_num')::int / 10000 = 18
      AND ($1)"
}

login_input_hash() {
  python3 -I - "$1" "$2" <<'PY'
import hashlib, sys
from pathlib import Path
root = Path(sys.argv[1])
digest = hashlib.sha256((sys.argv[2] + "\0seed=none\0verify=1").encode())
for path in [root / "scripts/migrate.sh", root / "infra/rust/sql/bootstrap_roles.sql",
             *sorted((root / "server/Migrations").glob("*.sql"))]:
    digest.update(path.name.encode() + b"\0" + path.read_bytes() + b"\0")
print(digest.hexdigest())
PY
}

login_server() {
  "$PSQL_BIN" "$DATABASE_URL" -XqAtw -v ON_ERROR_STOP=1 -c "
    SELECT current_setting('server_version_num'), default_version
    FROM pg_available_extensions WHERE name='vector'"
}

login_template_id() {
  "$PSQL_BIN" "$1" -XqAtw -v ON_ERROR_STOP=1 -c "
    SELECT concat_ws('_', system_identifier, d.oid, d.xmin)
    FROM pg_control_system(), pg_database d
    WHERE datname='nt_template' AND NOT datallowconn AND NOT datistemplate
      AND datdba=current_user::regrole AND pg_stat_get_db_numbackends(d.oid)=0"
}

# Only the same source database that received a fresh setup can opt in.
login_bind_template() {
  local key
  key="$(login_setup_key true)" || return 1
  [[ "$key" =~ ^[0-9]+_[0-9]+$ && -f "$OUT/login-$key.sha256" ]] || return 0
  NIGHTLY_LOGIN_SETUP="$key:$(cat "$OUT/login-$key.sha256")" || return 1
  NIGHTLY_LOGIN_TEMPLATE_ID="$(login_template_id "$DATABASE_URL")" || return 1
  export NIGHTLY_LOGIN_SETUP NIGHTLY_LOGIN_TEMPLATE_ID
}

login_verify_template() {
  local key server digest actual
  local local_url='^postgres(ql)?://([^/@]+@)?(localhost|127[.]0[.]0[.]1|\[::1\])(:[0-9]+)?/[^/?]+([?]sslmode=disable)?$'
  [[ "$DATABASE_URL" =~ $local_url ]] || return 1
  key="$(login_setup_key true)" || return 1
  server="$(login_server)" || return 1
  digest="$(login_input_hash "$1" "$server")" || return 1
  actual="$(login_template_id "$DATABASE_URL")" || return 1
  [[ "$key" =~ ^[0-9]+_[0-9]+$ && "$actual" =~ ^[0-9]+_[0-9]+_[0-9]+$ &&
     "$actual" = "${NIGHTLY_LOGIN_TEMPLATE_ID:-}" && "$key:$digest" = "${NIGHTLY_LOGIN_SETUP:-}" &&
     "${MOMO_AGENT_SEED_MODE:-none}" = none && "${MIGRATE_IDEMPOTENCY_CHECK:-1}" = 1 ]]
}

login_check_clean() {
  local rows expected
  rows="$("$PSQL_BIN" "$DATABASE_URL" -XqAtw -v ON_ERROR_STOP=1 -c "
    SELECT version FROM public.schema_migrations
    WHERE (SELECT count(*)=1 AND bool_and(slug='demo') FROM public.workspace)
      AND (SELECT count(*)=1 AND bool_and(kind='human') FROM public.member)
      AND (SELECT count(*)=1 AND bool_and(email='demo@momo.local' AND password_hash IS NULL) FROM public.human)
      AND NOT EXISTS (SELECT FROM public.token)
      AND to_regclass('public.login6175_bcrypt_runs') IS NULL
      AND NOT EXISTS (SELECT FROM public.message)
      AND EXISTS (SELECT FROM pg_available_extensions WHERE name='vector' AND installed_version=default_version)
    ORDER BY version COLLATE \"C\"")" || return 1
  expected="$(cd "$1/server/Migrations" && printf '%s\n' *.sql | LC_ALL=C sort)" || return 1
  [ -n "$rows" ] && [ "$rows" = "$expected" ]
}

# A terminated test process cannot unwind. Only reap its tagged databases;
# a colliding or replaced database has a different OID or no matching tag.
login_reap_children() {
  "$PSQL_BIN" "$1" -XqAtw -v ON_ERROR_STOP=1 -v parent="$2" -f - <<'SQL'
SELECT format('DROP DATABASE %I', datname)
FROM pg_database
WHERE datname ~ '^login6175_(count|placeholder)_[0-9a-f]{32}$'
  AND datdba=current_user::regrole
  AND shobj_description(oid,'pg_database') = concat_ws(':','login6175',:'parent',oid)
\gexec
SQL
}
