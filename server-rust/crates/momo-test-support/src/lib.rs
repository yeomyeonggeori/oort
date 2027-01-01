//! Shared PostgreSQL test harness helpers for `server-rust` integration suites.
//!
//! This crate is `publish = false` and must only be referenced under `[dev-dependencies]`.
//! It centralizes the duplicated DB-level setup (`DATABASE_URL`, `psql` lookup,
//! migrations + `bootstrap_roles.sql`, role pools, and process-wide test lock)
//! while preserving the exact isolation behavior of the original per-file helpers:
//!
//! * [`ensure_schema_and_roles`] runs `momo_db::migrate::run_migrations` and
//!   `infra/rust/sql/bootstrap_roles.sql` via `psql` once per test binary (`Mutex<bool>`).
//! * [`ensure_schema_and_roles_pg_env`] does the same while passing `PGHOST`/`PGPORT`/
//!   `PGUSER`/`PGDATABASE` as flags and `PGPASSWORD` only via the child environment so
//!   passwords never appear in `psql`'s observable `argv`.
//! * Pool helpers default to `max_connections(8)` and expose `*_with_max` / `*_at`
//!   variants so suites that need a different pool size or URL keep it explicitly.
//! * Semantically different harnesses (e.g., `bootstrap_runtime_roles.sql` or custom
//!   pre-test table cleanup) stay explicit rather than being silently folded into the
//!   default helpers.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;

mod invite_shapes;
pub use invite_shapes::{
    invite_lookalikes, invite_placeholder, invite_shapes, invite_shapes_of, made_up_code,
    shapes_shown_by, shows_code, InviteShape,
};
mod verified_clone;
pub use verified_clone::VERIFIED_CLONE_ENV;

const HOMEBREW_PSQL_FALLBACKS: [&str; 2] = [
    "/opt/homebrew/opt/libpq/bin/psql",
    "/usr/local/opt/libpq/bin/psql",
];

/// Read `DATABASE_URL` pointing at an isolated pgvector/pg18 superuser database.
pub fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a pgvector/pg18 superuser DB")
}

/// Read a role password from `env_key`, falling back to `fallback` when unset.
pub fn role_password(env_key: &str, fallback: &str) -> String {
    std::env::var(env_key).unwrap_or_else(|_| fallback.to_string())
}

/// Password for the `momo_app` (NOSUPERUSER NOBYPASSRLS) runtime role.
pub fn momo_app_password() -> String {
    role_password("MOMO_APP_PASSWORD", "momo_app_dev_pw")
}

/// Password for the `momo_worker` (BYPASSRLS) runtime role.
pub fn momo_worker_password() -> String {
    role_password("MOMO_WORKER_PASSWORD", "momo_worker_dev_pw")
}

/// Password for the `momo_notifier` (BYPASSRLS) runtime role.
pub fn momo_notifier_password() -> String {
    role_password("MOMO_NOTIFIER_PASSWORD", "momo_notifier_dev_pw")
}

/// Password for the `momo_relay` (BYPASSRLS) runtime role.
pub fn momo_relay_password() -> String {
    role_password("MOMO_RELAY_PASSWORD", "momo_relay_dev_pw")
}

/// Canonical path to `infra/rust/sql/bootstrap_roles.sql`, resolved relative to this crate.
pub fn bootstrap_roles_path() -> PathBuf {
    PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_roles.sql"
    ))
}

fn find_psql(path_env: Option<&OsStr>, fallbacks: &[&str]) -> Option<PathBuf> {
    if let Some(paths) = path_env {
        for dir in std::env::split_paths(paths) {
            let candidate = dir.join("psql");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    for candidate in fallbacks {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

/// Locate the `psql` binary on `PATH` or the Homebrew libpq keg locations.
pub fn resolve_psql() -> PathBuf {
    find_psql(
        std::env::var_os("PATH").as_deref(),
        &HOMEBREW_PSQL_FALLBACKS,
    )
    .expect("psql client not found on PATH or Homebrew libpq locations")
}

/// Apply `infra/rust/sql/bootstrap_roles.sql` against `url` in a single `psql` transaction.
pub fn apply_bootstrap_roles_at(url: &str) {
    apply_sql_file_at(url, &bootstrap_roles_path());
}

/// Apply `infra/rust/sql/bootstrap_roles.sql` against `DATABASE_URL` in a single `psql` transaction.
pub fn apply_bootstrap_roles() {
    apply_bootstrap_roles_at(&database_url());
}

/// Apply an arbitrary SQL file against `url` via `psql` with
/// `-v ON_ERROR_STOP=1 --no-psqlrc --quiet --single-transaction`.
pub fn apply_sql_file_at(url: &str, sql_path: &Path) {
    let status = Command::new(resolve_psql())
        .arg(url)
        .args(["-v", "ON_ERROR_STOP=1"])
        .arg("--no-psqlrc")
        .arg("--quiet")
        .arg("--single-transaction")
        .arg("-f")
        .arg(sql_path)
        .status()
        .unwrap_or_else(|error| panic!("spawn psql for {}: {error}", sql_path.display()));
    assert!(status.success(), "{} failed to apply", sql_path.display());
}

/// Apply all migrations (`SeedMode::None`) and `bootstrap_roles.sql` against `url` without caching.
pub fn apply_schema_and_roles(url: &str) {
    run_migrations(url, &default_migrations_dir(), SeedMode::None).expect("apply all migrations");
    apply_bootstrap_roles_at(url);
}

/// Apply all migrations (`SeedMode::None`) and `bootstrap_roles.sql` once per test binary.
///
/// When [`VERIFIED_CLONE_ENV`] is set by a verified-clone runner, validates the
/// attestation, input digest, live cluster/OID, and full `schema_migrations`
/// filename set in a single `psql` invocation instead of probing each file
/// individually, then still applies `bootstrap_roles.sql`. Any mismatch or
/// query error panics (fail-closed). When unset, runs `run_migrations` as before.
pub fn ensure_schema_and_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().expect("schema lock");
    if *ready {
        return;
    }
    let verified = std::env::var(VERIFIED_CLONE_ENV).ok();
    verified_clone::ensure_schema_and_roles_url(
        &database_url(),
        verified.as_deref(),
        &default_migrations_dir(),
    );
    *ready = true;
}

fn required_pg_env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("set {name} for the isolated PG"))
}

/// Apply all migrations (`SeedMode::None`) and `bootstrap_roles.sql` once per test binary,
/// passing `PGHOST`/`PGPORT`/`PGUSER`/`PGDATABASE` as `psql` flags and `PGPASSWORD` only via
/// the child environment so passwords never appear in `psql`'s observable `argv`.
///
/// Supports the same fail-closed [`VERIFIED_CLONE_ENV`] single-probe check as
/// [`ensure_schema_and_roles`], additionally asserting that `PGHOST`/`PGPORT`/
/// `PGUSER`/`PGDATABASE` match `DATABASE_URL` and keeping `PGPASSWORD` out of
/// `psql`'s argv on both the probe and `bootstrap_roles.sql`.
pub fn ensure_schema_and_roles_pg_env() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().expect("schema setup mutex is healthy");
    if *ready {
        return;
    }
    let pg_env = verified_clone::PgEnvParams {
        host: required_pg_env("PGHOST"),
        port: required_pg_env("PGPORT"),
        user: required_pg_env("PGUSER"),
        database: required_pg_env("PGDATABASE"),
        password: required_pg_env("PGPASSWORD"),
    };
    let verified = std::env::var(VERIFIED_CLONE_ENV).ok();
    verified_clone::ensure_schema_and_roles_with_pg_env(
        &database_url(),
        &pg_env,
        verified.as_deref(),
        &default_migrations_dir(),
    );
    *ready = true;
}

/// Connect as the superuser named in `url` with `max_connections`.
pub async fn superuser_pool_at(url: &str, max_connections: u32) -> PgPool {
    PgPoolOptions::new()
        .max_connections(max_connections)
        .connect(url)
        .await
        .expect("connect to conformance DB as superuser")
}

/// Connect as the superuser named in `DATABASE_URL` with `max_connections`.
pub async fn superuser_pool_with_max(max_connections: u32) -> PgPool {
    superuser_pool_at(&database_url(), max_connections).await
}

/// 알림을 판정하는 거래는 공간 값을 세우고 시작해요(ADR-0241 5절). 시험이 알림 역할의 연결로 판정을 바로 부를 때 그 값을 세워요.
pub async fn bind_workspace(conn: &mut momo_db::PgConnection, workspace: impl std::fmt::Display) {
    sqlx::query("SELECT set_config('app.workspace_id', $1, false)")
        .bind(workspace.to_string())
        .execute(conn)
        .await
        .expect("bind the workspace");
}

/// Connect as the superuser named in `DATABASE_URL` with `max_connections(8)`.
pub async fn superuser_pool() -> PgPool {
    superuser_pool_with_max(8).await
}

/// Fallible connection as `username` with `password` against `url`.
pub async fn try_role_pool_at(
    url: &str,
    username: &str,
    password: &str,
    max_connections: u32,
) -> Result<PgPool, sqlx::Error> {
    let options: PgConnectOptions = url
        .parse()
        .expect("DATABASE_URL parses as a postgres connect string");
    PgPoolOptions::new()
        .max_connections(max_connections)
        .connect_with(options.username(username).password(password))
        .await
}

/// Fallible connection as `username` with `password` against `DATABASE_URL`.
pub async fn try_role_pool(
    username: &str,
    password: &str,
    max_connections: u32,
) -> Result<PgPool, sqlx::Error> {
    try_role_pool_at(&database_url(), username, password, max_connections).await
}

/// Connect as `username` with `password` against `url` with `max_connections`.
pub async fn role_pool_at(
    url: &str,
    username: &str,
    password: &str,
    max_connections: u32,
) -> PgPool {
    try_role_pool_at(url, username, password, max_connections)
        .await
        .unwrap_or_else(|error| {
            panic!("connect as {username} (run bootstrap_roles.sql first): {error}")
        })
}

/// Connect as `username` with `password` against `DATABASE_URL` with `max_connections`.
pub async fn role_pool_with_max(username: &str, password: &str, max_connections: u32) -> PgPool {
    role_pool_at(&database_url(), username, password, max_connections).await
}

/// Connect as `username` with `password` against `DATABASE_URL` with `max_connections(8)`.
pub async fn role_pool(username: &str, password: &str) -> PgPool {
    role_pool_with_max(username, password, 8).await
}

/// Connect as `momo_app` against `url` with `max_connections`.
pub async fn momo_app_pool_at(url: &str, max_connections: u32) -> PgPool {
    role_pool_at(url, "momo_app", &momo_app_password(), max_connections).await
}

/// Connect as `momo_app` against `DATABASE_URL` with `max_connections`.
pub async fn momo_app_pool_with_max(max_connections: u32) -> PgPool {
    role_pool_with_max("momo_app", &momo_app_password(), max_connections).await
}

/// Connect as `momo_app` against `DATABASE_URL` with `max_connections(8)`.
pub async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(8).await
}

/// Connect as `momo_worker` against `DATABASE_URL` with `max_connections`.
pub async fn momo_worker_pool_with_max(max_connections: u32) -> PgPool {
    role_pool_with_max("momo_worker", &momo_worker_password(), max_connections).await
}

/// Connect as `momo_worker` against `DATABASE_URL` with `max_connections(8)`.
pub async fn momo_worker_pool() -> PgPool {
    momo_worker_pool_with_max(8).await
}

/// Connect as `momo_notifier` against `DATABASE_URL` with `max_connections`.
pub async fn momo_notifier_pool_with_max(max_connections: u32) -> PgPool {
    role_pool_with_max("momo_notifier", &momo_notifier_password(), max_connections).await
}

/// Connect as `momo_notifier` against `DATABASE_URL` with `max_connections(8)`.
pub async fn momo_notifier_pool() -> PgPool {
    momo_notifier_pool_with_max(8).await
}

/// Connect as `momo_relay` against `DATABASE_URL` with `max_connections`.
pub async fn momo_relay_pool_with_max(max_connections: u32) -> PgPool {
    role_pool_with_max("momo_relay", &momo_relay_password(), max_connections).await
}

/// Connect as `momo_relay` against `DATABASE_URL` with `max_connections(8)`.
pub async fn momo_relay_pool() -> PgPool {
    momo_relay_pool_with_max(8).await
}

/// Process-wide async serialization lock shared by tests inside one integration test binary.
pub async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

/// #7353 (ADR-0196 증보 불변식 4 · ADR-0229 R55): allow `agent_member_id` to read team memory the
/// way a workspace admin does, so the worker's serving (`mem_run_team_memory_ok`) may load team
/// memory for its runs. The granter is the workspace's first active human owner/admin, or a new
/// active human admin when it has none (the grant guard trigger checks the granter). Re-granting
/// clears a revocation; the owner's opt-out is left as it is. Superuser pool only.
pub async fn grant_agent_team_memory(
    su: &PgPool,
    workspace_id: sqlx::types::Uuid,
    agent_member_id: sqlx::types::Uuid,
) {
    let existing: Option<sqlx::types::Uuid> = sqlx::query_scalar(
        "SELECT m.id FROM member m \
           JOIN workspace_membership wm ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 AND m.kind = 'human' AND m.status = 'active' \
            AND m.deleted_at IS NULL AND wm.role IN ('owner', 'admin') \
          ORDER BY m.created_at, m.id LIMIT 1",
    )
    .bind(workspace_id)
    .fetch_optional(su)
    .await
    .expect("look up a workspace admin");
    let admin = match existing {
        Some(admin) => admin,
        None => {
            let admin: sqlx::types::Uuid = sqlx::query_scalar(
                "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
                 VALUES (gen_random_uuid(), $1, 'human', 'active', 'team-memory-admin', \
                         'tm-admin-' || substr(md5(random()::text), 1, 12)) \
                 RETURNING id",
            )
            .bind(workspace_id)
            .fetch_one(su)
            .await
            .expect("team memory admin member");
            sqlx::query(
                "INSERT INTO workspace_membership (workspace_id, member_id, role) \
                 VALUES ($1, $2, 'admin'::membership_role)",
            )
            .bind(workspace_id)
            .bind(admin)
            .execute(su)
            .await
            .expect("team memory admin membership");
            admin
        }
    };
    sqlx::query(
        "INSERT INTO agent_team_memory_grant \
           (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
         VALUES ($1, $2, $3, clock_timestamp()) \
         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
           SET granted_by_member_id = EXCLUDED.granted_by_member_id, \
               granted_at = EXCLUDED.granted_at, \
               revoked_by_member_id = NULL, revoked_at = NULL, updated_at = now() \
         WHERE agent_team_memory_grant.revoked_at IS NOT NULL \
            OR agent_team_memory_grant.granted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(admin)
    .execute(su)
    .await
    .expect("grant agent team memory");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_roles_path_points_at_repo_sql() {
        let path = bootstrap_roles_path();
        assert!(
            path.is_file(),
            "expected bootstrap_roles.sql at {}",
            path.display()
        );
        assert!(path.ends_with("infra/rust/sql/bootstrap_roles.sql"));
    }

    #[test]
    fn find_psql_prefers_path_then_fallback() {
        let dir = std::env::temp_dir().join(format!(
            "momo-test-support-psql-check-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let fake_psql = dir.join("psql");
        std::fs::write(&fake_psql, b"").expect("create temp psql file");

        let joined = std::env::join_paths([&dir]).expect("join PATH");
        assert_eq!(find_psql(Some(&joined), &[]), Some(fake_psql.clone()));

        let fake_str = fake_psql.to_string_lossy().into_owned();
        assert_eq!(
            find_psql(None, &[fake_str.as_str()]),
            Some(fake_psql.clone())
        );
        assert_eq!(find_psql(None, &[]), None);

        let _ = std::fs::remove_file(&fake_psql);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn role_password_uses_fallback_when_env_absent() {
        assert_eq!(
            role_password("MOMO_TEST_SUPPORT_DEFINITELY_UNSET_ENV", "fallback_pw"),
            "fallback_pw"
        );
    }

    #[test]
    #[should_panic(expected = "set MOMO_TEST_SUPPORT_DEFINITELY_UNSET_PG_ENV for the isolated PG")]
    fn required_pg_env_panics_with_expected_message_when_unset() {
        let _ = required_pg_env("MOMO_TEST_SUPPORT_DEFINITELY_UNSET_PG_ENV");
    }

    #[tokio::test]
    async fn test_lock_acquires_and_releases() {
        let guard = test_lock().await;
        drop(guard);
        let _guard2 = test_lock().await;
    }
}
