//! Copies do not stay (ADR-0242 D8 and §9 「0」, #8176): what the outbox says once its work is done, the link cache's old
//! rows, and what the broker keeps of a workspace that asked for its history to be emptied.
//!
//! Real PostgreSQL and the real write paths. The broker is a recorder that keeps a history per channel, as the real one
//! does. `#[ignore]`: needs `DATABASE_URL` to a pgvector/pg18 superuser DB.
//!
//! | test | goes red when |
//! |---|---|
//! | `a_frame_that_was_done_a_day_ago_is_gone_given_up_or_not` | the day is dropped, or a frame that was given up is kept |
//! | `an_agents_job_stays_and_says_nothing` | the row is deleted, or a key that is not on the list survives, or `last_error` does |
//! | `a_row_that_is_not_done_does_not_change_by_a_letter` | 「done」 is dropped from either statement |
//! | `the_other_consumers_rows_are_left_alone` | a push or a webhook row is swept as well |
//! | `a_job_the_inbox_ledger_holds_is_emptied_without_an_error` | jobs are deleted |
//! | `a_jobs_handle_may_do_what_it_could_before` | an id or a closed word that is read again leaves the list |
//! | `a_completion_that_is_sent_again_does_not_bring_words_back_for_good` | the index forgets a job for good once it was emptied |
//! | `a_backlog_goes_in_small_steps` | a sweep takes everything at once |
//! | `two_relays_share_a_backlog` | they wait for each other, fail, or leave something |
//! | `the_sweep_waits_for_its_index` | the table is read without it |
//! | `every_batch_walks_the_index` | a statement and the index drift apart |
//! | `links_past_their_time_are_gone_and_the_others_stay` | the time is dropped, or only one page is read |
//! | `a_running_relay_clears_away_by_itself` | the relay does not start the clearing, or the clearing leaves one of the three out |
//! | `every_rail_of_the_workspace_is_emptied_and_no_other` | a rail is left out, or one of another workspace is emptied |
//! | `a_request_is_done_only_when_every_rail_was_emptied` | an error or an unread answer counts as emptied, or the row is given up |
//! | `the_request_is_not_a_frame` | the row carries `data`, or the frames' claim takes it |
//! | `what_waits_is_untouched_and_goes_out_afterwards` | emptying takes a waiting row along |
//! | `a_relay_that_dies_with_a_request_in_hand_leaves_it_waiting` | the claim flips the row to `processing` |
//! | `a_request_an_older_relay_died_with_is_asked_for_again` | a stuck request keeps the next one from being done |
//! | `no_room_waits_for_a_history_that_takes_long` | the rails are emptied on the frames' own loop |

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use momo_db::sqlx::{self, PgPool};
use momo_db::with_tenant_tx;
use momo_messaging::{
    append_job_reference_in_tx, cent_channel, create_channel, open_direct_message_in_tx,
    read_state_channel, send_message, ChannelKind, NewChannel, NewMessage, OpenedDirectMessage,
};
use momo_outbox::{
    ask_to_clear_workspace_history_in_tx, claim_agent_job_batch, claim_broadcast_batch,
    claim_history_clear, emit_outbox, finished_rows_are_indexed, hosted_job_payload_in_tx,
    lock_gateway_lease_in_tx, settle_gateway_job_in_tx, GatewayLeaseBinding, OutboxKind,
    EMPTY_JOBS_SQL, FINISHED_WORDS_INDEX, FORGET_FRAMES_SQL, HISTORY_CLEAR_METHOD, KEPT_JOB_KEYS,
};
use momo_relay::upkeep::{forget_old_links, sweep_outbox, Swept};
use momo_relay::workspace_history::{clear_next, HistoryClear};
use momo_relay::{CentrifugoClient, Relay, RelayConfig};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_relay_pool, momo_worker_pool,
    superuser_pool, test_lock,
};
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Value};
use uuid::Uuid;

/// What nobody should find again.
const WORDS: &str = "말씀드린 그대로";

// ---------------------------------------------------------------------------
// the broker
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Broker {
    kept: Arc<Mutex<BTreeMap<String, Vec<Value>>>>,
    /// What `/batch` answers instead of removing.
    batch_answer: Arc<Mutex<Option<(StatusCode, Value)>>>,
    batch_hangs: Arc<AtomicBool>,
    /// Hanging calls that whoever made them has given up on.
    given_up: Arc<AtomicUsize>,
}

/// Counts a hanging call when its caller hangs up: the handler is dropped then.
struct HangsUp(Arc<AtomicUsize>);

impl Drop for HangsUp {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

impl Broker {
    async fn start() -> (Broker, String) {
        let broker = Broker::default();
        let app = Router::new()
            .route("/api/publish", post(publish))
            .route("/api/batch", post(batch))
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

    fn put(&self, channel: &str) {
        let mut kept = self.kept.lock().unwrap();
        kept.entry(channel.to_string())
            .or_default()
            .push(json!({ "text": WORDS }));
    }

    fn holding(&self) -> BTreeSet<String> {
        self.kept.lock().unwrap().keys().cloned().collect()
    }

    fn holds(&self, words: &str) -> bool {
        let kept = self.kept.lock().unwrap();
        kept.values()
            .flatten()
            .any(|frame| frame.to_string().contains(words))
    }

    fn answer_batches_with(&self, answer: Option<(StatusCode, Value)>) {
        *self.batch_answer.lock().unwrap() = answer;
    }
}

async fn publish(State(b): State<Broker>, Json(body): Json<Value>) -> Json<Value> {
    let channel = body["channel"].as_str().unwrap_or_default().to_string();
    let mut kept = b.kept.lock().unwrap();
    kept.entry(channel).or_default().push(body["data"].clone());
    Json(json!({"result": {}}))
}

async fn batch(State(b): State<Broker>, Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
    if b.batch_hangs.load(Ordering::SeqCst) {
        let _call = HangsUp(b.given_up.clone());
        std::future::pending::<()>().await;
    }
    if let Some((status, answer)) = b.batch_answer.lock().unwrap().clone() {
        return (status, Json(answer));
    }
    let mut kept = b.kept.lock().unwrap();
    let replies: Vec<Value> = body["commands"]
        .as_array()
        .expect("commands")
        .iter()
        .map(|command| {
            let channel = command["history_remove"]["channel"]
                .as_str()
                .expect("a history_remove");
            kept.remove(channel);
            json!({"history_remove": {}})
        })
        .collect();
    (StatusCode::OK, Json(json!({ "replies": replies })))
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct World {
    su: PgPool,
    app: PgPool,
    relay: PgPool,
    ws: Uuid,
    person: Uuid,
    agent: Uuid,
    room: Uuid,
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

/// An outbox row as the test wants it. `ended` is how many hours ago it was done.
struct Old<'a> {
    kind: &'a str,
    status: &'a str,
    ended: Option<i64>,
    payload: Value,
}

impl World {
    async fn new() -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        // The sweep and the claims are global: what other tests left behind is not this test's.
        sqlx::query(
            "UPDATE outbox SET status = 'done', processed_at = now(), last_error = NULL, payload = '{}' \
              WHERE kind IN ('broadcast', 'agent_job') \
                AND NOT EXISTS (SELECT 1 FROM hosted_agent_inbox_event e WHERE e.source_outbox_id = outbox.id)",
        )
        .execute(&su)
        .await
        .expect("settle leftovers");
        World::beside(su).await
    }

    async fn beside(su: PgPool) -> World {
        let ws = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(ws)
            .bind(ws.to_string())
            .execute(&su)
            .await
            .expect("seed workspace");
        let person = member(&su, ws, "human").await;
        let agent = member(&su, ws, "agent").await;
        let app = momo_app_pool().await;
        let room = create_channel(
            &app,
            ws,
            NewChannel {
                kind: ChannelKind::Private,
                name: format!("copies-{}", Uuid::new_v4()),
                topic: None,
                created_by: person,
            },
        )
        .await
        .expect("create room")
        .id;
        seat(&su, ws, room, agent).await;
        World {
            app,
            relay: momo_relay_pool().await,
            su,
            ws,
            person,
            agent,
            room,
        }
    }

    async fn put(&self, row: Old<'_>) -> i64 {
        sqlx::query_scalar(
            "INSERT INTO outbox (workspace_id, kind, status, method, payload, partition_key, \
                                 attempts, last_error, created_at, processed_at) \
             VALUES ($1, $2::outbox_kind, $3::outbox_status, \
                     CASE $2 WHEN 'agent_job' THEN 'gateway' ELSE 'publish' END, $4, $5, 3, $6, \
                     now() - interval '10 days', now() - make_interval(hours => $7::int)) \
             RETURNING id",
        )
        .bind(self.ws)
        .bind(row.kind)
        .bind(row.status)
        .bind(row.payload)
        .bind(self.agent)
        .bind(format!("the model said: {WORDS}"))
        .bind(row.ended.map(|hours| hours as i32))
        .fetch_one(&self.su)
        .await
        .expect("seed outbox row")
    }

    async fn frame(&self, status: &str, ended: i64) -> i64 {
        self.put(Old {
            kind: "broadcast",
            status,
            ended: Some(ended),
            payload: json!({"channel": cent_channel(self.ws, self.room), "data": {"type": "message.new", "body": WORDS}}),
        })
        .await
    }

    async fn job(&self, status: &str, ended: i64) -> i64 {
        self.put(Old {
            kind: "agent_job",
            status,
            ended: Some(ended),
            payload: self.job_payload(Uuid::new_v4()),
        })
        .await
    }

    /// Everything a producer or the worker puts on a job, and one key that nobody has thought of yet.
    fn job_payload(&self, run: Uuid) -> Value {
        json!({
            "run_id": run.to_string().to_uppercase(),
            "workspace_id": self.ws.to_string(),
            "channel_id": self.room.to_string(),
            "agent_member_id": self.agent.to_string().to_uppercase(),
            "author_member_id": self.person.to_string(),
            "trigger_message_id": Uuid::from_u128(7).to_string(),
            "trigger_message_seq": 41,
            "folded_message_ids": [Uuid::from_u128(8).to_string()],
            "invoker_relation": "teammate",
            "wake_reason": "signal",
            "created_from": "server.message.mention",
            "delivery": "gateway",
            "created_at_ms": 1_784_983_000_000_i64,
            "invoker_display_name": WORDS,
            "prompt": WORDS,
            "input": {"brief": WORDS},
            "work": {"brief": WORDS},
            "recent_messages": [{"author_member_id": self.person, "content": WORDS}],
            "system_prompt": WORDS,
            "source_attribution": {"kind": WORDS},
            "signal": {"id": 1, "group_key": WORDS},
            "approved_tool_call": {"arguments": {"text": WORDS}},
            "approval_decision": {"reason": WORDS},
            "finish_only": {"end": WORDS},
            "ran_now": WORDS,
            "idempotency_key": WORDS,
            "tools": [{"description": WORDS}],
            "model": WORDS,
            "a_key_of_tomorrow": WORDS,
        })
    }

    async fn rows(&self) -> BTreeMap<i64, String> {
        sqlx::query_as::<_, (i64, String)>(
            "SELECT id, outbox::text FROM outbox WHERE workspace_id = $1",
        )
        .bind(self.ws)
        .fetch_all(&self.su)
        .await
        .expect("rows")
        .into_iter()
        .collect()
    }

    async fn sweep(&self) -> Swept {
        sweep_outbox(&self.relay)
            .await
            .expect("sweep")
            .expect("the index is there")
    }

    async fn ask(&self) -> i64 {
        let ws = self.ws;
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                ask_to_clear_workspace_history_in_tx(conn, ws)
                    .await
                    .map_err(Into::into)
            })
        })
        .await
        .expect("ask")
    }

    async fn status(&self, id: i64) -> String {
        sqlx::query_scalar("SELECT status::text FROM outbox WHERE id = $1")
            .bind(id)
            .fetch_one(&self.su)
            .await
            .expect("status")
    }

    /// The wait for the next try, and a dead relay's lease, run out.
    async fn time_passes(&self) {
        sqlx::query(
            "UPDATE outbox SET available_at = now() WHERE workspace_id = $1 AND status = 'pending'",
        )
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("time passes");
    }
}

fn broker_client(api_url: &str) -> CentrifugoClient {
    CentrifugoClient::new(api_url, "k").expect("client")
}

/// The relay as its binary runs it, until the sender is used.
fn running_relay(
    w: &World,
    api_url: &str,
) -> (
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    let relay = Relay::new(
        w.relay.clone(),
        broker_client(api_url),
        RelayConfig::for_target(database_url(), api_url, "k"),
    );
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = tokio::spawn(async move {
        relay
            .run(async move {
                let _ = stopped.await;
            })
            .await
    });
    (stop, running)
}

// ---------------------------------------------------------------------------
// the outbox
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_frame_that_was_done_a_day_ago_is_gone_given_up_or_not() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let gone = [w.frame("done", 25).await, w.frame("failed", 25).await];
    let stay = [w.frame("done", 23).await, w.frame("failed", 23).await];
    let before = w.rows().await;
    assert_eq!(w.sweep().await.frames, 2);
    let after = w.rows().await;
    for id in gone {
        assert!(!after.contains_key(&id), "a day has passed");
    }
    for id in stay {
        assert_eq!(after[&id], before[&id], "its day is not over");
    }
    assert_eq!(w.sweep().await, Swept::default(), "nothing is left to do");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_agents_job_stays_and_says_nothing() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let old = [w.job("done", 25).await, w.job("failed", 25).await];
    let fresh = w.job("done", 23).await;
    let odd = w
        .put(Old {
            kind: "agent_job",
            status: "failed",
            ended: Some(25),
            payload: json!([WORDS]),
        })
        .await;
    let before = w.rows().await;
    assert_eq!(w.sweep().await.jobs, 3);
    let after = w.rows().await;
    assert_eq!(after.len(), before.len(), "no job is deleted");
    assert_eq!(after[&fresh], before[&fresh], "its day is not over");
    for id in old.into_iter().chain([odd]) {
        assert!(before[&id].contains(WORDS));
        assert!(!after[&id].contains(WORDS), "{}", after[&id]);
    }
    let kept: BTreeSet<&str> = KEPT_JOB_KEYS
        .trim_matches(['{', '}'])
        .split(',')
        .filter(|key| *key != "resume_from_approval_id")
        .collect();
    for id in old {
        let (payload, last_error, attempts): (Value, Option<String>, i32) =
            sqlx::query_as("SELECT payload, last_error, attempts FROM outbox WHERE id = $1")
                .bind(id)
                .fetch_one(&w.su)
                .await
                .expect("job");
        let keys: BTreeSet<&str> = payload
            .as_object()
            .expect("an object")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, kept);
        assert_eq!((last_error, attempts), (None, 3));
    }
    assert_eq!(
        w.sweep().await,
        Swept::default(),
        "an emptied job is done with"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_row_that_is_not_done_does_not_change_by_a_letter() {
    let _guard = test_lock().await;
    let w = World::new().await;
    for kind in [
        "broadcast",
        "agent_job",
        "push_candidate",
        "webhook_delivery",
    ] {
        for status in ["pending", "processing"] {
            // A row that was given up once and then revived by hand still has the time it was done at.
            for ended in [None, Some(240)] {
                w.put(Old {
                    kind,
                    status,
                    ended,
                    payload: w.job_payload(Uuid::new_v4()),
                })
                .await;
            }
        }
    }
    let before = w.rows().await;
    assert_eq!(before.len(), 16);
    assert_eq!(w.sweep().await, Swept::default());
    assert_eq!(w.rows().await, before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_other_consumers_rows_are_left_alone() {
    let _guard = test_lock().await;
    let w = World::new().await;
    for kind in ["push_candidate", "push_system", "webhook_delivery"] {
        for status in ["done", "failed"] {
            w.put(Old {
                kind,
                status,
                ended: Some(25),
                payload: json!({"event": WORDS}),
            })
            .await;
        }
    }
    let before = w.rows().await;
    assert_eq!(w.sweep().await, Swept::default());
    assert_eq!(w.rows().await, before);
}

/// A hosted agent with a connection, and a job of its that the inbox ledger points at.
async fn hosted_job(w: &World, status: &str) -> (Uuid, i64) {
    let su = &w.su;
    let (run, connection, token) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    for who in [w.person, w.agent] {
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
        )
        .bind(w.ws)
        .bind(who)
        .execute(su)
        .await
        .expect("workspace seat");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, config) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', \
                 '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
    )
    .bind(w.agent)
    .bind(w.ws)
    .execute(su)
    .await
    .expect("agent");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(w.agent)
    .bind(w.ws)
    .bind(w.person)
    .execute(su)
    .await
    .expect("profile");
    sqlx::query(
        "INSERT INTO hosted_agent_connection ( \
           id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, detected_by, \
           confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by) \
         VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, \
           ARRAY['agent:port:connect','agent:inbox:read','agent:jobs:read']::text[], $4)",
    )
    .bind(connection)
    .bind(w.ws)
    .bind(w.agent)
    .bind(w.person)
    .bind(vec![w.room])
    .execute(su)
    .await
    .expect("connection");
    sqlx::query(
        "INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, created_by, \
                            credential_class, hosted_connection_id, audience) \
         VALUES ($1, $2, 'agent_bearer', $3, $4, \
           ARRAY['agent:port:connect','agent:inbox:read','agent:jobs:read']::text[], $5, \
           'hosted_active', $6, '/v1/mcp/agent-port')",
    )
    .bind(token)
    .bind(w.ws)
    .bind(w.agent)
    .bind(token.as_bytes().repeat(2))
    .bind(w.person)
    .bind(connection)
    .execute(su)
    .await
    .expect("token");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status = 'active', active_token_id = $2, \
                proved_at = now(), proved_by = $3 WHERE id = $1",
    )
    .bind(connection)
    .bind(token)
    .bind(w.agent)
    .execute(su)
    .await
    .expect("activate");
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, idempotency_key) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run)
    .bind(w.ws)
    .bind(w.agent)
    .bind(w.room)
    .bind(run.to_string())
    .execute(su)
    .await
    .expect("run");
    let job = w
        .put(Old {
            kind: "agent_job",
            status,
            ended: Some(25),
            payload: w.job_payload(run),
        })
        .await;
    let (ws, agent, room) = (w.ws, w.agent, w.room);
    let seq = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            append_job_reference_in_tx(conn, ws, agent, connection, room, job, run).await
        })
    })
    .await
    .expect("append");
    assert_eq!(seq, Some(1), "the ledger points at the job");
    (run, job)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_job_the_inbox_ledger_holds_is_emptied_without_an_error() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (_, job) = hosted_job(&w, "done").await;
    // A frame of the same day: the job must not stop it.
    let frame = w.frame("done", 25).await;
    let deleted = sqlx::query("DELETE FROM outbox WHERE id = $1")
        .bind(job)
        .execute(&w.relay)
        .await;
    assert!(deleted.is_err(), "the ledger holds on to its job");
    assert_eq!(w.sweep().await, Swept { frames: 1, jobs: 1 });
    let rows = w.rows().await;
    assert!(!rows.contains_key(&frame));
    assert!(!rows[&job].contains(WORDS));
    let pointed_at: i64 = sqlx::query_scalar(
        "SELECT source_outbox_id FROM hosted_agent_inbox_event WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("the ledger's row");
    assert_eq!(pointed_at, job);
}

/// Everything that is read from a job by its number after it is over.
async fn what_the_handle_may_do(w: &World, run: Uuid, job: i64, lease: Uuid) -> String {
    let (ws, agent, person) = (w.ws, w.agent, w.person);
    with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let payload = hosted_job_payload_in_tx(conn, ws, agent, job).await?;
            let mut read = Vec::new();
            for owner in [person, agent] {
                read.push(format!(
                    "{:?}",
                    momo_agent::teammate_call::job_scope(Some(owner), payload.as_ref(), None)
                ));
            }
            let signal = payload
                .as_ref()
                .is_some_and(momo_agent::signal::is_signal_payload);
            let binding = GatewayLeaseBinding {
                job_id: job,
                lease_id: lease,
            };
            let snapshot = lock_gateway_lease_in_tx(conn, ws, run, agent, binding).await?;
            Ok(format!("{read:?} signal={signal} {snapshot:?}"))
        })
    })
    .await
    .expect("read the job")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_jobs_handle_may_do_what_it_could_before() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (run, job) = hosted_job(&w, "done").await;
    let lease = Uuid::new_v4();
    sqlx::query(
        "UPDATE outbox SET lease_owner = $2, lease_acquired_at = now() - interval '26 hours', \
                lease_expires_at = now() - interval '25 hours' WHERE id = $1",
    )
    .bind(job)
    .bind(lease)
    .execute(&w.su)
    .await
    .expect("lease");
    let before = what_the_handle_may_do(&w, run, job, lease).await;
    assert!(
        before.contains("Teammate") && before.contains("signal=true"),
        "{before}"
    );
    assert!(
        before.contains("Done") && before.contains(&lease.to_string()),
        "{before}"
    );
    assert_eq!(w.sweep().await.jobs, 1);
    assert_eq!(what_the_handle_may_do(&w, run, job, lease).await, before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_completion_that_is_sent_again_does_not_bring_words_back_for_good() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (run, job) = hosted_job(&w, "done").await;
    let lease = Uuid::new_v4();
    sqlx::query(
        "UPDATE outbox SET lease_owner = $2, lease_acquired_at = now(), \
                lease_expires_at = now() + interval '1 hour' WHERE id = $1",
    )
    .bind(job)
    .bind(lease)
    .execute(&w.su)
    .await
    .expect("lease");
    assert_eq!(w.sweep().await.jobs, 1);
    let ws = w.ws;
    let settled = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let binding = GatewayLeaseBinding {
                job_id: job,
                lease_id: lease,
            };
            settle_gateway_job_in_tx(conn, ws, run, binding, Some(WORDS))
                .await
                .map_err(Into::into)
        })
    })
    .await
    .expect("settle again");
    assert!(settled, "an emptied job still knows its run");
    assert!(w.rows().await[&job].contains(WORDS));
    assert_eq!(w.sweep().await.jobs, 0, "its day has begun anew");
    sqlx::query("UPDATE outbox SET processed_at = now() - interval '25 hours' WHERE id = $1")
        .bind(job)
        .execute(&w.su)
        .await
        .expect("a day passes");
    assert_eq!(w.sweep().await.jobs, 1);
    assert!(!w.rows().await[&job].contains(WORDS));
}

async fn backlog(w: &World, frames: i32, jobs: i32) {
    sqlx::query(
        "INSERT INTO outbox (workspace_id, kind, status, payload, last_error, processed_at) \
         SELECT $1, CASE WHEN n <= $2 THEN 'broadcast' ELSE 'agent_job' END::outbox_kind, 'done', \
                jsonb_build_object('run_id', n, 'prompt', $4::text), $4, \
                now() - interval '2 days' - (n % 50) * interval '1 second' \
           FROM generate_series(1, $2 + $3) n",
    )
    .bind(w.ws)
    .bind(frames)
    .bind(jobs)
    .bind(WORDS)
    .execute(&w.su)
    .await
    .expect("seed a backlog");
}

async fn still_saying_something(w: &World) -> (i64, i64) {
    sqlx::query_as(
        "SELECT count(*) FILTER (WHERE kind = 'broadcast'), \
                count(*) FILTER (WHERE kind = 'agent_job' AND outbox::text LIKE '%' || $2 || '%') \
           FROM outbox WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .bind(WORDS)
    .fetch_one(&w.su)
    .await
    .expect("count")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_backlog_goes_in_small_steps() {
    let _guard = test_lock().await;
    let w = World::new().await;
    backlog(&w, 2_100, 450).await;
    let sweeping = tokio::spawn({
        let relay = w.relay.clone();
        async move { sweep_outbox(&relay).await }
    });
    // Between two batches there is a rest of at least 50 ms, so every step is seen.
    let mut seen = BTreeSet::new();
    while !sweeping.is_finished() {
        seen.insert(still_saying_something(&w).await);
        tokio::time::sleep(Duration::from_millis(3)).await;
    }
    let swept = sweeping.await.expect("join").expect("sweep");
    let whole = Swept {
        frames: 2_100,
        jobs: 450,
    };
    assert_eq!(swept, Some(whole));
    assert_eq!(still_saying_something(&w).await, (0, 0));
    let frames: BTreeSet<i64> = seen.iter().map(|(frames, _)| *frames).collect();
    let jobs: BTreeSet<i64> = seen.iter().map(|(_, jobs)| *jobs).collect();
    for step in [1_600, 1_100, 600, 100] {
        assert!(frames.contains(&step), "{frames:?}");
    }
    for step in [350, 250, 150, 50] {
        assert!(jobs.contains(&step), "{jobs:?}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn two_relays_share_a_backlog() {
    let _guard = test_lock().await;
    let w = World::new().await;
    backlog(&w, 3_000, 600).await;
    // One more of them dies with a batch in hand.
    let mut dying = w.relay.begin().await.expect("begin");
    sqlx::query(FORGET_FRAMES_SQL)
        .bind(86_400_f64)
        .bind(None::<chrono::DateTime<chrono::Utc>>)
        .bind(None::<i64>)
        .bind(500_i64)
        .execute(&mut *dying)
        .await
        .expect("a batch in hand");
    let other = momo_relay_pool().await;
    let (one, two) = tokio::join!(sweep_outbox(&w.relay), sweep_outbox(&other));
    let (one, two) = (one.expect("one").unwrap(), two.expect("two").unwrap());
    assert_eq!(one.frames + two.frames, 2_500, "{one:?} {two:?}");
    assert_eq!(one.jobs + two.jobs, 600, "{one:?} {two:?}");
    dying.rollback().await.expect("it dies");
    assert_eq!(still_saying_something(&w).await, (500, 0));
    assert_eq!(w.sweep().await.frames, 500);
    assert_eq!(still_saying_something(&w).await, (0, 0));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_sweep_waits_for_its_index() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let old = w.frame("done", 25).await;
    let rename = |from: &str, to: &str| format!("ALTER INDEX {from} RENAME TO {to}");
    sqlx::query(&rename(FINISHED_WORDS_INDEX, "not_built_yet"))
        .execute(&w.su)
        .await
        .expect("an older schema");
    let without = sweep_outbox(&w.relay).await;
    let indexed = finished_rows_are_indexed(&w.relay).await;
    sqlx::query(&rename("not_built_yet", FINISHED_WORDS_INDEX))
        .execute(&w.su)
        .await
        .expect("the migration has run");
    assert_eq!(without.expect("no error"), None);
    assert!(!indexed.expect("no error"));
    assert!(w.rows().await.contains_key(&old));
    assert_eq!(w.sweep().await.frames, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn every_batch_walks_the_index() {
    let _guard = test_lock().await;
    let w = World::new().await;
    for sql in [FORGET_FRAMES_SQL, EMPTY_JOBS_SQL] {
        let mut tx = w.relay.begin().await.expect("begin");
        // The plan that a long-lived connection ends up with, on a table too small to need an index.
        for setting in [
            "SET LOCAL enable_seqscan = off",
            "SET LOCAL enable_bitmapscan = off",
            "SET LOCAL plan_cache_mode = force_generic_plan",
        ] {
            sqlx::query(setting).execute(&mut *tx).await.expect("set");
        }
        let plan: Vec<String> = sqlx::query_scalar(&format!("EXPLAIN {sql}"))
            .bind(86_400_f64)
            .bind(None::<chrono::DateTime<chrono::Utc>>)
            .bind(None::<i64>)
            .bind(500_i64)
            .fetch_all(&mut *tx)
            .await
            .expect("explain");
        let plan = plan.join("\n");
        assert!(plan.contains(FINISHED_WORDS_INDEX), "{plan}");
        let condition = plan
            .lines()
            .find(|line| line.contains("Index Cond") && line.contains("processed_at"))
            .unwrap_or_else(|| panic!("{plan}"));
        assert!(condition.contains("ROW(processed_at, id)"), "{plan}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn links_past_their_time_are_gone_and_the_others_stay() {
    let _guard = test_lock().await;
    let w = World::new().await;
    sqlx::query("DELETE FROM unfurl_url_cache")
        .execute(&w.su)
        .await
        .expect("a cache of its own");
    // More than two pages, and every third row is still good.
    sqlx::query(
        "INSERT INTO unfurl_url_cache (workspace_id, url_key, status, title, expires_at) \
         SELECT $1, 'https://example.com/' || lpad(n::text, 5, '0'), 'ok', $2, \
                now() + CASE WHEN n % 3 = 0 THEN interval '1 hour' ELSE interval '-1 second' END \
           FROM generate_series(1, 2500) n",
    )
    .bind(w.ws)
    .bind(WORDS)
    .execute(&w.su)
    .await
    .expect("seed links");
    assert_eq!(forget_old_links(&w.relay).await.expect("forget"), 1_667);
    let left: (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE expires_at > now()) FROM unfurl_url_cache",
    )
    .fetch_one(&w.su)
    .await
    .expect("left");
    assert_eq!(left, (833, 833));
    assert_eq!(forget_old_links(&w.relay).await.expect("again"), 0);
}

/// Nobody calls the sweeps here: the relay that runs has to.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_running_relay_clears_away_by_itself() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (_broker, api_url) = Broker::start().await;
    let frame = w.frame("done", 25).await;
    let job = w.job("done", 25).await;
    sqlx::query(
        "INSERT INTO unfurl_url_cache (workspace_id, url_key, status, title, expires_at) \
         VALUES ($1, 'https://example.com/', 'ok', $2, now() - interval '1 second')",
    )
    .bind(w.ws)
    .bind(WORDS)
    .execute(&w.su)
    .await
    .expect("seed link");
    let (stop, running) = running_relay(&w, &api_url);
    let begun = Instant::now();
    loop {
        // The job's row stays: `None` would mean that it is gone.
        let (frame_stays, job_speaks, link_stays): (bool, Option<bool>, bool) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM outbox WHERE id = $1), \
                    (SELECT position($3 IN o::text) > 0 FROM outbox o WHERE o.id = $2), \
                    EXISTS (SELECT 1 FROM unfurl_url_cache WHERE workspace_id = $4)",
        )
        .bind(frame)
        .bind(job)
        .bind(WORDS)
        .bind(w.ws)
        .fetch_one(&w.su)
        .await
        .expect("what is left");
        if (frame_stays, job_speaks, link_stays) == (false, Some(false), false) {
            break;
        }
        assert!(
            begun.elapsed() < Duration::from_secs(30),
            "the relay runs and leaves: the frame {frame_stays}, the job's words {job_speaks:?}, the link {link_stays}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _ = stop.send(());
    running.await.expect("the relay stops");
}

// ---------------------------------------------------------------------------
// a workspace's history
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn every_rail_of_the_workspace_is_emptied_and_no_other() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let other = World::beside(w.su.clone()).await;
    let (broker, api_url) = Broker::start().await;
    let (ws, person, agent) = (w.ws, w.person, w.agent);

    // Somebody who left, with their agent, and has no seat anywhere any more.
    let (gone, gone_agent) = (
        member(&w.su, ws, "human").await,
        member(&w.su, ws, "agent").await,
    );
    let archived = create_channel(
        &w.app,
        ws,
        NewChannel {
            kind: ChannelKind::Public,
            name: format!("archived-{}", Uuid::new_v4()),
            topic: None,
            created_by: person,
        },
    )
    .await
    .expect("room")
    .id;
    sqlx::query(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, idempotency_key) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(gone_agent)
    .bind(archived)
    .bind(Uuid::new_v4().to_string())
    .execute(&w.su)
    .await
    .expect("a run of an agent that is gone");
    let opened = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move { open_direct_message_in_tx(conn, ws, person, gone).await })
    })
    .await
    .expect("open a 1:1");
    let OpenedDirectMessage::Opened {
        channel: one_to_one,
        ..
    } = opened
    else {
        panic!("the 1:1 opens");
    };
    sqlx::query("DELETE FROM membership WHERE member_id = ANY($1)")
        .bind(vec![gone, gone_agent])
        .execute(&w.su)
        .await
        .expect("their seats are gone");
    sqlx::query("UPDATE member SET status = 'deleted', deleted_at = now() WHERE id = ANY($1)")
        .bind(vec![gone, gone_agent])
        .execute(&w.su)
        .await
        .expect("they left");
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(archived)
        .execute(&w.su)
        .await
        .expect("archive");
    let up = |id: Uuid| id.to_string().to_uppercase();
    for room in [w.room, archived, one_to_one.id] {
        broker.put(&cent_channel(ws, room));
    }
    for who in [person, gone, agent, gone_agent] {
        broker.put(&read_state_channel(who));
        broker.put(&format!("user:work-host#{}", up(who)));
    }
    for (room, who) in [(w.room, agent), (archived, gone_agent)] {
        broker.put(&momo_agent::agent_status_channel(ws, room, who));
        broker.put(&format!("agentwork:ws{}.{}", up(ws), up(who)));
    }
    let of_others = [
        cent_channel(other.ws, other.room),
        read_state_channel(other.person),
        momo_agent::agent_status_channel(other.ws, other.room, other.agent),
        format!("agentwork:ws{}.{}", up(other.ws), up(other.agent)),
    ];
    for rail in &of_others {
        broker.put(rail);
    }

    let request = w.ask().await;
    let done = clear_next(&w.relay, &broker_client(&api_url))
        .await
        .expect("clear");
    assert!(
        matches!(done, HistoryClear::Cleared { rails } if rails >= 15),
        "{done:?}"
    );
    assert_eq!(broker.holding(), BTreeSet::from(of_others));
    assert_eq!(w.status(request).await, "done");
    assert_eq!(
        clear_next(&w.relay, &broker_client(&api_url))
            .await
            .expect("again"),
        HistoryClear::Nothing
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_request_is_done_only_when_every_rail_was_emptied() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (broker, api_url) = Broker::start().await;
    let client = broker_client(&api_url);
    broker.put(&cent_channel(w.ws, w.room));
    let request = w.ask().await;
    let internal = json!({"error": {"code": 100, "message": "internal server error"}});
    let one_of_them = {
        let rails = momo_relay::workspace_history::rails_of_workspace(&w.relay, w.ws)
            .await
            .expect("rails")
            .len();
        let mut replies = vec![json!({"history_remove": {}}); rails];
        replies[0] = internal.clone();
        json!({ "replies": replies })
    };
    // More often than a frame is tried.
    for _ in 0..4 {
        for answer in [
            (StatusCode::BAD_GATEWAY, json!({})),
            (StatusCode::BAD_REQUEST, json!({})),
            (StatusCode::OK, json!({})),
            (StatusCode::OK, json!({"replies": [{"history_remove": {}}]})),
            (StatusCode::OK, internal.clone()),
            (StatusCode::OK, one_of_them.clone()),
        ] {
            broker.answer_batches_with(Some(answer));
            w.time_passes().await;
            assert_eq!(
                clear_next(&w.relay, &client).await.expect("try"),
                HistoryClear::Waiting
            );
            assert_eq!(w.status(request).await, "pending");
        }
    }
    assert!(broker.holds(WORDS));
    broker.answer_batches_with(None);
    w.time_passes().await;
    let done = clear_next(&w.relay, &client).await.expect("clear");
    assert!(matches!(done, HistoryClear::Cleared { .. }));
    assert_eq!(w.status(request).await, "done");
    assert!(!broker.holds(WORDS));
}

/// A relay that does not know the request takes it for a frame: this is what it reads, and what it does with a row it
/// cannot read is `failed`. (The real old relay was watched doing it, see the pull request.)
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_request_is_not_a_frame() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let request = w.ask().await;
    let (payload, partition): (Value, Option<Uuid>) =
        sqlx::query_as("SELECT payload, partition_key FROM outbox WHERE id = $1")
            .bind(request)
            .fetch_one(&w.su)
            .await
            .expect("the request");
    assert!(
        payload.get("data").is_none() && payload.get("channel").is_none(),
        "{payload}"
    );
    assert_eq!(partition, None, "it holds up no room");
    assert!(serde_json::from_value::<BroadcastPayload>(payload).is_err());
    assert!(claim_broadcast_batch(&w.relay, 64)
        .await
        .expect("claim")
        .is_empty());
    let older = momo_outbox::claim_batch(&w.relay, 64).await.expect("claim");
    assert!(older.iter().all(|row| row.id != request));
    assert_eq!(w.status(request).await, "pending");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn what_waits_is_untouched_and_goes_out_afterwards() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (broker, api_url) = Broker::start().await;
    broker.put(&cent_channel(w.ws, w.room));
    // Somebody else's work for the agent, and a message that is on its way.
    let (ws, agent, job) = (w.ws, w.agent, w.job_payload(Uuid::new_v4()));
    let job = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            emit_outbox(conn, ws, OutboxKind::AgentJob, "publish", &job, Some(agent))
                .await
                .map_err(Into::into)
        })
    })
    .await
    .expect("a job");
    send_message(
        &w.app,
        w.ws,
        NewMessage::text(w.room, w.person, "still to come"),
    )
    .await
    .expect("send");
    let before = w.rows().await;
    let request = w.ask().await;
    let cleared = clear_next(&w.relay, &broker_client(&api_url))
        .await
        .expect("clear");
    assert!(matches!(cleared, HistoryClear::Cleared { .. }));
    assert!(broker.holding().is_empty());
    let mut after = w.rows().await;
    after.remove(&request);
    assert_eq!(after, before);

    let relay = Relay::new(
        w.relay.clone(),
        broker_client(&api_url),
        RelayConfig::for_target(database_url(), &api_url, "k"),
    );
    relay.drain_to_empty().await;
    assert!(broker.holds("still to come"));
    let claimed = claim_agent_job_batch(&momo_worker_pool().await, 10, 60)
        .await
        .expect("claim");
    assert_eq!(claimed.iter().map(|job| job.id).collect::<Vec<_>>(), [job]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_relay_that_dies_with_a_request_in_hand_leaves_it_waiting() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let request = w.ask().await;
    let claimed = claim_history_clear(&w.relay)
        .await
        .expect("claim")
        .expect("one");
    assert_eq!((claimed.id, claimed.workspace_id), (request, w.ws));
    assert_eq!(w.status(request).await, "pending");
    assert_eq!(
        claim_history_clear(&w.relay).await.expect("claim"),
        None,
        "it is leased"
    );
    w.time_passes().await;
    let again = claim_history_clear(&w.relay)
        .await
        .expect("claim")
        .expect("it came back");
    assert_eq!((again.id, again.attempts), (request, 2));
    let method: String = sqlx::query_scalar("SELECT method FROM outbox WHERE id = $1")
        .bind(request)
        .fetch_one(&w.su)
        .await
        .expect("method");
    assert_eq!(method, HISTORY_CLEAR_METHOD);
}

/// A relay that does not know the request flips it to `processing` before it reads it. If it dies there, nobody takes the
/// row back, and it never becomes `done`: whoever asked has to ask again (the table in `momo_outbox::history_clear`).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_request_an_older_relay_died_with_is_asked_for_again() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (broker, api_url) = Broker::start().await;
    let client = broker_client(&api_url);
    broker.put(&cent_channel(w.ws, w.room));
    let stuck = w.ask().await;
    sqlx::query(
        "UPDATE outbox SET status = 'processing', attempts = attempts + 1, \
                created_at = now() - interval '3 days', available_at = now() - interval '3 days' \
          WHERE id = $1",
    )
    .bind(stuck)
    .execute(&w.su)
    .await
    .expect("the older relay's claim");
    assert_eq!(
        clear_next(&w.relay, &client).await.expect("look"),
        HistoryClear::Nothing
    );
    assert!(claim_broadcast_batch(&w.relay, 64)
        .await
        .expect("claim")
        .is_empty());
    assert_eq!(w.sweep().await, Swept::default());
    assert_eq!(w.status(stuck).await, "processing");
    assert!(broker.holds(WORDS));

    let again = w.ask().await;
    let done = clear_next(&w.relay, &client).await.expect("clear");
    assert!(matches!(done, HistoryClear::Cleared { .. }));
    assert_eq!(w.status(again).await, "done");
    assert!(!broker.holds(WORDS));
    assert_eq!(w.status(stuck).await, "processing");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn no_room_waits_for_a_history_that_takes_long() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (broker, api_url) = Broker::start().await;
    broker.batch_hangs.store(true, Ordering::SeqCst);
    let request = w.ask().await;
    let (stop, running) = running_relay(&w, &api_url);
    let leased = Instant::now();
    while attempts(&w, request).await == 0 {
        assert!(
            leased.elapsed() < Duration::from_secs(10),
            "the relay takes the request"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let sent = Instant::now();
    send_message(
        &w.app,
        w.ws,
        NewMessage::text(w.room, w.person, "meanwhile"),
    )
    .await
    .expect("send");
    // The call hangs until the relay gives it up. A room that waits for it hears nothing before that.
    while !broker.holds("meanwhile") {
        if broker.given_up.load(Ordering::SeqCst) != 0 {
            let rows = w.rows().await;
            panic!(
                "the room waited {:?} since the send; {rows:#?}",
                sent.elapsed()
            );
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    println!("the room heard it after {:?}", sent.elapsed());
    assert_eq!(w.status(request).await, "pending");
    let _ = stop.send(());
    running.await.expect("the relay stops");
}

async fn attempts(w: &World, id: i64) -> i32 {
    sqlx::query_scalar("SELECT attempts FROM outbox WHERE id = $1")
        .bind(id)
        .fetch_one(&w.su)
        .await
        .expect("attempts")
}
