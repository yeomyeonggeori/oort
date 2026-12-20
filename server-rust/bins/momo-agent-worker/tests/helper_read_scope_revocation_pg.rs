//! #7788 (접4 · 조각 ③) — Helper cross-channel exception scope (`load_scope_in_tx`),
//! zero exception for ordinary & external agents, and pre-publish approval/archive/private
//! revocation recheck (0 citations on revocation vs 1 allowed read on live approval).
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
};
use serde_json::{json, Value};
use uuid::Uuid;

const MASTER_ENV: &str = "fixture-master-7788";
const HEAD_URL: &str = "https://team-gw.example/v1";
const HEAD_CRED: &str = "fixture-bearer-7788";
const APPROVED_MARKER: &str = "MARKER-APPROVED-7788";
const PRIVATE_MARKER: &str = "MARKER-PRIVATE-7788";

type HookFn = Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send>;

struct HookedScript {
    replies: Mutex<VecDeque<ChatCompletion>>,
    before_second: Mutex<Option<HookFn>>,
    calls: Mutex<usize>,
}

impl HookedScript {
    fn new(replies: Vec<ChatCompletion>, before_second: Option<HookFn>) -> Arc<Self> {
        Arc::new(Self {
            replies: Mutex::new(replies.into()),
            before_second: Mutex::new(before_second),
            calls: Mutex::new(0),
        })
    }
}

#[async_trait]
impl ChatProvider for HookedScript {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        _request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let idx = {
            let mut n = self.calls.lock().unwrap();
            *n += 1;
            *n
        };
        if idx == 2 {
            let hook = self.before_second.lock().unwrap().take();
            if let Some(f) = hook {
                f().await;
            }
        }
        Ok(self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| text_reply("완료")))
    }
}

fn text_reply(body: &str) -> ChatCompletion {
    ChatCompletion {
        text: body.to_string(),
        usage: Some(ChatUsage {
            prompt_tokens: 10,
            completion_tokens: 5,
            ..ChatUsage::default()
        }),
        tool_calls: Vec::new(),
        web_search_requests: 0,
    }
}

fn tool_reply(name: &str, args: Value) -> ChatCompletion {
    ChatCompletion {
        text: String::new(),
        usage: Some(ChatUsage {
            prompt_tokens: 10,
            completion_tokens: 5,
            ..ChatUsage::default()
        }),
        tool_calls: vec![ProviderToolCall {
            id: "c1".into(),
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
    sqlx::query("INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, $3::membership_role)")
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

async fn grant_channel_tier3(su: &PgPool, ws: Uuid, ch: Uuid, agent: Uuid, approver: Uuid) {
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
    for non_helper in [ordinary, external] {
        let outcome = with_tenant_tx(&wp, ws, move |conn| {
            Box::pin(async move {
                enter_helper_read_role(conn).await?;
                let scope = load_scope_in_tx(conn, ws, non_helper, member, ch_reply).await?;
                assert!(!scope.audience.allows(ch_open_pub));
                assert!(!scope.audience.allows(ch_reply));
                execute_read_tool_in_tx(
                    conn,
                    &scope,
                    "read_channel",
                    &json!({"channel": "#open-7788"}),
                )
                .await
            })
        })
        .await
        .expect("non-helper eval");
        assert_eq!(outcome, ToolOutcome::NotVisibleHere);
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
    grant_channel_tier3(&su, ws, ch_src, helper, owner).await;

    let build_worker = |provider: Arc<dyn ChatProvider>| {
        let mut cfg = WorkerConfig::for_target(database_url());
        cfg.claim_batch_size = 4;
        cfg.provider_link_master_key = Some(MASTER_ENV.into());
        AgentWorker::new(wp.clone(), provider, cfg)
    };

    // 1) Positive control: approval stays live -> 1 allowed helper read + 1 posted citation.
    let ok_script = HookedScript::new(
        vec![
            tool_reply("read_channel", json!({"channel": "#src-7788"})),
            text_reply(&format!("확인: {APPROVED_MARKER}")),
        ],
        None,
    );
    let ok_run = enqueue_helper(&wp, ws, helper, ch_reply, member).await;
    drain_all(&build_worker(ok_script)).await;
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

    // 2) Revoke channel read approval right after search/read and before publish -> 0 citations.
    let su_rev = su.clone();
    let rev_script = HookedScript::new(
        vec![
            tool_reply("read_channel", json!({"channel": "#src-7788"})),
            text_reply(&format!("인용: {APPROVED_MARKER}")),
        ],
        Some(Box::new(move || {
            Box::pin(async move {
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
            })
        })),
    );
    let rev_run = enqueue_helper(&wp, ws, helper, ch_reply, member).await;
    drain_all(&build_worker(rev_script)).await;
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

    // 3) Turn public source channel private right before post -> 0 citations.
    let su_priv = su.clone();
    let priv_script = HookedScript::new(
        vec![
            tool_reply("read_channel", json!({"channel": "#src-7788"})),
            text_reply(&format!("인용: {APPROVED_MARKER}")),
        ],
        Some(Box::new(move || {
            Box::pin(async move {
                sqlx::query("UPDATE channel SET kind = 'private'::channel_kind, browse_listed = false WHERE id = $1")
                    .bind(ch_src)
                    .execute(&su_priv)
                    .await
                    .expect("make private");
            })
        })),
    );
    let priv_run = enqueue_helper(&wp, ws, helper, ch_reply, member).await;
    drain_all(&build_worker(priv_script)).await;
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

    // 4) Archive reply channel right before post -> 0 writes.
    sqlx::query(
        "UPDATE channel SET kind = 'public'::channel_kind, browse_listed = true WHERE id = $1",
    )
    .bind(ch_src)
    .execute(&su)
    .await
    .expect("restore public");
    let su_arch = su.clone();
    let arch_script = HookedScript::new(
        vec![
            tool_reply("read_channel", json!({"channel": "#src-7788"})),
            text_reply(&format!("인용: {APPROVED_MARKER}")),
        ],
        Some(Box::new(move || {
            Box::pin(async move {
                sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
                    .bind(ch_reply)
                    .execute(&su_arch)
                    .await
                    .expect("archive reply");
            })
        })),
    );
    let arch_run = enqueue_helper(&wp, ws, helper, ch_reply, member).await;
    drain_all(&build_worker(arch_script)).await;
    let posted_arch: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(arch_run)
            .fetch_one(&su)
            .await
            .expect("arch count");
    assert_eq!(
        posted_arch, 0,
        "archiving reply channel before post must yield 0 writes"
    );
}
