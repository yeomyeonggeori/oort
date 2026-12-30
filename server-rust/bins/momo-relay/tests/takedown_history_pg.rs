//! A message that is taken down is taken out of the broker's history as well (ADR-0241 D7 · §10, #8175).
//!
//! Real PostgreSQL and the real write paths. The broker is a recorder that also keeps a history per channel, as the real
//! one does, so a test asks what is left there and not only what was called. `#[ignore]`: needs `DATABASE_URL` to a
//! pgvector/pg18 superuser DB.
//!
//! | test | goes red when |
//! |---|---|
//! | `the_room_is_emptied_before_the_takedown_is_announced` | the frame goes out first, or nothing is emptied, or it is emptied twice |
//! | `a_takedown_that_empties_nothing_waits_and_never_gives_up` | an unread answer counts as success, or the row is settled `failed` |
//! | `an_announcement_that_does_not_get_through_never_gives_up` | the attempts spent on emptying are held against the frame |
//! | `a_broker_without_a_history_does_not_hold_a_takedown` | 「not available」 is read as a failure |
//! | `a_broker_that_never_answers_does_not_stall_the_other_rooms` | emptying waits as long as a frame |
//! | `a_relay_that_dies_with_a_takedown_in_hand_leaves_it_waiting` | the claim flips a takedown to `processing` |
//! | `a_frame_that_lands_after_the_takedown_is_emptied_again` | a sent frame is settled without looking for a later takedown |
//! | `a_frame_that_landed_late_waits_until_it_is_emptied` | a sent frame is settled although the room could not be emptied after it, or it gives up |
//! | `nothing_is_sent_of_a_message_that_is_gone` | the look before sending is dropped |
//! | `nothing_is_sent_of_a_run_whose_call_or_answer_is_gone` | only the reason a run ended for is looked at, and not the messages it repeats |
//! | `the_rails_of_the_agents_it_had_to_do_with_are_emptied_too` | the author's or the called agents' rails are left out |
//! | `a_takedown_empties_rails_of_its_own_workspace_only` | a rail is built from what the frame says instead of from its row |
//! | `a_room_with_a_read_floor_is_emptied_whoever_hears_of_it` | the audience is asked before the room is emptied |

use std::collections::BTreeMap;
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
    cent_channel, create_channel, delete_message_in_tx, edit_message_in_tx,
    open_direct_message_in_tx, raise_history_floor_in_tx, read_state_channel, send_message,
    set_pin_in_tx, take_down_message_in_tx, ChannelKind, EditedFrameRefs, NewChannel, NewMessage,
    OpenedDirectMessage, PinAction,
};
use momo_outbox::{claim_broadcast_batch, emit_outbox, OutboxKind};
use momo_relay::{CentrifugoClient, DrainStats, Relay, RelayConfig};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_relay_pool, superuser_pool,
    test_lock,
};
use serde_json::{json, Value};
use tokio::sync::Notify;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// the broker
// ---------------------------------------------------------------------------

/// A publish that waits at the broker until the test lets it through.
#[derive(Clone)]
struct Gate {
    text: String,
    arrived: Arc<Notify>,
    open: Arc<Notify>,
}

#[derive(Clone, Default)]
struct Broker {
    /// `publish <type>` and `empty <channel>`, in the order they took effect.
    story: Arc<Mutex<Vec<String>>>,
    /// Everything that was ever sent, whether or not it is still kept.
    sent: Arc<Mutex<Vec<Value>>>,
    kept: Arc<Mutex<BTreeMap<String, Vec<Value>>>>,
    /// What `/history_remove` answers instead of removing.
    remove_answer: Arc<Mutex<Option<(StatusCode, Value)>>>,
    remove_hangs: Arc<AtomicBool>,
    /// What `/publish` answers instead of publishing.
    publish_status: Arc<Mutex<Option<StatusCode>>>,
    gate: Arc<Mutex<Option<Gate>>>,
}

impl Broker {
    async fn start() -> (Broker, String) {
        let broker = Broker::default();
        let app = Router::new()
            .route("/api/publish", post(publish))
            .route("/api/broadcast", post(broadcast))
            .route("/api/history_remove", post(history_remove))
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

    fn story(&self) -> Vec<String> {
        self.story.lock().unwrap().clone()
    }

    fn forget_the_story(&self) {
        self.story.lock().unwrap().clear();
        self.sent.lock().unwrap().clear();
    }

    /// The channels whose history still holds `words`.
    fn holding(&self, words: &str) -> Vec<String> {
        let kept = self.kept.lock().unwrap();
        kept.iter()
            .filter(|(_, frames)| frames.iter().any(|frame| frame.to_string().contains(words)))
            .map(|(channel, _)| channel.clone())
            .collect()
    }

    fn was_sent(&self, words: &str) -> bool {
        let sent = self.sent.lock().unwrap();
        sent.iter().any(|frame| frame.to_string().contains(words))
    }

    fn answer_removals_with(&self, answer: Option<(StatusCode, Value)>) {
        *self.remove_answer.lock().unwrap() = answer;
    }

    fn answer_publishes_with(&self, status: Option<StatusCode>) {
        *self.publish_status.lock().unwrap() = status;
    }

    fn hold_publishes_of(&self, text: &str) -> Gate {
        let gate = Gate {
            text: text.to_string(),
            arrived: Arc::new(Notify::new()),
            open: Arc::new(Notify::new()),
        };
        *self.gate.lock().unwrap() = Some(gate.clone());
        gate
    }

    fn keep(&self, channel: &str, data: &Value) {
        let kind = data["type"].as_str().unwrap_or("?");
        self.story.lock().unwrap().push(format!("publish {kind}"));
        self.sent.lock().unwrap().push(data.clone());
        self.kept
            .lock()
            .unwrap()
            .entry(channel.to_string())
            .or_default()
            .push(data.clone());
    }
}

async fn publish(State(b): State<Broker>, Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
    let gate = b.gate.lock().unwrap().clone();
    if let Some(gate) = gate.filter(|gate| body.to_string().contains(&gate.text)) {
        gate.arrived.notify_one();
        gate.open.notified().await;
    }
    if let Some(status) = *b.publish_status.lock().unwrap() {
        return (status, Json(json!({})));
    }
    b.keep(body["channel"].as_str().unwrap_or_default(), &body["data"]);
    (StatusCode::OK, Json(json!({"result": {}})))
}

async fn broadcast(State(b): State<Broker>, Json(body): Json<Value>) -> Json<Value> {
    let channels = body["channels"].as_array().cloned().unwrap_or_default();
    for channel in &channels {
        if body["skip_history"] == json!(true) {
            let kind = body["data"]["type"].as_str().unwrap_or("?");
            b.story.lock().unwrap().push(format!("tell {kind}"));
        } else {
            b.keep(channel.as_str().unwrap_or_default(), &body["data"]);
        }
    }
    let responses = vec![json!({"result": {}}); channels.len()];
    Json(json!({"result": {"responses": responses}}))
}

async fn history_remove(
    State(b): State<Broker>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    if b.remove_hangs.load(Ordering::SeqCst) {
        std::future::pending::<()>().await;
    }
    if let Some((status, answer)) = b.remove_answer.lock().unwrap().clone() {
        return (status, Json(answer));
    }
    let channel = body["channel"].as_str().unwrap_or_default();
    b.kept.lock().unwrap().remove(channel);
    b.story.lock().unwrap().push(format!("empty {channel}"));
    (StatusCode::OK, Json(json!({"result": {}})))
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct World {
    su: PgPool,
    app: PgPool,
    ws: Uuid,
    author: Uuid,
    room: Uuid,
    broker: Broker,
    api_url: String,
}

async fn member(su: &PgPool, ws: Uuid, kind: &str) -> Uuid {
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
    id
}

async fn seat(su: &PgPool, ws: Uuid, room: Uuid, who: Uuid) {
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(room)
        .bind(who)
        .execute(su)
        .await
        .expect("seat");
}

impl World {
    async fn new() -> World {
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
        let (broker, api_url) = Broker::start().await;
        World::beside(su, broker, api_url).await
    }

    /// One more workspace on the same broker.
    async fn beside(su: PgPool, broker: Broker, api_url: String) -> World {
        let ws = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(ws)
            .bind(ws.to_string())
            .execute(&su)
            .await
            .expect("seed workspace");
        let author = member(&su, ws, "human").await;
        let mut world = World {
            app: momo_app_pool().await,
            su,
            ws,
            author,
            room: Uuid::nil(),
            broker,
            api_url,
        };
        world.room = world.another_room().await;
        world
    }

    async fn another_room(&self) -> Uuid {
        create_channel(
            &self.app,
            self.ws,
            NewChannel {
                kind: ChannelKind::Private,
                name: format!("takedown-{}", Uuid::new_v4()),
                topic: None,
                created_by: self.author,
            },
        )
        .await
        .expect("create room")
        .id
    }

    /// A relay process of its own.
    async fn relay(&self) -> Relay {
        Relay::new(
            momo_relay_pool().await,
            CentrifugoClient::new(&self.api_url, "k").expect("client"),
            RelayConfig::for_target(database_url(), &self.api_url, "k"),
        )
    }

    async fn drain(&self) -> DrainStats {
        self.relay().await.drain_to_empty().await
    }

    async fn agent(&self) -> Uuid {
        let agent = member(&self.su, self.ws, "agent").await;
        seat(&self.su, self.ws, self.room, agent).await;
        agent
    }

    async fn say_as(&self, who: Uuid, room: Uuid, body: &str) -> Uuid {
        send_message(&self.app, self.ws, NewMessage::text(room, who, body))
            .await
            .expect("send")
            .message
            .id
    }

    async fn say(&self, body: &str) -> Uuid {
        self.say_as(self.author, self.room, body).await
    }

    async fn delete(&self, message: Uuid) {
        let (ws, author) = (self.ws, self.author);
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move { delete_message_in_tx(conn, ws, message, author).await })
        })
        .await
        .expect("tx")
        .expect("delete");
    }

    /// The desk's way, which asks for neither authorship nor a seat.
    async fn take_down(&self, message: Uuid) {
        let ws = self.ws;
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move { take_down_message_in_tx(conn, ws, message).await })
        })
        .await
        .expect("tx")
        .expect("taken down");
    }

    async fn emit(&self, payload: Value, partition: Uuid) {
        let ws = self.ws;
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                emit_outbox(
                    conn,
                    ws,
                    OutboxKind::Broadcast,
                    "publish",
                    &payload,
                    Some(partition),
                )
                .await
                .map_err(Into::into)
            })
        })
        .await
        .expect("emit");
    }

    /// A run that `call` started, with its doorbell.
    async fn call(&self, agent: Uuid, call: Uuid, prompt: &str) -> Uuid {
        let run: Uuid = sqlx::query_scalar(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, status) \
             VALUES ($1, $2, $3, $4, 'running') RETURNING id",
        )
        .bind(self.ws)
        .bind(agent)
        .bind(self.room)
        .bind(call)
        .fetch_one(&self.su)
        .await
        .expect("seed run");
        let [room, job_run] = [self.room, run].map(|id| id.to_string().to_uppercase());
        let job = json!({"run_id": job_run, "channel_id": room, "prompt": prompt});
        let wake = momo_agent::mention_job_broadcast_payload(self.ws, agent, 1, run, &job, 1);
        self.emit(wake, agent).await;
        run
    }

    /// The answer of `run`.
    async fn answer(&self, agent: Uuid, run: Uuid, body: &str) -> Uuid {
        let answer = NewMessage {
            client_msg_id: Some(run),
            run_id: Some(run),
            ..NewMessage::text(self.room, agent, body)
        };
        send_message(&self.app, self.ws, answer)
            .await
            .expect("answer")
            .message
            .id
    }

    async fn stream(&self, agent: Uuid, run: Uuid, text: &str) {
        let address = momo_agent::AgentRunAddress {
            workspace_id: self.ws,
            channel_id: self.room,
            agent_member_id: agent,
            run_id: run,
        };
        let key = Uuid::new_v4().to_string();
        let frame = momo_agent::agent_partial_payload(address, text, 1, &key);
        self.emit(frame, self.room).await;
    }

    /// Make every waiting row due now (skips backoff and lease).
    async fn time_passes(&self) {
        sqlx::query(
            "UPDATE outbox SET available_at = now() WHERE workspace_id = $1 AND status = 'pending'",
        )
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("time passes");
    }

    /// `status` of every row of this workspace whose frame is of `kind`.
    async fn rows(&self, kind: &str) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT status::text FROM outbox \
              WHERE workspace_id = $1 AND payload->'data'->>'type' = $2 ORDER BY id",
        )
        .bind(self.ws)
        .bind(kind)
        .fetch_all(&self.su)
        .await
        .expect("read rows")
    }

    fn rail(&self) -> String {
        cent_channel(self.ws, self.room)
    }
}

fn empty(channel: &str) -> String {
    format!("empty {channel}")
}

// ---------------------------------------------------------------------------
// the order
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn the_room_is_emptied_before_the_takedown_is_announced() {
    let _guard = test_lock().await;
    let w = World::new().await;
    w.say("stays").await;
    let gone = w.say("goes").await;
    w.drain().await;
    assert_eq!(w.broker.story(), ["publish message.new"; 2]);

    w.broker.forget_the_story();
    w.delete(gone).await;
    w.say("comes after").await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        [
            empty(&w.rail()),
            "publish message.deleted".into(),
            "publish message.new".into()
        ]
    );
    assert_eq!(w.broker.holding("goes"), Vec::<String>::new());
    // What came after the takedown can still be caught up on.
    assert_eq!(w.broker.holding("comes after"), [w.rail()]);

    // The same in one batch: once is enough.
    w.broker.forget_the_story();
    w.say("another that stays").await;
    let gone = w.say("goes at once").await;
    w.delete(gone).await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        [
            "publish message.new".into(),
            empty(&w.rail()),
            "publish message.deleted".into()
        ]
    );
    assert_eq!(w.broker.holding("goes at once"), Vec::<String>::new());
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_takedown_that_empties_nothing_waits_and_never_gives_up() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let gone = w.say("goes").await;
    w.drain().await;
    w.broker.forget_the_story();
    w.delete(gone).await;

    let answers = [
        (StatusCode::INTERNAL_SERVER_ERROR, json!({})),
        (StatusCode::UNAUTHORIZED, json!({})),
        (
            StatusCode::OK,
            json!({"error": {"code": 100, "message": "internal server error"}}),
        ),
        (
            StatusCode::OK,
            json!({"error": {"code": 107, "message": "bad request"}}),
        ),
        // An answer that does not say it was done.
        (StatusCode::OK, json!({})),
    ];
    for answer in answers {
        w.broker.answer_removals_with(Some(answer.clone()));
        // More often than a frame is tried.
        for _ in 0..10 {
            w.time_passes().await;
            w.drain().await;
        }
        assert_eq!(w.broker.story(), Vec::<String>::new(), "{answer:?}");
        assert_eq!(w.rows("message.deleted").await, ["pending"], "{answer:?}");
    }

    w.broker.answer_removals_with(None);
    w.time_passes().await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        [empty(&w.rail()), "publish message.deleted".into()]
    );
    assert_eq!(w.rows("message.deleted").await, ["done"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn an_announcement_that_does_not_get_through_never_gives_up() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let gone = w.say("goes").await;
    w.drain().await;
    w.delete(gone).await;
    w.broker
        .answer_publishes_with(Some(StatusCode::SERVICE_UNAVAILABLE));
    for _ in 0..12 {
        w.time_passes().await;
        w.drain().await;
    }
    assert_eq!(w.rows("message.deleted").await, ["pending"]);

    w.broker.answer_publishes_with(None);
    w.time_passes().await;
    w.drain().await;
    assert_eq!(w.rows("message.deleted").await, ["done"]);
    assert!(w.broker.was_sent("message.deleted"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_broker_without_a_history_does_not_hold_a_takedown() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let gone = w.say("goes").await;
    w.drain().await;
    w.delete(gone).await;
    w.broker.answer_removals_with(Some((
        StatusCode::OK,
        json!({"error": {"code": 108, "message": "not available"}}),
    )));
    w.drain().await;
    assert_eq!(w.rows("message.deleted").await, ["done"]);
    assert!(w.broker.was_sent("message.deleted"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_broker_that_never_answers_does_not_stall_the_other_rooms() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let gone = w.say("goes").await;
    w.drain().await;
    w.delete(gone).await;
    let elsewhere = w.another_room().await;
    w.say_as(w.author, elsewhere, "said elsewhere").await;
    w.broker.remove_hangs.store(true, Ordering::SeqCst);

    let started = Instant::now();
    w.relay().await.drain_once().await.expect("drain");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "took {:?}",
        started.elapsed()
    );
    assert!(w.broker.was_sent("said elsewhere"));
    assert!(!w.broker.was_sent("message.deleted"));
    assert_eq!(w.rows("message.deleted").await, ["pending"]);
}

// ---------------------------------------------------------------------------
// more than one relay, and one that dies
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_relay_that_dies_with_a_takedown_in_hand_leaves_it_waiting() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let gone = w.say("goes").await;
    w.drain().await;
    w.delete(gone).await;

    // Claimed, and never heard of again.
    let claimed = claim_broadcast_batch(&momo_relay_pool().await, 64)
        .await
        .expect("claim");
    assert_eq!(claimed.len(), 1);
    // Nobody takes it out of its hands at once ...
    w.drain().await;
    assert_eq!(w.broker.holding("goes"), [w.rail()]);
    // ... and somebody does later.
    w.time_passes().await;
    w.drain().await;
    assert_eq!(w.broker.holding("goes"), Vec::<String>::new());
    assert_eq!(w.rows("message.deleted").await, ["done"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_frame_that_lands_after_the_takedown_is_emptied_again() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let gate = w.broker.hold_publishes_of("goes");
    let gone = w.say("goes").await;
    let slow = w.relay().await;
    let slow = tokio::spawn(async move { slow.drain_once().await });
    gate.arrived.notified().await;

    w.delete(gone).await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        [empty(&w.rail()), "publish message.deleted".into()]
    );
    gate.open.notify_one();
    slow.await.expect("join").expect("drain");
    assert!(w.broker.was_sent("goes"), "the slow frame did land");
    assert_eq!(w.broker.holding("goes"), Vec::<String>::new());
    assert_eq!(w.rows("message.new").await, ["done"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_frame_that_landed_late_waits_until_it_is_emptied() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let gate = w.broker.hold_publishes_of("goes");
    let gone = w.say("goes").await;
    let slow = w.relay().await;
    let slow = tokio::spawn(async move { slow.drain_once().await });
    gate.arrived.notified().await;
    w.delete(gone).await;
    w.drain().await;
    w.broker
        .answer_removals_with(Some((StatusCode::SERVICE_UNAVAILABLE, json!({}))));
    gate.open.notify_one();
    slow.await.expect("join").expect("drain");
    for _ in 0..12 {
        w.time_passes().await;
        w.drain().await;
    }
    assert_eq!(w.rows("message.new").await, ["pending"]);
    assert_eq!(w.broker.holding("goes"), [w.rail()]);

    w.broker.answer_removals_with(None);
    w.time_passes().await;
    w.drain().await;
    assert_eq!(w.broker.holding("goes"), Vec::<String>::new());
    assert_eq!(w.rows("message.new").await, ["done"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn nothing_is_sent_of_a_message_that_is_gone() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let agent = w.agent().await;
    let (ws, author) = (w.ws, w.author);
    // Nothing gets through while it is said, changed and pinned ...
    w.broker
        .answer_publishes_with(Some(StatusCode::SERVICE_UNAVAILABLE));
    let gone = w.say("goes").await;
    with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            edit_message_in_tx(
                conn,
                ws,
                gone,
                author,
                "goes, reworded",
                EditedFrameRefs::OmitWithoutFeatureSwitch,
            )
            .await?
            .expect("edit");
            set_pin_in_tx(conn, ws, gone, author, PinAction::Pinned).await
        })
    })
    .await
    .expect("tx")
    .expect("pin");
    w.drain().await;
    // ... and by the time it does, the message is gone.
    w.delete(gone).await;
    w.broker.answer_publishes_with(None);
    w.time_passes().await;
    w.drain().await;
    assert!(!w.broker.was_sent("goes"));
    for kind in [
        "message.new",
        "message.edited",
        "message.pinned",
        "message.deleted",
    ] {
        assert_eq!(w.rows(kind).await, ["done"], "{kind}");
    }

    // The slice of an answer whose run ended together with its message, and one of a run that was stopped by a person.
    let call = w.say("a call").await;
    for (code, sent) in [("message_deleted", false), ("cancelled_by_human", true)] {
        let run = w.call(agent, call, "a call").await;
        sqlx::query("UPDATE agent_run SET status = 'cancelled', error = $2 WHERE id = $1")
            .bind(run)
            .bind(json!({ "code": code }))
            .execute(&w.su)
            .await
            .expect("end the run");
        w.stream(agent, run, code).await;
        w.drain().await;
        assert_eq!(
            w.broker.was_sent(&format!("\"text_delta\":\"{code}\"")),
            sent
        );
    }
    assert_eq!(w.rows("agent.partial").await, ["done", "done"]);
}

/// The frames about a run wait. The run comes to one end or another, or goes on, and then its call or its answer is deleted.
/// They go to nobody, whatever became of the run. A call that is only edited goes out as it was sent.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn nothing_is_sent_of_a_run_whose_call_or_answer_is_gone() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (ws, author, agent) = (w.ws, w.author, w.agent().await);
    let mut wrong = Vec::new();
    for (status, code) in [
        ("running", None),
        ("succeeded", None),
        ("failed", Some("provider_error")),
        ("cancelled", Some("human_cancelled")),
        ("timed_out", Some("run_deadline")),
    ] {
        for gone in ["nothing", "the call", "the answer"] {
            let at = format!("{status}, {gone} is gone");
            let [asked, so_far, answered] =
                ["asked", "so far", "answered"].map(|said| format!("{said}, {at}"));
            let call = w.say("a call").await;
            let run = w.call(agent, call, &asked).await;
            w.stream(agent, run, &so_far).await;
            let answer = w.answer(agent, run, &answered).await;
            sqlx::query("UPDATE agent_run SET status = $2::run_status, error = $3 WHERE id = $1")
                .bind(run)
                .bind(status)
                .bind(code.map(|code| json!({ "code": code })))
                .execute(&w.su)
                .await
                .expect("the run");
            match gone {
                "the call" => w.delete(call).await,
                "the answer" => w.take_down(answer).await,
                _ => {
                    with_tenant_tx(&w.app, ws, move |conn| {
                        Box::pin(async move {
                            let refs = EditedFrameRefs::OmitWithoutFeatureSwitch;
                            edit_message_in_tx(conn, ws, call, author, "another call", refs).await
                        })
                    })
                    .await
                    .expect("tx")
                    .expect("edit");
                }
            }
            w.drain().await;
            for (words, expected) in [
                (&asked, gone == "nothing"),
                (&so_far, gone == "nothing"),
                (&answered, gone != "the answer"),
            ] {
                if w.broker.was_sent(words) != expected {
                    let was = if expected { "not sent" } else { "sent" };
                    wrong.push(format!("{was}: {words}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    for kind in ["agent.job", "agent.partial"] {
        assert_eq!(w.rows(kind).await, ["done"; 15], "{kind}");
    }
}

// ---------------------------------------------------------------------------
// which rails
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn the_rails_of_the_agents_it_had_to_do_with_are_emptied_too() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (called, bystander) = (w.agent().await, w.agent().await);
    let call = w.say("please do what goes").await;
    let run = w.call(called, call, "please do what goes").await;
    w.stream(called, run, "an answer that").await;
    let answer = w.say_as(called, w.room, "an answer that goes later").await;
    let other = w.say("a call that stays").await;
    let run = w.call(bystander, other, "a call that stays").await;
    w.stream(bystander, run, "words that stay").await;
    w.drain().await;
    let progress = momo_agent::agent_status_channel(w.ws, w.room, called);
    let doorbell = |agent: Uuid| {
        format!(
            "agentwork:ws{}.{}",
            w.ws.to_string().to_uppercase(),
            agent.to_string().to_uppercase()
        )
    };
    assert_eq!(
        w.broker.holding("please do what goes"),
        [doorbell(called), w.rail()]
    );
    assert_eq!(
        w.broker.holding("an answer that"),
        [progress.clone(), w.rail()]
    );

    w.delete(call).await;
    w.drain().await;
    assert_eq!(
        w.broker.holding("please do what goes"),
        Vec::<String>::new()
    );

    // The answer goes as well, and no run names it.
    let run = w.call(called, other, "a call that stays").await;
    w.stream(called, run, "an answer that").await;
    w.drain().await;
    assert_eq!(w.broker.holding("an answer that"), [progress]);
    w.take_down(answer).await;
    w.drain().await;
    assert_eq!(w.broker.holding("an answer that"), Vec::<String>::new());

    // Nobody else's rail was touched.
    assert_eq!(
        w.broker.holding("words that stay"),
        [momo_agent::agent_status_channel(w.ws, w.room, bystander)]
    );
    assert!(w
        .broker
        .holding("a call that stays")
        .contains(&doorbell(bystander)));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_takedown_empties_rails_of_its_own_workspace_only() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let theirs = World::beside(w.su.clone(), w.broker.clone(), w.api_url.clone()).await;
    let agent = theirs.agent().await;
    let call = theirs.say("their call").await;
    let run = theirs.call(agent, call, "their call").await;
    theirs.stream(agent, run, "their answer").await;
    w.drain().await;
    let before = [
        theirs.broker.holding("their call"),
        theirs.broker.holding("their answer"),
    ];
    let frame = |channel: String| {
        json!({
            "channel": channel,
            "data": {"type": "message.deleted", "v": 1, "ts": 1, "seq": 1, "payload": {"message_id": call}},
        })
    };

    // Their room in our row: not sent, and nothing is emptied.
    w.broker.forget_the_story();
    w.emit(frame(theirs.rail()), theirs.room).await;
    w.drain().await;
    assert_eq!(w.broker.story(), Vec::<String>::new());
    assert_eq!(w.rows("message.deleted").await, ["failed"]);

    // Our room, their message: our room, and none of their rails.
    w.emit(frame(w.rail()), w.room).await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        [empty(&w.rail()), "publish message.deleted".into()]
    );
    assert_eq!(
        [
            theirs.broker.holding("their call"),
            theirs.broker.holding("their answer"),
        ],
        before
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB"]
async fn a_room_with_a_read_floor_is_emptied_whoever_hears_of_it() {
    let _guard = test_lock().await;
    let mut w = World::new().await;
    let (ws, stays, leaves) = (w.ws, w.author, member(&w.su, w.ws, "human").await);
    let opened = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move { open_direct_message_in_tx(conn, ws, stays, leaves).await })
    })
    .await
    .expect("open dm");
    let OpenedDirectMessage::Opened { channel, .. } = opened else {
        panic!("dm opens");
    };
    w.room = channel.id;
    let heard = w.say("goes first").await;
    let unheard = w.say("goes second").await;
    w.drain().await;
    let raise = |who: Uuid| {
        let (app, room) = (w.app.clone(), w.room);
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move { raise_history_floor_in_tx(conn, ws, room, who, 3).await })
            })
            .await
            .expect("raise the floor");
        }
    };

    // One of the two may hear of it, on their personal channel.
    raise(leaves).await;
    w.broker.forget_the_story();
    w.delete(heard).await;
    w.drain().await;
    assert_eq!(
        w.broker.story(),
        [empty(&w.rail()), "tell message.deleted".into()]
    );
    assert_eq!(w.broker.holding("goes"), Vec::<String>::new());
    assert_eq!(
        w.broker.holding("message.deleted"),
        Vec::<String>::new(),
        "{}",
        read_state_channel(stays)
    );

    // Neither may.
    w.say("said after").await;
    w.drain().await;
    raise(stays).await;
    w.broker.forget_the_story();
    w.take_down(unheard).await;
    w.drain().await;
    assert_eq!(w.broker.story(), [empty(&w.rail())]);
    assert_eq!(w.rows("message.deleted").await, ["done", "done"]);
}
