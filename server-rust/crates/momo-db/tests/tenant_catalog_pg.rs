//! SEC-04 (#4242): tenant catalog invariants, replacing the `forced >= 30`
//! floor with the property it stood in for (AGENTS.md: every tenant path is
//! `workspace_id` + RLS FORCE + `SET LOCAL app.workspace_id`).
//!
//! Needs a database that already has every migration plus
//! `infra/rust/sql/bootstrap_roles.sql` applied (what `momo-migrate migrate`
//! leaves behind in dev/CI), and a superuser `DATABASE_URL`:
//!   DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!     cargo test -p momo-db --test tenant_catalog_pg -- --ignored --test-threads=1
//!
//! Two kinds of tests:
//!  * `the_real_database_*` assert zero violations against the live catalog;
//!  * `control_*` build one deliberately broken object in a scratch schema and
//!    require the **same** check function to name exactly that object, so a
//!    check that went blind (or always red) is itself caught.

mod common;

use common::{
    app_definer_violations, app_definer_violations_against, definer_search_path_violations,
    definer_search_path_violations_against, exposed_relation_violations,
    load_ws_isolation_exceptions, non_tenant_policy_violations,
    non_tenant_policy_violations_against, parse_ws_isolation_exceptions, policy_fingerprint,
    public_definer_violations, public_definer_violations_against, role_boundary_violations,
    table_policy_fingerprint, tenant_rls_violations, tenant_rls_violations_against,
    tenant_table_count, unforced_dml_violations, unprotected_write_violations,
    untracked_table_violations, ws_isolation_only_violations, ws_isolation_only_violations_against,
    WsIsolationException, GUC_GATED_POLICIES, NON_TENANT_POLICY_PINS, NON_TENANT_TABLES,
    PG_CATALOG_ONLY_DEFINERS,
};
use momo_db::sqlx;
use momo_db::PgPool;
use std::sync::OnceLock;

const SCRATCH: &str = "sec04_neg";
const APP_ROLE: &str = "momo_app";

/// The real-database scan sees every schema, the controls create one: they
/// must not interleave.
async fn lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

async fn pool() -> PgPool {
    let url = std::env::var("DATABASE_URL")
        .expect("set DATABASE_URL to a migrated superuser pgvector/pg18 DB");
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await
        .expect("connect");
    let migrated: bool = sqlx::query_scalar("SELECT to_regclass('public.workspace') IS NOT NULL")
        .fetch_one(&pool)
        .await
        .expect("probe");
    assert!(
        migrated,
        "apply the migrations (and bootstrap_roles.sql) first"
    );
    pool
}

/// Run `ddl` in a fresh scratch schema, evaluate `check` against only that
/// schema, drop the schema, and return what the check reported. The schema is
/// dropped before any assertion so a red control cannot leave it behind.
async fn in_scratch<F, Fut>(pool: &PgPool, ddl: &str, check: F) -> Vec<String>
where
    F: FnOnce(PgPool, &'static [&'static str]) -> Fut,
    Fut: std::future::Future<Output = Vec<String>>,
{
    static SCHEMAS: [&str; 1] = [SCRATCH];
    sqlx::raw_sql(&format!(
        "DROP SCHEMA IF EXISTS {SCRATCH} CASCADE; CREATE SCHEMA {SCRATCH};"
    ))
    .execute(pool)
    .await
    .expect("create scratch schema");
    let built = sqlx::raw_sql(ddl).execute(pool).await;
    let found = if built.is_ok() {
        check(pool.clone(), &SCHEMAS).await
    } else {
        Vec::new()
    };
    sqlx::raw_sql(&format!("DROP SCHEMA IF EXISTS {SCRATCH} CASCADE"))
        .execute(pool)
        .await
        .expect("drop scratch schema");
    built.expect("scratch DDL must apply");
    found
}

fn names_only(found: &[String], object: &str) -> bool {
    found.len() == 1 && found[0].starts_with(object)
}

// ---------------------------------------------------------------- real DB ---

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_has_rls_force_and_a_workspace_policy_on_every_tenant_table() {
    let _guard = lock().await;
    let pool = pool().await;
    let tenant = tenant_table_count(&pool, None).await;
    assert!(
        tenant > 0,
        "the scan found no workspace_id table at all: the check is blind"
    );
    let violations = tenant_rls_violations(&pool, None, APP_ROLE).await;
    assert!(
        violations.is_empty(),
        "tenant tables must have RLS enabled + FORCEd, a SELECT policy on app.workspace_id, and no permissive policy that ignores it: {violations:#?}"
    );
    println!("tenant catalog: {tenant} workspace_id tables, 0 violations");
}

#[test]
fn ws_isolation_exceptions_file_parses_and_rejects_malformed_lines() {
    let exceptions = load_ws_isolation_exceptions();
    assert!(
        !exceptions.is_empty(),
        "rls_ws_isolation_exceptions.txt must not vanish"
    );
    // #7035: every line carries a policy fingerprint, so each malformed case below keeps a valid
    // one (`FP`) and fails only on its own rule; the well-formed line proves the cases are not
    // rejected for the fingerprint alone.
    const FP: &str = "0123456789abcdef0123456789abcdef";
    let good = format!("public.alpha a_pol,b_pol {FP} # valid reason here\n");
    assert_eq!(
        parse_ws_isolation_exceptions(&good),
        Ok(vec![WsIsolationException {
            table: "public.alpha".to_string(),
            policies: vec!["a_pol".to_string(), "b_pol".to_string()],
            fingerprint: FP.to_string(),
            reason: "valid reason here".to_string(),
        }]),
        "a well-formed line must parse"
    );
    for (case, bad) in [
        ("missing reason", format!("public.foo p1,p2 {FP}\n")),
        ("too-short reason", format!("public.foo p1,p2 {FP} # short\n")),
        (
            "unqualified table",
            format!("foo p1,p2 {FP} # valid reason here\n"),
        ),
        (
            "only ws_isolation",
            format!("public.foo ws_isolation {FP} # no exception needed\n"),
        ),
        (
            "unsorted tables",
            format!(
                "public.zeta p1 {FP} # valid reason here\npublic.alpha p1 {FP} # valid reason here\n"
            ),
        ),
        (
            "duplicate tables",
            format!(
                "public.alpha p1 {FP} # valid reason here\npublic.alpha p2 {FP} # valid reason here\n"
            ),
        ),
        (
            "unsorted policies",
            format!("public.alpha z_pol,a_pol {FP} # valid reason here\n"),
        ),
        (
            "duplicate policies",
            format!("public.alpha a_pol,a_pol {FP} # valid reason here\n"),
        ),
        (
            "missing fingerprint",
            "public.alpha a_pol,b_pol # valid reason here\n".to_string(),
        ),
        (
            "short fingerprint",
            "public.alpha a_pol,b_pol 0123456789abcdef0123456789abcde # valid reason here\n"
                .to_string(),
        ),
        (
            "uppercase fingerprint",
            "public.alpha a_pol,b_pol 0123456789ABCDEF0123456789abcdef # valid reason here\n"
                .to_string(),
        ),
        (
            "non-hex fingerprint",
            "public.alpha a_pol,b_pol 0123456789abcdef0123456789abcdeg # valid reason here\n"
                .to_string(),
        ),
        (
            "extra token",
            format!("public.alpha a_pol,b_pol {FP} {FP} # valid reason here\n"),
        ),
    ] {
        assert!(
            parse_ws_isolation_exceptions(&bad).is_err(),
            "parser must reject {case}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_has_only_ws_isolation_policy_on_every_tenant_table() {
    let _guard = lock().await;
    let pool = pool().await;
    let tenant = tenant_table_count(&pool, None).await;
    assert!(
        tenant > 0,
        "the scan found no workspace_id table at all: the check is blind"
    );
    let violations = ws_isolation_only_violations(&pool, None).await;
    assert!(
        violations.is_empty(),
        "every tenant table must carry only the single `ws_isolation` policy unless pinned in infra/rust/sql/rls_ws_isolation_exceptions.txt: {violations:#?}"
    );
    println!("ws_isolation-only catalog: {tenant} tenant tables, 0 violations");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_has_no_unclassified_non_tenant_table() {
    let _guard = lock().await;
    let pool = pool().await;
    for (name, reason) in NON_TENANT_TABLES {
        assert!(
            reason.len() > 20,
            "{name}: the allowlist reason must say something"
        );
    }
    for (name, _hash, reason) in PG_CATALOG_ONLY_DEFINERS {
        assert!(
            reason.len() > 20,
            "{name}: the allowlist reason must say something"
        );
    }
    for (name, _hash, reason) in GUC_GATED_POLICIES {
        assert!(
            reason.len() > 20,
            "{name}: the allowlist reason must say something"
        );
    }
    let violations = untracked_table_violations(&pool, None).await;
    assert!(
        violations.is_empty(),
        "tables without workspace_id must be classified in NON_TENANT_TABLES: {violations:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_pins_search_path_on_every_security_definer() {
    let _guard = lock().await;
    let pool = pool().await;
    let definers: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_proc WHERE prosecdef")
        .fetch_one(&pool)
        .await
        .expect("count definers");
    assert!(
        definers > 0,
        "no SECURITY DEFINER function found: the check is blind"
    );
    let violations = definer_search_path_violations(&pool, None).await;
    assert!(
        violations.is_empty(),
        "every SECURITY DEFINER function must SET search_path (pg_temp last): {violations:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_public_security_definers_equal_the_allowlist() {
    let _guard = lock().await;
    let pool = pool().await;
    let violations = public_definer_violations(&pool, None).await;
    assert!(
        violations.is_empty(),
        "PUBLIC-executable SECURITY DEFINER functions must equal PUBLIC_DEFINER_FUNCTIONS: {violations:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_gives_momo_app_no_dml_on_an_unforced_tenant_table() {
    let _guard = lock().await;
    let pool = pool().await;
    let violations = unforced_dml_violations(&pool, APP_ROLE, None).await;
    assert!(
        violations.is_empty(),
        "{APP_ROLE} must have no DML on a tenant table without enabled+FORCEd RLS: {violations:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_keeps_momo_app_inside_the_rls_boundary() {
    let _guard = lock().await;
    let pool = pool().await;
    let violations = role_boundary_violations(&pool, APP_ROLE, None).await;
    assert!(
        violations.is_empty(),
        "{APP_ROLE} must be no superuser/BYPASSRLS, own no tenant table, hold no TRUNCATE on one: {violations:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_exposes_no_view_or_foreign_relation_to_momo_app() {
    let _guard = lock().await;
    let pool = pool().await;
    let violations = exposed_relation_violations(&pool, APP_ROLE, None).await;
    assert!(
        violations.is_empty(),
        "views need security_invoker, materialized/foreign relations cannot be reachable: {violations:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_unprotected_writable_tables_equal_the_known_list() {
    let _guard = lock().await;
    let pool = pool().await;
    let violations = unprotected_write_violations(&pool, APP_ROLE, None).await;
    assert!(
        violations.is_empty(),
        "tables with no workspace_id and no RLS that {APP_ROLE} can write must equal KNOWN_UNPROTECTED_NON_TENANT: {violations:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_non_tenant_policies_are_unchanged_since_review() {
    let _guard = lock().await;
    let pool = pool().await;
    assert!(!NON_TENANT_POLICY_PINS.is_empty());
    let violations = non_tenant_policy_violations(&pool).await;
    assert!(
        violations.is_empty(),
        "non-tenant tables must keep RLS enabled+FORCEd and their reviewed policies: {violations:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_momo_app_executes_only_the_listed_security_definers() {
    let _guard = lock().await;
    let pool = pool().await;
    let violations = app_definer_violations(&pool, APP_ROLE, None).await;
    assert!(
        violations.is_empty(),
        "SECURITY DEFINER functions executable by {APP_ROLE} must equal APP_EXECUTABLE_DEFINERS: {violations:#?}"
    );
}

/// Tables a lockdown block hands to `momo_app` alone: `(table, momo_app's privileges, issue)`.
/// Every other runtime role holds nothing on them, and each must keep ENABLE + FORCE RLS and its
/// `ws_isolation` policy. One table per line, sorted (#6811): a new lockdown adds its own line.
#[rustfmt::skip]
const APP_ONLY_TABLES: &[(&str, &[&str], &str)] = &[
    ("agent_channel_access_notification", &["SELECT", "INSERT", "UPDATE"], "#7663"),
    ("agent_channel_access_request", &["SELECT", "INSERT", "UPDATE"], "#7663"),
    ("agent_channel_read_grant", &["SELECT", "INSERT", "UPDATE"], "#6646"),
    ("agent_channel_read_migration", &["SELECT", "INSERT"], "#6646"),
    ("agent_invite", &["SELECT", "INSERT", "UPDATE"], "#8079"),
    ("agent_team_memory_grant", &["SELECT", "INSERT", "UPDATE"], "#6668"),
    ("agent_team_memory_notification", &["SELECT", "INSERT", "UPDATE"], "#7381"),
    ("apns_token_purpose", &["SELECT", "INSERT"], "#7520"),
    ("dedicated_cometto", &["SELECT", "INSERT"], "#8097"),
    ("event_subscription_notice", &["SELECT", "INSERT", "UPDATE"], "#7733"),
    ("expression_pack", &["SELECT", "INSERT"], "#8090"),
    ("expression_pack_item", &["SELECT", "INSERT"], "#8090"),
    ("hosted_quick_add_preview_consumption", &["SELECT", "INSERT", "DELETE"], "#7505"),
    ("live_activity_registration", &["SELECT", "INSERT", "UPDATE", "DELETE"], "#7520"),
    ("pane_stop", &["SELECT", "INSERT", "UPDATE"], "#8091"),
    ("project", &["SELECT", "INSERT", "UPDATE"], "#8123"),
    ("project_channel", &["SELECT", "INSERT", "UPDATE"], "#8123"),
    ("project_group", &["SELECT", "INSERT", "UPDATE"], "#8091"),
    ("project_group_entry", &["SELECT", "INSERT", "UPDATE"], "#8091"),
    ("project_member", &["SELECT", "INSERT", "UPDATE"], "#8123"),
    ("project_milestone", &["SELECT", "INSERT", "UPDATE"], "#8123"),
    ("project_news", &["SELECT", "INSERT"], "#8080"),
    ("project_pane", &["SELECT", "INSERT", "UPDATE"], "#8091"),
    ("project_stage", &["SELECT", "INSERT", "UPDATE"], "#8123"),
    ("team_subscription_admin_notification", &["SELECT", "INSERT", "UPDATE"], "#7757"),
    ("work_item_need", &["SELECT", "INSERT", "UPDATE"], "#8191"),
    ("work_item_stage_choice", &["SELECT", "INSERT", "UPDATE"], "#8191"),
    ("work_item_step", &["SELECT", "INSERT", "UPDATE"], "#8191"),
    (
        "work_item_step_request",
        &["SELECT", "INSERT", "UPDATE"],
        "#8191",
    ),
    ("work_item_tool_report", &["SELECT", "INSERT", "DELETE"], "#8080"),
    ("workspace_agent_memory_default", &["SELECT", "INSERT", "UPDATE"], "#8222"),
];

/// Functions only `momo_app` may execute (PUBLIC and every other runtime role may not):
/// `(signature, issue)`. One function per line, sorted (#6811).
#[rustfmt::skip]
const APP_ONLY_FUNCTIONS: &[(&str, &str)] = &[
    ("momo_cometto_private.register(uuid,uuid,uuid,bytea,bigint,text,text,text,text,text,text)", "#8097"),
    ("public.agent_memory_default_available(uuid)", "#8120"),
    ("public.agent_memory_is_dedicated(uuid,uuid)", "#8120"),
    ("public.backfill_workspace_agent_channel_read_grants(uuid)", "#6646"),
    ("public.backfill_workspace_agent_classifications(uuid)", "#6521"),
    ("public.mem_agent_default_reach(uuid,uuid)", "#8222"),
    ("public.mem_agent_memory_verdict(uuid,uuid,uuid,boolean,boolean)", "#8222"),
];

/// The runtime roles the two lists above are judged against (a role that does not exist in
/// this database is skipped).
const LOCKDOWN_ROLES: [&str; 8] = [
    "momo_cometto_worker",
    "momo_app",
    "momo_relay",
    "momo_worker",
    "momo_notifier",
    "momo_platform_admin",
    "momo_helper_read",
    "momo_memory",
];

async fn role_exists(pool: &PgPool, role: &str) -> bool {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
        .bind(role)
        .fetch_one(pool)
        .await
        .expect("check role existence")
}

#[test]
fn the_app_only_lists_are_sorted_and_unique() {
    let tables: Vec<&str> = APP_ONLY_TABLES.iter().map(|(table, _, _)| *table).collect();
    let functions: Vec<&str> = APP_ONLY_FUNCTIONS.iter().map(|(sig, _)| *sig).collect();
    for (what, list) in [
        ("APP_ONLY_TABLES", tables),
        ("APP_ONLY_FUNCTIONS", functions),
    ] {
        assert!(!list.is_empty(), "{what} must not be empty");
        assert!(
            list.windows(2).all(|pair| pair[0] < pair[1]),
            "{what} must be sorted and unique (one line per entry, #6811): {list:?}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_locks_down_every_app_only_table() {
    let _guard = lock().await;
    let pool = pool().await;

    for (table, expected_app_privs, issue) in APP_ONLY_TABLES {
        let row: Option<(bool, bool, bool)> = sqlx::query_as(
            "SELECT c.relrowsecurity, \
                    c.relforcerowsecurity, \
                    EXISTS ( \
                      SELECT 1 FROM pg_policy p \
                       WHERE p.polrelid = c.oid \
                         AND p.polname = 'ws_isolation' \
                    ) \
               FROM pg_class c \
               JOIN pg_namespace n ON n.oid = c.relnamespace \
              WHERE n.nspname = 'public' AND c.relname = $1",
        )
        .bind(table)
        .fetch_optional(&pool)
        .await
        .expect("inspect app-only table RLS");
        let (rls_enabled, rls_forced, has_policy) =
            row.unwrap_or_else(|| panic!("public.{table} must exist in catalog ({issue})"));
        assert!(
            rls_enabled && rls_forced && has_policy,
            "public.{table} must have ENABLE + FORCE RLS and ws_isolation policy (got rls={rls_enabled}, force={rls_forced}, policy={has_policy})"
        );

        for role in LOCKDOWN_ROLES {
            if !role_exists(&pool, role).await {
                continue;
            }
            for priv_name in [
                "SELECT",
                "INSERT",
                "UPDATE",
                "DELETE",
                "TRUNCATE",
                "REFERENCES",
                "TRIGGER",
            ] {
                let has_priv: bool =
                    sqlx::query_scalar("SELECT has_table_privilege($1, 'public.' || $2, $3)")
                        .bind(role)
                        .bind(table)
                        .bind(priv_name)
                        .fetch_one(&pool)
                        .await
                        .expect("check table privilege");
                let should_have = role == APP_ROLE && expected_app_privs.contains(&priv_name);
                assert_eq!(
                    has_priv, should_have,
                    "role {role} privilege {priv_name} on public.{table}: expected {should_have}, got {has_priv} ({issue})"
                );
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_locks_down_every_app_only_function() {
    let _guard = lock().await;
    let pool = pool().await;

    for (sig, issue) in APP_ONLY_FUNCTIONS {
        let exists: bool = sqlx::query_scalar("SELECT to_regprocedure($1) IS NOT NULL")
            .bind(sig)
            .fetch_one(&pool)
            .await
            .expect("check app-only function exists");
        assert!(exists, "{sig} must exist in catalog ({issue})");

        let public_can_execute: bool = sqlx::query_scalar(
            "SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE')",
        )
        .bind(sig)
        .fetch_one(&pool)
        .await
        .expect("check PUBLIC execute privilege");
        assert!(
            !public_can_execute,
            "PUBLIC must not hold EXECUTE on {sig} ({issue})"
        );

        for role in LOCKDOWN_ROLES {
            if !role_exists(&pool, role).await {
                continue;
            }
            let can_execute: bool = sqlx::query_scalar(
                "SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')",
            )
            .bind(role)
            .bind(sig)
            .fetch_one(&pool)
            .await
            .expect("check role execute privilege");
            assert_eq!(
                can_execute,
                role == APP_ROLE,
                "role {role} EXECUTE mismatch on {sig}: expected {}, got {can_execute} ({issue})",
                role == APP_ROLE
            );
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_limits_run_read_checks_to_the_memory_role() {
    let _guard = lock().await;
    let pool = pool().await;
    for sig in [
        "public.mem_run_read_outside_answer(uuid)",
        "public.mem_run_read_scope_valid(uuid,uuid)",
        "public.mem_run_read_scope_valid(uuid,uuid,boolean)",
    ] {
        let sealed: bool = sqlx::query_scalar(
            "SELECT p.prosecdef AND p.provolatile = 's' AND r.rolname = 'mem_definer' \
                    AND NOT r.rolbypassrls AND NOT r.rolsuper AND NOT r.rolcanlogin \
                    AND NOT has_function_privilege('public', p.oid, 'EXECUTE') \
                    AND has_function_privilege('momo_memory', p.oid, 'EXECUTE') \
               FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner \
              WHERE p.oid = $1::regprocedure",
        )
        .bind(sig)
        .fetch_one(&pool)
        .await
        .expect("inspect read scope function");
        assert!(sealed, "{sig} must keep the worker-only definer boundary");
        for role in LOCKDOWN_ROLES {
            if role == "momo_memory" || !role_exists(&pool, role).await {
                continue;
            }
            let allowed: bool = sqlx::query_scalar(
                "SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')",
            )
            .bind(role)
            .bind(sig)
            .fetch_one(&pool)
            .await
            .expect("check read scope EXECUTE");
            assert!(!allowed, "{role} must not execute {sig}");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_has_no_bypassrls_role_beyond_the_four_background_roles() {
    let _guard = lock().await;
    let pool = pool().await;
    // Zero new BYPASSRLS roles beyond the pre-existing four background/admin roles (#6646).
    let unexpected_bypass_roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text \
           FROM pg_roles \
          WHERE rolbypassrls \
            AND NOT rolsuper \
            AND rolname NOT IN ('momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin') \
          ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .expect("scan BYPASSRLS roles");
    assert!(
        unexpected_bypass_roles.is_empty(),
        "no new BYPASSRLS roles may exist (#6646): {unexpected_bypass_roles:?}"
    );
}

// ------------------------------------------------------- negative controls ---

const GOOD_TABLE: &str =
    "CREATE TABLE sec04_neg.good (id int PRIMARY KEY, workspace_id uuid NOT NULL);
     ALTER TABLE sec04_neg.good ENABLE ROW LEVEL SECURITY;
     ALTER TABLE sec04_neg.good FORCE ROW LEVEL SECURITY;
     CREATE POLICY ws ON sec04_neg.good
       USING (workspace_id = current_setting('app.workspace_id', true)::uuid);";

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_a_correct_tenant_table_passes_every_check() {
    let _guard = lock().await;
    let pool = pool().await;
    // momo_app holds full DML here, which is fine because RLS is FORCEd.
    let ddl = format!("{GOOD_TABLE} GRANT ALL ON sec04_neg.good TO momo_app;");
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        let mut all = tenant_rls_violations(&p, Some(s), APP_ROLE).await;
        all.extend(unforced_dml_violations(&p, APP_ROLE, Some(s)).await);
        all.extend(untracked_table_violations(&p, Some(s)).await);
        all
    })
    .await;
    assert!(
        found.is_empty(),
        "a well-formed tenant table must not be reported: {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_force_missing_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = GOOD_TABLE.replace("ALTER TABLE sec04_neg.good FORCE ROW LEVEL SECURITY;", "");
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert!(
        names_only(&found, "sec04_neg.good: RLS is not FORCEd"),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_rls_disabled_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE TABLE sec04_neg.bare (id int PRIMARY KEY, workspace_id uuid NOT NULL);";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert!(
        names_only(&found, "sec04_neg.bare: RLS is not enabled"),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_force_and_policy_without_enable_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    // FORCE and a good policy, but RLS never ENABLEd: the policy is inert.
    let ddl = GOOD_TABLE.replace("ALTER TABLE sec04_neg.good ENABLE ROW LEVEL SECURITY;", "");
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert!(
        names_only(&found, "sec04_neg.good: RLS is not enabled"),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_policy_missing_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = GOOD_TABLE.replace("CREATE POLICY ws ON sec04_neg.good", "-- no policy: ");
    // the USING line is now a dangling comment continuation: drop it too
    let ddl = ddl.replace(
        "USING (workspace_id = current_setting('app.workspace_id', true)::uuid);",
        "",
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert!(
        names_only(&found, "sec04_neg.good: no policy"),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_policy_that_ignores_workspace_id_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = GOOD_TABLE.replace(
        "USING (workspace_id = current_setting('app.workspace_id', true)::uuid)",
        "USING (true)",
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert!(
        found.contains(
            &"sec04_neg.good: no permissive SELECT policy references app.workspace_id".to_string()
        ) && found.iter().all(|l| l.starts_with("sec04_neg.good:")),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_update_only_workspace_policy_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    // The workspace_id policy exists but covers UPDATE only, and the SELECT
    // side is `true`: reads cross tenants. Must not count as a tenant policy.
    let ddl = "CREATE TABLE sec04_neg.half (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.half ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.half FORCE ROW LEVEL SECURITY;
         CREATE POLICY r ON sec04_neg.half FOR SELECT USING (true);
         CREATE POLICY w ON sec04_neg.half FOR UPDATE
           USING (workspace_id = current_setting('app.workspace_id', true)::uuid);";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert!(
        found.contains(
            &"sec04_neg.half: no permissive SELECT policy references app.workspace_id".to_string()
        ) && found.iter().all(|l| l.starts_with("sec04_neg.half:")),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_unclassified_table_without_workspace_id_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE TABLE sec04_neg.orphan (id int PRIMARY KEY, tenant uuid NOT NULL);";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        untracked_table_violations(&p, Some(s)).await
    })
    .await;
    assert!(names_only(&found, "sec04_neg.orphan:"), "got {found:#?}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_definer_without_search_path_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl =
        "CREATE FUNCTION sec04_neg.loose() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
         REVOKE ALL ON FUNCTION sec04_neg.loose() FROM PUBLIC;
         CREATE FUNCTION sec04_neg.tight() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog, pg_temp AS 'SELECT 1';
         REVOKE ALL ON FUNCTION sec04_neg.tight() FROM PUBLIC;
         CREATE FUNCTION sec04_neg.temp_first() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_temp, pg_catalog AS 'SELECT 1';
         REVOKE ALL ON FUNCTION sec04_neg.temp_first() FROM PUBLIC;
         CREATE FUNCTION sec04_neg.no_temp() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog AS 'SELECT 1';
         REVOKE ALL ON FUNCTION sec04_neg.no_temp() FROM PUBLIC;";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        definer_search_path_violations(&p, Some(s)).await
    })
    .await;
    assert_eq!(
        found.len(),
        3,
        "loose, temp_first and no_temp, never tight: {found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.loose(): SECURITY DEFINER without")),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.temp_first(): search_path must name pg_temp")),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.no_temp(): search_path must name pg_temp")),
        "{found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_unlisted_public_definer_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    // `exposed` keeps Postgres' default EXECUTE-to-PUBLIC; `sealed` revokes it.
    let ddl = "CREATE FUNCTION sec04_neg.exposed() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog, pg_temp AS 'SELECT 1';
         CREATE FUNCTION sec04_neg.sealed() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog, pg_temp AS 'SELECT 1';
         REVOKE ALL ON FUNCTION sec04_neg.sealed() FROM PUBLIC;
         CREATE FUNCTION sec04_neg.invoker() RETURNS int LANGUAGE sql AS 'SELECT 1';";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        public_definer_violations(&p, Some(s)).await
    })
    .await;
    assert!(names_only(&found, "sec04_neg.exposed():"), "got {found:#?}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_momo_app_dml_on_an_unforced_tenant_table_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE TABLE sec04_neg.leaky (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         GRANT SELECT, INSERT ON sec04_neg.leaky TO momo_app;
         CREATE TABLE sec04_neg.sealed (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         REVOKE ALL ON sec04_neg.sealed FROM momo_app;";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        unforced_dml_violations(&p, APP_ROLE, Some(s)).await
    })
    .await;
    assert!(
        names_only(&found, "sec04_neg.leaky: momo_app has SELECT,INSERT"),
        "got {found:#?}"
    );
}

const MD5_SELECT_1: &str = "b1698e52a0f16203489454196a0c6307"; // md5('SELECT 1'), the prosrc of the scratch definers

const GOOD_POLICY_LINE: &str = "CREATE POLICY ws ON sec04_neg.good";

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_open_policy_beside_a_good_one_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    // Permissive policies are OR-ed: the good `ws` policy does not save the
    // table from a second one that says `true`.
    let ddl = format!("{GOOD_TABLE} CREATE POLICY leak ON sec04_neg.good FOR SELECT USING (true);");
    assert!(ddl.contains(GOOD_POLICY_LINE));
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert!(
        names_only(
            &found,
            "sec04_neg.good: permissive policy leak (SELECT) does not tie its rows to app.workspace_id"
        ),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_write_policies_that_skip_the_workspace_check_are_red() {
    let _guard = lock().await;
    let pool = pool().await;
    // INSERT ... WITH CHECK (true), and UPDATE whose USING is fine but whose
    // WITH CHECK is `true` (a row can be moved into another tenant).
    let ddl = "CREATE TABLE sec04_neg.w (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.w ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.w FORCE ROW LEVEL SECURITY;
         CREATE POLICY r ON sec04_neg.w FOR SELECT
           USING (workspace_id = current_setting('app.workspace_id', true)::uuid);
         CREATE POLICY ins ON sec04_neg.w FOR INSERT WITH CHECK (true);
         CREATE POLICY upd ON sec04_neg.w FOR UPDATE
           USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
           WITH CHECK (true);
         CREATE TABLE sec04_neg.w_ok (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.w_ok ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.w_ok FORCE ROW LEVEL SECURITY;
         CREATE POLICY a ON sec04_neg.w_ok FOR ALL
           USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
           WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert_eq!(
        found.len(),
        2,
        "ins and upd of w only, never w_ok: {found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.w: permissive policy ins (INSERT)")),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.w: permissive policy upd (UPDATE)")),
        "{found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_policy_that_only_quotes_the_guc_name_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    // `app.workspace_id` appears, but only inside a string literal.
    let ddl = GOOD_TABLE.replace(
        "USING (workspace_id = current_setting('app.workspace_id', true)::uuid)",
        "USING (workspace_id::text <> 'app.workspace_id')",
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    assert!(
        found.contains(
            &"sec04_neg.good: permissive policy ws (ALL) does not tie its rows to app.workspace_id"
                .to_string()
        ) && found.iter().all(|l| l.starts_with("sec04_neg.good:")),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_open_policy_for_another_role_is_not_judged() {
    let _guard = lock().await;
    let pool = pool().await;
    // A permissive `true` policy TO a role momo_app is not a member of does
    // not reach momo_app; TO momo_app itself it does.
    let ddl = format!(
        "DROP ROLE IF EXISTS sec04_neg_other;
         CREATE ROLE sec04_neg_other NOLOGIN;
         {GOOD_TABLE}
         CREATE POLICY other ON sec04_neg.good FOR SELECT TO sec04_neg_other USING (true);
         CREATE TABLE sec04_neg.mine (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.mine ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.mine FORCE ROW LEVEL SECURITY;
         CREATE POLICY r ON sec04_neg.mine FOR SELECT
           USING (workspace_id = current_setting('app.workspace_id', true)::uuid);
         CREATE POLICY open ON sec04_neg.mine FOR SELECT TO momo_app USING (true);"
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        tenant_rls_violations(&p, Some(s), APP_ROLE).await
    })
    .await;
    sqlx::raw_sql("DROP ROLE IF EXISTS sec04_neg_other")
        .execute(&pool)
        .await
        .expect("drop scratch role");
    assert!(
        names_only(
            &found,
            "sec04_neg.mine: permissive policy open (SELECT) does not tie"
        ),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_views_and_materialized_views_are_red_unless_security_invoker() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = format!(
        "{GOOD_TABLE}
         CREATE VIEW sec04_neg.v_plain AS SELECT * FROM sec04_neg.good;
         CREATE VIEW sec04_neg.v_invoker WITH (security_invoker = true) AS SELECT * FROM sec04_neg.good;
         CREATE MATERIALIZED VIEW sec04_neg.mv AS SELECT * FROM sec04_neg.good;
         CREATE VIEW sec04_neg.v_closed AS SELECT 1 AS x;
         GRANT SELECT ON sec04_neg.v_plain, sec04_neg.v_invoker, sec04_neg.mv TO momo_app;
         REVOKE ALL ON sec04_neg.v_closed FROM momo_app;"
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        exposed_relation_violations(&p, APP_ROLE, Some(s)).await
    })
    .await;
    assert_eq!(
        found.len(),
        2,
        "v_plain and mv, never the invoker/closed view: {found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.v_plain: view without security_invoker")),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.mv: materialized view")),
        "{found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_bypass_owner_and_truncate_are_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = format!(
        "DROP ROLE IF EXISTS sec04_neg_byp;
         CREATE ROLE sec04_neg_byp NOLOGIN BYPASSRLS;
         {GOOD_TABLE}
         ALTER TABLE sec04_neg.good OWNER TO sec04_neg_byp;"
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        role_boundary_violations(&p, "sec04_neg_byp", Some(s)).await
    })
    .await;
    // second role: a plain role that can TRUNCATE
    let ddl2 = format!(
        "DROP ROLE IF EXISTS sec04_neg_trunc;
         CREATE ROLE sec04_neg_trunc NOLOGIN;
         {GOOD_TABLE}
         GRANT TRUNCATE ON sec04_neg.good TO sec04_neg_trunc;"
    );
    let found2 = in_scratch(&pool, &ddl2, |p, s| async move {
        role_boundary_violations(&p, "sec04_neg_trunc", Some(s)).await
    })
    .await;
    let clean = in_scratch(
        &pool,
        &format!("{GOOD_TABLE} GRANT ALL ON sec04_neg.good TO momo_app;"),
        |p, s| async move {
            let mut all = role_boundary_violations(&p, APP_ROLE, Some(s)).await;
            all.retain(|l| !l.contains("TRUNCATE"));
            all
        },
    )
    .await;
    sqlx::raw_sql("DROP ROLE IF EXISTS sec04_neg_byp; DROP ROLE IF EXISTS sec04_neg_trunc;")
        .execute(&pool)
        .await
        .expect("drop scratch roles");
    assert!(
        found.iter().any(|l| l == "sec04_neg_byp: has BYPASSRLS"),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.good: sec04_neg_byp owns a tenant table")),
        "{found:#?}"
    );
    assert!(
        names_only(&found2, "sec04_neg.good: sec04_neg_trunc can TRUNCATE"),
        "{found2:#?}"
    );
    assert!(
        clean.is_empty(),
        "momo_app with plain DML is fine: {clean:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_a_new_overload_cannot_hide_behind_an_allowlisted_name() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE FUNCTION sec04_neg.f(a int) RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog, pg_temp AS 'SELECT 1';
         CREATE FUNCTION sec04_neg.f(a text) RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog, pg_temp AS 'SELECT 1';";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        public_definer_violations_against(&p, Some(s), &["sec04_neg.f(integer)"]).await
    })
    .await;
    assert!(names_only(&found, "sec04_neg.f(text):"), "got {found:#?}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_writable_table_without_rls_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE TABLE sec04_neg.open_cfg (k text PRIMARY KEY);
         GRANT SELECT, INSERT ON sec04_neg.open_cfg TO momo_app;
         CREATE TABLE sec04_neg.read_only_cfg (k text PRIMARY KEY);
         GRANT SELECT ON sec04_neg.read_only_cfg TO momo_app;
         CREATE TABLE sec04_neg.guarded_cfg (k text PRIMARY KEY);
         ALTER TABLE sec04_neg.guarded_cfg ENABLE ROW LEVEL SECURITY;
         GRANT ALL ON sec04_neg.guarded_cfg TO momo_app;";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        unprotected_write_violations(&p, APP_ROLE, Some(s)).await
    })
    .await;
    assert!(names_only(&found, "sec04_neg.open_cfg:"), "got {found:#?}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_pg_catalog_only_exception_is_exact() {
    let _guard = lock().await;
    let pool = pool().await;
    // `ok_listed` is the reviewed shape. `listed_but_widened` is on the list
    // yet its search_path grew `public`: the exception must not cover it.
    // `unlisted_catalog_only` has the same config as `ok_listed` but is not
    // on the list.
    let ddl = "CREATE FUNCTION sec04_neg.ok_listed() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog AS 'SELECT 1';
         CREATE FUNCTION sec04_neg.listed_but_widened() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog, public AS 'SELECT 1';
         CREATE FUNCTION sec04_neg.unlisted_catalog_only() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog AS 'SELECT 1';
         CREATE FUNCTION sec04_neg.edited_body() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog AS 'SELECT 2';
         REVOKE ALL ON FUNCTION sec04_neg.ok_listed(), sec04_neg.listed_but_widened(),
           sec04_neg.unlisted_catalog_only(), sec04_neg.edited_body() FROM PUBLIC;";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        definer_search_path_violations_against(
            &p,
            Some(s),
            &[
                ("sec04_neg.ok_listed()", MD5_SELECT_1, "reviewed"),
                ("sec04_neg.listed_but_widened()", MD5_SELECT_1, "reviewed"),
                ("sec04_neg.edited_body()", MD5_SELECT_1, "reviewed"),
            ],
        )
        .await
    })
    .await;
    assert_eq!(
        found.len(),
        3,
        "widened, unlisted and edited-body only, never ok_listed: {found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.edited_body():")),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.listed_but_widened():")),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.unlisted_catalog_only():")),
        "{found:#?}"
    );
}

const WS_EQ: &str = "workspace_id = current_setting('app.workspace_id', true)::uuid";

/// One RLS-enabled tenant table `t` whose only SELECT policy is `using`.
fn table_with_select_policy(using: &str) -> String {
    format!(
        "CREATE TABLE sec04_neg.t (id int PRIMARY KEY, other uuid, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.t ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.t FORCE ROW LEVEL SECURITY;
         CREATE POLICY p ON sec04_neg.t FOR SELECT USING ({using});"
    )
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_policy_shapes_that_look_tied_but_are_open_are_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let open = [
        format!("{WS_EQ} OR true"),
        "current_setting('app.workspace_id', true) IS NOT NULL".to_string(),
        "other = current_setting('app.workspace_id', true)::uuid".to_string(),
        format!("{WS_EQ} OR other IS NOT NULL"),
        format!("({WS_EQ}) OR (id > 0)"),
    ];
    for using in &open {
        let found = in_scratch(&pool, &table_with_select_policy(using), |p, s| async move {
            tenant_rls_violations(&p, Some(s), APP_ROLE).await
        })
        .await;
        assert!(
            found.iter().any(|l| l == "sec04_neg.t: permissive policy p (SELECT) does not tie its rows to app.workspace_id"),
            "{using} must be red: {found:#?}"
        );
    }
    // and the shapes the real schema uses stay green
    let tied = [
        WS_EQ.to_string(),
        "workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid".to_string(),
        format!("{WS_EQ} AND id > 0"),
        format!("{WS_EQ} AND (other IS NULL OR id > 0)"),
        format!("({WS_EQ} AND id > 0) OR ({WS_EQ} AND other IS NULL)"),
    ];
    for using in &tied {
        let found = in_scratch(&pool, &table_with_select_policy(using), |p, s| async move {
            tenant_rls_violations(&p, Some(s), APP_ROLE).await
        })
        .await;
        assert!(found.is_empty(), "{using} must be green: {found:#?}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_allowlisted_policy_is_exempt_only_while_its_text_is_unchanged() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = table_with_select_policy("true");
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        let fp = policy_fingerprint(&p, "sec04_neg.t", "p").await;
        let key = "sec04_neg.t.p";
        let mut all = tenant_rls_violations_against(
            &p,
            Some(s),
            APP_ROLE,
            &[(key, &fp, "reviewed open policy")],
        )
        .await;
        // pinned and unchanged: only the table-level SELECT rule speaks
        all.retain(|l| !l.contains("no permissive SELECT policy"));
        sqlx::raw_sql("ALTER POLICY p ON sec04_neg.t USING (id >= 0)")
            .execute(&p)
            .await
            .expect("alter policy");
        all.push("---".to_string());
        all.extend(
            tenant_rls_violations_against(
                &p,
                Some(s),
                APP_ROLE,
                &[(key, &fp, "reviewed open policy")],
            )
            .await,
        );
        all
    })
    .await;
    let (before, after) = found.split_at(found.iter().position(|l| l == "---").unwrap());
    assert!(
        before.is_empty(),
        "pinned policy must be exempt: {before:#?}"
    );
    assert!(
        after
            .iter()
            .any(|l| l.starts_with("sec04_neg.t: allowlisted policy p (SELECT) changed")),
        "an edited allowlisted policy must be red: {after:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_non_tenant_policy_pin_catches_an_edited_policy_and_disabled_rls() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE TABLE sec04_neg.cfg (k text PRIMARY KEY);
         ALTER TABLE sec04_neg.cfg ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.cfg FORCE ROW LEVEL SECURITY;
         CREATE POLICY op ON sec04_neg.cfg USING (current_setting('app.x', true) = 'on');";
    let found = in_scratch(&pool, ddl, |p, _s| async move {
        let fp = table_policy_fingerprint(&p, "sec04_neg.cfg").await;
        let pins = [("sec04_neg.cfg", fp.as_str())];
        let mut all = non_tenant_policy_violations_against(&p, &pins).await;
        all.push("---1".to_string());
        sqlx::raw_sql("ALTER POLICY op ON sec04_neg.cfg USING (true)").execute(&p).await.expect("alter");
        all.extend(non_tenant_policy_violations_against(&p, &pins).await);
        all.push("---2".to_string());
        sqlx::raw_sql("ALTER POLICY op ON sec04_neg.cfg USING (current_setting('app.x', true) = 'on'); ALTER TABLE sec04_neg.cfg NO FORCE ROW LEVEL SECURITY")
            .execute(&p).await.expect("alter");
        all.extend(non_tenant_policy_violations_against(&p, &pins).await);
        all
    })
    .await;
    let i1 = found.iter().position(|l| l == "---1").unwrap();
    let i2 = found.iter().position(|l| l == "---2").unwrap();
    assert!(found[..i1].is_empty(), "unchanged pin is green: {found:#?}");
    assert!(
        found[i1 + 1..i2]
            .iter()
            .any(|l| l.starts_with("sec04_neg.cfg: policies changed")),
        "{found:#?}"
    );
    assert!(
        found[i2 + 1..]
            .iter()
            .any(|l| l == "sec04_neg.cfg: RLS is not enabled and FORCEd"),
        "{found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_definer_granted_only_to_momo_app_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE FUNCTION sec04_neg.grant_app() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog, pg_temp AS 'SELECT 1';
         REVOKE ALL ON FUNCTION sec04_neg.grant_app() FROM PUBLIC;
         GRANT EXECUTE ON FUNCTION sec04_neg.grant_app() TO momo_app;
         CREATE FUNCTION sec04_neg.nobody() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = pg_catalog, pg_temp AS 'SELECT 1';
         REVOKE ALL ON FUNCTION sec04_neg.nobody() FROM PUBLIC;";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        app_definer_violations_against(&p, APP_ROLE, Some(s), &[]).await
    })
    .await;
    assert!(
        names_only(&found, "sec04_neg.grant_app():"),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_bypassrls_or_ownership_inherited_through_membership_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = format!(
        "DROP ROLE IF EXISTS sec04_neg_member; DROP ROLE IF EXISTS sec04_neg_grp; DROP ROLE IF EXISTS sec04_neg_own;
         CREATE ROLE sec04_neg_grp NOLOGIN BYPASSRLS;
         CREATE ROLE sec04_neg_own NOLOGIN;
         CREATE ROLE sec04_neg_member NOLOGIN;
         GRANT sec04_neg_grp, sec04_neg_own TO sec04_neg_member;
         {GOOD_TABLE}
         ALTER TABLE sec04_neg.good OWNER TO sec04_neg_own;"
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        role_boundary_violations(&p, "sec04_neg_member", Some(s)).await
    })
    .await;
    sqlx::raw_sql(
        "DROP ROLE IF EXISTS sec04_neg_member; DROP ROLE IF EXISTS sec04_neg_grp; DROP ROLE IF EXISTS sec04_neg_own;",
    )
    .execute(&pool)
    .await
    .expect("drop scratch roles");
    assert!(
        found
            .iter()
            .any(|l| l == "sec04_neg_member (via role sec04_neg_grp): has BYPASSRLS"),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.good: sec04_neg_member owns a tenant table")),
        "{found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_column_level_write_on_an_unprotected_table_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE TABLE sec04_neg.cols (k text PRIMARY KEY, v text);
         GRANT UPDATE (v) ON sec04_neg.cols TO momo_app;";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        unprotected_write_violations(&p, APP_ROLE, Some(s)).await
    })
    .await;
    assert!(names_only(&found, "sec04_neg.cols:"), "got {found:#?}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_fingerprint_covers_command_and_target_roles() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = table_with_select_policy("true");
    let found = in_scratch(&pool, &ddl, |p, _s| async move {
        let before = policy_fingerprint(&p, "sec04_neg.t", "p").await;
        let tbl_before = table_policy_fingerprint(&p, "sec04_neg.t").await;
        sqlx::raw_sql("DROP ROLE IF EXISTS sec04_neg_fp; CREATE ROLE sec04_neg_fp NOLOGIN; ALTER POLICY p ON sec04_neg.t TO sec04_neg_fp")
            .execute(&p).await.expect("to role");
        let to_role = policy_fingerprint(&p, "sec04_neg.t", "p").await;
        let tbl_to_role = table_policy_fingerprint(&p, "sec04_neg.t").await;
        sqlx::raw_sql("ALTER POLICY p ON sec04_neg.t TO PUBLIC; DROP POLICY p ON sec04_neg.t; CREATE POLICY p ON sec04_neg.t FOR ALL USING (true)")
            .execute(&p).await.expect("for all");
        let for_all = policy_fingerprint(&p, "sec04_neg.t", "p").await;
        let tbl_for_all = table_policy_fingerprint(&p, "sec04_neg.t").await;
        sqlx::raw_sql("DROP POLICY p ON sec04_neg.t; DROP ROLE sec04_neg_fp")
            .execute(&p).await.expect("cleanup");
        vec![
            (before != to_role).to_string(),
            (before != for_all).to_string(),
            (tbl_before != tbl_to_role).to_string(),
            (tbl_before != tbl_for_all).to_string(),
        ]
    })
    .await;
    assert_eq!(
        found,
        vec!["true"; 4],
        "TO-role and command changes must move both fingerprints"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_search_path_pg_temp_must_be_a_whole_last_element() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = "CREATE FUNCTION sec04_neg.fake_temp() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = public, xpg_temp AS 'SELECT 1';
         CREATE FUNCTION sec04_neg.real_temp() RETURNS int LANGUAGE sql SECURITY DEFINER
           SET search_path = public, pg_temp AS 'SELECT 1';
         REVOKE ALL ON FUNCTION sec04_neg.fake_temp(), sec04_neg.real_temp() FROM PUBLIC;";
    let found = in_scratch(&pool, ddl, |p, s| async move {
        definer_search_path_violations(&p, Some(s)).await
    })
    .await;
    assert!(
        names_only(&found, "sec04_neg.fake_temp():"),
        "got {found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_extra_or_renamed_policy_beside_ws_isolation_is_red() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = format!(
        "CREATE TABLE sec04_neg.clean (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.clean ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.clean FORCE ROW LEVEL SECURITY;
         CREATE POLICY ws_isolation ON sec04_neg.clean USING ({WS_EQ});

         CREATE TABLE sec04_neg.extra_perm (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.extra_perm ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.extra_perm FORCE ROW LEVEL SECURITY;
         CREATE POLICY ws_isolation ON sec04_neg.extra_perm USING ({WS_EQ});
         CREATE POLICY second_perm ON sec04_neg.extra_perm FOR SELECT USING ({WS_EQ});

         CREATE TABLE sec04_neg.extra_restr (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.extra_restr ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.extra_restr FORCE ROW LEVEL SECURITY;
         CREATE POLICY ws_isolation ON sec04_neg.extra_restr USING ({WS_EQ});
         CREATE POLICY second_restr ON sec04_neg.extra_restr AS RESTRICTIVE FOR SELECT USING ({WS_EQ});

         CREATE TABLE sec04_neg.renamed (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.renamed ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.renamed FORCE ROW LEVEL SECURITY;
         CREATE POLICY custom_ws ON sec04_neg.renamed USING ({WS_EQ});"
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        ws_isolation_only_violations(&p, Some(s)).await
    })
    .await;
    assert_eq!(
        found.len(),
        3,
        "extra_perm, extra_restr and renamed only — never clean: {found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.extra_perm: expected only RLS policy")),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.extra_restr: expected only RLS policy")),
        "{found:#?}"
    );
    assert!(
        found
            .iter()
            .any(|l| l.starts_with("sec04_neg.renamed: expected only RLS policy")),
        "{found:#?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_ws_isolation_exception_is_exact_and_catches_extra_or_stale() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = format!(
        "CREATE TABLE sec04_neg.exc (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.exc ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.exc FORCE ROW LEVEL SECURITY;
         CREATE POLICY ws_isolation ON sec04_neg.exc USING ({WS_EQ});
         CREATE POLICY extra_one ON sec04_neg.exc AS RESTRICTIVE FOR SELECT USING (true);"
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        let fingerprint = table_policy_fingerprint(&p, "sec04_neg.exc").await;
        let pin = vec![WsIsolationException {
            table: "sec04_neg.exc".to_string(),
            policies: vec!["extra_one".to_string(), "ws_isolation".to_string()],
            fingerprint: fingerprint.clone(),
            reason: "reviewed restrictive policy".to_string(),
        }];
        let stale_pin = vec![
            pin[0].clone(),
            WsIsolationException {
                table: "sec04_neg.ghost".to_string(),
                policies: vec!["extra_one".to_string()],
                fingerprint,
                reason: "stale table entry".to_string(),
            },
        ];
        let mut all = ws_isolation_only_violations_against(&p, Some(s), &pin).await;
        all.push("---1".to_string());
        all.extend(ws_isolation_only_violations_against(&p, Some(s), &stale_pin).await);
        all.push("---2".to_string());
        sqlx::raw_sql(
            "CREATE POLICY sneaked ON sec04_neg.exc AS RESTRICTIVE FOR SELECT USING (true)",
        )
        .execute(&p)
        .await
        .expect("add sneaked policy");
        all.extend(ws_isolation_only_violations_against(&p, Some(s), &pin).await);
        all
    })
    .await;
    let i1 = found.iter().position(|l| l == "---1").unwrap();
    let i2 = found.iter().position(|l| l == "---2").unwrap();
    assert!(
        found[..i1].is_empty(),
        "exact pinned exception must be green: {found:#?}"
    );
    assert!(
        found[i1 + 1..i2]
            .iter()
            .any(|l| l
                .starts_with("sec04_neg.ghost: rls_ws_isolation_exceptions.txt entry is stale")),
        "stale exception must be red: {found:#?}"
    );
    assert!(
        found[i2 + 1..]
            .iter()
            .any(|l| l.starts_with("sec04_neg.exc: RLS policies")),
        "adding one more policy to an excepted table must be red: {found:#?}"
    );
}

/// #6968: the exception file pins a policy set by exact names. One scratch tenant table carries
/// `ws_isolation` plus a second *permissive* policy (named to sort after `ws_isolation`, so the
/// policy-count check, not the first-name check, has to catch it), judged four ways:
///   1. no exception line        -> red (an allowing policy beside `ws_isolation` is never silent);
///   2. the exact pinned set     -> green (positive control: a reviewed exception passes);
///   3. a misspelled policy name -> red (the pin must name the policies that really exist);
///   4. the pinned policy dropped -> red (a line whose policy is gone is stale).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_permissive_extra_policy_is_green_only_under_an_exact_exception() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = format!(
        "CREATE TABLE sec04_neg.allow2 (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.allow2 ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.allow2 FORCE ROW LEVEL SECURITY;
         CREATE POLICY ws_isolation ON sec04_neg.allow2 USING ({WS_EQ});
         CREATE POLICY zz_extra_allow ON sec04_neg.allow2 FOR SELECT USING (true);"
    );
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        let fingerprint = table_policy_fingerprint(&p, "sec04_neg.allow2").await;
        let pin = |policies: &[&str]| {
            vec![WsIsolationException {
                table: "sec04_neg.allow2".to_string(),
                policies: policies.iter().map(|p| (*p).to_string()).collect(),
                fingerprint: fingerprint.clone(),
                reason: "reviewed permissive policy".to_string(),
            }]
        };
        let exact = pin(&["ws_isolation", "zz_extra_allow"]);
        let misspelled = pin(&["ws_isolation", "zz_extra_alow"]);
        let mut seg: Vec<Vec<String>> = Vec::new();
        seg.push(ws_isolation_only_violations_against(&p, Some(s), &[]).await);
        seg.push(ws_isolation_only_violations_against(&p, Some(s), &exact).await);
        seg.push(ws_isolation_only_violations_against(&p, Some(s), &misspelled).await);
        sqlx::raw_sql("DROP POLICY zz_extra_allow ON sec04_neg.allow2")
            .execute(&p)
            .await
            .expect("drop zz_extra_allow");
        seg.push(ws_isolation_only_violations_against(&p, Some(s), &exact).await);
        seg.into_iter()
            .enumerate()
            .flat_map(|(i, lines)| {
                std::iter::once(format!("--- {i} ({})", lines.len())).chain(lines)
            })
            .collect()
    })
    .await;
    let segment = |i: usize| -> Vec<&String> {
        let start = found
            .iter()
            .position(|l| l.starts_with(&format!("--- {i} (")))
            .unwrap_or_else(|| panic!("segment {i} missing: {found:#?}"));
        found[start + 1..]
            .iter()
            .take_while(|l| !l.starts_with("--- "))
            .collect()
    };
    let unpinned = segment(0);
    assert!(
        unpinned.len() == 1
            && unpinned[0].starts_with("sec04_neg.allow2: expected only RLS policy"),
        "a permissive policy beside ws_isolation must be red without an exception: {found:#?}"
    );
    assert!(
        segment(1).is_empty(),
        "the exact pinned set must be green: {found:#?}"
    );
    let typo = segment(2);
    assert!(
        typo.len() == 1 && typo[0].starts_with("sec04_neg.allow2: RLS policies"),
        "a misspelled policy name in the exception must be red: {found:#?}"
    );
    let gone = segment(3);
    assert!(
        gone.len() == 1 && gone[0].starts_with("sec04_neg.allow2: RLS policies"),
        "an exception whose policy no longer exists must be red: {found:#?}"
    );
}

/// #7035: the exception line also pins [`table_policy_fingerprint`], so a listed policy cannot be
/// re-created under the same name with another kind, command or role list. One scratch tenant
/// table carries `ws_isolation` plus `zz_app_read` (permissive, SELECT, TO momo_app); the pin is
/// taken once from that state and every later state is judged against the same pin:
///   0. as pinned                                   -> green (positive control);
///   1. TO widened to a runtime role outside the app -> red (same names, so only the fingerprint sees it);
///   2. same policy re-created AS RESTRICTIVE        -> red;
///   3. same policy re-created FOR ALL               -> red;
///   4. re-created exactly as pinned                 -> green (the fingerprint is deterministic).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn control_ws_isolation_exception_pins_policy_kind_command_and_roles() {
    let _guard = lock().await;
    let pool = pool().await;
    let ddl = format!(
        "CREATE TABLE sec04_neg.fpin (id int PRIMARY KEY, workspace_id uuid NOT NULL);
         ALTER TABLE sec04_neg.fpin ENABLE ROW LEVEL SECURITY;
         ALTER TABLE sec04_neg.fpin FORCE ROW LEVEL SECURITY;
         CREATE POLICY ws_isolation ON sec04_neg.fpin USING ({WS_EQ});
         CREATE POLICY zz_app_read ON sec04_neg.fpin FOR SELECT TO momo_app USING ({WS_EQ});"
    );
    let recreate = |rest: &str| {
        format!("DROP POLICY zz_app_read ON sec04_neg.fpin; CREATE POLICY zz_app_read ON sec04_neg.fpin {rest} USING ({WS_EQ})")
    };
    let steps = [
        "ALTER POLICY zz_app_read ON sec04_neg.fpin TO momo_app, momo_worker".to_string(),
        recreate("AS RESTRICTIVE FOR SELECT TO momo_app"),
        recreate("FOR ALL TO momo_app"),
        recreate("FOR SELECT TO momo_app"),
    ];
    let found = in_scratch(&pool, &ddl, |p, s| async move {
        let pin = vec![WsIsolationException {
            table: "sec04_neg.fpin".to_string(),
            policies: vec!["ws_isolation".to_string(), "zz_app_read".to_string()],
            fingerprint: table_policy_fingerprint(&p, "sec04_neg.fpin").await,
            reason: "reviewed app read policy".to_string(),
        }];
        let mut seg: Vec<Vec<String>> =
            vec![ws_isolation_only_violations_against(&p, Some(s), &pin).await];
        for step in &steps {
            sqlx::raw_sql(step).execute(&p).await.expect(step);
            seg.push(ws_isolation_only_violations_against(&p, Some(s), &pin).await);
        }
        seg.into_iter()
            .enumerate()
            .flat_map(|(i, lines)| {
                std::iter::once(format!("--- {i} ({})", lines.len())).chain(lines)
            })
            .collect()
    })
    .await;
    let segment = |i: usize| -> Vec<&String> {
        let start = found
            .iter()
            .position(|l| l.starts_with(&format!("--- {i} (")))
            .unwrap_or_else(|| panic!("segment {i} missing: {found:#?}"));
        found[start + 1..]
            .iter()
            .take_while(|l| !l.starts_with("--- "))
            .collect()
    };
    assert!(
        segment(0).is_empty(),
        "the pinned definition must be green: {found:#?}"
    );
    for (i, what) in [
        (1, "TO widened beyond momo_app"),
        (2, "kind turned restrictive"),
        (3, "command turned FOR ALL"),
    ] {
        let red = segment(i);
        assert!(
            red.len() == 1
                && red[0]
                    .starts_with("sec04_neg.fpin: RLS policy definitions changed (fingerprint "),
            "{what} under the same policy name must be red: {found:#?}"
        );
    }
    assert!(
        segment(4).is_empty(),
        "re-created exactly as pinned must be green again: {found:#?}"
    );
}

/// #6767 (ADR-0162 증보 12, `agent-port-event-lockdown`): the four event tables are RLS FORCE with
/// `ws_isolation`, and only the api role and the sender's relay role hold exactly the statements the
/// code runs. RED: granting the worker anything, dropping the relay's DELETE (the 410 delete and the
/// expiry sweep), or leaving FORCE off one table.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_locks_down_the_agent_port_event_tables() {
    let _guard = lock().await;
    let pool = pool().await;

    let expected = |role: &str, table: &str| -> &'static [&'static str] {
        match (role, table) {
            ("momo_app", "agent_port_event_switch") => &["SELECT", "INSERT", "UPDATE"],
            ("momo_app", "agent_port_event_subscription") => {
                &["SELECT", "INSERT", "UPDATE", "DELETE"]
            }
            ("momo_app", "agent_port_event_verification") => &["SELECT", "INSERT", "DELETE"],
            ("momo_app", "agent_port_event_attempt") => &["SELECT", "INSERT", "UPDATE", "DELETE"],
            ("momo_relay", "agent_port_event_switch") => &["SELECT"],
            ("momo_relay", "agent_port_event_subscription") => &["SELECT", "UPDATE", "DELETE"],
            ("momo_relay", "agent_port_event_verification") => &["SELECT", "UPDATE", "DELETE"],
            _ => &[],
        }
    };
    let mut checked = 0usize;
    for table in [
        "agent_port_event_switch",
        "agent_port_event_subscription",
        "agent_port_event_verification",
        "agent_port_event_attempt",
    ] {
        let row: Option<(bool, bool, bool)> = sqlx::query_as(
            "SELECT c.relrowsecurity, \
                    c.relforcerowsecurity, \
                    EXISTS ( \
                      SELECT 1 FROM pg_policy p \
                       WHERE p.polrelid = c.oid \
                         AND p.polname = 'ws_isolation' \
                    ) \
               FROM pg_class c \
               JOIN pg_namespace n ON n.oid = c.relnamespace \
              WHERE n.nspname = 'public' AND c.relname = $1",
        )
        .bind(table)
        .fetch_optional(&pool)
        .await
        .expect("inspect agent port event table RLS");
        let (rls_enabled, rls_forced, has_policy) =
            row.unwrap_or_else(|| panic!("public.{table} must exist in catalog (#6767)"));
        assert!(
            rls_enabled && rls_forced && has_policy,
            "public.{table} must have ENABLE + FORCE RLS and ws_isolation policy (got rls={rls_enabled}, force={rls_forced}, policy={has_policy})"
        );
        let public_any: bool = sqlx::query_scalar(
            "SELECT has_table_privilege('public', 'public.' || $1, 'SELECT') \
                 OR has_table_privilege('public', 'public.' || $1, 'INSERT') \
                 OR has_table_privilege('public', 'public.' || $1, 'UPDATE') \
                 OR has_table_privilege('public', 'public.' || $1, 'DELETE')",
        )
        .bind(table)
        .fetch_one(&pool)
        .await
        .expect("check PUBLIC privileges");
        assert!(
            !public_any,
            "PUBLIC must hold nothing on public.{table} (#6767)"
        );

        for role in [
            "momo_app",
            "momo_relay",
            "momo_worker",
            "momo_notifier",
            "momo_platform_admin",
            "momo_helper_read",
            "momo_memory",
        ] {
            let role_exists: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                    .bind(role)
                    .fetch_one(&pool)
                    .await
                    .expect("check role existence");
            if !role_exists {
                continue;
            }
            for priv_name in [
                "SELECT",
                "INSERT",
                "UPDATE",
                "DELETE",
                "TRUNCATE",
                "REFERENCES",
                "TRIGGER",
            ] {
                let has_priv: bool =
                    sqlx::query_scalar("SELECT has_table_privilege($1, 'public.' || $2, $3)")
                        .bind(role)
                        .bind(table)
                        .bind(priv_name)
                        .fetch_one(&pool)
                        .await
                        .expect("check table privilege");
                let should_have = expected(role, table).contains(&priv_name);
                assert_eq!(
                    has_priv, should_have,
                    "role {role} privilege {priv_name} on public.{table}: expected {should_have}, got {has_priv}"
                );
                checked += 1;
            }
        }
    }
    // Positive control: the loop really measured the two holding roles (a missing role would
    // turn every expectation into a skipped row).
    let holders: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM pg_roles WHERE rolname IN ('momo_app', 'momo_relay')",
    )
    .fetch_one(&pool)
    .await
    .expect("count holding roles");
    assert_eq!(
        holders, 2,
        "momo_app and momo_relay must exist for this measurement"
    );
    assert!(checked >= 4 * 2 * 7, "measured {checked} cells");
}

/// #7659 (ADR-0229 D1-2 · ADR-0198 증보 3 D8): `agent_classification_confirmation`
/// carries ENABLE + FORCE RLS with `ws_isolation`, grants SELECT/INSERT/UPDATE
/// solely to `momo_app`, revokes PUBLIC, and introduces zero new BYPASSRLS roles.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_locks_down_agent_classification_confirmation() {
    let _guard = lock().await;
    let pool = pool().await;

    let table = "agent_classification_confirmation";
    let row: Option<(bool, bool, bool)> = sqlx::query_as(
        "SELECT c.relrowsecurity, \
                c.relforcerowsecurity, \
                EXISTS ( \
                  SELECT 1 FROM pg_policy p \
                   WHERE p.polrelid = c.oid \
                     AND p.polname = 'ws_isolation' \
                ) \
           FROM pg_class c \
           JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relname = $1",
    )
    .bind(table)
    .fetch_optional(&pool)
    .await
    .expect("inspect agent_classification_confirmation RLS");
    let (rls_enabled, rls_forced, has_policy) =
        row.unwrap_or_else(|| panic!("public.{table} must exist in catalog (#7659)"));
    assert!(
        rls_enabled && rls_forced && has_policy,
        "public.{table} must have ENABLE + FORCE RLS and ws_isolation policy (got rls={rls_enabled}, force={rls_forced}, policy={has_policy})"
    );

    let public_any: bool = sqlx::query_scalar(
        "SELECT has_table_privilege('public', 'public.' || $1, 'SELECT') \
             OR has_table_privilege('public', 'public.' || $1, 'INSERT') \
             OR has_table_privilege('public', 'public.' || $1, 'UPDATE') \
             OR has_table_privilege('public', 'public.' || $1, 'DELETE')",
    )
    .bind(table)
    .fetch_one(&pool)
    .await
    .expect("check PUBLIC privileges");
    assert!(
        !public_any,
        "PUBLIC must hold nothing on public.{table} (#7659)"
    );

    let mut checked = 0usize;
    for role in [
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
        "momo_key_ledger_worker",
    ] {
        let role_exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(&pool)
                .await
                .expect("check role existence");
        if !role_exists {
            continue;
        }
        let expected: &[&str] = if role == "momo_app" {
            &["SELECT", "INSERT", "UPDATE"]
        } else {
            &[]
        };
        for priv_name in [
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "TRUNCATE",
            "REFERENCES",
            "TRIGGER",
        ] {
            let has_priv: bool =
                sqlx::query_scalar("SELECT has_table_privilege($1, 'public.' || $2, $3)")
                    .bind(role)
                    .bind(table)
                    .bind(priv_name)
                    .fetch_one(&pool)
                    .await
                    .expect("check table privilege");
            let should_have = expected.contains(&priv_name);
            assert_eq!(
                has_priv, should_have,
                "role {role} privilege {priv_name} on public.{table}: expected {should_have}, got {has_priv}"
            );
            checked += 1;
        }
    }
    assert!(checked >= 7, "measured {checked} privilege cells");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_locks_down_team_agent_lifecycle() {
    let _guard = lock().await;
    let pool = pool().await;
    let table = "team_agent_lifecycle";

    let row: Option<(bool, bool, bool)> = sqlx::query_as(
        "SELECT c.relrowsecurity, c.relforcerowsecurity, \
                EXISTS (SELECT 1 FROM pg_policy p \
                         WHERE p.polrelid = c.oid AND p.polname = 'ws_isolation') \
           FROM pg_class c \
           JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relname = $1",
    )
    .bind(table)
    .fetch_optional(&pool)
    .await
    .expect("inspect team_agent_lifecycle RLS");
    let (rls_enabled, rls_forced, has_policy) =
        row.unwrap_or_else(|| panic!("public.{table} must exist in catalog (#7658)"));
    assert!(
        rls_enabled && rls_forced && has_policy,
        "public.{table} must have ENABLE + FORCE RLS and ws_isolation policy (got rls={rls_enabled}, force={rls_forced}, policy={has_policy})"
    );

    let public_any: bool = sqlx::query_scalar(
        "SELECT has_table_privilege('public', 'public.' || $1, 'SELECT') \
             OR has_table_privilege('public', 'public.' || $1, 'INSERT') \
             OR has_table_privilege('public', 'public.' || $1, 'UPDATE') \
             OR has_table_privilege('public', 'public.' || $1, 'DELETE')",
    )
    .bind(table)
    .fetch_one(&pool)
    .await
    .expect("check PUBLIC privileges");
    assert!(
        !public_any,
        "PUBLIC must hold nothing on public.{table} (#7658)"
    );

    let expected = |role: &str| -> &'static [&'static str] {
        match role {
            "momo_app" => &["SELECT", "INSERT", "UPDATE"],
            "momo_worker" | "momo_relay" | "momo_helper_read" => &["SELECT"],
            _ => &[],
        }
    };

    let mut checked = 0usize;
    for role in [
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
        "momo_key_ledger_worker",
    ] {
        let role_exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(&pool)
                .await
                .expect("check role existence");
        if !role_exists {
            continue;
        }
        for priv_name in [
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "TRUNCATE",
            "REFERENCES",
            "TRIGGER",
        ] {
            let has_priv: bool =
                sqlx::query_scalar("SELECT has_table_privilege($1, 'public.' || $2, $3)")
                    .bind(role)
                    .bind(table)
                    .bind(priv_name)
                    .fetch_one(&pool)
                    .await
                    .expect("check table privilege");
            let should_have = expected(role).contains(&priv_name);
            assert_eq!(
                has_priv, should_have,
                "role {role} privilege {priv_name} on public.{table}: expected {should_have}, got {has_priv}"
            );
            checked += 1;
        }
    }

    let holders: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM pg_roles WHERE rolname IN ('momo_app', 'momo_worker')",
    )
    .fetch_one(&pool)
    .await
    .expect("count holding roles");
    assert_eq!(
        holders, 2,
        "momo_app and momo_worker must exist for this measurement"
    );
    assert!(checked >= 2 * 7, "measured {checked} cells");
}

#[tokio::test]
#[ignore = "needs a migrated isolated PostgreSQL database"]
async fn the_real_database_locks_down_agent_teammate_call() {
    let _guard = lock().await;
    let pool = pool().await;
    let protected: bool = sqlx::query_scalar(
        "SELECT c.relrowsecurity AND c.relforcerowsecurity AND EXISTS \
         (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='ws_isolation') \
         FROM pg_class c WHERE c.oid='public.agent_teammate_call'::regclass",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(protected);
    for role in LOCKDOWN_ROLES
        .into_iter()
        .chain(["public", "momo_key_ledger_worker"])
    {
        if role != "public" && !role_exists(&pool, role).await {
            assert!(
                !matches!(
                    role,
                    "momo_app" | "momo_worker" | "momo_relay" | "momo_notifier"
                ),
                "missing {role}"
            );
            continue;
        }
        for privilege in [
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "TRUNCATE",
            "REFERENCES",
            "TRIGGER",
        ] {
            let actual: bool = sqlx::query_scalar(
                "SELECT has_table_privilege($1::name, 'public.agent_teammate_call', $2)",
            )
            .bind(role)
            .bind(privilege)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(
                actual,
                matches!(
                    (role, privilege),
                    ("momo_app", "SELECT" | "INSERT" | "UPDATE") | ("momo_worker", "SELECT")
                ),
                "{role} {privilege}"
            );
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn memory_tool_receipts_and_worker_functions_are_private() {
    let _guard = lock().await;
    let pool = pool().await;
    let forced: bool = sqlx::query_scalar(
        "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class \
         WHERE oid = 'public.mem_tool_call'::regclass",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(forced);
    let columns: Vec<String> = sqlx::query_scalar(
        "SELECT attname::text FROM pg_attribute \
         WHERE attrelid = 'public.mem_tool_call'::regclass AND attnum > 0 AND NOT attisdropped \
         ORDER BY attnum",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        columns,
        [
            "workspace_id",
            "run_id",
            "tool",
            "recorded_at",
            "code",
            "result_count",
            "result_chars",
        ]
    );
    for role in LOCKDOWN_ROLES.into_iter().chain(["public"]) {
        if role != "public" && !role_exists(&pool, role).await {
            continue;
        }
        let direct: bool = sqlx::query_scalar(
            "SELECT has_table_privilege($1, 'public.mem_tool_call', \
             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')",
        )
        .bind(role)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(!direct, "{role} has direct access to memory tool receipts");
        for sig in [
            "public.mem_log_tool_call(uuid,text,text,integer,integer)",
            "public.mem_tool_candidates(uuid,uuid,uuid,boolean,text,text,uuid,uuid,integer)",
            "public.mem_tool_candidates(uuid,uuid,uuid,boolean,text,text,uuid,uuid,integer,boolean)",
        ] {
            let can_call: bool = sqlx::query_scalar(
                "SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')",
            )
            .bind(role)
            .bind(sig)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(can_call, role == "momo_memory", "{role} {sig}");
        }
    }
}

/// #7679 (ADR-0231 D5 · D7): `channel_file_policy` carries ENABLE + FORCE RLS with
/// `ws_isolation`, grants SELECT/INSERT/UPDATE solely to `momo_app`, revokes PUBLIC,
/// and introduces zero new BYPASSRLS roles.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn the_real_database_locks_down_channel_file_policy() {
    let _guard = lock().await;
    let pool = pool().await;

    let table = "channel_file_policy";
    // #8120 MG4: the memory role only needs the tenant key and the flag.
    let columns: Vec<String> = sqlx::query_scalar(
        "SELECT attname::text FROM pg_attribute
          WHERE attrelid='public.channel_file_policy'::regclass AND attnum > 0 AND NOT attisdropped
            AND has_column_privilege('mem_definer',attrelid,attnum,'SELECT') ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(columns, ["is_confidential", "workspace_id"]);
    let excess: bool = sqlx::query_scalar(
        "SELECT has_table_privilege('mem_definer','public.channel_file_policy','SELECT,DELETE,TRUNCATE,TRIGGER,MAINTAIN')
             OR has_any_column_privilege('mem_definer','public.channel_file_policy','INSERT,UPDATE,REFERENCES')",
    ).fetch_one(&pool).await.unwrap();
    assert!(!excess);
    let row: Option<(bool, bool, bool)> = sqlx::query_as(
        "SELECT c.relrowsecurity, \
                c.relforcerowsecurity, \
                EXISTS ( \
                  SELECT 1 FROM pg_policy p \
                   WHERE p.polrelid = c.oid \
                     AND p.polname = 'ws_isolation' \
                ) \
           FROM pg_class c \
           JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relname = $1",
    )
    .bind(table)
    .fetch_optional(&pool)
    .await
    .expect("inspect channel_file_policy RLS");
    let (rls_enabled, rls_forced, has_policy) =
        row.unwrap_or_else(|| panic!("public.{table} must exist in catalog (#7679)"));
    assert!(
        rls_enabled && rls_forced && has_policy,
        "public.{table} must have ENABLE + FORCE RLS and ws_isolation policy (got rls={rls_enabled}, force={rls_forced}, policy={has_policy})"
    );

    let public_any: bool = sqlx::query_scalar(
        "SELECT has_table_privilege('public', 'public.' || $1, 'SELECT') \
             OR has_table_privilege('public', 'public.' || $1, 'INSERT') \
             OR has_table_privilege('public', 'public.' || $1, 'UPDATE') \
             OR has_table_privilege('public', 'public.' || $1, 'DELETE')",
    )
    .bind(table)
    .fetch_one(&pool)
    .await
    .expect("check PUBLIC privileges");
    assert!(
        !public_any,
        "PUBLIC must hold nothing on public.{table} (#7679)"
    );

    let mut checked = 0usize;
    for role in [
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
        "momo_key_ledger_worker",
    ] {
        let role_exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(&pool)
                .await
                .expect("check role existence");
        if !role_exists {
            continue;
        }
        let expected: &[&str] = if role == "momo_app" {
            &["SELECT", "INSERT", "UPDATE"]
        } else {
            &[]
        };
        for priv_name in [
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "TRUNCATE",
            "REFERENCES",
            "TRIGGER",
        ] {
            let has_priv: bool =
                sqlx::query_scalar("SELECT has_table_privilege($1, 'public.' || $2, $3)")
                    .bind(role)
                    .bind(table)
                    .bind(priv_name)
                    .fetch_one(&pool)
                    .await
                    .expect("check table privilege");
            let should_have = expected.contains(&priv_name);
            assert_eq!(
                has_priv, should_have,
                "role {role} privilege {priv_name} on public.{table}: expected {should_have}, got {has_priv}"
            );
            checked += 1;
        }
    }
    assert!(checked >= 7, "measured {checked} privilege cells");
}

#[tokio::test]
#[ignore = "needs a migrated isolated PostgreSQL database"]
async fn the_real_database_locks_down_github_gate_job() {
    let _guard = lock().await;
    let pool = pool().await;
    let protected: bool = sqlx::query_scalar(
        "SELECT c.relrowsecurity AND c.relforcerowsecurity AND EXISTS \
         (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='ws_isolation') \
         FROM pg_class c WHERE c.oid='public.github_gate_job'::regclass",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(protected);
    for role in LOCKDOWN_ROLES
        .into_iter()
        .chain(["public", "momo_key_ledger_worker"])
    {
        if role != "public" && !role_exists(&pool, role).await {
            assert!(
                !matches!(
                    role,
                    "momo_app" | "momo_worker" | "momo_relay" | "momo_notifier"
                ),
                "missing {role}"
            );
            continue;
        }
        for privilege in [
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "TRUNCATE",
            "REFERENCES",
            "TRIGGER",
        ] {
            let actual: bool = sqlx::query_scalar(
                "SELECT has_table_privilege($1::name, 'public.github_gate_job', $2)",
            )
            .bind(role)
            .bind(privilege)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(
                actual,
                matches!(
                    (role, privilege),
                    ("momo_app", "SELECT" | "INSERT")
                        | ("momo_worker", "SELECT" | "UPDATE" | "DELETE")
                ),
                "{role} {privilege}"
            );
        }
    }
}

#[tokio::test]
#[ignore = "needs a migrated isolated PostgreSQL database"]
async fn the_real_database_locks_down_agent_promotion() {
    let _guard = lock().await;
    let pool = pool().await;
    for table in ["agent_promotion_proposal", "agent_promotion_decision"] {
        let protected: bool = sqlx::query_scalar(
            "SELECT c.relrowsecurity AND c.relforcerowsecurity AND EXISTS \
             (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='ws_isolation') \
             FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace \
             WHERE n.nspname='public' AND c.relname=$1",
        )
        .bind(table)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(
            protected,
            "public.{table} must enforce FORCE RLS + ws_isolation"
        );
        for role in LOCKDOWN_ROLES
            .into_iter()
            .chain(["public", "momo_key_ledger_worker"])
        {
            if role != "public" && !role_exists(&pool, role).await {
                assert!(
                    !matches!(
                        role,
                        "momo_app" | "momo_worker" | "momo_relay" | "momo_notifier"
                    ),
                    "missing {role}"
                );
                continue;
            }
            for privilege in [
                "SELECT",
                "INSERT",
                "UPDATE",
                "DELETE",
                "TRUNCATE",
                "REFERENCES",
                "TRIGGER",
            ] {
                let actual: bool =
                    sqlx::query_scalar("SELECT has_table_privilege($1::name, 'public.' || $2, $3)")
                        .bind(role)
                        .bind(table)
                        .bind(privilege)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                let expected = matches!(
                    (table, role, privilege),
                    (_, "momo_app", "SELECT" | "INSERT" | "UPDATE")
                        | ("agent_promotion_proposal", "momo_worker", "SELECT")
                );
                assert_eq!(actual, expected, "{table} {role} {privilege}");
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs a migrated isolated PostgreSQL database"]
async fn the_real_database_locks_down_github_signal_branch_pr() {
    let _guard = lock().await;
    let pool = pool().await;
    for table in [
        "public.github_signal_branch_pr",
        "public.github_signal_branch_pr_request",
    ] {
        let protected: bool = sqlx::query_scalar(
            "SELECT c.relrowsecurity AND c.relforcerowsecurity AND EXISTS \
             (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='ws_isolation') \
             FROM pg_class c WHERE c.oid = $1::regclass",
        )
        .bind(table)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(
            protected,
            "{table} must have ENABLE + FORCE RLS + ws_isolation"
        );
    }

    // Dedicated worker write role: NOLOGIN NOSUPERUSER NOBYPASSRLS, zero CREATE on public,
    // SET-only (INHERIT FALSE) from momo_worker alone, and passes role_boundary_violations.
    let role_ok: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM pg_roles \
             WHERE rolname = 'momo_github_signal_pr_worker' \
               AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcanlogin \
         ) \
         AND NOT has_schema_privilege('momo_github_signal_pr_worker', 'public', 'CREATE') \
         AND NOT pg_has_role('momo_worker', 'momo_github_signal_pr_worker', 'USAGE') \
         AND pg_has_role('momo_worker', 'momo_github_signal_pr_worker', 'SET')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        role_ok,
        "momo_github_signal_pr_worker must be NOLOGIN NOSUPERUSER NOBYPASSRLS and SET-only for momo_worker"
    );
    let role_violations =
        role_boundary_violations(&pool, "momo_github_signal_pr_worker", None).await;
    assert!(
        role_violations.is_empty(),
        "momo_github_signal_pr_worker failed role boundary checks: {role_violations:?}"
    );
    for other in LOCKDOWN_ROLES.into_iter().chain(["momo_key_ledger_worker"]) {
        if other == "momo_worker" || !role_exists(&pool, other).await {
            continue;
        }
        let member: bool = sqlx::query_scalar(
            "SELECT pg_has_role($1::name, 'momo_github_signal_pr_worker', 'MEMBER')",
        )
        .bind(other)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(
            !member,
            "{other} must not be a member of momo_github_signal_pr_worker"
        );
    }

    for table in [
        "public.github_signal_branch_pr",
        "public.github_signal_branch_pr_request",
    ] {
        for role in LOCKDOWN_ROLES.into_iter().chain([
            "public",
            "momo_key_ledger_worker",
            "momo_github_signal_pr_worker",
        ]) {
            if role != "public" && !role_exists(&pool, role).await {
                assert!(
                    !matches!(
                        role,
                        "momo_app"
                            | "momo_worker"
                            | "momo_relay"
                            | "momo_notifier"
                            | "momo_github_signal_pr_worker"
                    ),
                    "missing {role}"
                );
                continue;
            }
            for privilege in [
                "SELECT",
                "INSERT",
                "UPDATE",
                "DELETE",
                "TRUNCATE",
                "REFERENCES",
                "TRIGGER",
            ] {
                let actual: bool =
                    sqlx::query_scalar("SELECT has_table_privilege($1::name, $2, $3)")
                        .bind(role)
                        .bind(table)
                        .bind(privilege)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                let expected = matches!(
                    (table, role, privilege),
                    (_, "momo_app", "SELECT")
                        | (
                            "public.github_signal_branch_pr",
                            "momo_github_signal_pr_worker",
                            "SELECT" | "INSERT" | "UPDATE" | "DELETE",
                        )
                        | (
                            "public.github_signal_branch_pr_request",
                            "momo_github_signal_pr_worker",
                            "SELECT" | "INSERT",
                        )
                );
                assert_eq!(actual, expected, "{table} {role} {privilege}");
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs a migrated isolated PostgreSQL database"]
async fn the_real_database_locks_down_agent_ownership_transitions() {
    let _guard = lock().await;
    let pool = pool().await;
    for table in [
        "agent_ownership_transition",
        "agent_ownership_transition_notification",
    ] {
        let protected: bool = sqlx::query_scalar(
            "SELECT c.relrowsecurity AND c.relforcerowsecurity AND EXISTS \
             (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='ws_isolation') \
             FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace \
             WHERE n.nspname='public' AND c.relname=$1",
        )
        .bind(table)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(
            protected,
            "public.{table} must enforce FORCE RLS + ws_isolation"
        );
        for role in LOCKDOWN_ROLES
            .into_iter()
            .chain(["public", "momo_key_ledger_worker"])
        {
            if role != "public" && !role_exists(&pool, role).await {
                assert!(
                    !matches!(
                        role,
                        "momo_app" | "momo_worker" | "momo_relay" | "momo_notifier"
                    ),
                    "missing {role}"
                );
                continue;
            }
            for privilege in [
                "SELECT",
                "INSERT",
                "UPDATE",
                "DELETE",
                "TRUNCATE",
                "REFERENCES",
                "TRIGGER",
            ] {
                let actual: bool =
                    sqlx::query_scalar("SELECT has_table_privilege($1::name, 'public.' || $2, $3)")
                        .bind(role)
                        .bind(table)
                        .bind(privilege)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                let expected = matches!(
                    (table, role, privilege),
                    (
                        "agent_ownership_transition",
                        "momo_app",
                        "SELECT" | "INSERT"
                    ) | ("agent_ownership_transition", "momo_worker", "SELECT")
                        | (
                            "agent_ownership_transition_notification",
                            "momo_app",
                            "SELECT" | "INSERT" | "UPDATE"
                        )
                );
                assert_eq!(actual, expected, "{table} {role} {privilege}");
            }
        }
    }
}
