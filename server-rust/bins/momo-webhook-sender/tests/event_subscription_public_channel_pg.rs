//! **Workspace outbound event subscriptions — public-channel-only boundary (#6690)**
//!
//! Covers every Acceptance line with real Postgres triggers, real runtime roles,
//! and the real `WebhookSender` loop against a loopback verifier:
//!
//! 1. **Negative controls per channel kind**: private channel, 1:1 DM, group DM
//!    (`group:` prefix, `admitted:` prefix, and 3-member cumulative DM),
//!    and archived public channel (`archived_at IS NOT NULL`) produce **0**
//!    `webhook_delivery` outbox rows for `mention` (INSERT & props UPDATE),
//!    `approval_request`, and `work.status_changed`.
//! 2. **Negative controls for connector markers (ADR-0211 D7 / ADR-0113 E8)**:
//!    messages carrying server-owned `props.appsUsed` or `props.apps_used`
//!    produce **0** `webhook_delivery` outbox rows (both `mention` and
//!    `approval_request`, plus `work.status_changed` on a connector-marked
//!    root message), while clean public messages (including `appsUsed: []` and
//!    `requestedApps`) still enqueue and deliver.
//! 3. **Positive controls**: live public channels deliver
//!    `mention`, `approval_request`, and `work.status_changed` with verified HMAC
//!    signatures and body-free delivery audit rows.
//! 4. **Conversion & send-time double-check**: once a public channel turns
//!    private or archived — or a queued message gains a connector marker or is
//!    soft-deleted — new events enqueue 0 rows AND already-queued pending
//!    outbox rows are skipped at send time (`status = 'done'`, 0 HTTP requests,
//!    0 audit rows, `delivery_failure_count` unchanged).
//! 5. **Cross-channel / cross-workspace forged rows**: directly inserted outbox
//!    rows bypassing the enqueue trigger are still blocked by the sender's
//!    double-check.
//! 6. **Production runtime roles**: `momo_app` (NOBYPASSRLS + `with_tenant_tx`),
//!    `momo_notifier` (table-scoped BYPASSRLS), and `momo_relay` (sender) all
//!    execute the single canonical predicate cleanly.
//!
//! `#[ignore]` because it requires an isolated PostgreSQL 18 instance with the
//! #6690 migration applied:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:15690/momo_test \
//!   cargo test -p momo-webhook-sender --test event_subscription_public_channel_pg \
//!   -- --ignored --test-threads=1
//! ```

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::Router;
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::{with_tenant_tx, PgPool};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_notifier_pool, momo_relay_pool,
    superuser_pool, test_lock,
};
use momo_webhook::OutboundUrl;
use momo_webhook_sender::delivery::{classify, DeliveryResult, WebhookTransport};
use momo_webhook_sender::{SenderConfig, WebhookSender};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_MASTER_KEY: &str = "public-channel-boundary-outbound-master-key";

#[derive(Clone)]
struct Subscriber {
    secret: String,
    received: Arc<AtomicUsize>,
    forged: Arc<AtomicUsize>,
    log: Arc<Mutex<Vec<(String, String, Value)>>>,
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
    let expected = format!(
        "v1={}",
        momo_webhook::delivery_signature(&state.secret, &timestamp, body.as_bytes())
    );
    if presented != expected {
        state.forged.fetch_add(1, Ordering::SeqCst);
        return StatusCode::UNAUTHORIZED;
    }
    state.received.fetch_add(1, Ordering::SeqCst);
    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!(body));
    state
        .log
        .lock()
        .unwrap()
        .push((header("x-momo-delivery"), header("x-momo-event"), parsed));
    StatusCode::OK
}

async fn start_subscriber(secret: &str) -> (String, Subscriber) {
    let state = Subscriber {
        secret: secret.to_string(),
        received: Arc::new(AtomicUsize::new(0)),
        forged: Arc::new(AtomicUsize::new(0)),
        log: Arc::new(Mutex::new(Vec::new())),
    };
    let app = Router::new()
        .route("/hook", post(receive))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback subscriber");
    let address: SocketAddr = listener.local_addr().expect("subscriber address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{address}/hook"), state)
}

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
        let signature = momo_webhook::delivery_signature(secret, &timestamp, body);
        let response = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .expect("reqwest client")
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

struct WorkspaceSeed {
    workspace: Uuid,
    owner: Uuid,
    peer_a: Uuid,
    peer_b: Uuid,
    host_id: Uuid,
}

async fn seed_workspace(su: &PgPool, tag: &str) -> WorkspaceSeed {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("sub6690-{tag}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");

    let mut members = Vec::new();
    for (idx, role) in ["owner", "member", "member"].iter().enumerate() {
        let member = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human', $3, $3)",
        )
        .bind(member)
        .bind(workspace)
        .bind(format!("u{idx}-{member}"))
        .execute(su)
        .await
        .expect("seed member");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, $3::membership_role)",
        )
        .bind(workspace)
        .bind(member)
        .bind(*role)
        .execute(su)
        .await
        .expect("seed workspace_membership");
        members.push(member);
    }

    let host_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO work_host (id, workspace_id, scope, owner_member_id, type, display_name, \
                                public_key, capabilities, last_seen_at) \
         VALUES ($1, $2, 'member', $3, 'app', 'workstation', $4, '{}'::jsonb, clock_timestamp())",
    )
    .bind(host_id)
    .bind(workspace)
    .bind(members[0])
    .bind("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    .execute(su)
    .await
    .expect("seed work_host");

    WorkspaceSeed {
        workspace,
        owner: members[0],
        peer_a: members[1],
        peer_b: members[2],
        host_id,
    }
}

async fn install_subscription(
    su: &PgPool,
    ws: &WorkspaceSeed,
    kinds: &[&str],
) -> (Uuid, Subscriber) {
    let secret_ref = momo_webhook::random_reference();
    let secret = momo_webhook::outbound_secret(TEST_MASTER_KEY, &secret_ref);
    let (url, subscriber) = start_subscriber(&secret).await;
    let kinds: Vec<String> = kinds.iter().map(|kind| (*kind).to_string()).collect();
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO event_subscription \
           (workspace_id, url, secret_ref, event_kinds, enabled, created_by, updated_by) \
         VALUES ($1, $2, $3, $4, true, $5, $5) RETURNING id",
    )
    .bind(ws.workspace)
    .bind(&url)
    .bind(&secret_ref)
    .bind(&kinds)
    .bind(ws.owner)
    .fetch_one(su)
    .await
    .expect("install subscription");
    (id, subscriber)
}

#[allow(clippy::too_many_arguments)]
async fn seed_channel(
    su: &PgPool,
    ws: &WorkspaceSeed,
    kind: &str,
    name: Option<&str>,
    dm_key: Option<&str>,
    archived: bool,
    members: &[Uuid],
) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel \
           (id, workspace_id, kind, name, dm_key, created_by, archived_at) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6, CASE WHEN $7 THEN now() ELSE NULL END)",
    )
    .bind(channel)
    .bind(ws.workspace)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .bind(ws.owner)
    .bind(archived)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(ws.workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws.workspace)
        .bind(channel)
        .bind(*member)
        .execute(su)
        .await
        .expect("seed membership");
    }
    channel
}

async fn next_seq(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("advance channel_seq")
}

async fn insert_mention_direct(
    su: &PgPool,
    ws: &WorkspaceSeed,
    channel: Uuid,
    body: &str,
    extra_props: Value,
) -> Uuid {
    let seq = next_seq(su, channel).await;
    let id = Uuid::new_v4();
    let mut props = json!({
        "mention_member_ids": [ws.peer_a.to_string()],
    });
    if let (Some(target), Some(extra)) = (props.as_object_mut(), extra_props.as_object()) {
        for (k, v) in extra {
            target.insert(k.clone(), v.clone());
        }
    }
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, $4, $5, $6, 'text', $7, $8)",
    )
    .bind(id)
    .bind(ws.workspace)
    .bind(channel)
    .bind(seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(ws.owner)
    .bind(body)
    .bind(props)
    .execute(su)
    .await
    .expect("insert direct mention");
    id
}

/// Mimics REST `send_message_with_mentions_in_tx`: INSERT with empty mentions,
/// then UPDATE OF props adding `mention_member_ids`.
async fn insert_mention_via_props_update(
    su: &PgPool,
    ws: &WorkspaceSeed,
    channel: Uuid,
    body: &str,
    initial_props: Value,
) -> Uuid {
    let seq = next_seq(su, channel).await;
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, $4, $5, $6, 'text', $7, $8)",
    )
    .bind(id)
    .bind(ws.workspace)
    .bind(channel)
    .bind(seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(ws.owner)
    .bind(body)
    .bind(initial_props)
    .execute(su)
    .await
    .expect("insert base message");

    sqlx::query(
        "UPDATE message \
            SET props = props || jsonb_build_object('mention_member_ids', jsonb_build_array($2::text)) \
          WHERE id = $1",
    )
    .bind(id)
    .bind(ws.peer_a.to_string())
    .execute(su)
    .await
    .expect("update props with mention");
    id
}

async fn insert_approval_request(
    su: &PgPool,
    ws: &WorkspaceSeed,
    channel: Uuid,
    body: &str,
    props: Value,
) -> Uuid {
    let seq = next_seq(su, channel).await;
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, $4, $5, $6, 'approval_request', $7, $8)",
    )
    .bind(id)
    .bind(ws.workspace)
    .bind(channel)
    .bind(seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(ws.owner)
    .bind(body)
    .bind(props)
    .execute(su)
    .await
    .expect("insert approval_request");
    id
}

async fn seed_and_end_work_session(
    su: &PgPool,
    ws: &WorkspaceSeed,
    channel: Uuid,
    root_extra_props: Value,
) -> Uuid {
    let seq = next_seq(su, channel).await;
    let mut props = json!({"kind": "work.session"});
    if let (Some(target), Some(extra)) = (props.as_object_mut(), root_extra_props.as_object()) {
        for (k, v) in extra {
            target.insert(k.clone(), v.clone());
        }
    }
    let root_id: Uuid = sqlx::query_scalar(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, author_member_id, type, props) \
         VALUES ($1, $2, $3, $4, $5, 'system', $6) RETURNING id",
    )
    .bind(ws.workspace)
    .bind(channel)
    .bind(seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(ws.owner)
    .bind(props)
    .fetch_one(su)
    .await
    .expect("seed work session root message");

    let session_id: Uuid = sqlx::query_scalar(
        "INSERT INTO work_session \
           (workspace_id, channel_id, member_id, host_id, root_message_id, tool, label) \
         VALUES ($1, $2, $3, $4, $5, 'claude', 'build') RETURNING id",
    )
    .bind(ws.workspace)
    .bind(channel)
    .bind(ws.owner)
    .bind(ws.host_id)
    .bind(root_id)
    .fetch_one(su)
    .await
    .expect("seed work_session");

    sqlx::query("UPDATE work_session SET status = 'ended', ended_at = now() WHERE id = $1")
        .bind(session_id)
        .execute(su)
        .await
        .expect("end work_session");
    session_id
}

fn sender_for(pool: PgPool) -> WebhookSender<LoopbackTransport> {
    let mut config = SenderConfig::for_target(database_url(), TEST_MASTER_KEY);
    config.allow_development_http = true;
    WebhookSender::new(pool, LoopbackTransport, config)
}

async fn outbox_rows(su: &PgPool, subscription: Uuid) -> Vec<(i64, String, Option<String>)> {
    sqlx::query(
        "SELECT id, status::text, last_error FROM outbox \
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

async fn clear_other_pending_webhooks(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now(), last_error = 'test cleanup' \
          WHERE kind = 'webhook_delivery' AND status = 'pending'",
    )
    .execute(su)
    .await
    .expect("clear leftover pending webhook rows");
}

// ---------------------------------------------------------------------------
// Acceptance #1 + #6: every non-public channel kind is excluded at enqueue
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #6690 migration + bootstrap_roles.sql"]
async fn acc1_non_public_channels_never_enqueue_mentions_approvals_or_work_status() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;

    let ws = seed_workspace(&su, "acc1").await;
    let (sub_id, subscriber) = install_subscription(
        &su,
        &ws,
        &["mention", "approval_request", "work.status_changed"],
    )
    .await;

    let private_ch = seed_channel(
        &su,
        &ws,
        "private",
        Some("secret-ops"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    let dm_1to1 = seed_channel(
        &su,
        &ws,
        "dm",
        None,
        Some(&format!("dm:{}", Uuid::new_v4())),
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    let group_dm_prefixed = seed_channel(
        &su,
        &ws,
        "dm",
        Some("group-chat"),
        Some(&format!("group:{}", Uuid::new_v4())),
        false,
        &[ws.owner, ws.peer_a, ws.peer_b],
    )
    .await;
    let group_dm_admitted = seed_channel(
        &su,
        &ws,
        "dm",
        Some("admitted-group"),
        Some(&format!("admitted:{}", Uuid::new_v4())),
        false,
        &[ws.owner, ws.peer_a, ws.peer_b],
    )
    .await;
    let archived_public = seed_channel(
        &su,
        &ws,
        "public",
        Some("public-archived"),
        None,
        true,
        &[ws.owner, ws.peer_a],
    )
    .await;

    for (label, ch) in [
        ("private", private_ch),
        ("dm-1to1", dm_1to1),
        ("group-dm", group_dm_prefixed),
        ("group-dm-admitted", group_dm_admitted),
        ("archived-public", archived_public),
    ] {
        insert_mention_direct(&su, &ws, ch, &format!("canary-{label}-direct"), json!({})).await;
        insert_mention_via_props_update(&su, &ws, ch, &format!("canary-{label}-update"), json!({}))
            .await;
        insert_approval_request(
            &su,
            &ws,
            ch,
            &format!("canary-{label}-approval"),
            json!({"approval_id": Uuid::new_v4().to_string()}),
        )
        .await;
        seed_and_end_work_session(&su, &ws, ch, json!({})).await;

        assert_eq!(
            outbox_rows(&su, sub_id).await.len(),
            0,
            "{label} channel must enqueue 0 webhook_delivery rows"
        );
    }

    let stats = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(stats.delivered, 0);
    assert_eq!(subscriber.received.load(Ordering::SeqCst), 0);
    assert_eq!(delivery_audits(&su, ws.workspace).await.len(), 0);

    // Positive control in the same workspace: a live public channel DOES enqueue & deliver.
    let public_ch = seed_channel(
        &su,
        &ws,
        "public",
        Some("general"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    insert_mention_direct(&su, &ws, public_ch, "@peer public ok", json!({})).await;
    assert_eq!(outbox_rows(&su, sub_id).await.len(), 1);
    let stats = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(stats.delivered, 1);
    assert_eq!(subscriber.received.load(Ordering::SeqCst), 1);
    assert_eq!(subscriber.forged.load(Ordering::SeqCst), 0);
    let log = subscriber.log.lock().unwrap();
    assert_eq!(log[0].2["schema"], "oort.event.v1");
}

// ---------------------------------------------------------------------------
// Acceptance #2 + #6: connector-marked messages are excluded (props.appsUsed/apps_used)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #6690 migration + bootstrap_roles.sql"]
async fn acc2_connector_marked_messages_never_enqueue_while_clean_public_messages_do() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;

    let ws = seed_workspace(&su, "acc2").await;
    let (sub_id, subscriber) = install_subscription(
        &su,
        &ws,
        &["mention", "approval_request", "work.status_changed"],
    )
    .await;
    let public_ch = seed_channel(
        &su,
        &ws,
        "public",
        Some("public-connector-test"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;

    let apps_used_val = json!([{"pluginId": "google-drive", "tool": "read_file", "calls": 1}]);

    // Existing server-owned `props.appsUsed` and `props.apps_used` (ADR-0113 E8)
    insert_mention_direct(
        &su,
        &ws,
        public_ch,
        "appsUsed direct",
        json!({"appsUsed": apps_used_val}),
    )
    .await;
    insert_mention_via_props_update(
        &su,
        &ws,
        public_ch,
        "appsUsed update",
        json!({"appsUsed": apps_used_val}),
    )
    .await;
    insert_mention_direct(
        &su,
        &ws,
        public_ch,
        "apps_used direct",
        json!({"apps_used": apps_used_val}),
    )
    .await;
    insert_approval_request(
        &su,
        &ws,
        public_ch,
        "appsUsed approval",
        json!({"approval_id": Uuid::new_v4().to_string(), "appsUsed": apps_used_val}),
    )
    .await;
    insert_approval_request(
        &su,
        &ws,
        public_ch,
        "apps_used approval",
        json!({"approval_id": Uuid::new_v4().to_string(), "apps_used": apps_used_val}),
    )
    .await;
    seed_and_end_work_session(&su, &ws, public_ch, json!({"appsUsed": apps_used_val})).await;

    assert_eq!(
        outbox_rows(&su, sub_id).await.len(),
        0,
        "connector-marked messages must enqueue 0 webhook_delivery rows"
    );

    // Positive controls: clean public messages (including empty `appsUsed: []` and `requestedApps`)
    let msg_empty_arr = insert_mention_direct(
        &su,
        &ws,
        public_ch,
        "empty appsUsed ok",
        json!({"appsUsed": []}),
    )
    .await;
    let msg_requested = insert_mention_direct(
        &su,
        &ws,
        public_ch,
        "requestedApps chip ok",
        json!({"requestedApps": ["gmail"]}),
    )
    .await;

    assert_eq!(outbox_rows(&su, sub_id).await.len(), 2);
    let stats = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(stats.delivered, 2);
    assert_eq!(subscriber.received.load(Ordering::SeqCst), 2);
    assert_eq!(subscriber.forged.load(Ordering::SeqCst), 0);
    let log = subscriber.log.lock().unwrap().clone();
    let ids: Vec<String> = log
        .iter()
        .map(|(_, _, body)| body["data"]["message_id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        ids,
        vec![msg_empty_arr.to_string(), msg_requested.to_string()]
    );
}

// ---------------------------------------------------------------------------
// Acceptance #3: public channel positive controls for all three event kinds
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #6690 migration + bootstrap_roles.sql"]
async fn acc3_public_channel_mentions_approvals_and_work_status_deliver_with_valid_signatures() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;

    let ws = seed_workspace(&su, "acc3").await;
    let (sub_id, subscriber) = install_subscription(
        &su,
        &ws,
        &["mention", "approval_request", "work.status_changed"],
    )
    .await;
    let public_ch = seed_channel(
        &su,
        &ws,
        "public",
        Some("releases"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;

    let mention_id =
        insert_mention_via_props_update(&su, &ws, public_ch, "@peer release ready", json!({}))
            .await;
    let approval_id = insert_approval_request(
        &su,
        &ws,
        public_ch,
        "approve deploy",
        json!({"approval_id": Uuid::new_v4(), "source":"github", "github_installation_id":42}),
    )
    .await;
    let session_id = seed_and_end_work_session(&su, &ws, public_ch, json!({})).await;

    let queued = outbox_rows(&su, sub_id).await;
    assert_eq!(queued.len(), 3, "all three public events must enqueue");
    assert!(queued.iter().all(|(_, status, _)| status == "pending"));

    let stats = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(stats.delivered, 3);
    assert_eq!(stats.skipped, 0);
    assert_eq!(stats.failed, 0);
    assert_eq!(subscriber.received.load(Ordering::SeqCst), 3);
    assert_eq!(subscriber.forged.load(Ordering::SeqCst), 0);

    let log = subscriber.log.lock().unwrap().clone();
    for (_, kind, event) in &log {
        let data = &event["data"];
        assert_eq!(
            *event,
            json!({
                "schema": "oort.event.v1", "id": event["id"], "type": kind, "workspace_id": ws.workspace,
                "occurred_at": event["occurred_at"], "channel": {"id":public_ch,"kind":"public"},
                "actor": {"member_id":ws.owner,"kind":"human"}, "origin": null, "seq":data["seq"], "data":data
            })
        );
        assert!(event["occurred_at"].is_string());
    }
    assert_eq!(log[0].2["data"]["body"], "@peer release ready");
    assert_eq!(log[1].2["data"]["body"], "approve deploy");
    assert_eq!(log[0].1, "mention.created");
    assert_eq!(log[0].2["data"]["message_id"], json!(mention_id));
    assert_eq!(log[1].1, "approval.requested");
    assert_eq!(log[1].2["data"]["message_id"], json!(approval_id));
    assert_eq!(log[2].1, "work.session.status_changed");
    assert_eq!(log[2].2["data"]["work_session_id"], json!(session_id));

    let audits = delivery_audits(&su, ws.workspace).await;
    assert_eq!(audits.len(), 3);
    for detail in &audits {
        let rendered = detail.to_string();
        assert!(!rendered.contains("release ready"));
        assert!(!rendered.contains("approve deploy"));
    }

    let (_, second) = install_subscription(&su, &ws, &["work.status_changed"]).await;
    let session = seed_and_end_work_session(&su, &ws, public_ch, json!({})).await;
    sqlx::query("UPDATE work_session SET status='running', ended_at=NULL WHERE id=$1")
        .bind(session)
        .execute(&su)
        .await
        .unwrap();
    let stats = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(stats.delivered, 4);
    let first = subscriber.log.lock().unwrap();
    let other = second.log.lock().unwrap();
    assert_eq!(first.len(), 5);
    assert_eq!(other.len(), 2);
    assert_eq!(first[3].2, other[0].2);
    assert_eq!(first[4].2, other[1].2);
    let mut ids = std::collections::HashSet::new();
    for (_, _, e) in first.iter() {
        assert!(ids.insert(Uuid::parse_str(e["id"].as_str().unwrap()).unwrap()));
    }
}

// ---------------------------------------------------------------------------
// Acceptance #4 + #5: conversion (public → private / archived /
// connector-marked / deleted) stops new rows AND blocks already-pending rows
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #6690 migration + bootstrap_roles.sql"]
async fn acc4_acc5_public_to_private_and_pending_queue_double_check_blocks_egress() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;

    let ws = seed_workspace(&su, "acc4").await;
    let (sub_id, subscriber) = install_subscription(
        &su,
        &ws,
        &["mention", "approval_request", "work.status_changed"],
    )
    .await;

    // 1. Public channel → enqueue 3 pending deliveries → convert to private
    let ch_to_private = seed_channel(
        &su,
        &ws,
        "public",
        Some("turning-private"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    insert_mention_direct(&su, &ws, ch_to_private, "pending before private", json!({})).await;
    insert_approval_request(
        &su,
        &ws,
        ch_to_private,
        "pending approval before private",
        json!({"approval_id": Uuid::new_v4().to_string()}),
    )
    .await;
    seed_and_end_work_session(&su, &ws, ch_to_private, json!({})).await;
    assert_eq!(outbox_rows(&su, sub_id).await.len(), 3);

    sqlx::query(
        "UPDATE channel SET kind = 'private', browse_listed = false, is_default = false \
          WHERE id = $1",
    )
    .bind(ch_to_private)
    .execute(&su)
    .await
    .expect("convert public channel to private");

    // Events after conversion must not even enqueue.
    insert_mention_direct(
        &su,
        &ws,
        ch_to_private,
        "after private conversion",
        json!({}),
    )
    .await;
    insert_approval_request(
        &su,
        &ws,
        ch_to_private,
        "approval after private conversion",
        json!({"approval_id": Uuid::new_v4().to_string()}),
    )
    .await;
    seed_and_end_work_session(&su, &ws, ch_to_private, json!({})).await;
    assert_eq!(
        outbox_rows(&su, sub_id).await.len(),
        3,
        "events after public -> private conversion must enqueue 0 new rows"
    );

    // 2. Public channel → enqueue pending → archive channel
    let ch_to_arch = seed_channel(
        &su,
        &ws,
        "public",
        Some("turning-archived"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    insert_mention_direct(&su, &ws, ch_to_arch, "before archive", json!({})).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(ch_to_arch)
        .execute(&su)
        .await
        .expect("archive channel");

    // 3. Public channel → enqueue 2 pending messages → patch appsUsed / soft-delete
    let ch_live = seed_channel(
        &su,
        &ws,
        "public",
        Some("still-public"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    let m_apps = insert_mention_direct(&su, &ws, ch_live, "appsUsed later", json!({})).await;
    let m_del = insert_mention_direct(&su, &ws, ch_live, "deleted later", json!({})).await;
    sqlx::query(
        "UPDATE message SET props = props || '{\"appsUsed\":[{\"pluginId\":\"gmail\",\"tool\":\"get\",\"calls\":1}]}'::jsonb \
          WHERE id = $1",
    )
    .bind(m_apps)
    .execute(&su)
    .await
    .expect("patch appsUsed onto message");
    sqlx::query("UPDATE message SET deleted_at = now() WHERE id = $1")
        .bind(m_del)
        .execute(&su)
        .await
        .expect("soft-delete message");

    // All 6 queued rows are now ineligible; draining must skip every single one.
    assert_eq!(outbox_rows(&su, sub_id).await.len(), 6);
    let stats = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(stats.claimed, 6, "{stats:?}");
    assert_eq!(stats.skipped, 6, "{stats:?}");
    assert_eq!(stats.delivered, 0, "{stats:?}");
    assert_eq!(stats.failed, 0, "{stats:?}");
    assert_eq!(subscriber.received.load(Ordering::SeqCst), 0);
    assert_eq!(delivery_audits(&su, ws.workspace).await.len(), 0);

    for (_, status, reason) in outbox_rows(&su, sub_id).await {
        assert_eq!(status, "done");
        assert_eq!(
            reason.as_deref(),
            Some("event not eligible for workspace subscription")
        );
    }

    let failure_count: i32 =
        sqlx::query_scalar("SELECT delivery_failure_count FROM event_subscription WHERE id = $1")
            .bind(sub_id)
            .fetch_one(&su)
            .await
            .expect("read delivery_failure_count");
    assert_eq!(
        failure_count, 0,
        "skipping ineligible deliveries must not penalize the subscription's failure ledger"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #5: send-time double-check defeats forged / bypassed outbox rows
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #6690 migration + bootstrap_roles.sql"]
async fn acc5_double_check_blocks_forged_cross_channel_and_cross_workspace_outbox_rows() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;

    let ws_a = seed_workspace(&su, "acc5-a").await;
    let ws_b = seed_workspace(&su, "acc5-b").await;
    let (sub_a, subscriber_a) = install_subscription(
        &su,
        &ws_a,
        &["mention", "approval_request", "work.status_changed"],
    )
    .await;
    let (sub_b, subscriber_b) = install_subscription(
        &su,
        &ws_b,
        &["mention", "approval_request", "work.status_changed"],
    )
    .await;

    let pub_a = seed_channel(
        &su,
        &ws_a,
        "public",
        Some("pub-a"),
        None,
        false,
        &[ws_a.owner, ws_a.peer_a],
    )
    .await;
    let priv_a = seed_channel(
        &su,
        &ws_a,
        "private",
        Some("priv-a"),
        None,
        false,
        &[ws_a.owner, ws_a.peer_a],
    )
    .await;
    let pub_b = seed_channel(
        &su,
        &ws_b,
        "public",
        Some("pub-b"),
        None,
        false,
        &[ws_b.owner, ws_b.peer_a],
    )
    .await;

    let priv_msg = insert_mention_direct(&su, &ws_a, priv_a, "private secret", json!({})).await;
    let priv_sess = seed_and_end_work_session(&su, &ws_a, priv_a, json!({})).await;
    let pub_b_msg = insert_mention_direct(&su, &ws_b, pub_b, "ws-b msg", json!({})).await;
    // Clear ws_b's legitimate delivery so only the forged rows below are tested.
    clear_other_pending_webhooks(&su).await;

    let forged_payloads = [
        // 1. Spoofed channel_id: claims public channel, points at private message
        (
            ws_a.workspace,
            sub_a,
            json!({
                "schema": "momo.webhook_delivery.v1",
                "subscription_id": sub_a,
                "event": {
                    "schema": "momo.event.v0",
                    "id": priv_msg,
                    "kind": "mention",
                    "workspace_id": ws_a.workspace,
                    "occurred_at": "2026-12-10T00:00:00Z",
                    "data": { "message_id": priv_msg, "channel_id": pub_a, "body": "private secret" }
                }
            }),
        ),
        // 2. Spoofed channel_id on work.status_changed: claims public channel, points at private session
        (
            ws_a.workspace,
            sub_a,
            json!({
                "schema": "momo.webhook_delivery.v1",
                "subscription_id": sub_a,
                "event": {
                    "schema": "momo.event.v0",
                    "id": priv_sess,
                    "kind": "work.status_changed",
                    "workspace_id": ws_a.workspace,
                    "occurred_at": "2026-12-10T00:00:00Z",
                    "data": { "work_session_id": priv_sess, "channel_id": pub_a, "status": "ended" }
                }
            }),
        ),
        // 3. Cross-workspace event.workspace_id mismatch
        (
            ws_a.workspace,
            sub_a,
            json!({
                "schema": "momo.webhook_delivery.v1",
                "subscription_id": sub_a,
                "event": {
                    "schema": "momo.event.v0",
                    "id": pub_b_msg,
                    "kind": "mention",
                    "workspace_id": ws_b.workspace,
                    "occurred_at": "2026-12-10T00:00:00Z",
                    "data": { "message_id": pub_b_msg, "channel_id": pub_b, "body": "ws-b msg" }
                }
            }),
        ),
        // 4. Cross-workspace subscription_id mismatch
        (
            ws_a.workspace,
            sub_b,
            json!({
                "schema": "momo.webhook_delivery.v1",
                "subscription_id": sub_b,
                "event": {
                    "schema": "momo.event.v0",
                    "id": pub_b_msg,
                    "kind": "mention",
                    "workspace_id": ws_a.workspace,
                    "occurred_at": "2026-12-10T00:00:00Z",
                    "data": { "message_id": pub_b_msg, "channel_id": pub_a, "body": "cross sub" }
                }
            }),
        ),
        // 5. Missing channel_id in payload
        (
            ws_a.workspace,
            sub_a,
            json!({
                "schema": "momo.webhook_delivery.v1",
                "subscription_id": sub_a,
                "event": {
                    "schema": "momo.event.v0",
                    "id": priv_msg,
                    "kind": "mention",
                    "workspace_id": ws_a.workspace,
                    "occurred_at": "2026-12-10T00:00:00Z",
                    "data": { "message_id": priv_msg, "body": "no channel" }
                }
            }),
        ),
        // 6. Connector-marked approval_request payload even if DB row looked clean
        (
            ws_a.workspace,
            sub_a,
            json!({
                "schema": "momo.webhook_delivery.v1",
                "subscription_id": sub_a,
                "event": {
                    "schema": "momo.event.v0",
                    "id": priv_msg,
                    "kind": "approval_request",
                    "workspace_id": ws_a.workspace,
                    "occurred_at": "2026-12-10T00:00:00Z",
                    "data": {
                        "message_id": priv_msg,
                        "channel_id": pub_a,
                        "props": {
                            "appsUsed": [{"pluginId": "gmail", "tool": "read", "calls": 1}]
                        }
                    }
                }
            }),
        ),
    ];

    for (workspace_id, sub_id, payload) in forged_payloads {
        sqlx::query(
            "INSERT INTO outbox (workspace_id, kind, method, payload, partition_key) \
             VALUES ($1, 'webhook_delivery', 'post', $2, $3)",
        )
        .bind(workspace_id)
        .bind(payload)
        .bind(sub_id)
        .execute(&su)
        .await
        .expect("insert forged outbox row");
    }

    let stats = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(stats.claimed, 6, "{stats:?}");
    assert_eq!(stats.delivered, 0, "{stats:?}");
    assert_eq!(stats.skipped + stats.failed, 6, "{stats:?}");
    assert_eq!(subscriber_a.received.load(Ordering::SeqCst), 0);
    assert_eq!(subscriber_b.received.load(Ordering::SeqCst), 0);
    assert_eq!(delivery_audits(&su, ws_a.workspace).await.len(), 0);
    assert_eq!(delivery_audits(&su, ws_b.workspace).await.len(), 0);
}

// ---------------------------------------------------------------------------
// Production runtime roles: momo_app (RLS) + momo_notifier + momo_relay
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #6690 migration + bootstrap_roles.sql"]
async fn acc5_runtime_roles_momo_app_momo_notifier_and_momo_relay_enforce_same_gate() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;

    let ws = seed_workspace(&su, "roles").await;
    let (sub_id, subscriber) = install_subscription(
        &su,
        &ws,
        &["mention", "approval_request", "work.status_changed"],
    )
    .await;

    let public_ch = seed_channel(
        &su,
        &ws,
        "public",
        Some("role-public"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    let private_ch = seed_channel(
        &su,
        &ws,
        "private",
        Some("role-private"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;

    // 1. momo_app (NOBYPASSRLS + SET LOCAL app.workspace_id): write through tenant tx
    let app_pool = momo_app_pool().await;
    let read = "SELECT envelope_version FROM event_subscription WHERE id=$1";
    for (tenant, expected) in [(ws.workspace, Some("v1")), (Uuid::new_v4(), None)] {
        let version: Option<String> = with_tenant_tx(&app_pool, tenant, move |conn| {
            Box::pin(async move {
                Ok(sqlx::query_scalar(read)
                    .bind(sub_id)
                    .fetch_optional(conn)
                    .await?)
            })
        })
        .await
        .unwrap();
        assert_eq!(version.as_deref(), expected);
    }
    for sql in [
        "UPDATE event_subscription SET envelope_version='v0' WHERE id=$1",
        "INSERT INTO event_subscription (workspace_id,url,secret_ref,event_kinds,created_by,updated_by,envelope_version)
         SELECT workspace_id,url,secret_ref,event_kinds,created_by,updated_by,'v2' FROM event_subscription WHERE id=$1",
    ] {
        let err = sqlx::query(sql).bind(sub_id).execute(&su).await.unwrap_err();
        let code = err.as_database_error().unwrap().code();
        assert_eq!(code.as_deref(), Some("23514"));
    }
    let owner = ws.owner;
    let peer = ws.peer_a;
    let workspace_id = ws.workspace;
    with_tenant_tx(&app_pool, workspace_id, move |conn| {
        Box::pin(async move {
            let clean_props = json!({
                "mention_member_ids": [peer.to_string()],
            });
            let connector_props = json!({
                "mention_member_ids": [peer.to_string()],
                "appsUsed": [{"pluginId": "gmail", "tool": "read", "calls": 1}],
            });
            for (ch, props, body) in [
                (private_ch, clean_props.clone(), "app-private"),
                (public_ch, connector_props, "app-apps-used"),
                (public_ch, clean_props, "app-public-ok"),
            ] {
                let seq: i64 = sqlx::query_scalar(
                    "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
                )
                .bind(ch)
                .fetch_one(&mut *conn)
                .await?;
                sqlx::query(
                    "INSERT INTO message \
                       (workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
                     VALUES ($1, $2, $3, $4, $5, 'text', $6, $7)",
                )
                .bind(workspace_id)
                .bind(ch)
                .bind(seq)
                .bind(chrono::Utc::now().timestamp_millis())
                .bind(owner)
                .bind(body)
                .bind(props)
                .execute(&mut *conn)
                .await?;
            }
            Ok::<(), momo_db::DbError>(())
        })
    })
    .await
    .expect("momo_app tenant writes succeed");

    // 2. momo_notifier (table-scoped BYPASSRLS): transition work_session in private & public
    let pub_root_seq = next_seq(&su, public_ch).await;
    let pub_root: Uuid = sqlx::query_scalar(
        "INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, author_member_id, type, props) \
         VALUES ($1, $2, $3, $4, $5, 'system', '{\"kind\":\"work.session\"}'::jsonb) RETURNING id",
    )
    .bind(ws.workspace)
    .bind(public_ch)
    .bind(pub_root_seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(ws.owner)
    .fetch_one(&su)
    .await
    .expect("pub root");
    let pub_sess: Uuid = sqlx::query_scalar(
        "INSERT INTO work_session (workspace_id, channel_id, member_id, host_id, root_message_id, tool, label) \
         VALUES ($1, $2, $3, $4, $5, 'claude', 'pub') RETURNING id",
    )
    .bind(ws.workspace)
    .bind(public_ch)
    .bind(ws.owner)
    .bind(ws.host_id)
    .bind(pub_root)
    .fetch_one(&su)
    .await
    .expect("pub work_session");

    let priv_root_seq = next_seq(&su, private_ch).await;
    let priv_root: Uuid = sqlx::query_scalar(
        "INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, author_member_id, type, props) \
         VALUES ($1, $2, $3, $4, $5, 'system', '{\"kind\":\"work.session\"}'::jsonb) RETURNING id",
    )
    .bind(ws.workspace)
    .bind(private_ch)
    .bind(priv_root_seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(ws.owner)
    .fetch_one(&su)
    .await
    .expect("priv root");
    let priv_sess: Uuid = sqlx::query_scalar(
        "INSERT INTO work_session (workspace_id, channel_id, member_id, host_id, root_message_id, tool, label) \
         VALUES ($1, $2, $3, $4, $5, 'claude', 'priv') RETURNING id",
    )
    .bind(ws.workspace)
    .bind(private_ch)
    .bind(ws.owner)
    .bind(ws.host_id)
    .bind(priv_root)
    .fetch_one(&su)
    .await
    .expect("priv work_session");

    let notifier_pool = momo_notifier_pool().await;
    for sess in [priv_sess, pub_sess] {
        sqlx::query("UPDATE work_session SET status = 'ended', ended_at = now() WHERE id = $1")
            .bind(sess)
            .execute(&notifier_pool)
            .await
            .expect("momo_notifier work_session status transition");
    }

    // Only the 2 clean public-channel events (1 mention + 1 work.status_changed) were enqueued.
    assert_eq!(outbox_rows(&su, sub_id).await.len(), 2);

    // 3. momo_relay drains and delivers both eligible events.
    let stats = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(stats.delivered, 2, "{stats:?}");
    assert_eq!(subscriber.received.load(Ordering::SeqCst), 2);
    assert_eq!(subscriber.forged.load(Ordering::SeqCst), 0);
}

async fn send_with_switch(
    su: &PgPool,
    ws: &WorkspaceSeed,
    rows: &[(Uuid, &str, Value)],
) -> Vec<Uuid> {
    let mut tx = su.begin().await.unwrap();
    sqlx::query("SET LOCAL app.event_subscription_channel_scope_enabled = 'true'")
        .execute(&mut *tx)
        .await
        .unwrap();
    let mut ids = Vec::new();
    for (ch, body, props) in rows {
        let seq: i64 = sqlx::query_scalar("UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq").bind(ch).fetch_one(&mut *tx).await.unwrap();
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO message (id,workspace_id,channel_id,seq,hlc_ts,author_member_id,type,body,props) VALUES ($1,$2,$3,$4,$5,$6,'text',$7,$8)")
            .bind(id).bind(ws.workspace).bind(ch).bind(seq).bind(chrono::Utc::now().timestamp_millis()).bind(ws.owner).bind(body).bind(props).execute(&mut *tx).await.unwrap();
        ids.push(id);
    }
    tx.commit().await.unwrap();
    ids
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #7719 migration + bootstrap_roles.sql"]
async fn acc_channel_scope_filtering_switch_conversion_and_rls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;
    let ws = seed_workspace(&su, "chscope").await;
    let (ws_sub, ws_rx) = install_subscription(&su, &ws, &["mention"]).await;
    let (ch_sub, ch_rx) = install_subscription(&su, &ws, &["mention"]).await;
    let pub_a = seed_channel(&su, &ws, "public", Some("cs-a"), None, false, &[ws.owner]).await;
    let pub_b = seed_channel(&su, &ws, "public", Some("cs-b"), None, false, &[ws.owner]).await;
    let pub_c = seed_channel(&su, &ws, "public", Some("cs-c"), None, false, &[ws.owner]).await;
    let mut selected = vec![pub_a, pub_b];
    selected.sort();
    sqlx::query("UPDATE event_subscription SET scope='channels', channel_ids=$2 WHERE id=$1")
        .bind(ch_sub)
        .bind(&selected)
        .execute(&su)
        .await
        .unwrap();

    // Switch OFF: channel sub enqueues 0 while workspace sub keeps working.
    insert_mention_direct(&su, &ws, pub_a, "switch-off", json!({})).await;
    assert_eq!(
        (
            outbox_rows(&su, ch_sub).await.len(),
            outbox_rows(&su, ws_sub).await.len()
        ),
        (0, 1)
    );
    let _ = sender_for(momo_relay_pool().await).drain_to_empty().await;
    assert_eq!(ws_rx.received.load(Ordering::SeqCst), 1);

    // Switch ON: 2 selected channels deliver 1 each, unselected pub_c 0, connector-marked 0.
    let clean = json!({"mention_member_ids": [ws.peer_a.to_string()]});
    let marked = json!({"mention_member_ids": [ws.peer_a.to_string()], "appsUsed": [{"pluginId": "gmail", "tool": "read", "calls": 1}]});
    let sent = send_with_switch(
        &su,
        &ws,
        &[
            (pub_a, "sel-a", clean.clone()),
            (pub_b, "sel-b", clean.clone()),
            (pub_c, "unsel-c", clean.clone()),
            (pub_a, "conn-a", marked),
        ],
    )
    .await;
    assert_eq!(
        (
            outbox_rows(&su, ch_sub).await.len(),
            outbox_rows(&su, ws_sub).await.len()
        ),
        (2, 4)
    );
    let mut cfg = SenderConfig::for_target(database_url(), TEST_MASTER_KEY)
        .with_channel_subscriptions_enabled(true);
    cfg.allow_development_http = true;
    let on_sender = WebhookSender::new(momo_relay_pool().await, LoopbackTransport, cfg);
    let _ = on_sender.drain_to_empty().await;
    assert_eq!(
        (
            ch_rx.received.load(Ordering::SeqCst),
            ws_rx.received.load(Ordering::SeqCst)
        ),
        (2, 4)
    );
    let got_ids: Vec<String> = ch_rx
        .log
        .lock()
        .unwrap()
        .iter()
        .map(|(_, _, e)| e["data"]["message_id"].as_str().unwrap().into())
        .collect();
    assert_eq!(got_ids, vec![sent[0].to_string(), sent[1].to_string()]);

    // Enqueue pending rows, then convert pub_a -> private and pub_b -> archived: 0 new, 0 pending, 0 redelivery, 0 forged unselected.
    let pre = send_with_switch(
        &su,
        &ws,
        &[
            (pub_a, "pre-a", clean.clone()),
            (pub_b, "pre-b", clean.clone()),
        ],
    )
    .await;
    sqlx::query(
        "UPDATE channel SET kind='private', browse_listed=false, is_default=false WHERE id=$1",
    )
    .bind(pub_a)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("UPDATE channel SET archived_at=now() WHERE id=$1")
        .bind(pub_b)
        .execute(&su)
        .await
        .unwrap();
    let before = outbox_rows(&su, ch_sub).await.len();
    let _ = send_with_switch(
        &su,
        &ws,
        &[(pub_a, "post-a", clean.clone()), (pub_b, "post-b", clean)],
    )
    .await;
    assert_eq!(outbox_rows(&su, ch_sub).await.len(), before);
    for (ch, msg, redel) in [(pub_a, pre[0], Some(1i64)), (pub_c, sent[2], None)] {
        sqlx::query("INSERT INTO outbox (workspace_id,kind,method,payload,partition_key) VALUES ($1,'webhook_delivery','post',$2,$3)")
            .bind(ws.workspace).bind(json!({"schema":"momo.webhook_delivery.v1","subscription_id":ch_sub,"redelivery_of":redel,"event":{"schema":"momo.event.v0","id":msg,"kind":"mention","workspace_id":ws.workspace,"occurred_at":"2026-12-20T00:00:00Z","data":{"message_id":msg,"channel_id":ch}}}))
            .bind(ch_sub).execute(&su).await.unwrap();
    }
    let _ = on_sender.drain_to_empty().await;
    assert_eq!(ch_rx.received.load(Ordering::SeqCst), 2);

    // RLS + CHECK on new columns.
    let app = momo_app_pool().await;
    for (tenant, expected) in [
        (ws.workspace, Some(("channels".to_string(), selected))),
        (Uuid::new_v4(), None),
    ] {
        let got: Option<(String, Vec<Uuid>)> = with_tenant_tx(&app, tenant, move |conn| {
            Box::pin(async move {
                Ok(
                    sqlx::query_as("SELECT scope, channel_ids FROM event_subscription WHERE id=$1")
                        .bind(ch_sub)
                        .fetch_optional(conn)
                        .await?,
                )
            })
        })
        .await
        .unwrap();
        assert_eq!(got, expected);
    }
    for sql in [
        "UPDATE event_subscription SET scope='dm' WHERE id=$1",
        "UPDATE event_subscription SET scope='channels', channel_ids='{}'::uuid[] WHERE id=$1",
    ] {
        assert_eq!(
            sqlx::query(sql)
                .bind(ch_sub)
                .execute(&su)
                .await
                .unwrap_err()
                .as_database_error()
                .unwrap()
                .code()
                .as_deref(),
            Some("23514")
        );
    }
}

struct MessageCreatedEnvGuard(Option<String>);
impl MessageCreatedEnvGuard {
    fn set(val: &str) -> Self {
        let prev = std::env::var(momo_outbox::MESSAGE_CREATED_ENABLED_ENV).ok();
        std::env::set_var(momo_outbox::MESSAGE_CREATED_ENABLED_ENV, val);
        Self(prev)
    }
}
impl Drop for MessageCreatedEnvGuard {
    fn drop(&mut self) {
        match self.0.as_deref() {
            Some(v) => std::env::set_var(momo_outbox::MESSAGE_CREATED_ENABLED_ENV, v),
            None => std::env::remove_var(momo_outbox::MESSAGE_CREATED_ENABLED_ENV),
        }
    }
}

fn sender_for_mc(pool: PgPool, enabled: bool) -> WebhookSender<LoopbackTransport> {
    let mut config = SenderConfig::for_target(database_url(), TEST_MASTER_KEY)
        .with_message_created_enabled(enabled);
    config.allow_development_http = true;
    WebhookSender::new(pool, LoopbackTransport, config)
}

#[tokio::test]
#[ignore = "requires isolated Postgres 18 with #7720 migration"]
async fn acc_message_created_tx_body_controls_switch_conversion_and_rls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;
    let app = momo_app_pool().await;
    let ws = seed_workspace(&su, "mc7720").await;
    let members = [ws.owner, ws.peer_a, ws.peer_b];
    let pub_ch = seed_channel(&su, &ws, "public", Some("mc-pub"), None, false, &members).await;
    let priv_ch = seed_channel(&su, &ws, "private", Some("mc-priv"), None, false, &members).await;
    let dm_ch = seed_channel(
        &su,
        &ws,
        "dm",
        None,
        Some("dm:a:b"),
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    let gdm_ch = seed_channel(&su, &ws, "dm", None, Some("group:a:b:c"), false, &members).await;
    let arch_ch = seed_channel(&su, &ws, "public", Some("mc-arch"), None, true, &members).await;
    let conv_priv = seed_channel(&su, &ws, "public", Some("mc-cpriv"), None, false, &members).await;
    let conv_arch = seed_channel(&su, &ws, "public", Some("mc-carch"), None, false, &members).await;

    let _env = MessageCreatedEnvGuard::set("true");
    // 0 subscribers -> 0 outbox rows.
    let sent0 = with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            momo_messaging::send_message_in_tx(
                conn,
                ws.workspace,
                momo_messaging::NewMessage::text(pub_ch, ws.owner, "zero-subs"),
            )
            .await
        })
    })
    .await
    .unwrap();
    let mc_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'webhook_delivery'",
    )
    .bind(ws.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        mc_count, 0,
        "0 subscribers must enqueue 0 rows (sent {})",
        sent0.message.id
    );

    // Two v1 oort subscriptions: default include_body=false, opt-in include_body=true.
    let (sub_off, rx_off) = install_subscription(&su, &ws, &["message.created"]).await;
    let (sub_on, rx_on) = install_subscription(&su, &ws, &["message.created"]).await;
    sqlx::query("UPDATE event_subscription SET include_body = true WHERE id = $1")
        .bind(sub_on)
        .execute(&su)
        .await
        .unwrap();

    // RLS (own ws reads include_body; foreign ws reads 0 rows) + CHECK (v0 & slack rejected).
    for (tenant, expected) in [(ws.workspace, Some(true)), (Uuid::new_v4(), None)] {
        let got: Option<bool> = with_tenant_tx(&app, tenant, move |conn| {
            Box::pin(async move {
                Ok(
                    sqlx::query_scalar("SELECT include_body FROM event_subscription WHERE id = $1")
                        .bind(sub_on)
                        .fetch_optional(conn)
                        .await?,
                )
            })
        })
        .await
        .unwrap();
        assert_eq!(got, expected);
    }
    let bad_v0 = sqlx::query(
        "INSERT INTO event_subscription (workspace_id,url,secret_ref,event_kinds,created_by,updated_by,envelope_version) \
         SELECT workspace_id,url,secret_ref,event_kinds,created_by,updated_by,'v0' FROM event_subscription WHERE id=$1",
    )
    .bind(sub_off)
    .execute(&su)
    .await
    .unwrap_err();
    assert_eq!(
        bad_v0.as_database_error().unwrap().code().as_deref(),
        Some("23514")
    );

    // Switch OFF -> 0 new rows, subscriptions remain.
    std::env::set_var(momo_outbox::MESSAGE_CREATED_ENABLED_ENV, "false");
    with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            momo_messaging::send_message_in_tx(
                conn,
                ws.workspace,
                momo_messaging::NewMessage::text(pub_ch, ws.owner, "switch-off"),
            )
            .await
        })
    })
    .await
    .unwrap();
    assert_eq!(outbox_rows(&su, sub_off).await.len(), 0);
    assert_eq!(outbox_rows(&su, sub_on).await.len(), 0);
    std::env::set_var(momo_outbox::MESSAGE_CREATED_ENABLED_ENV, "true");

    // Atomic rollback -> 0 outbox rows.
    let mut tx = su.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
        .bind(ws.workspace)
        .execute(&mut *tx)
        .await
        .unwrap();
    momo_messaging::send_message_in_tx(
        &mut tx,
        ws.workspace,
        momo_messaging::NewMessage::text(pub_ch, ws.owner, "rolled-back"),
    )
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(outbox_rows(&su, sub_off).await.len(), 0);

    // 5 negative controls: private, 1:1 DM, group DM, archived, connector-marked -> 0 rows.
    for (ch, props) in [
        (priv_ch, json!({})),
        (dm_ch, json!({})),
        (gdm_ch, json!({})),
        (
            pub_ch,
            json!({"appsUsed": [{"pluginId": "gmail", "tool": "read", "calls": 1}]}),
        ),
    ] {
        with_tenant_tx(&app, ws.workspace, move |conn| {
            Box::pin(async move {
                let mut msg = momo_messaging::NewMessage::text(ch, ws.owner, "neg-ctrl");
                msg.props = props;
                momo_messaging::send_message_in_tx(conn, ws.workspace, msg).await
            })
        })
        .await
        .unwrap();
    }
    let arch_msg = insert_mention_direct(&su, &ws, arch_ch, "neg-arch", json!({})).await;
    let mut arch_conn = su.acquire().await.unwrap();
    assert_eq!(
        momo_outbox::enqueue_message_created_in_tx(
            &mut arch_conn,
            ws.workspace,
            arch_msg,
            arch_ch,
            1,
            chrono::Utc::now(),
            true
        )
        .await
        .unwrap(),
        0
    );
    assert_eq!(outbox_rows(&su, sub_off).await.len(), 0);
    assert_eq!(outbox_rows(&su, sub_on).await.len(), 0);

    // Positive public send + edit/delete/reaction produce 0 extra rows.
    const MARKER: &str = "MC_BODY_MARKER_7720";
    // An invite link stays on the server: the delivered body says one was there (#4965).
    const SAID: &str = "MC_BODY_MARKER_7720 https://oort.example/join?code=MCLINK4965";
    let sent = with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            momo_messaging::send_message_in_tx(
                conn,
                ws.workspace,
                momo_messaging::NewMessage::text(pub_ch, ws.owner, SAID),
            )
            .await
        })
    })
    .await
    .unwrap();
    let msg_id = sent.message.id;
    with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            momo_messaging::edit_message_in_tx(
                conn,
                ws.workspace,
                msg_id,
                ws.owner,
                SAID,
                momo_messaging::EditedFrameRefs::IncludeIfEnabled(false),
            )
            .await?
            .unwrap();
            momo_messaging::set_reaction_in_tx(
                conn,
                ws.workspace,
                msg_id,
                ws.owner,
                "👍",
                momo_messaging::ReactionAction::Added,
                &momo_db::stickers::StickerBlocks::default(),
            )
            .await?
            .unwrap();
            Ok::<(), momo_db::DbError>(())
        })
    })
    .await
    .unwrap();
    assert_eq!(outbox_rows(&su, sub_off).await.len(), 1);
    assert_eq!(outbox_rows(&su, sub_on).await.len(), 1);
    let outbox_body_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'webhook_delivery' \
           AND payload::text LIKE $2",
    )
    .bind(ws.workspace)
    .bind(format!("%{MARKER}%"))
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        outbox_body_hits, 0,
        "outbox must not store message.created body"
    );

    let stats = sender_for_mc(momo_relay_pool().await, true)
        .drain_to_empty()
        .await;
    assert_eq!(stats.delivered, 2, "{stats:?}");
    let off_log = rx_off.log.lock().unwrap().clone();
    let on_log = rx_on.log.lock().unwrap().clone();
    assert_eq!(off_log.len(), 1);
    assert_eq!(on_log.len(), 1);
    assert_eq!(off_log[0].1, "message.created");
    assert_eq!(off_log[0].2["id"], on_log[0].2["id"]);
    assert!(
        !off_log[0].2.to_string().contains(MARKER),
        "include_body=false leaked body"
    );
    assert_eq!(
        off_log[0].2["data"],
        json!({"message_id": msg_id, "channel_id": pub_ch, "seq": sent.message.seq})
    );
    assert_eq!(on_log[0].2["data"]["body"], format!("{MARKER} [초대 링크]"));

    // Delete after delivery -> 0 new rows; delivery audit & log contain 0 body markers.
    with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            momo_messaging::delete_message_in_tx(conn, ws.workspace, msg_id, ws.owner)
                .await?
                .unwrap();
            Ok::<(), momo_db::DbError>(())
        })
    })
    .await
    .unwrap();
    assert_eq!(outbox_rows(&su, sub_off).await.len(), 1);
    for audit in delivery_audits(&su, ws.workspace).await {
        assert!(!audit.to_string().contains(MARKER));
    }
    let deliv_body_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_subscription_delivery WHERE workspace_id = $1 \
           AND row_to_json(event_subscription_delivery)::text LIKE $2",
    )
    .bind(ws.workspace)
    .bind(format!("%{MARKER}%"))
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(deliv_body_hits, 0);

    // Post-enqueue conversion to private & archived -> 0 sends at drain time.
    for ch in [conv_priv, conv_arch] {
        with_tenant_tx(&app, ws.workspace, move |conn| {
            Box::pin(async move {
                momo_messaging::send_message_in_tx(
                    conn,
                    ws.workspace,
                    momo_messaging::NewMessage::text(ch, ws.owner, "later-blocked"),
                )
                .await
            })
        })
        .await
        .unwrap();
    }
    sqlx::query("UPDATE channel SET kind = 'private' WHERE id = $1")
        .bind(conv_priv)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(conv_arch)
        .execute(&su)
        .await
        .unwrap();
    let stats = sender_for_mc(momo_relay_pool().await, true)
        .drain_to_empty()
        .await;
    assert_eq!(stats.delivered, 0, "{stats:?}");
    assert_eq!(stats.skipped, 4, "{stats:?}");

    // Sender switch OFF skips queued message.created without deleting subscriptions.
    with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            momo_messaging::send_message_in_tx(
                conn,
                ws.workspace,
                momo_messaging::NewMessage::text(pub_ch, ws.owner, "sender-off"),
            )
            .await
        })
    })
    .await
    .unwrap();
    let stats = sender_for_mc(momo_relay_pool().await, false)
        .drain_to_empty()
        .await;
    assert_eq!(stats.delivered, 0, "{stats:?}");
    assert_eq!(stats.skipped, 2, "{stats:?}");
    let subs_left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_subscription WHERE workspace_id = $1 AND enabled",
    )
    .bind(ws.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(subs_left, 2);
}

#[tokio::test]
#[ignore = "requires isolated Postgres 18 with #7720 migration; prints 0/1/20 send latencies"]
async fn bench_message_created_send_latency_pg() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;
    let app = momo_app_pool().await;
    let ws = seed_workspace(&su, "bench7720").await;
    let pub_ch = seed_channel(&su, &ws, "public", Some("bench"), None, false, &[ws.owner]).await;
    let _env = MessageCreatedEnvGuard::set("true");
    let mut results = Vec::new();
    for target_subs in [0usize, 1, 20] {
        let existing: i64 =
            sqlx::query_scalar("SELECT count(*) FROM event_subscription WHERE workspace_id = $1")
                .bind(ws.workspace)
                .fetch_one(&su)
                .await
                .unwrap();
        for _ in (existing as usize)..target_subs {
            install_subscription(&su, &ws, &["message.created"]).await;
        }
        let mut samples = Vec::with_capacity(20);
        for i in 0..20 {
            let started = std::time::Instant::now();
            with_tenant_tx(&app, ws.workspace, move |conn| {
                Box::pin(async move {
                    momo_messaging::send_message_in_tx(
                        conn,
                        ws.workspace,
                        momo_messaging::NewMessage::text(
                            pub_ch,
                            ws.owner,
                            format!("bench-{target_subs}-{i}"),
                        ),
                    )
                    .await
                })
            })
            .await
            .unwrap();
            samples.push(started.elapsed().as_secs_f64() * 1000.0);
        }
        samples.sort_by(|a, b| a.total_cmp(b));
        let p50 = samples[samples.len() / 2];
        let p95 = samples[(samples.len() * 19) / 20];
        results.push((target_subs, p50, p95));
    }
    let settled = sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now(), last_error = 'bench cleanup' \
          WHERE workspace_id = $1 AND kind = 'webhook_delivery' AND status = 'pending'",
    )
    .bind(ws.workspace)
    .execute(&su)
    .await
    .expect("settle benchmark pending webhook rows")
    .rows_affected();
    assert_eq!(
        settled, 420,
        "bench must enqueue and settle 20*(0+1+20)=420 webhook_delivery rows"
    );
    println!(
        "message_created_send_latency_ms: subs=0 p50={:.2} p95={:.2} | subs=1 p50={:.2} p95={:.2} | subs=20 p50={:.2} p95={:.2}",
        results[0].1, results[0].2, results[1].1, results[1].2, results[2].1, results[2].2
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #7732 migration + bootstrap_roles.sql"]
async fn acc_private_channel_single_delivery_isolation_and_notice_silent() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;
    let ws = seed_workspace(&su, "priv7732").await;
    let members = [ws.owner, ws.peer_a];
    let priv_a = seed_channel(&su, &ws, "private", Some("priv-a"), None, false, &members).await;
    let priv_b = seed_channel(&su, &ws, "private", Some("priv-b"), None, false, &members).await;
    let pub_c = seed_channel(&su, &ws, "public", Some("pub-c"), None, false, &members).await;

    let (ws_sub, ws_rx) = install_subscription(&su, &ws, &["mention", "message.created"]).await;
    let (priv_a_sub, priv_a_rx) =
        install_subscription(&su, &ws, &["mention", "message.created"]).await;
    let (priv_b_sub, priv_b_rx) =
        install_subscription(&su, &ws, &["mention", "message.created"]).await;
    let (pub_c_sub, pub_c_rx) =
        install_subscription(&su, &ws, &["mention", "message.created"]).await;
    for (sub, ch, approved) in [
        (priv_a_sub, priv_a, Some(priv_a)),
        (priv_b_sub, priv_b, Some(priv_b)),
        (pub_c_sub, pub_c, None),
    ] {
        sqlx::query(
            "UPDATE event_subscription \
                SET scope='channels', channel_ids=$2, approved_private_channel_id=$3 \
              WHERE id=$1",
        )
        .bind(sub)
        .bind(vec![ch])
        .bind(approved)
        .execute(&su)
        .await
        .unwrap();
    }

    let _env = MessageCreatedEnvGuard::set("true");
    std::env::set_var("MOMO_EVENT_SUBSCRIPTION_CHANNEL_SCOPE_ENABLED", "true");
    let sent_id = {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(ws.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(priv_a, ws.owner, "@peer private ping");
        msg.props = json!({"mention_member_ids": [ws.peer_a.to_string()]});
        let sent = momo_messaging::send_message_in_tx(&mut tx, ws.workspace, msg)
            .await
            .unwrap();
        // Server notice in priv_a (even with mention_member_ids) must emit 0 events to every sub.
        let notice = momo_messaging::send_message_in_tx(
            &mut tx,
            ws.workspace,
            momo_messaging::NewMessage {
                channel_id: priv_a,
                author_member_id: ws.owner,
                message_type: momo_messaging::MessageType::System,
                body: None,
                props: json!({
                    "kind": momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND,
                    "action": "attached",
                    "actor_member_id": ws.owner.to_string(),
                    "destination_host": "example.com",
                    "mention_member_ids": [ws.peer_a.to_string()],
                }),
                root_id: None,
                reply_to_id: None,
                client_msg_id: None,
                run_id: None,
                hlc_ts: None,
                hlc_count: None,
            },
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        (sent.message.id, notice.message.id)
    };
    std::env::remove_var("MOMO_EVENT_SUBSCRIPTION_CHANNEL_SCOPE_ENABLED");

    // Only priv_a_sub received rows (1 mention + 1 message.created); ws_sub / priv_b_sub / pub_c_sub = 0.
    assert_eq!(outbox_rows(&su, priv_a_sub).await.len(), 2);
    assert_eq!(outbox_rows(&su, ws_sub).await.len(), 0);
    assert_eq!(outbox_rows(&su, priv_b_sub).await.len(), 0);
    assert_eq!(outbox_rows(&su, pub_c_sub).await.len(), 0);

    // Forged outbox rows for the server notice and for ws_sub on priv_a are skipped at send time.
    for (target_sub, msg_id) in [(priv_a_sub, sent_id.1), (ws_sub, sent_id.0)] {
        sqlx::query("INSERT INTO outbox (workspace_id,kind,method,payload,partition_key) VALUES ($1,'webhook_delivery','post',$2,$3)")
            .bind(ws.workspace)
            .bind(json!({"schema":"momo.webhook_delivery.v1","subscription_id":target_sub,"event":{"schema":"momo.event.v0","id":msg_id,"kind":"mention","workspace_id":ws.workspace,"occurred_at":"2026-12-20T00:00:00Z","data":{"message_id":msg_id,"channel_id":priv_a}}}))
            .bind(target_sub)
            .execute(&su)
            .await
            .unwrap();
    }

    let mut cfg = SenderConfig::for_target(database_url(), TEST_MASTER_KEY)
        .with_channel_subscriptions_enabled(true)
        .with_message_created_enabled(true);
    cfg.allow_development_http = true;
    let _ = WebhookSender::new(momo_relay_pool().await, LoopbackTransport, cfg)
        .drain_to_empty()
        .await;

    assert_eq!(priv_a_rx.received.load(Ordering::SeqCst), 2);
    assert_eq!(ws_rx.received.load(Ordering::SeqCst), 0);
    assert_eq!(priv_b_rx.received.load(Ordering::SeqCst), 0);
    assert_eq!(pub_c_rx.received.load(Ordering::SeqCst), 0);
    {
        let log = priv_a_rx.log.lock().unwrap();
        assert!(
            log.iter()
                .all(|(_, _, env)| env["channel"]["kind"] == "private"),
            "{log:?}"
        );
    }

    // High 1 (#7732): a single-channel subscription created while a channel was public
    // must deliver 0 new, 0 pending, and 0 redelivery rows after DB conversion to private,
    // while a formally approved private subscription on the same channel delivers 1.
    let pub_conv = seed_channel(&su, &ws, "public", Some("pub-conv"), None, false, &members).await;
    let (legacy_pub_sub, legacy_pub_rx) = install_subscription(&su, &ws, &["mention"]).await;
    sqlx::query(
        "UPDATE event_subscription \
            SET scope='channels', channel_ids=$2, approved_private_channel_id=NULL \
          WHERE id=$1",
    )
    .bind(legacy_pub_sub)
    .bind(vec![pub_conv])
    .execute(&su)
    .await
    .unwrap();

    // Enqueue a pending mention BEFORE conversion.
    let pre_conv_msg = {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(ws.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(pub_conv, ws.owner, "@peer pre-conv");
        msg.props = json!({"mention_member_ids": [ws.peer_a.to_string()]});
        let sent = momo_messaging::send_message_in_tx(&mut tx, ws.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        sent.message.id
    };
    let legacy_pending_before = outbox_rows(&su, legacy_pub_sub).await.len();
    assert_eq!(legacy_pending_before, 1);

    // Convert single public channel -> private in DB.
    sqlx::query(
        "UPDATE channel SET kind='private', browse_listed=false, is_default=false WHERE id=$1",
    )
    .bind(pub_conv)
    .execute(&su)
    .await
    .unwrap();

    // Install a formally approved private-channel subscription on the now-private channel.
    let (formal_priv_sub, formal_priv_rx) = install_subscription(&su, &ws, &["mention"]).await;
    sqlx::query(
        "UPDATE event_subscription \
            SET scope='channels', channel_ids=$2, approved_private_channel_id=$3 \
          WHERE id=$1",
    )
    .bind(formal_priv_sub)
    .bind(vec![pub_conv])
    .bind(pub_conv)
    .execute(&su)
    .await
    .unwrap();

    // Post a new mention after conversion: legacy_pub_sub enqueues 0 new rows, formal_priv_sub enqueues 1.
    let _post_conv_msg = {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(ws.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(pub_conv, ws.owner, "@peer post-conv");
        msg.props = json!({"mention_member_ids": [ws.peer_a.to_string()]});
        let sent = momo_messaging::send_message_in_tx(&mut tx, ws.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        sent.message.id
    };
    assert_eq!(
        outbox_rows(&su, legacy_pub_sub).await.len(),
        legacy_pending_before,
        "legacy public-created single-channel sub must enqueue 0 new rows after private conversion"
    );
    assert_eq!(outbox_rows(&su, formal_priv_sub).await.len(), 1);

    // Queue a manual redelivery for the pre-conversion message on legacy_pub_sub as well.
    sqlx::query("INSERT INTO outbox (workspace_id,kind,method,payload,partition_key) VALUES ($1,'webhook_delivery','post',$2,$3)")
        .bind(ws.workspace)
        .bind(json!({"schema":"momo.webhook_delivery.v1","subscription_id":legacy_pub_sub,"redelivery_of":1i64,"event":{"schema":"momo.event.v0","id":pre_conv_msg,"kind":"mention","workspace_id":ws.workspace,"occurred_at":"2026-12-20T00:00:00Z","data":{"message_id":pre_conv_msg,"channel_id":pub_conv}}}))
        .bind(legacy_pub_sub)
        .execute(&su)
        .await
        .unwrap();

    let mut cfg_conv = SenderConfig::for_target(database_url(), TEST_MASTER_KEY)
        .with_channel_subscriptions_enabled(true)
        .with_message_created_enabled(true);
    cfg_conv.allow_development_http = true;
    let _ = WebhookSender::new(momo_relay_pool().await, LoopbackTransport, cfg_conv)
        .drain_to_empty()
        .await;
    assert_eq!(
        legacy_pub_rx.received.load(Ordering::SeqCst),
        0,
        "legacy single-channel sub must deliver 0 (new/pending/redelivery) after private conversion"
    );
    assert_eq!(
        formal_priv_rx.received.load(Ordering::SeqCst),
        1,
        "formally approved private sub must deliver 1"
    );

    // Converting private -> public invalidates existing private approval via trigger,
    // so converting back to private blocks delivery until re-approved.
    sqlx::query("UPDATE channel SET kind='public' WHERE id=$1")
        .bind(pub_conv)
        .execute(&su)
        .await
        .unwrap();
    let cleared: Option<Uuid> = sqlx::query_scalar(
        "SELECT approved_private_channel_id FROM event_subscription WHERE id=$1",
    )
    .bind(formal_priv_sub)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        cleared.is_none(),
        "private->public transition must clear approved_private_channel_id"
    );
    sqlx::query("UPDATE channel SET kind='private' WHERE id=$1")
        .bind(pub_conv)
        .execute(&su)
        .await
        .unwrap();
    let _post_reconv_msg = {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(ws.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(pub_conv, ws.owner, "@peer post-reconv");
        msg.props = json!({"mention_member_ids": [ws.peer_a.to_string()]});
        let sent = momo_messaging::send_message_in_tx(&mut tx, ws.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        sent.message.id
    };
    assert_eq!(
        outbox_rows(&su, formal_priv_sub).await.len(),
        1,
        "re-converted channel must not deliver until re-approved while private"
    );

    // CHECK constraint refuses mismatched approved_private_channel_id.
    let bad_approval =
        sqlx::query("UPDATE event_subscription SET approved_private_channel_id=$2 WHERE id=$1")
            .bind(ws_sub)
            .bind(priv_a)
            .execute(&su)
            .await
            .unwrap_err();
    assert_eq!(
        bad_approval.as_database_error().unwrap().code().as_deref(),
        Some("23514")
    );
}

fn sender_for_lifecycle(
    pool: PgPool,
    enabled: bool,
    disable_after: i32,
) -> WebhookSender<LoopbackTransport> {
    let mut config = SenderConfig::for_target(database_url(), TEST_MASTER_KEY)
        .with_lifecycle_events_enabled(enabled);
    config.allow_development_http = true;
    config.disable_rule = momo_webhook::DisableRule::ConsecutiveFailures;
    config.disable_after_failures = disable_after;
    WebhookSender::new(pool, LoopbackTransport, config)
}

async fn start_status_endpoint(status: StatusCode) -> String {
    let app = Router::new().route("/hook", post(move || async move { status }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}/hook")
}

async fn seed_approval_in_channel(
    su: &PgPool,
    ws: &WorkspaceSeed,
    agent_id: Uuid,
    channel_id: Uuid,
    body_marker: &str,
) -> Uuid {
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, channel_id, agent_member_id, status) \
         VALUES ($1, $2, $3, $4, 'awaiting_approval')",
    )
    .bind(run_id)
    .bind(ws.workspace)
    .bind(channel_id)
    .bind(agent_id)
    .execute(su)
    .await
    .unwrap();
    let seq = next_seq(su, channel_id).await;
    let msg_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body) \
         VALUES ($1, $2, $3, $4, $5, $6, 'approval_request', $7)",
    )
    .bind(msg_id)
    .bind(ws.workspace)
    .bind(channel_id)
    .bind(seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(agent_id)
    .bind(body_marker)
    .execute(su)
    .await
    .unwrap();
    let approval_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO approval \
           (id, workspace_id, run_id, channel_id, request_message_id, requested_by, action_type, payload, status) \
         VALUES ($1, $2, $3, $4, $5, $6, 'tool_call', '{\"tool\":\"run\"}'::jsonb, 'pending')",
    )
    .bind(approval_id)
    .bind(ws.workspace)
    .bind(run_id)
    .bind(channel_id)
    .bind(msg_id)
    .bind(agent_id)
    .execute(su)
    .await
    .unwrap();
    approval_id
}

#[tokio::test]
#[ignore = "requires isolated Postgres 18 with #7734 migration"]
async fn acc_approval_resolved_and_subscription_disabled_pg() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clear_other_pending_webhooks(&su).await;
    let app = momo_app_pool().await;
    let ws = seed_workspace(&su, "lc7734").await;
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'bot', 'bot7734')",
    )
    .bind(agent)
    .bind(ws.workspace)
    .execute(&su)
    .await
    .unwrap();
    let members = [ws.owner, ws.peer_a, ws.peer_b, agent];
    let pub_ch = seed_channel(&su, &ws, "public", Some("lc-pub"), None, false, &members).await;
    let priv_ch = seed_channel(&su, &ws, "private", Some("lc-priv"), None, false, &members).await;
    let dm_ch = seed_channel(
        &su,
        &ws,
        "dm",
        None,
        Some("dm:lc:ab"),
        false,
        &[ws.owner, ws.peer_a, agent],
    )
    .await;
    let gdm_ch = seed_channel(&su, &ws, "dm", None, Some("group:lc:abc"), false, &members).await;
    let conv_ch = seed_channel(&su, &ws, "public", Some("lc-conv"), None, false, &members).await;

    let (sub_obs, rx_obs) =
        install_subscription(&su, &ws, &["approval.resolved", "subscription.disabled"]).await;

    // DB CHECK rejects v0 subscription with new kinds; RLS isolates workspace rows.
    let bad_v0 = sqlx::query(
        "INSERT INTO event_subscription (workspace_id,url,secret_ref,event_kinds,created_by,updated_by,envelope_version) \
         SELECT workspace_id,url,secret_ref,event_kinds,created_by,updated_by,'v0' FROM event_subscription WHERE id=$1",
    )
    .bind(sub_obs)
    .execute(&su)
    .await
    .unwrap_err();
    assert_eq!(
        bad_v0.as_database_error().unwrap().code().as_deref(),
        Some("23514")
    );

    // 1) approval.resolved: switch OFF -> 0 rows; negative controls (private/DM/group DM) -> 0 rows.
    const BODY_MARKER: &str = "APR_REQ_BODY_MARK_7734";
    for ch in [priv_ch, dm_ch, gdm_ch] {
        let ap_id = seed_approval_in_channel(&su, &ws, agent, ch, BODY_MARKER).await;
        with_tenant_tx(&app, ws.workspace, move |conn| {
            Box::pin(async move {
                assert!(
                    momo_agent::mark_approval_decided_in_tx(
                        conn,
                        ap_id,
                        "approved",
                        ws.owner,
                        chrono::Utc::now(),
                        Some("ok"),
                    )
                    .await?
                );
                let n = momo_outbox::enqueue_approval_resolved_in_tx(
                    conn,
                    ws.workspace,
                    ap_id,
                    ch,
                    "approved",
                    chrono::Utc::now(),
                    true,
                )
                .await?;
                assert_eq!(
                    n, 0,
                    "non-public channel {ch} must enqueue 0 approval.resolved rows"
                );
                Ok(())
            })
        })
        .await
        .unwrap();
    }

    // Public approval: switch OFF -> 0, rollback -> 0, commit -> 1, duplicate resolve -> still 1.
    let pub_ap = seed_approval_in_channel(&su, &ws, agent, pub_ch, BODY_MARKER).await;
    let mut rb_tx = su.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
        .bind(ws.workspace)
        .execute(&mut *rb_tx)
        .await
        .unwrap();
    assert!(momo_agent::mark_approval_decided_in_tx(
        &mut rb_tx,
        pub_ap,
        "approved",
        ws.owner,
        chrono::Utc::now(),
        None,
    )
    .await
    .unwrap());
    assert_eq!(
        momo_outbox::enqueue_approval_resolved_in_tx(
            &mut rb_tx,
            ws.workspace,
            pub_ap,
            pub_ch,
            "approved",
            chrono::Utc::now(),
            false,
        )
        .await
        .unwrap(),
        0
    );
    assert_eq!(
        momo_outbox::enqueue_approval_resolved_in_tx(
            &mut rb_tx,
            ws.workspace,
            pub_ap,
            pub_ch,
            "approved",
            chrono::Utc::now(),
            true,
        )
        .await
        .unwrap(),
        1
    );
    rb_tx.rollback().await.unwrap();
    assert_eq!(outbox_rows(&su, sub_obs).await.len(), 0);

    with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            let now = chrono::Utc::now();
            assert!(
                momo_agent::mark_approval_decided_in_tx(
                    conn,
                    pub_ap,
                    "rejected",
                    ws.owner,
                    now,
                    Some("FREE_REASON_7734")
                )
                .await?
            );
            assert!(
                !momo_agent::mark_approval_decided_in_tx(
                    conn, pub_ap, "approved", ws.owner, now, None
                )
                .await?,
                "second resolve must be a no-op"
            );
            assert_eq!(
                momo_outbox::enqueue_approval_resolved_in_tx(
                    conn,
                    ws.workspace,
                    pub_ap,
                    pub_ch,
                    "rejected",
                    now,
                    true
                )
                .await?,
                1
            );
            assert_eq!(
                momo_outbox::enqueue_approval_resolved_in_tx(
                    conn,
                    ws.workspace,
                    pub_ap,
                    pub_ch,
                    "rejected",
                    now,
                    true
                )
                .await?,
                0,
                "duplicate enqueue for same approval must produce 0 extra rows"
            );
            Ok(())
        })
    })
    .await
    .unwrap();

    // Send-time double-check: public approval turned private before drain -> 0 delivered.
    let conv_ap = seed_approval_in_channel(&su, &ws, agent, conv_ch, BODY_MARKER).await;
    with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            let now = chrono::Utc::now();
            assert!(momo_agent::mark_approval_expired_in_tx(conn, conv_ap, now, "late").await?);
            assert_eq!(
                momo_outbox::enqueue_approval_resolved_in_tx(
                    conn,
                    ws.workspace,
                    conv_ap,
                    conv_ch,
                    "expired",
                    now,
                    true
                )
                .await?,
                1
            );
            Ok(())
        })
    })
    .await
    .unwrap();
    sqlx::query("UPDATE channel SET kind = 'private' WHERE id = $1")
        .bind(conv_ch)
        .execute(&su)
        .await
        .unwrap();

    let stats = sender_for_lifecycle(momo_relay_pool().await, true, 2)
        .drain_to_empty()
        .await;
    assert_eq!(stats.delivered, 1, "{stats:?}");
    assert_eq!(stats.skipped, 1, "{stats:?}");
    {
        let log = rx_obs.log.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].1, "approval.resolved");
        assert_eq!(
            log[0].2["data"],
            json!({"approval_id": pub_ap, "channel_id": pub_ch, "result": "rejected"})
        );
        let wire = log[0].2.to_string();
        assert!(!wire.contains(BODY_MARKER), "body leaked: {wire}");
        assert!(!wire.contains("FREE_REASON_7734"), "reason leaked: {wire}");
    }

    // 2) subscription.disabled: self-exclusion guard (active sub), manual disable = 0,
    //    auto-disable (410 gone & consecutive failures) = 1 to other sub, 0 to self, 0 URL/secret.
    let mut self_conn = su.acquire().await.unwrap();
    assert_eq!(
        momo_outbox::enqueue_subscription_disabled_in_tx(
            &mut self_conn,
            ws.workspace,
            sub_obs,
            momo_webhook::DISABLED_REASON_DESTINATION_GONE,
            chrono::Utc::now(),
            true,
        )
        .await
        .unwrap(),
        0,
        "a subscription must never receive subscription.disabled for itself"
    );
    let self_scope = momo_webhook::DeliveryEventScope {
        workspace_id: ws.workspace,
        event_kind: momo_webhook::DeliveryEventKind::SubscriptionDisabled,
        event_id: sub_obs,
        channel_id: None,
        message_id: None,
    };
    assert!(
        !momo_webhook::is_delivery_eligible(&mut self_conn, &self_scope, sub_obs)
            .await
            .unwrap(),
        "send-time check must refuse self-delivery"
    );

    // Manual disable -> 0 subscription.disabled events.
    let (sub_manual, _) = install_subscription(&su, &ws, &["mention"]).await;
    with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            momo_webhook::update_subscription(
                conn,
                ws.workspace,
                sub_manual,
                momo_webhook::SubscriptionFormat::Oort,
                None,
                None,
                None,
                None,
                None,
                Some(false),
                ws.owner,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .unwrap();
    let manual_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'webhook_delivery' \
         AND payload->'event'->>'kind' = 'subscription.disabled'",
    )
    .bind(ws.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(manual_events, 0);

    // Auto-disable via 410 gone -> 1 event to sub_obs, 0 to sub_gone, 0 URL/secret.
    let gone_url = start_status_endpoint(StatusCode::GONE).await;
    let gone_ref = momo_webhook::random_reference();
    let gone_secret = momo_webhook::outbound_secret(TEST_MASTER_KEY, &gone_ref);
    let sub_gone: Uuid = sqlx::query_scalar(
        "INSERT INTO event_subscription (workspace_id, url, secret_ref, event_kinds, created_by, updated_by) \
         VALUES ($1, $2, $3, ARRAY['mention','subscription.disabled'], $4, $4) RETURNING id",
    )
    .bind(ws.workspace)
    .bind(&gone_url)
    .bind(&gone_ref)
    .bind(ws.owner)
    .fetch_one(&su)
    .await
    .unwrap();
    let _ = insert_mention_direct(&su, &ws, pub_ch, "@peer gone trigger", json!({})).await;
    let s1 = sender_for_lifecycle(momo_relay_pool().await, true, 2)
        .drain_to_empty()
        .await;
    assert!(s1.failed >= 1, "{s1:?}");
    let _s2 = sender_for_lifecycle(momo_relay_pool().await, true, 2)
        .drain_to_empty()
        .await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'webhook_delivery' \
             AND payload->>'subscription_id' = $2 AND payload->'event'->>'kind' = 'subscription.disabled'"
        )
        .bind(ws.workspace)
        .bind(sub_gone.to_string())
        .fetch_one(&su)
        .await
        .unwrap(),
        0,
        "disabled subscription must get 0 subscription.disabled rows for itself"
    );

    // Auto-disable via consecutive failures (threshold = 2) -> 1 event to sub_obs.
    let fail_url = start_status_endpoint(StatusCode::INTERNAL_SERVER_ERROR).await;
    let sub_fail: Uuid = sqlx::query_scalar(
        "INSERT INTO event_subscription (workspace_id, url, secret_ref, event_kinds, created_by, updated_by) \
         VALUES ($1, $2, $3, ARRAY['mention'], $4, $4) RETURNING id",
    )
    .bind(ws.workspace)
    .bind(&fail_url)
    .bind(momo_webhook::random_reference())
    .bind(ws.owner)
    .fetch_one(&su)
    .await
    .unwrap();
    for i in 0..2 {
        let _ =
            insert_mention_direct(&su, &ws, pub_ch, &format!("@peer fail {i}"), json!({})).await;
        let _ = sender_for_lifecycle(momo_relay_pool().await, true, 2)
            .drain_to_empty()
            .await;
    }
    let _ = sender_for_lifecycle(momo_relay_pool().await, true, 2)
        .drain_to_empty()
        .await;

    let log = rx_obs.log.lock().unwrap();
    let disabled_msgs: Vec<&Value> = log
        .iter()
        .filter(|(_, kind, _)| kind == "subscription.disabled")
        .map(|(_, _, body)| body)
        .collect();
    assert_eq!(
        disabled_msgs.len(),
        2,
        "expected 410 + consecutive_failures: {disabled_msgs:?}"
    );
    assert_eq!(
        disabled_msgs[0]["data"],
        json!({"subscription_id": sub_gone, "reason": "destination_gone"})
    );
    assert_eq!(
        disabled_msgs[1]["data"],
        json!({"subscription_id": sub_fail, "reason": "consecutive_failures"})
    );
    for msg in &disabled_msgs {
        assert!(msg["channel"].is_null(), "{msg}");
        let wire = msg.to_string();
        assert!(!wire.contains(&gone_url), "url leaked: {wire}");
        assert!(!wire.contains(&fail_url), "url leaked: {wire}");
        assert!(!wire.contains(&gone_secret), "secret leaked: {wire}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pg18 DB with #7733 migration + bootstrap_roles.sql"]
async fn acc_private_zero_admin_auto_pause_drops_queued_deliveries() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    clear_other_pending_webhooks(&su).await;
    let ws = seed_workspace(&su, "priv7733").await;
    let priv_ch = seed_channel(
        &su,
        &ws,
        "private",
        Some("priv-queue-7733"),
        None,
        false,
        &[ws.owner, ws.peer_a],
    )
    .await;
    let (sub_id, rx) = install_subscription(&su, &ws, &["mention"]).await;
    sqlx::query(
        "UPDATE event_subscription \
            SET scope = 'channels', channel_ids = $2, approved_private_channel_id = $3 \
          WHERE id = $1",
    )
    .bind(sub_id)
    .bind(vec![priv_ch])
    .bind(priv_ch)
    .execute(&su)
    .await
    .unwrap();

    // Enqueue 1 delivery while enabled.
    {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(ws.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(priv_ch, ws.owner, "queued-before-pause");
        msg.props = json!({"mention_member_ids": [ws.peer_a.to_string()]});
        momo_messaging::send_message_in_tx(&mut tx, ws.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    assert_eq!(outbox_rows(&su, sub_id).await.len(), 1);

    // Last workspace admin leaves priv_ch -> reconcile pauses sub_id.
    with_tenant_tx(&app, ws.workspace, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE membership SET left_at = now() \
                  WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
            )
            .bind(ws.workspace)
            .bind(priv_ch)
            .bind(ws.owner)
            .execute(&mut *conn)
            .await?;
            momo_webhook::reconcile_subscriptions_after_admin_loss_in_tx(
                conn,
                ws.workspace,
                ws.owner,
                Some(priv_ch),
            )
            .await?;
            Ok(())
        })
    })
    .await
    .unwrap();

    // Queued delivery is skipped (0 HTTP requests).
    let mut cfg = SenderConfig::for_target(database_url(), TEST_MASTER_KEY)
        .with_channel_subscriptions_enabled(true);
    cfg.allow_development_http = true;
    let stats = WebhookSender::new(momo_relay_pool().await, LoopbackTransport, cfg)
        .drain_to_empty()
        .await;
    assert_eq!(stats.delivered, 0, "{stats:?}");
    assert_eq!(stats.skipped, 1, "{stats:?}");
    assert!(
        rx.log.lock().unwrap().is_empty(),
        "queued row must not be sent after auto-pause"
    );

    // New message after auto-pause creates 0 new outbox rows.
    {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(ws.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(priv_ch, ws.peer_a, "after-pause");
        msg.props = json!({"mention_member_ids": [ws.owner.to_string()]});
        momo_messaging::send_message_in_tx(&mut tx, ws.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    assert_eq!(outbox_rows(&su, sub_id).await.len(), 1);
}
