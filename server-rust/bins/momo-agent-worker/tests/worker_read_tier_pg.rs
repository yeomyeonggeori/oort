//! #7023 — ADR-0229 D3 · 검증 표 「접근 회수·기록」: the conversation a managed worker hands its
//! model is held to the agent's stored channel read tier **when the turn runs**, and the worker role
//! reads that tier only through one definer function.
//!
//! One public channel, four messages (all by the person):
//!
//! | message | valid call of the agent? |
//! |---|---|
//! | `alpha` · `bravo` | — (surrounding talk) |
//! | `charlie` | yes (an earlier call with its own run) |
//! | `tango` | yes (this job's trigger) |
//!
//! | seat when the turn runs | the model sees |
//! |---|---|
//! | ③ | all four |
//! | ③ at queue time, narrowed to ① before the turn | `charlie` · `tango` |
//! | ③ at queue time, revoked before the turn | `charlie` · `tango` |
//! | no row, access layer off | all four |
//! | no row, access layer on | `charlie` · `tango` |
//! | ①, the agent is the workspace's team AI | all four (D3 helper exception) |
//!
//! What goes red when the product breaks:
//!
//! | test | product change that makes it red |
//! |---|---|
//! | `a_tier_narrowed_or_revoked_after_queueing_closes_the_wide_context_7023` | drop the `read_floor::hold_recent_messages_to_read_floor` call from `process()`, or keep every entry in it |
//! | `a_seat_with_no_stored_tier_follows_the_access_layer_switch_7023` | read the switch as always off (`channel_access_layer_enabled` never reaches the floor) |
//! | `the_team_ai_keeps_its_answer_room_7023` | drop the team AI exception |
//! | `the_worker_reads_the_tier_only_through_the_definer_7023` | give `momo_worker` SELECT on the table, drop the definer's `app.workspace_id` guard, or its `workspace_id` predicate |
//! | `pre_publish_recheck_withholds_reply_when_tier_downgraded_or_revoked_mid_turn_7437` | drop `is_read_floor_narrowed_in_tx` from `MessageStream::open` or `commit_turn` |
//! | `budget_applies_after_read_floor_and_dropped_messages_never_leak_to_logs_or_run_7437` | trim `max_context_chars` before `hold_recent_messages_to_read_floor`, or log dropped-by-floor bodies/authors/counts |
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-agent-worker --test worker_read_tier_pg -- --ignored --test-threads=1
//! ```

use std::sync::Arc;

use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::payload::AgentJobPayload;
use momo_agent_worker::provider::MockChatProvider;
use momo_agent_worker::read_floor::hold_recent_messages_to_read_floor;
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_test_support::{database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

const FLOOR_FN: &str = "public.agent_channel_read_floor_for_worker(uuid, uuid, uuid)";

const ALPHA: &str = "ALPHA-7023 surrounding talk";
const BRAVO: &str = "BRAVO-7023 more surrounding talk";
const CHARLIE: &str = "CHARLIE-7023 an earlier call";
const TANGO: &str = "TANGO-7023 the call being answered";

/// Retire every worker job this suite did not enqueue: the worker's claim is global.
async fn settle_residual_worker_jobs(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND method = ANY($1) \
            AND status IN ('pending', 'processing')",
    )
    .bind(momo_outbox::WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .execute(su)
    .await
    .expect("sweep residual worker agent_jobs");
}

struct Seat {
    workspace_id: Uuid,
    human_id: Uuid,
    agent_id: Uuid,
    channel_id: Uuid,
    /// `alpha`, `bravo`, `charlie`, `tango`.
    messages: [Uuid; 4],
}

async fn exec(su: &PgPool, sql: &str, binds: &[Uuid]) {
    let mut query = sqlx::query(sql);
    for bind in binds {
        query = query.bind(*bind);
    }
    query
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

async fn seed_message(
    su: &PgPool,
    seat: (Uuid, Uuid, Uuid),
    body: &str,
    mention: Option<Uuid>,
) -> Uuid {
    let (workspace_id, channel_id, author) = seat;
    let props = match mention {
        Some(member) => json!({"mention_member_ids": [member.to_string().to_uppercase()]}),
        None => json!({}),
    };
    sqlx::query_scalar(
        "INSERT INTO message (workspace_id, channel_id, author_member_id, seq, body, \
            client_msg_id, hlc_ts, hlc_count, root_id, props) \
         SELECT $1, $2, $3, COALESCE(max(seq), 0) + 1, $4, gen_random_uuid(), 1, 0, NULL, $5 \
           FROM message WHERE channel_id = $2 RETURNING id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(author)
    .bind(body)
    .bind(props)
    .fetch_one(su)
    .await
    .expect("seed message")
}

/// A workspace with a person, an agent and one public channel holding the four messages.
async fn seed_seat(su: &PgPool) -> Seat {
    let (workspace_id, human_id, agent_id, channel_id) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace_id)
        .bind(format!("w7023-{}", workspace_id.simple()))
        .execute(su)
        .await
        .expect("seed workspace");
    for (id, kind, display) in [(human_id, "human", "person"), (agent_id, "agent", "hermes")] {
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
    exec(
        su,
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'owner')",
        &[workspace_id, human_id],
    )
    .await;
    exec(
        su,
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                            max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50)",
        &[agent_id, workspace_id],
    )
    .await;
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel_id)
        .bind(workspace_id)
        .bind(format!("w7023-{}", &channel_id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("seed channel");
    for member in [human_id, agent_id] {
        exec(
            su,
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
            &[workspace_id, channel_id, member],
        )
        .await;
    }
    let at = (workspace_id, channel_id, human_id);
    let alpha = seed_message(su, at, ALPHA, None).await;
    let bravo = seed_message(su, at, BRAVO, None).await;
    let charlie = seed_message(su, at, CHARLIE, Some(agent_id)).await;
    exec(
        su,
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, \
            status) VALUES ($1, $2, $3, $4, 'succeeded')",
        &[workspace_id, agent_id, channel_id, charlie],
    )
    .await;
    let tango = seed_message(su, at, TANGO, Some(agent_id)).await;
    exec(
        su,
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) \
         SELECT $1, $2, COALESCE(max(seq), 0) FROM message WHERE channel_id = $1",
        &[channel_id, workspace_id],
    )
    .await;
    Seat {
        workspace_id,
        human_id,
        agent_id,
        channel_id,
        messages: [alpha, bravo, charlie, tango],
    }
}

/// The job a mention queues: a run keyed on `tango` and a `publish` job whose snapshot is all four.
fn job_payload(seat: &Seat, run_id: Uuid) -> Value {
    let bodies = [ALPHA, BRAVO, CHARLIE, TANGO];
    let recent: Vec<Value> = seat
        .messages
        .iter()
        .zip(bodies)
        .enumerate()
        .map(|(index, (id, body))| {
            json!({
                "message_id": id,
                "channel_id": seat.channel_id,
                "seq": index as i64 + 1,
                "author_member_id": seat.human_id,
                "author_kind": "human",
                "author_display": "person",
                "type": "text",
                "body": body,
            })
        })
        .collect();
    json!({
        "run_id": run_id,
        "workspace_id": seat.workspace_id,
        "channel_id": seat.channel_id,
        "agent_member_id": seat.agent_id,
        "author_member_id": seat.human_id,
        "trigger_message_id": seat.messages[3],
        "trigger_message_seq": 4,
        "model": "hermes-agent",
        "prompt": TANGO,
        "recent_messages": recent,
        "max_output_tokens": 256,
        "delivery": "worker",
        "created_from": "server.message_send.agent_mention.v0",
    })
}

async fn enqueue(su: &PgPool, seat: &Seat) {
    let (workspace_id, channel_id, agent_id, trigger) = (
        seat.workspace_id,
        seat.channel_id,
        seat.agent_id,
        seat.messages[3],
    );
    let run_id = with_tenant_tx(su, workspace_id, move |conn| {
        Box::pin(async move {
            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention {
                        message_id: trigger,
                        agent_member_id: agent_id,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention"}),
                },
            )
            .await?;
            Ok(created.id)
        })
    })
    .await
    .expect("create the run");
    let payload = job_payload(seat, run_id);
    with_tenant_tx(su, workspace_id, move |conn| {
        Box::pin(async move {
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("queue the job");
}

async fn store_history_tier(su: &PgPool, seat: &Seat) {
    exec(
        su,
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4)",
        &[
            seat.workspace_id,
            seat.channel_id,
            seat.agent_id,
            seat.human_id,
        ],
    )
    .await;
}

async fn narrow_to_mention_thread(su: &PgPool, seat: &Seat) {
    exec(
        su,
        "UPDATE agent_channel_read_grant SET tier = 'mention_thread' \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND revoked_at IS NULL",
        &[seat.workspace_id, seat.channel_id, seat.agent_id],
    )
    .await;
}

async fn revoke(su: &PgPool, seat: &Seat) {
    exec(
        su,
        "UPDATE agent_channel_read_grant SET revoked_at = clock_timestamp(), \
                revoked_by_member_id = $4 \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND revoked_at IS NULL",
        &[
            seat.workspace_id,
            seat.channel_id,
            seat.agent_id,
            seat.human_id,
        ],
    )
    .await;
}

/// Run the queued turn on the real worker (as `momo_worker`) and return everything the model saw.
async fn run_turn(access_layer_enabled: bool) -> String {
    let provider = Arc::new(MockChatProvider::echo());
    let mut config = WorkerConfig::for_target(database_url()).with_env_bearer("sk-w7023-team-key");
    config.channel_access_layer_enabled = access_layer_enabled;
    let worker = AgentWorker::new(momo_worker_pool().await, provider.clone(), config);
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.claimed, 1, "this suite's one job was claimed");
    let calls = provider.calls();
    assert_eq!(calls.len(), 1, "the turn reached the model once");
    model_context(&calls[0].messages)
}

fn model_context(messages: &[momo_agent_worker::provider::ChatMessage]) -> String {
    messages
        .iter()
        .map(|message| message.content.as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn saw(context: &str) -> Vec<&'static str> {
    [ALPHA, BRAVO, CHARLIE, TANGO]
        .into_iter()
        .filter(|body| context.contains(body))
        .collect()
}

const ALL: [&str; 4] = [ALPHA, BRAVO, CHARLIE, TANGO];
const CALLS: [&str; 2] = [CHARLIE, TANGO];

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 + bootstrap_roles.sql (#7023)"]
async fn a_tier_narrowed_or_revoked_after_queueing_closes_the_wide_context_7023() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    // ③ — the positive control: the whole snapshot reaches the model.
    settle_residual_worker_jobs(&su).await;
    let seat = seed_seat(&su).await;
    store_history_tier(&su, &seat).await;
    enqueue(&su, &seat).await;
    assert_eq!(saw(&run_turn(true).await), ALL, "③: the whole channel");

    // ③ when queued, ① when the turn runs: only the call threads.
    settle_residual_worker_jobs(&su).await;
    let seat = seed_seat(&su).await;
    store_history_tier(&su, &seat).await;
    enqueue(&su, &seat).await;
    narrow_to_mention_thread(&su, &seat).await;
    assert_eq!(
        saw(&run_turn(false).await),
        CALLS,
        "narrowed after queueing: the model sees the call threads only"
    );

    // ③ when queued, revoked when the turn runs: ① again, whatever the switch says.
    settle_residual_worker_jobs(&su).await;
    let seat = seed_seat(&su).await;
    store_history_tier(&su, &seat).await;
    enqueue(&su, &seat).await;
    revoke(&su, &seat).await;
    assert_eq!(
        saw(&run_turn(false).await),
        CALLS,
        "revoked after queueing: the wide read is closed"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 + bootstrap_roles.sql (#7023)"]
async fn a_seat_with_no_stored_tier_follows_the_access_layer_switch_7023() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    settle_residual_worker_jobs(&su).await;
    let seat = seed_seat(&su).await;
    enqueue(&su, &seat).await;
    assert_eq!(
        saw(&run_turn(false).await),
        ALL,
        "no row, switch off: the context is what it was before the layer"
    );

    settle_residual_worker_jobs(&su).await;
    let seat = seed_seat(&su).await;
    enqueue(&su, &seat).await;
    assert_eq!(
        saw(&run_turn(true).await),
        CALLS,
        "no row, switch on: the seat starts at ①"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 + bootstrap_roles.sql (#7023)"]
async fn the_team_ai_keeps_its_answer_room_7023() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;
    let seat = seed_seat(&su).await;
    store_history_tier(&su, &seat).await;
    narrow_to_mention_thread(&su, &seat).await;
    let ids = |payload: &AgentJobPayload| -> Vec<Uuid> {
        payload
            .recent_messages
            .iter()
            .filter_map(|message| message.message_id)
            .collect()
    };
    let decode = || -> AgentJobPayload {
        serde_json::from_value(job_payload(&seat, Uuid::new_v4())).expect("decode the job")
    };

    // The negative control: the same seat at ① for an ordinary agent.
    let mut payload = decode();
    hold_recent_messages_to_read_floor(&worker_pool, seat.workspace_id, &mut payload, false)
        .await
        .expect("hold");
    assert_eq!(
        ids(&payload),
        seat.messages[2..].to_vec(),
        "① for an ordinary agent"
    );

    sqlx::query(
        "UPDATE workspace SET settings = COALESCE(settings, '{}'::jsonb) \
            || jsonb_build_object('team_ai_agent_member_id', $2::text) WHERE id = $1",
    )
    .bind(seat.workspace_id)
    .bind(seat.agent_id.to_string())
    .execute(&su)
    .await
    .expect("mark the agent as the team AI");
    let mut payload = decode();
    hold_recent_messages_to_read_floor(&worker_pool, seat.workspace_id, &mut payload, false)
        .await
        .expect("hold");
    assert_eq!(
        ids(&payload),
        seat.messages.to_vec(),
        "the team helper keeps the room it answers in"
    );
}

type FloorRow = (Option<String>, Option<chrono::DateTime<chrono::Utc>>, bool);

/// Call the definer as `momo_worker`, inside a tenant transaction for `tenant` (or none).
async fn call_floor(
    pool: &PgPool,
    tenant: Option<Uuid>,
    args: (Uuid, Uuid, Uuid),
) -> Result<FloorRow, String> {
    let sql = "SELECT live_tier, live_approved_at, has_revoked \
                 FROM public.agent_channel_read_floor_for_worker($1, $2, $3)";
    match tenant {
        Some(tenant) => with_tenant_tx(pool, tenant, move |conn| {
            Box::pin(async move {
                sqlx::query_as::<_, FloorRow>(sql)
                    .bind(args.0)
                    .bind(args.1)
                    .bind(args.2)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        })
        .await
        .map_err(|error| format!("{error} / {error:?}")),
        None => sqlx::query_as::<_, FloorRow>(sql)
            .bind(args.0)
            .bind(args.1)
            .bind(args.2)
            .fetch_one(pool)
            .await
            .map_err(|error| format!("{error} / {error:?}")),
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 + bootstrap_roles.sql (#7023)"]
async fn the_worker_reads_the_tier_only_through_the_definer_7023() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;

    // The catalog posture: EXECUTE for the worker only, no table privilege for it.
    let (worker_select, worker_exec, public_exec, app_exec): (bool, bool, bool, bool) =
        sqlx::query_as(
            "SELECT has_table_privilege('momo_worker', 'public.agent_channel_read_grant', 'SELECT'), \
                    has_function_privilege('momo_worker', $1, 'EXECUTE'), \
                    has_function_privilege('public', $1, 'EXECUTE'), \
                    has_function_privilege('momo_app', $1, 'EXECUTE')",
        )
        .bind(FLOOR_FN)
        .fetch_one(&su)
        .await
        .expect("read the privilege posture");
    assert!(!worker_select, "the worker must not SELECT the tier table");
    assert!(worker_exec, "the worker must EXECUTE the definer");
    assert!(!public_exec, "PUBLIC must not EXECUTE the definer");
    assert!(
        !app_exec,
        "momo_app reads the table itself and needs no definer"
    );

    let a = seed_seat(&su).await;
    let b = seed_seat(&su).await;
    store_history_tier(&su, &a).await;
    store_history_tier(&su, &b).await;
    revoke(&su, &b).await;
    store_history_tier(&su, &b).await;

    // The table itself stays shut to the worker, even inside its tenant transaction.
    let direct = with_tenant_tx(&worker_pool, a.workspace_id, |conn| {
        Box::pin(async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM agent_channel_read_grant")
                .fetch_one(&mut *conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .map(|count| count.to_string())
    .map_err(|error| format!("{error} / {error:?}"))
    .expect_err("the worker reading the tier table must be refused");
    assert!(
        direct.contains("permission denied"),
        "refused by privilege, not by chance: {direct}"
    );

    // Positive controls: each workspace reads its own seat.
    let own_a = call_floor(
        &worker_pool,
        Some(a.workspace_id),
        (a.workspace_id, a.channel_id, a.agent_id),
    )
    .await
    .expect("A reads its own seat");
    assert_eq!(
        (own_a.0.as_deref(), own_a.2),
        (Some("history"), false),
        "A's own seat"
    );
    let own_b = call_floor(
        &worker_pool,
        Some(b.workspace_id),
        (b.workspace_id, b.channel_id, b.agent_id),
    )
    .await
    .expect("B reads its own seat");
    assert_eq!(
        (own_b.0.as_deref(), own_b.2),
        (Some("history"), true),
        "B's own seat"
    );

    // A's transaction asking for B's seat under A's id: nothing of B comes back.
    let cross = call_floor(
        &worker_pool,
        Some(a.workspace_id),
        (a.workspace_id, b.channel_id, b.agent_id),
    )
    .await
    .expect("a foreign seat under the own id reads as empty");
    assert_eq!(cross, (None, None, false), "no row of another workspace");

    // A's transaction naming B, or no tenant at all: refused, never an empty (= untiered) answer.
    for (tenant, label) in [
        (Some(a.workspace_id), "A's tx naming B"),
        (None, "no tenant"),
    ] {
        let refused = call_floor(
            &worker_pool,
            tenant,
            (b.workspace_id, b.channel_id, b.agent_id),
        )
        .await
        .expect_err(label);
        assert!(
            refused.contains("requires app.workspace_id"),
            "{label}: refused by the guard: {refused}"
        );
    }
}

// ---------------------------------------------------------------------------
// #7437: pre-publish read-floor re-check (AC 10) + budget-after-floor & zero log/run leak (AC 11)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum MidTurnChange {
    None,
    DowngradeToSinceApproved,
    Revoke,
}

struct MidTurnMutatingProvider {
    su: PgPool,
    seat: (Uuid, Uuid, Uuid, Uuid), // (workspace_id, channel_id, agent_id, human_id)
    change: MidTurnChange,
    reply_text: &'static str,
}

#[async_trait::async_trait]
impl momo_agent_worker::provider::ChatProvider for MidTurnMutatingProvider {
    async fn complete(
        &self,
        _endpoint: &momo_agent_worker::provider::ProviderEndpoint,
        request: &momo_agent_worker::provider::ChatRequest,
    ) -> Result<
        momo_agent_worker::provider::ChatCompletion,
        momo_agent_worker::provider::ProviderError,
    > {
        assert_eq!(
            saw(&model_context(&request.messages)),
            ALL,
            "the model saw the wider history before the grant changed"
        );
        let (ws, ch, agent, human) = self.seat;
        match self.change {
            MidTurnChange::None => {}
            MidTurnChange::DowngradeToSinceApproved => {
                exec(
                    &self.su,
                    "UPDATE agent_channel_read_grant SET tier = 'since_approved' \
                      WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
                        AND revoked_at IS NULL",
                    &[ws, ch, agent],
                )
                .await;
            }
            MidTurnChange::Revoke => {
                exec(
                    &self.su,
                    "UPDATE agent_channel_read_grant \
                        SET revoked_at = GREATEST(clock_timestamp(), approved_at), \
                            revoked_by_member_id = $4 \
                      WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
                        AND revoked_at IS NULL",
                    &[ws, ch, agent, human],
                )
                .await;
            }
        }
        Ok(momo_agent_worker::provider::ChatCompletion {
            text: self.reply_text.to_string(),
            usage: None,
            tool_calls: Vec::new(),
            web_search_requests: 0,
        })
    }

    async fn complete_streaming(
        &self,
        endpoint: &momo_agent_worker::provider::ProviderEndpoint,
        request: &momo_agent_worker::provider::ChatRequest,
        sink: &dyn momo_agent_worker::provider::DeltaSink,
    ) -> Result<
        momo_agent_worker::provider::ChatCompletion,
        momo_agent_worker::provider::ProviderError,
    > {
        let completion = self.complete(endpoint, request).await?;
        sink.text_delta(&completion.text);
        Ok(completion)
    }
}

async fn count_agent_replies_7437(su: &PgPool, seat: &Seat) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3",
    )
    .bind(seat.workspace_id)
    .bind(seat.channel_id)
    .bind(seat.agent_id)
    .fetch_one(su)
    .await
    .expect("count agent replies")
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 + bootstrap_roles.sql (#7437)"]
async fn pre_publish_recheck_withholds_reply_when_tier_downgraded_or_revoked_mid_turn_7437() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    for (label, change, expect_posts, expect_status, expect_err_code) in [
        (
            "③ → ② mid-turn downgrade",
            MidTurnChange::DowngradeToSinceApproved,
            0_i64,
            "cancelled",
            Some("channel_read_tier_narrowed"),
        ),
        (
            "③ → revoked mid-turn",
            MidTurnChange::Revoke,
            0_i64,
            "cancelled",
            Some("channel_read_tier_narrowed"),
        ),
        (
            "③ unchanged (positive control)",
            MidTurnChange::None,
            1_i64,
            "succeeded",
            None,
        ),
    ] {
        settle_residual_worker_jobs(&su).await;
        let seat = seed_seat(&su).await;
        store_history_tier(&su, &seat).await;
        enqueue(&su, &seat).await;

        let provider = Arc::new(MidTurnMutatingProvider {
            su: su.clone(),
            seat: (
                seat.workspace_id,
                seat.channel_id,
                seat.agent_id,
                seat.human_id,
            ),
            change,
            reply_text: "WIDE-CONTEXT-ANSWER-7437",
        });
        let mut config =
            WorkerConfig::for_target(database_url()).with_env_bearer("sk-w7437-team-key");
        config.channel_access_layer_enabled = true;
        let worker = AgentWorker::new(momo_worker_pool().await, provider, config);
        let stats = worker.drain_once().await.expect("drain");
        assert_eq!(stats.claimed, 1, "{label}: job claimed");

        let posted = count_agent_replies_7437(&su, &seat).await;
        assert_eq!(
            posted, expect_posts,
            "{label}: posted reply count must be {expect_posts}"
        );
        let frames: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM outbox \
              WHERE workspace_id = $1 AND partition_key = $2 AND kind = 'broadcast' \
                AND payload->'data'->>'type' = 'message.new'",
        )
        .bind(seat.workspace_id)
        .bind(seat.channel_id)
        .fetch_one(&su)
        .await
        .expect("count message broadcasts in the seeded channel");
        assert_eq!(frames, expect_posts, "{label}: message.new broadcasts");

        let (run_status, err_code): (String, Option<String>) = sqlx::query_as(
            "SELECT status::text, error->>'code' \
               FROM agent_run \
              WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
              ORDER BY created_at DESC LIMIT 1",
        )
        .bind(seat.workspace_id)
        .bind(seat.channel_id)
        .bind(seat.agent_id)
        .fetch_one(&su)
        .await
        .expect("latest run row");
        assert_eq!(run_status, expect_status, "{label}: run status");
        assert_eq!(err_code.as_deref(), expect_err_code, "{label}: error code");
    }
}

#[derive(Clone, Default)]
struct LogCaptureWriter {
    buf: Arc<std::sync::Mutex<Vec<u8>>>,
}

impl std::io::Write for LogCaptureWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.buf.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogCaptureWriter {
    type Writer = Self;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 + bootstrap_roles.sql (#7437)"]
async fn budget_applies_after_read_floor_and_dropped_messages_never_leak_to_logs_or_run_7437() {
    use tracing::instrument::WithSubscriber;

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;

    let seat = seed_seat(&su).await;
    store_history_tier(&su, &seat).await;
    narrow_to_mention_thread(&su, &seat).await;

    // Put 6 long hidden messages (each ~300 chars, ~1,800 chars total) BEFORE the 2 visible call
    // messages (~80 chars total), with a tight budget of 600 chars:
    // if the floor runs BEFORE the budget trim, both visible messages survive intact and
    // `dropped_count` is 0; if budget ran first, hidden rows would eat budget or log counts.
    let mut hidden_ids = Vec::new();
    let mut recent = Vec::new();
    for i in 0..6 {
        let body = format!("HIDDEN-SECRET-BODY-7437-{i}-{}", "X".repeat(260));
        let msg_id = seed_message(
            &su,
            (seat.workspace_id, seat.channel_id, seat.human_id),
            &body,
            None,
        )
        .await;
        hidden_ids.push(msg_id);
        recent.push(json!({
            "message_id": msg_id,
            "author_member_id": seat.human_id,
            "channel_id": seat.channel_id,
            "author_kind": "human",
            "type": "text",
            "author_display": format!("HIDDEN-AUTHOR-7437-{i}"),
            "body": body,
            "seq": (10 + i) as i64,
        }));
    }
    // Two visible messages: the earlier valid call (`seat.messages[2]`) and the trigger (`seat.messages[3]`).
    let visible_a = "VISIBLE-CALLED-LINE-A-7437";
    let visible_b = "VISIBLE-CALLED-LINE-B-7437";
    recent.push(json!({
        "message_id": seat.messages[2],
        "author_member_id": seat.human_id,
        "channel_id": seat.channel_id,
        "author_kind": "human",
        "type": "text",
        "author_display": "VisibleCaller",
        "body": visible_a,
        "seq": 20_i64,
    }));
    recent.push(json!({
        "message_id": seat.messages[3],
        "author_member_id": seat.human_id,
        "channel_id": seat.channel_id,
        "author_kind": "human",
        "type": "text",
        "author_display": "VisibleCaller",
        "body": visible_b,
        "seq": 21_i64,
    }));

    let run_id = with_tenant_tx(&su, seat.workspace_id, {
        let ws = seat.workspace_id;
        let ch = seat.channel_id;
        let agent = seat.agent_id;
        let trigger = seat.messages[3];
        move |conn| {
            Box::pin(async move {
                let created = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: ch,
                        trigger: RunTrigger::Mention {
                            message_id: trigger,
                            agent_member_id: agent,
                        },
                        parent_run_id: None,
                        max_steps: 4,
                        depth: 0,
                        input: json!({"prompt": visible_b}),
                    },
                )
                .await?;
                Ok::<_, momo_db::DbError>(created.id)
            })
        }
    })
    .await
    .expect("create run");

    let mut payload = job_payload(&seat, run_id);
    payload["recent_messages"] = Value::Array(recent);
    payload["prompt"] = json!(visible_b);
    let (ws, agent_id) = (seat.workspace_id, seat.agent_id);
    with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move {
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("enqueue budget job");

    let provider = Arc::new(MockChatProvider::echo());
    let mut config = WorkerConfig::for_target(database_url()).with_env_bearer("sk-w7437-team-key");
    config.channel_access_layer_enabled = true;
    config.max_context_chars = 600;
    let worker = AgentWorker::new(momo_worker_pool().await, provider.clone(), config);

    let capture = LogCaptureWriter::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(capture.clone())
        .with_ansi(false)
        .with_max_level(tracing::Level::DEBUG)
        .finish();
    let stats = worker
        .drain_once()
        .with_subscriber(subscriber)
        .await
        .expect("drain");
    assert_eq!(stats.claimed, 1);

    let calls = provider.calls();
    assert_eq!(calls.len(), 1);
    let model_text: String = calls[0]
        .messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        model_text.contains(visible_a) && model_text.contains(visible_b),
        "both visible messages must survive inside 600-char budget once hidden rows are filtered first: {model_text}"
    );
    assert!(
        !model_text.contains("HIDDEN-SECRET-BODY-7437")
            && !model_text.contains("HIDDEN-AUTHOR-7437"),
        "zero hidden body/author in model context: {model_text}"
    );

    // Logs must carry 0 hidden bodies, 0 hidden authors, and 0 dropped-count noise from hidden rows.
    let logs = String::from_utf8(capture.buf.lock().unwrap().clone()).expect("utf8 logs");
    assert!(
        !logs.contains("HIDDEN-SECRET-BODY-7437"),
        "hidden message body leaked to logs: {logs}"
    );
    assert!(
        !logs.contains("HIDDEN-AUTHOR-7437"),
        "hidden author leaked to logs: {logs}"
    );
    assert!(
        !logs.contains("context window trimmed to budget"),
        "hidden messages must not trigger budget trim count log: {logs}"
    );

    // Run record (`agent_run`) must carry 0 hidden bodies, authors, or hidden counts.
    let (input_txt, output_txt, error_txt): (String, Option<String>, Option<String>) =
        sqlx::query_as(
            "SELECT COALESCE(input::text, ''), output::text, error::text \
               FROM agent_run WHERE workspace_id = $1 AND id = $2",
        )
        .bind(seat.workspace_id)
        .bind(run_id)
        .fetch_one(&su)
        .await
        .expect("fetch agent_run");
    let run_blob = format!(
        "{input_txt}\n{}\n{}",
        output_txt.unwrap_or_default(),
        error_txt.unwrap_or_default()
    );
    assert!(
        !run_blob.contains("HIDDEN-SECRET-BODY-7437") && !run_blob.contains("HIDDEN-AUTHOR-7437"),
        "hidden body/author leaked into agent_run record: {run_blob}"
    );
}
