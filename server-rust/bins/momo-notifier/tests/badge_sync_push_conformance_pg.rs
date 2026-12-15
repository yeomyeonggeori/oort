//! DB-backed conformance for silent iOS app-icon badge sync (`badge_sync`, ADR-0109 D6, #7494).
//!
//! Covers the full write → outbox → notifier → relay chain with real runtime roles:
//! `momo_app` (NOBYPASSRLS + RLS FORCE) advances `read_state` and enqueues `push_system`
//! (`reason = "badge_sync"`), `momo_notifier` drains and dispatches, and the real
//! `momo-push-relay` router (stub APNs, loopback) validates and renders the silent APNs payload.
//! Nothing contacts Apple.
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> \
//!   cargo test -p momo-notifier --test badge_sync_push_conformance_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `reading_advances_cursor_and_sends_one_ios_badge_sync_only` | drop `emit_push_system(BadgeSync)` in `read_state.rs` / drop `d.platform = 'ios'` or `t.member_id = $2` in `ios_badge_sync_targets` |
//! | `same_badge_sends_zero_including_across_regular_and_badge_pushes` | drop `last_sent` dedup in `badge_sync.rs` or drop `badge_sync.record_sent` on regular `push_candidate` delivery in `push.rs` |
//! | `rapid_reads_within_five_seconds_send_once_then_converge_and_batch_coalesces` | drop `BADGE_SYNC_COALESCE_WINDOW_SECS` check, drop `defer_push_system`, or drop in-batch coalescing in `push/system.rs` |
//! | `cross_tenant_and_other_member_isolation_sends_zero_to_strangers` | drop `workspace_id` predicate in `ios_badge_sync_targets` or `read_state.rs` |
//! | `real_relay_apns_payload_carries_only_badge_and_zero_content_channel_or_person` | emit `alert`/`sound`/`momo` for `badge_sync` in `momo-push-relay/src/dispatch.rs` |
//! | `dead_token_410_invalidates_and_old_relay_400_keeps_token_and_diagnostics_clean` | drop `invalidate_badge_sync_token` or write `push_dispatch_log` on `badge_sync` refusal |

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use ed25519_dalek::SigningKey;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{
    update_read_cursor_with_intent_in_tx, MarkUnreadWrite, ReadCursorOutcome, ReadIntent,
};
use momo_notifier::{PushConfig, PushDrain, RelayHttpDispatcher, BADGE_SYNC_COALESCE_WINDOW_SECS};
use momo_outbox::{emit_push_system, PushSystemReason};
use momo_push::{
    badge_sync_collapse_id, compute_diagnostics, DispatchOutcome, PushDispatch, PushDispatcher,
};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_notifier_pool, superuser_pool,
    test_lock as drain_test_lock,
};
use serde_json::Value;
use uuid::Uuid;

async fn focus(su: &PgPool, keep_workspaces: &[Uuid]) {
    sqlx::query(
        "UPDATE outbox \
            SET available_at = clock_timestamp() + interval '1 hour' \
          WHERE kind IN ('push_system', 'push_candidate') \
            AND status = 'pending' \
            AND NOT (workspace_id = ANY($1))",
    )
    .bind(keep_workspaces)
    .execute(su)
    .await
    .expect("park unrelated outbox rows");
}

struct RecordingRelay {
    sent: Mutex<Vec<PushDispatch>>,
    outcome: Mutex<DispatchOutcome>,
}

impl RecordingRelay {
    fn answering(outcome: DispatchOutcome) -> Arc<Self> {
        Arc::new(RecordingRelay {
            sent: Mutex::new(Vec::new()),
            outcome: Mutex::new(outcome),
        })
    }

    fn accepting() -> Arc<Self> {
        Self::answering(DispatchOutcome::Accepted {
            apns_status: 200,
            apns_reason: None,
        })
    }

    fn sent(&self) -> Vec<PushDispatch> {
        self.sent.lock().unwrap().clone()
    }

    fn clear(&self) {
        self.sent.lock().unwrap().clear();
    }
}

#[async_trait::async_trait]
impl PushDispatcher for RecordingRelay {
    async fn dispatch(&self, dispatch: &PushDispatch) -> DispatchOutcome {
        self.sent.lock().unwrap().push(dispatch.clone());
        self.outcome.lock().unwrap().clone()
    }
}

fn drain_with_clock(
    pool: &PgPool,
    dispatcher: Arc<dyn PushDispatcher>,
    now: Arc<AtomicI64>,
) -> PushDrain {
    PushDrain::new(pool.clone(), PushConfig::for_target(), dispatcher)
        .with_bulk_clock(Arc::new(move || now.load(Ordering::SeqCst)))
}

fn marker() -> &'static str {
    static MARKER: OnceLock<String> = OnceLock::new();
    MARKER.get_or_init(|| format!("비밀표식-{}", Uuid::new_v4().simple()))
}

struct Tenant {
    workspace: Uuid,
    me: Uuid,
    other: Uuid,
    ch1: Uuid,
    ch2: Uuid,
    ch3: Uuid,
}

async fn seed_member(su: &PgPool, workspace: Uuid, label: &str) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("h-{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(format!("{label}-{}", marker()))
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed member");
    id
}

async fn seed_channel_with_unread(
    su: &PgPool,
    workspace: Uuid,
    owner: Uuid,
    members: &[Uuid],
    label: &str,
    unread_count: i64,
) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', $3, '', $4)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("{label}-{}", marker()))
    .bind(owner)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
         VALUES ($1, $2, $3, $3)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(unread_count)
    .execute(su)
    .await
    .expect("seed channel_seq");
    for &member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("seed membership");
    }
    channel
}

async fn seed_tenant(su: &PgPool, counts: [i64; 3]) -> Tenant {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(workspace)
        .bind(format!("badge-{workspace}"))
        .bind(format!("ws-{}", marker()))
        .execute(su)
        .await
        .expect("seed workspace");
    let me = seed_member(su, workspace, "me").await;
    let other = seed_member(su, workspace, "other").await;
    let ch1 = seed_channel_with_unread(su, workspace, me, &[me, other], "ch1", counts[0]).await;
    let ch2 = seed_channel_with_unread(su, workspace, me, &[me, other], "ch2", counts[1]).await;
    let ch3 = seed_channel_with_unread(su, workspace, me, &[me, other], "ch3", counts[2]).await;
    Tenant {
        workspace,
        me,
        other,
        ch1,
        ch2,
        ch3,
    }
}

async fn seed_token(su: &PgPool, workspace: Uuid, member: Uuid, platform: &str) -> (Uuid, String) {
    let device = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO device (id, workspace_id, member_id, platform) \
         VALUES ($1, $2, $3, $4::device_platform)",
    )
    .bind(device)
    .bind(workspace)
    .bind(member)
    .bind(platform)
    .execute(su)
    .await
    .expect("seed device");
    let token_id = Uuid::new_v4();
    let apns_token = format!("{}{}", token_id.simple(), device.simple());
    sqlx::query(
        "INSERT INTO push_token (id, workspace_id, device_id, member_id, apns_token, env, topic) \
         VALUES ($1, $2, $3, $4, $5, 'sandbox', 'app.momo.ios')",
    )
    .bind(token_id)
    .bind(workspace)
    .bind(device)
    .bind(member)
    .bind(&apns_token)
    .execute(su)
    .await
    .expect("seed push_token");
    (token_id, apns_token)
}

async fn mark_read_as_app(app: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid, seq: i64) {
    let outcome = with_tenant_tx(app, workspace, move |conn| {
        Box::pin(async move {
            update_read_cursor_with_intent_in_tx(
                conn,
                workspace,
                channel,
                member,
                seq,
                MarkUnreadWrite::Leave,
                ReadIntent::ExplicitOpen,
            )
            .await
        })
    })
    .await
    .expect("update_read_cursor_with_intent_in_tx");
    assert!(
        matches!(outcome, ReadCursorOutcome::Updated(_)),
        "expected Updated, got {outcome:?}"
    );
}

async fn spawn_real_relay() -> (String, [u8; 32], PathBuf) {
    let seed = [0x42u8; 32];
    let public_b64 = BASE64.encode(SigningKey::from_bytes(&seed).verifying_key().to_bytes());
    let capture = std::env::temp_dir().join(format!("badge-sync-capture-{}.jsonl", Uuid::new_v4()));
    let mut env = HashMap::new();
    env.insert(
        "MOMO_RELAY_SERVERS".to_string(),
        format!(r#"{{"momo-local":"{public_b64}"}}"#),
    );
    env.insert("MOMO_APNS_SENDER".to_string(), "stub".to_string());
    env.insert("MOMO_APNS_ALLOW_STUB".to_string(), "1".to_string());
    env.insert("MOMO_APNS_STUB_STATUS".to_string(), "200".to_string());
    env.insert(
        "MOMO_APNS_STUB_CAPTURE_PATH".to_string(),
        capture.to_string_lossy().into_owned(),
    );
    let config = momo_push_relay::RelayConfig::load(&env, |_| true).expect("relay config");
    let app = momo_push_relay::build_router(momo_push_relay::AppState::stub_from_config(&config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind real relay");
    let addr = listener.local_addr().expect("real relay addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });
    (format!("http://{addr}/v1/push"), seed, capture)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn reading_advances_cursor_and_sends_one_ios_badge_sync_only() {
    let _guard = drain_test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;

    let tenant = seed_tenant(&su, [4, 2, 0]).await;
    focus(&su, &[tenant.workspace]).await;
    let (_, me_ios) = seed_token(&su, tenant.workspace, tenant.me, "ios").await;
    let (_, _me_macos) = seed_token(&su, tenant.workspace, tenant.me, "macos").await;
    let (_, _other_ios) = seed_token(&su, tenant.workspace, tenant.other, "ios").await;

    let now = Arc::new(AtomicI64::new(1_800_000_000));
    let relay = RecordingRelay::accepting();
    let drain = drain_with_clock(&notifier, relay.clone(), now.clone());

    // Read ch1 (4 messages): total unread drops from 6 to 2.
    mark_read_as_app(&app, tenant.workspace, tenant.ch1, tenant.me, 4).await;
    let (stats, err) = drain.drain_system_until_error(32).await;
    assert!(err.is_none(), "unexpected error: {err:?}");
    assert_eq!(stats.dispatched, 1, "{stats:?}");

    let sent = relay.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].apns_token, me_ios);
    assert_eq!(sent[0].device_platform, "ios");
    assert_eq!(sent[0].reason, "badge_sync");
    assert_eq!(sent[0].category, "momo.system");
    assert_eq!(sent[0].badge, 2);
    let nil = Uuid::nil().to_string();
    assert_eq!(sent[0].channel_id, nil);
    assert_eq!(sent[0].message_id, nil);
    assert_eq!(sent[0].thread_id, nil);
    assert!(sent[0].approval_id.is_none());

    // No push_dispatch_log bloat for silent badge syncs.
    let log_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM push_dispatch_log WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .fetch_one(&su)
    .await
    .expect("count dispatch log");
    assert_eq!(log_count, 0);

    // Advance past the 5s window and read ch2 (2 messages): total unread drops to 0.
    now.fetch_add(BADGE_SYNC_COALESCE_WINDOW_SECS, Ordering::SeqCst);
    mark_read_as_app(&app, tenant.workspace, tenant.ch2, tenant.me, 2).await;
    let (stats2, err2) = drain.drain_system_until_error(32).await;
    assert!(err2.is_none(), "unexpected error: {err2:?}");
    assert_eq!(stats2.dispatched, 1, "{stats2:?}");
    assert_eq!(relay.sent().last().unwrap().badge, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn same_badge_sends_zero_including_across_regular_and_badge_pushes() {
    let _guard = drain_test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;

    let tenant = seed_tenant(&su, [0, 0, 0]).await;
    focus(&su, &[tenant.workspace]).await;
    let (_, me_ios) = seed_token(&su, tenant.workspace, tenant.me, "ios").await;

    // Make ch1 a DM-like mention message so `push_candidate` dispatches a regular push with badge=1.
    let dm = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by, dm_key) \
         VALUES ($1, $2, 'dm', '', '', $3, $4)",
    )
    .bind(dm)
    .bind(tenant.workspace)
    .bind(tenant.other)
    .bind(dm.simple().to_string())
    .execute(&su)
    .await
    .expect("seed dm");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
         VALUES ($1, $2, 1, 1)",
    )
    .bind(dm)
    .bind(tenant.workspace)
    .execute(&su)
    .await
    .expect("seed dm seq");
    for member in [tenant.me, tenant.other] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(tenant.workspace)
        .bind(dm)
        .bind(member)
        .execute(&su)
        .await
        .expect("seed dm membership");
    }
    let msg1 = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         VALUES ($1, $2, $3, 1, 1, 0, $4, 'text', 'hello')",
    )
    .bind(msg1)
    .bind(tenant.workspace)
    .bind(dm)
    .bind(tenant.other)
    .execute(&su)
    .await
    .expect("seed msg1");

    let now = Arc::new(AtomicI64::new(1_800_000_000));
    let relay = RecordingRelay::accepting();
    let drain = drain_with_clock(&notifier, relay.clone(), now.clone());

    // 1. Regular push arrives with badge = 1 (records last_sent = 1).
    let (cand_stats, err) = drain.drain_until_error(32).await;
    assert!(err.is_none());
    assert_eq!(cand_stats.dispatched, 1);
    assert_eq!(relay.sent()[0].badge, 1);
    assert_eq!(relay.sent()[0].reason, "dm");
    relay.clear();

    // 2. A badge_sync emitted while unread_badge is STILL 1 sends 0 pushes.
    let ref1 = Uuid::new_v4();
    emit_push_system(
        &su,
        tenant.workspace,
        PushSystemReason::BadgeSync,
        tenant.me,
        None,
        ref1,
        &badge_sync_collapse_id(ref1),
    )
    .await
    .expect("emit badge_sync");
    let (sys1, err1) = drain.drain_system_until_error(32).await;
    assert!(err1.is_none());
    assert_eq!(sys1.dispatched, 0);
    assert!(relay.sent().is_empty(), "same badge (1 == 1) must send 0");

    // 3. Reading dm drops unread_badge to 0 -> 1 badge_sync push with badge = 0.
    mark_read_as_app(&app, tenant.workspace, dm, tenant.me, 1).await;
    let (sys2, err2) = drain.drain_system_until_error(32).await;
    assert!(err2.is_none());
    assert_eq!(sys2.dispatched, 1);
    assert_eq!(relay.sent().len(), 1);
    assert_eq!(relay.sent()[0].apns_token, me_ios);
    assert_eq!(relay.sent()[0].badge, 0);
    relay.clear();

    // 4. After window, another badge_sync with unread_badge still 0 sends 0.
    now.fetch_add(BADGE_SYNC_COALESCE_WINDOW_SECS, Ordering::SeqCst);
    let ref2 = Uuid::new_v4();
    emit_push_system(
        &su,
        tenant.workspace,
        PushSystemReason::BadgeSync,
        tenant.me,
        None,
        ref2,
        &badge_sync_collapse_id(ref2),
    )
    .await
    .expect("emit badge_sync 2");
    let (sys3, _) = drain.drain_system_until_error(32).await;
    assert_eq!(sys3.dispatched, 0);
    assert!(relay.sent().is_empty(), "same badge (0 == 0) must send 0");

    // 5. New message arrives -> regular push moves phone badge back to 1; reading it must send 0 again!
    sqlx::query("UPDATE channel_seq SET last_seq = 2, last_readable_seq = 2 WHERE channel_id = $1")
        .bind(dm)
        .execute(&su)
        .await
        .expect("bump seq");
    let msg2 = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         VALUES ($1, $2, $3, 2, 2, 0, $4, 'text', 'again')",
    )
    .bind(msg2)
    .bind(tenant.workspace)
    .bind(dm)
    .bind(tenant.other)
    .execute(&su)
    .await
    .expect("seed msg2");
    let (cand2, _) = drain.drain_until_error(32).await;
    assert_eq!(cand2.dispatched, 1);
    assert_eq!(relay.sent()[0].badge, 1);
    relay.clear();

    now.fetch_add(BADGE_SYNC_COALESCE_WINDOW_SECS, Ordering::SeqCst);
    mark_read_as_app(&app, tenant.workspace, dm, tenant.me, 2).await;
    let (sys4, _) = drain.drain_system_until_error(32).await;
    assert_eq!(sys4.dispatched, 1);
    assert_eq!(relay.sent().len(), 1);
    assert_eq!(relay.sent()[0].badge, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn rapid_reads_within_five_seconds_send_once_then_converge_and_batch_coalesces() {
    let _guard = drain_test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;

    let tenant = seed_tenant(&su, [2, 2, 2]).await;
    focus(&su, &[tenant.workspace]).await;
    let (_, me_ios) = seed_token(&su, tenant.workspace, tenant.me, "ios").await;

    let now = Arc::new(AtomicI64::new(1_800_000_000));
    let relay = RecordingRelay::accepting();
    let drain = drain_with_clock(&notifier, relay.clone(), now.clone());

    // t=0: read ch1 (unread 6 -> 4) -> 1 push sent immediately.
    mark_read_as_app(&app, tenant.workspace, tenant.ch1, tenant.me, 2).await;
    let s1 = drain.drain_system_once(32).await.unwrap();
    assert_eq!(s1.dispatched, 1);
    assert_eq!(relay.sent().len(), 1);
    assert_eq!(relay.sent()[0].badge, 4);

    // t=1: read ch2 (unread 4 -> 2) -> inside 5s window, deferred (0 sent).
    now.fetch_add(1, Ordering::SeqCst);
    mark_read_as_app(&app, tenant.workspace, tenant.ch2, tenant.me, 2).await;
    let s2 = drain.drain_system_once(32).await.unwrap();
    assert_eq!(s2.dispatched, 0);
    assert_eq!(s2.deferred, 1);
    assert_eq!(relay.sent().len(), 1);

    // t=2: read ch3 (unread 2 -> 0) -> inside 5s window with deferred already pending, coalesced (0 sent).
    now.fetch_add(1, Ordering::SeqCst);
    mark_read_as_app(&app, tenant.workspace, tenant.ch3, tenant.me, 2).await;
    let s3 = drain.drain_system_once(32).await.unwrap();
    assert_eq!(s3.dispatched, 0);
    assert_eq!(s3.held_back, 1);
    assert_eq!(
        relay.sent().len(),
        1,
        "at most 1 badge sync inside the 5s window"
    );

    // t=5: window expires; make the deferred row due and drain -> converges to final badge = 0!
    now.fetch_add(BADGE_SYNC_COALESCE_WINDOW_SECS - 2, Ordering::SeqCst);
    sqlx::query(
        "UPDATE outbox SET available_at = now() \
          WHERE workspace_id = $1 AND kind = 'push_system' AND status = 'pending'",
    )
    .bind(tenant.workspace)
    .execute(&su)
    .await
    .expect("make deferred row due");
    let s4 = drain.drain_system_once(32).await.unwrap();
    assert_eq!(s4.dispatched, 1);
    assert_eq!(relay.sent().len(), 2);
    assert_eq!(relay.sent()[1].apns_token, me_ios);
    assert_eq!(relay.sent()[1].badge, 0);

    // Burst inside ONE batch: 3 reads before draining -> in-batch coalescing sends 1 push with latest badge.
    let tenant2 = seed_tenant(&su, [1, 1, 1]).await;
    focus(&su, &[tenant2.workspace]).await;
    let (_, me2_ios) = seed_token(&su, tenant2.workspace, tenant2.me, "ios").await;
    relay.clear();

    mark_read_as_app(&app, tenant2.workspace, tenant2.ch1, tenant2.me, 1).await;
    mark_read_as_app(&app, tenant2.workspace, tenant2.ch2, tenant2.me, 1).await;
    mark_read_as_app(&app, tenant2.workspace, tenant2.ch3, tenant2.me, 1).await;
    let batch = drain.drain_system_once(32).await.unwrap();
    assert_eq!(batch.claimed, 3);
    assert_eq!(batch.dispatched, 1);
    assert_eq!(batch.held_back, 2);
    assert_eq!(relay.sent().len(), 1);
    assert_eq!(relay.sent()[0].apns_token, me2_ios);
    assert_eq!(relay.sent()[0].badge, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn cross_tenant_and_other_member_isolation_sends_zero_to_strangers() {
    let _guard = drain_test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;

    let ws_a = seed_tenant(&su, [3, 0, 0]).await;
    let ws_b = seed_tenant(&su, [5, 0, 0]).await;
    focus(&su, &[ws_a.workspace, ws_b.workspace]).await;
    let (_, a_me_ios) = seed_token(&su, ws_a.workspace, ws_a.me, "ios").await;
    let (_, _a_other_ios) = seed_token(&su, ws_a.workspace, ws_a.other, "ios").await;
    let (_, _b_me_ios) = seed_token(&su, ws_b.workspace, ws_b.me, "ios").await;

    let now = Arc::new(AtomicI64::new(1_800_000_000));
    let relay = RecordingRelay::accepting();
    let drain = drain_with_clock(&notifier, relay.clone(), now);

    // Positive control: ws_a.me reads -> reaches ONLY ws_a.me's iOS token.
    mark_read_as_app(&app, ws_a.workspace, ws_a.ch1, ws_a.me, 3).await;
    // Negative control: forged cross-tenant push_system row (workspace = ws_a, member = ws_b.me).
    let forged_ref = Uuid::new_v4();
    emit_push_system(
        &su,
        ws_a.workspace,
        PushSystemReason::BadgeSync,
        ws_b.me,
        None,
        forged_ref,
        &badge_sync_collapse_id(forged_ref),
    )
    .await
    .expect("emit forged badge_sync");

    let (stats, err) = drain.drain_system_until_error(32).await;
    assert!(err.is_none());
    assert_eq!(stats.dispatched, 1, "{stats:?}");
    let sent = relay.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].apns_token, a_me_ios);
    assert_eq!(sent[0].workspace_id, ws_a.workspace.to_string());
    assert_eq!(sent[0].badge, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn real_relay_apns_payload_carries_only_badge_and_zero_content_channel_or_person() {
    let _guard = drain_test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;

    let tenant = seed_tenant(&su, [3, 1, 0]).await;
    focus(&su, &[tenant.workspace]).await;
    let (_, _me_ios) = seed_token(&su, tenant.workspace, tenant.me, "ios").await;

    let (url, seed, capture) = spawn_real_relay().await;
    let dispatcher = Arc::new(RelayHttpDispatcher::new(url, "momo-local", Some(seed)).unwrap());
    let now = Arc::new(AtomicI64::new(1_800_000_000));
    let drain = drain_with_clock(&notifier, dispatcher, now);

    mark_read_as_app(&app, tenant.workspace, tenant.ch1, tenant.me, 3).await;
    let (stats, err) = drain.drain_system_until_error(32).await;
    assert!(err.is_none());
    assert_eq!(stats.dispatched, 1, "{stats:?}");

    let captured = std::fs::read_to_string(&capture).expect("read stub APNs capture");
    let lines: Vec<&str> = captured.lines().filter(|l| !l.is_empty()).collect();
    assert_eq!(lines.len(), 1, "expected 1 APNs payload: {captured}");
    let object: serde_json::Map<String, Value> = serde_json::from_str(lines[0]).unwrap();
    let top_keys: BTreeSet<&str> = object.keys().map(String::as_str).collect();
    assert_eq!(top_keys, BTreeSet::from(["aps"]));
    let aps = object["aps"].as_object().unwrap();
    let aps_keys: BTreeSet<&str> = aps.keys().map(String::as_str).collect();
    assert_eq!(aps_keys, BTreeSet::from(["badge", "content-available"]));
    assert_eq!(aps["badge"], 1);
    assert_eq!(aps["content-available"], 1);

    for forbidden in [
        marker(),
        "alert",
        "sound",
        "momo",
        "mutable-content",
        "channel",
        "message",
        "display_name",
        "handle",
        "oort",
        "새 알림",
    ] {
        assert!(
            !lines[0].contains(forbidden),
            "silent badge APNs payload leaked {forbidden}: {}",
            lines[0]
        );
    }
    std::fs::remove_file(&capture).ok();
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn dead_token_410_invalidates_and_old_relay_400_keeps_token_and_diagnostics_clean() {
    let _guard = drain_test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;

    // 1. Old relay 400: token stays live, push_dispatch_log stays empty, diagnostics stays ok.
    let tenant1 = seed_tenant(&su, [2, 0, 0]).await;
    focus(&su, &[tenant1.workspace]).await;
    let (tok1, _) = seed_token(&su, tenant1.workspace, tenant1.me, "ios").await;
    let old_relay = RecordingRelay::answering(DispatchOutcome::PermanentFailure {
        relay_http_status: 400,
        reason: "HTTP 400: invalid momo.push.dispatch.v2 payload".to_string(),
    });
    let now = Arc::new(AtomicI64::new(1_800_000_000));
    let drain1 = drain_with_clock(&notifier, old_relay, now.clone());

    mark_read_as_app(&app, tenant1.workspace, tenant1.ch1, tenant1.me, 2).await;
    let (stats1, err1) = drain1.drain_system_until_error(32).await;
    assert!(err1.is_none());
    assert_eq!(stats1.held_back, 1);

    let still_live: bool =
        sqlx::query_scalar("SELECT invalidated_at IS NULL FROM push_token WHERE id = $1")
            .bind(tok1)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(
        still_live,
        "a relay 400 must never invalidate a healthy token"
    );

    let diag = with_tenant_tx(&app, tenant1.workspace, move |conn| {
        Box::pin(async move {
            compute_diagnostics(conn, tenant1.workspace, tenant1.me, None, None).await
        })
    })
    .await
    .unwrap();
    assert!(
        diag.ok,
        "an old relay refusing badge_sync must not pollute notification diagnostics: {diag:?}"
    );

    // 2. APNs 410 Gone: dead token IS invalidated.
    let tenant2 = seed_tenant(&su, [2, 0, 0]).await;
    focus(&su, &[tenant2.workspace]).await;
    let (tok2, _) = seed_token(&su, tenant2.workspace, tenant2.me, "ios").await;
    let dead_relay = RecordingRelay::answering(DispatchOutcome::Accepted {
        apns_status: 410,
        apns_reason: Some("Unregistered".to_string()),
    });
    let drain2 = drain_with_clock(&notifier, dead_relay, now);

    mark_read_as_app(&app, tenant2.workspace, tenant2.ch1, tenant2.me, 2).await;
    let (stats2, err2) = drain2.drain_system_until_error(32).await;
    assert!(err2.is_none());
    assert_eq!(stats2.dispatched, 1);

    let invalidated: bool =
        sqlx::query_scalar("SELECT invalidated_at IS NOT NULL FROM push_token WHERE id = $1")
            .bind(tok2)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(
        invalidated,
        "APNs 410 during badge_sync must invalidate the dead token"
    );

    // 3. Rewind / no-op read emits zero push_system rows.
    let before_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'push_system'",
    )
    .bind(tenant1.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    mark_read_as_app(&app, tenant1.workspace, tenant1.ch1, tenant1.me, 1).await;
    let after_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'push_system'",
    )
    .bind(tenant1.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        before_count, after_count,
        "rewinding or repeating last_read_seq must enqueue zero badge_sync rows"
    );
}
