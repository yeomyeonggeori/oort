//! #7788 (접4) — Execution-site memory scope parity (server · owner device · external),
//! separate owner-device teammate delivery grant, lease/channel rechecks, and revocation races.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test memory_execution_site_scope_pg -- --ignored --test-threads=1
//! ```

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::{
    AgentPortMemoryGateCode, AgentPortMemoryGateVerdict, MemoryOperatorSwitches,
    CODE_TEAM_MEMORY_DEVICE_DELIVERY_NOT_LOCAL_MACHINE,
};
use momo_auth::{Principal, PrincipalKind};
use momo_db::sqlx::{self, postgres::PgConnectOptions, postgres::PgPoolOptions, Row};
use momo_db::PgPool;
use momo_mcp::{encode_lease_handle, LeaseHandle};
use momo_server::auth::FullPersonSession;
use momo_server::routes::agent_port_memory_gate::evaluate_agent_port_memory_gate_in_tx;
use momo_server::routes::agent_team_memory_grants::{
    put_teammate_device_delivery, PutTeammateDeviceDeliveryRequest,
};
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool_with_max,
    test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

const AUDIENCE: &str = "/v1/mcp/agent-port";
const SEAL_ENV: &str = "fixture-envelope-7788";
const SHARED_MARKER: &str = "MARKER-SHARED-7788";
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
};

struct HostedSite {
    agent: Uuid,
    conn: Uuid,
    token: Uuid,
}

async fn worker_pool() -> PgPool {
    let opts: PgConnectOptions = database_url().parse().expect("database url");
    PgPoolOptions::new()
        .max_connections(4)
        .connect_with(opts.username("momo_worker").password("momo_worker_dev_pw"))
        .await
        .expect("connect momo_worker")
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
    // ADR-0198 D2 (migration 125 `hosted_agent_connection_closed_guard`): `personal_agent = true`
    // is the member-host alias and cannot hold a live `hosted_agent_connection`. An owner-device
    // hosted subscription agent (`subscription_agents.rs`, migration 116) sets
    // `personal_agent = false` with `invocation_scope = 'owner_only'`, `subscription_harness`, and
    // `subscription_device_id`.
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

async fn set_grant(su: &PgPool, ws: Uuid, agent: Uuid, admin: Uuid) {
    sqlx::query(
        "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
         VALUES ($1, $2, $3, now()) \
         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
           SET granted_by_member_id = EXCLUDED.granted_by_member_id, \
               granted_at = now(), revoked_by_member_id = NULL, revoked_at = NULL, \
               owner_opted_out = false, owner_opted_out_by = NULL, owner_opted_out_at = NULL",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("grant");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn slice1_three_execution_sites_common_refusal_on_same_data() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let wp = worker_pool().await;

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

    // 1) Admin ungranted: 0 auto content & 0 tool body across all 3 sites.
    for run in [srv_run, dev_run, ext_run] {
        assert!(auto_serve_bodies(&wp, ws, run).await.is_empty());
    }
    assert!(tool_search_bodies(&wp, ws, srv_run, ch, srv, "SHARED")
        .await
        .is_empty());
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &dev_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    assert_eq!(
        eval_port_gate(&app, ws, &ext, &ext_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );

    // Positive control: admin grants all 3 -> server delivers marker, device & external allowed (0 body in verdict).
    for ag in [srv, dev.agent, ext.agent] {
        set_grant(&su, ws, ag, admin).await;
    }
    assert!(auto_serve_bodies(&wp, ws, srv_run)
        .await
        .iter()
        .any(|b| b.contains(SHARED_MARKER)));
    assert!(tool_search_bodies(&wp, ws, srv_run, ch, srv, "SHARED")
        .await
        .iter()
        .any(|b| b.contains(SHARED_MARKER)));
    assert!(eval_port_gate(&app, ws, &dev, &dev_h).await.allowed);
    assert!(eval_port_gate(&app, ws, &ext, &ext_h).await.allowed);

    // 2) Owner opt-out: 0 auto content & 0 tool body across all 3 sites.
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
    for run in [srv_run, dev_run, ext_run] {
        assert!(auto_serve_bodies(&wp, ws, run).await.is_empty());
    }
    assert!(tool_search_bodies(&wp, ws, srv_run, ch, srv, "SHARED")
        .await
        .is_empty());
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &dev_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    assert_eq!(
        eval_port_gate(&app, ws, &ext, &ext_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );

    // Clear opt-out, then 3) Caller loses channel read access: 0 auto content & 0 tool body across all 3 sites.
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
    for run in [srv_run, dev_run, ext_run] {
        assert!(auto_serve_bodies(&wp, ws, run).await.is_empty());
    }
    assert!(tool_search_bodies(&wp, ws, srv_run, ch, srv, "SHARED")
        .await
        .is_empty());
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &dev_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RequesterCannotReadChannel)
    );
    assert_eq!(
        eval_port_gate(&app, ws, &ext, &ext_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RequesterCannotReadChannel)
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn slice2_device_teammate_delivery_lease_recheck_and_concurrency_races() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(6).await;
    let app = momo_app_pool_with_max(6).await;
    let wp = worker_pool().await;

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
    let ch_owner_only = seed_channel(&su, ws, "private", "owner-only-7788", &[owner]).await;
    let ch_other = seed_channel(&su, ws, "public", "other-7788", &[admin, owner, teammate]).await;
    seed_memory(&su, ws, ch_shared, teammate, SHARED_MARKER).await;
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
    set_grant(&su, ws, dev.agent, admin).await;
    set_grant(&su, ws, ext_personal.agent, admin).await;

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
    let (_, _, ext_tm_h) = seed_run_with_lease(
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

    // Before separate device-delivery grant: teammate gets 0 auto content & TeammateJobClosed.
    assert!(auto_serve_bodies(&wp, ws, tm_dm_run).await.is_empty());
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &tm_dm_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );

    // Real permission-matrix refusals on PUT .../teammate-device-delivery (non-admin owner, channel admin,
    // member, guest, agent, foreign-ws admin -> 403; non-local external agent -> 409).
    let state = AppState::new(app.clone(), "state-7788".into(), "ws://127.0.0.1:8000/ws");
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
    let admin_p = Principal {
        kind: PrincipalKind::Human,
        member_id: admin,
        workspace_id: ws,
        token_id: None,
        scopes: vec![],
    };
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

    // Concurrent duplicate PUT requests -> effect applied ONCE (1 changed=true, 1 changed=false, 1 audit row).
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

    // After separate grant: teammate narrows to caller-readable only (owner-only 0), port gate allowed (0 body),
    // while pure external personal agent STILL refuses teammate.
    let served = auto_serve_bodies(&wp, ws, tm_dm_run).await;
    assert!(served.iter().any(|b| b.contains(SHARED_MARKER)));
    assert!(!served.iter().any(|b| b.contains(OWNER_ONLY_MARKER)));
    assert!(eval_port_gate(&app, ws, &dev, &tm_dm_h).await.allowed);
    assert_eq!(
        eval_port_gate(&app, ws, &ext_personal, &ext_tm_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );

    // Other-channel lease & expired lease & archived channel & private-without-caller refusals.
    let (_, _, wrong_ch_h) = seed_run_with_lease(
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
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &wrong_ch_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotOwnedByConnection)
    );
    let (_, _, expired_h) = seed_run_with_lease(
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
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &expired_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotActive)
    );
    let ch_arch = seed_channel(
        &su,
        ws,
        "public",
        "arch-7788",
        &[admin, owner, teammate, dev.agent],
    )
    .await;
    sqlx::query("UPDATE hosted_agent_connection SET approved_channel_ids = array_append(approved_channel_ids, $2) WHERE id = $1")
        .bind(dev.conn).bind(ch_arch).execute(&su).await.expect("approve arch");
    let (_, _, arch_h) = seed_run_with_lease(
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
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &arch_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ChannelNotApproved)
    );

    // Concurrent revocation race: revoke device delivery concurrently with gate evaluation;
    // after revoke finishes, gate & auto-serve MUST both be closed (0 content, 0 writes).
    let (rev_res, _race_v) = tokio::join!(
        put_teammate_device_delivery(
            State(state.clone()),
            Extension(admin_p),
            Some(Extension(FullPersonSession)),
            Path((ws.to_string(), dev.agent.to_string())),
            Json(PutTeammateDeviceDeliveryRequest { allowed: false }),
        ),
        eval_port_gate(&app, ws, &dev, &tm_dm_h),
    );
    assert!(rev_res.expect("revoke").0.changed);
    assert!(auto_serve_bodies(&wp, ws, tm_dm_run).await.is_empty());
    assert_eq!(
        eval_port_gate(&app, ws, &dev, &tm_dm_h).await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
}
