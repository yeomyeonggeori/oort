//! #1130 전제① — the **producer** side of the growing body, against a real DB.
//!
//! `stream_edit_conformance_pg.rs` (momo-server) proves the wire contract from
//! the outside, with a human's bearer. This file proves the thing that file
//! cannot: that [`momo_agent_worker::stream::MessageStream`] — the sequence
//! every streaming provider performs — grows a message authored by an **agent**
//! member through the identical statements, with no `member_kind` branch
//! anywhere (하드 불변식 「에이전트=member」).
//!
//! It also proves the one rule that only a producer can get wrong: a turn whose
//! job is re-claimed mid-answer must resume the revision it left behind. Restart
//! that counter and every remaining slice is refused as stale — the answer stops
//! growing with no error raised anywhere, which is the worst shape a bug can
//! take and the reason it is pinned here.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-agent-worker --test stream_message_conformance_pg -- --ignored --nocapture
//! ```
//!
//! Harness contract is the sibling files': `DATABASE_URL` is a **superuser**
//! (migrations + `infra/rust/sql/bootstrap_roles.sql`, fixture seeding bypasses RLS)
//! while every assertion about the domain runs as the runtime **`momo_app`**
//! role (`NOBYPASSRLS`).

use momo_agent_worker::stream::{close_run_stream, MessageStream, StreamError};
use momo_db::PgPool;
use momo_messaging::{InteractionRefused, MessageType, NewMessage, StreamCloseOutcome};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_pool, superuser_pool,
};
use serde_json::Value;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(16).await
}

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

struct Tenant {
    workspace_id: Uuid,
    human_id: Uuid,
    agent_id: Uuid,
    channel_id: Uuid,
}

async fn seed_tenant(su: &PgPool) -> Tenant {
    let workspace_id = Uuid::new_v4();
    let human_id = Uuid::new_v4();
    let agent_id = Uuid::new_v4();
    let channel_id = Uuid::new_v4();

    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace_id)
        .bind(workspace_id.to_string())
        .execute(su)
        .await
        .expect("seed workspace");

    for (id, kind) in [(human_id, "human"), (agent_id, "agent")] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, $4, $4)",
        )
        .bind(id)
        .bind(workspace_id)
        .bind(kind)
        .bind(id.to_string())
        .execute(su)
        .await
        .expect("seed member");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url) \
         VALUES ($1, $2, 'test-model', 'https://gateway.invalid/v1')",
    )
    .bind(agent_id)
    .bind(workspace_id)
    .execute(su)
    .await
    .expect("seed agent");

    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel_id)
        .bind(workspace_id)
        .bind(format!("stream-{}", &channel_id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(workspace_id)
        .execute(su)
        .await
        .expect("seed channel_seq");
    for member_id in [human_id, agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(member_id)
        .execute(su)
        .await
        .expect("seed membership");
    }

    Tenant {
        workspace_id,
        human_id,
        agent_id,
        channel_id,
    }
}

/// A real `agent_run` row, because `message.run_id` has a foreign key to it —
/// which is the schema saying an agent's message must name a run that happened.
/// Faking the id would prove the contract against a shape production cannot
/// produce.
async fn seed_run(app: &PgPool, tenant: &Tenant) -> Uuid {
    let workspace_id = tenant.workspace_id;
    let channel_id = tenant.channel_id;
    let agent_member_id = tenant.agent_id;
    momo_db::with_tenant_tx(app, workspace_id, move |conn| {
        Box::pin(async move {
            let created = momo_agent::create_agent_run_in_tx(
                conn,
                workspace_id,
                momo_agent::NewAgentRun {
                    channel_id,
                    trigger: momo_agent::RunTrigger::Work {
                        channel_id,
                        actor_member_id: agent_member_id,
                        agent_member_id,
                        client_run_id: Uuid::new_v4(),
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: serde_json::json!({}),
                },
            )
            .await?;
            Ok::<_, momo_db::DbError>(created.id)
        })
    })
    .await
    .expect("seed an agent run")
}

async fn row(su: &PgPool, message_id: Uuid) -> (Option<String>, String, Option<i64>, Value) {
    let row: (
        Option<String>,
        String,
        Option<chrono::DateTime<chrono::Utc>>,
        Value,
    ) = sqlx::query_as("SELECT body, state::text, edited_at, props FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_one(su)
        .await
        .expect("read the message row");
    (row.0, row.1, row.2.map(|at| at.timestamp_millis()), row.3)
}

async fn channel_last_seq(su: &PgPool, channel_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
        .bind(channel_id)
        .fetch_one(su)
        .await
        .expect("read channel_seq")
}

async fn message_count(su: &PgPool, channel_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
        .bind(channel_id)
        .fetch_one(su)
        .await
        .expect("count messages")
}

/// Push candidates enqueued by the stream's CLOSING write for this message (ADR-0204
/// 증보 1 D8-a, #3987). The 011 trigger's candidate — the opening slice's — has no `source`.
async fn stream_closed_candidates(su: &PgPool, message_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE kind::text = 'push_candidate' AND payload->>'message_id' = $1 \
            AND payload->>'source' = 'stream_closed'",
    )
    .bind(message_id.to_string())
    .fetch_one(su)
    .await
    .expect("count the closing candidates")
}

async fn broadcast_types(su: &PgPool, channel_id: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT payload->'data'->>'type' FROM outbox \
          WHERE partition_key = $1 AND kind::text = 'broadcast' ORDER BY id",
    )
    .bind(channel_id)
    .fetch_all(su)
    .await
    .expect("read broadcast types")
}

// ---------------------------------------------------------------------------
// #1 — an agent grows its own message, through the same statements a human uses
// ---------------------------------------------------------------------------

/// The producer's closed loop: 17 deltas, one message, one seq.
///
/// The author is an **agent** member and nothing about that is special —
/// `MessageStream` names a `member.id` and never asks what kind it is. Add a
/// `member_kind` predicate anywhere on this path and the invariant that agents
/// are first-class members stops being true; this test is where that would
/// surface.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app role"]
async fn an_agent_grows_one_message_across_seventeen_deltas() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;
    let run_id = seed_run(&app, &tenant).await;

    let mut stream = MessageStream::new(
        app.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );

    let mut expected = String::new();
    for n in 1..=17 {
        let delta = format!("{n}번째 조각. ");
        expected.push_str(&delta);
        stream.push(&delta, false).await.expect("a delta lands");
    }
    let message_id = stream
        .finish()
        .await
        .expect("finish")
        .expect("the turn said something");

    assert_eq!(
        message_count(&su, tenant.channel_id).await,
        1,
        "17 deltas are one message, not 17"
    );
    assert_eq!(
        channel_last_seq(&su, tenant.channel_id).await,
        1,
        "…and one seq"
    );

    let (body, state, edited_at_ms, props) = row(&su, message_id).await;
    assert_eq!(body.as_deref(), Some(expected.as_str()));
    assert_eq!(state, "sent");
    assert_eq!(
        edited_at_ms, None,
        "an agent assembling an answer never claims a human revised it"
    );
    assert_eq!(props["momo.stream"]["streaming"], Value::Bool(false));

    // 17 deltas, one close, one push candidate for the finished answer (as the runtime
    // `momo_app` role — the candidate is written in the closing slice's transaction).
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "the finished answer is judged for a push once, when it closes — not per delta"
    );

    let types = broadcast_types(&su, tenant.channel_id).await;
    assert_eq!(types[0], "message.new");
    assert!(
        types[1..].iter().all(|t| t == "message.edited"),
        "every slice after the first is an edit of the same message: {types:?}"
    );

    // `client_msg_id = run_id` is what makes the whole thing exactly-once.
    let client_msg_id: Option<Uuid> =
        sqlx::query_scalar("SELECT client_msg_id FROM message WHERE id = $1")
            .bind(message_id)
            .fetch_one(&su)
            .await
            .expect("read client_msg_id");
    assert_eq!(client_msg_id, Some(run_id));
}

// ---------------------------------------------------------------------------
// #2 — RED: a re-claimed turn resumes its revision
// ---------------------------------------------------------------------------

/// **RED proof.** A worker crashes mid-answer; the job is re-claimed and a new
/// `MessageStream` picks the same turn up. The opening `send` dedupes on
/// `client_msg_id`, and the resumed stream must continue from the revision
/// already on the row.
///
/// Make `open` reset `rev` to 0 on a deduped send and this goes red: every
/// remaining slice is refused as stale, the body freezes at whatever the first
/// worker managed, and **no error is raised anywhere** — the answer simply stops
/// growing. That silence is why this is a conformance test and not a comment.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app role"]
async fn a_reclaimed_turn_resumes_the_revision_it_left_behind() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;
    let run_id = seed_run(&app, &tenant).await;

    let mut first = MessageStream::new(
        app.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );
    for delta in ["앞부분 ", "중간 ", "조금 더 "] {
        first.push(delta, false).await.expect("first worker writes");
    }
    let message_id = first.message_id().expect("opened");
    let rev_before = first.rev();
    assert!(
        rev_before >= 2,
        "the first worker got somewhere: {rev_before}"
    );
    drop(first); // the crash

    // The re-claim: a brand new stream for the same run.
    let mut resumed = MessageStream::new(
        app.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );
    resumed
        .push("앞부분 중간 조금 더 그리고 끝.", false)
        .await
        .expect("the resumed worker writes");
    assert_eq!(
        resumed.message_id(),
        Some(message_id),
        "the deduped open resumed the same message"
    );
    assert!(
        resumed.rev() > rev_before,
        "the resumed stream continued the counter ({} must exceed {rev_before})",
        resumed.rev()
    );

    let finished = resumed.finish().await.expect("finish").expect("message id");
    assert_eq!(finished, message_id);

    assert_eq!(
        message_count(&su, tenant.channel_id).await,
        1,
        "a re-claim must not open a second message"
    );
    let (body, _, _, props) = row(&su, message_id).await;
    assert_eq!(
        body.as_deref(),
        Some("앞부분 중간 조금 더 그리고 끝."),
        "the resumed worker's text actually landed — this is what freezes silently \
         if the revision restarts"
    );
    assert_eq!(props["momo.stream"]["streaming"], Value::Bool(false));
}

// ---------------------------------------------------------------------------
// #3 — RED: an agent cannot grow a human's message
// ---------------------------------------------------------------------------

/// **RED proof.** Agent = member means the agent gets a member's *powers*, not
/// more of them. Streaming into a message it did not author is refused by the
/// same authorship rule that refuses a human, and the refusal names itself.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app role"]
async fn an_agent_cannot_stream_into_a_humans_message() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;
    let agent_run = seed_run(&app, &tenant).await;

    // An ordinary human message — no run, no stream marker. Written through the
    // spine so it is the row a person actually produces.
    let human_message = {
        let workspace_id = tenant.workspace_id;
        let channel_id = tenant.channel_id;
        let human_id = tenant.human_id;
        momo_db::with_tenant_tx(&app, workspace_id, move |conn| {
            Box::pin(async move {
                let sent = momo_messaging::send_message_in_tx(
                    conn,
                    workspace_id,
                    momo_messaging::NewMessage::text(channel_id, human_id, "사람이 쓴 글"),
                )
                .await?;
                Ok::<_, momo_db::DbError>(sent.message.id)
            })
        })
        .await
        .expect("a human's message")
    };

    // The agent tries to keep writing it, with the message id in hand.
    let mut agent = MessageStream::new(
        app.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        agent_run,
        None,
        None,
        serde_json::json!({}),
    );
    agent
        .push("에이전트가 자기 걸 쓴다", false)
        .await
        .expect("the agent opens its own message");

    let refused = momo_db::with_tenant_tx(&app, tenant.workspace_id, move |conn| {
        let workspace_id = tenant.workspace_id;
        let agent_id = tenant.agent_id;
        Box::pin(async move {
            momo_messaging::stream_message_body_in_tx(
                conn,
                workspace_id,
                human_message,
                agent_id,
                "에이전트가 남의 글을 고쳐쓴다",
                momo_messaging::StreamEdit {
                    rev: 1,
                    is_final: false,
                    outcome: None,
                    provisional: false,
                    over_rest: false,
                    refuse_closed: false,
                },
                momo_messaging::EditedFrameRefs::IncludeIfEnabled(true),
            )
            .await
        })
    })
    .await
    .expect("the statement ran")
    .expect_err("an agent may not rewrite a human's words");
    assert_eq!(refused, InteractionRefused::NotAuthorForEdit);
    assert_eq!(
        StreamError::Refused(refused).to_string(),
        "only the message author may edit",
        "the refusal carries its own sentence out to the caller"
    );

    let (body, state, edited_at_ms, props) = row(&su, human_message).await;
    assert_eq!(body.as_deref(), Some("사람이 쓴 글"));
    assert_eq!(state, "sent");
    assert_eq!(edited_at_ms, None);
    assert_eq!(
        props.get("momo.stream"),
        None,
        "a refused slice leaves no revision behind — otherwise the author's own \
         next slice would be refused as stale by a number a stranger set"
    );
    assert_eq!(
        message_count(&su, tenant.channel_id).await,
        2,
        "the agent's own message exists; the human's is untouched"
    );
}

// ---------------------------------------------------------------------------
// #4 — ADR-0155: a cancel closes the polygon it opened
// ---------------------------------------------------------------------------

/// **The ADR-0155 closed loop.** A human presses stop while an answer is
/// arriving; the half-answer stays exactly as they read it, and the message says
/// so about itself.
///
/// Six assertions, each of which is a different way the decision could be
/// betrayed:
///
/// 1. `outcome` is on the row. Drop the closing PATCH from the cancel path and
///    this is the assertion that goes red — the message would sit `streaming:
///    true` under a terminal run forever, which is precisely the shape the ADR
///    calls "defensive rendering" and does not want to rely on.
/// 2. `streaming` is `false`. A marked message that still claims text is coming
///    would make a client draw the stop tail and the live caret at once.
/// 3. **The body did not change.** This is the whole decision: freeze, do not
///    tombstone. The person pressed stop because of these words.
/// 4. `state`/`edited_at` untouched — the arrival of a stop is no more a
///    revision than the arrival of an answer (#1152's rule, extended).
/// 5. One message and one `seq`. The close is an edit; it must not cost the
///    channel a row or an unread.
/// 6. Closing twice changes nothing. The cancel path is best effort and gets
///    re-run by a re-claimed job; a second close must not overwrite the first
///    marking or bump the revision under a client that already applied it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app role"]
async fn a_cancelled_run_freezes_its_message_and_marks_how_it_ended() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;
    let run_id = seed_run(&app, &tenant).await;

    let mut stream = MessageStream::new(
        app.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );
    stream
        .push("답을 절반쯤 쓰다가", false)
        .await
        .expect("the first slice lands");
    stream
        .push(" 여기서", false)
        .await
        .expect("the second slice lands");
    let message_id = stream.message_id().expect("the stream opened a message");
    let frozen = stream.body().to_string();
    let seq_before = channel_last_seq(&su, tenant.channel_id).await;

    // The human presses stop. This is the real statement the cancel route runs,
    // not a hand-written UPDATE — a fixture that reaches `cancelled` by a path
    // production cannot take would prove the close against a fiction.
    let workspace_id = tenant.workspace_id;
    let cancelled = momo_db::with_tenant_tx(&app, workspace_id, move |conn| {
        Box::pin(async move {
            momo_agent::cancel_run_in_tx(
                conn,
                workspace_id,
                run_id,
                &serde_json::json!({"code": "cancelled", "reason": "사람이 정지를 눌렀다"}),
            )
            .await
        })
    })
    .await
    .expect("the cancel statement ran");
    assert!(cancelled, "the run was cancellable");

    // …and the worker does what `commit_turn`'s suppressed arm does.
    let closed = momo_agent_worker::stream::close_run_stream(
        &app,
        tenant.workspace_id,
        run_id,
        momo_messaging::StreamCloseOutcome::Cancelled,
    )
    .await
    .expect("the closing PATCH runs")
    .expect("there was an open stream to close");
    assert_eq!(closed, message_id, "it closed the message the run opened");

    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "a stopped stream is closed too — the freeze enqueues the closing candidate (D8-a)"
    );
    let (body, state, edited_at_ms, props) = row(&su, message_id).await;
    let stream_props = props
        .get("momo.stream")
        .expect("the stream marker survives the close");
    assert_eq!(
        stream_props.get("outcome").and_then(Value::as_str),
        Some("cancelled"),
        "1 — the message carries its own verdict, so a history reader needs no run table"
    );
    assert_eq!(
        stream_props.get("streaming").and_then(Value::as_bool),
        Some(false),
        "2 — nothing more is coming"
    );
    assert_eq!(
        body.as_deref(),
        Some(frozen.as_str()),
        "3 — the partial answer is exactly what the human read when they pressed stop"
    );
    assert_eq!(state, "sent", "4 — a stop is not a revision");
    assert_eq!(edited_at_ms, None, "4 — and it stamps no 「수정됨」");
    assert_eq!(
        message_count(&su, tenant.channel_id).await,
        1,
        "5 — the close is an edit, not a second message"
    );
    assert_eq!(
        channel_last_seq(&su, tenant.channel_id).await,
        seq_before,
        "5 — and it consumes no seq, so a cancel marks nobody unread"
    );

    let rev_after_close = stream_props.get("rev").and_then(Value::as_i64);
    let again = momo_agent_worker::stream::close_run_stream(
        &app,
        tenant.workspace_id,
        run_id,
        momo_messaging::StreamCloseOutcome::Failed,
    )
    .await
    .expect("a second close runs");
    assert_eq!(
        again, None,
        "6 — a closed stream is not open, so the retry finds nothing to close"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "6 — and the retry that found nothing to close enqueued nothing"
    );
    let (_, _, _, props_again) = row(&su, message_id).await;
    let stream_again = props_again.get("momo.stream").expect("still marked");
    assert_eq!(
        stream_again.get("outcome").and_then(Value::as_str),
        Some("cancelled"),
        "6 — and 「중단됨」 is never overwritten by a later 「응답이 끊김」"
    );
    assert_eq!(
        stream_again.get("rev").and_then(Value::as_i64),
        rev_after_close,
        "6 — nor does the revision move under a client that already applied it"
    );
}

/// **A retried turn's pause, from the stream's own entry points** (ADR-0204 증보 1 D8-a, review
/// of #3987). The worker's tests reach these through a whole turn, where the failure commit
/// that follows a last attempt ends a frozen message anyway; here the two calls are made
/// directly, so each one has to do its own job.
///
/// * [`freeze_run_stream_between_attempts`] closes an open stream as a pause: the block says
///   `provisional: true`, the half answer stays, no candidate is enqueued — and a second freeze
///   of a block that is already frozen writes nothing (the attempt in between failed before it
///   reopened anything).
/// * [`close_run_stream`] is the turn's terminal close and FINDS a frozen block (it is still to
///   be ended): it re-marks it with the turn's real outcome, takes the marker off, and enqueues
///   the one candidate. A repeat finds nothing.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app role"]
async fn a_provisional_freeze_is_found_and_ended_by_the_turns_terminal_close() {
    use momo_agent_worker::stream::{close_run_stream, freeze_run_stream_between_attempts};
    use momo_messaging::{open_stream_message_for_run_in_tx, StreamCloseOutcome};

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;
    let run_id = seed_run(&app, &tenant).await;

    let mut stream = MessageStream::new(
        app.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );
    stream
        .push("답을 절반쯤 쓰다가", false)
        .await
        .expect("the first slice lands");
    stream
        .push(" 여기서", false)
        .await
        .expect("the second slice lands");
    let message_id = stream.message_id().expect("the stream opened a message");
    let half_answer = stream.body().to_string();

    // ---- the freeze between two attempts ------------------------------------------------
    let frozen = freeze_run_stream_between_attempts(&app, tenant.workspace_id, run_id)
        .await
        .expect("the freeze runs");
    assert_eq!(
        frozen,
        Some(message_id),
        "it froze the stream the run opened"
    );
    let (body, _, _, props) = row(&su, message_id).await;
    let block = props.get("momo.stream").expect("the marker survives");
    assert_eq!(block["streaming"], serde_json::json!(false), "{block}");
    assert_eq!(block["outcome"], serde_json::json!("failed"), "{block}");
    assert_eq!(
        block["provisional"],
        serde_json::json!(true),
        "the freeze says on the message that it is a pause: {block}"
    );
    assert_eq!(
        body.as_deref(),
        Some(half_answer.as_str()),
        "the half answer stays"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        0,
        "a pause is not the end of the answer"
    );

    // The turn's own lookup sees the pause as a stream still to be ended.
    let workspace_id = tenant.workspace_id;
    let found = momo_db::with_tenant_tx(&app, workspace_id, move |conn| {
        Box::pin(async move { open_stream_message_for_run_in_tx(conn, run_id).await })
    })
    .await
    .expect("the lookup runs")
    .expect("a frozen block is still found");
    assert_eq!(found.message_id, message_id);
    assert!(found.provisional, "…and reported as a pause: {found:?}");

    // ---- a second freeze has nothing to say ---------------------------------------------
    let rev_frozen = block["rev"].as_i64();
    let again = freeze_run_stream_between_attempts(&app, tenant.workspace_id, run_id)
        .await
        .expect("a second freeze runs");
    assert_eq!(again, None, "a block that is already frozen is left alone");
    let (_, _, _, props_again) = row(&su, message_id).await;
    assert_eq!(
        props_again["momo.stream"]["rev"].as_i64(),
        rev_frozen,
        "…and spends no revision"
    );

    // ---- the turn ends: a stop finds the pause and ends it with ITS outcome --------------
    let closed = close_run_stream(
        &app,
        tenant.workspace_id,
        run_id,
        StreamCloseOutcome::Cancelled,
    )
    .await
    .expect("the terminal close runs");
    assert_eq!(
        closed,
        Some(message_id),
        "the terminal close finds a frozen block"
    );
    let (body, _, _, props_closed) = row(&su, message_id).await;
    let ended = props_closed.get("momo.stream").expect("still marked");
    assert_eq!(
        ended["outcome"],
        serde_json::json!("cancelled"),
        "the turn's real outcome replaces the pause's: {ended}"
    );
    assert_eq!(ended["streaming"], serde_json::json!(false));
    assert!(
        ended.get("provisional").is_none(),
        "the marker goes with the pause: {ended}"
    );
    assert_eq!(
        ended["rev"].as_i64(),
        rev_frozen.map(|rev| rev + 1),
        "one revision for the ending"
    );
    assert_eq!(
        body.as_deref(),
        Some(half_answer.as_str()),
        "the text is untouched"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "the end of the answer is announced, once"
    );

    // ---- and a repeat finds nothing ------------------------------------------------------
    let repeat = close_run_stream(
        &app,
        tenant.workspace_id,
        run_id,
        StreamCloseOutcome::Failed,
    )
    .await
    .expect("a repeat runs");
    assert_eq!(repeat, None, "an ended stream is not still to be ended");
    assert_eq!(stream_closed_candidates(&su, message_id).await, 1);
    let (_, _, _, props_repeat) = row(&su, message_id).await;
    assert_eq!(
        props_repeat["momo.stream"]["outcome"],
        serde_json::json!("cancelled"),
        "「중단됨」 is not overwritten by a later 「응답이 끊김」"
    );
}

// ---------------------------------------------------------------------------
// #5 — ADR-0155 RED proof: an ending cannot be claimed mid-stream
// ---------------------------------------------------------------------------

/// **RED proof.** `outcome` says how the answer ended. On a slice that is not
/// `final` it would say the answer ended while the same write says more is
/// coming, and a renderer reading those props has no way to pick a winner.
///
/// Delete the pairing guard in `stream_message_body_in_tx` and this goes green
/// with a 200 — and the row that comes back says `{"streaming": true, "outcome":
/// "cancelled"}`, which is a message simultaneously live and abandoned. The
/// second half of the assertion is the part that matters: the row must be
/// **untouched**, because a refusal that had already written the body would
/// leave the message carrying text from a request the server rejected.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app role"]
async fn an_outcome_on_a_non_final_slice_is_refused() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;
    let run_id = seed_run(&app, &tenant).await;

    let mut stream = MessageStream::new(
        app.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );
    stream
        .push("아직", false)
        .await
        .expect("the opening slice lands");
    // A second push, because the opening `send` carries the first slice's text
    // itself and writes no stream marker — the revision only exists once a
    // `PATCH`-shaped slice has run.
    stream
        .push(" 쓰는 중", false)
        .await
        .expect("the second slice lands");
    let message_id = stream.message_id().expect("the stream opened a message");
    let (body_before, _, _, props_before) = row(&su, message_id).await;
    let rev_before = props_before
        .get("momo.stream")
        .and_then(|stream| stream.get("rev"))
        .and_then(Value::as_i64)
        .expect("the slice recorded a revision");

    let workspace_id = tenant.workspace_id;
    let agent_id = tenant.agent_id;
    let refused = momo_db::with_tenant_tx(&app, workspace_id, move |conn| {
        Box::pin(async move {
            momo_messaging::stream_message_body_in_tx(
                conn,
                workspace_id,
                message_id,
                agent_id,
                "끝났다고 주장하면서 계속 쓴다",
                momo_messaging::StreamEdit {
                    rev: rev_before + 1,
                    is_final: false,
                    outcome: Some(momo_messaging::StreamCloseOutcome::Cancelled),
                    provisional: false,
                    over_rest: false,
                    refuse_closed: false,
                },
                momo_messaging::EditedFrameRefs::IncludeIfEnabled(true),
            )
            .await
        })
    })
    .await
    .expect("the statement ran")
    .expect_err("an ending may not ride a slice that promises more");
    assert_eq!(refused, InteractionRefused::StreamOutcomeNotFinal);
    assert_eq!(
        StreamError::Refused(refused).to_string(),
        "stream outcome may only accompany the final slice",
        "the refusal carries its own sentence out to the caller"
    );

    let (body_after, _, _, props_after) = row(&su, message_id).await;
    assert_eq!(
        body_after, body_before,
        "a refused slice writes no body — the rejected text must not reach the channel"
    );
    assert_eq!(
        props_after.get("momo.stream"),
        props_before.get("momo.stream"),
        "nor does it move the revision, which would refuse the writer's own next slice as stale"
    );
}

// ---------------------------------------------------------------------------
// #6 — RED: a revision that goes backwards changes nothing
// ---------------------------------------------------------------------------

/// **RED proof — rev 역행 거절.** A slice at a revision already spent is a
/// no-op, and the row it names is left exactly as it was.
///
/// This is the rule the #1161 flip leans its whole weight on. The in-process
/// turn now has two writers on one message — the pump, window by window, and
/// the commit transaction's closing slice — and after the flip a *third* is
/// possible whenever a job is re-claimed while an older worker is still holding
/// a socket. If a late slice could land under a revision that has already gone
/// by, a finished answer would reopen as `streaming: true` with stale text in
/// it, under a run the client has already been told is over. There would be no
/// error and no log line; the reader would simply watch a completed answer
/// un-finish itself.
///
/// Relax the comparison in `stream_message_body_in_tx` from `<=` to `<` and the
/// first half goes red; drop the compare-and-set entirely and both halves do.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app role"]
async fn a_slice_at_a_revision_already_spent_changes_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;
    let run_id = seed_run(&app, &tenant).await;

    let mut stream = MessageStream::new(
        app.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );
    stream.push("첫 조각", false).await.expect("open");
    stream.push(" 둘째 조각", false).await.expect("grow");
    stream.push(" 셋째 조각", false).await.expect("grow");
    let message_id = stream.message_id().expect("opened");
    let (body_before, state_before, edited_before, props_before) = row(&su, message_id).await;
    let rev_before = props_before["momo.stream"]["rev"]
        .as_i64()
        .expect("a revision");
    assert!(rev_before >= 2, "the stream got somewhere: {rev_before}");

    let workspace_id = tenant.workspace_id;
    let agent_id = tenant.agent_id;
    // Two ways backwards: the revision that just landed, and one below it.
    for (rev, label) in [
        (rev_before, "the revision that just landed"),
        (rev_before - 1, "a revision from two slices ago"),
    ] {
        let outcome = momo_db::with_tenant_tx(&app, workspace_id, move |conn| {
            Box::pin(async move {
                momo_messaging::stream_message_body_in_tx(
                    conn,
                    workspace_id,
                    message_id,
                    agent_id,
                    "되감긴 텍스트",
                    momo_messaging::StreamEdit {
                        rev,
                        is_final: true,
                        outcome: Some(momo_messaging::StreamCloseOutcome::Cancelled),
                        provisional: false,
                        over_rest: false,
                        refuse_closed: false,
                    },
                    momo_messaging::EditedFrameRefs::IncludeIfEnabled(true),
                )
                .await
            })
        })
        .await
        .expect("the statement ran")
        .expect("a stale slice is refused by being ignored, not by erroring");
        assert!(
            !outcome.applied(),
            "{label}: rev {rev} must be stale against {rev_before}"
        );

        let (body_after, state_after, edited_after, props_after) = row(&su, message_id).await;
        assert_eq!(
            body_after, body_before,
            "{label}: the answer must not roll back to text an older writer held"
        );
        assert_eq!(
            props_after["momo.stream"], props_before["momo.stream"],
            "{label}: nor may a stale slice move the revision, close the stream, \
             or stamp an outcome the run never had"
        );
        assert_eq!(state_after, state_before);
        assert_eq!(edited_after, edited_before);
    }

    // And the writer that is actually ahead still lands, so the refusal above is
    // a compare-and-set and not a frozen message.
    stream.push(" 넷째 조각", false).await.expect("still grows");
    let (body_final, _, _, props_final) = row(&su, message_id).await;
    assert_eq!(
        body_final.as_deref(),
        Some("첫 조각 둘째 조각 셋째 조각 넷째 조각")
    );
    assert!(props_final["momo.stream"]["rev"].as_i64().unwrap() > rev_before);
    assert_eq!(
        message_count(&su, tenant.channel_id).await,
        1,
        "none of this opened a second message"
    );
}

// ---------------------------------------------------------------------------
// #7 — ADR-0226 addendum 2026-12-05 (#6366): production `momo_worker` role
// ---------------------------------------------------------------------------

/// Production-role contrast (`momo_worker`, BYPASSRLS with zero `message_ref` privileges per
/// `message-ref-lockdown`): growing and closing a streamed message that carries an origin
/// `message_ref` row succeeds without any `42501 permission denied` error and emits
/// `message.edited` frames with the `refs` key absent ("refs unchanged").
///
/// Revert: changing `EditedFrameRefs::OmitForNonAppRole` to
/// `EditedFrameRefs::IncludeIfEnabled(true)` in `bins/momo-agent-worker/src/stream.rs` makes
/// `stream.push` or `close_run_stream` fail immediately with PostgreSQL `42501`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn worker_role_streams_and_closes_message_with_origin_ref_without_reading_message_ref() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool().await;
    let tenant = seed_tenant(&su).await;
    let run_id = seed_run(&app, &tenant).await;

    // Seed a separate origin channel + message so the `message_ref` FK and human guard hold.
    let origin_channel_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'private', $3)",
    )
    .bind(origin_channel_id)
    .bind(tenant.workspace_id)
    .bind(format!(
        "origin-{}",
        &origin_channel_id.simple().to_string()[..8]
    ))
    .execute(&su)
    .await
    .expect("seed origin channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(origin_channel_id)
        .bind(tenant.workspace_id)
        .execute(&su)
        .await
        .expect("seed origin channel_seq");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(tenant.workspace_id)
        .bind(origin_channel_id)
        .bind(tenant.human_id)
        .execute(&su)
        .await
        .expect("seed origin membership");

    let ws = tenant.workspace_id;
    let human_id = tenant.human_id;
    let origin_message_id = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let sent = momo_messaging::send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id: origin_channel_id,
                    author_member_id: human_id,
                    message_type: MessageType::Text,
                    body: Some("요청 원문".to_string()),
                    props: serde_json::json!({}),
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: Some(Uuid::new_v4()),
                    run_id: None,
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            Ok::<_, momo_db::DbError>(sent.message.id)
        })
    })
    .await
    .expect("seed origin message");

    // Open the stream as the production `momo_worker` role.
    let mut stream = MessageStream::new(
        worker.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );
    stream
        .push("첫 조각", false)
        .await
        .expect("worker opens the stream");
    let message_id = stream.message_id().expect("opened message id");

    // Attach an origin `message_ref` row to that streamed message (as superuser).
    sqlx::query(
        "INSERT INTO message_ref \
           (workspace_id, message_id, ordinal, role, kind, target_id, run_id, on_behalf_of_member_id) \
         VALUES ($1, $2, 0, 'origin', 'message', $3, $4, $5)",
    )
    .bind(tenant.workspace_id)
    .bind(message_id)
    .bind(origin_message_id)
    .bind(run_id)
    .bind(tenant.human_id)
    .execute(&su)
    .await
    .expect("seed origin message_ref");

    // Positive control: `momo_worker` genuinely lacks SELECT on `message_ref` (SQLSTATE 42501).
    let direct_read = momo_db::with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move {
            momo_messaging::list_message_ref_stubs_in_tx(conn, ws, &[message_id]).await
        })
    })
    .await;
    let err = direct_read.expect_err("momo_worker must be denied SELECT on message_ref");
    let is_42501 = match &err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(db_err)) => {
            db_err.code().as_deref() == Some("42501")
        }
        _ => false,
    };
    assert!(
        is_42501,
        "expected SQLSTATE 42501 permission denied, got: {err}"
    );

    // Production path 1 (`MessageStream::grow` -> `EditedFrameRefs::OmitForNonAppRole`).
    stream
        .push(" 둘째 조각", false)
        .await
        .expect("momo_worker grows stream without reading message_ref");

    // Production path 2 (`close_run_stream` -> `EditedFrameRefs::OmitForNonAppRole`).
    let closed_id = close_run_stream(
        &worker,
        tenant.workspace_id,
        run_id,
        StreamCloseOutcome::Cancelled,
    )
    .await
    .expect("momo_worker closes stream without reading message_ref");
    assert_eq!(closed_id, Some(message_id));

    // Both `message.edited` outbox rows exist and omit the `refs` key ("refs unchanged").
    let frames: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'message.edited' \
            AND payload->'data'->'payload'->>'id' = $2 \
          ORDER BY id",
    )
    .bind(tenant.workspace_id)
    .bind(message_id.to_string())
    .fetch_all(&su)
    .await
    .expect("read worker message.edited frames");
    assert_eq!(
        frames.len(),
        2,
        "grow + close must emit two message.edited frames"
    );
    for frame in &frames {
        assert!(
            frame["data"]["payload"].get("refs").is_none(),
            "worker role message.edited frame must omit refs key: {frame}"
        );
    }
}

/// #7337 — measure the broadcast outbox rows and payload byte amplification left behind by one
/// known-length (8 KiB = 8,192 B) streamed agent reply.
///
/// Mirrors 16 `PARTIAL_WINDOW` (750 ms) slices of 512 B each (~12 s turn) plus the closing write:
/// 1 `message.new` + 15 streaming `message.edited` (`streaming: true`) + 1 closing `message.edited`
/// (`streaming: false`) = 17 broadcast rows carrying cumulative body prefixes.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7337_eight_kb_streamed_reply_broadcast_outbox_amplification() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool().await;
    let tenant = seed_tenant(&su).await;
    let run_id = seed_run(&app, &tenant).await;

    const SLICE_BYTES: usize = 512;
    const SLICES: usize = 16;
    const EXPECTED_BODY_BYTES: usize = SLICE_BYTES * SLICES; // 8,192 B (8 KiB)

    let mut stream = MessageStream::new(
        worker,
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({ "source": "agent_worker.final_text.v0" }),
    );

    let slice = "a".repeat(SLICE_BYTES);
    for _ in 0..SLICES {
        stream.push(&slice, false).await.expect("push 512B slice");
    }
    let message_id = stream
        .finish()
        .await
        .expect("finish 8KB stream")
        .expect("stream opened a message");

    let (stored_body, _, _, stored_props) = row(&su, message_id).await;
    let stored_body = stored_body.expect("stored body");
    assert_eq!(
        stored_body.len(),
        EXPECTED_BODY_BYTES,
        "stored message body must be exactly 8,192 bytes"
    );
    assert_eq!(
        stored_props[momo_messaging::STREAM_PROPS_KEY]["streaming"],
        serde_json::json!(false),
        "stream must be closed after finish()"
    );
    assert_eq!(stream_closed_candidates(&su, message_id).await, 1);

    let (total_rows, new_rows, edited_streaming_rows, edited_final_rows, payload_bytes_sum): (
        i64,
        i64,
        i64,
        i64,
        i64,
    ) = sqlx::query_as(
        "SELECT COUNT(*)::bigint, \
                COUNT(*) FILTER (WHERE payload->'data'->>'type' = 'message.new')::bigint, \
                COUNT(*) FILTER ( \
                  WHERE payload->'data'->>'type' = 'message.edited' \
                    AND payload->'data'->'payload'->'props'->'momo.stream'->'streaming' = 'true'::jsonb \
                )::bigint, \
                COUNT(*) FILTER ( \
                  WHERE payload->'data'->>'type' = 'message.edited' \
                    AND payload->'data'->'payload'->'props'->'momo.stream'->'streaming' = 'false'::jsonb \
                )::bigint, \
                COALESCE(SUM(octet_length(payload::text)), 0)::bigint \
           FROM outbox \
          WHERE workspace_id = $1 \
            AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2",
    )
    .bind(tenant.workspace_id)
    .bind(message_id.to_string())
    .fetch_one(&su)
    .await
    .expect("measure 8KB streamed reply broadcast outbox rows");

    // 1 opening message.new + (SLICES - 1) streaming edits + 1 closing edit = 17 rows.
    assert_eq!(new_rows, 1, "expected 1 message.new broadcast row");
    assert_eq!(
        edited_streaming_rows,
        (SLICES - 1) as i64,
        "expected 15 streaming message.edited broadcast rows"
    );
    assert_eq!(
        edited_final_rows, 1,
        "expected 1 closing message.edited broadcast row"
    );
    assert_eq!(
        total_rows,
        (SLICES + 1) as i64,
        "expected 17 message broadcast rows total"
    );

    // Cumulative body prefix bytes alone: 512 * (1 + 2 + ... + 16) + 8,192 = 77,824 B (9.50x).
    let min_body_prefix_bytes =
        (SLICE_BYTES * SLICES * (SLICES + 1) / 2 + EXPECTED_BODY_BYTES) as i64;
    assert!(
        payload_bytes_sum > min_body_prefix_bytes,
        "broadcast payload sum ({payload_bytes_sum}) must exceed raw cumulative body bytes ({min_body_prefix_bytes})"
    );
    let ratio = payload_bytes_sum as f64 / EXPECTED_BODY_BYTES as f64;
    // Measured on the isolated PG (2026-12-14): 93,895 B = 11.46x. The envelope adds about
    // 16 KB over the raw 77,824 B prefix sum, so a meaningful band sits above 10x and below 13x.
    assert!(
        (10.0..13.0).contains(&ratio),
        "expected 10x <= payload_bytes_sum / body_len < 13x (measured 11.46x), got {ratio:.2}x"
    );
    println!(
        "[t7337-stream-8kb] body_bytes={EXPECTED_BODY_BYTES} slices={SLICES} \
         broadcast_rows={total_rows} (message.new={new_rows}, \
         message.edited_streaming={edited_streaming_rows}, message.edited_final={edited_final_rows}) \
         payload_bytes_sum={payload_bytes_sum} ratio={ratio:.2}x"
    );
}
