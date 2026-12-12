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
    calls[0]
        .messages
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
