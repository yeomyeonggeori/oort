//! #7377 / ADR-0196 증보 2026-12-02 · ADR-0229 D2 · D3 — byte-identical contrast proof for
//! `momo-agent-worker`.
//!
//! Turning `MEMORY_READ_TOOLS_ENABLED` or `MEMORY_OFF_SERVER_DELIVERY_ENABLED` on or off (all
//! four combinations) must produce byte-for-byte identical:
//! 1. model request (`provider`, `model`, `max_tokens`, `tools`, `momo_tools`, and every non-clock
//!    message including the served `<기억 참고자료>` digest + item block),
//! 2. posted agent reply message body, and
//! 3. `mem_serving` receipt (`digest_ids`, `item_ids`, `withheld_count`, `budget_chars`,
//!    `used_chars`).
//!
//! #7377 only lands the switch plumbing and changes no worker behavior yet.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test memory_operator_switches_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

use std::sync::Arc;

use momo_agent::memory as mem;
use momo_agent::memory_items::{self as mem_items, ItemOutcome, NewItem};
use momo_agent::{create_agent_run_in_tx, MemoryOperatorSwitches, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{ChatProvider, MockChatProvider, ObservedCall};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool, test_lock,
};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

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

struct Fx {
    ws: Uuid,
    alice: Uuid,
    agent: Uuid,
    channel: Uuid,
}

async fn seed(su: &PgPool) -> Fx {
    seed_with(su, true).await
}

async fn seed_with(su: &PgPool, team_memory_granted: bool) -> Fx {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("sw7377-{}", ws.simple()))
        .execute(su)
        .await
        .expect("workspace");

    let alice = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', '앨리스', $3)",
    )
    .bind(alice)
    .bind(ws)
    .bind(format!("alice-{}", &alice.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("alice member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(alice)
    .execute(su)
    .await
    .expect("alice workspace_membership");

    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', 'hermes', $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(format!("agent-{}", &agent.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50)",
    )
    .bind(agent)
    .bind(ws)
    .execute(su)
    .await
    .expect("agent row");

    // 팀 기억 허용(ADR-0229 R55): 관리자가 에이전트별로 허용한 뒤에야 서빙 입구가 기억을 싣는다
    // (#7353 `mem_run_team_memory_ok`). 허용 행이 없으면 싣지도 기록하지도 않는다.
    let admin = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', '관리자', $3)",
    )
    .bind(admin)
    .bind(ws)
    .bind(format!("admin-{}", &admin.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("admin member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'admin')",
    )
    .bind(ws)
    .bind(admin)
    .execute(su)
    .await
    .expect("admin workspace_membership");
    if team_memory_granted {
        sqlx::query(
            "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
             VALUES ($1, $2, $3, clock_timestamp())",
        )
        .bind(ws)
        .bind(agent)
        .bind(admin)
        .execute(su)
        .await
        .expect("grant team memory to the agent");
    }

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) \
         VALUES ($1, $2, 'public', $3)",
    )
    .bind(channel)
    .bind(ws)
    .bind(format!("c7377-{}", &channel.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in [alice, agent] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }

    Fx {
        ws,
        alice,
        agent,
        channel,
    }
}

async fn post_msg(wp: &PgPool, ws: Uuid, channel: Uuid, author: Uuid, body: &str) -> (Uuid, i64) {
    let body = body.to_string();
    with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let sent =
                send_message_in_tx(conn, ws, NewMessage::text(channel, author, body)).await?;
            Ok((sent.message.id, sent.message.seq))
        })
    })
    .await
    .expect("send message")
}

async fn seed_digest_and_item(wp: &PgPool, fx: &Fx) -> (Uuid, Uuid) {
    let mut evidence = Vec::new();
    for idx in 0..2 {
        evidence.push(
            post_msg(
                wp,
                fx.ws,
                fx.channel,
                fx.alice,
                &format!("배포 일정은 다음 주 화요일로 확정했어요 {idx}"),
            )
            .await,
        );
    }
    let refs: Vec<mem::EvidenceRef> = evidence
        .iter()
        .map(|(id, seq)| mem::EvidenceRef {
            message_id: *id,
            seq: *seq,
            edited_at: None,
        })
        .collect();
    let (from_seq, to_seq) = (evidence.first().unwrap().1, evidence.last().unwrap().1);
    let read_at = with_tenant_tx(wp, fx.ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("read clock");

    let channel = fx.channel;
    let digest_id = mem::with_memory_tx(wp, fx.ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id: channel,
                    thread_root_id: None,
                    level: "window",
                    from_seq,
                    to_seq,
                    body: "배포 일정은 다음 주 화요일로 정했어요.",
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
        kind: "decision",
        body: "배포 일정은 다음 주 화요일로 확정".to_string(),
        subject_key: None,
        evidence: evidence.iter().map(|(id, _)| *id).collect(),
        confidence: 0.9,
        ephemeral: false,
    };
    let item_id = match mem::with_memory_tx(wp, fx.ws, move |conn| {
        Box::pin(async move { mem_items::add_item(conn, digest_id, &item, "test-model").await })
    })
    .await
    .expect("add_item")
    {
        ItemOutcome::Added(id) => id,
        other => panic!("expected Added item, got {other:?}"),
    };
    (digest_id, item_id)
}

async fn enqueue_turn(wp: &PgPool, fx: &Fx, prompt: &str) -> Uuid {
    let ws = fx.ws;
    let channel = fx.channel;
    let alice = fx.alice;
    let agent = fx.agent;
    let prompt = prompt.to_string();
    with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let trigger =
                send_message_in_tx(conn, ws, NewMessage::text(channel, alice, prompt.clone()))
                    .await?;
            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: channel,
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
                        "prompt": prompt,
                    }),
                },
            )
            .await?;
            let payload = json!({
                "run_id": run.id,
                "workspace_id": ws,
                "channel_id": channel,
                "agent_member_id": agent,
                "author_member_id": alice,
                "trigger_message_id": trigger.message.id,
                "trigger_message_seq": trigger.message.seq,
                "model": "hermes-agent",
                "prompt": prompt,
                "enabled_tools": ["card_suggest", "work.session.end"],
                "recent_messages": [{
                    "message_id": trigger.message.id,
                    "channel_id": channel,
                    "seq": trigger.message.seq,
                    "author_member_id": alice,
                    "author_kind": "human",
                    "author_display": "앨리스",
                    "type": "text",
                    "body": prompt,
                }],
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
            .map_err(momo_db::DbError::from)?;
            Ok(run.id)
        })
    })
    .await
    .expect("enqueue turn")
}

/// Canonical byte snapshot of an `ObservedCall` for cross-switch equality.
/// Replaces only the wall-clock `현재 시각:` line with a fixed placeholder so a minute rollover
/// during the test cannot cause a false failure while every other byte (memory block, momo_tools,
/// wire, provider, model, base_url, user turn) is compared verbatim.
fn canonical_request_bytes(req: &ObservedCall) -> Vec<u8> {
    let messages: Vec<Value> = req
        .messages
        .iter()
        .map(|msg| {
            let content = if msg.role == "system" && msg.content.starts_with("현재 시각:") {
                "<clock-line>".to_string()
            } else {
                msg.content.clone()
            };
            json!({
                "role": msg.role,
                "content": content,
            })
        })
        .collect();
    serde_json::to_vec(&json!({
        "provider": req.provider,
        "model": req.model,
        "base_url": req.base_url,
        "account_id": req.account_id,
        "wire": format!("{:?}", req.wire),
        "messages": messages,
        "momo_tools": req.momo_tools,
    }))
    .expect("serialize canonical request")
}

type ServingReceipt = (Vec<Uuid>, Vec<Uuid>, i32, i32, i32);

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn turning_operator_switches_on_or_off_produces_byte_identical_reply_serving_and_tool_list() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let wp = momo_worker_pool().await;
    let fx = seed(&su).await;
    let (digest_id, item_id) = seed_digest_and_item(&wp, &fx).await;

    let mut baseline_request: Option<Vec<u8>> = None;
    let mut baseline_memory_block: Option<Vec<u8>> = None;
    let mut baseline_reply_body: Option<Vec<u8>> = None;
    let mut baseline_receipt: Option<ServingReceipt> = None;

    for read_tools_enabled in [false, true] {
        for off_server_delivery_enabled in [false, true] {
            let switches = MemoryOperatorSwitches {
                read_tools_enabled,
                off_server_delivery_enabled,
                agent_default_enabled: true,
            };
            let run_id = enqueue_turn(&wp, &fx, "@hermes 배포 일정 결정이 뭐였지?").await;

            let provider = Arc::new(MockChatProvider::scripted([(
                "",
                "다음 주 화요일로 결정됐어요.",
            )]));
            let mut cfg =
                WorkerConfig::for_target(database_url()).with_env_bearer("sk-test-7377-key");
            cfg.claim_batch_size = 10;
            cfg.utc_offset_minutes = 0;
            cfg.memory.operator_switches = switches;

            let worker =
                AgentWorker::new(wp.clone(), provider.clone() as Arc<dyn ChatProvider>, cfg);
            worker.drain_once().await.expect("drain_once");

            let calls = provider.calls();
            assert_eq!(calls.len(), 1, "expected 1 model call for {switches:?}");
            let req = &calls[0];

            // Confirm the memory serving block (digest + item) and tool list were actually populated.
            let memory_block = req
                .messages
                .iter()
                .find(|m| m.role == "system" && m.content.contains("<기억 참고자료>"))
                .expect("memory serving block must be present")
                .content
                .as_bytes()
                .to_vec();
            let memory_text = std::str::from_utf8(&memory_block).expect("utf-8 memory block");
            assert!(
                memory_text.contains("배포 일정은 다음 주 화요일로 정했어요."),
                "served digest must appear in memory block"
            );
            assert!(
                memory_text.contains("<기억 항목 참고자료>")
                    && memory_text.contains("배포 일정은 다음 주 화요일로 확정"),
                "served item must appear in memory block"
            );
            assert_eq!(
                req.momo_tools.len(),
                2,
                "enabled momo tools must be populated"
            );

            let request_bytes = canonical_request_bytes(req);

            let reply_body: String = sqlx::query_scalar(
                "SELECT body FROM message WHERE run_id = $1 ORDER BY seq DESC LIMIT 1",
            )
            .bind(run_id)
            .fetch_one(&su)
            .await
            .expect("posted reply message");
            let reply_bytes = reply_body.into_bytes();

            let receipt_row = sqlx::query(
                "SELECT digest_ids, item_ids, withheld_count, budget_chars, used_chars \
                   FROM mem_serving WHERE run_id = $1",
            )
            .bind(run_id)
            .fetch_one(&su)
            .await
            .expect("mem_serving receipt");
            let receipt = (
                receipt_row.get::<Vec<Uuid>, _>("digest_ids"),
                receipt_row.get::<Vec<Uuid>, _>("item_ids"),
                receipt_row.get::<i32, _>("withheld_count"),
                receipt_row.get::<i32, _>("budget_chars"),
                receipt_row.get::<i32, _>("used_chars"),
            );
            assert_eq!(receipt.0, vec![digest_id]);
            assert_eq!(receipt.1, vec![item_id]);

            match &baseline_request {
                Some(expected) => assert_eq!(
                    &request_bytes, expected,
                    "ChatRequest (prompt + serving + tool list) bytes drifted for {switches:?}"
                ),
                None => baseline_request = Some(request_bytes),
            }
            match &baseline_memory_block {
                Some(expected) => assert_eq!(
                    &memory_block, expected,
                    "memory serving block bytes drifted for {switches:?}"
                ),
                None => baseline_memory_block = Some(memory_block),
            }
            match &baseline_reply_body {
                Some(expected) => assert_eq!(
                    &reply_bytes, expected,
                    "reply message bytes drifted for {switches:?}"
                ),
                None => baseline_reply_body = Some(reply_bytes),
            }
            match &baseline_receipt {
                Some(expected) => assert_eq!(
                    &receipt, expected,
                    "mem_serving receipt drifted for {switches:?}"
                ),
                None => baseline_receipt = Some(receipt),
            }
        }
    }
}

/// Negative control for the fixture above: the same digest + item, same turn, but no admin grant
/// for the agent. The serving entry must not load the memory block nor write a receipt — proving
/// the passing test's block comes from the grant and not from a fixture that serves regardless.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn without_a_team_memory_grant_no_serving_block_and_no_receipt_under_any_switch() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let wp = momo_worker_pool().await;
    let fx = seed_with(&su, false).await;
    seed_digest_and_item(&wp, &fx).await;

    for read_tools_enabled in [false, true] {
        for off_server_delivery_enabled in [false, true] {
            let switches = MemoryOperatorSwitches {
                read_tools_enabled,
                off_server_delivery_enabled,
                agent_default_enabled: true,
            };
            let run_id = enqueue_turn(&wp, &fx, "@hermes 배포 일정 결정이 뭐였지?").await;
            let provider = Arc::new(MockChatProvider::scripted([(
                "",
                "다음 주 화요일로 결정됐어요.",
            )]));
            let mut cfg =
                WorkerConfig::for_target(database_url()).with_env_bearer("sk-test-7408-key");
            cfg.claim_batch_size = 10;
            cfg.utc_offset_minutes = 0;
            cfg.memory.operator_switches = switches;
            let worker =
                AgentWorker::new(wp.clone(), provider.clone() as Arc<dyn ChatProvider>, cfg);
            worker.drain_once().await.expect("drain_once");

            let calls = provider.calls();
            assert_eq!(calls.len(), 1, "expected 1 model call for {switches:?}");
            assert!(
                !calls[0]
                    .messages
                    .iter()
                    .any(|m| m.content.contains("<기억 참고자료>")),
                "an agent without a live team-memory grant must get no memory block ({switches:?})"
            );
            let receipts: i64 =
                sqlx::query_scalar("SELECT count(*) FROM mem_serving WHERE run_id = $1")
                    .bind(run_id)
                    .fetch_one(&su)
                    .await
                    .expect("count receipts");
            assert_eq!(
                receipts, 0,
                "no serving receipt without a grant ({switches:?})"
            );
        }
    }
}
