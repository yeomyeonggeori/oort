//! #7394 — Shared verdict gate for built-in memory read tools (search · read · topics).
//!
//! Grounded in:
//! * `docs/adr/0196-team-memory-v2.md` 증보 2026-12-02 (Accepted)
//! * `docs/adr/0229-who-can-do-what.md` D2 · D3 (R55 · R56 · R57)
//!
//! Runs against an isolated PostgreSQL instance with migrations (including
//! `*_mem_run_read_tools_gate.sql`) and `bootstrap_roles.sql` applied:
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test memory_read_tools_gate_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use momo_agent::memory as mem;
use momo_agent::memory_items::{self as mem_items, ItemOutcome, NewItem};
use momo_agent::{
    create_agent_run_in_tx, evaluate_memory_read_tools_gate, MemoryOperatorSwitches,
    MemoryReadToolVerdictCode, NewAgentRun, PrivateToolApprovalMode, RunTrigger, ToolCall,
    WelcomeKind,
};
use momo_agent_worker::private_tools::{
    PrivateToolCallDisposition, PrivateToolContext, PrivateToolExecutor, PrivateToolGate,
    PrivateToolOutcome, PrivateToolRegistry, PrivateToolSpec,
};
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, MockChatProvider, ProviderEndpoint,
    ProviderError, ProviderToolCall,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, DbError, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{upsert_agent_pin, PinKind};
use momo_test_support::{
    database_url, ensure_schema_and_roles, grant_agent_team_memory, momo_app_pool,
    momo_worker_pool, superuser_pool, test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

const PROBE_SEARCH: &str = "oort_memory_probe_search";
const PROBE_READ: &str = "oort_memory_probe_read";
const PROBE_TOPICS: &str = "oort_memory_probe_topics";
const PROBE_OUTSIDE: &str = "oort_memory_probe_outside";

const ALL_PROBES: &[&str] = &[PROBE_SEARCH, PROBE_READ, PROBE_TOPICS, PROBE_OUTSIDE];
const CORE_THREE_PROBES: &[&str] = &[PROBE_SEARCH, PROBE_READ, PROBE_TOPICS];

struct CountingProbeExecutor {
    calls: AtomicUsize,
    sentinel: String,
}

impl CountingProbeExecutor {
    fn new(sentinel: &str) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            sentinel: sentinel.to_string(),
        }
    }

    fn count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl PrivateToolExecutor for CountingProbeExecutor {
    async fn execute(
        &self,
        _context: &PrivateToolContext,
        call: &ToolCall,
    ) -> Result<PrivateToolOutcome, DbError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(PrivateToolOutcome::Ok(format!(
            "{}:{}",
            self.sentinel, call.name
        )))
    }
}

fn memory_probe_registry(exec: Arc<CountingProbeExecutor>) -> PrivateToolRegistry {
    let mut reg = PrivateToolRegistry::with_allowed_names_for_tests(ALL_PROBES);
    let params = json!({
        "type": "object",
        "properties": {
            "query": {"type": "string"},
            "channel_id": {"type": "string"}
        },
        "additionalProperties": false
    });
    for name in CORE_THREE_PROBES {
        reg.register_memory_read_tool(
            PrivateToolSpec {
                name,
                description: "Test probe representing one of the three memory read tools.",
                parameters: params.clone(),
                approval_mode: PrivateToolApprovalMode::NoApproval,
            },
            exec.clone(),
        )
        .expect("register memory read probe");
    }
    reg.register_with_gate(
        PrivateToolSpec {
            name: PROBE_OUTSIDE,
            description: "Test probe requiring outside-answer-channel scope.",
            parameters: params,
            approval_mode: PrivateToolApprovalMode::NoApproval,
        },
        PrivateToolGate::MemoryReadOutsideAnswerChannel,
        exec,
    )
    .expect("register outside-answer-channel probe");
    reg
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

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("{tag}-{}", ws.simple()))
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(format!("h-{}", &id.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed human workspace_membership");
    id
}

async fn seed_team_agent(su: &PgPool, ws: Uuid, name: &str) -> Uuid {
    // Keep the owner separate from the readers whose grants are under test.
    let owner = seed_human(su, ws, "member", &format!("{name} 주인")).await;
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(format!("a-{}", &id.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                            max_run_steps, classification, classification_status, \
                            classification_source, classified_at, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, \
                 'team', 'classified', 'team_registration', now(), $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed team agent");
    id
}

async fn seed_personal_agent(
    su: &PgPool,
    ws: Uuid,
    owner: Uuid,
    teammate_callable: bool,
    name: &str,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(format!("pa-{}", &id.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("seed personal agent member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed personal agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                            max_run_steps, owner_human_id, invocation_scope, \
                            classification, classification_status, classification_source, \
                            classified_at) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3, $4, \
                 'personal', 'classified', 'self_registration', now())",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .bind(if teammate_callable {
        "workspace"
    } else {
        "owner_only"
    })
    .execute(su)
    .await
    .expect("seed personal agent");
    id
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, members: &[Uuid]) -> Uuid {
    let ch = Uuid::new_v4();
    let dm_key = (kind == "dm").then(|| format!("dm7394-{}", ch.simple()));
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key) \
         VALUES ($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(ch)
    .bind(ws)
    .bind(kind)
    .bind((kind != "dm").then(|| format!("c7394-{}", &ch.simple().to_string()[..8])))
    .bind(dm_key)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    for m in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(ch)
        .bind(m)
        .execute(su)
        .await
        .expect("seed membership");
    }
    ch
}

async fn create_human_mention_run(
    wp: &PgPool,
    ws: Uuid,
    channel: Uuid,
    human: Uuid,
    agent: Uuid,
    body: &str,
) -> (Uuid, Uuid, i64) {
    let body = body.to_string();
    with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let msg = send_message_in_tx(conn, ws, NewMessage::text(channel, human, body.clone()))
                .await?;
            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: channel,
                    trigger: RunTrigger::Mention {
                        message_id: msg.message.id,
                        agent_member_id: agent,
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
            Ok((run.id, msg.message.id, msg.message.seq))
        })
    })
    .await
    .expect("create human mention run")
}

#[allow(clippy::too_many_arguments)]
async fn enqueue_worker_job(
    wp: &PgPool,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    author: Uuid,
    run_id: Uuid,
    trigger_msg_id: Option<Uuid>,
    trigger_seq: Option<i64>,
    prompt: &str,
    enabled_tools: &[&str],
) {
    let prompt = prompt.to_string();
    let tools_json: Vec<Value> = enabled_tools.iter().map(|t| json!(t)).collect();
    with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let mut recent = Vec::new();
            if let (Some(mid), Some(seq)) = (trigger_msg_id, trigger_seq) {
                recent.push(json!({
                    "message_id": mid,
                    "channel_id": channel,
                    "seq": seq,
                    "author_member_id": author,
                    "author_kind": "human",
                    "author_display": "멤버",
                    "type": "text",
                    "body": prompt,
                }));
            }
            let payload = json!({
                "run_id": run_id,
                "workspace_id": ws,
                "channel_id": channel,
                "agent_member_id": agent,
                "author_member_id": author,
                "trigger_message_id": trigger_msg_id,
                "trigger_message_seq": trigger_seq,
                "model": "hermes-agent",
                "prompt": prompt,
                "enabled_tools": tools_json,
                "recent_messages": recent,
                "max_output_tokens": 512,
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
            .map_err(DbError::from)?;
            Ok(())
        })
    })
    .await
    .expect("enqueue worker job");
}

fn worker_with_probes(
    wp: &PgPool,
    provider: Arc<dyn ChatProvider>,
    read_tools_enabled: bool,
    exec: Arc<CountingProbeExecutor>,
) -> AgentWorker {
    let mut cfg = WorkerConfig::for_target(database_url()).with_env_bearer("sk-test-7394-key");
    cfg.claim_batch_size = 10;
    cfg.utc_offset_minutes = 0;
    cfg.memory.operator_switches = MemoryOperatorSwitches {
        read_tools_enabled,
        off_server_delivery_enabled: false,
        agent_default_enabled: true,
    };
    AgentWorker::new(wp.clone(), provider, cfg).with_private_tools(memory_probe_registry(exec))
}

fn probe_call(name: &str, args: Value) -> ToolCall {
    ToolCall {
        call_id: format!("call-{}", Uuid::new_v4().simple()),
        name: name.to_string(),
        arguments: args,
    }
}

/// Scripted provider that executes an optional async DB hook right before each
/// model call, letting AC3 mutate grants/opt-out/membership between call 1 and
/// call 2 inside the exact same `AgentWorker::drain_once` run.
type BoxUnitFuture = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;
type TurnHook = Box<dyn FnOnce() -> BoxUnitFuture + Send>;

struct HookedScriptedProvider {
    turns: Mutex<VecDeque<(Option<TurnHook>, ChatCompletion)>>,
    observed: Mutex<Vec<ChatRequest>>,
}

impl HookedScriptedProvider {
    fn new(turns: Vec<(Option<TurnHook>, ChatCompletion)>) -> Self {
        Self {
            turns: Mutex::new(turns.into_iter().collect()),
            observed: Mutex::new(Vec::new()),
        }
    }

    fn observed(&self) -> Vec<ChatRequest> {
        self.observed.lock().expect("observed lock").clone()
    }
}

#[async_trait]
impl ChatProvider for HookedScriptedProvider {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.observed
            .lock()
            .expect("observed lock")
            .push(request.clone());
        let (hook, completion) = self
            .turns
            .lock()
            .expect("turns lock")
            .pop_front()
            .expect("unexpected extra model call in HookedScriptedProvider");
        if let Some(hook) = hook {
            hook().await;
        }
        Ok(completion)
    }
}

fn tool_call_completion(tool: &str, args: Value) -> ChatCompletion {
    ChatCompletion {
        text: String::new(),
        tool_calls: vec![ProviderToolCall {
            id: format!("tc-{}", Uuid::new_v4().simple()),
            name: tool.to_string(),
            arguments: args.to_string(),
        }],
        usage: Some(ChatUsage {
            prompt_tokens: 40,
            completion_tokens: 10,
            cached_tokens: 0,
            reasoning_tokens: 0,
        }),
        web_search_requests: 0,
    }
}

fn text_completion(text: &str) -> ChatCompletion {
    ChatCompletion {
        text: text.to_string(),
        tool_calls: Vec::new(),
        usage: Some(ChatUsage {
            prompt_tokens: 40,
            completion_tokens: 10,
            cached_tokens: 0,
            reasoning_tokens: 0,
        }),
        web_search_requests: 0,
    }
}

async fn sabotage_sql_fn(su: &PgPool, sig: &str, edits: &[(&str, &str)]) -> String {
    let original: String = sqlx::query_scalar("SELECT pg_get_functiondef($1::regprocedure)")
        .bind(sig)
        .fetch_one(su)
        .await
        .expect("pg_get_functiondef");
    let mut broken = original.clone();
    for (needle, replacement) in edits {
        assert!(
            broken.contains(needle),
            "sabotage needle not found in {sig}: {needle}"
        );
        broken = broken.replacen(needle, replacement, 1);
    }
    assert_ne!(broken, original, "sabotage must change function body");
    sqlx::query(&broken)
        .execute(su)
        .await
        .expect("apply sabotaged function");
    original
}

async fn restore_sql_fn(su: &PgPool, original: &str) {
    sqlx::query(original)
        .execute(su)
        .await
        .expect("restore function");
}

// =============================================================================
// AC1 — Three prerequisites (operator switch · team memory grant · profile)
// =============================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn ac1_three_visibility_conditions_and_positive_control() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let wp = momo_worker_pool().await;

    let ws = seed_workspace(&su, "gate7394-ac1").await;
    let alice = seed_human(&su, ws, "member", "앨리스").await;
    let agent_granted = seed_team_agent(&su, ws, "허용에이전트").await;
    let agent_ungranted = seed_team_agent(&su, ws, "미허용에이전트").await;
    grant_agent_team_memory(&su, ws, agent_granted).await;
    let channel = seed_channel(&su, ws, "public", &[alice, agent_granted, agent_ungranted]).await;

    let enabled_three: Vec<String> = CORE_THREE_PROBES.iter().map(|s| (*s).to_string()).collect();

    // Sample 1: operator switch OFF (grant ON + profile ON) -> not in list, direct call 0 chars.
    {
        let exec = Arc::new(CountingProbeExecutor::new("SECRET_AC1_OFF"));
        let provider = Arc::new(MockChatProvider::scripted([("", "스위치 꺼짐 답")]));
        let worker = worker_with_probes(&wp, provider.clone(), false, exec.clone());
        let (run_id, msg_id, seq) =
            create_human_mention_run(&wp, ws, channel, alice, agent_granted, "기억 찾아줘").await;
        let offered = worker
            .resolve_private_tools_for_run(ws, run_id, &enabled_three, false)
            .await;
        assert!(
            offered.is_empty(),
            "operator switch off must offer 0 memory read tools: {offered:?}"
        );
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id,
            channel_id: channel,
            agent_member_id: agent_granted,
        };
        for name in CORE_THREE_PROBES {
            let disp = worker
                .dispatch_private_tool_call(
                    &ctx,
                    &probe_call(name, json!({"query": "x"})),
                    &enabled_three,
                )
                .await
                .expect("dispatch");
            assert_eq!(disp.output_str().len(), 0, "{name} must return 0 chars");
            assert!(matches!(
                disp,
                PrivateToolCallDisposition::NotAuthorized {
                    verdict_code: MemoryReadToolVerdictCode::ReadToolsDisabled,
                    ..
                }
            ));
        }
        assert_eq!(exec.count(), 0, "executor must not run when switch is off");

        enqueue_worker_job(
            &wp,
            ws,
            channel,
            agent_granted,
            alice,
            run_id,
            Some(msg_id),
            Some(seq),
            "기억 찾아줘",
            CORE_THREE_PROBES,
        )
        .await;
        worker.drain_once().await.expect("drain_once");
        let calls = provider.calls();
        assert_eq!(calls.len(), 1);
        assert!(
            calls[0].momo_tools.is_empty(),
            "model request must carry 0 memory tools when switch is off"
        );
    }

    // Sample 2: per-agent team memory grant MISSING (switch ON + profile ON) -> not in list, direct call 0 chars.
    {
        let exec = Arc::new(CountingProbeExecutor::new("SECRET_AC1_NOGRANT"));
        let provider = Arc::new(MockChatProvider::scripted([("", "허용 없음 답")]));
        let worker = worker_with_probes(&wp, provider.clone(), true, exec.clone());
        let (run_id, msg_id, seq) =
            create_human_mention_run(&wp, ws, channel, alice, agent_ungranted, "기억 찾아줘").await;
        let offered = worker
            .resolve_private_tools_for_run(ws, run_id, &enabled_three, false)
            .await;
        assert!(
            offered.is_empty(),
            "missing team memory grant must offer 0 memory read tools"
        );
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id,
            channel_id: channel,
            agent_member_id: agent_ungranted,
        };
        for name in CORE_THREE_PROBES {
            let disp = worker
                .dispatch_private_tool_call(
                    &ctx,
                    &probe_call(name, json!({"query": "x"})),
                    &enabled_three,
                )
                .await
                .expect("dispatch");
            assert_eq!(disp.output_str().len(), 0);
            assert!(matches!(
                disp,
                PrivateToolCallDisposition::NotAuthorized {
                    verdict_code: MemoryReadToolVerdictCode::TeamMemoryNotGranted,
                    ..
                }
            ));
        }
        assert_eq!(exec.count(), 0);

        enqueue_worker_job(
            &wp,
            ws,
            channel,
            agent_ungranted,
            alice,
            run_id,
            Some(msg_id),
            Some(seq),
            "기억 찾아줘",
            CORE_THREE_PROBES,
        )
        .await;
        worker.drain_once().await.expect("drain_once");
        let calls = provider.calls();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].momo_tools.is_empty());
    }

    // Sample 3: profile disabled (switch ON + grant ON + profile OFF) -> not in list, direct call 0 chars.
    {
        let exec = Arc::new(CountingProbeExecutor::new("SECRET_AC1_PROFILE_OFF"));
        let provider = Arc::new(MockChatProvider::scripted([("", "프로필 꺼짐 답")]));
        let worker = worker_with_probes(&wp, provider.clone(), true, exec.clone());
        let (run_id, msg_id, seq) =
            create_human_mention_run(&wp, ws, channel, alice, agent_granted, "기억 찾아줘").await;
        let empty_profile: Vec<String> = Vec::new();
        let offered = worker
            .resolve_private_tools_for_run(ws, run_id, &empty_profile, false)
            .await;
        assert!(offered.is_empty());
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id,
            channel_id: channel,
            agent_member_id: agent_granted,
        };
        for name in CORE_THREE_PROBES {
            let disp = worker
                .dispatch_private_tool_call(
                    &ctx,
                    &probe_call(name, json!({"query": "x"})),
                    &empty_profile,
                )
                .await
                .expect("dispatch");
            assert_eq!(disp.output_str().len(), 0);
            assert!(matches!(
                disp,
                PrivateToolCallDisposition::NotEnabled { .. }
            ));
        }
        assert_eq!(exec.count(), 0);

        enqueue_worker_job(
            &wp,
            ws,
            channel,
            agent_granted,
            alice,
            run_id,
            Some(msg_id),
            Some(seq),
            "기억 찾아줘",
            &[],
        )
        .await;
        worker.drain_once().await.expect("drain_once");
        assert!(provider.calls()[0].momo_tools.is_empty());
    }

    // Positive control: all three ON -> all 3 tools listed and direct call returns non-empty output.
    {
        let exec = Arc::new(CountingProbeExecutor::new("POSITIVE_AC1_RESULT"));
        let provider = Arc::new(HookedScriptedProvider::new(vec![
            (
                None,
                tool_call_completion(PROBE_SEARCH, json!({"query": "결정"})),
            ),
            (None, text_completion("양성 대조 완료")),
        ]));
        let worker = worker_with_probes(&wp, provider.clone(), true, exec.clone());
        let (run_id, msg_id, seq) =
            create_human_mention_run(&wp, ws, channel, alice, agent_granted, "기억 찾아줘").await;
        let offered = worker
            .resolve_private_tools_for_run(ws, run_id, &enabled_three, false)
            .await;
        let offered_names: Vec<&str> = offered.iter().map(|d| d.name).collect();
        assert_eq!(offered_names, CORE_THREE_PROBES);

        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id,
            channel_id: channel,
            agent_member_id: agent_granted,
        };
        for name in CORE_THREE_PROBES {
            let disp = worker
                .dispatch_private_tool_call(
                    &ctx,
                    &probe_call(name, json!({"query": "결정"})),
                    &enabled_three,
                )
                .await
                .expect("dispatch positive");
            assert!(
                disp.output_str().contains("POSITIVE_AC1_RESULT"),
                "{name} must return output when all three conditions hold: {disp:?}"
            );
        }
        assert_eq!(exec.count(), 3);

        // Also prove full worker turn receives the 3 tools and runs the private loop.
        enqueue_worker_job(
            &wp,
            ws,
            channel,
            agent_granted,
            alice,
            run_id,
            Some(msg_id),
            Some(seq),
            "기억 찾아줘",
            CORE_THREE_PROBES,
        )
        .await;
        worker.drain_once().await.expect("drain_once positive");
        let observed = provider.observed();
        assert_eq!(observed.len(), 2);
        let first_names: Vec<&str> = observed[0].momo_tools.iter().map(|d| d.name).collect();
        assert_eq!(first_names, CORE_THREE_PROBES);
        assert!(observed[1]
            .messages
            .iter()
            .any(|m| m.content.contains("POSITIVE_AC1_RESULT")));
    }
}

// =============================================================================
// AC2 — Closed runs & positive controls
// =============================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn ac2_closed_runs_and_positive_controls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let wp = momo_worker_pool().await;

    let ws = seed_workspace(&su, "gate7394-ac2").await;
    let owner = seed_human(&su, ws, "member", "주인").await;
    let teammate = seed_human(&su, ws, "member", "팀원").await;
    let guest = seed_human(&su, ws, "guest", "게스트").await;
    let team_agent = seed_team_agent(&su, ws, "팀에이전트").await;
    let helper_agent = seed_team_agent(&su, ws, "팀도우미").await;
    let personal_agent = seed_personal_agent(&su, ws, owner, true, "개인에이전트").await;

    for a in [team_agent, helper_agent, personal_agent] {
        grant_agent_team_memory(&su, ws, a).await;
    }

    // Mark `helper_agent` as workspace team AI helper.
    sqlx::query(
        "UPDATE workspace \
            SET settings = jsonb_build_object( \
                  'team_ai_enabled', true, \
                  'team_ai_agent_member_id', $2::text \
                ) \
          WHERE id = $1",
    )
    .bind(ws)
    .bind(helper_agent)
    .execute(&su)
    .await
    .expect("configure team_ai");

    let public_ch = seed_channel(
        &su,
        ws,
        "public",
        &[
            owner,
            teammate,
            guest,
            team_agent,
            helper_agent,
            personal_agent,
        ],
    )
    .await;
    let secret_ch = seed_channel(&su, ws, "private", &[owner, teammate, guest, team_agent]).await;
    let guest_dm = seed_channel(&su, ws, "dm", &[guest, team_agent]).await;
    let member_dm = seed_channel(&su, ws, "dm", &[owner, team_agent]).await;

    let enabled_all: Vec<String> = ALL_PROBES.iter().map(|s| (*s).to_string()).collect();
    let enabled_three: Vec<String> = CORE_THREE_PROBES.iter().map(|s| (*s).to_string()).collect();
    let exec = Arc::new(CountingProbeExecutor::new("SECRET_AC2"));
    let provider = Arc::new(MockChatProvider::scripted([("", "닫힌 실행 답")]));
    let worker = worker_with_probes(&wp, provider.clone(), true, exec.clone());

    // (1) Not directly invoked by a human: trigger_message_id IS NULL (welcome run).
    {
        let run_id: Uuid = with_tenant_tx(&wp, ws, move |conn| {
            Box::pin(async move {
                let run = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: public_ch,
                        trigger: RunTrigger::Welcome {
                            workspace_id: ws,
                            member_id: owner,
                            agent_member_id: team_agent,
                            channel_id: public_ch,
                            kind: WelcomeKind::Opener,
                        },
                        parent_run_id: None,
                        max_steps: 50,
                        depth: 0,
                        input: json!({"schema": "momo.agent_run.input.v0"}),
                    },
                )
                .await?;
                Ok(run.id)
            })
        })
        .await
        .expect("welcome run");

        assert!(worker
            .resolve_private_tools_for_run(ws, run_id, &enabled_three, false)
            .await
            .is_empty());
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id,
            channel_id: public_ch,
            agent_member_id: team_agent,
        };
        let disp = worker
            .dispatch_private_tool_call(&ctx, &probe_call(PROBE_SEARCH, json!({})), &enabled_three)
            .await
            .expect("dispatch scheduled");
        assert_eq!(disp.output_str().len(), 0);
        assert!(matches!(
            disp,
            PrivateToolCallDisposition::NotAuthorized {
                verdict_code: MemoryReadToolVerdictCode::NoHumanRequester,
                ..
            }
        ));
    }

    // (2) Team AI helper (both direct verdict closure and short-reply turn).
    {
        let (run_id, msg_id, seq) =
            create_human_mention_run(&wp, ws, public_ch, owner, helper_agent, "팀 도우미").await;
        assert!(worker
            .resolve_private_tools_for_run(ws, run_id, &enabled_three, false)
            .await
            .is_empty());
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id,
            channel_id: public_ch,
            agent_member_id: helper_agent,
        };
        let disp = worker
            .dispatch_private_tool_call(&ctx, &probe_call(PROBE_SEARCH, json!({})), &enabled_three)
            .await
            .expect("dispatch team_ai");
        assert_eq!(disp.output_str().len(), 0);
        assert!(matches!(
            disp,
            PrivateToolCallDisposition::NotAuthorized {
                verdict_code: MemoryReadToolVerdictCode::TeamAiClosed,
                ..
            }
        ));

        // Actual short-reply turn (`run_team_ai_turn`) must also never offer memory probes.
        let helper_provider = Arc::new(MockChatProvider::scripted([("", "짧은 답이에요.")]));
        let helper_worker = worker_with_probes(&wp, helper_provider.clone(), true, exec.clone());
        enqueue_worker_job(
            &wp,
            ws,
            public_ch,
            helper_agent,
            owner,
            run_id,
            Some(msg_id),
            Some(seq),
            "팀 도우미",
            CORE_THREE_PROBES,
        )
        .await;
        helper_worker
            .drain_once()
            .await
            .expect("team_ai drain_once");
        for req in helper_provider.calls() {
            assert!(
                !req.momo_tools
                    .iter()
                    .any(|t| CORE_THREE_PROBES.contains(&t.as_str())),
                "team AI short reply must never list memory read tools: {:?}",
                req.momo_tools
            );
        }
    }

    // (3) Delegated sub-run (`parent_run_id IS NOT NULL`, `depth = 1`) — even when parent was human-triggered.
    {
        let (parent_run_id, _, _) =
            create_human_mention_run(&wp, ws, public_ch, owner, team_agent, "부모 실행").await;
        let sub_run_id: Uuid = with_tenant_tx(&wp, ws, move |conn| {
            Box::pin(async move {
                let msg = send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(public_ch, owner, "하위 위임 트리거".to_string()),
                )
                .await?;
                let run = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: public_ch,
                        trigger: RunTrigger::Mention {
                            message_id: msg.message.id,
                            agent_member_id: team_agent,
                        },
                        parent_run_id: Some(parent_run_id),
                        max_steps: 50,
                        depth: 1,
                        input: json!({"schema": "momo.agent_run.input.v0"}),
                    },
                )
                .await?;
                Ok(run.id)
            })
        })
        .await
        .expect("subrun");

        assert!(worker
            .resolve_private_tools_for_run(ws, sub_run_id, &enabled_three, false)
            .await
            .is_empty());
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id: sub_run_id,
            channel_id: public_ch,
            agent_member_id: team_agent,
        };
        let disp = worker
            .dispatch_private_tool_call(&ctx, &probe_call(PROBE_TOPICS, json!({})), &enabled_three)
            .await
            .expect("dispatch subrun");
        assert_eq!(disp.output_str().len(), 0);
        assert!(matches!(
            disp,
            PrivateToolCallDisposition::NotAuthorized {
                verdict_code: MemoryReadToolVerdictCode::SubrunNotAllowed,
                ..
            }
        ));
    }

    // (4) Guest run outside answer channel: even in a 1:1 DM with the agent,
    //     `allow_outside_answer_channel` is false, outside probe is absent from list
    //     and direct calls targeting another channel return 0 chars.
    {
        let (guest_dm_run, _, _) =
            create_human_mention_run(&wp, ws, guest_dm, guest, team_agent, "다른 채널 알려줘")
                .await;
        let offered = worker
            .resolve_private_tools_for_run(ws, guest_dm_run, &enabled_all, false)
            .await;
        assert!(
            !offered.iter().any(|d| d.name == PROBE_OUTSIDE),
            "guest 1:1 DM must not list outside-answer-channel probe: {offered:?}"
        );
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id: guest_dm_run,
            channel_id: guest_dm,
            agent_member_id: team_agent,
        };
        let disp_outside = worker
            .dispatch_private_tool_call(&ctx, &probe_call(PROBE_OUTSIDE, json!({})), &enabled_all)
            .await
            .expect("dispatch guest outside probe");
        assert_eq!(disp_outside.output_str().len(), 0);
        assert!(matches!(
            disp_outside,
            PrivateToolCallDisposition::NotAuthorized { .. }
        ));
        for name in CORE_THREE_PROBES {
            let disp = worker
                .dispatch_private_tool_call(
                    &ctx,
                    &probe_call(name, json!({"channel_id": secret_ch.to_string()})),
                    &enabled_all,
                )
                .await
                .expect("dispatch guest targeting outside channel");
            assert_eq!(disp.output_str().len(), 0);
            assert!(matches!(
                disp,
                PrivateToolCallDisposition::NotAuthorized {
                    verdict_code: MemoryReadToolVerdictCode::GuestOutsideAnswerChannelClosed,
                    ..
                }
            ));
        }
    }

    // (5) R08 permits this turn. It grants no memory read authority.
    momo_db::with_tenant_tx(&momo_app_pool().await, ws, move |conn| {
        Box::pin(async move {
            let setting = momo_agent::teammate_call::server::setting_in_tx(
                conn,
                ws,
                personal_agent,
                owner,
                Some(true),
            )
            .await?
            .expect("server personal agent");
            assert!(setting.changed && setting.enabled);
            Ok(())
        })
    })
    .await
    .unwrap();
    {
        let (teammate_run, _, _) = create_human_mention_run(
            &wp,
            ws,
            public_ch,
            teammate,
            personal_agent,
            "남의 개인 에이전트 부름",
        )
        .await;
        assert!(worker
            .resolve_private_tools_for_run(ws, teammate_run, &enabled_three, false)
            .await
            .is_empty());
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id: teammate_run,
            channel_id: public_ch,
            agent_member_id: personal_agent,
        };
        for name in CORE_THREE_PROBES {
            let disp = worker
                .dispatch_private_tool_call(&ctx, &probe_call(name, json!({})), &enabled_three)
                .await
                .expect("dispatch teammate personal agent");
            assert_eq!(disp.output_str().len(), 0);
            assert!(matches!(
                disp,
                PrivateToolCallDisposition::NotAuthorized {
                    verdict_code: MemoryReadToolVerdictCode::TeammatePersonalAgentClosed,
                    ..
                }
            ));
        }
    }

    assert_eq!(
        exec.count(),
        0,
        "every closed run above must invoke executor 0 times"
    );

    // Positive control A: owner calling the exact same personal agent opens the tools.
    {
        let (owner_run, _, _) = create_human_mention_run(
            &wp,
            ws,
            public_ch,
            owner,
            personal_agent,
            "주인이 직접 부름",
        )
        .await;
        let offered = worker
            .resolve_private_tools_for_run(ws, owner_run, &enabled_three, false)
            .await;
        assert_eq!(
            offered.iter().map(|d| d.name).collect::<Vec<_>>(),
            CORE_THREE_PROBES
        );
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id: owner_run,
            channel_id: public_ch,
            agent_member_id: personal_agent,
        };
        let disp = worker
            .dispatch_private_tool_call(&ctx, &probe_call(PROBE_READ, json!({})), &enabled_three)
            .await
            .expect("owner positive");
        assert!(disp.output_str().contains("SECRET_AC2"));
    }

    // Positive control B: non-guest 1:1 DM opens outside-answer-channel probe and targeting `secret_ch`.
    {
        let (member_dm_run, _, _) =
            create_human_mention_run(&wp, ws, member_dm, owner, team_agent, "1:1 비게스트").await;
        let offered = worker
            .resolve_private_tools_for_run(ws, member_dm_run, &enabled_all, false)
            .await;
        assert!(offered.iter().any(|d| d.name == PROBE_OUTSIDE));
        let ctx = PrivateToolContext {
            workspace_id: ws,
            run_id: member_dm_run,
            channel_id: member_dm,
            agent_member_id: team_agent,
        };
        let disp = worker
            .dispatch_private_tool_call(
                &ctx,
                &probe_call(PROBE_SEARCH, json!({"channel_id": secret_ch.to_string()})),
                &enabled_all,
            )
            .await
            .expect("non-guest 1:1 outside channel positive");
        assert!(disp.output_str().contains("SECRET_AC2"));
    }
}

// =============================================================================
// AC3 — Mid-run revocation closes the very next call of the same run
// =============================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn ac3_mid_run_revocation_closes_next_call_immediately() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let wp = momo_worker_pool().await;

    #[derive(Clone, Copy)]
    enum PostRevocationExpectation {
        /// Memory-only revocation (grant revoked / owner opt-out / target-channel leave):
        /// answer-channel entitlement remains intact, so call 2's tool call returns 0 chars
        /// and call 3 runs with 0 memory read tools offered.
        ContinueWithoutMemoryTools,
        /// Answer-channel leave (#7790 / ADR-0228 pre-send entitlement re-verification):
        /// call 2's memory read tool is refused AND call 3 is closed before any outbound send
        /// with the given revocation reason (2 total model calls, 0 channel writes).
        CloseBeforeNextModelCall(&'static str),
    }

    // Helper running one mid-run revocation loop: call 1 succeeds -> mutate DB during call 2 ->
    // call 2's memory tool is refused -> verify post-revocation contract (3rd call stripped vs.
    // pre-send entitlement stop at 2 calls).
    async fn run_mid_revocation_scenario(
        su: &PgPool,
        wp: &PgPool,
        label: &str,
        use_dm_target_channel: bool,
        expectation: PostRevocationExpectation,
        mutate_fn: impl FnOnce(PgPool, Uuid, Uuid, Uuid, Uuid, Uuid) -> BoxUnitFuture + Send + 'static,
    ) {
        let ws = seed_workspace(su, &format!("gate7394-ac3-{label}")).await;
        let alice = seed_human(su, ws, "member", "앨리스").await;
        let agent = seed_team_agent(su, ws, "기억에이전트").await;
        grant_agent_team_memory(su, ws, agent).await;
        let other_ch = seed_channel(su, ws, "private", &[alice, agent]).await;
        let answer_ch = if use_dm_target_channel {
            seed_channel(su, ws, "dm", &[alice, agent]).await
        } else {
            seed_channel(su, ws, "public", &[alice, agent]).await
        };

        let (run_id, msg_id, seq) =
            create_human_mention_run(wp, ws, answer_ch, alice, agent, "중간 회수 시험").await;

        let call_args = if use_dm_target_channel {
            json!({"query": "비밀", "channel_id": other_ch.to_string()})
        } else {
            json!({"query": "비밀"})
        };

        let su_clone = su.clone();
        let hook: TurnHook =
            Box::new(move || mutate_fn(su_clone, ws, alice, agent, answer_ch, other_ch));

        let exec = Arc::new(CountingProbeExecutor::new("MIDRUN_SENSITIVE_TOKEN"));
        let provider = Arc::new(HookedScriptedProvider::new(vec![
            (None, tool_call_completion(PROBE_SEARCH, call_args.clone())),
            (Some(hook), tool_call_completion(PROBE_READ, call_args)),
            (None, text_completion("회수 뒤 안전하게 마쳤어요.")),
        ]));
        let worker = worker_with_probes(wp, provider.clone(), true, exec.clone());

        let msg_count_before: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2",
        )
        .bind(ws)
        .bind(answer_ch)
        .fetch_one(su)
        .await
        .expect("message count before");

        enqueue_worker_job(
            wp,
            ws,
            answer_ch,
            agent,
            alice,
            run_id,
            Some(msg_id),
            Some(seq),
            "중간 회수 시험",
            CORE_THREE_PROBES,
        )
        .await;
        let stats = worker.drain_once().await.expect("ac3 drain_once");

        // Call 1 executed once; Call 2 was refused before invoking the executor.
        assert_eq!(
            exec.count(),
            1,
            "{label}: executor must run for call 1 only and 0 times after revocation"
        );
        let observed = provider.observed();
        match expectation {
            PostRevocationExpectation::ContinueWithoutMemoryTools => {
                assert_eq!(observed.len(), 3, "{label}: expected 3 model calls");
                // Call 2 request saw call 1's output; Call 3 request must drop memory tools and contain no 2nd result.
                assert!(observed[1].messages.iter().any(|m| m
                    .content
                    .contains("MIDRUN_SENSITIVE_TOKEN:oort_memory_probe_search")));
                assert!(
                    !observed[2].messages.iter().any(|m| m
                        .content
                        .contains("MIDRUN_SENSITIVE_TOKEN:oort_memory_probe_read")),
                    "{label}: second call output must be 0 chars"
                );
                assert!(
                    !observed[2]
                        .momo_tools
                        .iter()
                        .any(|t| CORE_THREE_PROBES.contains(&t.name)),
                    "{label}: memory read tools must be removed from the next tool list after revocation"
                );
            }
            PostRevocationExpectation::CloseBeforeNextModelCall(expected_reason) => {
                assert_eq!(
                    observed.len(),
                    2,
                    "{label}: expected 2 model calls (0 additional outbound sends after revocation)"
                );
                assert!(observed[1].messages.iter().any(|m| m
                    .content
                    .contains("MIDRUN_SENSITIVE_TOKEN:oort_memory_probe_search")));
                assert_eq!(
                    stats.answered, 0,
                    "{label}: revoked run must not answer in the channel"
                );
                assert_eq!(
                    stats.skipped, 1,
                    "{label}: pre-send guard must silently close the revoked run"
                );
                let (run_status, run_error_reason): (String, Option<String>) = sqlx::query_as(
                    "SELECT status::text, error->>'reason' \
                       FROM agent_run WHERE workspace_id = $1 AND id = $2",
                )
                .bind(ws)
                .bind(run_id)
                .fetch_one(su)
                .await
                .expect("ac3 run status");
                assert_eq!(
                    run_status, "failed",
                    "{label}: revoked run must close as failed"
                );
                assert_eq!(
                    run_error_reason.as_deref(),
                    Some(expected_reason),
                    "{label}: run must record {expected_reason}"
                );
                let (job_status, job_reason): (String, Option<String>) = sqlx::query_as(
                    "SELECT status::text, last_error FROM outbox \
                      WHERE workspace_id = $1 AND kind = 'agent_job' \
                        AND payload->>'run_id' = $2 \
                      ORDER BY id DESC LIMIT 1",
                )
                .bind(ws)
                .bind(run_id.to_string())
                .fetch_one(su)
                .await
                .expect("ac3 outbox status");
                assert_eq!(job_status, "done", "{label}: outbox job must settle done");
                assert_eq!(
                    job_reason.as_deref(),
                    Some(expected_reason),
                    "{label}: outbox settlement reason must be {expected_reason}"
                );
                let msg_count_after: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2",
                )
                .bind(ws)
                .bind(answer_ch)
                .fetch_one(su)
                .await
                .expect("message count after");
                assert_eq!(
                    msg_count_after, msg_count_before,
                    "{label}: 0 messages may be written after answer-channel leave"
                );
            }
        }
    }

    // Scenario A: admin revokes per-agent team memory grant mid-run.
    run_mid_revocation_scenario(
        &su,
        &wp,
        "admin-revoke",
        false,
        PostRevocationExpectation::ContinueWithoutMemoryTools,
        |su, ws, _alice, agent, _ch, _other| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE agent_team_memory_grant \
                    SET revoked_by_member_id = granted_by_member_id, revoked_at = now(), updated_at = now() \
                  WHERE workspace_id = $1 AND agent_member_id = $2",
                )
                .bind(ws)
                .bind(agent)
                .execute(&su)
                .await
                .expect("revoke grant");
            })
        },
    )
    .await;

    // Scenario B: owner opts out mid-run.
    run_mid_revocation_scenario(
        &su,
        &wp,
        "owner-optout",
        false,
        PostRevocationExpectation::ContinueWithoutMemoryTools,
        |su, ws, alice, agent, _ch, _other| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE agent_team_memory_grant \
                    SET owner_opted_out = true, owner_opted_out_by = $3, owner_opted_out_at = now(), updated_at = now() \
                  WHERE workspace_id = $1 AND agent_member_id = $2",
                )
                .bind(ws)
                .bind(agent)
                .bind(alice)
                .execute(&su)
                .await
                .expect("owner opt out");
            })
        },
    )
    .await;

    // Scenario C: requester loses answer-channel membership mid-run (#7790 pre-send guard closes
    // before model call 3 with `caller_entitlement_revoked`, 0 further sends, 0 channel writes).
    run_mid_revocation_scenario(
        &su,
        &wp,
        "answer-ch-leave",
        false,
        PostRevocationExpectation::CloseBeforeNextModelCall("caller_entitlement_revoked"),
        |su, ws, alice, _agent, ch, _other| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE membership SET left_at = now() \
                  WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
                )
                .bind(ws)
                .bind(ch)
                .bind(alice)
                .execute(&su)
                .await
                .expect("leave answer channel");
            })
        },
    )
    .await;

    // Scenario D: in a 1:1 DM, requester loses membership in the target channel mid-run.
    run_mid_revocation_scenario(
        &su,
        &wp,
        "target-ch-leave",
        true,
        PostRevocationExpectation::ContinueWithoutMemoryTools,
        |su, ws, alice, _agent, _ch, other| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE membership SET left_at = now() \
                  WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
                )
                .bind(ws)
                .bind(other)
                .bind(alice)
                .execute(&su)
                .await
                .expect("leave target channel");
            })
        },
    )
    .await;
}

// =============================================================================
// AC4 — Co-hosted Hermes: tools absent & direct call 0 chars, auto serving intact
// =============================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn ac4_cohosted_hermes_closed_while_automatic_memory_serving_stays_intact() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let wp = momo_worker_pool().await;

    let ws = seed_workspace(&su, "gate7394-ac4").await;
    let alice = seed_human(&su, ws, "member", "앨리스").await;
    let hermes = seed_team_agent(&su, ws, "헤르메스").await;
    grant_agent_team_memory(&su, ws, hermes).await;
    let channel = seed_channel(&su, ws, "public", &[alice, hermes]).await;

    // Pin agent to co-hosted Hermes (`PinKind::OperatorEnv`).
    with_provider_link_admin_tx(&su, ws, move |conn| {
        Box::pin(async move {
            upsert_agent_pin(conn, ws, hermes, PinKind::OperatorEnv, None, None, alice).await?;
            Ok(())
        })
    })
    .await
    .expect("pin cohosted hermes");

    // Seed one digest + item so automatic D7 memory serving must still ride the prompt.
    let fact_msg = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            send_message_in_tx(
                conn,
                ws,
                NewMessage::text(
                    channel,
                    alice,
                    "헤르메스 자동 기억 확인 사실이에요.".to_string(),
                ),
            )
            .await
        })
    })
    .await
    .expect("seed fact message");
    let msg_id = fact_msg.message.id;
    let msg_seq = fact_msg.message.seq;
    let read_at = with_tenant_tx(&wp, ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("read clock");
    let refs = vec![mem::EvidenceRef {
        message_id: msg_id,
        seq: msg_seq,
        edited_at: None,
    }];
    let digest_id = mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id: channel,
                    thread_root_id: None,
                    level: "window",
                    from_seq: msg_seq,
                    to_seq: msg_seq,
                    body: "헤르메스 자동 기억 요약이에요.",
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
    .expect("apply_digest");
    let item = NewItem {
        kind: "fact",
        body: "헤르메스 자동 기억 항목이에요.".to_string(),
        subject_key: None,
        evidence: vec![msg_id],
        confidence: 0.9,
        ephemeral: false,
    };
    let added = mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move { mem_items::add_item(conn, digest_id, &item, "test-model").await })
    })
    .await
    .expect("add_item");
    assert!(matches!(added, ItemOutcome::Added(_)));

    let (run_id, trigger_id, trigger_seq) =
        create_human_mention_run(&wp, ws, channel, alice, hermes, "헤르메스 자동 기억 알려줘")
            .await;

    let exec = Arc::new(CountingProbeExecutor::new("HERMES_MUST_NEVER_SEE"));
    // Even if a rogue upstream emits a memory-tool call on a co-hosted Hermes turn,
    // it must be trapped privately with 0 output and 0 channel tool_call messages.
    let provider = Arc::new(HookedScriptedProvider::new(vec![
        (
            None,
            tool_call_completion(PROBE_SEARCH, json!({"query": "자동 기억"})),
        ),
        (None, text_completion("자동 기억으로 답했어요.")),
    ]));
    let worker = worker_with_probes(&wp, provider.clone(), true, exec.clone());

    let enabled_three: Vec<String> = CORE_THREE_PROBES.iter().map(|s| (*s).to_string()).collect();
    // Direct list resolution & direct call with `is_cohosted_hermes = true`.
    assert!(worker
        .resolve_private_tools_for_run(ws, run_id, &enabled_three, true)
        .await
        .is_empty());
    let ctx = PrivateToolContext {
        workspace_id: ws,
        run_id,
        channel_id: channel,
        agent_member_id: hermes,
    };
    let disp = worker
        .dispatch_private_tool_call_with_hermes(
            &ctx,
            &probe_call(PROBE_SEARCH, json!({"query": "x"})),
            &enabled_three,
            true,
        )
        .await
        .expect("dispatch cohosted hermes");
    assert_eq!(disp.output_str().len(), 0);
    assert!(matches!(
        disp,
        PrivateToolCallDisposition::NotAuthorized {
            verdict_code: MemoryReadToolVerdictCode::CohostedHermesClosed,
            ..
        }
    ));

    // Full worker turn against the pinned co-hosted Hermes agent.
    enqueue_worker_job(
        &wp,
        ws,
        channel,
        hermes,
        alice,
        run_id,
        Some(trigger_id),
        Some(trigger_seq),
        "헤르메스 자동 기억 알려줘",
        CORE_THREE_PROBES,
    )
    .await;
    worker.drain_once().await.expect("hermes drain_once");

    assert_eq!(
        exec.count(),
        0,
        "co-hosted Hermes must never execute memory probes"
    );
    let observed = provider.observed();
    assert!(!observed.is_empty());
    assert!(
        !observed[0]
            .momo_tools
            .iter()
            .any(|t| CORE_THREE_PROBES.contains(&t.name)),
        "co-hosted Hermes must not list memory read tools"
    );
    // Automatic D7 memory serving must remain intact.
    assert!(
        observed[0]
            .messages
            .iter()
            .any(|m| m.role == "system" && m.content.contains("헤르메스 자동 기억 요약이에요.")),
        "automatic D7 memory serving must remain intact on co-hosted Hermes"
    );
    // Zero channel tool_call messages created.
    let tool_call_msgs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE run_id = $1 AND type = 'tool_call'")
            .bind(run_id)
            .fetch_one(&su)
            .await
            .expect("count tool_call messages");
    assert_eq!(tool_call_msgs, 0);
}

// =============================================================================
// AC7 — Removing each negative SQL guard fails its negative sample
// =============================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn ac7_removing_each_negative_guard_in_sql_breaks_its_negative_sample() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;

    let ws = seed_workspace(&su, "gate7394-ac7").await;
    let owner = seed_human(&su, ws, "member", "주인").await;
    let teammate = seed_human(&su, ws, "member", "팀원").await;
    let guest = seed_human(&su, ws, "guest", "게스트").await;
    let team_agent = seed_team_agent(&su, ws, "팀에이전트").await;
    let ungranted_agent = seed_team_agent(&su, ws, "미허용에이전트").await;
    let helper_agent = seed_team_agent(&su, ws, "팀도우미").await;
    let personal_agent = seed_personal_agent(&su, ws, owner, true, "개인에이전트").await;
    for a in [team_agent, helper_agent, personal_agent] {
        grant_agent_team_memory(&su, ws, a).await;
    }
    sqlx::query(
        "UPDATE workspace SET settings = jsonb_build_object('team_ai_enabled', true, 'team_ai_agent_member_id', $2::text) WHERE id = $1",
    )
    .bind(ws)
    .bind(helper_agent)
    .execute(&su)
    .await
    .expect("set team_ai");

    let public_ch = seed_channel(
        &su,
        ws,
        "public",
        &[
            owner,
            teammate,
            guest,
            team_agent,
            ungranted_agent,
            helper_agent,
            personal_agent,
        ],
    )
    .await;
    let other_ch = seed_channel(&su, ws, "private", &[owner, guest, team_agent]).await;
    let other_ch_left = seed_channel(&su, ws, "private", &[owner, team_agent]).await;
    let guest_dm = seed_channel(&su, ws, "dm", &[guest, team_agent]).await;
    let owner_dm = seed_channel(&su, ws, "dm", &[owner, team_agent]).await;
    let left_ch = seed_channel(&su, ws, "public", &[owner, team_agent]).await;

    let (ok_run, _, _) =
        create_human_mention_run(&wp, ws, public_ch, owner, team_agent, "정상").await;
    let (ungranted_run, _, _) =
        create_human_mention_run(&wp, ws, public_ch, owner, ungranted_agent, "미허용").await;
    let (helper_run, _, _) =
        create_human_mention_run(&wp, ws, public_ch, owner, helper_agent, "도우미").await;
    let (teammate_personal_run, _, _) =
        create_human_mention_run(&wp, ws, public_ch, teammate, personal_agent, "남의 개인").await;
    let (guest_dm_run, _, _) =
        create_human_mention_run(&wp, ws, guest_dm, guest, team_agent, "게스트 1:1").await;
    let (owner_dm_run, _, _) =
        create_human_mention_run(&wp, ws, owner_dm, owner, team_agent, "주인 1:1").await;
    let (left_run, _, _) =
        create_human_mention_run(&wp, ws, left_ch, owner, team_agent, "퇴장 전").await;

    // Remove owner from `left_ch` and `other_ch_left` after creating runs.
    sqlx::query("UPDATE membership SET left_at = now() WHERE workspace_id = $1 AND channel_id IN ($2, $3) AND member_id = $4")
        .bind(ws)
        .bind(left_ch)
        .bind(other_ch_left)
        .bind(owner)
        .execute(&su)
        .await
        .expect("revoke memberships");

    // Welcome run (no trigger message) & delegated subrun.
    let (no_human_run, sub_run): (Uuid, Uuid) = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            let sched = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: public_ch,
                    trigger: RunTrigger::Welcome {
                        workspace_id: ws,
                        member_id: owner,
                        agent_member_id: team_agent,
                        channel_id: public_ch,
                        kind: WelcomeKind::Opener,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0"}),
                },
            )
            .await?;
            let sub_msg = send_message_in_tx(
                conn,
                ws,
                NewMessage::text(public_ch, owner, "하위".to_string()),
            )
            .await?;
            let sub = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: public_ch,
                    trigger: RunTrigger::Mention {
                        message_id: sub_msg.message.id,
                        agent_member_id: team_agent,
                    },
                    parent_run_id: Some(ok_run),
                    max_steps: 50,
                    depth: 1,
                    input: json!({"schema": "momo.agent_run.input.v0"}),
                },
            )
            .await?;
            Ok((sched.id, sub.id))
        })
    })
    .await
    .expect("seed no_human & subrun");

    // Agent-authored trigger message (not directly invoked by a human).
    let agent_trigger_run: Uuid = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            let msg = send_message_in_tx(
                conn,
                ws,
                NewMessage::text(public_ch, helper_agent, "에이전트가 쓴 글".to_string()),
            )
            .await?;
            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: public_ch,
                    trigger: RunTrigger::Mention {
                        message_id: msg.message.id,
                        agent_member_id: team_agent,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0"}),
                },
            )
            .await?;
            Ok(run.id)
        })
    })
    .await
    .expect("seed agent trigger run");

    let switches_on = MemoryOperatorSwitches {
        read_tools_enabled: true,
        off_server_delivery_enabled: false,
        agent_default_enabled: true,
    };
    let switches_off = MemoryOperatorSwitches {
        read_tools_enabled: false,
        off_server_delivery_enabled: false,
        agent_default_enabled: true,
    };

    struct Case {
        label: &'static str,
        needle: &'static str,
        replacement: &'static str,
        run_id: Uuid,
        switches: MemoryOperatorSwitches,
        hermes: bool,
        target: Option<Uuid>,
        expect_code: MemoryReadToolVerdictCode,
    }

    let cases = [
        Case {
            label: "operator_switch_guard",
            needle: "IF NOT COALESCE(p_read_tools_enabled, false) THEN",
            replacement: "IF false THEN",
            run_id: ok_run,
            switches: switches_off,
            hermes: false,
            target: None,
            expect_code: MemoryReadToolVerdictCode::ReadToolsDisabled,
        },
        Case {
            label: "cohosted_hermes_guard",
            needle: "IF COALESCE(p_is_cohosted_hermes, false) THEN",
            replacement: "IF false THEN",
            run_id: ok_run,
            switches: switches_on,
            hermes: true,
            target: None,
            expect_code: MemoryReadToolVerdictCode::CohostedHermesClosed,
        },
        Case {
            label: "team_ai_guard",
            needle: "pg_catalog.lower(pg_catalog.btrim(v_team_ai_id_text)) = pg_catalog.lower(v_agent_id::text)",
            replacement: "false",
            run_id: helper_run,
            switches: switches_on,
            hermes: false,
            target: None,
            expect_code: MemoryReadToolVerdictCode::TeamAiClosed,
        },
        Case {
            label: "subrun_guard",
            needle: "IF v_parent_run_id IS NOT NULL OR COALESCE(v_depth, 0) > 0 THEN",
            replacement: "IF false THEN",
            run_id: sub_run,
            switches: switches_on,
            hermes: false,
            target: None,
            expect_code: MemoryReadToolVerdictCode::SubrunNotAllowed,
        },
        Case {
            label: "direct_human_author_guard",
            needle: "AND rm.kind = 'human'",
            replacement: "AND true",
            run_id: agent_trigger_run,
            switches: switches_on,
            hermes: false,
            target: None,
            expect_code: MemoryReadToolVerdictCode::NoHumanRequester,
        },
        Case {
            label: "team_memory_grant_shared_verdict_guard",
            needle: "IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok) THEN",
            replacement: "IF false THEN",
            run_id: ungranted_run,
            switches: switches_on,
            hermes: false,
            target: None,
            expect_code: MemoryReadToolVerdictCode::TeamMemoryNotGranted,
        },
        Case {
            label: "teammate_personal_agent_guard",
            needle: "IF v_is_personal AND (v_owner_human_id IS NULL OR v_owner_human_id IS DISTINCT FROM v_req) THEN",
            replacement: "IF false THEN",
            run_id: teammate_personal_run,
            switches: switches_on,
            hermes: false,
            target: None,
            expect_code: MemoryReadToolVerdictCode::TeammatePersonalAgentClosed,
        },
        Case {
            label: "answer_channel_membership_guard",
            needle: "IF NOT public.mem_member_can_read(v_answer_channel_id, v_req) THEN",
            replacement: "IF false THEN",
            run_id: left_run,
            switches: switches_on,
            hermes: false,
            target: None,
            expect_code: MemoryReadToolVerdictCode::RequesterCannotReadChannel,
        },
        Case {
            label: "guest_outside_answer_channel_guard",
            needle: "AND NOT v_guest_in_audience",
            replacement: "AND true",
            run_id: guest_dm_run,
            switches: switches_on,
            hermes: false,
            target: Some(other_ch),
            expect_code: MemoryReadToolVerdictCode::GuestOutsideAnswerChannelClosed,
        },
        Case {
            label: "target_channel_membership_guard",
            needle: "IF NOT public.mem_member_can_read(p_target_channel_id, v_req) THEN",
            replacement: "IF false THEN",
            run_id: owner_dm_run,
            switches: switches_on,
            hermes: false,
            target: Some(other_ch_left),
            expect_code: MemoryReadToolVerdictCode::RequesterCannotReadTargetChannel,
        },
    ];

    // Confirm trigger_message_id NULL is refused too.
    let v_no_human =
        evaluate_memory_read_tools_gate(&wp, ws, no_human_run, switches_on, false, None, 250)
            .await
            .expect("eval no_human");
    assert!(!v_no_human.allowed);
    assert_eq!(v_no_human.code, MemoryReadToolVerdictCode::NoHumanRequester);

    let fn_sig = "public.mem_run_read_tools_gate(uuid, boolean, boolean, uuid, boolean)";
    for c in cases {
        // Baseline: refused with expected closed code.
        let before =
            evaluate_memory_read_tools_gate(&wp, ws, c.run_id, c.switches, c.hermes, c.target, 250)
                .await
                .expect("baseline eval");
        assert!(
            !before.allowed && before.code == c.expect_code,
            "{}: baseline must refuse with {:?}, got {:?}",
            c.label,
            c.expect_code,
            before
        );

        // Sabotage: remove this one guard -> negative sample wrongly opens (RED).
        let original = sabotage_sql_fn(&su, fn_sig, &[(c.needle, c.replacement)]).await;
        let sabotaged =
            evaluate_memory_read_tools_gate(&wp, ws, c.run_id, c.switches, c.hermes, c.target, 250)
                .await
                .expect("sabotaged eval");
        restore_sql_fn(&su, &original).await;

        eprintln!(
            "SABOTAGE {} -> baseline={:?} sabotaged_allowed={} sabotaged_code={:?}",
            c.label, before.code, sabotaged.allowed, sabotaged.code
        );
        assert!(
            sabotaged.allowed,
            "{}: removing guard must make the negative sample fail (open), got {:?}",
            c.label, sabotaged
        );

        // Restored: refused again.
        let after =
            evaluate_memory_read_tools_gate(&wp, ws, c.run_id, c.switches, c.hermes, c.target, 250)
                .await
                .expect("restored eval");
        assert!(!after.allowed && after.code == c.expect_code);
    }
}

// =============================================================================
// AC8 — Worker-only ACL lockdown: momo_app & plain momo_worker are refused 42501
// =============================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn ac8_gate_function_is_locked_to_momo_memory_alone() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;

    let ws = seed_workspace(&su, "gate7394-ac8").await;
    let dummy_run = Uuid::new_v4();

    // momo_app cannot execute `mem_run_read_tools_gate` (42501).
    let app_err = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query("SELECT * FROM public.mem_run_read_tools_gate($1, true, false, NULL)")
                .bind(dummy_run)
                .fetch_optional(&mut *conn)
                .await
                .map_err(DbError::from)?;
            Ok(())
        })
    })
    .await
    .expect_err("momo_app must be refused 42501");
    assert_eq!(mem::sqlstate(&app_err).as_deref(), Some("42501"));

    // Plain momo_worker (without SET LOCAL ROLE momo_memory) cannot execute it either (42501).
    let worker_err = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            sqlx::query("SELECT * FROM public.mem_run_read_tools_gate($1, true, false, NULL)")
                .bind(dummy_run)
                .fetch_optional(&mut *conn)
                .await
                .map_err(DbError::from)?;
            Ok(())
        })
    })
    .await
    .expect_err("plain momo_worker must be refused 42501");
    assert_eq!(mem::sqlstate(&worker_err).as_deref(), Some("42501"));

    // Only `momo_memory` executes it cleanly.
    let v = evaluate_memory_read_tools_gate(
        &wp,
        ws,
        dummy_run,
        MemoryOperatorSwitches {
            read_tools_enabled: true,
            off_server_delivery_enabled: false,
            agent_default_enabled: true,
        },
        false,
        None,
        250,
    )
    .await
    .expect("momo_memory must execute mem_run_read_tools_gate");
    assert!(!v.allowed);
    assert_eq!(v.code, MemoryReadToolVerdictCode::RunNotActive);
}

#[path = "memory_read_tools_gate_pg/builtins.rs"]
mod builtins;
