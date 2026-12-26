//! #7755 (High-2 · High-3, ADR-0235 D6~D8 · ADR-0162 증보 10): end-to-end `momo-agent-worker`
//! conformance against an isolated PostgreSQL 18 DB using real `AgentWorker::drain_once` and a
//! recording/scripted `MockChatProvider`.
//!
//! What goes red when each guard in `momo-agent-worker/src/lib.rs` is removed:
//!
//! | test / sub-case | guard removed → RED |
//! |---|---|
//! | layer-1 `tools` / `momo_tools` empty on signal turn | `payload.tool_schema_for_turn()` / `payload.enabled_tools_for_turn()` / `resolve_private_tools_for_run` signal gate |
//! | layer-2 tool-call refusal (0 `approval`, 0 `tool_call` msg) | `signal_turn_tool_refusal_body` (`lib.rs:2364` / `:3059`) |
//! | …and that sentence refused by the database is said by the next claim, with one provider call in all (ADR-0245 CQ2-8) | `leave_end` in `finish_tool_turn` |
//! | zero team memory block & 0 `mem_serving` rows (with human-authored signal thread trigger + positive control) | `if input_taint.allows_team_memory()` (`lib.rs:1723`) |
//! | `StartGate` DB sync when outbox payload omits `wake_reason`/`signal` | `is_signal_run_in_tx` sync in `StartGate` |
//! | signal thread narrowing on `recent_messages` even at read tier ③ | `read_floor` + `StartGate` signal thread narrowing |
//! | lost address/assignment scope before start → 0 provider calls | `load_signal_run_scope_in_tx` gate in `StartGate` |
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test signal_worker_conformance_pg -- --ignored --test-threads=1
//! ```

use std::sync::Arc;

use momo_agent::memory as mem;
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{ChatProvider, MockChatProvider, ProviderToolCall};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool, test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

#[path = "common/refusal.rs"]
mod refusal;
use refusal::{Refusal, Write};

const CANARY_DIGEST: &str = "MEM-CANARY-7755 팀 기억 내부 결정사항";
const CANARY_OTHER_THREAD: &str = "OUTSIDE-THREAD-7755 다른 스레드 대화";
const CANARY_OTHER_ADDR: &str = "OTHER-ADDR-SIG-7755 다른 주소 신호";
const CANARY_EARLIER_MENTION: &str = "EARLIER-MENTION-7755 기존 멘션 스레드";
const CANARY_SIG_ROOT: &str = "SIG-ROOT-7755 주소1 신호 원문";
const CANARY_SIG_REPLY: &str = "SIG-REPLY-7755 주소1 신호 스레드 답글";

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

struct Fx {
    ws: Uuid,
    human: Uuid,
    agent: Uuid,
    hook1: Uuid,
    hook2: Uuid,
    channel: Uuid,
    addr1: Uuid,
    earlier_mention: Uuid,
    other_thread: Uuid,
    other_addr_sig: Uuid,
    sig_root: Uuid,
    sig_reply: Uuid,
    wide_recent: Value,
}

async fn seed_fixture(su: &PgPool, wp: &PgPool) -> Fx {
    let [ws, human, agent, hook1, hook2, channel, audit, plug, addr1, addr2] =
        [(); 10].map(|_| Uuid::new_v4());
    let tag = &ws.simple().to_string()[..8];
    sqlx::raw_sql(&format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', 'sigw7755-{tag}', 'sigw7755'); \
         INSERT INTO member (id, workspace_id, kind, status, display_name, handle) VALUES \
           ('{human}', '{ws}', 'human', 'active', 'owner', 'own-{tag}'), \
           ('{agent}', '{ws}', 'agent', 'active', 'worker-ag', 'wag-{tag}'), \
           ('{hook1}', '{ws}', 'agent', 'active', '주소1', 'h1-{tag}'), \
           ('{hook2}', '{ws}', 'agent', 'active', '주소2', 'h2-{tag}'); \
         INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES \
           ('{ws}', '{human}', 'owner'), ('{ws}', '{agent}', 'member'); \
         INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps) \
           VALUES ('{agent}', '{ws}', 'test-model', 'https://gateway.invalid/v1', 4, 50); \
         INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
           VALUES ('{agent}', '{ws}', '{human}', false); \
         INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
           VALUES ('{ws}', '{agent}', '{human}', clock_timestamp()); \
         INSERT INTO channel (id, workspace_id, kind, name, created_by) \
           VALUES ('{channel}', '{ws}', 'public', 'sigw-{tag}', '{human}'); \
         INSERT INTO channel_seq (channel_id, workspace_id, last_seq) \
           VALUES ('{channel}', '{ws}', 0); \
         INSERT INTO membership (workspace_id, channel_id, member_id) VALUES \
           ('{ws}', '{channel}', '{human}'), \
           ('{ws}', '{channel}', '{agent}'), \
           ('{ws}', '{channel}', '{hook1}'), \
           ('{ws}', '{channel}', '{hook2}'); \
         INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
           VALUES ('{ws}', '{channel}', '{agent}', 'history', 'direct_channel_add', '{human}'); \
         INSERT INTO audit_log (id, workspace_id, actor_member_id, action) \
           VALUES ('{audit}', '{ws}', '{human}', 'webhook.issued'); \
         INSERT INTO workspace_plugin_install (id, workspace_id, plugin_id, installed_by, installed_audit_id) \
           VALUES ('{plug}', '{ws}', 'external_webhook', '{human}', '{audit}'); \
         INSERT INTO webhook_installation \
           (id, workspace_id, channel_id, plugin_install_id, author_member_id, mode, label, \
            assigned_agent_id, automation_stage, created_by, created_audit_id) VALUES \
           ('{addr1}', '{ws}', '{channel}', '{plug}', '{hook1}', 'raw_json', '주소1', '{agent}', 'open_work', '{human}', '{audit}'), \
           ('{addr2}', '{ws}', '{channel}', '{plug}', '{hook2}', 'raw_json', '주소2', '{agent}', 'open_work', '{human}', '{audit}');"
    ))
    .execute(su)
    .await
    .expect("seed signal worker fixture");

    // Seed a real team-memory digest in `channel` authored by `human` so non-signal turns serve it.
    let (ev_id, ev_seq) = with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let sent = send_message_in_tx(
                conn,
                ws,
                NewMessage::text(channel, human, "팀 기억 근거 메시지".to_string()),
            )
            .await?;
            Ok((sent.message.id, sent.message.seq))
        })
    })
    .await
    .expect("seed memory evidence msg");
    let read_at = with_tenant_tx(wp, ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("read clock");
    mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id: channel,
                    thread_root_id: None,
                    // Digest levels are `window` / `day` / `week` (mem_apply_digest, migration 108); a
                    // channel-wide window digest is the plain one.
                    level: "window",
                    from_seq: ev_seq,
                    to_seq: ev_seq,
                    body: CANARY_DIGEST,
                    source_digest_ids: &[],
                    model: "test-model",
                    model_source: "instance_default",
                    evidence: &[mem::EvidenceRef {
                        message_id: ev_id,
                        seq: ev_seq,
                        edited_at: None,
                    }],
                    read_at,
                },
            )
            .await
        })
    })
    .await
    .expect("seed team memory digest");

    // Seed an earlier mention thread of the SAME agent, an unrelated thread, a second address's
    // signal, and the target signal root + thread reply.
    let (earlier_mention, other_thread, other_addr_sig, sig_root, sig_reply, wide_recent) =
        with_tenant_tx(wp, ws, move |conn| {
            Box::pin(async move {
                let mut m1 = NewMessage::text(channel, human, CANARY_EARLIER_MENTION.to_string());
                m1.props = json!({"mention_member_ids": [agent.to_string().to_uppercase()]});
                let s1 = send_message_in_tx(conn, ws, m1).await?;
                sqlx::query(
                    "INSERT INTO agent_run \
                       (workspace_id, agent_member_id, channel_id, trigger_message_id, status) \
                     VALUES ($1, $2, $3, $4, 'succeeded')",
                )
                .bind(ws)
                .bind(agent)
                .bind(channel)
                .bind(s1.message.id)
                .execute(&mut *conn)
                .await?;

                let s2 = send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(channel, human, CANARY_OTHER_THREAD.to_string()),
                )
                .await?;
                let s3 = send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(channel, hook2, CANARY_OTHER_ADDR.to_string()),
                )
                .await?;
                let s4 = send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(channel, hook1, CANARY_SIG_ROOT.to_string()),
                )
                .await?;
                let mut m5 = NewMessage::text(channel, human, CANARY_SIG_REPLY.to_string());
                m5.root_id = Some(s4.message.id);
                let s5 = send_message_in_tx(conn, ws, m5).await?;

                let wide = json!([
                    {
                        "message_id": s1.message.id.to_string().to_uppercase(),
                        "seq": s1.message.seq,
                        "author_member_id": human.to_string().to_uppercase(),
                        "author_display": "owner",
                        "body": CANARY_EARLIER_MENTION,
                    },
                    {
                        "message_id": s2.message.id.to_string().to_uppercase(),
                        "seq": s2.message.seq,
                        "author_member_id": human.to_string().to_uppercase(),
                        "author_display": "owner",
                        "body": CANARY_OTHER_THREAD,
                    },
                    {
                        "message_id": s3.message.id.to_string().to_uppercase(),
                        "seq": s3.message.seq,
                        "author_member_id": hook2.to_string().to_uppercase(),
                        "author_display": "주소2",
                        "body": CANARY_OTHER_ADDR,
                    },
                    {
                        "message_id": s4.message.id.to_string().to_uppercase(),
                        "seq": s4.message.seq,
                        "author_member_id": hook1.to_string().to_uppercase(),
                        "author_display": "주소1",
                        "body": CANARY_SIG_ROOT,
                    },
                    {
                        "message_id": s5.message.id.to_string().to_uppercase(),
                        "seq": s5.message.seq,
                        "author_member_id": human.to_string().to_uppercase(),
                        "author_display": "owner",
                        "body": CANARY_SIG_REPLY,
                    },
                ]);
                Ok((
                    s1.message.id,
                    s2.message.id,
                    s3.message.id,
                    s4.message.id,
                    s5.message.id,
                    wide,
                ))
            })
        })
        .await
        .expect("seed messages");

    Fx {
        ws,
        human,
        agent,
        hook1,
        hook2,
        channel,
        addr1,
        earlier_mention,
        other_thread,
        other_addr_sig,
        sig_root,
        sig_reply,
        wide_recent,
    }
}

fn worker_config() -> WorkerConfig {
    let mut cfg =
        WorkerConfig::for_target(database_url()).with_env_bearer("sk-signal-worker-conformance");
    cfg.claim_batch_size = 10;
    cfg.utc_offset_minutes = 0;
    cfg.channel_access_layer_enabled = true;
    cfg
}

fn full_outside_tools() -> (Value, Value, Value) {
    (
        json!([
            {"type": "function", "function": {"name": "workspace_action_propose"}},
            {"type": "function", "function": {"name": "personal_app_fetch"}}
        ]),
        json!([
            momo_agent::tools::WORKSPACE_ACTION_PROPOSE,
            momo_agent::tools::CARD_SUGGEST,
            momo_agent::tools::MEMORY_SUGGEST,
            momo_agent::tools::MEMORY_SEARCH,
            momo_agent::tools::WORK_SESSION_SPAWN,
        ]),
        json!([
            {"tool_name": "personal_app_fetch", "approval_policy": "never", "risk": "read_only"}
        ]),
    )
}

fn prompt_corpus(call: &momo_agent_worker::provider::ObservedCall) -> String {
    call.messages
        .iter()
        .map(|m| format!("[{}] {}", m.role, m.content))
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB (#7755)"]
async fn signal_worker_strips_tools_blocks_team_memory_narrows_thread_and_refuses_layer2_calls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;
    let fx = seed_fixture(&su, &wp).await;
    let _keep = (
        fx.hook1,
        fx.hook2,
        fx.earlier_mention,
        fx.other_thread,
        fx.other_addr_sig,
    );
    let (tools_json, enabled_tools_json, grants_json) = full_outside_tools();

    // -------------------------------------------------------------------------
    // 0. Positive control: non-signal mention turn receives seeded team memory,
    //    offered tools, and tier-③ channel context.
    // -------------------------------------------------------------------------
    let normal_run_id = {
        let ws = fx.ws;
        let channel = fx.channel;
        let human = fx.human;
        let agent = fx.agent;
        let wide = fx.wide_recent.clone();
        let tools_c = tools_json.clone();
        let enabled_c = enabled_tools_json.clone();
        let grants_c = grants_json.clone();
        with_tenant_tx(&wp, ws, move |conn| {
            Box::pin(async move {
                let trigger = send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(channel, human, "일반 멘션 질문".to_string()),
                )
                .await?;
                let created = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: channel,
                        trigger: RunTrigger::Mention {
                            message_id: trigger.message.id,
                            agent_member_id: agent,
                        },
                        parent_run_id: None,
                        max_steps: 20,
                        depth: 0,
                        input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention"}),
                    },
                )
                .await?;
                let payload = json!({
                    "run_id": created.id,
                    "workspace_id": ws,
                    "channel_id": channel,
                    "agent_member_id": agent,
                    "author_member_id": human,
                    "trigger_message_id": trigger.message.id,
                    "trigger_message_seq": trigger.message.seq,
                    "model": "test-model",
                    "prompt": "일반 멘션 질문",
                    "recent_messages": wide,
                    "tools": tools_c,
                    "enabled_tools": enabled_c,
                    "tool_grants": grants_c,
                    "max_output_tokens": 256,
                    "delivery": "worker",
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
        .expect("enqueue normal mention")
    };
    let pos_provider = Arc::new(MockChatProvider::echo());
    let pos_worker = AgentWorker::new(
        wp.clone(),
        Arc::clone(&pos_provider) as Arc<dyn ChatProvider>,
        worker_config(),
    );
    assert_eq!(
        pos_worker
            .drain_once()
            .await
            .expect("drain positive")
            .answered,
        1
    );
    let pos_calls = pos_provider.calls();
    assert_eq!(pos_calls.len(), 1);
    assert!(
        !pos_calls[0].tools.is_empty(),
        "positive control must offer operator tools"
    );
    assert!(
        !pos_calls[0].momo_tools.is_empty(),
        "positive control must offer built-in momo_tools"
    );
    let pos_prompt = prompt_corpus(&pos_calls[0]);
    assert!(
        pos_prompt.contains(CANARY_DIGEST),
        "positive control must serve seeded team memory (proving serving is active): {pos_prompt}"
    );
    let pos_receipts: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_serving WHERE run_id = $1")
            .bind(normal_run_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(pos_receipts, 1, "positive control writes 1 mem_serving row");

    // -------------------------------------------------------------------------
    // 1. Signal turn (webhook-authored trigger + wide recent_messages at tier ③):
    //    Layer-1 tools=0, momo_tools=0, team memory=0, thread-only context,
    //    reply pinned to `sig_root`.
    // -------------------------------------------------------------------------
    let sig_run_1 = {
        let ws = fx.ws;
        let channel = fx.channel;
        let agent = fx.agent;
        let addr1 = fx.addr1;
        let sig_root = fx.sig_root;
        let wide = fx.wide_recent.clone();
        let tools_c = tools_json.clone();
        let enabled_c = enabled_tools_json.clone();
        let grants_c = grants_json.clone();
        with_tenant_tx(&wp, ws, move |conn| {
            Box::pin(async move {
                let signal_id = Uuid::new_v4();
                let created = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: channel,
                        trigger: RunTrigger::Mention {
                            message_id: sig_root,
                            agent_member_id: agent,
                        },
                        parent_run_id: None,
                        max_steps: 20,
                        depth: 0,
                        input: json!({
                            "schema": "momo.agent_run.input.v0",
                            "surface": "mention",
                            "wake_reason": "signal",
                            "signal": {"id": signal_id.to_string(), "address_id": addr1.to_string()},
                        }),
                    },
                )
                .await?;
                let payload = json!({
                    "run_id": created.id,
                    "workspace_id": ws,
                    "channel_id": channel,
                    "agent_member_id": agent,
                    "trigger_message_id": sig_root,
                    "model": "test-model",
                    "prompt": CANARY_SIG_ROOT,
                    "wake_reason": "signal",
                    "signal": {"id": signal_id.to_string(), "address_id": addr1.to_string()},
                    "recent_messages": wide,
                    "tools": tools_c,
                    "enabled_tools": enabled_c,
                    "tool_grants": grants_c,
                    "max_output_tokens": 256,
                    "delivery": "worker",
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
        .expect("enqueue signal turn 1")
    };
    let sig_provider_1 = Arc::new(MockChatProvider::echo());
    let sig_worker_1 = AgentWorker::new(
        wp.clone(),
        Arc::clone(&sig_provider_1) as Arc<dyn ChatProvider>,
        worker_config(),
    );
    assert_eq!(
        sig_worker_1
            .drain_once()
            .await
            .expect("drain signal 1")
            .answered,
        1
    );
    let sig_calls_1 = sig_provider_1.calls();
    assert_eq!(sig_calls_1.len(), 1);
    assert!(
        sig_calls_1[0].tools.is_empty(),
        "signal turn must pass 0 operator tools: {:?}",
        sig_calls_1[0].tools
    );
    assert!(
        sig_calls_1[0].momo_tools.is_empty(),
        "signal turn must pass 0 built-in/private momo_tools: {:?}",
        sig_calls_1[0].momo_tools
    );
    let sig_prompt_1 = prompt_corpus(&sig_calls_1[0]);
    assert!(sig_prompt_1.contains(CANARY_SIG_ROOT), "{sig_prompt_1}");
    assert!(sig_prompt_1.contains(CANARY_SIG_REPLY), "{sig_prompt_1}");
    for forbidden in [
        CANARY_OTHER_THREAD,
        CANARY_OTHER_ADDR,
        CANARY_EARLIER_MENTION,
        CANARY_DIGEST,
        "<기억 참고자료>",
    ] {
        assert!(
            !sig_prompt_1.contains(forbidden),
            "signal turn prompt leaked `{forbidden}`:\n{sig_prompt_1}"
        );
    }
    let reply_root_1: Option<Uuid> =
        sqlx::query_scalar("SELECT root_id FROM message WHERE run_id = $1 AND type = 'text'")
            .bind(sig_run_1)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        reply_root_1,
        Some(fx.sig_root),
        "signal worker reply must land inside signal thread"
    );

    // -------------------------------------------------------------------------
    // 2. Signal turn with HUMAN-authored trigger inside signal thread,
    //    outbox payload OMITTING `wake_reason` & `signal` (testing StartGate DB sync),
    //    AND MockChatProvider emitting an outside tool call (`workspace_action_propose`):
    //    - Team memory block = 0 AND 0 `mem_serving` rows (deleting `lib.rs:1723` goes RED!)
    //    - Layer-1 tools = 0 & momo_tools = 0 (proving DB sync ran before request assembly)
    //    - Layer-2 call refusal: 0 `approval` rows, 0 `tool_call` messages, 0 `tool_result`
    //      messages, run succeeds with refusal notice (deleting `lib.rs:2364` goes RED!)
    // -------------------------------------------------------------------------
    let sig_run_2 = {
        let ws = fx.ws;
        let channel = fx.channel;
        let human = fx.human;
        let agent = fx.agent;
        let addr1 = fx.addr1;
        let sig_reply = fx.sig_reply;
        let wide = fx.wide_recent.clone();
        let tools_c = tools_json.clone();
        let enabled_c = enabled_tools_json.clone();
        let grants_c = grants_json.clone();
        with_tenant_tx(&wp, ws, move |conn| {
            Box::pin(async move {
                let signal_id = Uuid::new_v4();
                let created = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: channel,
                        trigger: RunTrigger::Mention {
                            message_id: sig_reply,
                            agent_member_id: agent,
                        },
                        parent_run_id: None,
                        max_steps: 20,
                        depth: 0,
                        input: json!({
                            "schema": "momo.agent_run.input.v0",
                            "surface": "mention",
                            "wake_reason": "signal",
                            "signal": {"id": signal_id.to_string(), "address_id": addr1.to_string()},
                        }),
                    },
                )
                .await?;
                // Deliberately omit `wake_reason` and `signal` from the outbox payload so ONLY
                // the DB sync (`is_signal_run_in_tx`) marks this turn as a signal run.
                let payload = json!({
                    "run_id": created.id,
                    "workspace_id": ws,
                    "channel_id": channel,
                    "agent_member_id": agent,
                    "author_member_id": human,
                    "trigger_message_id": sig_reply,
                    "model": "test-model",
                    "prompt": CANARY_SIG_REPLY,
                    "recent_messages": wide,
                    "tools": tools_c,
                    "enabled_tools": enabled_c,
                    "tool_grants": grants_c,
                    "max_output_tokens": 256,
                    "delivery": "worker",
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
        .expect("enqueue signal turn 2")
    };
    let sig_provider_2 =
        Arc::new(
            MockChatProvider::echo().with_tool_calls([vec![ProviderToolCall {
                id: "call_signal_outside_1".to_string(),
                name: momo_agent::tools::WORKSPACE_ACTION_PROPOSE.to_string(),
                arguments: r#"{"actionId":"invite.create","args":{}}"#.to_string(),
            }]]),
        );
    let sig_worker_2 = AgentWorker::new(
        wp.clone(),
        Arc::clone(&sig_provider_2) as Arc<dyn ChatProvider>,
        worker_config(),
    );
    // The database refuses the refusal four times: the next claim says it, and the model is not asked again
    // (ADR-0245 CQ2-8).
    let refusal = Refusal::of(&su, Write::words_of(fx.agent), 4).await;
    let refused = sig_worker_2.drain_once().await.expect("drain signal 2");
    assert_eq!((refused.requeued, refused.answered), (1, 0), "{refused:?}");
    sqlx::query("UPDATE outbox SET available_at = now() WHERE payload->>'run_id' = $1::text")
        .bind(sig_run_2)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        sig_worker_2
            .drain_once()
            .await
            .expect("drain signal 2 again")
            .answered,
        1
    );
    refusal.lift().await;

    let sig_calls_2 = sig_provider_2.calls();
    assert_eq!(sig_calls_2.len(), 1);
    assert!(
        sig_calls_2[0].tools.is_empty(),
        "DB-synced signal turn must strip operator tools: {:?}",
        sig_calls_2[0].tools
    );
    assert!(
        sig_calls_2[0].momo_tools.is_empty(),
        "DB-synced signal turn must strip momo_tools (including memory_search): {:?}",
        sig_calls_2[0].momo_tools
    );
    let sig_prompt_2 = prompt_corpus(&sig_calls_2[0]);
    for forbidden in [
        CANARY_DIGEST,
        "<기억 참고자료>",
        CANARY_OTHER_THREAD,
        CANARY_OTHER_ADDR,
        CANARY_EARLIER_MENTION,
    ] {
        assert!(
            !sig_prompt_2.contains(forbidden),
            "DB-synced signal turn leaked `{forbidden}`:\n{sig_prompt_2}"
        );
    }
    let sig2_receipts: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_serving WHERE run_id = $1")
            .bind(sig_run_2)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        sig2_receipts, 0,
        "signal run with human-authored trigger must record 0 mem_serving receipts"
    );
    let approvals: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1")
            .bind(fx.ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        approvals, 0,
        "layer-2 refusal must create 0 approval cards when provider emits outside tool call"
    );
    let tool_msgs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE run_id = $1 AND type IN ('tool_call', 'tool_result')",
    )
    .bind(sig_run_2)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        tool_msgs, 0,
        "layer-2 refusal must write 0 tool_call/tool_result messages"
    );
    let (run2_status, reply2_body, reply2_root): (String, Option<String>, Option<Uuid>) =
        sqlx::query_as(
            "SELECT r.status::text, m.body, m.root_id \
               FROM agent_run r \
               LEFT JOIN message m ON m.run_id = r.id AND m.type = 'text' \
              WHERE r.id = $1",
        )
        .bind(sig_run_2)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(run2_status, "succeeded");
    assert_eq!(
        reply2_body.as_deref(),
        Some("신호 실행에서 허용되지 않은 도구 호출을 거절했어요.")
    );
    assert_eq!(reply2_root, Some(fx.sig_root));

    // -------------------------------------------------------------------------
    // 3. Lost signal scope (address revoked after enqueue) → 0 provider calls,
    //    0 posted messages, run cancelled.
    // -------------------------------------------------------------------------
    let sig_run_3 = {
        let ws = fx.ws;
        let channel = fx.channel;
        let agent = fx.agent;
        let addr1 = fx.addr1;
        let hook1 = fx.hook1;
        with_tenant_tx(&wp, ws, move |conn| {
            Box::pin(async move {
                let signal_id = Uuid::new_v4();
                // A fresh signal message of its own: a run is keyed by (trigger message, agent), so
                // reusing `sig_root` would hand back turn 1's finished run and this turn would be
                // skipped for being finished, not for the revoked address the section is about.
                let sig_root = send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(channel, hook1, "SIG-ROOT-3-7755 주소1 두 번째 신호".to_string()),
                )
                .await?
                .message
                .id;
                let created = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: channel,
                        trigger: RunTrigger::Mention {
                            message_id: sig_root,
                            agent_member_id: agent,
                        },
                        parent_run_id: None,
                        max_steps: 20,
                        depth: 0,
                        input: json!({
                            "schema": "momo.agent_run.input.v0",
                            "surface": "mention",
                            "wake_reason": "signal",
                            "signal": {"id": signal_id.to_string(), "address_id": addr1.to_string()},
                        }),
                    },
                )
                .await?;
                let payload = json!({
                    "run_id": created.id,
                    "workspace_id": ws,
                    "channel_id": channel,
                    "agent_member_id": agent,
                    "trigger_message_id": sig_root,
                    "model": "test-model",
                    "prompt": CANARY_SIG_ROOT,
                    "wake_reason": "signal",
                    "signal": {"id": signal_id.to_string(), "address_id": addr1.to_string()},
                    "max_output_tokens": 256,
                    "delivery": "worker",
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
        .expect("enqueue signal turn 3")
    };
    sqlx::query(
        // Since migration 014 a revoke is all-or-nothing (`webhook_installation_revoke_ck`):
        // revoked_at, revoked_by and revoked_audit_id together, as the revoke route writes them.
        "UPDATE webhook_installation SET ingress_status = 'revoked', revoked_at = now(), \
                revoked_by = created_by, revoked_audit_id = created_audit_id \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(fx.ws)
    .bind(fx.addr1)
    .execute(&su)
    .await
    .unwrap();

    let sig_provider_3 = Arc::new(MockChatProvider::echo());
    let sig_worker_3 = AgentWorker::new(
        wp.clone(),
        Arc::clone(&sig_provider_3) as Arc<dyn ChatProvider>,
        worker_config(),
    );
    let stats_3 = sig_worker_3.drain_once().await.expect("drain signal 3");
    assert_eq!(stats_3.claimed, 1);
    assert_eq!(stats_3.answered, 0);
    assert_eq!(stats_3.skipped, 1);
    assert!(
        sig_provider_3.calls().is_empty(),
        "revoked address signal run must make 0 provider calls"
    );
    let run3_status: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(sig_run_3)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(run3_status, "cancelled");
    let run3_msgs: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE run_id = $1")
        .bind(sig_run_3)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(run3_msgs, 0);
}
