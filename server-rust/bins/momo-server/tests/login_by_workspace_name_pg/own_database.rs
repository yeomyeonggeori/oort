//! Private databases for the two tests that change a database-wide login invariant.
use std::env;
use std::future::Future;
use std::panic::{resume_unwind, AssertUnwindSafe};
use std::sync::Mutex;
use std::time::Instant;

use futures::FutureExt;
use momo_db::{sqlx, PgPool};
use momo_test_support::{database_url, momo_app_pool_at, superuser_pool_at};
use uuid::Uuid;

// Both migrations and bootstrap_roles.sql touch cluster-wide roles.
pub(super) fn prepare(url: &str, cloned: bool) {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    if cloned {
        momo_test_support::apply_bootstrap_roles_at(url);
    } else {
        momo_test_support::apply_schema_and_roles(url);
    }
}

fn runner_template() -> Option<(String, String)> {
    let read = |key| env::var_os(key).map(|v| v.into_string().expect("UTF-8 runner value"));
    let template = read("NIGHTLY_DB_TEMPLATE");
    let target = read("NIGHTLY_LOGIN_TARGET");
    let id = read("NIGHTLY_LOGIN_TEMPLATE_ID");
    if template.is_none() && target.is_none() && id.is_none() {
        return None;
    }
    let target = target.expect("missing login target");
    let id = id.expect("missing template identity");
    assert!(
        valid_binding(
            template.as_deref(),
            &id,
            &target,
            read("PGDATABASE").as_deref(),
            &database_url(),
        ),
        "invalid isolated login database binding"
    );
    Some((id, target))
}

fn valid_binding(
    template: Option<&str>,
    id: &str,
    target: &str,
    pg_database: Option<&str>,
    url: &str,
) -> bool {
    let numbers = |v: &str| {
        v.split('_').count() == 3
            && v.split('_')
                .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
    };
    let (_, query) = url.split_once('?').unwrap_or((url, ""));
    template == Some("nt_template")
        && numbers(id)
        && target.strip_prefix("nt_").is_some_and(numbers)
        && pg_database == Some(target)
        && url
            .parse::<sqlx::postgres::PgConnectOptions>()
            .is_ok_and(|opts| {
                opts.get_database() == Some(target)
                    && matches!(opts.get_host(), "localhost" | "127.0.0.1" | "::1")
            })
        && (query.is_empty() || query == "sslmode=disable")
}

fn url_for(name: &str) -> String {
    let base = database_url();
    let (head, tail) = base.split_once("://").expect("a postgres URL");
    let (authority, rest) = tail.split_once('/').unwrap_or((tail, ""));
    let query = rest.split_once('?').map(|(_, query)| format!("?{query}"));
    format!("{head}://{authority}/{name}{}", query.unwrap_or_default())
}

// Re-read the sealed catalog row before each CREATE. Never interpolate a
// caller-provided source name into DDL, even when the receipt looks plausible.
async fn check_template(admin: &PgPool, expected: &str) {
    let actual: Option<String> = sqlx::query_scalar(
        "SELECT concat_ws('_', system_identifier, d.oid, d.xmin)
         FROM pg_control_system(), pg_database d
         WHERE d.datname='nt_template' AND NOT d.datallowconn AND NOT d.datistemplate
           AND d.datdba=current_user::regrole AND pg_stat_get_db_numbackends(d.oid)=0",
    )
    .fetch_optional(admin)
    .await
    .expect("check template identity");
    assert_eq!(
        actual.as_deref(),
        Some(expected),
        "unsealed or replaced template"
    );
}

async fn database_oid(admin: &PgPool, name: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT oid::bigint FROM pg_database WHERE datname=$1 AND datdba=current_user::regrole",
    )
    .bind(name)
    .fetch_one(admin)
    .await
    .expect("identify own database")
}

pub(super) struct OwnDatabase;

impl OwnDatabase {
    pub(super) async fn run<F: Future<Output = ()>>(
        label: &str,
        test: impl FnOnce(PgPool, PgPool) -> F,
    ) {
        let template = runner_template();
        super::ensure_schema_and_roles();
        let started = Instant::now();
        let admin = superuser_pool_at(&url_for("postgres"), 1).await;
        let source = match &template {
            Some((id, _)) => {
                check_template(&admin, id).await;
                " TEMPLATE nt_template"
            }
            None => "",
        };
        assert!(matches!(label, "count" | "placeholder"));
        let name = format!("login6175_{label}_{}", Uuid::new_v4().simple());
        let url = url_for(&name);
        sqlx::query(&format!("CREATE DATABASE {name}{source}"))
            .execute(&admin)
            .await
            .expect("create a database of its own");
        let oid = database_oid(&admin, &name).await;
        let created = started.elapsed();
        let cloned = template.is_some();
        let mut pools = Vec::new();
        let result = AssertUnwindSafe(async {
            if let Some((id, target)) = &template {
                // The runner can finish cleanup if this process is interrupted.
                sqlx::query(&format!(
                    "COMMENT ON DATABASE {name} IS 'login6175:{target}:{oid}'"
                ))
                .execute(&admin)
                .await
                .expect("tag nested database");
                check_template(&admin, id).await;
            }
            let migrate_url = url.clone();
            tokio::task::spawn_blocking(move || prepare(&migrate_url, cloned))
                .await
                .expect("prepare own database");
            let su = superuser_pool_at(&url, 4).await;
            pools.push(su.clone());
            let app = momo_app_pool_at(&url, 8).await;
            pools.push(app.clone());
            for (pool, role) in [(&su, false), (&app, true)] {
                let bound: bool = sqlx::query_scalar(
                    "SELECT current_database()=$1 AND CASE WHEN $2
                     THEN rolname='momo_app' AND NOT rolsuper AND NOT rolbypassrls
                       AND NOT EXISTS (SELECT FROM public.workspace)
                     ELSE rolsuper AND (SELECT count(*)=1 AND bool_and(slug='demo') FROM public.workspace)
                       AND NOT EXISTS (SELECT FROM public.token)
                       AND to_regclass('public.login6175_bcrypt_runs') IS NULL
                     END FROM pg_roles WHERE rolname=current_user",
                )
                .bind(&name)
                .bind(role)
                .fetch_one(pool)
                .await
                .expect("role and database");
                assert!(bound, "wrong database, role or initial login rows");
            }
            if env::var_os("MOMO_LOGIN_BENCH").is_some() {
                eprintln!(
                    "login_setup {label} cloned={cloned} create_us={} ready_us={}",
                    created.as_micros(),
                    started.elapsed().as_micros()
                );
            }
            test(su, app).await;
        })
        .catch_unwind()
        .await;
        // The HTTP server holds another handle. Close the pools, including on
        // panic, before dropping the exact database this invocation created.
        for pool in pools {
            pool.close().await;
        }
        assert_eq!(database_oid(&admin, &name).await, oid, "replaced database");
        sqlx::query(&format!("DROP DATABASE {name}"))
            .execute(&admin)
            .await
            .expect("drop own database");
        admin.close().await;
        if let Err(error) = result {
            resume_unwind(error);
        }
    }
}

#[test]
fn runner_binds_only_the_sealed_template_to_its_own_target() {
    let target = "nt_123_456_1";
    let url = "postgres://localhost/nt_123_456_1";
    let valid = |name, id, db, url| valid_binding(name, id, target, db, url);
    let template = Some("nt_template");
    let id = "1234_5678_90";
    assert!(valid(template, id, Some(target), url));
    for other in [
        None,
        Some("postgres"),
        Some("momo"),
        Some(target),
        Some("nt_template;"),
    ] {
        assert!(!valid(other, id, Some(target), url));
    }
    assert!(!valid(template, "", Some(target), url));
    assert!(!valid(
        template,
        id,
        Some(target),
        "postgres://remote.invalid/nt_123_456_1"
    ));
    assert!(!valid(template, id, Some("momo"), url));
    assert!(!valid(
        template,
        id,
        Some(target),
        "postgres://localhost/momo"
    ));
    assert!(!valid(
        template,
        id,
        Some(target),
        &format!("{url}?dbname=momo")
    ));
}
