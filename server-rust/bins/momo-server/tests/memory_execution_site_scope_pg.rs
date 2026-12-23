//! #7788 (접4) — Execution-site memory scope parity (server · owner device · external),
//! separate owner-device teammate delivery grant + device/model/connection binding re-approval,
//! lease/channel rechecks, and fixed-order revocation races.
//!
//! Note on off-server delivery simulation (D26 · ADR-0196:312,434-440):
//! Live Agent Port MCP memory tools and signed owner-device memory delivery are deferred behind
//! D26's execution-site prerequisites. For owner-device (`dev`) and external (`ext`) runs, this
//! suite evaluates the real API entry gate (`evaluate_agent_port_memory_gate_in_tx`, verifying
//! 2-key zero-body verdict JSON) and then runs a **simulated off-server delivery** (`sim_deliver`)
//! over the real PostgreSQL serving & tool-candidate functions (`mem_serve_candidates` +
//! `mem_tool_candidates`) to measure final auto-served content and tool bodies separately on the
//! exact same data.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test memory_execution_site_scope_pg -- --ignored --test-threads=1
//! ```

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::{
    AgentPortMemoryGateCode, AgentPortMemoryGateVerdict, MemoryOperatorSwitches,
    AUDIT_AGENT_TEAM_MEMORY_TEAMMATE_DEVICE_DELIVERY,
    CODE_TEAM_MEMORY_DEVICE_DELIVERY_NOT_LOCAL_MACHINE,
};
use momo_auth::{Principal, PrincipalKind};
use momo_db::sqlx::{self, Row};
use momo_db::PgPool;
use momo_mcp::{encode_lease_handle, LeaseHandle};
use momo_server::auth::FullPersonSession;
use momo_server::routes::agent_port_memory_gate::evaluate_agent_port_memory_gate_in_tx;
use momo_server::routes::agent_team_memory_grants::{
    grant as put_admin_team_memory_grant, put_teammate_device_delivery,
    PutTeammateDeviceDeliveryRequest,
};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_pool_with_max,
    superuser_pool_with_max, test_lock,
};
use serde_json::{json, Value};
use tokio::sync::{oneshot, Barrier};
use uuid::Uuid;

const AUDIENCE: &str = "/v1/mcp/agent-port";
const SEAL_ENV: &str = "fixture-envelope-7788";
const SHARED_MARKER: &str = "MARKER-SHARED-7788";
const TEAMMATE_ONLY_MARKER: &str = "MARKER-TEAMMATE-ONLY-7788";
const OWNER_ONLY_MARKER: &str = "MARKER-OWNER-ONLY-7788";
const FULL_SCOPES: &[&str] = &[
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
];
const BOTH_ON: MemoryOperatorSwitches = MemoryOperatorSwitches {
    read_tools_enabled: true,
    off_server_delivery_enabled: true,
    agent_default_enabled: true,
};

#[derive(Clone)]
struct HostedSite {
    agent: Uuid,
    conn: Uuid,
    token: Uuid,
}

/// Result of a simulated off-server delivery (owner device or external connection):
/// gate verdict (verified 2-key zero-body JSON) + auto-served bodies + tool search bodies.
struct SimDelivery {
    verdict: AgentPortMemoryGateVerdict,
    auto_bodies: Vec<String>,
    tool_bodies: Vec<String>,
}

async fn seed_ws(su: &PgPool) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("s7788-{}", ws.simple()))
        .execute(su)
        .await
        .expect("workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(format!("h{}", &id.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("ws_membership");
    id
}

async fn join_channel(su: &PgPool, ws: Uuid, ch: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL, role = EXCLUDED.role",
    )
    .bind(ws)
    .bind(ch)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("membership");
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, name: &str, members: &[Uuid]) -> Uuid {
    let ch = Uuid::new_v4();
    let dm_key = (kind == "dm").then(|| {
        let mut ids: Vec<String> = members.iter().map(Uuid::to_string).collect();
        ids.sort();
        ids.join(":")
    });
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, browse_listed) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $3::channel_kind = 'public')",
    )
    .bind(ch)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for &m in members {
        join_channel(su, ws, ch, m, "member").await;
    }
    ch
}

async fn seed_msg(su: &PgPool, ws: Uuid, ch: Uuid, author: Uuid, body: &str) -> (Uuid, i64) {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(ch)
    .fetch_one(su)
    .await
    .expect("seq");
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, author_member_id, seq, hlc_ts, hlc_count, type, body) \
         VALUES ($1, $2, $3, $4, $5, 0, 0, 'text'::message_type, $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(ch)
    .bind(author)
    .bind(seq)
    .bind(body)
    .execute(su)
    .await
    .expect("message");
    (id, seq)
}

async fn seed_memory(su: &PgPool, ws: Uuid, ch: Uuid, author: Uuid, marker: &str) {
    let (msg_id, seq) = seed_msg(su, ws, ch, author, marker).await;
    let digest_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_digest (id, workspace_id, channel_id, level, from_seq, to_seq, body, source_count, prompt_version) \
         VALUES ($1, $2, $3, 'day', $4, $4, $5, 1, 'v0')",
    )
    .bind(digest_id)
    .bind(ws)
    .bind(ch)
    .bind(seq)
    .bind(format!("요약 {marker}"))
    .execute(su)
    .await
    .expect("mem_digest");
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, digest_id, channel_id, message_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(digest_id)
    .bind(ch)
    .bind(msg_id)
    .execute(su)
    .await
    .expect("digest evidence");
    let item_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_item (id, workspace_id, space_kind, channel_id, kind, origin, body, \
                               valid_from, content_hash, extractor_version, source_count) \
         VALUES ($1, $2, 'channel', $3, 'fact', 'confirmed', $4, now(), $5, 'v1', 1)",
    )
    .bind(item_id)
    .bind(ws)
    .bind(ch)
    .bind(format!("항목 {marker}"))
    .bind(format!("hash-7788-{}", item_id.simple()))
    .execute(su)
    .await
    .expect("mem_item");
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, channel_id, message_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(item_id)
    .bind(ch)
    .bind(msg_id)
    .execute(su)
    .await
    .expect("item evidence");
}

/// Retire a hosted connection through its real lifecycle. `disconnected` is reachable only from
/// `cleanup_pending`, with a resolved cleanup manifest, no live credential and a paused agent
/// (`hosted_agent_connection_terminal_guard`, migration 072), and a live connection per agent is
/// unique (`hosted_agent_connection_workspace_agent_live_uniq`) — so a fixture cannot just write
/// `disconnected`. The agent is un-paused afterwards: the next connection is attached to a running one.
async fn disconnect_hosted_connection(su: &PgPool, ws: Uuid, agent: Uuid, conn: Uuid, actor: Uuid) {
    sqlx::query("UPDATE token SET revoked_at = now() WHERE workspace_id = $1 AND hosted_connection_id = $2 AND revoked_at IS NULL")
        .bind(ws)
        .bind(conn)
        .execute(su)
        .await
        .expect("revoke hosted credentials");
    sqlx::query("UPDATE hosted_agent_connection SET status = 'cleanup_pending', active_token_id = NULL WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(conn)
        .execute(su)
        .await
        .expect("cleanup_pending");
    sqlx::query(
        "INSERT INTO hosted_agent_connection_artifact \
           (workspace_id, connection_id, agent_member_id, kind, expected_action, \
            current_status, disposition, required, source, acknowledged_by, acknowledged_at) \
         VALUES ($1, $2, $3, 'secret', 'revoke', 'absent', 'revoked', true, 'server_verified', $4, now())",
    )
    .bind(ws)
    .bind(conn)
    .bind(agent)
    .bind(actor)
    .execute(su)
    .await
    .expect("cleanup manifest");
    sqlx::query(
        "UPDATE agent_profile SET paused = true WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("pause agent");
    sqlx::query("UPDATE hosted_agent_connection SET status = 'disconnected' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(conn)
        .execute(su)
        .await
        .expect("disconnect old connection");
    sqlx::query(
        "UPDATE agent_profile SET paused = false WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("unpause agent");
}

async fn attach_hosted_connection(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    owner: Uuid,
    channels: &[Uuid],
) -> (Uuid, Uuid) {
    let conn = Uuid::new_v4();
    let scopes: Vec<String> = FULL_SCOPES.iter().map(|s| (*s).to_string()).collect();
    sqlx::query(
        "INSERT INTO hosted_agent_connection ( \
           id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
           detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by \
         ) VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, $6, $4)",
    )
    .bind(conn)
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .bind(channels)
    .bind(&scopes)
    .execute(su)
    .await
    .expect("hosted connection");
    let token = Uuid::new_v4();
    let raw_secret = format!("momo_agent_v1.{}.{}", ws.simple(), token.simple());
    sqlx::query(
        "INSERT INTO token (id, workspace_id, kind, token_hash, actor_member_id, scopes, label, \
                            audience, credential_class, hosted_connection_id, created_by) \
         VALUES ($1, $2, 'agent_bearer', digest($3::text, 'sha256'), $4, $5, 'hosted-7788', \
                 $6, 'hosted_active', $7, $8)",
    )
    .bind(token)
    .bind(ws)
    .bind(&raw_secret)
    .bind(agent)
    .bind(&scopes)
    .bind(AUDIENCE)
    .bind(conn)
    .bind(owner)
    .execute(su)
    .await
    .expect("token");
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', active_token_id = $2, proved_at = now(), proved_by = $3 \
          WHERE id = $1",
    )
    .bind(conn)
    .bind(token)
    .bind(agent)
    .execute(su)
    .await
    .expect("activate conn");
    (conn, token)
}

async fn seed_server_agent(su: &PgPool, ws: Uuid, owner: Uuid, channels: &[Uuid]) -> Uuid {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'ServerAgent', $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(format!("srv{}", &agent.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("server agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            classification, classification_status, classification_source, classified_at) \
         VALUES ($1, $2, 'gpt-5', 'https://api.example.invalid/v1', $3, \
                 'team', 'classified', 'team_registration', now())",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("server agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("wm");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("profile");
    for &ch in channels {
        join_channel(su, ws, ch, agent, "member").await;
    }
    agent
}

async fn seed_hosted_site(
    su: &PgPool,
    ws: Uuid,
    owner: Uuid,
    classification: &str,
    local_machine: bool,
    channels: &[Uuid],
) -> HostedSite {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(ws)
    .bind(if local_machine {
        "OwnerDevice"
    } else {
        "ExtAgent"
    })
    .bind(format!("ext{}", &agent.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("hosted member");
    let invocation_scope = if local_machine {
        "owner_only"
    } else {
        "workspace"
    };
    let harness = local_machine.then_some("claude_code");
    let device_id = local_machine.then(|| format!("dev7788-{}", &agent.simple().to_string()[..6]));
    let ext_owner = (classification == "personal" && !local_machine).then_some(owner);
    let class_source = if classification == "team" {
        "team_registration"
    } else {
        "self_registration"
    };
    // ADR-0198 D2 (migration 125): owner-device hosted subscription agent sets
    // `personal_agent = false` with `invocation_scope = 'owner_only'`, `subscription_harness`,
    // and `subscription_device_id`.
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            invocation_scope, subscription_harness, \
                            personal_agent, subscription_device_id, personal_external_owner_id, \
                            config, classification, classification_status, \
                            classification_source, classified_at) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                 $4, $5, false, $6, $7, '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, \
                 $8, 'classified', $9, now())",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .bind(invocation_scope)
    .bind(harness)
    .bind(device_id)
    .bind(ext_owner)
    .bind(classification)
    .bind(class_source)
    .execute(su)
    .await
    .expect("hosted agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("wm");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("profile");
    for &ch in channels {
        join_channel(su, ws, ch, agent, "member").await;
    }
    let (conn, token) = attach_hosted_connection(su, ws, agent, owner, channels).await;
    HostedSite { agent, conn, token }
}

#[allow(clippy::too_many_arguments)]
async fn seed_run_with_lease(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    conn_id: Option<Uuid>,
    ch: Uuid,
    requester: Uuid,
    handle_channel: Uuid,
    lease_offset_secs: i64,
    invoker_relation: Option<&str>,
) -> (Uuid, i64, String) {
    let (msg_id, _) = seed_msg(su, ws, ch, requester, "기억 확인").await;
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, \
                                trigger_message_id, status, depth) \
         VALUES ($1, $2, $3, $4, $5, 'running'::run_status, 0)",
    )
    .bind(run_id)
    .bind(ws)
    .bind(agent)
    .bind(ch)
    .bind(msg_id)
    .execute(su)
    .await
    .expect("agent_run");
    let mut payload = json!({
        "run_id": run_id.to_string(),
        "agent_member_id": agent.to_string(),
        "channel_id": ch.to_string(),
        "author_member_id": requester.to_string(),
    });
    if let Some(rel) = invoker_relation {
        payload["invoker_relation"] = Value::String(rel.to_string());
    }
    let lease_id = Uuid::new_v4();
    let job_id: i64 = sqlx::query_scalar(
        "INSERT INTO outbox (workspace_id, kind, status, method, payload, partition_key, \
                             lease_owner, lease_acquired_at, lease_expires_at) \
         VALUES ($1, 'agent_job'::outbox_kind, 'pending'::outbox_status, 'gateway', $2, $3, \
                 $4, LEAST(now(), now() + make_interval(secs => $5) - interval '60 seconds'), \
                 now() + make_interval(secs => $5)) RETURNING id",
    )
    .bind(ws)
    .bind(payload)
    .bind(agent)
    .bind(lease_id)
    .bind(lease_offset_secs as f64)
    .fetch_one(su)
    .await
    .expect("outbox");
    let sealed = conn_id
        .map(|cid| {
            encode_lease_handle(
                LeaseHandle {
                    workspace_id: ws,
                    agent_member_id: agent,
                    connection_id: cid,
                    channel_id: handle_channel,
                    run_id,
                    job_id,
                    lease_id,
                },
                SEAL_ENV,
            )
            .expect("encode")
        })
        .unwrap_or_default();
    (run_id, job_id, sealed)
}

async fn auto_serve_bodies(wp: &PgPool, ws: Uuid, run_id: Uuid) -> Vec<String> {
    let mut tx = wp.begin().await.expect("tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("guc");
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut *tx)
        .await
        .expect("role");
    let rows = sqlx::query("SELECT body FROM public.mem_serve_candidates($1, NULL, 20, 3000)")
        .bind(run_id)
        .fetch_all(&mut *tx)
        .await
        .expect("serve candidates");
    tx.rollback().await.expect("rb");
    rows.into_iter()
        .filter_map(|r| r.try_get::<Option<String>, _>("body").ok().flatten())
        .collect()
}

async fn tool_search_bodies(
    wp: &PgPool,
    ws: Uuid,
    run_id: Uuid,
    answer: Uuid,
    agent: Uuid,
    query: &str,
) -> Vec<String> {
    let mut tx = wp.begin().await.expect("tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("guc");
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut *tx)
        .await
        .expect("role");
    let rows = sqlx::query(
        "SELECT entry FROM public.mem_tool_candidates($1, $2, $3, true, 'oort_memory_search', $4, NULL, NULL, NULL)",
    )
    .bind(run_id)
    .bind(answer)
    .bind(agent)
    .bind(query)
    .fetch_all(&mut *tx)
    .await
    .expect("tool candidates");
    tx.rollback().await.expect("rb");
    rows.into_iter()
        .filter_map(|r| r.try_get::<Option<Value>, _>("entry").ok().flatten())
        .map(|v| v.to_string())
        .collect()
}

async fn eval_port_gate(
    app: &PgPool,
    ws: Uuid,
    site: &HostedSite,
    handle: &str,
) -> AgentPortMemoryGateVerdict {
    let mut tx = app.begin().await.expect("tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("guc");
    let v = evaluate_agent_port_memory_gate_in_tx(
        &mut tx,
        ws,
        site.agent,
        site.token,
        Some(handle),
        SEAL_ENV,
        "oort_memory_search",
        BOTH_ON,
    )
    .await
    .expect("gate");
    tx.commit().await.expect("commit");
    let obj = v.to_json();
    let mut keys: Vec<&str> = obj
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        vec!["allowed", "code"],
        "verdict must carry zero body"
    );
    v
}

/// Simulated off-server delivery (owner device / external connection — D26 deferred live channel):
/// runs the real API gate first (asserting 2-key zero-body verdict), and ONLY if allowed queries
/// both auto-serve (`mem_serve_candidates`) and tool search (`mem_tool_candidates`) on the run.
#[allow(clippy::too_many_arguments)]
async fn sim_deliver(
    app: &PgPool,
    wp: &PgPool,
    ws: Uuid,
    site: &HostedSite,
    handle: &str,
    run_id: Uuid,
    answer_ch: Uuid,
    query: &str,
) -> SimDelivery {
    let verdict = eval_port_gate(app, ws, site, handle).await;
    if !verdict.allowed {
        return SimDelivery {
            verdict,
            auto_bodies: Vec::new(),
            tool_bodies: Vec::new(),
        };
    }
    let auto_bodies = auto_serve_bodies(wp, ws, run_id).await;
    let tool_bodies = tool_search_bodies(wp, ws, run_id, answer_ch, site.agent, query).await;
    SimDelivery {
        verdict,
        auto_bodies,
        tool_bodies,
    }
}

fn human_principal(ws: Uuid, member_id: Uuid) -> Principal {
    Principal {
        kind: PrincipalKind::Human,
        member_id,
        workspace_id: ws,
        token_id: None,
        scopes: vec![],
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn slice1_three_execution_sites_common_refusal_on_same_data() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let wp = momo_worker_pool_with_max(4).await;

    let ws = seed_ws(&su).await;
    let admin = seed_human(&su, ws, "admin", "Admin").await;
    let owner = seed_human(&su, ws, "member", "Owner").await;
    let ch = seed_channel(&su, ws, "public", "shared-7788", &[admin, owner]).await;
    seed_memory(&su, ws, ch, admin, SHARED_MARKER).await;

    let srv = seed_server_agent(&su, ws, owner, &[ch]).await;
    let dev = seed_hosted_site(&su, ws, owner, "personal", true, &[ch]).await;
    let ext = seed_hosted_site(&su, ws, owner, "team", false, &[ch]).await;

    let (srv_run, _, _) = seed_run_with_lease(&su, ws, srv, None, ch, owner, ch, 1800, None).await;
    let (dev_run, _, dev_h) = seed_run_with_lease(
        &su,
        ws,
        dev.agent,
        Some(dev.conn),
        ch,
        owner,
        ch,
        1800,
        Some("owner"),
    )
    .await;
    let (ext_run, _, ext_h) = seed_run_with_lease(
        &su,
        ws,
        ext.agent,
        Some(ext.conn),
        ch,
        owner,
        ch,
        1800,
        None,
    )
    .await;

    let state = AppState::new(
        app.clone(),
        "state-7788-s1".into(),
        "ws://127.0.0.1:8000/ws",
    );
    let admin_p = human_principal(ws, admin);

    // 1) Admin ungranted: 0 auto content & 0 tool body across ALL THREE sites (server + simulated device & external).
    for (run, ag) in [(srv_run, srv), (dev_run, dev.agent), (ext_run, ext.agent)] {
        assert!(auto_serve_bodies(&wp, ws, run).await.is_empty());
        assert!(tool_search_bodies(&wp, ws, run, ch, ag, "SHARED")
            .await
            .is_empty());
    }
    let dev_ungranted = sim_deliver(&app, &wp, ws, &dev, &dev_h, dev_run, ch, "SHARED").await;
    assert_eq!(
        dev_ungranted.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    assert!(dev_ungranted.auto_bodies.is_empty() && dev_ungranted.tool_bodies.is_empty());
    let ext_ungranted = sim_deliver(&app, &wp, ws, &ext, &ext_h, ext_run, ch, "SHARED").await;
    assert_eq!(
        ext_ungranted.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    assert!(ext_ungranted.auto_bodies.is_empty() && ext_ungranted.tool_bodies.is_empty());

    // Positive control: admin grants all 3 via API -> server + simulated device & external deliver
    // SHARED_MARKER in BOTH auto delivery AND tool search (while port-gate verdict stays 2-key 0-body).
    for ag in [srv, dev.agent, ext.agent] {
        let res = put_admin_team_memory_grant(
            State(state.clone()),
            Extension(admin_p.clone()),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), ag.to_string())),
        )
        .await
        .expect("grant")
        .0;
        assert!(res.changed && res.grant.can_read_team_memory);
    }
    assert!(auto_serve_bodies(&wp, ws, srv_run)
        .await
        .iter()
        .any(|b| b.contains(SHARED_MARKER)));
    assert!(tool_search_bodies(&wp, ws, srv_run, ch, srv, "SHARED")
        .await
        .iter()
        .any(|b| b.contains(SHARED_MARKER)));
    let dev_ok = sim_deliver(&app, &wp, ws, &dev, &dev_h, dev_run, ch, "SHARED").await;
    assert!(dev_ok.verdict.allowed);
    assert!(dev_ok.auto_bodies.iter().any(|b| b.contains(SHARED_MARKER)));
    assert!(dev_ok.tool_bodies.iter().any(|b| b.contains(SHARED_MARKER)));
    let ext_ok = sim_deliver(&app, &wp, ws, &ext, &ext_h, ext_run, ch, "SHARED").await;
    assert!(ext_ok.verdict.allowed);
    assert!(ext_ok.auto_bodies.iter().any(|b| b.contains(SHARED_MARKER)));
    assert!(ext_ok.tool_bodies.iter().any(|b| b.contains(SHARED_MARKER)));

    // 2) Owner opt-out: 0 auto content & 0 tool body across ALL THREE sites.
    for ag in [srv, dev.agent, ext.agent] {
        sqlx::query(
            "UPDATE agent_team_memory_grant \
                SET owner_opted_out = true, owner_opted_out_by = $3, owner_opted_out_at = clock_timestamp() \
              WHERE workspace_id = $1 AND agent_member_id = $2",
        )
        .bind(ws)
        .bind(ag)
        .bind(owner)
        .execute(&su)
        .await
        .expect("opt out");
    }
    for (run, ag) in [(srv_run, srv), (dev_run, dev.agent), (ext_run, ext.agent)] {
        assert!(auto_serve_bodies(&wp, ws, run).await.is_empty());
        assert!(tool_search_bodies(&wp, ws, run, ch, ag, "SHARED")
            .await
            .is_empty());
    }
    let dev_optout = sim_deliver(&app, &wp, ws, &dev, &dev_h, dev_run, ch, "SHARED").await;
    assert_eq!(
        dev_optout.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    assert!(dev_optout.auto_bodies.is_empty() && dev_optout.tool_bodies.is_empty());
    let ext_optout = sim_deliver(&app, &wp, ws, &ext, &ext_h, ext_run, ch, "SHARED").await;
    assert_eq!(
        ext_optout.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    assert!(ext_optout.auto_bodies.is_empty() && ext_optout.tool_bodies.is_empty());

    // 3) Caller loses channel read access: 0 auto content & 0 tool body across ALL THREE sites.
    for ag in [srv, dev.agent, ext.agent] {
        sqlx::query(
            "UPDATE agent_team_memory_grant \
                SET owner_opted_out = false, owner_opted_out_by = NULL, owner_opted_out_at = NULL \
              WHERE workspace_id = $1 AND agent_member_id = $2",
        )
        .bind(ws)
        .bind(ag)
        .execute(&su)
        .await
        .expect("resume opt out");
    }
    sqlx::query("UPDATE membership SET left_at = now() WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3")
        .bind(ws)
        .bind(ch)
        .bind(owner)
        .execute(&su)
        .await
        .expect("leave");
    for (run, ag) in [(srv_run, srv), (dev_run, dev.agent), (ext_run, ext.agent)] {
        assert!(auto_serve_bodies(&wp, ws, run).await.is_empty());
        assert!(tool_search_bodies(&wp, ws, run, ch, ag, "SHARED")
            .await
            .is_empty());
    }
    let dev_left = sim_deliver(&app, &wp, ws, &dev, &dev_h, dev_run, ch, "SHARED").await;
    assert_eq!(
        dev_left.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RequesterCannotReadChannel)
    );
    assert!(dev_left.auto_bodies.is_empty() && dev_left.tool_bodies.is_empty());
    let ext_left = sim_deliver(&app, &wp, ws, &ext, &ext_h, ext_run, ch, "SHARED").await;
    assert_eq!(
        ext_left.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RequesterCannotReadChannel)
    );
    assert!(ext_left.auto_bodies.is_empty() && ext_left.tool_bodies.is_empty());

    // 4) R57 · ADR-0196:262 re-approval contrast:
    //    (a) New external connection replaces previous connection -> 0 auto & 0 tool until admin re-approves.
    join_channel(&su, ws, ch, owner, "member").await;
    disconnect_hosted_connection(&su, ws, ext.agent, ext.conn, owner).await;
    let (ext_conn2, ext_tok2) = attach_hosted_connection(&su, ws, ext.agent, owner, &[ch]).await;
    let ext2 = HostedSite {
        agent: ext.agent,
        conn: ext_conn2,
        token: ext_tok2,
    };
    let (ext_run2, _, ext_h2) = seed_run_with_lease(
        &su,
        ws,
        ext2.agent,
        Some(ext2.conn),
        ch,
        owner,
        ch,
        1800,
        None,
    )
    .await;
    let ext_new_conn_before =
        sim_deliver(&app, &wp, ws, &ext2, &ext_h2, ext_run2, ch, "SHARED").await;
    assert_eq!(
        ext_new_conn_before.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    assert!(auto_serve_bodies(&wp, ws, ext_run2).await.is_empty());
    assert!(
        tool_search_bodies(&wp, ws, ext_run2, ch, ext2.agent, "SHARED")
            .await
            .is_empty()
    );
    let reapproved_ext = put_admin_team_memory_grant(
        State(state.clone()),
        Extension(admin_p.clone()),
        Some(Extension(FullPersonSession)),
        Path((ws.to_string(), ext2.agent.to_string())),
    )
    .await
    .expect("reapprove ext")
    .0;
    assert!(reapproved_ext.changed && reapproved_ext.grant.can_read_team_memory);
    let ext_new_conn_after =
        sim_deliver(&app, &wp, ws, &ext2, &ext_h2, ext_run2, ch, "SHARED").await;
    assert!(ext_new_conn_after.verdict.allowed);
    assert!(ext_new_conn_after
        .auto_bodies
        .iter()
        .any(|b| b.contains(SHARED_MARKER)));
    assert!(ext_new_conn_after
        .tool_bodies
        .iter()
        .any(|b| b.contains(SHARED_MARKER)));

    //    (b) Server-approved agent moves off-server (external connection attached) -> 0 auto & 0 tool until re-approved.
    sqlx::query(
        "UPDATE agent \
            SET model = 'hosted-agent', base_url = 'https://hosted-agent.invalid/disabled', \
                config = '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(srv)
    .execute(&su)
    .await
    .expect("move srv off-server");
    let (srv_conn, srv_tok) = attach_hosted_connection(&su, ws, srv, owner, &[ch]).await;
    let srv_ext = HostedSite {
        agent: srv,
        conn: srv_conn,
        token: srv_tok,
    };
    let (srv_ext_run, _, srv_ext_h) = seed_run_with_lease(
        &su,
        ws,
        srv_ext.agent,
        Some(srv_ext.conn),
        ch,
        owner,
        ch,
        1800,
        None,
    )
    .await;
    let srv_moved_before = sim_deliver(
        &app,
        &wp,
        ws,
        &srv_ext,
        &srv_ext_h,
        srv_ext_run,
        ch,
        "SHARED",
    )
    .await;
    assert_eq!(
        srv_moved_before.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    assert!(auto_serve_bodies(&wp, ws, srv_ext_run).await.is_empty());
    assert!(
        tool_search_bodies(&wp, ws, srv_ext_run, ch, srv_ext.agent, "SHARED")
            .await
            .is_empty()
    );
    let reapproved_srv = put_admin_team_memory_grant(
        State(state),
        Extension(admin_p),
        Some(Extension(FullPersonSession)),
        Path((ws.to_string(), srv_ext.agent.to_string())),
    )
    .await
    .expect("reapprove moved srv")
    .0;
    assert!(reapproved_srv.changed);
    let srv_moved_after = sim_deliver(
        &app,
        &wp,
        ws,
        &srv_ext,
        &srv_ext_h,
        srv_ext_run,
        ch,
        "SHARED",
    )
    .await;
    assert!(srv_moved_after.verdict.allowed);
    assert!(srv_moved_after
        .auto_bodies
        .iter()
        .any(|b| b.contains(SHARED_MARKER)));
    assert!(srv_moved_after
        .tool_bodies
        .iter()
        .any(|b| b.contains(SHARED_MARKER)));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn slice2_device_teammate_delivery_lease_recheck_and_concurrency_races() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(6).await;
    let app = momo_app_pool_with_max(6).await;
    let wp = momo_worker_pool_with_max(6).await;

    let ws = seed_ws(&su).await;
    let ws_other = seed_ws(&su).await;
    let admin = seed_human(&su, ws, "admin", "Admin").await;
    let other_admin = seed_human(&su, ws_other, "admin", "OtherAdmin").await;
    let owner = seed_human(&su, ws, "member", "Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "ChAdmin").await;
    let teammate = seed_human(&su, ws, "member", "Teammate").await;
    let guest = seed_human(&su, ws, "guest", "Guest").await;

    let ch_shared = seed_channel(
        &su,
        ws,
        "public",
        "shared-7788-b",
        &[admin, owner, ch_admin, teammate],
    )
    .await;
    join_channel(&su, ws, ch_shared, ch_admin, "admin").await;
    // Teammate-only private channel (owner is NOT a member — ADR-0196:312 contrast).
    let ch_teammate_only =
        seed_channel(&su, ws, "private", "tm-only-7788", &[admin, teammate]).await;
    let ch_owner_only = seed_channel(&su, ws, "private", "owner-only-7788", &[owner]).await;
    let ch_other = seed_channel(&su, ws, "public", "other-7788", &[admin, owner, teammate]).await;
    seed_memory(&su, ws, ch_shared, teammate, SHARED_MARKER).await;
    seed_memory(&su, ws, ch_teammate_only, teammate, TEAMMATE_ONLY_MARKER).await;
    seed_memory(&su, ws, ch_owner_only, owner, OWNER_ONLY_MARKER).await;

    let dev = seed_hosted_site(&su, ws, owner, "personal", true, &[ch_shared, ch_other]).await;
    let dm_teammate_dev = seed_channel(&su, ws, "dm", "dm-tm-dev", &[teammate, dev.agent]).await;
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_channel_ids = array_append(approved_channel_ids, $2) WHERE id = $1",
    )
    .bind(dev.conn)
    .bind(dm_teammate_dev)
    .execute(&su)
    .await
    .expect("approve dm");
    let ext_personal =
        seed_hosted_site(&su, ws, owner, "personal", false, &[ch_shared, ch_other]).await;

    let state = AppState::new(
        app.clone(),
        "state-7788-s2".into(),
        "ws://127.0.0.1:8000/ws",
    );
    let admin_p = human_principal(ws, admin);
    for ag in [dev.agent, ext_personal.agent] {
        let granted = put_admin_team_memory_grant(
            State(state.clone()),
            Extension(admin_p.clone()),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), ag.to_string())),
        )
        .await
        .expect("main grant")
        .0;
        assert!(granted.changed && granted.grant.can_read_team_memory);
    }

    let (tm_dm_run, _, tm_dm_h) = seed_run_with_lease(
        &su,
        ws,
        dev.agent,
        Some(dev.conn),
        dm_teammate_dev,
        teammate,
        dm_teammate_dev,
        1800,
        Some("teammate"),
    )
    .await;
    let (ext_tm_run, _, ext_tm_h) = seed_run_with_lease(
        &su,
        ws,
        ext_personal.agent,
        Some(ext_personal.conn),
        ch_shared,
        teammate,
        ch_shared,
        1800,
        Some("teammate"),
    )
    .await;

    // Before separate device-delivery grant: teammate gets 0 auto content & 0 tool body & TeammateJobClosed.
    assert!(auto_serve_bodies(&wp, ws, tm_dm_run).await.is_empty());
    assert!(
        tool_search_bodies(&wp, ws, tm_dm_run, dm_teammate_dev, dev.agent, "7788")
            .await
            .is_empty()
    );
    let before_dev = sim_deliver(
        &app,
        &wp,
        ws,
        &dev,
        &tm_dm_h,
        tm_dm_run,
        dm_teammate_dev,
        "7788",
    )
    .await;
    assert_eq!(
        before_dev.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    assert!(before_dev.auto_bodies.is_empty() && before_dev.tool_bodies.is_empty());

    // Permission-matrix refusals on PUT .../teammate-device-delivery (6 non-admin roles -> 403; non-local -> 409).
    for (p_ws, member, kind) in [
        (ws, owner, PrincipalKind::Human),
        (ws, ch_admin, PrincipalKind::Human),
        (ws, teammate, PrincipalKind::Human),
        (ws, guest, PrincipalKind::Human),
        (ws, dev.agent, PrincipalKind::Agent),
        (ws_other, other_admin, PrincipalKind::Human),
    ] {
        let p = Principal {
            kind,
            member_id: member,
            workspace_id: p_ws,
            token_id: None,
            scopes: vec![],
        };
        let err = put_teammate_device_delivery(
            State(state.clone()),
            Extension(p),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), dev.agent.to_string())),
            Json(PutTeammateDeviceDeliveryRequest { allowed: true }),
        )
        .await
        .expect_err("non-admin must be 403");
        assert_eq!(err.status, StatusCode::FORBIDDEN);
    }
    let non_local_err = put_teammate_device_delivery(
        State(state.clone()),
        Extension(admin_p.clone()),
        Some(Extension(FullPersonSession)),
        Path((ws.to_string(), ext_personal.agent.to_string())),
        Json(PutTeammateDeviceDeliveryRequest { allowed: true }),
    )
    .await
    .expect_err("external non-device agent must be 409");
    assert_eq!(non_local_err.status, StatusCode::CONFLICT);
    assert_eq!(
        non_local_err.code,
        Some(CODE_TEAM_MEMORY_DEVICE_DELIVERY_NOT_LOCAL_MACHINE)
    );

    // Concurrent duplicate PUT requests -> effect applied ONCE (1 changed=true, 1 audit row).
    let (r1, r2) = tokio::join!(
        put_teammate_device_delivery(
            State(state.clone()),
            Extension(admin_p.clone()),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), dev.agent.to_string())),
            Json(PutTeammateDeviceDeliveryRequest { allowed: true }),
        ),
        put_teammate_device_delivery(
            State(state.clone()),
            Extension(admin_p.clone()),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), dev.agent.to_string())),
            Json(PutTeammateDeviceDeliveryRequest { allowed: true }),
        ),
    );
    let (j1, j2) = (r1.expect("r1").0, r2.expect("r2").0);
    assert_eq!(
        usize::from(j1.changed) + usize::from(j2.changed),
        1,
        "concurrent duplicate must apply once"
    );
    assert!(j1.grant.teammate_device_delivery_allowed && j2.grant.teammate_device_delivery_allowed);
    let dup_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_AGENT_TEAM_MEMORY_TEAMMATE_DEVICE_DELIVERY)
    .bind(dev.agent)
    .fetch_one(&su)
    .await
    .expect("audit count");
    assert_eq!(dup_audits, 1, "concurrent duplicate must write 1 audit row");

    // After separate grant: BOTH simulated auto delivery AND simulated tool search deliver
    // SHARED_MARKER + TEAMMATE_ONLY_MARKER (owner cannot read!) and ZERO OWNER_ONLY_MARKER;
    // pure external personal agent STILL refuses teammate (0 auto & 0 tool).
    let after_dev = sim_deliver(
        &app,
        &wp,
        ws,
        &dev,
        &tm_dm_h,
        tm_dm_run,
        dm_teammate_dev,
        "7788",
    )
    .await;
    assert!(after_dev.verdict.allowed);
    for (kind, bodies) in [
        ("auto", &after_dev.auto_bodies),
        ("tool", &after_dev.tool_bodies),
    ] {
        assert!(
            bodies.iter().any(|b| b.contains(SHARED_MARKER)),
            "{kind} must include shared marker"
        );
        assert!(
            bodies.iter().any(|b| b.contains(TEAMMATE_ONLY_MARKER)),
            "{kind} must include teammate-only marker"
        );
        assert!(
            !bodies.iter().any(|b| b.contains(OWNER_ONLY_MARKER)),
            "{kind} must exclude owner-only marker"
        );
    }
    let ext_tm_res = sim_deliver(
        &app,
        &wp,
        ws,
        &ext_personal,
        &ext_tm_h,
        ext_tm_run,
        ch_shared,
        "7788",
    )
    .await;
    assert_eq!(
        ext_tm_res.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    assert!(
        tool_search_bodies(&wp, ws, ext_tm_run, ch_shared, ext_personal.agent, "7788")
            .await
            .is_empty()
    );

    // R57 · ADR-0196:262-263 binding contrast:
    // (a) Changing device id invalidates approval (0 auto, 0 tool, TeammateJobClosed) until main + device re-approved.
    sqlx::query(
        "UPDATE agent SET subscription_device_id = 'dev7788-newdev' \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(dev.agent)
    .execute(&su)
    .await
    .expect("swap device id");
    let dev_changed = sim_deliver(
        &app,
        &wp,
        ws,
        &dev,
        &tm_dm_h,
        tm_dm_run,
        dm_teammate_dev,
        "7788",
    )
    .await;
    assert_eq!(
        dev_changed.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    assert!(auto_serve_bodies(&wp, ws, tm_dm_run).await.is_empty());
    assert!(
        tool_search_bodies(&wp, ws, tm_dm_run, dm_teammate_dev, dev.agent, "7788")
            .await
            .is_empty()
    );
    let re_main_1 = put_admin_team_memory_grant(
        State(state.clone()),
        Extension(admin_p.clone()),
        Some(Extension(FullPersonSession)),
        Path((ws.to_string(), dev.agent.to_string())),
    )
    .await
    .expect("reapprove main after device swap")
    .0;
    assert!(re_main_1.changed && !re_main_1.grant.teammate_device_delivery_allowed);
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &tm_dm_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    let re_dev_1 = put_teammate_device_delivery(
        State(state.clone()),
        Extension(admin_p.clone()),
        Some(Extension(FullPersonSession)),
        Path((ws.to_string(), dev.agent.to_string())),
        Json(PutTeammateDeviceDeliveryRequest { allowed: true }),
    )
    .await
    .expect("reapprove device delivery")
    .0;
    assert!(re_dev_1.changed && re_dev_1.grant.teammate_device_delivery_allowed);
    let dev_restored_1 = sim_deliver(
        &app,
        &wp,
        ws,
        &dev,
        &tm_dm_h,
        tm_dm_run,
        dm_teammate_dev,
        "7788",
    )
    .await;
    assert!(
        dev_restored_1.verdict.allowed
            && dev_restored_1
                .tool_bodies
                .iter()
                .any(|b| b.contains(TEAMMATE_ONLY_MARKER))
    );

    // (b) Changing the model invalidates approval until re-approved. The approved fingerprint is
    // `<harness>:<model>`; an `owner_only` device agent's harness is final (ADR-0193 D4,
    // `agent_owner_only_is_final`), so the model is the half of the fingerprint that can change.
    sqlx::query(
        "UPDATE agent SET model = 'hosted-agent-swapped' \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(dev.agent)
    .execute(&su)
    .await
    .expect("swap model");
    let model_changed = sim_deliver(
        &app,
        &wp,
        ws,
        &dev,
        &tm_dm_h,
        tm_dm_run,
        dm_teammate_dev,
        "7788",
    )
    .await;
    assert_eq!(
        model_changed.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    assert!(auto_serve_bodies(&wp, ws, tm_dm_run).await.is_empty());
    assert!(
        tool_search_bodies(&wp, ws, tm_dm_run, dm_teammate_dev, dev.agent, "7788")
            .await
            .is_empty()
    );
    assert!(
        put_admin_team_memory_grant(
            State(state.clone()),
            Extension(admin_p.clone()),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), dev.agent.to_string())),
        )
        .await
        .expect("reapprove main after model swap")
        .0
        .changed
    );
    assert!(
        put_teammate_device_delivery(
            State(state.clone()),
            Extension(admin_p.clone()),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), dev.agent.to_string())),
            Json(PutTeammateDeviceDeliveryRequest { allowed: true }),
        )
        .await
        .expect("reapprove device after model swap")
        .0
        .changed
    );

    // Other-channel lease, expired lease, and archived channel refusals (0 auto & 0 tool).
    let (wrong_ch_run, _, wrong_ch_h) = seed_run_with_lease(
        &su,
        ws,
        dev.agent,
        Some(dev.conn),
        ch_shared,
        teammate,
        ch_other,
        1800,
        Some("teammate"),
    )
    .await;
    let wrong_ch_res = sim_deliver(
        &app,
        &wp,
        ws,
        &dev,
        &wrong_ch_h,
        wrong_ch_run,
        ch_shared,
        "7788",
    )
    .await;
    assert_eq!(
        wrong_ch_res.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotOwnedByConnection)
    );
    assert!(wrong_ch_res.auto_bodies.is_empty() && wrong_ch_res.tool_bodies.is_empty());

    let (expired_run, _, expired_h) = seed_run_with_lease(
        &su,
        ws,
        dev.agent,
        Some(dev.conn),
        ch_shared,
        teammate,
        ch_shared,
        -60,
        Some("teammate"),
    )
    .await;
    let expired_res = sim_deliver(
        &app,
        &wp,
        ws,
        &dev,
        &expired_h,
        expired_run,
        ch_shared,
        "7788",
    )
    .await;
    assert_eq!(
        expired_res.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotActive)
    );
    assert!(expired_res.auto_bodies.is_empty() && expired_res.tool_bodies.is_empty());

    let ch_arch = seed_channel(
        &su,
        ws,
        "public",
        "arch-7788",
        &[admin, owner, teammate, dev.agent],
    )
    .await;
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_channel_ids = array_append(approved_channel_ids, $2) WHERE id = $1",
    )
    .bind(dev.conn)
    .bind(ch_arch)
    .execute(&su)
    .await
    .expect("approve arch");
    let (arch_run, _, arch_h) = seed_run_with_lease(
        &su,
        ws,
        dev.agent,
        Some(dev.conn),
        ch_arch,
        teammate,
        ch_arch,
        1800,
        Some("teammate"),
    )
    .await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(ch_arch)
        .execute(&su)
        .await
        .expect("archive");
    let arch_res = sim_deliver(&app, &wp, ws, &dev, &arch_h, arch_run, ch_arch, "7788").await;
    assert_eq!(
        arch_res.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ChannelNotApproved)
    );
    assert!(arch_res.auto_bodies.is_empty() && arch_res.tool_bodies.is_empty());

    // Fixed-order concurrent revocation race (revocation commits FIRST while delivery task is live):
    // assert DIRECTLY on the in-flight delivery task's own verdict, auto bodies, and tool bodies.
    let start_barrier = Arc::new(Barrier::new(2));
    let (revoked_tx, revoked_rx) = oneshot::channel::<()>();
    let rev_barrier = start_barrier.clone();
    let rev_state = state.clone();
    let rev_agent = dev.agent;
    let revoke_task = tokio::spawn(async move {
        rev_barrier.wait().await;
        let out = put_teammate_device_delivery(
            State(rev_state),
            Extension(admin_p),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), rev_agent.to_string())),
            Json(PutTeammateDeviceDeliveryRequest { allowed: false }),
        )
        .await
        .expect("concurrent revoke")
        .0;
        let _ = revoked_tx.send(());
        out
    });
    let deliver_barrier = start_barrier;
    let deliver_app = app.clone();
    let deliver_wp = wp.clone();
    let deliver_dev = dev.clone();
    let deliver_handle = tm_dm_h.clone();
    let deliver_task = tokio::spawn(async move {
        deliver_barrier.wait().await;
        revoked_rx.await.expect("revocation completed first");
        let sim = sim_deliver(
            &deliver_app,
            &deliver_wp,
            ws,
            &deliver_dev,
            &deliver_handle,
            tm_dm_run,
            dm_teammate_dev,
            "7788",
        )
        .await;
        let direct_auto = auto_serve_bodies(&deliver_wp, ws, tm_dm_run).await;
        let direct_tool = tool_search_bodies(
            &deliver_wp,
            ws,
            tm_dm_run,
            dm_teammate_dev,
            deliver_dev.agent,
            "7788",
        )
        .await;
        (sim, direct_auto, direct_tool)
    });

    let rev_out = revoke_task.await.expect("revoke join");
    let (race_sim, race_direct_auto, race_direct_tool) = deliver_task.await.expect("deliver join");
    assert!(rev_out.changed && !rev_out.grant.teammate_device_delivery_allowed);
    assert_eq!(
        race_sim.verdict,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed),
        "in-flight delivery after committed revocation must be refused directly"
    );
    assert!(race_sim.auto_bodies.is_empty() && race_sim.tool_bodies.is_empty());
    assert!(race_direct_auto.is_empty() && race_direct_tool.is_empty());
}
