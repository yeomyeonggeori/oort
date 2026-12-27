//! ADR-0245 CQ6-1 (#8097) — a tool that an agent calls does its work once for the job that called it, and what it did
//! and the line that says so are one commit.
//!
//! The **shipped worker binary** runs as a child process against a real Postgres that a test makes refuse or wait, and
//! against a model that is a real HTTP server on the loopback ([`slow_model`]). The tool is the one that leaves
//! something new behind each time it runs: `work.session.spawn` opens a work session.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> … \
//!   cargo test -p momo-agent-worker --test tool_once_pg -- --ignored --test-threads=1
//! ```
//!
//! `TURN_WORKER_BIN` runs the same tests against another build of the worker.
//!
//! | test | ADR-0245 | revert that makes it red |
//! |---|---|---|
//! | `an_approved_session_is_opened_once_when_the_model_fails_after_it` | CQ6-1, CQ-A 11, CQ10 7 | do not look for what an approved call returned before (`result_line_in_tx`) |
//! | `an_id_that_comes_again_is_another_call` | CQ6-1, CQ-A 11 | take a line that is older than the job for this call's result; look for the line by the call's id alone |
//! | `a_session_allowed_in_advance_is_opened_once_when_its_worker_dies` | CQ6-1, CQ-A 21, CQ10 23 | leave `ran_now` off the job (`hold_claimed_job_in_tx` with `None`) |
//! | `a_refused_result_undoes_the_session_with_it` | CQ6-1, CQ-A 11 · 21 | write the result in a transaction of its own |
//! | `two_owners_of_one_call_open_one_session` | CQ6-1, CQ-A 11, CQ10 7 | drop `hold_claimed_job_in_tx` from the tool's transaction |
//! | `a_session_ends_and_a_card_stands_with_the_line_that_says_so` | CQ6-1 | as `a_refused_result_…`, for the other tools |
//! | `a_paid_session_is_settled_with_the_line_that_says_it_ended` | CQ6-1 | the same, under the locks of a machine that costs money |
//!
//! ADR-0241 D6 (#8175) — and in a conversation that takes nothing new it does none:
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `an_approved_tool_does_not_run_where_nothing_new_is_said` | do not ask before the tool (`look_before`), or let the turn go on after it |
//! | `a_conversation_shut_while_a_tool_is_at_work_undoes_it` | leave the line out and keep what the tool did (`send_run_line_or_skip_in_tx` in `write_result_in_tx`) |
//! | `a_job_that_comes_back_runs_no_tool_where_nothing_new_is_said` | do not look for what an approved call returned before (`result_line_in_tx`) |

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use momo_agent::approval::{
    decision_event_payload, decision_receipt, lock_approval_in_tx, mark_approval_decided_in_tx,
    record_decision_in_tx, resume_job_payload,
};
use momo_db::with_tenant_tx;
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind, RESUME_APPROVAL_JOB_METHOD};
use momo_t3::{
    bind_cloud_host_in_tx, create_work_session_in_tx, reserve_provisioning_slot_in_tx,
    start_usage_in_tx, with_t3_lifecycle_tx, NewWorkSession, T3Error, T3LockLadder,
};
use serde_json::{json, Value};
use sqlx::{Postgres, Transaction};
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
use turn_rooms::{until_waiting, Worker};
use turn_table::{until, Request, Table, THE_COUNTER};

const NOW: Duration = Duration::ZERO;
/// A session's place in the workspace is taken under this lock: whoever opens one stands here first.
const THE_PLACES: &str = "SELECT 1 FROM work_pool WHERE workspace_id = $1 FOR UPDATE";
const THE_RUN: &str = "SELECT 1 FROM agent_run WHERE id = $1 FOR UPDATE";
const ENDED: &str =
    "SELECT count(*) FROM work_session WHERE workspace_id = $1 AND status = 'ended'";

fn opens_a_session() -> Answer {
    Answer::call(
        NOW,
        "work_session_spawn",
        json!({"tool": "codex", "label": "리팩터링"}),
    )
}

/// A room whose agent may open a work session, and the machine it would open on.
struct Desk {
    table: Table,
    agent: Uuid,
    host: Uuid,
}

impl Desk {
    async fn set(script: impl Fn(&Asked) -> Answer + Send + Sync + 'static) -> Desk {
        let table = Table::set(script).await;
        let desk = Desk {
            agent: table.room.agents[0],
            host: Uuid::new_v4(),
            table,
        };
        for statement in [
            "UPDATE agent SET owner_human_id = $2 WHERE workspace_id = $1 AND $3::uuid IS NOT NULL",
            "INSERT INTO work_tool_profile \
               (workspace_id, tool_key, display_name, launch_template, enabled, created_by, updated_by) \
             SELECT $1, 'codex', 'codex', '{\"command\": \"codex\", \"arguments\": []}', true, $2, $2 \
              WHERE $3::uuid IS NOT NULL \
             ON CONFLICT (workspace_id, tool_key) DO UPDATE SET enabled = true",
            "INSERT INTO work_host \
               (id, workspace_id, scope, owner_member_id, type, display_name, public_key, capabilities, last_seen_at) \
             VALUES ($3, $1, 'workspace', $2, 'workd', '팀 VPS', \
                     encode(uuid_send($3) || uuid_send($3), 'base64'), '{}', clock_timestamp())",
            "INSERT INTO work_pool (workspace_id) SELECT $1 WHERE $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL \
             ON CONFLICT (workspace_id) DO NOTHING",
        ] {
            sqlx::query(statement)
                .bind(desk.table.room.workspace)
                .bind(desk.table.room.owner)
                .bind(desk.host)
                .execute(&desk.table.su)
                .await
                .unwrap_or_else(|error| panic!("{statement}: {error}"));
        }
        desk
    }

    /// The owner of the machine has said yes to this tool once and for all (ADR-0114 D5): no card is raised.
    async fn allow_in_advance(&self) {
        sqlx::query(
            "INSERT INTO work_auto_approve (workspace_id, host_owner_member_id, tool) VALUES ($1, $2, 'codex')",
        )
        .bind(self.table.room.workspace)
        .bind(self.table.room.owner)
        .execute(&self.table.su)
        .await
        .expect("allow the tool in advance");
    }

    /// A session of the owner's that has been running for a minute on a machine that is paid by the second.
    async fn paid_session(&self) -> Uuid {
        let (workspace, owner) = (self.table.room.workspace, self.table.room.owner);
        let channel = self.table.room.channel;
        let (host, machine) = (Uuid::new_v4(), Uuid::new_v4());
        for statement in [
            "INSERT INTO credit_entry (workspace_id, delta_micro_usd, reason, ref_id) \
             SELECT $1, 1000000000, 'topup', $4 WHERE $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL",
            "INSERT INTO work_host \
               (id, workspace_id, scope, owner_member_id, type, display_name, public_key, last_seen_at) \
             SELECT $3, $1, 'workspace', $2, 'cloud', '클라우드', \
                    encode(uuid_send($3) || uuid_send($3), 'base64'), clock_timestamp() \
              WHERE $4::uuid IS NOT NULL",
            "INSERT INTO work_cloud_host \
               (id, workspace_id, requester_member_id, provider, provider_sandbox_id, \
                bootstrap_token_digest, bootstrap_expires_at, unit_rate_micro_usd_second) \
             SELECT $4, $1, $2, 'mock-a', $4::text, \
                    replace($3::text || $4::text, '-', ''), now() + interval '1 hour', 25",
        ] {
            sqlx::query(statement)
                .bind(workspace)
                .bind(owner)
                .bind(host)
                .bind(machine)
                .execute(&self.table.su)
                .await
                .unwrap_or_else(|error| panic!("{statement}: {error}"));
        }
        let locks = T3LockLadder::host(machine)
            .with_work_pool()
            .with_workspace_credit();
        let session = with_t3_lifecycle_tx(&self.table.app, workspace, locks, move |conn| {
            Box::pin(async move {
                reserve_provisioning_slot_in_tx(conn, workspace, owner).await?;
                bind_cloud_host_in_tx(conn, workspace, machine, host).await?;
                let card = NewMessage::text(channel, owner, "작업을 시작했어요");
                let card = send_message_in_tx(conn, workspace, card)
                    .await
                    .map_err(T3Error::from)?;
                let new = NewWorkSession {
                    channel_id: channel,
                    member_id: owner,
                    host_id: host,
                    root_message_id: card.message.id,
                    tool: "codex".to_string(),
                    label: "리팩터링".to_string(),
                };
                let session = create_work_session_in_tx(conn, workspace, new).await?;
                start_usage_in_tx(conn, workspace, session.id, host).await?;
                Ok(session.id)
            })
        })
        .await
        .expect("a session on a paid machine");
        sqlx::query(
            "UPDATE work_host_usage_interval i SET started_at = i.started_at - interval '1 minute' \
               FROM work_host_usage u WHERE u.id = i.usage_id AND u.session_id = $1",
        )
        .bind(session)
        .execute(&self.table.su)
        .await
        .expect("a minute goes by");
        session
    }

    /// Wait for the card, say yes to it and put the job in line that the decision route puts there. Its number.
    async fn approve(&self, request: &Request) -> i64 {
        until("the run waits for a person", || async {
            self.table.run_status(request.run).await == "awaiting_approval"
        })
        .await;
        let approval: Uuid =
            sqlx::query_scalar("SELECT id FROM approval WHERE run_id = $1 AND status = 'pending'")
                .bind(request.run)
                .fetch_one(&self.table.su)
                .await
                .expect("the card");
        let (workspace, owner) = (self.table.room.workspace, self.table.room.owner);
        let (agent, host) = (self.agent, self.host);
        with_tenant_tx(&self.table.app, workspace, move |conn| {
            Box::pin(async move {
                let approval = lock_approval_in_tx(conn, workspace, approval)
                    .await?
                    .expect("a pending approval");
                let now = chrono::Utc::now();
                let event = decision_event_payload(&approval, "approved", Some(owner), now, None);
                mark_approval_decided_in_tx(conn, approval.id, "approved", owner, now, None)
                    .await?;
                let receipt = decision_receipt(approval.id, "approved", Some(owner), now, None);
                record_decision_in_tx(
                    conn,
                    workspace,
                    approval.id,
                    Uuid::new_v4(),
                    owner,
                    true,
                    "approved",
                    None,
                    &receipt,
                )
                .await?;
                assert!(momo_agent::requeue_run_from_approval_in_tx(conn, approval.run_id).await?);
                emit_outbox(
                    conn,
                    workspace,
                    OutboxKind::AgentJob,
                    RESUME_APPROVAL_JOB_METHOD,
                    &resume_job_payload(workspace, &approval, owner, &event, Some(host)),
                    Some(agent),
                )
                .await
                .map_err(momo_db::DbError::from)?;
                Ok(())
            })
        })
        .await
        .expect("the decision");
        self.number("SELECT max(id) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'")
            .await
    }

    async fn number(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .bind(self.table.room.workspace)
            .fetch_one(&self.table.su)
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"))
    }

    /// Sessions opened, and orders sent to a machine to start one.
    async fn opened(&self) -> (i64, i64) {
        (
            self.number("SELECT count(*) FROM work_session WHERE workspace_id = $1")
                .await,
            self.number(
                "SELECT count(*) FROM work_control WHERE workspace_id = $1 AND kind = 'spawn'",
            )
            .await,
        )
    }

    /// What the room was told of the calls of this request.
    async fn results(&self, request: &Request) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT body FROM message WHERE run_id = $1 AND type = 'tool_result' ORDER BY seq",
        )
        .bind(request.run)
        .fetch_all(&self.table.su)
        .await
        .expect("the results")
    }

    async fn answer(&self, request: &Request) -> String {
        self.table
            .said(request)
            .await
            .pop()
            .expect("something is said")
    }
}

/// CQ-A 11, CQ10 7. A person approves the call, the session is open, and then the model fails. The next attempt
/// begins with the same approved call: it is answered with what stands in the room, not run again — nor when somebody
/// has deleted that line in the meantime.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_approved_session_is_opened_once_when_the_model_fails_after_it() {
    for deleted in [false, true] {
        let desk = Desk::set(|asked| match asked.nth {
            0 => opens_a_session(),
            1 => Answer::status(NOW, 503).behind("the failure"),
            _ => Answer::text(NOW, "세션을 열어 두었어요."),
        })
        .await;
        desk.table.model.shut("the failure");
        let _worker = Worker::start(&desk.table.model, &[]).await;
        let request = desk.table.ask("short").await;
        desk.approve(&request).await;
        desk.table.model.wait_for(&request.sent.mark, 2).await;
        let results = desk.results(&request).await;
        assert_eq!(results.len(), 1, "{results:?}");
        assert!(
            results[0].starts_with("Started work session"),
            "{results:?}"
        );
        if deleted {
            sqlx::query("UPDATE message SET body = NULL, deleted_at = now() WHERE run_id = $1 AND type = 'tool_result'")
                .bind(request.run)
                .execute(&desk.table.su)
                .await
                .expect("delete the line");
        }
        desk.table.model.open("the failure");
        let end = desk.table.over(&request).await;

        assert_eq!(desk.opened().await, (1, 1), "sessions, orders to start one");
        assert_eq!(
            (end.status.as_str(), desk.table.asked(&request)),
            ("succeeded", 3)
        );
        let last = desk.table.model.heard().pop().expect("a request").body;
        let told = last.to_string();
        assert_eq!(
            (told.contains(&results[0]), told.contains("not run again")),
            (!deleted, deleted),
            "the attempt that answers knows what the tool did: {told}"
        );
        assert_eq!(
            desk.answer(&request).await,
            "세션을 열어 두었어요.",
            "the model goes on after an approved call; the tool's own words are not the answer"
        );
    }
}

/// Some providers count their calls anew in every answer. What a person has approved is done, also when an earlier call
/// of the same run had the same id: that one's result is not this one's. It has a line of its own, and so it too is done
/// once when the model fails after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_id_that_comes_again_is_another_call() {
    let desk = Desk::set(|asked| match asked.nth {
        0 | 1 => opens_a_session().numbered("call_0"),
        2 => Answer::status(NOW, 503),
        _ => Answer::text(NOW, "둘 다 열어 두었어요."),
    })
    .await;
    let _worker = Worker::start(&desk.table.model, &[]).await;
    let request = desk.table.ask("short").await;
    desk.approve(&request).await;
    desk.approve(&request).await;
    let end = desk.table.over(&request).await;
    assert_eq!(desk.opened().await, (2, 2), "sessions, orders to start one");
    let results = desk.results(&request).await;
    assert_eq!(results.len(), 2, "each has its line: {results:?}");
    assert_eq!(
        (end.status.as_str(), desk.table.asked(&request)),
        ("succeeded", 4)
    );
}

/// CQ-A 21, CQ10 23. The owner has allowed the tool in advance: it runs without a card, under a call id the model
/// makes up anew each time it is asked. The worker dies with the session open and the answer not written. Whoever
/// takes the job answers with what the tool returned, and asks nobody.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_session_allowed_in_advance_is_opened_once_when_its_worker_dies() {
    let desk = Desk::set(|_| opens_a_session()).await;
    desk.allow_in_advance().await;
    let refusal = Refusal::of(&desk.table.su, Write::words_of(desk.agent), i64::MAX).await;
    let mut worker = Worker::start(&desk.table.model, &[]).await;
    let request = desk.table.ask("short").await;
    until("the answer is tried", || async {
        refusal.tried().await > 0
    })
    .await;
    worker.kill();
    refusal.lift().await;
    assert_eq!(desk.opened().await, (1, 1), "the tool has run");

    desk.table.lease_runs_out(request.job).await;
    let _next = Worker::start(&desk.table.model, &[]).await;
    let end = desk.table.over(&request).await;
    assert_eq!(desk.opened().await, (1, 1), "sessions, orders to start one");
    assert_eq!(
        (end.status.as_str(), desk.table.asked(&request)),
        ("succeeded", 1),
        "the model is not asked again"
    );
    assert!(desk
        .answer(&request)
        .await
        .starts_with("Started work session"));
}

/// The line that says what a tool did is part of what it did: a database that refuses the one undoes the other. It is
/// then written again in the same turn, both together (CQ2-8), and the model hears nothing of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_refused_result_undoes_the_session_with_it() {
    let mut wrong: Vec<String> = Vec::new();
    for in_advance in [false, true] {
        let desk = Desk::set(move |asked| match asked.nth {
            0 => opens_a_session(),
            _ if in_advance => opens_a_session(),
            _ => Answer::text(NOW, "세션을 열어 두었어요."),
        })
        .await;
        if in_advance {
            desk.allow_in_advance().await;
        }
        let refusal = Refusal::of(&desk.table.su, Write::results_of(desk.agent), 2).await;
        let _worker = Worker::start(&desk.table.model, &[]).await;
        let request = desk.table.ask("short").await;
        if !in_advance {
            desk.approve(&request).await;
        }
        let end = desk.table.over(&request).await;
        let came = (
            desk.opened().await,
            desk.results(&request).await.len(),
            refusal.tried().await,
            desk.table.asked(&request),
            end.status,
        );
        let calls = if in_advance { 1 } else { 2 };
        if came != ((1, 1), 1, 3, calls, "succeeded".to_string()) {
            wrong.push(format!("in advance: {in_advance}: {came:?}"));
        }
        refusal.lift().await;
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// CQ-A 11, CQ10 7. The first owner stands inside the tool when its lease runs out, and a second worker comes to the
/// same place. Both would go on to open a session; the one that no longer holds the job takes back all of its own.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn two_owners_of_one_call_open_one_session() {
    let mut wrong: Vec<String> = Vec::new();
    for in_advance in [false, true] {
        let desk = Desk::set(move |asked| match asked.nth {
            0 => opens_a_session(),
            _ if in_advance => opens_a_session(),
            _ => Answer::text(NOW, "세션을 열어 두었어요."),
        })
        .await;
        if in_advance {
            desk.allow_in_advance().await;
        }
        let places = desk.table.hold(THE_PLACES, desk.table.room.workspace).await;
        let first = Worker::start(&desk.table.model, &[]).await;
        let request = desk.table.ask("short").await;
        let job = if in_advance {
            request.job
        } else {
            desk.approve(&request).await
        };
        until_waiting(&desk.table.su, 1).await;
        desk.table.lease_runs_out(job).await;
        let second = Worker::start(&desk.table.model, &[]).await;
        until_waiting(&desk.table.su, 2).await;
        places.rollback().await.expect("let the places go");
        let end = desk.table.over(&request).await;
        // the one that lost has to come to its end as well
        until("both are through", || async {
            [&first, &second]
                .iter()
                .any(|worker| worker.text().contains("no longer this claim's"))
        })
        .await;
        let came = (
            desk.opened().await,
            desk.results(&request).await.len(),
            end.status,
        );
        if came != ((1, 1), 1, "succeeded".to_string()) {
            wrong.push(format!("in advance: {in_advance}: {came:?}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// The other tools that do something: a session that is ended, and a card that suggests a command. While the line that
/// says so is refused nothing of it can be seen, and then all of it at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_session_ends_and_a_card_stands_with_the_line_that_says_so() {
    let next: Arc<Mutex<(&'static str, Value)>> = Arc::new(Mutex::new((
        "work_session_spawn",
        json!({"tool": "codex", "label": "리팩터링"}),
    )));
    let says = Arc::clone(&next);
    let desk = Desk::set(move |asked| {
        let (tool, arguments) = says.lock().expect("what the model says").clone();
        match asked.nth {
            0 => Answer::call(NOW, tool, arguments),
            _ => Answer::text(NOW, "다 했어요."),
        }
    })
    .await;
    desk.allow_in_advance().await;
    let opens = Worker::start(&desk.table.model, &[]).await;
    desk.table.over(&desk.table.ask("short").await).await;
    drop(opens);
    let session: Uuid = sqlx::query_scalar("SELECT id FROM work_session WHERE workspace_id = $1")
        .bind(desk.table.room.workspace)
        .fetch_one(&desk.table.su)
        .await
        .expect("a session");

    let ended = "SELECT count(*) FROM work_session WHERE workspace_id = $1 AND status = 'ended'";
    let cards =
        "SELECT count(*) FROM message WHERE workspace_id = $1 AND props ? 'momo.command_suggest'";
    let mut wrong: Vec<String> = Vec::new();
    for (tool, arguments, effect, says) in [
        (
            "work_session_end",
            json!({"session_id": session}),
            ended,
            "Ended work session",
        ),
        (
            "card_suggest",
            json!({"commandId": "ai.connect", "body": "AI를 연결해 보세요."}),
            cards,
            "",
        ),
    ] {
        *next.lock().expect("what the model says") = (tool, arguments);
        let refusal = Refusal::of(&desk.table.su, Write::results_of(desk.agent), 2).await;
        let request = desk.table.ask("short").await;
        sqlx::query(
            "UPDATE outbox SET payload = payload || '{\"enabled_tools\": [\"card_suggest\"]}' WHERE id = $1",
        )
        .bind(request.job)
        .execute(&desk.table.su)
        .await
        .expect("the agent may suggest");
        let _worker = Worker::start(&desk.table.model, &[]).await;
        if tool == "work_session_end" {
            desk.approve(&request).await;
        }
        until("the line is refused", || async {
            refusal.tried().await > 0
        })
        .await;
        let early = desk.number(effect).await;
        let end = desk.table.over(&request).await;
        let results = desk.results(&request).await;
        let came = (
            early,
            desk.number(effect).await,
            results.len(),
            refusal.tried().await,
            end.status,
        );
        if came != (0, 1, 1, 3, "succeeded".to_string()) || !results[0].starts_with(says) {
            wrong.push(format!("{tool}: {came:?} {results:?}"));
        }
        refusal.lift().await;
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// The end of a session on a machine that costs money settles what it used. That stands with the line that says so as
/// well, under the locks of such a machine: refused with it, and then settled once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_paid_session_is_settled_with_the_line_that_says_it_ended() {
    let session: Arc<OnceLock<Uuid>> = Arc::default();
    let which = Arc::clone(&session);
    let desk = Desk::set(move |asked| match asked.nth {
        0 => Answer::call(NOW, "work_session_end", json!({"session_id": which.get()})),
        _ => Answer::text(NOW, "끝내 두었어요."),
    })
    .await;
    session.set(desk.paid_session().await).expect("one session");
    let settled =
        "SELECT count(*) FROM credit_entry WHERE workspace_id = $1 AND reason = 't3_usage'";
    let ended = "SELECT count(*) FROM work_session WHERE workspace_id = $1 AND status = 'ended'";

    let refusal = Refusal::of(&desk.table.su, Write::results_of(desk.agent), 2).await;
    let _worker = Worker::start(&desk.table.model, &[]).await;
    let request = desk.table.ask("short").await;
    desk.approve(&request).await;
    until("the line is refused", || async {
        refusal.tried().await > 0
    })
    .await;
    let early = (desk.number(settled).await, desk.number(ended).await);
    let end = desk.table.over(&request).await;
    let results = desk.results(&request).await;
    assert_eq!(
        (early, refusal.tried().await, end.status.as_str()),
        ((0, 0), 3, "succeeded"),
        "{results:?}"
    );
    assert_eq!(
        (desk.number(settled).await, desk.number(ended).await),
        (1, 1),
        "settled, ended: {results:?}"
    );
    assert_eq!(results.len(), 1, "{results:?}");
    refusal.lift().await;
}

// --- where nothing new is said (ADR-0241 D6, #8175) ---------------------------------------------

impl Desk {
    /// The same room as a conversation of the owner, the person who asks and their agents.
    async fn in_a_conversation(&self) {
        sqlx::query(
            "UPDATE channel SET kind = 'dm', name = NULL, dm_key = 'group:' || id WHERE id = $1",
        )
        .bind(self.table.room.channel)
        .execute(&self.table.su)
        .await
        .expect("a conversation");
    }

    /// The owner blocks the person who asks: nothing new can be said between the two.
    async fn shut(&self) {
        let (workspace, by) = (self.table.room.workspace, self.table.room.owner);
        let whom = self.table.room.people[0];
        sqlx::raw_sql(&format!(
            "SELECT set_config('app.workspace_id', '{workspace}', true); \
             INSERT INTO member_block (workspace_id, blocker_id, blocked_id) VALUES ('{workspace}', '{by}', '{whom}')"
        ))
        .execute(&self.table.su)
        .await
        .expect("one blocks the other");
    }

    async fn open_again(&self) {
        sqlx::query("DELETE FROM member_block WHERE workspace_id = $1")
            .bind(self.table.room.workspace)
            .execute(&self.table.su)
            .await
            .expect("they take it back");
    }

    /// A session of the owner's that runs on their machine, told in this room.
    async fn session(&self) -> Uuid {
        let (workspace, owner) = (self.table.room.workspace, self.table.room.owner);
        let (channel, host) = (self.table.room.channel, self.host);
        with_tenant_tx(&self.table.app, workspace, move |conn| {
            Box::pin(async move {
                let card = NewMessage::text(channel, owner, "작업을 시작했어요");
                let card = send_message_in_tx(conn, workspace, card).await?;
                let new = NewWorkSession {
                    channel_id: channel,
                    member_id: owner,
                    host_id: host,
                    root_message_id: card.message.id,
                    tool: "codex".to_string(),
                    label: "리팩터링".to_string(),
                };
                let session = create_work_session_in_tx(conn, workspace, new).await;
                Ok(session.expect("a session").id)
            })
        })
        .await
        .expect("a session that runs")
    }

    /// The agent has asked for its tool and a person said yes; nobody has taken the job yet, and whoever does will stand
    /// waiting for `lock`. The request and its job.
    async fn approved_and_held(
        &self,
        lock: &str,
        of: impl Fn(&Request) -> Uuid,
    ) -> (Request, i64, Transaction<'static, Postgres>) {
        let asks = Worker::start(&self.table.model, &[]).await;
        let request = self.table.ask("short").await;
        until("the card is up", || async {
            self.table.run_status(request.run).await == "awaiting_approval"
        })
        .await;
        drop(asks);
        let job = self.approve(&request).await;
        let held = self.table.hold(lock, of(&request)).await;
        (request, job, held)
    }

    /// How the run stands, why it was called off, how often the job was taken, and what it says.
    async fn end_of(&self, request: &Request, job: i64) -> String {
        sqlx::query_scalar(
            "SELECT concat_ws(' ', r.status, r.error ->> 'code', o.attempts, o.last_error) \
               FROM agent_run r, outbox o WHERE r.id = $1 AND o.id = $2",
        )
        .bind(request.run)
        .bind(job)
        .fetch_one(&self.table.su)
        .await
        .expect("the run and its job")
    }
}

/// Somebody shuts the conversation after the job is taken and before its tool runs. The tool does not run, the model is not
/// asked what to say of it, and the turn is over with this very claim.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_approved_tool_does_not_run_where_nothing_new_is_said() {
    let desk = Desk::set(|asked| match asked.nth {
        0 => opens_a_session(),
        _ => Answer::text(NOW, "세션을 열어 두었어요."),
    })
    .await;
    desk.in_a_conversation().await;
    let (request, job, run) = desk.approved_and_held(THE_RUN, |asked| asked.run).await;
    let _worker = Worker::start(&desk.table.model, &[]).await;
    until_waiting(&desk.table.su, 1).await;
    desk.shut().await;
    run.rollback().await.expect("let the run go");
    desk.table.over(&request).await;

    assert_eq!(desk.opened().await, (0, 0), "sessions, orders to start one");
    assert_eq!(desk.results(&request).await, Vec::<String>::new());
    assert_eq!(desk.table.asked(&request), 1, "only for the call itself");
    assert_eq!(
        desk.end_of(&request, job).await,
        "cancelled dm_unavailable 1 dm_unavailable"
    );
}

/// Somebody shuts it while the tool is at work. The line that says what it did is refused, and the tool is undone with it.
/// Whoever takes the job next runs it where something new may be said again, once, and nowhere else.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_conversation_shut_while_a_tool_is_at_work_undoes_it() {
    for opened_again in [false, true] {
        let session: Arc<OnceLock<Uuid>> = Arc::default();
        let which = Arc::clone(&session);
        let desk = Desk::set(move |asked| match asked.nth {
            0 => Answer::call(NOW, "work_session_end", json!({"session_id": which.get()})),
            _ => Answer::text(NOW, "끝내 두었어요."),
        })
        .await;
        desk.in_a_conversation().await;
        session.set(desk.session().await).expect("one session");
        let room = desk.table.room.channel;
        let (request, job, counter) = desk.approved_and_held(THE_COUNTER, |_| room).await;
        let _worker = Worker::start(&desk.table.model, &[]).await;
        until_waiting(&desk.table.su, 1).await;
        desk.shut().await;
        counter.rollback().await.expect("let the counter go");
        until("this claim is over", || async {
            desk.table.job(job).await.status != "processing"
        })
        .await;
        assert_eq!(desk.number(ENDED).await, 0, "the session runs on");
        assert_eq!(desk.results(&request).await, Vec::<String>::new());
        if opened_again {
            desk.open_again().await;
        }
        desk.table.over(&request).await;

        let came = (
            desk.number(ENDED).await,
            desk.results(&request).await.len(),
            desk.table.asked(&request),
            desk.end_of(&request, job).await,
        );
        let wanted = if opened_again {
            (1, 1, 2, "succeeded 2")
        } else {
            (0, 0, 1, "cancelled dm_unavailable 2 dm_unavailable")
        };
        assert_eq!((came.0, came.1, came.2, came.3.as_str()), wanted);
    }
}

/// The tool ran while something new could be said, and then the model failed. The job that comes back finds the line in an open
/// conversation; in one that is shut it is over. In neither is the tool run a second time.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_job_that_comes_back_runs_no_tool_where_nothing_new_is_said() {
    for shut in [false, true] {
        let desk = Desk::set(|asked| match asked.nth {
            0 => opens_a_session(),
            1 => Answer::status(NOW, 503).behind("the failure"),
            _ => Answer::text(NOW, "세션을 열어 두었어요."),
        })
        .await;
        desk.in_a_conversation().await;
        desk.table.model.shut("the failure");
        let _worker = Worker::start(&desk.table.model, &[]).await;
        let request = desk.table.ask("short").await;
        let job = desk.approve(&request).await;
        desk.table.model.wait_for(&request.sent.mark, 2).await;
        let results = desk.results(&request).await;
        assert_eq!((desk.opened().await, results.len()), ((1, 1), 1));
        if shut {
            desk.shut().await;
        }
        desk.table.model.open("the failure");
        desk.table.over(&request).await;

        let came = (desk.table.asked(&request), desk.end_of(&request, job).await);
        let wanted = if shut {
            (2, "cancelled dm_unavailable 2 dm_unavailable")
        } else {
            (3, "succeeded 2")
        };
        assert_eq!((came.0, came.1.as_str()), wanted);
        assert_eq!(desk.opened().await, (1, 1), "sessions, orders to start one");
        assert_eq!(desk.results(&request).await, results, "shut: {shut}");
    }
}
