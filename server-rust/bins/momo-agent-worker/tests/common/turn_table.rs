//! One room, one model and everything else swept away: what the suites of ADR-0245 (#8097) that watch a single
//! request do it with. The worker is the shipped binary ([`super::turn_rooms::Worker`]), the model a real HTTP
//! server on the loopback ([`super::slow_model`]).

// a test file takes the parts of this module it needs; the others are another file's
#![allow(dead_code)]

use std::time::{Duration, Instant};

use momo_db::PgPool;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::json;
use uuid::Uuid;

use super::slow_model::{Answer, Asked, Door, SlowModel};
use super::turn_rooms::{link, send, sweep, until_over, Room, Sent, Told, Worker, PROPOSE};

pub const SOON: Duration = Duration::from_millis(20);

/// One room, one model, and everything else swept away.
pub struct Table {
    pub su: PgPool,
    pub app: PgPool,
    pub model: SlowModel,
    pub room: Room,
    _alone: tokio::sync::MutexGuard<'static, ()>,
}

/// The only thing a person has asked for, and its job.
pub struct Request {
    pub sent: Sent,
    pub run: Uuid,
    pub job: i64,
}

#[derive(Debug)]
pub struct Job {
    pub status: String,
    pub attempts: i32,
    pub lease_owner: Option<Uuid>,
    pub last_error: Option<String>,
}

/// What a run's ledger adds up to.
#[derive(Debug, PartialEq, Eq)]
pub struct Spent {
    pub rows: i64,
    pub prompt: i64,
    pub completion: i64,
    pub searches: i64,
}

impl Table {
    /// One person and one agent (and the workspace's helper).
    pub async fn set(script: impl Fn(&Asked) -> Answer + Send + Sync + 'static) -> Table {
        Table::with(1, 1, script).await
    }

    pub async fn with(
        people: usize,
        agents: usize,
        script: impl Fn(&Asked) -> Answer + Send + Sync + 'static,
    ) -> Table {
        let alone = test_lock().await;
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        sweep(&su).await;
        let app = momo_app_pool().await;
        let room = Room::open(&su, &app, people, agents).await;
        let model = SlowModel::start(script).await;
        link(&su, &model, room.owner).await;
        Table {
            su,
            app,
            model,
            room,
            _alone: alone,
        }
    }

    /// Who is asked for `what`: the agent for `short`, `tool` and `empty`, the helper for the rest and for
    /// `helper`.
    pub fn asked_agent(&self, what: &str) -> Uuid {
        match what {
            "short" | "tool" | "empty" => self.room.agents[0],
            _ => self.room.helper,
        }
    }

    pub async fn ask(&self, what: &str) -> Request {
        self.ask_as(0, what, self.asked_agent(what)).await
    }

    /// Person `who` asks `whom`.
    pub async fn ask_as(&self, who: usize, what: &str, whom: Uuid) -> Request {
        let sent = send(&self.app, self.room.ask(who, what, &[whom])).await;
        let run = sent.runs[0];
        let job = sqlx::query_scalar(
            "SELECT id FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job' \
                AND lower(payload->>'run_id') = $2",
        )
        .bind(self.room.workspace)
        .bind(run.to_string())
        .fetch_one(&self.su)
        .await
        .expect("the request's job");
        Request { sent, run, job }
    }

    pub async fn job(&self, id: i64) -> Job {
        let (status, attempts, lease_owner, last_error) = sqlx::query_as(
            "SELECT status::text, attempts, lease_owner, last_error FROM outbox WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&self.su)
        .await
        .expect("the job");
        Job {
            status,
            attempts,
            lease_owner,
            last_error,
        }
    }

    pub async fn run_status(&self, run: Uuid) -> String {
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(run)
            .fetch_one(&self.su)
            .await
            .expect("the run")
    }

    /// What stands in the room under the person's message, oldest first.
    pub async fn said(&self, request: &Request) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT COALESCE(body, '') FROM message \
              WHERE workspace_id = $1 AND root_id = $2 AND deleted_at IS NULL ORDER BY seq",
        )
        .bind(self.room.workspace)
        .bind(request.sent.trigger)
        .fetch_all(&self.su)
        .await
        .expect("the room")
    }

    /// Everything a turn can have committed for this request besides its own job's end: a message, a card, a
    /// next job.
    pub async fn traces(&self, request: &Request) -> i64 {
        sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM message WHERE workspace_id = $1 AND root_id = $2) \
                  + (SELECT count(*) FROM approval WHERE workspace_id = $1 AND run_id = $3) \
                  + (SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job' \
                        AND id > $4 AND lower(payload->>'run_id') = $3::text)",
        )
        .bind(self.room.workspace)
        .bind(request.sent.trigger)
        .bind(request.run)
        .bind(request.job)
        .fetch_one(&self.su)
        .await
        .expect("the traces of a turn")
    }

    pub async fn spent(&self, run: Uuid) -> Spent {
        let (rows, prompt, completion, searches) = sqlx::query_as(
            "SELECT count(*), COALESCE(sum(prompt_tokens), 0)::bigint, \
                    COALESCE(sum(completion_tokens), 0)::bigint, \
                    COALESCE(sum(web_search_requests), 0)::bigint \
               FROM usage_ledger WHERE run_id = $1",
        )
        .bind(run)
        .fetch_one(&self.su)
        .await
        .expect("the ledger");
        Spent {
            rows,
            prompt,
            completion,
            searches,
        }
    }

    /// The five minutes are over: whoever holds the job has been silent for too long.
    pub async fn lease_runs_out(&self, job: i64) {
        sqlx::query(
            "UPDATE outbox SET lease_acquired_at = now() - interval '10 minutes', \
                               lease_expires_at = now() - interval '1 second' \
              WHERE id = $1 AND status = 'processing'",
        )
        .bind(job)
        .execute(&self.su)
        .await
        .expect("the lease runs out");
    }

    /// How often the company was asked on behalf of this request.
    pub fn asked(&self, request: &Request) -> usize {
        self.model.count(Door::Model, &request.sent.mark)
    }

    pub async fn over(&self, request: &Request) -> Told {
        until_over(
            &self.su,
            std::slice::from_ref(&request.sent),
            Duration::from_secs(60),
        )
        .await
        .remove(0)
    }

    /// The machine goes dark now: the process is killed, and what its connections were waiting to do is never
    /// done. (A statement Postgres has already been sent outlives the process that sent it; the instant
    /// meant here is the one before it was sent.)
    pub async fn dies_here(&self, worker: &mut Worker) {
        worker.kill();
        self.cut_the_waiting().await;
    }

    /// The connections that stand waiting for a lock break; the worker that used them is told so.
    pub async fn cut_the_waiting(&self) {
        sqlx::query(
            "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity \
              WHERE usename = 'momo_worker' AND datname = current_database() \
                AND wait_event_type = 'Lock'",
        )
        .execute(&self.su)
        .await
        .expect("cut the connections that were waiting");
    }

    /// Take a lock the worker will need, and keep it until the guard is dropped or committed.
    pub async fn hold(
        &self,
        sql: &str,
        id: impl Into<Key>,
    ) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut holder = self.su.begin().await.expect("a transaction");
        let query = sqlx::query(sql);
        match id.into() {
            Key::Job(id) => query.bind(id),
            Key::Row(id) => query.bind(id),
        }
        .execute(&mut *holder)
        .await
        .expect("hold the row");
        holder
    }
}

pub enum Key {
    Job(i64),
    Row(Uuid),
}

impl From<i64> for Key {
    fn from(id: i64) -> Key {
        Key::Job(id)
    }
}

impl From<Uuid> for Key {
    fn from(id: Uuid) -> Key {
        Key::Row(id)
    }
}

pub const THE_JOB: &str = "SELECT 1 FROM outbox WHERE id = $1 FOR UPDATE";
pub const THE_COUNTER: &str = "SELECT 1 FROM channel_seq WHERE channel_id = $1 FOR UPDATE";

/// Wait for something the database will say in a moment — or fail loudly.
pub async fn until<F: std::future::Future<Output = bool>>(what: &str, mut ask: impl FnMut() -> F) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !ask().await {
        assert!(Instant::now() < deadline, "never happened: {what}");
        tokio::time::sleep(SOON).await;
    }
}

/// What the company says to each kind of request, everything behind one gate.
pub fn company(asked: &Asked) -> Answer {
    let now = Duration::ZERO;
    let kind = asked.mark.split('-').next().unwrap_or_default();
    match (kind, asked.nth) {
        ("card", _) => Answer::call(
            now,
            PROPOSE,
            json!({"actionId": "channel.create", "args": {"name": asked.mark},
                   "rationale": "회의 채널이 필요하다고 했어요"}),
        ),
        // never run without a person's word, whatever the agent may do
        ("tool", _) => Answer::call(
            now,
            "work_session_end",
            json!({"session_id": Uuid::new_v4()}),
        ),
        ("big", 0) => Answer::call(
            now,
            "task_continue",
            json!({"plan": ["읽기", "쓰기"], "note": "시작했어요."}),
        ),
        ("big", 1) => Answer::call(
            now,
            "task_continue",
            json!({"plan": ["쓰기"], "note": "읽었어요."}),
        ),
        ("draw", 0) => Answer::call(
            now,
            "ask_hermes",
            json!({"kind": "image", "request": "파란 고양이를 그려 주세요"}),
        ),
        ("empty", _) => Answer::text(now, ""),
        _ => Answer::text(now, "네, 그렇게 할게요."),
    }
    .behind("model")
}
