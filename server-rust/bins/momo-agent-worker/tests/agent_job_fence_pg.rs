//! ADR-0245 CQ2 · CQ3 (#8097) — a job ends once, in the transaction that writes its result, and only by the
//! hand that holds it.
//!
//! The **shipped worker binary** runs as a child process and is killed (SIGKILL) at the instant a test
//! chooses. The instant is held still with a row lock: a worker that wants a row the test holds stands
//! waiting, and what it has committed by then is what a dead machine would have left behind. The model is a
//! real HTTP server on the loopback ([`slow_model`]), so how often it was asked is counted on the wire.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> … \
//!   cargo test -p momo-agent-worker --test agent_job_fence_pg -- --ignored --test-threads=1
//! ```
//!
//! `TURN_WORKER_BIN` runs the same tests against another build of the worker.
//!
//! | test | ADR-0245 | revert that makes it red |
//! |---|---|---|
//! | `a_result_and_the_end_of_its_job_are_one_commit` | CQ2-1, CQ-A 5, CQ10 10 · 20 | drop `close_claimed_job_in_tx` from the function that writes that result |
//! | `a_step_and_the_end_of_its_job_are_one_commit` | CQ2-1, CQ10 20 | drop it from `team_ai_task_commit` |
//! | `the_last_failure_sentence_and_the_end_of_its_job_are_one_commit` | CQ2-1, CQ-A 6, CQ10 11 | drop it from `commit_turn` for a failed turn |
//! | `a_failed_attempt_hands_its_job_back_in_the_same_commit` | CQ2-4, CQ10 12 | hand the job back after `mark_run_failed` committed, not inside it |
//! | `a_worker_that_dies_before_the_last_sentence_leaves_only_the_sentence_to_write` | CQ3-3, CQ10 13 | drop the attempts check at the top of `process` |
//! | `a_worker_that_dies_inside_the_answers_transaction_leaves_nothing` | CQ10 9 | (holds before and after: a transaction is a transaction) |
//! | `a_job_past_its_attempts_never_reaches_the_model` | CQ3-3, CQ-A 7 | the same check |
//! | `a_late_answer_changes_nothing_and_both_attempts_are_paid_for` | CQ2-1 · 2 · 9, CQ-A 4 · 26 | drop `lease_owner = $2` from `close_claimed_job_in_tx`; drop the small spend transaction |
//! | `a_late_failure_does_not_touch_the_new_owners_run` | CQ2-5, F4 | drop `lease_owner = $2` from `requeue_claimed_job_in_tx` |
//! | `the_searches_of_two_attempts_are_added_once_each` | CQ2-9, CQ-A 26 | write the count with an UPDATE of the run's rows instead of in the INSERT |
//! | `what_an_attempt_spent_is_written_down_however_it_ends` | CQ2-9 | drop `write_unwritten_spend` from the end of `process`; drop the ledger row from a card's transaction |
//! | `a_run_that_is_already_over_is_not_run_again` | CQ3-2 | drop the finished-run check of the start transaction |
//! | `a_job_lost_while_it_waited_in_its_batch_is_not_started` | CQ3-1, CQ10 17 | start the turn whatever `begin_claimed_job_in_tx` says |
//! | `a_turns_lease_runs_from_its_own_start` | CQ3-1, F3 | drop `begin_claimed_job_in_tx` from the start transaction |
//! | `a_late_last_failure_does_not_touch_the_new_owners_run` | CQ2-5, F4 | fail the run of `AfterFailure::KeepOpen` whatever `begin_claimed_job_in_tx` says |
//! | `a_commit_whose_reply_was_lost_is_not_undone` | CQ2-4, CQ10 21 | take a COMMIT whose reply was lost for an undone one (`went_through` in `with_result_tx`) |
//! | `a_commit_that_comes_through_late_is_the_workers_own` | CQ2-8 · 9 | the same while the server is still at it (`None` of `went_through`) |
//! | `what_was_spent_has_one_row_however_the_database_goes_away` | CQ2-9 | write the ledger row under a new id each time (`Spent::row`) |
//! | `a_refusal_whose_reply_was_lost_is_paid_for_once` | CQ2-9 | both of the two above: either is enough here |
//! | `a_step_whose_reply_was_lost_is_counted_once` | CQ2-8 | ask the job (`closed_by_this_claim`) and not the database: a tool that runs without a card leaves it open |
//! | `a_hand_back_whose_reply_was_lost_is_paid_for_once` | CQ2-8 · 9 | ask the settlement instead of the job (`finish_only_is_left`) in `leave_end`, or write the spend with the small transaction all the same |

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use momo_db::PgPool;
use momo_test_support::database_url;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

#[path = "common/refusal.rs"]
mod refusal;
#[path = "common/slow_model.rs"]
mod slow_model;
#[path = "common/turn_rooms.rs"]
mod turn_rooms;
#[path = "common/turn_table.rs"]
mod turn_table;
use refusal::{Refusal, Write};
use slow_model::{Answer, Asked};
use turn_rooms::{link_that_searches, told, until_waiting, worker_database_url, Worker};
use turn_table::{company, until, Request, Spent, Table, SOON, THE_COUNTER, THE_JOB};

/// CQ2-1. Whatever a turn has to say — an answer, a card, the next step of a long piece of work — and the
/// end of its job are one commit. The test holds the job's row while the model answers. A worker that closes
/// the job in a second statement has shown its result by the time it stands waiting for that row, and dies
/// there: the job is taken again and the model asked again. One that closes it with the result has shown
/// nothing yet; it dies the instant the result is there, and nothing is left to take.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_result_and_the_end_of_its_job_are_one_commit() {
    let mut open: Vec<String> = Vec::new();
    // what is asked, and how often the model is asked for it when nothing is done twice
    for (what, calls) in [
        ("short", 1),  // an agent's answer: commit_turn
        ("tool", 1),   // an agent's card: record_tool_call
        ("helper", 1), // the helper's answer: team_ai_finish
        ("card", 1),   // the helper's card: run_team_ai_turn
        ("big", 3),    // a long piece of work: team_ai_task_begin (its later steps: the next loop)
        ("draw", 1),   // a picture handed on: team_ai_delegation_begin
    ] {
        let table = Table::set(company).await;
        table.room.seat_hermes(&table.su).await;
        table.model.shut("model");
        let mut worker = Worker::start(&table.model, &[]).await;
        let request = table.ask(what).await;
        table.model.wait_for(&request.sent.mark, 1).await;
        let holder = table.hold(THE_JOB, request.job).await;
        table.model.open("model");
        until_waiting(&table.su, 1).await;

        if table.traces(&request).await > 0 {
            open.push(format!("{what}: the result is out and its job still open"));
            table.dies_here(&mut worker).await;
            holder.rollback().await.expect("let the job go");
        } else {
            holder.rollback().await.expect("let the job go");
            until("the turn's result", || async {
                table.traces(&request).await > 0
            })
            .await;
            worker.kill();
            assert_eq!(table.job(request.job).await.status, "done", "{what}");
        }
        table.lease_runs_out(request.job).await;
        let _next = Worker::start(&table.model, &[]).await;
        table.over(&request).await;
        if table.asked(&request) != calls {
            open.push(format!(
                "{what}: the model was asked {} times",
                table.asked(&request)
            ));
        }
    }
    assert!(open.is_empty(), "{open:#?}");
}

/// CQ2-1 for the later steps of a long piece of work (`team_ai_task_commit`): a step's end is the next
/// step's job and the end of its own, together.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_step_and_the_end_of_its_job_are_one_commit() {
    let table = Table::set(company).await;
    let _worker = Worker::start(&table.model, &[]).await;
    table.model.shut("model");
    let request = table.ask("big").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    table.model.open("model");
    until("the first step is answered", || async {
        table.model.answered_with(200) == 1
    })
    .await;
    // the second step's job, in the model's hands
    table.model.shut("model");
    table.model.wait_for(&request.sent.mark, 2).await;
    let step: i64 = sqlx::query_scalar(
        "SELECT max(id) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
    )
    .bind(table.room.workspace)
    .fetch_one(&table.su)
    .await
    .expect("the step's job");
    assert!(step > request.job);
    let holder = table.hold(THE_JOB, step).await;
    table.model.open("model");
    until_waiting(&table.su, 1).await;
    let later: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job' AND id > $2",
    )
    .bind(table.room.workspace)
    .bind(step)
    .fetch_one(&table.su)
    .await
    .expect("jobs after the step's");
    holder.rollback().await.expect("let the job go");
    table.over(&request).await;
    assert_eq!(
        later, 0,
        "the next step stood in line while this step's job was still open"
    );
}

/// CQ2-1, F6. The last attempt fails and the room is told. A worker that dies between the sentence and the
/// end of the job used to be followed by one that asked the model again: the run read `succeeded` and the
/// room still showed the failure.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_last_failure_sentence_and_the_end_of_its_job_are_one_commit() {
    let table = Table::set(|asked| match asked.nth {
        0 => Answer::status(Duration::ZERO, 500).behind("model"),
        _ => Answer::text(Duration::ZERO, "늦은 답이에요."),
    })
    .await;
    let once = [("WORKER_MAX_ATTEMPTS", "1".to_string())];
    table.model.shut("model");
    let mut worker = Worker::start(&table.model, &once).await;
    let request = table.ask("short").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    // The run is marked first, in a transaction of its own that looks at the job too. The sentence comes
    // after it and needs the channel's counter: hold that, then the job, and let the counter go.
    let counter = table.hold(THE_COUNTER, table.room.channel).await;
    table.model.open("model");
    until_waiting(&table.su, 1).await;
    let holder = table.hold(THE_JOB, request.job).await;
    counter.rollback().await.expect("let the counter go");
    until("the worker wants the job", || async {
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                             WHERE usename = 'momo_worker' AND datname = current_database() \
                               AND wait_event_type = 'Lock' AND query LIKE 'UPDATE outbox%')",
        )
        .fetch_one(&table.su)
        .await
        .expect("pg_stat_activity")
    })
    .await;
    let told_first = !table.said(&request).await.is_empty();
    if told_first {
        table.dies_here(&mut worker).await;
        holder.rollback().await.expect("let the job go");
    } else {
        holder.rollback().await.expect("let the job go");
        until("the failure sentence", || async {
            !table.said(&request).await.is_empty()
        })
        .await;
        worker.kill();
        assert_eq!(table.job(request.job).await.status, "failed");
    }
    let sentence = table.said(&request).await;
    table.lease_runs_out(request.job).await;
    let _next = Worker::start(&table.model, &once).await;
    let end = table.over(&request).await;

    assert_eq!(
        (table.asked(&request), end.status.as_str()),
        (1, "failed"),
        "the failure was final, and the model is not asked again"
    );
    assert_eq!(
        table.said(&request).await,
        sentence,
        "one sentence, the same one"
    );
    assert_eq!(sentence.len(), 1);
    assert_eq!(table.job(request.job).await.status, "failed");
    assert!(
        !told_first,
        "the sentence was out while its job was still open"
    );
}

/// CQ2-4. Between attempts the run reads `failed` and its job waits for the next one — both or neither. A
/// worker that dies between the two leaves the person waiting out the five minutes of a dead worker's lease.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_failed_attempt_hands_its_job_back_in_the_same_commit() {
    let table = Table::set(|asked| match asked.nth {
        0 => Answer::status(Duration::ZERO, 500).behind("model"),
        _ => Answer::text(Duration::ZERO, "이번에는 됐어요."),
    })
    .await;
    table.model.shut("model");
    let mut worker = Worker::start(&table.model, &[]).await;
    let request = table.ask("short").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    let holder = table.hold(THE_JOB, request.job).await;
    table.model.open("model");
    until_waiting(&table.su, 1).await;
    let marked = table.run_status(request.run).await;
    holder.rollback().await.expect("let the job go");
    assert_eq!(
        marked, "running",
        "the run reads failed while its job is still held"
    );

    until("the job is handed back", || async {
        table.job(request.job).await.status == "pending"
    })
    .await;
    worker.kill();
    let job = table.job(request.job).await;
    assert_eq!(
        (job.attempts, job.lease_owner),
        (1, None),
        "an attempt is spent, nobody holds it"
    );
    assert!(job.last_error.is_some(), "and the row says why");
    assert_eq!(table.run_status(request.run).await, "failed");

    // Nobody waits for a dead worker's lease: the next one takes it after the ordinary pause.
    let since = Instant::now();
    let _next = Worker::start(&table.model, &[]).await;
    let end = table.over(&request).await;
    assert_eq!((end.status.as_str(), end.answers), ("succeeded", 1));
    assert_eq!(table.asked(&request), 2);
    assert!(since.elapsed() < Duration::from_secs(60));
}

/// CQ3-3 at the gap CQ2 leaves open on purpose: the last attempt marks the run `failed` in one transaction
/// and tells the room in the next. A worker that dies between them leaves a job past its attempts — which is
/// told to the room, and never put to the model again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_worker_that_dies_before_the_last_sentence_leaves_only_the_sentence_to_write() {
    let table = Table::set(|asked| match asked.nth {
        0 => Answer::status(Duration::ZERO, 500).behind("model"),
        _ => Answer::text(Duration::ZERO, "늦은 답이에요."),
    })
    .await;
    let once = [("WORKER_MAX_ATTEMPTS", "1".to_string())];
    table.model.shut("model");
    let mut worker = Worker::start(&table.model, &once).await;
    let request = table.ask("short").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    // the sentence needs the channel's counter; the mark on the run does not
    let holder = table.hold(THE_COUNTER, table.room.channel).await;
    table.model.open("model");
    until_waiting(&table.su, 1).await;
    assert_eq!(table.run_status(request.run).await, "failed");
    table.dies_here(&mut worker).await;
    holder.rollback().await.expect("let the counter go");
    assert!(
        table.said(&request).await.is_empty(),
        "nobody has been told yet"
    );
    assert_eq!(table.job(request.job).await.status, "processing");

    table.lease_runs_out(request.job).await;
    let _next = Worker::start(&table.model, &once).await;
    let end = table.over(&request).await;
    assert_eq!(
        (table.asked(&request), end.status.as_str(), end.answers),
        (1, "failed", 1),
        "the model is not asked again; the room is told once"
    );
}

/// CQ10 9 — a worker killed inside the transaction that writes the answer leaves nothing of it, and the next
/// one answers. (True before this change and after it: what it costs is the first attempt's tokens.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_worker_that_dies_inside_the_answers_transaction_leaves_nothing() {
    let table = Table::set(company).await;
    table.model.shut("model");
    let mut worker = Worker::start(&table.model, &[]).await;
    let request = table.ask("short").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    let holder = table.hold(THE_COUNTER, table.room.channel).await;
    table.model.open("model");
    until_waiting(&table.su, 1).await;
    table.dies_here(&mut worker).await;
    holder.rollback().await.expect("let the counter go");
    assert!(table.said(&request).await.is_empty());
    assert_eq!(table.run_status(request.run).await, "running");
    assert_eq!(table.job(request.job).await.status, "processing");

    table.lease_runs_out(request.job).await;
    let _next = Worker::start(&table.model, &[]).await;
    let end = table.over(&request).await;
    assert_eq!((end.status.as_str(), end.answers), ("succeeded", 1));
    assert_eq!(table.asked(&request), 2);
}

/// CQ3-3. A job that keeps killing its worker is claimed again and again and used to be put to the model
/// every time: nothing on that road counted. Past the cap it is told to the room and closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_job_past_its_attempts_never_reaches_the_model() {
    for what in ["short", "helper"] {
        let table = Table::set(company).await;
        let request = table.ask(what).await;
        // eight workers have taken it and died
        sqlx::query(
            "UPDATE outbox SET status = 'processing', attempts = 8, lease_owner = uuidv7(), \
                    lease_acquired_at = now() - interval '10 minutes', \
                    lease_expires_at = now() - interval '5 minutes' WHERE id = $1",
        )
        .bind(request.job)
        .execute(&table.su)
        .await
        .expect("eight dead workers");
        let _worker = Worker::start(&table.model, &[]).await;
        let end = table.over(&request).await;
        assert_eq!(
            (table.asked(&request), end.status.as_str(), end.answers),
            (0, "failed", 1),
            "{what}: no model, one sentence"
        );
        assert_eq!(table.job(request.job).await.status, "failed", "{what}");
        assert_eq!(
            table.spent(request.run).await.prompt,
            0,
            "{what}: nothing was spent"
        );
    }
}

/// Two owners of one job: the first is still thinking when its lease runs out, the second takes over. The
/// first one's request is answered when the test says so.
async fn two_owners(table: &Table, what: &str) -> (Request, Worker, Worker) {
    table.model.shut("first");
    table.model.shut("second");
    let first = Worker::start(&table.model, &[]).await;
    let request = table.ask(what).await;
    table.model.wait_for(&request.sent.mark, 1).await;
    table.lease_runs_out(request.job).await;
    let second = Worker::start(&table.model, &[]).await;
    table.model.wait_for(&request.sent.mark, 2).await;
    (request, first, second)
}

/// CQ2-1 · 2 · 9, F4. The old owner answers late. Its transaction is undone whole; the room gets the new
/// owner's answer; and both attempts are paid for, because both were real.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_late_answer_changes_nothing_and_both_attempts_are_paid_for() {
    for what in ["short", "helper"] {
        let table = Table::set(|asked| match asked.nth {
            0 => Answer::text(Duration::ZERO, "옛 주인의 답이에요.")
                .costing(100, 20, 0)
                .behind("first"),
            _ => Answer::text(Duration::ZERO, "새 주인의 답이에요.")
                .costing(70, 30, 0)
                .behind("second"),
        })
        .await;
        let (request, _first, _second) = two_owners(&table, what).await;
        let owner = table.job(request.job).await.lease_owner;
        table.model.open("first");
        until("the first attempt is on the ledger", || async {
            table.spent(request.run).await.rows > 0
        })
        .await;
        let held = table.job(request.job).await;
        assert_eq!(
            (held.status.as_str(), held.lease_owner),
            ("processing", owner),
            "{what}: the job is still the second owner's"
        );
        assert!(
            table.said(&request).await.is_empty(),
            "{what}: and the room is still waiting"
        );

        table.model.open("second");
        let end = table.over(&request).await;
        assert_eq!(
            (end.status.as_str(), end.answers),
            ("succeeded", 1),
            "{what}"
        );
        assert_eq!(
            table.said(&request).await,
            ["새 주인의 답이에요."],
            "{what}"
        );
        assert_eq!(
            table.spent(request.run).await,
            Spent {
                rows: 2,
                prompt: 170,
                completion: 50,
                searches: 0
            },
            "{what}: both attempts, once each"
        );
        assert_eq!(table.job(request.job).await.status, "done", "{what}");
    }
}

/// CQ2-5, F4. The old owner **fails** late: it may neither mark the run the new owner is running nor put the
/// job it no longer holds back in line.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_late_failure_does_not_touch_the_new_owners_run() {
    let table = Table::set(|asked| match asked.nth {
        0 => Answer::status(Duration::ZERO, 500).behind("first"),
        _ => Answer::text(Duration::ZERO, "새 주인의 답이에요.").behind("second"),
    })
    .await;
    let (request, _first, _second) = two_owners(&table, "short").await;
    let owner = table.job(request.job).await.lease_owner;
    table.model.open("first");
    until("the company's 500 was read", || async {
        table.model.answered_with(500) == 1
    })
    .await;
    // long enough for the old owner to do whatever it does with a failure
    let watched = Instant::now();
    while watched.elapsed() < Duration::from_secs(2) {
        assert_eq!(table.run_status(request.run).await, "running");
        let job = table.job(request.job).await;
        assert_eq!(
            (job.status.as_str(), job.lease_owner),
            ("processing", owner)
        );
        tokio::time::sleep(SOON).await;
    }
    table.model.open("second");
    let end = table.over(&request).await;
    assert_eq!((end.status.as_str(), end.answers), ("succeeded", 1));
    assert_eq!(table.asked(&request), 2, "nobody asked a third time");
}

/// CQ2-5 at the last attempt, which marks the run in one transaction and tells the room in the next. The first of
/// the two closes nothing, so it is only the question it asks at its end that keeps an old owner from failing the
/// run the new one is on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_late_last_failure_does_not_touch_the_new_owners_run() {
    let table = Table::set(|asked| match asked.nth {
        0 => Answer::status(Duration::ZERO, 500).behind("first"),
        _ => Answer::text(Duration::ZERO, "새 주인의 답이에요.").behind("second"),
    })
    .await;
    table.model.shut("first");
    table.model.shut("second");
    // the old owner may not try again; the new one may
    let once = [("WORKER_MAX_ATTEMPTS", "1".to_string())];
    let _first = Worker::start(&table.model, &once).await;
    let request = table.ask("short").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    table.lease_runs_out(request.job).await;
    let _second = Worker::start(&table.model, &[]).await;
    table.model.wait_for(&request.sent.mark, 2).await;
    let owner = table.job(request.job).await.lease_owner;
    table.model.open("first");
    until("the company's 500 was read", || async {
        table.model.answered_with(500) == 1
    })
    .await;
    // long enough for the old owner to do whatever it does with its last failure
    let watched = Instant::now();
    while watched.elapsed() < Duration::from_secs(2) {
        assert_eq!(table.run_status(request.run).await, "running");
        let job = table.job(request.job).await;
        assert_eq!(
            (job.status.as_str(), job.lease_owner),
            ("processing", owner)
        );
        assert!(table.said(&request).await.is_empty(), "nobody is told");
        tokio::time::sleep(SOON).await;
    }
    table.model.open("second");
    let end = table.over(&request).await;
    assert_eq!((end.status.as_str(), end.answers), ("succeeded", 1));
    assert_eq!(table.asked(&request), 2, "nobody asked a third time");
}

/// CQ2-9. The company bills searches too. Two attempts that searched twice and three times searched five
/// times: the count rides the row of the attempt that made them, and no statement touches the other's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_searches_of_two_attempts_are_added_once_each() {
    let table = Table::set(|asked| match asked.nth {
        0 => Answer::text(Duration::ZERO, "옛 주인의 답이에요.")
            .costing(100, 20, 2)
            .behind("first"),
        _ => Answer::text(Duration::ZERO, "새 주인의 답이에요.")
            .costing(70, 30, 3)
            .behind("second"),
    })
    .await;
    link_that_searches(&table.su, &table.model, table.room.owner).await;
    let (request, _first, _second) = two_owners(&table, "helper").await;
    table.model.open("first");
    until("the first attempt is on the ledger", || async {
        table.spent(request.run).await.rows > 0
    })
    .await;
    table.model.open("second");
    table.over(&request).await;
    assert_eq!(
        table.spent(request.run).await,
        Spent {
            rows: 2,
            prompt: 170,
            completion: 50,
            searches: 5
        }
    );
}

/// CQ2-9. What was asked is paid for, whatever became of the answer: it ended on a card, there was nothing in
/// it, or the person pressed stop while it was being written. One attempt, one row.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_an_attempt_spent_is_written_down_however_it_ends() {
    let mut missing: Vec<String> = Vec::new();
    for (what, stopped, status) in [
        ("tool", false, "awaiting_approval"),
        ("card", false, "awaiting_approval"),
        ("empty", false, "failed"),
        ("short", true, "cancelled"),
        ("helper", true, "cancelled"),
        ("card", true, "cancelled"),
    ] {
        let table = Table::set(company).await;
        table.model.shut("model");
        let _worker = Worker::start(&table.model, &[]).await;
        let request = table.ask(what).await;
        table.model.wait_for(&request.sent.mark, 1).await;
        if stopped {
            sqlx::query(
                "UPDATE agent_run SET status = 'cancelled', finished_at = now() WHERE id = $1",
            )
            .bind(request.run)
            .execute(&table.su)
            .await
            .expect("the person presses stop");
        }
        table.model.open("model");
        assert_eq!(table.over(&request).await.status, status, "{what}");
        // the row of an answer nobody wanted is written after the job is closed
        let watched = Instant::now();
        while table.spent(request.run).await.rows == 0 && watched.elapsed() < Duration::from_secs(5)
        {
            tokio::time::sleep(SOON).await;
        }
        let spent = table.spent(request.run).await;
        let paid = Spent {
            rows: 1,
            prompt: 100,
            completion: 20,
            searches: 0,
        };
        if spent != paid {
            missing.push(format!("{what}, stopped = {stopped}: {spent:?}"));
        }
    }
    assert!(missing.is_empty(), "{missing:#?}");
}

/// CQ3-2. A job whose run is already over is what a worker left that died after its result and before its
/// job's end (or an older worker, which closed in two steps). There is nothing to run: it is closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_run_that_is_already_over_is_not_run_again() {
    for (what, status) in [
        ("short", "succeeded"),
        ("short", "awaiting_approval"),
        ("helper", "succeeded"),
        ("helper", "awaiting_approval"),
    ] {
        let table = Table::set(company).await;
        let request = table.ask(what).await;
        sqlx::query("UPDATE agent_run SET status = $2::run_status WHERE id = $1")
            .bind(request.run)
            .bind(status)
            .execute(&table.su)
            .await
            .expect("the run is over");
        let _worker = Worker::start(&table.model, &[]).await;
        until("the job is closed", || async {
            table.job(request.job).await.status != "pending"
                && table.job(request.job).await.status != "processing"
        })
        .await;
        assert_eq!(
            table.asked(&request),
            0,
            "{what} {status}: the model is not asked"
        );
        assert_eq!(
            table.job(request.job).await.status,
            "done",
            "{what} {status}"
        );
        assert_eq!(
            table.run_status(request.run).await,
            status,
            "{what} {status}"
        );
        assert!(table.said(&request).await.is_empty(), "{what} {status}");
    }
}

/// Two jobs that one worker has claimed together: the model is thinking about the first, and the second waits
/// for it to be done.
async fn batch_of_two(table: &Table) -> (Request, Request, Worker) {
    let first = table.ask("short").await;
    let second = table.ask("helper").await;
    table.model.shut("first");
    table.model.shut("second");
    let worker = Worker::start(&table.model, &[]).await;
    table.model.wait_for(&first.sent.mark, 1).await;
    assert_eq!(table.job(second.job).await.status, "processing");
    assert_eq!(table.asked(&second), 0);
    (first, second, worker)
}

/// What the company says to a batch of two, each behind a gate of its own.
fn one_after_another(asked: &Asked) -> Answer {
    let which = if asked.mark.starts_with("short") {
        "first"
    } else {
        "second"
    };
    Answer::text(Duration::ZERO, "네, 그렇게 할게요.").behind(which)
}

/// CQ3-1, CQ10 17. A job that waited behind the others of its batch until somebody else took it is not started
/// when its turn comes: the model is asked once, by whoever holds the job.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_job_lost_while_it_waited_in_its_batch_is_not_started() {
    let table = Table::set(one_after_another).await;
    let (first, second, _slow) = batch_of_two(&table).await;
    table.lease_runs_out(second.job).await;
    let _other = Worker::start(&table.model, &[]).await;
    table.model.wait_for(&second.sent.mark, 1).await;
    let owner = table.job(second.job).await.lease_owner;

    table.model.open("first");
    table.over(&first).await;
    // the slow worker comes to the second job now
    let watched = Instant::now();
    while watched.elapsed() < Duration::from_secs(3) {
        assert_eq!(table.asked(&second), 1, "the model is asked by one worker");
        let job = table.job(second.job).await;
        assert_eq!(
            (job.status.as_str(), job.lease_owner),
            ("processing", owner)
        );
        tokio::time::sleep(SOON).await;
    }
    table.model.open("second");
    let end = table.over(&second).await;
    assert_eq!((end.status.as_str(), end.answers), ("succeeded", 1));
    assert_eq!(table.asked(&second), 1);
}

/// CQ3-1, F3. The last job of a batch may have waited longer than its lease was meant to last. Its own turn has
/// all of it: the lease runs from the turn's start, not from the claim.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_turns_lease_runs_from_its_own_start() {
    let table = Table::set(one_after_another).await;
    let (_first, second, _worker) = batch_of_two(&table).await;
    sqlx::query(
        "UPDATE outbox SET lease_acquired_at = now() - interval '280 seconds', \
                           lease_expires_at = now() + interval '20 seconds' WHERE id = $1",
    )
    .bind(second.job)
    .execute(&table.su)
    .await
    .expect("the second job has waited");
    table.model.open("first");
    table.model.wait_for(&second.sent.mark, 1).await;
    let left: f64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM lease_expires_at - clock_timestamp())::float8 FROM outbox WHERE id = $1",
    )
    .bind(second.job)
    .fetch_one(&table.su)
    .await
    .expect("the second job's lease");
    assert!((200.0..=300.0).contains(&left), "{left} s are left");
}

// --- a wire that loses a reply -------------------------------------------------------------------

/// How the wire breaks.
#[derive(Clone, Copy, Debug)]
enum Breaks {
    /// The transaction is committed and its reply never arrives.
    AfterTheCommit,
    /// The worker hears of a broken connection now; the COMMIT it has sent reaches the server this much later.
    BeforeTheCommit(Duration),
    /// The transaction is committed, its reply never arrives, and nobody gets through for this long.
    ForAWhile(Duration),
}

/// The transaction whose reply is lost.
#[derive(Clone, Copy)]
struct Reply {
    /// What only that transaction says (a statement's text goes over the wire when a connection uses it for the
    /// first time, and there is one such transaction in each of these tests).
    says: &'static [u8],
    /// Is it committed? Of the workspace `$1`.
    committed: &'static str,
}

/// The one that writes the answer.
const THE_ANSWER: Reply = Reply {
    says: b"INSERT INTO usage_ledger",
    committed:
        "SELECT EXISTS (SELECT 1 FROM agent_run WHERE workspace_id = $1 AND status = 'succeeded')",
};

/// The one that writes a ledger row of a turn whose job stays open: a card or a longer piece of work that is refused.
const THE_SPEND: Reply = Reply {
    says: b"INSERT INTO usage_ledger",
    committed: "SELECT EXISTS (SELECT 1 FROM usage_ledger u JOIN agent_run r ON r.id = u.run_id \
                 WHERE u.workspace_id = $1 AND r.status = 'running')",
};

/// The one that records a tool call and counts its step.
const THE_STEP: Reply = Reply {
    says: b"step_count = step_count + 1",
    committed: "SELECT EXISTS (SELECT 1 FROM agent_run WHERE workspace_id = $1 AND step_count = 1)",
};

/// The one that gives the job back with only its end left to write.
const THE_HAND_BACK: Reply = Reply {
    says: b"'{finish_only}'",
    committed: "SELECT EXISTS (SELECT 1 FROM outbox \
                 WHERE workspace_id = $1 AND status = 'pending' AND payload ? 'finish_only')",
};

/// A TCP wire to Postgres that lets everything through and breaks once, around the COMMIT of one transaction: the
/// worker hears only a broken connection.
struct Wire {
    addr: SocketAddr,
    lost: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Wire {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Wire {
    async fn lay(su: PgPool, workspace: Uuid, reply: Reply, breaks: Breaks) -> Wire {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
        let addr = listener.local_addr().expect("local addr");
        let lost = Arc::new(AtomicUsize::new(0));
        let real = {
            let url = database_url();
            let from = url.find('@').expect("a user") + 1;
            let to = url[from..].find('/').expect("a database") + from;
            url[from..to].to_string()
        };
        let task = {
            let lost = lost.clone();
            let (away, _) = tokio::sync::watch::channel(false);
            let away = Arc::new(away);
            tokio::spawn(async move {
                while let Ok((near, _)) = listener.accept().await {
                    if *away.borrow() {
                        continue; // nobody is there: the connection is dropped at once
                    }
                    let far = TcpStream::connect(&real).await.expect("Postgres");
                    let line = Line {
                        su: su.clone(),
                        workspace,
                        reply,
                        breaks,
                        lost: lost.clone(),
                        away: away.clone(),
                    };
                    tokio::spawn(line.carry(near, far));
                }
            })
        };
        Wire { addr, lost, task }
    }

    /// The worker's connection string, over this wire.
    fn url(&self) -> String {
        let url = worker_database_url();
        let from = url.find('@').expect("a user") + 1;
        let to = url[from..].find('/').expect("a database") + from;
        format!("{}{}{}", &url[..from], self.addr, &url[to..])
    }
}

/// A simple-protocol `COMMIT`, as the client sends it.
const COMMIT: &[u8] = b"COMMIT\0";

fn says(sent: &[u8], what: &[u8]) -> bool {
    sent.windows(what.len()).any(|part| part == what)
}

/// One connection over the wire.
struct Line {
    su: PgPool,
    workspace: Uuid,
    reply: Reply,
    breaks: Breaks,
    lost: Arc<AtomicUsize>,
    /// Is the database out of reach? Every line that is up breaks when it goes.
    away: Arc<tokio::sync::watch::Sender<bool>>,
}

impl Line {
    /// Is this the time it breaks? Once: another connection may be committing at this very moment.
    fn takes_the_turn(&self) -> bool {
        self.lost
            .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    async fn committed(&self) -> bool {
        sqlx::query_scalar(self.reply.committed)
            .bind(self.workspace)
            .fetch_one(&self.su)
            .await
            .unwrap_or(false)
    }

    async fn carry(self, near: TcpStream, far: TcpStream) {
        let (mut near_in, mut near_out) = near.into_split();
        let (mut far_in, mut far_out) = far.into_split();
        let (mut up, mut down) = ([0u8; 16 * 1024], [0u8; 16 * 1024]);
        // what the worker has said on this connection since its last COMMIT, and whether that one was the one
        let mut sent: Vec<u8> = Vec::new();
        let mut committing = false;
        let mut away = self.away.subscribe();
        loop {
            tokio::select! {
                () = async { let _ = away.wait_for(|away| *away).await; } => return,
                read = near_in.read(&mut up) => {
                    let Ok(read @ 1..) = read else { return };
                    sent.extend_from_slice(&up[..read]);
                    if says(&sent, COMMIT) {
                        committing = says(&sent, self.reply.says);
                        sent.clear();
                    }
                    if let (true, Breaks::BeforeTheCommit(late)) = (committing, self.breaks) {
                        if self.takes_the_turn() {
                            drop((near_in, near_out));
                            tokio::time::sleep(late).await;
                            let _ = far_out.write_all(&up[..read]).await;
                            let _ = far_in.read(&mut down).await;
                            return;
                        }
                    }
                    if far_out.write_all(&up[..read]).await.is_err() {
                        return;
                    }
                }
                read = far_in.read(&mut down) => {
                    let Ok(read @ 1..) = read else { return };
                    if std::mem::take(&mut committing)
                        && self.lost.load(Ordering::SeqCst) == 0
                        && self.committed().await
                        && self.takes_the_turn()
                    {
                        if let Breaks::ForAWhile(long) = self.breaks {
                            self.away.send_replace(true);
                            drop((near_in, near_out));
                            tokio::time::sleep(long).await;
                            self.away.send_replace(false);
                        }
                        return; // the reply is lost, and the connection with it
                    }
                    if near_out.write_all(&down[..read]).await.is_err() {
                        return;
                    }
                }
            }
        }
    }
}

/// CQ10 21. The answer is committed and the worker does not hear so. It used to mark the `succeeded` run
/// `failed`, put the job back and ask the model again; the job it now has to hold to do that is closed, by
/// the very commit it is unsure about.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_commit_whose_reply_was_lost_is_not_undone() {
    for what in ["short", "helper"] {
        let table = Table::set(company).await;
        let wire = Wire::lay(
            table.su.clone(),
            table.room.workspace,
            THE_ANSWER,
            Breaks::AfterTheCommit,
        )
        .await;
        let worker = Worker::start(&table.model, &[("WORKER_DATABASE_URL", wire.url())]).await;
        let request = table.ask(what).await;
        until("the reply is lost", || async {
            wire.lost.load(Ordering::SeqCst) == 1
        })
        .await;
        // longer than the pause before a second attempt
        let watched = Instant::now();
        while watched.elapsed() < Duration::from_secs(5) {
            assert_eq!(table.run_status(request.run).await, "succeeded", "{what}");
            tokio::time::sleep(SOON).await;
        }
        assert_eq!(
            table.asked(&request),
            1,
            "{what}: the model is not asked again"
        );
        let end = told(&table.su, std::slice::from_ref(&request.sent))
            .await
            .remove(0);
        assert!(end.over(), "{what}: {end:?}");
        assert_eq!(end.answers, 1, "{what}");
        assert_eq!(
            table.spent(request.run).await.rows,
            1,
            "{what}: and paid for once"
        );
        assert_eq!(table.job(request.job).await.status, "done", "{what}");
        assert!(
            !worker.text().contains("the attempt leaves nothing"),
            "{what}: it is this worker's answer, and it knows so"
        );
    }
}

/// CQ2-8 · 9 at the same gap. A turn that failed goes back with the sentence it owes and with the count of what it
/// spent, and the worker does not hear that it has. Written by that attempt as well, the count would be there twice:
/// the job is asked whether it carries it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_hand_back_whose_reply_was_lost_is_paid_for_once() {
    let table = Table::set(|_| Answer::text(Duration::ZERO, "").costing(70, 30, 0)).await;
    let agent = table.asked_agent("empty");
    // one try and three more
    let refusal = Refusal::of(&table.su, Write::words_of(agent), 4).await;
    let wire = Wire::lay(
        table.su.clone(),
        table.room.workspace,
        THE_HAND_BACK,
        Breaks::AfterTheCommit,
    )
    .await;
    let _worker = Worker::start(&table.model, &[("WORKER_DATABASE_URL", wire.url())]).await;
    let request = table.ask("empty").await;
    let end = table.over(&request).await;
    assert_eq!(
        wire.lost.load(Ordering::SeqCst),
        1,
        "control: one reply was lost"
    );
    assert_eq!((end.status.as_str(), end.answers), ("failed", 1));
    assert_eq!(table.asked(&request), 1);
    // the count of an attempt that leaves nothing would be written a moment after it
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        table.spent(request.run).await,
        Spent {
            rows: 1,
            prompt: 70,
            completion: 30,
            searches: 0
        }
    );
    refusal.lift().await;
}

/// What an attempt that is asked once costs here, on the ledger once.
const PAID_FOR_ONCE: Spent = Spent {
    rows: 1,
    prompt: 100,
    completion: 20,
    searches: 0,
};

/// The row of an attempt whose result was not kept would be written a moment after its job is closed.
async fn a_moment_later() {
    tokio::time::sleep(Duration::from_millis(1500)).await;
}

/// CQ2-8 · 9. The worker hears of a broken connection and asks the job, which is still open; and then its COMMIT
/// comes through after all. Written again, the result finds the job closed — by this very worker. It used to take
/// that for somebody else's end: it left the attempt as a lost one, and paid for it a second time.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_commit_that_comes_through_late_is_the_workers_own() {
    let mut wrong: Vec<String> = Vec::new();
    for (what, late) in [("short", 60), ("helper", 60), ("card", 60), ("short", 600)] {
        let table = Table::set(company).await;
        let late = Breaks::BeforeTheCommit(Duration::from_millis(late));
        let wire = Wire::lay(table.su.clone(), table.room.workspace, THE_ANSWER, late).await;
        let worker = Worker::start(&table.model, &[("WORKER_DATABASE_URL", wire.url())]).await;
        let request = table.ask(what).await;
        let end = table.over(&request).await;
        assert_eq!(wire.lost.load(Ordering::SeqCst), 1, "control: {what}");
        a_moment_later().await;
        let status = if what == "card" {
            "awaiting_approval"
        } else {
            "succeeded"
        };
        assert_eq!(end.status, status, "{what}");
        assert_eq!(table.said(&request).await.len(), 1, "{what}: one result");
        assert_eq!(table.asked(&request), 1, "{what}");
        let spent = table.spent(request.run).await;
        let disowned = worker.text().contains("the attempt leaves nothing");
        if spent != PAID_FOR_ONCE || disowned {
            wrong.push(format!(
                "{what}, {late:?}: {spent:?}, taken for somebody else's: {disowned}"
            ));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// CQ2-9. The answer is committed, and the database is out of reach before the worker can ask about it — for longer
/// than it goes on trying. When it is back the job is closed, and the attempt believes that it left nothing: what it
/// spent is on the ledger all the same, and stays there once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_was_spent_has_one_row_however_the_database_goes_away() {
    let table = Table::set(company).await;
    let away = Duration::from_secs(7);
    let wire = Wire::lay(
        table.su.clone(),
        table.room.workspace,
        THE_ANSWER,
        Breaks::ForAWhile(away),
    )
    .await;
    let worker = Worker::start(&table.model, &[("WORKER_DATABASE_URL", wire.url())]).await;
    let request = table.ask("short").await;
    let end = table.over(&request).await;
    assert_eq!((end.status.as_str(), end.answers), ("succeeded", 1));
    // the next request is answered: the worker is through with this one, and whatever it had to write is written
    let next = table.ask("helper").await;
    assert_eq!(table.over(&next).await.status, "succeeded");
    a_moment_later().await;
    assert_eq!(wire.lost.load(Ordering::SeqCst), 1, "control");
    assert!(
        worker.text().contains("the attempt leaves nothing"),
        "control: it did not find out in time\n{}",
        worker.text()
    );
    assert_eq!(table.asked(&request), 1);
    assert_eq!(table.spent(request.run).await, PAID_FOR_ONCE);
}

/// CQ2-9 where the job cannot say: a card, or a longer piece of work, that is refused writes the row and leaves the
/// job open for the sentence that follows. Its reply is lost, and it is written again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_refusal_whose_reply_was_lost_is_paid_for_once() {
    for what in ["card", "big"] {
        let table = Table::set(company).await;
        let mut before = Worker::start(&table.model, &[]).await;
        if what == "card" {
            for _ in 0..3 {
                let waiting = table.ask("card").await;
                let end = table.over(&waiting).await;
                assert_eq!(
                    end.status, "awaiting_approval",
                    "control: a card that waits"
                );
            }
        } else {
            let busy = table.ask("big").await;
            until("the person has one already", || async {
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM team_ai_task WHERE run_id = $1)")
                    .bind(busy.run)
                    .fetch_one(&table.su)
                    .await
                    .expect("the task")
            })
            .await;
        }
        before.kill();
        // what is left of the first ones is for another day
        sqlx::query(
            "UPDATE outbox SET status = 'pending', lease_owner = NULL, lease_acquired_at = NULL, \
                    lease_expires_at = NULL, available_at = now() + interval '1 hour' \
              WHERE workspace_id = $1 AND kind = 'agent_job' AND status IN ('pending', 'processing')",
        )
        .bind(table.room.workspace)
        .execute(&table.su)
        .await
        .expect("the first ones wait");
        sqlx::query(
            "UPDATE agent_run SET status = 'queued' WHERE workspace_id = $1 AND status = 'running'",
        )
        .bind(table.room.workspace)
        .execute(&table.su)
        .await
        .expect("nor do they run");

        let wire = Wire::lay(
            table.su.clone(),
            table.room.workspace,
            THE_SPEND,
            Breaks::AfterTheCommit,
        )
        .await;
        let _worker = Worker::start(&table.model, &[("WORKER_DATABASE_URL", wire.url())]).await;
        let request = table.ask(what).await;
        let end = table.over(&request).await;
        a_moment_later().await;
        assert_eq!(wire.lost.load(Ordering::SeqCst), 1, "control: {what}");
        assert_eq!(end.answers, 1, "{what}: the person is told why not");
        assert_eq!(table.asked(&request), 1, "{what}");
        assert_eq!(table.spent(request.run).await, PAID_FOR_ONCE, "{what}");
    }
}

/// CQ2-8 where the job cannot say, for the run's budget of steps (G3): a tool that runs without a card. The
/// transaction that records the call and counts its step is written again, and the call is one step.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_step_whose_reply_was_lost_is_counted_once() {
    let table = Table::set(|asked| match asked.nth {
        0 => Answer::call(Duration::ZERO, "look_up", json!({"what": "회의실"})),
        _ => Answer::text(Duration::ZERO, "한 번 더 물었어요."),
    })
    .await;
    let request = table.ask("short").await;
    sqlx::query(
        "UPDATE outbox SET payload = payload || jsonb_build_object('tool_grants', $2::jsonb) WHERE id = $1",
    )
    .bind(request.job)
    .bind(json!([{"tool_name": "look_up", "approval_policy": "never", "grant": "read",
                  "risk_level": "read"}]))
    .execute(&table.su)
    .await
    .expect("a tool that needs nobody's word");
    let wire = Wire::lay(
        table.su.clone(),
        table.room.workspace,
        THE_STEP,
        Breaks::AfterTheCommit,
    )
    .await;
    let _worker = Worker::start(&table.model, &[("WORKER_DATABASE_URL", wire.url())]).await;
    table.over(&request).await;
    assert_eq!(wire.lost.load(Ordering::SeqCst), 1, "control");
    assert_eq!(table.asked(&request), 1);
    let (steps, calls): (i32, i64) = sqlx::query_as(
        "SELECT step_count, (SELECT count(*) FROM message WHERE run_id = $1 AND type = 'tool_call') \
           FROM agent_run WHERE id = $1",
    )
    .bind(request.run)
    .fetch_one(&table.su)
    .await
    .expect("the run");
    assert_eq!((steps, calls), (1, 1), "one call, one step");
}
