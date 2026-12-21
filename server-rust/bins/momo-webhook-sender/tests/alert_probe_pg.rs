//! #7063 — the alert probe reads heartbeats and the migration ledger as the sender's own role
//! (`momo_relay`) with no api running; a failed read is unknown, never normal; no grant changes.

use momo_db::migrate::default_migrations_dir;
use momo_db::sqlx::{self, postgres::PgConnectOptions};
use momo_db::PgPool;
use momo_test_support::{database_url, ensure_schema_and_roles, momo_relay_pool, superuser_pool};
use momo_webhook_sender::alert_probe::{count_migration_files as files, observe, AlertKind as K};
use momo_webhook_sender::alert_probe::{Probe, ProbeFailure as F};

type Sample = (&'static str, f64, i64, i64, i64);

/// Fixture only (superuser): the workers' own upsert cannot move `last_seen_at` back.
async fn plant(admin: &PgPool, (service, seen, pending, oldest, fails): Sample) {
    let sql = format!(
        "INSERT INTO worker_heartbeat (service, last_seen_at, pending_count, oldest_pending_seconds, \
           recent_failure_count, last_drain_progress_at) \
         VALUES ($1, now() - interval '{seen} seconds', {pending}, {oldest}, {fails}, now()) \
         ON CONFLICT (service) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at, status = 'ok', \
           pending_count = {pending}, oldest_pending_seconds = {oldest}, \
           recent_failure_count = {fails}, last_error_code = NULL, last_drain_progress_at = now()"
    );
    let insert = sqlx::query(&sql).bind(service);
    insert.execute(admin).await.expect("plant a heartbeat row");
}

fn all(probes: &[Probe], reading: Result<bool, F>) -> bool {
    probes.iter().all(|p| p.reading == reading)
}

async fn raised(pool: &PgPool, expected: Result<i64, F>) -> Vec<K> {
    let probes = observe(pool, expected).await;
    assert!(probes.iter().all(|p| p.reading.is_ok()), "{probes:?}");
    let abnormal = probes.iter().filter(|p| p.reading == Ok(true));
    abnormal.map(|p| p.kind).collect()
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL)"]
async fn the_sender_role_tells_four_samples_and_the_ledger_apart_without_the_api() {
    ensure_schema_and_roles();
    let (admin, sender) = (superuser_pool().await, momo_relay_pool().await);
    let expected = files(&default_migrations_dir());
    for service in ["relay", "webhook-sender", "notifier", "agent-worker"] {
        plant(&admin, (service, 5.0, 0, 0, 0)).await;
    }
    assert_eq!(raised(&sender, expected).await, vec![]);
    let samples = [
        (("relay", 5.0, 3, 60, 0), K::RelayLagging),
        (("webhook-sender", 120.0, 0, 0, 0), K::WebhookSenderStalled),
        (("notifier", 5.0, 0, 0, 2), K::PushFailing),
        (("agent-worker", 5.0, 1, 600, 0), K::AgentWorkerStalled),
    ];
    for (sample, kind) in samples {
        plant(&admin, sample).await;
        assert_eq!(raised(&sender, expected).await, vec![kind], "{sample:?}");
        plant(&admin, (sample.0, 5.0, 0, 0, 0)).await;
    }
    for other in [expected.map(|n| n + 1), expected.map(|n| n - 1)] {
        assert_eq!(raised(&sender, other).await, vec![K::MigrationMismatch]);
    }
    // A role holding no grant on either table: denied and reported, not normal.
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    let pool = PgPool::connect_with(options.options([("role", "pg_monitor")])).await;
    let probes = observe(&pool.expect("connect for the no-grant role"), expected).await;
    assert!(all(&probes, Err(F::PermissionDenied)), "{probes:?}");
    // A dead connection is a database failure, not a healthy install.
    sender.close().await;
    let probes = observe(&sender, expected).await;
    assert!(all(&probes, Err(F::Database)), "{probes:?}");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL)"]
async fn monitor_runs_independently_while_normal_delivery_is_blocked() {
    use momo_db::{
        InstallationAlertEvent as E, WorkerService, INSTALLATION_ALERT_ADMIN_GUC as ADM,
    };
    use momo_test_support::{momo_app_pool, test_lock};
    use momo_webhook::{HostResolver, OutboundUrlError};
    use momo_webhook_sender::{alert_gate::Observation::Unknown, alert_sender::send_alert};
    use momo_webhook_sender::{
        alert_status::StatusKind as Sk, AlertMonitor, DeliveryResult as D, SenderConfig,
    };
    use std::{
        collections::BTreeSet,
        net::{IpAddr, Ipv4Addr},
        time::Duration,
    };
    use tokio::time::Instant;
    struct Pub;
    impl HostResolver for Pub {
        async fn resolve(&self, _: &str) -> Result<Vec<IpAddr>, OutboundUrlError> {
            Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))])
        }
    }
    async fn n(p: &PgPool, q: &str) -> i64 {
        sqlx::query_scalar(q).fetch_one(p).await.unwrap()
    }
    async fn ex(p: &PgPool, q: &str) {
        sqlx::query(q).execute(p).await.unwrap();
    }
    let (_g, _) = (test_lock().await, ensure_schema_and_roles());
    let (su, rl, app) = (
        superuser_pool().await,
        momo_relay_pool().await,
        momo_app_pool().await,
    );
    ex(&su, "DELETE FROM public.installation_alert_audit").await;
    let ws: uuid::Uuid = sqlx::query_scalar("SELECT id FROM public.workspace LIMIT 1")
        .fetch_one(&su)
        .await
        .unwrap();
    let bid: i64 = sqlx::query_scalar(
        "INSERT INTO public.outbox (workspace_id,kind,status,method,payload,partition_key,lease_owner,lease_acquired_at,lease_expires_at) \
         VALUES ($1,'webhook_delivery','processing','post','{}'::jsonb,$1,uuidv7(),now(),now()+interval '10 minutes') RETURNING id",
    ).bind(ws).fetch_one(&su).await.unwrap();
    let wh = "SELECT count(*) FROM public.outbox WHERE kind = 'webhook_delivery'";
    let before = n(&su, wh).await;
    for s in ["relay", "webhook-sender", "notifier", "agent-worker"] {
        plant(&su, (s, 5.0, 0, 0, 0)).await;
    }
    let down = [
        (Sk::SchedulerOverdue, Unknown),
        (Sk::StorageFailing, Unknown),
    ];
    let (t0, mut n0) = (Instant::now(), 0usize);
    let mut off = AlertMonitor::new(rl.clone(), SenderConfig::for_target("db", "k"));
    for s in [0, 120] {
        let r = off.step_with(t0 + Duration::from_secs(s), down, |_| {
            n0 += 1;
            async {}
        });
        assert!(r.await.is_empty() && n0 == 0);
    }
    let mut c = SenderConfig::for_target("db", "k");
    (c.alert_enabled, c.alert_url) = (true, Some("https://alerts.example.invalid/pg-7789".into()));
    c.alert_disabled_workers = BTreeSet::from([WorkerService::Notifier]);
    let mut mon = AlertMonitor::new(rl.clone(), c.clone());
    let app_n = n(&su, "SELECT count(*)::bigint FROM schema_migrations").await;
    mon.set_expected_migrations(Ok(app_n));
    ex(
        &su,
        "DELETE FROM worker_heartbeat WHERE service = 'notifier'",
    )
    .await;
    let send = |ev: E| {
        let (c, p) = (c.clone(), rl.clone());
        async move {
            let ok = |_, _, _, _| async { D::Ok(200) };
            let r = send_alert(&c, ev.as_str(), Some(&p), &Pub, Duration::ZERO, ok).await;
            assert_eq!(r, Some(momo_db::AlertSendResult::Sent));
        }
    };
    let at = |s| t0 + Duration::from_secs(s);
    plant(&su, ("relay", 5.0, 3, 60, 0)).await;
    for s in [0, 119] {
        assert!(mon.step_with(at(s), down, send).await.is_empty());
    }
    plant(&su, ("relay", 5.0, 0, 0, 0)).await;
    assert!(mon.step_with(at(119), down, send).await.is_empty());
    plant(&su, ("relay", 95.0, 0, 0, 0)).await;
    for (s, w) in [
        (200, vec![]),
        (319, vec![]),
        (320, vec![E::RelayLagging]),
        (320, vec![]),
        (350, vec![]),
    ] {
        assert_eq!(mon.step_with(at(s), down, send).await, w);
    }
    plant(&su, ("relay", 5.0, 0, 0, 0)).await;
    assert_eq!(
        mon.step_with(at(380), down, send).await,
        vec![E::RelayRecovered]
    );
    assert!(mon.step_with(at(380), down, send).await.is_empty());
    mon.set_expected_migrations(Ok(app_n + 1));
    for (s, w) in [
        (500, vec![]),
        (619, vec![]),
        (620, vec![E::MigrationMismatch]),
    ] {
        assert_eq!(mon.step_with(at(s), down, send).await, w);
    }
    mon.set_expected_migrations(Ok(app_n));
    assert_eq!(
        mon.step_with(at(650), down, send).await,
        vec![E::DatabaseRecovered]
    );
    assert_eq!(n(&su, wh).await, before);
    let mut tx = app.begin().await.unwrap();
    sqlx::query("SELECT set_config($1, 'on', true)")
        .bind(ADM)
        .execute(&mut *tx)
        .await
        .unwrap();
    let q = "SELECT event FROM public.installation_alert_audit \
             WHERE result = 'sent' ORDER BY recorded_at, ctid";
    let evs: Vec<String> = sqlx::query_scalar(q).fetch_all(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    let want = [
        "system.relay.lagging",
        "system.relay.recovered",
        "system.database.migration_mismatch",
        "system.database.recovered",
    ];
    assert_eq!(evs, want);
    assert_eq!(
        n(
            &su,
            "SELECT count(*) FROM public.installation_alert_audit t WHERE t::text LIKE '%pg-7789%'"
        )
        .await,
        0
    );
    sqlx::query("DELETE FROM public.outbox WHERE id = $1")
        .bind(bid)
        .execute(&su)
        .await
        .unwrap();
}
