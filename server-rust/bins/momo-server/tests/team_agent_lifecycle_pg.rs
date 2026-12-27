//! Conformance suite for #7658 (보1 · 팀 에이전트 쉬게 하기 · 보관 · 되살리기).
//!
//! Covers ADR-0229 D1-8 · R17 · R18 · D3 (「처음 값은 꺼짐」) · 위협 표
//! 「회수 · 보관 뒤에도 읽기 · 전달 · 게시가 이어짐」 · 수용 기준 「팀 에이전트 보관」
//! and ADR-0228 D1.
//!
//! Run against an isolated migrated PostgreSQL 18 + pgvector instance:
//! ```text
//! DATABASE_URL=postgres://momo:<pw>@127.0.0.1:<port>/momo_7658 \
//!   cargo test -p momo-server --test team_agent_lifecycle_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `ac1_authorized_vs_five_refused_roles_with_zero_writes` | AC #1 | allow member, channel admin, guest, agent self, or transferred former owner in `decide_team_agent_lifecycle` |
//! | `ac2_four_states_roster_mentions_and_call_results` | AC #2 | drop archived filter in `list_workspace_roster_with_status` or `load_mention_candidates_in_tx` |
//! | `ac3_archived_doors_closed_with_positive_and_negative_controls` | AC #3 | drop archived guard in gateway claim, Agent Port (`tool_view_for`/`authorize_in_tx`/`hosted_inbox`), agent bearer/message read, app tool grants, run create, thread wake, or legacy pause |
//! | `ac4_and_ac5_archive_preserves_seats_messages_bindings_and_restore_keeps_revoked_connection_dead` | AC #4 · #5 | delete seats/messages/subscriptions/keys/apps on archive, or reactivate a revoked connection on restore |
//! | `ac6_higher_stop_blocks_co_owner_wake_until_lifted` | AC #6 | drop `paused_by_admin` or `member_suspended` check in `decide_team_agent_lifecycle` |
//! | `ac7_admin_notifications_self_zero_and_idempotency` | AC #7 | emit self-notification for co-owner, drop admin notification, or write duplicate audit/notification on repeat |
//! | `ac8_personal_and_pending_agents_refused_with_zero_writes` | AC #8 | allow personal or pending agent on team lifecycle routes |
//! | `ac9_archive_switch_off_blocks_new_archive_and_preserves_existing_archived_agent` | AC #9 | ignore `team_agent_archive_enabled` or re-open already-archived agent when switch is off |
//! | `ac10_team_agent_lifecycle_rls_force_and_cross_workspace_isolation` | AC #10 | drop FORCE RLS or `ws_isolation` policy on `team_agent_lifecycle` |

mod common;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use common::{login, TEST_PASSWORD};
use momo_agent::{
    create_agent_run_in_tx, load_app_tool_grants_for_agent_in_tx, load_mention_candidates_in_tx,
    load_thread_wake_target_in_tx, NewAgentRun, RunTrigger, CODE_CLASSIFICATION_PENDING,
    CODE_TEAM_AGENT_ARCHIVED, CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE, CODE_TEAM_AGENT_REQUIRED,
};
use momo_auth::{
    consume_hosted_oauth_code_in_tx, lock_hosted_oauth_code_in_tx,
    rotate_hosted_oauth_refresh_in_tx, HostedOauthRefresh, Principal, PrincipalKind,
    HOSTED_AGENT_PORT_AUDIENCE,
};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_mcp::ToolFailure;
use momo_messaging::{
    append_job_reference_in_tx, append_message_reference_in_tx, hosted_inbox_recipients_in_tx,
    list_hosted_inbox_within_floors_in_tx,
};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, RateLimitConfig,
};
use momo_server::dto::{HistoryQuery, RepliesQuery, SendMessageRequest};
use momo_server::routes;
use momo_server::routes::agent_port_tools::{authorize_in_tx, tool_view_for, HostedCaller};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_password, momo_relay_password, role_pool, superuser_pool,
};
use momo_webhook::agent_events::{claim_event_batch, door_open_in_tx, subscription_still_live};
use momo_webhook::{claim_doorbell_batch, request_manual_ring_in_tx, RingOutcome};
use serde_json::{json, Value};
use std::collections::HashMap;
use uuid::Uuid;

const DEFAULT_AGENT_BASE_URL: &str = "https://provider.example/v1";
const HOSTED_SENTINEL_MODEL: &str = "hosted-agent";
const HOSTED_SENTINEL_BASE_URL: &str = "https://hosted-agent.invalid/disabled";
const MCP_MODERN_VERSION: &str = "2026-07-28";

fn build_app_state(app_pool: PgPool, archive_enabled: bool) -> AppState {
    let port_config = AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        ..AgentPortConfig::default()
    };
    AppState::new(
        app_pool,
        common::TEST_JWT_SECRET.to_string(),
        common::DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(RateLimitConfig {
        per_ip_limit: 0,
        claim_per_ip_limit: 0,
        ..RateLimitConfig::default()
    })
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: String::new(),
        allow_legacy_secret: false,
    })
    .with_agent_port(port_config)
    .with_team_agent_archive_enabled(archive_enabled)
}

async fn start_server_with_archive_switch(app_pool: PgPool, archive_enabled: bool) -> String {
    common::serve_state_with_connect_info(build_app_state(app_pool, archive_enabled)).await
}

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    let slug = format!("p7658-{tag}-{}", &ws.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(&slug)
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_human(
    su: &PgPool,
    ws: Uuid,
    role: &str,
    display_name: &str,
    handle_prefix: &str,
) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("{handle_prefix}-{}", &id.simple().to_string()[..8]);
    let email = format!("{handle}@p7658.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, password_hash, email_verified) \
         VALUES ($1, $2, $3, momo_password_hash($4), true)",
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
    .expect("seed workspace membership");
    (id, email)
}

async fn seed_channel(su: &PgPool, ws: Uuid, name: &str, created_by: Uuid) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public'::channel_kind, $3, $4)",
    )
    .bind(ch)
    .bind(ws)
    .bind(name)
    .bind(created_by)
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

async fn join_channel(su: &PgPool, ws: Uuid, ch: Uuid, member: Uuid, role: &str) {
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
    .expect("join channel");
}

#[allow(clippy::too_many_arguments)]
async fn seed_agent_with_profile(
    su: &PgPool,
    ws: Uuid,
    display_name: &str,
    handle_prefix: &str,
    classification: Option<&str>,
    classification_status: &str,
    classification_source: Option<&str>,
    owner_human_id: Option<Uuid>,
    co_managing_owner_id: Option<Uuid>,
    hosted_sentinel: bool,
) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("{handle_prefix}-{}", &id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    let classified_at = if classification_status == "classified" {
        "now()"
    } else {
        "NULL"
    };
    let pending_reason: Option<&str> = if classification_status == "pending" {
        Some("missing_evidence")
    } else {
        None
    };
    let invocation_scope = if classification == Some("personal") {
        "owner_only"
    } else {
        "workspace"
    };
    let (model, base_url, config) = if hosted_sentinel {
        (
            HOSTED_SENTINEL_MODEL,
            HOSTED_SENTINEL_BASE_URL,
            json!({ "execution_mode": "hosted_dial_in" }),
        )
    } else {
        ("gpt-4o-mini", DEFAULT_AGENT_BASE_URL, json!({}))
    };
    let sql = format!(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, owner_human_id, config, \
            invocation_scope, uses_owner_key, \
            classification, classification_status, classification_source, \
            classification_pending_reason, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, \
                 $9, $10, $11, $12, $13, {classified_at})"
    );
    sqlx::query(&sql)
        .bind(id)
        .bind(ws)
        .bind(model)
        .bind(base_url)
        .bind(owner_human_id)
        .bind(&config)
        .bind(invocation_scope)
        .bind(classification == Some("personal"))
        .bind(classification)
        .bind(classification_status)
        .bind(classification_source)
        .bind(pending_reason)
        .bind(co_managing_owner_id)
        .execute(su)
        .await
        .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent_profile (workspace_id, agent_member_id, instructions, paused, updated_by) \
         VALUES ($1, $2, 'team helper', false, $3)",
    )
    .bind(ws)
    .bind(id)
    .bind(owner_human_id.or(co_managing_owner_id))
    .execute(su)
    .await
    .expect("seed agent_profile");
    (id, handle)
}

#[allow(clippy::too_many_arguments)]
async fn seed_agent(
    su: &PgPool,
    ws: Uuid,
    display_name: &str,
    handle_prefix: &str,
    classification: Option<&str>,
    classification_status: &str,
    classification_source: Option<&str>,
    owner_human_id: Option<Uuid>,
    co_managing_owner_id: Option<Uuid>,
) -> (Uuid, String) {
    seed_agent_with_profile(
        su,
        ws,
        display_name,
        handle_prefix,
        classification,
        classification_status,
        classification_source,
        owner_human_id,
        co_managing_owner_id,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn seed_hosted_team_agent(
    su: &PgPool,
    ws: Uuid,
    display_name: &str,
    handle_prefix: &str,
    owner_human_id: Option<Uuid>,
    co_managing_owner_id: Option<Uuid>,
) -> (Uuid, String) {
    seed_agent_with_profile(
        su,
        ws,
        display_name,
        handle_prefix,
        Some("team"),
        "classified",
        Some("team_registration"),
        owner_human_id,
        co_managing_owner_id,
        true,
    )
    .await
}

async fn seed_generic_agent_bearer(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    created_by: Uuid,
    scopes: &[&str],
) -> (Uuid, String) {
    let raw = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let scopes_vec: Vec<String> = scopes.iter().map(|s| (*s).to_string()).collect();
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
            credential_class, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'generic-test', \
                 'generic', $5) \
         RETURNING id",
    )
    .bind(ws)
    .bind(agent)
    .bind(&raw)
    .bind(&scopes_vec)
    .bind(created_by)
    .fetch_one(su)
    .await
    .expect("seed generic agent bearer");
    (token_id, raw)
}

async fn seed_active_hosted_connection(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    owner: Uuid,
    channel: Uuid,
) -> (Uuid, Uuid, String) {
    let conn_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, auth_mode, \
            pairing_consumed_at, detected_at, detected_by, \
            confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by) \
         VALUES ($1, $2, $3, 'detected', 'static_bearer', \
                 now(), now(), $4, \
                 $4, now(), $5, \
                 ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write', \
                       'agent:jobs:read','agent:runs:callback']::text[], $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .bind(vec![channel])
    .execute(su)
    .await
    .expect("seed hosted_agent_connection");
    let raw = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
            credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                 ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write', \
                       'agent:jobs:read','agent:runs:callback']::text[], 'hosted', \
                 'hosted_active', $4, '/v1/mcp/agent-port', $5) \
         RETURNING id",
    )
    .bind(ws)
    .bind(agent)
    .bind(&raw)
    .bind(conn_id)
    .bind(owner)
    .fetch_one(su)
    .await
    .expect("seed hosted bearer");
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
    .expect("activate hosted_agent_connection");
    (conn_id, token_id, raw)
}

async fn post_lifecycle(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    agent: Uuid,
    action: &str,
    token: &str,
) -> (reqwest::StatusCode, Value) {
    let resp = http
        .post(format!("{base}/v1/workspaces/{ws}/agents/{agent}/{action}"))
        .bearer_auth(token)
        .send()
        .await
        .expect("lifecycle request");
    let status = resp.status();
    let body = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, body)
}

async fn mcp_tool_call(
    http: &reqwest::Client,
    base: &str,
    bearer: &str,
    id: u64,
    tool: &str,
    arguments: Value,
) -> (reqwest::StatusCode, Value) {
    let resp = http
        .post(format!("{base}/v1/mcp/agent-port"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MCP_MODERN_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", tool)
        .bearer_auth(bearer)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": MCP_MODERN_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {}
                },
                "name": tool,
                "arguments": arguments
            }
        }))
        .send()
        .await
        .expect("mcp tools/call");
    let status = resp.status();
    let body = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, body)
}

// ---------------------------------------------------------------------------
// AC-1: Authorized (workspace admin & active co-managing owner) vs 5 refused roles
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac1_authorized_vs_five_refused_roles_with_zero_writes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let base = start_server_with_archive_switch(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac1").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "Admin", "admin").await;
    let (co_owner, co_owner_email) = seed_human(&su, ws, "member", "CoOwner", "coowner").await;
    let (member, member_email) = seed_human(&su, ws, "member", "Member", "member").await;
    let (ch_admin, ch_admin_email) = seed_human(&su, ws, "member", "ChanAdmin", "chadmin").await;
    let (guest, guest_email) = seed_human(&su, ws, "guest", "Guest", "guest").await;
    let (former_owner, former_email) = seed_human(&su, ws, "member", "Former", "former").await;

    let ch = seed_channel(&su, ws, "general", admin).await;
    join_channel(&su, ws, ch, admin, "owner").await;
    join_channel(&su, ws, ch, co_owner, "member").await;
    join_channel(&su, ws, ch, member, "member").await;
    join_channel(&su, ws, ch, ch_admin, "admin").await;
    join_channel(&su, ws, ch, guest, "guest").await;
    join_channel(&su, ws, ch, former_owner, "member").await;

    let (team_agent, _) = seed_agent(
        &su,
        ws,
        "TeamBot",
        "teambot",
        Some("team"),
        "classified",
        Some("team_registration"),
        Some(admin),
        Some(co_owner),
    )
    .await;
    join_channel(&su, ws, ch, team_agent, "member").await;

    // Transferred team agent: former_owner still in owner_human_id, co_managing_owner_id = NULL.
    let (transferred_agent, _) = seed_agent(
        &su,
        ws,
        "TransferredBot",
        "xferbot",
        Some("team"),
        "classified",
        Some("team_registration"),
        Some(former_owner),
        None,
    )
    .await;
    join_channel(&su, ws, ch, transferred_agent, "member").await;

    let (_, agent_bearer) =
        seed_generic_agent_bearer(&su, ws, team_agent, admin, &["messages:read"]).await;

    let admin_tok = login(&http, &base, ws, &admin_email).await;
    let co_owner_tok = login(&http, &base, ws, &co_owner_email).await;
    let member_tok = login(&http, &base, ws, &member_email).await;
    let ch_admin_tok = login(&http, &base, ws, &ch_admin_email).await;
    let guest_tok = login(&http, &base, ws, &guest_email).await;
    let former_tok = login(&http, &base, ws, &former_email).await;

    let count_all_writes = || {
        let su = su.clone();
        async move {
            let lc: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM team_agent_lifecycle WHERE workspace_id = $1",
            )
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
            let audits: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action LIKE 'team_agent.%'",
            )
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
            let notifs: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM agent_owner_notification WHERE workspace_id = $1",
            )
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
            (lc, audits, notifs)
        }
    };

    let before = count_all_writes().await;

    // Five refused roles: member, channel admin, guest, agent self, transferred former owner.
    for (label, target, tok) in [
        ("member", team_agent, member_tok.as_str()),
        ("channel_admin", team_agent, ch_admin_tok.as_str()),
        ("guest", team_agent, guest_tok.as_str()),
        ("agent_self", team_agent, agent_bearer.as_str()),
        (
            "transferred_former_owner",
            transferred_agent,
            former_tok.as_str(),
        ),
    ] {
        for action in ["rest", "wake", "archive", "restore"] {
            let (status, _) = post_lifecycle(&http, &base, ws, target, action, tok).await;
            assert_eq!(status, 403, "{label} must be refused with 403 on {action}");
        }
    }
    // High-2: guest must get 403 even on a random unknown agent UUID (no 404 vs 403 oracle).
    let unknown_agent = Uuid::new_v4();
    for action in ["rest", "wake", "archive", "restore"] {
        let (status, _) = post_lifecycle(&http, &base, ws, unknown_agent, action, &guest_tok).await;
        assert_eq!(
            status, 403,
            "guest must get 403 (not 404) on unknown agent id for {action}"
        );
    }

    // High-1: legacy PUT .../pause must refuse transferred former owner with 403.
    let legacy_former_resp = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{transferred_agent}/pause"
        ))
        .bearer_auth(&former_tok)
        .json(&json!({ "paused": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        legacy_former_resp.status(),
        403,
        "transferred former owner must be refused on legacy PUT .../pause"
    );

    assert_eq!(
        count_all_writes().await,
        before,
        "all 5 refused roles must leave 0 DB writes"
    );

    // Authorized #1: active co-managing owner succeeds on all 4 routes.
    let (s, b) = post_lifecycle(&http, &base, ws, team_agent, "rest", &co_owner_tok).await;
    assert_eq!(s, 200, "co-owner rest: {b}");
    assert_eq!(b["lifecycleStatus"], json!("resting"));

    let (s, b) = post_lifecycle(&http, &base, ws, team_agent, "wake", &co_owner_tok).await;
    assert_eq!(s, 200, "co-owner wake: {b}");
    assert_eq!(b["lifecycleStatus"], json!("active"));

    let (s, b) = post_lifecycle(&http, &base, ws, team_agent, "archive", &co_owner_tok).await;
    assert_eq!(s, 200, "co-owner archive: {b}");
    assert_eq!(b["lifecycleStatus"], json!("archived"));

    // High-1: unauthorized member and guest calling legacy PUT .../pause on an archived
    // team agent must get 403 (NOT 409 team_agent_archived).
    for (label, tok) in [
        ("member", member_tok.as_str()),
        ("guest", guest_tok.as_str()),
    ] {
        let r = http
            .put(format!(
                "{base}/v1/workspaces/{ws}/agents/{team_agent}/pause"
            ))
            .bearer_auth(tok)
            .json(&json!({ "paused": false }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status(),
            403,
            "{label} must get 403 (not 409 archived) on legacy PUT .../pause"
        );
    }

    let (s, b) = post_lifecycle(&http, &base, ws, team_agent, "restore", &co_owner_tok).await;
    assert_eq!(s, 200, "co-owner restore: {b}");
    assert_eq!(b["lifecycleStatus"], json!("active"));

    // High-1: legacy PUT .../pause by admin sets paused_by_admin, syncs team_agent_lifecycle,
    // notifies co-owner, and blocks co-owner resume via legacy PUT .../pause.
    let notifs_before_legacy: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_owner_notification WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(team_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    let r_admin_pause = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{team_agent}/pause"
        ))
        .bearer_auth(&admin_tok)
        .json(&json!({ "paused": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_admin_pause.status(), 200);
    let r_admin_pause_body: Value = r_admin_pause.json().await.unwrap();
    assert_eq!(r_admin_pause_body["profile"]["paused"], json!(true));
    assert_eq!(r_admin_pause_body["profile"]["pausedByAdmin"], json!(true));
    let lc_state_after_pause: String = sqlx::query_scalar(
        "SELECT state FROM team_agent_lifecycle WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(team_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(lc_state_after_pause, "resting");
    let notifs_after_pause: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_owner_notification WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(team_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(notifs_after_pause, notifs_before_legacy + 1);

    // Co-owner cannot bypass admin stop via legacy PUT .../pause { paused: false }.
    let r_co_bypass = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{team_agent}/pause"
        ))
        .bearer_auth(&co_owner_tok)
        .json(&json!({ "paused": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_co_bypass.status(), 409);
    let r_co_bypass_body: Value = r_co_bypass.json().await.unwrap();
    assert_eq!(
        r_co_bypass_body["error"]["code"],
        json!(CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE)
    );

    // Admin resumes via legacy PUT .../pause -> clears paused_by_admin, syncs state='active', notifies co-owner.
    let r_admin_resume = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{team_agent}/pause"
        ))
        .bearer_auth(&admin_tok)
        .json(&json!({ "paused": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_admin_resume.status(), 200);
    let r_admin_resume_body: Value = r_admin_resume.json().await.unwrap();
    assert_eq!(r_admin_resume_body["profile"]["paused"], json!(false));
    assert_eq!(
        r_admin_resume_body["profile"]["pausedByAdmin"],
        json!(false)
    );
    let lc_state_after_resume: String = sqlx::query_scalar(
        "SELECT state FROM team_agent_lifecycle WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(team_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(lc_state_after_resume, "active");
    let notifs_after_resume: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_owner_notification WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(team_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(notifs_after_resume, notifs_before_legacy + 2);

    // Authorized #2: workspace admin succeeds on all 4 routes.
    for (action, expected_status) in [
        ("rest", "resting"),
        ("wake", "active"),
        ("archive", "archived"),
        ("restore", "active"),
    ] {
        let (s, b) = post_lifecycle(&http, &base, ws, team_agent, action, &admin_tok).await;
        assert_eq!(s, 200, "admin {action}: {b}");
        assert_eq!(b["lifecycleStatus"], json!(expected_status));
    }
}

// ---------------------------------------------------------------------------
// AC-2: 4-state matrix (working / resting / archived / restored)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac2_four_states_roster_mentions_and_call_results() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let base = start_server_with_archive_switch(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac2").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "Admin", "admin").await;
    let ch = seed_channel(&su, ws, "general", admin).await;
    join_channel(&su, ws, ch, admin, "owner").await;

    let (agent, handle) = seed_agent(
        &su,
        ws,
        "MatrixBot",
        "matrixbot",
        Some("team"),
        "classified",
        Some("team_registration"),
        Some(admin),
        None,
    )
    .await;
    join_channel(&su, ws, ch, agent, "member").await;
    let tok = login(&http, &base, ws, &admin_email).await;

    let roster_count = |tok: String| {
        let http = http.clone();
        let base = base.clone();
        async move {
            let resp: Value = http
                .get(format!("{base}/v1/workspaces/{ws}/roster"))
                .bearer_auth(tok)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            resp["members"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|m| m["id"].as_str() == Some(agent.to_string().as_str()))
                .count()
        }
    };

    let mention_candidate_count = || {
        let su = su.clone();
        async move {
            with_tenant_tx(&su, ws, move |conn| {
                Box::pin(async move {
                    let list = load_mention_candidates_in_tx(conn, ws, ch).await?;
                    Ok(list.iter().filter(|c| c.member_id == agent).count())
                })
            })
            .await
            .unwrap()
        }
    };

    let call_agent_and_measure_delta = |tag: &str| {
        let http = http.clone();
        let base = base.clone();
        let tok = tok.clone();
        let su = su.clone();
        let handle = handle.clone();
        let tag = tag.to_string();
        async move {
            let runs_before: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
            )
            .bind(ws)
            .bind(agent)
            .fetch_one(&su)
            .await
            .unwrap();
            let notices_before: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2 \
                  AND props->>'kind' = 'agent_paused' AND props->>'agent_member_id' = $3",
            )
            .bind(ws)
            .bind(ch)
            .bind(agent.to_string())
            .fetch_one(&su)
            .await
            .unwrap();

            let resp = http
                .post(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
                .bearer_auth(&tok)
                .json(&json!({
                    "body": format!("@{handle} hello {tag}"),
                    "clientMsgId": Uuid::new_v4().to_string(),
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), 201, "send mention {tag}");

            let runs_after: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
            )
            .bind(ws)
            .bind(agent)
            .fetch_one(&su)
            .await
            .unwrap();
            let notices_after: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2 \
                  AND props->>'kind' = 'agent_paused' AND props->>'agent_member_id' = $3",
            )
            .bind(ws)
            .bind(ch)
            .bind(agent.to_string())
            .fetch_one(&su)
            .await
            .unwrap();
            (runs_after - runs_before, notices_after - notices_before)
        }
    };

    // 1. Working (일하는 중)
    assert_eq!(roster_count(tok.clone()).await, 1);
    assert_eq!(mention_candidate_count().await, 1);
    assert_eq!(call_agent_and_measure_delta("working").await, (1, 0));

    // 2. Resting (쉬는 중): roster 1, notice 1, started runs 0
    let (s, _) = post_lifecycle(&http, &base, ws, agent, "rest", &tok).await;
    assert_eq!(s, 200);
    assert_eq!(roster_count(tok.clone()).await, 1);
    assert_eq!(mention_candidate_count().await, 1);
    assert_eq!(call_agent_and_measure_delta("resting").await, (0, 1));

    // 3. Archived (보관): roster 0, mention candidates 0, started runs 0, resting notices 0
    let (s, _) = post_lifecycle(&http, &base, ws, agent, "archive", &tok).await;
    assert_eq!(s, 200);
    assert_eq!(roster_count(tok.clone()).await, 0);
    assert_eq!(mention_candidate_count().await, 0);
    assert_eq!(call_agent_and_measure_delta("archived").await, (0, 0));

    // 4. Restored (되살린 뒤): identical to working (roster 1, mention candidates 1, started runs 1)
    let (s, _) = post_lifecycle(&http, &base, ws, agent, "restore", &tok).await;
    assert_eq!(s, 200);
    assert_eq!(roster_count(tok.clone()).await, 1);
    assert_eq!(mention_candidate_count().await, 1);
    assert_eq!(call_agent_and_measure_delta("restored").await, (1, 0));
}

// ---------------------------------------------------------------------------
// AC-3: Every door closed while archived (positive active control + negative archived control)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac3_archived_doors_closed_with_positive_and_negative_controls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let relay_pool = role_pool("momo_relay", &momo_relay_password()).await;
    let app_state = build_app_state(app_pool.clone(), true);
    let base = common::serve_state_with_connect_info(app_state.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac3").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "Admin", "admin").await;
    let ch = seed_channel(&su, ws, "general", admin).await;
    join_channel(&su, ws, ch, admin, "owner").await;

    let (agent, _) = seed_hosted_team_agent(&su, ws, "DoorBot", "doorbot", Some(admin), None).await;
    join_channel(&su, ws, ch, agent, "member").await;

    let (generic_tok_id, generic_bearer) = seed_generic_agent_bearer(
        &su,
        ws,
        agent,
        admin,
        &[
            "messages:read",
            "messages:write",
            "agent:jobs:read",
            "agent:runs:callback",
        ],
    )
    .await;
    let (conn_id, hosted_tok_id, hosted_bearer) =
        seed_active_hosted_connection(&su, ws, agent, admin, ch).await;

    // Seed an active plugin_grant for app-usage door test.
    let audit_id: Uuid = sqlx::query_scalar(
        "INSERT INTO audit_log (workspace_id, action, actor_member_id, detail) \
         VALUES ($1, 'plugin.grant.test', $2, '{}'::jsonb) RETURNING id",
    )
    .bind(ws)
    .bind(admin)
    .fetch_one(&su)
    .await
    .unwrap();
    let digest = format!("sha256:{}", "a".repeat(64));
    sqlx::query(
        "INSERT INTO plugin_registry (plugin_id, version, manifest, manifest_digest, official) \
         VALUES ('github-ac3', '1.0.0', '{}'::jsonb, $1, true) ON CONFLICT DO NOTHING",
    )
    .bind(&digest)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_plugin_install \
           (workspace_id, plugin_id, enabled, installed_by, installed_audit_id) \
         VALUES ($1, 'github-ac3', true, $2, $3)",
    )
    .bind(ws)
    .bind(admin)
    .bind(audit_id)
    .execute(&su)
    .await
    .unwrap();
    let grant_id: Uuid = sqlx::query_scalar(
        "INSERT INTO plugin_grant (workspace_id, member_id, plugin_id, scope, granted_by, granted_audit_id) \
         VALUES ($1, $2, 'github-ac3', 'github:read', $2, $3) RETURNING id",
    )
    .bind(ws)
    .bind(admin)
    .bind(audit_id)
    .fetch_one(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO plugin_capability_projection \
           (grant_id, workspace_id, member_id, plugin_id, scope, tool_name, \
            capability_version, schema_digest, risk, approval_tier) \
         VALUES ($1, $2, $3, 'github-ac3', 'github:read', 'list_issues', \
                 '1.0.0', $4, 'read', 'read_only')",
    )
    .bind(grant_id)
    .bind(ws)
    .bind(admin)
    .bind(&digest)
    .execute(&su)
    .await
    .unwrap();

    // Seed a root message authored by the agent for direct read + thread-wake controls.
    let root_msg_id = Uuid::new_v4();
    sqlx::query("UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1")
        .bind(ch)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, 1, 1700000000000, 0, $4, 'text', 'root by agent', '{}'::jsonb)",
    )
    .bind(root_msg_id)
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .execute(&su)
    .await
    .unwrap();

    // --- POSITIVE CONTROLS while active ---
    // Door 1: Direct REST message read succeeds
    let resp = http
        .get(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(&generic_bearer)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "active agent reads channel messages");

    // Door 2: Agent Port inbox read succeeds
    let (mcp_inbox_status, mcp_inbox_body) = mcp_tool_call(
        &http,
        &base,
        &hosted_bearer,
        1,
        "oort_inbox_read",
        json!({}),
    )
    .await;
    assert_eq!(
        mcp_inbox_status, 200,
        "active hosted agent reads inbox: {mcp_inbox_body}"
    );
    assert!(
        mcp_inbox_body.get("result").is_some()
            && mcp_inbox_body["result"]["isError"] != json!(true),
        "active hosted agent reads inbox: {mcp_inbox_body}"
    );

    // Door 3: App tool grants return 1 grant while active
    let active_grants = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move { load_app_tool_grants_for_agent_in_tx(conn, ws, agent, admin).await })
    })
    .await
    .unwrap();
    assert_eq!(active_grants.len(), 1, "active agent gets 1 app tool grant");

    // Door 4: Thread wake resolves the agent while active
    let active_wake = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move {
            load_thread_wake_target_in_tx(conn, ws, ch, root_msg_id, Uuid::new_v4(), 2, admin).await
        })
    })
    .await
    .unwrap();
    assert_eq!(
        active_wake,
        Some(agent),
        "active agent wakes on thread reply"
    );

    // Direct positive controls BEFORE archive (bypassing agent_bearer auth layer, Medium-1):
    let direct_agent_principal = Principal {
        kind: PrincipalKind::Agent,
        member_id: agent,
        workspace_id: ws,
        token_id: Some(generic_tok_id),
        scopes: vec!["messages:read".to_string(), "messages:write".to_string()],
    };
    let direct_hosted_caller = HostedCaller {
        workspace_id: ws,
        agent_member_id: agent,
        token_id: hosted_tok_id,
    };
    assert!(
        routes::messages::history(
            State(app_state.clone()),
            Extension(direct_agent_principal.clone()),
            Path((ws.to_string(), ch.to_string())),
            Query(HistoryQuery::default()),
            None,
            None,
        )
        .await
        .is_ok(),
        "direct messages::history positive control while active"
    );
    assert!(
        routes::messages::replies(
            State(app_state.clone()),
            Extension(direct_agent_principal.clone()),
            Path((ws.to_string(), ch.to_string(), root_msg_id.to_string())),
            Query(RepliesQuery {
                limit: None,
                cursor: None,
            }),
            None,
            None,
        )
        .await
        .is_ok(),
        "direct messages::replies positive control while active"
    );
    let direct_send_req: SendMessageRequest = serde_json::from_value(json!({
        "body": "active direct send",
        "clientMsgId": Uuid::new_v4().to_string(),
    }))
    .unwrap();
    assert!(
        routes::messages::send(
            State(app_state.clone()),
            Extension(direct_agent_principal.clone()),
            Path((ws.to_string(), ch.to_string())),
            None,
            None,
            Json(direct_send_req),
        )
        .await
        .is_ok(),
        "direct messages::send positive control while active"
    );
    assert!(
        !tool_view_for(&app_state, direct_hosted_caller)
            .await
            .is_empty(),
        "direct agent_port_tools::tool_view_for positive control while active"
    );
    let active_auth = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(
            async move { authorize_in_tx(conn, direct_hosted_caller, "agent:inbox:read").await },
        )
    })
    .await
    .unwrap();
    assert!(
        active_auth.is_ok(),
        "direct agent_port_tools::authorize_in_tx positive control while active"
    );
    // Hosted inbox 4 functions positive control while active:
    let human_msg_id = Uuid::new_v4();
    sqlx::query("UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1")
        .bind(ch)
        .execute(&su)
        .await
        .unwrap();
    let human_msg_seq: i64 =
        sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
            .bind(ch)
            .fetch_one(&su)
            .await
            .unwrap();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, $4, 1700000000001, 0, $5, 'text', 'human hello', '{}'::jsonb)",
    )
    .bind(human_msg_id)
    .bind(ws)
    .bind(ch)
    .bind(human_msg_seq)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();
    let active_recipients = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(
            async move { hosted_inbox_recipients_in_tx(conn, ws, ch, admin, true, true).await },
        )
    })
    .await
    .unwrap();
    assert!(
        active_recipients.contains(&(agent, conn_id)),
        "hosted_inbox_recipients_in_tx positive control while active"
    );
    let active_appended = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            append_message_reference_in_tx(conn, ws, agent, conn_id, ch, human_msg_id).await
        })
    })
    .await
    .unwrap();
    assert!(
        !active_appended.is_empty(),
        "append_message_reference_in_tx positive control while active"
    );
    let active_inbox_page = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            list_hosted_inbox_within_floors_in_tx(
                conn,
                ws,
                agent,
                conn_id,
                None,
                10,
                "ac3-inbox-secret",
                &HashMap::new(),
            )
            .await
        })
    })
    .await
    .unwrap();
    assert!(
        active_inbox_page.is_ok(),
        "list_hosted_inbox_within_floors_in_tx positive control while active"
    );

    // --- ARCHIVE the team agent ---
    let admin_tok = login(&http, &base, ws, &admin_email).await;
    let (s, _) = post_lifecycle(&http, &base, ws, agent, "archive", &admin_tok).await;
    assert_eq!(s, 200);

    // Insert a queued gateway job directly after archive to prove delivery-gate closure
    // even if a job raced into outbox!
    with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move {
            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Work {
                        channel_id: ch,
                        actor_member_id: admin,
                        agent_member_id: agent,
                        client_run_id: Uuid::new_v4(),
                    },
                    parent_run_id: None,
                    max_steps: 4,
                    depth: 0,
                    input: json!({ "prompt": "queued before archive" }),
                },
            )
            .await?;
            emit_outbox(
                conn,
                ws,
                OutboxKind::AgentJob,
                "gateway",
                &json!({
                    "run_id": run.id.to_string(),
                    "agent_member_id": agent.to_string(),
                    "channel_id": ch.to_string(),
                }),
                Some(agent),
            )
            .await?;
            Ok(())
        })
    })
    .await
    .unwrap();

    // --- NEGATIVE CONTROLS while archived (each door independently closed) ---

    // Door A: Queued gateway delivery = 0 claimed
    let claimed = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move {
            momo_outbox::claim_gateway_jobs_in_tx(conn, ws, agent, 10)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .unwrap();
    assert_eq!(
        claimed.len(),
        0,
        "archived agent must claim 0 queued gateway jobs"
    );

    // Door B: Direct REST message read with agent bearer = refused (401/403)
    let resp = http
        .get(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(&generic_bearer)
        .send()
        .await
        .unwrap();
    assert!(
        resp.status() == 401 || resp.status() == 403,
        "archived agent message read must be refused, got {}",
        resp.status()
    );

    // Door C: Direct REST thread reply read with agent bearer = refused
    let resp = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/messages/{root_msg_id}/replies"
        ))
        .bearer_auth(&generic_bearer)
        .send()
        .await
        .unwrap();
    assert!(
        resp.status() == 401 || resp.status() == 403,
        "archived agent thread read must be refused, got {}",
        resp.status()
    );

    // Door D: Direct REST message send with agent bearer = refused
    let resp = http
        .post(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(&generic_bearer)
        .json(&json!({
            "body": "should not post",
            "clientMsgId": Uuid::new_v4().to_string(),
        }))
        .send()
        .await
        .unwrap();
    assert!(
        resp.status() == 401 || resp.status() == 403,
        "archived agent message send must be refused, got {}",
        resp.status()
    );

    // Door E: Agent Port MCP inbox read = refused / error (0 inbox items)
    let (mcp_inbox_arch_status, mcp_inbox_arch_body) = mcp_tool_call(
        &http,
        &base,
        &hosted_bearer,
        2,
        "oort_inbox_read",
        json!({}),
    )
    .await;
    assert!(
        mcp_inbox_arch_status == 401
            || mcp_inbox_arch_status == 403
            || mcp_inbox_arch_body.get("error").is_some()
            || mcp_inbox_arch_body["result"]["isError"] == json!(true),
        "archived hosted agent inbox read must be refused (status={mcp_inbox_arch_status}): {mcp_inbox_arch_body}"
    );

    // Door F: Agent Port MCP conversation read = refused / error
    let (mcp_conv_arch_status, mcp_conv_arch_body) = mcp_tool_call(
        &http,
        &base,
        &hosted_bearer,
        3,
        "oort_conversation_read",
        json!({ "channelId": ch.to_string() }),
    )
    .await;
    assert!(
        mcp_conv_arch_status == 401
            || mcp_conv_arch_status == 403
            || mcp_conv_arch_body.get("error").is_some()
            || mcp_conv_arch_body["result"]["isError"] == json!(true),
        "archived hosted agent conversation read must be refused (status={mcp_conv_arch_status}): {mcp_conv_arch_body}"
    );

    // Door G: App tool grants = 0 while archived
    let archived_grants = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move { load_app_tool_grants_for_agent_in_tx(conn, ws, agent, admin).await })
    })
    .await
    .unwrap();
    assert_eq!(
        archived_grants.len(),
        0,
        "archived agent must get 0 app tool grants"
    );

    // Door H: Direct run creation = 409 team_agent_archived
    let run_resp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/agent-runs"
        ))
        .bearer_auth(&admin_tok)
        .json(&json!({
            "agent_member_id": agent.to_string(),
            "client_run_id": Uuid::new_v4().to_string(),
            "input": {
                "type": "work",
                "title": "do work",
                "brief": "archived guard test",
            },
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(run_resp.status(), 409);
    let run_body: Value = run_resp.json().await.unwrap();
    assert_eq!(run_body["error"]["code"], json!(CODE_TEAM_AGENT_ARCHIVED));

    // Door I: Thread reply wake = None while archived
    let archived_wake = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move {
            load_thread_wake_target_in_tx(conn, ws, ch, root_msg_id, Uuid::new_v4(), 2, admin).await
        })
    })
    .await
    .unwrap();
    assert_eq!(
        archived_wake, None,
        "archived agent must not wake on thread reply"
    );

    // Door J: Legacy PUT /pause = 409 team_agent_archived
    let pause_resp = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent}/pause"))
        .bearer_auth(&admin_tok)
        .json(&json!({ "paused": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(pause_resp.status(), 409);
    let pause_body: Value = pause_resp.json().await.unwrap();
    assert_eq!(pause_body["error"]["code"], json!(CODE_TEAM_AGENT_ARCHIVED));

    // --- Medium-1: Direct inner-door negative controls (not masked by agent_bearer 401) ---
    let hist_err = routes::messages::history(
        State(app_state.clone()),
        Extension(direct_agent_principal.clone()),
        Path((ws.to_string(), ch.to_string())),
        Query(HistoryQuery::default()),
        None,
        None,
    )
    .await
    .expect_err("direct messages::history must refuse archived agent");
    assert_eq!(hist_err.status, StatusCode::FORBIDDEN);

    let replies_err = routes::messages::replies(
        State(app_state.clone()),
        Extension(direct_agent_principal.clone()),
        Path((ws.to_string(), ch.to_string(), root_msg_id.to_string())),
        Query(RepliesQuery {
            limit: None,
            cursor: None,
        }),
        None,
        None,
    )
    .await
    .expect_err("direct messages::replies must refuse archived agent");
    assert_eq!(replies_err.status, StatusCode::FORBIDDEN);

    let archived_send_req: SendMessageRequest = serde_json::from_value(json!({
        "body": "archived direct send",
        "clientMsgId": Uuid::new_v4().to_string(),
    }))
    .unwrap();
    let send_err = routes::messages::send(
        State(app_state.clone()),
        Extension(direct_agent_principal),
        Path((ws.to_string(), ch.to_string())),
        None,
        None,
        Json(archived_send_req),
    )
    .await
    .expect_err("direct messages::send must refuse archived agent");
    assert_eq!(send_err.status, StatusCode::FORBIDDEN);

    assert!(
        tool_view_for(&app_state, direct_hosted_caller)
            .await
            .is_empty(),
        "direct agent_port_tools::tool_view_for must return empty for archived agent"
    );
    let archived_auth = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(
            async move { authorize_in_tx(conn, direct_hosted_caller, "agent:inbox:read").await },
        )
    })
    .await
    .unwrap();
    assert!(
        matches!(archived_auth, Err(ToolFailure::NotAuthorized)),
        "direct agent_port_tools::authorize_in_tx must refuse archived agent"
    );

    // Hosted inbox 4 functions negative controls while archived:
    let archived_recipients = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(
            async move { hosted_inbox_recipients_in_tx(conn, ws, ch, admin, true, true).await },
        )
    })
    .await
    .unwrap();
    assert!(
        archived_recipients.is_empty(),
        "hosted_inbox_recipients_in_tx must return 0 for archived agent"
    );
    let archived_msg_ref = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            append_message_reference_in_tx(conn, ws, agent, conn_id, ch, human_msg_id).await
        })
    })
    .await
    .unwrap();
    assert!(
        archived_msg_ref.is_empty(),
        "append_message_reference_in_tx must append 0 for archived agent"
    );
    let archived_job_ref = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            append_job_reference_in_tx(conn, ws, agent, conn_id, ch, 999_999, Uuid::new_v4()).await
        })
    })
    .await
    .unwrap();
    assert_eq!(
        archived_job_ref, None,
        "append_job_reference_in_tx (append_reference_in_tx) must append None for archived agent"
    );
    let archived_inbox_page = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            list_hosted_inbox_within_floors_in_tx(
                conn,
                ws,
                agent,
                conn_id,
                None,
                10,
                "ac3-inbox-secret",
                &HashMap::new(),
            )
            .await
        })
    })
    .await
    .unwrap();
    assert!(
        archived_inbox_page.is_err(),
        "list_hosted_inbox_within_floors_in_tx must refuse archived agent"
    );

    // --- High-3: Archived hosted OAuth refresh/code exchange + outbound events + doorbell ---
    // Seed a doorbell with pending_trailing=true on the archived agent's active hosted connection.
    sqlx::query(
        "INSERT INTO hosted_agent_doorbell \
           (workspace_id, connection_id, url, secret_sealed, secret_masked, registered_by, \
            last_seen_inbox_seq, pending_trailing) \
         VALUES ($1, $2, 'https://hook.example/doorbell', $3, '****1234', $4, 0, true)",
    )
    .bind(ws)
    .bind(conn_id)
    .bind(vec![0u8; 32])
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();
    // Doorbell claim as production momo_relay must return 0 for archived agent.
    let mut relay_conn = relay_pool.acquire().await.unwrap();
    let doorbell_claims = claim_doorbell_batch(&mut relay_conn, 50, 0, 0, 100)
        .await
        .expect("momo_relay claim_doorbell_batch must succeed with SELECT on team_agent_lifecycle");
    assert!(
        !doorbell_claims.iter().any(|c| c.connection_id == conn_id),
        "archived agent doorbell must not be claimed by momo_relay"
    );
    // Manual ring must be refused with RingOutcome::NotActive for archived agent.
    let manual_ring = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move { request_manual_ring_in_tx(conn, ws, conn_id, admin, true).await })
    })
    .await
    .unwrap();
    assert_eq!(
        manual_ring,
        RingOutcome::NotActive,
        "manual doorbell ring must be refused for archived team agent"
    );

    // Remove doorbell and attach an OAuth connection + event subscription + refresh/code to test
    // OAuth refresh/code exchange and outbound event delivery closure while archived.
    sqlx::query("DELETE FROM hosted_agent_doorbell WHERE workspace_id = $1 AND connection_id = $2")
        .bind(ws)
        .bind(conn_id)
        .execute(&su)
        .await
        .unwrap();
    let (oauth_agent, _) =
        seed_hosted_team_agent(&su, ws, "OauthDoorBot", "oauthdoorbot", Some(admin), None).await;
    join_channel(&su, ws, ch, oauth_agent, "member").await;
    let oauth_conn_id = Uuid::new_v4();
    let oauth_req_id = Uuid::new_v4();
    let oauth_client_id = "hosted-client-ac3";
    let raw_refresh = format!(
        "momo_agent_oauth_refresh_v1.{ws}.{}",
        Uuid::new_v4().simple()
    );
    let raw_access = format!(
        "momo_agent_oauth_access_v1.{ws}.{}",
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, auth_mode, \
            pairing_consumed_at, detected_at, detected_by, confirmed_by, confirmed_at, \
            approved_channel_ids, approved_scopes, created_by) \
         VALUES ($1, $2, $3, 'detected', 'oauth', now(), now(), $4, $4, now(), $5, \
                 ARRAY['agent:port:connect','agent:inbox:read','messages:read'], $4)",
    )
    .bind(oauth_conn_id)
    .bind(ws)
    .bind(oauth_agent)
    .bind(admin)
    .bind(vec![ch])
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO hosted_oauth_authorization_request \
           (id, workspace_id, hosted_connection_id, agent_member_id, request_nonce, client_id, \
            redirect_uri, resource, requested_scopes, approved_scopes, code_challenge, \
            code_challenge_method, status, decided_by, code_hash, code_expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6, 'https://client.example/cb', \
                 'https://api.example/v1/mcp/agent-port', \
                 ARRAY['agent:port:connect','agent:inbox:read'], \
                 ARRAY['agent:port:connect','agent:inbox:read'], $7, 'S256', 'approved', $8, \
                 digest($9::text, 'sha256'), now() + interval '5 minutes')",
    )
    .bind(oauth_req_id)
    .bind(ws)
    .bind(oauth_conn_id)
    .bind(oauth_agent)
    .bind(Uuid::new_v4())
    .bind(oauth_client_id)
    .bind("a".repeat(43))
    .bind(admin)
    .bind(Uuid::new_v4().to_string())
    .execute(&su)
    .await
    .unwrap();
    let oauth_access_tok_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
            credential_class, hosted_connection_id, audience, expires_at, \
            oauth_client_id, oauth_request_id, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                 ARRAY['agent:port:connect','agent:inbox:read'], 'oauth-access-ac3', \
                 'hosted_oauth_access', $4, $5, now() + interval '1 hour', \
                 $6, $7, $8) \
         RETURNING id",
    )
    .bind(ws)
    .bind(oauth_agent)
    .bind(&raw_access)
    .bind(oauth_conn_id)
    .bind(HOSTED_AGENT_PORT_AUDIENCE)
    .bind(oauth_client_id)
    .bind(oauth_req_id)
    .bind(admin)
    .fetch_one(&su)
    .await
    .unwrap();
    let oauth_refresh_tok_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
            credential_class, hosted_connection_id, audience, expires_at, \
            oauth_client_id, oauth_request_id, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                 ARRAY['agent:port:connect','agent:inbox:read'], 'oauth-refresh-ac3', \
                 'hosted_oauth_refresh', $4, $5, now() + interval '30 days', \
                 $6, $7, $8) \
         RETURNING id",
    )
    .bind(ws)
    .bind(oauth_agent)
    .bind(&raw_refresh)
    .bind(oauth_conn_id)
    .bind(HOSTED_AGENT_PORT_AUDIENCE)
    .bind(oauth_client_id)
    .bind(oauth_req_id)
    .bind(admin)
    .fetch_one(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE hosted_oauth_authorization_request \
            SET status = 'consumed', code_consumed_at = now(), \
                access_token_id = $3, refresh_token_id = $4 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(oauth_req_id)
    .bind(oauth_access_tok_id)
    .bind(oauth_refresh_tok_id)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', active_token_id = $3, proved_at = now(), proved_by = $4 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(oauth_conn_id)
    .bind(oauth_access_tok_id)
    .bind(oauth_agent)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent_port_event_switch (workspace_id, enabled, updated_by) \
         VALUES ($1, true, $2) ON CONFLICT (workspace_id) DO UPDATE SET enabled = true",
    )
    .bind(ws)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();
    let sub_id = format!("sub_{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO agent_port_event_subscription \
           (workspace_id, connection_id, subscription_id, callback_url, callback_host, \
            secret_sealed, expires_at, last_seen_inbox_seq, pending_trailing) \
         VALUES ($1, $2, $3, 'https://hook.example/events', 'hook.example', \
                 $4, now() + interval '1 day', 0, true)",
    )
    .bind(ws)
    .bind(oauth_conn_id)
    .bind(&sub_id)
    .bind(vec![0u8; 32])
    .execute(&su)
    .await
    .unwrap();

    // Archive oauth_agent, then verify OAuth refresh + event door + momo_relay event claims are closed.
    let (s, _) = post_lifecycle(&http, &base, ws, oauth_agent, "archive", &admin_tok).await;
    assert_eq!(s, 200);

    let refresh_res = with_tenant_tx(&app_pool, ws, {
        let raw_refresh = raw_refresh.clone();
        move |conn| {
            Box::pin(async move {
                rotate_hosted_oauth_refresh_in_tx(conn, ws, &raw_refresh, oauth_client_id)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        }
    })
    .await
    .unwrap();
    assert_eq!(
        refresh_res,
        HostedOauthRefresh::Invalid,
        "archived team agent must not rotate OAuth refresh token"
    );

    let event_door = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move { door_open_in_tx(conn, ws, oauth_agent, oauth_access_tok_id).await })
    })
    .await
    .unwrap();
    assert_eq!(
        event_door, None,
        "agent_events::door_open_in_tx must close for archived team agent"
    );

    let event_claims = claim_event_batch(&mut relay_conn, 50, 0)
        .await
        .expect("momo_relay claim_event_batch must succeed with SELECT on team_agent_lifecycle");
    assert!(
        !event_claims
            .iter()
            .any(|c| c.connection_id == oauth_conn_id),
        "archived team agent event subscription must not be claimed by momo_relay"
    );
    // The sealed value the row was seeded with: a different one would answer false by itself.
    let still_live =
        subscription_still_live(&mut relay_conn, ws, oauth_conn_id, &sub_id, &[0u8; 32])
            .await
            .expect("subscription_still_live");
    assert!(
        !still_live,
        "subscription_still_live must return false for archived team agent"
    );

    // OAuth code exchange while archived must return Ok(None) (no tokens issued, no unpause).
    let (code_agent, _) =
        seed_hosted_team_agent(&su, ws, "OauthCodeBot", "oauthcodebot", Some(admin), None).await;
    let code_conn_id = Uuid::new_v4();
    let raw_code = format!("momo_agent_oauth_code_v1.{ws}.{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, auth_mode, \
            pairing_consumed_at, detected_at, detected_by, confirmed_by, confirmed_at, \
            approved_channel_ids, approved_scopes, created_by) \
         VALUES ($1, $2, $3, 'detected', 'oauth', now(), now(), $4, $4, now(), $5, \
                 ARRAY['agent:port:connect'], $4)",
    )
    .bind(code_conn_id)
    .bind(ws)
    .bind(code_agent)
    .bind(admin)
    .bind(vec![ch])
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO hosted_oauth_authorization_request \
           (workspace_id, hosted_connection_id, agent_member_id, request_nonce, client_id, \
            redirect_uri, resource, requested_scopes, approved_scopes, code_challenge, \
            code_challenge_method, status, decided_by, code_hash, code_expires_at) \
         VALUES ($1, $2, $3, $4, 'hosted-client-code', 'https://client.example/cb', \
                 'https://api.example/v1/mcp/agent-port', ARRAY['agent:port:connect'], \
                 ARRAY['agent:port:connect'], $5, 'S256', 'approved', $6, \
                 digest($7::text, 'sha256'), now() + interval '5 minutes')",
    )
    .bind(ws)
    .bind(code_conn_id)
    .bind(code_agent)
    .bind(Uuid::new_v4())
    .bind("b".repeat(43))
    .bind(admin)
    .bind(&raw_code)
    .execute(&su)
    .await
    .unwrap();
    let (s, _) = post_lifecycle(&http, &base, ws, code_agent, "archive", &admin_tok).await;
    assert_eq!(s, 200);
    let code_exchange = with_tenant_tx(&app_pool, ws, {
        let raw_code = raw_code.clone();
        move |conn| {
            Box::pin(async move {
                let locked = lock_hosted_oauth_code_in_tx(conn, ws, &raw_code)
                    .await
                    .map_err(momo_db::DbError::from)?
                    .expect("code row must exist");
                consume_hosted_oauth_code_in_tx(conn, ws, &locked)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        }
    })
    .await
    .unwrap();
    assert!(
        code_exchange.is_none(),
        "archived team agent must not exchange an OAuth code for tokens"
    );
}

// ---------------------------------------------------------------------------
// AC-4 & AC-5: Preservation of seats/messages/subscriptions/keys/apps + revoked sample stays dead
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac4_and_ac5_archive_preserves_seats_messages_bindings_and_restore_keeps_revoked_connection_dead(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let base = start_server_with_archive_switch(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac45").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "Admin", "admin").await;
    let ch1 = seed_channel(&su, ws, "general", admin).await;
    let ch2 = seed_channel(&su, ws, "ops", admin).await;
    join_channel(&su, ws, ch1, admin, "owner").await;
    join_channel(&su, ws, ch2, admin, "owner").await;

    let (agent, _) =
        seed_hosted_team_agent(&su, ws, "PreserveBot", "preservebot", Some(admin), None).await;
    join_channel(&su, ws, ch1, agent, "member").await;
    join_channel(&su, ws, ch2, agent, "member").await;

    // Seed 1 past message authored by the agent.
    let past_msg_id = Uuid::new_v4();
    sqlx::query("UPDATE channel_seq SET last_seq = 1 WHERE channel_id = $1")
        .bind(ch1)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, 1, 1700000000000, 0, $4, 'text', 'past team answer', '{}'::jsonb)",
    )
    .bind(past_msg_id)
    .bind(ws)
    .bind(ch1)
    .bind(agent)
    .execute(&su)
    .await
    .unwrap();

    // Seed 1 hosted connection, 1 key (agent_bearer token), 1 event subscription, 1 plugin_grant.
    let (conn_id, hosted_tok_id, hosted_bearer) =
        seed_active_hosted_connection(&su, ws, agent, admin, ch1).await;

    let sub_id = Uuid::new_v4();
    let secret_ref = "A".repeat(43);
    sqlx::query(
        "INSERT INTO event_subscription \
           (id, workspace_id, url, secret_ref, event_kinds, created_by, updated_by) \
         VALUES ($1, $2, 'https://hook.p7658.example/events', $3, ARRAY['mention']::text[], $4, $4)",
    )
    .bind(sub_id)
    .bind(ws)
    .bind(&secret_ref)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();

    let audit_id: Uuid = sqlx::query_scalar(
        "INSERT INTO audit_log (workspace_id, action, actor_member_id, detail) \
         VALUES ($1, 'plugin.grant.ac45', $2, '{}'::jsonb) RETURNING id",
    )
    .bind(ws)
    .bind(admin)
    .fetch_one(&su)
    .await
    .unwrap();
    let digest = format!("sha256:{}", "b".repeat(64));
    sqlx::query(
        "INSERT INTO plugin_registry (plugin_id, version, manifest, manifest_digest, official) \
         VALUES ('github-ac45', '1.0.0', '{}'::jsonb, $1, true) ON CONFLICT DO NOTHING",
    )
    .bind(&digest)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_plugin_install \
           (workspace_id, plugin_id, enabled, installed_by, installed_audit_id) \
         VALUES ($1, 'github-ac45', true, $2, $3)",
    )
    .bind(ws)
    .bind(admin)
    .bind(audit_id)
    .execute(&su)
    .await
    .unwrap();
    let grant_id: Uuid = sqlx::query_scalar(
        "INSERT INTO plugin_grant (workspace_id, member_id, plugin_id, scope, granted_by, granted_audit_id) \
         VALUES ($1, $2, 'github-ac45', 'github:read', $2, $3) RETURNING id",
    )
    .bind(ws)
    .bind(admin)
    .bind(audit_id)
    .fetch_one(&su)
    .await
    .unwrap();

    let snapshot_counts = || {
        let su = su.clone();
        async move {
            let seats: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM membership WHERE workspace_id = $1 AND member_id = $2 AND left_at IS NULL",
            )
            .bind(ws)
            .bind(agent)
            .fetch_one(&su)
            .await
            .unwrap();
            let msg_author: Uuid = sqlx::query_scalar(
                "SELECT author_member_id FROM message WHERE workspace_id = $1 AND id = $2",
            )
            .bind(ws)
            .bind(past_msg_id)
            .fetch_one(&su)
            .await
            .unwrap();
            let subs: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM event_subscription WHERE workspace_id = $1",
            )
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
            let keys: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM token WHERE workspace_id = $1 AND actor_member_id = $2",
            )
            .bind(ws)
            .bind(agent)
            .fetch_one(&su)
            .await
            .unwrap();
            let conns: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM hosted_agent_connection WHERE workspace_id = $1 AND agent_member_id = $2",
            )
            .bind(ws)
            .bind(agent)
            .fetch_one(&su)
            .await
            .unwrap();
            let apps: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM plugin_grant WHERE workspace_id = $1 AND id = $2",
            )
            .bind(ws)
            .bind(grant_id)
            .fetch_one(&su)
            .await
            .unwrap();
            (seats, msg_author, subs, keys, conns, apps)
        }
    };

    let before = snapshot_counts().await;
    assert_eq!(before.0, 2);
    assert_eq!(before.1, agent);

    // Archive: every count and past message author must be preserved.
    let admin_tok = login(&http, &base, ws, &admin_email).await;
    let (s, _) = post_lifecycle(&http, &base, ws, agent, "archive", &admin_tok).await;
    assert_eq!(s, 200);
    assert_eq!(
        snapshot_counts().await,
        before,
        "AC-4: seats, past message author, subscriptions, keys, and app connection counts must match before and after archive"
    );

    // AC-5: Revoke/disconnect 1 connection sample while archived following the real
    // hosted_agent_connection terminal state machine (active -> cleanup_pending -> disconnected,
    // plus token revocation).
    sqlx::query("UPDATE token SET revoked_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(hosted_tok_id)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'cleanup_pending', active_token_id = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(conn_id)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO hosted_agent_connection_artifact \
           (workspace_id, connection_id, agent_member_id, kind, expected_action, \
            current_status, disposition, required, source, acknowledged_by, acknowledged_at) \
         VALUES ($1, $2, $3, 'secret', 'revoke', 'absent', 'revoked', true, \
                 'server_verified', $4, now())",
    )
    .bind(ws)
    .bind(conn_id)
    .bind(agent)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE agent_profile SET paused = true \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'disconnected', updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(conn_id)
    .execute(&su)
    .await
    .unwrap();

    // Restore: same member_id and channel seats return, but revoked connection stays dead (0 uses).
    let (s, body) = post_lifecycle(&http, &base, ws, agent, "restore", &admin_tok).await;
    assert_eq!(s, 200);
    assert_eq!(body["agentMemberId"], json!(agent.to_string()));
    assert_eq!(body["lifecycleStatus"], json!("active"));

    let after_restore = snapshot_counts().await;
    assert_eq!(after_restore.0, 2, "same 2 channel seats returned");
    assert_eq!(after_restore.1, agent, "same past message author preserved");

    // Verify revoked connection sample cannot be used after restore (0 uses).
    let (revoked_status, _) = mcp_tool_call(
        &http,
        &base,
        &hosted_bearer,
        9,
        "oort_inbox_read",
        json!({}),
    )
    .await;
    assert_eq!(
        revoked_status, 401,
        "connection revoked during archive must stay dead after restore"
    );
    let last_used: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT last_used_at FROM token WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(hosted_tok_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(
        last_used.is_none(),
        "revoked connection token must have 0 recorded uses after restore"
    );
}

// ---------------------------------------------------------------------------
// AC-6: Higher-level stop blocks co-managing owner wake until lifted
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac6_higher_stop_blocks_co_owner_wake_until_lifted() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let base = start_server_with_archive_switch(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac6").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "Admin", "admin").await;
    let (co_owner, co_owner_email) = seed_human(&su, ws, "member", "CoOwner", "coowner").await;
    let (agent, _) = seed_agent(
        &su,
        ws,
        "StopBot",
        "stopbot",
        Some("team"),
        "classified",
        Some("team_registration"),
        Some(admin),
        Some(co_owner),
    )
    .await;

    let admin_tok = login(&http, &base, ws, &admin_email).await;
    let co_owner_tok = login(&http, &base, ws, &co_owner_email).await;

    // Part A: Admin-imposed pause (`paused_by_admin = true`) blocks co-owner wake.
    let (s, b) = post_lifecycle(&http, &base, ws, agent, "rest", &admin_tok).await;
    assert_eq!(s, 200);
    assert_eq!(b["pausedByAdmin"], json!(true));

    let (s, b) = post_lifecycle(&http, &base, ws, agent, "wake", &co_owner_tok).await;
    assert_eq!(
        s, 409,
        "co-owner wake must be refused while admin stop is active"
    );
    assert_eq!(
        b["error"]["code"],
        json!(CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE)
    );

    // Medium-2 (part 1): archive while paused_by_admin = true, then co-owner restores ->
    // BOTH response and DB team_agent_lifecycle.state must stay 'resting' with paused=true.
    let (s, _) = post_lifecycle(&http, &base, ws, agent, "archive", &co_owner_tok).await;
    assert_eq!(s, 200);
    let (s, b) = post_lifecycle(&http, &base, ws, agent, "restore", &co_owner_tok).await;
    assert_eq!(s, 200);
    assert_eq!(b["lifecycleStatus"], json!("resting"));
    assert_eq!(b["paused"], json!(true));
    assert_eq!(b["pausedByAdmin"], json!(true));
    let db_state: String = sqlx::query_scalar(
        "SELECT state FROM team_agent_lifecycle WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        db_state, "resting",
        "DB team_agent_lifecycle.state must match paused=true when co-owner restores under admin pause"
    );

    // Admin lifts the stop -> succeeds.
    let (s, b) = post_lifecycle(&http, &base, ws, agent, "wake", &admin_tok).await;
    assert_eq!(s, 200);
    assert_eq!(b["paused"], json!(false));
    assert_eq!(b["pausedByAdmin"], json!(false));

    // Part B: Member-level suspension (`member.status = 'suspended'`) blocks co-owner wake until reinstated.
    let (s, _) = post_lifecycle(&http, &base, ws, agent, "rest", &co_owner_tok).await;
    assert_eq!(s, 200);
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(agent)
        .execute(&su)
        .await
        .unwrap();

    let (s, b) = post_lifecycle(&http, &base, ws, agent, "wake", &co_owner_tok).await;
    assert_eq!(
        s, 409,
        "co-owner wake must be refused while member is suspended"
    );
    assert_eq!(
        b["error"]["code"],
        json!(CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE)
    );

    // Medium-2 (part 2): archive while suspended + paused, then admin restores ->
    // higher-level member suspension keeps paused=true and DB state='resting'.
    let (s, _) = post_lifecycle(&http, &base, ws, agent, "archive", &admin_tok).await;
    assert_eq!(s, 200);
    let (s, b) = post_lifecycle(&http, &base, ws, agent, "restore", &admin_tok).await;
    assert_eq!(s, 200);
    assert_eq!(b["lifecycleStatus"], json!("resting"));
    assert_eq!(b["paused"], json!(true));
    let db_state_susp: String = sqlx::query_scalar(
        "SELECT state FROM team_agent_lifecycle WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        db_state_susp, "resting",
        "DB team_agent_lifecycle.state must stay resting when restored while member is suspended"
    );

    // Lift suspension -> co-owner wake succeeds.
    sqlx::query("UPDATE member SET status = 'active' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(agent)
        .execute(&su)
        .await
        .unwrap();
    let (s, b) = post_lifecycle(&http, &base, ws, agent, "wake", &co_owner_tok).await;
    assert_eq!(
        s, 200,
        "co-owner wake must succeed once higher stop is lifted: {b}"
    );
    assert_eq!(b["lifecycleStatus"], json!("active"));
}

// ---------------------------------------------------------------------------
// AC-7: Admin changes -> 1 notice + 1 audit; owner self -> 0 notice; repeat -> 1/1/1
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac7_admin_notifications_self_zero_and_idempotency() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let base = start_server_with_archive_switch(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac7").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "Admin", "admin").await;
    let (co_owner, co_owner_email) = seed_human(&su, ws, "member", "CoOwner", "coowner").await;
    let (agent, _) = seed_agent(
        &su,
        ws,
        "NotifBot",
        "notifbot",
        Some("team"),
        "classified",
        Some("team_registration"),
        Some(admin),
        Some(co_owner),
    )
    .await;

    let admin_tok = login(&http, &base, ws, &admin_email).await;
    let co_owner_tok = login(&http, &base, ws, &co_owner_email).await;

    let counts = || {
        let su = su.clone();
        async move {
            let notifs: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM agent_owner_notification \
                  WHERE workspace_id = $1 AND agent_member_id = $2",
            )
            .bind(ws)
            .bind(agent)
            .fetch_one(&su)
            .await
            .unwrap();
            let audits: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM audit_log \
                  WHERE workspace_id = $1 AND subject_member_id = $2 AND action LIKE 'team_agent.%'",
            )
            .bind(ws)
            .bind(agent)
            .fetch_one(&su)
            .await
            .unwrap();
            (notifs, audits)
        }
    };

    // Admin calls /archive TWICE -> 1 change, 1 notification, 1 audit.
    let (s1, b1) = post_lifecycle(&http, &base, ws, agent, "archive", &admin_tok).await;
    let (s2, b2) = post_lifecycle(&http, &base, ws, agent, "archive", &admin_tok).await;
    assert_eq!(s1, 200);
    assert_eq!(s2, 200);
    assert_eq!(b1["changed"], json!(true));
    assert_eq!(b2["changed"], json!(false));
    assert_eq!(counts().await, (1, 1));

    // Admin calls /restore TWICE -> +1 change, +1 notification, +1 audit.
    let (s1, b1) = post_lifecycle(&http, &base, ws, agent, "restore", &admin_tok).await;
    let (s2, b2) = post_lifecycle(&http, &base, ws, agent, "restore", &admin_tok).await;
    assert_eq!(s1, 200);
    assert_eq!(s2, 200);
    assert_eq!(b1["changed"], json!(true));
    assert_eq!(b2["changed"], json!(false));
    assert_eq!(counts().await, (2, 2));

    // Co-owner calls /rest TWICE -> +1 change, +0 self-notifications, +1 audit.
    let (s1, b1) = post_lifecycle(&http, &base, ws, agent, "rest", &co_owner_tok).await;
    let (s2, b2) = post_lifecycle(&http, &base, ws, agent, "rest", &co_owner_tok).await;
    assert_eq!(s1, 200);
    assert_eq!(s2, 200);
    assert_eq!(b1["changed"], json!(true));
    assert_eq!(b2["changed"], json!(false));
    assert_eq!(
        counts().await,
        (2, 3),
        "co-owner self-action must produce 0 self-notifications"
    );

    // Verify co-owner can read the 2 admin notifications via GET /agent-owner-notifications.
    let notif_resp: Value = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agent-owner-notifications"
        ))
        .bearer_auth(&co_owner_tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(notif_resp["notifications"].as_array().unwrap().len(), 2);
}

// ---------------------------------------------------------------------------
// AC-8: Personal and Pending agents refused with 0 writes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac8_personal_and_pending_agents_refused_with_zero_writes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let base = start_server_with_archive_switch(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac8").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "Admin", "admin").await;
    let (_member, member_email) = seed_human(&su, ws, "member", "Member", "member").await;
    let (personal, _) = seed_agent(
        &su,
        ws,
        "PersonalBot",
        "personalbot",
        Some("personal"),
        "classified",
        Some("self_registration"),
        Some(admin),
        None,
    )
    .await;
    let (pending, _) = seed_agent(
        &su,
        ws,
        "PendingBot",
        "pendingbot",
        None,
        "pending",
        None,
        Some(admin),
        None,
    )
    .await;

    let admin_tok = login(&http, &base, ws, &admin_email).await;
    let member_tok = login(&http, &base, ws, &member_email).await;

    for action in ["archive", "restore", "rest", "wake"] {
        let (s, b) = post_lifecycle(&http, &base, ws, personal, action, &admin_tok).await;
        assert_eq!(s, 409, "personal agent must be refused on {action}");
        assert_eq!(b["error"]["code"], json!(CODE_TEAM_AGENT_REQUIRED));

        let (s, b) = post_lifecycle(&http, &base, ws, pending, action, &admin_tok).await;
        assert_eq!(s, 409, "pending agent must be refused on {action}");
        assert_eq!(b["error"]["code"], json!(CODE_CLASSIFICATION_PENDING));

        // High-2: unauthorized regular member must get uniform 403 (never 409 classification oracle).
        let (s, _) = post_lifecycle(&http, &base, ws, personal, action, &member_tok).await;
        assert_eq!(
            s, 403,
            "regular member must get 403 (not 409) on personal agent for {action}"
        );
        let (s, _) = post_lifecycle(&http, &base, ws, pending, action, &member_tok).await;
        assert_eq!(
            s, 403,
            "regular member must get 403 (not 409) on pending agent for {action}"
        );
    }

    let lc_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM team_agent_lifecycle WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        lc_rows, 0,
        "refused personal/pending requests must write 0 rows"
    );
}

// ---------------------------------------------------------------------------
// AC-9: Operational switch default off — 0 new archive transitions, existing archive preserved
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac9_archive_switch_off_blocks_new_archive_and_preserves_existing_archived_agent() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let base_on = start_server_with_archive_switch(app_pool.clone(), true).await;
    let base_off = start_server_with_archive_switch(app_pool, false).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac9").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "Admin", "admin").await;
    let ch = seed_channel(&su, ws, "general", admin).await;
    join_channel(&su, ws, ch, admin, "owner").await;

    let (agent_a, handle_a) = seed_agent(
        &su,
        ws,
        "BotA",
        "bota",
        Some("team"),
        "classified",
        Some("team_registration"),
        Some(admin),
        None,
    )
    .await;
    let (agent_b, _) = seed_agent(
        &su,
        ws,
        "BotB",
        "botb",
        Some("team"),
        "classified",
        Some("team_registration"),
        Some(admin),
        None,
    )
    .await;
    join_channel(&su, ws, ch, agent_a, "member").await;
    join_channel(&su, ws, ch, agent_b, "member").await;

    let tok_on = login(&http, &base_on, ws, &admin_email).await;
    // Archive BotA while switch is ON.
    let (s, _) = post_lifecycle(&http, &base_on, ws, agent_a, "archive", &tok_on).await;
    assert_eq!(s, 200);

    // Now operate against the server with the switch OFF.
    let tok_off = login(&http, &base_off, ws, &admin_email).await;
    // New archive transition on BotB -> 404, 0 writes.
    let (s, _) = post_lifecycle(&http, &base_off, ws, agent_b, "archive", &tok_off).await;
    assert_eq!(
        s, 404,
        "new archive transition must be blocked when switch is off"
    );

    let b_archived: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM team_agent_lifecycle \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND archived_at IS NOT NULL)",
    )
    .bind(ws)
    .bind(agent_b)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        !b_archived,
        "BotB must remain unarchived when switch is off"
    );

    // Pre-existing archived BotA remains archived: mention call starts 0 runs.
    let send_resp = http
        .post(format!(
            "{base_off}/v1/workspaces/{ws}/channels/{ch}/messages"
        ))
        .bearer_auth(&tok_off)
        .json(&json!({
            "body": format!("@{handle_a} ping while switch off"),
            "clientMsgId": Uuid::new_v4().to_string(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(send_resp.status(), 201);

    let a_runs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent_a)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        a_runs, 0,
        "already-archived agent must remain closed (0 calls) after switch is turned off"
    );
}

// ---------------------------------------------------------------------------
// AC-10: RLS FORCE & cross-workspace isolation on team_agent_lifecycle
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL DATABASE_URL"]
async fn ac10_team_agent_lifecycle_rls_force_and_cross_workspace_isolation() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;

    let ws_a = seed_workspace(&su, "rls-a").await;
    let ws_b = seed_workspace(&su, "rls-b").await;
    let (admin_a, _) = seed_human(&su, ws_a, "admin", "AdminA", "admina").await;
    let (agent_a, _) = seed_agent(
        &su,
        ws_a,
        "RlsBotA",
        "rlsbota",
        Some("team"),
        "classified",
        Some("team_registration"),
        Some(admin_a),
        None,
    )
    .await;

    // Write archived row in ws_a as momo_app under ws_a tenant tx.
    with_tenant_tx(&app_pool, ws_a, move |conn| {
        Box::pin(async move {
            momo_agent::apply_team_agent_archive_in_tx(conn, ws_a, agent_a, admin_a).await?;
            Ok(())
        })
    })
    .await
    .expect("archive in ws_a");

    // Cross-workspace read under ws_b session value -> 0 rows.
    let cross_read: i64 = with_tenant_tx(&app_pool, ws_b, move |conn| {
        Box::pin(async move {
            let cnt: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM team_agent_lifecycle WHERE agent_member_id = $1",
            )
            .bind(agent_a)
            .fetch_one(&mut *conn)
            .await?;
            Ok(cnt)
        })
    })
    .await
    .expect("cross-workspace select");
    assert_eq!(cross_read, 0, "other workspace session must read 0 rows");

    // Cross-workspace write under ws_b session value targeting ws_a -> RLS error.
    let cross_write = with_tenant_tx(&app_pool, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO team_agent_lifecycle \
                   (workspace_id, agent_member_id, state, archived_at, archived_by, updated_by) \
                 VALUES ($1, $2, 'archived', now(), $3, $3)",
            )
            .bind(ws_a)
            .bind(agent_a)
            .bind(admin_a)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        cross_write.is_err(),
        "other workspace session must be refused when writing ws_a lifecycle row"
    );

    // Positive control: ws_a reads its own archived row (1 row).
    let own_read: Vec<String> = with_tenant_tx(&app_pool, ws_a, move |conn| {
        Box::pin(async move {
            let rows =
                sqlx::query("SELECT state FROM team_agent_lifecycle WHERE agent_member_id = $1")
                    .bind(agent_a)
                    .fetch_all(&mut *conn)
                    .await?;
            Ok(rows
                .iter()
                .map(|r| r.try_get::<String, _>("state").unwrap())
                .collect())
        })
    })
    .await
    .expect("own workspace select");
    assert_eq!(own_read, vec!["archived".to_string()]);
}
