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
