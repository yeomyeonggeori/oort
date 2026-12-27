//! ADR-0245 CQ2 · CQ3 (#8097) — the statements that take an agent's job, hold it and end it, on the database
//! itself: two claims of one job are one, and whoever does not hold a job cannot touch it.
//!
//! What the worker makes of them is `agent_job_fence_pg.rs`'s business; that file asks what is left in a room
//! when a worker dies, this one asks each statement alone.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> … \
//!   cargo test -p momo-agent-worker --test agent_job_claim_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | ADR-0245 | revert that makes it red |
//! |---|---|---|
//! | `a_claim_that_slept_while_another_took_the_job_takes_nothing` | CQ10 17 | drop the second look at the state from `candidate` |
//! | `a_job_says_whether_its_last_owner_was_lost` | CQ3-5 | answer `false` for `taken_over` |
//! | `whoever_holds_the_job_can_do_each_of_these` | CQ2, CQ3-1 · 4 | any of the statements not doing what it says |
//! | `whoever_does_not_hold_the_job_can_do_none_of_them` | CQ2-1 · 2 · 5 · 6 | drop `lease_owner = $2` or `status = 'processing'` from any of them |
//! | `an_owner_who_is_late_is_still_the_owner` | CQ2-3 | ask for a lease that is still running in `close_claimed_job_in_tx` |
//! | `leases_are_renewed_together_without_waiting_and_the_lost_ones_are_named` | CQ2-7, CQ4-1 | drop `SKIP LOCKED`; name the closed ones too |

use std::time::{Duration, Instant};

use momo_db::PgPool;
use momo_outbox::{
    begin_claimed_job_in_tx, claim_agent_job_batch, close_claimed_job_in_tx, closed_by_this_claim,
    emit_outbox, hold_claimed_job_in_tx, renew_claimed_jobs, requeue_claimed_job_in_tx,
    requeue_for_turn_wait, settle_claimed_job, ClaimError, ClaimedAgentJob, JobEnd, OutboxKind,
};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_worker_password, momo_worker_pool, superuser_pool,
    test_lock,
};
use serde_json::{json, Value};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use uuid::Uuid;

/// A workspace whose agents have work in line, and nothing else to claim anywhere.
struct Line {
    su: PgPool,
    /// The worker's own role, as it claims.
    worker: PgPool,
    workspace: Uuid,
    _alone: tokio::sync::MutexGuard<'static, ()>,
}

impl Line {
    async fn open() -> Line {
        let alone = test_lock().await;
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        sqlx::query(
            "UPDATE outbox SET status = 'done', processed_at = now() \
              WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
        )
        .execute(&su)
        .await
        .expect("sweep the jobs of other suites");
        let workspace = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(workspace)
            .bind(workspace.to_string())
            .execute(&su)
            .await
            .expect("workspace");
        Line {
            su,
            worker: momo_worker_pool().await,
            workspace,
            _alone: alone,
        }
    }

    /// One more agent, with one job.
    async fn job(&self) -> i64 {
        let payload = json!({"run_id": Uuid::new_v4(), "prompt": "한 줄로 답해 주세요"});
        let agent = Some(Uuid::new_v4());
        let kind = OutboxKind::AgentJob;
        emit_outbox(&self.su, self.workspace, kind, "publish", &payload, agent)
            .await
            .expect("a job")
    }

    /// The one job in line, claimed.
    async fn claimed(&self) -> ClaimedAgentJob {
        let mut jobs = claim_agent_job_batch(&self.worker, 1, 300)
            .await
            .expect("claim");
        assert_eq!(jobs.len(), 1, "one job was in line");
        jobs.remove(0)
    }

    /// The whole row.
    async fn row(&self, job: i64) -> Value {
        sqlx::query_scalar("SELECT to_jsonb(o) FROM outbox o WHERE id = $1")
            .bind(job)
            .fetch_one(&self.su)
            .await
            .expect("the job's row")
    }

    /// How many seconds the job's lease still runs.
    async fn lease_left(&self, job: i64) -> f64 {
        sqlx::query_scalar(
            "SELECT extract(epoch FROM lease_expires_at - clock_timestamp())::float8 FROM outbox WHERE id = $1",
        )
        .bind(job)
        .fetch_one(&self.su)
        .await
        .expect("the job's lease")
    }

    /// Move the job's lease, taken a while ago, so that it ends `seconds` from now.
    async fn lease_ends_in(&self, job: i64, seconds: f64) {
        sqlx::query(
            "UPDATE outbox SET lease_acquired_at = now() - interval '10 minutes', \
                               lease_expires_at = now() + make_interval(secs => $2) \
              WHERE id = $1",
        )
        .bind(job)
        .bind(seconds)
        .execute(&self.su)
        .await
        .expect("move the lease");
    }

    /// Let a job that was handed back be taken at once.
    async fn due(&self, job: i64) {
        sqlx::query("UPDATE outbox SET available_at = now() WHERE id = $1")
            .bind(job)
            .execute(&self.su)
            .await
            .expect("make the job due");
    }
}

/// Everything a claim can be asked to do with its job.
const CALLS: [&str; 8] = [
    "begin",
    "hold",
    "hold, and note a tool",
    "close",
    "hand back",
    "hand back, only to finish",
    "settle",
    "wait for a turn",
];

/// Did it do it? (`wait for a turn` does not say, so the row is asked.)
async fn call(line: &Line, job: &ClaimedAgentJob, what: &str) -> bool {
    fn done(result: Result<(), ClaimError>) -> bool {
        match result {
            Ok(()) => true,
            Err(ClaimError::NotMine) => false,
            Err(ClaimError::Database(error)) => panic!("{error}"),
        }
    }
    let before = line.row(job.id).await;
    let mut tx = line.worker.begin().await.expect("a transaction");
    let did = match what {
        "begin" => begin_claimed_job_in_tx(&mut tx, job, 300)
            .await
            .expect("begin"),
        "hold" => done(hold_claimed_job_in_tx(&mut tx, job, None).await),
        "hold, and note a tool" => done(hold_claimed_job_in_tx(&mut tx, job, Some("call-7")).await),
        "close" => done(close_claimed_job_in_tx(&mut tx, job, JobEnd::Failed, Some("why")).await),
        "hand back" => done(requeue_claimed_job_in_tx(&mut tx, job, 30, "why", true, None).await),
        "hand back, only to finish" => {
            let only = json!({"code": "provider_failed"});
            done(requeue_claimed_job_in_tx(&mut tx, job, 30, "why", false, Some(&only)).await)
        }
        "settle" => {
            settle_claimed_job(&line.worker, job, JobEnd::Done, None)
                .await
                .expect("settle")
                > 0
        }
        "wait for a turn" => {
            requeue_for_turn_wait(&line.worker, job, 30)
                .await
                .expect("wait");
            line.row(job.id).await != before
        }
        other => unreachable!("{other}"),
    };
    tx.commit().await.expect("commit");
    did
}

/// CQ10 17. The claim chooses a job and then locks it. Between the two another worker may have taken it and
/// committed: the row is not locked any more, so `SKIP LOCKED` has nothing to skip, and a claim that does not
/// look at the state again takes a job that is being run.
///
/// The first claim is stopped exactly there: it asks `now()` of a schema of ours, which waits for a lock
/// until the test lets go. By then the statement has its snapshot and has seen the job in line.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_claim_that_slept_while_another_took_the_job_takes_nothing() {
    const GATE: i64 = 8_097;
    let line = Line::open().await;
    for statement in [
        "DROP SCHEMA IF EXISTS claim_pause CASCADE",
        "CREATE SCHEMA claim_pause",
        "GRANT USAGE ON SCHEMA claim_pause TO momo_worker",
        "CREATE FUNCTION claim_pause.now() RETURNS timestamptz LANGUAGE plpgsql VOLATILE AS $$ BEGIN \
           PERFORM pg_catalog.pg_advisory_xact_lock_shared(8097); RETURN pg_catalog.now(); END $$",
    ] {
        sqlx::query(statement).execute(&line.su).await.expect("a clock that can be stopped");
    }
    let slow: PgConnectOptions = database_url().parse().expect("DATABASE_URL");
    let slow = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(
            slow.username("momo_worker")
                .password(&momo_worker_password())
                .options([("search_path", "claim_pause,pg_catalog,public")]),
        )
        .await
        .expect("a worker whose clock can be stopped");

    let job = line.job().await;
    let mut gate = line.su.acquire().await.expect("a connection");
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(GATE)
        .execute(&mut *gate)
        .await
        .expect("shut");
    let sleeper = tokio::spawn(async move { claim_agent_job_batch(&slow, 1, 300).await });
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let asleep: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1::bigint::oid \
                AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))",
        )
        .bind(GATE)
        .fetch_one(&line.su)
        .await
        .expect("pg_locks");
        if asleep {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the first claim never stood waiting"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let taken = line.claimed().await;
    assert_eq!((taken.id, taken.attempts), (job, 1));
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(GATE)
        .execute(&mut *gate)
        .await
        .expect("open");
    let late = sleeper
        .await
        .expect("the first claim ends")
        .expect("and does not fail");
    assert!(late.is_empty(), "one job, two owners: {late:?}");
    let row = line.row(job).await;
    assert_eq!(
        (row["lease_owner"].as_str(), row["attempts"].as_i64()),
        (Some(taken.lease_id.to_string().as_str()), Some(1))
    );
    sqlx::query("DROP SCHEMA claim_pause CASCADE")
        .execute(&line.su)
        .await
        .expect("put the clock away");
}

/// CQ3-5. A job that comes back because its owner's lease ran out may be the very thing that killed it; one
/// that was put in line, or handed back, is not.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_job_says_whether_its_last_owner_was_lost() {
    let line = Line::open().await;
    let job = line.job().await;
    let first = line.claimed().await;
    assert_eq!(
        (first.id, first.attempts, first.taken_over),
        (job, 1, false),
        "from the line"
    );

    line.lease_ends_in(job, -1.0).await;
    let second = line.claimed().await;
    assert_eq!(
        (second.attempts, second.taken_over),
        (2, true),
        "from an owner who was lost"
    );
    assert_ne!(second.lease_id, first.lease_id);

    assert!(call(&line, &second, "hand back").await);
    line.due(job).await;
    let third = line.claimed().await;
    assert_eq!(
        (third.attempts, third.taken_over),
        (3, false),
        "handed back, and so from the line"
    );
}

/// What each of the statements does to a job its caller holds.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn whoever_holds_the_job_can_do_each_of_these() {
    let line = Line::open().await;
    for what in CALLS {
        line.job().await;
        let job = line.claimed().await;
        // the batch this job was claimed with has kept it waiting
        line.lease_ends_in(job.id, 20.0).await;
        let before = line.row(job.id).await;
        assert!(call(&line, &job, what).await, "{what}");
        let after = line.row(job.id).await;
        let left = line.lease_left(job.id);
        match what {
            // CQ3-1: the turn's lease runs from its start
            "begin" => {
                let left = left.await;
                assert!((280.0..=300.0).contains(&left), "{left} s");
                assert_eq!(after["status"], "processing");
            }
            "hold" => assert_eq!(after, before, "it only looks"),
            "hold, and note a tool" => {
                assert_eq!(after["payload"]["ran_now"], "call-7");
                assert_eq!(after["payload"]["run_id"], before["payload"]["run_id"]);
                assert_eq!(after["lease_owner"], before["lease_owner"]);
            }
            "close" => {
                assert_eq!(
                    (&after["status"], &after["last_error"]),
                    (&json!("failed"), &json!("why"))
                );
                assert!(after["processed_at"].is_string());
                // the row can say who ended it
                assert!(closed_by_this_claim(&line.worker, &job).await.expect("ask"));
            }
            "settle" => {
                assert_eq!(
                    (&after["status"], &after["last_error"]),
                    (&json!("done"), &Value::Null)
                );
                assert!(closed_by_this_claim(&line.worker, &job).await.expect("ask"));
            }
            _ => {
                assert_eq!(after["status"], "pending", "{what}");
                // all three or the row's CHECK refuses it (migration 008)
                for column in ["lease_owner", "lease_acquired_at", "lease_expires_at"] {
                    assert!(after[column].is_null(), "{what}: {column}");
                }
                // an attempt is spent, or (CQ3-4) it was only a wait
                let spent = i64::from(what == "hand back");
                assert_eq!(after["attempts"], spent, "{what}");
                assert_eq!(
                    after["payload"].get("finish_only"),
                    (what == "hand back, only to finish")
                        .then_some(&json!({"code": "provider_failed"})),
                    "{what}"
                );
                assert!(!closed_by_this_claim(&line.worker, &job).await.expect("ask"));
                assert!(
                    claim_agent_job_batch(&line.worker, 1, 300)
                        .await
                        .expect("claim")
                        .is_empty(),
                    "{what}: not before its time"
                );
            }
        }
        sqlx::query("UPDATE outbox SET status = 'done' WHERE id = $1")
            .bind(job.id)
            .execute(&line.su)
            .await
            .unwrap();
    }
}

/// CQ2-1 · 2 · 5 · 6. The other half: a claim that has lost its job — to another worker, to its own end, or
/// because it was handed back — changes nothing of it, whichever way it tries, and is told so.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn whoever_does_not_hold_the_job_can_do_none_of_them() {
    let line = Line::open().await;
    for state in [
        "taken by another",
        "closed",
        "handed back",
        "handed back and taken again",
    ] {
        let id = line.job().await;
        let lost = line.claimed().await;
        match state {
            "taken by another" => {
                line.lease_ends_in(id, -1.0).await;
                line.claimed().await;
            }
            "closed" => assert!(call(&line, &lost, "close").await),
            _ => assert!(call(&line, &lost, "hand back").await),
        }
        if state == "handed back and taken again" {
            line.due(id).await;
            line.claimed().await;
        }
        let before = line.row(id).await;
        for what in CALLS {
            assert!(!call(&line, &lost, what).await, "{state}: {what}");
            assert_eq!(
                line.row(id).await,
                before,
                "{state}: {what} changed the job"
            );
        }
        assert_eq!(
            closed_by_this_claim(&line.worker, &lost)
                .await
                .expect("ask"),
            state == "closed",
            "{state}"
        );
        sqlx::query("UPDATE outbox SET status = 'done' WHERE id = $1")
            .bind(id)
            .execute(&line.su)
            .await
            .unwrap();
    }
}

/// CQ2-3. The fence asks whose the job is, not how late it is: an answer that took longer than the lease is
/// still the answer, as long as nobody else has begun another.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_owner_who_is_late_is_still_the_owner() {
    let line = Line::open().await;
    for what in CALLS {
        let id = line.job().await;
        let job = line.claimed().await;
        line.lease_ends_in(id, -60.0).await;
        assert!(call(&line, &job, what).await, "{what}");
        sqlx::query("UPDATE outbox SET status = 'done' WHERE id = $1")
            .bind(id)
            .execute(&line.su)
            .await
            .unwrap();
    }
}

/// CQ2-7, CQ4-1. All the leases of a worker in one statement: it waits for nobody (a transaction that has a
/// job locked is writing its end), and it names the jobs somebody else holds — not those that are over.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn leases_are_renewed_together_without_waiting_and_the_lost_ones_are_named() {
    let line = Line::open().await;
    for _ in 0..5 {
        line.job().await;
    }
    let jobs = claim_agent_job_batch(&line.worker, 10, 300)
        .await
        .expect("claim");
    let [mine, busy, taken, closed, back] = jobs.as_slice() else {
        panic!("five agents, five jobs: {jobs:?}");
    };
    line.lease_ends_in(taken.id, -1.0).await;
    line.claimed().await;
    assert!(call(&line, closed, "close").await);
    assert!(call(&line, back, "hand back").await);
    for job in [mine, busy] {
        line.lease_ends_in(job.id, 20.0).await;
    }
    let others = [
        line.row(taken.id).await,
        line.row(closed.id).await,
        line.row(back.id).await,
    ];

    let mut writing = line.su.begin().await.expect("a transaction");
    sqlx::query("SELECT 1 FROM outbox WHERE id = $1 FOR UPDATE")
        .bind(busy.id)
        .execute(&mut *writing)
        .await
        .expect("somebody is writing the end of this one");
    let held: Vec<(i64, Uuid)> = jobs.iter().map(|job| (job.id, job.lease_id)).collect();
    let lost = tokio::time::timeout(
        Duration::from_secs(20),
        renew_claimed_jobs(&line.worker, &held, 300),
    )
    .await
    .expect("it waits for nobody")
    .expect("renew");
    writing.rollback().await.expect("let go");

    assert_eq!(lost, [taken.id]);
    let left = line.lease_left(mine.id).await;
    assert!((250.0..=300.0).contains(&left), "{left} s");
    assert!(
        line.lease_left(busy.id).await < 21.0,
        "left for the next time"
    );
    assert_eq!(
        [
            line.row(taken.id).await,
            line.row(closed.id).await,
            line.row(back.id).await
        ],
        others,
        "what is not this worker's is not lengthened"
    );
    assert!(renew_claimed_jobs(&line.worker, &[], 300)
        .await
        .expect("nothing to renew")
        .is_empty());
}
