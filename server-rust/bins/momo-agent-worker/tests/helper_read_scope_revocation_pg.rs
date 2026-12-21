//! #7788 (접4 · 조각 ③) — Helper cross-channel exception scope (`load_scope_in_tx`),
//! zero exception for ordinary & external agents, atomic read+floor capture, audit-truncation
//! (>32 channels) full-list pre-publish verification, and fixed-order revocation/private/archive
//! races (1 real allowed helper read vs 0 citations on revocation).
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test helper_read_scope_revocation_pg -- --ignored --test-threads=1
//! ```

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, ProviderEndpoint, ProviderError,
    ProviderToolCall,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{seal_bearer, upsert_link};
use momo_test_support::{database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool};
use momo_workspace_actions::team_ai;
use momo_workspace_actions::team_ai_tools::{
    enter_helper_read_role, execute_read_tool_in_tx, load_scope_in_tx, Audience, ToolOutcome,
    AUDIT_READ_CHANNELS_MAX,
};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use uuid::Uuid;

const MASTER_ENV: &str = "fixture-master-7788";
const HEAD_URL: &str = "https://team-gw.example/v1";
const HEAD_CRED: &str = "fixture-bearer-7788";
const APPROVED_MARKER: &str = "MARKER-APPROVED-7788";
const PRIVATE_MARKER: &str = "MARKER-PRIVATE-7788";
const TRUNC_TARGET_MARKER: &str = "TRUNC7788-TARGET-34";

type HookFn = Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send>;

/// Scripted model provider that inspects the ACTUAL tool result message sent back by the worker
/// (`request.messages.last()`), records every observed tool result, optionally synchronizes with
/// a concurrent DB mutation task on `hook_on_call`, and dynamically echoes `echo_marker` ONLY
/// when the observed tool results actually contained it (never hardcoding a canned marker).
struct HookedScript {
    tool_turns: Mutex<VecDeque<ChatCompletion>>,
    echo_marker: String,
    hook_on_call: usize,
    hook: Mutex<Option<HookFn>>,
    calls: Mutex<usize>,
    observed_tool_results: Mutex<Vec<String>>,
}

impl HookedScript {
    fn new(
        tool_turns: Vec<ChatCompletion>,
        echo_marker: &str,
        hook_on_call: usize,
        hook: Option<HookFn>,
    ) -> Arc<Self> {
        Arc::new(Self {
            tool_turns: Mutex::new(tool_turns.into()),
            echo_marker: echo_marker.to_string(),
            hook_on_call,
            hook: Mutex::new(hook),
            calls: Mutex::new(0),
            observed_tool_results: Mutex::new(Vec::new()),
        })
    }

    fn observed(&self) -> Vec<String> {
        self.observed_tool_results.lock().unwrap().clone()
    }
}

#[async_trait]
impl ChatProvider for HookedScript {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let idx = {
            let mut n = self.calls.lock().unwrap();
            *n += 1;
            *n
        };
        if idx >= 2 {
            if let Some(last) = request.messages.last() {
                self.observed_tool_results
                    .lock()
                    .unwrap()
                    .push(last.content.clone());
            }
        }
        if idx == self.hook_on_call {
            let hook = self.hook.lock().unwrap().take();
            if let Some(f) = hook {
                f().await;
            }
        }
        if let Some(next_tool) = self.tool_turns.lock().unwrap().pop_front() {
            return Ok(next_tool);
        }
        let saw_marker = self
            .observed_tool_results
            .lock()
            .unwrap()
            .iter()
            .any(|t| t.contains(&self.echo_marker));
        let body = if saw_marker {
            format!("읽은 내용 확인: {}", self.echo_marker)
        } else {
            "도구 결과 없음".to_string()
        };
        Ok(ChatCompletion {
            text: body,
            usage: Some(ChatUsage {
                prompt_tokens: 10,
                completion_tokens: 5,
                ..ChatUsage::default()
            }),
            tool_calls: Vec::new(),
            web_search_requests: 0,
        })
    }
}

fn tool_reply(id: &str, name: &str, args: Value) -> ChatCompletion {
    ChatCompletion {
        text: String::new(),
        usage: Some(ChatUsage {
            prompt_tokens: 10,
            completion_tokens: 5,
            ..ChatUsage::default()
        }),
        tool_calls: vec![ProviderToolCall {
            id: id.into(),
            name: name.into(),
            arguments: args.to_string(),
        }],
        web_search_requests: 0,
    }
}

async fn reset_links(su: &PgPool) {
    sqlx::query("UPDATE outbox SET status = 'done', processed_at = now() WHERE kind = 'agent_job' AND status IN ('pending', 'processing')")
        .execute(su)
        .await
        .expect("sweep");
    for t in [
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {t}"))
            .execute(su)
            .await
            .expect("clear");
    }
}

async fn seed_member(su: &PgPool, ws: Uuid, kind: &str, role: &str, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(format!("m{}", &id.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("wm");
    id
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, name: &str, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = (kind == "dm").then(|| {
        let mut s: Vec<String> = members.iter().map(Uuid::to_string).collect();
        s.sort();
        s.join(":")
    });
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, browse_listed) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $3::channel_kind = 'public')",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("seq");
    for &m in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(id)
        .bind(m)
        .execute(su)
        .await
        .expect("membership");
    }
    id
}

async fn ensure_live_tier3_grant(su: &PgPool, ws: Uuid, ch: Uuid, agent: Uuid, approver: Uuid) {
    let live: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM agent_channel_read_grant \
            WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
              AND revoked_at IS NULL)",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("check grant");
    if !live {
        sqlx::query(
            "INSERT INTO agent_channel_read_grant \
               (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id, approved_at) \
             VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4, clock_timestamp())",
        )
        .bind(ws)
        .bind(ch)
        .bind(agent)
        .bind(approver)
        .execute(su)
        .await
        .expect("grant tier3");
    }
}

async fn restore_allowed_channel_state(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    agent: Uuid,
    approver: Uuid,
) {
    sqlx::query(
        "UPDATE channel SET kind = 'public'::channel_kind, browse_listed = true, archived_at = NULL \
          WHERE id = $1",
    )
    .bind(ch)
    .execute(su)
    .await
    .expect("restore channel");
    ensure_live_tier3_grant(su, ws, ch, agent, approver).await;
}

async fn enqueue_helper(pool: &PgPool, ws: Uuid, helper: Uuid, ch: Uuid, author: Uuid) -> Uuid {
    with_tenant_tx(pool, ws, move |conn| {
        Box::pin(async move {
            let sent = send_message_in_tx(conn, ws, NewMessage::text(ch, author, "@oort 찾아줘"))
                .await?;
            let created = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: helper,
                    },
                    parent_run_id: None,
                    max_steps: 20,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention", "prompt": "@oort 찾아줘", "depth": 0}),
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &json!({
                    "run_id": created.id,
                    "workspace_id": ws,
                    "channel_id": ch,
                    "agent_member_id": helper,
                    "author_member_id": author,
                    "trigger_message_id": sent.message.id,
                    "trigger_message_seq": sent.message.seq,
                    "model": "team-ai-default",
                    "model_source": "instance_default",
                    "prompt": "@oort 찾아줘",
                    "recent_messages": [],
                    "enabled_tools": ["workspace_action_propose"],
                    "max_output_tokens": 256,
                    "depth": 0,
                    "delivery": "worker",
                    "created_from": "server.message_send.agent_mention.v0",
                }),
                Some(helper),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(created.id)
        })
    })
    .await
    .expect("enqueue")
}

async fn drain_all(worker: &AgentWorker) {
    for _ in 0..6 {
        if worker.drain_once().await.expect("drain").claimed == 0 {
            break;
        }
    }
}

/// Run a helper turn concurrently with a separate DB mutation task whose completion order is
/// fixed via `oneshot` channels: helper executes tool read first -> signals `read_done` ->
/// concurrent task commits its DB mutation -> signals `mutation_done` -> helper runs `team_ai_finish`.
#[allow(clippy::too_many_arguments)]
async fn run_with_ordered_pre_publish_mutation<F, Fut>(
    wp: &PgPool,
    ws: Uuid,
    helper: Uuid,
    reply_ch: Uuid,
    requester: Uuid,
    tool_turns: Vec<ChatCompletion>,
    echo_marker: &str,
    mutation: F,
) -> (Uuid, Vec<String>)
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let hook_on_call = tool_turns.len() + 1;
    let (read_done_tx, read_done_rx) = oneshot::channel::<()>();
    let (mut_done_tx, mut_done_rx) = oneshot::channel::<()>();
    let mut_task = tokio::spawn(async move {
        read_done_rx.await.expect("read step reached");
        mutation().await;
        let _ = mut_done_tx.send(());
    });
    let script = HookedScript::new(
        tool_turns,
        echo_marker,
        hook_on_call,
        Some(Box::new(move || {
            Box::pin(async move {
                let _ = read_done_tx.send(());
                mut_done_rx.await.expect("mutation committed before finish");
            })
        })),
    );
    let mut cfg = WorkerConfig::for_target(database_url());
    cfg.claim_batch_size = 4;
    cfg.provider_link_master_key = Some(MASTER_ENV.into());
    let worker = AgentWorker::new(wp.clone(), script.clone(), cfg);
    let run_id = enqueue_helper(wp, ws, helper, reply_ch, requester).await;
    drain_all(&worker).await;
    mut_task.await.expect("mutation task joined");
    (run_id, script.observed())
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn slice3_helper_audience_rules_and_zero_exception_for_ordinary_and_external_agents() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;

    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(ws.to_string())
        .execute(&su)
        .await
        .expect("ws");
    let owner = seed_member(&su, ws, "human", "owner", "Owner").await;
    let member = seed_member(&su, ws, "human", "member", "Member").await;
    let guest = seed_member(&su, ws, "human", "guest", "Guest").await;
    let helper = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move { team_ai::enable_in_tx(conn, ws, owner).await })
    })
    .await
    .expect("enable helper");
    let ordinary = seed_member(&su, ws, "agent", "member", "Ordinary").await;
    let external = seed_member(&su, ws, "agent", "member", "External").await;
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url) \
         VALUES ($1, $2, 'm', 'https://a.invalid')",
    )
    .bind(ordinary)
    .bind(ws)
    .execute(&su)
    .await
    .expect("ordinary agent");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, config) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', \
                 '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
    )
    .bind(external)
    .bind(ws)
    .execute(&su)
    .await
    .expect("external agent");
    let ext_conn = Uuid::new_v4();
    let ext_scopes = vec!["agent:port:connect".to_string()];
    sqlx::query(
        "INSERT INTO hosted_agent_connection ( \
           id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
           detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by \
         ) VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), '{}', $5, $4)",
    )
    .bind(ext_conn)
    .bind(ws)
    .bind(external)
    .bind(owner)
    .bind(&ext_scopes)
    .execute(&su)
    .await
    .expect("ext conn");
    let ext_token = Uuid::new_v4();
    let ext_secret = format!("momo_agent_v1.{}.{}", ws.simple(), ext_token.simple());
    sqlx::query(
        "INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                            credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, $2, 'agent_bearer', $3, digest($4::text, 'sha256'), $5, 'ext-7788', \
                 'hosted_active', $6, '/v1/mcp/agent-port', $7)",
    )
    .bind(ext_token)
    .bind(ws)
    .bind(external)
    .bind(&ext_secret)
    .bind(&ext_scopes)
    .bind(ext_conn)
    .bind(owner)
    .execute(&su)
    .await
    .expect("ext token");
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', active_token_id = $3, proved_at = now(), proved_by = $4 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(ext_conn)
    .bind(ext_token)
    .bind(external)
    .execute(&su)
    .await
    .expect("activate ext conn");

    let ch_reply = seed_channel(
        &su,
        ws,
        "public",
        "reply-7788",
        &[member, helper, ordinary, external],
    )
    .await;
    let ch_guest_room =
        seed_channel(&su, ws, "public", "guest-7788", &[member, guest, helper]).await;
    let ch_open_pub = seed_channel(&su, ws, "public", "open-7788", &[member, helper]).await;
    let ch_priv = seed_channel(&su, ws, "private", "priv-7788", &[member, helper]).await;
    let dm_helper = seed_channel(&su, ws, "dm", "dm-helper", &[member, helper]).await;

    with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            send_message_in_tx(
                conn,
                ws,
                NewMessage::text(ch_open_pub, member, APPROVED_MARKER),
            )
            .await?;
            send_message_in_tx(conn, ws, NewMessage::text(ch_priv, member, PRIVATE_MARKER)).await?;
            Ok(())
        })
    })
    .await
    .expect("seed msgs");

    // 1) Helper 1:1 DM -> RequesterView (both private & public readable by caller).
    let dm_scope = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            enter_helper_read_role(conn).await?;
            load_scope_in_tx(conn, ws, helper, member, dm_helper).await
        })
    })
    .await
    .expect("dm scope");
    assert_eq!(dm_scope.audience, Audience::RequesterView);

    // 2) Room with guest -> reply room only (0 other public or private channels).
    let guest_scope = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            enter_helper_read_role(conn).await?;
            load_scope_in_tx(conn, ws, helper, member, ch_guest_room).await
        })
    })
    .await
    .expect("guest scope");
    assert!(guest_scope.audience.is_reply_channel_only(ch_guest_room));
    assert!(!guest_scope.audience.allows(ch_open_pub));
    assert!(!guest_scope.audience.allows(ch_priv));

    // 3) Other channel without guest -> reply room + open public channel, NOT private channel.
    let pub_scope = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            enter_helper_read_role(conn).await?;
            load_scope_in_tx(conn, ws, helper, member, ch_reply).await
        })
    })
    .await
    .expect("pub scope");
    assert!(pub_scope.audience.allows(ch_reply));
    assert!(pub_scope.audience.allows(ch_open_pub));
    assert!(!pub_scope.audience.allows(ch_priv));

    // 4) Ordinary agent & external connection -> ZERO helper exception (empty audience, 0 cross-channel reads).
    //    The workspace's names are refused too, by the code and not by a missing grant (#8022).
    for non_helper in [ordinary, external] {
        for (tool, args) in [
            ("read_channel", json!({"channel": "#open-7788"})),
            ("list_members", json!({})),
        ] {
            let outcome = with_tenant_tx(&wp, ws, move |conn| {
                Box::pin(async move {
                    enter_helper_read_role(conn).await?;
                    let scope = load_scope_in_tx(conn, ws, non_helper, member, ch_reply).await?;
                    assert!(!scope.audience.allows(ch_open_pub));
                    assert!(!scope.audience.allows(ch_reply));
                    execute_read_tool_in_tx(conn, &scope, tool, &args).await
                })
            })
            .await
            .unwrap_or_else(|error| panic!("non-helper {tool}: {error}"));
            assert_eq!(outcome, ToolOutcome::NotVisibleHere, "{tool}");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn slice3_pre_post_approval_revocation_archive_private_and_race_yield_zero_citations() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    reset_links(&su).await;

    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(ws.to_string())
        .execute(&su)
        .await
        .expect("ws");
    let owner = seed_member(&su, ws, "human", "owner", "Owner").await;
    let member = seed_member(&su, ws, "human", "member", "Member").await;
    let helper = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move { team_ai::enable_in_tx(conn, ws, owner).await })
    })
    .await
    .expect("enable helper");
    {
        let mut conn = su.acquire().await.unwrap();
        let sealed = seal_bearer(HEAD_CRED, MASTER_ENV).unwrap();
        upsert_link(&mut conn, HEAD_URL, &sealed, "external-hermes", owner)
            .await
            .expect("link");
    }

    let ch_reply = seed_channel(&su, ws, "public", "ask-7788", &[owner, member, helper]).await;
    let ch_src = seed_channel(&su, ws, "public", "src-7788", &[owner, member, helper]).await;
    with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            send_message_in_tx(conn, ws, NewMessage::text(ch_src, owner, APPROVED_MARKER)).await?;
            Ok(())
        })
    })
    .await
    .expect("seed src");
    ensure_live_tier3_grant(&su, ws, ch_src, helper, owner).await;

    // 1) Positive control: live approval -> 1 real tool result containing APPROVED_MARKER + 1 posted citation.
    let ok_script = HookedScript::new(
        vec![tool_reply(
            "c1",
            "read_channel",
            json!({"channel": "#src-7788"}),
        )],
        APPROVED_MARKER,
        0,
        None,
    );
    let mut cfg = WorkerConfig::for_target(database_url());
    cfg.claim_batch_size = 4;
    cfg.provider_link_master_key = Some(MASTER_ENV.into());
    let ok_run = enqueue_helper(&wp, ws, helper, ch_reply, member).await;
    drain_all(&AgentWorker::new(wp.clone(), ok_script.clone(), cfg)).await;
    let ok_tools = ok_script.observed();
    assert_eq!(ok_tools.len(), 1, "positive control must run 1 read tool");
    assert!(
        ok_tools[0].contains(APPROVED_MARKER),
        "positive control tool result must deliver APPROVED_MARKER, got: {}",
        ok_tools[0]
    );
    let posted_ok: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE workspace_id = $1 AND run_id = $2 AND body LIKE $3",
    )
    .bind(ws)
    .bind(ok_run)
    .bind(format!("%{APPROVED_MARKER}%"))
    .fetch_one(&su)
    .await
    .expect("ok count");
    assert_eq!(
        posted_ok, 1,
        "live approval positive control must post 1 allowed helper citation"
    );

    // 2) Concurrent revocation race (starts from live approval; revocation commits BEFORE publish -> 0 citations).
    let su_rev = su.clone();
    let (rev_run, rev_tools) = run_with_ordered_pre_publish_mutation(
        &wp,
        ws,
        helper,
        ch_reply,
        member,
        vec![tool_reply(
            "c1",
            "read_channel",
            json!({"channel": "#src-7788"}),
        )],
        APPROVED_MARKER,
        move || async move {
            sqlx::query(
                "UPDATE agent_channel_read_grant \
                    SET revoked_by_member_id = $4, revoked_at = clock_timestamp() \
                  WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 AND revoked_at IS NULL",
            )
            .bind(ws)
            .bind(ch_src)
            .bind(helper)
            .bind(owner)
            .execute(&su_rev)
            .await
            .expect("revoke grant");
        },
    )
    .await;
    assert!(
        rev_tools.len() == 1 && rev_tools[0].contains(APPROVED_MARKER),
        "revocation race must prove 1 real tool read before revocation"
    );
    let posted_rev: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(rev_run)
            .fetch_one(&su)
            .await
            .expect("rev count");
    assert_eq!(
        posted_rev, 0,
        "revoking approval before post must yield 0 messages and 0 citations"
    );
    let rev_err: Option<String> =
        sqlx::query_scalar("SELECT error ->> 'code' FROM agent_run WHERE id = $1")
            .bind(rev_run)
            .fetch_one(&su)
            .await
            .expect("rev err");
    assert_eq!(rev_err.as_deref(), Some("read_scope_revoked"));

    // 3) Private transition (starts from FRESH live approval -> 1 real tool read -> private commits -> 0 citations).
    restore_allowed_channel_state(&su, ws, ch_src, helper, owner).await;
    let su_priv = su.clone();
    let (priv_run, priv_tools) = run_with_ordered_pre_publish_mutation(
        &wp,
        ws,
        helper,
        ch_reply,
        member,
        vec![tool_reply(
            "c1",
            "read_channel",
            json!({"channel": "#src-7788"}),
        )],
        APPROVED_MARKER,
        move || async move {
            sqlx::query(
                "UPDATE channel SET kind = 'private'::channel_kind, browse_listed = false WHERE id = $1",
            )
            .bind(ch_src)
            .execute(&su_priv)
            .await
            .expect("make private");
        },
    )
    .await;
    assert!(priv_tools.len() == 1 && priv_tools[0].contains(APPROVED_MARKER));
    let posted_priv: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(priv_run)
            .fetch_one(&su)
            .await
            .expect("priv count");
    assert_eq!(
        posted_priv, 0,
        "making source channel private before post must yield 0 citations"
    );

    // 4a) Source channel archive (starts from FRESH live approval -> 0 citations).
    restore_allowed_channel_state(&su, ws, ch_src, helper, owner).await;
    let su_arch_src = su.clone();
    let (arch_src_run, arch_src_tools) = run_with_ordered_pre_publish_mutation(
        &wp,
        ws,
        helper,
        ch_reply,
        member,
        vec![tool_reply(
            "c1",
            "read_channel",
            json!({"channel": "#src-7788"}),
        )],
        APPROVED_MARKER,
        move || async move {
            sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
                .bind(ch_src)
                .execute(&su_arch_src)
                .await
                .expect("archive src");
        },
    )
    .await;
    assert!(arch_src_tools.len() == 1 && arch_src_tools[0].contains(APPROVED_MARKER));
    let posted_arch_src: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(arch_src_run)
            .fetch_one(&su)
            .await
            .expect("arch src count");
    assert_eq!(
        posted_arch_src, 0,
        "archiving read source channel before post must yield 0 writes"
    );

    // 4b) Reply channel archive (starts from FRESH live approval -> 0 writes).
    restore_allowed_channel_state(&su, ws, ch_src, helper, owner).await;
    let su_arch_reply = su.clone();
    let (arch_reply_run, arch_reply_tools) = run_with_ordered_pre_publish_mutation(
        &wp,
        ws,
        helper,
        ch_reply,
        member,
        vec![tool_reply(
            "c1",
            "read_channel",
            json!({"channel": "#src-7788"}),
        )],
        APPROVED_MARKER,
        move || async move {
            sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
                .bind(ch_reply)
                .execute(&su_arch_reply)
                .await
                .expect("archive reply");
        },
    )
    .await;
    assert!(arch_reply_tools.len() == 1 && arch_reply_tools[0].contains(APPROVED_MARKER));
    let posted_arch_reply: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(arch_reply_run)
            .fetch_one(&su)
            .await
            .expect("arch reply count");
    assert_eq!(
        posted_arch_reply, 0,
        "archiving reply channel before post must yield 0 writes"
    );

    // 5) Audit truncation (> AUDIT_READ_CHANNELS_MAX = 32 channels read in one turn):
    //    Calls 1+2 fill the 32-item audit cap (`search_messages` across 20 + 13 = 33 channels),
    //    then Call 3 reads channel #34 (`#tr-33-7788`), which is guaranteed to be omitted from
    //    `reads.channels`. Turning channel #34 private before publish MUST STILL yield 0 posts.
    let ch_reply_trunc = seed_channel(
        &su,
        ws,
        "public",
        "ask-trunc-7788",
        &[owner, member, helper],
    )
    .await;
    let total_trunc = AUDIT_READ_CHANNELS_MAX + 2; // 34 distinct public channels
    let mut trunc_channels = Vec::with_capacity(total_trunc);
    for i in 0..total_trunc {
        let ch = seed_channel(
            &su,
            ws,
            "public",
            &format!("tr-{i:02}-7788"),
            &[owner, member, helper],
        )
        .await;
        let msg_body = if i < 20 {
            format!("TRUNC7788A item-{i:02}")
        } else if i + 1 < total_trunc {
            format!("TRUNC7788B item-{i:02}")
        } else {
            format!("FINAL-ONLY {TRUNC_TARGET_MARKER}")
        };
        with_tenant_tx(&wp, ws, move |conn| {
            let msg_body = msg_body.clone();
            Box::pin(async move {
                send_message_in_tx(conn, ws, NewMessage::text(ch, owner, &msg_body)).await?;
                Ok(())
            })
        })
        .await
        .expect("seed trunc msg");
        trunc_channels.push(ch);
    }
    let truncated_ch_id = *trunc_channels.last().unwrap();
    let su_trunc = su.clone();
    let (trunc_run, trunc_tools) = run_with_ordered_pre_publish_mutation(
        &wp,
        ws,
        helper,
        ch_reply_trunc,
        member,
        vec![
            tool_reply(
                "c1",
                "search_messages",
                json!({"query": "TRUNC7788A", "limit": 20}),
            ),
            tool_reply(
                "c2",
                "search_messages",
                json!({"query": "TRUNC7788B", "limit": 20}),
            ),
            tool_reply(
                "c3",
                "read_channel",
                json!({"channel": format!("#tr-{:02}-7788", total_trunc - 1)}),
            ),
        ],
        TRUNC_TARGET_MARKER,
        move || async move {
            sqlx::query(
                "UPDATE channel SET kind = 'private'::channel_kind, browse_listed = false WHERE id = $1",
            )
            .bind(truncated_ch_id)
            .execute(&su_trunc)
            .await
            .expect("make 34th channel private");
        },
    )
    .await;
    assert_eq!(trunc_tools.len(), 3, "expected 3 read tool results");
    assert!(
        trunc_tools[2].contains(TRUNC_TARGET_MARKER),
        "third read tool must have actually read the 34th channel"
    );
    let posted_trunc: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(trunc_run)
            .fetch_one(&su)
            .await
            .expect("trunc count");
    assert_eq!(
        posted_trunc, 0,
        "34th channel truncated from audit row must STILL be verified before publish"
    );
    let audit_detail: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'team_ai.turn' AND run_id = $2 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .bind(trunc_run)
    .fetch_one(&su)
    .await
    .expect("trunc audit row");
    assert_eq!(audit_detail["outcome"], "read_scope_revoked");
    assert_eq!(audit_detail["reads"]["truncated"], true);
    assert_eq!(
        audit_detail["reads"]["channels"].as_array().unwrap().len(),
        AUDIT_READ_CHANNELS_MAX
    );
    assert!(
        !audit_detail["reads"]["channels"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str() == Some(&truncated_ch_id.to_string())),
        "34th channel should be outside the 32-item audit cap while still enforced pre-publish"
    );
}

/// **#8022 review** — the workspace's member names belong to no channel, so the room itself is judged
/// again right before the answer: a guest who came in after the read, or a 1:1 DM that is one no more,
/// stops it. A colleague who came in, or nobody, does not.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_guest_who_arrives_before_the_answer_stops_an_answer_from_the_workspace_roster_8022() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    reset_links(&su).await;

    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(ws.to_string())
        .execute(&su)
        .await
        .expect("ws");
    let owner = seed_member(&su, ws, "human", "owner", "Owner").await;
    let member = seed_member(&su, ws, "human", "member", "Member").await;
    let colleague = seed_member(&su, ws, "human", "member", "Colleague").await;
    let guest = seed_member(&su, ws, "human", "guest", "Guest").await;
    // In no room: only the workspace's own list names this person.
    const ELSEWHERE: &str = "ELSEWHERE-8022";
    seed_member(&su, ws, "human", "member", ELSEWHERE).await;
    let helper = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move { team_ai::enable_in_tx(conn, ws, owner).await })
    })
    .await
    .expect("enable helper");
    {
        let mut conn = su.acquire().await.unwrap();
        let sealed = seal_bearer(HEAD_CRED, MASTER_ENV).unwrap();
        upsert_link(&mut conn, HEAD_URL, &sealed, "external-hermes", owner)
            .await
            .expect("link");
    }
    seed_channel(&su, ws, "public", "open-8022", &[owner]).await;

    for (label, kind, requester, joins, posts) in [
        ("room-alone", "public", member, None, true),
        ("room-colleague", "public", member, Some(colleague), true),
        ("room-guest", "public", member, Some(guest), false),
        ("dm-alone", "dm", member, None, true),
        ("dm-colleague", "dm", owner, Some(colleague), false),
    ] {
        let room = seed_channel(&su, ws, kind, label, &[requester, helper]).await;
        let su_join = su.clone();
        let (run, observed) = run_with_ordered_pre_publish_mutation(
            &wp,
            ws,
            helper,
            room,
            requester,
            vec![tool_reply("c1", "list_members", json!({}))],
            ELSEWHERE,
            move || async move {
                if let Some(who) = joins {
                    sqlx::query(
                        "INSERT INTO membership (workspace_id, channel_id, member_id) \
                         VALUES ($1, $2, $3)",
                    )
                    .bind(ws)
                    .bind(room)
                    .bind(who)
                    .execute(&su_join)
                    .await
                    .expect("join");
                }
            },
        )
        .await;
        assert!(
            observed.len() == 1 && observed[0].contains(ELSEWHERE),
            "{label}: the workspace's names were really read: {observed:?}"
        );
        let posted: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND run_id = $2 AND body LIKE $3",
        )
        .bind(ws)
        .bind(run)
        .bind(format!("%{ELSEWHERE}%"))
        .fetch_one(&su)
        .await
        .expect("posted");
        assert_eq!(posted, i64::from(posts), "{label}");
        let error: Option<String> =
            sqlx::query_scalar("SELECT error ->> 'code' FROM agent_run WHERE id = $1")
                .bind(run)
                .fetch_one(&su)
                .await
                .expect("run");
        assert_eq!(
            error.as_deref(),
            (!posts).then_some("read_scope_revoked"),
            "{label}"
        );
        let detail: Value = sqlx::query_scalar(
            "SELECT detail FROM audit_log \
              WHERE workspace_id = $1 AND action = 'team_ai.turn' AND run_id = $2",
        )
        .bind(ws)
        .bind(run)
        .fetch_one(&su)
        .await
        .expect("audit row");
        assert_eq!(
            detail["reads"]["workspace_roster"],
            if kind == "dm" { "dm" } else { "room" },
            "{label}"
        );
    }
}
