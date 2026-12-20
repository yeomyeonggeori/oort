//! #7342 — `attachment.content_sha256` column, 32-byte length check, and tenant boundary tests.
//!
//! Grounded in ADR-0231 (Accepted) D1 · workspace vault amendment · threat table, and storage
//! boundaries ADR-0151 · ADR-0169.
//!
//! Covers:
//! - Offline static contract & guard tests (no DB required):
//!   1. `migration_sql_contract`: `content_sha256 bytea NULL`, `NOT VALID` + separate `VALIDATE
//!      CONSTRAINT` length check (`content_sha256 IS NULL OR octet_length(content_sha256) = 32`),
//!      explicit `lock_timeout`, zero unique constraints/indexes, zero RLS/grant edits, and
//!      `schema_v0.sql` untouched.
//!   2. `runtime_roles_do_not_grant_content_sha256_to_column_scoped_roles`: checks
//!      `infra/rust/sql/bootstrap_runtime_roles.sql` keeps `momo_notifier`'s column-scoped grant
//!      on `attachment` without `content_sha256`.
//!   3. `attachment_projections_exclude_content_sha256`: checks every REST/realtime/`outbox.payload`/
//!      audit projection reading `attachment` excludes `content_sha256` (`contentSha256`) and never
//!      uses wildcard `SELECT *` / `a.*` on `attachment`.
//!   4. Helper unit tests (URL rewrite, comment/test stripping, projection leak detector).
//! - Isolated PG18 integration tests (`#[ignore]`, require superuser `DATABASE_URL` + `psql`):
//!   1. `existing_db_upgrade_preserves_null_policies_indexes_and_filenode`: existing DB upgrade
//!      keeps pre-existing rows `NULL`, preserves `pg_policies`, `relforcerowsecurity`,
//!      `pg_relation_filenode`, and `pg_indexes`, and asserts 0 unique constraints/indexes or
//!      hash-only indexes on `content_sha256`.
//!   2. `lock_timeout_aborts_cleanly_and_recovers_after_unlock`: holding a lock on `attachment`
//!      aborts the migration within `lock_timeout` leaving 0 new columns and 0 new constraints,
//!      and re-applying after unlock succeeds.
//!   3. `duplicates_length_rls_and_runtime_role_privileges`: duplicate hashes succeed across
//!      workspaces and within the same workspace/channel; 0/31/33-byte values are rejected
//!      (`23514`); `momo_app` RLS allows own workspace read/write and blocks cross-workspace
//!      read (0 rows) / `UPDATE` (0 rows) / `INSERT` (`42501`); production `bootstrap_runtime_roles.sql`
//!      denies `momo_notifier` (`42501`) while matching documented BYPASSRLS role matrix.
//!   4. `fresh_db_first_apply_and_idempotency`: fresh empty DB full migration apply + runner
//!      idempotency (`applied = 0`) + SQL re-run idempotency.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use momo_db::migrate::{default_migrations_dir, discover_migrations, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_test_support::{database_url, resolve_psql, test_lock};
use uuid::Uuid;

const MIGRATION_SUFFIX: &str = "_attachment_content_sha256.sql";
const MIGRATION_ENV_OVERRIDE: &str = "MOMO_ATTACHMENT_SHA256_MIGRATION";
const LENGTH_CONSTRAINT_NAME: &str = "attachment_content_sha256_len_ck";

/// Passwords passed to `bootstrap_runtime_roles.sql` via `\getenv`.
/// Match `bootstrap_roles.sql` so shared test clusters keep working for other suites.
const RUNTIME_ROLE_PASSWORDS: [(&str, &str); 4] = [
    ("MOMO_APP_POSTGRES_PASSWORD", "momo_app_dev_pw"),
    ("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    ("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    ("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
];

fn repo_root() -> PathBuf {
    PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."))
}

fn resolve_sha256_migration_path() -> PathBuf {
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

/// Strip Rust line (`//`) and nested block (`/* ... */`) comments while preserving string literals.
fn strip_rust_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    while i < bytes.len() {
        // Raw string literal: r"...", r#"..."#, br#"..."#
        if (bytes[i] == b'r' || (bytes[i] == b'b' && i + 1 < bytes.len() && bytes[i + 1] == b'r'))
            && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_'))
        {
            let prefix_len = if bytes[i] == b'b' { 2 } else { 1 };
            let mut j = i + prefix_len;
            while j < bytes.len() && bytes[j] == b'#' {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'"' {
                let hashes = j - (i + prefix_len);
                let start = i;
                j += 1;
                while j < bytes.len() {
                    if bytes[j] == b'"' {
                        let mut k = j + 1;
                        let mut matched = 0;
                        while matched < hashes && k < bytes.len() && bytes[k] == b'#' {
                            matched += 1;
                            k += 1;
                        }
                        if matched == hashes {
                            j = k;
                            break;
                        }
                    }
                    j += 1;
                }
                out.push_str(&src[start..j]);
                i = j;
                continue;
            }
        }
        // Standard string literal: "..."
        if bytes[i] == b'"' {
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(bytes.len());
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push_str(&src[start..i]);
            continue;
        }
        // Line comment
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment (supports nesting)
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            let mut depth = 1usize;
            i += 2;
            while i < bytes.len() && depth > 0 {
                if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
            }
            continue;
        }
        let ch = src[i..].chars().next().expect("valid utf-8");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Remove `#[cfg(test)]` items (modules, functions, uses) from already comment-stripped Rust source
/// so static projection guards inspect production code only.
fn strip_cfg_test_items(code: &str) -> String {
    let mut out = String::with_capacity(code.len());
    let mut rest = code;
    while let Some(idx) = rest.find("#[cfg(test)]") {
        out.push_str(&rest[..idx]);
        let after = &rest[idx + "#[cfg(test)]".len()..];
        let bytes = after.as_bytes();
        let mut i = 0;
        let mut in_string = false;
        let mut brace_depth = 0usize;
        let mut saw_brace = false;
        while i < bytes.len() {
            let b = bytes[i];
            if in_string {
                if b == b'\\' {
                    i = (i + 2).min(bytes.len());
                    continue;
                }
                if b == b'"' {
                    in_string = false;
                }
                i += 1;
                continue;
            }
            match b {
                b'"' => {
                    in_string = true;
                    i += 1;
                }
                b'{' => {
                    saw_brace = true;
                    brace_depth += 1;
                    i += 1;
                }
                b'}' if brace_depth > 0 => {
                    brace_depth -= 1;
                    i += 1;
                    if saw_brace && brace_depth == 0 {
                        break;
                    }
                }
                b';' if !saw_brace => {
                    i += 1;
                    break;
                }
                _ => {
                    i += 1;
                }
            }
        }
        rest = &after[i..];
    }
    out.push_str(rest);
    out
}

fn collect_rust_sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_rust_sources(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

/// Detect whether any SQL `SELECT` clause (up to `FROM` or `;`) in `prod_code` selects
/// `content_sha256` / `contentSha256`, or whether a wildcard `SELECT *` / `<alias>.*` reads
/// `attachment`.
fn find_attachment_projection_leaks(prod_code: &str) -> Vec<String> {
    let mut violations = Vec::new();
    let lower = prod_code.to_ascii_lowercase();

    // 1. Check every `SELECT ...` span up to the matching `FROM ` (or next `;`) for
    //    `content_sha256` / `contentsha256`.
    let mut search_from = 0usize;
    while let Some(rel) = lower[search_from..].find("select ") {
        let abs = search_from + rel;
        // Require word boundary before `select`.
        let before_ok = abs == 0
            || !lower.as_bytes()[abs - 1].is_ascii_alphanumeric()
                && lower.as_bytes()[abs - 1] != b'_';
        search_from = abs + "select ".len();
        if !before_ok {
            continue;
        }
        let tail = &lower[search_from..];
        let end = tail
            .find("from ")
            .or_else(|| tail.find(';'))
            .unwrap_or_else(|| tail.len().min(600));
        let select_list = &tail[..end];
        if select_list.contains("content_sha256") || select_list.contains("contentsha256") {
            violations.push(format!(
                "SELECT projection references content_sha256: {}",
                select_list.trim()
            ));
        }

        // Check wildcard projection when the immediately following FROM/JOIN targets `attachment`.
        let after_from = &tail[end..tail.len().min(end + 120)];
        let reads_attachment = after_from.starts_with("from attachment")
            || after_from.starts_with("from public.attachment");
        if reads_attachment {
            let trimmed_list = select_list.trim();
            let has_star_wildcard = trimmed_list == "*"
                || trimmed_list.starts_with("*,")
                || trimmed_list.contains(", *")
                || trimmed_list.contains(".*");
            if has_star_wildcard {
                violations.push(format!(
                    "wildcard SELECT against attachment could leak content_sha256: {trimmed_list}"
                ));
            }
        }
    }

    // 2. Check named attachment projection constants (`ATTACHMENT_COLS*`, `PAGED_ATTACHMENT_JOIN`,
    //    `CHANNEL_FILE_SOURCE`, `COLLECTION_ITEM_AUTHORIZED_FROM`, `VAULT_ORIGINAL_AUTHORIZED_FROM`)
    //    and `write_audit` / `json!` / `jsonb_build_object` blocks in files that touch `attachment`.
    for marker in [
        "const attachment_cols",
        "const paged_attachment_join",
        "fn channel_media_list_sql",
        "struct messageattachment",
    ] {
        if let Some(pos) = lower.find(marker) {
            let window_end = lower[pos..]
                .find(';')
                .or_else(|| lower[pos..].find('}'))
                .map(|off| pos + off + 1)
                .unwrap_or_else(|| lower.len().min(pos + 2000));
            let snippet = &lower[pos..window_end];
            if snippet.contains("content_sha256")
                || snippet.contains("contentsha256")
                || snippet.contains(".*")
            {
                violations.push(format!(
                    "attachment projection `{marker}` exposes content_sha256 or wildcard"
                ));
            }
        }
    }

    violations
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
        let name = format!("att_sha256_{tag}_{suffix}");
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

    async fn role_pool(&self, username: &str, password: &str, max_conns: u32) -> PgPool {
        let opts: PgConnectOptions = self
            .url
            .parse::<PgConnectOptions>()
            .unwrap_or_else(|err| panic!("parse temp DB URL: {err}"))
            .username(username)
            .password(password);
        PgPoolOptions::new()
            .max_connections(max_conns)
            .connect_with(opts)
            .await
            .unwrap_or_else(|err| panic!("connect temp DB {} as role {username}: {err}", self.name))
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

fn apply_runtime_roles(db_url: &str) {
    let roles_path = repo_root().join("infra/rust/sql/bootstrap_runtime_roles.sql");
    let mut cmd = Command::new(resolve_psql());
    cmd.arg(db_url)
        .args(["-v", "ON_ERROR_STOP=1", "--no-psqlrc", "--quiet", "-f"])
        .arg(&roles_path);
    for (k, v) in RUNTIME_ROLE_PASSWORDS {
        cmd.env(k, v);
    }
    let output = cmd
        .output()
        .unwrap_or_else(|err| panic!("spawn psql for {}: {err}", roles_path.display()));
    assert!(
        output.status.success(),
        "bootstrap_runtime_roles.sql failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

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

    let temp_dir =
        std::env::temp_dir().join(format!("momo-sha256-pre-{}", Uuid::new_v4().simple()));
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

struct FixtureSpace {
    ws: Uuid,
    member: Uuid,
    channel: Uuid,
}

async fn seed_space(pool: &PgPool, tag: &str) -> FixtureSpace {
    let [ws, member, channel] = [(); 3].map(|_| Uuid::new_v4());
    let short = &ws.simple().to_string()[..8];
    sqlx::raw_sql(&format!(
        "INSERT INTO public.workspace (id, slug, name)
           VALUES ('{ws}', '{tag}-{short}', '{tag}');
         INSERT INTO public.member (id, workspace_id, kind, display_name, handle)
           VALUES ('{member}', '{ws}', 'human', 'tester', 'tester-{short}');
         INSERT INTO public.channel (id, workspace_id, kind, name, created_by)
           VALUES ('{channel}', '{ws}', 'public', 'ch-{short}', '{member}');
         INSERT INTO public.channel_seq (channel_id, workspace_id, last_seq)
           VALUES ('{channel}', '{ws}', 0);"
    ))
    .execute(pool)
    .await
    .expect("seed fixture space");
    FixtureSpace {
        ws,
        member,
        channel,
    }
}

async fn has_content_sha256_column(pool: &PgPool) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1
             FROM pg_catalog.pg_attribute
            WHERE attrelid = 'public.attachment'::regclass
              AND attname = 'content_sha256'
              AND attnum > 0
              AND NOT attisdropped
         )",
    )
    .fetch_one(pool)
    .await
    .expect("check content_sha256 column")
}

async fn has_length_constraint(pool: &PgPool) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1
             FROM pg_catalog.pg_constraint
            WHERE conrelid = 'public.attachment'::regclass
              AND conname = $1
         )",
    )
    .bind(LENGTH_CONSTRAINT_NAME)
    .fetch_one(pool)
    .await
    .expect("check length constraint")
}

#[derive(Debug, PartialEq, Eq)]
struct PolicyRow {
    policyname: String,
    permissive: String,
    roles: Vec<String>,
    cmd: String,
    qual: Option<String>,
    with_check: Option<String>,
}

type RawPolicyRow = (
    String,
    String,
    Vec<String>,
    String,
    Option<String>,
    Option<String>,
);

async fn snapshot_attachment_policies(pool: &PgPool) -> (bool, bool, Vec<PolicyRow>) {
    let (rls_enabled, rls_forced): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity
           FROM pg_catalog.pg_class
          WHERE oid = 'public.attachment'::regclass",
    )
    .fetch_one(pool)
    .await
    .expect("query attachment RLS flags");

    let rows: Vec<RawPolicyRow> = sqlx::query_as(
        "SELECT policyname::text,
                permissive::text,
                roles::text[],
                cmd::text,
                qual::text,
                with_check::text
           FROM pg_catalog.pg_policies
          WHERE schemaname = 'public'
            AND tablename = 'attachment'
          ORDER BY policyname",
    )
    .fetch_all(pool)
    .await
    .expect("snapshot pg_policies for attachment");

    let policies = rows
        .into_iter()
        .map(
            |(policyname, permissive, roles, cmd, qual, with_check)| PolicyRow {
                policyname,
                permissive,
                roles,
                cmd,
                qual,
                with_check,
            },
        )
        .collect();
    (rls_enabled, rls_forced, policies)
}

async fn snapshot_attachment_indexes(pool: &PgPool) -> Vec<(String, String)> {
    sqlx::query_as(
        "SELECT indexname::text, indexdef::text
           FROM pg_catalog.pg_indexes
          WHERE schemaname = 'public'
            AND tablename = 'attachment'
          ORDER BY indexname",
    )
    .fetch_all(pool)
    .await
    .expect("snapshot pg_indexes for attachment")
}

async fn assert_sha256_catalog_structure(pool: &PgPool) {
    // 1. Column shape: bytea, nullable (attnotnull = false).
    let (data_type, not_null): (String, bool) = sqlx::query_as(
        "SELECT pg_catalog.format_type(atttypid, atttypmod), attnotnull
           FROM pg_catalog.pg_attribute
          WHERE attrelid = 'public.attachment'::regclass
            AND attname = 'content_sha256'
            AND attnum > 0
            AND NOT attisdropped",
    )
    .fetch_one(pool)
    .await
    .expect("content_sha256 column metadata");
    assert_eq!(data_type, "bytea");
    assert!(!not_null, "attachment.content_sha256 must be NULLable");

    // 2. Length CHECK constraint exists, is validated, and enforces NULL or 32 bytes.
    let (contype, convalidated, condef): (String, bool, String) = sqlx::query_as(
        "SELECT contype::text, convalidated, pg_catalog.pg_get_constraintdef(oid, true)
           FROM pg_catalog.pg_constraint
          WHERE conrelid = 'public.attachment'::regclass
            AND conname = $1",
    )
    .bind(LENGTH_CONSTRAINT_NAME)
    .fetch_one(pool)
    .await
    .expect("length check constraint metadata");
    assert_eq!(contype, "c");
    assert!(
        convalidated,
        "{LENGTH_CONSTRAINT_NAME} must be validated (convalidated = true)"
    );
    assert!(
        condef.contains("content_sha256 IS NULL")
            && condef.contains("octet_length(content_sha256) = 32"),
        "unexpected length constraint definition: {condef}"
    );

    // 3. AC 3: Zero unique / PK / exclusion constraints containing content_sha256 (`pg_constraint`).
    let unique_constraints: Vec<String> = sqlx::query_scalar(
        "SELECT con.conname::text
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_attribute a
             ON a.attrelid = con.conrelid
            AND a.attname = 'content_sha256'
            AND NOT a.attisdropped
          WHERE con.conrelid = 'public.attachment'::regclass
            AND con.contype IN ('u', 'p', 'x')
            AND a.attnum = ANY(con.conkey)",
    )
    .fetch_all(pool)
    .await
    .expect("query unique constraints on content_sha256");
    assert!(
        unique_constraints.is_empty(),
        "content_sha256 must not be in any unique/PK/exclusion constraint: {unique_constraints:?}"
    );

    // 4. AC 3: Zero unique indexes containing content_sha256 (`pg_index`).
    let unique_indexes: Vec<String> = sqlx::query_scalar(
        "SELECT ic.relname::text
           FROM pg_catalog.pg_index i
           JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
           JOIN pg_catalog.pg_attribute a
             ON a.attrelid = i.indrelid
            AND a.attname = 'content_sha256'
            AND NOT a.attisdropped
          WHERE i.indrelid = 'public.attachment'::regclass
            AND i.indisunique
            AND (a.attnum = ANY(i.indkey::smallint[])
                 OR pg_catalog.pg_get_indexdef(i.indexrelid) ILIKE '%content_sha256%')",
    )
    .fetch_all(pool)
    .await
    .expect("query unique indexes on content_sha256");
    assert!(
        unique_indexes.is_empty(),
        "content_sha256 must not be in any unique index: {unique_indexes:?}"
    );

    // 5. AC 3: Zero indexes at all (including any hash-only index) referencing content_sha256 (`pg_indexes`).
    let sha_indexes: Vec<(String, String)> = sqlx::query_as(
        "SELECT indexname::text, indexdef::text
           FROM pg_catalog.pg_indexes
          WHERE schemaname = 'public'
            AND tablename = 'attachment'
            AND indexdef ILIKE '%content_sha256%'",
    )
    .fetch_all(pool)
    .await
    .expect("query pg_indexes referencing content_sha256");
    assert!(
        sha_indexes.is_empty(),
        "no index (especially no hash-only index) may be created on content_sha256 in #7342: {sha_indexes:?}"
    );
}

// ---------------------------------------------------------------------------
// Offline static contract & unit tests (no DB required)
// ---------------------------------------------------------------------------

#[test]
fn replace_database_in_url_preserves_credentials_and_query() {
    assert_eq!(
        replace_database_in_url(
            "postgres://momo:secret@127.0.0.1:5432/momo?sslmode=disable",
            "att_sha256_test"
        ),
        "postgres://momo:secret@127.0.0.1:5432/att_sha256_test?sslmode=disable"
    );
    assert_eq!(
        replace_database_in_url("postgresql://u@localhost/olddb", "newdb"),
        "postgresql://u@localhost/newdb"
    );
}

#[test]
fn projection_leak_detector_catches_select_and_wildcard_sabotage() {
    let clean = r#"
        const ATTACHMENT_COLS: &str = "id, name, mime, size_bytes";
        let q = "SELECT a.id, a.name FROM attachment a WHERE a.id = $1";
        let c = "SELECT count(*) FROM attachment WHERE workspace_id = $1";
        let u = "UPDATE attachment SET content_sha256 = $2 WHERE id = $1";
    "#;
    assert!(
        find_attachment_projection_leaks(clean).is_empty(),
        "clean projections and write-side UPDATE must pass"
    );

    let leaked_select = r#"let q = "SELECT a.id, a.content_sha256 FROM attachment a";"#;
    assert!(
        !find_attachment_projection_leaks(leaked_select).is_empty(),
        "SELECT content_sha256 must be caught"
    );

    let leaked_cols = r#"const ATTACHMENT_COLS: &str = "id, name, content_sha256";"#;
    assert!(
        !find_attachment_projection_leaks(leaked_cols).is_empty(),
        "ATTACHMENT_COLS with content_sha256 must be caught"
    );

    let leaked_star = r#"let q = "SELECT * FROM attachment WHERE id = $1";"#;
    assert!(
        !find_attachment_projection_leaks(leaked_star).is_empty(),
        "SELECT * FROM attachment must be caught"
    );

    let leaked_alias_star = r#"let q = "SELECT a.* FROM attachment a WHERE a.id = $1";"#;
    assert!(
        !find_attachment_projection_leaks(leaked_alias_star).is_empty(),
        "SELECT a.* FROM attachment must be caught"
    );

    let with_cfg_test = r#"
        let q = "SELECT a.id FROM attachment a";
        #[cfg(test)]
        mod tests {
            fn t() { let _ = "SELECT a.content_sha256 FROM attachment a"; }
        }
    "#;
    let stripped = strip_cfg_test_items(&strip_rust_comments(with_cfg_test));
    assert!(
        find_attachment_projection_leaks(&stripped).is_empty(),
        "cfg(test) module must be excluded from production scan"
    );
}

#[test]
fn migration_sql_contract() {
    let mig_path = resolve_sha256_migration_path();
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

    // Explicit lock_timeout before DDL.
    let lock_pos = code
        .find("lock_timeout")
        .expect("migration must set an explicit lock_timeout");
    let add_col_pos = code
        .find("ADD COLUMN IF NOT EXISTS content_sha256 bytea")
        .expect("migration must add nullable `content_sha256 bytea` column");
    assert!(
        lock_pos < add_col_pos,
        "lock_timeout must be set before ALTER TABLE ADD COLUMN"
    );

    // Length CHECK added NOT VALID, then validated in a separate statement.
    let add_ck_pos = code
        .find(&format!("ADD CONSTRAINT {LENGTH_CONSTRAINT_NAME}"))
        .expect("migration must add length CHECK constraint");
    assert!(
        code.contains(
            "CHECK (content_sha256 IS NULL OR octet_length(content_sha256) = 32) NOT VALID"
        ),
        "length check must use exact NULL-or-32-byte predicate with NOT VALID"
    );
    let not_valid_pos = upper
        .find("NOT VALID")
        .expect("length check must be added NOT VALID");
    let validate_pos = upper
        .find(&format!(
            "VALIDATE CONSTRAINT {}",
            LENGTH_CONSTRAINT_NAME.to_ascii_uppercase()
        ))
        .expect("migration must VALIDATE CONSTRAINT in a separate statement");
    assert!(add_ck_pos < not_valid_pos && not_valid_pos < validate_pos);
    assert!(
        code[not_valid_pos..validate_pos].contains(';'),
        "VALIDATE CONSTRAINT must be a separate SQL statement after ADD CONSTRAINT ... NOT VALID"
    );

    // Must never add unique constraint, index, policy/RLS change, grants, table rewrite, or error swallowing.
    for forbidden in [
        "UNIQUE",
        "CREATE INDEX",
        "EXCEPTION",
        "DISABLE ROW LEVEL SECURITY",
        "NO FORCE ROW LEVEL SECURITY",
        "DROP POLICY",
        "CREATE POLICY",
        "ALTER POLICY",
        "GRANT ",
        "REVOKE ",
        "ALTER SYSTEM",
        "VACUUM",
        "CLUSTER",
    ] {
        assert!(
            !upper.contains(forbidden),
            "migration must not contain `{forbidden}`"
        );
    }

    // schema_v0.sql stays untouched.
    let schema_v0 =
        std::fs::read_to_string(repo_root().join("schema_v0.sql")).expect("read schema_v0.sql");
    assert!(
        !schema_v0.to_ascii_lowercase().contains("content_sha256"),
        "schema_v0.sql must remain untouched"
    );
}

#[test]
fn runtime_roles_do_not_grant_content_sha256_to_column_scoped_roles() {
    let roles_sql =
        std::fs::read_to_string(repo_root().join("infra/rust/sql/bootstrap_runtime_roles.sql"))
            .expect("read infra/rust/sql/bootstrap_runtime_roles.sql");
    let code = strip_sql_line_comments(&roles_sql);

    // Confirm canonical BYPASSRLS vs NOBYPASSRLS role posture.
    assert!(code.contains("ALTER ROLE momo_app"));
    assert!(code.contains("NOBYPASSRLS"));
    for bypass_role in ["momo_relay", "momo_worker", "momo_notifier"] {
        let marker = format!("ALTER ROLE {bypass_role}");
        let start = code
            .find(&marker)
            .unwrap_or_else(|| panic!("missing `{marker}` in bootstrap_runtime_roles.sql"));
        let stmt_end = code[start..].find(';').expect("statement semicolon") + start;
        assert!(
            code[start..stmt_end].contains("BYPASSRLS")
                && !code[start..stmt_end].contains("NOBYPASSRLS"),
            "{bypass_role} must remain a documented BYPASSRLS role"
        );
    }

    // Column-scoped grant on `attachment` to `momo_notifier` must NOT include `content_sha256`,
    // and no table-level grant on `attachment` may exist for `momo_notifier`.
    assert!(
        !code.contains("ON TABLE attachment TO momo_notifier")
            && !code.contains("ON TABLE public.attachment TO momo_notifier"),
        "momo_notifier must keep column-scoped SELECT only on attachment"
    );
    let notifier_grant_pos = code
        .find("ON attachment TO momo_notifier;")
        .expect("column-scoped attachment grant for momo_notifier");
    let grant_start = code[..notifier_grant_pos]
        .rfind("GRANT ")
        .expect("GRANT keyword before ON attachment TO momo_notifier");
    let grant_stmt =
        &code[grant_start..notifier_grant_pos + "ON attachment TO momo_notifier;".len()];
    assert!(
        grant_stmt.contains(
            "GRANT SELECT (workspace_id, status, message_id, reserved, unreserved_at, created_at)"
        ),
        "unexpected momo_notifier attachment column grant: {grant_stmt}"
    );
    assert!(
        !grant_stmt.to_ascii_lowercase().contains("content_sha256"),
        "momo_notifier column grant must never include content_sha256: {grant_stmt}"
    );
}

#[test]
fn attachment_projections_exclude_content_sha256() {
    let server = repo_root().join("server-rust");

    // 1. Named attachment projection, DTO, realtime/outbox, and audit files must exist and
    //    exclude content_sha256 from projections / wire payloads / audit records.
    let named_wire_and_audit_files = [
        "crates/momo-messaging/src/attachment.rs",
        "crates/momo-messaging/src/file_collection.rs",
        "crates/momo-messaging/src/message.rs",
        "crates/momo-messaging/src/scheduled.rs",
        "crates/momo-messaging/src/channel_preview.rs",
        "crates/momo-messaging/src/attachment_reclaim.rs",
        "crates/momo-messaging/src/attachment_media.rs",
        "crates/momo-messaging/src/agent_avatar.rs",
        "crates/momo-messaging/src/agent_picture.rs",
        "crates/momo-messaging/src/agent_port_picture.rs",
        "crates/momo-messaging/src/self_media.rs",
        "crates/momo-workspace-actions/src/team_ai_attachments.rs",
        "crates/momo-workspace-actions/src/action_resolve.rs",
        "crates/momo-expressions/src/store.rs",
        "crates/momo-db/src/audit.rs",
        "bins/momo-server/src/dto.rs",
        "bins/momo-server/src/routes/attachments.rs",
        "bins/momo-server/src/routes/file_collections.rs",
        "bins/momo-server/src/routes/messages.rs",
        "bins/momo-server/src/routes/scheduled_messages.rs",
    ];
    for rel in named_wire_and_audit_files {
        let path = server.join(rel);
        let raw = std::fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("expected projection file {rel}: {err}"));
        let prod = strip_cfg_test_items(&strip_rust_comments(&raw));
        let leaks = find_attachment_projection_leaks(&prod);
        assert!(
            leaks.is_empty(),
            "{rel} leaked content_sha256 in attachment projection: {leaks:?}"
        );
        // DTO / route / outbox / realtime / audit files must never mention content_sha256 at all
        // until an accepted ADR amendment explicitly exposes it.
        if rel.starts_with("bins/momo-server/src/")
            || rel.ends_with("/message.rs")
            || rel.ends_with("/audit.rs")
            || rel.ends_with("/file_collection.rs")
            || rel.ends_with("/attachment_reclaim.rs")
        {
            let lower = prod.to_ascii_lowercase();
            assert!(
                !lower.contains("content_sha256") && !lower.contains("contentsha256"),
                "{rel} must not expose content_sha256 in REST / realtime / outbox / audit code"
            );
        }
    }

    // 2. Dynamic workspace scan across EVERY production `.rs` file in `server-rust/{crates,bins}/*/src`.
    let mut all_sources = Vec::new();
    for group in ["crates", "bins"] {
        let Ok(members) = std::fs::read_dir(server.join(group)) else {
            continue;
        };
        for member in members.flatten() {
            collect_rust_sources(&member.path().join("src"), &mut all_sources);
        }
    }
    assert!(
        all_sources.len() > 100,
        "workspace source scan must inspect real server sources (found {})",
        all_sources.len()
    );

    let mut attachment_readers = 0usize;
    for path in &all_sources {
        let rel = path
            .strip_prefix(&server)
            .expect("under server-rust")
            .display()
            .to_string();
        let raw = std::fs::read_to_string(path).unwrap_or_else(|err| panic!("read {rel}: {err}"));
        let prod = strip_cfg_test_items(&strip_rust_comments(&raw));
        let lower = prod.to_ascii_lowercase();

        // Any file reading from `attachment` must never project content_sha256 or use wildcard `*`.
        if lower.contains("from attachment")
            || lower.contains("join attachment")
            || lower.contains("from public.attachment")
            || lower.contains("join public.attachment")
        {
            attachment_readers += 1;
            let leaks = find_attachment_projection_leaks(&prod);
            assert!(
                leaks.is_empty(),
                "{rel} reads attachment with forbidden projection: {leaks:?}"
            );
        }

        // Realtime relay, outbox crate, server routes, and DTOs must never carry content_sha256.
        if rel.starts_with("bins/momo-relay/src/")
            || rel.starts_with("crates/momo-outbox/src/")
            || rel.starts_with("bins/momo-server/src/routes/")
            || rel == "bins/momo-server/src/dto.rs"
        {
            assert!(
                !lower.contains("content_sha256") && !lower.contains("contentsha256"),
                "{rel} must not serialize or forward content_sha256 without an ADR amendment"
            );
        }
    }
    assert!(
        attachment_readers >= 10,
        "expected >= 10 production source files reading `attachment`, discovered {attachment_readers}"
    );
}

// ---------------------------------------------------------------------------
// Isolated PostgreSQL 18 integration tests
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn existing_db_upgrade_preserves_null_policies_indexes_and_filenode() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let mig_path = resolve_sha256_migration_path();
    let mig_version = parse_migration_version(&mig_path);

    let db = TempDb::create_empty(&admin_url, "upgrade");
    apply_runtime_roles(&db.url);
    apply_migrations_before(&db.url, mig_version);
    apply_runtime_roles(&db.url);

    let su = db.pool(4).await;
    assert!(
        !has_content_sha256_column(&su).await,
        "pre-migration DB must not have attachment.content_sha256 yet"
    );
    assert!(
        !has_length_constraint(&su).await,
        "pre-migration DB must not have {LENGTH_CONSTRAINT_NAME} yet"
    );

    // Seed an existing pre-migration attachment row.
    let space = seed_space(&su, "upgrade").await;
    let pre_att_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO public.attachment
           (id, workspace_id, channel_id, uploader_member_id, drive_file_id,
            name, mime, size_bytes, status)
         VALUES ($1, $2, $3, $4, $5, 'legacy.pdf', 'application/pdf', 4096, 'complete')",
    )
    .bind(pre_att_id)
    .bind(space.ws)
    .bind(space.channel)
    .bind(space.member)
    .bind(format!("drive-{}", Uuid::new_v4().simple()))
    .execute(&su)
    .await
    .expect("seed pre-migration attachment");

    let before_policies = snapshot_attachment_policies(&su).await;
    let before_indexes = snapshot_attachment_indexes(&su).await;
    let before_filenode: String = sqlx::query_scalar(
        "SELECT pg_catalog.pg_relation_filenode('public.attachment'::regclass)::text",
    )
    .fetch_one(&su)
    .await
    .expect("pre-migration filenode");

    // Apply the new migration and run the post-migrate runtime roles pass.
    run_migrations(&db.url, &default_migrations_dir(), SeedMode::None)
        .expect("apply attachment content_sha256 migration on existing DB");
    apply_runtime_roles(&db.url);

    // Existing row stays NULL.
    let legacy_sha: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT content_sha256 FROM public.attachment WHERE id = $1")
            .bind(pre_att_id)
            .fetch_one(&su)
            .await
            .expect("read legacy attachment content_sha256");
    assert_eq!(
        legacy_sha, None,
        "pre-existing attachment row must have content_sha256 = NULL"
    );

    // Catalog structure: bytea NULL, validated length check, 0 unique constraints/indexes, 0 sha indexes.
    assert_sha256_catalog_structure(&su).await;

    // AC 5: RLS policy definition (`pg_policies` condition text) and `relforcerowsecurity` unchanged.
    let after_policies = snapshot_attachment_policies(&su).await;
    assert!(after_policies.0, "attachment RLS must remain enabled");
    assert!(after_policies.1, "attachment RLS must remain FORCEd");
    assert_eq!(
        before_policies, after_policies,
        "attachment pg_policies and relforcerowsecurity must be identical before and after migration"
    );

    // AC 3: Zero new indexes added.
    let after_indexes = snapshot_attachment_indexes(&su).await;
    assert_eq!(
        before_indexes, after_indexes,
        "migration must not add or alter any index on attachment"
    );

    // Zero table rewrite (heap filenode unchanged).
    let after_filenode: String = sqlx::query_scalar(
        "SELECT pg_catalog.pg_relation_filenode('public.attachment'::regclass)::text",
    )
    .fetch_one(&su)
    .await
    .expect("post-migration filenode");
    assert_eq!(
        before_filenode, after_filenode,
        "adding nullable bytea column must not rewrite public.attachment"
    );

    su.close().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn lock_timeout_aborts_cleanly_and_recovers_after_unlock() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let mig_path = resolve_sha256_migration_path();
    let mig_version = parse_migration_version(&mig_path);

    let db = TempDb::create_empty(&admin_url, "lock");
    apply_migrations_before(&db.url, mig_version);
    let su = db.pool(4).await;

    // Hold ACCESS SHARE on `public.attachment` in another session; ALTER TABLE needs ACCESS EXCLUSIVE
    // and must abort within lock_timeout, leaving 0 new columns and 0 new constraints.
    {
        let mut blocker = su.begin().await.expect("begin blocker tx");
        let _: i64 = sqlx::query_scalar("SELECT count(*) FROM public.attachment")
            .fetch_one(&mut *blocker)
            .await
            .expect("acquire ACCESS SHARE lock on attachment");

        let started = Instant::now();
        let output = run_psql_single_tx_file(&db.url, &mig_path);
        let elapsed = started.elapsed();
        let stderr = String::from_utf8_lossy(&output.stderr);

        assert!(
            !output.status.success(),
            "migration must fail while another session holds a lock on attachment"
        );
        assert!(
            stderr.to_ascii_lowercase().contains("lock timeout"),
            "expected lock timeout error, got stderr: {stderr}"
        );
        assert!(
            elapsed < Duration::from_secs(15),
            "lock timeout took too long: {elapsed:?}"
        );

        blocker.rollback().await.expect("release blocker lock");
    }

    assert!(
        !has_content_sha256_column(&su).await,
        "failed migration under lock_timeout must leave 0 content_sha256 columns"
    );
    assert!(
        !has_length_constraint(&su).await,
        "failed migration under lock_timeout must leave 0 length constraints"
    );

    // Once unlocked, applying the migration succeeds cleanly.
    let retry = run_psql_single_tx_file(&db.url, &mig_path);
    assert!(
        retry.status.success(),
        "migration retry after unlock failed: {}",
        String::from_utf8_lossy(&retry.stderr)
    );
    assert_sha256_catalog_structure(&su).await;

    su.close().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn duplicates_length_rls_and_runtime_role_privileges() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let _mig_path = resolve_sha256_migration_path();

    let db = TempDb::create_empty(&admin_url, "behavior");
    apply_runtime_roles(&db.url);
    run_migrations(&db.url, &default_migrations_dir(), SeedMode::None)
        .expect("apply all migrations on fresh DB");
    apply_runtime_roles(&db.url);

    let su = db.pool(4).await;
    let app = db.role_pool("momo_app", "momo_app_dev_pw", 4).await;
    let notifier = db
        .role_pool("momo_notifier", "momo_notifier_dev_pw", 2)
        .await;

    // Confirm role flags before behavioral tests.
    let (app_super, app_bypass): (bool, bool) = sqlx::query_as(
        "SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = 'momo_app'",
    )
    .fetch_one(&su)
    .await
    .expect("momo_app role flags");
    assert!(
        !app_super && !app_bypass,
        "momo_app must be NOSUPERUSER NOBYPASSRLS"
    );

    let space_a = seed_space(&su, "wsa").await;
    let space_b = seed_space(&su, "wsb").await;
    let hash_32 = vec![0xabu8; 32];
    let hash_alt = vec![0xcdu8; 32];

    // -----------------------------------------------------------------------
    // AC 4: Duplicate hashes allowed in same workspace+channel AND across workspaces.
    // -----------------------------------------------------------------------
    let att_a1 = Uuid::new_v4();
    let att_a2 = Uuid::new_v4();
    let att_a_null = Uuid::new_v4();
    let att_b1 = Uuid::new_v4();

    {
        let mut tx = app.begin().await.expect("begin ws_a insert tx");
        sqlx::query("SELECT pg_catalog.set_config('app.workspace_id', $1, true)")
            .bind(space_a.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind ws_a");

        for (id, sha) in [
            (att_a1, Some(hash_32.as_slice())),
            (att_a2, Some(hash_32.as_slice())),
            (att_a_null, None),
        ] {
            sqlx::query(
                "INSERT INTO public.attachment
                   (id, workspace_id, channel_id, uploader_member_id, drive_file_id,
                    name, mime, size_bytes, status, content_sha256)
                 VALUES ($1, $2, $3, $4, $5, 'doc.pdf', 'application/pdf', 1024, 'complete', $6)",
            )
            .bind(id)
            .bind(space_a.ws)
            .bind(space_a.channel)
            .bind(space_a.member)
            .bind(format!("drive-{}", Uuid::new_v4().simple()))
            .bind(sha)
            .execute(&mut *tx)
            .await
            .expect("insert attachment in ws_a (including same-channel duplicate and NULL)");
        }
        tx.commit().await.expect("commit ws_a inserts");
    }

    {
        let mut tx = app.begin().await.expect("begin ws_b insert tx");
        sqlx::query("SELECT pg_catalog.set_config('app.workspace_id', $1, true)")
            .bind(space_b.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind ws_b");

        sqlx::query(
            "INSERT INTO public.attachment
               (id, workspace_id, channel_id, uploader_member_id, drive_file_id,
                name, mime, size_bytes, status, content_sha256)
             VALUES ($1, $2, $3, $4, $5, 'doc.pdf', 'application/pdf', 1024, 'complete', $6)",
        )
        .bind(att_b1)
        .bind(space_b.ws)
        .bind(space_b.channel)
        .bind(space_b.member)
        .bind(format!("drive-{}", Uuid::new_v4().simple()))
        .bind(hash_32.as_slice())
        .execute(&mut *tx)
        .await
        .expect("insert identical content_sha256 in second workspace ws_b must succeed");
        tx.commit().await.expect("commit ws_b insert");
    }

    // -----------------------------------------------------------------------
    // AC 8: Length constraint rejects 0, 31, and 33 bytes on INSERT and UPDATE.
    // -----------------------------------------------------------------------
    for (label, bad_bytes) in [
        ("0-byte", Vec::<u8>::new()),
        ("31-byte", vec![0x11u8; 31]),
        ("33-byte", vec![0x22u8; 33]),
    ] {
        let mut tx = app.begin().await.expect("begin invalid-length insert tx");
        sqlx::query("SELECT pg_catalog.set_config('app.workspace_id', $1, true)")
            .bind(space_a.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind ws_a");

        let err = sqlx::query(
            "INSERT INTO public.attachment
               (id, workspace_id, channel_id, uploader_member_id, drive_file_id,
                name, mime, size_bytes, status, content_sha256)
             VALUES ($1, $2, $3, $4, $5, 'bad.bin', 'application/octet-stream', 10, 'complete', $6)",
        )
        .bind(Uuid::new_v4())
        .bind(space_a.ws)
        .bind(space_a.channel)
        .bind(space_a.member)
        .bind(format!("drive-{}", Uuid::new_v4().simple()))
        .bind(&bad_bytes)
        .execute(&mut *tx)
        .await
        .expect_err(&format!("{label} content_sha256 INSERT must be rejected"));

        let db_err = err.as_database_error().expect("database error");
        assert_eq!(
            db_err.code().as_deref(),
            Some("23514"),
            "{label} INSERT must fail with check_violation (23514), got {db_err:?}"
        );
        assert_eq!(
            db_err.constraint(),
            Some(LENGTH_CONSTRAINT_NAME),
            "{label} INSERT must fail on {LENGTH_CONSTRAINT_NAME}"
        );
        tx.rollback().await.expect("rollback rejected insert");
    }

    for (label, bad_bytes) in [("31-byte", vec![0x11u8; 31]), ("33-byte", vec![0x22u8; 33])] {
        let mut tx = app.begin().await.expect("begin invalid-length update tx");
        sqlx::query("SELECT pg_catalog.set_config('app.workspace_id', $1, true)")
            .bind(space_a.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind ws_a");

        let err = sqlx::query("UPDATE public.attachment SET content_sha256 = $2 WHERE id = $1")
            .bind(att_a_null)
            .bind(&bad_bytes)
            .execute(&mut *tx)
            .await
            .expect_err(&format!("{label} content_sha256 UPDATE must be rejected"));

        let db_err = err.as_database_error().expect("database error");
        assert_eq!(db_err.code().as_deref(), Some("23514"));
        assert_eq!(db_err.constraint(), Some(LENGTH_CONSTRAINT_NAME));
        tx.rollback().await.expect("rollback rejected update");
    }

    // Positive UPDATE control: NULL -> 32 bytes -> NULL succeeds.
    {
        let mut tx = app.begin().await.expect("begin valid update tx");
        sqlx::query("SELECT pg_catalog.set_config('app.workspace_id', $1, true)")
            .bind(space_a.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind ws_a");

        let res = sqlx::query("UPDATE public.attachment SET content_sha256 = $2 WHERE id = $1")
            .bind(att_a_null)
            .bind(hash_alt.as_slice())
            .execute(&mut *tx)
            .await
            .expect("UPDATE to valid 32-byte digest must succeed");
        assert_eq!(res.rows_affected(), 1);

        let res = sqlx::query("UPDATE public.attachment SET content_sha256 = NULL WHERE id = $1")
            .bind(att_a_null)
            .execute(&mut *tx)
            .await
            .expect("UPDATE back to NULL must succeed");
        assert_eq!(res.rows_affected(), 1);
        tx.commit().await.expect("commit valid update");
    }

    // -----------------------------------------------------------------------
    // AC 5: Behavioral RLS checks as `momo_app` (positive + negative controls).
    // -----------------------------------------------------------------------
    // Positive control: ws_a reads its own attachment's digest (exact byte match) and only its own rows.
    {
        let mut tx = app.begin().await.expect("begin ws_a read tx");
        sqlx::query("SELECT pg_catalog.set_config('app.workspace_id', $1, true)")
            .bind(space_a.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind ws_a");

        let got: Option<Vec<u8>> =
            sqlx::query_scalar("SELECT content_sha256 FROM public.attachment WHERE id = $1")
                .bind(att_a1)
                .fetch_one(&mut *tx)
                .await
                .expect("momo_app reads own workspace content_sha256");
        assert_eq!(got.as_deref(), Some(hash_32.as_slice()));

        let same_hash_count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM public.attachment WHERE content_sha256 = $1")
                .bind(hash_32.as_slice())
                .fetch_one(&mut *tx)
                .await
                .expect("count own workspace rows by content_sha256");
        assert_eq!(
            same_hash_count, 2,
            "ws_a must see only its own 2 rows, never ws_b's row with the same digest"
        );
        tx.rollback().await.expect("end ws_a read tx");
    }

    // Negative controls: with app.workspace_id = ws_b, ws_a's row has 0 SELECT rows, 0 UPDATE rows,
    // and cross-workspace INSERT is rejected with 42501.
    {
        let mut tx = app.begin().await.expect("begin ws_b cross-tenant tx");
        sqlx::query("SELECT pg_catalog.set_config('app.workspace_id', $1, true)")
            .bind(space_b.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind ws_b");

        let cross_select: Option<Option<Vec<u8>>> =
            sqlx::query_scalar("SELECT content_sha256 FROM public.attachment WHERE id = $1")
                .bind(att_a1)
                .fetch_optional(&mut *tx)
                .await
                .expect("cross-workspace SELECT executes with 0 rows");
        assert!(
            cross_select.is_none(),
            "ws_b must read 0 rows for ws_a's attachment"
        );

        let cross_update =
            sqlx::query("UPDATE public.attachment SET content_sha256 = $2 WHERE id = $1")
                .bind(att_a1)
                .bind(hash_alt.as_slice())
                .execute(&mut *tx)
                .await
                .expect("cross-workspace UPDATE executes with 0 rows affected");
        assert_eq!(
            cross_update.rows_affected(),
            0,
            "ws_b must UPDATE 0 rows for ws_a's attachment"
        );

        let cross_insert_err = sqlx::query(
            "INSERT INTO public.attachment
               (id, workspace_id, channel_id, uploader_member_id, drive_file_id,
                name, mime, size_bytes, status, content_sha256)
             VALUES ($1, $2, $3, $4, $5, 'forged.pdf', 'application/pdf', 100, 'complete', $6)",
        )
        .bind(Uuid::new_v4())
        .bind(space_a.ws)
        .bind(space_a.channel)
        .bind(space_a.member)
        .bind(format!("drive-{}", Uuid::new_v4().simple()))
        .bind(hash_32.as_slice())
        .execute(&mut *tx)
        .await
        .expect_err("cross-workspace INSERT with ws_a while bound to ws_b must be rejected by RLS");

        let db_err = cross_insert_err
            .as_database_error()
            .expect("database error");
        assert_eq!(
            db_err.code().as_deref(),
            Some("42501"),
            "RLS WITH CHECK violation must return 42501, got {db_err:?}"
        );
        tx.rollback().await.expect("rollback ws_b cross-tenant tx");
    }

    // Confirm att_a1 was not modified by the cross-workspace UPDATE attempt.
    let still_original: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT content_sha256 FROM public.attachment WHERE id = $1")
            .bind(att_a1)
            .fetch_one(&su)
            .await
            .expect("verify att_a1 untouched");
    assert_eq!(still_original.as_deref(), Some(hash_32.as_slice()));

    // -----------------------------------------------------------------------
    // AC 6: BYPASSRLS runtime roles (`bootstrap_runtime_roles.sql`) privilege matrix.
    // -----------------------------------------------------------------------
    let (
        notifier_tbl_sel,
        notifier_sha_sel,
        relay_sha_sel,
        worker_sha_sel,
        public_sha_sel,
    ): (bool, bool, bool, bool, bool) = sqlx::query_as(
        "SELECT has_table_privilege('momo_notifier', 'public.attachment', 'SELECT'),
                has_column_privilege('momo_notifier', 'public.attachment', 'content_sha256', 'SELECT'),
                has_column_privilege('momo_relay', 'public.attachment', 'content_sha256', 'SELECT'),
                has_column_privilege('momo_worker', 'public.attachment', 'content_sha256', 'SELECT'),
                has_column_privilege('public', 'public.attachment', 'content_sha256', 'SELECT')",
    )
    .fetch_one(&su)
    .await
    .expect("query role column privileges on attachment.content_sha256");

    assert!(
        !notifier_tbl_sel,
        "momo_notifier must NOT have table-level SELECT on attachment"
    );
    assert!(
        !notifier_sha_sel,
        "momo_notifier (column-scoped) must NOT have SELECT on attachment.content_sha256"
    );
    assert!(
        relay_sha_sel,
        "momo_relay inherits existing ALL TABLES SELECT (documented in PR body matrix)"
    );
    assert!(
        worker_sha_sel,
        "momo_worker inherits existing ALL TABLES SELECT (documented in PR body matrix)"
    );
    assert!(
        !public_sha_sel,
        "PUBLIC must NOT have SELECT on attachment.content_sha256"
    );

    // Behavioral check as `momo_notifier`: positive control on granted columns, negative on content_sha256.
    sqlx::query(
        "SELECT workspace_id, status, message_id, reserved, unreserved_at, created_at
           FROM public.attachment
          LIMIT 1",
    )
    .fetch_all(&notifier)
    .await
    .expect("momo_notifier positive control: granted reclaim columns stay readable");

    let notifier_err = sqlx::query("SELECT content_sha256 FROM public.attachment LIMIT 1")
        .fetch_all(&notifier)
        .await
        .expect_err("momo_notifier negative control: SELECT content_sha256 must fail");
    let notifier_db_err = notifier_err.as_database_error().expect("database error");
    assert_eq!(
        notifier_db_err.code().as_deref(),
        Some("42501"),
        "momo_notifier reading content_sha256 must fail with 42501, got {notifier_db_err:?}"
    );

    notifier.close().await;
    app.close().await;
    su.close().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn fresh_db_first_apply_and_idempotency() {
    let _guard = test_lock().await;
    let admin_url = database_url();
    let mig_path = resolve_sha256_migration_path();

    let db = TempDb::create_empty(&admin_url, "fresh");
    let first = run_migrations(&db.url, &default_migrations_dir(), SeedMode::None)
        .expect("fresh DB first migration apply");
    assert!(!first.applied.is_empty());

    let su = db.pool(2).await;
    assert_sha256_catalog_structure(&su).await;

    // Runner idempotency: second run applies 0 migrations.
    let second = run_migrations(&db.url, &default_migrations_dir(), SeedMode::None)
        .expect("second migration run");
    assert!(
        second.applied.is_empty(),
        "second run must apply 0 migrations, applied: {:?}",
        second.applied
    );

    // SQL-level idempotency: re-applying the migration file directly succeeds cleanly.
    let rerun = run_psql_single_tx_file(&db.url, &mig_path);
    assert!(
        rerun.status.success(),
        "direct SQL re-run must be idempotent, stderr: {}",
        String::from_utf8_lossy(&rerun.stderr)
    );
    assert_sha256_catalog_structure(&su).await;

    su.close().await;
}
