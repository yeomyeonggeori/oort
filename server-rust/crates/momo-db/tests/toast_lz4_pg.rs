//! #7339 — TOAST `lz4` compression for `message.body`, `message.props`, and `outbox.payload`.
//!
//! Covers:
//! - Static contract check on the migration SQL and `schema_v0.sql`.
//! - Isolated PG18 verification (`#[ignore]`, requires superuser `DATABASE_URL` and `psql`/
//!   `pg_dump`/`pg_restore`):
//!   1. ADR no-amendment boundary (identical columns/constraints/policies), no table rewrite
//!      (`pg_relation_filenode` unchanged for heap + TOAST), `attcompression = 'l'`,
//!      `default_toast_compression = 'pglz'` mixed pre/post 8KB reads, and rollback-to-`pglz`
//!      retention of existing `lz4` datums.
//!   2. `lock_timeout` failure + single-transaction atomicity under `message` and `outbox` locks,
//!      then clean retry after unlock.
//!   3. Unsupported-`lz4` branch simulation: exit 0, exact single `NOTICE` line, columns unchanged.
//!   4. Full-migrations dump/restore (`pg_dump -Fc` and `pg_dump -Fc --no-toast-compression`).
//!   5. Fresh DB first apply + existing DB upgrade apply + runner idempotency.
//!   6. 1,000-row (8KB / 64KB) `pglz` vs `lz4` write/read CPU, elapsed time, and table size
//!      measurement (`-- --ignored --nocapture`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use momo_db::migrate::{default_migrations_dir, discover_migrations, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_test_support::{database_url, resolve_psql, test_lock};
use uuid::Uuid;

const MIGRATION_SUFFIX: &str = "_message_outbox_toast_lz4.sql";
const MIGRATION_ENV_OVERRIDE: &str = "MOMO_TOAST_LZ4_MIGRATION";
const SUPPORT_CHECK_EXPR: &str = "'lz4' = ANY(enumvals)";

fn repo_root() -> PathBuf {
    PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."))
}

fn resolve_toast_lz4_migration_path() -> PathBuf {
    if let Ok(path) = std::env::var(MIGRATION_ENV_OVERRIDE) {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            assert!(
                p.is_file(),
                "{MIGRATION_ENV_OVERRIDE} points to missing file: {}",
                p.display()
            );
            return p;
        }
    }

    let dir = default_migrations_dir();
    let mut matches: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap_or_else(|err| panic!("read {}: {err}", dir.display()))
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| name.ends_with(MIGRATION_SUFFIX))
        })
        .collect();
    matches.sort();
    assert_eq!(
        matches.len(),
        1,
        "expected exactly one *{MIGRATION_SUFFIX} migration under {}, found {:?}",
        dir.display(),
        matches
    );
    matches.remove(0)
}

fn parse_migration_version(path: &Path) -> i64 {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .expect("UTF-8 migration filename");
    let (prefix, _) = name
        .split_once('_')
        .unwrap_or_else(|| panic!("migration filename lacks NNN_ prefix: {name}"));
    prefix
        .parse::<i64>()
        .unwrap_or_else(|err| panic!("invalid migration number in {name}: {err}"))
}

fn strip_sql_line_comments(sql: &str) -> String {
    sql.lines()
        .map(|line| line.split("--").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Replace the database path segment in a `postgres://` or `postgresql://` URL,
/// preserving credentials, host/port, and any `?query` parameters.
fn replace_database_in_url(url: &str, new_db: &str) -> String {
    let (without_query, query_part) = match url.find('?') {
        Some(idx) => (&url[..idx], &url[idx..]),
        None => (url, ""),
    };
    let scheme_end = without_query
        .find("://")
        .map(|idx| idx + 3)
        .unwrap_or_else(|| panic!("DATABASE_URL must be a postgres:// URI"));
    let path_start = without_query[scheme_end..]
        .find('/')
        .map(|rel| scheme_end + rel)
        .unwrap_or(without_query.len());
    format!("{}/{}{}", &without_query[..path_start], new_db, query_part)
}

fn resolve_pg_tool(name: &str) -> PathBuf {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for dir in [
        "/opt/homebrew/opt/libpq/bin",
        "/usr/local/opt/libpq/bin",
        "/usr/lib/postgresql/18/bin",
        "/usr/lib/postgresql/16/bin",
    ] {
        let candidate = Path::new(dir).join(name);
        if candidate.is_file() {
            return candidate;
        }
    }
    panic!("{name} client not found on PATH or standard libpq locations");
}

/// Parse Linux `/proc/<pid>/stat` and return `(utime_ticks, stime_ticks)`.
fn parse_proc_stat_cpu_ticks(stat_line: &str) -> Option<(u64, u64)> {
    let close_paren = stat_line.rfind(')')?;
    let after_comm = stat_line.get(close_paren + 1..)?.trim();
    // Fields after `(comm)`: index 0 = state (field 3), so utime (field 14) = 11, stime (field 15) = 12.
    let fields: Vec<&str> = after_comm.split_whitespace().collect();
    let utime = fields.get(11)?.parse::<u64>().ok()?;
    let stime = fields.get(12)?.parse::<u64>().ok()?;
    Some((utime, stime))
}

/// RAII guard for an isolated temporary PostgreSQL database created inside the test PG server.
struct TempDb {
    admin_url: String,
    name: String,
    url: String,
}

impl TempDb {
    fn create_empty(admin_url: &str, tag: &str) -> Self {
        let suffix = &Uuid::new_v4().simple().to_string()[..8];
        let name = format!("toast_lz4_{tag}_{suffix}");
        let sql = format!("CREATE DATABASE {name};");
        let output = Command::new(resolve_psql())
            .arg(admin_url)
            .args([
                "-v",
                "ON_ERROR_STOP=1",
                "--no-psqlrc",
                "--quiet",
                "-c",
                &sql,
            ])
            .output()
            .expect("spawn psql for CREATE DATABASE");
        assert!(
            output.status.success(),
            "CREATE DATABASE {name} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let url = replace_database_in_url(admin_url, &name);
        Self {
            admin_url: admin_url.to_string(),
            name,
            url,
        }
    }

    async fn pool(&self, max_conns: u32) -> PgPool {
        let opts: PgConnectOptions = self
            .url
            .parse()
            .unwrap_or_else(|err| panic!("parse temp DB URL: {err}"));
        PgPoolOptions::new()
            .max_connections(max_conns)
            .connect_with(opts)
            .await
            .unwrap_or_else(|err| panic!("connect temp DB {}: {err}", self.name))
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        let sql = format!("DROP DATABASE IF EXISTS {} WITH (FORCE);", self.name);
        let _ = Command::new(resolve_psql())
            .arg(&self.admin_url)
            .args([
                "-v",
                "ON_ERROR_STOP=1",
                "--no-psqlrc",
                "--quiet",
                "-c",
                &sql,
            ])
            .output();
    }
}

/// Apply every migration strictly earlier than `target_version` into `db_url` using a temporary
/// symlink directory so `server/Migrations/` is never mutated.
fn apply_migrations_before(db_url: &str, target_version: i64) -> usize {
    let dir = default_migrations_dir();
    let all = discover_migrations(&dir).expect("discover migrations");
    let pre: Vec<_> = all
        .into_iter()
        .filter(|m| m.version < target_version)
        .collect();
    assert!(
        !pre.is_empty(),
        "expected migrations prior to {target_version}"
    );

    let temp_dir = std::env::temp_dir().join(format!("momo-toast-pre-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&temp_dir).expect("create temp pre-migrations dir");

    #[cfg(unix)]
    for m in &pre {
        std::os::unix::fs::symlink(&m.path, temp_dir.join(&m.name))
            .unwrap_or_else(|err| panic!("symlink {}: {err}", m.name));
    }

    let report = run_migrations(db_url, &temp_dir, SeedMode::None);
    let _ = std::fs::remove_dir_all(&temp_dir);
    let report = report.expect("apply pre-migrations");
    assert_eq!(report.applied.len(), pre.len());
    report.applied.len()
}

/// Apply exactly the migration at `target_version` (everything earlier is already applied) the same
/// way [`apply_migrations_before`] does. The toast migration's own contract (AC 1 / AC 4: it changes
/// nothing about columns, constraints, policies or relation files) has to be measured on **that
/// migration alone**: migrations numbered after it are free to change `message` / `outbox` on their
/// own account (256 replaced `message_sent_via_ck`), and measuring across them blames the wrong one.
fn apply_migration_exactly(db_url: &str, target_version: i64) {
    let dir = default_migrations_dir();
    let only: Vec<_> = discover_migrations(&dir)
        .expect("discover migrations")
        .into_iter()
        .filter(|m| m.version == target_version)
        .collect();
    assert_eq!(
        only.len(),
        1,
        "exactly one migration numbered {target_version}"
    );

    let temp_dir = std::env::temp_dir().join(format!("momo-toast-one-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&temp_dir).expect("create temp single-migration dir");

    #[cfg(unix)]
    for m in &only {
        std::os::unix::fs::symlink(&m.path, temp_dir.join(&m.name))
            .unwrap_or_else(|err| panic!("symlink {}: {err}", m.name));
    }

    let report = run_migrations(db_url, &temp_dir, SeedMode::None);
    let _ = std::fs::remove_dir_all(&temp_dir);
    let report = report.expect("apply the toast lz4 migration alone");
    assert_eq!(report.applied.len(), 1);
}

fn run_psql_single_tx_file(db_url: &str, sql_file: &Path) -> std::process::Output {
    Command::new(resolve_psql())
        .arg(db_url)
        .args([
            "-v",
            "ON_ERROR_STOP=1",
            "--no-psqlrc",
            "--quiet",
            "--single-transaction",
            "-f",
        ])
        .arg(sql_file)
        .output()
        .unwrap_or_else(|err| panic!("spawn psql for {}: {err}", sql_file.display()))
}

async fn target_attcompression(pool: &PgPool) -> BTreeMap<String, String> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT c.relname::text || '.' || a.attname::text AS col,
                CASE a.attcompression
                  WHEN 'p'::\"char\" THEN 'p'
                  WHEN 'l'::\"char\" THEN 'l'
                  ELSE 'default'
                END AS comp
           FROM pg_catalog.pg_attribute a
           JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND NOT a.attisdropped
            AND ((c.relname = 'message' AND a.attname IN ('body', 'props'))
              OR (c.relname = 'outbox' AND a.attname = 'payload'))
          ORDER BY col",
    )
    .fetch_all(pool)
    .await
    .expect("query attcompression");
    assert_eq!(rows.len(), 3, "expected 3 target columns, got {rows:?}");
    rows.into_iter().collect()
}

#[derive(Debug, PartialEq, Eq)]
struct SchemaSnapshot {
    columns: Vec<(String, i16, String, String, bool, String, String)>,
    constraints: Vec<(String, String, String, String)>,
    policies: Vec<(String, String, String, String, String, String, String)>,
}

async fn capture_schema_snapshot(pool: &PgPool) -> SchemaSnapshot {
    // Compare every column attribute except `attcompression`.
    let columns: Vec<(String, i16, String, String, bool, String, String)> = sqlx::query_as(
        "SELECT c.relname::text,
                a.attnum,
                a.attname::text,
                pg_catalog.format_type(a.atttypid, a.atttypmod),
                a.attnotnull,
                a.attstorage::text,
                COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')
           FROM pg_catalog.pg_attribute a
           JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           LEFT JOIN pg_catalog.pg_attrdef d
             ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE n.nspname = 'public'
            AND c.relname IN ('message', 'outbox')
            AND a.attnum > 0
            AND NOT a.attisdropped
          ORDER BY c.relname, a.attnum",
    )
    .fetch_all(pool)
    .await
    .expect("snapshot columns");

    let constraints: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT c.relname::text,
                con.conname::text,
                con.contype::text,
                pg_catalog.pg_get_constraintdef(con.oid, true)
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname IN ('message', 'outbox')
          ORDER BY c.relname, con.conname",
    )
    .fetch_all(pool)
    .await
    .expect("snapshot constraints");

    let policies: Vec<(String, String, String, String, String, String, String)> = sqlx::query_as(
        "SELECT tablename::text,
                policyname::text,
                permissive::text,
                roles::text,
                cmd::text,
                COALESCE(qual, ''),
                COALESCE(with_check, '')
           FROM pg_catalog.pg_policies
          WHERE schemaname = 'public'
            AND tablename IN ('message', 'outbox')
          ORDER BY tablename, policyname",
    )
    .fetch_all(pool)
    .await
    .expect("snapshot pg_policies");

    assert!(!columns.is_empty());
    assert!(!constraints.is_empty());
    assert!(!policies.is_empty());
    SchemaSnapshot {
        columns,
        constraints,
        policies,
    }
}

async fn relation_and_toast_filenodes(pool: &PgPool) -> BTreeMap<String, (String, String)> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT c.relname::text,
                pg_catalog.pg_relation_filenode(c.oid)::text,
                pg_catalog.pg_relation_filenode(c.reltoastrelid)::text
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname IN ('message', 'outbox')
          ORDER BY c.relname",
    )
    .fetch_all(pool)
    .await
    .expect("query pg_relation_filenode");
    assert_eq!(rows.len(), 2);
    rows.into_iter()
        .map(|(name, heap, toast)| (name, (heap, toast)))
        .collect()
}

struct FixtureSpace {
    ws: Uuid,
    author: Uuid,
    channel: Uuid,
}

async fn seed_space(pool: &PgPool, tag: &str) -> FixtureSpace {
    let [ws, author, channel] = [(); 3].map(|_| Uuid::new_v4());
    let short = &ws.simple().to_string()[..8];
    sqlx::raw_sql(&format!(
        "INSERT INTO public.workspace (id, slug, name)
           VALUES ('{ws}', '{tag}-{short}', '{tag}');
         INSERT INTO public.member (id, workspace_id, kind, display_name, handle)
           VALUES ('{author}', '{ws}', 'human', 'tester', 'tester-{short}');
         INSERT INTO public.channel (id, workspace_id, kind, name, created_by)
           VALUES ('{channel}', '{ws}', 'public', 'toast-{short}', '{author}');
         INSERT INTO public.channel_seq (channel_id, workspace_id, last_seq)
           VALUES ('{channel}', '{ws}', 0);"
    ))
    .execute(pool)
    .await
    .expect("seed fixture space");
    FixtureSpace {
        ws,
        author,
        channel,
    }
}

/// Compressible ~8KB text payload (well above PostgreSQL's 2KB TOAST threshold).
fn compressible_text(tag: &str, target_bytes: usize) -> String {
    let unit = format!("oort-agent-response-{tag}-0123456789abcdef-structured-markdown-line\n");
    let repeats = (target_bytes / unit.len()) + 2;
    let mut out = String::with_capacity(unit.len() * repeats + 32);
    out.push_str(&format!("[{tag}:start]\n"));
    for _ in 0..repeats {
        out.push_str(&unit);
    }
    out.push_str(&format!("[{tag}:end]"));
    out
}

/// Compressible ~8KB+ JSON object representing tool results / outbox broadcast payload.
fn compressible_json(tag: &str, target_bytes: usize) -> serde_json::Value {
    let content = compressible_text(tag, target_bytes);
    serde_json::json!({
        "kind": "tool_result",
        "tag": tag,
        "output": content,
        "meta": {
            "source": "agent-worker",
            "status": "ok"
        }
    })
}

async fn insert_sample_pair_under_pglz_default(
    pool: &PgPool,
    space: &FixtureSpace,
    seq: i64,
    body: &str,
    props: &serde_json::Value,
    payload: &serde_json::Value,
) -> (Uuid, i64) {
    let mut tx = pool.begin().await.expect("begin tx");
    sqlx::query("SET LOCAL default_toast_compression = 'pglz'")
        .execute(&mut *tx)
        .await
        .expect("pin default_toast_compression = pglz");
    sqlx::query(&format!("SET LOCAL app.workspace_id = '{}'", space.ws))
        .execute(&mut *tx)
        .await
        .expect("set workspace_id");

    let msg_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO public.message
           (id, workspace_id, channel_id, seq, hlc_ts, hlc_count,
            author_member_id, type, state, body, props, client_msg_id)
         VALUES ($1, $2, $3, $4, $5, 0, $6, 'text', 'sent', $7, $8, $9)",
    )
    .bind(msg_id)
    .bind(space.ws)
    .bind(space.channel)
    .bind(seq)
    .bind(1_700_000_000_000_i64 + seq)
    .bind(space.author)
    .bind(body)
    .bind(props)
    .bind(Uuid::new_v4())
    .execute(&mut *tx)
    .await
    .expect("insert message sample");

    let outbox_id: i64 = sqlx::query_scalar(
        "INSERT INTO public.outbox (workspace_id, kind, method, payload)
         VALUES ($1, 'broadcast', 'publish', $2)
         RETURNING id",
    )
    .bind(space.ws)
    .bind(payload)
    .fetch_one(&mut *tx)
    .await
    .expect("insert outbox sample");

    tx.commit().await.expect("commit sample insert");
    (msg_id, outbox_id)
}

async fn read_message_row_and_compressions(
    pool: &PgPool,
    msg_id: Uuid,
) -> (String, serde_json::Value, Option<String>, Option<String>) {
    sqlx::query_as(
        "SELECT body,
                props,
                pg_catalog.pg_column_compression(body),
                pg_catalog.pg_column_compression(props)
           FROM public.message
          WHERE id = $1",
    )
    .bind(msg_id)
    .fetch_one(pool)
    .await
    .expect("read message sample")
}

async fn read_outbox_row_and_compression(
    pool: &PgPool,
    outbox_id: i64,
) -> (serde_json::Value, Option<String>) {
    sqlx::query_as(
        "SELECT payload,
                pg_catalog.pg_column_compression(payload)
           FROM public.outbox
          WHERE id = $1",
    )
    .bind(outbox_id)
    .fetch_one(pool)
    .await
    .expect("read outbox sample")
}

// ---------------------------------------------------------------------------
// Offline static contract & unit tests (no DB needed)
// ---------------------------------------------------------------------------

#[test]
fn replace_database_in_url_preserves_credentials_and_query() {
    assert_eq!(
        replace_database_in_url(
            "postgres://momo:secret@127.0.0.1:5432/momo?sslmode=disable",
            "toast_lz4_test"
        ),
        "postgres://momo:secret@127.0.0.1:5432/toast_lz4_test?sslmode=disable"
    );
    assert_eq!(
        replace_database_in_url("postgresql://u@localhost/olddb", "newdb"),
        "postgresql://u@localhost/newdb"
    );
}

#[test]
fn parse_proc_stat_cpu_ticks_handles_comm_with_spaces_and_parens() {
    let line = "12345 (postgres: momo (local)) S 1 2 3 4 5 6 7 8 9 10 42 17 0 0 20 0 1 0 99";
    assert_eq!(parse_proc_stat_cpu_ticks(line), Some((42, 17)));
}

#[test]
fn migration_sql_contract() {
    let mig_path = resolve_toast_lz4_migration_path();
    let raw = std::fs::read_to_string(&mig_path)
        .unwrap_or_else(|err| panic!("read {}: {err}", mig_path.display()));
    let first_line = raw.lines().next().unwrap_or("");
    assert!(
        first_line
            .strip_prefix("-- ")
            .is_some_and(|rest| rest.chars().any(char::is_alphabetic)),
        "first line must be a `-- ` summary comment"
    );

    let code = strip_sql_line_comments(&raw);
    let upper = code.to_ascii_uppercase();

    // Non-invasive capability check via pg_settings enumvals.
    assert!(
        code.contains("pg_catalog.pg_settings")
            && code.contains("default_toast_compression")
            && code.contains(SUPPORT_CHECK_EXPR),
        "migration must check lz4 support via pg_catalog.pg_settings default_toast_compression enumvals"
    );

    // Unsupported path emits a single NOTICE and returns cleanly.
    assert_eq!(
        upper.matches("RAISE NOTICE").count(),
        1,
        "migration must emit exactly one RAISE NOTICE when lz4 is unsupported"
    );

    // Explicit lock_timeout inside the single DO block.
    assert!(
        code.contains("lock_timeout"),
        "migration must set an explicit lock_timeout"
    );

    // Exact target columns only.
    assert!(code.contains("ALTER TABLE public.message"));
    assert!(code.contains("ALTER COLUMN body SET COMPRESSION lz4"));
    assert!(code.contains("ALTER COLUMN props SET COMPRESSION lz4"));
    assert!(code.contains("ALTER TABLE public.outbox"));
    assert!(code.contains("ALTER COLUMN payload SET COMPRESSION lz4"));

    // Must never swallow non-capability errors or rewrite existing rows or touch server GUCs.
    assert!(
        !upper.contains("EXCEPTION"),
        "migration must not swallow errors with an EXCEPTION handler"
    );
    assert!(
        !upper.contains("ALTER SYSTEM")
            && !upper.contains("ALTER DATABASE")
            && !upper.contains("VACUUM")
            && !upper.contains("CLUSTER"),
        "migration must not alter server/database settings or rewrite tables"
    );

    // schema_v0.sql stays untouched.
    let schema_v0 =
        std::fs::read_to_string(repo_root().join("schema_v0.sql")).expect("read schema_v0.sql");
    assert!(
        !schema_v0.to_ascii_lowercase().contains("compression"),
        "schema_v0.sql must remain untouched"
    );
}

// ---------------------------------------------------------------------------
// Isolated PostgreSQL 18 conformance tests
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn adr_boundary_no_rewrite_and_pglz_lz4_mixed_reads() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let mig_path = resolve_toast_lz4_migration_path();
    let mig_version = parse_migration_version(&mig_path);

    let db = TempDb::create_empty(&admin_url, "mixed");
    apply_migrations_before(&db.url, mig_version);
    let pool = db.pool(4).await;

    let before_schema = capture_schema_snapshot(&pool).await;
    let before_filenodes = relation_and_toast_filenodes(&pool).await;
    let before_comp = target_attcompression(&pool).await;
    assert_eq!(before_comp["message.body"], "default");
    assert_eq!(before_comp["message.props"], "default");
    assert_eq!(before_comp["outbox.payload"], "default");

    let space = seed_space(&pool, "mixed").await;
    let pre_body = compressible_text("pre-pglz-body", 8192);
    let pre_props = compressible_json("pre-pglz-props", 8192);
    let pre_payload = compressible_json("pre-pglz-payload", 8192);

    let (pre_msg_id, pre_outbox_id) = insert_sample_pair_under_pglz_default(
        &pool,
        &space,
        1,
        &pre_body,
        &pre_props,
        &pre_payload,
    )
    .await;

    let (got_body, got_props, body_c, props_c) =
        read_message_row_and_compressions(&pool, pre_msg_id).await;
    let (got_payload, payload_c) = read_outbox_row_and_compression(&pool, pre_outbox_id).await;
    assert_eq!(got_body, pre_body);
    assert_eq!(got_props, pre_props);
    assert_eq!(got_payload, pre_payload);
    assert_eq!(body_c.as_deref(), Some("pglz"));
    assert_eq!(props_c.as_deref(), Some("pglz"));
    assert_eq!(payload_c.as_deref(), Some("pglz"));

    // Apply the toast migration on its own first: AC 1 and AC 4 are claims about *this* migration.
    apply_migration_exactly(&db.url, mig_version);

    // AC 1: columns (excl. attcompression), constraints, and pg_policies stay identical.
    let after_schema = capture_schema_snapshot(&pool).await;
    assert_eq!(before_schema, after_schema);

    // AC 4: no table rewrite (heap + TOAST filenodes identical).
    let after_filenodes = relation_and_toast_filenodes(&pool).await;
    assert_eq!(before_filenodes, after_filenodes);

    // Then the rest of the history, so the later steps still run against the current schema.
    run_migrations(&db.url, &default_migrations_dir(), SeedMode::None)
        .expect("apply the migrations after the toast lz4 migration");

    // AC 5: pinned PG18 image sets attcompression = 'l' on all 3 columns.
    let after_comp = target_attcompression(&pool).await;
    assert_eq!(after_comp["message.body"], "l");
    assert_eq!(after_comp["message.props"], "l");
    assert_eq!(after_comp["outbox.payload"], "l");

    // AC 6: with default_toast_compression pinned to pglz, new 8KB values use lz4 while
    // pre-existing values remain pglz, and both read back verbatim.
    let post_body = compressible_text("post-lz4-body", 8192);
    let post_props = compressible_json("post-lz4-props", 8192);
    let post_payload = compressible_json("post-lz4-payload", 8192);

    let (post_msg_id, post_outbox_id) = insert_sample_pair_under_pglz_default(
        &pool,
        &space,
        2,
        &post_body,
        &post_props,
        &post_payload,
    )
    .await;

    let (got_pre_body, got_pre_props, pre_bc, pre_pc) =
        read_message_row_and_compressions(&pool, pre_msg_id).await;
    let (got_pre_payload, pre_oc) = read_outbox_row_and_compression(&pool, pre_outbox_id).await;
    assert_eq!(got_pre_body, pre_body);
    assert_eq!(got_pre_props, pre_props);
    assert_eq!(got_pre_payload, pre_payload);
    assert_eq!(pre_bc.as_deref(), Some("pglz"));
    assert_eq!(pre_pc.as_deref(), Some("pglz"));
    assert_eq!(pre_oc.as_deref(), Some("pglz"));

    let (got_post_body, got_post_props, post_bc, post_pc) =
        read_message_row_and_compressions(&pool, post_msg_id).await;
    let (got_post_payload, post_oc) = read_outbox_row_and_compression(&pool, post_outbox_id).await;
    assert_eq!(got_post_body, post_body);
    assert_eq!(got_post_props, post_props);
    assert_eq!(got_post_payload, post_payload);
    assert_eq!(post_bc.as_deref(), Some("lz4"));
    assert_eq!(post_pc.as_deref(), Some("lz4"));
    assert_eq!(post_oc.as_deref(), Some("lz4"));

    // AC 9: reverting column compression back to pglz does NOT rewrite existing lz4 datums.
    sqlx::raw_sql(
        "ALTER TABLE public.message
           ALTER COLUMN body SET COMPRESSION pglz,
           ALTER COLUMN props SET COMPRESSION pglz;
         ALTER TABLE public.outbox
           ALTER COLUMN payload SET COMPRESSION pglz;",
    )
    .execute(&pool)
    .await
    .expect("revert columns to pglz");

    let reverted_comp = target_attcompression(&pool).await;
    assert_eq!(reverted_comp["message.body"], "p");
    assert_eq!(reverted_comp["message.props"], "p");
    assert_eq!(reverted_comp["outbox.payload"], "p");

    // Existing lz4 rows remain lz4 and readable verbatim.
    let (still_body, still_props, still_bc, still_pc) =
        read_message_row_and_compressions(&pool, post_msg_id).await;
    let (still_payload, still_oc) = read_outbox_row_and_compression(&pool, post_outbox_id).await;
    assert_eq!(still_body, post_body);
    assert_eq!(still_props, post_props);
    assert_eq!(still_payload, post_payload);
    assert_eq!(still_bc.as_deref(), Some("lz4"));
    assert_eq!(still_pc.as_deref(), Some("lz4"));
    assert_eq!(still_oc.as_deref(), Some("lz4"));

    // Newly written rows after revert use pglz.
    let rev_body = compressible_text("reverted-pglz-body", 8192);
    let rev_props = compressible_json("reverted-pglz-props", 8192);
    let rev_payload = compressible_json("reverted-pglz-payload", 8192);
    let (rev_msg_id, rev_outbox_id) = insert_sample_pair_under_pglz_default(
        &pool,
        &space,
        3,
        &rev_body,
        &rev_props,
        &rev_payload,
    )
    .await;
    let (_, _, rev_bc, rev_pc) = read_message_row_and_compressions(&pool, rev_msg_id).await;
    let (_, rev_oc) = read_outbox_row_and_compression(&pool, rev_outbox_id).await;
    assert_eq!(rev_bc.as_deref(), Some("pglz"));
    assert_eq!(rev_pc.as_deref(), Some("pglz"));
    assert_eq!(rev_oc.as_deref(), Some("pglz"));

    pool.close().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn lock_timeout_aborts_atomically_and_recovers_after_unlock() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let mig_path = resolve_toast_lz4_migration_path();
    let mig_version = parse_migration_version(&mig_path);

    let db = TempDb::create_empty(&admin_url, "lock");
    apply_migrations_before(&db.url, mig_version);
    let pool = db.pool(4).await;

    // 1) Hold ACCESS SHARE on `message` — migration must fail within lock_timeout and change 0 columns.
    {
        let mut blocker = pool.begin().await.expect("begin message blocker");
        let _: i64 = sqlx::query_scalar("SELECT count(*) FROM public.message")
            .fetch_one(&mut *blocker)
            .await
            .expect("acquire ACCESS SHARE on message");

        let started = Instant::now();
        let output = run_psql_single_tx_file(&db.url, &mig_path);
        let elapsed = started.elapsed();
        let stderr = String::from_utf8_lossy(&output.stderr);

        assert!(
            !output.status.success(),
            "migration must fail while message is locked"
        );
        assert!(
            stderr.to_ascii_lowercase().contains("lock timeout"),
            "expected lock timeout error, got stderr: {stderr}"
        );
        assert!(
            elapsed < Duration::from_secs(15),
            "lock timeout took too long: {elapsed:?}"
        );

        blocker.rollback().await.expect("release message lock");
    }
    let after_msg_lock = target_attcompression(&pool).await;
    assert_eq!(after_msg_lock["message.body"], "default");
    assert_eq!(after_msg_lock["message.props"], "default");
    assert_eq!(after_msg_lock["outbox.payload"], "default");

    // 2) Hold ACCESS SHARE on `outbox` — `ALTER TABLE public.message` runs first, then `outbox`
    // hits lock_timeout; the entire single transaction must roll back so `message` stays unchanged too.
    {
        let mut blocker = pool.begin().await.expect("begin outbox blocker");
        let _: i64 = sqlx::query_scalar("SELECT count(*) FROM public.outbox")
            .fetch_one(&mut *blocker)
            .await
            .expect("acquire ACCESS SHARE on outbox");

        let started = Instant::now();
        let output = run_psql_single_tx_file(&db.url, &mig_path);
        let elapsed = started.elapsed();
        let stderr = String::from_utf8_lossy(&output.stderr);

        assert!(
            !output.status.success(),
            "migration must fail while outbox is locked"
        );
        assert!(
            stderr.to_ascii_lowercase().contains("lock timeout"),
            "expected lock timeout error on outbox, got stderr: {stderr}"
        );
        assert!(
            elapsed < Duration::from_secs(15),
            "lock timeout on outbox took too long: {elapsed:?}"
        );

        blocker.rollback().await.expect("release outbox lock");
    }
    let after_outbox_lock = target_attcompression(&pool).await;
    assert_eq!(
        after_outbox_lock["message.body"], "default",
        "partial apply leaked message.body across rollback"
    );
    assert_eq!(
        after_outbox_lock["message.props"], "default",
        "partial apply leaked message.props across rollback"
    );
    assert_eq!(after_outbox_lock["outbox.payload"], "default");

    // 3) Once unlocked, retrying the migration succeeds and sets all 3 columns to lz4.
    let retry = run_psql_single_tx_file(&db.url, &mig_path);
    assert!(
        retry.status.success(),
        "retry after unlock failed: {}",
        String::from_utf8_lossy(&retry.stderr)
    );
    let after_retry = target_attcompression(&pool).await;
    assert_eq!(after_retry["message.body"], "l");
    assert_eq!(after_retry["message.props"], "l");
    assert_eq!(after_retry["outbox.payload"], "l");

    pool.close().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn unsupported_lz4_branch_skips_with_single_notice() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let mig_path = resolve_toast_lz4_migration_path();
    let mig_version = parse_migration_version(&mig_path);

    let raw_sql = std::fs::read_to_string(&mig_path).expect("read migration SQL");
    assert!(
        raw_sql.contains(SUPPORT_CHECK_EXPR),
        "migration SQL must contain capability check `{SUPPORT_CHECK_EXPR}`"
    );
    let patched_sql = raw_sql.replacen(SUPPORT_CHECK_EXPR, "false", 1);
    assert_ne!(patched_sql, raw_sql);

    let db = TempDb::create_empty(&admin_url, "nolz4");
    apply_migrations_before(&db.url, mig_version);
    let pool = db.pool(2).await;

    let tmp_sql =
        std::env::temp_dir().join(format!("momo-toast-nolz4-{}.sql", Uuid::new_v4().simple()));
    std::fs::write(&tmp_sql, patched_sql).expect("write patched no-lz4 SQL");
    let output = run_psql_single_tx_file(&db.url, &tmp_sql);
    let _ = std::fs::remove_file(&tmp_sql);

    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "unsupported lz4 branch must succeed, got stderr: {stderr}"
    );
    let notice_lines: Vec<&str> = stderr
        .lines()
        .filter(|line| line.contains("NOTICE:"))
        .collect();
    assert_eq!(
        notice_lines.len(),
        1,
        "expected exactly 1 NOTICE line, got {notice_lines:?} (full stderr: {stderr})"
    );
    assert!(
        notice_lines[0].to_ascii_lowercase().contains("lz4"),
        "NOTICE must mention lz4: {}",
        notice_lines[0]
    );

    let comp = target_attcompression(&pool).await;
    assert_eq!(comp["message.body"], "default");
    assert_eq!(comp["message.props"], "default");
    assert_eq!(comp["outbox.payload"], "default");

    pool.close().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn full_migrations_dump_restore_and_no_toast_compression() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let mig_path = resolve_toast_lz4_migration_path();
    let mig_version = parse_migration_version(&mig_path);

    let src_db = TempDb::create_empty(&admin_url, "dumpsrc");
    apply_migrations_before(&src_db.url, mig_version);
    let src_pool = src_db.pool(4).await;
    let space = seed_space(&src_pool, "dump").await;

    // Seed pre-migration pglz samples under explicit pglz default.
    let pre_body = compressible_text("dump-pre-pglz-body", 8192);
    let pre_props = compressible_json("dump-pre-pglz-props", 8192);
    let pre_payload = compressible_json("dump-pre-pglz-payload", 8192);
    let (pre_msg_id, pre_outbox_id) = insert_sample_pair_under_pglz_default(
        &src_pool,
        &space,
        1,
        &pre_body,
        &pre_props,
        &pre_payload,
    )
    .await;

    // Apply the remaining current migrations (including toast lz4).
    run_migrations(&src_db.url, &default_migrations_dir(), SeedMode::None)
        .expect("apply full migrations on dump source");

    // Seed post-migration lz4 samples (still with default_toast_compression=pglz).
    let post_body = compressible_text("dump-post-lz4-body", 8192);
    let post_props = compressible_json("dump-post-lz4-props", 8192);
    let post_payload = compressible_json("dump-post-lz4-payload", 8192);
    let (post_msg_id, post_outbox_id) = insert_sample_pair_under_pglz_default(
        &src_pool,
        &space,
        2,
        &post_body,
        &post_props,
        &post_payload,
    )
    .await;

    // Verify source really holds one pglz sample and one lz4 sample across all 3 columns.
    assert_eq!(
        read_message_row_and_compressions(&src_pool, pre_msg_id)
            .await
            .2
            .as_deref(),
        Some("pglz")
    );
    assert_eq!(
        read_message_row_and_compressions(&src_pool, post_msg_id)
            .await
            .2
            .as_deref(),
        Some("lz4")
    );
    assert_eq!(
        read_outbox_row_and_compression(&src_pool, pre_outbox_id)
            .await
            .1
            .as_deref(),
        Some("pglz")
    );
    assert_eq!(
        read_outbox_row_and_compression(&src_pool, post_outbox_id)
            .await
            .1
            .as_deref(),
        Some("lz4")
    );
    src_pool.close().await;

    let pg_dump = resolve_pg_tool("pg_dump");
    let pg_restore = resolve_pg_tool("pg_restore");
    let dump_dir =
        std::env::temp_dir().join(format!("momo-toast-dumps-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dump_dir).expect("create temp dump dir");
    let default_dump = dump_dir.join("default.dump");
    let portable_dump = dump_dir.join("no-toast-compression.dump");

    // 1) Default custom-format dump -> restore into fresh DB.
    let dump1 = Command::new(&pg_dump)
        .args(["-Fc", "-f"])
        .arg(&default_dump)
        .arg(&src_db.url)
        .output()
        .expect("run pg_dump -Fc");
    assert!(
        dump1.status.success(),
        "pg_dump -Fc failed: {}",
        String::from_utf8_lossy(&dump1.stderr)
    );

    let dst_default = TempDb::create_empty(&admin_url, "dumpdst1");
    let rest1 = Command::new(&pg_restore)
        .args(["--no-owner", "-d", &dst_default.url])
        .arg(&default_dump)
        .output()
        .expect("run pg_restore (default dump)");
    assert!(
        rest1.status.success(),
        "pg_restore (default) failed: {}",
        String::from_utf8_lossy(&rest1.stderr)
    );

    let dst1_pool = dst_default.pool(2).await;
    let dst1_comp = target_attcompression(&dst1_pool).await;
    assert_eq!(dst1_comp["message.body"], "l");
    assert_eq!(dst1_comp["message.props"], "l");
    assert_eq!(dst1_comp["outbox.payload"], "l");
    for (msg_id, exp_body, exp_props, outbox_id, exp_payload) in [
        (
            pre_msg_id,
            &pre_body,
            &pre_props,
            pre_outbox_id,
            &pre_payload,
        ),
        (
            post_msg_id,
            &post_body,
            &post_props,
            post_outbox_id,
            &post_payload,
        ),
    ] {
        let (b, p, _, _) = read_message_row_and_compressions(&dst1_pool, msg_id).await;
        let (o, _) = read_outbox_row_and_compression(&dst1_pool, outbox_id).await;
        assert_eq!(&b, exp_body);
        assert_eq!(&p, exp_props);
        assert_eq!(&o, exp_payload);
    }
    dst1_pool.close().await;

    // 2) Portable dump with --no-toast-compression -> omits COMPRESSION lz4 DDL and restores verbatim.
    let dump2 = Command::new(&pg_dump)
        .args(["-Fc", "--no-toast-compression", "-f"])
        .arg(&portable_dump)
        .arg(&src_db.url)
        .output()
        .expect("run pg_dump --no-toast-compression");
    assert!(
        dump2.status.success(),
        "pg_dump --no-toast-compression failed: {}",
        String::from_utf8_lossy(&dump2.stderr)
    );

    let sql1 = Command::new(&pg_restore)
        .args(["--schema-only", "-f", "-"])
        .arg(&default_dump)
        .output()
        .expect("inspect default dump DDL");
    assert!(sql1.status.success());
    assert!(
        String::from_utf8_lossy(&sql1.stdout)
            .to_ascii_lowercase()
            .contains("compression lz4"),
        "default dump DDL should carry COMPRESSION lz4"
    );

    let sql2 = Command::new(&pg_restore)
        .args(["--schema-only", "-f", "-"])
        .arg(&portable_dump)
        .output()
        .expect("inspect portable dump DDL");
    assert!(sql2.status.success());
    assert!(
        !String::from_utf8_lossy(&sql2.stdout)
            .to_ascii_lowercase()
            .contains("compression lz4"),
        "--no-toast-compression dump DDL must not contain COMPRESSION lz4"
    );

    let dst_portable = TempDb::create_empty(&admin_url, "dumpdst2");
    let rest2 = Command::new(&pg_restore)
        .args(["--no-owner", "-d", &dst_portable.url])
        .arg(&portable_dump)
        .output()
        .expect("run pg_restore (--no-toast-compression dump)");
    assert!(
        rest2.status.success(),
        "pg_restore (--no-toast-compression) failed: {}",
        String::from_utf8_lossy(&rest2.stderr)
    );

    let dst2_pool = dst_portable.pool(2).await;
    let dst2_comp = target_attcompression(&dst2_pool).await;
    assert_eq!(dst2_comp["message.body"], "default");
    assert_eq!(dst2_comp["message.props"], "default");
    assert_eq!(dst2_comp["outbox.payload"], "default");
    for (msg_id, exp_body, exp_props, outbox_id, exp_payload) in [
        (
            pre_msg_id,
            &pre_body,
            &pre_props,
            pre_outbox_id,
            &pre_payload,
        ),
        (
            post_msg_id,
            &post_body,
            &post_props,
            post_outbox_id,
            &post_payload,
        ),
    ] {
        let (b, p, _, _) = read_message_row_and_compressions(&dst2_pool, msg_id).await;
        let (o, _) = read_outbox_row_and_compression(&dst2_pool, outbox_id).await;
        assert_eq!(&b, exp_body);
        assert_eq!(&p, exp_props);
        assert_eq!(&o, exp_payload);
    }
    dst2_pool.close().await;

    let _ = std::fs::remove_dir_all(&dump_dir);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn fresh_db_and_existing_db_migration_idempotency() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let mig_path = resolve_toast_lz4_migration_path();
    let mig_version = parse_migration_version(&mig_path);
    let mig_name = mig_path
        .file_name()
        .and_then(|n| n.to_str())
        .expect("migration filename")
        .to_string();

    // 1) Fresh DB first apply + idempotent second pass.
    let fresh = TempDb::create_empty(&admin_url, "fresh");
    let first = run_migrations(&fresh.url, &default_migrations_dir(), SeedMode::None)
        .expect("fresh DB first apply");
    assert!(first.applied.contains(&mig_name));
    let second = run_migrations(&fresh.url, &default_migrations_dir(), SeedMode::None)
        .expect("fresh DB second pass");
    assert!(second.applied.is_empty());

    let fresh_pool = fresh.pool(2).await;
    let fresh_comp = target_attcompression(&fresh_pool).await;
    assert_eq!(fresh_comp["message.body"], "l");
    assert_eq!(fresh_comp["message.props"], "l");
    assert_eq!(fresh_comp["outbox.payload"], "l");
    fresh_pool.close().await;

    // 2) Existing DB upgrade apply + idempotent second pass.
    let existing = TempDb::create_empty(&admin_url, "existing");
    apply_migrations_before(&existing.url, mig_version);
    let upgrade = run_migrations(&existing.url, &default_migrations_dir(), SeedMode::None)
        .expect("existing DB upgrade apply");
    assert!(upgrade.applied.contains(&mig_name));
    let upgrade_second = run_migrations(&existing.url, &default_migrations_dir(), SeedMode::None)
        .expect("existing DB second pass");
    assert!(upgrade_second.applied.is_empty());

    let existing_pool = existing.pool(2).await;
    let existing_comp = target_attcompression(&existing_pool).await;
    assert_eq!(existing_comp["message.body"], "l");
    assert_eq!(existing_comp["message.props"], "l");
    assert_eq!(existing_comp["outbox.payload"], "l");
    existing_pool.close().await;
}

// ---------------------------------------------------------------------------
// Measurement helper for PR body (AC 10): 1,000 rows x (8KB, 64KB), pglz vs lz4
// ---------------------------------------------------------------------------

async fn read_backend_cpu_ms(conn: &mut sqlx::PgConnection) -> Option<f64> {
    let pid: i32 = sqlx::query_scalar("SELECT pg_catalog.pg_backend_pid()")
        .fetch_one(&mut *conn)
        .await
        .ok()?;
    sqlx::query("CREATE TEMP TABLE IF NOT EXISTS _bench_proc (line text)")
        .execute(&mut *conn)
        .await
        .ok()?;
    sqlx::query("TRUNCATE _bench_proc")
        .execute(&mut *conn)
        .await
        .ok()?;

    // Linux (Docker PG18): read /proc/<pid>/stat and CLK_TCK in one command.
    let cmd = format!("awk '{{print $0}}' /proc/{pid}/stat && getconf CLK_TCK");
    let copy_sql = format!(
        "COPY _bench_proc FROM PROGRAM '{}'",
        cmd.replace('\'', "''")
    );
    if sqlx::raw_sql(&copy_sql).execute(&mut *conn).await.is_ok() {
        let lines: Vec<String> = sqlx::query_scalar("SELECT line FROM _bench_proc")
            .fetch_all(&mut *conn)
            .await
            .ok()?;
        if lines.len() >= 2 {
            if let (Some((utime, stime)), Ok(clk_tck)) = (
                parse_proc_stat_cpu_ticks(&lines[0]),
                lines[1].trim().parse::<f64>(),
            ) {
                if clk_tck > 0.0 {
                    return Some(((utime + stime) as f64) * 1000.0 / clk_tck);
                }
            }
        }
    }
    None
}

struct BenchMetrics {
    write_elapsed_ms: f64,
    write_cpu_ms: Option<f64>,
    read_elapsed_ms: f64,
    read_cpu_ms: Option<f64>,
    message_total_bytes: i64,
    message_toast_bytes: i64,
    outbox_total_bytes: i64,
    outbox_toast_bytes: i64,
}

async fn run_one_benchmark(
    admin_url: &str,
    compression: &str,
    payload_bytes: usize,
) -> BenchMetrics {
    let db = TempDb::create_empty(admin_url, &format!("bench_{compression}_{payload_bytes}"));
    run_migrations(&db.url, &default_migrations_dir(), SeedMode::None)
        .expect("apply migrations for benchmark");
    let pool = db.pool(2).await;
    let space = seed_space(&pool, "bench").await;

    let mut conn = pool.acquire().await.expect("acquire single backend conn");
    sqlx::raw_sql(&format!(
        "ALTER TABLE public.message
           ALTER COLUMN body SET COMPRESSION {compression},
           ALTER COLUMN props SET COMPRESSION {compression};
         ALTER TABLE public.outbox
           ALTER COLUMN payload SET COMPRESSION {compression};"
    ))
    .execute(&mut *conn)
    .await
    .expect("set benchmark compression");

    let body_sample = compressible_text(&format!("bench-{payload_bytes}"), payload_bytes);
    let props_sample = compressible_json(&format!("bench-{payload_bytes}"), payload_bytes);
    let payload_sample = compressible_json(&format!("bench-outbox-{payload_bytes}"), payload_bytes);

    let cpu_before_write = read_backend_cpu_ms(&mut conn).await;
    let write_t0: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM pg_catalog.clock_timestamp())::double precision",
    )
    .fetch_one(&mut *conn)
    .await
    .expect("write t0");
    sqlx::query(
        "INSERT INTO public.message
           (workspace_id, channel_id, seq, hlc_ts, hlc_count,
            author_member_id, type, state, body, props)
         SELECT $1, $2, g, 1700000000000 + g, 0,
                $3, 'text', 'sent',
                $4 || ':' || g::text,
                jsonb_set($5, '{seq}', to_jsonb(g))
           FROM generate_series(1, 1000) AS g",
    )
    .bind(space.ws)
    .bind(space.channel)
    .bind(space.author)
    .bind(&body_sample)
    .bind(&props_sample)
    .execute(&mut *conn)
    .await
    .expect("benchmark write 1000 message rows");
    sqlx::query(
        "INSERT INTO public.outbox (workspace_id, kind, method, payload)
         SELECT $1, 'broadcast', 'publish',
                jsonb_set($2, '{seq}', to_jsonb(g))
           FROM generate_series(1, 1000) AS g",
    )
    .bind(space.ws)
    .bind(&payload_sample)
    .execute(&mut *conn)
    .await
    .expect("benchmark write 1000 outbox rows");
    let write_t1: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM pg_catalog.clock_timestamp())::double precision",
    )
    .fetch_one(&mut *conn)
    .await
    .expect("write t1");
    let write_elapsed_ms = (write_t1 - write_t0) * 1000.0;
    let cpu_after_write = read_backend_cpu_ms(&mut conn).await;

    // Verify all 1,000 rows actually used the expected TOAST compression method.
    let (msg_comp_count, out_comp_count): (i64, i64) = sqlx::query_as(
        "SELECT
           (SELECT count(*) FROM public.message
             WHERE pg_catalog.pg_column_compression(body) = $1
               AND pg_catalog.pg_column_compression(props) = $1),
           (SELECT count(*) FROM public.outbox
             WHERE pg_catalog.pg_column_compression(payload) = $1)",
    )
    .bind(compression)
    .fetch_one(&mut *conn)
    .await
    .expect("verify benchmark row compressions");
    assert_eq!(
        msg_comp_count, 1000,
        "message rows not compressed as {compression}"
    );
    assert_eq!(
        out_comp_count, 1000,
        "outbox rows not compressed as {compression}"
    );

    // Force full detoast on read: length(body) (char count) + length(props::text) + length(payload::text).
    let cpu_before_read = read_backend_cpu_ms(&mut conn).await;
    let read_t0: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM pg_catalog.clock_timestamp())::double precision",
    )
    .fetch_one(&mut *conn)
    .await
    .expect("read t0");
    let (msg_chars, out_chars): (i64, i64) = sqlx::query_as(
        "SELECT
           (SELECT (sum(length(body)) + sum(length(props::text)))::bigint FROM public.message),
           (SELECT sum(length(payload::text))::bigint FROM public.outbox)",
    )
    .fetch_one(&mut *conn)
    .await
    .expect("benchmark read 1000 rows");
    assert!(msg_chars > 0 && out_chars > 0);
    let read_t1: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM pg_catalog.clock_timestamp())::double precision",
    )
    .fetch_one(&mut *conn)
    .await
    .expect("read t1");
    let read_elapsed_ms = (read_t1 - read_t0) * 1000.0;
    let cpu_after_read = read_backend_cpu_ms(&mut conn).await;

    let (message_total_bytes, message_toast_bytes, outbox_total_bytes, outbox_toast_bytes): (
        i64,
        i64,
        i64,
        i64,
    ) = sqlx::query_as(
        "SELECT
           pg_catalog.pg_total_relation_size('public.message'::regclass),
           pg_catalog.pg_relation_size((SELECT reltoastrelid FROM pg_catalog.pg_class WHERE oid = 'public.message'::regclass)),
           pg_catalog.pg_total_relation_size('public.outbox'::regclass),
           pg_catalog.pg_relation_size((SELECT reltoastrelid FROM pg_catalog.pg_class WHERE oid = 'public.outbox'::regclass))",
    )
    .fetch_one(&mut *conn)
    .await
    .expect("query benchmark relation sizes");

    drop(conn);
    pool.close().await;

    BenchMetrics {
        write_elapsed_ms,
        write_cpu_ms: cpu_before_write.zip(cpu_after_write).map(|(a, b)| b - a),
        read_elapsed_ms,
        read_cpu_ms: cpu_before_read.zip(cpu_after_read).map(|(a, b)| b - a),
        message_total_bytes,
        message_toast_bytes,
        outbox_total_bytes,
        outbox_toast_bytes,
    }
}

fn fmt_cpu(v: Option<f64>) -> String {
    match v {
        Some(ms) => format!("{ms:.1} ms"),
        None => "N/A".to_string(),
    }
}

#[tokio::test]
#[ignore = "AC 10 benchmark — run with DATABASE_URL and `-- --ignored --nocapture`"]
async fn measure_toast_pglz_vs_lz4_1000_rows() {
    let _guard = test_lock().await;
    let admin_url = database_url();

    println!();
    println!("| 크기 | 방식 | 쓰기 경과 | 쓰기 백엔드 CPU | 읽기 경과 | 읽기 백엔드 CPU | message 전체(TOAST) | outbox 전체(TOAST) |");
    println!("|---|---|---:|---:|---:|---:|---:|---:|");

    for (label, bytes) in [("8KB", 8 * 1024), ("64KB", 64 * 1024)] {
        for comp in ["pglz", "lz4"] {
            let m = run_one_benchmark(&admin_url, comp, bytes).await;
            println!(
                "| {label} | `{comp}` | {:.1} ms | {} | {:.1} ms | {} | {} KB ({} KB) | {} KB ({} KB) |",
                m.write_elapsed_ms,
                fmt_cpu(m.write_cpu_ms),
                m.read_elapsed_ms,
                fmt_cpu(m.read_cpu_ms),
                m.message_total_bytes / 1024,
                m.message_toast_bytes / 1024,
                m.outbox_total_bytes / 1024,
                m.outbox_toast_bytes / 1024,
            );
        }
    }
    println!();
}
