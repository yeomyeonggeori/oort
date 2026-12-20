//! #7415 (ADR-0196 증보 2026-12-14 D28) — per-run context and memory serving numeric stats table
//! (`public.mem_run_stats`): one row per run (including retries), zero content/query/channel-name/
//! withheld/token columns, joined to `usage_ledger` by `run_id`, locked from humans and API roles,
//! best-effort non-blocking writes (one warning on write failure), and 90-day retention sweep.
//!
//! Run against an isolated `pgvector/pgvector:pg18` with migrations + `bootstrap_roles.sql`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test memory_run_stats_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | product line whose break makes it RED |
//! |---|---|
//! | `ac4_schema_has_only_numeric_and_id_columns_and_joins_usage_ledger_by_run_id` | add any text/body/query/channel_name/withheld/token column, weaken RLS/FORCE/ws_isolation, or break the `(workspace_id, run_id)` join to `usage_ledger` |
//! | `ac1_ac2_ac3_known_window_serving_private_tool_and_retry_keep_single_accurate_row` | miscount `window_message_count` / `dropped_turn_count` / `context_chars` / `served_digest_*` / `served_item_*` / `memory_tool_call_count`, skip `record_run_stats_best_effort`, or insert duplicate rows on retry |
//! | `ac5_api_and_humans_cannot_read_or_write_and_operator_query_runs_cleanly` | grant any privilege on `mem_run_stats` or its functions to `momo_app`/`PUBLIC`/`momo_worker`, drop `current_user = 'mem_definer'` from RLS, or break the runbook operator aggregation query |
//! | `ac6_write_failure_does_not_block_reply_and_emits_one_warning` | propagate `serving::record_run_stats` error out of `AgentWorker::process` or omit the warning log |
//! | `ac7_retention_90_days_purges_expired_rows_and_preserves_recent_and_other_workspaces` | break the 90-day cutoff in `mem_purge_expired_run_stats`, leak deletes across workspaces, or break `AgentWorker::purge_expired_run_stats_once` |

use std::io::Write;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use momo_agent::memory as mem;
use momo_agent::memory_items::{self as mem_items, ItemOutcome, NewItem};
use momo_agent::tools::{PrivateToolApprovalMode, ToolCall};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::private_tools::{
    PrivateToolContext, PrivateToolExecutor, PrivateToolOutcome, PrivateToolRegistry,
    PrivateToolSpec,
};
use momo_agent_worker::provider::{ChatProvider, MockChatProvider, ProviderToolCall};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

const PROBE_MEMORY_TOOL: &str = "oort_memory_probe_search";

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

async fn settle_residual_worker_jobs(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND method = ANY($1) AND status IN ('pending', 'processing')",
    )
    .bind(momo_outbox::WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .execute(su)
    .await
    .expect("sweep residual worker agent_jobs");
}

async fn new_workspace(su: &PgPool, prefix: &str) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("{prefix}-{ws}"))
        .execute(su)
        .await
        .expect("workspace");
    ws
}

async fn new_member(su: &PgPool, ws: Uuid, kind: &str, name: &str, ws_role: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(ws_role)
    .execute(su)
    .await
    .expect("workspace_membership");
    id
}

async fn new_agent(su: &PgPool, ws: Uuid, name: &str, owner: Uuid) -> Uuid {
    let agent = new_member(su, ws, "agent", name, "member").await;
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("agent");
    agent
}

async fn new_channel(su: &PgPool, ws: Uuid, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) \
         VALUES ($1, $2, 'private'::channel_kind, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("c7415-{}", &id.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member'::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }
    id
}

async fn grant_team_memory(su: &PgPool, ws: Uuid, agent: Uuid, admin: Uuid) {
    sqlx::query(
        "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
         VALUES ($1, $2, $3, clock_timestamp()) \
         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
           SET granted_by_member_id = EXCLUDED.granted_by_member_id, \
               granted_at = EXCLUDED.granted_at, \
               revoked_by_member_id = NULL, \
               revoked_at = NULL, \
               owner_opted_out = false, \
               updated_at = now()",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("grant team memory");
}

async fn post_in(pool: &PgPool, ws: Uuid, channel: Uuid, author: Uuid, body: &str) -> (Uuid, i64) {
    let body = body.to_string();
    with_tenant_tx(pool, ws, move |conn| {
        Box::pin(async move {
            let sent =
                send_message_in_tx(conn, ws, NewMessage::text(channel, author, body)).await?;
            Ok((sent.message.id, sent.message.seq))
        })
    })
    .await
    .expect("send")
}

async fn write_digest(wp: &PgPool, ws: Uuid, channel: Uuid, author: Uuid, body: &str) -> Uuid {
    let mut evidence: Vec<(Uuid, i64)> = Vec::new();
    for n in 0..3 {
        evidence.push(post_in(wp, ws, channel, author, &format!("정기 배포 기준 근거 {n}")).await);
    }
    let refs: Vec<mem::EvidenceRef> = evidence
        .iter()
        .map(|(id, seq)| mem::EvidenceRef {
            message_id: *id,
            seq: *seq,
            edited_at: None,
        })
        .collect();
    let (from, to) = (evidence.first().unwrap().1, evidence.last().unwrap().1);
    let body = body.to_string();
    let read_at = with_tenant_tx(wp, ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("clock");
    mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id: channel,
                    thread_root_id: None,
                    level: "window",
                    from_seq: from,
                    to_seq: to,
                    body: &body,
                    source_digest_ids: &[],
                    model: "test-model",
                    model_source: "instance_default",
                    evidence: &refs,
                    read_at,
                },
            )
            .await
        })
    })
    .await
    .expect("apply digest")
}

async fn add_item(su: &PgPool, wp: &PgPool, ws: Uuid, digest: Uuid, body: &str) -> Uuid {
    let evidence: Vec<Uuid> = sqlx::query_scalar(
        "SELECT message_id FROM mem_evidence WHERE digest_id = $1 ORDER BY message_id LIMIT 2",
    )
    .bind(digest)
    .fetch_all(su)
    .await
    .expect("digest evidence");
    let item = NewItem {
        kind: "decision",
        body: body.to_string(),
        subject_key: None,
        evidence,
        confidence: 0.85,
        ephemeral: false,
    };
    let outcome = mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move { mem_items::add_item(conn, digest, &item, "test-model").await })
    })
    .await
    .expect("add item");
    match outcome {
        ItemOutcome::Added(id) => id,
        other => panic!("expected added item, got {other:?}"),
    }
}

struct StubMemoryTool;

#[async_trait]
impl PrivateToolExecutor for StubMemoryTool {
    async fn execute(
        &self,
        _context: &PrivateToolContext,
        _call: &ToolCall,
    ) -> Result<PrivateToolOutcome, momo_db::DbError> {
        Ok(PrivateToolOutcome::Ok(
            "기억 도구 결과 표본(내부 비공개)".to_string(),
        ))
    }
}

fn probe_private_registry() -> PrivateToolRegistry {
    let mut registry = PrivateToolRegistry::with_allowed_names_for_tests(&[PROBE_MEMORY_TOOL]);
    registry
        .register(
            PrivateToolSpec {
                name: PROBE_MEMORY_TOOL,
                description: "Probe memory tool used by #7415 run stats tests.",
                parameters: json!({
                    "type": "object",
                    "properties": {"query": {"type": "string"}},
                    "required": ["query"],
                    "additionalProperties": false
                }),
                approval_mode: PrivateToolApprovalMode::NoApproval,
            },
            Arc::new(StubMemoryTool),
        )
        .expect("register probe tool");
    registry
}

fn worker_config(max_context_chars: usize) -> WorkerConfig {
    let mut cfg =
        WorkerConfig::for_target(database_url()).with_env_bearer("sk-conformance-7415-stats");
    cfg.claim_batch_size = 10;
    cfg.utc_offset_minutes = 0;
    cfg.max_context_chars = max_context_chars;
    cfg.memory.serve_enabled = true;
    cfg.memory.serve_items = true;
    cfg.memory.embed_enabled = false;
    cfg
}

#[derive(Debug, Clone)]
struct StatsRow {
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    window_message_count: i32,
    dropped_turn_count: i32,
    context_chars: i32,
    served_digest_count: i32,
    served_digest_chars: i32,
    served_item_count: i32,
    served_item_chars: i32,
    memory_tool_call_count: i32,
}

async fn fetch_stats_row(su: &PgPool, ws: Uuid, run_id: Uuid) -> Option<StatsRow> {
    let row = sqlx::query(
        "SELECT workspace_id, run_id, agent_member_id, \
                window_message_count, dropped_turn_count, context_chars, \
                served_digest_count, served_digest_chars, \
                served_item_count, served_item_chars, \
                memory_tool_call_count \
           FROM public.mem_run_stats \
          WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(ws)
    .bind(run_id)
    .fetch_optional(su)
    .await
    .expect("query mem_run_stats");
    row.map(|r| StatsRow {
        workspace_id: r.get("workspace_id"),
        run_id: r.get("run_id"),
        agent_member_id: r.get("agent_member_id"),
        window_message_count: r.get("window_message_count"),
        dropped_turn_count: r.get("dropped_turn_count"),
        context_chars: r.get("context_chars"),
        served_digest_count: r.get("served_digest_count"),
        served_digest_chars: r.get("served_digest_chars"),
        served_item_count: r.get("served_item_count"),
        served_item_chars: r.get("served_item_chars"),
        memory_tool_call_count: r.get("memory_tool_call_count"),
    })
}

/// Shared byte buffer `MakeWriter` so AC6 can assert exact WARN log emission under a scoped
/// tracing subscriber without adding global state.
#[derive(Clone, Default)]
struct BufferWriter(Arc<Mutex<Vec<u8>>>);

struct BufferGuard(Arc<Mutex<Vec<u8>>>);

impl Write for BufferGuard {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("log buffer").extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for BufferWriter {
    type Writer = BufferGuard;

    fn make_writer(&'a self) -> Self::Writer {
        BufferGuard(self.0.clone())
    }
}

impl BufferWriter {
    fn contents(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().expect("log buffer")).into_owned()
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB + bootstrap_roles.sql"]
async fn ac4_schema_has_only_numeric_and_id_columns_and_joins_usage_ledger_by_run_id() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;

    let columns: Vec<(String, String)> = sqlx::query_as(
        "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod)::text \
           FROM pg_attribute a \
           JOIN pg_class c ON c.oid = a.attrelid \
           JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' \
            AND c.relname = 'mem_run_stats' \
            AND a.attnum > 0 \
            AND NOT a.attisdropped \
          ORDER BY a.attnum",
    )
    .fetch_all(&su)
    .await
    .expect("mem_run_stats columns");

    let expected: Vec<(&str, &str)> = vec![
        ("workspace_id", "uuid"),
        ("run_id", "uuid"),
        ("agent_member_id", "uuid"),
        ("window_message_count", "integer"),
        ("dropped_turn_count", "integer"),
        ("context_chars", "integer"),
        ("served_digest_count", "integer"),
        ("served_digest_chars", "integer"),
        ("served_item_count", "integer"),
        ("served_item_chars", "integer"),
        ("memory_tool_call_count", "integer"),
        ("recorded_at", "timestamp with time zone"),
    ];
    assert_eq!(
        columns
            .iter()
            .map(|(n, t)| (n.as_str(), t.as_str()))
            .collect::<Vec<_>>(),
        expected,
        "mem_run_stats must carry strictly id/timestamp/integer count columns"
    );

    // Zero text/json/bytea columns and zero forbidden names (body/query/channel_name/withheld/token).
    for (name, ty) in &columns {
        assert!(
            matches!(ty.as_str(), "uuid" | "integer" | "timestamp with time zone"),
            "unexpected column type {name}: {ty}"
        );
        // 열 이름을 `_` 토큰으로 나눠 대조한다(`context_chars`가 `text`에 걸리는 부분 문자열 오탐 방지).
        let lower = name.to_ascii_lowercase();
        let tokens: Vec<&str> = lower.split('_').collect();
        for forbidden in [
            "body",
            "content",
            "text",
            "prompt",
            "query",
            "search",
            "channel_name",
            "channel_title",
            "withheld",
            "hidden",
            "suppressed",
            "token",
            "cost",
        ] {
            let hit = if forbidden.contains('_') {
                lower.contains(forbidden)
            } else {
                tokens.contains(&forbidden)
            };
            assert!(!hit, "forbidden column `{name}` matches `{forbidden}`");
        }
    }

    // RLS ENABLE + FORCE + single ws_isolation policy.
    let (rls_on, rls_force): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity \
           FROM pg_class \
          WHERE oid = 'public.mem_run_stats'::regclass",
    )
    .fetch_one(&su)
    .await
    .expect("rls flags");
    assert!(rls_on && rls_force, "mem_run_stats must have FORCE RLS");

    let policies: Vec<String> = sqlx::query_scalar(
        "SELECT polname::text FROM pg_policy \
          WHERE polrelid = 'public.mem_run_stats'::regclass ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("policies");
    assert_eq!(policies, vec!["ws_isolation".to_string()]);

    // Join with usage_ledger via (workspace_id, run_id) without duplicating tokens.
    let ws = new_workspace(&su, "w7415-ac4").await;
    let owner = new_member(&su, ws, "human", "관리자", "owner").await;
    let agent = new_agent(&su, ws, "도우미", owner).await;
    let ch = new_channel(&su, ws, &[owner, agent]).await;
    let (msg_id, _) = post_in(&wp, ws, ch, owner, "질문").await;
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run_id)
    .bind(ws)
    .bind(agent)
    .bind(ch)
    .bind(msg_id)
    .execute(&su)
    .await
    .expect("agent_run");
    sqlx::query(
        "INSERT INTO usage_ledger (workspace_id, run_id, agent_member_id, channel_id, model, prompt_tokens, completion_tokens) \
         VALUES ($1, $2, $3, $4, 'hermes-agent', 321, 99)",
    )
    .bind(ws)
    .bind(run_id)
    .bind(agent)
    .bind(ch)
    .execute(&su)
    .await
    .expect("usage_ledger");

    let sample = mem::RunContextStats::from_counts(9, 3, 1_400, 1, 440, 2, 510, 1);
    mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move { mem::record_run_stats(conn, run_id, &sample).await })
    })
    .await
    .expect("record stats");

    let joined: (i32, i32, i64, i64) = sqlx::query_as(
        "SELECT s.context_chars, s.memory_tool_call_count, \
                COALESCE(SUM(u.prompt_tokens), 0)::bigint, \
                COALESCE(SUM(u.completion_tokens), 0)::bigint \
           FROM public.mem_run_stats s \
           LEFT JOIN public.usage_ledger u \
             ON u.workspace_id = s.workspace_id AND u.run_id = s.run_id \
          WHERE s.workspace_id = $1 AND s.run_id = $2 \
          GROUP BY s.context_chars, s.memory_tool_call_count",
    )
    .bind(ws)
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("join usage_ledger");
    assert_eq!(joined, (1_400, 1, 321, 99));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB + bootstrap_roles.sql"]
async fn ac1_ac2_ac3_known_window_serving_private_tool_and_retry_keep_single_accurate_row() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    let ws = new_workspace(&su, "w7415-ac123").await;
    let owner = new_member(&su, ws, "human", "관리자", "owner").await;
    let agent = new_agent(&su, ws, "기억도우미", owner).await;
    grant_team_memory(&su, ws, agent, owner).await;
    let ch = new_channel(&su, ws, &[owner, agent]).await;

    // Seed 1 digest (220-char body) and 2 items (90 + 90 = 180-char bodies) matching the trigger query.
    let digest_body = format!("배포일정요약{}", "가".repeat(214));
    assert_eq!(digest_body.chars().count(), 220);
    let digest_id = write_digest(&wp, ws, ch, owner, &digest_body).await;

    let item1_body = format!("배포일정결정첫째{}", "나".repeat(82));
    let item2_body = format!("배포일정결정둘째{}", "다".repeat(82));
    assert_eq!(item1_body.chars().count(), 90);
    assert_eq!(item2_body.chars().count(), 90);
    let _item1 = add_item(&su, &wp, ws, digest_id, &item1_body).await;
    let _item2 = add_item(&su, &wp, ws, digest_id, &item2_body).await;

    // Build a known window of 12 recent messages (11 history messages + 1 trigger message), each
    // with a uniform 20-char body and empty display name so every turn is strictly 20 chars.
    // With `max_context_chars = 180`, exactly 9 turns remain in the window and 3 oldest turns drop.
    let mut recent_messages = Vec::with_capacity(12);
    for idx in 1..=11usize {
        let body = format!("hist-{idx:02}-abcdefghijkl");
        assert_eq!(body.chars().count(), 20);
        let (mid, seq) = post_in(&wp, ws, ch, owner, &body).await;
        recent_messages.push(json!({
            "message_id": mid,
            "channel_id": ch,
            "seq": seq,
            "author_member_id": owner,
            "author_kind": "human",
            "author_display": "",
            "type": "text",
            "body": body,
        }));
    }
    let trigger_body = "배포일정결정 알려줘0123456789";
    assert_eq!(trigger_body.chars().count(), 20);

    let run_id = with_tenant_tx(&wp, ws, move |conn| {
        let mut recent = recent_messages;
        let body = trigger_body.to_string();
        Box::pin(async move {
            let trigger =
                send_message_in_tx(conn, ws, NewMessage::text(ch, owner, body.clone())).await?;
            recent.push(json!({
                "message_id": trigger.message.id,
                "channel_id": ch,
                "seq": trigger.message.seq,
                "author_member_id": owner,
                "author_kind": "human",
                "author_display": "",
                "type": "text",
                "body": body,
            }));
            assert_eq!(recent.len(), 12);

            let created = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: trigger.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": body
                    }),
                },
            )
            .await?;

            let payload = json!({
                "run_id": created.id,
                "workspace_id": ws,
                "channel_id": ch,
                "agent_member_id": agent,
                "author_member_id": owner,
                "trigger_message_id": trigger.message.id,
                "trigger_message_seq": trigger.message.seq,
                "model": "hermes-agent",
                "prompt": body,
                "recent_messages": recent,
                "enabled_tools": [PROBE_MEMORY_TOOL],
                "max_output_tokens": 256,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(created.id)
        })
    })
    .await
    .expect("enqueue mention turn");

    // Provider issues 2 private memory tool calls, then emits the final answer.
    let provider = Arc::new(MockChatProvider::echo().with_tool_calls([
        vec![ProviderToolCall {
            id: "call-1".to_string(),
            name: PROBE_MEMORY_TOOL.to_string(),
            arguments: json!({"query": "배포일정"}).to_string(),
        }],
        vec![ProviderToolCall {
            id: "call-2".to_string(),
            name: PROBE_MEMORY_TOOL.to_string(),
            arguments: json!({"query": "결정"}).to_string(),
        }],
        vec![],
    ]));

    let worker = AgentWorker::new(
        wp.clone(),
        provider.clone() as Arc<dyn ChatProvider>,
        worker_config(180),
    )
    .with_private_tools(probe_private_registry());

    let drained = worker.drain_to_empty().await;
    assert_eq!(drained.answered, 1, "run must answer cleanly");

    let calls = provider.calls();
    assert_eq!(calls.len(), 3, "2 private tool turns + 1 final answer turn");
    let initial_request_chars: usize = calls[0]
        .messages
        .iter()
        .map(|m| m.content.chars().count())
        .sum();

    // Cross-check against the committed mem_serving receipt.
    let (receipt_digests, receipt_items, receipt_used_chars): (Vec<Uuid>, Vec<Uuid>, i32) =
        sqlx::query_as(
            "SELECT digest_ids, item_ids, used_chars \
               FROM public.mem_serving \
              WHERE workspace_id = $1 AND run_id = $2",
        )
        .bind(ws)
        .bind(run_id)
        .fetch_one(&su)
        .await
        .expect("mem_serving row");
    assert_eq!(receipt_digests.len(), 1, "1 digest served");
    assert_eq!(receipt_items.len(), 2, "2 items served");

    let row_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM public.mem_run_stats WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(ws)
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("row count");
    assert_eq!(row_count, 1, "strictly one stats row per run");

    let stats = fetch_stats_row(&su, ws, run_id)
        .await
        .expect("stats row exists");
    assert_eq!(stats.workspace_id, ws);
    assert_eq!(stats.run_id, run_id);
    assert_eq!(stats.agent_member_id, agent);
    assert_eq!(stats.window_message_count, 9, "12 messages minus 3 trimmed");
    assert_eq!(stats.dropped_turn_count, 3, "3 oldest turns trimmed");
    assert_eq!(
        stats.context_chars,
        i32::try_from(initial_request_chars).unwrap(),
        "context_chars matches the exact assembled context sent on turn 0"
    );
    assert_eq!(stats.served_digest_count, 1);
    assert!(
        stats.served_digest_chars > 220,
        "served_digest_chars includes frame + 220-char digest body"
    );
    assert_eq!(stats.served_item_count, 2);
    assert!(
        stats.served_item_chars > 180,
        "served_item_chars includes frame + 180-char item bodies"
    );
    assert_eq!(
        stats.served_digest_chars + stats.served_item_chars,
        receipt_used_chars,
        "digest + item chars reconcile exactly with mem_serving.used_chars"
    );
    assert_eq!(
        stats.memory_tool_call_count, 2,
        "private memory tool executions counted accurately"
    );

    // Retry for the same run_id updates in place and keeps strictly 1 row.
    let retry_stats = mem::RunContextStats::from_counts(9, 3, 1_555, 1, 450, 2, 520, 3);
    mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move { mem::record_run_stats(conn, run_id, &retry_stats).await })
    })
    .await
    .expect("retry upsert");

    let after_retry_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM public.mem_run_stats WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(ws)
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("retry row count");
    assert_eq!(after_retry_count, 1, "retry still leaves strictly one row");

    let updated = fetch_stats_row(&su, ws, run_id).await.expect("updated row");
    assert_eq!(updated.context_chars, 1_555);
    assert_eq!(updated.memory_tool_call_count, 3);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB + bootstrap_roles.sql"]
async fn ac5_api_and_humans_cannot_read_or_write_and_operator_query_runs_cleanly() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;

    let ws = new_workspace(&su, "w7415-ac5").await;
    let owner = new_member(&su, ws, "human", "오너", "owner").await;
    let member = new_member(&su, ws, "human", "멤버", "member").await;
    let agent1 = new_agent(&su, ws, "에이전트1", owner).await;
    let agent2 = new_agent(&su, ws, "에이전트2", owner).await;
    let ch = new_channel(&su, ws, &[owner, member, agent1, agent2]).await;
    let (msg_id, _) = post_in(&wp, ws, ch, owner, "질문").await;

    // Seed 3 runs across 2 agents + usage_ledger rows.
    let mut runs = Vec::new();
    for (agent, ctx_chars, dropped, digest_c, digest_ch, item_c, item_ch, tool_c, pt, ct) in [
        (agent1, 1000, 0, 1, 420, 1, 310, 0, 200, 50),
        (agent1, 2000, 4, 1, 440, 2, 520, 2, 500, 100),
        (agent2, 1500, 2, 0, 0, 1, 300, 1, 350, 75),
    ] {
        let run_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(run_id)
        .bind(ws)
        .bind(agent)
        .bind(ch)
        .bind(msg_id)
        .execute(&su)
        .await
        .expect("agent_run");
        sqlx::query(
            "INSERT INTO usage_ledger (workspace_id, run_id, agent_member_id, channel_id, model, prompt_tokens, completion_tokens) \
             VALUES ($1, $2, $3, $4, 'hermes-agent', $5, $6)",
        )
        .bind(ws)
        .bind(run_id)
        .bind(agent)
        .bind(ch)
        .bind(pt)
        .bind(ct)
        .execute(&su)
        .await
        .expect("usage_ledger");
        let stats = mem::RunContextStats::from_counts(
            10, dropped, ctx_chars, digest_c, digest_ch, item_c, item_ch, tool_c,
        );
        mem::with_memory_tx(&wp, ws, move |conn| {
            Box::pin(async move { mem::record_run_stats(conn, run_id, &stats).await })
        })
        .await
        .expect("record stats");
        runs.push(run_id);
    }

    // Negative controls: no runtime role, momo_memory, or PUBLIC holds any privilege on mem_run_stats.
    for role in [
        "public",
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_memory",
    ] {
        let exists: bool = if role == "public" {
            true
        } else {
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(&su)
                .await
                .unwrap()
        };
        if !exists {
            continue;
        }
        for priv_name in ["SELECT", "INSERT", "UPDATE", "DELETE"] {
            let has: bool =
                sqlx::query_scalar("SELECT has_table_privilege($1, 'public.mem_run_stats', $2)")
                    .bind(role)
                    .bind(priv_name)
                    .fetch_one(&su)
                    .await
                    .expect("table privilege");
            assert!(!has, "{role} must not hold {priv_name} on mem_run_stats");
        }
    }

    // Negative control: API role (even with owner/member GUCs) gets 42501 on SELECT and function calls.
    for viewer in [Some(owner), Some(member), None] {
        let mut tx = app.begin().await.expect("app tx");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        if let Some(m) = viewer {
            sqlx::query("SELECT set_config('app.member_id', $1, true)")
                .bind(m.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        let err = sqlx::query("SELECT count(*) FROM public.mem_run_stats")
            .fetch_one(&mut *tx)
            .await
            .expect_err("momo_app SELECT must fail with 42501");
        assert_eq!(
            err.as_database_error().and_then(|e| e.code()).as_deref(),
            Some("42501")
        );
        tx.rollback().await.unwrap();
    }

    // Negative control: worker-only functions are closed to momo_app and PUBLIC.
    for sig in [
        "public.mem_record_run_stats(uuid,integer,integer,integer,integer,integer,integer,integer,integer)",
        "public.mem_purge_expired_run_stats(integer,integer)",
    ] {
        for role in ["public", "momo_app", "momo_worker", "momo_relay", "momo_notifier"] {
            let has: bool =
                sqlx::query_scalar("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')")
                    .bind(role)
                    .bind(sig)
                    .fetch_one(&su)
                    .await
                    .unwrap();
            assert!(!has, "{role} must not execute {sig}");
        }
        let mem_can: bool = sqlx::query_scalar(
            "SELECT has_function_privilege('momo_memory', $1::regprocedure, 'EXECUTE')",
        )
        .bind(sig)
        .fetch_one(&su)
        .await
        .unwrap();
        assert!(mem_can, "momo_memory must execute {sig}");
    }

    // Defense-in-depth RLS test: even if SELECT were temporarily granted to momo_app inside a
    // rolled-back tx, ws_isolation (`current_user = 'mem_definer'`) still returns 0 rows.
    {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("GRANT SELECT ON TABLE public.mem_run_stats TO momo_app")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SET LOCAL ROLE momo_app")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let visible: i64 = sqlx::query_scalar("SELECT count(*) FROM public.mem_run_stats")
            .fetch_one(&mut *tx)
            .await
            .expect("rls query");
        assert_eq!(
            visible, 0,
            "RLS must hide all rows from momo_app even if SELECT grant is opened"
        );
        tx.rollback().await.unwrap();
    }

    // Positive control: run the exact operator aggregation query documented in the runbook.
    let agg_rows = sqlx::query(
        "WITH run_tokens AS ( \
           SELECT workspace_id, run_id, \
                  SUM(prompt_tokens)::bigint AS prompt_tokens, \
                  SUM(completion_tokens)::bigint AS completion_tokens \
             FROM public.usage_ledger \
            WHERE workspace_id = $1 \
            GROUP BY workspace_id, run_id \
         ) \
         SELECT s.agent_member_id, \
                COUNT(*)::bigint AS runs, \
                COUNT(*) FILTER (WHERE s.dropped_turn_count > 0)::bigint AS trimmed_runs, \
                SUM(s.window_message_count)::bigint AS sum_window_messages, \
                SUM(s.dropped_turn_count)::bigint AS sum_dropped_turns, \
                SUM(s.context_chars)::bigint AS sum_context_chars, \
                SUM(s.served_digest_count)::bigint AS sum_served_digests, \
                SUM(s.served_digest_chars)::bigint AS sum_served_digest_chars, \
                SUM(s.served_item_count)::bigint AS sum_served_items, \
                SUM(s.served_item_chars)::bigint AS sum_served_item_chars, \
                SUM(s.memory_tool_call_count)::bigint AS sum_memory_tool_calls, \
                percentile_cont(0.50) WITHIN GROUP (ORDER BY s.context_chars) AS p50_context_chars, \
                percentile_cont(0.95) WITHIN GROUP (ORDER BY s.context_chars) AS p95_context_chars, \
                MAX(s.context_chars)::bigint AS max_context_chars, \
                percentile_cont(0.95) WITHIN GROUP (ORDER BY s.dropped_turn_count) AS p95_dropped_turns, \
                COALESCE(SUM(t.prompt_tokens), 0)::bigint AS sum_prompt_tokens, \
                COALESCE(SUM(t.completion_tokens), 0)::bigint AS sum_completion_tokens \
           FROM public.mem_run_stats s \
           LEFT JOIN run_tokens t \
             ON t.workspace_id = s.workspace_id AND t.run_id = s.run_id \
          WHERE s.workspace_id = $1 \
            AND s.recorded_at >= now() - interval '7 days' \
          GROUP BY s.agent_member_id \
          ORDER BY runs DESC, s.agent_member_id",
    )
    .bind(ws)
    .fetch_all(&su)
    .await
    .expect("operator query");

    assert_eq!(agg_rows.len(), 2);
    let r0 = &agg_rows[0];
    assert_eq!(r0.get::<Uuid, _>("agent_member_id"), agent1);
    assert_eq!(r0.get::<i64, _>("runs"), 2);
    assert_eq!(r0.get::<i64, _>("trimmed_runs"), 1);
    assert_eq!(r0.get::<i64, _>("sum_dropped_turns"), 4);
    assert_eq!(r0.get::<i64, _>("sum_context_chars"), 3_000);
    assert_eq!(r0.get::<i64, _>("sum_served_digests"), 2);
    assert_eq!(r0.get::<i64, _>("sum_served_digest_chars"), 860);
    assert_eq!(r0.get::<i64, _>("sum_served_items"), 3);
    assert_eq!(r0.get::<i64, _>("sum_served_item_chars"), 830);
    assert_eq!(r0.get::<i64, _>("sum_memory_tool_calls"), 2);
    assert_eq!(r0.get::<f64, _>("p50_context_chars"), 1500.0);
    assert_eq!(r0.get::<i64, _>("max_context_chars"), 2000);
    assert_eq!(r0.get::<i64, _>("sum_prompt_tokens"), 700);
    assert_eq!(r0.get::<i64, _>("sum_completion_tokens"), 150);
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB + bootstrap_roles.sql"]
async fn ac6_write_failure_does_not_block_reply_and_emits_one_warning() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    let ws = new_workspace(&su, "w7415-ac6").await;
    let owner = new_member(&su, ws, "human", "관리자", "owner").await;
    let agent = new_agent(&su, ws, "도우미", owner).await;
    let ch = new_channel(&su, ws, &[owner, agent]).await;

    let secret_prompt = "기밀질문-7415-NEVER-LOG-BODY";
    let run_id = with_tenant_tx(&wp, ws, move |conn| {
        let body = secret_prompt.to_string();
        Box::pin(async move {
            let trigger =
                send_message_in_tx(conn, ws, NewMessage::text(ch, owner, body.clone())).await?;
            let created = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: trigger.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": body
                    }),
                },
            )
            .await?;
            let payload = json!({
                "run_id": created.id,
                "workspace_id": ws,
                "channel_id": ch,
                "agent_member_id": agent,
                "author_member_id": owner,
                "trigger_message_id": trigger.message.id,
                "trigger_message_seq": trigger.message.seq,
                "model": "hermes-agent",
                "prompt": body,
                "recent_messages": [{
                    "message_id": trigger.message.id,
                    "channel_id": ch,
                    "seq": trigger.message.seq,
                    "author_member_id": owner,
                    "author_kind": "human",
                    "author_display": "관리자",
                    "type": "text",
                    "body": body,
                }],
                "max_output_tokens": 256,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(created.id)
        })
    })
    .await
    .expect("enqueue turn");

    // Inject a real DB write failure on public.mem_run_stats via a temporary trigger.
    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION public.mem_run_stats_test_fault_7415() \
         RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN \
           RAISE EXCEPTION 'injected mem_run_stats write failure (#7415)' USING ERRCODE = 'P0001'; \
         END $$; \
         DROP TRIGGER IF EXISTS mem_run_stats_test_fault_7415_trg ON public.mem_run_stats; \
         CREATE TRIGGER mem_run_stats_test_fault_7415_trg \
           BEFORE INSERT OR UPDATE ON public.mem_run_stats \
           FOR EACH ROW EXECUTE FUNCTION public.mem_run_stats_test_fault_7415();",
    )
    .execute(&su)
    .await
    .expect("install fault trigger");

    let logs = BufferWriter::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(logs.clone())
        .with_max_level(tracing::Level::WARN)
        .with_ansi(false)
        .finish();

    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(
        wp.clone(),
        provider as Arc<dyn ChatProvider>,
        worker_config(4_000),
    );

    let drained = {
        let _sub_guard = tracing::subscriber::set_default(subscriber);
        worker.drain_to_empty().await
    };

    // Always remove the injected fault before assertions so a failing assert never poisons the DB.
    sqlx::raw_sql(
        "DROP TRIGGER IF EXISTS mem_run_stats_test_fault_7415_trg ON public.mem_run_stats; \
         DROP FUNCTION IF EXISTS public.mem_run_stats_test_fault_7415();",
    )
    .execute(&su)
    .await
    .expect("remove fault trigger");

    assert_eq!(
        drained.answered, 1,
        "write failure must never block the reply"
    );

    let status: String = sqlx::query_scalar(
        "SELECT status::text FROM public.agent_run WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("run status");
    assert_eq!(status, "succeeded");

    let reply_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM public.message \
          WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .fetch_one(&su)
    .await
    .expect("reply message");
    assert_eq!(reply_count, 1, "agent reply must be committed to channel");

    assert!(
        fetch_stats_row(&su, ws, run_id).await.is_none(),
        "fault trigger must have actually blocked the stats write"
    );

    let captured = logs.contents();
    let warn_lines: Vec<&str> = captured
        .lines()
        .filter(|line| line.contains("memory run stats write failed; reply continues"))
        .collect();
    assert_eq!(
        warn_lines.len(),
        1,
        "expected exactly one warning line, got logs:\n{captured}"
    );
    assert!(
        warn_lines[0].contains(&run_id.to_string()),
        "warning must identify run_id: {}",
        warn_lines[0]
    );
    assert!(
        !captured.contains(secret_prompt),
        "warning logs must never contain message bodies"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB + bootstrap_roles.sql"]
async fn ac7_retention_90_days_purges_expired_rows_and_preserves_recent_and_other_workspaces() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;

    let ws_a = new_workspace(&su, "w7415-ac7-a").await;
    let owner_a = new_member(&su, ws_a, "human", "관리자A", "owner").await;
    let agent_a = new_agent(&su, ws_a, "도우미A", owner_a).await;
    let ch_a = new_channel(&su, ws_a, &[owner_a, agent_a]).await;
    let (msg_a, _) = post_in(&wp, ws_a, ch_a, owner_a, "질문A").await;

    let ws_b = new_workspace(&su, "w7415-ac7-b").await;
    let owner_b = new_member(&su, ws_b, "human", "관리자B", "owner").await;
    let agent_b = new_agent(&su, ws_b, "도우미B", owner_b).await;
    let ch_b = new_channel(&su, ws_b, &[owner_b, agent_b]).await;
    let (msg_b, _) = post_in(&wp, ws_b, ch_b, owner_b, "질문B").await;

    let seed_with_age = |ws: Uuid, agent: Uuid, ch: Uuid, msg: Uuid, age_expr: &'static str| {
        let su = su.clone();
        let wp = wp.clone();
        async move {
            let run_id = Uuid::new_v4();
            sqlx::query(
                "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(run_id)
            .bind(ws)
            .bind(agent)
            .bind(ch)
            .bind(msg)
            .execute(&su)
            .await
            .expect("agent_run");
            let stats = mem::RunContextStats::from_counts(5, 0, 500, 0, 0, 0, 0, 0);
            mem::with_memory_tx(&wp, ws, move |conn| {
                Box::pin(async move { mem::record_run_stats(conn, run_id, &stats).await })
            })
            .await
            .expect("record stats");
            sqlx::query(&format!(
                "UPDATE public.mem_run_stats SET recorded_at = now() - interval '{age_expr}' \
                  WHERE workspace_id = $1 AND run_id = $2"
            ))
            .bind(ws)
            .bind(run_id)
            .execute(&su)
            .await
            .expect("age recorded_at");
            run_id
        }
    };

    let expired_91d = seed_with_age(ws_a, agent_a, ch_a, msg_a, "91 days").await;
    let expired_90d_1h = seed_with_age(ws_a, agent_a, ch_a, msg_a, "90 days 1 hour").await;
    let fresh_89d = seed_with_age(ws_a, agent_a, ch_a, msg_a, "89 days").await;
    let other_ws_95d = seed_with_age(ws_b, agent_b, ch_b, msg_b, "95 days").await;

    // Invalid retention_days (< 1) fails closed with 22023.
    let bad = mem::with_memory_tx(&wp, ws_a, |conn| {
        Box::pin(async move { mem::purge_expired_run_stats(conn, 0, 100).await })
    })
    .await
    .expect_err("retention_days=0 must be rejected");
    assert_eq!(mem::sqlstate(&bad).as_deref(), Some("22023"));

    // Workspace-scoped purge deletes only ws_a rows older than 90 days; ws_b is untouched.
    let deleted_a = mem::with_memory_tx(&wp, ws_a, |conn| {
        Box::pin(async move {
            mem::purge_expired_run_stats(conn, mem::RUN_STATS_RETENTION_DAYS, 1000).await
        })
    })
    .await
    .expect("purge ws_a");
    assert_eq!(deleted_a, 2);
    assert!(fetch_stats_row(&su, ws_a, expired_91d).await.is_none());
    assert!(fetch_stats_row(&su, ws_a, expired_90d_1h).await.is_none());
    assert!(fetch_stats_row(&su, ws_a, fresh_89d).await.is_some());
    assert!(
        fetch_stats_row(&su, ws_b, other_ws_95d).await.is_some(),
        "workspace A purge must not touch workspace B"
    );

    // Worker-level retention sweep purges remaining expired rows across workspaces (ws_b) while
    // keeping ws_a's 89-day row intact.
    let worker = AgentWorker::new(
        wp.clone(),
        Arc::new(MockChatProvider::echo()) as Arc<dyn ChatProvider>,
        worker_config(4_000),
    );
    let swept = worker
        .purge_expired_run_stats_once()
        .await
        .expect("worker retention sweep");
    assert!(swept >= 1, "ws_b 95-day row must be purged by worker sweep");
    assert!(fetch_stats_row(&su, ws_b, other_ws_95d).await.is_none());
    assert!(fetch_stats_row(&su, ws_a, fresh_89d).await.is_some());
}
