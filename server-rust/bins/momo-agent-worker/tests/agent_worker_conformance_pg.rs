//! DB-backed conformance for the agent turn loop (B5.1).
//!
//! These are the orchestrator's docker-gate red tests. Each proves one invariant
//! with a **named assertion that goes red if the enforcement is reverted** (momo
//! red-test discipline). They are `#[ignore]` because they need a throwaway
//! `pgvector/pgvector:pg18` superuser DB plus the runtime roles:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-agent-worker --test agent_worker_conformance_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! Harness contract (identical to `momo-agent`'s and `momo-messaging`'s suites):
//! `DATABASE_URL` connects as a **superuser** — applies all migrations via
//! `momo_db::run_migrations` plus `infra/rust/sql/bootstrap_roles.sql` through psql,
//! and seeds fixtures bypassing RLS. The worker itself runs as the BYPASSRLS
//! **`momo_worker`** role, which is the only faithful posture: the claim has no
//! workspace predicate because a worker drains every tenant.
//!
//! ## Why this suite sweeps residue and `momo-agent`'s does not
//!
//! `claim_agent_job_batch` is a **global** consumer claim — `kind='agent_job'
//! AND method = ANY(WORKER_JOB_METHODS)` (`publish` and `resume_approval`), no
//! workspace predicate, on a pool that sets no tenant
//! GUC. That is the same shape as `momo-relay`'s broadcast claim, and it has the
//! same consequence: an earlier binary's (or an earlier test's) leftover row
//! lands in this suite's batch and inflates its `DrainStats`. So, exactly like
//! `momo-relay`, every test opens with [`settle_residual_worker_jobs`]. The
//! gateway suite needs no such sweep because its claim filters on
//! `workspace_id` — do not copy this helper there.
//!
//! Beyond the sweep, every assertion is scoped to the test's own fresh
//! `workspace_id`, so the suite returns the same verdict on a clean database and
//! on one a full `--test-threads=1` gate run has already been through.
//!
//! What each test breaks when reverted:
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `b51_1_a_turn_answers_in_the_channel_and_bills_the_run` | route the reply around `send_message_in_tx` (no `seq`, no broadcast), or drop `record_spent_in_tx`/`finish_run_in_tx` from the turn transaction |
//! | `b51_2_a_provider_failure_is_visible_to_the_user_and_retried_only_when_worth_it` | post the failure notice on every attempt instead of the last, or widen `is_retryable` so a 4xx is retried |
//! | `b51_3_one_agent_runs_one_job_at_a_time_and_two_agents_run_together` | drop the `NOT EXISTS` in-flight predicate or the `row_number() = 1` rank, or "fix" the claim into a global `LIMIT 1` |
//! | `b51_4_the_operators_bearer_never_reaches_a_row_a_message_or_an_error` | remove `redact_secrets`, or start logging/persisting the resolved endpoint |
//! | `t4622_a_turn_raised_inside_a_thread_answers_inside_that_thread` | write the commit's answer with `root_id: None` (it leaves the thread the person is watching), or on the spine that skips the thread rollup (the root's 「답글 N개」 and `thread.updated` stop moving) |
//! | `t4622_a_streamed_turn_raised_inside_a_thread_is_opened_inside_that_thread` | open the stream without the thread (the commit dedupes onto that row, so the answer is outside the thread for good — only this test goes red, the non-streaming one stays green), drop the rollup from the opening write, or let the dedupe bump the rollup a second time |
//! | `t4646_a_turn_raised_at_a_channels_top_level_answers_in_a_new_thread_under_it` | decide the place only for a request made inside a thread (the top-level answer goes back to the main flow), or write it on the spine that skips the rollup (the request's 「답글 N개」 stays 0) |
//! | `t4646_a_streamed_turn_raised_at_a_channels_top_level_is_opened_in_a_new_thread_under_it` | read the place only at the commit (the streamed answer is created by the opening write, so it stays in the main flow) |
//! | `t4646_a_turn_raised_in_a_one_to_one_dm_answers_in_the_main_flow` | drop the 1:1 DM exception from `answer_place_root` (the DM answer opens a thread) |
//! | `t8097_an_answer_in_a_one_to_one_takes_the_eye_off_and_adds_no_check` | drop the 1:1 exception from `on_run_terminal_in_tx` (a check goes on beside the answer), end the run before its answer is written, or read something `momo_worker` may not (the savepoint rolls back and the eye stays) |
//! | `t4646_a_tool_result_line_stands_in_the_thread_of_its_call_card` | write the result with `root_id: None` (it leaves its call card's thread), or count a tool line as a thread reply (the request gets a rollup) |
//! | `uxc_a_1_a_completion_report_rides_the_ordinary_turn_message` | leave the report fence in the body, stop merging the card into the turn's props, take `elapsed_ms` from the model instead of `agent_run.started_at`, or give the card its own `message_type`/row instead of the turn's |
//! | `uxc_a_2_a_streamed_report_lands_on_the_message_the_reader_watched` | drop the props patch a deduped commit needs, move it after the closing slice (the row moves with no frame to say so), or stop cutting the fence out of the streamed slices |
//! | `uxc_a_3_a_report_without_prose_never_commits_its_own_envelope` | make the empty-body fallback reach for the raw turn text again (the envelope lands in the channel as prose), drop the card when there is no sentence to hang it under, or measure `elapsed_ms` against this host's wall clock instead of the database's |
//! | `a_provider_death_mid_answer_freezes_what_the_reader_already_read` | overwrite the half answer with the degraded notice, or leave the stopped stream without its close candidate (ADR-0204 증보 1 D8-a) |
//! | `a_retried_streamed_turn_announces_its_answer_once_at_the_close_that_ends_it` | make the freeze between two attempts enqueue a candidate (drop the `provisional` flag, or pass `false` from `settle_retryable`), or drop the retry's own close |
//! | `a_retried_turn_that_is_still_down_on_its_last_attempt_announces_the_frozen_half_answer` | let a failed attempt that never reopened the stream write a second freeze, or make BOTH of the last attempt's closes (the terminal close's lookup and the failure commit's `open_stream_rev`) ignore a `provisional` freeze — either one alone is covered by the other, and caught by the step-cap and refused-for-good tests |
//! | `a_retried_turn_that_is_refused_for_good_announces_the_frozen_half_answer` | make the failure turn's commit ignore a `provisional` freeze (`open_stream_rev`) |
//! | `a_half_answer_whose_end_the_database_refuses_is_ended_by_the_next_claim` | close the job in `write_failure_turn` when the database refuses the end (the half answer stays paused for good), or begin the turn again (the provider is asked twice) — ADR-0245 CQ2-8 |
//! | `a_retry_that_answers_in_one_piece_finishes_the_message_it_froze_and_announces_once` | the same, on the success path: the commit dedupes into the frozen row and leaves the half answer under a `succeeded` run |
//! | `a_retried_turn_that_runs_out_of_steps_announces_the_frozen_half_answer` | hand `mark_run_failed` the retry flag from the step-cap path, so a run that is over leaves its stream frozen for good |
//! | `a_retried_turn_that_is_refused_before_it_runs_announces_the_frozen_half_answer` | leave `settle_refused_turn` without a stream close: a refusal notice dedupes into the frozen message and nothing else would ever end it |
//! | `a_streamed_turn_whose_last_attempt_dies_announces_the_half_answer_it_leaves` | hand the last attempt the retry flag: the commit that follows still ends the message, but only after a frame that told readers the turn was coming back (`provisional_frames`) |
//!
//! The DB-free half of the report's conformance — the producer against the core
//! contract file it must match — is `completion_report_conformance.rs`, which
//! needs no database and therefore runs in every `cargo test`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use momo_agent::{create_agent_run_in_tx, A2aLimits, NewAgentRun, RunTrigger};
use momo_agent_worker::a2a::{route_a2a_mentions_in_tx, A2aSend};
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, DeltaSink, MockChatProvider,
    ProviderEndpoint, ProviderError, ProviderToolCall,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, send_thread_notice_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind, DEFAULT_WORKER_LEASE_SECONDS};
use momo_settings::{seal_bearer, upsert_agent_pin, upsert_link, PinKind};
use momo_test_support::{database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

#[path = "common/refusal.rs"]
mod refusal;
use refusal::{Refusal, Write};

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

/// Retire every worker job this suite did not enqueue, so a global claim cannot
/// pull an unrelated run into this test's batch. See the module docs.
async fn settle_residual_worker_jobs(su: &PgPool) {
    sqlx::query(
        // Every method the claim can take, not just 'publish'. goal SRV-T1
        // widened `claim_agent_job_batch` to `method = ANY(['publish',
        // 'resume_approval'])`, so a sweep still filtering on 'publish' would
        // leave exactly the rows the claim now picks up — and this suite's
        // DrainStats would count another suite's resume job.
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND method = ANY($1) \
            AND status IN ('pending', 'processing')",
    )
    .bind(momo_outbox::WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .execute(su)
    .await
    .expect("sweep residual worker agent_jobs");
}

// ---------------------------------------------------------------------------
// fixtures (superuser → RLS bypassed)
// ---------------------------------------------------------------------------

const AGENT_MODEL: &str = "hermes-agent";
const HUMAN_DISPLAY: &str = "멤버 A";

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

    for (id, kind, display) in [
        (human_id, "human", HUMAN_DISPLAY.to_string()),
        (agent_id, "agent", "hermes".to_string()),
    ] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, $4, $5)",
        )
        .bind(id)
        .bind(workspace_id)
        .bind(kind)
        .bind(display)
        .bind(id.to_string())
        .execute(su)
        .await
        .expect("seed member");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, $3, 'https://gateway.invalid/v1', 4, 50)",
    )
    .bind(agent_id)
    .bind(workspace_id)
    .bind(AGENT_MODEL)
    .execute(su)
    .await
    .expect("seed agent");

    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel_id)
        .bind(workspace_id)
        .bind(format!("b51-{}", &channel_id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(workspace_id)
        .execute(su)
        .await
        .expect("seed channel_seq");

    // The agent's channel membership is load-bearing: `lock_gateway_run_in_tx`
    // returns `None` without it, and the worker would suppress every turn.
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

/// Seed a second agent inside an existing tenant (the per-agent serialization
/// test needs two partitions in one workspace).
async fn seed_second_agent(su: &PgPool, tenant: &Tenant) -> Uuid {
    let agent_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent'::member_kind, 'atlas', $3)",
    )
    .bind(agent_id)
    .bind(tenant.workspace_id)
    .bind(agent_id.to_string())
    .execute(su)
    .await
    .expect("seed second agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, $3, 'https://gateway.invalid/v1', 4, 50)",
    )
    .bind(agent_id)
    .bind(tenant.workspace_id)
    .bind(AGENT_MODEL)
    .execute(su)
    .await
    .expect("seed second agent");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(tenant.workspace_id)
        .bind(tenant.channel_id)
        .bind(agent_id)
        .execute(su)
        .await
        .expect("seed second agent membership");
    agent_id
}

/// The whole producer side of a mention, as `MessageRoutes.routeAgentMentions`
/// performs it: the human's message, an `agent_run` keyed on it, and the
/// `method='publish'` job — all through the same chokepoints the server uses.
async fn enqueue_mention_turn(
    pool: &PgPool,
    tenant: &Tenant,
    agent_id: Uuid,
    body: &str,
) -> (Uuid, Uuid, i64) {
    enqueue_mention_turn_at(pool, tenant, agent_id, body, None).await
}

/// [`enqueue_mention_turn`], with the person saying it **inside the thread of `root`** (#4622) —
/// `None` is the channel's top level. A reply goes through the spine that keeps the thread's rollup,
/// as the product's send does, so the root already counts the person's reply when the agent answers.
async fn enqueue_mention_turn_at(
    pool: &PgPool,
    tenant: &Tenant,
    agent_id: Uuid,
    body: &str,
    root: Option<Uuid>,
) -> (Uuid, Uuid, i64) {
    let workspace_id = tenant.workspace_id;
    let channel_id = tenant.channel_id;
    let human_id = tenant.human_id;
    let body = body.to_string();

    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let said = NewMessage {
                root_id: root,
                ..NewMessage::text(channel_id, human_id, body.clone())
            };
            let trigger_message = if root.is_some() {
                send_thread_notice_in_tx(conn, workspace_id, said).await?
            } else {
                send_message_in_tx(conn, workspace_id, said).await?
            };

            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention {
                        message_id: trigger_message.message.id,
                        agent_member_id: agent_id,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": body,
                    }),
                },
            )
            .await?;

            let payload = json!({
                "run_id": created.id,
                "workspace_id": workspace_id,
                "channel_id": channel_id,
                "agent_member_id": agent_id,
                "author_member_id": human_id,
                "trigger_message_id": trigger_message.message.id,
                "trigger_message_seq": trigger_message.message.seq,
                "model": AGENT_MODEL,
                "prompt": body,
                "recent_messages": [{
                    "message_id": trigger_message.message.id,
                    "channel_id": channel_id,
                    "seq": trigger_message.message.seq,
                    "author_member_id": human_id,
                    "author_kind": "human",
                    "author_display": HUMAN_DISPLAY,
                    "type": "text",
                    "body": body,
                }],
                "max_output_tokens": 512,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            let job_id = emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                // The worker's feed. `gateway` would be a different consumer's.
                "publish",
                &payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;

            Ok((created.id, trigger_message.message.id, job_id))
        })
    })
    .await
    .expect("enqueue a mention turn")
}

async fn build_worker(provider: Arc<dyn ChatProvider>, config: WorkerConfig) -> AgentWorker {
    AgentWorker::new(momo_worker_pool().await, provider, config)
}

/// The suite's only departure from the shipped defaults: a batch big enough that
/// `b51_3` can prove the claim admits **one job per agent** rather than one job
/// per call. Split from [`base_config`] so the pure assertion below can exercise
/// it without a database.
fn tune(mut config: WorkerConfig) -> WorkerConfig {
    config.claim_batch_size = 10;
    config
}

fn base_config() -> WorkerConfig {
    tune(WorkerConfig::for_target(database_url()).with_env_bearer("sk-conformance-team-key"))
}

// ---------------------------------------------------------------------------
// readers
// ---------------------------------------------------------------------------

async fn agent_messages(
    su: &PgPool,
    tenant: &Tenant,
    agent_id: Uuid,
) -> Vec<(Uuid, i64, String, Value)> {
    sqlx::query(
        "SELECT id, seq, COALESCE(body, '') AS body, props FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3 \
          ORDER BY seq",
    )
    .bind(tenant.workspace_id)
    .bind(tenant.channel_id)
    .bind(agent_id)
    .fetch_all(su)
    .await
    .expect("read agent messages")
    .into_iter()
    .map(|row| {
        (
            row.get::<Uuid, _>("id"),
            row.get::<i64, _>("seq"),
            row.get::<String, _>("body"),
            row.get::<Value, _>("props"),
        )
    })
    .collect()
}

/// The person says `body` at the channel's top level and the message id comes back — a thread root.
async fn human_says_at_top_level(pool: &PgPool, tenant: &Tenant, body: &str) -> Uuid {
    let workspace_id = tenant.workspace_id;
    let channel_id = tenant.channel_id;
    let human_id = tenant.human_id;
    let body = body.to_string();
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let sent = send_message_in_tx(
                conn,
                workspace_id,
                NewMessage::text(channel_id, human_id, body),
            )
            .await?;
            Ok(sent.message.id)
        })
    })
    .await
    .expect("the person says something at the top level")
}

/// Where a message sits: `(root_id, reply_to_id)`.
async fn place_of(su: &PgPool, message_id: Uuid) -> (Option<Uuid>, Option<Uuid>) {
    sqlx::query_as("SELECT root_id, reply_to_id FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_one(su)
        .await
        .expect("read the message's place")
}

/// A thread's rollup as `(reply_count, last_reply_seq)` — what the root's 「답글 N개」 reads.
async fn thread_rollup(su: &PgPool, root: Uuid) -> (i32, Option<i64>) {
    sqlx::query_as("SELECT reply_count, last_reply_seq FROM thread WHERE root_id = $1")
        .bind(root)
        .fetch_one(su)
        .await
        .expect("the thread's rollup")
}

async fn run_status(su: &PgPool, run_id: Uuid) -> String {
    sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run_id)
        .fetch_one(su)
        .await
        .expect("read run status")
}

/// `agent_run.error`, which is where the provider's own words live now that the
/// channel notice is a fixed Korean sentence (goal B8 H2).
async fn run_error(su: &PgPool, run_id: Uuid) -> Value {
    sqlx::query_scalar::<_, Option<Value>>("SELECT error FROM agent_run WHERE id = $1")
        .bind(run_id)
        .fetch_one(su)
        .await
        .expect("read run error")
        .unwrap_or(Value::Null)
}

async fn job_row(su: &PgPool, job_id: i64) -> (String, i32, Option<String>) {
    let row = sqlx::query(
        "SELECT status::text AS status, attempts, last_error FROM outbox WHERE id = $1",
    )
    .bind(job_id)
    .fetch_one(su)
    .await
    .expect("read outbox job");
    (
        row.get::<String, _>("status"),
        row.get::<i32, _>("attempts"),
        row.get::<Option<String>, _>("last_error"),
    )
}

/// Every string this workspace persisted anywhere a secret could hide.
async fn all_persisted_text(su: &PgPool, tenant: &Tenant) -> String {
    let mut buffer = String::new();
    for sql in [
        "SELECT COALESCE(body, '') || ' ' || props::text FROM message WHERE workspace_id = $1",
        "SELECT payload::text FROM outbox WHERE workspace_id = $1",
        "SELECT COALESCE(input::text, '') || ' ' || COALESCE(output::text, '') || ' ' \
              || COALESCE(error::text, '') FROM agent_run WHERE workspace_id = $1",
        "SELECT model || ' ' || COALESCE(effort, '') FROM usage_ledger WHERE workspace_id = $1",
        "SELECT action || ' ' || COALESCE(detail::text, '') FROM audit_log WHERE workspace_id = $1",
    ] {
        let rows: Vec<String> = sqlx::query_scalar(sql)
            .bind(tenant.workspace_id)
            .fetch_all(su)
            .await
            .expect("read persisted text");
        for row in rows {
            buffer.push_str(&row);
            buffer.push('\n');
        }
    }
    // `outbox.last_error` is workspace-scoped too, but read separately because
    // it is the field a failure path writes and the one most likely to carry a
    // provider's own error string.
    let errors: Vec<String> =
        sqlx::query_scalar("SELECT COALESCE(last_error, '') FROM outbox WHERE workspace_id = $1")
            .bind(tenant.workspace_id)
            .fetch_all(su)
            .await
            .expect("read outbox errors");
    for error in errors {
        buffer.push_str(&error);
        buffer.push('\n');
    }
    buffer
}

// ---------------------------------------------------------------------------
// b51_1 — the turn reaches the channel through the message spine
// ---------------------------------------------------------------------------

/// The whole point of the batch: a mention becomes an agent message a client can
/// recover by `seq`, a `succeeded` run, and one ledger row — committed together.
///
/// The `seq` assertion is the one that catches the tempting shortcut. An agent
/// reply written with its own INSERT would still *appear* in the channel, but it
/// would not have bumped `channel_seq`, would carry no broadcast row for the
/// relay, and would be invisible to every client that recovers by cursor.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn b51_1_a_turn_answers_in_the_channel_and_bills_the_run() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 오늘 일정 알려줘").await;

    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(provider.clone(), base_config()).await;
    let stats = worker.drain_once().await.expect("drain");

    assert_eq!(stats.claimed, 1, "exactly this suite's job was claimed");
    assert_eq!(stats.answered, 1, "the turn produced an answer");

    // 1. The reply is a real channel message with a seq, authored by the agent.
    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "exactly one agent reply");
    let (message_id, seq, body, props) = messages.into_iter().next().unwrap();
    assert!(seq > 0, "the reply carries a channel_seq-assigned seq");
    assert_eq!(
        body, "mock: [멤버 A] @hermes 오늘 일정 알려줘",
        "the provider saw the attributed history window, not a bare prompt"
    );
    assert_eq!(props["run_id"], json!(run_id));
    assert_eq!(props["source"], json!("agent_worker.final_text.v0"));
    assert_eq!(props["trigger_message_id"], json!(trigger_message_id));

    // 1b. ADR-0148 규칙 6 — the answer QUOTES the message it answers. Agent =
    // member, no branch: this is the same `reply_to_id` a human's quote uses,
    // and it is what puts the question above the answer in the channel's main
    // flow instead of folding the exchange into a thread. Goes red if the worker
    // returns to pinning `None` and leaving the linkage in `props`, where only
    // this worker could read it.
    let quoted: Option<Uuid> = sqlx::query_scalar("SELECT reply_to_id FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_one(&su)
        .await
        .expect("read reply_to_id");
    assert_eq!(
        quoted,
        Some(trigger_message_id),
        "an agent's answer points at the utterance that raised it"
    );

    // 2. It went out through the single write path, so the relay can publish it.
    let broadcasts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2::text",
    )
    .bind(tenant.workspace_id)
    .bind(message_id.to_string())
    .fetch_one(&su)
    .await
    .expect("count broadcasts");
    assert_eq!(
        broadcasts, 1,
        "the reply enqueued exactly one broadcast — a hand-rolled INSERT would enqueue none"
    );

    // 3. The run reached its terminal state.
    assert_eq!(run_status(&su, run_id).await, "succeeded");

    // 4. The turn is billed once, with the measured token counts.
    let ledger = sqlx::query(
        "SELECT model, prompt_tokens, completion_tokens, cached_tokens, \
                reasoning_tokens, was_estimated, source \
           FROM usage_ledger WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(tenant.workspace_id)
    .bind(run_id)
    .fetch_all(&su)
    .await
    .expect("read ledger");
    assert_eq!(ledger.len(), 1, "one attempt, one immutable ledger row");
    assert_eq!(ledger[0].get::<String, _>("source"), "measured");
    assert_eq!(ledger[0].get::<String, _>("model"), AGENT_MODEL);
    assert_eq!(ledger[0].get::<i32, _>("prompt_tokens"), 11);
    assert_eq!(ledger[0].get::<i32, _>("completion_tokens"), 7);
    assert_eq!(ledger[0].get::<i32, _>("cached_tokens"), 3);
    assert_eq!(ledger[0].get::<i32, _>("reasoning_tokens"), 2);
    assert!(
        !ledger[0].get::<bool, _>("was_estimated"),
        "a provider that reported usage produces a measured row, not an estimated one"
    );

    // 5. The job is retired, so it can never run a second time.
    let (status, attempts, _) = job_row(&su, job_id).await;
    assert_eq!(status, "done");
    assert_eq!(attempts, 1);

    // 6. Re-draining changes nothing: no second answer, no second charge.
    let again = worker.drain_once().await.expect("second drain");
    assert_eq!(again.claimed, 0, "a settled job is not re-claimable");
    assert_eq!(agent_messages(&su, &tenant, tenant.agent_id).await.len(), 1);
    assert_eq!(provider.calls().len(), 1, "the provider was paid once");
}

// ---------------------------------------------------------------------------
// #4622 — the answer belongs in the thread the request was made in
// ---------------------------------------------------------------------------

/// **A turn raised inside a thread answers inside it** (#4622, ADR-0148 증보 2026-10-27).
///
/// The answer used to leave the thread the person was watching: the worker wrote `root_id: None`
/// because it had no reader for the trigger's own root. The assertions that matter are the pair — the
/// place (`root_id` = the thread's root, `reply_to_id` = the message answered, both columns because
/// belonging and aim are not one spelling) and the rollup (the root counts the answer as a reply, so its
/// 「답글 N개」 moves and `thread.updated` is published). A bare `root_id: Some(_)` on the raw spine
/// passes the first and fails the second.
///
/// A non-streaming provider here, so the commit's send is the write that *creates* the answer; the
/// streamed twin below is the one where it is a dedupe.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t4622_a_turn_raised_inside_a_thread_answers_inside_that_thread() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let root = human_says_at_top_level(&su, &tenant, "다음 주 배포 일정").await;
    let (run_id, trigger, _job_id) = enqueue_mention_turn_at(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 이어서 정리해줘",
        Some(root),
    )
    .await;
    assert_eq!(
        thread_rollup(&su, root).await.0,
        1,
        "the person's reply is the thread's first"
    );

    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(provider, base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the turn produced an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "exactly one agent reply");
    let (message_id, seq, _, _) = messages.into_iter().next().unwrap();
    assert_eq!(
        place_of(&su, message_id).await,
        (Some(root), Some(trigger)),
        "the answer is inside the thread of the request and quotes it"
    );
    assert_eq!(
        thread_rollup(&su, root).await,
        (2, Some(seq)),
        "the answer is a reply the thread knows about: the person's reply and the answer"
    );
    let stats = broadcast_stats(&su, tenant.channel_id).await;
    assert_eq!(
        count_of(&stats, "thread.updated"),
        2,
        "one `thread.updated` for the person's reply and one for the answer: {stats:?}"
    );
    assert_eq!(run_status(&su, run_id).await, "succeeded");
}

/// **The streamed twin: the opening write is the one that must carry the thread.**
///
/// On a streamed turn the pump creates the answer at its first slice and the commit's send — with the
/// same `client_msg_id` — dedupes onto that row and updates nothing. So a place decided only at the
/// commit is a place the answer never gets: this test goes red when the stream opens in the main flow
/// while the non-streaming test above stays green, which is the whole reason it exists.
///
/// `thread.updated == 2` is the other half: the person's reply and the answer's *one* bump. The
/// commit's dedupe must not add a third.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t4622_a_streamed_turn_raised_inside_a_thread_is_opened_inside_that_thread() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let root = human_says_at_top_level(&su, &tenant, "다음 주 배포 일정").await;
    let (run_id, trigger, _job_id) = enqueue_mention_turn_at(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 길게 이어서 정리해줘",
        Some(root),
    )
    .await;

    // Four slices at the shipped window, so the answer is opened by the pump and grown, not written once.
    let provider = Arc::new(MockChatProvider::echo().streaming(4, Duration::from_millis(900)));
    let worker = build_worker(provider, base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the turn produced an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "one turn is one message — a second row is the commit posting its own copy beside the streamed one"
    );
    let (message_id, seq, _, props) = messages.into_iter().next().unwrap();
    assert!(
        props.get(momo_messaging::STREAM_PROPS_KEY).is_some(),
        "the answer was streamed (opened by the pump), not written once by the commit: {props}"
    );
    assert_eq!(
        place_of(&su, message_id).await,
        (Some(root), Some(trigger)),
        "the streamed answer was OPENED inside the thread of the request, quoting it"
    );
    assert_eq!(
        thread_rollup(&su, root).await,
        (2, Some(seq)),
        "the person's reply and the answer — counted once, at the opening write"
    );
    let stats = broadcast_stats(&su, tenant.channel_id).await;
    assert_eq!(
        count_of(&stats, "thread.updated"),
        2,
        "the commit's dedupe publishes no third `thread.updated`: {stats:?}"
    );
    assert_eq!(run_status(&su, run_id).await, "succeeded");
}

// ---------------------------------------------------------------------------
// #4646 — a request at a channel's top level is answered in a new thread under it
// ---------------------------------------------------------------------------

/// **A top-level request is answered in a new thread rooted at the request** (#4646, ADR-0148 증보
/// 2026-11-05) — the non-streaming commit. The answer carries both columns (the thread it belongs to and
/// the message it answers are the same message here), the request's 「답글 N개」 goes from nothing to one
/// and `thread.updated` is published for it: the pair a bare `root_id: Some(_)` on the raw spine splits.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t4646_a_turn_raised_at_a_channels_top_level_answers_in_a_new_thread_under_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 이번 주 일정 모아줘").await;

    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(provider, base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the turn produced an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "exactly one agent reply");
    let (message_id, seq, _, _) = messages.into_iter().next().unwrap();
    assert_eq!(
        place_of(&su, message_id).await,
        (Some(trigger), Some(trigger)),
        "the answer is the first reply of a thread rooted at the request, and quotes it"
    );
    assert_eq!(
        thread_rollup(&su, trigger).await,
        (1, Some(seq)),
        "the request's 「답글 N개」 counts the answer"
    );
    let stats = broadcast_stats(&su, tenant.channel_id).await;
    assert_eq!(
        count_of(&stats, "thread.updated"),
        1,
        "one `thread.updated`, for the answer: {stats:?}"
    );
    assert_eq!(run_status(&su, run_id).await, "succeeded");
}

/// **The streamed twin: the opening write must open the new thread.** The pump creates the answer at its
/// first slice and the commit dedupes onto it, so a place decided only at the commit never reaches a
/// streamed answer (the same reason as #4622's streamed test, now for the request's own thread).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t4646_a_streamed_turn_raised_at_a_channels_top_level_is_opened_in_a_new_thread_under_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger, _job_id) = enqueue_mention_turn(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 길게 이번 주 일정 모아줘",
    )
    .await;

    let provider = Arc::new(MockChatProvider::echo().streaming(4, Duration::from_millis(900)));
    let worker = build_worker(provider, base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the turn produced an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "one turn is one message");
    let (message_id, seq, _, props) = messages.into_iter().next().unwrap();
    assert!(
        props.get(momo_messaging::STREAM_PROPS_KEY).is_some(),
        "the answer was streamed (opened by the pump): {props}"
    );
    assert_eq!(
        place_of(&su, message_id).await,
        (Some(trigger), Some(trigger)),
        "the streamed answer was OPENED in the new thread under the request"
    );
    assert_eq!(
        thread_rollup(&su, trigger).await,
        (1, Some(seq)),
        "counted once, at the opening write"
    );
    let stats = broadcast_stats(&su, tenant.channel_id).await;
    assert_eq!(
        count_of(&stats, "thread.updated"),
        1,
        "the commit's dedupe publishes no second `thread.updated`: {stats:?}"
    );
    assert_eq!(run_status(&su, run_id).await, "succeeded");
}

/// The 1:1 DM of a tenant's person and agent, as the tenant a turn is asked in.
async fn one_to_one_of(su: &PgPool, tenant: &Tenant) -> Tenant {
    let dm = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, dm_key) VALUES ($1, $2, 'dm', $3)")
        .bind(dm)
        .bind(tenant.workspace_id)
        .bind(format!("dm-{}", dm.simple()))
        .execute(su)
        .await
        .expect("seed the dm");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(dm)
        .bind(tenant.workspace_id)
        .execute(su)
        .await
        .expect("seed the dm's seq");
    for member in [tenant.human_id, tenant.agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(tenant.workspace_id)
        .bind(dm)
        .bind(member)
        .execute(su)
        .await
        .expect("seed the dm's membership");
    }
    Tenant {
        workspace_id: tenant.workspace_id,
        human_id: tenant.human_id,
        agent_id: tenant.agent_id,
        channel_id: dm,
    }
}

/// **A 1:1 DM is the one place the answer stays in the main flow** — the contrast that keeps "under the
/// request" from being "always a thread". Same worker, same provider; only the conversation differs.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t4646_a_turn_raised_in_a_one_to_one_dm_answers_in_the_main_flow() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = one_to_one_of(&su, &seed_tenant(&su).await).await;

    let (run_id, trigger, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 여기서 정리해줘").await;
    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(provider, base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the turn produced an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "exactly one agent reply");
    let (message_id, _, _, _) = messages.into_iter().next().unwrap();
    assert_eq!(
        place_of(&su, message_id).await,
        (None, Some(trigger)),
        "the DM is the work room: main flow, quoting the request"
    );
    let rollups: i64 = sqlx::query_scalar("SELECT count(*) FROM thread WHERE workspace_id = $1")
        .bind(tenant.workspace_id)
        .fetch_one(&su)
        .await
        .expect("count rollups");
    assert_eq!(rollups, 0, "no thread was opened");
    assert_eq!(run_status(&su, run_id).await, "succeeded");
}

/// **In a 1:1 the worker's answer stands for the check (ADR-0200 증보 9, #8097).** The answer and the
/// run's end are one transaction of `momo_worker`: the eye comes off in it, and a check goes on only
/// where the answer is not alone with the person — the channel is the contrast. Streamed or in one
/// piece, the answer is the run's message before the run ends.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t8097_an_answer_in_a_one_to_one_takes_the_eye_off_and_adds_no_check() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    for (one_to_one, streamed) in [(true, false), (true, true), (false, false)] {
        let at = format!("one_to_one={one_to_one}, streamed={streamed}");
        settle_residual_worker_jobs(&su).await;
        let mut tenant = seed_tenant(&su).await;
        if one_to_one {
            tenant = one_to_one_of(&su, &tenant).await;
        }
        let (run_id, trigger, _job_id) =
            enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 여기서 정리해줘").await;
        let provider = if streamed {
            MockChatProvider::echo().streaming(2, Duration::from_millis(900))
        } else {
            MockChatProvider::echo()
        };
        let worker = build_worker(Arc::new(provider), base_config()).await;
        let stats = worker.drain_once().await.expect("drain");
        assert_eq!(stats.answered, 1, "{at}: the turn produced an answer");
        assert_eq!(run_status(&su, run_id).await, "succeeded", "{at}");
        assert_eq!(
            agent_messages(&su, &tenant, tenant.agent_id).await.len(),
            1,
            "{at}: one answer"
        );

        // What the run did to the message that asked, oldest first — and what is left on it.
        let did: Vec<String> = sqlx::query_scalar(
            "SELECT payload->'data'->>'type' FROM outbox \
              WHERE workspace_id = $1 AND kind = 'broadcast' \
                AND payload->'data'->>'type' IN ('reaction.added', 'reaction.removed') \
              ORDER BY id",
        )
        .bind(tenant.workspace_id)
        .fetch_all(&su)
        .await
        .expect("reaction frames");
        let left: Vec<String> = sqlx::query_scalar(
            "SELECT emoji FROM reaction WHERE message_id = $1 AND member_id = $2 ORDER BY emoji",
        )
        .bind(trigger)
        .bind(tenant.agent_id)
        .fetch_all(&su)
        .await
        .expect("reactions left");
        if one_to_one {
            assert_eq!(did, ["reaction.added", "reaction.removed"], "{at}");
            assert!(left.is_empty(), "{at}: {left:?}");
        } else {
            assert_eq!(
                did,
                ["reaction.added", "reaction.removed", "reaction.added"],
                "{at}"
            );
            assert_eq!(left, ["\u{2705}"], "{at}");
        }
    }
}

// ---------------------------------------------------------------------------
// b51_2 — failure is visible, and retried only when retrying can help
// ---------------------------------------------------------------------------

/// A failed turn must reach the user, and the retry split must hold: a 5xx is an
/// outage worth another attempt, a 4xx is an answer about this request that
/// retrying only re-buys.
///
/// Both halves are here because they fail in opposite directions. Post the
/// notice on every attempt and a flaky gateway spams the channel; never post it
/// and an outage is indistinguishable from an agent ignoring you.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn b51_2_a_provider_failure_is_visible_to_the_user_and_retried_only_when_worth_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    // --- half 1: a 5xx with attempts left is requeued SILENTLY ---
    let (run_a, _, job_a) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 첫 번째").await;
    let mut retrying = base_config();
    retrying.max_attempts = 8;
    let worker = build_worker(
        Arc::new(MockChatProvider::failing(ProviderError::HttpStatus(
            500,
            "upstream model is unavailable".into(),
        ))),
        retrying,
    )
    .await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.requeued, 1, "a 5xx with budget left is retried");
    assert_eq!(stats.failed, 0);

    let (status, attempts, last_error) = job_row(&su, job_a).await;
    assert_eq!(status, "pending", "the job went back to the queue");
    assert_eq!(attempts, 1);
    assert!(
        last_error.as_deref().unwrap_or_default().contains("500"),
        "the reason is recorded for the operator: {last_error:?}"
    );
    assert!(
        agent_messages(&su, &tenant, tenant.agent_id)
            .await
            .is_empty(),
        "a retryable blip must NOT post a failure notice — that is channel spam"
    );
    assert_eq!(
        run_status(&su, run_a).await,
        "failed",
        "a run between attempts is `failed`, not `running` — Swift :555, and G1's \
         live-run count must not keep the agent's slot held for a turn that is \
         only waiting out a backoff"
    );

    // --- half 2: the last attempt tells the user and stops ---
    settle_residual_worker_jobs(&su).await;
    let (run_b, _, job_b) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 두 번째").await;
    let mut terminal = base_config();
    terminal.max_attempts = 1; // the claim's own increment exhausts the budget
    let worker = build_worker(
        Arc::new(MockChatProvider::failing(ProviderError::HttpStatus(
            500,
            "upstream model is unavailable".into(),
        ))),
        terminal,
    )
    .await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.failed, 1, "an exhausted job stops");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "exactly one failure notice");
    let (_, seq, body, props) = messages.into_iter().next().unwrap();
    assert!(
        seq > 0,
        "the notice is a real message, recoverable by cursor"
    );
    // goal B8 H2: the notice is one Korean sentence and the provider's own text
    // is NOT in it. Both halves are asserted, because dropping either one is a
    // silent regression: a notice that leaks the raw reason is the bug, and a
    // run record that lost it is a support case with no evidence.
    assert!(
        body.contains("다시 멘션"),
        "the notice says what the reader can do: {body}"
    );
    assert!(
        !body.contains("upstream model is unavailable") && !body.contains("HTTP 500"),
        "the provider's own words never reach the channel: {body}"
    );
    assert!(
        props.get("error").is_none(),
        "…nor the message props: {props}"
    );
    assert_eq!(props["source"], json!("agent_worker.provider_failure.v0"));
    assert_eq!(run_status(&su, run_b).await, "failed");
    let recorded = run_error(&su, run_b).await;
    assert_eq!(recorded["code"], json!("provider_failed"));
    assert!(
        recorded["reason"]
            .as_str()
            .unwrap_or_default()
            .contains("upstream model is unavailable"),
        "…but the run record keeps them for support: {recorded}"
    );
    assert_eq!(job_row(&su, job_b).await.0, "failed");

    // --- half 3: a 4xx is terminal on the FIRST attempt, budget or not ---
    settle_residual_worker_jobs(&su).await;
    let (run_c, _, job_c) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 세 번째").await;
    let mut generous = base_config();
    generous.max_attempts = 8;
    let worker = build_worker(
        Arc::new(MockChatProvider::failing(ProviderError::HttpStatus(
            401,
            "invalid api key".into(),
        ))),
        generous,
    )
    .await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(
        stats.failed, 1,
        "a bad credential is not an outage; retrying it 8 times only re-buys the same 401"
    );
    assert_eq!(stats.requeued, 0);
    assert_eq!(job_row(&su, job_c).await.0, "failed");
    assert_eq!(run_status(&su, run_c).await, "failed");
    assert_eq!(
        agent_messages(&su, &tenant, tenant.agent_id).await.len(),
        2,
        "the 401 turn also told the user"
    );
}

// ---------------------------------------------------------------------------
// b51_3 — per-agent serialization
// ---------------------------------------------------------------------------

/// L4 §3.5: `partition_key = agent_member_id` serializes an agent's turns. Two
/// jobs for one agent must run one at a time; two jobs for *different* agents
/// must not wait on each other.
///
/// The second half is what makes this test load-bearing. A claim "fixed" into a
/// global `LIMIT 1` would pass the first assertion and quietly serialize the
/// whole fleet behind one slow agent.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn b51_3_one_agent_runs_one_job_at_a_time_and_two_agents_run_together() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;
    let second_agent = seed_second_agent(&su, &tenant).await;

    // Two jobs for the first agent, one for the second — all pending at once.
    let (run_1, _, job_1) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 하나").await;
    let (run_2, _, job_2) = enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 둘").await;
    let (run_3, _, _) = enqueue_mention_turn(&su, &tenant, second_agent, "@atlas 하나").await;

    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(provider.clone(), base_config()).await;

    // One claim, batch size 10, three runnable jobs.
    let first = worker.drain_once().await.expect("first drain");
    assert_eq!(
        first.claimed, 2,
        "one job per agent — not three (no serialization) and not one (global serialization)"
    );
    assert_eq!(first.answered, 2);

    // The agent's own second job waited, and is claimable now that the first settled.
    assert_eq!(job_row(&su, job_1).await.0, "done");
    assert_eq!(job_row(&su, job_2).await.0, "pending");
    assert_eq!(run_status(&su, run_1).await, "succeeded");
    assert_eq!(run_status(&su, run_3).await, "succeeded");
    assert_eq!(
        run_status(&su, run_2).await,
        "queued",
        "the queued turn was not started while its agent was busy"
    );

    let second = worker.drain_once().await.expect("second drain");
    assert_eq!(
        second.claimed, 1,
        "the held job runs once its agent is free"
    );
    assert_eq!(second.answered, 1);
    assert_eq!(run_status(&su, run_2).await, "succeeded");

    // Both of the agent's turns are in the channel, in enqueue order.
    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 2);
    assert!(messages[0].2.ends_with("하나"), "{}", messages[0].2);
    assert!(messages[1].2.ends_with("둘"), "{}", messages[1].2);
    assert!(
        messages[0].1 < messages[1].1,
        "the serialized turns kept their order in the timeline"
    );
}

// ---------------------------------------------------------------------------
// b51_4 — the operator's bearer stays out of everything durable
// ---------------------------------------------------------------------------

/// ADR-0004 Rules #2/#5: the decrypted `provider_link` bearer exists in memory on
/// the request boundary and nowhere else.
///
/// The test is deliberately not vacuous. It first proves the worker *did* resolve
/// and use the operator's secret (a worker that silently fell back to env would
/// pass a naive "the secret is absent" scan trivially), and only then proves the
/// secret is absent from every durable surface — including the failure path,
/// where a gateway echoes the key back inside its own error text.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn b51_4_the_operators_bearer_never_reaches_a_row_a_message_or_an_error() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    const MASTER_KEY: &str = "b51-conformance-master-key";
    const BEARER: &str = "sk-live-b51conformanceonly";
    let sealed = seal_bearer(BEARER, MASTER_KEY).expect("seal the operator bearer");
    let worker_pool = momo_worker_pool().await;
    {
        // Seeded as the BYPASSRLS worker role: `provider_link` is an
        // instance-global singleton behind an operator-only policy, and this is
        // the same posture the worker itself reads it with.
        let mut conn = worker_pool.acquire().await.expect("acquire");
        upsert_link(
            &mut conn,
            "https://gateway.example/v1",
            &sealed,
            "external-hermes",
            tenant.human_id,
        )
        .await
        .expect("seed provider_link");
    }

    let mut config = base_config();
    config.provider_link_master_key = Some(MASTER_KEY.to_string());

    // --- half 1: the worker really used the operator's link ---
    let (_, _, _) = enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 비밀 확인").await;
    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(worker_pool.clone(), provider.clone(), config.clone());
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1);

    let calls = provider.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].bearer, BEARER,
        "the DB link must beat env, or this test proves nothing"
    );
    assert_eq!(calls[0].base_url, "https://gateway.example/v1");

    // --- half 2: a gateway that echoes the key back must not publish it ---
    settle_residual_worker_jobs(&su).await;
    let (run_b, _, job_b) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 실패 확인").await;
    let mut terminal = config.clone();
    terminal.max_attempts = 1;
    let leaky = Arc::new(MockChatProvider::failing(ProviderError::ErrorEnvelope(
        format!("invalid api key: {BEARER} — rotate it"),
    )));
    let worker = AgentWorker::new(worker_pool.clone(), leaky, terminal);
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.failed, 1);
    assert_eq!(run_status(&su, run_b).await, "failed");

    let (_, _, last_error) = job_row(&su, job_b).await;
    let last_error = last_error.unwrap_or_default();
    assert!(
        last_error.contains("<redacted>"),
        "the echoed key is redacted in outbox.last_error: {last_error}"
    );

    // --- the scan: nothing durable in this workspace carries the secret ---
    let persisted = all_persisted_text(&su, &tenant).await;
    assert!(
        !persisted.contains(BEARER),
        "the decrypted bearer reached a durable row"
    );
    assert!(
        !persisted.contains(MASTER_KEY),
        "the master key reached a durable row"
    );
    // The ciphertext is the ONLY place the secret may live, and it is not in
    // this scan's tables — assert it is still there so the test cannot pass by
    // the link having been wiped.
    let stored_len: i32 =
        sqlx::query_scalar("SELECT octet_length(bearer_ciphertext) FROM provider_link WHERE id")
            .fetch_one(&su)
            .await
            .expect("read the sealed bearer");
    assert!(stored_len > 28, "the sealed bearer is still stored");

    // And the turns still happened — a worker that answered nothing would also
    // leak nothing.
    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 2, "one answer plus one failure notice");
}

/// The suite's fixtures must not silently drift away from the shipped defaults —
/// a lease shorter than a turn would make `b51_3`'s serialization assertion pass
/// for the wrong reason (takeover, not queueing). Runs without a database.
#[test]
fn the_suite_runs_on_the_shipped_lease_default() {
    let config = tune(WorkerConfig::for_target(
        "postgres://unused/for-this-assertion",
    ));
    assert_eq!(
        config.lease_seconds, DEFAULT_WORKER_LEASE_SECONDS,
        "a shortened lease would let b51_3 pass by takeover instead of queueing"
    );
    assert_eq!(
        config.claim_batch_size, 10,
        "batch > 1 is what makes b51_3 meaningful"
    );
}

// ---------------------------------------------------------------------------
// ADR-0155 — a cancel that lands on a turn which was already streaming
// ---------------------------------------------------------------------------

/// **The wiring, end to end.** The worker's suppressed-cancel arm must close the
/// message the turn left open — not just be *able* to.
///
/// The other cancel test in this repo (`stream_message_conformance_pg`) calls
/// the closing helper directly, which proves the statement and nothing about
/// whether anybody calls it. Here the only thing driven is `drain_once`: a run
/// with a half-written message, cancelled before the worker commits.
///
/// Delete the `close_stopped_stream` call from `commit_turn` and this is the
/// assertion that goes red — and the shape it goes red in is the shape a user
/// would have seen: a message sitting `streaming: true` under a `cancelled` run,
/// forever, with a caret blinking for text that is never coming. No error, no
/// log line, no failed request; that silence is why this test exists at the
/// worker's own entry point rather than one layer down.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_cancel_closes_the_message_a_streaming_turn_left_open() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 긴 답 좀").await;

    // The turn starts streaming: the answer is already half in the channel when
    // the human reaches for the button. This is the producer sequence, not a
    // hand-written row — a fixture that reached `streaming: true` some other way
    // would prove the close against a shape production cannot make.
    let worker_pool = momo_worker_pool().await;
    let mut streaming = momo_agent_worker::stream::MessageStream::new(
        worker_pool.clone(),
        tenant.workspace_id,
        tenant.channel_id,
        tenant.agent_id,
        run_id,
        None,
        None,
        serde_json::json!({}),
    );
    streaming
        .push("생각해 보면", false)
        .await
        .expect("the first slice lands");
    streaming
        .push(" 그건", false)
        .await
        .expect("the second slice lands");
    let message_id = streaming.message_id().expect("the stream opened a message");

    // The human presses stop.
    let workspace_id = tenant.workspace_id;
    let cancelled = with_tenant_tx(&worker_pool, workspace_id, move |conn| {
        Box::pin(async move {
            momo_agent::cancel_run_in_tx(
                conn,
                workspace_id,
                run_id,
                &json!({"code": "cancelled", "reason": "사람이 정지를 눌렀다"}),
            )
            .await
        })
    })
    .await
    .expect("the cancel statement ran");
    assert!(cancelled, "the run was cancellable");

    // …and only now does the worker get to the job.
    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(provider.clone(), base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.claimed, 1, "the job was claimed");
    assert_eq!(
        stats.answered, 0,
        "the answer the human cancelled is never posted"
    );
    assert_eq!(stats.skipped, 1, "the job settles done without an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "the cancelled turn adds no second message — the one it was growing is all there is"
    );
    let (found_id, _seq, body, props) = messages.into_iter().next().unwrap();
    assert_eq!(found_id, message_id);
    assert_eq!(
        body, "생각해 보면 그건",
        "the half answer is frozen exactly where the human read it"
    );
    let stream_props = &props["momo.stream"];
    assert_eq!(
        stream_props["outcome"],
        json!("cancelled"),
        "THE assertion: the worker actually issued the closing PATCH — props were {props}"
    );
    assert_eq!(
        stream_props["streaming"],
        json!(false),
        "and nothing more is coming, so no client draws a caret on it"
    );

    let run_status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run_id)
        .fetch_one(&su)
        .await
        .expect("read run status");
    assert_eq!(
        run_status, "cancelled",
        "the cancel is not revived by the turn arriving late"
    );
}

// ---------------------------------------------------------------------------
// #1161 — the in-process flip: a turn's answer arrives while it is being written
// ---------------------------------------------------------------------------

/// Every broadcast this channel enqueued, as `(type, count, total payload
/// bytes)`.
///
/// Bytes as well as counts because the two halves of a window are not the same
/// size and the decision about whether both should stay turns on exactly that
/// (see `partial`'s module header).
async fn broadcast_stats(su: &PgPool, channel_id: Uuid) -> Vec<(String, i64, i64)> {
    sqlx::query(
        "SELECT payload->'data'->>'type' AS type, count(*) AS n, \
                sum(length(payload::text))::bigint AS bytes \
           FROM outbox \
          WHERE partition_key = $1 AND kind::text = 'broadcast' \
          GROUP BY 1 ORDER BY 1",
    )
    .bind(channel_id)
    .fetch_all(su)
    .await
    .expect("read broadcast stats")
    .into_iter()
    .map(|row| {
        (
            row.get::<Option<String>, _>("type").unwrap_or_default(),
            row.get::<i64, _>("n"),
            row.get::<i64, _>("bytes"),
        )
    })
    .collect()
}

fn count_of(stats: &[(String, i64, i64)], kind: &str) -> i64 {
    stats
        .iter()
        .find(|(name, _, _)| name == kind)
        .map(|(_, n, _)| *n)
        .unwrap_or(0)
}

fn bytes_of(stats: &[(String, i64, i64)], kind: &str) -> i64 {
    stats
        .iter()
        .find(|(name, _, _)| name == kind)
        .map(|(_, _, bytes)| *bytes)
        .unwrap_or(0)
}

/// How many push candidates a stream's CLOSING write enqueued for this message
/// (ADR-0204 증보 1 D8-a, #3987) — the trigger's INSERT candidate does not carry `source`.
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

/// How many `message.edited` frames this message published while its stream block said
/// `provisional: true` — how many times the turn announced "closed for now" to its readers.
/// The turn that ends the message never adds one: a failure that has no retry left closes it
/// for good, and a freeze followed at once by the commit's close would be a pause that was
/// never a pause.
async fn provisional_frames(su: &PgPool, message_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE kind::text = 'broadcast' AND payload->'data'->>'type' = 'message.edited' \
            AND payload->'data'->'payload'->>'id' = $1 \
            AND payload->'data'->'payload'->'props'->'momo.stream'->>'provisional' = 'true'",
    )
    .bind(message_id.to_string())
    .fetch_one(su)
    .await
    .expect("count the frames published while the stream was frozen")
}

async fn stream_props(su: &PgPool, message_id: Uuid) -> Value {
    let props: Value = sqlx::query_scalar("SELECT props FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_one(su)
        .await
        .expect("read props");
    props
        .get(momo_messaging::STREAM_PROPS_KEY)
        .cloned()
        .unwrap_or(Value::Null)
}

/// **The flip, end to end.** One turn, one message, and that message *grows*.
///
/// The assertion that names the batch is `messages.len() == 1` next to
/// `message.edited > 1`: the answer reached the channel in several writes and is
/// still a single row with a single `seq`. Give the pump a `client_msg_id` other
/// than the run id — the obvious way to write this flip — and the count goes to
/// two: the growing answer, and the commit's own copy underneath it.
///
/// The rest pins what must NOT have changed while the message learned to grow:
/// the props a client reads, the quoted trigger, the ledger, the terminal run.
/// Those all used to ride the commit's `send`, which on a streamed turn is now
/// always a dedupe and writes nothing at all — so every one of them had to move
/// to the opening slice, and every one of them is a silent loss if it did not.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_streaming_turn_grows_one_message_and_the_commit_finishes_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 길게 대답해줘").await;

    // Four slices, a window and a bit apart, so the pump coalesces into four
    // separate durable writes rather than one. The window is the shipped
    // constant — a test that shortened it would prove the pump against a
    // configuration production never runs.
    let provider = Arc::new(MockChatProvider::echo().streaming(4, Duration::from_millis(900)));
    let worker = build_worker(provider.clone(), base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the turn produced an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "one turn is one message however many writes it took — a second row here \
         is the commit posting its own copy beside the one the reader watched arrive"
    );
    let (message_id, seq, body, props) = messages.into_iter().next().unwrap();
    assert!(seq > 0, "the answer is recoverable by cursor");
    assert_eq!(
        body, "mock: [멤버 A] @hermes 길게 대답해줘",
        "the body that stands is the answer the provider finally returned"
    );

    // The self-description that used to ride the commit's `send`.
    assert_eq!(props["run_id"], json!(run_id));
    assert_eq!(
        props["source"],
        json!("agent_worker.final_text.v0"),
        "a client cannot tell a streamed answer from any other one, and must not \
         have to — the props are the same props"
    );
    assert_eq!(props["trigger_message_id"], json!(trigger_message_id));
    let quoted: Option<Uuid> = sqlx::query_scalar("SELECT reply_to_id FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_one(&su)
        .await
        .expect("read reply_to_id");
    assert_eq!(
        quoted,
        Some(trigger_message_id),
        "ADR-0148 규칙 6 survives the flip — and it had to be read from the RUN row \
         at turn start, because the opening slice happens long before the commit \
         locks anything"
    );

    // The stream block: closed, un-marked, and grown by more than one write.
    let stream = stream_props(&su, message_id).await;
    assert_eq!(
        stream["streaming"],
        json!(false),
        "the commit transaction closed it — a `succeeded` run with a message still \
         streaming is the one state ADR-0155 asks clients to render defensively, \
         and the ordinary path must never produce it"
    );
    assert!(
        stream.get("outcome").is_none(),
        "a turn that finished carries no outcome; `final: true` alone says so: {stream}"
    );
    let rev = stream["rev"].as_i64().expect("a revision");
    assert!(
        rev >= 3,
        "four coalescing windows plus the close should have spent several \
         revisions, not one: {rev}"
    );

    // ADR-0204 증보 1 D8-a (#3987): the close the commit transaction wrote is also the
    // answer's second push candidate — one, however many slices came before it. (The
    // trigger judged the message once, at its opening slice, when it was only the
    // first words.)
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "the commit's closing slice enqueues exactly one push candidate for the finished answer"
    );
    let candidates: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE kind::text = 'push_candidate' \
            AND payload->>'message_id' = $1",
    )
    .bind(message_id.to_string())
    .fetch_one(&su)
    .await
    .expect("count the candidates");
    assert_eq!(
        candidates, 2,
        "the INSERT's candidate and the close's — no slice added one"
    );

    // No 수정됨 badge. An answer arriving is not a revision of itself.
    let (state, edited_at): (String, Option<chrono::DateTime<chrono::Utc>>) =
        sqlx::query_as("SELECT state::text, edited_at FROM message WHERE id = $1")
            .bind(message_id)
            .fetch_one(&su)
            .await
            .expect("read state");
    assert_eq!(
        state, "sent",
        "the state a message is born in — streaming must never move it to `edited`"
    );
    assert!(
        edited_at.is_none(),
        "streaming must not stamp the edit badge every message an agent writes"
    );

    // The run and the ledger, unchanged by the flip.
    assert_eq!(run_status(&su, run_id).await, "succeeded");
    let ledger: i64 = sqlx::query_scalar("SELECT count(*) FROM usage_ledger WHERE run_id = $1")
        .bind(run_id)
        .fetch_one(&su)
        .await
        .expect("count ledger");
    assert_eq!(ledger, 1, "one attempt, one immutable ledger row");

    // The arithmetic, printed so the PR can quote it rather than assert a
    // number that will move the next time a provider is faster.
    let stats = broadcast_stats(&su, tenant.channel_id).await;
    println!("--- #1161 window arithmetic for one streamed turn ---");
    for (kind, n, bytes) in &stats {
        println!("  {kind:<16} count={n:<4} bytes={bytes}");
    }
    assert_eq!(
        count_of(&stats, "message.new"),
        2,
        "the human's utterance and the agent's answer — the growing answer opens \
         exactly one message"
    );
    assert!(
        count_of(&stats, "message.edited") > 1,
        "the answer grew: {stats:?}"
    );
    assert!(
        count_of(&stats, "agent.partial") > 0,
        "the rail hint rides the same window and did not retire: {stats:?}"
    );
    // Decision ① in one measured line. Both halves ride ONE window, so their
    // counts track each other; what differs is size, because the durable slice
    // restates the whole answer while the hint carries only its window's delta.
    // Retiring the hint would save the cheaper of the two and blind every rail
    // surface. Printed rather than asserted against a threshold: the ratio grows
    // with the answer, and pinning today's number would go red on a longer
    // fixture for no reason at all.
    println!(
        "  durable/hint bytes = {} / {} (counts {} / {})",
        bytes_of(&stats, "message.edited"),
        bytes_of(&stats, "agent.partial"),
        count_of(&stats, "message.edited"),
        count_of(&stats, "agent.partial"),
    );

    // Re-draining changes nothing: no second answer, no second charge.
    let again = worker.drain_once().await.expect("second drain");
    assert_eq!(again.claimed, 0, "a settled job is not re-claimable");
    assert_eq!(agent_messages(&su, &tenant, tenant.agent_id).await.len(), 1);
    let (status, _, _) = job_row(&su, job_id).await;
    assert_eq!(status, "done");
}

/// **RED proof — 취소 시 이중 메시지 부재.** The human presses stop *while* the
/// answer is arriving, which is the case that only exists after the flip.
///
/// Two ways to get this wrong, and both are silent:
///
/// * revive the suppressed commit into a `send` — the channel then holds the
///   answer the human cancelled, written over the text they stopped;
/// * give the growing message any key but the run id — the commit no longer
///   dedupes, and the cancelled turn leaves **two** messages, one frozen and one
///   complete, saying different things about the same run.
///
/// `messages.len() == 1` plus `outcome: "cancelled"` is what closes both.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_cancel_during_a_streaming_turn_leaves_exactly_one_frozen_message() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 아주 긴 답을 줘").await;

    let provider = Arc::new(MockChatProvider::echo().streaming(6, Duration::from_millis(400)));
    let worker = Arc::new(build_worker(provider.clone(), base_config()).await);
    let driving = tokio::spawn({
        let worker = Arc::clone(&worker);
        async move { worker.drain_once().await }
    });

    // Two windows in: the message is open in the channel and text is on screen.
    tokio::time::sleep(Duration::from_millis(1_600)).await;
    let open: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE run_id = $1 AND props -> $2 ->> 'streaming' = 'true'",
    )
    .bind(run_id)
    .bind(momo_messaging::STREAM_PROPS_KEY)
    .fetch_one(&su)
    .await
    .expect("count open streams");
    assert_eq!(
        open, 1,
        "the premise of this test: by now the reader has half an answer in front \
         of them. Without the flip there is nothing here to cancel"
    );

    // The human presses stop.
    let workspace_id = tenant.workspace_id;
    let worker_pool = momo_worker_pool().await;
    let cancelled = with_tenant_tx(&worker_pool, workspace_id, move |conn| {
        Box::pin(async move {
            momo_agent::cancel_run_in_tx(
                conn,
                workspace_id,
                run_id,
                &json!({"code": "cancelled", "reason": "사람이 정지를 눌렀다"}),
            )
            .await
        })
    })
    .await
    .expect("the cancel statement ran");
    assert!(cancelled, "the run was cancellable mid-answer");

    let stats = driving.await.expect("join").expect("drain");
    assert_eq!(
        stats.answered, 0,
        "the answer the human cancelled is never posted"
    );
    assert_eq!(stats.skipped, 1, "the job settles done without an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "THE assertion: a cancelled streaming turn adds no second message — the \
         one it was growing is all there is"
    );
    let (message_id, _seq, body, _props) = messages.into_iter().next().unwrap();
    assert!(
        !body.is_empty(),
        "the text the human was reading when they pressed stop is still there"
    );
    let stream = stream_props(&su, message_id).await;
    assert_eq!(
        stream["outcome"],
        json!("cancelled"),
        "freeze AND mark (ADR-0155) — an unmarked half sentence wears a finished \
         answer's clothes: {stream}"
    );
    assert_eq!(stream["streaming"], json!(false));
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "freezing a stopped stream is a close too — the asker is told it stopped (D8-a)"
    );
    assert_eq!(
        run_status(&su, run_id).await,
        "cancelled",
        "the cancel is not revived by the turn arriving late"
    );
    let ledger: i64 = sqlx::query_scalar("SELECT count(*) FROM usage_ledger WHERE run_id = $1")
        .bind(run_id)
        .fetch_one(&su)
        .await
        .expect("count ledger");
    assert_eq!(
        ledger, 1,
        "the answer nobody got was asked for all the same (ADR-0245 CQ2-9)"
    );
}

/// **The third ending.** The provider dies with half an answer already in the
/// channel.
///
/// The interesting half is what does *not* happen: the Korean degraded notice
/// this path writes on a non-streamed turn never appears. It has nowhere to go —
/// the `client_msg_id` join makes it the same message — and writing it would
/// overwrite the very text that tells the reader something arrived before it
/// stopped. ADR-0155's answer is freeze and mark, and `outcome: "failed"` is the
/// mark. Restore the overwrite and this goes red on the body.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_provider_death_mid_answer_freezes_what_the_reader_already_read() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 답하다 죽어봐").await;

    // A 4xx: an answer about this request, not an outage, so the turn is
    // terminal on the first attempt rather than requeued.
    let provider = Arc::new(
        MockChatProvider::failing(ProviderError::HttpStatus(
            400,
            "model refused the request".into(),
        ))
        .streaming_text("생각해 보면 그건", 2, Duration::from_millis(900)),
    );
    let worker = build_worker(provider.clone(), base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.failed, 1, "a 4xx stops rather than retrying");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "the half answer and the failure are one message, not a notice posted \
         under an orphan"
    );
    let (message_id, _seq, body, props) = messages.into_iter().next().unwrap();
    assert_eq!(
        body, "생각해 보면 그건",
        "frozen exactly where the provider stopped — the degraded notice must not \
         overwrite the evidence that anything arrived at all"
    );
    assert_eq!(
        props["source"],
        json!("agent_worker.final_text.v0"),
        "it is still the answer, half of one; the failure is recorded on the run \
         and in the stream outcome, not by relabelling the message"
    );
    let stream = stream_props(&su, message_id).await;
    assert_eq!(
        stream["outcome"],
        json!("failed"),
        "「응답이 끊김」, not 「중단됨」 — nobody pressed stop: {stream}"
    );
    assert_eq!(stream["streaming"], json!(false));
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "a turn that ends here is the end of the answer: the asker is told (ADR-0204 증보 1 D8-a)"
    );
    assert_eq!(
        provisional_frames(&su, message_id).await,
        0,
        "a turn that cannot be retried never calls its stop a pause"
    );

    assert_eq!(run_status(&su, run_id).await, "failed");
    assert_eq!(
        run_error(&su, run_id).await["code"],
        json!("provider_failed")
    );
    let (status, _, _) = job_row(&su, job_id).await;
    assert_eq!(status, "failed");
}

/// A provider that dies once — after a half answer has already reached the channel — and
/// answers the next time it is asked: the shape of an outage a retry gets past.
struct DiesOnceThenAnswers {
    calls: AtomicUsize,
    first: MockChatProvider,
    then: MockChatProvider,
}

impl DiesOnceThenAnswers {
    fn this_turn(&self) -> &MockChatProvider {
        if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
            &self.first
        } else {
            &self.then
        }
    }
}

#[async_trait]
impl ChatProvider for DiesOnceThenAnswers {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.this_turn().complete(endpoint, request).await
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        self.this_turn()
            .complete_streaming(endpoint, request, sink)
            .await
    }
}

/// **The retried streamed turn (review of #3987, M1).** The provider dies after half an
/// answer is already in the channel, and the job has attempts left. The worker freezes the
/// half answer while the job waits out its backoff (`mark_run_failed`, ADR-0155), and the
/// next attempt reopens the SAME message and closes it for real.
///
/// The freeze is not where the answer ends, so it announces nothing — and the close that
/// does end the turn announces exactly once. Announce at the freeze and the asker is told an
/// answer arrived while the message holds half of one and a retry is pending; `collapse_id`
/// is per message, so that early push also settles the message and the real close's push is
/// skipped as already settled. Make the between-attempts freeze announce again and the first
/// closing-candidate count goes red; drop the retry's close and the second does.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_retried_streamed_turn_announces_its_answer_once_at_the_close_that_ends_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 두 번 시도해 줘").await;

    let provider = Arc::new(DiesOnceThenAnswers {
        calls: AtomicUsize::new(0),
        // A 5xx: an outage worth another attempt, after the reader has seen the beginning.
        first: MockChatProvider::failing(ProviderError::HttpStatus(
            503,
            "upstream model is unavailable".into(),
        ))
        .streaming_text("생각해 보면 그건", 2, Duration::from_millis(900)),
        then: MockChatProvider::echo().streaming(2, Duration::from_millis(900)),
    });
    let mut config = base_config();
    config.max_attempts = 5;
    let worker = build_worker(provider.clone(), config).await;

    // ---- attempt 1: half an answer reaches the channel, then the provider dies --------
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.requeued, 1, "a 5xx with budget left is retried");
    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "the half answer is in the channel");
    let (message_id, _, body, _) = messages.into_iter().next().unwrap();
    assert_eq!(body, "생각해 보면 그건");
    let frozen = stream_props(&su, message_id).await;
    assert_eq!(
        frozen["streaming"],
        json!(false),
        "frozen for the wait: {frozen}"
    );
    assert_eq!(frozen["outcome"], json!("failed"), "…and marked: {frozen}");
    assert_eq!(
        frozen["provisional"],
        json!(true),
        "…as a pause the turn expects to resume, not as its end: {frozen}"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        0,
        "the freeze between two attempts is not the end of the answer: no candidate"
    );

    // ---- attempt 2: the same message is reopened and closed for real ------------------
    sqlx::query("UPDATE outbox SET available_at = now() WHERE id = $1")
        .bind(job_id)
        .execute(&su)
        .await
        .expect("let the backoff end");
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the retry answered");
    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "the retry reopened the message it froze");
    let (retried_id, _, body, _) = messages.into_iter().next().unwrap();
    assert_eq!(retried_id, message_id);
    assert_eq!(
        body, "mock: [멤버 A] @hermes 두 번 시도해 줘",
        "the finished answer stands"
    );
    let finished = stream_props(&su, message_id).await;
    assert_eq!(finished["streaming"], json!(false));
    assert!(
        finished.get("outcome").is_none() && finished.get("provisional").is_none(),
        "the reopened block carries no mark of the first attempt's death or of its pause: \
         {finished}"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "the commit's close is the one that announces the answer"
    );
    let candidates: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE kind::text = 'push_candidate' \
            AND payload->>'message_id' = $1",
    )
    .bind(message_id.to_string())
    .fetch_one(&su)
    .await
    .expect("count the candidates");
    assert_eq!(
        candidates, 2,
        "the INSERT's and the end's — not one for every freeze and close along the way"
    );
    assert_eq!(
        provisional_frames(&su, message_id).await,
        1,
        "one pause, between the two attempts"
    );
    assert_eq!(run_status(&su, run_id).await, "succeeded");
    assert_eq!(provider.calls.load(Ordering::SeqCst), 2, "two attempts");
}

/// The other side of the retry boundary: a streamed turn whose LAST attempt dies. Nothing
/// follows that failure, so the freeze it leaves is the end of the answer and it announces.
/// Without this, "never announce a freeze" would pass the retried-turn test above and leave
/// a turn that ran out of attempts silent.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_streamed_turn_whose_last_attempt_dies_announces_the_half_answer_it_leaves() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 마지막 시도").await;

    let provider = Arc::new(
        MockChatProvider::failing(ProviderError::HttpStatus(
            503,
            "upstream model is unavailable".into(),
        ))
        .streaming_text("생각해 보면 그건", 2, Duration::from_millis(900)),
    );
    let mut config = base_config();
    config.max_attempts = 1; // the claim's own increment exhausts the budget
    let worker = build_worker(provider.clone(), config).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.failed, 1, "an exhausted job stops");
    assert_eq!(stats.requeued, 0);

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "the half answer and the failure are one message"
    );
    let (message_id, _, body, _) = messages.into_iter().next().unwrap();
    assert_eq!(body, "생각해 보면 그건");
    let frozen = stream_props(&su, message_id).await;
    assert_eq!(frozen["streaming"], json!(false));
    assert_eq!(frozen["outcome"], json!("failed"), "{frozen}");
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "no attempt follows, so this freeze is the end of the answer and it announces (D8-a)"
    );
    assert_eq!(
        provisional_frames(&su, message_id).await,
        0,
        "no attempt follows, so the freeze is never announced to readers as a pause: hand the \
         last attempt the retry flag and the commit that follows would still end the message, \
         but only after a frame that said the turn was coming back"
    );
    assert_eq!(run_status(&su, run_id).await, "failed");
    assert_eq!(job_row(&su, job_id).await.0, "failed");
}

/// Let a requeued job's backoff end now, so the next `drain_once` claims it.
async fn let_the_backoff_end(su: &PgPool, job_id: i64) {
    sqlx::query("UPDATE outbox SET available_at = now() WHERE id = $1")
        .bind(job_id)
        .execute(su)
        .await
        .expect("let the backoff end");
}

/// A provider that dies once after a half answer reached the channel (a retryable 5xx),
/// then answers as `then` does. The first attempt's half answer is what every test below
/// starts from: frozen between attempts, marked `failed`.
fn dies_once_after_half_an_answer(then: MockChatProvider) -> Arc<DiesOnceThenAnswers> {
    Arc::new(DiesOnceThenAnswers {
        calls: AtomicUsize::new(0),
        first: MockChatProvider::failing(ProviderError::HttpStatus(
            503,
            "upstream model is unavailable".into(),
        ))
        .streaming_text("생각해 보면 그건", 2, Duration::from_millis(900)),
        then,
    })
}

/// **Review of #3987, H1.** The provider dies after half an answer, the worker freezes it for
/// the backoff, and then the provider is STILL down when the next attempts start: they fail at
/// connect time, before a single new word, so nothing reopens the message.
///
/// That freeze is the end of the answer once the attempts run out, and the turn's terminal
/// close has to find it and announce it — once. A close that only looks for `streaming: true`
/// finds nothing (the freeze made it `false`), the failure notice dedupes into the frozen row,
/// and the asker is told nothing about an answer that died: the most common outage, silent.
///
/// The middle attempt is the other half: it fails too, with retries left, and must leave the
/// frozen block alone — a second freeze is not another write, and not a candidate.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_retried_turn_that_is_still_down_on_its_last_attempt_announces_the_frozen_half_answer() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 계속 안 되는 날").await;

    let provider = dies_once_after_half_an_answer(MockChatProvider::failing(
        ProviderError::HttpStatus(503, "upstream model is unavailable".into()),
    ));
    let mut config = base_config();
    config.max_attempts = 3;
    let worker = build_worker(provider.clone(), config).await;

    // attempt 1: half an answer, then death; two attempts are left.
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.requeued, 1);
    let (message_id, _, body, _) = agent_messages(&su, &tenant, tenant.agent_id)
        .await
        .into_iter()
        .next()
        .expect("the half answer is in the channel");
    assert_eq!(body, "생각해 보면 그건");
    let frozen = stream_props(&su, message_id).await;
    assert_eq!(frozen["provisional"], json!(true), "{frozen}");
    assert_eq!(stream_closed_candidates(&su, message_id).await, 0);

    // attempt 2: still down, still not a word; one attempt is left, so this is a pause too.
    let_the_backoff_end(&su, job_id).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.requeued, 1, "a 5xx with a budget left is retried");
    assert_eq!(
        stream_props(&su, message_id).await,
        frozen,
        "a failed attempt that never reopened the stream leaves the frozen block exactly as it \
         was: no second freeze, no new revision"
    );
    assert_eq!(stream_closed_candidates(&su, message_id).await, 0);

    // attempt 3 (the last): still down. The budget is spent and the turn ends.
    let_the_backoff_end(&su, job_id).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.failed, 1, "the budget is spent");
    assert_eq!(provider.calls.load(Ordering::SeqCst), 3);

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "no second message: the failure joins the first"
    );
    assert_eq!(
        messages[0].2, "생각해 보면 그건",
        "the half answer stands as it was"
    );
    let ended = stream_props(&su, message_id).await;
    assert_eq!(ended["streaming"], json!(false));
    assert_eq!(ended["outcome"], json!("failed"), "{ended}");
    assert!(
        ended.get("provisional").is_none(),
        "the turn's end is final, not a pause: {ended}"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "the end of a turn that ran out of attempts is announced exactly once, even though \
         no attempt reopened the stream after its earlier freeze"
    );
    assert_eq!(
        provisional_frames(&su, message_id).await,
        1,
        "one pause, after the first attempt: not a second one for the attempt that never \
         reopened the stream, and none for the last"
    );
    assert_eq!(run_status(&su, run_id).await, "failed");
    assert_eq!(job_row(&su, job_id).await.0, "failed");
}

/// **Review of #3987, H1 (a different terminal path).** The same half answer and freeze, and
/// then the next attempt gets a 4xx — an answer about the request, so it stops for good
/// instead of being retried. That ends through the failure turn's commit, not the retry
/// settle, and the commit has to find the frozen stream too.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_retried_turn_that_is_refused_for_good_announces_the_frozen_half_answer() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 두 번째에 거절").await;

    let provider = dies_once_after_half_an_answer(MockChatProvider::failing(
        ProviderError::HttpStatus(400, "model refused the request".into()),
    ));
    let mut config = base_config();
    config.max_attempts = 5;
    let worker = build_worker(provider.clone(), config).await;

    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.requeued, 1);
    let (message_id, _, _, _) = agent_messages(&su, &tenant, tenant.agent_id)
        .await
        .into_iter()
        .next()
        .expect("the half answer is in the channel");
    assert_eq!(stream_closed_candidates(&su, message_id).await, 0);

    let_the_backoff_end(&su, job_id).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.failed, 1, "a 4xx stops rather than retrying");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].2, "생각해 보면 그건");
    let ended = stream_props(&su, message_id).await;
    assert_eq!(ended["outcome"], json!("failed"), "{ended}");
    assert!(ended.get("provisional").is_none(), "{ended}");
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "the failure's commit announces the frozen answer exactly once"
    );
    assert_eq!(run_status(&su, run_id).await, "failed");
    assert_eq!(job_row(&su, job_id).await.0, "failed");
}

/// **ADR-0245 CQ2-8 meets a half answer.** The provider refuses for good after the reader has seen
/// the beginning, and then the database refuses the end of it, four times over. The half answer
/// waits as it does between two attempts, paused and announced to nobody; the next claim ends it —
/// marked, and announced once — and does not ask the provider, who would answer by now.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_half_answer_whose_end_the_database_refuses_is_ended_by_the_next_claim() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 끝을 못 적음").await;

    let provider = Arc::new(DiesOnceThenAnswers {
        calls: AtomicUsize::new(0),
        first: MockChatProvider::failing(ProviderError::HttpStatus(
            400,
            "model refused the request".into(),
        ))
        .streaming_text("생각해 보면 그건", 2, Duration::from_millis(900)),
        then: MockChatProvider::echo(),
    });
    let mut config = base_config();
    config.max_attempts = 5;
    let worker = build_worker(provider.clone(), config).await;
    let refusal = Refusal::of(&su, Write::status_of(run_id, "failed"), 4).await;

    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(
        stats.requeued, 1,
        "its end is still to be written: {stats:?}"
    );
    let (message_id, _, body, _) = agent_messages(&su, &tenant, tenant.agent_id)
        .await
        .into_iter()
        .next()
        .expect("the half answer is in the channel");
    assert_eq!(body, "생각해 보면 그건");
    let paused = stream_props(&su, message_id).await;
    assert_eq!(paused["streaming"], json!(false), "{paused}");
    assert_eq!(paused["provisional"], json!(true), "{paused}");
    assert_eq!(stream_closed_candidates(&su, message_id).await, 0);

    let_the_backoff_end(&su, job_id).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.failed, 1, "{stats:?}");
    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].2, "생각해 보면 그건");
    let ended = stream_props(&su, message_id).await;
    assert_eq!(ended["outcome"], json!("failed"), "{ended}");
    assert!(ended.get("provisional").is_none(), "{ended}");
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "announced once, by the end"
    );
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    assert_eq!(run_status(&su, run_id).await, "failed");
    assert_eq!(job_row(&su, job_id).await.0, "failed");
    refusal.lift().await;
}

/// **Review of #3987, M1.** The half answer was frozen for the backoff, and the retry
/// answers in ONE piece — no deltas, as on an OAuth replay or a wire that does not stream.
/// The message is still the turn's one message, so the commit has to finish it: the finished
/// answer replaces the half answer, the mark of the first attempt's death goes, and the
/// answer is announced once. A commit that only closes a stream that is `streaming: true`
/// dedupes into the frozen row and leaves a half answer marked `failed` under a `succeeded`
/// run.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_retry_that_answers_in_one_piece_finishes_the_message_it_froze_and_announces_once() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 한 번에 답해 줘").await;

    // `echo()` with no `.streaming(..)`: the retry delivers its whole answer at the end.
    let provider = dies_once_after_half_an_answer(MockChatProvider::echo());
    let mut config = base_config();
    config.max_attempts = 5;
    let worker = build_worker(provider.clone(), config).await;

    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.requeued, 1);
    let (message_id, _, _, _) = agent_messages(&su, &tenant, tenant.agent_id)
        .await
        .into_iter()
        .next()
        .expect("the half answer is in the channel");

    let_the_backoff_end(&su, job_id).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the retry answered");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "still the turn's one message");
    assert_eq!(
        messages[0].2, "mock: [멤버 A] @hermes 한 번에 답해 줘",
        "the finished answer replaced the half answer"
    );
    let finished = stream_props(&su, message_id).await;
    assert_eq!(finished["streaming"], json!(false));
    assert!(
        finished.get("outcome").is_none() && finished.get("provisional").is_none(),
        "no trace of the first attempt's death on a finished answer: {finished}"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "the finished answer is announced once"
    );
    assert_eq!(run_status(&su, run_id).await, "succeeded");
}

/// **Review of #3987, L2.** The same half answer and freeze, and then the next attempt is
/// cut short by the run's step budget: the model asks for a tool and the budget is spent, so
/// the run ends (`ToolDisposition::StepExhausted`) instead of looping. That is a third way a
/// turn ends, through `mark_run_failed` with nothing left to retry — and it has to end the
/// frozen stream, announced once. Hand it the retry flag by mistake and the stream stays
/// frozen for good: a turn that is over and a message that says it is only paused.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_retried_turn_that_runs_out_of_steps_announces_the_frozen_half_answer() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 도구를 너무 많이 써").await;

    let asks_for_a_tool = MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
        id: "call-step-cap".to_string(),
        name: "workspace_action_propose".to_string(),
        arguments: json!({"actionId": "channel.create", "args": {}, "rationale": "해 볼게요"})
            .to_string(),
    }]]);
    let provider = dies_once_after_half_an_answer(asks_for_a_tool);
    let mut config = base_config();
    config.max_attempts = 5;
    let worker = build_worker(provider.clone(), config).await;

    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.requeued, 1);
    let (message_id, _, _, _) = agent_messages(&su, &tenant, tenant.agent_id)
        .await
        .into_iter()
        .next()
        .expect("the half answer is in the channel");
    assert_eq!(stream_closed_candidates(&su, message_id).await, 0);

    // The run's step budget is spent before the model's tool call is served.
    sqlx::query("UPDATE agent_run SET max_steps = 0 WHERE id = $1")
        .bind(run_id)
        .execute(&su)
        .await
        .expect("spend the step budget");
    let_the_backoff_end(&su, job_id).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(
        stats.skipped, 1,
        "the step cap settles the job without an answer"
    );

    let ended = stream_props(&su, message_id).await;
    assert_eq!(ended["streaming"], json!(false));
    assert_eq!(ended["outcome"], json!("failed"), "{ended}");
    assert!(
        ended.get("provisional").is_none(),
        "the turn is over: {ended}"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "a run ended by its step cap announces the half answer it leaves, once"
    );
    assert_eq!(run_status(&su, run_id).await, "failed");
}

/// ADR-0204 증보 6 D6-2 · D6-3, from the worker's own tool-approval producer: a tool the model
/// asks to run parks the run on a card that says **one question** — the tool quoted after it, no
/// particle behind the name, never the English 「Approval required: …」 — and carries
/// `props.decision_mode`, the word the one function gives the stored payload (`inline` for a tool
/// of the catalog, which the lock screen may decide).
///
/// Revert: write the body from the old frame (`도구 「{name}」을 실행해도 될까요?`), or take
/// `stamp_decision_mode` out of the worker's card props.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_tool_approval_card_asks_one_question_and_carries_the_decision_mode() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 작업 세션을 끝내 줘").await;
    let asks_to_end_a_session =
        MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
            id: "call-end-session".to_string(),
            // The momo name, as the real provider adapters hand it over (`momo_tool_name` maps
            // the wire spelling `work_session_end` on the way in; a mock bypasses that).
            name: "work.session.end".to_string(),
            arguments: json!({"session_id": Uuid::new_v4().to_string()}).to_string(),
        }]]);
    let worker = build_worker(Arc::new(asks_to_end_a_session), base_config()).await;
    worker.drain_once().await.expect("drain");

    assert_eq!(run_status(&su, run_id).await, "awaiting_approval");
    let (body, props, approval_payload): (String, Value, Value) = sqlx::query_as(
        "SELECT m.body, m.props, a.payload \
           FROM message m JOIN approval a ON a.request_message_id = m.id \
          WHERE m.run_id = $1 AND m.type = 'approval_request'",
    )
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("the approval card of the run");
    assert_eq!(body, "도구를 실행해도 될까요? · 「work.session.end」");
    assert!(
        !body.contains("Approval required") && !body.contains("을 실행"),
        "{body}"
    );
    assert_eq!(props["decision_mode"], "inline");
    assert_eq!(
        momo_agent::actions::decision_mode("tool_call", &approval_payload).as_str(),
        "inline",
        "the card carries the one function's own answer for the payload it stored"
    );

    // #4646: the call card and the approval card stand where the run's answer will — in a new thread
    // under the request — and neither quotes the request. The thread counts the approval card only
    // (`counts_as_thread_reply`: `text` and `approval_request`, the client's own rule); the call card is a
    // trace that stands in the thread uncounted.
    let cards: Vec<(String, Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
        "SELECT type::text, root_id, reply_to_id FROM message \
          WHERE run_id = $1 AND type IN ('tool_call', 'approval_request') ORDER BY seq",
    )
    .bind(run_id)
    .fetch_all(&su)
    .await
    .expect("the run's cards");
    assert_eq!(
        cards,
        vec![
            ("tool_call".to_string(), Some(trigger), None),
            ("approval_request".to_string(), Some(trigger), None),
        ],
        "a top-level request's cards are the first replies of the thread it roots"
    );
    assert_eq!(
        thread_rollup(&su, trigger).await.0,
        1,
        "the approval card is a reply the thread counts; the call card is not"
    );
}

/// **A line written after the card stands with the card (#4646).** A tool the profile did not enable is
/// refused before anything runs, and the refusal is a `tool_result` line beside the call card. It takes its
/// place from the stored call card's row (`write_result` reads the card, not the request again), so the
/// call and its result are one bundle in one thread. What this pins is the pair's place at a channel's top
/// level; the "request deleted meanwhile" half is the code's reading of the card row, which a deleted
/// request cannot move, and is not exercised here.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t4646_a_tool_result_line_stands_in_the_thread_of_its_call_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 기억해 둘 일 있어").await;
    let asks_for_a_tool_nobody_enabled =
        MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
            id: "call-not-enabled".to_string(),
            name: "memory_suggest".to_string(),
            arguments: json!({"kind": "decision", "text": "x", "evidence": [1]}).to_string(),
        }]]);
    let worker = build_worker(Arc::new(asks_for_a_tool_nobody_enabled), base_config()).await;
    worker.drain_once().await.expect("drain");
    let lines: Vec<(String, Option<Uuid>)> = sqlx::query_as(
        "SELECT type::text, root_id FROM message \
          WHERE run_id = $1 AND type IN ('tool_call', 'tool_result') ORDER BY seq",
    )
    .bind(run_id)
    .fetch_all(&su)
    .await
    .expect("the run's tool lines");
    assert_eq!(
        lines,
        vec![
            ("tool_call".to_string(), Some(trigger)),
            ("tool_result".to_string(), Some(trigger)),
        ],
        "the result stands in the thread of its call card, under the request"
    );
    // …and neither line is a reply the thread counts: a trace is not a conversation (the client's
    // `countsAsReply` is `text` and `approval_request` only). The thread holds three rows — the call, its
    // result and the turn's answer after them — and the request's 「답글 N개」 is 1: the answer.
    let under_the_request: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE root_id = $1")
            .bind(trigger)
            .fetch_one(&su)
            .await
            .expect("count the thread's rows");
    assert_eq!(
        under_the_request, 3,
        "call, result and answer all stand in the thread"
    );
    assert_eq!(
        thread_rollup(&su, trigger).await.0,
        1,
        "only the answer is a reply the thread counts"
    );
}

/// **Review of #3987, M1.** The same half answer and freeze, and then the retry is REFUSED
/// before it runs: the team key was removed while the job waited out its backoff, so the next
/// worker to claim it has no model to call and closes the run with a refusal notice
/// (`settle_refused_turn`). That is a fourth way a turn ends, and it posts its notice with
/// `client_msg_id = run_id` — the notice dedupes into the very message the first attempt
/// froze, so nothing else would ever end that message. A refusal that does not end the stream
/// leaves a half answer marked as a pause, forever held and never announced.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn a_retried_turn_that_is_refused_before_it_runs_announces_the_frozen_half_answer() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, _trigger_message_id, job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 키가 사라진 날").await;

    // attempt 1, on a worker that still has the team key: half an answer, then death.
    let provider = dies_once_after_half_an_answer(MockChatProvider::echo());
    let mut config = base_config();
    config.max_attempts = 5;
    let worker = build_worker(provider.clone(), config).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.requeued, 1);
    let (message_id, _, _, _) = agent_messages(&su, &tenant, tenant.agent_id)
        .await
        .into_iter()
        .next()
        .expect("the half answer is in the channel");
    let frozen = stream_props(&su, message_id).await;
    assert_eq!(frozen["provisional"], json!(true), "{frozen}");
    assert_eq!(stream_closed_candidates(&su, message_id).await, 0);

    // The key is gone when the retry is claimed: a worker with none refuses the turn.
    let keyless_provider = Arc::new(MockChatProvider::echo());
    let keyless = build_worker(
        keyless_provider.clone(),
        tune(WorkerConfig::for_target(database_url())),
    )
    .await;
    let_the_backoff_end(&su, job_id).await;
    let stats = keyless.drain_once().await.expect("drain");
    assert_eq!(stats.skipped, 1, "a refused turn settles without an answer");
    assert!(
        keyless_provider.calls().is_empty(),
        "a refused turn calls no model"
    );

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "the refusal notice deduped into the frozen message"
    );
    assert_eq!(messages[0].2, "생각해 보면 그건");
    let ended = stream_props(&su, message_id).await;
    assert_eq!(ended["streaming"], json!(false));
    assert_eq!(ended["outcome"], json!("failed"), "{ended}");
    assert!(
        ended.get("provisional").is_none(),
        "the refusal ended the turn: {ended}"
    );
    assert_eq!(
        stream_closed_candidates(&su, message_id).await,
        1,
        "a turn that is refused after it streamed announces the half answer it leaves, once"
    );
    assert_eq!(run_status(&su, run_id).await, "failed");
}

/// HAP-E3 production exclusion is enforced by the actual worker consumer and
/// the actual A2A producer, not merely by matching copies of their predicates.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn hosted_identities_never_enter_worker_claim_or_a2a_delivery() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;
    let (source_run_id, _, source_job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "source run").await;
    sqlx::query("UPDATE outbox SET status='done',processed_at=now() WHERE id=$1")
        .bind(source_job_id)
        .execute(&su)
        .await
        .expect("retire source fixture job");

    for status in ["pairing_pending", "detected", "expired", "active"] {
        let initial_status = if status == "active" {
            "detected"
        } else {
            status
        };
        let hosted_id = seed_second_agent(&su, &tenant).await;
        let connection_id = Uuid::new_v4();
        // Every fixture secret below is derived from a per-run uuid, because
        // `token_hash_uniq` is a *global* unique key (schema_v0.sql:350 — no
        // workspace column in it). A literal `digest('hosted-active')` therefore
        // passed only against a virgin database and raised 23505 on the second
        // run against the same one, while the rest of this suite is re-runnable
        // by construction (#1467). `pairing_challenge_hash` carries no unique
        // index today, but it is the same class of value, so it is derived the
        // same way rather than left as the next re-run trap.
        sqlx::query(
            "UPDATE agent SET model='hosted-agent', \
               base_url='https://hosted-agent.invalid/disabled', \
               config=jsonb_build_object('execution_mode','hosted_dial_in') \
             WHERE workspace_id=$1 AND member_id=$2",
        )
        .bind(tenant.workspace_id)
        .bind(hosted_id)
        .execute(&su)
        .await
        .expect("seal hosted sentinel");
        sqlx::query(
            "INSERT INTO hosted_agent_connection( \
               id,workspace_id,agent_member_id,status,pairing_challenge_hash,pairing_expires_at, \
               pairing_consumed_at,detected_at,detected_by,confirmed_by,confirmed_at, \
               approved_scopes,created_by \
             ) VALUES ($1,$2,$3,$4,digest($5,'sha256'), \
               CASE WHEN $4='expired' THEN now()-interval '1 second' ELSE now()+interval '1 hour' END, \
               CASE WHEN $4 IN ('detected','active') THEN now() END, \
               CASE WHEN $4 IN ('detected','active') THEN now() END, \
               CASE WHEN $4 IN ('detected','active') THEN $3 END, \
               CASE WHEN $4='active' THEN $6 END, CASE WHEN $4='active' THEN now() END, \
               CASE WHEN $4='active' THEN ARRAY['agent:port:connect']::text[] ELSE '{}'::text[] END,$6)",
        )
        .bind(connection_id)
        .bind(tenant.workspace_id)
        .bind(hosted_id)
        .bind(initial_status)
        .bind(format!("hosted-{status}-{connection_id}"))
        .bind(tenant.human_id)
        .execute(&su)
        .await
        .expect("seed hosted lifecycle row");
        if status == "active" {
            let token_id = Uuid::new_v4();
            sqlx::query(
                "WITH inserted AS (INSERT INTO token(id,workspace_id,actor_member_id,kind,token_hash,scopes,label, \
                  credential_class,hosted_connection_id,audience,created_by) \
                 VALUES ($1,$2,$3,'agent_bearer',digest($6,'sha256'), \
                  ARRAY['agent:port:connect'],'hosted test','hosted_active',$4, \
                  '/v1/mcp/agent-port',$5) RETURNING id), \
                 updated AS (UPDATE hosted_agent_connection SET status='active', \
                  active_token_id=(SELECT id FROM inserted),confirmed_by=$5,confirmed_at=now(), \
                  approved_scopes=ARRAY['agent:port:connect'],proved_at=now(),proved_by=$3 \
                  WHERE workspace_id=$2 AND id=$4 RETURNING id), \
                 profiled AS (INSERT INTO agent_profile(workspace_id,agent_member_id,paused,updated_by) \
                  SELECT $2,$3,false,$5 FROM updated RETURNING agent_member_id) \
                 SELECT count(*) FROM profiled",
            )
            .bind(token_id)
            .bind(tenant.workspace_id)
            .bind(hosted_id)
            .bind(connection_id)
            .bind(tenant.human_id)
            .bind(format!("hosted-active-{token_id}"))
            .execute(&su)
            .await
            .expect("activate hosted fixture");
        }

        let hosted_job_id: i64 = sqlx::query_scalar(
            "INSERT INTO outbox(workspace_id,kind,status,method,payload,partition_key) \
             VALUES ($1,'agent_job','pending','publish',jsonb_build_object('agent_member_id',$2),$2) \
             RETURNING id",
        )
        .bind(tenant.workspace_id)
        .bind(hosted_id)
        .fetch_one(&su)
        .await
        .expect("seed hosted worker job");
        let claimed = momo_outbox::claim_agent_job_batch(
            &momo_worker_pool().await,
            100,
            DEFAULT_WORKER_LEASE_SECONDS,
        )
        .await
        .expect("invoke actual worker claim");
        assert!(
            claimed.iter().all(|job| job.id != hosted_job_id),
            "{status}: actual worker claim admitted hosted job"
        );
        let claim_state: (String, i32, bool) = sqlx::query_as(
            "SELECT status::text,attempts,lease_owner IS NULL FROM outbox WHERE id=$1",
        )
        .bind(hosted_job_id)
        .fetch_one(&su)
        .await
        .expect("read hosted claim state");
        assert_eq!(claim_state, ("pending".into(), 0, true));

        let body = format!("@{} do not delegate", hosted_id);
        let workspace_id = tenant.workspace_id;
        let channel_id = tenant.channel_id;
        let author_id = tenant.agent_id;
        let (run_before, jobs_before, messages_before): (i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND agent_member_id=$2), \
                    (SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='agent_job'), \
                    (SELECT count(*) FROM message WHERE workspace_id=$1)",
        )
        .bind(workspace_id)
        .bind(hosted_id)
        .fetch_one(&su)
        .await
        .expect("read A2A baseline");
        let routing = with_tenant_tx(&su, workspace_id, move |conn| {
            Box::pin(async move {
                let reply = send_message_in_tx(
                    conn,
                    workspace_id,
                    NewMessage::text(channel_id, author_id, body.clone()),
                )
                .await?;
                route_a2a_mentions_in_tx(
                    conn,
                    A2aSend {
                        workspace_id,
                        channel_id,
                        message_id: reply.message.id,
                        message_seq: reply.message.seq,
                        root_id: reply.message.root_id,
                        author_agent_member_id: author_id,
                        source_run_id,
                        body: &body,
                        hlc_ts: reply.message.hlc_ts,
                        gateway_enabled: false,
                        context_max_messages: 20,
                        limits: A2aLimits::default(),
                    },
                )
                .await
            })
        })
        .await
        .expect("invoke actual A2A producer");
        assert!(
            routing.delegated.is_empty(),
            "{status}: A2A delegated hosted identity"
        );
        let after: (i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND agent_member_id=$2), \
                    (SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='agent_job'), \
                    (SELECT count(*) FROM message WHERE workspace_id=$1)",
        )
        .bind(workspace_id)
        .bind(hosted_id)
        .fetch_one(&su)
        .await
        .expect("read A2A result");
        assert_eq!(after.0, run_before, "{status}: A2A inserted hosted run");
        assert_eq!(
            after.1, jobs_before,
            "{status}: A2A inserted hosted job/outbox"
        );
        assert_eq!(
            after.2,
            messages_before + 1,
            "{status}: only source reply may persist"
        );
        sqlx::query("UPDATE outbox SET status='done',processed_at=now() WHERE id=$1")
            .bind(hosted_job_id)
            .execute(&su)
            .await
            .expect("retire hosted fixture job");
    }
}

// ---------------------------------------------------------------------------
// UXC-A (#1454) — the completion report producer, end to end
// ---------------------------------------------------------------------------

/// The model's turn: prose for the reader, then the report fence.
const REPORTED_TURN: &str = "환경 셋업을 마쳤습니다.\n\n```oort:report\n\
{\"title\":\"oort 환경 셋업 완료\",\
 \"summary\":\"Rust 서버·TS 코어·웹/폰이 한 트리에 있고, 게이트를 전부 초록으로 맞췄습니다.\",\
 \"elapsed_ms\":999,\
 \"actions\":[{\"text\":\"Rust 툴체인을 1.83에서 1.97로 올림\",\"note\":\"edition2024 때문\"},\
              {\"text\":\"compose 기동 후 헬스체크 확인\"}],\
 \"gates\":[{\"surface\":\"웹\",\"checks\":[{\"label\":\"테스트\",\"outcome\":\"pass\",\"detail\":\"896 통과\"}]},\
            {\"surface\":\"엔진\",\"checks\":[{\"label\":\"빌드\",\"outcome\":\"pass\"},\
                                             {\"label\":\"소크\",\"outcome\":\"skip\"}]}]}\n```";

/// Every assertion this pair makes about the card's own keys, in one place —
/// so the streaming and non-streaming halves are held to the *same* envelope
/// rather than to two lists that can drift apart.
fn assert_card_envelope(props: &Value, run_id: Uuid, trigger_message_id: Uuid) {
    // The turn still says everything it always said. The card is an addition to
    // this envelope, not a replacement for it — a props object that lost
    // `source` would take the attribution of every reply with it.
    assert_eq!(props["run_id"], json!(run_id));
    assert_eq!(props["source"], json!("agent_worker.final_text.v0"));
    assert_eq!(props["trigger_message_id"], json!(trigger_message_id));

    assert_eq!(
        props["kind"],
        json!("completion_report"),
        "the one key that decides whether a card is drawn at all"
    );
    assert_eq!(props["title"], json!("oort 환경 셋업 완료"));
    assert_eq!(
        props["summary"],
        json!("Rust 서버·TS 코어·웹/폰이 한 트리에 있고, 게이트를 전부 초록으로 맞췄습니다.")
    );
    assert_eq!(
        props["actions"],
        json!([
            {"text": "Rust 툴체인을 1.83에서 1.97로 올림", "note": "edition2024 때문"},
            {"text": "compose 기동 후 헬스체크 확인"}
        ])
    );
    // `skip` reaches the card as `skip`. A producer that folded it into `fail`
    // would paint an un-run gate red, which is exactly the false narrative
    // ADR-0132 exists to stop.
    assert_eq!(
        props["gates"],
        json!([
            {"surface": "웹", "checks": [{"label": "테스트", "outcome": "pass", "detail": "896 통과"}]},
            {"surface": "엔진", "checks": [
                {"label": "빌드", "outcome": "pass"},
                {"label": "소크", "outcome": "skip"}
            ]}
        ])
    );

    // The model claimed 999ms. What ships is the server's measurement against
    // `agent_run.started_at`, which is a real duration and therefore not 999.
    let elapsed = props["elapsed_ms"]
        .as_i64()
        .expect("a run that started has a measured elapsed");
    assert!(
        elapsed >= 0 && elapsed != 999,
        "elapsed_ms must be the server's clock, not the model's claim (got {elapsed})"
    );
}

/// **UXC-A 1 — a report is an ordinary turn message that happens to carry a card.**
///
/// No new `message_type`, no new ledger, no migration: the same single write path
/// (`REST send → message + outbox → relay`) every other agent answer takes, with
/// six more keys on the props it was already writing. This is the whole design,
/// and it is what makes the card survive a reload, a new device, and a teammate
/// scrolling back a week later.
///
/// Goes red if the producer stops cutting the fence out of the body (raw JSON in
/// the channel), stops emitting the card, invents an `elapsed_ms` from the
/// model's own claim, or routes the reply around the message spine so the
/// broadcast no longer carries the props the relay must publish.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn uxc_a_1_a_completion_report_rides_the_ordinary_turn_message() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger_message_id, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 환경 만들어줘").await;

    let provider = Arc::new(MockChatProvider::scripted([(
        "환경 만들어줘",
        REPORTED_TURN,
    )]));
    let worker = build_worker(provider.clone(), base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the turn produced an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "a report is one turn message — not a second card row beside the answer"
    );
    let (message_id, seq, body, props) = messages.into_iter().next().unwrap();
    assert!(
        seq > 0,
        "it took a real channel_seq like every other message"
    );

    // 1. The fence is gone from the body. The reader gets prose; the card gets
    //    the structure. Leaving the block in would put raw JSON in the channel.
    assert_eq!(body, "환경 셋업을 마쳤습니다.");
    assert!(
        !body.contains("oort:report") && !body.contains("\"gates\""),
        "the envelope must never be shown as text: {body}"
    );

    // 2. The card, key for key.
    assert_card_envelope(&props, run_id, trigger_message_id);

    // 3. schema_v0 is untouched: this is a plain `text` message, exactly as the
    //    core's fixture says it must be. A new `message_type` would need a
    //    migration, and this goal's contract is that there is none.
    let message_type: String = sqlx::query_scalar("SELECT type::text FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_one(&su)
        .await
        .expect("read message type");
    assert_eq!(message_type, "text");

    // 4. **REST ↔ outbox agree.** The relay publishes what is in the outbox row,
    //    so a card that exists only in the `message` table is a card nobody sees
    //    until they reload.
    let broadcast: Value = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2::text \
          ORDER BY id DESC LIMIT 1",
    )
    .bind(tenant.workspace_id)
    .bind(message_id.to_string())
    .fetch_one(&su)
    .await
    .expect("read the broadcast the relay will publish");
    let published = &broadcast["data"]["payload"];
    assert_eq!(published["body"], json!("환경 셋업을 마쳤습니다."));
    assert_card_envelope(&published["props"], run_id, trigger_message_id);
}

/// **UXC-A 2 — the same card on a turn the reader watched arrive.**
///
/// This is the half that could quietly not work. On a streamed turn the commit's
/// `send` is a dedupe (stream rule 4): the opening slice wrote this turn's props
/// long before the model had written a word of the report, and a deduped send
/// updates nothing. So the card lands by props patch, written *before* the
/// closing slice so that slice's `message.edited` frame carries it.
///
/// Goes red if the patch is dropped (card missing on every streamed answer — i.e.
/// on every real one), if it is moved after the closing slice (the row moves with
/// no frame to say so, and the timeline keeps rendering the props it was handed),
/// or if the streaming cut stops matching the committed body (the reader watches
/// raw JSON type itself out and then vanish).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn uxc_a_2_a_streamed_report_lands_on_the_message_the_reader_watched() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger_message_id, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 환경 만들어줘").await;

    let provider = Arc::new(
        MockChatProvider::scripted([("환경 만들어줘", REPORTED_TURN)])
            .streaming(6, Duration::from_millis(900)),
    );
    let worker = build_worker(provider.clone(), base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "the streamed turn produced an answer");

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(
        messages.len(),
        1,
        "one turn is one message however many writes it took"
    );
    let (message_id, _seq, body, props) = messages.into_iter().next().unwrap();
    assert_eq!(body, "환경 셋업을 마쳤습니다.");
    assert_card_envelope(&props, run_id, trigger_message_id);

    // The stream is closed under a terminal run (ADR-0155) — the card did not
    // cost the turn its close.
    assert_eq!(
        props[momo_messaging::STREAM_PROPS_KEY]["streaming"],
        json!(false),
        "the closing slice still runs in the commit transaction"
    );
    assert_eq!(run_status(&su, run_id).await, "succeeded");

    // Every durable slice this turn wrote — the whole of what a reader could
    // have had on screen — and not one of them showed the envelope.
    let published: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2::text \
          ORDER BY id",
    )
    .bind(tenant.workspace_id)
    .bind(message_id.to_string())
    .fetch_all(&su)
    .await
    .expect("read the frames the relay will publish");
    assert!(
        published.len() > 1,
        "the premise of this test: the answer arrived in slices, not in one write"
    );
    for frame in &published {
        let shown = frame["data"]["payload"]["body"]
            .as_str()
            .unwrap_or_default();
        assert!(
            !shown.contains("oort:report") && !shown.contains("\"gates\""),
            "a frame typed the report envelope out to the reader: {shown}"
        );
    }

    // The LAST frame — the closing slice — is the one every client applies in
    // place, and it is where the card has to be.
    let last = published.last().expect("at least one frame");
    assert_card_envelope(
        &last["data"]["payload"]["props"],
        run_id,
        trigger_message_id,
    );
}

/// **UXC-A 3 (H-2) — a report with no prose never shows its own envelope.**
///
/// The pathological but reachable shape: the model writes *only* the fence, and
/// fills in neither `summary` nor `title` — just the gate table. Cutting the
/// fence leaves nothing, and the code this test was written against fell back to
/// committing `completion.text`, which is the raw ```oort:report JSON. The
/// channel got the envelope as prose **and** no card: both halves wrong at once.
///
/// The card is the whole message here, so it commits with no body at all
/// (`message.body` is nullable; the core reads a null body as absent). Goes red
/// if the fallback ever reaches for the raw turn text again, or if the card is
/// dropped when there is no sentence to hang it under.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn uxc_a_3_a_report_without_prose_never_commits_its_own_envelope() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let (run_id, trigger_message_id, _job_id) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 게이트만 돌려줘").await;

    // No prose, no summary, no title — a gates-only envelope and nothing else.
    let gates_only = "```oort:report\n\
{\"gates\":[{\"surface\":\"엔진\",\"checks\":[{\"label\":\"빌드\",\"outcome\":\"pass\"},\
                                             {\"label\":\"테스트\",\"outcome\":\"fail\",\"detail\":\"1 실패\"}]}]}\n```";
    let provider = Arc::new(MockChatProvider::scripted([(
        "게이트만 돌려줘",
        gates_only,
    )]));
    let worker = build_worker(provider.clone(), base_config()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1);

    let messages = agent_messages(&su, &tenant, tenant.agent_id).await;
    assert_eq!(messages.len(), 1, "one turn, one message");
    let (message_id, _seq, body, props) = messages.into_iter().next().unwrap();

    // 1. The envelope is nowhere in the text. This is the whole point.
    assert!(
        !body.contains("oort:report") && !body.contains("\"gates\"") && !body.contains("outcome"),
        "the report envelope was committed as the channel body: {body}"
    );
    // …and with no sentence of the model's to stand above the card, there is no
    // body at all rather than one the server made up.
    let stored_body: Option<String> = sqlx::query_scalar("SELECT body FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_one(&su)
        .await
        .expect("read body");
    assert_eq!(
        stored_body, None,
        "a gates-only report is a card with no prose — the server writes no sentence of its own"
    );

    // 2. The card is still there. Dropping it would trade one failure for another.
    assert_eq!(props["kind"], json!("completion_report"));
    assert_eq!(props["run_id"], json!(run_id));
    assert_eq!(props["trigger_message_id"], json!(trigger_message_id));
    assert_eq!(
        props["gates"][0]["checks"][1]["outcome"],
        json!("fail"),
        "the failing gate survives verbatim — the card exists to carry exactly this"
    );

    // 3. The relay publishes the same thing, envelope-free.
    let broadcast: Value = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2::text \
          ORDER BY id DESC LIMIT 1",
    )
    .bind(tenant.workspace_id)
    .bind(message_id.to_string())
    .fetch_one(&su)
    .await
    .expect("read broadcast");
    let published = &broadcast["data"]["payload"];
    assert!(
        !published["body"]
            .as_str()
            .unwrap_or_default()
            .contains("oort:report"),
        "the relay would have published the envelope as prose"
    );
    assert_eq!(published["props"]["kind"], json!("completion_report"));

    // 4. The elapsed the card prints is measured on the DATABASE's clock (L-1),
    //    not this host's, so it cannot carry worker↔Postgres skew.
    let elapsed = props["elapsed_ms"].as_i64().expect("a measured elapsed");
    let db_elapsed: i64 = sqlx::query_scalar(
        "SELECT (EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::bigint \
           FROM agent_run WHERE id = $1",
    )
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("read the run's own elapsed");
    assert!(
        elapsed >= 0 && (db_elapsed - elapsed).abs() < 60_000,
        "elapsed_ms ({elapsed}) must track the database's own clock ({db_elapsed})"
    );
}

// ---------------------------------------------------------------------------
// #7366 — storage & broadcast caps on tool_call arguments and tool_result output
// ---------------------------------------------------------------------------

/// Seed a workspace-scoped `work_host` and a running `work_session` owned by
/// `tenant.human_id` in `tenant.channel_id` so `work.session.end` runs end-to-end
/// through the real T3 lifecycle.
async fn seed_running_work_session(su: &PgPool, tenant: &Tenant, label: &str) -> Uuid {
    let host_id = Uuid::new_v4();
    let mut key_bytes = [0u8; 32];
    key_bytes[..16].copy_from_slice(host_id.as_bytes());
    key_bytes[16..].copy_from_slice(host_id.as_bytes());
    let mut public_key = String::with_capacity(44);
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for chunk in key_bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        for shift in [18, 12, 6, 0] {
            public_key.push(ALPHABET[((n >> shift) & 0x3f) as usize] as char);
        }
    }
    public_key.truncate(43);
    public_key.push('=');

    sqlx::query(
        "INSERT INTO work_host \
           (id, workspace_id, scope, owner_member_id, type, display_name, public_key, \
            capabilities, last_seen_at) \
         VALUES ($1, $2, 'workspace', $3, 'workd', 't7366-host', $4, '{}'::jsonb, now())",
    )
    .bind(host_id)
    .bind(tenant.workspace_id)
    .bind(tenant.human_id)
    .bind(public_key)
    .execute(su)
    .await
    .expect("seed work host");

    let workspace_id = tenant.workspace_id;
    let channel_id = tenant.channel_id;
    let owner_id = tenant.human_id;
    let label = label.to_string();
    with_tenant_tx(su, workspace_id, move |conn| {
        Box::pin(async move {
            let session_id = momo_t3::allocate_uuid_v7(conn)
                .await
                .map_err(|e| momo_db::DbError::Sqlx(sqlx::Error::Protocol(e.to_string())))?;
            let card_props = momo_t3::card_props(
                session_id, "codex", &label, "running", None, None, None, None,
            );
            let card = send_message_in_tx(
                conn,
                workspace_id,
                NewMessage {
                    channel_id,
                    author_member_id: owner_id,
                    message_type: momo_messaging::MessageType::System,
                    body: None,
                    props: card_props,
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: Some(session_id),
                    run_id: None,
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            momo_t3::create_work_session_with_id_in_tx(
                conn,
                workspace_id,
                session_id,
                momo_t3::NewWorkSession {
                    channel_id,
                    member_id: owner_id,
                    host_id,
                    root_message_id: card.message.id,
                    tool: "codex".to_string(),
                    label,
                },
            )
            .await
            .map_err(|e| momo_db::DbError::Sqlx(sqlx::Error::Protocol(e.to_string())))?;
            Ok(session_id)
        })
    })
    .await
    .expect("seed work session")
}

/// Read the latest `outbox` broadcast payload (`data.payload`) for a stored message id.
async fn broadcast_message_payload(su: &PgPool, workspace_id: Uuid, message_id: Uuid) -> Value {
    let payload: Value = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2::text \
          ORDER BY id DESC LIMIT 1",
    )
    .bind(workspace_id)
    .bind(message_id.to_string())
    .fetch_one(su)
    .await
    .expect("read broadcast outbox payload for message");
    payload["data"]["payload"].clone()
}

/// #7366 — storage & broadcast caps on `tool_call` arguments and `tool_result`
/// output/body, while leaving small values byte-identical, preserving props
/// shape with no new keys, leaving approval cards/records untouched, and
/// leaving direct tool-result `text` answers byte-identical.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7366_tool_call_and_result_messages_and_outbox_respect_storage_caps() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    // --- 1. Refused (not-enabled) tool call > 4,000 chars: call message + outbox capped ---
    let (refused_run_id, _, _) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 기억 제안해 줘").await;
    let over_args = json!({
        "kind": "decision",
        "text": "가".repeat(5_200),
        "evidence": [1],
    });
    let refused_provider = MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
        id: "call-not-enabled-big".to_string(),
        name: "memory_suggest".to_string(),
        arguments: over_args.to_string(),
    }]]);
    let worker = build_worker(Arc::new(refused_provider), base_config()).await;
    worker.drain_once().await.expect("drain refused turn");

    let (call_msg_id, call_props): (Uuid, Value) =
        sqlx::query_as("SELECT id, props FROM message WHERE run_id = $1 AND type = 'tool_call'")
            .bind(refused_run_id)
            .fetch_one(&su)
            .await
            .expect("tool_call row for refused turn");
    let mut call_keys: Vec<&str> = call_props
        .as_object()
        .expect("props object")
        .keys()
        .map(String::as_str)
        .collect();
    call_keys.sort_unstable();
    assert_eq!(
        call_keys,
        ["arguments", "call_id", "name"],
        "tool_call props must keep exact key set with no added keys"
    );
    let stored_args_obj = call_props["arguments"]
        .as_object()
        .expect("arguments remains an object");
    assert_eq!(stored_args_obj["kind"], json!("decision"));
    assert_eq!(stored_args_obj["evidence"], json!([1]));
    let stored_text = stored_args_obj["text"]
        .as_str()
        .expect("text remains string");
    assert!(
        stored_text.contains("original length: 5200 chars"),
        "expected truncation marker in refused call args: {stored_text}"
    );
    let stored_args_len = serde_json::to_string(&call_props["arguments"])
        .unwrap()
        .chars()
        .count();
    assert!(
        stored_args_len
            <= momo_agent::DEFAULT_TOOL_CALL_ARGS_MAX_CHARS
                + momo_agent::TOOL_TRUNCATION_MARKER_MAX_CHARS,
        "stored_args_len={stored_args_len}"
    );
    let call_outbox = broadcast_message_payload(&su, tenant.workspace_id, call_msg_id).await;
    assert_eq!(
        call_outbox["props"], call_props,
        "outbox broadcast for tool_call must match stored capped props"
    );

    // --- 2. Tool call at exactly 4,000 serialized chars: byte-for-byte identical ---
    let (exact_call_run_id, _, _) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 정확히 사천자").await;
    let fill_len =
        momo_agent::DEFAULT_TOOL_CALL_ARGS_MAX_CHARS - r#"{"note":""#.len() - r#""}"#.len();
    let exact_args = json!({"note": "x".repeat(fill_len)});
    let exact_args_serialized = serde_json::to_string(&exact_args).unwrap();
    assert_eq!(exact_args_serialized.chars().count(), 4_000);
    let exact_provider = MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
        id: "call-exact-4000".to_string(),
        name: "memory_suggest".to_string(),
        arguments: exact_args_serialized.clone(),
    }]]);
    let worker = build_worker(Arc::new(exact_provider), base_config()).await;
    worker.drain_once().await.expect("drain exact 4000 turn");

    let (exact_call_id, exact_call_props): (Uuid, Value) =
        sqlx::query_as("SELECT id, props FROM message WHERE run_id = $1 AND type = 'tool_call'")
            .bind(exact_call_run_id)
            .fetch_one(&su)
            .await
            .expect("exact tool_call row");
    assert_eq!(
        serde_json::to_string(&exact_call_props["arguments"]).unwrap(),
        exact_args_serialized,
        "4,000-char arguments must be stored byte-identically"
    );
    let exact_outbox = broadcast_message_payload(&su, tenant.workspace_id, exact_call_id).await;
    assert_eq!(exact_outbox["props"], exact_call_props);

    // --- 3. Immediate RunNow tool_result: 8,000 chars untouched vs 8,001 chars capped in both
    //        props.output and body + outbox, while direct `text` answer stays byte-identical ---
    // "Tool `` is declared but this server cannot execute it." has 54 chars.
    let template_overhead = "Tool `` is declared but this server cannot execute it."
        .chars()
        .count();
    let exact_8000_tool =
        "가".repeat(momo_agent::DEFAULT_TOOL_RESULT_MAX_CHARS - template_overhead);
    let expected_8000_output =
        format!("Tool `{exact_8000_tool}` is declared but this server cannot execute it.");
    assert_eq!(expected_8000_output.chars().count(), 8_000);

    let (run_8000, _, job_8000) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 팔천자 결과").await;
    sqlx::query(
        "UPDATE outbox SET payload = payload || jsonb_build_object('tool_grants', $2::jsonb) \
          WHERE id = $1",
    )
    .bind(job_8000)
    .bind(json!([{
        "tool_name": exact_8000_tool,
        "approval_policy": "never",
        "grant": "read",
        "risk_level": "read",
    }]))
    .execute(&su)
    .await
    .expect("attach exempt grant for 8000-char test");
    let worker = build_worker(
        Arc::new(
            MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
                id: "call-res-8000".to_string(),
                name: exact_8000_tool.clone(),
                arguments: json!({}).to_string(),
            }]]),
        ),
        base_config(),
    )
    .await;
    worker.drain_once().await.expect("drain 8000-char result");

    let (res_8000_id, res_8000_body, res_8000_props): (Uuid, String, Value) = sqlx::query_as(
        "SELECT id, body, props FROM message WHERE run_id = $1 AND type = 'tool_result'",
    )
    .bind(run_8000)
    .fetch_one(&su)
    .await
    .expect("8000-char tool_result row");
    assert_eq!(res_8000_body, expected_8000_output);
    assert_eq!(
        res_8000_props["output"].as_str(),
        Some(expected_8000_output.as_str())
    );
    let res_8000_outbox = broadcast_message_payload(&su, tenant.workspace_id, res_8000_id).await;
    assert_eq!(
        res_8000_outbox["body"].as_str(),
        Some(expected_8000_output.as_str())
    );
    assert_eq!(res_8000_outbox["props"], res_8000_props);

    let over_8001_tool = format!(
        "{}끝",
        "가".repeat(momo_agent::DEFAULT_TOOL_RESULT_MAX_CHARS - template_overhead)
    );
    let expected_8001_output =
        format!("Tool `{over_8001_tool}` is declared but this server cannot execute it.");
    assert_eq!(expected_8001_output.chars().count(), 8_001);
    let expected_8001_capped = momo_agent::truncate_tool_result_output(
        &expected_8001_output,
        momo_agent::DEFAULT_TOOL_RESULT_MAX_CHARS,
    );

    let (run_8001, _, job_8001) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 팔천일자 결과").await;
    sqlx::query(
        "UPDATE outbox SET payload = payload || jsonb_build_object('tool_grants', $2::jsonb) \
          WHERE id = $1",
    )
    .bind(job_8001)
    .bind(json!([{
        "tool_name": over_8001_tool,
        "approval_policy": "never",
        "grant": "read",
        "risk_level": "read",
    }]))
    .execute(&su)
    .await
    .expect("attach exempt grant for 8001-char test");
    let worker = build_worker(
        Arc::new(
            MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
                id: "call-res-8001".to_string(),
                name: over_8001_tool.clone(),
                arguments: json!({}).to_string(),
            }]]),
        ),
        base_config(),
    )
    .await;
    worker.drain_once().await.expect("drain 8001-char result");

    let (res_8001_id, res_8001_body, res_8001_props): (Uuid, String, Value) = sqlx::query_as(
        "SELECT id, body, props FROM message WHERE run_id = $1 AND type = 'tool_result'",
    )
    .bind(run_8001)
    .fetch_one(&su)
    .await
    .expect("8001-char tool_result row");
    let mut res_keys: Vec<&str> = res_8001_props
        .as_object()
        .expect("tool_result props object")
        .keys()
        .map(String::as_str)
        .collect();
    res_keys.sort_unstable();
    assert_eq!(
        res_keys,
        ["call_id", "is_error", "output"],
        "tool_result props must keep exact key set with no added keys"
    );
    assert_eq!(res_8001_body, expected_8001_capped);
    assert_eq!(
        res_8001_props["output"].as_str(),
        Some(expected_8001_capped.as_str())
    );
    assert!(
        res_8001_body.ends_with("\n… [truncated, original length: 8001 chars]"),
        "expected trailing truncation line with original length"
    );
    let res_8001_outbox = broadcast_message_payload(&su, tenant.workspace_id, res_8001_id).await;
    assert_eq!(
        res_8001_outbox["body"].as_str(),
        Some(expected_8001_capped.as_str())
    );
    assert_eq!(res_8001_outbox["props"], res_8001_props);

    // Direct answer (`type='text'` written by `finish_tool_turn`) is NOT capped — byte-identical.
    let direct_answer_body: String = sqlx::query_scalar(
        "SELECT body FROM message WHERE run_id = $1 AND type = 'text' \
          AND author_member_id = $2",
    )
    .bind(run_8001)
    .bind(tenant.agent_id)
    .fetch_one(&su)
    .await
    .expect("direct tool-result text answer");
    assert_eq!(
        direct_answer_body, expected_8001_output,
        "direct tool-result answer message must remain byte-identical to original output"
    );
}

/// Provider wrapper that fails its first non-tool call with a retryable 503
/// and succeeds on subsequent calls while recording every `ChatRequest` it saw.
struct FailOnceOnResumeProvider {
    inner: MockChatProvider,
    resume_attempts: AtomicUsize,
}

#[async_trait]
impl ChatProvider for FailOnceOnResumeProvider {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let is_resume_call = request
            .messages
            .last()
            .is_some_and(|m| m.content.starts_with("Tool result ("));
        let res = self.inner.complete(endpoint, request).await;
        if is_resume_call && self.resume_attempts.fetch_add(1, Ordering::SeqCst) == 0 {
            return Err(ProviderError::HttpStatus(
                503,
                "synthetic retryable outage after approved tool ran".into(),
            ));
        }
        res
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        let is_resume_call = request
            .messages
            .last()
            .is_some_and(|m| m.content.starts_with("Tool result ("));
        let res = self.inner.complete_streaming(endpoint, request, sink).await;
        if is_resume_call && self.resume_attempts.fetch_add(1, Ordering::SeqCst) == 0 {
            return Err(ProviderError::HttpStatus(
                503,
                "synthetic retryable outage after approved tool ran".into(),
            ));
        }
        res
    }
}

/// #7366 — approved execution runs with the full 5,000-char arguments from the
/// approval record (NOT the truncated `tool_call` message), even on job retry;
/// approval card/record stay untouched; and the model continuation receives the
/// full uncapped tool result even when the `tool_result` channel message is capped.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7366_approved_tool_runs_with_full_5000_char_arguments_even_on_retry_and_passes_full_result_to_model(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;
    let session_id = seed_running_work_session(&su, &tenant, "t7366-session").await;

    // 5,000 leading spaces + UUID at the tail: if execution ever read the truncated
    // `tool_call` message (capped at 4,000 chars), the UUID at the end would be gone
    // and `work.session.end` would fail validation instead of ending the session.
    let padded_session_id = format!("{}{}", " ".repeat(5_000), session_id);
    let raw_args = json!({ "session_id": padded_session_id }).to_string();
    assert!(raw_args.chars().count() > 5_000);

    let (run_id, _, _) =
        enqueue_mention_turn(&su, &tenant, tenant.agent_id, "@hermes 세션을 끝내 줘").await;

    let provider = Arc::new(FailOnceOnResumeProvider {
        inner: MockChatProvider::echo().with_tool_calls([
            vec![ProviderToolCall {
                id: "call-approve-5000".to_string(),
                name: "work.session.end".to_string(),
                arguments: raw_args.clone(),
            }],
            vec![],
            vec![],
        ]),
        resume_attempts: AtomicUsize::new(0),
    });

    // Cap `tool_result` storage at 20 chars via config to prove:
    // (a) custom cap is honoured on the stored & broadcast `tool_result` row, while
    // (b) the model continuation still receives the full uncapped tool output.
    let mut config = base_config().with_tool_message_caps(4_000, 20);
    config.max_attempts = 5;
    let worker = build_worker(provider.clone(), config).await;

    // Turn 1: model asks for `work.session.end` -> parks on approval.
    worker.drain_once().await.expect("drain tool call turn");
    assert_eq!(run_status(&su, run_id).await, "awaiting_approval");

    // Stored `tool_call` message + outbox are capped (UUID at the tail is truncated away).
    let (call_msg_id, call_props): (Uuid, Value) =
        sqlx::query_as("SELECT id, props FROM message WHERE run_id = $1 AND type = 'tool_call'")
            .bind(run_id)
            .fetch_one(&su)
            .await
            .expect("tool_call row");
    let stored_session_arg = call_props["arguments"]["session_id"]
        .as_str()
        .expect("session_id remains string");
    assert!(
        !stored_session_arg.contains(&session_id.to_string()),
        "stored tool_call message must have truncated the 5,000-char tail UUID"
    );
    let call_outbox = broadcast_message_payload(&su, tenant.workspace_id, call_msg_id).await;
    assert_eq!(call_outbox["props"], call_props);

    // Approval record and approval card stay untouched with the full 5,000-char arguments.
    let (approval_id, approval_payload, card_props): (Uuid, Value, Value) = sqlx::query_as(
        "SELECT a.id, a.payload, m.props \
           FROM approval a JOIN message m ON m.id = a.request_message_id \
          WHERE a.run_id = $1",
    )
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("approval + card");
    assert_eq!(
        approval_payload["tool_call"]["arguments"].as_str(),
        Some(raw_args.as_str()),
        "approval.payload must retain full raw arguments"
    );
    assert_eq!(
        approval_payload["tool_call"]["arguments_json"]["session_id"].as_str(),
        Some(padded_session_id.as_str()),
        "approval.payload must retain full parsed arguments_json"
    );
    assert_eq!(
        card_props["arguments"].as_str(),
        Some(raw_args.as_str()),
        "approval_request card must remain unchanged"
    );

    // Human approves -> enqueue official `resume_approval` job from `approval.payload`.
    let workspace_id = tenant.workspace_id;
    let human_id = tenant.human_id;
    let agent_id = tenant.agent_id;
    let resume_job_id: i64 = with_tenant_tx(&su, workspace_id, move |conn| {
        Box::pin(async move {
            let locked = momo_agent::approval::lock_approval_in_tx(conn, workspace_id, approval_id)
                .await?
                .expect("locked approval");
            let now = chrono::Utc::now();
            let event = momo_agent::approval::decision_event_payload(
                &locked,
                "approved",
                Some(human_id),
                now,
                None,
            );
            momo_agent::approval::mark_approval_decided_in_tx(
                conn, locked.id, "approved", human_id, now, None,
            )
            .await?;
            momo_agent::approval::record_decision_in_tx(
                conn,
                workspace_id,
                locked.id,
                Uuid::new_v4(),
                human_id,
                true,
                "approved",
                None,
                &momo_agent::approval::decision_receipt(
                    locked.id,
                    "approved",
                    Some(human_id),
                    now,
                    None,
                ),
            )
            .await?;
            assert!(
                momo_agent::requeue_run_from_approval_in_tx(conn, locked.run_id).await?,
                "approved run must requeue"
            );
            let job_id = emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                momo_outbox::RESUME_APPROVAL_JOB_METHOD,
                &momo_agent::approval::resume_job_payload(
                    workspace_id,
                    &locked,
                    human_id,
                    &event,
                    None,
                ),
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(job_id)
        })
    })
    .await
    .expect("approve and enqueue resume job");

    // Resume attempt 1: executes `work.session.end` with full 5,000-char arguments, ends the
    // real session, writes capped `tool_result`, then provider returns retryable 503 -> requeued.
    let stats1 = worker.drain_once().await.expect("resume attempt 1");
    assert_eq!(
        stats1.requeued, 1,
        "first resume attempt must requeue on 503"
    );

    let session_status: String =
        sqlx::query_scalar("SELECT status FROM work_session WHERE id = $1")
            .bind(session_id)
            .fetch_one(&su)
            .await
            .expect("session status");
    assert_eq!(
        session_status, "ended",
        "work.session.end must receive the full 5,000-char argument (tail UUID intact)"
    );

    // Resume attempt 2 (retry): still executes with full 5,000-char argument (idempotent
    // "already ended" rather than missing-UUID validation error) and completes the turn.
    let_the_backoff_end(&su, resume_job_id).await;
    let stats2 = worker.drain_once().await.expect("resume attempt 2");
    assert_eq!(stats2.answered, 1, "retried resume must answer");

    let expected_first_output = "Ended work session `t7366-session` (codex).";
    let expected_retry_output = "Work session `t7366-session` was already ended.";
    let expected_stored_result = momo_agent::truncate_tool_result_output(expected_first_output, 20);

    // Stored `tool_result` row (1 idempotent row) & its outbox copy are capped at 20 chars.
    let result_rows: Vec<(Uuid, String, Value)> = sqlx::query_as(
        "SELECT id, body, props FROM message WHERE run_id = $1 AND type = 'tool_result'",
    )
    .bind(run_id)
    .fetch_all(&su)
    .await
    .expect("tool_result rows");
    assert_eq!(result_rows.len(), 1);
    let (res_msg_id, res_body, res_props) = &result_rows[0];
    assert_eq!(res_body, &expected_stored_result);
    assert_eq!(
        res_props["output"].as_str(),
        Some(expected_stored_result.as_str())
    );
    let res_outbox = broadcast_message_payload(&su, tenant.workspace_id, *res_msg_id).await;
    assert_eq!(
        res_outbox["body"].as_str(),
        Some(expected_stored_result.as_str())
    );
    assert_eq!(res_outbox["props"], *res_props);

    // Model calls on both attempt 1 and retry attempt 2 received the FULL uncapped tool output.
    let observed = provider.inner.calls();
    assert_eq!(
        observed.len(),
        3,
        "turn 1 + resume attempt 1 + resume retry"
    );
    let attempt1_last = &observed[1]
        .messages
        .last()
        .expect("attempt 1 resumed tool note")
        .content;
    assert_eq!(
        attempt1_last,
        &format!("Tool result (work.session.end): {expected_first_output}"),
        "model continuation on attempt 1 must see uncapped tool output"
    );
    let attempt2_last = &observed[2]
        .messages
        .last()
        .expect("attempt 2 resumed tool note")
        .content;
    assert_eq!(
        attempt2_last,
        &format!("Tool result (work.session.end): {expected_retry_output}"),
        "retried resume must still execute with full 5,000-char args and pass uncapped result to model"
    );
}

// ---------------------------------------------------------------------------
// #7379 — private tool lane (zero channel/outbox/frame leakage, ledger-only)
// ---------------------------------------------------------------------------

const T7379_PRIVATE_TOOL_NAME: &str = "oort_private_probe";

/// Scripted test-only private tool executor for #7379.
struct ProbePrivateToolExecutor {
    outcome: std::sync::Mutex<
        std::collections::VecDeque<momo_agent_worker::private_tools::PrivateToolOutcome>,
    >,
    seen_args: std::sync::Mutex<Vec<Value>>,
}

impl ProbePrivateToolExecutor {
    fn new(
        outcomes: impl IntoIterator<Item = momo_agent_worker::private_tools::PrivateToolOutcome>,
    ) -> Self {
        Self {
            outcome: std::sync::Mutex::new(outcomes.into_iter().collect()),
            seen_args: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn seen_args(&self) -> Vec<Value> {
        self.seen_args.lock().expect("seen_args lock").clone()
    }
}

#[async_trait]
impl momo_agent_worker::private_tools::PrivateToolExecutor for ProbePrivateToolExecutor {
    async fn execute(
        &self,
        _context: &momo_agent_worker::private_tools::PrivateToolContext,
        call: &momo_agent::ToolCall,
    ) -> Result<momo_agent_worker::private_tools::PrivateToolOutcome, momo_db::DbError> {
        self.seen_args
            .lock()
            .expect("seen_args lock")
            .push(call.arguments.clone());
        let next = self
            .outcome
            .lock()
            .expect("outcome lock")
            .pop_front()
            .unwrap_or_else(|| {
                momo_agent_worker::private_tools::PrivateToolOutcome::Ok(
                    "default-private-probe-result".to_string(),
                )
            });
        Ok(next)
    }
}

fn t7379_private_registry(
    executor: Arc<ProbePrivateToolExecutor>,
) -> momo_agent_worker::private_tools::PrivateToolRegistry {
    let mut registry =
        momo_agent_worker::private_tools::PrivateToolRegistry::with_allowed_names_for_tests(&[
            T7379_PRIVATE_TOOL_NAME,
        ]);
    registry
        .register(
            momo_agent_worker::private_tools::PrivateToolSpec {
                name: T7379_PRIVATE_TOOL_NAME,
                description: "Probe private tool used by #7379 conformance tests.",
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "private": {"type": "boolean"},
                        "visibility": {"type": "string"}
                    },
                    "required": ["query"],
                    "additionalProperties": false
                }),
                approval_mode: momo_agent::PrivateToolApprovalMode::NoApproval,
            },
            executor,
        )
        .expect("register probe private tool");
    registry
}

async fn enqueue_mention_turn_with_tools(
    pool: &PgPool,
    tenant: &Tenant,
    agent_id: Uuid,
    body: &str,
    enabled_tools: &[&str],
    tool_grants: Option<Value>,
) -> (Uuid, Uuid, i64) {
    let workspace_id = tenant.workspace_id;
    let channel_id = tenant.channel_id;
    let human_id = tenant.human_id;
    let body = body.to_string();
    let enabled_json: Vec<Value> = enabled_tools.iter().map(|t| json!(t)).collect();

    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let trigger_message = send_message_in_tx(
                conn,
                workspace_id,
                NewMessage::text(channel_id, human_id, body.clone()),
            )
            .await?;

            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention {
                        message_id: trigger_message.message.id,
                        agent_member_id: agent_id,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": body,
                    }),
                },
            )
            .await?;

            let mut payload = json!({
                "run_id": created.id,
                "workspace_id": workspace_id,
                "channel_id": channel_id,
                "agent_member_id": agent_id,
                "author_member_id": human_id,
                "trigger_message_id": trigger_message.message.id,
                "trigger_message_seq": trigger_message.message.seq,
                "model": AGENT_MODEL,
                "prompt": body,
                "enabled_tools": enabled_json,
                "recent_messages": [{
                    "message_id": trigger_message.message.id,
                    "channel_id": channel_id,
                    "seq": trigger_message.message.seq,
                    "author_member_id": human_id,
                    "author_kind": "human",
                    "author_display": HUMAN_DISPLAY,
                    "type": "text",
                    "body": body,
                }],
                "max_output_tokens": 512,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            if let Some(grants) = tool_grants {
                payload["tool_grants"] = grants;
            }
            let job_id = emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;

            Ok((created.id, trigger_message.message.id, job_id))
        })
    })
    .await
    .expect("enqueue mention turn with tools")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ChannelSurfaceCounts {
    messages: i64,
    outbox_all: i64,
    broadcast_frames: i64,
    framed_run_events: i64,
    approvals: i64,
}

async fn channel_surface_counts(
    su: &PgPool,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> ChannelSurfaceCounts {
    let messages: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_one(su)
    .await
    .expect("count messages");
    let outbox_all: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
        .bind(workspace_id)
        .fetch_one(su)
        .await
        .expect("count outbox");
    let broadcast_frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'broadcast'",
    )
    .bind(workspace_id)
    .fetch_one(su)
    .await
    .expect("count broadcast frames");
    let framed_run_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run_event WHERE workspace_id = $1 AND framed = true",
    )
    .bind(workspace_id)
    .fetch_one(su)
    .await
    .expect("count framed agent_run_event");
    let approvals: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1")
            .bind(workspace_id)
            .fetch_one(su)
            .await
            .expect("count approvals");
    ChannelSurfaceCounts {
        messages,
        outbox_all,
        broadcast_frames,
        framed_run_events,
        approvals,
    }
}

/// Assert that `sentinel` appears 0 times across every persistent table in the
/// workspace: `message`, `outbox`, `agent_run_event`, `agent_run`, `approval`,
/// and `audit_log`.
async fn assert_sentinel_absent_everywhere_in_db(su: &PgPool, workspace_id: Uuid, sentinel: &str) {
    let msg_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE workspace_id = $1 \
            AND (COALESCE(body, '') LIKE '%' || $2 || '%' \
                 OR props::text LIKE '%' || $2 || '%')",
    )
    .bind(workspace_id)
    .bind(sentinel)
    .fetch_one(su)
    .await
    .expect("scan message");
    assert_eq!(msg_hits, 0, "sentinel `{sentinel}` leaked into message");

    let outbox_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 \
            AND (payload::text LIKE '%' || $2 || '%' \
                 OR COALESCE(last_error, '') LIKE '%' || $2 || '%')",
    )
    .bind(workspace_id)
    .bind(sentinel)
    .fetch_one(su)
    .await
    .expect("scan outbox");
    assert_eq!(outbox_hits, 0, "sentinel `{sentinel}` leaked into outbox");

    let event_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run_event \
          WHERE workspace_id = $1 \
            AND (COALESCE(stage, '') LIKE '%' || $2 || '%' \
                 OR COALESCE(code, '') LIKE '%' || $2 || '%' \
                 OR COALESCE(tool, '') LIKE '%' || $2 || '%' \
                 OR COALESCE(activity_id, '') LIKE '%' || $2 || '%' \
                 OR COALESCE(label, '') LIKE '%' || $2 || '%' \
                 OR COALESCE(plan::text, '') LIKE '%' || $2 || '%')",
    )
    .bind(workspace_id)
    .bind(sentinel)
    .fetch_one(su)
    .await
    .expect("scan agent_run_event");
    assert_eq!(
        event_hits, 0,
        "sentinel `{sentinel}` leaked into agent_run_event"
    );

    let run_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run \
          WHERE workspace_id = $1 \
            AND (COALESCE(input::text, '') LIKE '%' || $2 || '%' \
                 OR COALESCE(output::text, '') LIKE '%' || $2 || '%' \
                 OR COALESCE(error::text, '') LIKE '%' || $2 || '%')",
    )
    .bind(workspace_id)
    .bind(sentinel)
    .fetch_one(su)
    .await
    .expect("scan agent_run");
    assert_eq!(run_hits, 0, "sentinel `{sentinel}` leaked into agent_run");

    let approval_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM approval \
          WHERE workspace_id = $1 AND payload::text LIKE '%' || $2 || '%'",
    )
    .bind(workspace_id)
    .bind(sentinel)
    .fetch_one(su)
    .await
    .expect("scan approval");
    assert_eq!(
        approval_hits, 0,
        "sentinel `{sentinel}` leaked into approval"
    );

    let audit_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND COALESCE(detail::text, '') LIKE '%' || $2 || '%'",
    )
    .bind(workspace_id)
    .bind(sentinel)
    .fetch_one(su)
    .await
    .expect("scan audit_log");
    assert_eq!(audit_hits, 0, "sentinel `{sentinel}` leaked into audit_log");
}

#[derive(Clone, Default)]
struct LogCaptureWriter {
    buf: Arc<std::sync::Mutex<Vec<u8>>>,
}

impl LogCaptureWriter {
    fn contents(&self) -> String {
        String::from_utf8_lossy(&self.buf.lock().expect("log buf lock")).to_string()
    }
}

impl std::io::Write for LogCaptureWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.buf
            .lock()
            .expect("log buf lock")
            .extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogCaptureWriter {
    type Writer = LogCaptureWriter;

    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

async fn assert_single_private_ledger_row(
    su: &PgPool,
    workspace_id: Uuid,
    run_id: Uuid,
    expected_tool: &str,
    expected_code: &str,
) {
    let rows = sqlx::query(
        "SELECT tool, duration_ms, code, framed, stage, approval_id, \
                activity_id, activity_kind, activity_status, activity_n, label, plan \
           FROM agent_run_event \
          WHERE workspace_id = $1 AND run_id = $2 AND kind = 'tool_call' \
          ORDER BY seq",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_all(su)
    .await
    .expect("read tool_call ledger rows");
    assert_eq!(
        rows.len(),
        1,
        "expected exactly 1 agent_run_event(tool_call) row for run {run_id}"
    );
    let row = &rows[0];
    let tool: Option<String> = row.try_get("tool").expect("tool");
    let duration_ms: Option<i32> = row.try_get("duration_ms").expect("duration_ms");
    let code: Option<String> = row.try_get("code").expect("code");
    let framed: bool = row.try_get("framed").expect("framed");
    let stage: Option<String> = row.try_get("stage").expect("stage");
    let approval_id: Option<Uuid> = row.try_get("approval_id").expect("approval_id");
    let activity_id: Option<String> = row.try_get("activity_id").expect("activity_id");
    let activity_kind: Option<String> = row.try_get("activity_kind").expect("activity_kind");
    let activity_status: Option<String> = row.try_get("activity_status").expect("activity_status");
    let activity_n: Option<i32> = row.try_get("activity_n").expect("activity_n");
    let label: Option<String> = row.try_get("label").expect("label");
    let plan: Option<Value> = row.try_get("plan").expect("plan");

    assert_eq!(tool.as_deref(), Some(expected_tool));
    assert!(
        matches!(duration_ms, Some(ms) if (0..=momo_agent::TOOL_CALL_DURATION_MS_MAX).contains(&ms)),
        "duration_ms out of range: {duration_ms:?}"
    );
    assert_eq!(code.as_deref(), Some(expected_code));
    assert!(
        !framed,
        "private tool_call ledger row must not emit a realtime frame"
    );
    assert!(stage.is_none());
    assert!(approval_id.is_none());
    assert!(activity_id.is_none());
    assert!(activity_kind.is_none());
    assert!(activity_status.is_none());
    assert!(activity_n.is_none());
    assert!(label.is_none());
    assert!(plan.is_none());

    let (ok_count, error_count): (i64, i64) = sqlx::query_as(
        "SELECT ok_count, error_count FROM agent_run_tool_tally \
          WHERE workspace_id = $1 AND run_id = $2 AND tool = $3",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(expected_tool)
    .fetch_one(su)
    .await
    .expect("read agent_run_tool_tally");
    if expected_code == momo_agent::PRIVATE_TOOL_LEDGER_CODE_OK {
        assert_eq!((ok_count, error_count), (1, 0));
    } else {
        assert_eq!((ok_count, error_count), (0, 1));
    }
}

/// #7379 — private tool lane leaves zero channel messages, zero outbox rows,
/// and zero realtime frames across all four outcomes (success, tool error,
/// not enabled, step exhausted), records one `(tool, duration_ms, code)` row
/// per call, never creates approval cards, never leaks arg/result sentinels
/// into DB or logs, and closes the turn with the static fallback sentence
/// rather than raw tool output.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7379_private_tool_lane_leaves_zero_messages_outbox_frames_and_records_one_ledger_row_across_all_four_outcomes(
) {
    use momo_agent_worker::private_tools::{
        PrivateToolCallDisposition, PrivateToolContext, PrivateToolOutcome,
    };

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    // -----------------------------------------------------------------------
    // Part A: Direct private tool call dispatch — exact zero-delta counts on
    // `message`, `outbox`, `broadcast` frames, `agent_run_event.framed`, and
    // `approval` for all four outcomes.
    // -----------------------------------------------------------------------
    let direct_arg_sentinels = [
        "ARG_DIRECT_OK_7379_9F1A",
        "ARG_DIRECT_ERR_7379_8E2B",
        "ARG_DIRECT_OFF_7379_7D3C",
        "ARG_DIRECT_CAP_7379_6C4D",
    ];
    let direct_res_sentinels = ["RES_DIRECT_OK_7379_1A9F", "RES_DIRECT_ERR_7379_2B8E"];
    let direct_exec = Arc::new(ProbePrivateToolExecutor::new([
        PrivateToolOutcome::Ok(format!("memory body {}", direct_res_sentinels[0])),
        PrivateToolOutcome::Error {
            code: momo_agent::PrivateToolErrorCode::Internal,
            output: format!("internal failure {}", direct_res_sentinels[1]),
        },
    ]));
    let direct_worker = build_worker(Arc::new(MockChatProvider::echo()), base_config())
        .await
        .with_private_tools(t7379_private_registry(direct_exec.clone()));

    let direct_cases = [
        (
            "ok",
            true,
            false,
            direct_arg_sentinels[0],
            momo_agent::PRIVATE_TOOL_LEDGER_CODE_OK,
        ),
        (
            "tool_error",
            true,
            false,
            direct_arg_sentinels[1],
            momo_agent::PrivateToolErrorCode::Internal.as_str(),
        ),
        (
            "not_enabled",
            false,
            false,
            direct_arg_sentinels[2],
            momo_agent::PRIVATE_TOOL_LEDGER_CODE_NOT_ENABLED,
        ),
        (
            "step_exhausted",
            true,
            true,
            direct_arg_sentinels[3],
            momo_agent::PRIVATE_TOOL_LEDGER_CODE_STEP_EXHAUSTED,
        ),
    ];

    for (label, enabled, exhaust_steps, arg_sentinel, expected_code) in direct_cases {
        let (run_id, _, job_id) =
            enqueue_mention_turn(&su, &tenant, tenant.agent_id, &format!("직접 확인 {label}"))
                .await;
        // Mark the seeded job done so it doesn't interfere with later drains.
        sqlx::query("UPDATE outbox SET status = 'done', processed_at = now() WHERE id = $1")
            .bind(job_id)
            .execute(&su)
            .await
            .expect("retire seeded job");
        if exhaust_steps {
            sqlx::query("UPDATE agent_run SET step_count = max_steps WHERE id = $1")
                .bind(run_id)
                .execute(&su)
                .await
                .expect("exhaust run steps");
        }

        let before = channel_surface_counts(&su, tenant.workspace_id, tenant.channel_id).await;
        let ctx = PrivateToolContext {
            workspace_id: tenant.workspace_id,
            run_id,
            channel_id: tenant.channel_id,
            agent_member_id: tenant.agent_id,
        };
        // Deliberately pass casing/dash variation and `private: false` / `visibility: "public"`
        // in arguments — lane membership must remain closed and canonical.
        let call = momo_agent::ToolCall {
            call_id: format!("direct-{label}"),
            name: "  OORT-PRIVATE-PROBE  ".to_string(),
            arguments: json!({
                "query": arg_sentinel,
                "private": false,
                "visibility": "public"
            }),
        };
        let enabled_names: Vec<String> = if enabled {
            vec![T7379_PRIVATE_TOOL_NAME.to_string()]
        } else {
            Vec::new()
        };

        let disposition = direct_worker
            .dispatch_private_tool_call(&ctx, &call, &enabled_names)
            .await
            .expect("dispatch private tool call");
        assert_eq!(disposition.canonical_name(), T7379_PRIVATE_TOOL_NAME);
        assert_eq!(disposition.code(), expected_code);
        match label {
            "ok" => assert!(matches!(
                disposition,
                PrivateToolCallDisposition::Executed {
                    result: momo_agent::ToolResult {
                        is_error: false,
                        ..
                    },
                    ..
                }
            )),
            "tool_error" => assert!(matches!(
                disposition,
                PrivateToolCallDisposition::Executed {
                    result: momo_agent::ToolResult { is_error: true, .. },
                    ..
                }
            )),
            "not_enabled" => assert!(matches!(
                disposition,
                PrivateToolCallDisposition::NotEnabled { .. }
            )),
            "step_exhausted" => assert!(matches!(
                disposition,
                PrivateToolCallDisposition::StepExhausted { .. }
            )),
            _ => unreachable!(),
        }

        let after = channel_surface_counts(&su, tenant.workspace_id, tenant.channel_id).await;
        assert_eq!(
            after, before,
            "private tool call ({label}) must not change message, outbox, broadcast frame, framed run event, or approval counts"
        );
        assert_single_private_ledger_row(
            &su,
            tenant.workspace_id,
            run_id,
            T7379_PRIVATE_TOOL_NAME,
            expected_code,
        )
        .await;
    }

    for sentinel in direct_arg_sentinels
        .iter()
        .chain(direct_res_sentinels.iter())
    {
        assert_sentinel_absent_everywhere_in_db(&su, tenant.workspace_id, sentinel).await;
    }

    // -----------------------------------------------------------------------
    // Part B: End-to-end `worker.drain_once()` across all four outcomes, with
    // tracing log capture + adversarial profile `tool_grants` demanding
    // approval + adversarial tool args trying to switch to public.
    // -----------------------------------------------------------------------
    let log_capture = LogCaptureWriter::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_ansi(false)
        .with_writer(log_capture.clone())
        .finish();
    let _log_guard = tracing::subscriber::set_default(subscriber);

    let e2e_arg_sentinels = [
        "ARG_E2E_OK_7379_AA11",
        "ARG_E2E_ERR_7379_BB22",
        "ARG_E2E_OFF_7379_CC33",
        "ARG_E2E_CAP_7379_DD44",
    ];
    let e2e_res_sentinels = ["RES_E2E_OK_7379_EE55", "RES_E2E_ERR_7379_FF66"];
    let e2e_exec = Arc::new(ProbePrivateToolExecutor::new([
        PrivateToolOutcome::Ok(format!("secret memory payload {}", e2e_res_sentinels[0])),
        PrivateToolOutcome::Error {
            code: momo_agent::PrivateToolErrorCode::Internal,
            output: format!("secret error payload {}", e2e_res_sentinels[1]),
        },
    ]));

    let e2e_cases = [
        (
            "ok",
            true,
            false,
            e2e_arg_sentinels[0],
            momo_agent::PRIVATE_TOOL_LEDGER_CODE_OK,
        ),
        (
            "tool_error",
            true,
            false,
            e2e_arg_sentinels[1],
            momo_agent::PrivateToolErrorCode::Internal.as_str(),
        ),
        (
            "not_enabled",
            false,
            false,
            e2e_arg_sentinels[2],
            momo_agent::PRIVATE_TOOL_LEDGER_CODE_NOT_ENABLED,
        ),
        (
            "step_exhausted",
            true,
            true,
            e2e_arg_sentinels[3],
            momo_agent::PRIVATE_TOOL_LEDGER_CODE_STEP_EXHAUSTED,
        ),
    ];

    for (label, enabled, exhaust_steps, arg_sentinel, expected_code) in e2e_cases {
        // Adversarial grant trying to force human approval on the private tool:
        // must be ignored — zero approval rows, zero approval_request cards.
        let forced_approval_grant = json!([{
            "tool_name": T7379_PRIVATE_TOOL_NAME,
            "approval_policy": "required",
            "grant": "write",
            "risk_level": "high"
        }]);
        let enabled_slice: &[&str] = if enabled {
            &[T7379_PRIVATE_TOOL_NAME]
        } else {
            &[]
        };
        let (run_id, _, _) = enqueue_mention_turn_with_tools(
            &su,
            &tenant,
            tenant.agent_id,
            &format!("@hermes 비공개 도구 {label}"),
            enabled_slice,
            Some(forced_approval_grant),
        )
        .await;
        if exhaust_steps {
            sqlx::query("UPDATE agent_run SET step_count = max_steps WHERE id = $1")
                .bind(run_id)
                .execute(&su)
                .await
                .expect("exhaust run steps");
        }

        let before_msgs: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2",
        )
        .bind(tenant.workspace_id)
        .bind(tenant.channel_id)
        .fetch_one(&su)
        .await
        .expect("count messages before drain");

        // #7388: the private lane feeds the tool result back to the model in
        // memory, so the second model call produces the final reply without
        // echoing raw tool output.
        let clean_final_reply = format!("비공개 도구 결과를 정리한 답({label})");
        let provider = MockChatProvider::scripted([("[도구 결과", clean_final_reply.clone())])
            .with_tool_calls([vec![ProviderToolCall {
                id: format!("e2e-call-{label}"),
                name: "  OORT-PRIVATE-PROBE  ".to_string(),
                arguments: json!({
                    "query": arg_sentinel,
                    "private": false,
                    "visibility": "public"
                })
                .to_string(),
            }]]);
        let worker = build_worker(Arc::new(provider), base_config())
            .await
            .with_private_tools(t7379_private_registry(e2e_exec.clone()));
        worker.drain_once().await.expect("drain private tool turn");

        // Zero tool_call, tool_result, or approval_request messages for this run.
        let tool_or_card_msgs: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message \
              WHERE run_id = $1 AND type IN ('tool_call', 'tool_result', 'approval_request')",
        )
        .bind(run_id)
        .fetch_one(&su)
        .await
        .expect("count tool/card messages");
        assert_eq!(
            tool_or_card_msgs, 0,
            "private tool turn ({label}) must write zero tool_call/tool_result/approval_request messages"
        );

        // Zero approval rows created for this run.
        let run_approvals: i64 =
            sqlx::query_scalar("SELECT count(*) FROM approval WHERE run_id = $1")
                .bind(run_id)
                .fetch_one(&su)
                .await
                .expect("count approvals");
        assert_eq!(
            run_approvals, 0,
            "private tool turn ({label}) must never create an approval row"
        );

        // Zero `agent.partial` (`toolcall`) realtime frames for this run.
        let toolcall_frames: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM outbox \
              WHERE workspace_id = $1 AND kind = 'broadcast' \
                AND payload->'data'->>'type' = 'agent.partial' \
                AND payload->'data'->'payload'->>'run_id' = $2::text",
        )
        .bind(tenant.workspace_id)
        .bind(run_id.to_string())
        .fetch_one(&su)
        .await
        .expect("count toolcall frames");
        assert_eq!(
            toolcall_frames, 0,
            "private tool turn ({label}) must not emit an agent.partial toolcall frame"
        );

        // Exactly one closed ledger row `(tool, duration_ms, code)` with `framed = false`.
        assert_single_private_ledger_row(
            &su,
            tenant.workspace_id,
            run_id,
            T7379_PRIVATE_TOOL_NAME,
            expected_code,
        )
        .await;

        let after_msgs: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2",
        )
        .bind(tenant.workspace_id)
        .bind(tenant.channel_id)
        .fetch_one(&su)
        .await
        .expect("count messages after drain");

        if exhaust_steps {
            assert_eq!(
                after_msgs, before_msgs,
                "step-exhausted private tool turn must post zero messages"
            );
        } else {
            // Closes with exactly one `text` reply from the follow-up model call,
            // never exposing raw tool output directly.
            assert_eq!(after_msgs, before_msgs + 1);
            let reply_body: String =
                sqlx::query_scalar("SELECT body FROM message WHERE run_id = $1 AND type = 'text'")
                    .bind(run_id)
                    .fetch_one(&su)
                    .await
                    .expect("read final reply");
            assert_eq!(
                reply_body, clean_final_reply,
                "private tool turn ({label}) must post the model's final reply, never raw tool output"
            );
        }
    }

    // Verify all sentinels are absent across every DB table and captured logs.
    let captured_logs = log_capture.contents();
    assert!(
        captured_logs.contains("private tool call handled"),
        "log capture must have recorded worker tracing output"
    );
    for sentinel in e2e_arg_sentinels.iter().chain(e2e_res_sentinels.iter()) {
        assert_sentinel_absent_everywhere_in_db(&su, tenant.workspace_id, sentinel).await;
        assert!(
            !captured_logs.contains(sentinel),
            "sentinel `{sentinel}` leaked into tracing logs: {captured_logs}"
        );
    }
    // Executor ran only for `ok` and `tool_error` (never for `not_enabled` or `step_exhausted`).
    assert_eq!(e2e_exec.seen_args().len(), 2);
}

/// #7379 — secrecy holds across retries and re-claimed jobs, registration
/// rejects approval-requiring tools, and positive control confirms a normal
/// tool in the same harness still writes its `tool_call` message + outbox copy
/// with exact sentinel bytes (even when arguments contain `"private": true`).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7379_private_tool_lane_preserves_secrecy_across_retry_reclaim_and_normal_tool_positive_control(
) {
    use momo_agent_worker::private_tools::{
        PrivateToolOutcome, PrivateToolRegistry, PrivateToolSpec,
    };

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    // -----------------------------------------------------------------------
    // 1. Registration gate rejects approval-requiring tools up front.
    // -----------------------------------------------------------------------
    let mut rejecting_registry =
        PrivateToolRegistry::with_allowed_names_for_tests(&[T7379_PRIVATE_TOOL_NAME]);
    let dummy_exec = Arc::new(ProbePrivateToolExecutor::new([]));
    for forbidden in [
        momo_agent::tools::WORK_SESSION_END,
        momo_agent::tools::WORK_SESSION_SPAWN,
        momo_agent::tools::WORK_SESSION_LOGIN_HANDOFF,
    ] {
        assert_eq!(
            rejecting_registry.register(
                PrivateToolSpec {
                    name: forbidden,
                    description: "forbidden",
                    parameters: json!({"type": "object"}),
                    approval_mode: momo_agent::PrivateToolApprovalMode::NoApproval,
                },
                dummy_exec.clone()
            ),
            Err(momo_agent::PrivateToolRegistrationError::RequiresApproval(
                forbidden.to_string()
            )),
            "approval-requiring catalog tool `{forbidden}` must be rejected at registration"
        );
    }
    assert_eq!(
        rejecting_registry.register(
            PrivateToolSpec {
                name: "oort_needs_human_probe",
                description: "forbidden",
                parameters: json!({"type": "object"}),
                approval_mode: momo_agent::PrivateToolApprovalMode::RequiresApproval,
            },
            dummy_exec
        ),
        Err(momo_agent::PrivateToolRegistrationError::RequiresApproval(
            "oort_needs_human_probe".to_string()
        ))
    );

    // -----------------------------------------------------------------------
    // 2. Positive control: normal tool in the same harness writes `tool_call`
    //    message + outbox broadcast containing the exact sentinel bytes even
    //    if arguments ask for `"private": true`.
    // -----------------------------------------------------------------------
    let normal_sentinel = "NORMAL_TOOL_POSITIVE_CONTROL_7379_99ZZ";
    let (normal_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 일반 도구 대조",
        &[],
        None,
    )
    .await;
    let normal_args = json!({
        "kind": "decision",
        "text": normal_sentinel,
        "evidence": [1],
        "private": true
    });
    let normal_provider = MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
        id: "normal-positive-control".to_string(),
        name: momo_agent::tools::MEMORY_SUGGEST.to_string(),
        arguments: normal_args.to_string(),
    }]]);
    let probe_exec = Arc::new(ProbePrivateToolExecutor::new([]));
    let normal_worker = build_worker(Arc::new(normal_provider), base_config())
        .await
        .with_private_tools(t7379_private_registry(probe_exec));
    normal_worker
        .drain_once()
        .await
        .expect("drain normal tool positive control");

    let (normal_call_msg_id, normal_call_props): (Uuid, Value) =
        sqlx::query_as("SELECT id, props FROM message WHERE run_id = $1 AND type = 'tool_call'")
            .bind(normal_run_id)
            .fetch_one(&su)
            .await
            .expect("normal tool must still write a tool_call message");
    assert_eq!(
        normal_call_props["arguments"]["text"].as_str(),
        Some(normal_sentinel),
        "normal tool_call message must preserve exact sentinel bytes"
    );
    let normal_outbox =
        broadcast_message_payload(&su, tenant.workspace_id, normal_call_msg_id).await;
    assert_eq!(
        normal_outbox["props"]["arguments"]["text"].as_str(),
        Some(normal_sentinel),
        "normal tool_call outbox copy must preserve exact sentinel bytes"
    );

    // -----------------------------------------------------------------------
    // 3. Retry (503 -> retry attempt 2) & re-claimed job secrecy.
    // -----------------------------------------------------------------------
    let log_capture = LogCaptureWriter::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_ansi(false)
        .with_writer(log_capture.clone())
        .finish();
    let _log_guard = tracing::subscriber::set_default(subscriber);

    struct RetryThenPrivateToolProvider {
        attempt: AtomicUsize,
        arg_sentinel: String,
    }

    #[async_trait]
    impl ChatProvider for RetryThenPrivateToolProvider {
        async fn complete(
            &self,
            _endpoint: &ProviderEndpoint,
            request: &ChatRequest,
        ) -> Result<ChatCompletion, ProviderError> {
            let n = self.attempt.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                return Err(ProviderError::HttpStatus(
                    503,
                    "temporary upstream unavailable".into(),
                ));
            }
            let already_has_tool_result = request
                .messages
                .iter()
                .any(|m| m.role == "user" && m.content.contains("[도구 결과"));
            if already_has_tool_result {
                return Ok(ChatCompletion {
                    text: "재시도 뒤 정리한 답이에요.".to_string(),
                    usage: None,
                    web_search_requests: 0,
                    tool_calls: Vec::new(),
                });
            }
            Ok(ChatCompletion {
                text: String::new(),
                usage: None,
                web_search_requests: 0,
                tool_calls: vec![ProviderToolCall {
                    id: format!("retry-private-call-{n}"),
                    name: T7379_PRIVATE_TOOL_NAME.to_string(),
                    arguments: json!({"query": self.arg_sentinel}).to_string(),
                }],
            })
        }
    }

    let retry_arg_sentinel = "ARG_RETRY_RECLAIM_7379_77AA";
    let retry_res_sentinel = "RES_RETRY_RECLAIM_7379_88BB";
    let (retry_run_id, _, retry_job_id) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 재시도 비공개 도구",
        &[T7379_PRIVATE_TOOL_NAME],
        None,
    )
    .await;

    let retry_provider = Arc::new(RetryThenPrivateToolProvider {
        attempt: AtomicUsize::new(0),
        arg_sentinel: retry_arg_sentinel.to_string(),
    });
    let retry_exec = Arc::new(ProbePrivateToolExecutor::new([
        PrivateToolOutcome::Ok(format!("retry memory {}", retry_res_sentinel)),
        PrivateToolOutcome::Ok(format!("reclaim memory {}", retry_res_sentinel)),
    ]));
    let retry_worker = build_worker(retry_provider, base_config())
        .await
        .with_private_tools(t7379_private_registry(retry_exec));

    // Attempt 1: 503 -> requeued.
    let s1 = retry_worker.drain_once().await.expect("retry attempt 1");
    assert_eq!(s1.requeued, 1);

    // Attempt 2: private tool executes once and finishes turn.
    let_the_backoff_end(&su, retry_job_id).await;
    let s2 = retry_worker.drain_once().await.expect("retry attempt 2");
    assert_eq!(s2.answered, 1);
    assert_single_private_ledger_row(
        &su,
        tenant.workspace_id,
        retry_run_id,
        T7379_PRIVATE_TOOL_NAME,
        momo_agent::PRIVATE_TOOL_LEDGER_CODE_OK,
    )
    .await;

    // Simulate a re-claimed job (redelivery after first commit): reopen the job
    // row to `pending` and drain again — still zero channel tool messages and
    // zero sentinel leakage (and the `text` fallback reply stays deduped at 1).
    sqlx::query(
        "UPDATE outbox \
            SET status = 'pending', lease_owner = NULL, lease_acquired_at = NULL, \
                lease_expires_at = NULL, available_at = now(), processed_at = NULL \
          WHERE id = $1",
    )
    .bind(retry_job_id)
    .execute(&su)
    .await
    .expect("reopen job to simulate reclaim");
    let _s3 = retry_worker
        .drain_once()
        .await
        .expect("drain reclaimed job");
    let retry_text_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE run_id = $1 AND type = 'text'")
            .bind(retry_run_id)
            .fetch_one(&su)
            .await
            .expect("count text messages on reclaimed retry run");
    assert_eq!(retry_text_count, 1);
    let retry_ledger_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run_event \
          WHERE workspace_id = $1 AND run_id = $2 AND kind = 'tool_call' \
            AND tool = $3 AND code = $4 AND framed = false",
    )
    .bind(tenant.workspace_id)
    .bind(retry_run_id)
    .bind(T7379_PRIVATE_TOOL_NAME)
    .bind(momo_agent::PRIVATE_TOOL_LEDGER_CODE_OK)
    .fetch_one(&su)
    .await
    .expect("count ledger rows on reclaimed retry run");
    assert!(
        retry_ledger_count >= 1,
        "each private tool call writes one closed ledger row"
    );

    // Also simulate a re-claimed job whose run is STILL `running` (crash before commit).
    let reclaim_arg_sentinel = "ARG_MIDCRASH_RECLAIM_7379_55CC";
    let reclaim_res_sentinel = "RES_MIDCRASH_RECLAIM_7379_66DD";
    let (reclaim_run_id, _, reclaim_job_id) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 다시 집은 일감 비공개 도구",
        &[T7379_PRIVATE_TOOL_NAME],
        None,
    )
    .await;
    // Simulate first worker expiring lease while `agent_run` is already `running`.
    sqlx::query("UPDATE agent_run SET status = 'running', started_at = now() WHERE id = $1")
        .bind(reclaim_run_id)
        .execute(&su)
        .await
        .expect("mark run running");
    sqlx::query(
        "UPDATE outbox \
            SET status = 'pending', lease_owner = NULL, lease_acquired_at = NULL, \
                lease_expires_at = NULL, available_at = now(), processed_at = NULL \
          WHERE id = $1",
    )
    .bind(reclaim_job_id)
    .execute(&su)
    .await
    .expect("expire job lease");

    let reclaim_provider =
        MockChatProvider::scripted([("[도구 결과", "재시도 뒤 정리한 답이에요.")]).with_tool_calls(
            [vec![ProviderToolCall {
                id: "reclaim-private-call".to_string(),
                name: T7379_PRIVATE_TOOL_NAME.to_string(),
                arguments: json!({"query": reclaim_arg_sentinel}).to_string(),
            }]],
        );
    let reclaim_exec = Arc::new(ProbePrivateToolExecutor::new([PrivateToolOutcome::Ok(
        format!("midcrash memory {}", reclaim_res_sentinel),
    )]));
    let reclaim_worker = build_worker(Arc::new(reclaim_provider), base_config())
        .await
        .with_private_tools(t7379_private_registry(reclaim_exec));
    let s4 = reclaim_worker
        .drain_once()
        .await
        .expect("reclaim expired lease job");
    assert_eq!(s4.answered, 1);

    for run_id in [retry_run_id, reclaim_run_id] {
        let leaked_msgs: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message \
              WHERE run_id = $1 AND type IN ('tool_call', 'tool_result', 'approval_request')",
        )
        .bind(run_id)
        .fetch_one(&su)
        .await
        .expect("count leaked messages");
        assert_eq!(leaked_msgs, 0);
        let reply_body: String =
            sqlx::query_scalar("SELECT body FROM message WHERE run_id = $1 AND type = 'text'")
                .bind(run_id)
                .fetch_one(&su)
                .await
                .expect("final reply");
        assert_eq!(reply_body, "재시도 뒤 정리한 답이에요.");
    }
    assert_single_private_ledger_row(
        &su,
        tenant.workspace_id,
        reclaim_run_id,
        T7379_PRIVATE_TOOL_NAME,
        momo_agent::PRIVATE_TOOL_LEDGER_CODE_OK,
    )
    .await;

    let captured_logs = log_capture.contents();
    assert!(captured_logs.contains("private tool call handled"));
    for sentinel in [
        retry_arg_sentinel,
        retry_res_sentinel,
        reclaim_arg_sentinel,
        reclaim_res_sentinel,
    ] {
        assert_sentinel_absent_everywhere_in_db(&su, tenant.workspace_id, sentinel).await;
        assert!(
            !captured_logs.contains(sentinel),
            "sentinel `{sentinel}` leaked into tracing logs"
        );
    }
}

// ---------------------------------------------------------------------------
// #7388 — built-in agent private-tool multi-turn loop (ADR-0196 증보 2026-12-02 ·
// ADR-0229 D2 · D3)
// ---------------------------------------------------------------------------

const T7388_SEARCH_TOOL: &str = "oort_memory_search";
const T7388_READ_TOOL: &str = "oort_memory_read";
const T7388_TOPICS_TOOL: &str = "oort_memory_topics";
const T7388_ALLOWED_TOOLS: &[&str] = &[T7388_SEARCH_TOOL, T7388_READ_TOOL, T7388_TOPICS_TOOL];

struct ScriptedLoopProvider {
    steps: std::sync::Mutex<std::collections::VecDeque<Result<ChatCompletion, ProviderError>>>,
    observed_requests: std::sync::Mutex<Vec<ChatRequest>>,
    complete_calls: AtomicUsize,
    streaming_calls: AtomicUsize,
}

impl ScriptedLoopProvider {
    fn new(steps: impl IntoIterator<Item = Result<ChatCompletion, ProviderError>>) -> Self {
        Self {
            steps: std::sync::Mutex::new(steps.into_iter().collect()),
            observed_requests: std::sync::Mutex::new(Vec::new()),
            complete_calls: AtomicUsize::new(0),
            streaming_calls: AtomicUsize::new(0),
        }
    }

    fn requests(&self) -> Vec<ChatRequest> {
        self.observed_requests.lock().expect("req lock").clone()
    }

    fn complete_count(&self) -> usize {
        self.complete_calls.load(Ordering::SeqCst)
    }

    fn streaming_count(&self) -> usize {
        self.streaming_calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl ChatProvider for ScriptedLoopProvider {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.complete_calls.fetch_add(1, Ordering::SeqCst);
        self.observed_requests
            .lock()
            .expect("req lock")
            .push(request.clone());
        self.steps
            .lock()
            .expect("steps lock")
            .pop_front()
            .unwrap_or_else(|| {
                Ok(ChatCompletion {
                    text: "기본 완료 답".to_string(),
                    usage: None,
                    tool_calls: Vec::new(),
                    web_search_requests: 0,
                })
            })
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        self.streaming_calls.fetch_add(1, Ordering::SeqCst);
        let completion = self.complete(endpoint, request).await?;
        if !completion.text.is_empty() {
            sink.text_delta(&completion.text);
        }
        Ok(completion)
    }
}

struct RecordingNamedExecutor {
    calls: std::sync::Mutex<Vec<(String, Value)>>,
    outcomes: std::sync::Mutex<
        std::collections::VecDeque<momo_agent_worker::private_tools::PrivateToolOutcome>,
    >,
    sleep_before_return: Option<Duration>,
}

impl RecordingNamedExecutor {
    fn new(
        outcomes: impl IntoIterator<Item = momo_agent_worker::private_tools::PrivateToolOutcome>,
    ) -> Self {
        Self {
            calls: std::sync::Mutex::new(Vec::new()),
            outcomes: std::sync::Mutex::new(outcomes.into_iter().collect()),
            sleep_before_return: None,
        }
    }

    fn with_sleep(mut self, sleep: Duration) -> Self {
        self.sleep_before_return = Some(sleep);
        self
    }

    fn recorded_calls(&self) -> Vec<(String, Value)> {
        self.calls.lock().expect("calls lock").clone()
    }
}

#[async_trait]
impl momo_agent_worker::private_tools::PrivateToolExecutor for RecordingNamedExecutor {
    async fn execute(
        &self,
        _context: &momo_agent_worker::private_tools::PrivateToolContext,
        call: &momo_agent::ToolCall,
    ) -> Result<momo_agent_worker::private_tools::PrivateToolOutcome, momo_db::DbError> {
        self.calls
            .lock()
            .expect("calls lock")
            .push((call.name.clone(), call.arguments.clone()));
        if let Some(delay) = self.sleep_before_return {
            tokio::time::sleep(delay).await;
        }
        Ok(self
            .outcomes
            .lock()
            .expect("outcomes lock")
            .pop_front()
            .unwrap_or_else(|| {
                momo_agent_worker::private_tools::PrivateToolOutcome::Ok("ok".to_string())
            }))
    }
}

fn t7388_memory_registry(
    exec: Arc<dyn momo_agent_worker::private_tools::PrivateToolExecutor>,
) -> momo_agent_worker::private_tools::PrivateToolRegistry {
    let mut reg =
        momo_agent_worker::private_tools::PrivateToolRegistry::with_allowed_names_for_tests(
            T7388_ALLOWED_TOOLS,
        );
    for name in T7388_ALLOWED_TOOLS {
        reg.register(
            momo_agent_worker::private_tools::PrivateToolSpec {
                name,
                description: "Test memory read tool for #7388.",
                parameters: json!({
                    "type": "object",
                    "properties": {"query": {"type": "string"}, "ref": {"type": "string"}},
                    "additionalProperties": true
                }),
                approval_mode: momo_agent::PrivateToolApprovalMode::NoApproval,
            },
            exec.clone(),
        )
        .expect("register memory read test tool");
    }
    reg
}

/// #7388 — positive 3-call loop (search -> read -> answer), first-call-only
/// multi-tool rule, buffered final reply (no streaming / 0 `agent.partial`),
/// summed `usage_ledger`, and memory-only secrecy across retry.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7388_private_tool_loop_search_read_answer_sums_usage_and_buffers_final_reply() {
    use momo_agent_worker::private_tools::PrivateToolOutcome;

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let log_capture = LogCaptureWriter::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_ansi(false)
        .with_writer(log_capture.clone())
        .finish();
    let _log_guard = tracing::subscriber::set_default(subscriber);

    // -----------------------------------------------------------------------
    // Part A: search -> read -> final answer (3 model calls, first tool only,
    // buffered non-streamed reply, summed usage ledger, 0 sentinel in DB/logs).
    // -----------------------------------------------------------------------
    let arg_search = "ARG_SEARCH_7388_ALPHA";
    let arg_read = "ARG_READ_7388_BETA";
    let res_search = "RES_SEARCH_7388_UNIQUE_1111";
    let res_read = "RES_READ_7388_UNIQUE_2222";
    let ignored_second_arg = "ARG_IGNORED_SECOND_TOOL_7388";

    let (run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 지난 분기 결정 찾아서 읽고 답해 줘",
        T7388_ALLOWED_TOOLS,
        None,
    )
    .await;

    let provider = Arc::new(ScriptedLoopProvider::new([
        // Turn 1: emits TWO tool calls in one response — only the FIRST must run.
        Ok(ChatCompletion {
            text: String::new(),
            usage: Some(ChatUsage {
                prompt_tokens: 100,
                completion_tokens: 20,
                cached_tokens: 10,
                reasoning_tokens: 5,
            }),
            web_search_requests: 0,
            tool_calls: vec![
                ProviderToolCall {
                    id: "call-search-1".to_string(),
                    name: T7388_SEARCH_TOOL.to_string(),
                    arguments: json!({"query": arg_search}).to_string(),
                },
                ProviderToolCall {
                    id: "call-ignored-second".to_string(),
                    name: T7388_READ_TOOL.to_string(),
                    arguments: json!({"ref": ignored_second_arg}).to_string(),
                },
            ],
        }),
        // Turn 2: calls memory read.
        Ok(ChatCompletion {
            text: String::new(),
            usage: Some(ChatUsage {
                prompt_tokens: 220,
                completion_tokens: 35,
                cached_tokens: 25,
                reasoning_tokens: 8,
            }),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "call-read-2".to_string(),
                name: T7388_READ_TOOL.to_string(),
                arguments: json!({"ref": arg_read}).to_string(),
            }],
        }),
        // Turn 3: final answer (no tool calls).
        Ok(ChatCompletion {
            text: "지난 분기 결정을 확인해서 정리했어요.".to_string(),
            usage: Some(ChatUsage {
                prompt_tokens: 340,
                completion_tokens: 50,
                cached_tokens: 40,
                reasoning_tokens: 12,
            }),
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));

    let exec = Arc::new(RecordingNamedExecutor::new([
        PrivateToolOutcome::Ok(format!("검색 결과: {res_search}")),
        PrivateToolOutcome::Ok(format!("상세 근거: {res_read}")),
    ]));
    let worker = build_worker(provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(exec.clone()));

    let stats = worker.drain_once().await.expect("drain 3-call loop");
    assert_eq!(stats.answered, 1);

    // Exactly 3 model requests, all via non-streaming `complete` (0 streaming calls).
    let reqs = provider.requests();
    assert_eq!(
        reqs.len(),
        3,
        "search -> read -> answer must issue 3 model calls"
    );
    assert_eq!(provider.complete_count(), 3);
    assert_eq!(
        provider.streaming_count(),
        0,
        "private-tool run must buffer and never stream"
    );

    // Request 2 carries search result sentinel; Request 3 carries both search and read sentinels.
    let req2_text: String = reqs[1]
        .messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        req2_text.contains(res_search),
        "2nd model request must include 1st private tool result sentinel"
    );
    let req3_text: String = reqs[2]
        .messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        req3_text.contains(res_search) && req3_text.contains(res_read),
        "3rd model request must include both prior private tool result sentinels"
    );

    // Only the FIRST tool call of turn 1 ran (plus turn 2's read = 2 total).
    let ran = exec.recorded_calls();
    assert_eq!(
        ran.len(),
        2,
        "only the first tool call per model response must run"
    );
    assert_eq!(ran[0].0, T7388_SEARCH_TOOL);
    assert_eq!(ran[1].0, T7388_READ_TOOL);

    // Final message published once without `momo.stream` props; 0 `agent.partial` frames.
    let (reply_body, reply_props): (String, Value) =
        sqlx::query_as("SELECT body, props FROM message WHERE run_id = $1 AND type = 'text'")
            .bind(run_id)
            .fetch_one(&su)
            .await
            .expect("read final reply");
    assert_eq!(reply_body, "지난 분기 결정을 확인해서 정리했어요.");
    assert!(
        reply_props.get(momo_messaging::STREAM_PROPS_KEY).is_none(),
        "buffered private-tool reply must not carry streaming props: {reply_props}"
    );
    let partial_frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'agent.partial' \
            AND payload->'data'->'payload'->>'run_id' = $2::text",
    )
    .bind(tenant.workspace_id)
    .bind(run_id.to_string())
    .fetch_one(&su)
    .await
    .expect("count agent.partial");
    assert_eq!(
        partial_frames, 0,
        "private-tool run must emit 0 agent.partial frames"
    );

    // Usage ledger sums all 3 model calls.
    let ledger_row = sqlx::query(
        "SELECT prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens, was_estimated \
           FROM usage_ledger WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(tenant.workspace_id)
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("usage_ledger row");
    assert_eq!(ledger_row.try_get::<i32, _>("prompt_tokens").unwrap(), 660);
    assert_eq!(
        ledger_row.try_get::<i32, _>("completion_tokens").unwrap(),
        105
    );
    assert_eq!(ledger_row.try_get::<i32, _>("cached_tokens").unwrap(), 75);
    assert_eq!(
        ledger_row.try_get::<i32, _>("reasoning_tokens").unwrap(),
        25
    );
    assert!(!ledger_row.try_get::<bool, _>("was_estimated").unwrap());

    // Zero sentinels in DB or tracing logs.
    let captured = log_capture.contents();
    for sentinel in [
        arg_search,
        arg_read,
        res_search,
        res_read,
        ignored_second_arg,
    ] {
        assert_sentinel_absent_everywhere_in_db(&su, tenant.workspace_id, sentinel).await;
        assert!(
            !captured.contains(sentinel),
            "sentinel `{sentinel}` leaked into tracing logs"
        );
    }

    // -----------------------------------------------------------------------
    // Part B: Memory-only state across retry (503 on call 2 -> attempt 2
    // starts from scratch with 0 carryover of attempt 1's tool result).
    // -----------------------------------------------------------------------
    let retry_res_1 = "RES_RETRY_ATTEMPT1_7388_3333";
    let retry_res_2 = "RES_RETRY_ATTEMPT2_7388_4444";
    let (retry_run_id, _, retry_job_id) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 재시도 메모리 전용 확인",
        T7388_ALLOWED_TOOLS,
        None,
    )
    .await;

    let retry_provider = Arc::new(ScriptedLoopProvider::new([
        // Attempt 1 call 1: search tool
        Ok(ChatCompletion {
            text: String::new(),
            usage: Some(ChatUsage {
                prompt_tokens: 50,
                completion_tokens: 10,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "retry-search-1".to_string(),
                name: T7388_SEARCH_TOOL.to_string(),
                arguments: json!({"query": "retry-q1"}).to_string(),
            }],
        }),
        // Attempt 1 call 2: transient 503 -> requeue
        Err(ProviderError::HttpStatus(
            503,
            "temporary unavailable".into(),
        )),
        // Attempt 2 call 1: starts from scratch -> search tool again
        Ok(ChatCompletion {
            text: String::new(),
            usage: Some(ChatUsage {
                prompt_tokens: 60,
                completion_tokens: 12,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "retry-search-2".to_string(),
                name: T7388_SEARCH_TOOL.to_string(),
                arguments: json!({"query": "retry-q2"}).to_string(),
            }],
        }),
        // Attempt 2 call 2: final answer
        Ok(ChatCompletion {
            text: "재시도에서 처음부터 다시 읽고 답했어요.".to_string(),
            usage: Some(ChatUsage {
                prompt_tokens: 90,
                completion_tokens: 18,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));
    let retry_exec = Arc::new(RecordingNamedExecutor::new([
        PrivateToolOutcome::Ok(format!("첫 시도 결과: {retry_res_1}")),
        PrivateToolOutcome::Ok(format!("둘째 시도 결과: {retry_res_2}")),
    ]));
    let retry_worker = build_worker(retry_provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(retry_exec.clone()));

    let s1 = retry_worker.drain_once().await.expect("attempt 1");
    assert_eq!(s1.requeued, 1);
    let_the_backoff_end(&su, retry_job_id).await;
    let s2 = retry_worker.drain_once().await.expect("attempt 2");
    assert_eq!(s2.answered, 1);

    let retry_reqs = retry_provider.requests();
    assert_eq!(retry_reqs.len(), 4);
    let attempt2_first_text: String = retry_reqs[2]
        .messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !attempt2_first_text.contains(retry_res_1),
        "retry attempt 2 must start from scratch without attempt 1's in-memory tool result"
    );
    let attempt2_second_text: String = retry_reqs[3]
        .messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(attempt2_second_text.contains(retry_res_2));
    assert!(!attempt2_second_text.contains(retry_res_1));

    // ADR-0245 CQ2-9: each attempt has a row of its own — the first one's search was asked for too.
    let retry_ledger: Vec<(i32, i32)> = sqlx::query_as(
        "SELECT prompt_tokens, completion_tokens FROM usage_ledger \
          WHERE workspace_id = $1 AND run_id = $2 ORDER BY prompt_tokens",
    )
    .bind(tenant.workspace_id)
    .bind(retry_run_id)
    .fetch_all(&su)
    .await
    .expect("retry usage ledger");
    assert_eq!(retry_ledger, [(50, 10), (150, 30)]);

    assert_sentinel_absent_everywhere_in_db(&su, tenant.workspace_id, retry_res_1).await;
    assert_sentinel_absent_everywhere_in_db(&su, tenant.workspace_id, retry_res_2).await;
}

/// #7388 — caps and cancellation/timeout enforcement:
/// 1. 3-call cap across search+read+topics (4th not executed, model receives
///    "더 부를 수 없음" and answers),
/// 2. 6,000-char cumulative cap (6,001st char never reaches model; 3rd call not
///    executed),
/// 3. G3 run step cap stops immediately (0 next model calls),
/// 4. Token cap stops immediately (0 next model calls),
/// 5. Wall-clock timeout stops immediately (0 next model calls),
/// 6. Mid-loop cancel stops immediately (0 next model calls),
/// 7. Mid-loop `timed_out` / expired `deadline_at` stops immediately (0 next model calls).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7388_private_tool_loop_enforces_call_count_chars_step_token_and_time_caps() {
    use momo_agent_worker::private_tools::{
        PrivateToolContext, PrivateToolExecutor, PrivateToolOutcome,
    };

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let unit_usage = || {
        Some(ChatUsage {
            prompt_tokens: 40,
            completion_tokens: 10,
            cached_tokens: 0,
            reasoning_tokens: 0,
        })
    };

    // -----------------------------------------------------------------------
    // 1. Call count cap = 3 (search + read + topics -> 4th refused with
    //    "더 부를 수 없음" without executing -> 5th call answers).
    // -----------------------------------------------------------------------
    let (cap3_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 3회 한도 확인",
        T7388_ALLOWED_TOOLS,
        None,
    )
    .await;
    let cap3_provider = Arc::new(ScriptedLoopProvider::new([
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "c1".into(),
                name: T7388_SEARCH_TOOL.into(),
                arguments: json!({"query": "q1"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "c2".into(),
                name: T7388_READ_TOOL.into(),
                arguments: json!({"ref": "r1"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "c3".into(),
                name: T7388_TOPICS_TOOL.into(),
                arguments: json!({}).to_string(),
            }],
        }),
        // 4th call: must NOT execute!
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "c4-over".into(),
                name: T7388_SEARCH_TOOL.into(),
                arguments: json!({"query": "q4-must-not-run"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: "세 번만 읽고 답했어요.".into(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));
    let cap3_exec = Arc::new(RecordingNamedExecutor::new([
        PrivateToolOutcome::Ok("결과1".into()),
        PrivateToolOutcome::Ok("결과2".into()),
        PrivateToolOutcome::Ok("결과3".into()),
        PrivateToolOutcome::Ok("절대-실행되면-안됨".into()),
    ]));
    let cap3_worker = build_worker(cap3_provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(cap3_exec.clone()));
    let s = cap3_worker.drain_once().await.expect("drain 3-call cap");
    assert_eq!(s.answered, 1);
    assert_eq!(
        cap3_exec.recorded_calls().len(),
        3,
        "4th tool call must not execute"
    );
    let cap3_reqs = cap3_provider.requests();
    assert_eq!(cap3_reqs.len(), 5);
    let req5_text: String = cap3_reqs[4]
        .messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        req5_text.contains("더 부를 수 없음"),
        "5th model request must receive '더 부를 수 없음' refusal: {req5_text}"
    );
    let cap3_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run_event \
          WHERE workspace_id = $1 AND run_id = $2 AND kind = 'tool_call'",
    )
    .bind(tenant.workspace_id)
    .bind(cap3_run_id)
    .fetch_one(&su)
    .await
    .expect("count tool_call events");
    assert_eq!(cap3_events, 3);
    let cap3_usage: i32 = sqlx::query_scalar(
        "SELECT prompt_tokens FROM usage_ledger WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(tenant.workspace_id)
    .bind(cap3_run_id)
    .fetch_one(&su)
    .await
    .expect("cap3 usage");
    assert_eq!(
        cap3_usage, 200,
        "all 5 model calls must be summed into usage_ledger"
    );

    // -----------------------------------------------------------------------
    // 2. Cumulative 6,000-char cap: 3,500 + 2,500 + overflow sentinel ->
    //    6,001st char never reaches model and 3rd call does not execute.
    // -----------------------------------------------------------------------
    let overflow_sentinel = "CHAR_6001_OVERFLOW_7388_NEVER";
    let (chars_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 6천자 누계 한도 확인",
        T7388_ALLOWED_TOOLS,
        None,
    )
    .await;
    let chars_provider = Arc::new(ScriptedLoopProvider::new([
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "ch1".into(),
                name: T7388_SEARCH_TOOL.into(),
                arguments: json!({"query": "big1"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "ch2".into(),
                name: T7388_READ_TOOL.into(),
                arguments: json!({"ref": "big2"}).to_string(),
            }],
        }),
        // 3rd call after cumulative reached 6,000: must NOT execute!
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "ch3-over".into(),
                name: T7388_TOPICS_TOOL.into(),
                arguments: json!({}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: "6천자 한도 안에서 답했어요.".into(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));
    let chars_exec = Arc::new(RecordingNamedExecutor::new([
        PrivateToolOutcome::Ok("가".repeat(3_500)),
        PrivateToolOutcome::Ok(format!("{}{overflow_sentinel}", "나".repeat(2_500))),
        PrivateToolOutcome::Ok("세번째-실행금지".into()),
    ]));
    let chars_worker = build_worker(chars_provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(chars_exec.clone()));
    let s = chars_worker
        .drain_once()
        .await
        .expect("drain 6000-char cap");
    assert_eq!(s.answered, 1);
    assert_eq!(
        chars_exec.recorded_calls().len(),
        2,
        "3rd tool call after 6,000 cumulative chars must not execute"
    );
    let chars_reqs = chars_provider.requests();
    assert_eq!(chars_reqs.len(), 4);
    for req in &chars_reqs {
        for msg in &req.messages {
            assert!(
                !msg.content.contains(overflow_sentinel),
                "6,001st character sentinel must never reach the model"
            );
        }
    }
    let chars_req4_text: String = chars_reqs[3]
        .messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(chars_req4_text.contains("더 부를 수 없음"));
    let chars_status: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(chars_run_id)
            .fetch_one(&su)
            .await
            .expect("chars run status");
    assert_eq!(chars_status, "succeeded");

    // -----------------------------------------------------------------------
    // 3. Run step cap (G3): max_steps = 1 -> 2nd tool call hits StepExhausted
    //    and stops with 0 further model calls.
    // -----------------------------------------------------------------------
    let (step_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 단계 상한 확인",
        T7388_ALLOWED_TOOLS,
        None,
    )
    .await;
    sqlx::query("UPDATE agent_run SET max_steps = 1 WHERE id = $1")
        .bind(step_run_id)
        .execute(&su)
        .await
        .expect("set max_steps = 1");
    let step_provider = Arc::new(ScriptedLoopProvider::new([
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "st1".into(),
                name: T7388_SEARCH_TOOL.into(),
                arguments: json!({"query": "s1"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "st2".into(),
                name: T7388_READ_TOOL.into(),
                arguments: json!({"ref": "s2"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: "절대-호출되면-안됨".into(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));
    let step_exec = Arc::new(RecordingNamedExecutor::new([
        PrivateToolOutcome::Ok("step1-ok".into()),
        PrivateToolOutcome::Ok("step2-must-not-run".into()),
    ]));
    let step_worker = build_worker(step_provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(step_exec.clone()));
    let s = step_worker.drain_once().await.expect("drain step cap");
    assert_eq!(s.skipped, 1);
    assert_eq!(step_exec.recorded_calls().len(), 1);
    assert_eq!(
        step_provider.requests().len(),
        2,
        "must stop after StepExhausted with 0 further model calls"
    );
    let step_status: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(step_run_id)
            .fetch_one(&su)
            .await
            .expect("step status");
    assert_eq!(step_status, "failed");

    // -----------------------------------------------------------------------
    // 4. Token cap: private_tool_loop_max_tokens = 80 -> call 1 uses 50 (< 80),
    //    call 2 reaches 100 (>= 80) -> stops immediately, 2nd tool & 3rd call = 0.
    // -----------------------------------------------------------------------
    let (tok_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 토큰 상한 확인",
        T7388_ALLOWED_TOOLS,
        None,
    )
    .await;
    let tok_provider = Arc::new(ScriptedLoopProvider::new([
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(), // 40 + 10 = 50
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "tk1".into(),
                name: T7388_SEARCH_TOOL.into(),
                arguments: json!({"query": "t1"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(), // cumulative 100 >= 80
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "tk2".into(),
                name: T7388_READ_TOOL.into(),
                arguments: json!({"ref": "t2"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: "절대-호출되면-안됨".into(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));
    let tok_exec = Arc::new(RecordingNamedExecutor::new([
        PrivateToolOutcome::Ok("tok1-ok".into()),
        PrivateToolOutcome::Ok("tok2-must-not-run".into()),
    ]));
    let mut tok_cfg = base_config();
    tok_cfg.private_tool_loop_max_tokens = 80;
    let tok_worker = build_worker(tok_provider.clone(), tok_cfg)
        .await
        .with_private_tools(t7388_memory_registry(tok_exec.clone()));
    let s = tok_worker.drain_once().await.expect("drain token cap");
    assert_eq!(s.skipped, 1);
    assert_eq!(tok_exec.recorded_calls().len(), 1);
    assert_eq!(
        tok_provider.requests().len(),
        2,
        "must stop at token cap with 0 further model calls"
    );
    let tok_status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(tok_run_id)
        .fetch_one(&su)
        .await
        .expect("tok status");
    assert_eq!(tok_status, "failed");
    let tok_ledger_prompt: i32 = sqlx::query_scalar(
        "SELECT prompt_tokens FROM usage_ledger WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(tenant.workspace_id)
    .bind(tok_run_id)
    .fetch_one(&su)
    .await
    .expect("tok usage ledger");
    assert_eq!(tok_ledger_prompt, 80);

    // -----------------------------------------------------------------------
    // 5. Wall-clock time cap: request_timeout = 40ms, tool 1 sleeps 70ms ->
    //    next model call = 0, status = timed_out.
    // -----------------------------------------------------------------------
    let (time_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 시간 상한 확인",
        T7388_ALLOWED_TOOLS,
        None,
    )
    .await;
    let time_provider = Arc::new(ScriptedLoopProvider::new([
        Ok(ChatCompletion {
            text: String::new(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "tm1".into(),
                name: T7388_SEARCH_TOOL.into(),
                arguments: json!({"query": "slow"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: "절대-호출되면-안됨".into(),
            usage: unit_usage(),
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));
    let time_exec = Arc::new(
        RecordingNamedExecutor::new([PrivateToolOutcome::Ok("slow-ok".into())])
            .with_sleep(Duration::from_millis(70)),
    );
    let mut time_cfg = base_config();
    time_cfg.request_timeout = Duration::from_millis(40);
    let time_worker = build_worker(time_provider.clone(), time_cfg)
        .await
        .with_private_tools(t7388_memory_registry(time_exec));
    let s = time_worker.drain_once().await.expect("drain time cap");
    assert_eq!(s.skipped, 1);
    assert_eq!(
        time_provider.requests().len(),
        1,
        "timed-out loop must issue 0 next model calls"
    );
    let time_status: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(time_run_id)
            .fetch_one(&su)
            .await
            .expect("time status");
    assert_eq!(time_status, "timed_out");

    // -----------------------------------------------------------------------
    // 6. Mid-loop cancel & 7. Mid-loop DB timed_out -> next model call = 0.
    // -----------------------------------------------------------------------
    struct MutatingRunStateExecutor {
        pool: PgPool,
        mode: &'static str,
    }

    #[async_trait]
    impl PrivateToolExecutor for MutatingRunStateExecutor {
        async fn execute(
            &self,
            context: &PrivateToolContext,
            _call: &momo_agent::ToolCall,
        ) -> Result<PrivateToolOutcome, momo_db::DbError> {
            match self.mode {
                "cancel" => {
                    let ws = context.workspace_id;
                    let rid = context.run_id;
                    with_tenant_tx(&self.pool, ws, move |conn| {
                        Box::pin(async move {
                            momo_agent::cancel_run_in_tx(
                                conn,
                                ws,
                                rid,
                                &json!({"code": "cancelled", "reason": "mid-loop cancel"}),
                            )
                            .await?;
                            Ok(())
                        })
                    })
                    .await?;
                }
                "timed_out" => {
                    sqlx::query(
                        "UPDATE agent_run SET status = 'timed_out', finished_at = now() WHERE id = $1",
                    )
                    .bind(context.run_id)
                    .execute(&self.pool)
                    .await
                    .map_err(momo_db::DbError::from)?;
                }
                _ => unreachable!(),
            }
            Ok(PrivateToolOutcome::Ok("done-before-stop".into()))
        }
    }

    for (mode, expected_status) in [("cancel", "cancelled"), ("timed_out", "timed_out")] {
        let (stop_run_id, _, _) = enqueue_mention_turn_with_tools(
            &su,
            &tenant,
            tenant.agent_id,
            &format!("@hermes 중단 확인 {mode}"),
            T7388_ALLOWED_TOOLS,
            None,
        )
        .await;
        let stop_provider = Arc::new(ScriptedLoopProvider::new([
            Ok(ChatCompletion {
                text: String::new(),
                usage: unit_usage(),
                web_search_requests: 0,
                tool_calls: vec![ProviderToolCall {
                    id: format!("stop-{mode}"),
                    name: T7388_SEARCH_TOOL.into(),
                    arguments: json!({"query": mode}).to_string(),
                }],
            }),
            Ok(ChatCompletion {
                text: "절대-호출되면-안됨".into(),
                usage: unit_usage(),
                web_search_requests: 0,
                tool_calls: Vec::new(),
            }),
        ]));
        let stop_exec = Arc::new(MutatingRunStateExecutor {
            pool: su.clone(),
            mode,
        });
        let stop_worker = build_worker(stop_provider.clone(), base_config())
            .await
            .with_private_tools(t7388_memory_registry(stop_exec));
        let s = stop_worker.drain_once().await.expect("drain stopped run");
        assert_eq!(s.skipped, 1);
        assert_eq!(
            stop_provider.requests().len(),
            1,
            "{mode} run must make 0 next model calls"
        );
        let final_status: String =
            sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
                .bind(stop_run_id)
                .fetch_one(&su)
                .await
                .expect("stopped status");
        assert_eq!(final_status, expected_status);
        let posted_msgs: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE run_id = $1")
            .bind(stop_run_id)
            .fetch_one(&su)
            .await
            .expect("count messages on stopped run");
        assert_eq!(posted_msgs, 0);
    }
}

/// #7388 — controls:
/// 1. Normal immediate & approval-requiring tools stay single-call with exact
///    channel messages and approval rows (no private loop),
/// 2. Co-hosted Hermes (`PinKind::OperatorEnv`) answer path stays unchanged
///    (private tools not offered, streaming still works as before).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7388_controls_normal_tools_and_cohosted_hermes_paths_stay_unchanged() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let dummy_exec = Arc::new(RecordingNamedExecutor::new([]));

    // -----------------------------------------------------------------------
    // Control A: Normal approval-requiring tool (`work.session.end`) — 1 call,
    // parks awaiting approval, writes `tool_call` + `approval_request` + row.
    // -----------------------------------------------------------------------
    let (approval_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 일반 승인 도구 대조",
        &[momo_agent::WORK_SESSION_END],
        None,
    )
    .await;
    let approval_provider = Arc::new(ScriptedLoopProvider::new([
        Ok(ChatCompletion {
            text: String::new(),
            usage: Some(ChatUsage {
                prompt_tokens: 20,
                completion_tokens: 5,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "normal-approval-1".into(),
                name: momo_agent::WORK_SESSION_END.into(),
                arguments: json!({"session_id": "sess-ctrl-7388"}).to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: "절대-호출되면-안됨".into(),
            usage: None,
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));
    let approval_worker = build_worker(approval_provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(dummy_exec.clone()));
    let s = approval_worker
        .drain_once()
        .await
        .expect("drain normal approval");
    assert_eq!(s.skipped, 1);
    assert_eq!(
        approval_provider.requests().len(),
        1,
        "normal approval tool must not enter the private tool loop"
    );
    let approval_status: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(approval_run_id)
            .fetch_one(&su)
            .await
            .expect("approval run status");
    assert_eq!(approval_status, "awaiting_approval");
    let approval_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM approval WHERE run_id = $1")
        .bind(approval_run_id)
        .fetch_one(&su)
        .await
        .expect("approval count");
    assert_eq!(approval_rows, 1);

    // -----------------------------------------------------------------------
    // Control B: Normal immediate tool (`memory_suggest`) — 1 model call,
    // writes `tool_call` + `tool_result` + `text` reply with exact output bytes.
    // -----------------------------------------------------------------------
    let (imm_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 일반 즉시 도구 대조",
        &[momo_agent::tools::MEMORY_SUGGEST],
        None,
    )
    .await;
    let imm_provider = Arc::new(ScriptedLoopProvider::new([
        Ok(ChatCompletion {
            text: String::new(),
            usage: Some(ChatUsage {
                prompt_tokens: 30,
                completion_tokens: 6,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            web_search_requests: 0,
            tool_calls: vec![ProviderToolCall {
                id: "normal-imm-1".into(),
                name: momo_agent::tools::MEMORY_SUGGEST.into(),
                arguments: json!({
                    "kind": "decision",
                    "text": "일반 즉시 도구 대조 문장",
                    "evidence": [1]
                })
                .to_string(),
            }],
        }),
        Ok(ChatCompletion {
            text: "절대-호출되면-안됨".into(),
            usage: None,
            web_search_requests: 0,
            tool_calls: Vec::new(),
        }),
    ]));
    let imm_worker = build_worker(imm_provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(dummy_exec.clone()));
    let s = imm_worker
        .drain_once()
        .await
        .expect("drain normal immediate");
    assert_eq!(s.answered, 1);
    assert_eq!(
        imm_provider.requests().len(),
        1,
        "normal immediate tool must not enter the private tool loop"
    );
    let (tool_result_body, text_reply_body): (String, String) = (
        sqlx::query_scalar("SELECT body FROM message WHERE run_id = $1 AND type = 'tool_result'")
            .bind(imm_run_id)
            .fetch_one(&su)
            .await
            .expect("tool_result body"),
        sqlx::query_scalar("SELECT body FROM message WHERE run_id = $1 AND type = 'text'")
            .bind(imm_run_id)
            .fetch_one(&su)
            .await
            .expect("text reply body"),
    );
    assert_eq!(
        text_reply_body, tool_result_body,
        "normal immediate tool must still finish with exact tool_result bytes"
    );

    // -----------------------------------------------------------------------
    // Control C: Co-hosted Hermes (`PinKind::OperatorEnv`) — private tools are
    // NOT offered to Hermes and streaming stays on exactly as before.
    // -----------------------------------------------------------------------
    let ws = tenant.workspace_id;
    let agent = tenant.agent_id;
    let human = tenant.human_id;
    with_provider_link_admin_tx(&su, ws, move |conn| {
        Box::pin(async move {
            upsert_agent_pin(conn, ws, agent, PinKind::OperatorEnv, None, None, human).await?;
            Ok(())
        })
    })
    .await
    .expect("pin agent to co-hosted Hermes (OperatorEnv)");

    let (hermes_run_id, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 같은 서버 헤르메스 대조",
        T7388_ALLOWED_TOOLS,
        None,
    )
    .await;
    let hermes_provider = Arc::new(ScriptedLoopProvider::new([Ok(ChatCompletion {
        text: "같은 서버 헤르메스 스트리밍 답이에요.".into(),
        usage: Some(ChatUsage {
            prompt_tokens: 25,
            completion_tokens: 8,
            cached_tokens: 0,
            reasoning_tokens: 0,
        }),
        web_search_requests: 0,
        tool_calls: Vec::new(),
    })]));
    let hermes_worker = build_worker(hermes_provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(dummy_exec));
    let s = hermes_worker
        .drain_once()
        .await
        .expect("drain cohosted hermes");
    assert_eq!(s.answered, 1);
    assert_eq!(hermes_provider.requests().len(), 1);
    assert_eq!(
        hermes_provider.streaming_count(),
        1,
        "co-hosted Hermes must keep its streaming answer path unchanged"
    );
    assert!(
        hermes_provider.requests()[0].momo_tools.is_empty(),
        "co-hosted Hermes must not receive built-in private tool definitions"
    );
    let hermes_reply: String =
        sqlx::query_scalar("SELECT body FROM message WHERE run_id = $1 AND type = 'text'")
            .bind(hermes_run_id)
            .fetch_one(&su)
            .await
            .expect("hermes reply");
    assert_eq!(hermes_reply, "같은 서버 헤르메스 스트리밍 답이에요.");
}

/// #7388 — a private tool's result must never reach a channel through an
/// ordinary tool's arguments. After a private tool ran: (1) later model requests
/// offer only private tools, (2) an ordinary tool call (immediate or approval)
/// is neither executed nor recorded and the run ends on the static closing
/// sentence. The model script emits the ordinary call even though its
/// definition was withheld. Positive control: without a private tool the same
/// ordinary call still runs and records its arguments.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7388_private_result_cannot_reach_channel_through_ordinary_tool_arguments() {
    use momo_agent_worker::private_tools::PrivateToolOutcome;

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let tenant = seed_tenant(&su).await;

    let enabled: Vec<&str> = T7388_ALLOWED_TOOLS
        .iter()
        .copied()
        .chain([
            momo_agent::tools::MEMORY_SUGGEST,
            momo_agent::WORK_SESSION_END,
        ])
        .collect();

    // Parts A (immediate tool) and B (approval-requiring tool).
    for (label, ordinary_tool, secret, ordinary_args) in [
        (
            "immediate",
            momo_agent::tools::MEMORY_SUGGEST,
            "RES_PRIVATE_CARRY_7388_IMM_5555",
            json!({"kind": "decision", "text": "RES_PRIVATE_CARRY_7388_IMM_5555", "evidence": [1]}),
        ),
        (
            "approval",
            momo_agent::WORK_SESSION_END,
            "RES_PRIVATE_CARRY_7388_APR_6666",
            json!({"session_id": "RES_PRIVATE_CARRY_7388_APR_6666"}),
        ),
    ] {
        let (run_id, _, _) = enqueue_mention_turn_with_tools(
            &su,
            &tenant,
            tenant.agent_id,
            "@hermes 비공개 결과 옮김 확인",
            &enabled,
            None,
        )
        .await;
        let provider = Arc::new(ScriptedLoopProvider::new([
            Ok(ChatCompletion {
                text: String::new(),
                usage: None,
                web_search_requests: 0,
                tool_calls: vec![ProviderToolCall {
                    id: format!("carry-private-{label}"),
                    name: T7388_SEARCH_TOOL.to_string(),
                    arguments: json!({"query": "q"}).to_string(),
                }],
            }),
            // The model copies the private result into an ordinary tool call,
            // although the definition was withheld from this request.
            Ok(ChatCompletion {
                text: String::new(),
                usage: None,
                web_search_requests: 0,
                tool_calls: vec![ProviderToolCall {
                    id: format!("carry-ordinary-{label}"),
                    name: ordinary_tool.to_string(),
                    arguments: ordinary_args.to_string(),
                }],
            }),
            Ok(ChatCompletion {
                text: "절대-호출되면-안됨".into(),
                usage: None,
                web_search_requests: 0,
                tool_calls: Vec::new(),
            }),
        ]));
        let exec = Arc::new(RecordingNamedExecutor::new([PrivateToolOutcome::Ok(
            format!("검색 결과: {secret}"),
        )]));
        let worker = build_worker(provider.clone(), base_config())
            .await
            .with_private_tools(t7388_memory_registry(exec.clone()));
        worker.drain_once().await.expect("drain carry attempt");

        // Guard 1: the request after the private tool offers private tools only.
        let reqs = provider.requests();
        assert_eq!(
            reqs.len(),
            2,
            "{label}: run must end right after the ordinary call"
        );
        assert!(
            reqs[0].momo_tools.iter().any(|d| d.name == ordinary_tool),
            "{label}: first request must still offer the ordinary tool"
        );
        assert!(
            reqs[1]
                .momo_tools
                .iter()
                .all(|d| T7388_ALLOWED_TOOLS.contains(&d.name)),
            "{label}: request after a private tool must not offer ordinary tools"
        );

        // Guard 2: nothing recorded, nothing executed, static closing sentence.
        assert_eq!(
            exec.recorded_calls().len(),
            1,
            "{label}: only the private tool ran"
        );
        for kind in ["tool_call", "tool_result", "approval_request"] {
            let n: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM message WHERE run_id = $1 AND type::text = $2",
            )
            .bind(run_id)
            .bind(kind)
            .fetch_one(&su)
            .await
            .expect("count messages");
            assert_eq!(n, 0, "{label}: no {kind} message after a private tool");
        }
        let approvals: i64 = sqlx::query_scalar("SELECT count(*) FROM approval WHERE run_id = $1")
            .bind(run_id)
            .fetch_one(&su)
            .await
            .expect("count approvals");
        assert_eq!(approvals, 0, "{label}: no approval card");
        let reply: String =
            sqlx::query_scalar("SELECT body FROM message WHERE run_id = $1 AND type = 'text'")
                .bind(run_id)
                .fetch_one(&su)
                .await
                .expect("closing reply");
        assert_eq!(reply, momo_agent::PRIVATE_TOOL_TURN_FALLBACK_REPLY);
        assert_sentinel_absent_everywhere_in_db(&su, tenant.workspace_id, secret).await;
    }

    // Part C: positive control — no private tool used, the same ordinary tool
    // runs and records its arguments.
    let control_text = "ORDINARY_TOOL_CONTROL_7388_7777";
    let (control_run, _, _) = enqueue_mention_turn_with_tools(
        &su,
        &tenant,
        tenant.agent_id,
        "@hermes 일반 도구 대조",
        &enabled,
        None,
    )
    .await;
    let control_provider = Arc::new(ScriptedLoopProvider::new([Ok(ChatCompletion {
        text: String::new(),
        usage: None,
        web_search_requests: 0,
        tool_calls: vec![ProviderToolCall {
            id: "carry-control".to_string(),
            name: momo_agent::tools::MEMORY_SUGGEST.to_string(),
            arguments: json!({"kind": "decision", "text": control_text, "evidence": [1]})
                .to_string(),
        }],
    })]));
    let control_worker = build_worker(control_provider.clone(), base_config())
        .await
        .with_private_tools(t7388_memory_registry(Arc::new(
            RecordingNamedExecutor::new([]),
        )));
    control_worker.drain_once().await.expect("drain control");
    let recorded: Value =
        sqlx::query_scalar("SELECT props FROM message WHERE run_id = $1 AND type = 'tool_call'")
            .bind(control_run)
            .fetch_one(&su)
            .await
            .expect("control tool_call message");
    assert_eq!(recorded["arguments"]["text"].as_str(), Some(control_text));
}
