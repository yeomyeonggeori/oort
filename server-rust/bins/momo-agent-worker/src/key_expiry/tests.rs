use super::*;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use crate::{provider::MockChatProvider, WorkerConfig};
use chrono::{DateTime, Utc};
use momo_provider_probe::KeyCredit;
use momo_settings::{replace_chain, seal_bearer, upsert_link};
use momo_test_support::{database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool};
use uuid::Uuid;

const MASTER: &str = "expiry-worker-master-8591";
const CANARY: &str = "sk-expiry-canary-8591";
const OLD: i64 = 946684800123;

fn worker(pool: PgPool) -> AgentWorker {
    let mut config = WorkerConfig::for_target(database_url());
    config.provider_link_master_key = Some(MASTER.into());
    AgentWorker::new(pool, Arc::new(MockChatProvider::echo()), config)
}

async fn seed(backups: &[(&str, bool)]) -> (PgPool, Uuid) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let editor = Uuid::new_v4();
    let mut tx = su.begin().await.unwrap();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(editor)
        .bind(format!("expiry-{editor}"))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1, $1, 'human', 'editor', 'editor')")
        .bind(editor).execute(&mut *tx).await.unwrap();
    upsert_link(
        &mut tx,
        EXPIRY_BASE_URL,
        &seal_bearer(CANARY, MASTER).unwrap(),
        "external-hermes",
        editor,
    )
    .await
    .unwrap();
    let entries: Vec<_> = backups
        .iter()
        .enumerate()
        .map(|(index, (url, enabled))| {
            let key = format!("{CANARY}-{}", index + 1);
            (
                index as i32 + 1,
                url.to_string(),
                seal_bearer(&key, MASTER).unwrap(),
                "external-hermes".into(),
                *enabled,
            )
        })
        .collect();
    replace_chain(&mut tx, &entries, editor).await.unwrap();
    tx.commit().await.unwrap();
    (su, editor)
}

fn reply(status: Option<u16>, expiry: Option<i64>) -> ProbeReport {
    ProbeReport {
        outcome: match status {
            Some(200) => ProbeOutcome::Ok,
            Some(429) => ProbeOutcome::RateLimited,
            _ => ProbeOutcome::Unreachable,
        },
        reason: None,
        method: ProbeMethod::Key,
        http_status: status,
        latency_ms: 1,
        model_count: None,
        model_ids: None,
        model_ids_truncated: false,
        rate_limit: None,
        retry_after_seconds: (status == Some(429)).then_some(90000),
        credit: Some(KeyCredit {
            expires_at_ms: expiry,
            ..Default::default()
        }),
        account_credit: None,
        account_credit_needs_management_key: false,
    }
}

type Times = (Option<DateTime<Utc>>, Option<DateTime<Utc>>, DateTime<Utc>);
async fn times(pool: &PgPool) -> Times {
    sqlx::query_as("SELECT key_expires_at, key_expiry_checked_at, updated_at FROM provider_link")
        .fetch_one(pool)
        .await
        .unwrap()
}

#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<u8>>>);
impl std::io::Write for Capture {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn two_workers_share_one_claim_and_skip_other_destinations() {
    let (su, _) = seed(&[
        ("https://openrouter.ai/api/v1/", true),
        ("https://openrouter.ai:443/api/v1", true),
        (EXPIRY_BASE_URL, false),
        (EXPIRY_BASE_URL, true),
    ])
    .await;
    sqlx::query("UPDATE provider_link_chain SET key_expires_at=now()+interval '8 days', key_expiry_checked_at=now()-interval '2 days' WHERE position=4")
        .execute(&su).await.unwrap();
    let before = times(&su).await;
    let a = worker(momo_worker_pool().await);
    let b = worker(momo_worker_pool().await);
    let mut blocked = worker(momo_worker_pool().await);
    blocked.config.model_vault_epoch_ledger_path = Some("missing-epoch-8591".into());
    let hits = AtomicUsize::new(0);
    let send = |key: String| {
        assert!(key == CANARY, "unexpected destination or disabled key");
        hits.fetch_add(1, Ordering::SeqCst);
        async { reply(Some(200), Some(OLD)) }
    };
    blocked.check_key_expiries(send).await.unwrap();
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    let capture = Capture::default();
    let writer = capture.clone();
    let _guard = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_writer(move || writer.clone())
            .finish(),
    );
    let (left, right) = tokio::join!(a.check_key_expiries(send), b.check_key_expiries(send));
    left.unwrap();
    right.unwrap();
    a.check_key_expiries(send).await.unwrap();
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    let (expires, checked, updated) = times(&su).await;
    assert_eq!(expires.unwrap().timestamp_millis(), OLD);
    assert!(checked.is_some());
    assert_eq!(updated, before.2);
    let written = capture
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let logs = String::from_utf8(written).unwrap();
    assert!(logs.contains("team key expiry check"));
    assert!(!logs.contains(CANARY) && !logs.contains(MASTER));
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn expired_date_survives_failures_and_retry_after_does_not_block_backup() {
    let (su, _) = seed(&[(EXPIRY_BASE_URL, true)]).await;
    let w = worker(momo_worker_pool().await);
    let old = DateTime::<Utc>::from_timestamp_millis(OLD).unwrap();
    sqlx::query("UPDATE provider_link SET key_expires_at=$1")
        .bind(old)
        .execute(&su)
        .await
        .unwrap();
    for (status, expiry) in [
        (None, None),
        (Some(500), Some(1)),
        (Some(200), None),
        (Some(429), Some(2)),
    ] {
        sqlx::query("UPDATE provider_link SET key_expiry_checked_at=now()-interval '25 hours'")
            .execute(&su)
            .await
            .unwrap();
        let calls = AtomicUsize::new(0);
        w.check_key_expiries(|key| {
            let primary = key == CANARY;
            if primary {
                calls.fetch_add(1, Ordering::SeqCst);
            }
            async move {
                if primary {
                    reply(status, expiry)
                } else {
                    reply(Some(200), Some(OLD))
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let (date, checked, _) = times(&su).await;
        assert_eq!(date, Some(old));
        assert!(checked.unwrap() > Utc::now() - chrono::Duration::minutes(1));
    }
    assert!(times(&su).await.1.unwrap() > Utc::now() + chrono::Duration::hours(24));
    let backup: DateTime<Utc> =
        sqlx::query_scalar("SELECT key_expires_at FROM provider_link_chain WHERE position=1")
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(backup, old);
    sqlx::query(
        "UPDATE provider_link SET key_expiry_checked_at=key_expiry_checked_at-interval '26 hours'",
    )
    .execute(&su)
    .await
    .unwrap();
    let retries = AtomicUsize::new(0);
    w.check_key_expiries(|_| {
        retries.fetch_add(1, Ordering::SeqCst);
        async { reply(None, None) }
    })
    .await
    .unwrap();
    assert_eq!(retries.load(Ordering::SeqCst), 0);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn late_reply_cannot_stamp_a_replacement() {
    let (su, editor) = seed(&[]).await;
    let w = worker(momo_worker_pool().await);
    w.check_key_expiries(|_| {
        let pool = su.clone();
        async move {
            let mut conn = pool.acquire().await.unwrap();
            upsert_link(
                &mut conn,
                EXPIRY_BASE_URL,
                &seal_bearer("sk-replacement", MASTER).unwrap(),
                "external-hermes",
                editor,
            )
            .await
            .unwrap();
            reply(Some(200), Some(OLD))
        }
    })
    .await
    .unwrap();
    let (expires, checked, _) = times(&su).await;
    assert_eq!((expires, checked), (None, None));
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn environment_and_replaced_backup_cannot_receive_a_manual_result() {
    let (pool, editor) = seed(&[(EXPIRY_BASE_URL, true)]).await;
    let mut conn = pool.acquire().await.unwrap();
    let head = read_link(&mut conn).await.unwrap();
    let chain = read_chain(&mut conn).await.unwrap();
    let entry = |position: i32, source: &str| {
        serde_json::json!({
            "position":position, "source":source, "mode":"external-hermes",
            "endpointLabel":"openrouter.ai","enabled":true,"ok":true,"disposition":"ok",
            "probe":{"outcome":"ok","method":"key","httpStatus":200,"latencyMs":1,
                "credit":{"expiresAtMs":OLD},"probedAtMs":OLD,"cached":false}
        })
    };
    let reply: ModelVaultProbeResponse = serde_json::from_value(serde_json::json!({
        "entries":[entry(0,"environment"),entry(1,"chain")]
    }))
    .unwrap();
    let mut tx = pool.begin().await.unwrap();
    replace_chain(
        &mut tx,
        &[(
            1,
            EXPIRY_BASE_URL.into(),
            seal_bearer("sk-replacement", MASTER).unwrap(),
            "external-hermes".into(),
            true,
        )],
        editor,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    record_manual(&pool, head.as_ref(), &chain, &reply).await;
    assert!(times(&pool).await.0.is_none());
    let fresh: bool = sqlx::query_scalar("SELECT key_expires_at IS NULL AND key_expiry_checked_at IS NULL FROM provider_link_chain WHERE position=1").fetch_one(&pool).await.unwrap();
    assert!(fresh);
}
