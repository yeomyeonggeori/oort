//! **The outbound closed loop, end to end** (#1222 / T13).
//!
//! ```text
//! 설치        POST /v1/workspaces/{ws}/event-subscriptions   (the real route)
//! 발생        a mention message → migration 033's trigger → an outbox row
//! 전송        one sender iteration → a real HTTP POST to a real subscriber
//! 서명 검증   the subscriber recomputes HMAC-SHA256 over "<ts>." || body
//! 감사        record_event_subscription_delivery → one audit_log row, no body
//! 재시도      a 5xx → backoff → the failure ledger → auto-disable at threshold
//! ```
//!
//! Every stage above is the production code path. The one thing the test
//! supplies is the *destination*: the SSRF guard refuses loopback by design, so
//! a mock subscriber on 127.0.0.1 can never be reached by
//! `SafeWebhookTransport`. Rather than weaken the guard for a test, the harness
//! implements `WebhookTransport` with the real signing call and a real reqwest
//! POST, and then asserts **separately** that `SafeWebhookTransport` refuses the
//! exact same URL — so "the guard did not run here" is itself proven rather than
//! assumed.
//!
//! `#[ignore]` because it needs a real Postgres. Run:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-webhook-sender --test webhook_delivery_conformance_pg -- --ignored --nocapture
//! ```

use std::net::SocketAddr;
use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::Router;
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_outbox::{
    backoff_seconds, claim_webhook_delivery_batch, mark_done_in_tx, mark_failed_in_tx,
    reclaim_stuck_webhook_deliveries, requeue_in_tx,
};
use momo_test_support::{database_url, ensure_schema_and_roles as ensure_schema, superuser_pool};
use momo_webhook::{OutboundUrl, SystemHostResolver};
use momo_webhook_sender::delivery::{classify, DeliveryResult, WebhookTransport};
use momo_webhook_sender::{SafeWebhookTransport, SenderConfig, WebhookSender};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_MASTER_KEY: &str = "delivery-conformance-outbound-master-key";

// ---------------------------------------------------------------------------
// the mock subscriber — an independent verifier, not a mirror of our code
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Subscriber {
    secret: String,
    /// The status to answer with. Mutable so one test can walk 500 → 500 → 200.
    status: Arc<AtomicU16>,
    received: Arc<AtomicUsize>,
    /// Every accepted delivery: (`X-Momo-Delivery`, `X-Momo-Event`, body).
    log: Arc<Mutex<Vec<(String, String, String)>>>,
    /// Deliveries whose signature did NOT verify. Must stay 0.
    forged: Arc<AtomicUsize>,
}

async fn receive(State(state): State<Subscriber>, headers: HeaderMap, body: String) -> StatusCode {
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string()
    };
    let timestamp = header("x-momo-timestamp");
    let presented = header("x-momo-signature");
    // What a real subscriber does: recompute over "<timestamp>." || body.
    let expected = format!(
        "v1={}",
        momo_webhook::delivery_signature(&state.secret, &timestamp, body.as_bytes())
    );
    if presented != expected {
        state.forged.fetch_add(1, Ordering::SeqCst);
        return StatusCode::UNAUTHORIZED;
    }
    state.received.fetch_add(1, Ordering::SeqCst);
    state
        .log
        .lock()
        .unwrap()
        .push((header("x-momo-delivery"), header("x-momo-event"), body));
    StatusCode::from_u16(state.status.load(Ordering::SeqCst)).unwrap_or(StatusCode::OK)
}

async fn start_subscriber(secret: &str) -> (String, Subscriber) {
    let state = Subscriber {
        secret: secret.to_string(),
        status: Arc::new(AtomicU16::new(200)),
        received: Arc::new(AtomicUsize::new(0)),
        log: Arc::new(Mutex::new(Vec::new())),
        forged: Arc::new(AtomicUsize::new(0)),
    };
    let app = Router::new()
        .route("/hook", post(receive))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind subscriber");
    let address: SocketAddr = listener.local_addr().expect("subscriber address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{address}/hook"), state)
}

/// The real signing call and a real socket, with the SSRF guard bypassed *only*
/// because the destination is loopback. `the_ssrf_guard_refuses_the_very_url_this_harness_uses`
/// proves that bypass is the whole difference.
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
        let timestamp = chrono::Utc::now().timestamp().to_string();
        // Production's signature function — the value under test.
        let signature = momo_webhook::delivery_signature(secret, &timestamp, body);
        let response = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .expect("client")
            .post(&url.absolute)
            .header("Content-Type", "application/json")
            .header("User-Agent", "momo-outbound-webhook/1")
            .header("X-Momo-Delivery", delivery_id)
            .header("X-Momo-Event", event_kind)
            .header("X-Momo-Timestamp", &timestamp)
            .header("X-Momo-Signature", format!("v1={signature}"))
            .body(body.to_vec())
            .send()
            .await;
        match response {
            Ok(response) => classify(response.status().as_u16()),
            Err(_) => DeliveryResult::Transient {
                reason: "request failed".to_string(),
                status: None,
            },
        }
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
        .bind(format!("delivery-{workspace}"))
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

/// Install a subscription the way the route does, and return `(id, secret)`.
async fn install_subscription(
    su: &PgPool,
    tenant: &Tenant,
    url: &str,
    kinds: &[&str],
) -> (Uuid, String) {
    let secret_ref = momo_webhook::random_reference();
    let kinds: Vec<String> = kinds.iter().map(|kind| kind.to_string()).collect();
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO event_subscription \
           (workspace_id, url, secret_ref, event_kinds, enabled, created_by, updated_by, envelope_version) \
         VALUES ($1, $2, $3, $4, true, $5, $5, 'v0') RETURNING id",
    )
    .bind(tenant.workspace)
    .bind(url)
    .bind(&secret_ref)
    .bind(&kinds)
    .bind(tenant.member)
    .fetch_one(su)
    .await
    .expect("install subscription");
    (
        id,
        momo_webhook::outbound_secret(TEST_MASTER_KEY, &secret_ref),
    )
}

/// Post a message that mentions someone — migration 033's trigger is the
/// producer under test, so nothing here inserts an outbox row by hand.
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

/// The harness config: `allow_development_http` so the sender's SHAPE parse
/// accepts the loopback verifier's `http://` URL. It does not weaken the address
/// policy — that lives in `SafeWebhookTransport`, which this harness replaces and
/// `the_ssrf_guard_refuses_the_very_url_this_harness_uses` separately exercises.
fn harness_config() -> SenderConfig {
    let mut config = SenderConfig::for_target(database_url(), TEST_MASTER_KEY);
    config.allow_development_http = true;
    config
}

fn sender(pool: PgPool) -> WebhookSender<LoopbackTransport> {
    WebhookSender::new(pool, LoopbackTransport, harness_config())
}

async fn outbox_state(su: &PgPool, subscription: Uuid) -> Vec<(String, i32, Option<String>)> {
    sqlx::query(
        "SELECT status::text, attempts, last_error FROM outbox \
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

async fn delivery_audits(su: &PgPool, workspace: Uuid) -> Vec<Value> {
    sqlx::query(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'event_subscription.delivered' \
          ORDER BY created_at, id",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("read delivery audits")
    .into_iter()
    .map(|row| row.get::<Value, _>(0))
    .collect()
}

// ---------------------------------------------------------------------------
// 1. the closed loop
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_mention_reaches_a_subscriber_signed_and_leaves_exactly_one_audit_line() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    let (url, subscriber) = start_subscriber("placeholder").await;
    let (subscription, secret) = install_subscription(&su, &tenant, &url, &["mention"]).await;
    // The subscriber verifies with the secret the SERVER would have revealed,
    // recomputed from the stored reference — the same value the sender derives.
    let subscriber = Subscriber {
        secret,
        ..subscriber
    };
    let app = Router::new()
        .route("/hook", post(receive))
        .with_state(subscriber.clone());
    // Rebind on the same address by restarting: simplest way to hand the
    // verifier its secret after the row exists.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("rebind subscriber");
    let address: SocketAddr = listener.local_addr().expect("address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let url = format!("http://{address}/hook");
    sqlx::query("UPDATE event_subscription SET url = $2 WHERE id = $1")
        .bind(subscription)
        .bind(&url)
        .execute(&su)
        .await
        .expect("point the subscription at the verifier");

    // -- 발생: the trigger, not the test, enqueues ---------------------------
    let message = post_mention(&su, &tenant, 1, "@someone 배포 나갔습니다").await;
    let queued = outbox_state(&su, subscription).await;
    assert_eq!(
        queued.len(),
        1,
        "migration 033's mention trigger must enqueue exactly one delivery"
    );
    assert_eq!(queued[0].0, "pending");

    // -- 전송 ---------------------------------------------------------------
    let stats = sender(su.clone()).drain_once().await.expect("drain");
    assert_eq!(stats.claimed, 1);
    assert_eq!(stats.delivered, 1, "{stats:?}");
    assert_eq!(subscriber.received.load(Ordering::SeqCst), 1);
    assert_eq!(
        subscriber.forged.load(Ordering::SeqCst),
        0,
        "the subscriber verified the signature independently; a mismatch is a forgery"
    );

    // -- 서명이 서명한 것 ----------------------------------------------------
    let log = subscriber.log.lock().unwrap().clone();
    let (delivery_id, event_kind, body) = &log[0];
    assert_eq!(event_kind, "mention");
    assert!(!delivery_id.is_empty(), "X-Momo-Delivery is the dedupe key");
    let event: Value = serde_json::from_str(body).expect("body is the event envelope");
    // Frozen 216 wire image with only the fixture's ids and source timestamp substituted.
    let at: String =
        sqlx::query_scalar("SELECT to_jsonb(created_at)::text FROM message WHERE id=$1")
            .bind(message)
            .fetch_one(&su)
            .await
            .unwrap();
    let (author, channel, ws) = (tenant.member, tenant.channel, tenant.workspace);
    let frozen = format!(
        r#"{{"data":{{"author_member_id":"{author}","body":"@someone 배포 나갔습니다","channel_id":"{channel}","mention_member_ids":["{author}"],"message_id":"{message}","message_type":"text","root_id":null,"run_id":null,"seq":1}},"id":"{message}","kind":"mention","occurred_at":{at},"schema":"momo.event.v0","workspace_id":"{ws}"}}"#
    );
    assert_eq!(body.as_bytes(), frozen.as_bytes());
    assert_eq!(event["kind"], "mention");
    assert_eq!(event["id"], message.to_string());
    assert_eq!(event["data"]["body"], "@someone 배포 나갔습니다");

    // -- 감사: one line, naming the host, carrying no body -------------------
    let audits = delivery_audits(&su, tenant.workspace).await;
    assert_eq!(audits.len(), 1, "one egress, one line");
    let detail = &audits[0];
    assert_eq!(detail["schema"], "momo.event_subscription.delivered.v1");
    assert_eq!(detail["event_kind"], "mention");
    assert_eq!(detail["event_id"], message.to_string());
    assert_eq!(detail["target_host"], "127.0.0.1");
    assert_eq!(detail["http_status"], 200);
    let rendered = detail.to_string();
    assert!(
        !rendered.contains("배포 나갔습니다"),
        "the ledger must never become a second copy of the message body (#1204): {rendered}"
    );
    assert!(
        !rendered.contains(&url),
        "the full URL can carry a subscriber token; only the host is recorded: {rendered}"
    );
    let actor: Option<Uuid> = sqlx::query_scalar(
        "SELECT actor_member_id FROM audit_log \
          WHERE workspace_id = $1 AND action = 'event_subscription.delivered' LIMIT 1",
    )
    .bind(tenant.workspace)
    .fetch_one(&su)
    .await
    .expect("read actor");
    assert_eq!(
        actor, None,
        "a delivery is a system event; nobody pressed it"
    );

    // -- the queue is settled and the ledger is clean ------------------------
    assert_eq!(outbox_state(&su, subscription).await[0].0, "done");
    let failures: i32 =
        sqlx::query_scalar("SELECT delivery_failure_count FROM event_subscription WHERE id = $1")
            .bind(subscription)
            .fetch_one(&su)
            .await
            .expect("read ledger");
    assert_eq!(failures, 0);
}

// ---------------------------------------------------------------------------
// 2. retry, the failure ledger, and auto-disable
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_broken_subscriber_is_retried_counted_and_finally_switched_off() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    let secret_holder = Arc::new(Mutex::new(String::new()));
    // Start the verifier first so the subscription can name it, then hand it the
    // secret: the value is derivable from the stored reference either way.
    let (url, subscriber) = start_subscriber("").await;
    let (subscription, secret) = install_subscription(&su, &tenant, &url, &["mention"]).await;
    *secret_holder.lock().unwrap() = secret.clone();
    // The verifier for this test answers 5xx, so the signature is checked but the
    // delivery still fails — which is exactly the case the ledger exists for.
    let failing = Subscriber {
        secret,
        ..subscriber.clone()
    };
    failing.status.store(503, Ordering::SeqCst);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind failing subscriber");
    let address: SocketAddr = listener.local_addr().expect("address");
    let app = Router::new()
        .route("/hook", post(receive))
        .with_state(failing.clone());
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    sqlx::query("UPDATE event_subscription SET url = $2 WHERE id = $1")
        .bind(subscription)
        .bind(format!("http://{address}/hook"))
        .execute(&su)
        .await
        .expect("point at the failing subscriber");

    let mut config = harness_config();
    config.disable_after_server_failures = 2;
    let sender = WebhookSender::new(su.clone(), LoopbackTransport, config);

    // -- first 5xx: counted, requeued with a backoff ------------------------
    post_mention(&su, &tenant, 1, "first").await;
    let stats = sender.drain_once().await.expect("drain 1");
    assert_eq!(stats.requeued, 1, "{stats:?}");
    let ledger: (i32, bool) =
        sqlx::query("SELECT delivery_failure_count, enabled FROM event_subscription WHERE id = $1")
            .bind(subscription)
            .fetch_one(&su)
            .await
            .map(|row| (row.get(0), row.get(1)))
            .expect("ledger");
    assert_eq!(ledger, (1, true));
    let queued = outbox_state(&su, subscription).await;
    assert_eq!(queued[0].0, "pending", "a 5xx is retryable");
    assert_eq!(queued[0].1, 1, "the claim already incremented attempts");
    assert_eq!(queued[0].2.as_deref(), Some("HTTP 503"));

    // The 5xx still reached the host, so it IS an egress and must be audited.
    assert_eq!(
        delivery_audits(&su, tenant.workspace).await.len(),
        1,
        "a delivery that got an answer is a delivery, whatever the answer was"
    );

    // -- second 5xx: the threshold trips ------------------------------------
    sqlx::query("UPDATE outbox SET available_at = now() WHERE partition_key = $1")
        .bind(subscription)
        .execute(&su)
        .await
        .expect("make the retry due");
    let stats = sender.drain_once().await.expect("drain 2");
    assert_eq!(stats.failed, 1, "{stats:?}");
    let ledger: (i32, bool, Option<String>) = sqlx::query(
        "SELECT delivery_failure_count, enabled, disabled_reason \
           FROM event_subscription WHERE id = $1",
    )
    .bind(subscription)
    .fetch_one(&su)
    .await
    .map(|row| (row.get(0), row.get(1), row.get(2)))
    .expect("ledger");
    assert_eq!(ledger.0, 2);
    assert!(!ledger.1, "the threshold must actually switch it off");
    assert_eq!(ledger.2.as_deref(), Some("server_5xx_threshold"));
    let auto_disabled: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log \
          WHERE workspace_id = $1 AND action = 'event_subscription.auto_disabled'",
    )
    .bind(tenant.workspace)
    .fetch_one(&su)
    .await
    .expect("count auto-disable audits");
    assert_eq!(
        auto_disabled, 1,
        "oort turned a destination off; that is a decision and it needs a record"
    );
    assert_eq!(subscriber.forged.load(Ordering::SeqCst), 0);

    // -- a queued delivery must not outlive the decision that stopped it ----
    let before_count = outbox_state(&su, subscription).await.len();
    post_mention(&su, &tenant, 2, "after").await;
    assert_eq!(
        outbox_state(&su, subscription).await.len(),
        before_count,
        "033's enqueue selects `WHERE s.enabled`, so a disabled subscription is not          queued for at all — the send is stopped at the producer, not just at the sender"
    );
    let received_before = failing.received.load(Ordering::SeqCst);
    // Force one in anyway (as a race between enqueue and disable would), and
    // require the sender to settle it WITHOUT sending.
    sqlx::query(
        "UPDATE outbox SET status='pending', available_at = now() \
          WHERE partition_key = $1 AND status <> 'done'",
    )
    .bind(subscription)
    .execute(&su)
    .await
    .expect("re-arm");
    let stats = sender.drain_once().await.expect("drain 3");
    assert_eq!(stats.skipped, stats.claimed, "{stats:?}");
    assert_eq!(
        failing.received.load(Ordering::SeqCst),
        received_before,
        "nothing may be sent to a subscription an admin (or the threshold) turned off"
    );
}

// ---------------------------------------------------------------------------
// 3. the guard this harness deliberately steps around
// ---------------------------------------------------------------------------

/// **Red proof for the harness itself.** The two tests above reach a loopback
/// subscriber only because `LoopbackTransport` skips the SSRF check. If the
/// production transport would ALSO reach it, those tests would be proving
/// nothing about the guard. So: the same URL, through the real transport, must
/// be refused — and refused with no status, so no audit line is written for a
/// payload that never left.
#[tokio::test]
async fn the_ssrf_guard_refuses_the_very_url_this_harness_uses() {
    let url = momo_webhook::validated_url("https://example.com/hook", false).expect("public");
    let loopback = OutboundUrl {
        scheme: "http".into(),
        host: "127.0.0.1".into(),
        port: Some(9),
        path_and_query: "/hook".into(),
        absolute: "http://127.0.0.1:9/hook".into(),
    };
    let transport = SafeWebhookTransport::new(true, std::time::Duration::from_millis(200));
    let result = transport
        .deliver(&loopback, "1", "mention", "secret", b"{}")
        .await;
    assert_eq!(
        result,
        DeliveryResult::Permanent {
            reason: "SSRF guard rejected destination".to_string(),
            status: None,
        },
        "a loopback destination must never be reached by the production transport"
    );
    assert_eq!(
        result.delivered_status(),
        None,
        "nothing left the process, so nothing may be written to the #1204 ledger"
    );

    // …and the guard is not simply refusing everything: a public destination
    // passes the same check. (It is not connected to — only resolved.)
    assert!(
        momo_webhook::validated_resolved_addresses(&url, &SystemHostResolver)
            .await
            .is_ok()
            || std::env::var("MOMO_OFFLINE_TEST").is_ok(),
        "a public host must pass the same guard, or the refusal above proves nothing"
    );
}

/// The other red proof: a subscriber that verifies signatures must reject a
/// payload signed with the wrong secret. Without this, the "signature verified"
/// assertion in test 1 could be satisfied by a verifier that accepts anything.
#[tokio::test]
async fn the_verifier_rejects_a_wrongly_signed_payload() {
    let (url, subscriber) = start_subscriber("the-right-secret").await;
    let body = json!({"kind": "mention"}).to_string();
    let timestamp = "1700000000";
    let forged = momo_webhook::delivery_signature("the-WRONG-secret", timestamp, body.as_bytes());
    let status = reqwest::Client::new()
        .post(&url)
        .header("X-Momo-Timestamp", timestamp)
        .header("X-Momo-Signature", format!("v1={forged}"))
        .body(body)
        .send()
        .await
        .expect("post")
        .status();
    assert_eq!(status, 401);
    assert_eq!(subscriber.forged.load(Ordering::SeqCst), 1);
    assert_eq!(subscriber.received.load(Ordering::SeqCst), 0);
}

// ---------------------------------------------------------------------------
// 4. stuck processing reclaim, retry preservation, and concurrency (#6691)
// ---------------------------------------------------------------------------

/// Bind a loopback subscriber already holding `secret` and point `subscription`
/// at it.
async fn bind_verified_subscriber(
    su: &PgPool,
    subscription: Uuid,
    secret: String,
    initial_status: u16,
) -> (String, Subscriber) {
    let state = Subscriber {
        secret,
        status: Arc::new(AtomicU16::new(initial_status)),
        received: Arc::new(AtomicUsize::new(0)),
        log: Arc::new(Mutex::new(Vec::new())),
        forged: Arc::new(AtomicUsize::new(0)),
    };
    let app = Router::new()
        .route("/hook", post(receive))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind verified subscriber");
    let address: SocketAddr = listener.local_addr().expect("subscriber address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let url = format!("http://{address}/hook");
    sqlx::query("UPDATE event_subscription SET url = $2 WHERE id = $1")
        .bind(subscription)
        .bind(&url)
        .execute(su)
        .await
        .expect("update subscription url");
    (url, state)
}

/// Keep stray `webhook_delivery` rows from earlier runs out of this test's
/// cross-tenant claim/reclaim counts without altering their status.
async fn focus_deliveries(su: &PgPool, keep_workspace: Uuid) {
    sqlx::query(
        "UPDATE outbox \
            SET available_at = clock_timestamp() + interval '1 hour' \
          WHERE kind = 'webhook_delivery' \
            AND status = 'pending' \
            AND workspace_id <> $1",
    )
    .bind(keep_workspace)
    .execute(su)
    .await
    .expect("park foreign pending webhook deliveries");
    sqlx::query(
        "UPDATE outbox \
            SET lease_owner = COALESCE(lease_owner, uuidv7()), \
                lease_acquired_at = COALESCE(lease_acquired_at, now()), \
                lease_expires_at = clock_timestamp() + interval '1 hour' \
          WHERE kind = 'webhook_delivery' \
            AND status = 'processing' \
            AND workspace_id <> $1",
    )
    .bind(keep_workspace)
    .execute(su)
    .await
    .expect("park foreign processing webhook deliveries");
}

async fn outbox_ids(su: &PgPool, subscription: Uuid) -> Vec<i64> {
    sqlx::query_scalar(
        "SELECT id FROM outbox \
          WHERE kind = 'webhook_delivery' AND partition_key = $1 ORDER BY id",
    )
    .bind(subscription)
    .fetch_all(su)
    .await
    .expect("read outbox ids")
}

/// The one `webhook_delivery` row `subscription` got for `message` (#6867).
///
/// Found by the event id the producer wrote into the payload, so no test assumes
/// how many rows the queue holds or in which order. A missing or doubled row
/// fails here and says what the producer gate saw — whether the message is
/// visible from another connection, the subscription's state, and what the
/// canonical `event_subscription_delivery_eligible` answers — instead of an
/// index-out-of-bounds a few lines later.
async fn delivery_row_for(su: &PgPool, tenant: &Tenant, subscription: Uuid, message: Uuid) -> i64 {
    let rows: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM outbox \
          WHERE kind = 'webhook_delivery' AND partition_key = $1 \
            AND payload -> 'event' ->> 'id' = $2::text \
          ORDER BY id",
    )
    .bind(subscription)
    .bind(message)
    .fetch_all(su)
    .await
    .expect("read the delivery row for one message");
    if let [row] = rows.as_slice() {
        return *row;
    }
    // A brand-new connection: a write swallowed by some pooled connection's
    // open transaction is invisible here even if `su` would still see it.
    let fresh = momo_test_support::superuser_pool_with_max(1).await;
    let message_visible: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM message WHERE id = $1)")
            .bind(message)
            .fetch_one(&fresh)
            .await
            .expect("read message visibility");
    let open_transactions: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM pg_stat_activity \
          WHERE datname = current_database() AND state LIKE 'idle in transaction%'",
    )
    .fetch_one(&fresh)
    .await
    .expect("count idle-in-transaction sessions");
    fresh.close().await;
    let subscription_state: Option<(bool, String, Option<String>)> = sqlx::query_as(
        "SELECT enabled, event_kinds::text, disabled_reason \
           FROM event_subscription WHERE id = $1",
    )
    .bind(subscription)
    .fetch_optional(su)
    .await
    .expect("read subscription state");
    let eligible: Option<bool> = sqlx::query_scalar(
        "SELECT event_subscription_delivery_eligible($1, 'mention', $2, $3, $2)",
    )
    .bind(tenant.workspace)
    .bind(message)
    .bind(tenant.channel)
    .fetch_one(su)
    .await
    .expect("ask the eligibility predicate");
    let every_row = outbox_ids(su, subscription).await;
    panic!(
        "message {message} must leave exactly one webhook_delivery row for subscription \
         {subscription}, found {}: {rows:?}. message visible from a fresh connection: \
         {message_visible}; idle-in-transaction sessions: {open_transactions}; subscription (enabled, event_kinds, disabled_reason): \
         {subscription_state:?}; event_subscription_delivery_eligible: {eligible:?}; \
         every row of this subscription: {every_row:?}",
        rows.len()
    );
}

/// The subscription holds exactly the rows its own mentions produced — the
/// per-message lookups above must not hide a stray extra row.
async fn assert_subscription_rows(su: &PgPool, subscription: Uuid, expected: &[i64]) {
    let mut expected = expected.to_vec();
    expected.sort_unstable();
    assert_eq!(
        outbox_ids(su, subscription).await,
        expected,
        "subscription {subscription} must hold exactly the delivery rows its own mentions produced"
    );
}

/// #6691 Acceptance 1 + 4:
/// - A `processing` row whose lease has expired is reclaimed and redelivered
///   (exercised through `WebhookSender::run` boot reclaim so removing the boot
///   reclaim or the SQL makes this test RED).
/// - A `processing` row whose lease is still live is NOT reclaimed and NOT
///   claimed a second time concurrently.
/// - Legacy rows stranded with `lease_expires_at IS NULL` follow the same time
///   boundary (`available_at <= now() - timeout` reclaimed; fresh untouched).
/// - Stuck `processing` rows of other outbox kinds (`broadcast`, `agent_job`,
///   `push_candidate`) are never touched by webhook reclaim.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_stuck_processing_delivery_is_reclaimed_after_timeout_and_fresh_or_foreign_rows_stay_untouched(
) {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus_deliveries(&su, tenant.workspace).await;

    let (subscription, secret) =
        install_subscription(&su, &tenant, "http://127.0.0.1:9/placeholder", &["mention"]).await;
    let (_url, subscriber) = bind_verified_subscriber(&su, subscription, secret, 200).await;

    let first = post_mention(&su, &tenant, 1, "first crashed delivery").await;
    let second = post_mention(&su, &tenant, 2, "second normal delivery").await;
    let stuck_id = delivery_row_for(&su, &tenant, subscription, first).await;
    let normal_id = delivery_row_for(&su, &tenant, subscription, second).await;
    assert_subscription_rows(&su, subscription, &[stuck_id, normal_id]).await;

    // Simulate Sender A claiming row 1 and still holding a live 120 s lease.
    let first_claimed = claim_webhook_delivery_batch(&su, 1, 120)
        .await
        .expect("claim first row");
    assert_eq!(first_claimed.len(), 1);
    assert_eq!(first_claimed[0].id, stuck_id);
    assert_eq!(first_claimed[0].attempts, 1);

    let mut cfg = harness_config();
    cfg.processing_timeout = std::time::Duration::from_secs(60);
    cfg.poll_interval = std::time::Duration::from_millis(50);
    let sender = WebhookSender::new(su.clone(), LoopbackTransport, cfg);

    // Negative control: live processing row MUST NOT be reclaimed or claimed again.
    assert_eq!(
        sender.reclaim_stuck().await,
        0,
        "a processing row within its lease must not be reclaimed early"
    );
    let drain_stats = sender.drain_once().await.expect("drain second row");
    assert_eq!(
        drain_stats.claimed, 1,
        "only the pending second row may be claimed while row 1 holds a live lease"
    );
    assert_eq!(drain_stats.delivered, 1);
    let row1_status: (String, i32) =
        sqlx::query_as("SELECT status::text, attempts FROM outbox WHERE id = $1")
            .bind(stuck_id)
            .fetch_one(&su)
            .await
            .expect("read row 1");
    assert_eq!(row1_status, ("processing".to_string(), 1));
    let row2_status: String = sqlx::query_scalar("SELECT status::text FROM outbox WHERE id = $1")
        .bind(normal_id)
        .fetch_one(&su)
        .await
        .expect("read row 2");
    assert_eq!(row2_status, "done");

    // Seed expired processing rows for other consumers; webhook reclaim must ignore them.
    let mut foreign_ids = Vec::new();
    for kind in ["broadcast", "agent_job", "push_candidate"] {
        let foreign_id: i64 = sqlx::query_scalar(
            "INSERT INTO outbox \
               (workspace_id, kind, status, method, payload, partition_key, \
                lease_owner, lease_acquired_at, lease_expires_at) \
             VALUES ($1, $2::outbox_kind, 'processing', 'publish', '{}'::jsonb, $3, \
                     uuidv7(), now() - interval '10 minutes', now() - interval '5 minutes') \
             RETURNING id",
        )
        .bind(tenant.workspace)
        .bind(kind)
        .bind(tenant.channel)
        .fetch_one(&su)
        .await
        .expect("seed foreign processing row");
        foreign_ids.push(foreign_id);
    }

    // Positive control: expire row 1's lease and start `run()` — boot reclaim
    // must recover row 1 and the drain loop must deliver it.
    sqlx::query(
        "UPDATE outbox \
            SET lease_acquired_at = now() - interval '5 minutes', \
                lease_expires_at = now() - interval '1 minute' \
          WHERE id = $1",
    )
    .bind(stuck_id)
    .execute(&su)
    .await
    .expect("expire row 1 lease");

    let shutdown = Arc::new(tokio::sync::Notify::new());
    let shutdown_wait = Arc::clone(&shutdown);
    let watch_subscriber = subscriber.clone();
    let waiter = tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while watch_subscriber.received.load(Ordering::SeqCst) < 2 {
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        shutdown_wait.notify_one();
    });
    sender.run(shutdown.notified()).await;
    waiter.await.expect("waiter task");

    assert_eq!(
        subscriber.received.load(Ordering::SeqCst),
        2,
        "boot reclaim must return the expired processing row to pending and deliver it"
    );
    assert_eq!(subscriber.forged.load(Ordering::SeqCst), 0);
    let settled: (String, i32, Option<Uuid>) =
        sqlx::query_as("SELECT status::text, attempts, lease_owner FROM outbox WHERE id = $1")
            .bind(stuck_id)
            .fetch_one(&su)
            .await
            .expect("read settled row 1");
    assert_eq!(
        settled,
        ("done".to_string(), 2, None),
        "reclaimed row must settle done with attempts=2 and cleared lease"
    );

    // Foreign-kind rows MUST remain untouched in `processing`.
    for foreign_id in &foreign_ids {
        let status: String = sqlx::query_scalar("SELECT status::text FROM outbox WHERE id = $1")
            .bind(foreign_id)
            .fetch_one(&su)
            .await
            .expect("read foreign row");
        assert_eq!(
            status, "processing",
            "webhook reclaim must never touch non-webhook_delivery rows"
        );
    }

    // Legacy pre-upgrade rows (`lease_expires_at IS NULL`): stale is reclaimed, fresh is not.
    let fresh = post_mention(&su, &tenant, 3, "legacy fresh").await;
    let stale = post_mention(&su, &tenant, 4, "legacy stale").await;
    let legacy_fresh_id = delivery_row_for(&su, &tenant, subscription, fresh).await;
    let legacy_stale_id = delivery_row_for(&su, &tenant, subscription, stale).await;
    assert_subscription_rows(
        &su,
        subscription,
        &[stuck_id, normal_id, legacy_fresh_id, legacy_stale_id],
    )
    .await;
    sqlx::query(
        "UPDATE outbox \
            SET status = 'processing', attempts = 1, available_at = now(), \
                lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
          WHERE id = $1",
    )
    .bind(legacy_fresh_id)
    .execute(&su)
    .await
    .expect("seed legacy fresh processing row");
    sqlx::query(
        "UPDATE outbox \
            SET status = 'processing', attempts = 1, \
                available_at = now() - interval '5 minutes', \
                lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
          WHERE id = $1",
    )
    .bind(legacy_stale_id)
    .execute(&su)
    .await
    .expect("seed legacy stale processing row");

    let reclaimed_legacy = sender.reclaim_stuck().await;
    assert_eq!(
        reclaimed_legacy, 1,
        "only the legacy row older than processing_timeout may be reclaimed"
    );
    let legacy_fresh_status: String =
        sqlx::query_scalar("SELECT status::text FROM outbox WHERE id = $1")
            .bind(legacy_fresh_id)
            .fetch_one(&su)
            .await
            .expect("read legacy fresh");
    let legacy_stale_status: (String, i32) =
        sqlx::query_as("SELECT status::text, attempts FROM outbox WHERE id = $1")
            .bind(legacy_stale_id)
            .fetch_one(&su)
            .await
            .expect("read legacy stale");
    assert_eq!(legacy_fresh_status, "processing");
    assert_eq!(legacy_stale_status, ("pending".to_string(), 1));

    // Clean up intentionally-stuck test rows so subsequent tests see a clean slate.
    sqlx::query(
        "UPDATE outbox \
            SET status = 'done', lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
          WHERE workspace_id = $1 AND status <> 'done'",
    )
    .bind(tenant.workspace)
    .execute(&su)
    .await
    .expect("cleanup test rows");
}

/// #6691 Acceptance 2:
/// Reclaiming a stuck row preserves its `attempts` count, exponential backoff
/// (`backoff_seconds(attempts)`), and `max_attempts` terminal failure bound.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_reclaimed_delivery_keeps_its_attempt_count_backoff_and_max_attempts() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus_deliveries(&su, tenant.workspace).await;

    let (subscription, secret) =
        install_subscription(&su, &tenant, "http://127.0.0.1:9/placeholder", &["mention"]).await;
    let (_url, _subscriber) = bind_verified_subscriber(&su, subscription, secret, 503).await;

    let message = post_mention(&su, &tenant, 1, "retry rules after crash").await;
    let row_id = delivery_row_for(&su, &tenant, subscription, message).await;

    // Crash on attempt 1.
    let claimed = claim_webhook_delivery_batch(&su, 1, 120)
        .await
        .expect("claim attempt 1");
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].id, row_id);
    assert_eq!(claimed[0].attempts, 1);

    sqlx::query(
        "UPDATE outbox \
            SET lease_acquired_at = now() - interval '130 seconds', \
                lease_expires_at = now() - interval '10 seconds' \
          WHERE id = $1",
    )
    .bind(row_id)
    .execute(&su)
    .await
    .expect("expire attempt 1 lease");

    let mut cfg = harness_config();
    cfg.max_attempts = 3;
    cfg.disable_after_server_failures = 10;
    let sender = WebhookSender::new(su.clone(), LoopbackTransport, cfg);

    assert_eq!(sender.reclaim_stuck().await, 1);
    let after_reclaim: (String, i32, Option<Uuid>) =
        sqlx::query_as("SELECT status::text, attempts, lease_owner FROM outbox WHERE id = $1")
            .bind(row_id)
            .fetch_one(&su)
            .await
            .expect("read row after reclaim");
    assert_eq!(
        after_reclaim,
        ("pending".to_string(), 1, None),
        "reclaim must return row to pending without resetting or double-counting attempts"
    );

    // Attempt 2 hits 503 → requeued with backoff_seconds(2) = 4 s.
    let stats = sender.drain_once().await.expect("drain attempt 2");
    assert_eq!(stats.requeued, 1, "{stats:?}");
    let after_attempt2: (String, i32, Option<String>, Option<Uuid>, f64) = sqlx::query_as(
        "SELECT status::text, attempts, last_error, lease_owner, \
                EXTRACT(EPOCH FROM (available_at - now()))::float8 \
           FROM outbox WHERE id = $1",
    )
    .bind(row_id)
    .fetch_one(&su)
    .await
    .expect("read row after attempt 2");
    assert_eq!(after_attempt2.0, "pending");
    assert_eq!(after_attempt2.1, 2);
    assert_eq!(after_attempt2.2.as_deref(), Some("HTTP 503"));
    assert_eq!(after_attempt2.3, None);
    let expected_backoff = backoff_seconds(2) as f64;
    assert!(
        after_attempt2.4 > expected_backoff - 1.5 && after_attempt2.4 <= expected_backoff + 2.0,
        "backoff after reclaimed attempt 2 must match backoff_seconds(2)={expected_backoff}s, got {}s",
        after_attempt2.4
    );

    // Attempt 3 reaches max_attempts=3 → settled permanently failed.
    sqlx::query("UPDATE outbox SET available_at = now() WHERE id = $1")
        .bind(row_id)
        .execute(&su)
        .await
        .expect("make attempt 3 due");
    let stats = sender.drain_once().await.expect("drain attempt 3");
    assert_eq!(stats.failed, 1, "{stats:?}");
    let after_attempt3: (String, i32, Option<String>, Option<Uuid>) = sqlx::query_as(
        "SELECT status::text, attempts, last_error, lease_owner FROM outbox WHERE id = $1",
    )
    .bind(row_id)
    .fetch_one(&su)
    .await
    .expect("read row after attempt 3");
    assert_eq!(after_attempt3.0, "failed");
    assert_eq!(after_attempt3.1, 3);
    assert_eq!(after_attempt3.2.as_deref(), Some("max attempts: HTTP 503"));
    assert_eq!(after_attempt3.3, None);
}

/// #6691 Acceptance 1 (concurrency & lease fencing):
/// - Two senders draining concurrently never deliver the same row twice.
/// - Once a stuck row is reclaimed and claimed by a new sender, the old
///   sender's stale lease cannot overwrite or requeue the active delivery.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn concurrent_senders_do_not_deliver_the_same_row_twice_and_stale_lease_cannot_clobber_takeover(
) {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus_deliveries(&su, tenant.workspace).await;

    let (subscription, secret) =
        install_subscription(&su, &tenant, "http://127.0.0.1:9/placeholder", &["mention"]).await;
    let (_url, subscriber) = bind_verified_subscriber(&su, subscription, secret, 200).await;

    post_mention(&su, &tenant, 1, "single concurrent delivery").await;
    let sender_a = sender(su.clone());
    let sender_b = sender(su.clone());
    let (res_a, res_b) = tokio::join!(sender_a.drain_once(), sender_b.drain_once());
    let (stats_a, stats_b) = (res_a.expect("sender a"), res_b.expect("sender b"));
    assert_eq!(
        stats_a.claimed + stats_b.claimed,
        1,
        "FOR UPDATE SKIP LOCKED must hand the row to exactly one sender: a={stats_a:?} b={stats_b:?}"
    );
    assert_eq!(stats_a.delivered + stats_b.delivered, 1);
    assert_eq!(
        subscriber.received.load(Ordering::SeqCst),
        1,
        "the same delivery row must not be sent twice concurrently"
    );

    // Lease fencing: a stale owner cannot settle or requeue after takeover.
    let message = post_mention(&su, &tenant, 2, "lease fencing check").await;
    let row_id = delivery_row_for(&su, &tenant, subscription, message).await;
    let first = claim_webhook_delivery_batch(&su, 1, 120)
        .await
        .expect("first claim");
    assert_eq!(first.len(), 1);
    let stale_owner = first[0].lease_owner;

    sqlx::query(
        "UPDATE outbox \
            SET lease_acquired_at = now() - interval '5 minutes', \
                lease_expires_at = now() - interval '1 minute' \
          WHERE id = $1",
    )
    .bind(row_id)
    .execute(&su)
    .await
    .expect("expire first claim");
    assert_eq!(
        reclaim_stuck_webhook_deliveries(&su, 120)
            .await
            .expect("reclaim"),
        1
    );

    let second = claim_webhook_delivery_batch(&su, 1, 120)
        .await
        .expect("second claim");
    assert_eq!(second.len(), 1);
    let live_owner = second[0].lease_owner;
    assert_ne!(stale_owner, live_owner);

    let mut conn = su.acquire().await.expect("conn");
    assert!(
        !requeue_in_tx(&mut conn, row_id, stale_owner, 4, "stale requeue")
            .await
            .expect("stale requeue call"),
        "stale lease owner must not requeue a row held by another sender"
    );
    assert!(
        !mark_done_in_tx(&mut conn, row_id, stale_owner, None)
            .await
            .expect("stale done call"),
        "stale lease owner must not mark done a row held by another sender"
    );
    assert!(
        !mark_failed_in_tx(&mut conn, row_id, stale_owner, "stale failed")
            .await
            .expect("stale failed call"),
        "stale lease owner must not mark failed a row held by another sender"
    );

    let current: (String, Option<Uuid>) =
        sqlx::query_as("SELECT status::text, lease_owner FROM outbox WHERE id = $1")
            .bind(row_id)
            .fetch_one(&su)
            .await
            .expect("read row after stale attempts");
    assert_eq!(current, ("processing".to_string(), Some(live_owner)));

    assert!(
        mark_done_in_tx(&mut conn, row_id, live_owner, None)
            .await
            .expect("live done call"),
        "the current lease owner must still settle the row"
    );
    let settled: (String, Option<Uuid>) =
        sqlx::query_as("SELECT status::text, lease_owner FROM outbox WHERE id = $1")
            .bind(row_id)
            .fetch_one(&su)
            .await
            .expect("read settled row");
    assert_eq!(settled, ("done".to_string(), None));
}

struct GatedTransport {
    entered: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    result: DeliveryResult,
}

impl WebhookTransport for GatedTransport {
    async fn deliver(
        &self,
        _url: &OutboundUrl,
        _delivery_id: &str,
        _event_kind: &str,
        _secret: &str,
        _body: &[u8],
    ) -> DeliveryResult {
        self.entered.notify_one();
        self.release.notified().await;
        self.result.clone()
    }
}

/// #6691 review regression proof:
/// If Sender A stalls past `lease_expires_at` and Sender B reclaims + claims the
/// row, Sender A's late 5xx settlement MUST roll back its `register_delivery_failure`
/// transaction (no failure-count increment, no auto-disable, no audit row, and
/// Sender B's live `processing` row stays untouched).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_stale_sender_that_loses_its_lease_rolls_back_failure_ledger_and_does_not_clobber_takeover(
) {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus_deliveries(&su, tenant.workspace).await;

    let (subscription, _secret) =
        install_subscription(&su, &tenant, "http://127.0.0.1:9/hook", &["mention"]).await;
    let message = post_mention(&su, &tenant, 1, "stale sender 5xx rollback").await;
    let row_id = delivery_row_for(&su, &tenant, subscription, message).await;

    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let transport = GatedTransport {
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
        result: DeliveryResult::ServerFailure(503),
    };
    let mut cfg = harness_config();
    cfg.disable_after_server_failures = 1;
    let sender_a = WebhookSender::new(su.clone(), transport, cfg);

    let sender_task = tokio::spawn(async move { sender_a.drain_once().await });
    entered.notified().await;

    // Sender A is mid-delivery. Expire its lease, reclaim, and let Sender B claim.
    sqlx::query(
        "UPDATE outbox \
            SET lease_acquired_at = now() - interval '5 minutes', \
                lease_expires_at = now() - interval '1 minute' \
          WHERE id = $1",
    )
    .bind(row_id)
    .execute(&su)
    .await
    .expect("expire sender A lease");
    assert_eq!(
        reclaim_stuck_webhook_deliveries(&su, 120)
            .await
            .expect("reclaim expired row"),
        1
    );
    let takeover = claim_webhook_delivery_batch(&su, 1, 120)
        .await
        .expect("sender B claim");
    assert_eq!(takeover.len(), 1);
    assert_eq!(takeover[0].id, row_id);
    let live_owner = takeover[0].lease_owner;

    // Wake Sender A with a 503 that would auto-disable the subscription if not rolled back.
    release.notify_one();
    let stats_a = sender_task
        .await
        .expect("sender A join")
        .expect("sender A drain");
    assert_eq!(
        (stats_a.skipped, stats_a.failed, stats_a.requeued),
        (1, 0, 0),
        "a stale sender that lost its lease must skip settlement: {stats_a:?}"
    );

    let ledger: (i32, bool, Option<String>) = sqlx::query_as(
        "SELECT delivery_failure_count, enabled, disabled_reason \
           FROM event_subscription WHERE id = $1",
    )
    .bind(subscription)
    .fetch_one(&su)
    .await
    .expect("read subscription ledger");
    assert_eq!(
        ledger,
        (0, true, None),
        "stale 5xx settlement must roll back register_delivery_failure"
    );
    let auto_disabled: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log \
          WHERE workspace_id = $1 AND action = 'event_subscription.auto_disabled'",
    )
    .bind(tenant.workspace)
    .fetch_one(&su)
    .await
    .expect("count auto_disabled audits");
    assert_eq!(auto_disabled, 0);

    let row_state: (String, Option<Uuid>) =
        sqlx::query_as("SELECT status::text, lease_owner FROM outbox WHERE id = $1")
            .bind(row_id)
            .fetch_one(&su)
            .await
            .expect("read row after stale 5xx");
    assert_eq!(row_state, ("processing".to_string(), Some(live_owner)));

    let mut conn = su.acquire().await.expect("conn");
    assert!(
        mark_done_in_tx(&mut conn, row_id, live_owner, None)
            .await
            .expect("settle live owner"),
        "Sender B must still settle its live lease cleanly"
    );
}

/// #6691 review regression proof:
/// An already-running sender reclaims a peer's expired `processing` row on its
/// periodic `reclaim_ticker` without needing a restart.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_running_sender_reclaims_a_stuck_delivery_on_its_periodic_tick_without_restart() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed(&su).await;
    focus_deliveries(&su, tenant.workspace).await;

    let (subscription, secret) =
        install_subscription(&su, &tenant, "http://127.0.0.1:9/placeholder", &["mention"]).await;
    let (_url, subscriber) = bind_verified_subscriber(&su, subscription, secret, 200).await;

    let mut cfg = harness_config();
    cfg.processing_timeout = std::time::Duration::from_secs(1);
    cfg.poll_interval = std::time::Duration::from_millis(50);
    let sender = WebhookSender::new(su.clone(), LoopbackTransport, cfg);

    let shutdown = Arc::new(tokio::sync::Notify::new());
    let shutdown_runner = Arc::clone(&shutdown);
    let runner = tokio::spawn(async move {
        sender.run(shutdown_runner.notified()).await;
    });

    // Wait past boot reclaim before inserting and stranding the row.
    // Insert the mention and strand its outbox row in one transaction so the
    // running sender's LISTEN/poll loop can never claim it while `pending`.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let mut tx = su.begin().await.expect("begin strand tx");
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, $4, $5, $6, 'text', $7, \
                 jsonb_build_object('mention_member_ids', jsonb_build_array($6::text)))",
    )
    .bind(Uuid::new_v4())
    .bind(tenant.workspace)
    .bind(tenant.channel)
    .bind(1i64)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(tenant.member)
    .bind("periodic reclaim after peer crash")
    .execute(&mut *tx)
    .await
    .expect("post mention in strand tx");
    let row_id: i64 = sqlx::query_scalar(
        "SELECT id FROM outbox \
          WHERE kind = 'webhook_delivery' AND partition_key = $1 ORDER BY id",
    )
    .bind(subscription)
    .fetch_one(&mut *tx)
    .await
    .expect("read stranded outbox id");
    sqlx::query(
        "UPDATE outbox \
            SET status = 'processing', \
                attempts = 1, \
                lease_owner = uuidv7(), \
                lease_acquired_at = now() - interval '5 seconds', \
                lease_expires_at = now() - interval '1 second' \
          WHERE id = $1",
    )
    .bind(row_id)
    .execute(&mut *tx)
    .await
    .expect("strand row after sender boot");
    tx.commit().await.expect("commit strand tx");

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while subscriber.received.load(Ordering::SeqCst) < 1 {
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    shutdown.notify_one();
    runner.await.expect("runner join");

    assert_eq!(
        subscriber.received.load(Ordering::SeqCst),
        1,
        "periodic reclaim tick must recover a row stranded after startup"
    );
    assert_eq!(subscriber.forged.load(Ordering::SeqCst), 0);
    let settled: (String, i32, Option<Uuid>) =
        sqlx::query_as("SELECT status::text, attempts, lease_owner FROM outbox WHERE id = $1")
            .bind(row_id)
            .fetch_one(&su)
            .await
            .expect("read settled periodic row");
    assert_eq!(settled, ("done".to_string(), 2, None));
}

/// #6867: `run()` must not return while its heartbeat is in the middle of a
/// beat. The heartbeat shares the sender's pool; a beat cut inside
/// `pool.begin()` hands that pool a connection still inside BEGIN, and the
/// next autocommit writes on it are never committed — which is how a mention
/// posted right after `run()` lost its delivery row. Here the beat is held on
/// a table lock; shutdown must wait for it, and nothing of the pool may be left
/// inside a transaction afterwards.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_shutdown_waits_for_the_heartbeat_beat_in_flight_instead_of_cutting_it() {
    use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};

    ensure_schema();
    let su = superuser_pool().await;
    let mut lock = su.begin().await.expect("begin the lock transaction");
    sqlx::query("LOCK TABLE worker_heartbeat IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .expect("hold the heartbeat table");

    let application = format!("hb-cut-{}", Uuid::new_v4().simple());
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    let pool = PgPoolOptions::new()
        .max_connections(4)
        .connect_with(options.application_name(&application))
        .await
        .expect("sender pool");
    let mut cfg = harness_config();
    cfg.poll_interval = std::time::Duration::from_secs(30);
    let sender = WebhookSender::new(pool.clone(), LoopbackTransport, cfg);
    let shutdown = Arc::new(tokio::sync::Notify::new());
    let shutdown_runner = Arc::clone(&shutdown);
    let runner = tokio::spawn(async move {
        sender.run(shutdown_runner.notified()).await;
    });

    // The first beat runs at boot and blocks on the lock above.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM pg_stat_activity \
              WHERE application_name = $1 AND wait_event_type = 'Lock'",
        )
        .bind(&application)
        .fetch_one(&su)
        .await
        .expect("read pg_stat_activity");
        if waiting > 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the sender's first heartbeat never reached the held table"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    shutdown.notify_one();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        !runner.is_finished(),
        "run() returned while its heartbeat was mid-beat: the beat was cut, not finished"
    );

    lock.rollback().await.expect("release the heartbeat table");
    tokio::time::timeout(std::time::Duration::from_secs(10), runner)
        .await
        .expect("run() returns once the beat in flight lands")
        .expect("runner join");
    let left_open: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM pg_stat_activity \
          WHERE application_name = $1 AND state LIKE 'idle in transaction%'",
    )
    .bind(&application)
    .fetch_one(&su)
    .await
    .expect("count open transactions");
    assert_eq!(
        left_open, 0,
        "no connection of the sender's pool may be left inside a transaction"
    );
    pool.close().await;
}
