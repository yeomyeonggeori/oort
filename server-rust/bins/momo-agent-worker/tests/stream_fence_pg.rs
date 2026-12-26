//! ADR-0245 CQ-A 23 (#8097) — a slice of an answer is written only by whoever holds the job, and only into an answer that
//! has not ended.
//!
//! The model of these tests speaks when it is told to ([`Voice`]), so a test decides what each of two workers says and
//! when. The workers run in this process: the road that is streamed (Responses, Messages) ends in the same
//! `ChatProvider::complete_streaming`, and everything behind it is the shipped code.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> … \
//!   cargo test -p momo-agent-worker --test stream_fence_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | ADR-0245 | revert that makes it red |
//! |---|---|---|
//! | `the_late_slices_of_an_old_owner_change_nothing` | CQ-A 23 | drop the job from the transaction of a further slice (`MessageStream::grow`) |
//! | `an_old_owner_opens_no_answer` | CQ-A 23 | drop it from the transaction of the first slice (`MessageStream::open`) |
//! | `an_answer_that_has_ended_takes_no_slice` | CQ-A 23 | say `refuse_closed: false` in `MessageStream::grow` |
//! | `a_turn_that_is_cut_off_takes_its_pump_along` | CQ-A 23 | let the pump's task outlive the turn (`Pump::drop`) |

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use momo_agent_worker::partial::PARTIAL_WINDOW;
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, DeltaSink, DiscardDeltas, ProviderEndpoint,
    ProviderError,
};
use momo_agent_worker::stream::{
    close_run_stream, freeze_run_stream_between_attempts, MessageStream, StreamError,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::PgPool;
use momo_messaging::StreamCloseOutcome;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
    test_lock,
};
use serde_json::json;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

#[path = "common/slow_model.rs"]
mod slow_model;
#[path = "common/turn_rooms.rs"]
mod turn_rooms;
use turn_rooms::{send, sweep, Room};

/// Long enough for a slice that is on its way to be there.
const A_WINDOW_AND_A_BIT: Duration = PARTIAL_WINDOW.saturating_add(Duration::from_millis(500));

/// A model that says what it is told, when it is told.
struct Speaker {
    words: Mutex<mpsc::UnboundedReceiver<&'static str>>,
    asked: watch::Sender<bool>,
}

/// The test's end of it. Letting go of it ends the answer.
struct Voice {
    words: mpsc::UnboundedSender<&'static str>,
    asked: watch::Receiver<bool>,
}

fn voice() -> (Voice, Speaker) {
    let (say, words) = mpsc::unbounded_channel();
    let (asked, was_asked) = watch::channel(false);
    let voice = Voice {
        words: say,
        asked: was_asked,
    };
    let words = Mutex::new(words);
    (voice, Speaker { words, asked })
}

impl Voice {
    /// Wait until the worker has asked its model.
    async fn asked(&mut self) {
        self.asked
            .wait_for(|asked| *asked)
            .await
            .expect("the worker asks its model");
    }

    fn says(&self, words: &'static str) {
        self.words.send(words).expect("the worker listens");
    }
}

#[async_trait]
impl ChatProvider for Speaker {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.complete_streaming(endpoint, request, &DiscardDeltas)
            .await
    }

    async fn complete_streaming(
        &self,
        _: &ProviderEndpoint,
        _: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        self.asked.send_replace(true);
        let mut text = String::new();
        while let Some(words) = self.words.lock().await.recv().await {
            sink.text_delta(words);
            text.push_str(words);
        }
        Ok(ChatCompletion {
            text,
            usage: None,
            tool_calls: Vec::new(),
            web_search_requests: 0,
        })
    }
}

/// One person has asked one agent something.
struct Stage {
    su: PgPool,
    app: PgPool,
    room: Room,
    run: Uuid,
    job: i64,
    _alone: tokio::sync::MutexGuard<'static, ()>,
}

impl Stage {
    async fn set() -> Stage {
        let alone = test_lock().await;
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        sweep(&su).await;
        let app = momo_app_pool().await;
        let room = Room::open(&su, &app, 1, 1).await;
        let sent = send(&app, room.ask(0, "short", &room.agents)).await;
        let run = sent.runs[0];
        let job = sqlx::query_scalar(
            "SELECT id FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
        )
        .bind(room.workspace)
        .fetch_one(&su)
        .await
        .expect("the job");
        Stage {
            su,
            app,
            room,
            run,
            job,
            _alone: alone,
        }
    }

    /// A worker takes the job and asks its model.
    async fn worker(&self) -> (Voice, JoinHandle<()>) {
        let (mut voice, speaker) = voice();
        let config = WorkerConfig::for_target(database_url())
            .with_env_bearer("sk-conformance-8097-the-slices");
        let worker = AgentWorker::new(momo_worker_pool().await, Arc::new(speaker), config);
        let turn = tokio::spawn(async move {
            worker.drain_once().await.expect("a drain");
        });
        voice.asked().await;
        (voice, turn)
    }

    async fn lease_runs_out(&self) {
        sqlx::query(
            "UPDATE outbox SET lease_acquired_at = now() - interval '10 minutes', \
                               lease_expires_at = now() - interval '1 second' \
              WHERE id = $1 AND status = 'processing'",
        )
        .bind(self.job)
        .execute(&self.su)
        .await
        .expect("the lease runs out");
    }

    /// What the agent has said so far, message by message.
    async fn said(&self) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT COALESCE(body, '') FROM message WHERE run_id = $1 AND type = 'text' ORDER BY seq",
        )
        .bind(self.run)
        .fetch_all(&self.su)
        .await
        .expect("the answer")
    }

    async fn until_it_reads(&self, words: &str) {
        for _ in 0..200 {
            if self.said().await == [words] {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the room never read {words:?}: {:?}", self.said().await);
    }

    fn stream(&self) -> MessageStream {
        MessageStream::new(
            self.app.clone(),
            self.room.workspace,
            self.room.channel,
            self.room.agents[0],
            self.run,
            None,
            None,
            json!({}),
        )
    }
}

/// The first worker is slow, not dead: its lease has run out, another one is giving the answer, and the first one's
/// model speaks on. Nothing of it reaches the room — neither the first slice, which comes with a number that is spent,
/// nor the next one, which would have a fresh one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_late_slices_of_an_old_owner_change_nothing() {
    let stage = Stage::set().await;
    let (first, old) = stage.worker().await;
    first.says("첫 주인이 쓰던 말");
    stage.until_it_reads("첫 주인이 쓰던 말").await;

    stage.lease_runs_out().await;
    let (second, new) = stage.worker().await;
    second.says("새 주인의 말");
    stage.until_it_reads("새 주인의 말").await;

    for late in [", 늦은 말", ", 더 늦은 말"] {
        first.says(late);
        tokio::time::sleep(A_WINDOW_AND_A_BIT).await;
        assert_eq!(stage.said().await, ["새 주인의 말"]);
    }
    drop(first);
    old.await.expect("the old owner's turn");
    assert_eq!(stage.said().await, ["새 주인의 말"]);

    second.says(", 끝.");
    drop(second);
    new.await.expect("the new owner's turn");
    assert_eq!(stage.said().await, ["새 주인의 말, 끝."]);
}

/// The new owner has asked its model and nobody has said anything yet. The old one's first word opens no message: what
/// the room reads first is what the new owner says.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_old_owner_opens_no_answer() {
    let stage = Stage::set().await;
    let (first, old) = stage.worker().await;
    stage.lease_runs_out().await;
    let (second, new) = stage.worker().await;

    first.says("첫 주인의 말");
    tokio::time::sleep(A_WINDOW_AND_A_BIT).await;
    assert!(stage.said().await.is_empty(), "{:?}", stage.said().await);
    drop(first);
    old.await.expect("the old owner's turn");

    second.says("새 주인의 말");
    stage.until_it_reads("새 주인의 말").await;
    drop(second);
    new.await.expect("the new owner's turn");
    assert_eq!(stage.said().await, ["새 주인의 말"]);
}

/// An answer that has ended — somebody stopped it, or it failed for good — is not opened again by a slice that was still
/// on its way. A pause between two attempts is no end: the next attempt goes on in that very message.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_answer_that_has_ended_takes_no_slice() {
    let stage = Stage::set().await;
    let (workspace, run) = (stage.room.workspace, stage.run);
    let mut stream = stage.stream();
    stream.push("쓰다가", false).await.expect("the first slice");
    freeze_run_stream_between_attempts(&stage.app, workspace, run)
        .await
        .expect("the pause");
    let mut again = stage.stream();
    again
        .push("다시 쓰다가", false)
        .await
        .expect("the next attempt goes on");
    assert_eq!(stage.said().await, ["다시 쓰다가"]);

    close_run_stream(&stage.app, workspace, run, StreamCloseOutcome::Failed)
        .await
        .expect("the end")
        .expect("there was something to end");
    // twice: the number of the first is spent, that of the second is not
    for late in [" 늦은 말", " 더 늦은 말"] {
        let refused = again.push(late, false).await;
        assert!(
            matches!(refused, Err(StreamError::Refused(_))),
            "{refused:?}"
        );
        assert_eq!(stage.said().await, ["다시 쓰다가"]);
    }
}

/// Whoever ends a turn from outside — its time is up, its worker goes home — ends its pump with it. By itself the pump
/// would write down what it still holds as soon as the model's end of the channel is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_turn_that_is_cut_off_takes_its_pump_along() {
    let stage = Stage::set().await;
    let (first, turn) = stage.worker().await;
    first.says("쓰다 만 말");
    tokio::time::sleep(Duration::from_millis(100)).await;
    turn.abort();
    assert!(turn.await.expect_err("cut off").is_cancelled());
    tokio::time::sleep(A_WINDOW_AND_A_BIT).await;
    assert!(stage.said().await.is_empty(), "{:?}", stage.said().await);
}
