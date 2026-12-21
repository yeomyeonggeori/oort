//! #7758 (ADR-0229 D2 R28 · R29 · D3 「읽는 단계」 · 수용 기준 「접근 회수·기록」) —
//! direct channel read-grant revocation by channel approvers and current agent
//! owners, closing in-flight wide reads across all six surfaces (direct REST,
//! Agent Port tool, model context floor, hosted inbox, pending job delivery,
//! and pre-publish completion/post), and 90-day / 180-day reconfirmation
//! notifications without expiring grants or mutating `approved_at`.
//!
//! `#[ignore]` — requires an isolated PostgreSQL 18 instance with every
//! migration (including `291_channel_read_grant_reconfirm_90d.sql`) and
//! `bootstrap_roles.sql`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:27758/momo \
//!   cargo test -p momo-server --test channel_read_revoke_and_reconfirm_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use std::collections::BTreeSet;

use chrono::{DateTime, Duration, Utc};
use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::{
    create_agent_run_in_tx, load_channel_read_grant_state_in_tx, reconfirmation_recipients,
    worker_read_floor_in_tx, AgentPortReadFloor, NewAgentRun, RunTrigger,
    ACCESS_NOTIF_KIND_RECONFIRM_90D, AUDIT_CHANNEL_READ_GRANT_RECONFIRM_NOTIFIED,
    AUDIT_CHANNEL_READ_GRANT_REVOKED, CODE_CHANNEL_READ_GRANT_REVOKED,
};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{message_ids_within_floor_in_tx, ChannelPageReadFloor};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_server::config::{AgentGatewayMode, AgentGatewaySettings, AgentPortConfig};
use momo_server::status_reaction_sweep::sweep_workspace_channel_read_reconfirm_in_tx;
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool, test_lock,
};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const HOSTED_AUDIENCE: &str = "/v1/mcp/agent-port";
const MCP_PROTOCOL_VERSION: &str = "2026-07-28";
const HOSTED_SCOPES: &[&str] = &[
    momo_auth::SCOPE_AGENT_PORT_CONNECT,
    momo_auth::SCOPE_AGENT_INBOX_READ,
    momo_auth::SCOPE_MESSAGES_READ,
    momo_auth::SCOPE_MESSAGES_WRITE,
    momo_auth::SCOPE_AGENT_JOBS_READ,
    momo_auth::SCOPE_AGENT_RUNS_CALLBACK,
    momo_auth::SCOPE_WORKSPACE_PROPOSE,
];

struct Human {
    id: Uuid,
    jwt: String,
}

async fn boot_server(app_pool: PgPool, access_layer_enabled: bool) -> String {
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: TEST_JWT_SECRET.to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_channel_access_layer_enabled(access_layer_enabled);
    serve_state_with_connect_info(state).await
}

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(format!("rvk-{tag}-{}", &ws.simple().to_string()[..8]))
        .bind(format!("Revoke {tag}"))
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, name: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@example.test");
    let handle = format!("h{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(ws)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed ws membership");
    let jwt = momo_auth::sign_access(id, ws, &[], TEST_JWT_SECRET)
        .expect("sign human session")
        .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), ARRAY[]::text[], 'test-7758')",
    )
    .bind(ws)
    .bind(id)
    .bind(&jwt)
    .execute(su)
    .await
    .expect("seed human session row");
    Human { id, jwt }
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, name: &str) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, $3::channel_kind, $4)",
    )
    .bind(ch)
    .bind(ws)
    .bind(kind)
    .bind(format!("{name}-{}", &ch.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    ch
}

async fn seat_member(su: &PgPool, ws: Uuid, ch: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role)",
    )
    .bind(ws)
    .bind(ch)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seat member");
}

enum AgentSeed {
    Personal { owner: Uuid },
    PersonalGuestOwner { owner: Uuid },
    TeamCoManaged { creator: Uuid, co_owner: Uuid },
    HostedTeamCoManaged { creator: Uuid, co_owner: Uuid },
    TeamTransferred { former_owner: Uuid },
}

async fn seed_agent(su: &PgPool, ws: Uuid, name: &str, kind: AgentSeed) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag{}", &agent.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(ws)
    .bind(name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent ws membership");

    let (
        model,
        base_url,
        config,
        owner_human_id,
        co_owner_id,
        class,
        inv_scope,
        uses_owner_key,
        source,
        registered_by,
        profile_updated_by,
    ) = match kind {
        AgentSeed::Personal { owner } => (
            "gpt-4.1",
            "https://gateway.invalid/v1",
            json!({}),
            owner,
            None,
            "personal",
            "owner_only",
            true,
            "self_registration",
            Some(owner),
            owner,
        ),
        AgentSeed::PersonalGuestOwner { owner } => (
            "gpt-4.1",
            "https://gateway.invalid/v1",
            json!({}),
            owner,
            None,
            "personal",
            "owner_only",
            true,
            "self_registration",
            None,
            owner,
        ),
        AgentSeed::TeamCoManaged { creator, co_owner } => (
            "gpt-4.1",
            "https://gateway.invalid/v1",
            json!({}),
            creator,
            Some(co_owner),
            "team",
            "workspace",
            false,
            "team_registration",
            Some(creator),
            creator,
        ),
        AgentSeed::HostedTeamCoManaged { creator, co_owner } => (
            "hosted-agent",
            "https://hosted-agent.invalid/disabled",
            json!({"execution_mode": "hosted_dial_in"}),
            creator,
            Some(co_owner),
            "team",
            "workspace",
            false,
            "team_registration",
            Some(creator),
            creator,
        ),
        AgentSeed::TeamTransferred { former_owner } => (
            "gpt-4.1",
            "https://gateway.invalid/v1",
            json!({}),
            former_owner,
            None,
            "team",
            "workspace",
            false,
            "team_registration",
            Some(former_owner),
            former_owner,
        ),
    };
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, config, max_concurrent_runs, max_run_steps, \
            owner_human_id, co_managing_owner_id, invocation_scope, uses_owner_key, \
            classification, classification_status, classification_source, classified_at, \
            registered_by_member_id) \
         VALUES ($1, $2, $3, $4, $5, 2, 50, \
                 $6, $7, $8, $9, $10, 'classified', $11, now(), $12)",
    )
    .bind(agent)
    .bind(ws)
    .bind(model)
    .bind(base_url)
    .bind(config)
    .bind(owner_human_id)
    .bind(co_owner_id)
    .bind(inv_scope)
    .bind(uses_owner_key)
    .bind(class)
    .bind(source)
    .bind(registered_by)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(agent)
    .bind(ws)
    .bind(profile_updated_by)
    .execute(su)
    .await
    .expect("seed agent_profile");
    agent
}

async fn seed_grant(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    agent: Uuid,
    tier: &str,
    approver: Uuid,
    approved_at: DateTime<Utc>,
) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         VALUES ($1, $2, $3, $4, 'access_request', $5, $6) \
         RETURNING id",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .bind(tier)
    .bind(approver)
    .bind(approved_at)
    .fetch_one(su)
    .await
    .expect("seed channel read grant")
}

async fn seed_agent_bearer(su: &PgPool, ws: Uuid, agent: Uuid, scopes: &[&str]) -> String {
    let bearer = format!(
        "momo_agent_v1.{}.{}{}",
        ws.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let scopes_vec: Vec<String> = scopes.iter().map(|s| s.to_string()).collect();
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), $4, 'bearer-7758')",
    )
    .bind(ws)
    .bind(agent)
    .bind(&bearer)
    .bind(&scopes_vec)
    .execute(su)
    .await
    .expect("seed generic agent bearer");
    bearer
}

async fn seed_hosted_connection(
    su: &PgPool,
    ws: Uuid,
    owner: Uuid,
    agent: Uuid,
    approved_channels: &[Uuid],
) -> (Uuid, String) {
    let conn_id = Uuid::new_v4();
    let scopes: Vec<String> = HOSTED_SCOPES.iter().map(|s| s.to_string()).collect();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
            detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, \
            created_by) \
         VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, $6, $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .bind(approved_channels.to_vec())
    .bind(&scopes)
    .execute(su)
    .await
    .expect("seed hosted connection");
    let bearer = format!(
        "momo_agent_v1.{}.{}{}",
        ws.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
            credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'hosted-7758', \
                 'hosted_active', $5, $6, $7) \
         RETURNING id",
    )
    .bind(ws)
    .bind(agent)
    .bind(&bearer)
    .bind(&scopes)
    .bind(conn_id)
    .bind(HOSTED_AUDIENCE)
    .bind(owner)
    .fetch_one(su)
    .await
    .expect("seed hosted token");
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', active_token_id = $3, proved_at = now(), proved_by = $4 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(conn_id)
    .bind(token_id)
    .bind(agent)
    .execute(su)
    .await
    .expect("activate hosted connection");
    (conn_id, bearer)
}

#[allow(clippy::too_many_arguments)]
async fn seed_message(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    author: Uuid,
    body: &str,
    created_at: DateTime<Utc>,
    root_id: Option<Uuid>,
    mention_agent: Option<Uuid>,
) -> Uuid {
    let props = match mention_agent {
        Some(a) => json!({"mention_member_ids": [a.to_string().to_uppercase()]}),
        None => json!({}),
    };
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 \
          WHERE workspace_id = $1 AND channel_id = $2 \
         RETURNING last_seq",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(su)
    .await
    .expect("advance channel_seq");
    sqlx::query_scalar(
        "INSERT INTO message \
           (workspace_id, channel_id, author_member_id, seq, body, client_msg_id, \
            hlc_ts, hlc_count, created_at, root_id, props) \
         VALUES ($1, $2, $3, $4, $5, gen_random_uuid(), 1, 0, $6, $7, $8) \
         RETURNING id",
    )
    .bind(ws)
    .bind(ch)
    .bind(author)
    .bind(seq)
    .bind(body)
    .bind(created_at)
    .bind(root_id)
    .bind(props)
    .fetch_one(su)
    .await
    .expect("seed message")
}

async fn seed_call_run(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    agent: Uuid,
    trigger_msg: Uuid,
    created_at: DateTime<Utc>,
) -> Uuid {
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
           (id, workspace_id, channel_id, agent_member_id, trigger_message_id, \
            status, input, created_at) \
         VALUES ($1, $2, $3, $4, $5, 'succeeded', '{}'::jsonb, $6)",
    )
    .bind(run_id)
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .bind(trigger_msg)
    .bind(created_at)
    .execute(su)
    .await
    .expect("seed settled call run");
    run_id
}

async fn req_json(
    client: &reqwest::Client,
    method: Method,
    url: &str,
    bearer: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = client.request(method, url).bearer_auth(bearer);
    if let Some(payload) = body {
        req = req.json(&payload);
    }
    let resp = req.send().await.expect("http request");
    let status = resp.status();
    let json_body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, json_body)
}

async fn call_mcp_tool_raw(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
    name: &str,
    arguments: Value,
) -> (StatusCode, Value) {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": Uuid::new_v4().to_string(),
        "method": "tools/call",
        "params": {
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {}
            },
            "name": name,
            "arguments": arguments
        }
    });
    let resp = client
        .post(format!("{base}/v1/mcp/agent-port"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", name)
        .bearer_auth(bearer)
        .json(&payload)
        .send()
        .await
        .expect("mcp request");
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, body)
}

async fn call_mcp_tool(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
    name: &str,
    arguments: Value,
) -> Value {
    let (status, body) = call_mcp_tool_raw(client, base, bearer, name, arguments).await;
    assert_eq!(status, StatusCode::OK, "mcp {name} failed: {body}");
    assert!(
        body.get("error").is_none() && body["result"]["isError"] != json!(true),
        "mcp {name} returned error payload: {body}"
    );
    body
}

async fn count_audit(su: &PgPool, ws: Uuid, action: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws)
    .bind(action)
    .fetch_one(su)
    .await
    .expect("count audit")
}

// =============================================================================
// AC 1: Approvers and current owners revoke ② and ③; only ① remains when seat
//       and invocation right are valid; unauthorized & cross-workspace requests
//       leave 0 grant changes and 0 audit rows.
// =============================================================================

#[tokio::test]
#[ignore]
async fn ac1_approver_and_owner_revoke_tiers_2_and_3_and_unauthorized_or_cross_ws_leave_zero_changes(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = boot_server(app.clone(), true).await;
    let client = reqwest::Client::new();

    let ws_a = seed_workspace(&su, "ac1a").await;
    let ws_b = seed_workspace(&su, "ac1b").await;

    let ws_admin = seed_human(&su, ws_a, "admin", "ws-admin").await;
    let ws_admin_outside = seed_human(&su, ws_a, "admin", "ws-admin-out").await;
    let ch_admin = seed_human(&su, ws_a, "member", "ch-admin").await;
    let neighbor_admin = seed_human(&su, ws_a, "member", "neighbor-admin").await;
    let personal_owner = seed_human(&su, ws_a, "member", "personal-owner").await;
    let co_owner = seed_human(&su, ws_a, "member", "co-owner").await;
    let former_owner = seed_human(&su, ws_a, "member", "former-owner").await;
    let plain_member = seed_human(&su, ws_a, "member", "plain-member").await;
    let guest_owner = seed_human(&su, ws_a, "guest", "guest-owner").await;
    let foreign_admin = seed_human(&su, ws_b, "owner", "foreign-owner").await;

    let ch_pub = seed_channel(&su, ws_a, "public", "pub").await;
    let ch_priv = seed_channel(&su, ws_a, "private", "priv").await;
    let ch_neighbor = seed_channel(&su, ws_a, "public", "nbr").await;
    let ch_archived = seed_channel(&su, ws_a, "public", "arch").await;

    for m in [ws_admin.id, plain_member.id, guest_owner.id] {
        seat_member(&su, ws_a, ch_pub, m, "member").await;
    }
    seat_member(&su, ws_a, ch_pub, ch_admin.id, "admin").await;
    seat_member(&su, ws_a, ch_neighbor, neighbor_admin.id, "admin").await;
    seat_member(&su, ws_a, ch_priv, ws_admin.id, "member").await;
    seat_member(&su, ws_a, ch_archived, ch_admin.id, "admin").await;

    let ag_personal = seed_agent(
        &su,
        ws_a,
        "PersonalBot",
        AgentSeed::Personal {
            owner: personal_owner.id,
        },
    )
    .await;
    let ag_team_co = seed_agent(
        &su,
        ws_a,
        "TeamCoBot",
        AgentSeed::TeamCoManaged {
            creator: ws_admin.id,
            co_owner: co_owner.id,
        },
    )
    .await;
    let ag_transferred = seed_agent(
        &su,
        ws_a,
        "TransferredBot",
        AgentSeed::TeamTransferred {
            former_owner: former_owner.id,
        },
    )
    .await;
    let ag_guest_owned = seed_agent(
        &su,
        ws_a,
        "GuestBot",
        AgentSeed::PersonalGuestOwner {
            owner: guest_owner.id,
        },
    )
    .await;

    for ag in [ag_personal, ag_team_co, ag_transferred, ag_guest_owned] {
        seat_member(&su, ws_a, ch_pub, ag, "member").await;
    }
    seat_member(&su, ws_a, ch_priv, ag_personal, "member").await;
    seat_member(&su, ws_a, ch_archived, ag_team_co, "member").await;

    let t0 = Utc::now() - Duration::minutes(10);
    // 1. Seed tier ③ on ag_personal in ch_pub; unauthorized callers MUST fail with 0 changes.
    let g_personal_3 = seed_grant(&su, ws_a, ch_pub, ag_personal, "history", ch_admin.id, t0).await;
    let ag_bearer = seed_agent_bearer(&su, ws_a, ag_personal, &["messages:read"]).await;
    let revoke_url = |ws: Uuid, ch: Uuid, ag: Uuid| {
        format!("{base}/v1/workspaces/{ws}/channels/{ch}/agents/{ag}/read-grant")
    };

    for (label, jwt, expected_status) in [
        ("plain_member", &plain_member.jwt, StatusCode::FORBIDDEN),
        ("neighbor_admin", &neighbor_admin.jwt, StatusCode::FORBIDDEN),
        (
            "ws_admin_outside_when_in_channel_approver_exists",
            &ws_admin_outside.jwt,
            StatusCode::FORBIDDEN,
        ),
        ("guest", &guest_owner.jwt, StatusCode::FORBIDDEN),
        ("agent_self", &ag_bearer, StatusCode::FORBIDDEN),
        (
            "cross_workspace_admin",
            &foreign_admin.jwt,
            StatusCode::FORBIDDEN,
        ),
    ] {
        let (st, body) = req_json(
            &client,
            Method::DELETE,
            &revoke_url(ws_a, ch_pub, ag_personal),
            jwt,
            None,
        )
        .await;
        assert_eq!(st, expected_status, "{label} must be refused: {body}");
    }
    // Guest owner cannot revoke even their own agent's grant (R28 guest = ×).
    let _g_guest = seed_grant(
        &su,
        ws_a,
        ch_pub,
        ag_guest_owned,
        "since_approved",
        ch_admin.id,
        t0,
    )
    .await;
    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_pub, ag_guest_owned),
        &guest_owner.jwt,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "guest owner must be refused: {body}"
    );

    // Former owner after transfer cannot revoke team agent's grant.
    let _g_trans = seed_grant(
        &su,
        ws_a,
        ch_pub,
        ag_transferred,
        "history",
        ch_admin.id,
        t0,
    )
    .await;
    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_pub, ag_transferred),
        &former_owner.jwt,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "former owner after transfer must be refused: {body}"
    );

    assert_eq!(
        count_audit(&su, ws_a, AUDIT_CHANNEL_READ_GRANT_REVOKED).await,
        0,
        "all refused attempts must leave 0 revoke audit rows"
    );
    let snap = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            load_channel_read_grant_state_in_tx(conn, ws_a, ch_pub, ag_personal).await
        })
    })
    .await
    .expect("load snapshot");
    assert_eq!(
        snap.live_grant.as_ref().map(|g| g.id),
        Some(g_personal_3),
        "live grant must remain untouched after refused attempts"
    );

    // 2. Positive: current personal owner revokes tier ③ (even outside private channel!).
    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_pub, ag_personal),
        &personal_owner.jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner revoke ③ failed: {body}");
    assert_eq!(body["changed"], json!(true));
    assert_eq!(body["previousTier"], json!("history"));
    assert_eq!(body["effectiveTier"], json!("mention_thread"));
    assert_eq!(body["revokedGrant"]["id"], json!(g_personal_3));
    assert_eq!(
        body["revokedGrant"]["revokedByMemberId"],
        json!(personal_owner.id)
    );

    // Idempotent second revoke writes 0 additional audit rows.
    let audits_after_first = count_audit(&su, ws_a, AUDIT_CHANNEL_READ_GRANT_REVOKED).await;
    assert_eq!(audits_after_first, 1);
    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_pub, ag_personal),
        &personal_owner.jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "idempotent revoke failed: {body}");
    assert_eq!(body["changed"], json!(false));
    assert_eq!(
        count_audit(&su, ws_a, AUDIT_CHANNEL_READ_GRANT_REVOKED).await,
        1
    );

    // Personal owner outside private channel can still revoke tier ② on their seated agent.
    let _g_priv_2 = seed_grant(
        &su,
        ws_a,
        ch_priv,
        ag_personal,
        "since_approved",
        ws_admin.id,
        t0,
    )
    .await;
    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_priv, ag_personal),
        &personal_owner.jwt,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "out-of-private-channel owner revoke ② failed: {body}"
    );
    assert_eq!(body["changed"], json!(true));
    assert_eq!(body["previousTier"], json!("since_approved"));

    // 3. Positive: channel admin revokes tier ②; in-channel ws admin revokes tier ③;
    //    co-managing team owner revokes tier ②; archived channel revoke succeeds.
    let _g_co_2 = seed_grant(
        &su,
        ws_a,
        ch_pub,
        ag_team_co,
        "since_approved",
        ch_admin.id,
        t0,
    )
    .await;
    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_pub, ag_team_co),
        &co_owner.jwt,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "co-managing owner revoke ② failed: {body}"
    );
    assert_eq!(body["changed"], json!(true));

    let _g_co_3 = seed_grant(&su, ws_a, ch_pub, ag_team_co, "history", ws_admin.id, t0).await;
    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_pub, ag_team_co),
        &ch_admin.jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "channel admin revoke ③ failed: {body}");
    assert_eq!(body["changed"], json!(true));

    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_pub, ag_transferred),
        &ws_admin.jwt,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "in-channel ws admin revoke ③ failed: {body}"
    );
    assert_eq!(body["changed"], json!(true));

    // Archived channel: revoke still succeeds (R24).
    let _g_arch = seed_grant(
        &su,
        ws_a,
        ch_archived,
        ag_team_co,
        "history",
        ch_admin.id,
        t0,
    )
    .await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws_a)
        .bind(ch_archived)
        .execute(&su)
        .await
        .expect("archive channel");
    let (st, body) = req_json(
        &client,
        Method::DELETE,
        &revoke_url(ws_a, ch_archived, ag_team_co),
        &ch_admin.jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "archived channel revoke failed: {body}");
    assert_eq!(body["changed"], json!(true));

    // 4. Tier ① remains ONLY while existing seat and invocation right are valid.
    let msg_plain = seed_message(
        &su,
        ws_a,
        ch_pub,
        plain_member.id,
        "OUTSIDE-THREAD-7758",
        Utc::now() - Duration::seconds(20),
        None,
        None,
    )
    .await;
    let msg_call = seed_message(
        &su,
        ws_a,
        ch_pub,
        personal_owner.id,
        "VALID-CALL-7758",
        Utc::now() - Duration::seconds(10),
        None,
        Some(ag_personal),
    )
    .await;
    let _call_run = seed_call_run(
        &su,
        ws_a,
        ch_pub,
        ag_personal,
        msg_call,
        Utc::now() - Duration::seconds(9),
    )
    .await;

    // While seated & active: ① thread is readable, non-thread message is 0 chars.
    let (st, body) = req_json(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws_a}/channels/{ch_pub}/messages?limit=50"),
        &ag_bearer,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "tier ① read failed: {body}");
    let text = body.to_string();
    assert!(
        text.contains("VALID-CALL-7758"),
        "valid ① call must stay readable"
    );
    assert!(
        !text.contains("OUTSIDE-THREAD-7758") && !text.contains(&msg_plain.to_string()),
        "revoked grant must hide non-thread messages"
    );

    // Once seat is removed (left_at set), even ① is closed (403/404, 0 messages).
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws_a)
    .bind(ch_pub)
    .bind(ag_personal)
    .execute(&su)
    .await
    .expect("remove agent seat");
    let (st, body) = req_json(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws_a}/channels/{ch_pub}/messages?limit=50"),
        &ag_bearer,
        None,
    )
    .await;
    assert!(
        st == StatusCode::FORBIDDEN || st == StatusCode::NOT_FOUND,
        "unseated agent must not keep ①: {st} {body}"
    );
    assert!(!body.to_string().contains("VALID-CALL-7758"));
}

// =============================================================================
// AC 2: Revocation closes in-flight wide reads across ALL SIX surfaces:
//       (1) direct REST read, (2) Agent Port tool, (3) model context floor,
//       (4) hosted inbox, (5) pending job delivery (gateway & Agent Port),
//       (6) pre-publish completion & post.
// =============================================================================

#[tokio::test]
#[ignore]
async fn ac2_revocation_closes_inflight_wide_reads_across_all_six_surfaces() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    let base = boot_server(app.clone(), true).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac2").await;
    let admin = seed_human(&su, ws, "admin", "admin").await;
    let owner = seed_human(&su, ws, "member", "owner").await;
    let ch = seed_channel(&su, ws, "public", "ops").await;
    seat_member(&su, ws, ch, admin.id, "admin").await;
    seat_member(&su, ws, ch, owner.id, "member").await;

    // Two co-managed team agents seated in `ch` (both owned/co-managed by `owner` so `owner`
    // can revoke both via DELETE .../read-grant):
    //  - `gw_agent`: managed/gateway agent (no `hosted_agent_connection`, per HAP-E3 fail-closed
    //    separation) exercising surfaces (1) direct REST, (3) managed worker context floor,
    //    (5) pending gateway job delivery, and (6) pre-publish gateway completion.
    //  - `hosted_agent`: dedicated hosted sentinel agent with an active `hosted_agent_connection`
    //    exercising surfaces (2) Agent Port tool `oort_conversation_read` and (4) hosted inbox
    //    `oort_inbox_read`.
    let gw_agent = seed_agent(
        &su,
        ws,
        "WideGatewayBot",
        AgentSeed::TeamCoManaged {
            creator: admin.id,
            co_owner: owner.id,
        },
    )
    .await;
    let hosted_agent = seed_agent(
        &su,
        ws,
        "WideHostedBot",
        AgentSeed::HostedTeamCoManaged {
            creator: admin.id,
            co_owner: owner.id,
        },
    )
    .await;
    seat_member(&su, ws, ch, gw_agent, "member").await;
    seat_member(&su, ws, ch, hosted_agent, "member").await;
    let (_conn_id, hosted_bearer) =
        seed_hosted_connection(&su, ws, admin.id, hosted_agent, &[ch]).await;
    let direct_bearer = seed_agent_bearer(
        &su,
        ws,
        gw_agent,
        &[
            momo_auth::SCOPE_MESSAGES_READ,
            momo_auth::SCOPE_MESSAGES_WRITE,
            momo_auth::SCOPE_AGENT_JOBS_READ,
            momo_auth::SCOPE_AGENT_RUNS_CALLBACK,
        ],
    )
    .await;

    let t0 = Utc::now() - Duration::minutes(5);
    let _grant_gw = seed_grant(&su, ws, ch, gw_agent, "history", admin.id, t0).await;
    let _grant_hosted = seed_grant(&su, ws, ch, hosted_agent, "history", admin.id, t0).await;

    // Seed ONE out-of-thread message and valid ① mention triggers.
    let secret_marker = "WIDE-ONLY-CONTEXT-7758-MARKER";
    let msg_wide = seed_message(
        &su,
        ws,
        ch,
        admin.id,
        secret_marker,
        t0 - Duration::minutes(1),
        None,
        None,
    )
    .await;
    let msg_trigger = seed_message(
        &su,
        ws,
        ch,
        owner.id,
        "TRIGGER-CALL-7758",
        t0 + Duration::seconds(10),
        None,
        Some(gw_agent),
    )
    .await;
    let msg_hosted_trigger = seed_message(
        &su,
        ws,
        ch,
        owner.id,
        "HOSTED-TRIGGER-CALL-7758",
        t0 + Duration::seconds(10),
        None,
        Some(hosted_agent),
    )
    .await;
    let _hosted_call_run = seed_call_run(
        &su,
        ws,
        ch,
        hosted_agent,
        msg_hosted_trigger,
        t0 + Duration::seconds(10),
    )
    .await;
    let msg_hosted_trigger_inflight = seed_message(
        &su,
        ws,
        ch,
        admin.id,
        "HOSTED-INFLIGHT-TRIGGER-7758",
        t0 + Duration::seconds(13),
        None,
        Some(hosted_agent),
    )
    .await;
    let msg_hosted_trigger_after = seed_message(
        &su,
        ws,
        ch,
        admin.id,
        "HOSTED-POST-REVOKE-TRIGGER-7758",
        t0 + Duration::seconds(14),
        None,
        Some(hosted_agent),
    )
    .await;

    let msg_trigger_2 = seed_message(
        &su,
        ws,
        ch,
        owner.id,
        "TRIGGER-CALL-2-7758",
        t0 + Duration::seconds(11),
        None,
        Some(gw_agent),
    )
    .await;
    let msg_trigger_3 = seed_message(
        &su,
        ws,
        ch,
        owner.id,
        "TRIGGER-CALL-3-7758",
        t0 + Duration::seconds(12),
        None,
        Some(gw_agent),
    )
    .await;

    // Fan out message references into hosted_inbox so the inbox contains msg_wide before revoke.
    let (wide_refs, hosted_trigger_refs) = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let wide = momo_messaging::fan_out_message_reference_in_tx(
                conn, ws, ch, msg_wide, admin.id, true, true,
            )
            .await?;
            let trig = momo_messaging::fan_out_message_reference_in_tx(
                conn,
                ws,
                ch,
                msg_hosted_trigger,
                owner.id,
                true,
                true,
            )
            .await?;
            Ok::<_, momo_db::DbError>((wide, trig))
        })
    })
    .await
    .expect("fan out hosted inbox refs");
    assert!(
        !wide_refs.is_empty() && !hosted_trigger_refs.is_empty(),
        "hosted inbox fan-out must target the active hosted connection"
    );

    // Queue TWO pre-revocation runs & jobs with wide `recent_messages` snapshots:
    //  - run_inflight_publish: claimed BEFORE revoke, attempts complete AFTER revoke
    //  - run_pending_delivery: queued BEFORE revoke, delivered AFTER revoke (gateway pending_jobs)
    let (run_pending, run_inflight) = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let r1 = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: msg_trigger,
                        agent_member_id: gw_agent,
                    },
                    input: json!({"prompt": "answer"}),
                    parent_run_id: None,
                    max_steps: 20,
                    depth: 0,
                },
            )
            .await?;
            let wide_payload = |run_id: Uuid, trigger_id: Uuid| {
                json!({
                    "run_id": run_id,
                    "workspace_id": ws,
                    "channel_id": ch,
                    "agent_member_id": gw_agent,
                    "trigger_message_id": trigger_id,
                    "prompt": "TRIGGER-CALL-7758",
                    "recent_messages": [
                        {"message_id": msg_wide, "author": "admin", "body": secret_marker},
                        {"message_id": trigger_id, "author": "owner", "body": "TRIGGER-CALL-7758"}
                    ]
                })
            };
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "gateway",
                &wide_payload(r1.id, msg_trigger),
                Some(gw_agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;

            let r2 = create_agent_run_in_tx(
                &mut *conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: msg_trigger_2,
                        agent_member_id: gw_agent,
                    },
                    input: json!({"prompt": "inflight"}),
                    parent_run_id: None,
                    max_steps: 20,
                    depth: 0,
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "gateway",
                &wide_payload(r2.id, msg_trigger_2),
                Some(gw_agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;

            // Also queue one pre-revocation hosted run + job for `hosted_agent` so we can
            // claim its sealed lease handle BEFORE revoke and verify all three Agent Port
            // publish tools (`oort_message_post`, `oort_action_propose`, `oort_card_suggest`)
            // refuse it after revoke (#7758 review High-1).
            let r_hosted = create_agent_run_in_tx(
                &mut *conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: msg_hosted_trigger_inflight,
                        agent_member_id: hosted_agent,
                    },
                    input: json!({"prompt": "hosted-inflight"}),
                    parent_run_id: None,
                    max_steps: 20,
                    depth: 0,
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "gateway",
                &json!({
                    "run_id": r_hosted.id,
                    "workspace_id": ws,
                    "channel_id": ch,
                    "agent_member_id": hosted_agent,
                    "trigger_message_id": msg_hosted_trigger_inflight,
                    "prompt": "HOSTED-INFLIGHT-TRIGGER-7758",
                }),
                Some(hosted_agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok::<(Uuid, Uuid), momo_db::DbError>((r1.id, r2.id))
        })
    })
    .await
    .expect("seed pre-revocation runs");

    // --- POSITIVE CONTROL BEFORE REVOCATION: msg_wide is visible across surfaces ---
    let (st, before_rest) = req_json(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages?limit=50"),
        &direct_bearer,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        before_rest.to_string().contains(secret_marker),
        "positive control: direct REST sees wide message before revoke"
    );

    let before_tool = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_conversation_read",
        json!({"channelId": ch, "limit": 50}),
    )
    .await;
    assert!(
        before_tool.to_string().contains(secret_marker),
        "positive control: Agent Port tool sees wide message before revoke"
    );

    let before_inbox = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_inbox_read",
        json!({"limit": 50}),
    )
    .await;
    assert!(
        before_inbox.to_string().contains(&msg_wide.to_string()),
        "positive control: hosted inbox references wide message before revoke"
    );

    let before_worker_floor = with_tenant_tx(&worker_pool, ws, move |conn| {
        Box::pin(async move { worker_read_floor_in_tx(conn, ws, ch, gw_agent, true).await })
    })
    .await
    .expect("worker floor before revoke");
    assert_eq!(
        before_worker_floor, None,
        "positive control: managed worker has full-history floor before revoke"
    );

    // Claim one pre-revocation job BEFORE revocation so it holds a live lease built on wide context.
    // Leave the second pre-revocation job unclaimed in the queue until AFTER revocation.
    let (st, claim_before) = req_json(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/agents/{gw_agent}/gateway/jobs/pending?limit=1"),
        &direct_bearer,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "claim before revoke failed: {claim_before}"
    );
    let claimed_job = claim_before["jobs"]
        .as_array()
        .and_then(|arr| arr.first())
        .expect("one job claimed before revoke");
    let inflight_run_id = claimed_job["runId"].as_str().unwrap().to_string();
    let inflight_job_id = claimed_job["id"].as_i64().unwrap();
    let inflight_lease_id = claimed_job["leaseId"].as_str().unwrap().to_string();
    assert!(
        claimed_job["payload"].to_string().contains(secret_marker),
        "positive control: job claimed before revoke carried wide context"
    );
    let _ = (run_pending, run_inflight);

    // Claim the pre-revocation hosted run handle BEFORE revocation.
    let hosted_claim_before = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_jobs_claim",
        json!({"limit": 10}),
    )
    .await;
    let hosted_jobs_before = hosted_claim_before["result"]["structuredContent"]["jobs"]
        .as_array()
        .expect("hosted jobs array");
    assert_eq!(
        hosted_jobs_before.len(),
        1,
        "expected one pre-revocation hosted job claimed: {hosted_claim_before}"
    );
    let pre_revoke_hosted_handle = hosted_jobs_before[0]["leaseHandle"]
        .as_str()
        .expect("pre-revocation hosted leaseHandle")
        .to_string();

    // --- REVOKE BOTH GRANTS VIA DELETE ENDPOINT ---
    for (label, target_agent) in [("gw_agent", gw_agent), ("hosted_agent", hosted_agent)] {
        let (st, revoke_resp) = req_json(
            &client,
            Method::DELETE,
            &format!("{base}/v1/workspaces/{ws}/channels/{ch}/agents/{target_agent}/read-grant"),
            &owner.jwt,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "revoke {label} failed: {revoke_resp}");
        assert_eq!(revoke_resp["changed"], json!(true));
    }

    // --- AFTER REVOCATION: 0 CHARS OF `msg_wide` ACROSS ALL SIX SURFACES ---

    // (1) Direct REST read
    let (st, after_rest) = req_json(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages?limit=50"),
        &direct_bearer,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let after_rest_str = after_rest.to_string();
    assert!(
        !after_rest_str.contains(secret_marker) && !after_rest_str.contains(&msg_wide.to_string()),
        "(1) direct REST leaked out-of-tier message after revoke: {after_rest_str}"
    );
    assert!(
        after_rest_str.contains("TRIGGER-CALL-7758"),
        "(1) direct REST must keep valid ① call"
    );

    // (2) Agent Port tool (`oort_conversation_read`)
    let after_tool = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_conversation_read",
        json!({"channelId": ch, "limit": 50}),
    )
    .await;
    let after_tool_str = after_tool.to_string();
    assert!(
        !after_tool_str.contains(secret_marker) && !after_tool_str.contains(&msg_wide.to_string()),
        "(2) Agent Port tool leaked out-of-tier message after revoke: {after_tool_str}"
    );
    assert!(
        after_tool_str.contains("HOSTED-TRIGGER-CALL-7758"),
        "(2) Agent Port tool must keep valid ① call"
    );

    // (3) Managed worker model context floor (`worker_read_floor_in_tx` + `message_ids_within_floor_in_tx`)
    let (after_worker_floor, worker_kept_ids) = with_tenant_tx(&worker_pool, ws, move |conn| {
        Box::pin(async move {
            let floor = worker_read_floor_in_tx(conn, ws, ch, gw_agent, true).await?;
            let kept = match floor {
                Some(AgentPortReadFloor::MentionThreads) => {
                    message_ids_within_floor_in_tx(
                        conn,
                        ch,
                        &[msg_wide, msg_trigger],
                        ChannelPageReadFloor::MentionThreads {
                            agent_member_id: gw_agent,
                        },
                    )
                    .await?
                }
                _ => BTreeSet::from([msg_wide, msg_trigger])
                    .into_iter()
                    .collect(),
            };
            Ok::<_, momo_db::DbError>((floor, kept))
        })
    })
    .await
    .expect("worker floor after revoke");
    assert_eq!(
        after_worker_floor,
        Some(AgentPortReadFloor::MentionThreads),
        "(3) managed worker floor must collapse to ① after revoke"
    );
    assert!(
        !worker_kept_ids.contains(&msg_wide),
        "(3) model context must exclude out-of-tier message after revoke"
    );
    assert!(
        worker_kept_ids.contains(&msg_trigger),
        "(3) model context must keep valid ① trigger"
    );

    // (4) Hosted inbox (`oort_inbox_read`)
    let after_inbox = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_inbox_read",
        json!({"limit": 50}),
    )
    .await;
    let after_inbox_str = after_inbox.to_string();
    assert!(
        !after_inbox_str.contains(&msg_wide.to_string()),
        "(4) hosted inbox leaked out-of-tier message ref after revoke: {after_inbox}"
    );
    assert!(
        after_inbox_str.contains(&msg_hosted_trigger.to_string()),
        "(4) hosted inbox must keep valid ① call ref: {after_inbox}"
    );

    // (5) Pending job delivery (`GET .../gateway/jobs/pending` for job queued BEFORE revoke)
    let (st, pending_after) = req_json(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/agents/{gw_agent}/gateway/jobs/pending?limit=5"),
        &direct_bearer,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "pending_jobs after revoke failed: {pending_after}"
    );
    let jobs_after = pending_after["jobs"].as_array().expect("jobs array");
    assert_eq!(
        jobs_after.len(),
        1,
        "second pre-revocation queued job should be delivered now"
    );
    let delivered_str = jobs_after[0]["payload"].to_string();
    assert!(
        !delivered_str.contains(secret_marker) && !delivered_str.contains(&msg_wide.to_string()),
        "(5) pending job delivery leaked out-of-tier snapshot after revoke: {delivered_str}"
    );
    assert!(
        delivered_str.contains("TRIGGER-CALL-7758"),
        "(5) pending job delivery must preserve the trigger message"
    );

    // (6) Posting: in-flight run started BEFORE revoke MUST be refused on publish (0 messages posted)
    let reply_marker = "INFLIGHT-WIDE-REPLY-7758-MUST-NOT-POST";
    let (st, complete_err) = req_json(
        &client,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/agent-runs/{inflight_run_id}/gateway/complete"),
        &direct_bearer,
        Some(json!({
            "job_id": inflight_job_id,
            "lease_id": inflight_lease_id,
            "status": "succeeded",
            "body": reply_marker
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "(6) pre-revocation run completion must be refused 409: {complete_err}"
    );
    assert_eq!(
        complete_err["error"]["code"],
        json!(CODE_CHANNEL_READ_GRANT_REVOKED),
        "(6) expected closed code channel_read_grant_revoked: {complete_err}"
    );
    let posted_leaked: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM message WHERE workspace_id = $1 AND body = $2",
    )
    .bind(ws)
    .bind(reply_marker)
    .fetch_one(&su)
    .await
    .expect("count leaked reply");
    assert_eq!(
        posted_leaked, 0,
        "(6) refused publish must write 0 messages"
    );

    // (6b) Agent Port publish tools (`oort_message_post(leaseHandle)`, `oort_action_propose`,
    //      `oort_card_suggest`) MUST ALL refuse the pre-revocation hosted run handle with
    //      `HandleRefused` (403 / -32003) and write 0 messages and 0 approvals (#7758 review High-1).
    let channel_msgs_before_hosted_refusal: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM message WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&su)
    .await
    .expect("count channel messages before hosted refusal");
    let approvals_before_hosted_refusal: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM approval WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("count approvals before hosted refusal");

    for (tool_name, tool_args) in [
        (
            "oort_message_post",
            json!({
                "channelId": ch,
                "leaseHandle": pre_revoke_hosted_handle,
                "clientMsgId": Uuid::new_v4(),
                "body": "INFLIGHT-HOSTED-POST-7758-MUST-NOT-POST",
            }),
        ),
        (
            "oort_action_propose",
            json!({
                "handle": pre_revoke_hosted_handle,
                "actionId": "invite.create",
                "args": {"role": "member", "maxUses": 2, "expiresInDays": 3},
                "rationale": "INFLIGHT-HOSTED-PROPOSE-7758-MUST-NOT-POST",
            }),
        ),
        (
            "oort_card_suggest",
            json!({
                "handle": pre_revoke_hosted_handle,
                "clientMsgId": Uuid::new_v4(),
                "commandId": "ai.connect",
                "body": "INFLIGHT-HOSTED-SUGGEST-7758-MUST-NOT-POST",
            }),
        ),
    ] {
        let (st, refused) =
            call_mcp_tool_raw(&client, &base, &hosted_bearer, tool_name, tool_args).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "(6b) {tool_name} must refuse pre-revocation handle with 403 HandleRefused: {refused}"
        );
        assert_eq!(
            refused["error"]["code"],
            json!(-32003),
            "(6b) {tool_name} expected JSON-RPC -32003 (HandleRefused): {refused}"
        );
    }

    let channel_msgs_after_hosted_refusal: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM message WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&su)
    .await
    .expect("count channel messages after hosted refusal");
    let approvals_after_hosted_refusal: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM approval WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("count approvals after hosted refusal");
    assert_eq!(
        channel_msgs_after_hosted_refusal, channel_msgs_before_hosted_refusal,
        "(6b) refused Agent Port publish/propose/suggest must write 0 messages"
    );
    assert_eq!(
        approvals_after_hosted_refusal, approvals_before_hosted_refusal,
        "(6b) refused oort_action_propose must write 0 approvals"
    );

    // Positive control for (6b): a fresh hosted run started AFTER revocation (under ①)
    // succeeds across all three Agent Port tools (`oort_message_post`, `oort_card_suggest`,
    // and `oort_action_propose` last since it parks the run).
    with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let r = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: msg_hosted_trigger_after,
                        agent_member_id: hosted_agent,
                    },
                    input: json!({"prompt": "hosted-after-revoke"}),
                    parent_run_id: None,
                    max_steps: 20,
                    depth: 0,
                },
            )
            .await?;
            emit_outbox(
                conn,
                ws,
                OutboxKind::AgentJob,
                "gateway",
                &json!({
                    "run_id": r.id,
                    "workspace_id": ws,
                    "channel_id": ch,
                    "agent_member_id": hosted_agent,
                    "trigger_message_id": msg_hosted_trigger_after,
                    "prompt": "hosted-after-revoke",
                }),
                Some(hosted_agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok::<(), momo_db::DbError>(())
        })
    })
    .await
    .expect("seed post-revocation hosted run");
    let hosted_claim_after = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_jobs_claim",
        json!({"limit": 10}),
    )
    .await;
    let post_revoke_hosted_handle = hosted_claim_after["result"]["structuredContent"]["jobs"]
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|j| j["leaseHandle"].as_str())
        .expect("post-revocation hosted leaseHandle")
        .to_string();
    let _ = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_message_post",
        json!({
            "channelId": ch,
            "leaseHandle": post_revoke_hosted_handle,
            "clientMsgId": Uuid::new_v4(),
            "body": "TIER-1-POST-REVOKE-HOSTED-POST-7758",
        }),
    )
    .await;
    let _ = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_card_suggest",
        json!({
            "handle": post_revoke_hosted_handle,
            "clientMsgId": Uuid::new_v4(),
            "commandId": "ai.connect",
            "body": "TIER-1-POST-REVOKE-HOSTED-SUGGEST-7758",
        }),
    )
    .await;
    let _ = call_mcp_tool(
        &client,
        &base,
        &hosted_bearer,
        "oort_action_propose",
        json!({
            "handle": post_revoke_hosted_handle,
            "actionId": "invite.create",
            "args": {"role": "member", "maxUses": 2, "expiresInDays": 3},
            "rationale": "TIER-1-POST-REVOKE-HOSTED-PROPOSE-7758",
        }),
    )
    .await;

    // Positive control for (6): a fresh run started AFTER revocation (under ①) publishes normally.
    let fresh_run = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let r = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: msg_trigger_3,
                        agent_member_id: gw_agent,
                    },
                    input: json!({"prompt": "after-revoke"}),
                    parent_run_id: None,
                    max_steps: 20,
                    depth: 0,
                },
            )
            .await?;
            emit_outbox(
                conn,
                ws,
                OutboxKind::AgentJob,
                "gateway",
                &json!({
                    "run_id": r.id,
                    "workspace_id": ws,
                    "channel_id": ch,
                    "agent_member_id": gw_agent,
                    "trigger_message_id": msg_trigger_3,
                    "prompt": "after-revoke",
                }),
                Some(gw_agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok::<Uuid, momo_db::DbError>(r.id)
        })
    })
    .await
    .expect("seed post-revocation run");
    let (st, fresh_claim) = req_json(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/agents/{gw_agent}/gateway/jobs/pending?limit=5"),
        &direct_bearer,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let fresh_job = fresh_claim["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["runId"] == json!(fresh_run))
        .expect("fresh post-revocation job claimed");
    let (st, fresh_done) = req_json(
        &client,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/agent-runs/{fresh_run}/gateway/complete"),
        &direct_bearer,
        Some(json!({
            "job_id": fresh_job["id"],
            "lease_id": fresh_job["leaseId"],
            "status": "succeeded",
            "body": "TIER-1-POST-REVOKE-REPLY-7758"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "positive control: post-revocation tier ① run must still publish: {fresh_done}"
    );
}

// =============================================================================
// AC 3 & AC 4: 90d-1ms = 0 notices; 90d and 180d notify approving admin and
//              current owner once per cycle (once total when same person);
//              unanswered grants never expire, approved_at stays identical,
//              and read scope changes are 0.
// =============================================================================

#[tokio::test]
#[ignore]
async fn ac3_and_ac4_reconfirm_90d_and_180d_distinct_and_same_person_preserves_grant_and_approved_at(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = boot_server(app.clone(), true).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac34").await;
    let approver_admin = seed_human(&su, ws, "admin", "approver-admin").await;
    let separate_owner = seed_human(&su, ws, "member", "separate-owner").await;
    let same_person_admin_owner = seed_human(&su, ws, "admin", "same-admin-owner").await;
    let bystander_member = seed_human(&su, ws, "member", "bystander").await;
    let guest = seed_human(&su, ws, "guest", "guest").await;

    let ch = seed_channel(&su, ws, "private", "secret-room-name").await;
    for m in [
        approver_admin.id,
        separate_owner.id,
        same_person_admin_owner.id,
        bystander_member.id,
    ] {
        seat_member(&su, ws, ch, m, "member").await;
    }

    // Sample 1: approving admin != current owner (2 distinct humans)
    let ag_distinct = seed_agent(
        &su,
        ws,
        "DistinctBot",
        AgentSeed::Personal {
            owner: separate_owner.id,
        },
    )
    .await;
    // Sample 2: approving admin == current owner (1 human holding both roles)
    let ag_same = seed_agent(
        &su,
        ws,
        "SameRoleBot",
        AgentSeed::Personal {
            owner: same_person_admin_owner.id,
        },
    )
    .await;
    seat_member(&su, ws, ch, ag_distinct, "member").await;
    seat_member(&su, ws, ch, ag_same, "member").await;

    let approved_at =
        DateTime::from_timestamp_millis((Utc::now() - Duration::days(200)).timestamp_millis())
            .expect("valid millisecond timestamp");
    assert_eq!(
        reconfirmation_recipients(
            Some(same_person_admin_owner.id),
            Some(same_person_admin_owner.id),
        ),
        vec![same_person_admin_owner.id],
        "same person holding both approver and owner must be deduplicated before insert"
    );
    let g_distinct = seed_grant(
        &su,
        ws,
        ch,
        ag_distinct,
        "since_approved",
        approver_admin.id,
        approved_at,
    )
    .await;
    let g_same = seed_grant(
        &su,
        ws,
        ch,
        ag_same,
        "history",
        same_person_admin_owner.id,
        approved_at,
    )
    .await;

    // Seed messages strictly before and after ②'s approved_at to verify AC 4 read scope invariance.
    let ag_distinct_bearer = seed_agent_bearer(&su, ws, ag_distinct, &["messages:read"]).await;
    let _msg_before = seed_message(
        &su,
        ws,
        ch,
        approver_admin.id,
        "BEFORE-APPROVED-AT-7758",
        approved_at - Duration::seconds(5),
        None,
        None,
    )
    .await;
    let _msg_after = seed_message(
        &su,
        ws,
        ch,
        approver_admin.id,
        "AFTER-APPROVED-AT-7758",
        approved_at + Duration::seconds(5),
        None,
        None,
    )
    .await;

    let read_msgs = || async {
        let (st, body) = req_json(
            &client,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages?limit=50"),
            &ag_distinct_bearer,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        body
    };
    let scope_before_all = read_msgs().await.to_string();
    assert!(scope_before_all.contains("AFTER-APPROVED-AT-7758"));
    assert!(!scope_before_all.contains("BEFORE-APPROVED-AT-7758"));

    let run_sweep_at = |at: DateTime<Utc>| {
        let pool = app.clone();
        async move {
            with_tenant_tx(&pool, ws, move |conn| {
                Box::pin(async move {
                    let count = sweep_workspace_channel_read_reconfirm_in_tx(conn, ws, at).await?;
                    let xid_assigned: bool =
                        sqlx::query_scalar("SELECT pg_current_xact_id_if_assigned() IS NOT NULL")
                            .fetch_one(&mut *conn)
                            .await?;
                    Ok::<(usize, bool), momo_db::DbError>((count, xid_assigned))
                })
            })
            .await
            .expect("sweep reconfirm")
        }
    };

    let list_reconfirm = |jwt: &str| {
        let client = client.clone();
        let url = format!("{base}/v1/workspaces/{ws}/channel-access-notifications?limit=50");
        let jwt = jwt.to_string();
        async move {
            let (st, body) = req_json(&client, Method::GET, &url, &jwt, None).await;
            assert_eq!(st, StatusCode::OK, "list notifications failed: {body}");
            let items: Vec<Value> = body["notifications"]
                .as_array()
                .expect("notifications array")
                .iter()
                .filter(|n| n["kind"] == json!(ACCESS_NOTIF_KIND_RECONFIRM_90D))
                .cloned()
                .collect();
            (items, body.to_string())
        }
    };

    // 1. Just before 90 days (90d - 1ms): 0 notifications, strictly read-only (no XID).
    let (n_before, xid_before) =
        run_sweep_at(approved_at + Duration::days(90) - Duration::milliseconds(1)).await;
    assert_eq!(n_before, 0, "1ms before 90d must emit 0 notifications");
    assert!(
        !xid_before,
        "1ms before 90d sweep must stay read-only without allocating an XID"
    );

    // 2. At 90 days: distinct sample -> 2 (approver + owner), same-person sample -> 1 (total 3).
    let (n_90, xid_90) = run_sweep_at(approved_at + Duration::days(90)).await;
    assert_eq!(
        n_90, 3,
        "at 90d: 2 for distinct (approver + owner) + 1 for same-person = 3"
    );
    assert!(
        xid_90,
        "positive control: emitting 90d notices allocates a write XID"
    );
    // Re-running at 90d + 1h produces 0 duplicates AND allocates 0 XIDs (no INSERT/trigger/dead tuple).
    let (n_90_repeat, xid_90_repeat) =
        run_sweep_at(approved_at + Duration::days(90) + Duration::hours(1)).await;
    assert_eq!(
        n_90_repeat, 0,
        "repeat sweep in same 90d cycle must emit 0 duplicates"
    );
    assert!(
        !xid_90_repeat,
        "repeat sweep in same 90d cycle must stay strictly read-only (no INSERT / no XID / no dead tuples)"
    );
    // Just before 180d (180d - 1ms) produces 0 new notices and allocates 0 XIDs.
    let (n_before_180, xid_before_180) =
        run_sweep_at(approved_at + Duration::days(180) - Duration::milliseconds(1)).await;
    assert_eq!(
        n_before_180, 0,
        "1ms before 180d must emit 0 new notifications"
    );
    assert!(
        !xid_before_180,
        "1ms before 180d repeat sweep must stay strictly read-only (no XID)"
    );

    let (approver_90, approver_raw) = list_reconfirm(&approver_admin.jwt).await;
    let (owner_90, _) = list_reconfirm(&separate_owner.jwt).await;
    let (same_90, _) = list_reconfirm(&same_person_admin_owner.jwt).await;
    let (bystander_90, _) = list_reconfirm(&bystander_member.jwt).await;

    assert_eq!(approver_90.len(), 1);
    assert_eq!(approver_90[0]["grantId"], json!(g_distinct));
    assert_eq!(owner_90.len(), 1);
    assert_eq!(owner_90[0]["grantId"], json!(g_distinct));
    assert_eq!(
        same_90.len(),
        1,
        "same person holding both approver and owner gets exactly 1 notice at 90d"
    );
    assert_eq!(same_90[0]["grantId"], json!(g_same));
    assert_eq!(
        bystander_90.len(),
        0,
        "non-approver/non-owner gets 0 notices"
    );
    // Channel name and id must never leak in notification payloads.
    assert!(
        !approver_raw.contains("secret-room-name") && !approver_raw.contains(&ch.to_string()),
        "reconfirm notification must omit channel name and id: {approver_raw}"
    );
    // Guest cannot read notifications at all (403).
    let (st_guest, _) = req_json(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channel-access-notifications"),
        &guest.jwt,
        None,
    )
    .await;
    assert_eq!(st_guest, StatusCode::FORBIDDEN);

    // 3. At 180 days: 3 more notifications (total 2 each for approver, owner, same-person).
    let (n_180, xid_180) = run_sweep_at(approved_at + Duration::days(180)).await;
    assert_eq!(n_180, 3, "at 180d: 2 for distinct + 1 for same-person = 3");
    assert!(
        xid_180,
        "positive control: emitting 180d notices allocates a write XID"
    );
    let (n_180_repeat, xid_180_repeat) =
        run_sweep_at(approved_at + Duration::days(180) + Duration::minutes(5)).await;
    assert_eq!(n_180_repeat, 0);
    assert!(
        !xid_180_repeat,
        "repeat sweep after 180d must stay strictly read-only (no INSERT / no XID / no dead tuples)"
    );

    assert_eq!(list_reconfirm(&approver_admin.jwt).await.0.len(), 2);
    assert_eq!(list_reconfirm(&separate_owner.jwt).await.0.len(), 2);
    assert_eq!(
        list_reconfirm(&same_person_admin_owner.jwt).await.0.len(),
        2
    );
    assert_eq!(list_reconfirm(&bystander_member.jwt).await.0.len(), 0);
    assert_eq!(
        count_audit(&su, ws, AUDIT_CHANNEL_READ_GRANT_RECONFIRM_NOTIFIED).await,
        6
    );

    // 4. AC 4: Even with zero human response after 90d and 180d notices, both grants stay
    //    live (never expired), ②'s approved_at is unchanged, and read scope is identical.
    let snap_distinct = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(
            async move { load_channel_read_grant_state_in_tx(conn, ws, ch, ag_distinct).await },
        )
    })
    .await
    .expect("load distinct grant after 180d");
    let live_distinct = snap_distinct
        .live_grant
        .expect("unanswered grant must NOT expire");
    assert_eq!(live_distinct.id, g_distinct);
    assert_eq!(live_distinct.tier.as_str(), "since_approved");
    assert_eq!(live_distinct.revoked_at, None);
    assert_eq!(
        live_distinct.approved_at_ms,
        approved_at.timestamp_millis(),
        "②'s approved_at start timestamp must remain untouched after 90d and 180d notices"
    );

    let snap_same = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { load_channel_read_grant_state_in_tx(conn, ws, ch, ag_same).await })
    })
    .await
    .expect("load same grant after 180d");
    let live_same = snap_same
        .live_grant
        .expect("same-person grant must NOT expire");
    assert_eq!(live_same.id, g_same);
    assert_eq!(live_same.tier.as_str(), "history");
    assert_eq!(live_same.approved_at_ms, approved_at.timestamp_millis());

    let scope_after_180 = read_msgs().await.to_string();
    assert_eq!(
        scope_after_180, scope_before_all,
        "reconfirmation notifications alone must cause 0 changes to effective read scope"
    );
}
