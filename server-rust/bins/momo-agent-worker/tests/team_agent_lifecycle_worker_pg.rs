//! Isolated PG worker conformance suite for #7658 (AC-3: queued delivery 0, model calls 0,
//! tool/app calls 0 while archived; positive control when active and after restore).
//!
//! Run against an isolated migrated PostgreSQL 18 + pgvector instance:
//! ```text
//! DATABASE_URL=postgres://momo:<pw>@127.0.0.1:<port>/momo_7658 \
//!   cargo test -p momo-agent-worker --test team_agent_lifecycle_worker_pg \
//!     -- --ignored --test-threads=1
//! ```
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `archived_team_agent_delivers_zero_queued_jobs_and_makes_zero_model_calls` | AC #3 (queued delivery 0 · model call 0) | remove `self.agent_archived` check in `AgentWorker::process` |

use std::sync::Arc;

use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger, TEAM_AGENT_ARCHIVED_RUN_CODE};
use momo_agent_worker::provider::MockChatProvider;
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::ProviderConfig;
use momo_test_support::{database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool};
use serde_json::json;
use uuid::Uuid;

async fn reset_pending_jobs(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep residual agent_jobs");
}

async fn enqueue_worker_turn(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    agent: Uuid,
    author: Uuid,
    prompt: &str,
) -> Uuid {
    with_tenant_tx(su, ws, move |conn| {
        let prompt = prompt.to_string();
        Box::pin(async move {
            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Work {
                        channel_id: ch,
                        actor_member_id: author,
                        agent_member_id: agent,
                        client_run_id: Uuid::new_v4(),
                    },
                    parent_run_id: None,
                    max_steps: 4,
                    depth: 0,
                    input: json!({
                        "prompt": prompt,
                        "author_member_id": author.to_string(),
                    }),
                },
            )
            .await?;
            emit_outbox(
                conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &json!({
                    "run_id": run.id.to_string(),
                    "agent_member_id": agent.to_string(),
                    "channel_id": ch.to_string(),
                    "prompt": prompt,
                    "author_member_id": author.to_string(),
                    "model": "gpt-4o-mini",
                    "recent_messages": [],
                }),
                Some(agent),
            )
            .await?;
            Ok(run.id)
        })
    })
    .await
    .expect("enqueue worker turn")
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn archived_team_agent_delivers_zero_queued_jobs_and_makes_zero_model_calls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_pending_jobs(&su).await;
    let worker_pool = momo_worker_pool().await;

    let ws = Uuid::new_v4();
    let slug = format!("w7658-{}", &ws.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(&slug)
        .execute(&su)
        .await
        .unwrap();

    let admin = Uuid::new_v4();
    let admin_handle = format!("admin-{}", &admin.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', 'Admin', $3)",
    )
    .bind(admin)
    .bind(ws)
    .bind(&admin_handle)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'admin'::membership_role)",
    )
    .bind(ws)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();

    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public'::channel_kind, 'general', $3)",
    )
    .bind(ch)
    .bind(ws)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(&su)
        .await
        .unwrap();

    let agent = Uuid::new_v4();
    let agent_handle = format!("workerbot-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', 'WorkerBot', $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(&agent_handle)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, owner_human_id, config, \
            invocation_scope, classification, classification_status, classification_source, classified_at) \
         VALUES ($1, $2, 'gpt-4o-mini', 'https://mock.example/v1', $3, '{}'::jsonb, \
                 'workspace', 'team', 'classified', 'team_registration', now())",
    )
    .bind(agent)
    .bind(ws)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(agent)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member'::membership_role), ($1, $2, $4, 'owner'::membership_role)",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();

    let mock = Arc::new(MockChatProvider::echo());
    let mut config = WorkerConfig::for_target(database_url());
    config.provider = ProviderConfig {
        base_url: "https://mock.example/v1".to_string(),
        bearer: "sk-mock-7658".to_string(),
        ..ProviderConfig::default()
    };
    let worker = AgentWorker::new(worker_pool, mock.clone(), config);

    // 1. Archive the agent and leave a queued job in outbox (simulating a pre-archive queued request).
    sqlx::query(
        "INSERT INTO team_agent_lifecycle \
           (workspace_id, agent_member_id, state, archived_at, archived_by, updated_by) \
         VALUES ($1, $2, 'archived', now(), $3, $3)",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();

    let archived_run_id = enqueue_worker_turn(&su, ws, ch, agent, admin, "should not run").await;
    let stats = worker.drain_once().await.expect("drain archived");
    assert_eq!(stats.claimed, 1);
    assert_eq!(
        mock.calls().len(),
        0,
        "archived team agent must make 0 model calls"
    );

    let (run_status, err_code): (String, Option<String>) = sqlx::query_as(
        "SELECT status::text, error->>'code' FROM agent_run WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(archived_run_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(run_status, "cancelled");
    assert_eq!(err_code.as_deref(), Some(TEAM_AGENT_ARCHIVED_RUN_CODE));

    let agent_msgs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE workspace_id = $1 AND author_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(agent_msgs, 0, "archived team agent must post 0 messages");

    // 2. Positive control: restore the agent -> next turn calls model 1 time and posts 1 message.
    sqlx::query(
        "UPDATE team_agent_lifecycle \
            SET state = 'active', archived_at = NULL, archived_by = NULL, \
                restored_at = now(), restored_by = $3, updated_at = now(), updated_by = $3 \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();

    let restored_run_id = enqueue_worker_turn(&su, ws, ch, agent, admin, "now restored").await;
    let stats = worker.drain_once().await.expect("drain restored");
    assert_eq!(stats.claimed, 1);
    assert_eq!(
        mock.calls().len(),
        1,
        "positive control: restored team agent makes 1 model call"
    );
    let restored_status: String = sqlx::query_scalar(
        "SELECT status::text FROM agent_run WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(restored_run_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(restored_status, "succeeded");
}
