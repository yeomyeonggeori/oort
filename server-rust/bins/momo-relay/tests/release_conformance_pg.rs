//! A member who stops being in a room stops receiving it live (ADR-0221 D9 후속 서버-4, #5393).
//!
//! Real PostgreSQL and the real write paths; the broker is a recorder that keeps the ORDER of the
//! calls it gets, because the order is the property. `#[ignore]`: needs `DATABASE_URL` to a
//! pgvector/pg18 superuser DB.
//!
//! | test | goes red when |
//! |---|---|
//! | `frames_before_the_leave_go_out_then_the_release_then_the_rest` | the claim stops reading `held`, or the release stops waiting for `before`, or an agent who left is dropped from the rails |
//! | `a_frame_with_a_lower_id_that_commits_after_the_leave_waits` | the hold compares ids instead of the `before` list |
//! | `a_failing_release_holds_only_its_room_and_never_gives_up` | a release is settled `failed`, or a frame overtakes it |
//! | `a_release_the_broker_refuses_both_ways_still_holds_its_room` | a refused fallback is settled as done |
//! | `a_broker_that_never_answers_a_release_does_not_stall_other_workspaces` | a release waits as long as a frame, or a turn goes on after one failed |
//! | `a_relay_that_dies_mid_release_leaves_the_room_held` | the claim flips a release to `processing` |
//! | `the_release_runs_twice_and_spares_a_member_who_is_back` | the second pass or the membership read is dropped |
//! | `leaving_the_workspace_ends_the_connections_and_holds_every_room` | the workspace path releases nothing, or not per room |
//! | `leaving_the_workspace_from_no_room_still_ends_the_connections` | a member in no room gets no release row |

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use momo_db::sqlx::{self, PgPool};
use momo_db::with_tenant_tx;
use momo_messaging::{
    cent_channel, create_channel, send_message, ChannelKind, NewChannel, NewMessage,
};
use momo_relay::{CentrifugoClient, Relay, RelayConfig};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_relay_pool, superuser_pool,
    test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// the recorder
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Broker {
    calls: Arc<Mutex<Vec<(&'static str, Value)>>>,
    /// What `/batch` (unsubscribe) answers; `None` = success.
    unsubscribe_status: Arc<Mutex<Option<StatusCode>>>,
    disconnect_status: Arc<Mutex<Option<StatusCode>>>,
    /// `/batch` takes the request and never answers.
    unsubscribe_hangs: Arc<AtomicBool>,
}

impl Broker {
    async fn start() -> (Broker, String) {
        let broker = Broker::default();
        let app = Router::new()
            .route(
                "/api/publish",
                post(
                    |State(b): State<Broker>, Json(body): Json<Value>| async move {
                        b.calls.lock().unwrap().push(("publish", body));
                        Json(json!({"result": {}}))
                    },
                ),
            )
            .route(
                "/api/batch",
                post(
                    |State(b): State<Broker>, Json(body): Json<Value>| async move {
                        if b.unsubscribe_hangs.load(Ordering::SeqCst) {
                            std::future::pending::<()>().await;
                        }
                        if let Some(status) = *b.unsubscribe_status.lock().unwrap() {
                            return (status, Json(json!({})));
                        }
                        let commands = body["commands"].as_array().map_or(0, Vec::len);
                        b.calls.lock().unwrap().push(("unsubscribe", body));
                        let replies = vec![json!({"unsubscribe": {}}); commands];
                        (StatusCode::OK, Json(json!({ "replies": replies })))
                    },
                ),
            )
            .route(
                "/api/disconnect",
                post(
                    |State(b): State<Broker>, Json(body): Json<Value>| async move {
                        if let Some(status) = *b.disconnect_status.lock().unwrap() {
                            return (status, Json(json!({})));
                        }
                        b.calls.lock().unwrap().push(("disconnect", body));
                        (StatusCode::OK, Json(json!({"result": {}})))
                    },
                ),
            )
            .with_state(broker.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("address");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (broker, format!("http://{address}/api"))
    }

    /// The calls as short words: `publish <body>` for a message, `unsubscribe`, `disconnect`.
    fn story(&self) -> Vec<String> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|(call, body)| match *call {
                "publish" => format!(
                    "publish {}",
                    body["data"]["payload"]["body"]
                        .as_str()
                        .or(body["data"]["type"].as_str())
                        .unwrap_or("?")
                ),
                other => other.to_string(),
            })
            .collect()
    }

    fn last(&self, call: &str) -> Value {
        let calls = self.calls.lock().unwrap();
        let found = calls.iter().rev().find(|(name, _)| *name == call);
        found.map(|(_, body)| body.clone()).expect("the call")
    }

    fn answer_unsubscribe_with(&self, status: Option<StatusCode>) {
        *self.unsubscribe_status.lock().unwrap() = status;
    }
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct World {
    su: PgPool,
    app: PgPool,
    ws: Uuid,
    owner: Uuid,
    leaver: Uuid,
    room: Uuid,
    broker: Broker,
    relay: Relay,
}

async fn member(su: &PgPool, ws: Uuid, kind: &str, role: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, $3::member_kind, $4, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role) \
         ON CONFLICT (workspace_id, member_id) DO UPDATE SET role = EXCLUDED.role",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    id
}

async fn seat(su: &PgPool, ws: Uuid, room: Uuid, who: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL",
    )
    .bind(ws)
    .bind(room)
    .bind(who)
    .execute(su)
    .await
    .expect("seat");
}

impl World {
    async fn new() -> World {
        World::with_batch(64).await
    }

    async fn with_batch(claim_batch_size: i64) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        // The claim is global: rows other tests left behind are not this test's.
        sqlx::query(
            "UPDATE outbox SET status = 'done', processed_at = now() \
              WHERE kind = 'broadcast' AND status IN ('pending', 'processing')",
        )
        .execute(&su)
        .await
        .expect("settle leftovers");
        let ws = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(ws)
            .bind(ws.to_string())
            .execute(&su)
            .await
            .expect("seed workspace");
        let owner = member(&su, ws, "human", "owner").await;
        let leaver = member(&su, ws, "human", "member").await;
        let app = momo_app_pool().await;
        let (broker, api_url) = Broker::start().await;
        let mut config = RelayConfig::for_target(database_url(), &api_url, "k");
        config.claim_batch_size = claim_batch_size;
        let relay = Relay::new(
            momo_relay_pool().await,
            CentrifugoClient::new(&api_url, "k").expect("client"),
            config,
        );
        let mut world = World {
            su,
            app,
            ws,
            owner,
            leaver,
            room: Uuid::nil(),
            broker,
            relay,
        };
        world.room = world.private_room().await;
        world
    }

    async fn private_room(&self) -> Uuid {
        let room = create_channel(
            &self.app,
            self.ws,
            NewChannel {
                kind: ChannelKind::Private,
                name: format!("release-{}", Uuid::new_v4()),
                topic: None,
                created_by: self.owner,
            },
        )
        .await
        .expect("create room")
        .id;
        seat(&self.su, self.ws, room, self.leaver).await;
        room
    }

    async fn say(&self, room: Uuid, body: &str) {
        send_message(&self.app, self.ws, NewMessage::text(room, self.owner, body))
            .await
            .expect("send");
    }

    /// `DELETE …/channels/{ch}/members/me`'s write for a private channel.
    async fn leave(&self) {
        let (ws, room, who) = (self.ws, self.room, self.leaver);
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move { momo_settings::leave_channel_in_tx(conn, ws, room, who).await })
        })
        .await
        .expect("tx")
        .expect("leave");
    }

    async fn drain(&self) -> momo_relay::DrainStats {
        self.relay.drain_to_empty().await
    }

    /// Make every waiting row due now (skips backoff, lease and the second pass's delay).
    async fn time_passes(&self) {
        sqlx::query(
            "UPDATE outbox SET available_at = now() \
              WHERE workspace_id = $1 AND status = 'pending'",
        )
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("time passes");
    }

    /// (method, status, last_error) of the workspace's release rows.
    async fn releases(&self) -> Vec<(String, String, Option<String>)> {
        sqlx::query_as(
            "SELECT method, status::text, last_error FROM outbox \
              WHERE workspace_id = $1 AND method LIKE 'unsubscribe%' ORDER BY id",
        )
        .bind(self.ws)
        .fetch_all(&self.su)
        .await
        .expect("read releases")
    }
}

fn upper(id: Uuid) -> String {
    id.to_string().to_uppercase()
}

// ---------------------------------------------------------------------------
// the order
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn frames_before_the_leave_go_out_then_the_release_then_the_rest() {
    let _guard = test_lock().await;
    // One row per claim: a release that did not wait would overtake `before 2`.
    let w = World::with_batch(1).await;
    // One agent is seated, one was removed: its progress rail may still be open.
    let mut agents = [
        member(&w.su, w.ws, "agent", "member").await,
        member(&w.su, w.ws, "agent", "member").await,
    ];
    for agent in agents {
        seat(&w.su, w.ws, w.room, agent).await;
    }
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(w.room)
        .bind(agents[0])
        .execute(&w.su)
        .await
        .expect("remove one agent");
    agents.sort();
    w.say(w.room, "before 1").await;
    w.say(w.room, "before 2").await;
    w.leave().await;
    w.say(w.room, "after").await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        [
            "publish before 1",
            "publish before 2",
            "unsubscribe",
            "publish after",
        ]
    );
    let room = format!("ws{}.{}", upper(w.ws), upper(w.room));
    let user = upper(w.leaver);
    assert_eq!(
        w.broker.last("unsubscribe"),
        json!({"commands": [
            {"unsubscribe": {"user": user, "channel": format!("ch:{room}")}},
            {"unsubscribe": {"user": user, "channel": format!("typing:{room}")}},
            {"unsubscribe": {"user": user, "channel": format!("presence:{room}")}},
            {"unsubscribe": {"user": user, "channel": format!("agent:{room}.{}", upper(agents[0]))}},
            {"unsubscribe": {"user": user, "channel": format!("agent:{room}.{}", upper(agents[1]))}},
        ]})
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_frame_with_a_lower_id_that_commits_after_the_leave_waits() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let mut slow = w.su.begin().await.expect("begin");
    let slow_id: i64 = sqlx::query_scalar(
        "INSERT INTO outbox (workspace_id, kind, method, payload, partition_key) \
         VALUES ($1, 'broadcast', 'publish', $2, $3) RETURNING id",
    )
    .bind(w.ws)
    .bind(json!({
        "channel": cent_channel(w.ws, w.room),
        "data": {"type": "message.edited", "v": 1, "ts": 1, "payload": {}},
    }))
    .bind(w.room)
    .fetch_one(&mut *slow)
    .await
    .expect("slow frame");
    w.leave().await;
    slow.commit().await.expect("commit after the leave");
    let release_id: i64 = sqlx::query_scalar(
        "SELECT id FROM outbox WHERE workspace_id = $1 AND method = 'unsubscribe'",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("release");
    assert!(slow_id < release_id, "the case under test");

    w.drain().await;
    assert_eq!(w.broker.story(), ["unsubscribe", "publish message.edited"]);
}

// ---------------------------------------------------------------------------
// failure
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_failing_release_holds_only_its_room_and_never_gives_up() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let other = w.private_room().await;
    w.broker
        .answer_unsubscribe_with(Some(StatusCode::INTERNAL_SERVER_ERROR));
    w.leave().await;
    w.say(w.room, "secret").await;
    // The room's agent progress is held too, though its rows are partitioned by the agent.
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO outbox (workspace_id, kind, method, payload, partition_key) \
         VALUES ($1, 'broadcast', 'publish', $2, $3)",
    )
    .bind(w.ws)
    .bind(json!({
        "channel": format!("agent:ws{}.{}.{}", upper(w.ws), upper(w.room), upper(agent)),
        "data": {"type": "agent.partial", "v": 1, "ts": 1, "payload": {}},
    }))
    .bind(agent)
    .execute(&w.su)
    .await
    .expect("progress frame");
    w.say(other, "elsewhere").await;
    for _ in 0..12 {
        w.drain().await;
        w.time_passes().await;
    }
    assert_eq!(w.broker.story(), ["publish elsewhere"]);
    let releases = w.releases().await;
    assert_eq!(releases.len(), 1);
    assert_eq!(
        (releases[0].0.as_str(), releases[0].1.as_str()),
        ("unsubscribe", "pending"),
        "past max_attempts (8) and still queued"
    );
    // What an operator sees: the relay's own heartbeat is degraded while a release is stuck.
    let beat = w.relay.beat_heartbeat_once().await.expect("beat");
    assert_eq!(beat.status, momo_db::HeartbeatStatus::Degraded);

    w.broker.answer_unsubscribe_with(None);
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        [
            "publish elsewhere",
            "unsubscribe",
            "publish secret",
            "publish agent.partial"
        ]
    );

    // A refusal (not an outage) falls back to ending the connections, and the room moves on.
    seat(&w.su, w.ws, w.room, w.leaver).await;
    w.time_passes().await;
    w.drain().await;
    w.broker
        .answer_unsubscribe_with(Some(StatusCode::NOT_FOUND));
    w.leave().await;
    w.say(w.room, "later").await;
    w.drain().await;
    let story = w.broker.story();
    assert_eq!(story[story.len() - 2..], ["disconnect", "publish later"]);
    let code = w.broker.last("disconnect")["disconnect"]["code"]
        .as_u64()
        .expect("a code");
    assert!((4000..4500).contains(&code), "clients come back: {code}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_release_the_broker_refuses_both_ways_still_holds_its_room() {
    let _guard = test_lock().await;
    let w = World::new().await;
    *w.broker.disconnect_status.lock().unwrap() = Some(StatusCode::NOT_FOUND);
    w.broker
        .answer_unsubscribe_with(Some(StatusCode::NOT_FOUND));
    w.leave().await;
    w.say(w.room, "secret").await;
    for _ in 0..3 {
        w.drain().await;
        w.time_passes().await;
    }
    assert!(w.broker.story().is_empty(), "{:?}", w.broker.story());
    let releases = w.releases().await;
    assert_eq!(
        (releases[0].0.as_str(), releases[0].1.as_str()),
        ("unsubscribe", "pending")
    );
    *w.broker.disconnect_status.lock().unwrap() = None;
    w.drain().await;
    assert_eq!(w.broker.story(), ["disconnect", "publish secret"]);
}

/// Releases share the frames' loop. Three rooms' releases hang at once; messages in another
/// workspace must keep going out between the tries.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_broker_that_never_answers_a_release_does_not_stall_other_workspaces() {
    let _guard = test_lock().await;
    let elsewhere = World::new().await;
    let mut w = World::new().await;
    w.broker.unsubscribe_hangs.store(true, Ordering::SeqCst);
    for _ in 0..3 {
        w.leave().await;
        w.room = w.private_room().await;
    }
    let messages = async {
        let mut slowest = Duration::ZERO;
        for n in 0..6 {
            // Into the middle of a hanging call.
            tokio::time::sleep(Duration::from_millis(300)).await;
            let body = format!("elsewhere {n}");
            elsewhere.say(elsewhere.room, &body).await;
            let sent = Instant::now();
            while !w.broker.story().contains(&format!("publish {body}")) {
                assert!(sent.elapsed() < Duration::from_secs(15), "never published");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            slowest = slowest.max(sent.elapsed());
        }
        slowest
    };
    let slowest = tokio::select! {
        () = w.relay.run(std::future::pending()) => unreachable!("runs until told to stop"),
        slowest = messages => slowest,
    };
    println!("slowest message in another workspace: {slowest:?}");
    assert!(
        slowest < Duration::from_secs(3),
        "one hanging call (2 s) at most, not one per release: {slowest:?}"
    );
    assert!(
        w.releases().await.iter().all(|row| row.1 == "pending"),
        "none of them was given up"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_relay_that_dies_mid_release_leaves_the_room_held() {
    let _guard = test_lock().await;
    let w = World::new().await;
    w.leave().await;
    w.say(w.room, "after").await;
    let claimed = momo_outbox::claim_release_batch(w.relay.pool(), 10)
        .await
        .expect("claim");
    assert_eq!(claimed.len(), 1, "a relay took the release and died");
    w.drain().await;
    assert!(w.broker.story().is_empty(), "{:?}", w.broker.story());
    w.time_passes().await; // the lease runs out
    w.drain().await;
    assert_eq!(w.broker.story(), ["unsubscribe", "publish after"]);
}

// ---------------------------------------------------------------------------
// the second pass, a return, the workspace
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn the_release_runs_twice_and_spares_a_member_who_is_back() {
    let _guard = test_lock().await;
    let w = World::new().await;
    w.leave().await;
    w.drain().await;
    assert_eq!(w.releases().await[0].0, "unsubscribe.recheck");
    w.say(w.room, "meanwhile").await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        ["unsubscribe", "publish meanwhile"],
        "the second pass is not due yet and holds nothing"
    );
    w.time_passes().await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        ["unsubscribe", "publish meanwhile", "unsubscribe"]
    );
    assert_eq!(w.releases().await[0].1, "done");

    seat(&w.su, w.ws, w.room, w.leaver).await;
    w.leave().await;
    seat(&w.su, w.ws, w.room, w.leaver).await;
    let calls = w.broker.story().len();
    w.drain().await;
    assert_eq!(w.broker.story().len(), calls, "back before the release ran");
    assert_eq!(
        w.releases().await[1],
        (
            "unsubscribe".into(),
            "done".into(),
            Some("member is back".into())
        )
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn leaving_the_workspace_ends_the_connections_and_holds_every_room() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let second = w.private_room().await;
    w.say(w.room, "before").await;
    let (ws, who) = (w.ws, w.leaver);
    with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(
            async move { momo_settings::terminate_workspace_membership_in_tx(conn, ws, who).await },
        )
    })
    .await
    .expect("terminate");
    w.say(w.room, "after").await;
    w.say(second, "after 2").await;
    w.drain().await;
    let story = w.broker.story();
    let at = |what: &str| {
        story
            .iter()
            .position(|call| call == what)
            .unwrap_or_else(|| panic!("{what} in {story:?}"))
    };
    let disconnects: Vec<usize> = story
        .iter()
        .enumerate()
        .filter(|(_, call)| *call == "disconnect")
        .map(|(at, _)| at)
        .collect();
    assert_eq!(disconnects.len(), 2, "one per room: {story:?}");
    assert!(at("publish before") < disconnects[0], "{story:?}");
    assert!(disconnects[0] < at("publish after"), "{story:?}");
    assert!(disconnects[0] < at("publish after 2"), "{story:?}");
    assert_eq!(
        w.broker.last("disconnect"),
        json!({"user": upper(w.leaver)}),
        "no code: the broker's own closes for good"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn leaving_the_workspace_from_no_room_still_ends_the_connections() {
    let _guard = test_lock().await;
    let w = World::new().await;
    w.leave().await;
    w.drain().await;
    let (ws, who) = (w.ws, w.leaver);
    with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(
            async move { momo_settings::terminate_workspace_membership_in_tx(conn, ws, who).await },
        )
    })
    .await
    .expect("terminate");
    w.drain().await;
    assert_eq!(w.broker.story(), ["unsubscribe", "disconnect"]);
    assert_eq!(
        w.broker.last("disconnect"),
        json!({"user": upper(w.leaver)})
    );
}
