//! #7377 / ADR-0196 증보 2026-12-02 · ADR-0229 D2 · D3 — operator switches for memory read tools
//! (`MEMORY_READ_TOOLS_ENABLED`) and off-server delivery (`MEMORY_OFF_SERVER_DELIVERY_ENABLED`).
//!
//! Runs the real `momo-server` router over HTTP against an isolated PostgreSQL 18 DB as `momo_app`
//! (`NOBYPASSRLS`):
//!
//! 1. `GET /v1/workspaces/{ws}/memory/settings` exposes `operatorSwitches` (with ONLY
//!    `readToolsEnabled` and `offServerDeliveryEnabled`) to active workspace `owner` and `admin`
//!    callers across all four `(bool, bool)` switch combinations, and defaults both to `false`.
//! 2. Ordinary workspace `member` callers (including channel-only admins!) and `guest` callers
//!    receive byte-for-byte identical responses with no `operatorSwitches` field across all four
//!    combinations.
//! 3. Suspended members, other-workspace admins, and agent bearers are refused with 403.
//! 4. `GET /v1/workspaces/{ws}/memory/notice` and Agent Port `POST /v1/mcp/agent-port`
//!    `tools/list` return byte-for-byte identical responses whether the two switches are off or on
//!    (no behavior changes in #7377).
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test memory_operator_switches_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use common::{login, serve_state_with_connect_info, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::MemoryOperatorSwitches;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::AgentPortConfig;
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max as momo_app_pool, superuser_pool_with_max,
    test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

const AGENT_PORT_PATH: &str = "/v1/mcp/agent-port";
const MODERN_VERSION: &str = "2026-07-28";

struct Human {
    id: Uuid,
    email: String,
}

struct World {
    ws: Uuid,
    ws_other: Uuid,
    owner: Human,
    ws_admin: Human,
    member: Human,
    channel_admin: Human,
    guest: Human,
    suspended: Human,
    other_ws_admin: Human,
    hosted_bearer: String,
}

async fn superuser_pool() -> PgPool {
    superuser_pool_with_max(4).await
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(id)
        .bind(format!("memsw-{}", id.simple()))
        .execute(su)
        .await
        .expect("workspace");
    id
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str) -> Human {
    let id = Uuid::new_v4();
    let handle = format!("h-{}", &id.simple().to_string()[..10]);
    let email = format!("{id}@memsw.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("member");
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
    .expect("workspace_membership");
    Human { id, email }
}

async fn seed_world(su: &PgPool) -> World {
    let ws = seed_workspace(su).await;
    let ws_other = seed_workspace(su).await;

    let owner = seed_human(su, ws, "owner").await;
    let ws_admin = seed_human(su, ws, "admin").await;
    let member = seed_human(su, ws, "member").await;
    let channel_admin = seed_human(su, ws, "member").await;
    let guest = seed_human(su, ws, "guest").await;
    let suspended = seed_human(su, ws, "admin").await;
    let other_ws_admin = seed_human(su, ws_other, "admin").await;

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', $3, '', $4)",
    )
    .bind(channel)
    .bind(ws)
    .bind(format!("c-{}", &channel.simple().to_string()[..10]))
    .bind(owner.id)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");

    for (human, ch_role) in [
        (&owner, "admin"),
        (&ws_admin, "member"),
        (&member, "member"),
        (&channel_admin, "admin"),
        (&guest, "member"),
    ] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, $4::membership_role)",
        )
        .bind(ws)
        .bind(channel)
        .bind(human.id)
        .bind(ch_role)
        .execute(su)
        .await
        .expect("membership");
    }

    // Seed an active hosted agent connection so `POST /v1/mcp/agent-port` `tools/list` can be
    // contrasted byte-for-byte across all switch states.
    let hosted_agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'hosted-7377', $3)",
    )
    .bind(hosted_agent)
    .bind(ws)
    .bind(format!(
        "hosted-{}",
        &hosted_agent.simple().to_string()[..8]
    ))
    .execute(su)
    .await
    .expect("hosted agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                            classification, classification_status, classification_source, \
                            co_managing_owner_id, classified_at) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                 '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, 'team', 'classified', \
                 'legacy_team_hosted', $3, now())",
    )
    .bind(hosted_agent)
    .bind(ws)
    .bind(owner.id)
    .execute(su)
    .await
    .expect("hosted agent row");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(hosted_agent)
    .execute(su)
    .await
    .expect("hosted agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(hosted_agent)
    .bind(ws)
    .bind(owner.id)
    .execute(su)
    .await
    .expect("hosted agent profile");
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(ws)
    .bind(channel)
    .bind(hosted_agent)
    .execute(su)
    .await
    .expect("hosted agent channel membership");

    let hosted_connection = Uuid::new_v4();
    let scopes: Vec<String> = [
        "agent:port:connect",
        "agent:inbox:read",
        "messages:read",
        "messages:write",
        "agent:jobs:read",
        "agent:runs:callback",
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect();
    sqlx::query(
        "INSERT INTO hosted_agent_connection ( \
           id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
           detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, \
           created_by) \
         VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, $6, $4)",
    )
    .bind(hosted_connection)
    .bind(ws)
    .bind(hosted_agent)
    .bind(owner.id)
    .bind(vec![channel])
    .bind(&scopes)
    .execute(su)
    .await
    .expect("hosted connection");

    let hosted_bearer = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                            credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'hosted 7377', \
                 'hosted_active', $5, $6, $7) RETURNING id",
    )
    .bind(ws)
    .bind(hosted_agent)
    .bind(&hosted_bearer)
    .bind(&scopes)
    .bind(hosted_connection)
    .bind(AGENT_PORT_PATH)
    .bind(owner.id)
    .fetch_one(su)
    .await
    .expect("hosted bearer token");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status = 'active', active_token_id = $3, \
            proved_at = now(), proved_by = $4 WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(hosted_connection)
    .bind(token_id)
    .bind(hosted_agent)
    .execute(su)
    .await
    .expect("activate hosted connection");

    World {
        ws,
        ws_other,
        owner,
        ws_admin,
        member,
        channel_admin,
        guest,
        suspended,
        other_ws_admin,
        hosted_bearer,
    }
}

async fn start_with_switches(pool: PgPool, switches: Option<MemoryOperatorSwitches>) -> String {
    let mut state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(AgentPortConfig {
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        ..AgentPortConfig::default()
    });
    if let Some(switches) = switches {
        state = state.with_memory_operator_switches(switches);
    }
    serve_state_with_connect_info(state).await
}

async fn get_bytes(http: &reqwest::Client, url: &str, token: &str) -> (u16, Vec<u8>) {
    let res = http
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .expect("GET request");
    let status = res.status().as_u16();
    let bytes = res.bytes().await.expect("GET body bytes").to_vec();
    (status, bytes)
}

async fn agent_port_tools_list_bytes(
    http: &reqwest::Client,
    base: &str,
    bearer: &str,
) -> (u16, Vec<u8>) {
    let res = http
        .post(format!("{base}{AGENT_PORT_PATH}"))
        .bearer_auth(bearer)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "tools/list")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {}
                }
            }
        }))
        .send()
        .await
        .expect("POST agent-port tools/list");
    let status = res.status().as_u16();
    let bytes = res.bytes().await.expect("tools/list bytes").to_vec();
    (status, bytes)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn admin_memory_settings_exposes_only_two_switch_booleans_while_member_notice_and_tools_stay_byte_identical(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let w = seed_world(&su).await;
    let app = momo_app_pool(8).await;
    let http = reqwest::Client::new();

    // Boot once with default AppState (no explicit switch setter) to log in and verify default off.
    let default_base = start_with_switches(app.clone(), None).await;
    let owner_tok = login(&http, &default_base, w.ws, &w.owner.email).await;
    let ws_admin_tok = login(&http, &default_base, w.ws, &w.ws_admin.email).await;
    let member_tok = login(&http, &default_base, w.ws, &w.member.email).await;
    let ch_admin_tok = login(&http, &default_base, w.ws, &w.channel_admin.email).await;
    let guest_tok = login(&http, &default_base, w.ws, &w.guest.email).await;
    let suspended_tok = login(&http, &default_base, w.ws, &w.suspended.email).await;
    let other_admin_tok = login(&http, &default_base, w.ws_other, &w.other_ws_admin.email).await;

    // Suspend the previously-logged-in admin so we verify live status refusal even with a valid JWT.
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(w.suspended.id)
        .execute(&su)
        .await
        .expect("suspend member");

    // Default AppState must report both switches off to workspace admins, and omit them for members.
    let (status, bytes) = get_bytes(
        &http,
        &format!("{default_base}/v1/workspaces/{}/memory/settings", w.ws),
        &ws_admin_tok,
    )
    .await;
    assert_eq!(status, 200);
    let default_admin: Value = serde_json::from_slice(&bytes).expect("parse default admin json");
    assert_eq!(
        default_admin["operatorSwitches"],
        json!({
            "readToolsEnabled": false,
            "offServerDeliveryEnabled": false,
        })
    );

    let mut member_baseline: Option<Vec<u8>> = None;
    let mut ch_admin_baseline: Option<Vec<u8>> = None;
    let mut guest_baseline: Option<Vec<u8>> = None;
    let mut notice_admin_baseline: Option<Vec<u8>> = None;
    let mut notice_member_baseline: Option<Vec<u8>> = None;
    let mut tools_list_baseline: Option<Vec<u8>> = None;

    for read_tools_enabled in [false, true] {
        for off_server_delivery_enabled in [false, true] {
            let switches = MemoryOperatorSwitches {
                read_tools_enabled,
                off_server_delivery_enabled,
                agent_default_enabled: true,
            };
            let base = start_with_switches(app.clone(), Some(switches)).await;
            let settings_url = format!("{base}/v1/workspaces/{}/memory/settings", w.ws);
            let notice_url = format!("{base}/v1/workspaces/{}/memory/notice", w.ws);

            // Positive controls: workspace owner and workspace admin see ONLY the two switch booleans.
            for (label, tok) in [("owner", &owner_tok), ("ws_admin", &ws_admin_tok)] {
                let (st, raw) = get_bytes(&http, &settings_url, tok).await;
                assert_eq!(st, 200, "{label} {switches:?}");
                let body: Value = serde_json::from_slice(&raw).expect("parse admin settings");
                let op = body["operatorSwitches"]
                    .as_object()
                    .expect("workspace admin must see operatorSwitches");
                assert_eq!(
                    op.len(),
                    2,
                    "{label} must see only the two boolean fields, got {op:?}"
                );
                assert_eq!(op.get("readToolsEnabled"), Some(&json!(read_tools_enabled)));
                assert_eq!(
                    op.get("offServerDeliveryEnabled"),
                    Some(&json!(off_server_delivery_enabled))
                );
            }

            // Negative controls: ordinary member, channel-only admin, and guest see NO operatorSwitches
            // and receive byte-identical responses across all four switch combinations.
            for (label, tok, baseline) in [
                ("member", &member_tok, &mut member_baseline),
                ("channel_admin", &ch_admin_tok, &mut ch_admin_baseline),
                ("guest", &guest_tok, &mut guest_baseline),
            ] {
                let (st, raw) = get_bytes(&http, &settings_url, tok).await;
                assert_eq!(st, 200, "{label} {switches:?}");
                let body: Value = serde_json::from_slice(&raw).expect("parse non-admin settings");
                assert!(
                    body.get("operatorSwitches").is_none(),
                    "{label} must never receive operatorSwitches"
                );
                match baseline {
                    Some(expected) => assert_eq!(
                        &raw, expected,
                        "{label} settings response bytes drifted under {switches:?}"
                    ),
                    None => *baseline = Some(raw),
                }
            }

            // Auth boundaries: suspended admin, another workspace's admin, and agent bearer are 403.
            for (label, tok) in [
                ("suspended_admin", &suspended_tok),
                ("other_ws_admin", &other_admin_tok),
                ("hosted_agent_bearer", &w.hosted_bearer),
            ] {
                let (st, _) = get_bytes(&http, &settings_url, tok).await;
                assert_eq!(
                    st, 403,
                    "{label} must be refused with 403 under {switches:?}"
                );
            }

            // Contrast: GET /memory/notice is byte-identical across all four switch combinations.
            for (label, tok, baseline) in [
                ("notice_admin", &ws_admin_tok, &mut notice_admin_baseline),
                ("notice_member", &member_tok, &mut notice_member_baseline),
            ] {
                let (st, raw) = get_bytes(&http, &notice_url, tok).await;
                assert_eq!(st, 200, "{label} {switches:?}");
                match baseline {
                    Some(expected) => assert_eq!(
                        &raw, expected,
                        "{label} response bytes drifted under {switches:?}"
                    ),
                    None => *baseline = Some(raw),
                }
            }

            // Contrast: Agent Port `tools/list` is byte-identical across all four switch combinations.
            let (st, raw) = agent_port_tools_list_bytes(&http, &base, &w.hosted_bearer).await;
            assert_eq!(st, 200, "agent port tools/list {switches:?}");
            let parsed: Value = serde_json::from_slice(&raw).expect("parse tools/list");
            let tools = parsed["result"]["tools"]
                .as_array()
                .expect("tools array present");
            assert!(
                !tools.is_empty(),
                "active hosted connection must list tools"
            );
            match &tools_list_baseline {
                Some(expected) => assert_eq!(
                    &raw, expected,
                    "Agent Port tools/list bytes drifted under {switches:?}"
                ),
                None => tools_list_baseline = Some(raw),
            }
        }
    }
}
