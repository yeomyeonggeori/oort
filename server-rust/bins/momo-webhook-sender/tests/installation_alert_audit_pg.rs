//! #7118 (ADR-0234 D4 · H5): the installation alert send record on a real PostgreSQL with the real
//! runtime roles. The sender (`momo_relay`) records a send and nothing else, no other role writes,
//! `momo_app` reads only under the operator GUC, and a row is a closed event, a closed result and
//! the database clock: there is no column for an address, a payload or a token.

use momo_db::sqlx::{self, Error};
use momo_db::{record_installation_alert as record, AlertSendResult as R};
use momo_db::{InstallationAlertEvent as E, PgPool, INSTALLATION_ALERT_ADMIN_GUC as ADMIN};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, momo_notifier_pool, test_lock};
use momo_test_support::{momo_relay_pool, momo_worker_pool, superuser_pool};

const MIGRATION: &str =
    include_str!("../../../../server/Migrations/236_installation_alert_audit.sql");
const T: &str = "public.installation_alert_audit";
const WS: (&str, &str) = ("app.workspace_id", "00000000-0000-4000-8000-000000007118");
const BANNED: [&str; 5] = [
    "BYPASSRLS",
    "CREATE ROLE",
    "ALTER ROLE",
    "DEFINER",
    "ALTER DEFAULT",
];

fn sqlstate<V: std::fmt::Debug>(outcome: Result<V, Error>) -> String {
    let error = outcome.expect_err("must be refused");
    let code = error.as_database_error().and_then(|db| db.code());
    code.map_or_else(|| error.to_string(), |c| c.into_owned())
}

/// Run and commit one statement in a transaction carrying only `gucs`; a row's first column.
async fn run(pool: &PgPool, gucs: &[(&str, &str)], sql: &str) -> Result<Option<i64>, Error> {
    let mut tx = pool.begin().await?;
    for (name, value) in gucs {
        let set = sqlx::query("SELECT set_config($1, $2, true)").bind(name);
        set.bind(value).execute(&mut *tx).await?;
    }
    let row = sqlx::query_scalar(sql).fetch_optional(&mut *tx).await?;
    tx.commit().await?;
    Ok(row)
}

async fn rows(pool: &PgPool, gucs: &[(&str, &str)]) -> Option<i64> {
    let sql = format!("SELECT count(*) FROM {T}");
    run(pool, gucs, &sql).await.unwrap()
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL)"]
async fn only_the_sender_records_a_send_and_only_the_operator_reads_it() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let relay = momo_relay_pool().await;
    let app = momo_app_pool().await;
    let delete = format!("DELETE FROM {T}");
    run(&su, &[], &delete).await.expect("fixture reset");
    let sent = record(&relay, E::RelayLagging, R::Sent).await;
    sent.expect("the sender records");
    assert_eq!(rows(&su, &[]).await, Some(1));
    // The sender reads, rewrites, deletes, empties, back-dates and picks ids for nothing.
    let lagging = "'system.relay.lagging', 'sent'";
    for sql in [
        format!("SELECT count(*) FROM {T}"),
        format!("UPDATE {T} SET result = 'failed'"),
        delete,
        format!("TRUNCATE {T}"),
        format!("INSERT INTO {T} (event, result, recorded_at) VALUES ({lagging}, now())"),
        format!("INSERT INTO {T} (id, event, result) VALUES (gen_random_uuid(), {lagging})"),
    ] {
        assert_eq!(sqlstate(run(&relay, &[], &sql).await), "42501", "{sql}");
    }
    for pool in [momo_worker_pool().await, momo_notifier_pool().await] {
        let refused = sqlstate(record(&pool, E::PushFailing, R::Sent).await);
        assert_eq!(refused, "42501");
    }
    // momo_app (a workspace admin's tenant transaction, the status-token route, even the operator
    // GUC) writes nothing and reads only inside the operator transaction.
    let insert = format!("INSERT INTO {T} (event, result) VALUES ({lagging})");
    for gucs in [vec![], vec![WS], vec![(ADMIN, "on")]] {
        let refused = sqlstate(run(&app, &gucs, &insert).await);
        assert_eq!(refused, "42501", "{gucs:?}");
    }
    assert_eq!(rows(&su, &[]).await, Some(1), "refused writes left no row");
    for (gucs, seen) in [
        (vec![WS], 0),
        (vec![(ADMIN, "off")], 0),
        (vec![(ADMIN, "on")], 1),
    ] {
        assert_eq!(rows(&app, &gucs).await, Some(seen), "{gucs:?}");
    }
    assert_eq!(rows(&app, &[]).await, Some(0));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL)"]
async fn a_send_is_told_apart_by_event_result_and_time_only() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let (su, relay) = (superuser_pool().await, momo_relay_pool().await);
    let columns: Vec<String> = sqlx::query_scalar(
        "SELECT attname::text FROM pg_attribute WHERE attnum > 0 AND NOT attisdropped \
           AND attrelid = 'public.installation_alert_audit'::regclass ORDER BY attnum",
    )
    .fetch_all(&su)
    .await
    .expect("columns");
    assert_eq!(columns, ["id", "event", "result", "recorded_at"]);
    for &event in E::ALL {
        for &result in R::ALL {
            let wrote = record(&relay, event, result).await;
            wrote.unwrap_or_else(|e| panic!("{}: {e}", event.as_str()));
        }
    }
    // Free text carrying an address, a payload or a token fragment never lands.
    let marker = "https://hooks.example.invalid/services/T7118/tok-7118-secret";
    for pair in [
        format!("'{marker}', 'sent'"),
        format!("'system.push.failing', '{marker}'"),
    ] {
        let sql = format!("INSERT INTO {T} (event, result) VALUES ({pair})");
        assert_eq!(sqlstate(run(&relay, &[], &sql).await), "23514", "{sql}");
    }
    let scan = format!("SELECT count(*) FROM {T} t WHERE t::text ~ 'example.invalid|tok-7118'");
    assert_eq!(run(&su, &[], &scan).await.unwrap(), Some(0));
}

/// The migration grants on its own table only and makes no role, definer or default-privilege
/// change, so no runtime role gains anything on another table. Runs without a database.
#[test]
fn the_migration_touches_no_other_table_or_role() {
    let code: Vec<&str> = MIGRATION
        .lines()
        .filter(|l| !l.trim_start().starts_with("--"))
        .collect();
    let upper = code.join("\n").to_uppercase();
    assert_eq!(BANNED.iter().find(|word| upper.contains(*word)), None);
    let grants: Vec<_> = code
        .iter()
        .filter(|l| l.to_uppercase().contains("GRANT "))
        .collect();
    assert_eq!(grants.len(), 2, "{grants:?}");
    for line in grants {
        assert!(line.contains(&format!("ON TABLE {T} TO")), "{line}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL)"]
async fn direct_alert_records_sent_and_failed_with_zero_webhook_delivery_rows() {
    use momo_webhook::{HostResolver, OutboundUrlError};
    use momo_webhook_sender::{alert_sender::send_alert, DeliveryResult as D, SenderConfig};
    use std::net::{IpAddr, Ipv4Addr};
    struct Pub;
    impl HostResolver for Pub {
        async fn resolve(&self, _: &str) -> Result<Vec<IpAddr>, OutboundUrlError> {
            Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))])
        }
    }
    let (_g, _) = (test_lock().await, ensure_schema_and_roles());
    let (su, rl) = (superuser_pool().await, momo_relay_pool().await);
    let app = momo_app_pool().await;
    run(&su, &[], &format!("DELETE FROM {T}")).await.unwrap();
    let wh = "SELECT count(*) FROM public.outbox WHERE kind = 'webhook_delivery'";
    let before = run(&su, &[], wh).await.unwrap();
    let mut c = SenderConfig::for_target("db", "k");
    (c.alert_enabled, c.alert_url) = (true, Some("https://alerts.example.invalid/pg-7778".into()));
    let z = std::time::Duration::ZERO;
    let ok = |_, _, _, _| async { D::Ok(200) };
    let fl = |_, _, _, _| async { D::ServerFailure(503) };
    let r1 = send_alert(&c, "system.relay.lagging", Some(&rl), &Pub, z, ok).await;
    let r2 = send_alert(&c, "system.push.failing", Some(&rl), &Pub, z, fl).await;
    let after = run(&su, &[], wh).await.unwrap();
    assert_eq!((r1, r2, after), (Some(R::Sent), Some(R::Failed), before));
    let q = format!("SELECT count(*) FROM {T} WHERE (event,result) IN (('system.relay.lagging','sent'),('system.push.failing','failed'))");
    assert_eq!(rows(&app, &[(ADMIN, "on")]).await, Some(2));
    assert_eq!(run(&app, &[(ADMIN, "on")], &q).await.unwrap(), Some(2));
    let leak = format!("SELECT count(*) FROM {T} t WHERE t::text LIKE '%pg-7778%'");
    assert_eq!(run(&su, &[], &leak).await.unwrap(), Some(0));
}
