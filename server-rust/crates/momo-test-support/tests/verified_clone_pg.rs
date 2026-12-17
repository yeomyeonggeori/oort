//! Isolated PostgreSQL integration proof for `momo-test-support` (#7605).
//!
//! Exercises both `ensure_schema_and_roles` and `ensure_schema_and_roles_pg_env`
//! against a live isolated PG18 + pgvector database (with or without
//! `MOMO_TEST_VERIFIED_CLONE`) and asserts:
//!  1. `schema_migrations` matches `discover_migrations(&default_migrations_dir())`
//!     by exact full filename set;
//!  2. `bootstrap_roles.sql` roles exist with their expected superuser/RLS flags;
//!  3. positive + negative tenant RLS isolation under `momo_app` (`NOBYPASSRLS`);
//!  4. negative write denial on `schema_migrations` for `momo_app`.

use momo_db::migrate::{default_migrations_dir, discover_migrations};
use momo_db::sqlx;
use momo_db::sqlx::types::Uuid;
use momo_test_support::{
    ensure_schema_and_roles, ensure_schema_and_roles_pg_env, momo_app_pool_with_max,
    superuser_pool_with_max, test_lock,
};

async fn assert_schema_and_role_boundaries() {
    let su = superuser_pool_with_max(4).await;

    // 1. Exact full-filename schema_migrations parity with disk.
    let mut expected: Vec<String> = discover_migrations(&default_migrations_dir())
        .expect("discover migrations")
        .into_iter()
        .map(|m| m.name)
        .collect();
    expected.sort();
    let live: Vec<String> =
        sqlx::query_scalar("SELECT version FROM schema_migrations ORDER BY version COLLATE \"C\"")
            .fetch_all(&su)
            .await
            .expect("read schema_migrations");
    assert_eq!(
        live, expected,
        "schema_migrations rows must match discovered filenames exactly"
    );

    // 2. Runtime roles from bootstrap_roles.sql exist with non-superuser / RLS flags.
    let roles: Vec<(String, bool, bool)> = sqlx::query_as(
        "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles \
         WHERE rolname IN ('momo_app', 'momo_worker', 'momo_relay', 'momo_notifier') \
         ORDER BY rolname",
    )
    .fetch_all(&su)
    .await
    .expect("query runtime roles");
    assert_eq!(roles.len(), 4, "all four runtime roles must exist");
    for (name, is_super, bypass_rls) in &roles {
        assert!(!is_super, "runtime role {name} must not be superuser");
        if name == "momo_app" {
            assert!(!bypass_rls, "momo_app must be NOBYPASSRLS");
        }
    }

    // 3. Tenant RLS positive + negative control under momo_app.
    let ws_a = Uuid::new_v4();
    let ws_b = Uuid::new_v4();
    let slug_a = format!("vc-a-{}", &ws_a.simple().to_string()[..12]);
    let slug_b = format!("vc-b-{}", &ws_b.simple().to_string()[..12]);
    for (ws, slug) in [(ws_a, &slug_a), (ws_b, &slug_b)] {
        sqlx::query("INSERT INTO workspace (id, name, slug) VALUES ($1, $2, $3)")
            .bind(ws)
            .bind(slug)
            .bind(slug)
            .execute(&su)
            .await
            .expect("insert fixture workspace");
    }

    let app = momo_app_pool_with_max(4).await;

    // Negative control: without app.workspace_id, momo_app sees neither workspace.
    let mut tx_none = app.begin().await.expect("begin tx without tenant");
    let visible_without_guc: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM workspace WHERE id = ANY($1)")
            .bind(&[ws_a, ws_b][..])
            .fetch_all(&mut *tx_none)
            .await
            .expect("query workspace without tenant GUC");
    tx_none.rollback().await.expect("rollback");
    assert!(
        visible_without_guc.is_empty(),
        "momo_app must see 0 workspaces without app.workspace_id, saw {visible_without_guc:?}"
    );

    // Positive + cross-tenant negative control: with app.workspace_id = ws_a,
    // momo_app sees ws_a and does not see ws_b.
    let mut tx_a = app.begin().await.expect("begin tx for ws_a");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws_a.to_string())
        .execute(&mut *tx_a)
        .await
        .expect("set app.workspace_id");
    let visible_for_a: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM workspace WHERE id = ANY($1)")
            .bind(&[ws_a, ws_b][..])
            .fetch_all(&mut *tx_a)
            .await
            .expect("query workspace for ws_a");
    tx_a.rollback().await.expect("rollback");
    assert_eq!(
        visible_for_a,
        vec![ws_a],
        "momo_app must see only its own workspace ws_a"
    );

    // 4. Negative + positive control: catalog-readonly-lockdown denies momo_app writes to
    //    schema_migrations with SQLSTATE 42501 (insufficient_privilege), while the exact same
    //    INSERT succeeds for superuser inside a rolled-back transaction.
    let write_err =
        sqlx::query("INSERT INTO schema_migrations (version) VALUES ('__momo_app_denied.sql')")
            .execute(&app)
            .await
            .expect_err("momo_app must be denied writes to schema_migrations");
    let sqlstate = write_err
        .as_database_error()
        .and_then(|db_err| db_err.code())
        .map(|code| code.into_owned());
    assert_eq!(
        sqlstate.as_deref(),
        Some("42501"),
        "expected SQLSTATE 42501 (insufficient_privilege) for momo_app write to schema_migrations, got: {write_err}"
    );
    let mut su_tx = su
        .begin()
        .await
        .expect("begin superuser control tx for schema_migrations write");
    let su_insert =
        sqlx::query("INSERT INTO schema_migrations (version) VALUES ('__momo_app_denied.sql')")
            .execute(&mut *su_tx)
            .await
            .expect("superuser must be allowed the same schema_migrations INSERT");
    assert_eq!(
        su_insert.rows_affected(),
        1,
        "superuser control INSERT must affect 1 row"
    );
    su_tx
        .rollback()
        .await
        .expect("rollback superuser control tx");

    // Cleanup fixtures.
    sqlx::query("DELETE FROM workspace WHERE id = ANY($1)")
        .bind(&[ws_a, ws_b][..])
        .execute(&su)
        .await
        .expect("cleanup fixture workspaces");
    app.close().await;
    su.close().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB"]
async fn ensure_schema_and_roles_verifies_history_and_enforces_role_boundaries() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    assert_schema_and_role_boundaries().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE to an isolated pgvector/pg18 DB"]
async fn ensure_schema_and_roles_pg_env_verifies_history_and_enforces_role_boundaries() {
    let _guard = test_lock().await;
    ensure_schema_and_roles_pg_env();
    assert_schema_and_role_boundaries().await;
}
