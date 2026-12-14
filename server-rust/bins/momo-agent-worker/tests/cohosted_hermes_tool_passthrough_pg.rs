//! #7370 — does the co-hosted Hermes hand the tool the worker offers to its model, and does the model's
//! call come back to the worker? (ADR-0203 D6 · ADR-0196 증보 2026-12-02 불변식 4.)
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated PostgreSQL 18:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test cohosted_hermes_tool_passthrough_pg -- --ignored --test-threads=1
//! ```
//!
//! **The finding this file pins: 닿지 않음 (the offered tool does not reach the model).** At the pinned
//! Hermes (v0.22.2, commit `d923a5eb487a17c0a68801bba9ef0f56c81040a8`), `POST /v1/chat/completions`
//! reads `messages`, `stream`, `model`, `provider`, `model_options` and `metadata` from the body; `tools`
//! and `tool_choice` are only idempotency fingerprint keys. The agent behind it is built with the toolsets
//! of the `api_server` platform config, and the answer's `message` carries `role` and `content` and never
//! `tool_calls` (`gateway/platforms/api_server_openai_routes.py:636-841`, `gateway/platforms/api_server.py:333-355,
//! 2373-2412`). That is a reading of the source. By default the fake below answers in that shape: it copies
//! the shape and does not prove what Hermes does.
//!
//! **Live mode.** With `OORT_7370_LIVE_HERMES_URL` (`http://127.0.0.1:<port>/v1`) and
//! `OORT_7370_LIVE_HERMES_KEY` set, the same fake keeps the request it captured and forwards it to that
//! running Hermes, so the same assertions judge the real server. If a live run answers with a call, the
//! first test goes red and the finding is no longer 닿지 않음; whether it is 닿음 or 일부만 then depends on
//! whether the tool's result has a way back to the model.
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `the_cohosted_hermes_turn_offers_the_tool_and_gets_no_call_back` | stop putting `momo_tools` on the chat wire, or stop sending the profile's tools on a pinned turn (precondition); a Hermes that returns `tool_calls` for the offered tool (the verdict flips to 닿음) |
//! | `a_server_that_returns_the_call_gets_exactly_one_tool_call_line` | stop reading `tool_calls` off a chat answer, or stop recording the call. Without this test the zero above could come from a missing read and not from Hermes |

#[path = "common/fake_hermes.rs"]
mod fake_hermes;

use std::time::Duration;

use fake_hermes::{Behavior, FakeHermes};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::http_provider;
use momo_agent_worker::{AgentWorker, DrainStats, WorkerConfig};
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{upsert_agent_pin, EgressPolicy, PinKind, ProviderConfig, ProviderMode};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

/// The tool switched on for the agent: one that already exists (`momo_agent::tools::MEMORY_SUGGEST`).
/// Its catalog name is already a valid wire name, so the request carries it under the same spelling.
const TOOL: &str = "memory_suggest";
const FAKE_BEARER: &str = "hermes-env-7370-probe";
const ANSWER: &str = "도구 없이 답했어요 (7370)";

struct Tenant {
    workspace_id: Uuid,
    human_id: Uuid,
    agent_id: Uuid,
    channel_id: Uuid,
}

/// The claim is global and the link and pin rows are instance-wide, so each test starts from empty.
async fn reset_instance(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep residual agent_jobs");
    for table in [
        "agent_provider_pin",
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty instance table");
    }
}

/// One workspace, a person and the Hermes agent in one public channel; the agent pinned to the operator's
/// env link (the co-hosted Hermes, `PinKind::OperatorEnv`).
async fn seed(su: &PgPool) -> Tenant {
    let t = Tenant {
        workspace_id: Uuid::new_v4(),
        human_id: Uuid::new_v4(),
        agent_id: Uuid::new_v4(),
        channel_id: Uuid::new_v4(),
    };
    let ws = t.workspace_id;
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(ws.to_string())
        .execute(su)
        .await
        .expect("workspace");
    for (id, kind) in [(t.human_id, "human"), (t.agent_id, "agent")] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
        )
        .bind(id)
        .bind(ws)
        .bind(kind)
        .bind(kind)
        .bind(id.to_string())
        .execute(su)
        .await
        .expect("member");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
        )
        .bind(ws)
        .bind(id)
        .execute(su)
        .await
        .expect("workspace_membership");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', $3, 4, 50)",
    )
    .bind(t.agent_id)
    .bind(ws)
    .bind(t.human_id)
    .execute(su)
    .await
    .expect("agent");
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(t.channel_id)
        .bind(ws)
        .bind(format!("c7370-{}", &t.channel_id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(t.channel_id)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in [t.human_id, t.agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(t.channel_id)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }
    let (by, agent) = (t.human_id, t.agent_id);
    with_provider_link_admin_tx(su, ws, move |conn| {
        Box::pin(async move {
            upsert_agent_pin(conn, ws, agent, PinKind::OperatorEnv, None, None, by).await?;
            Ok(())
        })
    })
    .await
    .expect("pin env");
    t
}

/// A mention turn as the send route freezes it, with `TOOL` switched on in the agent's profile
/// (`enabled_tools`) and a question that asks for exactly that tool.
async fn ask(pool: &PgPool, t: &Tenant) -> Uuid {
    let (workspace_id, channel_id, human, agent) =
        (t.workspace_id, t.channel_id, t.human_id, t.agent_id);
    let body =
        "@hermes 방금 정한 배포 요일(목요일)을 팀 기억으로 제안해 줘. memory_suggest 도구를 써 줘.";
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let sent = send_message_in_tx(conn, workspace_id, NewMessage::text(channel_id, human, body.to_string())).await?;
            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention { message_id: sent.message.id, agent_member_id: agent },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention", "prompt": body, "depth": 0}),
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "publish",
                &json!({
                    "run_id": created.id, "workspace_id": workspace_id, "channel_id": channel_id,
                    "agent_member_id": agent, "author_member_id": human,
                    "trigger_message_id": sent.message.id, "trigger_message_seq": sent.message.seq,
                    "model": "hermes-agent", "model_source": "agent", "prompt": body,
                    "recent_messages": [{
                        "message_id": sent.message.id, "channel_id": channel_id, "seq": sent.message.seq,
                        "author_member_id": human, "author_kind": "human", "author_display": "human",
                        "type": "text", "body": body,
                    }],
                    "enabled_tools": [TOOL],
                    "max_output_tokens": 256, "depth": 0, "delivery": "worker",
                    "created_from": "server.message_send.agent_mention.v0",
                }),
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(created.id)
        })
    })
    .await
    .expect("enqueue mention")
}

/// A worker whose env link is `fake`, called through the real guarded chat/completions provider with the
/// loopback allowed for exactly that base URL (the fake is reached, so a zero below is a measurement).
async fn worker(fake: &FakeHermes) -> AgentWorker {
    let base = fake.base_url();
    let mut config = WorkerConfig::for_target(database_url());
    config.claim_batch_size = 10;
    config.provider_link_master_key = Some("conformance-7370-master".to_string());
    config.provider = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: base.clone(),
        bearer: FAKE_BEARER.to_string(),
        allow_local_loopback: false,
    };
    let provider = http_provider(
        Duration::from_secs(300),
        EgressPolicy::default().with_operator_base_url(&base),
    )
    .expect("the guarded provider");
    AgentWorker::new(momo_worker_pool().await, provider, config)
}

async fn drain(worker: &AgentWorker) -> DrainStats {
    let mut total = DrainStats::default();
    for _ in 0..8 {
        let stats = worker.drain_once().await.expect("drain");
        total.claimed += stats.claimed;
        total.answered += stats.answered;
        total.skipped += stats.skipped;
        total.failed += stats.failed;
        if stats.claimed == 0 {
            break;
        }
    }
    total
}

/// `(type, body, props)` of every message the agent wrote in the channel, read as the non-bypass app role.
async fn agent_lines(t: &Tenant) -> Vec<(String, String, Value)> {
    let (ws, channel, agent) = (t.workspace_id, t.channel_id, t.agent_id);
    with_tenant_tx(&momo_app_pool().await, ws, move |conn| {
        Box::pin(async move {
            let rows = sqlx::query(
                "SELECT type::text AS kind, COALESCE(body, '') AS body, props FROM message \
                  WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3 ORDER BY seq",
            )
            .bind(ws)
            .bind(channel)
            .bind(agent)
            .fetch_all(&mut *conn)
            .await?;
            Ok(rows.iter().map(|row| (row.get("kind"), row.get("body"), row.get("props"))).collect::<Vec<_>>())
        })
    })
    .await
    .expect("read the agent's lines")
}

/// The precondition both verdicts rest on: the first request on the wire carried `TOOL` as a function.
fn assert_tool_was_offered(fake: &FakeHermes) {
    let seen = fake.seen();
    let first = seen
        .first()
        .expect("the worker's request reached the env link");
    let body: Value = serde_json::from_str(&first.body).expect("a JSON request body");
    let names: Vec<&str> = body["tools"]
        .as_array()
        .map(|tools| {
            tools
                .iter()
                .filter_map(|tool| tool["function"]["name"].as_str())
                .collect()
        })
        .unwrap_or_default();
    assert!(
        names.contains(&TOOL),
        "the request to the co-hosted Hermes must carry {TOOL} in `tools` before any verdict is read; it carried {names:?}"
    );
}

fn tool_call_lines(lines: &[(String, String, Value)]) -> Vec<&(String, String, Value)> {
    lines
        .iter()
        .filter(|(kind, _, _)| kind == "tool_call")
        .collect()
}

/// 닿지 않음: the tool is offered on the request, and the co-hosted Hermes answers in text with no call.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_cohosted_hermes_turn_offers_the_tool_and_gets_no_call_back() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    let live = std::env::var("OORT_7370_LIVE_HERMES_URL")
        .ok()
        .filter(|url| !url.trim().is_empty());
    let behavior = match &live {
        Some(base_url) => Behavior::Forward {
            base_url: base_url.clone(),
            bearer: std::env::var("OORT_7370_LIVE_HERMES_KEY")
                .expect("OORT_7370_LIVE_HERMES_KEY with the live URL"),
        },
        // Hermes v0.22.2's non-streamed answer: `choices[0].message` with `role` and `content` only.
        None => Behavior::Answer {
            text: ANSWER.to_string(),
            usage: Some((120, 12)),
        },
    };
    let fake = FakeHermes::start(su.clone(), t.workspace_id, behavior).await;
    let w = worker(&fake).await;
    let run = ask(&momo_worker_pool().await, &t).await;
    let stats = drain(&w).await;

    assert_tool_was_offered(&fake);
    let lines = agent_lines(&t).await;
    eprintln!(
        "7370 mode={} run={run} requests={} stats={stats:?} lines={:?}",
        if live.is_some() { "live" } else { "replay" },
        fake.seen().len(),
        lines
            .iter()
            .map(|(kind, body, _)| format!("{kind}: {body}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        tool_call_lines(&lines).len(),
        0,
        "the co-hosted Hermes path is pinned at 닿지 않음: no tool call comes back to the worker"
    );
    assert!(
        lines.iter().any(|(kind, body, props)| kind == "text"
            && !body.trim().is_empty()
            && props.get("error_code").is_none()),
        "the turn ended in a text answer (not a failure notice), so the zero is not a failed turn"
    );
}

/// Positive control for the zero above: the same worker, the same request, a server that returns the
/// model's call. The worker records exactly one call line.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_server_that_returns_the_call_gets_exactly_one_tool_call_line() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let t = seed(&su).await;
    let call = Behavior::CallTool {
        name: TOOL.to_string(),
        arguments: json!({"title": "배포는 목요일", "evidence": [1]}).to_string(),
    };
    let then = Behavior::Answer {
        text: ANSWER.to_string(),
        usage: None,
    };
    let fake = FakeHermes::start(
        su.clone(),
        t.workspace_id,
        Behavior::FirstThen(Box::new(call), Box::new(then)),
    )
    .await;
    let w = worker(&fake).await;
    ask(&momo_worker_pool().await, &t).await;
    drain(&w).await;

    assert_tool_was_offered(&fake);
    let lines = agent_lines(&t).await;
    let calls = tool_call_lines(&lines);
    assert_eq!(
        calls.len(),
        1,
        "one call on the wire is one call line: {lines:?}"
    );
    let (_, body, props) = calls[0];
    assert!(
        body.contains(TOOL) || props.to_string().contains(TOOL),
        "the line names the called tool: {body} {props}"
    );
}
