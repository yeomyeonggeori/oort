//! DB-backed conformance for **huddle start push notifications** — ADR-0206 증보 6 HN1–HN7 (#2767).
//!
//! Every test drives the real `start_huddle` / `join_huddle` / `leave_huddle` lifecycle as
//! `momo_app`, then runs `PushDrain` as `momo_notifier` (against `RecordingDispatcher` or the real
//! loopback `momo-push-relay` router), asserting every number in ADR-0206 증보 6's acceptance table
//! for both channel huddles and 1:1 DM huddles.
//!
//! All tests are `#[ignore]`: they need a `pgvector/pgvector:pg18` superuser DB plus runtime roles.
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:26917/s8_2767 \
//!   cargo test -p momo-notifier --test huddle_start_push_conformance_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `starting_a_channel_or_dm_huddle_dispatches_one_id_only_push_per_phone_and_updates_unread_only` | drop the `huddleStart` arm, let DM also fire `dm`, leak display/channel/body text onto wire, or emit `push_candidate` on personal `huddle_started` events |
//! | `huddle_start_kind_switch_is_independent_and_never_falls_back_to_dm` | move `nr0.kinds->'huddleStart'->'phone'` out of the inner `CASE` (DM falls back to `dm`), couple `huddleStart` to `dm`/`channelAll`/`mentionHuman`, or read `desktop` instead of `phone` |
//! | `unlinked_system_huddle_props_message_never_becomes_huddle_start` | match `m.type = 'system' AND m.props->>'kind' = 'huddle'` instead of joining `huddle.record_message_id = m.id` |
//! | `a_huddle_that_ended_before_first_judgment_sends_nothing_even_in_dm` | drop `h.ended_at IS NULL`, or guard `WHEN EXISTS (SELECT 1 FROM huddle_rec WHERE live)` so an ended DM huddle falls through to `dm` |
//! | `viewing_the_channel_within_thirty_seconds_still_receives_huddle_start` | add a 30s `channel_viewing` / `read_state` suppression window to the `huddleStart` arm |
//! | `archived_channel_or_deleted_record_before_judgment_sends_nothing` | drop `c.archived_at IS NULL` or `m.state <> 'deleted'` from the `msg` CTE |
//! | `audience_and_access_boundaries_exclude_ineligible_recipients_for_channel_and_dm` | drop starter exclusion (`ms.member_id <> author`), membership join, `ms.history_from_seq`, `left_at IS NULL`, active/non-deleted human filter, or live token filter |
//! | `mute_and_pause_suppress_huddle_start_even_with_mention_exception_and_expired_mute_delivers` | drop the `notification_pref` mute join, let `mention_overrides_mute` pass `huddleStart`, skip mute expiry check, or drop the `dnd`/`dnd_until` pause filter |
//! | `active_desktop_with_300s_phone_delay_delivers_huddle_start_immediately` | add `PushReason::HuddleStart` to `is_delayable_reason` in `momo-push/src/refine.rs` |
//! | `concurrent_start_retry_redelivery_and_lifecycle_transitions_produce_exactly_one_push` | drop `ON CONFLICT (channel_id) WHERE ended_at IS NULL`, drop `push_dispatch_log` dedupe, or enqueue `push_candidate` on join/leave/close edits |
//! | `the_real_relay_accepts_huddle_start_and_speaks_the_static_message_body` | remove `"huddle_start"` from `momo-push-relay` `ALLOWED_REASONS`, change its static body, or emit content keys |

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{
    join_huddle, leave_huddle, list_read_state_projection, start_huddle, EditedFrameRefs,
    HuddleActor,
};
use momo_notifier::push_relay::RelayHttpDispatcher;
use momo_notifier::{PushConfig, PushDrain};
use momo_push::{collapse_id, DispatchOutcome, PushDispatch, PushDispatcher};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_notifier_pool, superuser_pool,
    test_lock as drain_test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

/// Park candidates belonging to other fixtures outside the claim window. Non-destructive.
async fn focus_candidates(su: &PgPool, keep_workspaces: &[Uuid]) {
    sqlx::query(
        "UPDATE outbox \
            SET available_at = clock_timestamp() + interval '1 hour' \
          WHERE kind = 'push_candidate' \
            AND status = 'pending' \
            AND NOT (workspace_id = ANY($1))",
    )
    .bind(keep_workspaces)
    .execute(su)
    .await
    .expect("park foreign push candidates");
}

struct RecordingDispatcher {
    sent: Arc<Mutex<Vec<PushDispatch>>>,
}

impl RecordingDispatcher {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            sent: Arc::new(Mutex::new(Vec::new())),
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
impl PushDispatcher for RecordingDispatcher {
    async fn dispatch(&self, dispatch: &PushDispatch) -> DispatchOutcome {
        self.sent.lock().unwrap().push(dispatch.clone());
        DispatchOutcome::Accepted {
            apns_status: 200,
            apns_reason: None,
        }
    }
}

fn make_drain(pool: &PgPool, dispatcher: Arc<dyn PushDispatcher>) -> PushDrain {
    PushDrain::new(pool.clone(), PushConfig::for_target(), dispatcher)
}

async fn spawn_real_relay() -> (String, [u8; 32], PathBuf) {
    let seed = [11u8; 32];
    let public = ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes();
    let capture = std::env::temp_dir().join(format!("momo-huddle-relay-{}.jsonl", Uuid::new_v4()));
    let environment: HashMap<String, String> = HashMap::from([
        (
            "MOMO_RELAY_SERVERS".to_string(),
            json!({ "momo-local": BASE64.encode(public) }).to_string(),
        ),
        ("MOMO_APNS_SENDER".to_string(), "stub".to_string()),
        ("MOMO_APNS_ALLOW_STUB".to_string(), "1".to_string()),
        (
            "MOMO_APNS_STUB_CAPTURE_PATH".to_string(),
            capture.display().to_string(),
        ),
        (
            "MOMO_PUSH_RELAY_RATE_LIMIT_PER_MINUTE".to_string(),
            "1000".to_string(),
        ),
    ]);
    let config = momo_push_relay::RelayConfig::load(&environment, |_| true).expect("relay config");
    let router =
        momo_push_relay::build_router(momo_push_relay::AppState::stub_from_config(&config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind relay");
    let address = listener.local_addr().expect("relay addr");
    tokio::spawn(async move {
        axum::serve(listener, router).await.ok();
    });
    (format!("http://{address}/v1/push"), seed, capture)
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

async fn seed_workspace(su: &PgPool) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("huddle-push-{ws}"))
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_member(
    su: &PgPool,
    ws: Uuid,
    kind: &str,
    status: &str,
    display_name: &str,
    handle: &str,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, $3::member_kind, $4::member_status, $5, $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(status)
    .bind(display_name)
    .bind(handle)
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role) ON CONFLICT DO NOTHING",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed workspace membership");
    id
}

async fn seed_phone(su: &PgPool, ws: Uuid, member: Uuid) -> Uuid {
    let device = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO device (id, workspace_id, member_id, platform) \
         VALUES ($1, $2, $3, 'ios'::device_platform)",
    )
    .bind(device)
    .bind(ws)
    .bind(member)
    .execute(su)
    .await
    .expect("seed device");
    sqlx::query(
        "INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic) \
         VALUES ($1, $2, $3, $4, 'sandbox'::push_env, 'kim.dawn.momo.e2e')",
    )
    .bind(ws)
    .bind(device)
    .bind(member)
    .bind(Uuid::new_v4().simple().to_string().repeat(2))
    .execute(su)
    .await
    .expect("seed push_token");
    device
}

async fn seed_invalidated_phone(su: &PgPool, ws: Uuid, member: Uuid) -> Uuid {
    let device = seed_phone(su, ws, member).await;
    sqlx::query("UPDATE push_token SET invalidated_at = now() WHERE device_id = $1")
        .bind(device)
        .execute(su)
        .await
        .expect("invalidate push_token");
    device
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, name: &str, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = (kind == "dm").then(|| id.simple().to_string());
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key) \
         VALUES ($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(id)
        .bind(member)
        .execute(su)
        .await
        .expect("seed membership");
    }
    id
}

async fn huddle_record_message_id(su: &PgPool, huddle_id: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT record_message_id FROM huddle WHERE id = $1")
        .bind(huddle_id)
        .fetch_one(su)
        .await
        .expect("huddle record_message_id")
}

async fn set_kinds(su: &PgPool, ws: Uuid, member: Uuid, kinds: Option<Value>) {
    sqlx::query(
        "INSERT INTO notification_rule (workspace_id, member_id, kinds) VALUES ($1, $2, $3) \
         ON CONFLICT (workspace_id, member_id) DO UPDATE SET kinds = EXCLUDED.kinds",
    )
    .bind(ws)
    .bind(member)
    .bind(kinds)
    .execute(su)
    .await
    .expect("set kinds");
}

async fn count_push_candidates(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'push_candidate'",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("count push_candidate")
}

fn actor(member_id: Uuid) -> HuddleActor {
    HuddleActor {
        member_id,
        via_token_id: None,
    }
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

/// ADR-0206 증보 6: default `mentions` / no rule row (channel 1, DM 1), positive control,
/// 2 phones -> 1 each, 0 `dm`/`channel_message`/`mention` on the record message, 0 extra
/// `push_candidate` from personal-channel `huddle_started` events, unread +1 (dispatch delta 0),
/// inbox +0, mention_count +0, and strict id-only wire payload.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn starting_a_channel_or_dm_huddle_dispatches_one_id_only_push_per_phone_and_updates_unread_only(
) {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter_name = format!("SECRET-STARTER-{}", Uuid::new_v4().simple());
    let channel_name = format!("secret-room-{}", &Uuid::new_v4().simple().to_string()[..8]);
    let starter = seed_member(&su, ws, "human", "active", &starter_name, "starter").await;
    let peer_one_phone = seed_member(&su, ws, "human", "active", "Peer One", "peer1").await;
    let peer_two_phones = seed_member(&su, ws, "human", "active", "Peer Two", "peer2").await;
    let dm_peer = seed_member(&su, ws, "human", "active", "DM Peer", "dmpeer").await;

    seed_phone(&su, ws, starter).await;
    let d1 = seed_phone(&su, ws, peer_one_phone).await;
    let d2a = seed_phone(&su, ws, peer_two_phones).await;
    let d2b = seed_phone(&su, ws, peer_two_phones).await;
    let d_dm = seed_phone(&su, ws, dm_peer).await;

    let public_ch = seed_channel(
        &su,
        ws,
        "public",
        &channel_name,
        &[starter, peer_one_phone, peer_two_phones],
    )
    .await;
    let dm_ch = seed_channel(&su, ws, "dm", "secret-dm-room", &[starter, dm_peer]).await;

    // Fix read cursors at 0 before starting either huddle.
    for (ch, member) in [(public_ch, peer_one_phone), (dm_ch, dm_peer)] {
        sqlx::query(
            "INSERT INTO read_state (workspace_id, channel_id, member_id, last_read_seq, mention_count) \
             VALUES ($1, $2, $3, 0, 0)",
        )
        .bind(ws)
        .bind(ch)
        .bind(member)
        .execute(&su)
        .await
        .expect("fix read cursor");
    }

    let ch_start = start_huddle(&app, ws, public_ch, actor(starter))
        .await
        .expect("start channel huddle");
    assert!(ch_start.created);
    let dm_start = start_huddle(&app, ws, dm_ch, actor(starter))
        .await
        .expect("start dm huddle");
    assert!(dm_start.created);

    let ch_record = huddle_record_message_id(&su, ch_start.huddle.id).await;
    let dm_record = huddle_record_message_id(&su, dm_start.huddle.id).await;

    // Exactly 1 `push_candidate` per huddle start (personal-channel `huddle_started` broadcast
    // events enqueue 0 push candidates).
    assert_eq!(count_push_candidates(&su, ws).await, 2);

    // Before dispatch: unread_count is already +1 from the record message; inbox and mentions +0.
    let read_before = |ch: Uuid, member: Uuid| {
        let app = app.clone();
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    let rows = list_read_state_projection(conn, ws, member).await?;
                    Ok(rows
                        .into_iter()
                        .find(|r| r.state.channel_id == ch)
                        .expect("channel projection"))
                })
            })
            .await
            .expect("list_read_state_projection")
        }
    };
    let ch_proj_before = read_before(public_ch, peer_one_phone).await;
    let dm_proj_before = read_before(dm_ch, dm_peer).await;
    assert_eq!(
        (
            ch_proj_before.state.unread_count,
            ch_proj_before.state.mention_count
        ),
        (1, 0)
    );
    assert_eq!(
        (
            dm_proj_before.state.unread_count,
            dm_proj_before.state.mention_count
        ),
        (1, 0)
    );

    let inbox_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM inbox_item WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("count inbox_item");
    assert_eq!(
        inbox_count, 0,
        "system huddle record adds 0 inbox items even in DM"
    );

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    let stats = make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");
    assert_eq!((stats.claimed, stats.dispatched), (2, 4), "{stats:?}");

    let sent = relay.sent();
    // Channel huddle: 1 push for peer_one_phone, 2 pushes (1 per phone) for peer_two_phones, 0 for starter.
    let ch_sent: Vec<_> = sent
        .iter()
        .filter(|d| d.message_id == ch_record.hyphenated().to_string())
        .collect();
    assert_eq!(ch_sent.len(), 3, "{ch_sent:?}");
    let ch_devices: BTreeSet<String> = ch_sent.iter().map(|d| d.device_id.clone()).collect();
    assert_eq!(
        ch_devices,
        BTreeSet::from([
            d1.hyphenated().to_string(),
            d2a.hyphenated().to_string(),
            d2b.hyphenated().to_string(),
        ])
    );

    // DM huddle: 1 push for dm_peer, 0 for starter, 0 `dm`/`channel_message`/`mention`.
    let dm_sent: Vec<_> = sent
        .iter()
        .filter(|d| d.message_id == dm_record.hyphenated().to_string())
        .collect();
    assert_eq!(dm_sent.len(), 1, "{dm_sent:?}");
    assert_eq!(dm_sent[0].device_id, d_dm.hyphenated().to_string());

    // Every dispatch carries `huddle_start` / `momo.message`, closed id-only key set, and zero content.
    let expected_keys: BTreeSet<&str> = BTreeSet::from([
        "schema",
        "server_id",
        "workspace_id",
        "device_id",
        "device_platform",
        "apns_token",
        "apns_env",
        "apns_topic",
        "collapse_id",
        "badge",
        "reason",
        "thread_id",
        "category",
        "channel_id",
        "message_id",
    ]);
    for d in &sent {
        assert_eq!(d.reason, "huddle_start");
        assert_eq!(d.category, "momo.message");
        assert!(d.approval_id.is_none());
        let expected_collapse = if d.channel_id == public_ch.hyphenated().to_string() {
            collapse_id(ch_record)
        } else {
            collapse_id(dm_record)
        };
        assert_eq!(d.collapse_id, expected_collapse);
        let value = serde_json::to_value(d).unwrap();
        let keys: BTreeSet<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, expected_keys, "closed id-only keys: {value}");
        let raw = value.to_string();
        for forbidden in [
            starter_name.as_str(),
            channel_name.as_str(),
            "secret-dm-room",
            "허들을 시작했습니다",
            "participant_ids",
            "display_name",
        ] {
            assert!(!raw.contains(forbidden), "leaked {forbidden}: {raw}");
        }
    }

    // Dispatch itself adds 0 to unread_count, mention_count, or inbox_item.
    let ch_proj_after = read_before(public_ch, peer_one_phone).await;
    let dm_proj_after = read_before(dm_ch, dm_peer).await;
    assert_eq!(
        (
            ch_proj_after.state.unread_count,
            ch_proj_after.state.mention_count
        ),
        (1, 0)
    );
    assert_eq!(
        (
            dm_proj_after.state.unread_count,
            dm_proj_after.state.mention_count
        ),
        (1, 0)
    );
    let inbox_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM inbox_item WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("count inbox_item after");
    assert_eq!(inbox_after, 0);
}

/// ADR-0206 증보 6: `channelAll`/`mentionHuman`/`dm` off keeps `huddleStart` at 1;
/// `huddleStart.desktop=false` keeps phone at 1; `huddleStart.phone=false` with all other kinds
/// on yields 0 in both channel and DM (never falls through to `dm`).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn huddle_start_kind_switch_is_independent_and_never_falls_back_to_dm() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "s").await;
    let others_off = seed_member(&su, ws, "human", "active", "Others Off", "oo").await;
    let desktop_off = seed_member(&su, ws, "human", "active", "Desktop Off", "do").await;
    let phone_off = seed_member(&su, ws, "human", "active", "Phone Off", "po").await;
    let control = seed_member(&su, ws, "human", "active", "Control", "ctrl").await;

    let d_others_off = seed_phone(&su, ws, others_off).await;
    let d_desktop_off = seed_phone(&su, ws, desktop_off).await;
    let d_phone_off = seed_phone(&su, ws, phone_off).await;
    let d_control = seed_phone(&su, ws, control).await;

    set_kinds(
        &su,
        ws,
        others_off,
        Some(json!({
            "channelAll": {"phone": false},
            "mentionHuman": {"phone": false},
            "dm": {"phone": false}
        })),
    )
    .await;
    set_kinds(
        &su,
        ws,
        desktop_off,
        Some(json!({"huddleStart": {"desktop": false}})),
    )
    .await;
    set_kinds(
        &su,
        ws,
        phone_off,
        Some(json!({
            "huddleStart": {"phone": false},
            "dm": {"phone": true},
            "channelAll": {"phone": true},
            "mentionHuman": {"phone": true}
        })),
    )
    .await;

    // Channel huddle shared by all four recipients.
    let ch = seed_channel(
        &su,
        ws,
        "public",
        "switches-room",
        &[starter, others_off, desktop_off, phone_off, control],
    )
    .await;
    // One 1:1 DM per condition.
    let dm_others_off = seed_channel(&su, ws, "dm", "dm-oo", &[starter, others_off]).await;
    let dm_desktop_off = seed_channel(&su, ws, "dm", "dm-do", &[starter, desktop_off]).await;
    let dm_phone_off = seed_channel(&su, ws, "dm", "dm-po", &[starter, phone_off]).await;

    for target_ch in [ch, dm_others_off, dm_desktop_off, dm_phone_off] {
        start_huddle(&app, ws, target_ch, actor(starter))
            .await
            .expect("start huddle");
    }

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    let stats = make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");
    assert_eq!(stats.claimed, 4);

    let sent = relay.sent();
    let for_ch = |channel_id: Uuid| -> Vec<&PushDispatch> {
        let cid = channel_id.hyphenated().to_string();
        sent.iter().filter(|d| d.channel_id == cid).collect()
    };

    // Channel: others_off, desktop_off, control receive 1 `huddle_start` each; phone_off receives 0.
    let ch_dispatches = for_ch(ch);
    assert_eq!(ch_dispatches.len(), 3, "{ch_dispatches:?}");
    let ch_devices: BTreeSet<String> = ch_dispatches.iter().map(|d| d.device_id.clone()).collect();
    assert_eq!(
        ch_devices,
        BTreeSet::from([
            d_others_off.hyphenated().to_string(),
            d_desktop_off.hyphenated().to_string(),
            d_control.hyphenated().to_string(),
        ])
    );
    assert!(!ch_devices.contains(&d_phone_off.hyphenated().to_string()));

    // DMs: others_off -> 1 `huddle_start`; desktop_off -> 1 `huddle_start`; phone_off -> 0 (no `dm`!).
    let dm_oo = for_ch(dm_others_off);
    assert_eq!(dm_oo.len(), 1);
    assert_eq!(dm_oo[0].reason, "huddle_start");

    let dm_do = for_ch(dm_desktop_off);
    assert_eq!(dm_do.len(), 1);
    assert_eq!(dm_do[0].reason, "huddle_start");

    let dm_po = for_ch(dm_phone_off);
    assert!(
        dm_po.is_empty(),
        "huddleStart.phone=false in DM must suppress with 0 dispatches (no dm fallback): {dm_po:?}"
    );
}

/// ADR-0206 증보 6 HN3: a `type='system'` message carrying `props.kind='huddle'` that is NOT
/// referenced by `huddle.record_message_id` never becomes `huddle_start` (0 in channel; today's
/// `dm` in DM, 0 `huddle_start`).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn unlinked_system_huddle_props_message_never_becomes_huddle_start() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "s").await;
    let peer = seed_member(&su, ws, "human", "active", "Peer", "p").await;
    seed_phone(&su, ws, peer).await;

    let ch = seed_channel(&su, ws, "public", "unlinked-ch", &[starter, peer]).await;
    let dm = seed_channel(&su, ws, "dm", "unlinked-dm", &[starter, peer]).await;
    let seq = AtomicI64::new(1);

    let insert_unlinked = |channel_id: Uuid| {
        let su = su.clone();
        let s = seq.fetch_add(1, Ordering::SeqCst);
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "INSERT INTO message \
                   (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, props) \
                 VALUES ($1, $2, $3, $3, 0, $4, 'system'::message_type, '허들을 시작했습니다', $5) \
                 RETURNING id",
            )
            .bind(ws)
            .bind(channel_id)
            .bind(s)
            .bind(starter)
            .bind(json!({
                "kind": "huddle",
                "v": 1,
                "huddle_id": Uuid::new_v4(),
                "state": "live",
                "started_by": starter,
            }))
            .fetch_one(&su)
            .await
            .expect("insert unlinked system huddle props message")
        }
    };

    let fake_ch_msg = insert_unlinked(ch).await;
    let fake_dm_msg = insert_unlinked(dm).await;

    // Positive control: a real huddle in a sibling channel gets 1 `huddle_start`.
    let real_ch = seed_channel(&su, ws, "public", "real-ch", &[starter, peer]).await;
    let real_start = start_huddle(&app, ws, real_ch, actor(starter))
        .await
        .expect("start real huddle");
    let real_msg = huddle_record_message_id(&su, real_start.huddle.id).await;

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");

    let sent = relay.sent();
    assert!(
        sent.iter()
            .all(|d| d.message_id != fake_ch_msg.hyphenated().to_string()),
        "unlinked channel system/huddle message sends nothing: {sent:?}"
    );
    let dm_for_fake: Vec<_> = sent
        .iter()
        .filter(|d| d.message_id == fake_dm_msg.hyphenated().to_string())
        .collect();
    assert_eq!(dm_for_fake.len(), 1, "unlinked DM message keeps today's dm");
    assert_eq!(
        dm_for_fake[0].reason, "dm",
        "unlinked DM message must never become huddle_start"
    );
    let real_dispatches: Vec<_> = sent
        .iter()
        .filter(|d| d.message_id == real_msg.hyphenated().to_string())
        .collect();
    assert_eq!(real_dispatches.len(), 1);
    assert_eq!(real_dispatches[0].reason, "huddle_start");
}

/// ADR-0206 증보 6: if the huddle already ended before its start candidate is first processed,
/// both channel and 1:1 DM send 0 pushes (no `dm` fallback).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn a_huddle_that_ended_before_first_judgment_sends_nothing_even_in_dm() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "s").await;
    let peer = seed_member(&su, ws, "human", "active", "Peer", "p").await;
    seed_phone(&su, ws, peer).await;

    let ended_ch = seed_channel(&su, ws, "public", "ended-ch", &[starter, peer]).await;
    let ended_dm = seed_channel(&su, ws, "dm", "ended-dm", &[starter, peer]).await;
    let live_ch = seed_channel(&su, ws, "public", "live-ch", &[starter, peer]).await;

    // Start and end both channel and DM huddles via the real lifecycle BEFORE draining.
    for target in [ended_ch, ended_dm] {
        let started = start_huddle(&app, ws, target, actor(starter))
            .await
            .expect("start");
        join_huddle(
            &app,
            ws,
            started.huddle.id,
            actor(starter),
            |_, _, _| Ok(()),
        )
        .await
        .expect("join");
        let left = leave_huddle(
            &app,
            ws,
            started.huddle.id,
            actor(starter),
            EditedFrameRefs::IncludeIfEnabled(true),
        )
        .await
        .expect("leave");
        assert!(left.ended, "last participant leaving closes the huddle");
    }

    // Positive control: a live huddle still receives 1 `huddle_start`.
    let live_start = start_huddle(&app, ws, live_ch, actor(starter))
        .await
        .expect("start live");
    let live_msg = huddle_record_message_id(&su, live_start.huddle.id).await;

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");

    let sent = relay.sent();
    assert_eq!(sent.len(), 1, "only the live huddle dispatches: {sent:?}");
    assert_eq!(sent[0].message_id, live_msg.hyphenated().to_string());
    assert_eq!(sent[0].reason, "huddle_start");
}

/// ADR-0206 증보 6: actively viewing the channel within the 30s window still delivers 1 push
/// for both channel and 1:1 DM huddles.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn viewing_the_channel_within_thirty_seconds_still_receives_huddle_start() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "s").await;
    let peer = seed_member(&su, ws, "human", "active", "Peer", "p").await;
    seed_phone(&su, ws, peer).await;

    let ch = seed_channel(&su, ws, "public", "viewing-ch", &[starter, peer]).await;
    let dm = seed_channel(&su, ws, "dm", "viewing-dm", &[starter, peer]).await;

    for target in [ch, dm] {
        // Advance the channel head and read cursor to seq 1 so `read_state`'s `last_read_seq > 0`
        // foreground-window guard is genuinely armed (seq 0 means "never read" in `judgment.rs`),
        // while the upcoming huddle record lands at seq 2.
        sqlx::query("UPDATE channel_seq SET last_seq = 1 WHERE channel_id = $1")
            .bind(target)
            .execute(&su)
            .await
            .expect("advance channel_seq before viewing seed");
        sqlx::query(
            "INSERT INTO channel_viewing (workspace_id, channel_id, member_id, seen_at) \
             VALUES ($1, $2, $3, now())",
        )
        .bind(ws)
        .bind(target)
        .bind(peer)
        .execute(&su)
        .await
        .expect("seed fresh channel_viewing");
        sqlx::query(
            "INSERT INTO read_state (workspace_id, channel_id, member_id, last_read_seq, last_read_at) \
             VALUES ($1, $2, $3, 1, now())",
        )
        .bind(ws)
        .bind(target)
        .bind(peer)
        .execute(&su)
        .await
        .expect("seed fresh read_state");
        start_huddle(&app, ws, target, actor(starter))
            .await
            .expect("start huddle");
    }

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    let stats = make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");
    assert_eq!((stats.claimed, stats.dispatched), (2, 2), "{stats:?}");
    let sent = relay.sent();
    assert_eq!(sent.len(), 2);
    assert!(sent.iter().all(|d| d.reason == "huddle_start"));
}

/// ADR-0206 증보 6: if the channel is archived (or the record message is soft-deleted) before
/// judgment, both channel and 1:1 DM send 0 pushes.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn archived_channel_or_deleted_record_before_judgment_sends_nothing() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "s").await;
    let peer = seed_member(&su, ws, "human", "active", "Peer", "p").await;
    seed_phone(&su, ws, peer).await;

    let archived_ch = seed_channel(&su, ws, "public", "arch-ch", &[starter, peer]).await;
    let archived_dm = seed_channel(&su, ws, "dm", "arch-dm", &[starter, peer]).await;
    let deleted_rec_ch = seed_channel(&su, ws, "public", "del-rec", &[starter, peer]).await;
    let live_ch = seed_channel(&su, ws, "public", "live-ok", &[starter, peer]).await;

    for target in [archived_ch, archived_dm] {
        start_huddle(&app, ws, target, actor(starter))
            .await
            .expect("start");
        sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
            .bind(target)
            .execute(&su)
            .await
            .expect("archive channel before judgment");
    }

    let del_start = start_huddle(&app, ws, deleted_rec_ch, actor(starter))
        .await
        .expect("start del-rec");
    let del_msg = huddle_record_message_id(&su, del_start.huddle.id).await;
    sqlx::query(
        "UPDATE message SET state = 'deleted'::message_state, body = NULL, deleted_at = now() \
          WHERE id = $1",
    )
    .bind(del_msg)
    .execute(&su)
    .await
    .expect("soft-delete record message");

    let live_start = start_huddle(&app, ws, live_ch, actor(starter))
        .await
        .expect("start live");
    let live_msg = huddle_record_message_id(&su, live_start.huddle.id).await;

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");

    let sent = relay.sent();
    assert_eq!(
        sent.len(),
        1,
        "only live unarchived channel sends: {sent:?}"
    );
    assert_eq!(sent[0].message_id, live_msg.hyphenated().to_string());
    assert_eq!(sent[0].reason, "huddle_start");
}

/// ADR-0206 증보 6 HN2: starter, private non-member, other workspace member, history-floored
/// member (`history_from_seq > record_seq`), departed member, suspended/deleted member, agent,
/// and member without an active push token all receive 0 — while an eligible member receives 1.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn audience_and_access_boundaries_exclude_ineligible_recipients_for_channel_and_dm() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;
    let other_ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "starter").await;
    let eligible = seed_member(&su, ws, "human", "active", "Eligible", "eligible").await;
    let outsider = seed_member(&su, ws, "human", "active", "Outsider", "outsider").await;
    let history_floored = seed_member(&su, ws, "human", "active", "Floored", "floored").await;
    let left_member = seed_member(&su, ws, "human", "active", "Left", "left").await;
    let suspended = seed_member(&su, ws, "human", "suspended", "Suspended", "susp").await;
    let deleted = seed_member(&su, ws, "human", "active", "Deleted", "del").await;
    let agent = seed_member(&su, ws, "agent", "active", "Bot", "bot").await;
    let no_token = seed_member(&su, ws, "human", "active", "NoToken", "notok").await;
    let invalid_token = seed_member(&su, ws, "human", "active", "InvalidTok", "invtok").await;
    let other_ws_peer = seed_member(&su, other_ws, "human", "active", "Foreign", "foreign").await;

    sqlx::query("UPDATE member SET deleted_at = now() WHERE id = $1")
        .bind(deleted)
        .execute(&su)
        .await
        .expect("mark deleted_at");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                            max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(eligible)
    .execute(&su)
    .await
    .expect("seed agent row");

    // Give every ineligible role (except no_token / invalid_token) an active phone token so the
    // ONLY reason they receive 0 is the eligibility gate under test.
    seed_phone(&su, ws, starter).await;
    let d_eligible = seed_phone(&su, ws, eligible).await;
    seed_phone(&su, ws, outsider).await;
    seed_phone(&su, ws, history_floored).await;
    seed_phone(&su, ws, left_member).await;
    seed_phone(&su, ws, suspended).await;
    seed_phone(&su, ws, deleted).await;
    seed_phone(&su, ws, agent).await;
    seed_invalidated_phone(&su, ws, invalid_token).await;
    seed_phone(&su, other_ws, other_ws_peer).await;

    let private_ch = seed_channel(
        &su,
        ws,
        "private",
        "priv-huddle",
        &[
            starter,
            eligible,
            history_floored,
            left_member,
            suspended,
            deleted,
            agent,
            no_token,
            invalid_token,
        ],
    )
    .await;

    // Mark left_member departed before start.
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(private_ch)
        .bind(left_member)
        .execute(&su)
        .await
        .expect("mark left_at");

    let ch_start = start_huddle(&app, ws, private_ch, actor(starter))
        .await
        .expect("start private channel huddle");
    let ch_rec = huddle_record_message_id(&su, ch_start.huddle.id).await;
    let ch_rec_seq: i64 = sqlx::query_scalar("SELECT seq FROM message WHERE id = $1")
        .bind(ch_rec)
        .fetch_one(&su)
        .await
        .expect("record seq");

    // Place history_floored's floor strictly above the record message seq.
    sqlx::query(
        "UPDATE membership SET history_from_seq = $3 WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(private_ch)
    .bind(history_floored)
    .bind(ch_rec_seq + 1)
    .execute(&su)
    .await
    .expect("set history_from_seq");

    // 1:1 DM variants: eligible peer, history-floored peer, departed peer, suspended peer,
    // deleted peer, agent peer, no-token peer.
    let dm_eligible = seed_channel(&su, ws, "dm", "dm-ok", &[starter, eligible]).await;
    let dm_floored = seed_channel(&su, ws, "dm", "dm-fl", &[starter, history_floored]).await;
    let dm_left = seed_channel(&su, ws, "dm", "dm-left", &[starter, left_member]).await;
    let dm_susp = seed_channel(&su, ws, "dm", "dm-susp", &[starter, suspended]).await;
    let dm_del = seed_channel(&su, ws, "dm", "dm-del", &[starter, deleted]).await;
    let dm_agent = seed_channel(&su, ws, "dm", "dm-bot", &[starter, agent]).await;
    let dm_notok = seed_channel(&su, ws, "dm", "dm-notok", &[starter, no_token]).await;

    // ADR-0241 D6 (#8175): nobody starts a huddle in a 1:1 whose other side is away or gone. So all of them are there when it
    // starts, and these three are not when its push is judged.
    sqlx::query("UPDATE member SET status = 'active', deleted_at = NULL WHERE id = ANY($1)")
        .bind(vec![suspended, deleted])
        .execute(&su)
        .await
        .expect("everybody is there");

    for dm_ch in [
        dm_eligible,
        dm_floored,
        dm_left,
        dm_susp,
        dm_del,
        dm_agent,
        dm_notok,
    ] {
        let started = start_huddle(&app, ws, dm_ch, actor(starter))
            .await
            .expect("start dm huddle");
        if dm_ch == dm_floored {
            let rec = huddle_record_message_id(&su, started.huddle.id).await;
            let rec_seq: i64 = sqlx::query_scalar("SELECT seq FROM message WHERE id = $1")
                .bind(rec)
                .fetch_one(&su)
                .await
                .expect("dm rec seq");
            sqlx::query(
                "UPDATE membership SET history_from_seq = $3 WHERE channel_id = $1 AND member_id = $2",
            )
            .bind(dm_floored)
            .bind(history_floored)
            .bind(rec_seq + 1)
            .execute(&su)
            .await
            .expect("set dm history_from_seq");
        }
    }
    for (sql, room_or_nobody, who) in [
        (
            "UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2",
            dm_left,
            left_member,
        ),
        (
            "UPDATE member SET status = 'suspended' WHERE id <> $1 AND id = $2",
            Uuid::nil(),
            suspended,
        ),
        (
            "UPDATE member SET deleted_at = now() WHERE id <> $1 AND id = $2",
            Uuid::nil(),
            deleted,
        ),
    ] {
        let gone = sqlx::query(sql)
            .bind(room_or_nobody)
            .bind(who)
            .execute(&su)
            .await
            .expect("they go");
        assert_eq!(gone.rows_affected(), 1, "{sql}");
    }

    focus_candidates(&su, &[ws, other_ws]).await;
    let relay = RecordingDispatcher::new();
    make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");

    let sent = relay.sent();
    assert_eq!(
        sent.len(),
        2,
        "only eligible receives 1 in private channel + 1 in eligible DM: {sent:?}"
    );
    for d in &sent {
        assert_eq!(d.reason, "huddle_start");
        assert_eq!(d.device_id, d_eligible.hyphenated().to_string());
    }
    let channels: BTreeSet<String> = sent.iter().map(|d| d.channel_id.clone()).collect();
    assert_eq!(
        channels,
        BTreeSet::from([
            private_ch.hyphenated().to_string(),
            dm_eligible.hyphenated().to_string(),
        ])
    );
}

/// ADR-0206 증보 6 HN2: indefinite mute -> 0, timed mute (even with `mention_overrides_mute=true`)
/// -> 0, expired mute -> 1, active DND pause (indefinite or future timed) -> 0, in both channel
/// and 1:1 DM.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn mute_and_pause_suppress_huddle_start_even_with_mention_exception_and_expired_mute_delivers(
) {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "s").await;
    let muted_forever = seed_member(&su, ws, "human", "active", "MutedEver", "me").await;
    let muted_with_exc = seed_member(&su, ws, "human", "active", "MutedExc", "mx").await;
    let mute_expired = seed_member(&su, ws, "human", "active", "MuteExp", "mxp").await;
    let paused_dnd = seed_member(&su, ws, "human", "active", "Paused", "pd").await;
    let paused_timed = seed_member(&su, ws, "human", "active", "PausedTimed", "pt").await;

    seed_phone(&su, ws, muted_forever).await;
    seed_phone(&su, ws, muted_with_exc).await;
    let d_expired = seed_phone(&su, ws, mute_expired).await;
    seed_phone(&su, ws, paused_dnd).await;
    seed_phone(&su, ws, paused_timed).await;

    // Mention exception on for `muted_with_exc` — must NOT bypass mute for `huddle_start`.
    sqlx::query(
        "INSERT INTO notification_rule (workspace_id, member_id, mention_overrides_mute) \
         VALUES ($1, $2, true)",
    )
    .bind(ws)
    .bind(muted_with_exc)
    .execute(&su)
    .await
    .expect("mention_overrides_mute");

    // Indefinite pause & timed future pause (`dnd = true` is the gate; `dnd_until` only applies
    // when `dnd = true`, per migration 090 and `momo_messaging::notification_rule::pause_in_force`).
    sqlx::query(
        "INSERT INTO notification_rule (workspace_id, member_id, dnd, dnd_until) \
         VALUES ($1, $2, true, NULL), ($1, $3, true, now() + interval '1 hour')",
    )
    .bind(ws)
    .bind(paused_dnd)
    .bind(paused_timed)
    .execute(&su)
    .await
    .expect("seed pauses");

    let ch = seed_channel(
        &su,
        ws,
        "public",
        "mute-pause-ch",
        &[
            starter,
            muted_forever,
            muted_with_exc,
            mute_expired,
            paused_dnd,
            paused_timed,
        ],
    )
    .await;
    let dm_forever = seed_channel(&su, ws, "dm", "dm-me", &[starter, muted_forever]).await;
    let dm_exc = seed_channel(&su, ws, "dm", "dm-mx", &[starter, muted_with_exc]).await;
    let dm_expired = seed_channel(&su, ws, "dm", "dm-mxp", &[starter, mute_expired]).await;
    let dm_paused = seed_channel(&su, ws, "dm", "dm-pd", &[starter, paused_dnd]).await;
    let dm_paused_timed = seed_channel(&su, ws, "dm", "dm-pt", &[starter, paused_timed]).await;

    // Apply mutes on both channel and DMs.
    for (target_ch, member, until_sql) in [
        (ch, muted_forever, "NULL"),
        (dm_forever, muted_forever, "NULL"),
        (ch, muted_with_exc, "now() + interval '1 hour'"),
        (dm_exc, muted_with_exc, "now() + interval '1 hour'"),
        (ch, mute_expired, "now() - interval '1 minute'"),
        (dm_expired, mute_expired, "now() - interval '1 minute'"),
    ] {
        sqlx::query(&format!(
            "INSERT INTO notification_pref (workspace_id, channel_id, member_id, muted_until) \
             VALUES ($1, $2, $3, {until_sql})"
        ))
        .bind(ws)
        .bind(target_ch)
        .bind(member)
        .execute(&su)
        .await
        .expect("seed notification_pref");
    }

    for target_ch in [
        ch,
        dm_forever,
        dm_exc,
        dm_expired,
        dm_paused,
        dm_paused_timed,
    ] {
        start_huddle(&app, ws, target_ch, actor(starter))
            .await
            .expect("start huddle");
    }

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");

    let sent = relay.sent();
    assert_eq!(
        sent.len(),
        2,
        "only expired-mute peer receives 1 in channel + 1 in DM: {sent:?}"
    );
    for d in &sent {
        assert_eq!(d.reason, "huddle_start");
        assert_eq!(d.device_id, d_expired.hyphenated().to_string());
    }
    let channels: BTreeSet<String> = sent.iter().map(|d| d.channel_id.clone()).collect();
    assert_eq!(
        channels,
        BTreeSet::from([
            ch.hyphenated().to_string(),
            dm_expired.hyphenated().to_string(),
        ])
    );
}

/// ADR-0206 증보 6 HN1: desktop active + 300s phone delay delivers `huddle_start` immediately
/// with `deferred == 0` and `activity_held == 0`, in both channel and 1:1 DM.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn active_desktop_with_300s_phone_delay_delivers_huddle_start_immediately() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "s").await;
    let peer = seed_member(&su, ws, "human", "active", "ActiveDesk", "ad").await;
    seed_phone(&su, ws, peer).await;

    sqlx::query(
        "INSERT INTO member_activity (workspace_id, member_id, seen_at) VALUES ($1, $2, now())",
    )
    .bind(ws)
    .bind(peer)
    .execute(&su)
    .await
    .expect("seed active desktop");
    sqlx::query(
        "INSERT INTO notification_rule (workspace_id, member_id, phone_delay_secs) \
         VALUES ($1, $2, 300)",
    )
    .bind(ws)
    .bind(peer)
    .execute(&su)
    .await
    .expect("set 300s phone delay");

    let ch = seed_channel(&su, ws, "public", "delay-ch", &[starter, peer]).await;
    let dm = seed_channel(&su, ws, "dm", "delay-dm", &[starter, peer]).await;

    start_huddle(&app, ws, ch, actor(starter))
        .await
        .expect("start ch");
    start_huddle(&app, ws, dm, actor(starter))
        .await
        .expect("start dm");

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    let stats = make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain");
    assert_eq!(
        (
            stats.claimed,
            stats.dispatched,
            stats.deferred,
            stats.activity_held
        ),
        (2, 2, 0, 0),
        "huddle_start must never be delayed by desktop activity: {stats:?}"
    );
    let sent = relay.sent();
    assert_eq!(sent.len(), 2);
    assert!(sent.iter().all(|d| d.reason == "huddle_start"));
}

/// ADR-0206 증보 6 HN3: concurrent start + start retry + post-settlement candidate redelivery
/// total 1 push per channel/DM; subsequent join, leave, and huddle-end record edit add 0 pushes
/// and 0 push candidates.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn concurrent_start_retry_redelivery_and_lifecycle_transitions_produce_exactly_one_push() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let starter = seed_member(&su, ws, "human", "active", "Starter", "s").await;
    let peer = seed_member(&su, ws, "human", "active", "Peer", "p").await;
    seed_phone(&su, ws, peer).await;

    let ch = seed_channel(&su, ws, "public", "race-ch", &[starter, peer]).await;
    let dm = seed_channel(&su, ws, "dm", "race-dm", &[starter, peer]).await;

    let mut huddle_ids = Vec::new();
    for target_ch in [ch, dm] {
        // Concurrent start + sequential retry.
        let (r1, r2) = tokio::join!(
            start_huddle(&app, ws, target_ch, actor(starter)),
            start_huddle(&app, ws, target_ch, actor(starter)),
        );
        let o1 = r1.expect("start 1");
        let o2 = r2.expect("start 2");
        let o3 = start_huddle(&app, ws, target_ch, actor(starter))
            .await
            .expect("retry start");
        assert_eq!(o1.huddle.id, o2.huddle.id);
        assert_eq!(o1.huddle.id, o3.huddle.id);
        assert_eq!(
            usize::from(o1.created) + usize::from(o2.created) + usize::from(o3.created),
            1,
            "exactly one transaction creates the huddle"
        );
        huddle_ids.push(o1.huddle.id);
    }

    assert_eq!(count_push_candidates(&su, ws).await, 2);

    focus_candidates(&su, &[ws]).await;
    let relay = RecordingDispatcher::new();
    let first = make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain 1");
    assert_eq!((first.claimed, first.dispatched), (2, 2), "{first:?}");
    assert_eq!(relay.sent().len(), 2);

    // Simulate candidate redelivery after settlement.
    sqlx::query(
        "UPDATE outbox SET status = 'pending', available_at = now() \
          WHERE workspace_id = $1 AND kind = 'push_candidate'",
    )
    .bind(ws)
    .execute(&su)
    .await
    .expect("redeliver settled candidates");

    relay.clear();
    let redelivery = make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain redelivery");
    assert_eq!(
        (
            redelivery.claimed,
            redelivery.dispatched,
            redelivery.skipped_already_settled
        ),
        (2, 0, 2),
        "already-settled candidates must skip dispatch: {redelivery:?}"
    );
    assert!(relay.sent().is_empty());

    // Join (starter + peer), leave (peer), leave (starter -> ends huddle + edits record message).
    for huddle_id in huddle_ids {
        join_huddle(&app, ws, huddle_id, actor(starter), |_, _, _| Ok(()))
            .await
            .expect("starter join");
        join_huddle(&app, ws, huddle_id, actor(peer), |_, _, _| Ok(()))
            .await
            .expect("peer join");
        let peer_left = leave_huddle(
            &app,
            ws,
            huddle_id,
            actor(peer),
            EditedFrameRefs::IncludeIfEnabled(true),
        )
        .await
        .expect("peer leave");
        assert!(!peer_left.ended);
        let starter_left = leave_huddle(
            &app,
            ws,
            huddle_id,
            actor(starter),
            EditedFrameRefs::IncludeIfEnabled(true),
        )
        .await
        .expect("starter leave");
        assert!(starter_left.ended);
    }

    // Still exactly 2 push_candidate rows total (0 added by join/leave/end), and draining finds 0.
    assert_eq!(count_push_candidates(&su, ws).await, 2);
    let after = make_drain(&notifier, relay.clone())
        .drain_once(32)
        .await
        .expect("drain after lifecycle");
    assert_eq!((after.claimed, after.dispatched), (0, 0), "{after:?}");
    assert!(relay.sent().is_empty());
}

/// ADR-0206 증보 6 HN1·HN4·HN7: signed `huddle_start` dispatch passes the REAL `momo-push-relay`
/// router and yields an APNs payload with static body `"새 알림"`, category `"momo.message"`,
/// reason `"huddle_start"`, and zero conversation content.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + runtime roles"]
async fn the_real_relay_accepts_huddle_start_and_speaks_the_static_message_body() {
    let _guard = drain_test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let notifier = momo_notifier_pool().await;
    let ws = seed_workspace(&su).await;

    let secret_name = format!("NO-LEAK-NAME-{}", Uuid::new_v4().simple());
    let secret_room = format!("no-leak-room-{}", &Uuid::new_v4().simple().to_string()[..8]);
    let starter = seed_member(&su, ws, "human", "active", &secret_name, "starter").await;
    let peer = seed_member(&su, ws, "human", "active", "Peer", "peer").await;
    seed_phone(&su, ws, peer).await;
    let ch = seed_channel(&su, ws, "public", &secret_room, &[starter, peer]).await;

    let (relay_url, seed, capture) = spawn_real_relay().await;
    let started = start_huddle(&app, ws, ch, actor(starter))
        .await
        .expect("start huddle");
    let record_id = huddle_record_message_id(&su, started.huddle.id).await;

    focus_candidates(&su, &[ws]).await;
    let dispatcher = Arc::new(
        RelayHttpDispatcher::new(relay_url, "momo-local", Some(seed))
            .expect("build RelayHttpDispatcher"),
    );
    let stats = make_drain(&notifier, dispatcher)
        .drain_once(16)
        .await
        .expect("drain through real relay");
    assert_eq!((stats.claimed, stats.dispatched), (1, 1), "{stats:?}");

    let captured = std::fs::read_to_string(&capture).expect("read stub APNs capture");
    let line: Value = serde_json::from_str(captured.lines().next().expect("one APNs line"))
        .expect("parse APNs capture JSON");
    assert_eq!(line["aps"]["alert"]["title"], "oort");
    assert_eq!(line["aps"]["alert"]["body"], "새 알림");
    assert_eq!(line["aps"]["category"], "momo.message");
    assert_eq!(line["aps"]["sound"], "default");
    assert_eq!(line["momo"]["reason"], "huddle_start");
    assert_eq!(line["momo"]["channel_id"], ch.hyphenated().to_string());
    assert_eq!(
        line["momo"]["message_id"],
        record_id.hyphenated().to_string()
    );
    let text = line.to_string();
    for forbidden in [
        secret_name.as_str(),
        secret_room.as_str(),
        "허들을 시작했습니다",
        "participant_ids",
    ] {
        assert!(!text.contains(forbidden), "leaked {forbidden}: {text}");
    }
    std::fs::remove_file(&capture).ok();
}
