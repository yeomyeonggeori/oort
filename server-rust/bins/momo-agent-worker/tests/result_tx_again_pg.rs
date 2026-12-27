//! ADR-0245 CQ2-7 · CQ2-8 (#8097) — a result the database refuses is written again, and nothing that was done
//! outside the database for it is done twice.
//!
//! The **shipped worker binary** runs as a child process against a real Postgres that refuses a write as often
//! as a test says ([`refusal`]), and against a model that is a real HTTP server on the loopback
//! ([`slow_model`]), so how often it was asked is counted on the wire. The hosted door's half — the picture and
//! the app icon that Hermes drew — is in `hosted_door_pg.rs`.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> … \
//!   cargo test -p momo-agent-worker --test result_tx_again_pg -- --ignored --test-threads=1
//! ```
//!
//! `TURN_WORKER_BIN` runs the same tests against another build of the worker.
//!
//! | test | ADR-0245 | revert that makes it red |
//! |---|---|---|
//! | `a_failure_sentence_the_database_refuses_is_written_by_the_next_claim` | CQ2-8, CQ-A 18, CQ10 22 | hand the job back without `finish_only`; do not look at it at the top of `process` |
//! | `a_connection_that_breaks_under_a_result_costs_a_moment` | CQ2-8, CQ10 16 | run the transaction once in `with_result_tx` |
//! | `what_a_tool_returned_is_the_answer_of_the_next_claim` | CQ2-8, CQ-A 21 | hand the job back without `ran_now`; do not look at it at the top of `process` |
//! | `a_result_that_was_deleted_meanwhile_is_not_said_again` | CQ2-8 | answer with `props.output` instead of the body |
//! | `an_end_without_a_word_is_kept_too` | CQ2-8 | close the job in `after_closing` when the run could not be marked |
//! | `what_was_spent_is_paid_for_once_by_whoever_ends_the_turn` | CQ2-8 · 9 | leave the spend out of `finish_only`; do not write it when a person has stopped the run; let the stop retire the job that carries it (`retire_pending_agent_jobs_for_run_in_tx`) |
//! | `what_would_be_refused_again_is_not_written_again` | CQ2-8, F | write a `RowNotFound` again in `with_result_tx` |
//! | `a_greeting_that_failed_is_told_by_the_next_claim` | CQ2-8, CQ-A 18 | leave the run out of the greeting's job in `ensure_welcome_run` |
//! | `a_sentence_that_cannot_be_written_does_not_hold_the_line_for_ever` | CQ2-8 | drop the check for three claims past the cap |
//! | `nothing_is_folded_into_a_job_that_only_has_an_end_to_write` | CQ8-6 | drop `finish_only` from the two lookups of `thread_wake` |
//! | `a_call_card_and_the_start_of_a_new_owner_do_not_wait_for_each_other` | CQ2-7 | lock the run after the call card in `record_tool_call` **and** let the eye lock its message `FOR UPDATE` again (`momo_messaging::status_reaction`): either of the two is enough here |

use std::time::Duration;

use momo_agent_worker::degraded_provider_message;
use momo_db::with_tenant_tx;
use serde_json::json;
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
use slow_model::{Answer, Asked, Door};
use turn_rooms::{until_waiting, Worker};
use turn_table::{company, until, Request, Spent, Table, THE_JOB};

/// One try and three more (CQ2-8).
const EVERY_TRY: i64 = 4;

fn one_attempt() -> [(&'static str, String); 1] {
    [("WORKER_MAX_ATTEMPTS", "1".to_string())]
}

/// The first answer is this error, and the company would answer if it were asked again.
fn once(status: u16) -> impl Fn(&Asked) -> Answer {
    move |asked| match asked.nth {
        0 => Answer::status(Duration::ZERO, status),
        _ => Answer::text(Duration::ZERO, "늦은 답이에요."),
    }
}

/// The room's rows of one type under the person's message.
async fn lines(table: &Table, request: &Request, kind: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT COALESCE(body, '') FROM message \
          WHERE workspace_id = $1 AND root_id = $2 AND type = $3::message_type ORDER BY seq",
    )
    .bind(table.room.workspace)
    .bind(request.sent.trigger)
    .bind(kind)
    .fetch_all(&table.su)
    .await
    .expect("the room")
}

/// CQ-A 18, CQ10 22. The turn has failed and its sentence is refused four times running, the last attempt's
/// included. The person used to hear nothing: the job was closed all the same. Now the job goes back with the
/// sentence it owes, and the next claim says it — without asking the company, which would answer by then: a
/// request that cannot be repaired is over at the first attempt, with seven of them left.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_failure_sentence_the_database_refuses_is_written_by_the_next_claim() {
    let last = one_attempt();
    for (what, status, attempts, refused, reason) in [
        ("short", 400, &[][..], EVERY_TRY, "400"),
        ("short", 500, &last[..], EVERY_TRY, "500"),
        // the helper has a sentence of its own to be refused before it comes to the last one
        (
            "helper",
            500,
            &last[..],
            2 * EVERY_TRY,
            "team ai finish failed",
        ),
    ] {
        let table = Table::set(once(status)).await;
        let agent = table.asked_agent(what);
        let refusal = Refusal::of(&table.su, Write::words_of(agent), refused).await;
        let _worker = Worker::start(&table.model, attempts).await;
        let request = table.ask(what).await;
        let end = table.over(&request).await;
        assert_eq!(
            table.said(&request).await,
            [degraded_provider_message()],
            "{what}: one sentence, the turn's own"
        );
        assert_eq!(table.asked(&request), 1, "{what}: the model is not asked");
        assert_eq!(refusal.tried().await, refused + 1, "{what}");
        assert_eq!(end.status, "failed", "{what}");
        let why: String =
            sqlx::query_scalar("SELECT error->>'reason' FROM agent_run WHERE id = $1")
                .bind(request.run)
                .fetch_one(&table.su)
                .await
                .expect("the run's error");
        assert!(
            why.contains(reason),
            "{what}: what went wrong is kept: {why}"
        );
        let job = table.job(request.job).await;
        assert_eq!((job.status.as_str(), job.attempts), ("failed", 2), "{what}");
        refusal.lift().await;
    }
}

/// CQ10 16. The connection breaks while a result is being written. The transaction runs again a moment later;
/// the model is not asked a second time for what it has already said.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_connection_that_breaks_under_a_result_costs_a_moment() {
    let mut twice: Vec<String> = Vec::new();
    for (what, calls) in [
        ("short", 1),  // an agent's answer: commit_turn
        ("tool", 1),   // an agent's card: record_tool_call
        ("helper", 1), // the helper's answer: team_ai_finish
        ("card", 1),   // the helper's card: run_team_ai_turn
        ("big", 3),    // a long piece of work: team_ai_task_begin, and two steps after it
        ("draw", 1),   // a picture handed on: team_ai_delegation_begin
    ] {
        let table = Table::set(company).await;
        table.room.seat_hermes(&table.su).await;
        table.model.shut("model");
        let _worker = Worker::start(&table.model, &[]).await;
        let request = table.ask(what).await;
        table.model.wait_for(&request.sent.mark, 1).await;
        let holder = table.hold(THE_JOB, request.job).await;
        table.model.open("model");
        until_waiting(&table.su, 1).await;
        table.cut_the_waiting().await;
        holder.rollback().await.expect("let the job go");
        table.over(&request).await;
        if table.asked(&request) != calls {
            twice.push(format!(
                "{what}: the model was asked {} times for {calls}",
                table.asked(&request)
            ));
        }
        assert_eq!(table.job(request.job).await.attempts, 1, "{what}");
    }
    assert!(twice.is_empty(), "{twice:#?}");
}

/// CQ-A 21, the half about a result that is refused. A tool ran without a card — or was refused without one —
/// and what it returned is in the room; the answer made of it is not. The next claim answers with what is
/// there: neither the model nor the tool is asked again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_a_tool_returned_is_the_answer_of_the_next_claim() {
    for (what, tool, returned) in [
        ("ran", "look_up", "cannot execute it"),
        ("refused", "card_suggest", "is not enabled for this agent"),
    ] {
        let table = Table::set(move |asked| match asked.nth {
            0 => Answer::call(Duration::ZERO, tool, json!({"what": "회의실"})),
            _ => Answer::text(Duration::ZERO, "한 번 더 물었어요."),
        })
        .await;
        let agent = table.asked_agent("short");
        let refusal = Refusal::of(&table.su, Write::words_of(agent), EVERY_TRY).await;
        let request = table.ask("short").await;
        // a tool that only reads and that its grant lets run without a person's word
        sqlx::query(
            "UPDATE outbox SET payload = payload || jsonb_build_object('tool_grants', $2::jsonb) WHERE id = $1",
        )
        .bind(request.job)
        .bind(json!([{"tool_name": "look_up", "approval_policy": "never",
                      "grant": "read", "risk_level": "read"}]))
        .execute(&table.su)
        .await
        .expect("grant the tool");
        let _worker = Worker::start(&table.model, &[]).await;
        let end = table.over(&request).await;
        let results = lines(&table, &request, "tool_result").await;
        assert_eq!(results.len(), 1, "{what}: {results:?}");
        assert!(results[0].contains(returned), "{what}: {results:?}");
        assert_eq!(
            lines(&table, &request, "text").await,
            results,
            "{what}: the answer is what the tool returned"
        );
        assert_eq!(table.asked(&request), 1, "{what}: the model is not asked");
        assert_eq!(lines(&table, &request, "tool_call").await.len(), 1);
        assert_eq!(end.status, "succeeded", "{what}");
        assert_eq!(table.job(request.job).await.status, "done", "{what}");
        refusal.lift().await;
    }
}

/// The room is a room: a line that a person deleted while the job waited is not said again out of what is left of it
/// in the database. The tool is not run again either; the turn has failed, and says so.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_result_that_was_deleted_meanwhile_is_not_said_again() {
    let table = Table::set(|asked| match asked.nth {
        0 => Answer::call(Duration::ZERO, "card_suggest", json!({"what": "회의실"})),
        _ => Answer::text(Duration::ZERO, "한 번 더 물었어요."),
    })
    .await;
    let agent = table.asked_agent("short");
    let refusal = Refusal::of(&table.su, Write::words_of(agent), EVERY_TRY).await;
    let mut worker = Worker::start(&table.model, &[]).await;
    let request = table.ask("short").await;
    until("the job goes back", || async {
        table.job(request.job).await.status == "pending" && table.asked(&request) > 0
    })
    .await;
    worker.kill();
    let kept: Option<String> = sqlx::query_scalar(
        "UPDATE message SET state = 'deleted', body = NULL, deleted_at = now() \
          WHERE workspace_id = $1 AND run_id = $2 AND type = 'tool_result' RETURNING props->>'output'",
    )
    .bind(table.room.workspace)
    .bind(request.run)
    .fetch_one(&table.su)
    .await
    .expect("a person deletes the line, as the route does");
    assert!(kept.is_some(), "control: the text is still in the row");
    let _next = Worker::start(&table.model, &[]).await;
    let end = table.over(&request).await;
    assert_eq!(
        lines(&table, &request, "text").await,
        [degraded_provider_message()]
    );
    assert_eq!((end.status.as_str(), table.asked(&request)), ("failed", 1));
    refusal.lift().await;
}

/// CQ2-8 for the ends that say nothing: the time was up before the model was asked, or the run had no steps
/// left when the model wanted a tool. The run used to stay `running` under a closed job when it could not be
/// marked, or — handed back — would have begun again from the start. In the second case the run cannot even be
/// marked for the time in between: the job goes back on its own, and says all the same what is left of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_end_without_a_word_is_kept_too() {
    for (what, sql, status, refused, calls) in [
        (
            "short",
            "UPDATE agent_run SET deadline_at = now() - interval '1 second' WHERE id = $1",
            "timed_out",
            EVERY_TRY,
            0,
        ),
        (
            "tool",
            "UPDATE agent_run SET step_count = max_steps WHERE id = $1",
            "failed",
            2 * EVERY_TRY,
            1,
        ),
    ] {
        let table = Table::set(company).await;
        let request = table.ask(what).await;
        sqlx::query(sql)
            .bind(request.run)
            .execute(&table.su)
            .await
            .expect("the run may not go on");
        let refusal = Refusal::of(&table.su, Write::status_of(request.run, status), refused).await;
        let _worker = Worker::start(&table.model, &[]).await;
        until("the job is closed", || async {
            let job = table.job(request.job).await;
            job.status == "done" || job.status == "failed"
        })
        .await;
        assert_eq!(table.run_status(request.run).await, status, "{what}");
        assert_eq!(table.asked(&request), calls, "{what}");
        assert_eq!(table.job(request.job).await.attempts, 2, "{what}");
        assert_eq!(refusal.tried().await, refused + 1, "{what}");
        assert!(
            lines(&table, &request, "text").await.is_empty(),
            "{what}: nothing is said"
        );
        refusal.lift().await;
    }
}

/// The person presses stop: the two statements of the route's transaction that end the work (the server's
/// `cancel_run_and_cleanup_in_tx`). Was there anything to stop?
async fn press_stop(table: &Table, run: Uuid) -> bool {
    let workspace = table.room.workspace;
    with_tenant_tx(&table.app, workspace, move |conn| {
        Box::pin(async move {
            let why = json!({"code": "human_cancelled"});
            let stopped = momo_agent::cancel_run_in_tx(conn, workspace, run, &why).await?;
            if stopped {
                momo_outbox::retire_pending_agent_jobs_for_run_in_tx(conn, workspace, run).await?;
            }
            Ok(stopped)
        })
    })
    .await
    .expect("the stop")
}

/// CQ2-8 · 9. The company was paid for an answer, and the sentence of the turn that failed is refused. The count goes
/// back with the job and is written once: with the sentence, or — when a person has stopped the work in the
/// meantime and there is no sentence any more — on its own. A stop ends the jobs that wait; this one waits with
/// money on it, so it is left for the next claim, which has nothing else to do. (A turn that has failed can be
/// stopped while the helper's longer work is still open: that is the second case.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_was_spent_is_paid_for_once_by_whoever_ends_the_turn() {
    // what is asked, whether the person stops it, how often its words are refused, and how often the model is asked
    for (what, stopped, refused, calls) in [
        ("empty", false, EVERY_TRY, 1),
        ("big", true, 2 * EVERY_TRY, 3),
    ] {
        let table = Table::set(company).await;
        let agent = table.asked_agent(what);
        let refusal = Refusal::of(&table.su, Write::words_of(agent), refused).await;
        let mut worker = Worker::start(&table.model, &one_attempt()).await;
        let request = table.ask(what).await;
        let waiting = || async {
            sqlx::query_as::<_, (i64, serde_json::Value)>(
                "SELECT id, payload->'finish_only' FROM outbox \
                  WHERE kind = 'agent_job' AND status = 'pending' AND payload ? 'finish_only' \
                    AND lower(payload->>'run_id') = $1",
            )
            .bind(request.run.to_string())
            .fetch_optional(&table.su)
            .await
            .expect("the run's jobs")
        };
        until("the job goes back", || async { waiting().await.is_some() }).await;
        worker.kill();
        let (job, left) = waiting().await.expect("the job that waits");
        let mut mark = json!({"end": {"sentence": "provider_failed"},
                              "spent": {"prompt": 100, "completion": 20, "cached": 0, "reasoning": 0,
                                        "estimated": false, "searches": 0, "model": "gpt-turns"}});
        if what == "big" {
            // the helper's report names its model, and is the one the ledger goes by
            mark["spent"]["reported_model"] = json!("gpt-turns");
        }
        assert_eq!(
            left, mark,
            "{what}: a code, numbers and the name of a model, nothing that was said"
        );
        assert_eq!(
            table.spent(request.run).await.rows,
            calls - 1,
            "{what}: the last call is not written yet"
        );
        assert_eq!(table.run_status(request.run).await, "failed", "{what}");
        if stopped {
            assert!(press_stop(&table, request.run).await, "{what}: control");
        }
        let _next = Worker::start(&table.model, &one_attempt()).await;
        until("the count is on the ledger", || async {
            table.spent(request.run).await.rows == calls
        })
        .await;
        until("the job is closed", || async {
            ["done", "failed"].contains(&table.job(job).await.status.as_str())
        })
        .await;
        assert_eq!(
            table.spent(request.run).await,
            Spent {
                rows: calls,
                prompt: 100 * calls,
                completion: 20 * calls,
                searches: 0
            },
            "{what}"
        );
        assert_eq!(table.asked(&request) as i64, calls, "{what}");
        let said = lines(&table, &request, "text").await;
        let status = table.run_status(request.run).await;
        if stopped {
            assert_eq!((status.as_str(), said.len()), ("cancelled", 0), "{what}");
        } else {
            assert_eq!(status, "failed", "{what}");
            assert_eq!(said, [degraded_provider_message()], "{what}");
        }
        refusal.lift().await;
    }
}

/// CQ2-8, F. A transaction is written again because the database may be itself a moment later. What a person has done
/// meanwhile stays done: the run is stopped, the channel is archived, and the card would be refused the same way four
/// times over — four seconds in which nobody else's request was looked at.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_would_be_refused_again_is_not_written_again() {
    const STOPS: &str =
        "UPDATE agent_run SET status = 'cancelled', finished_at = now() WHERE id = $1";
    const ARCHIVES: &str = "UPDATE channel SET archived_at = now() \
                             WHERE id = (SELECT channel_id FROM agent_run WHERE id = $1)";
    for (what, does) in [("tool", STOPS), ("tool", ARCHIVES), ("card", ARCHIVES)] {
        let table = Table::set(company).await;
        table.model.shut("model");
        let worker = Worker::start(&table.model, &[]).await;
        let request = table.ask(what).await;
        table.model.wait_for(&request.sent.mark, 1).await;
        sqlx::query(does)
            .bind(request.run)
            .execute(&table.su)
            .await
            .expect("the person does it");
        table.model.open("model");
        until("the job is closed", || async {
            ["done", "failed"].contains(&table.job(request.job).await.status.as_str())
        })
        .await;
        until("what was asked is paid for", || async {
            table.spent(request.run).await.rows > 0
        })
        .await;
        let log = worker.text();
        assert!(
            !log.contains("it is tried again"),
            "{what}, {does}: tried again for nothing\n{log}"
        );
        assert!(
            lines(&table, &request, "approval_request").await.is_empty(),
            "{what}, {does}"
        );
        assert_eq!(table.asked(&request), 1, "{what}, {does}");
        assert_eq!(table.spent(request.run).await.rows, 1, "{what}, {does}");
        assert!(
            table.job(request.job).await.attempts <= 2,
            "{what}, {does}: at most one more claim, to see what was done"
        );
    }
}

/// The first greeting of somebody who has just joined, as the server asks for it: its job names no run.
async fn greeting(table: &Table) -> i64 {
    let (workspace, channel) = (table.room.workspace, table.room.channel);
    let (person, agent) = (table.room.people[0], table.room.agents[0]);
    with_tenant_tx(&table.app, workspace, move |conn| {
        Box::pin(async move {
            let job = json!({
                "workspace_id": workspace, "channel_id": channel, "agent_member_id": agent,
                "author_member_id": person, "model": "gpt-turns", "prompt": "[[welcome-1]] 첫 인사",
                "welcome_kind": "opener", "created_from": "server.welcome.kickoff.v1",
            });
            momo_outbox::emit_outbox(
                &mut *conn,
                workspace,
                momo_outbox::OutboxKind::AgentJob,
                "publish",
                &job,
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("the greeting's job")
}

/// CQ-A 18 for a greeting, whose run is made by the worker. Its job did not say which run that was, so nobody could
/// find what had been left of it: the model was asked again, or — after the last attempt — nobody was told at all.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_greeting_that_failed_is_told_by_the_next_claim() {
    for once in [true, false] {
        let table = Table::set(|_| Answer::text(Duration::ZERO, "").costing(70, 30, 0)).await;
        let agent = table.room.agents[0];
        let refusal = Refusal::of(&table.su, Write::words_of(agent), EVERY_TRY).await;
        let job = greeting(&table).await;
        let set: &[(&str, String)] = if once { &one_attempt() } else { &[] };
        let _worker = Worker::start(&table.model, set).await;
        until("the greeting is over", || async {
            ["done", "failed"].contains(&table.job(job).await.status.as_str())
        })
        .await;
        let (run, status): (Uuid, String) =
            sqlx::query_as("SELECT id, status::text FROM agent_run WHERE workspace_id = $1")
                .bind(table.room.workspace)
                .fetch_one(&table.su)
                .await
                .expect("the greeting's run");
        let said: Vec<String> = sqlx::query_scalar(
            "SELECT COALESCE(body, '') FROM message WHERE workspace_id = $1 AND author_member_id = $2",
        )
        .bind(table.room.workspace)
        .bind(agent)
        .fetch_all(&table.su)
        .await
        .expect("what the agent said");
        assert_eq!(said, [degraded_provider_message()], "one attempt = {once}");
        assert_eq!(status, "failed", "one attempt = {once}");
        assert_eq!(
            (
                table.model.count(Door::Model, "welcome-1"),
                table.job(job).await.attempts
            ),
            (1, 2),
            "one attempt = {once}: asked once, told by the next claim"
        );
        assert_eq!(
            table.spent(run).await,
            Spent {
                rows: 1,
                prompt: 70,
                completion: 30,
                searches: 0
            },
            "one attempt = {once}"
        );
        refusal.lift().await;
    }
}

/// CQ2-8, the last resort. A sentence that can never be written is given up three claims past the cap, with a
/// line in the log, and the agent's next request is answered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_sentence_that_cannot_be_written_does_not_hold_the_line_for_ever() {
    let table = Table::set(once(500)).await;
    let agent = table.asked_agent("short");
    let refusal = Refusal::of(&table.su, Write::words_of(agent), i64::MAX).await;
    let worker = Worker::start(&table.model, &one_attempt()).await;
    let request = table.ask("short").await;
    let end = table.over(&request).await;
    let job = table.job(request.job).await;
    assert_eq!((job.status.as_str(), job.attempts), ("failed", 5));
    assert_eq!(
        refusal.tried().await,
        4 * EVERY_TRY,
        "the first claim and three past the cap"
    );
    assert_eq!((table.asked(&request), end.status.as_str()), (1, "failed"));
    assert!(table.said(&request).await.is_empty());
    assert!(
        worker
            .text()
            .contains("the end of a turn could not be written"),
        "{}",
        worker.text()
    );
    refusal.lift().await;
    // the company answers everybody but the first
    let next = table.ask("short").await;
    table.model.wait_for(&next.sent.mark, 1).await;
}

/// CQ8-6. A second message joins a request that nobody has started — but not one that only has its end left to
/// write: it would vanish with it. A run that could not be marked is still `queued`, so the job has to say so.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn nothing_is_folded_into_a_job_that_only_has_an_end_to_write() {
    let table = Table::set(company).await;
    let request = table.ask("short").await;
    let (workspace, channel, root) = (
        table.room.workspace,
        table.room.channel,
        request.sent.trigger,
    );
    let agent = table.asked_agent("short");
    sqlx::query(
        "UPDATE agent_run SET input = input || '{\"addressing\": \"dm_implicit\"}' WHERE id = $1",
    )
    .bind(request.run)
    .execute(&table.su)
    .await
    .expect("a request of a conversation of two");
    let find = || async {
        with_tenant_tx(&table.app, workspace, move |conn| {
            Box::pin(async move {
                let dm = momo_agent::find_unclaimed_dm_run_in_tx(conn, workspace, agent, channel)
                    .await?;
                let thread = momo_agent::find_unclaimed_thread_run_in_tx(
                    conn, workspace, agent, channel, root,
                )
                .await?;
                Ok((dm.map(|turn| turn.run_id), thread.map(|turn| turn.run_id)))
            })
        })
        .await
        .expect("look for a turn to join")
    };
    let waiting: (Option<Uuid>, Option<Uuid>) = (Some(request.run), Some(request.run));
    assert_eq!(find().await, waiting, "nobody has started it");
    sqlx::query(
        "UPDATE outbox SET payload = payload || '{\"finish_only\": {\"end\": {\"failed\": \"why\"}}}' WHERE id = $1",
    )
    .bind(request.job)
    .execute(&table.su)
    .await
    .expect("only its end is left");
    assert_eq!(find().await, (None, None));
}

/// CQ2-7, seen once by chance in the suites. The first owner has lost the job and does not know: it puts its
/// call card up (the channel's counter, the asker's message, then the run) while the new owner starts the turn
/// (the run, then the asker's message). The card's transaction now takes the run first, like every other; and the eye
/// no longer waits for a line that merely stands under its message.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_call_card_and_the_start_of_a_new_owner_do_not_wait_for_each_other() {
    let table = Table::set(company).await;
    let deadlocks = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()",
        )
        .fetch_one(&table.su)
        .await
        .expect("pg_stat_database")
    };
    let before = deadlocks().await;
    table.model.shut("model");
    let first = Worker::start(&table.model, &[]).await;
    let request = table.ask("tool").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    let holder = table
        .hold(
            "SELECT 1 FROM message WHERE id = $1 FOR UPDATE",
            request.sent.trigger,
        )
        .await;
    table.model.open("model");
    until_waiting(&table.su, 1).await;
    table.lease_runs_out(request.job).await;
    let second = Worker::start(&table.model, &[]).await;
    until_waiting(&table.su, 2).await;
    holder.rollback().await.expect("let the message go");
    let end = table.over(&request).await;
    assert_eq!(end.status, "awaiting_approval");
    assert_eq!(lines(&table, &request, "approval_request").await.len(), 1);
    drop((first, second)); // a backend reports its deadlocks when it leaves
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(deadlocks().await - before, 0);
}
