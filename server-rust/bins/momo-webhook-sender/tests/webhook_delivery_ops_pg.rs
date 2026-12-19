//! **#6746 — the operator's half of outbound delivery, against a real Postgres.**
//!
//! | test | what turns it RED |
//! |---|---|
//! | `the_delivery_log_records_an_attempt_and_never_the_body` | the sender's log write removed, or a body/URL column or value reaching the log |
//! | `a_test_ping_reaches_only_its_own_subscription_and_leaves_the_ledger_alone` | the single-subscription enqueue fanned out, or a test failure counted against the subscription |
//! | `a_redelivery_has_a_new_delivery_id_the_same_event_id_and_says_so` | the new row reusing the old id, a changed event, the `X-Momo-Redelivery` marker dropped, or a non-failed / out-of-window row being re-deliverable |
//! | `during_an_overlap_both_signatures_ride_and_after_it_only_the_new_one` | the previous secret not signing during the overlap, or still signing after it |
//! | `the_disable_rule_by_failure_class` | any cell of the class table (410 at once, 4xx/timeout/5xx counted, 429 not, success resets) |
//! | `a_gone_adapter_endpoint_is_switched_off_once_through_the_one_ledger` | a Slack/Discord gone endpoint switched off by a second path (two audit lines), the #6751 audit fields (`provider_code`, `url_masked`) dropped, or a disabled subscription sent to again |
//! | `a_gone_destination_switches_off_without_adding_a_failure` | switching off for a gone destination adding one to `delivery_failure_count` (or to the audit line's `failure_count`) under either rule |
//! | `a_send_that_fails_before_it_starts_closes_its_pending_log_line` | a path that fails a row before the send (stored URL refused, sealed URL not opening) settling the queue row without closing the delivery-log line the api wrote as `pending` |
//! | `purge_removes_only_finished_rows_past_retention` | the purge naming `pending` / `processing` (rows with an old `processed_at` included), or ignoring the window |
//! | `only_the_sender_role_rewrites_or_purges_the_delivery_log` | the log table's role lockdown widened (worker/notifier reach it, the api updates or deletes) or narrowed (the sender cannot advance or purge, the api cannot insert), or the policy erroring on an unbound tenant |
//! | `a_send_never_starts_on_an_expired_lease` | the lease renewal before the send removed |
//!
//! `#[ignore]` because it needs a real Postgres with the #6746 migration
//! applied. Run:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-webhook-sender --test webhook_delivery_ops_pg -- --ignored --test-threads=1
//! ```

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::Router;
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_test_support::{ensure_schema_and_roles as ensure_schema, superuser_pool};
use momo_webhook::{
    create_subscription, masked_subscription_url, seal_subscription_url, validated_url_for_format,
    DeliveryAttempt, DeliveryOutcome, DisableRule, OutboundUrl, PendingDelivery,
    SubscriptionDestination, SubscriptionFormat, DISABLED_REASON_DESTINATION_GONE,
};
use momo_webhook_sender::delivery::{
    classify, request_headers, DeliveryResult, OutboundRequest, WebhookTransport, TIMEOUT_REASON,
};
use momo_webhook_sender::{SenderConfig, WebhookSender};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_MASTER_KEY: &str = "delivery-ops-outbound-master-key";

// ---------------------------------------------------------------------------
// a loopback subscriber that records every header the sender sends
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Seen {
    delivery: String,
    event: String,
    event_id: String,
    attempt: String,
    signature: String,
    timestamp: String,
    redelivery: Option<String>,
    body: String,
}

#[derive(Clone)]
struct Subscriber {
    status: Arc<AtomicU16>,
    seen: Arc<Mutex<Vec<Seen>>>,
}

async fn receive(State(state): State<Subscriber>, headers: HeaderMap, body: String) -> StatusCode {
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    state.seen.lock().unwrap().push(Seen {
        delivery: header("x-momo-delivery").unwrap_or_default(),
        event: header("x-momo-event").unwrap_or_default(),
        event_id: header("x-momo-event-id").unwrap_or_default(),
        attempt: header("x-momo-attempt").unwrap_or_default(),
        signature: header("x-momo-signature").unwrap_or_default(),
        timestamp: header("x-momo-timestamp").unwrap_or_default(),
        redelivery: header("x-momo-redelivery"),
        body,
    });
    StatusCode::from_u16(state.status.load(Ordering::SeqCst)).unwrap_or(StatusCode::OK)
}

async fn start_subscriber(status: u16) -> (String, Subscriber) {
    let state = Subscriber {
        status: Arc::new(AtomicU16::new(status)),
        seen: Arc::new(Mutex::new(Vec::new())),
    };
    let app = Router::new()
        .route("/hook", post(receive))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind subscriber");
    let address: SocketAddr = listener.local_addr().expect("address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{address}/hook"), state)
}

/// A real socket with the production header set (`request_headers`); only the
/// SSRF guard is absent, because the subscriber is loopback. The webhook
/// delivery conformance suite proves the guard refuses that very URL.
struct LoopbackTransport;

impl WebhookTransport for LoopbackTransport {
    async fn deliver(
        &self,
        url: &OutboundUrl,
        delivery_id: &str,
        event_kind: &str,
        secret: &str,
        body: &[u8],
    ) -> DeliveryResult {
        self.deliver_with(
            url,
            &OutboundRequest {
                delivery_id,
                event_id: None,
                attempt: 1,
                event_kind,
                secrets: &[secret],
                body,
                redelivery: false,
            },
        )
        .await
    }

    async fn deliver_with(
        &self,
        url: &OutboundUrl,
        request: &OutboundRequest<'_>,
    ) -> DeliveryResult {
        let timestamp = chrono::Utc::now().timestamp().to_string();
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .expect("client")
            .post(&url.absolute);
        for (name, value) in request_headers(request, &timestamp) {
            builder = builder.header(name, value);
        }
        match builder.body(request.body.to_vec()).send().await {
            Ok(response) => classify(response.status().as_u16()),
            Err(_) => DeliveryResult::Transient {
                reason: "request failed".to_string(),
                status: None,
            },
        }
    }
}

/// Answers from a script, no socket: the class table is about what the sender
/// does with an answer, not about the wire.
struct ScriptedTransport {
    answers: Mutex<VecDeque<DeliveryResult>>,
    calls: AtomicUsize,
}

impl ScriptedTransport {
    fn new(answers: Vec<DeliveryResult>) -> ScriptedTransport {
        ScriptedTransport {
            answers: Mutex::new(answers.into()),
            calls: AtomicUsize::new(0),
        }
    }
}

impl WebhookTransport for ScriptedTransport {
    async fn deliver(
        &self,
        _url: &OutboundUrl,
        _delivery_id: &str,
        _event_kind: &str,
        _secret: &str,
        _body: &[u8],
    ) -> DeliveryResult {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(DeliveryResult::Ok(200))
    }

    async fn deliver_adapter(
        &self,
        _format: SubscriptionFormat,
        _url: &OutboundUrl,
        _body: &[u8],
    ) -> DeliveryResult {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(DeliveryResult::Ok(200))
    }
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct Tenant {
    workspace: Uuid,
    member: Uuid,
    channel: Uuid,
}

async fn seed(su: &PgPool) -> Tenant {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("delivery-ops-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let member = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(member)
    .bind(workspace)
    .bind(member.to_string())
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner')",
    )
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', 'general', $3)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    Tenant {
        workspace,
        member,
        channel,
    }
}

/// `(id, secret_ref)` — the secret is derived from the reference on demand.
async fn install_subscription(su: &PgPool, tenant: &Tenant, url: &str) -> (Uuid, String) {
    let secret_ref = momo_webhook::random_reference();
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO event_subscription \
           (workspace_id, url, secret_ref, event_kinds, enabled, created_by, updated_by) \
         VALUES ($1, $2, $3, ARRAY['mention'], true, $4, $4) RETURNING id",
    )
    .bind(tenant.workspace)
    .bind(url)
    .bind(&secret_ref)
    .bind(tenant.member)
    .fetch_one(su)
    .await
    .expect("install subscription");
    (id, secret_ref)
}

async fn post_mention(su: &PgPool, tenant: &Tenant, seq: i64, body: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, $4, $5, $6, 'text', $7, \
                 jsonb_build_object('mention_member_ids', jsonb_build_array($6::text)))",
    )
    .bind(id)
    .bind(tenant.workspace)
    .bind(tenant.channel)
    .bind(seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(tenant.member)
    .bind(body)
    .execute(su)
    .await
    .expect("post mention");
    id
}

/// Park every other workspace's pending/in-flight deliveries so this test's
/// drains only see its own rows (same move as the conformance suite).
async fn focus(su: &PgPool, keep: Uuid) {
    sqlx::query(
        "UPDATE outbox SET available_at = clock_timestamp() + interval '1 hour' \
          WHERE kind = 'webhook_delivery' AND status = 'pending' AND workspace_id <> $1",
    )
    .bind(keep)
    .execute(su)
    .await
    .expect("park foreign pending");
    sqlx::query(
        "UPDATE outbox \
            SET lease_owner = COALESCE(lease_owner, uuidv7()), \
                lease_acquired_at = COALESCE(lease_acquired_at, now()), \
                lease_expires_at = clock_timestamp() + interval '1 hour' \
          WHERE kind = 'webhook_delivery' AND status = 'processing' AND workspace_id <> $1",
    )
    .bind(keep)
    .execute(su)
    .await
    .expect("park foreign processing");
}

fn config() -> SenderConfig {
    let mut config = SenderConfig::for_target(momo_test_support::database_url(), TEST_MASTER_KEY);
    config.allow_development_http = true;
    config
}

async fn rows(su: &PgPool, subscription: Uuid) -> Vec<(i64, String, Value)> {
    sqlx::query(
        "SELECT id, status::text, payload FROM outbox \
          WHERE kind = 'webhook_delivery' AND partition_key = $1 ORDER BY id",
    )
    .bind(subscription)
    .fetch_all(su)
    .await
    .expect("read outbox")
    .into_iter()
    .map(|row| (row.get(0), row.get(1), row.get(2)))
    .collect()
}

async fn ledger(su: &PgPool, subscription: Uuid) -> (i32, bool, Option<String>) {
    sqlx::query_as(
        "SELECT delivery_failure_count, enabled, disabled_reason \
           FROM event_subscription WHERE id = $1",
    )
    .bind(subscription)
    .fetch_one(su)
    .await
    .expect("read ledger")
}

async fn make_due(su: &PgPool, subscription: Uuid) {
    sqlx::query(
        "UPDATE outbox SET available_at = now() \
          WHERE kind = 'webhook_delivery' AND status = 'pending' AND partition_key = $1",
    )
    .bind(subscription)
    .execute(su)
    .await
    .expect("make due");
}

/// Enqueue exactly as the test-send / re-delivery routes do.
async fn enqueue_single(
    su: &PgPool,
    tenant: &Tenant,
    subscription: Uuid,
    event: &Value,
    redelivery_of: Option<&momo_outbox::FailedWebhookDelivery>,
    test: bool,
) -> i64 {
    let mut conn = su.acquire().await.expect("conn");
    momo_outbox::enqueue_single_webhook_delivery_in_tx(
        &mut conn,
        tenant.workspace,
        subscription,
        event,
        redelivery_of,
        test,
    )
    .await
    .expect("enqueue single")
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn the_delivery_log_records_an_attempt_and_never_the_body() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;
    let (url, subscriber) = start_subscriber(200).await;
    let (subscription, _) = install_subscription(&su, &tenant, &url).await;
    let secret_text = "로그에 남으면 안 되는 본문 6746";
    let message = post_mention(&su, &tenant, 1, secret_text).await;

    let sender = WebhookSender::new(su.clone(), LoopbackTransport, config());
    let stats = sender.drain_once().await.expect("drain");
    assert_eq!(stats.delivered, 1, "{stats:?}");
    assert_eq!(subscriber.seen.lock().unwrap().len(), 1);

    let line = sqlx::query(
        "SELECT outbox_id, event_kind, event_id, attempts, http_status, duration_ms, outcome, \
                row_to_json(d)::text AS whole \
           FROM event_subscription_delivery d WHERE subscription_id = $1",
    )
    .bind(subscription)
    .fetch_one(&su)
    .await
    .expect("one log line for one delivery");
    let delivery_id: i64 = line.get("outbox_id");
    assert_eq!(delivery_id, rows(&su, subscription).await[0].0);
    assert_eq!(line.get::<String, _>("event_kind"), "mention");
    let seen = subscriber.seen.lock().unwrap()[0].clone();
    let body: Value = serde_json::from_str(&seen.body).unwrap();
    assert_eq!(body["data"]["message_id"], message.to_string());
    assert_eq!(line.get::<Uuid, _>("event_id").to_string(), seen.event_id);
    assert_eq!(body["id"], seen.event_id);
    assert_eq!(line.get::<i32, _>("attempts"), 1);
    assert_eq!(line.get::<Option<i32>, _>("http_status"), Some(200));
    assert!(line.get::<Option<i32>, _>("duration_ms").is_some());
    assert_eq!(line.get::<String, _>("outcome"), "delivered");
    let whole: String = line.get("whole");
    assert!(
        !whole.contains(secret_text),
        "the log must not carry the body: {whole}"
    );
    assert!(
        !whole.contains(&url),
        "the log must not carry the URL: {whole}"
    );

    let columns: Vec<String> = sqlx::query_scalar(
        "SELECT column_name::text FROM information_schema.columns \
          WHERE table_name = 'event_subscription_delivery'",
    )
    .fetch_all(&su)
    .await
    .expect("columns");
    for forbidden in ["body", "url", "secret", "payload", "props", "data"] {
        assert!(
            !columns.iter().any(|column| column.contains(forbidden)),
            "no column may hold {forbidden}: {columns:?}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn a_test_ping_reaches_only_its_own_subscription_and_leaves_the_ledger_alone() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;
    let (url_a, a) = start_subscriber(200).await;
    let (url_b, b) = start_subscriber(200).await;
    let (sub_a, _) = install_subscription(&su, &tenant, &url_a).await;
    let (sub_b, _) = install_subscription(&su, &tenant, &url_b).await;

    let event = momo_webhook::ping_event(tenant.workspace, Uuid::new_v4(), chrono::Utc::now());
    let id = enqueue_single(&su, &tenant, sub_a, &event, None, true).await;
    assert_eq!(rows(&su, sub_a).await.len(), 1);
    assert!(
        rows(&su, sub_b).await.is_empty(),
        "a ping is one row for one subscription"
    );

    let sender = WebhookSender::new(su.clone(), LoopbackTransport, config());
    sender.drain_once().await.expect("drain");
    let seen_a = a.seen.lock().unwrap().clone();
    assert_eq!(seen_a.len(), 1);
    assert_eq!(seen_a[0].event, "ping");
    assert_eq!(seen_a[0].event_id, event["id"]);
    assert_eq!(seen_a[0].delivery, id.to_string());
    let body: Value = serde_json::from_str(&seen_a[0].body).expect("ping body");
    assert_eq!(
        body["data"],
        json!({}),
        "a ping names nothing from a conversation"
    );
    assert!(
        b.seen.lock().unwrap().is_empty(),
        "the other subscription got nothing"
    );

    // A disabled subscription can still be tested, and a failing test counts
    // for nothing in the ledger.
    sqlx::query(
        "UPDATE event_subscription SET enabled = false, disabled_at = now(), \
                disabled_reason = 'disabled_by_admin' WHERE id = $1",
    )
    .bind(sub_a)
    .execute(&su)
    .await
    .expect("disable a");
    a.status.store(500, Ordering::SeqCst);
    let mut cfg = config();
    cfg.disable_rule = DisableRule::ConsecutiveFailures;
    cfg.disable_after_failures = 1;
    let sender = WebhookSender::new(su.clone(), LoopbackTransport, cfg);
    let event = momo_webhook::ping_event(tenant.workspace, Uuid::new_v4(), chrono::Utc::now());
    let failing = enqueue_single(&su, &tenant, sub_a, &event, None, true).await;
    let stats = sender.drain_once().await.expect("drain 2");
    assert_eq!(
        stats.failed, 1,
        "a failed test is failed once, not retried: {stats:?}"
    );
    assert_eq!(
        a.seen.lock().unwrap().len(),
        2,
        "the disabled subscription was tested"
    );
    let (count, _, reason) = ledger(&su, sub_a).await;
    assert_eq!(count, 0, "a test never counts against the subscription");
    assert_eq!(reason.as_deref(), Some("disabled_by_admin"));
    let outcome: String =
        sqlx::query_scalar("SELECT outcome FROM event_subscription_delivery WHERE outbox_id = $1")
            .bind(failing)
            .fetch_one(&su)
            .await
            .expect("test log line");
    assert_eq!(outcome, "failed");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn a_redelivery_has_a_new_delivery_id_the_same_event_id_and_says_so() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;
    let (url, subscriber) = start_subscriber(404).await;
    let (subscription, _) = install_subscription(&su, &tenant, &url).await;
    let message = post_mention(&su, &tenant, 1, "redelivery").await;

    let sender = WebhookSender::new(su.clone(), LoopbackTransport, config());
    let stats = sender.drain_once().await.expect("drain");
    assert_eq!(stats.failed, 1, "a 404 is a permanent failure: {stats:?}");
    let original = rows(&su, subscription).await[0].0;

    let mut conn = su.acquire().await.expect("conn");
    let failed = momo_outbox::load_failed_webhook_delivery_in_tx(
        &mut conn,
        tenant.workspace,
        original,
        momo_outbox::DEFAULT_WEBHOOK_RETENTION_SECONDS,
    )
    .await
    .expect("load failed")
    .expect("a failed row inside the window is re-deliverable");
    assert_eq!(failed.subscription_id, subscription);
    assert!(
        momo_outbox::load_failed_webhook_delivery_in_tx(
            &mut conn,
            Uuid::new_v4(),
            original,
            momo_outbox::DEFAULT_WEBHOOK_RETENTION_SECONDS,
        )
        .await
        .expect("foreign workspace")
        .is_none(),
        "another workspace's id finds nothing"
    );
    drop(conn);

    subscriber.status.store(200, Ordering::SeqCst);
    let new_id = enqueue_single(
        &su,
        &tenant,
        subscription,
        &failed.event,
        Some(&failed),
        false,
    )
    .await;
    assert_ne!(new_id, original, "a re-delivery is a new delivery");
    let stats = sender.drain_once().await.expect("drain 2");
    assert_eq!(stats.delivered, 1, "{stats:?}");

    let seen = subscriber.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    assert_eq!(
        seen[0].redelivery, None,
        "a first delivery carries no marker"
    );
    assert_eq!(seen[1].redelivery.as_deref(), Some("true"));
    assert_eq!(seen[1].delivery, new_id.to_string());
    assert_ne!(seen[1].delivery, seen[0].delivery);
    let first: Value = serde_json::from_str(&seen[0].body).expect("first body");
    let again: Value = serde_json::from_str(&seen[1].body).expect("second body");
    assert_eq!(again["data"]["message_id"], message.to_string());
    assert_eq!(again["id"], first["id"], "same event id");
    assert_eq!(first["id"], seen[0].event_id);
    assert_eq!(seen[0].event_id, seen[1].event_id);
    assert_eq!(seen[0].attempt, "1");
    assert_eq!(seen[1].attempt, "1");
    assert_eq!(first, again, "the event itself is unchanged");
    let redelivery_of: Option<i64> = sqlx::query_scalar(
        "SELECT redelivery_of FROM event_subscription_delivery WHERE outbox_id = $1",
    )
    .bind(new_id)
    .fetch_one(&su)
    .await
    .expect("log line");
    assert_eq!(redelivery_of, Some(original));

    // A delivered row is not re-deliverable, and neither is a failed one
    // outside the window.
    let mut conn = su.acquire().await.expect("conn");
    assert!(momo_outbox::load_failed_webhook_delivery_in_tx(
        &mut conn,
        tenant.workspace,
        new_id,
        momo_outbox::DEFAULT_WEBHOOK_RETENTION_SECONDS,
    )
    .await
    .expect("done row")
    .is_none());
    sqlx::query("UPDATE outbox SET processed_at = now() - interval '8 days' WHERE id = $1")
        .bind(original)
        .execute(&su)
        .await
        .expect("age the failed row");
    assert!(momo_outbox::load_failed_webhook_delivery_in_tx(
        &mut conn,
        tenant.workspace,
        original,
        momo_outbox::DEFAULT_WEBHOOK_RETENTION_SECONDS,
    )
    .await
    .expect("old row")
    .is_none());
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn during_an_overlap_both_signatures_ride_and_after_it_only_the_new_one() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;
    let (url, subscriber) = start_subscriber(200).await;
    let (subscription, old_ref) = install_subscription(&su, &tenant, &url).await;
    let old_secret = momo_webhook::outbound_secret(TEST_MASTER_KEY, &old_ref);

    let new_ref = momo_webhook::random_reference();
    let new_secret = momo_webhook::outbound_secret(TEST_MASTER_KEY, &new_ref);
    let mut conn = su.acquire().await.expect("conn");
    let rotated = momo_webhook::rotate_subscription_secret(
        &mut conn,
        tenant.workspace,
        subscription,
        &new_ref,
        3_600,
        tenant.member,
    )
    .await
    .expect("rotate")
    .expect("subscription exists");
    assert!(rotated.previous_secret_expires_at.is_some());
    drop(conn);

    let sender = WebhookSender::new(su.clone(), LoopbackTransport, config());
    post_mention(&su, &tenant, 1, "during").await;
    sender.drain_once().await.expect("drain 1");
    let during = subscriber.seen.lock().unwrap()[0].clone();
    let expected_new = format!(
        "v1={}",
        momo_webhook::delivery_signature(&new_secret, &during.timestamp, during.body.as_bytes())
    );
    let expected_old = format!(
        "v1={}",
        momo_webhook::delivery_signature(&old_secret, &during.timestamp, during.body.as_bytes())
    );
    let parts: Vec<&str> = during.signature.split(',').collect();
    assert_eq!(parts, vec![expected_new.as_str(), expected_old.as_str()]);

    // The overlap ends by Postgres's clock.
    sqlx::query(
        "UPDATE event_subscription SET previous_secret_expires_at = now() - interval '1 second' \
          WHERE id = $1",
    )
    .bind(subscription)
    .execute(&su)
    .await
    .expect("end overlap");
    post_mention(&su, &tenant, 2, "after").await;
    sender.drain_once().await.expect("drain 2");
    let after = subscriber.seen.lock().unwrap()[1].clone();
    let expected_new = format!(
        "v1={}",
        momo_webhook::delivery_signature(&new_secret, &after.timestamp, after.body.as_bytes())
    );
    assert_eq!(
        after.signature, expected_new,
        "only the new signature after the overlap"
    );
    assert!(!after.signature.contains(&momo_webhook::delivery_signature(
        &old_secret,
        &after.timestamp,
        after.body.as_bytes()
    )));

    // The secret itself is stored nowhere.
    let stored: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM event_subscription \
          WHERE secret_ref = $1 OR previous_secret_ref = $1 OR secret_ref = $2 OR previous_secret_ref = $2",
    )
    .bind(&new_secret)
    .bind(&old_secret)
    .fetch_one(&su)
    .await
    .expect("scan");
    assert_eq!(stored, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn the_disable_rule_by_failure_class() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;
    let mut cfg = config();
    cfg.disable_rule = DisableRule::ConsecutiveFailures;
    cfg.disable_after_failures = 3;

    // -- 410: off at once -----------------------------------------------------
    let (gone, _) = install_subscription(&su, &tenant, "http://127.0.0.1:9/gone").await;
    post_mention(&su, &tenant, 1, "gone").await;
    let sender = WebhookSender::new(
        su.clone(),
        ScriptedTransport::new(vec![classify(410)]),
        cfg.clone(),
    );
    sender.drain_once().await.expect("drain 410");
    let (count, enabled, reason) = ledger(&su, gone).await;
    assert!(!enabled, "410 switches the subscription off at once");
    // #6951: a gone destination is not one more failure in a row.
    assert_eq!((count, reason.as_deref()), (0, Some("destination_gone")));
    let audit: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE action = 'event_subscription.auto_disabled' AND target_id = $1",
    )
    .bind(gone)
    .fetch_one(&su)
    .await
    .expect("auto-disable audit");
    assert_eq!(audit["reason"], "destination_gone");
    assert_eq!(audit["failure_class"], "gone");
    assert!(
        !audit.to_string().contains("http://"),
        "no URL in the audit: {audit}"
    );
    sqlx::query("DELETE FROM event_subscription WHERE id = $1")
        .bind(gone)
        .execute(&su)
        .await
        .expect("drop gone");

    // -- 4xx, timeout, 5xx count; 429 does not; success resets ----------------
    let (sub, _) = install_subscription(&su, &tenant, "http://127.0.0.1:9/flaky").await;
    let script = vec![
        classify(404),
        DeliveryResult::Transient {
            reason: TIMEOUT_REASON.to_string(),
            status: None,
        },
        classify(429),
        classify(200),
        classify(503),
        classify(400),
        DeliveryResult::Transient {
            reason: "request failed".to_string(),
            status: None,
        },
    ];
    let sender = WebhookSender::new(su.clone(), ScriptedTransport::new(script), cfg.clone());
    let mut expected = vec![
        (1, true),
        (2, true),
        (2, true),
        (0, true),
        (1, true),
        (2, true),
    ];
    expected.push((3, false));
    for (step, (count, enabled)) in expected.into_iter().enumerate() {
        post_mention(&su, &tenant, 10 + step as i64, "flaky").await;
        make_due(&su, sub).await;
        sender.drain_to_empty().await;
        let (got_count, got_enabled, reason) = ledger(&su, sub).await;
        assert_eq!(
            (got_count, got_enabled),
            (count, enabled),
            "step {step}: reason {reason:?}"
        );
        if !enabled {
            assert_eq!(reason.as_deref(), Some("consecutive_failures"));
        }
        // keep earlier rows from being retried into later steps
        sqlx::query(
            "UPDATE outbox SET status = 'done', processed_at = now() \
              WHERE kind = 'webhook_delivery' AND partition_key = $1 AND status = 'pending'",
        )
        .bind(sub)
        .execute(&su)
        .await
        .expect("settle leftovers");
    }

    // -- the legacy rule ignores a 404 (control) ------------------------------
    let (legacy, _) = install_subscription(&su, &tenant, "http://127.0.0.1:9/legacy").await;
    sqlx::query("UPDATE event_subscription SET enabled = false, disabled_at = now() WHERE id = $1")
        .bind(sub)
        .execute(&su)
        .await
        .expect("park flaky");
    post_mention(&su, &tenant, 100, "legacy").await;
    let sender = WebhookSender::new(
        su.clone(),
        ScriptedTransport::new(vec![classify(404)]),
        config(),
    );
    sender.drain_once().await.expect("drain legacy");
    assert_eq!(ledger(&su, legacy).await, (0, true, None));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn a_gone_adapter_endpoint_is_switched_off_once_through_the_one_ledger() {
    // Under both rules: the legacy rule switched a gone Slack/Discord endpoint
    // off before #6746 (#6751), and still does.
    for rule in [
        DisableRule::ConsecutiveFailures,
        DisableRule::LegacyServer5xx,
    ] {
        gone_adapter_endpoint_once(rule).await;
    }
}

async fn gone_adapter_endpoint_once(rule: DisableRule) {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;

    // A Slack destination (#6751): sealed URL, masked form on the row.
    let raw = "https://hooks.slack.com/services/T11111111/B22222222/GONE_ONCE_MARKER_7777";
    let parsed = validated_url_for_format(raw, SubscriptionFormat::Slack, false).expect("url");
    let sealed = seal_subscription_url(
        &parsed.absolute,
        TEST_MASTER_KEY,
        tenant.workspace,
        SubscriptionFormat::Slack,
    )
    .expect("seal");
    let masked = masked_subscription_url(&parsed);
    let sub = {
        let mut conn = su.acquire().await.expect("conn");
        create_subscription(
            &mut conn,
            tenant.workspace,
            SubscriptionDestination::Sealed {
                format: SubscriptionFormat::Slack,
                url_sealed: &sealed,
                url_masked: &masked,
            },
            &[],
            &["mention".to_string()],
            false,
            true,
            tenant.member,
        )
        .await
        .expect("create slack subscription")
        .id
    };

    post_mention(&su, &tenant, 1, "gone once").await;
    let sender = WebhookSender::new(
        su.clone(),
        ScriptedTransport::new(vec![DeliveryResult::EndpointGone {
            status: 400,
            provider_code: Some("no_service"),
            reason: "slack webhook gone (no_service)".to_string(),
        }]),
        {
            let mut cfg = config();
            cfg.disable_rule = rule;
            cfg
        },
    );
    let stats = sender.drain_once().await.expect("drain gone");
    assert_eq!((stats.failed, stats.requeued), (1, 0), "{stats:?}");
    let (_, enabled, reason) = ledger(&su, sub).await;
    assert!(
        !enabled,
        "a gone endpoint switches the subscription off at once"
    );
    assert_eq!(reason.as_deref(), Some(DISABLED_REASON_DESTINATION_GONE));

    // A second event for the same (now off) destination sends nothing and adds
    // no second audit line.
    post_mention(&su, &tenant, 2, "after gone").await;
    let again = sender.drain_once().await.expect("drain after gone");
    assert_eq!((again.delivered, again.failed), (0, 0), "{again:?}");

    let audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE action = 'event_subscription.auto_disabled' AND target_id = $1",
    )
    .bind(sub)
    .fetch_all(&su)
    .await
    .expect("auto-disable audits");
    assert_eq!(
        audits.len(),
        1,
        "one gone endpoint, one audit line: {audits:?}"
    );
    let audit = &audits[0];
    // #6751's shape and #6746's, on the one line.
    assert_eq!(audit["reason"], DISABLED_REASON_DESTINATION_GONE);
    assert_eq!(audit["provider_code"], "no_service");
    assert_eq!(audit["url_masked"], masked.as_str());
    assert_eq!(audit["format"], "slack");
    assert_eq!(audit["failure_class"], "gone");
    assert_eq!(audit["last_status"], 400);
    let rendered = audit.to_string();
    assert!(!rendered.contains("GONE_ONCE_MARKER"), "{rendered}");
    assert!(!rendered.contains("T11111111"), "{rendered}");

    let line: (String, Option<String>) = sqlx::query(
        "SELECT outcome, failure_class FROM event_subscription_delivery \
          WHERE subscription_id = $1 AND attempts > 0 ORDER BY created_at LIMIT 1",
    )
    .bind(sub)
    .fetch_one(&su)
    .await
    .map(|row| (row.get(0), row.get(1)))
    .expect("delivery log line");
    assert_eq!(line, ("failed".to_string(), Some("gone".to_string())));
}

/// #6951: switching off for a gone destination leaves the failure count where
/// the earlier failures left it — under the #6746 rule (an oort 410) and the
/// legacy rule (Slack/Discord gone). The count starts at 2 with the threshold
/// at 3, so an added one would read 3 here.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn a_gone_destination_switches_off_without_adding_a_failure() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;
    let cases = [
        (DisableRule::ConsecutiveFailures, classify(410)),
        (
            DisableRule::LegacyServer5xx,
            DeliveryResult::EndpointGone {
                status: 404,
                provider_code: None,
                reason: "discord webhook gone".to_string(),
            },
        ),
    ];
    for (step, (rule, answer)) in cases.into_iter().enumerate() {
        let (sub, _) = install_subscription(&su, &tenant, "http://127.0.0.1:9/gone-count").await;
        sqlx::query("UPDATE event_subscription SET delivery_failure_count = 2 WHERE id = $1")
            .bind(sub)
            .execute(&su)
            .await
            .expect("earlier failures");
        post_mention(&su, &tenant, 200 + step as i64, "gone count").await;
        let mut cfg = config();
        cfg.disable_rule = rule;
        cfg.disable_after_failures = 3;
        cfg.disable_after_server_failures = 3;
        let sender = WebhookSender::new(su.clone(), ScriptedTransport::new(vec![answer]), cfg);
        sender.drain_once().await.expect("drain gone");
        assert_eq!(
            ledger(&su, sub).await,
            (2, false, Some(DISABLED_REASON_DESTINATION_GONE.to_string())),
            "{rule:?}: off at once, count untouched"
        );
        let audit: Value = sqlx::query_scalar(
            "SELECT detail FROM audit_log \
              WHERE action = 'event_subscription.auto_disabled' AND target_id = $1",
        )
        .bind(sub)
        .fetch_one(&su)
        .await
        .expect("auto-disable audit");
        assert_eq!(audit["failure_count"], 2, "{rule:?}: {audit}");
        assert_eq!(audit["reason"], DISABLED_REASON_DESTINATION_GONE);
        // park it so the next case's mention reaches only its own subscription
        sqlx::query("DELETE FROM event_subscription WHERE id = $1")
            .bind(sub)
            .execute(&su)
            .await
            .expect("drop case");
    }
}

/// #6951: the api writes a `pending` log line before the sender drains a test
/// ping or a re-delivery. A row the sender fails before sending must close that
/// line as `failed` — here an oort URL the sender refuses to parse (a test ping)
/// and a Slack URL sealed under another key (an event with a pre-written line).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn a_send_that_fails_before_it_starts_closes_its_pending_log_line() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;

    async fn pending_line(
        su: &PgPool,
        tenant: &Tenant,
        sub: Uuid,
        outbox_id: i64,
        kind: &str,
        test: bool,
    ) {
        let mut conn = su.acquire().await.expect("conn");
        momo_webhook::insert_pending_delivery(
            &mut conn,
            &PendingDelivery {
                outbox_id,
                workspace_id: tenant.workspace,
                subscription_id: sub,
                event_kind: kind,
                event_id: None,
                redelivery_of: None,
                is_test: test,
            },
        )
        .await
        .expect("pending line");
    }
    async fn line(su: &PgPool, outbox_id: i64) -> (String, bool) {
        sqlx::query_as(
            "SELECT outcome, finished_at IS NOT NULL FROM event_subscription_delivery \
              WHERE outbox_id = $1",
        )
        .bind(outbox_id)
        .fetch_one(su)
        .await
        .expect("log line")
    }

    // (a) a test ping to an http:// oort URL, drained by a sender that does not
    // allow development http: the stored URL is refused before the send.
    let (oort, _) = install_subscription(&su, &tenant, "http://127.0.0.1:9/pre-send").await;
    let event = momo_webhook::ping_event(tenant.workspace, Uuid::new_v4(), chrono::Utc::now());
    let ping = enqueue_single(&su, &tenant, oort, &event, None, true).await;
    pending_line(&su, &tenant, oort, ping, "ping", true).await;
    let transport = ScriptedTransport::new(Vec::new());
    let mut strict = config();
    strict.allow_development_http = false;
    let sender = WebhookSender::new(su.clone(), transport, strict);
    let stats = sender.drain_once().await.expect("drain refused url");
    assert_eq!((stats.failed, stats.delivered), (1, 0), "{stats:?}");
    assert_eq!(line(&su, ping).await, ("failed".to_string(), true));
    sqlx::query("DELETE FROM event_subscription WHERE id = $1")
        .bind(oort)
        .execute(&su)
        .await
        .expect("drop oort");

    // (b) a Slack subscription whose sealed URL does not open under the
    // sender's key; the queued mention has a pre-written pending line.
    let raw = "https://hooks.slack.com/services/T69510003/B69510004/PRE_SEND_MARKER";
    let parsed = validated_url_for_format(raw, SubscriptionFormat::Slack, false).expect("url");
    let sealed = seal_subscription_url(
        &parsed.absolute,
        "a-different-outbound-master-key",
        tenant.workspace,
        SubscriptionFormat::Slack,
    )
    .expect("seal");
    let masked = masked_subscription_url(&parsed);
    let slack = {
        let mut conn = su.acquire().await.expect("conn");
        create_subscription(
            &mut conn,
            tenant.workspace,
            SubscriptionDestination::Sealed {
                format: SubscriptionFormat::Slack,
                url_sealed: &sealed,
                url_masked: &masked,
            },
            &[],
            &["mention".to_string()],
            false,
            true,
            tenant.member,
        )
        .await
        .expect("create slack subscription")
        .id
    };
    post_mention(&su, &tenant, 300, "pre-send").await;
    let queued = rows(&su, slack).await;
    assert_eq!(queued.len(), 1, "one mention, one row");
    let mention = queued[0].0;
    pending_line(&su, &tenant, slack, mention, "mention", false).await;
    let sender = WebhookSender::new(su.clone(), ScriptedTransport::new(Vec::new()), config());
    let stats = sender.drain_once().await.expect("drain sealed");
    assert_eq!((stats.failed, stats.delivered), (1, 0), "{stats:?}");
    assert_eq!(line(&su, mention).await, ("failed".to_string(), true));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn purge_removes_only_finished_rows_past_retention() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    let (subscription, _) = install_subscription(&su, &tenant, "http://127.0.0.1:9/purge").await;
    let event = momo_webhook::ping_event(tenant.workspace, Uuid::new_v4(), chrono::Utc::now());
    let mut ids = Vec::new();
    for _ in 0..7 {
        ids.push(enqueue_single(&su, &tenant, subscription, &event, None, false).await);
    }
    let (old_done, old_failed, fresh_done, old_pending, old_processing) =
        (ids[0], ids[1], ids[2], ids[3], ids[4]);
    let (stale_pending, stale_processing) = (ids[5], ids[6]);
    let shape = |status: &'static str, id: i64, age: &'static str| {
        let su = su.clone();
        async move {
            sqlx::query(&format!(
                "UPDATE outbox SET status = '{status}', \
                        created_at = now() - interval '{age}', \
                        available_at = now() - interval '{age}', \
                        processed_at = CASE WHEN '{status}' IN ('done', 'failed') \
                                            THEN now() - interval '{age}' END, \
                        lease_owner = CASE WHEN '{status}' = 'processing' THEN uuidv7() END, \
                        lease_acquired_at = CASE WHEN '{status}' = 'processing' \
                                                 THEN now() - interval '{age}' END, \
                        lease_expires_at = CASE WHEN '{status}' = 'processing' \
                                                THEN now() + interval '1 hour' END \
                  WHERE id = $1"
            ))
            .bind(id)
            .execute(&su)
            .await
            .expect("shape row");
        }
    };
    shape("done", old_done, "8 days").await;
    shape("failed", old_failed, "8 days").await;
    shape("done", fresh_done, "1 day").await;
    shape("pending", old_pending, "30 days").await;
    shape("processing", old_processing, "30 days").await;
    // #6746 security review r1 M2: a waiting row and an in-flight row (lease
    // still valid) whose `processed_at` is past retention as well. The two rows
    // above have `processed_at` NULL, so `processed_at IS NOT NULL` alone keeps
    // them and a purge that also named `pending` / `processing` stayed green.
    // These two are kept by the status list and nothing else: widening it
    // deletes them and the `left` assertion below goes RED.
    shape("pending", stale_pending, "8 days").await;
    shape("processing", stale_processing, "8 days").await;
    sqlx::query("UPDATE outbox SET processed_at = now() - interval '8 days' WHERE id = ANY($1)")
        .bind(vec![stale_pending, stale_processing])
        .execute(&su)
        .await
        .expect("age processed_at of the waiting and in-flight rows");
    // Log lines: an old finished one, an old pending one, and an old retrying
    // one (last attempt past retention, not finished) — only the finished one
    // may go.
    sqlx::query(
        "INSERT INTO event_subscription_delivery \
           (outbox_id, workspace_id, subscription_id, event_kind, outcome, attempts, \
            created_at, last_attempt_at, finished_at) \
         VALUES ($1, $3, $4, 'mention', 'failed', 8, now() - interval '9 days', \
                 now() - interval '8 days', now() - interval '8 days'), \
                ($2, $3, $4, 'mention', 'pending', 0, now() - interval '30 days', NULL, NULL), \
                ($5, $3, $4, 'mention', 'retrying', 3, now() - interval '9 days', \
                 now() - interval '8 days', NULL)",
    )
    .bind(old_failed)
    .bind(old_pending)
    .bind(tenant.workspace)
    .bind(subscription)
    .bind(stale_pending)
    .execute(&su)
    .await
    .expect("seed log lines");

    let sender = WebhookSender::new(su.clone(), ScriptedTransport::new(vec![]), config());
    sender.purge_expired().await;

    let left: Vec<i64> = rows(&su, subscription)
        .await
        .iter()
        .map(|row| row.0)
        .collect();
    assert_eq!(
        left,
        vec![
            fresh_done,
            old_pending,
            old_processing,
            stale_pending,
            stale_processing
        ],
        "only finished rows past retention go; pending and in-flight stay whatever their age"
    );
    let lines: Vec<i64> = sqlx::query_scalar(
        "SELECT outbox_id FROM event_subscription_delivery WHERE subscription_id = $1 \
          ORDER BY outbox_id",
    )
    .bind(subscription)
    .fetch_all(&su)
    .await
    .expect("log lines");
    assert_eq!(
        lines,
        vec![old_pending, stale_pending],
        "a pending or retrying log line is never purged"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn a_send_never_starts_on_an_expired_lease() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus(&su, tenant.workspace).await;
    let (subscription, _) = install_subscription(&su, &tenant, "http://127.0.0.1:9/lease").await;
    post_mention(&su, &tenant, 1, "lease").await;

    // Hold the subscription table so the sender stalls between claim and send
    // for longer than its 1 s lease.
    let mut blocker = su.begin().await.expect("blocker tx");
    sqlx::query("LOCK TABLE event_subscription IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .expect("lock");
    let mut cfg = config();
    cfg.processing_timeout = Duration::from_secs(1);
    let transport = ScriptedTransport::new(vec![classify(200)]);
    let sender = Arc::new(WebhookSender::new(su.clone(), transport, cfg));
    let task = {
        let sender = Arc::clone(&sender);
        tokio::spawn(async move { sender.drain_once().await })
    };
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    blocker.rollback().await.expect("release");
    let stats = task.await.expect("join").expect("drain");

    assert_eq!(stats.delivered, 0, "{stats:?}");
    assert_eq!(stats.skipped, 1, "{stats:?}");
    let status: String = sqlx::query_scalar(
        "SELECT status::text FROM outbox WHERE kind = 'webhook_delivery' AND partition_key = $1",
    )
    .bind(subscription)
    .fetch_one(&su)
    .await
    .expect("row");
    assert_eq!(status, "processing", "left for the reclaim sweep, not sent");
}

/// `Err` with SQLSTATE 42501 (insufficient_privilege), not just any error and
/// not zero rows: the role was refused by its grants.
fn denied<T: std::fmt::Debug>(result: Result<T, sqlx::Error>, what: &str) {
    let error = result.expect_err(what);
    let code = error
        .as_database_error()
        .and_then(|db| db.code())
        .map(|code| code.into_owned());
    assert_eq!(code.as_deref(), Some("42501"), "{what}: {error}");
}

/// One statement as `momo_app` the way a request runs it: inside a transaction
/// with `app.workspace_id` bound (`SET LOCAL`), rolled back afterwards.
async fn in_app_tenant_tx(
    app: &PgPool,
    workspace: Uuid,
    statement: sqlx::query::Query<'_, sqlx::Postgres, sqlx::postgres::PgArguments>,
) -> Result<sqlx::postgres::PgQueryResult, sqlx::Error> {
    let mut tx = app.begin().await.expect("momo_app tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(workspace.to_string())
        .execute(&mut *tx)
        .await
        .expect("bind the tenant");
    let result = statement.execute(&mut *tx).await;
    tx.rollback().await.expect("roll back");
    result
}

/// #6746 security review r1 M1: the delivery log's grants are exactly what each
/// process's code does. Runs as the real roles from `bootstrap_roles.sql`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn only_the_sender_role_rewrites_or_purges_the_delivery_log() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    let (subscription, _) = install_subscription(&su, &tenant, "http://127.0.0.1:9/roles").await;
    let event = momo_webhook::ping_event(tenant.workspace, Uuid::new_v4(), chrono::Utc::now());
    let delivery = enqueue_single(&su, &tenant, subscription, &event, None, true).await;
    let workspace = tenant.workspace;

    // The api (momo_app): the pending line goes in with a plain INSERT inside
    // its tenant transaction, and it reads the log back.
    let app = momo_test_support::momo_app_pool().await;
    momo_db::with_tenant_tx(&app, workspace, move |conn| {
        Box::pin(async move {
            momo_webhook::insert_pending_delivery(
                conn,
                &PendingDelivery {
                    outbox_id: delivery,
                    workspace_id: workspace,
                    subscription_id: subscription,
                    event_kind: momo_webhook::PING_EVENT_KIND,
                    event_id: None,
                    redelivery_of: None,
                    is_test: true,
                },
            )
            .await
        })
    })
    .await
    .expect("momo_app inserts the pending line");
    let read = momo_db::with_tenant_tx(&app, workspace, move |conn| {
        Box::pin(async move {
            momo_webhook::load_delivery(conn, workspace, subscription, delivery).await
        })
    })
    .await
    .expect("momo_app reads the log");
    assert_eq!(read.map(|row| row.outcome).as_deref(), Some("pending"));
    // ...and nothing more: no UPDATE (so no upsert either), no DELETE. Each is
    // tried the way a request runs — inside its tenant transaction, where the
    // row is visible — so the refusal comes from the grants, not from RLS.
    denied(
        in_app_tenant_tx(
            &app,
            workspace,
            sqlx::query("UPDATE event_subscription_delivery SET attempts = 1 WHERE outbox_id = $1")
                .bind(delivery),
        )
        .await,
        "momo_app UPDATE",
    );
    denied(
        in_app_tenant_tx(
            &app,
            workspace,
            sqlx::query(
                "INSERT INTO event_subscription_delivery \
                   (outbox_id, workspace_id, subscription_id, event_kind) \
                 VALUES ($1, $2, $3, 'ping') \
                 ON CONFLICT (outbox_id) DO UPDATE SET attempts = EXCLUDED.attempts",
            )
            .bind(delivery)
            .bind(workspace)
            .bind(subscription),
        )
        .await,
        "momo_app INSERT ... ON CONFLICT DO UPDATE",
    );
    denied(
        in_app_tenant_tx(
            &app,
            workspace,
            sqlx::query("DELETE FROM event_subscription_delivery WHERE outbox_id = $1")
                .bind(delivery),
        )
        .await,
        "momo_app DELETE",
    );
    // Once that transaction is over, the same connection reads the tenant
    // setting back as '' — the policy treats it as no tenant (zero rows), not
    // as a uuid cast error.
    {
        let mut conn = app.acquire().await.expect("momo_app conn");
        let mut tx = sqlx::Connection::begin(&mut *conn)
            .await
            .expect("tenant tx");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(workspace.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind the tenant");
        tx.commit().await.expect("end the tenant tx");
        let outside: i64 = sqlx::query_scalar("SELECT count(*) FROM event_subscription_delivery")
            .fetch_one(&mut *conn)
            .await
            .expect("momo_app outside a tenant tx reads zero rows, not an error");
        assert_eq!(outside, 0, "no tenant bound, no rows");
    }

    // The other BYPASSRLS roles hold nothing: no read, no write.
    for (role, pool) in [
        ("momo_worker", momo_test_support::momo_worker_pool().await),
        (
            "momo_notifier",
            momo_test_support::momo_notifier_pool().await,
        ),
    ] {
        denied(
            sqlx::query("SELECT count(*) FROM event_subscription_delivery")
                .fetch_one(&pool)
                .await,
            &format!("{role} SELECT"),
        );
        denied(
            sqlx::query(
                "INSERT INTO event_subscription_delivery \
                   (outbox_id, workspace_id, subscription_id, event_kind) \
                 VALUES ($1, $2, $3, 'ping')",
            )
            .bind(-delivery)
            .bind(workspace)
            .bind(subscription)
            .execute(&pool)
            .await,
            &format!("{role} INSERT"),
        );
        denied(
            sqlx::query("DELETE FROM event_subscription_delivery WHERE outbox_id = $1")
                .bind(delivery)
                .execute(&pool)
                .await,
            &format!("{role} DELETE"),
        );
    }

    // The sender (momo_relay): advances the line (upsert) and purges it once
    // finished past retention.
    let relay = momo_test_support::momo_relay_pool().await;
    {
        let mut conn = relay.acquire().await.expect("relay conn");
        momo_webhook::record_delivery_attempt(
            &mut conn,
            &DeliveryAttempt {
                outbox_id: delivery,
                workspace_id: workspace,
                subscription_id: subscription,
                event_kind: momo_webhook::PING_EVENT_KIND,
                event_id: None,
                redelivery_of: None,
                is_test: true,
                outcome: DeliveryOutcome::Failed,
                attempts: 1,
                http_status: Some(500),
                duration_ms: Some(4),
                failure_class: Some(momo_webhook::FailureClass::ServerError),
            },
        )
        .await
        .expect("momo_relay advances the line");
    }
    let (outcome, attempts): (String, i32) = sqlx::query_as(
        "SELECT outcome, attempts FROM event_subscription_delivery WHERE outbox_id = $1",
    )
    .bind(delivery)
    .fetch_one(&su)
    .await
    .expect("line");
    assert_eq!((outcome.as_str(), attempts), ("failed", 1));
    sqlx::query(
        "UPDATE event_subscription_delivery SET finished_at = now() - interval '8 days' \
          WHERE outbox_id = $1",
    )
    .bind(delivery)
    .execute(&su)
    .await
    .expect("age the line");
    let purged = {
        let mut conn = relay.acquire().await.expect("relay conn");
        momo_webhook::purge_delivery_log(
            &mut conn,
            momo_outbox::DEFAULT_WEBHOOK_RETENTION_SECONDS,
            500,
        )
        .await
        .expect("momo_relay purges")
    };
    assert!(purged >= 1, "{purged}");
    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM event_subscription_delivery WHERE outbox_id = $1")
            .bind(delivery)
            .fetch_one(&su)
            .await
            .expect("count");
    assert_eq!(left, 0, "the sender's purge removed the finished line");
}
