//! Conformance suite for #7787 (승3 — 함께 관리하는 주인이 팀에 넘기거나 개인으로 되돌리기).
//!
//! | test | acceptance | sabotage that turns it red |
//! |---|---|---|
//! | `bootstrap_lockdown_blocks_and_openapi_contract_stay_in_lockstep` | AC6 · AC7 (offline) | drift lockdown block or drop OpenAPI route/schema |
//! | `transfer_to_team_reselects_personal_connections_and_allows_former_owner_detach` | AC1 | allow former owner re-transfer/revert, skip `ownerPaysConfirmed`, leak personal key after detach, or delete `personal_provider_link`/`plugin_grant` |
//! | `co_management_detach_preserves_suspended_personal_app_for_revert_while_transfer_closes_it` | AC1 · AC2 | overwrite `retained_suspended` with `detached` on selective detach or no-op detach, or fail to restore personal app on revert / close it on transfer |
//! | `revert_to_personal_requires_promotion_history_detaches_team_links_and_blocks_teammate_calls` | AC2 | allow reverting team-created agent, leave team pin/profile/turns active, or allow teammate call before re-enable |
//! | `transitions_preserve_member_and_grants_mask_invisible_channels_and_rollback_on_record_failure` | AC3 · AC4 | alter `member.id` or `agent_channel_read_grant`, leak invisible private channel name/id, skip audit/notification, or commit transition when record fails |
//! | `sole_admin_and_dual_role_actor_receive_deduplicated_transition_notifications` | AC4 | exclude sole workspace admin actor from transition notifications or double-notify dual-role admin+approver |
//! | `concurrent_transitions_and_revocation_races_enforce_single_effect_and_zero_leakage` | AC3 · AC5 | drop `FOR UPDATE` or `FOR SHARE` member/role lock, allow both racing transitions, let overlapping suspend/guest-demotion commit after stale read, accept expired session token, or skip archived/private guards |
//! | `ownership_transition_tables_enforce_cross_workspace_rls_isolation` | AC5 · AC6 | drop FORCE RLS or `ws_isolation` policy |

mod common;

use chrono::{DateTime, Utc};
use common::{
    login, serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD,
};
use momo_agent::{
    load_app_tool_grants_for_agent_in_tx, revert_agent_to_personal_in_tx, teammate_call,
    AUDIT_ACTION_AGENT_REVERTED_TO_PERSONAL, AUDIT_ACTION_AGENT_TRANSFERRED_TO_TEAM,
    AUDIT_ACTION_PERSONAL_CONNECTION_DETACHED, CODE_OWNER_PAYS_CONFIRMATION_REQUIRED,
    CODE_PERSONAL_CONNECTION_OWNER_REQUIRED, CODE_PROMOTION_HISTORY_REQUIRED,
    OWNERSHIP_TRANSITION_NOTIFIED_EVENT,
};
use momo_auth::WorkspaceRole;
use momo_db::sqlx;
use momo_db::tenant::with_tenant_tx;
use momo_db::with_provider_link_admin_tx;
use momo_db::PgPool;
use momo_server::AppState;
use momo_settings::{change_workspace_role_in_tx, set_member_status_in_tx, StatusTransition};
use momo_test_support::{ensure_schema_and_roles, momo_app_password, role_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Offline static contract check (no PG required)
// ---------------------------------------------------------------------------

#[test]
fn bootstrap_lockdown_blocks_and_openapi_contract_stay_in_lockstep() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let extract = |relative: &str| {
        let text = std::fs::read_to_string(root.join(relative))
            .unwrap_or_else(|err| panic!("read {relative}: {err}"));
        let begin = "-- BEGIN agent-ownership-transition-lockdown";
        let end = "-- END agent-ownership-transition-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        text[text.find(begin).unwrap()..text.find(end).unwrap() + end.len()].to_string()
    };

    let mig = extract("server/Migrations/300_agent_ownership_transitions.sql");
    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        mig, dev,
        "migration and bootstrap_roles lockdown blocks must match"
    );
    assert_eq!(
        dev, prod,
        "bootstrap_roles and bootstrap_runtime_roles lockdown blocks must match"
    );

    let spec = std::fs::read_to_string(root.join(
        "server-rust/bins/momo-notifier/tests/lockdown_tables.d/agent-ownership-transition-lockdown.txt",
    ))
    .expect("read lockdown spec");
    for needle in [
        "agent_ownership_transition",
        "agent_ownership_transition_notification",
        "allow agent_ownership_transition momo_app SELECT,INSERT",
        "allow agent_ownership_transition momo_worker SELECT",
        "allow agent_ownership_transition_notification momo_app SELECT,INSERT,UPDATE",
    ] {
        assert!(spec.contains(needle), "lockdown spec missing `{needle}`");
    }

    let openapi =
        std::fs::read_to_string(root.join("docs/api/openapi.yaml")).expect("read openapi");
    for needle in [
        "/v1/workspaces/{workspaceId}/agents/{agentId}/transfer-to-team:",
        "operationId: transferAgentToTeam",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/revert-to-personal:",
        "operationId: revertAgentToPersonal",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/personal-connections/detach:",
        "operationId: detachAgentPersonalConnections",
        "/v1/workspaces/{workspaceId}/agent-ownership-notifications:",
        "operationId: listAgentOwnershipNotifications",
        "TransferAgentToTeamRequest:",
        "RevertAgentToPersonalRequest:",
        "DetachPersonalConnectionsRequest:",
        "AgentOwnershipTransitionResponse:",
        "AgentOwnershipNotificationListResponse:",
        "personalApp: {type: string, enum: [none, detached, retained_suspended, restored]}",
    ] {
        assert!(openapi.contains(needle), "openapi.yaml missing `{needle}`");
    }
}

// ---------------------------------------------------------------------------
// PG fixtures & HTTP helpers
// ---------------------------------------------------------------------------

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    let slug = format!("{tag}-{}", &ws.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(&slug)
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, prefix: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("{prefix}-{}", &id.simple().to_string()[..8]);
    let email = format!("{handle}@tr7787.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, password_hash) \
         VALUES ($1, $2, $3, momo_password_hash($4))",
    )
    .bind(id)
    .bind(ws)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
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

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, created_by: Uuid, name: &str) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(ch)
    .bind(ws)
    .bind(kind)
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

async fn seed_personal_sub_agent(su: &PgPool, ws: Uuid, owner: Uuid, with_app: bool) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("sub-{}", &id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed sub agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            invocation_scope, subscription_harness, personal_agent, \
                            connector_owner_human_id, classification, classification_status, \
                            classification_source, registered_by_member_id, classified_at) \
         VALUES ($1, $2, 'hosted-agent', 'https://personal.invalid/v1', $3, \
                 'owner_only', 'claude_code', true, $4, 'personal', 'classified', \
                 'self_registration', $3, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .bind(with_app.then_some(owner))
    .execute(su)
    .await
    .expect("seed sub agent");
    id
}

async fn seed_personal_key_agent(
    su: &PgPool,
    ws: Uuid,
    owner: Uuid,
    with_app: bool,
) -> (Uuid, Uuid) {
    let id = Uuid::new_v4();
    let handle = format!("key-{}", &id.simple().to_string()[..8]);
    let fp = format!("{:064x}", id.as_u128());
    let link_id: Uuid = sqlx::query_scalar(
        "INSERT INTO personal_provider_link \
           (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by) \
         VALUES ($1, $2, 'openai', 'https://api.example.invalid/v1', '\\x010203'::bytea, $3, $2) \
         RETURNING id",
    )
    .bind(ws)
    .bind(owner)
    .bind(&fp)
    .fetch_one(su)
    .await
    .expect("seed personal_provider_link");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed key agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            invocation_scope, uses_owner_key, connector_owner_human_id, \
                            classification, classification_status, classification_source, \
                            registered_by_member_id, classified_at) \
         VALUES ($1, $2, 'gpt-4o-mini', 'https://api.example.invalid/v1', $3, \
                 'owner_only', true, $4, 'personal', 'classified', \
                 'assigned_key_registration', $3, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .bind(with_app.then_some(owner))
    .execute(su)
    .await
    .expect("seed key agent");
    (id, link_id)
}

async fn seed_server_personal_agent(su: &PgPool, ws: Uuid, owner: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("srv-{}", &id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed server personal agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            invocation_scope, classification, classification_status, \
                            classification_source, registered_by_member_id, classified_at) \
         VALUES ($1, $2, 'gpt-4o-mini', 'https://api.example.invalid/v1', $3, \
                 'workspace', 'personal', 'classified', 'self_registration', $3, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed server personal agent");
    id
}

async fn seed_owner_personal_app_grant(su: &PgPool, ws: Uuid, member: Uuid) -> Uuid {
    let audit_id: Uuid = sqlx::query_scalar(
        "INSERT INTO audit_log (workspace_id, action, actor_member_id, detail) \
         VALUES ($1, 'plugin.grant.test', $2, '{}'::jsonb) RETURNING id",
    )
    .bind(ws)
    .bind(member)
    .fetch_one(su)
    .await
    .expect("seed audit");
    let digest = format!("sha256:{}", "c".repeat(64));
    sqlx::query(
        "INSERT INTO plugin_registry (plugin_id, version, manifest, manifest_digest, official) \
         VALUES ('gmail', '1.0.0', '{}'::jsonb, $1, true) ON CONFLICT DO NOTHING",
    )
    .bind(&digest)
    .execute(su)
    .await
    .expect("seed plugin_registry");
    sqlx::query(
        "INSERT INTO workspace_plugin_install \
           (workspace_id, plugin_id, enabled, installed_by, installed_audit_id) \
         VALUES ($1, 'gmail', true, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(ws)
    .bind(member)
    .bind(audit_id)
    .execute(su)
    .await
    .expect("seed workspace_plugin_install");
    let grant_id: Uuid = sqlx::query_scalar(
        "INSERT INTO plugin_grant \
           (workspace_id, member_id, plugin_id, scope, status, granted_by, granted_audit_id) \
         VALUES ($1, $2, 'gmail', 'gmail:read', 'active', $2, $3) RETURNING id",
    )
    .bind(ws)
    .bind(member)
    .bind(audit_id)
    .fetch_one(su)
    .await
    .expect("seed plugin_grant");
    sqlx::query(
        "INSERT INTO plugin_capability_projection \
           (grant_id, workspace_id, member_id, plugin_id, scope, tool_name, \
            capability_version, schema_digest, risk, approval_tier) \
         VALUES ($1, $2, $3, 'gmail', 'gmail:read', 'gmail_list_messages', \
                 '1.0.0', $4, 'read', 'read_only')",
    )
    .bind(grant_id)
    .bind(ws)
    .bind(member)
    .bind(&digest)
    .execute(su)
    .await
    .expect("seed projection");
    grant_id
}

async fn post_json(http: &reqwest::Client, url: &str, jwt: &str, body: Value) -> (u16, Value) {
    let resp = http
        .post(url)
        .bearer_auth(jwt)
        .json(&body)
        .send()
        .await
        .expect("send POST");
    let status = resp.status().as_u16();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

async fn get_json(http: &reqwest::Client, url: &str, jwt: &str) -> (u16, Value) {
    let resp = http
        .get(url)
        .bearer_auth(jwt)
        .send()
        .await
        .expect("send GET");
    let status = resp.status().as_u16();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

async fn promote_agent(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    agent: Uuid,
    owner_jwt: &str,
    admin_jwt: &str,
    owner_body: Value,
) -> Uuid {
    let (st, p) = post_json(
        http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent}/promotion-proposals"),
        owner_jwt,
        owner_body,
    )
    .await;
    assert_eq!(st, 201, "propose failed: {p}");
    let pid = Uuid::parse_str(p["proposalId"].as_str().unwrap()).unwrap();
    let (st, done) = post_json(
        http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent}/promotion-proposals/{pid}/decisions"),
        admin_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "admin approve failed: {done}");
    assert_eq!(done["promoted"], json!(true));
    pid
}

async fn promote_agent_as_sole_admin(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    agent: Uuid,
    sole_jwt: &str,
    mut owner_body: Value,
) -> Uuid {
    owner_body["actingRole"] = json!("owner");
    let (st, p) = post_json(
        http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent}/promotion-proposals"),
        sole_jwt,
        owner_body,
    )
    .await;
    assert_eq!(st, 201, "sole-admin owner propose failed: {p}");
    let pid = Uuid::parse_str(p["proposalId"].as_str().unwrap()).unwrap();
    let (st, done) = post_json(
        http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent}/promotion-proposals/{pid}/decisions"),
        sole_jwt,
        json!({"actingRole": "workspace_admin", "decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "sole-admin workspace_admin approve failed: {done}");
    assert_eq!(done["promoted"], json!(true));
    pid
}

async fn count_transition_outbox_for_agent(su: &PgPool, ws: Uuid, agent: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) \
           FROM outbox \
          WHERE workspace_id = $1 \
            AND kind = 'broadcast' \
            AND payload->'data'->>'type' = $2 \
            AND payload->'data'->'payload'->>'agent_member_id' = $3",
    )
    .bind(ws)
    .bind(OWNERSHIP_TRANSITION_NOTIFIED_EVENT)
    .bind(agent.to_string())
    .fetch_one(su)
    .await
    .unwrap()
}

// ---------------------------------------------------------------------------
// AC1 — Transfer to team, former-owner refusal, re-selection & personal detach
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn transfer_to_team_reselects_personal_connections_and_allows_former_owner_detach() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let worker = momo_test_support::momo_worker_pool().await;

    let ws = seed_workspace(&su, "ac1tr").await;
    let (admin, admin_email) = seed_human(&su, ws, "owner", "adm").await;
    let (owner, owner_email) = seed_human(&su, ws, "member", "own").await;
    let (other_member, other_email) = seed_human(&su, ws, "member", "oth").await;
    let _ = admin;
    let owner_app_grant = seed_owner_personal_app_grant(&su, ws, owner).await;

    let sub_agent = seed_personal_sub_agent(&su, ws, owner, true).await;
    let (key_agent, key_link) = seed_personal_key_agent(&su, ws, owner, true).await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_agent_promotion_enabled(true);
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let other_jwt = login(&http, &base, ws, &other_email).await;

    // Promote both agents retaining subscription / key + suspended personal app.
    promote_agent(
        &http,
        &base,
        ws,
        sub_agent,
        &owner_jwt,
        &admin_jwt,
        json!({"keepPersonalSubscription": true, "keepPersonalApp": true, "ownerPaysConfirmed": true}),
    )
    .await;
    promote_agent(
        &http,
        &base,
        ws,
        key_agent,
        &owner_jwt,
        &admin_jwt,
        json!({"keepPersonalKey": true, "keepPersonalApp": true, "ownerPaysConfirmed": true}),
    )
    .await;

    // Non-owner (admin, other member) cannot transfer -> 403.
    let (st, _) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_agent}/transfer-to-team"),
        &admin_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 403);
    let (st, _) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_agent}/transfer-to-team"),
        &other_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 403);

    // Keeping connection without ownerPaysConfirmed -> 400.
    let (st, err) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_agent}/transfer-to-team"),
        &owner_jwt,
        json!({"keepPersonalKey": true, "ownerPaysConfirmed": false}),
    )
    .await;
    assert_eq!(st, 400);
    assert_eq!(
        err["error"]["code"],
        json!(CODE_OWNER_PAYS_CONFIRMATION_REQUIRED)
    );

    // 1. Default transfer on `sub_agent` detaches subscription & closes app allowance; plugin_grant intact.
    let (st, tr1) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_agent}/transfer-to-team"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{tr1}");
    assert_eq!(tr1["coManagingOwnerId"], Value::Null);
    assert_eq!(
        tr1["connections"]["personalSubscription"],
        json!("detached")
    );
    assert_eq!(tr1["connections"]["personalApp"], json!("detached"));

    // Former owner's re-transfer and revert are both 403 (0 changes).
    let (st, _) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_agent}/transfer-to-team"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 403);
    let (st, _) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_agent}/revert-to-personal"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 403);

    // Owner's original plugin_grant stays active and app reads while team = 0.
    let grant_status: String =
        sqlx::query_scalar("SELECT status FROM plugin_grant WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(owner_app_grant)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(grant_status, "active");
    let app_reads = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(
            async move { load_app_tool_grants_for_agent_in_tx(conn, ws, sub_agent, owner).await },
        )
    })
    .await
    .unwrap();
    assert_eq!(app_reads.len(), 0);

    // 2. Selective transfer on `key_agent`: re-select personal key with ownerPaysConfirmed=true.
    let (st, tr2) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_agent}/transfer-to-team"),
        &owner_jwt,
        json!({"keepPersonalKey": true, "ownerPaysConfirmed": true}),
    )
    .await;
    assert_eq!(st, 200, "{tr2}");
    assert_eq!(tr2["connections"]["personalKey"], json!("retained"));
    assert_eq!(tr2["connections"]["personalApp"], json!("detached"));

    // Retained key still resolves for `key_agent`.
    let retained = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move { momo_settings::read_owner_key_for_agent(conn, ws, key_agent).await })
    })
    .await
    .unwrap();
    assert_eq!(retained.map(|k| k.link_id), Some(key_link));

    // Other member / admin cannot detach owner's personal key -> 403.
    let (st, err) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_agent}/personal-connections/detach"),
        &admin_jwt,
        json!({"detachPersonalKey": true}),
    )
    .await;
    assert_eq!(st, 403);
    assert_eq!(
        err["error"]["code"],
        json!(CODE_PERSONAL_CONNECTION_OWNER_REQUIRED)
    );

    // Former owner CAN detach their own retained key after transfer -> 200.
    let (st, det) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_agent}/personal-connections/detach"),
        &owner_jwt,
        json!({"detachPersonalKey": true}),
    )
    .await;
    assert_eq!(st, 200, "{det}");
    assert_eq!(det["changed"], json!(true));
    assert_eq!(det["connections"]["personalKey"], json!("detached"));

    // After detach, `read_owner_key_for_agent` returns None, while owner's `personal_provider_link` stays active!
    let after_detach = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move { momo_settings::read_owner_key_for_agent(conn, ws, key_agent).await })
    })
    .await
    .unwrap();
    assert!(
        after_detach.is_none(),
        "detached personal key must stop resolving for transferred agent"
    );
    let link_active: bool =
        sqlx::query_scalar("SELECT revoked_at IS NULL FROM personal_provider_link WHERE id = $1")
            .bind(key_link)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(
        link_active,
        "owner's underlying personal_provider_link must stay unrevoked"
    );

    let detach_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_PERSONAL_CONNECTION_DETACHED)
    .bind(key_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(detach_audits, 1);

    let _ = other_member;
}

// ---------------------------------------------------------------------------
// AC1 · AC2 — Selective detach during co-management preserves suspended app
//             (restorable on revert) while transfer-to-team closes it
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn co_management_detach_preserves_suspended_personal_app_for_revert_while_transfer_closes_it()
{
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let worker = momo_test_support::momo_worker_pool().await;

    let ws = seed_workspace(&su, "ac1co").await;
    let (_admin, admin_email) = seed_human(&su, ws, "owner", "adm").await;
    let (owner, owner_email) = seed_human(&su, ws, "member", "own").await;
    let owner_app_grant = seed_owner_personal_app_grant(&su, ws, owner).await;

    let (key_revert_agent, key_link) = seed_personal_key_agent(&su, ws, owner, true).await;
    let sub_transfer_agent = seed_personal_sub_agent(&su, ws, owner, true).await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_agent_promotion_enabled(true);
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;

    // Promote both agents retaining personal key/subscription AND suspended personal app.
    promote_agent(
        &http,
        &base,
        ws,
        key_revert_agent,
        &owner_jwt,
        &admin_jwt,
        json!({"keepPersonalKey": true, "keepPersonalApp": true, "ownerPaysConfirmed": true}),
    )
    .await;
    promote_agent(
        &http,
        &base,
        ws,
        sub_transfer_agent,
        &owner_jwt,
        &admin_jwt,
        json!({"keepPersonalSubscription": true, "keepPersonalApp": true, "ownerPaysConfirmed": true}),
    )
    .await;

    // A1. No-op detach during co-management (requesting subscription detach on a key agent)
    //     must report `changed: false` AND preserve `personalApp: "retained_suspended"`.
    let (st, noop) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_revert_agent}/personal-connections/detach"),
        &owner_jwt,
        json!({"detachPersonalSubscription": true}),
    )
    .await;
    assert_eq!(st, 200, "{noop}");
    assert_eq!(noop["changed"], json!(false));
    assert_eq!(noop["transitionId"], Value::Null);
    assert_eq!(noop["connections"]["personalKey"], json!("retained"));
    assert_eq!(
        noop["connections"]["personalApp"],
        json!("retained_suspended")
    );

    // A2. Selective key detach during co-management detaches ONLY the key and keeps
    //     `personalApp: "retained_suspended"` in both response and transition ledger.
    let (st, det_key) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_revert_agent}/personal-connections/detach"),
        &owner_jwt,
        json!({"detachPersonalKey": true}),
    )
    .await;
    assert_eq!(st, 200, "{det_key}");
    assert_eq!(det_key["changed"], json!(true));
    assert_eq!(det_key["connections"]["personalKey"], json!("detached"));
    assert_eq!(
        det_key["connections"]["personalApp"],
        json!("retained_suspended")
    );
    let stored_app_state: String = sqlx::query_scalar(
        "SELECT personal_app_state FROM agent_ownership_transition \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          ORDER BY transition_seq DESC LIMIT 1",
    )
    .bind(ws)
    .bind(key_revert_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(stored_app_state, "retained_suspended");

    let key_after_detach = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move {
            momo_settings::read_owner_key_for_agent(conn, ws, key_revert_agent).await
        })
    })
    .await
    .unwrap();
    assert!(key_after_detach.is_none());
    let link_still_active: bool =
        sqlx::query_scalar("SELECT revoked_at IS NULL FROM personal_provider_link WHERE id = $1")
            .bind(key_link)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(link_still_active);

    // A3. Repeating the detach is a no-op that STILL reports `personalApp: "retained_suspended"`.
    let (st, noop2) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_revert_agent}/personal-connections/detach"),
        &owner_jwt,
        json!({"detachPersonalKey": true}),
    )
    .await;
    assert_eq!(st, 200, "{noop2}");
    assert_eq!(noop2["changed"], json!(false));
    assert_eq!(
        noop2["connections"]["personalApp"],
        json!("retained_suspended")
    );

    // A4. Reverting `key_revert_agent` back to personal MUST restore the suspended personal app!
    let (st, rv) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_revert_agent}/revert-to-personal"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{rv}");
    assert_eq!(rv["classification"], json!("personal"));
    assert_eq!(rv["connections"]["personalKey"], json!("detached"));
    assert_eq!(rv["connections"]["personalApp"], json!("restored"));
    let restored_connector_owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT connector_owner_human_id FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(key_revert_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        restored_connector_owner,
        Some(owner),
        "revert after co-management selective detach must restore connector_owner_human_id"
    );

    // B1. On `sub_transfer_agent`, co-management selective subscription detach preserves
    //     `retained_suspended` personal app, and a subsequent `transfer-to-team` closes it.
    let (st, det_sub) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{sub_transfer_agent}/personal-connections/detach"
        ),
        &owner_jwt,
        json!({"detachPersonalSubscription": true}),
    )
    .await;
    assert_eq!(st, 200, "{det_sub}");
    assert_eq!(det_sub["changed"], json!(true));
    assert_eq!(
        det_sub["connections"]["personalSubscription"],
        json!("detached")
    );
    assert_eq!(
        det_sub["connections"]["personalApp"],
        json!("retained_suspended")
    );

    let (st, tr) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_transfer_agent}/transfer-to-team"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{tr}");
    assert_eq!(tr["connections"]["personalSubscription"], json!("detached"));
    assert_eq!(
        tr["connections"]["personalApp"],
        json!("detached"),
        "transfer-to-team must close retained personal app allowance"
    );

    // Owner's underlying plugin_grant remains active throughout.
    let grant_status: String =
        sqlx::query_scalar("SELECT status FROM plugin_grant WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(owner_app_grant)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(grant_status, "active");
}

// ---------------------------------------------------------------------------
// AC2 — Revert requires promotion history, detaches team links, blocks teammate calls
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn revert_to_personal_requires_promotion_history_detaches_team_links_and_blocks_teammate_calls(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let worker = momo_test_support::momo_worker_pool().await;

    let ws = seed_workspace(&su, "ac2rv").await;
    let (admin, admin_email) = seed_human(&su, ws, "owner", "adm").await;
    let (owner, owner_email) = seed_human(&su, ws, "member", "own").await;
    let (teammate, _) = seed_human(&su, ws, "member", "mate").await;
    let ch = seed_channel(&su, ws, "public", admin, "general").await;
    join_channel(&su, ws, ch, admin, "owner").await;
    join_channel(&su, ws, ch, owner, "member").await;
    join_channel(&su, ws, ch, teammate, "member").await;

    // 1. Team-created agent co-managed by `owner` (no promotion history).
    let team_created = Uuid::new_v4();
    let tc_handle = format!("tc-{}", &team_created.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $3)",
    )
    .bind(team_created)
    .bind(ws)
    .bind(&tc_handle)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            co_managing_owner_id, classification, classification_status, \
                            classification_source, registered_by_member_id, classified_at) \
         VALUES ($1, $2, 'gpt-4o-mini', 'https://api.example.invalid/v1', $3, $4, \
                 'team', 'classified', 'team_registration', $3, now())",
    )
    .bind(team_created)
    .bind(ws)
    .bind(admin)
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();

    // 2. Server personal agent promoted to team, then given team connections + teammate_call row.
    let agent = seed_server_personal_agent(&su, ws, owner).await;
    join_channel(&su, ws, ch, agent, "member").await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_agent_promotion_enabled(true);
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;

    // Team-created agent revert -> 409 promotion_history_required.
    let (st, err) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{team_created}/revert-to-personal"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 409);
    assert_eq!(err["error"]["code"], json!(CODE_PROMOTION_HISTORY_REQUIRED));

    // Promote server personal agent.
    promote_agent(&http, &base, ws, agent, &owner_jwt, &admin_jwt, json!({})).await;

    // Attach team connections while team: provider pin, instance_default model_source, agent_profile team prefs,
    // and stale enabled agent_teammate_call row.
    with_provider_link_admin_tx(&su, ws, move |conn| {
        Box::pin(async move {
            momo_settings::upsert_agent_pin(
                conn,
                ws,
                agent,
                momo_settings::PinKind::OperatorEnv,
                None,
                None,
                admin,
            )
            .await
            .map(|_| ())
        })
    })
    .await
    .expect("pin agent");
    sqlx::query(
        "UPDATE agent SET model_source = 'instance_default' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent_profile \
           (agent_member_id, workspace_id, instructions, model_pref, enabled_tools, updated_by) \
         VALUES ($1, $2, 'team instructions', 'claude-sonnet-4-5', '[\"search\"]'::jsonb, $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent_teammate_call (workspace_id, agent_member_id, owner_member_id, enabled_since) \
         VALUES ($1, $2, $3, now())",
    )
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();

    // Revert promoted team agent back to personal.
    let (st, rv) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent}/revert-to-personal"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{rv}");
    assert_eq!(rv["classification"], json!("personal"));
    assert_eq!(rv["coManagingOwnerId"], Value::Null);
    assert_eq!(
        rv["detachedTeamConnections"]["providerPinDetached"],
        json!(true)
    );
    assert_eq!(
        rv["detachedTeamConnections"]["modelSourceReset"],
        json!(true)
    );
    assert_eq!(
        rv["detachedTeamConnections"]["executionProfileReset"],
        json!(true)
    );
    assert_eq!(
        rv["detachedTeamConnections"]["teammateCallsDisabled"],
        json!(true)
    );

    // Worker sees 0 team provider pin after revert!
    let pin = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move {
            momo_settings::read_agent_pin(conn, ws, agent)
                .await
                .map_err(|_| momo_db::DbError::from(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();
    assert!(
        pin.is_none(),
        "team provider pin must be detached on revert"
    );

    // Team profile preferences reset to empty/NULL, model_source reset to 'agent'.
    let (model_source, model_pref, tools): (String, Option<String>, Value) = sqlx::query_as(
        "SELECT a.model_source, ap.model_pref, ap.enabled_tools \
           FROM agent a JOIN agent_profile ap ON ap.workspace_id = a.workspace_id AND ap.agent_member_id = a.member_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(model_source, "agent");
    assert_eq!(model_pref, None);
    assert_eq!(tools, json!([]));

    // Teammate call is CLOSED immediately after revert, owner call is ALLOWED;
    // once owner explicitly re-enables, teammate call opens again.
    let (mate_before, owner_before) = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move {
            let m = teammate_call::server::call_in_tx(
                conn,
                ws,
                ch,
                agent,
                teammate_call::server::Entry::Mention,
                teammate,
            )
            .await?;
            let o = teammate_call::server::call_in_tx(
                conn,
                ws,
                ch,
                agent,
                teammate_call::server::Entry::Mention,
                owner,
            )
            .await?;
            Ok((m, o))
        })
    })
    .await
    .unwrap();
    assert_eq!(
        mate_before,
        teammate_call::server::Call::Closed,
        "teammate calls must be 0 until owner re-enables"
    );
    assert!(owner_before.allowed(), "owner must still be able to call");

    let mate_after_reenable = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move {
            let s = teammate_call::server::setting_in_tx(conn, ws, agent, owner, Some(true))
                .await?
                .expect("owner re-enables teammate call");
            assert!(s.enabled);
            teammate_call::server::call_in_tx(
                conn,
                ws,
                ch,
                agent,
                teammate_call::server::Entry::Mention,
                teammate,
            )
            .await
        })
    })
    .await
    .unwrap();
    assert!(mate_after_reenable.allowed());
}

// ---------------------------------------------------------------------------
// AC3 · AC4 — Member & grants preserved, invisible channel masked, rollback on fail
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn transitions_preserve_member_and_grants_mask_invisible_channels_and_rollback_on_record_failure(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;

    let ws = seed_workspace(&su, "ac34").await;
    let (ws_admin, ws_admin_email) = seed_human(&su, ws, "owner", "wsadm").await;
    let (ch_approver, ch_approver_email) = seed_human(&su, ws, "member", "chappr").await;
    let (owner, owner_email) = seed_human(&su, ws, "member", "own").await;

    let pub_ch = seed_channel(&su, ws, "public", ws_admin, "open-room").await;
    let priv_ch = seed_channel(&su, ws, "private", ch_approver, "secret-board").await;
    join_channel(&su, ws, pub_ch, ws_admin, "owner").await;
    join_channel(&su, ws, pub_ch, ch_approver, "admin").await;
    join_channel(&su, ws, priv_ch, ch_approver, "owner").await;
    // Notice: `ws_admin` is NOT a member of `priv_ch`!

    let agent = seed_server_personal_agent(&su, ws, owner).await;
    join_channel(&su, ws, pub_ch, agent, "member").await;
    join_channel(&su, ws, priv_ch, agent, "member").await;

    let live_pub_grant: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4) RETURNING id",
    )
    .bind(ws)
    .bind(pub_ch)
    .bind(agent)
    .bind(ws_admin)
    .fetch_one(&su)
    .await
    .unwrap();
    let live_priv_grant: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4) RETURNING id",
    )
    .bind(ws)
    .bind(priv_ch)
    .bind(agent)
    .bind(ch_approver)
    .fetch_one(&su)
    .await
    .unwrap();
    // Seed a revoked grant on another channel to verify it stays revoked (0 revived).
    let revoked_ch = seed_channel(&su, ws, "public", ws_admin, "old-room").await;
    let revoked_grant: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4) RETURNING id",
    )
    .bind(ws)
    .bind(revoked_ch)
    .bind(agent)
    .bind(ws_admin)
    .fetch_one(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE agent_channel_read_grant SET revoked_by_member_id = $2, revoked_at = clock_timestamp() WHERE id = $1",
    )
    .bind(revoked_grant)
    .bind(ws_admin)
    .execute(&su)
    .await
    .unwrap();

    // Grant team memory to verify `teamMemoryAllowed: true` in notifications.
    sqlx::query(
        "INSERT INTO agent_team_memory_grant \
           (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
         VALUES ($1, $2, $3, now())",
    )
    .bind(ws)
    .bind(agent)
    .bind(ws_admin)
    .execute(&su)
    .await
    .unwrap();

    let grants_before: Vec<(Uuid, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, tier, approved_at FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL \
          ORDER BY id",
    )
    .bind(ws)
    .bind(agent)
    .fetch_all(&su)
    .await
    .unwrap();

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_agent_promotion_enabled(true);
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let ws_admin_jwt = login(&http, &base, ws, &ws_admin_email).await;
    let ch_approver_jwt = login(&http, &base, ws, &ch_approver_email).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;

    promote_agent(
        &http,
        &base,
        ws,
        agent,
        &owner_jwt,
        &ws_admin_jwt,
        json!({}),
    )
    .await;

    // 1. Atomic rollback proof: if a record write fails in the same tx, revert rolls back 100%.
    let rollback_err: Result<(), momo_db::DbError> = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let outcome = revert_agent_to_personal_in_tx(conn, ws, agent, owner, true)
                .await?
                .expect("revert inside tx before induced failure");
            assert_eq!(
                outcome.classification,
                momo_agent::AgentClassification::Personal
            );
            // Induce record failure inside the same transaction (duplicate audit/invalid FK).
            sqlx::query(
                "INSERT INTO agent_ownership_transition_notification \
                   (workspace_id, transition_id, recipient_member_id, agent_member_id, \
                    transition_kind, team_memory_allowed, remaining_grants, summary_line) \
                 VALUES ($1, $2, $3, $4, 'revert_to_personal', true, '[]'::jsonb, '')",
            )
            .bind(ws)
            .bind(outcome.transition_id)
            .bind(ws_admin)
            .bind(agent)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        rollback_err.is_err(),
        "empty summary_line must fail CHECK and roll back tx"
    );
    let (class_after_rb, co_after_rb): (Option<String>, Option<Uuid>) = sqlx::query_as(
        "SELECT classification, co_managing_owner_id FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(class_after_rb.as_deref(), Some("team"));
    assert_eq!(co_after_rb, Some(owner));

    // 2. Real revert succeeds, preserving member.id and exact live grants; revoked stays revoked.
    let (st, rv) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent}/revert-to-personal"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{rv}");
    assert_eq!(rv["agentId"], json!(agent.to_string()));
    assert_eq!(rv["teamMemoryAllowed"], json!(true));
    assert_eq!(rv["remainingGrantCount"], json!(2));
    assert_eq!(rv["notifiedRecipientCount"], json!(2));

    let grants_after: Vec<(Uuid, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, tier, approved_at FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL \
          ORDER BY id",
    )
    .bind(ws)
    .bind(agent)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(grants_before, grants_after);

    let revoked_still_revoked: bool = sqlx::query_scalar(
        "SELECT revoked_at IS NOT NULL FROM agent_channel_read_grant WHERE id = $1",
    )
    .bind(revoked_grant)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(revoked_still_revoked);

    // 3. Check notifications:
    // - `ws_admin` (NOT in `priv_ch`) sees `open-room`, MUST NOT see `secret-board` name OR `priv_ch` ID!
    let (st, adm_notifs) = get_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agent-ownership-notifications"),
        &ws_admin_jwt,
    )
    .await;
    assert_eq!(st, 200, "{adm_notifs}");
    let adm_list = adm_notifs["notifications"].as_array().unwrap();
    assert_eq!(adm_list.len(), 1);
    assert_eq!(adm_list[0]["teamMemoryAllowed"], json!(true));
    assert!(
        !adm_list[0]["summaryLine"]
            .as_str()
            .unwrap()
            .contains("secret-board"),
        "summaryLine must never leak private channel name"
    );
    let adm_grants = adm_list[0]["remainingGrants"].as_array().unwrap();
    let pub_item = adm_grants
        .iter()
        .find(|g| g["grantId"] == json!(live_pub_grant.to_string()))
        .unwrap();
    assert_eq!(pub_item["channelVisible"], json!(true));
    assert_eq!(pub_item["channelName"], json!("open-room"));
    let priv_item = adm_grants
        .iter()
        .find(|g| g["grantId"] == json!(live_priv_grant.to_string()))
        .unwrap();
    assert_eq!(priv_item["channelVisible"], json!(false));
    assert_eq!(priv_item["channelId"], Value::Null);
    assert_eq!(priv_item["channelName"], Value::Null);
    assert_eq!(priv_item["tier"], json!("history"));

    // - `ch_approver` (member of `priv_ch`) DOES see `secret-board`.
    let (st, appr_notifs) = get_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agent-ownership-notifications"),
        &ch_approver_jwt,
    )
    .await;
    assert_eq!(st, 200, "{appr_notifs}");
    let appr_list = appr_notifs["notifications"].as_array().unwrap();
    assert_eq!(appr_list.len(), 1);
    let appr_priv = appr_list[0]["remainingGrants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["grantId"] == json!(live_priv_grant.to_string()))
        .unwrap();
    assert_eq!(appr_priv["channelVisible"], json!(true));
    assert_eq!(appr_priv["channelName"], json!("secret-board"));

    // 4. Exactly one audit row written for the revert.
    let audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_AGENT_REVERTED_TO_PERSONAL)
    .bind(agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(audit_count, 1);
}

// ---------------------------------------------------------------------------
// AC4 — Sole workspace admin / dual-role actor receives 1 deduplicated notice
//       on BOTH transfer-to-team and revert-to-personal
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn sole_admin_and_dual_role_actor_receive_deduplicated_transition_notifications() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_agent_promotion_enabled(true);
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    // Workspace 1: sole workspace admin IS the co-managing owner (0 other admins, 0 channel grants).
    let ws1 = seed_workspace(&su, "sole1").await;
    let (sole1, sole1_email) = seed_human(&su, ws1, "owner", "sole1").await;
    let sole1_jwt = login(&http, &base, ws1, &sole1_email).await;
    let agent_tr = seed_server_personal_agent(&su, ws1, sole1).await;
    let agent_rv = seed_server_personal_agent(&su, ws1, sole1).await;

    promote_agent_as_sole_admin(&http, &base, ws1, agent_tr, &sole1_jwt, json!({})).await;
    promote_agent_as_sole_admin(&http, &base, ws1, agent_rv, &sole1_jwt, json!({})).await;

    // 1a. Transfer-to-team by sole workspace admin -> 1 notification (not 0), 1 outbox, 1 audit.
    let (st, tr1) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws1}/agents/{agent_tr}/transfer-to-team"),
        &sole1_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{tr1}");
    assert_eq!(tr1["notifiedRecipientCount"], json!(1));
    assert_eq!(
        count_transition_outbox_for_agent(&su, ws1, agent_tr).await,
        1
    );

    // 1b. Revert-to-personal by sole workspace admin -> 1 notification (not 0), 1 outbox, 1 audit.
    let (st, rv1) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws1}/agents/{agent_rv}/revert-to-personal"),
        &sole1_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{rv1}");
    assert_eq!(rv1["notifiedRecipientCount"], json!(1));
    assert_eq!(
        count_transition_outbox_for_agent(&su, ws1, agent_rv).await,
        1
    );

    let (st, inbox1) = get_json(
        &http,
        &format!("{base}/v1/workspaces/{ws1}/agent-ownership-notifications"),
        &sole1_jwt,
    )
    .await;
    assert_eq!(st, 200, "{inbox1}");
    let list1 = inbox1["notifications"].as_array().unwrap();
    assert_eq!(
        list1.len(),
        2,
        "sole admin must receive 1 notification for transfer and 1 for revert"
    );
    assert!(list1
        .iter()
        .any(|n| n["transitionId"] == tr1["transitionId"]
            && n["transitionKind"] == json!("transfer_to_team")));
    assert!(list1
        .iter()
        .any(|n| n["transitionId"] == rv1["transitionId"]
            && n["transitionKind"] == json!("revert_to_personal")));

    // Workspace 2: sole workspace admin IS ALSO the channel grant approver (dual role).
    let ws2 = seed_workspace(&su, "sole2").await;
    let (dual, dual_email) = seed_human(&su, ws2, "owner", "dual").await;
    let dual_jwt = login(&http, &base, ws2, &dual_email).await;
    let ch = seed_channel(&su, ws2, "public", dual, "dual-room").await;
    join_channel(&su, ws2, ch, dual, "owner").await;

    let dual_tr_agent = seed_server_personal_agent(&su, ws2, dual).await;
    let dual_rv_agent = seed_server_personal_agent(&su, ws2, dual).await;
    for a in [dual_tr_agent, dual_rv_agent] {
        join_channel(&su, ws2, ch, a, "member").await;
        sqlx::query(
            "INSERT INTO agent_channel_read_grant \
               (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
             VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4)",
        )
        .bind(ws2)
        .bind(ch)
        .bind(a)
        .bind(dual)
        .execute(&su)
        .await
        .unwrap();
        promote_agent_as_sole_admin(&http, &base, ws2, a, &dual_jwt, json!({})).await;
    }

    // 2a. Dual-role transfer-to-team -> deduplicated to exactly 1 notification (NOT 2).
    let (st, tr2) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws2}/agents/{dual_tr_agent}/transfer-to-team"),
        &dual_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{tr2}");
    assert_eq!(tr2["notifiedRecipientCount"], json!(1));
    assert_eq!(
        count_transition_outbox_for_agent(&su, ws2, dual_tr_agent).await,
        1
    );

    // 2b. Dual-role revert-to-personal -> deduplicated to exactly 1 notification (NOT 2).
    let (st, rv2) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws2}/agents/{dual_rv_agent}/revert-to-personal"),
        &dual_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{rv2}");
    assert_eq!(rv2["notifiedRecipientCount"], json!(1));
    assert_eq!(
        count_transition_outbox_for_agent(&su, ws2, dual_rv_agent).await,
        1
    );

    let (st, inbox2) = get_json(
        &http,
        &format!("{base}/v1/workspaces/{ws2}/agent-ownership-notifications"),
        &dual_jwt,
    )
    .await;
    assert_eq!(st, 200, "{inbox2}");
    let list2 = inbox2["notifications"].as_array().unwrap();
    assert_eq!(
        list2.len(),
        2,
        "dual-role admin+approver must receive exactly 1 deduplicated notice per transition"
    );
    for tid in [&tr2["transitionId"], &rv2["transitionId"]] {
        let entry = list2.iter().find(|n| &n["transitionId"] == tid).unwrap();
        assert_eq!(entry["remainingGrants"].as_array().unwrap().len(), 1);
    }
}

// ---------------------------------------------------------------------------
// AC3 · AC5 — Concurrent transitions & authority / channel revocation races
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn concurrent_transitions_and_revocation_races_enforce_single_effect_and_zero_leakage() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;

    let ws = seed_workspace(&su, "ac5race").await;
    let (admin, admin_email) = seed_human(&su, ws, "owner", "adm").await;
    let (owner, owner_email) = seed_human(&su, ws, "member", "own").await;
    let (approver, approver_email) = seed_human(&su, ws, "member", "appr").await;

    let ch = seed_channel(&su, ws, "public", admin, "race-room").await;
    join_channel(&su, ws, ch, admin, "owner").await;
    join_channel(&su, ws, ch, owner, "member").await;
    join_channel(&su, ws, ch, approver, "admin").await;

    let race_agent = seed_server_personal_agent(&su, ws, owner).await;
    let rev_agent = seed_server_personal_agent(&su, ws, owner).await;
    join_channel(&su, ws, ch, race_agent, "member").await;
    join_channel(&su, ws, ch, rev_agent, "member").await;

    let grant_id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4) RETURNING id",
    )
    .bind(ws)
    .bind(ch)
    .bind(race_agent)
    .bind(approver)
    .fetch_one(&su)
    .await
    .unwrap();

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_agent_promotion_enabled(true)
    .with_channel_archive_enabled(true);
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let approver_jwt = login(&http, &base, ws, &approver_email).await;

    promote_agent(
        &http,
        &base,
        ws,
        race_agent,
        &owner_jwt,
        &admin_jwt,
        json!({}),
    )
    .await;
    promote_agent(
        &http,
        &base,
        ws,
        rev_agent,
        &owner_jwt,
        &admin_jwt,
        json!({}),
    )
    .await;

    // 1. Race transfer-to-team vs revert-to-personal concurrently -> EXACTLY ONE succeeds (200).
    let tr_url = format!("{base}/v1/workspaces/{ws}/agents/{race_agent}/transfer-to-team");
    let rv_url = format!("{base}/v1/workspaces/{ws}/agents/{race_agent}/revert-to-personal");
    let (r1, r2) = tokio::join!(
        post_json(&http, &tr_url, &owner_jwt, json!({})),
        post_json(&http, &rv_url, &owner_jwt, json!({})),
    );
    let ok_count = [r1.0, r2.0].into_iter().filter(|&s| s == 200).count();
    assert_eq!(
        ok_count, 1,
        "racing transfer vs revert must succeed exactly once: r1={r1:?}, r2={r2:?}"
    );
    let tr_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_ownership_transition WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(race_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(tr_rows, 1, "exactly one transition ledger row must exist");

    // 2. Race identical concurrent requests -> effect happens once.
    let dup_agent = seed_server_personal_agent(&su, ws, owner).await;
    promote_agent(
        &http,
        &base,
        ws,
        dup_agent,
        &owner_jwt,
        &admin_jwt,
        json!({}),
    )
    .await;
    let dup_url = format!("{base}/v1/workspaces/{ws}/agents/{dup_agent}/transfer-to-team");
    let (d1, d2) = tokio::join!(
        post_json(&http, &dup_url, &owner_jwt, json!({})),
        post_json(&http, &dup_url, &owner_jwt, json!({})),
    );
    assert_eq!(
        [d1.0, d2.0].into_iter().filter(|&s| s == 200).count(),
        1,
        "identical concurrent transfers must apply exactly once: d1={d1:?}, d2={d2:?}"
    );
    let dup_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_AGENT_TRANSFERRED_TO_TEAM)
    .bind(dup_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(dup_audits, 1);

    // 3a. Overlapping authority revocation (member suspension) vs revert-to-personal:
    //     suspension transaction runs `set_member_status_in_tx(Suspend)` and holds uncommitted
    //     while HTTP revert enters and blocks on `workspace_membership`/`member` FOR SHARE.
    //     When suspension commits first -> revert is refused (403) with 0 transition rows,
    //     0 notifications, 0 outbox deliveries, and 0 audit rows.
    let (susp_owner, susp_owner_email) = seed_human(&su, ws, "member", "susp").await;
    let susp_owner_jwt = login(&http, &base, ws, &susp_owner_email).await;
    let susp_agent = seed_server_personal_agent(&su, ws, susp_owner).await;
    join_channel(&su, ws, ch, susp_agent, "member").await;
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4)",
    )
    .bind(ws)
    .bind(ch)
    .bind(susp_agent)
    .bind(approver)
    .execute(&su)
    .await
    .unwrap();
    promote_agent(
        &http,
        &base,
        ws,
        susp_agent,
        &susp_owner_jwt,
        &admin_jwt,
        json!({}),
    )
    .await;

    let (susp_ready_tx, susp_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (susp_commit_tx, susp_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let susp_pool = app.clone();
    let susp_task = tokio::spawn(async move {
        with_tenant_tx(&susp_pool, ws, move |conn| {
            Box::pin(async move {
                let res =
                    set_member_status_in_tx(conn, ws, admin, susp_owner, StatusTransition::Suspend)
                        .await?;
                assert!(res.is_ok(), "suspend must succeed: {res:?}");
                let _ = susp_ready_tx.send(());
                let _ = susp_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    susp_ready_rx
        .await
        .expect("suspend tx reached uncommitted hold point");

    let rv_http = http.clone();
    let rv_susp_url = format!("{base}/v1/workspaces/{ws}/agents/{susp_agent}/revert-to-personal");
    let rv_susp_jwt = susp_owner_jwt.clone();
    let rv_susp_task =
        tokio::spawn(
            async move { post_json(&rv_http, &rv_susp_url, &rv_susp_jwt, json!({})).await },
        );
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !rv_susp_task.is_finished(),
        "overlapping revert-to-personal must block on member/wm FOR SHARE while suspension is uncommitted"
    );

    susp_commit_tx.send(()).expect("release suspend commit");
    tokio::time::timeout(std::time::Duration::from_secs(10), susp_task)
        .await
        .expect("suspend finishes")
        .expect("suspend join")
        .expect("suspend committed");

    let (susp_st, susp_body) =
        tokio::time::timeout(std::time::Duration::from_secs(10), rv_susp_task)
            .await
            .expect("revert finishes after suspend")
            .expect("revert join");
    assert_eq!(
        susp_st, 403,
        "revert overlapping a committed suspension must be refused with 403: {susp_body}"
    );
    let susp_tr_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_ownership_transition WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(susp_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    let susp_notif_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_ownership_transition_notification WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(susp_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    let susp_audit_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_AGENT_REVERTED_TO_PERSONAL)
    .bind(susp_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        susp_tr_rows, 0,
        "0 transition rows after overlapping suspend"
    );
    assert_eq!(
        susp_notif_rows, 0,
        "0 notification rows after overlapping suspend"
    );
    assert_eq!(
        count_transition_outbox_for_agent(&su, ws, susp_agent).await,
        0,
        "0 outbox deliveries after overlapping suspend"
    );
    assert_eq!(susp_audit_rows, 0, "0 audit rows after overlapping suspend");

    // 3b. Overlapping guest demotion vs transfer-to-team:
    //     `change_workspace_role_in_tx(..., WorkspaceRole::Guest)` holds uncommitted while
    //     HTTP transfer enters and blocks on `workspace_membership` FOR SHARE.
    //     When guest demotion commits first -> transfer is refused (403) with 0 records & 0 deliveries.
    let (guest_owner, guest_owner_email) = seed_human(&su, ws, "member", "gstown").await;
    let guest_owner_jwt = login(&http, &base, ws, &guest_owner_email).await;
    let guest_agent = seed_server_personal_agent(&su, ws, guest_owner).await;
    join_channel(&su, ws, ch, guest_agent, "member").await;
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4)",
    )
    .bind(ws)
    .bind(ch)
    .bind(guest_agent)
    .bind(approver)
    .execute(&su)
    .await
    .unwrap();
    promote_agent(
        &http,
        &base,
        ws,
        guest_agent,
        &guest_owner_jwt,
        &admin_jwt,
        json!({}),
    )
    .await;

    let (gst_ready_tx, gst_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (gst_commit_tx, gst_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let gst_pool = app.clone();
    let gst_task = tokio::spawn(async move {
        with_tenant_tx(&gst_pool, ws, move |conn| {
            Box::pin(async move {
                let res =
                    change_workspace_role_in_tx(conn, ws, admin, guest_owner, WorkspaceRole::Guest)
                        .await?;
                assert!(res.is_ok(), "guest demotion must succeed: {res:?}");
                let _ = gst_ready_tx.send(());
                let _ = gst_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    gst_ready_rx
        .await
        .expect("guest demotion tx reached uncommitted hold point");

    let tr_http = http.clone();
    let tr_gst_url = format!("{base}/v1/workspaces/{ws}/agents/{guest_agent}/transfer-to-team");
    let tr_gst_jwt = guest_owner_jwt.clone();
    let tr_gst_task =
        tokio::spawn(async move { post_json(&tr_http, &tr_gst_url, &tr_gst_jwt, json!({})).await });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !tr_gst_task.is_finished(),
        "overlapping transfer-to-team must block on workspace_membership FOR SHARE while guest demotion is uncommitted"
    );

    gst_commit_tx
        .send(())
        .expect("release guest demotion commit");
    tokio::time::timeout(std::time::Duration::from_secs(10), gst_task)
        .await
        .expect("guest demotion finishes")
        .expect("guest demotion join")
        .expect("guest demotion committed");

    let (gst_st, gst_body) = tokio::time::timeout(std::time::Duration::from_secs(10), tr_gst_task)
        .await
        .expect("transfer finishes after guest demotion")
        .expect("transfer join");
    assert_eq!(
        gst_st, 403,
        "transfer overlapping a committed guest demotion must be refused with 403: {gst_body}"
    );
    let gst_tr_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_ownership_transition WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(guest_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    let gst_notif_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_ownership_transition_notification WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(guest_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    let gst_audit_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_AGENT_TRANSFERRED_TO_TEAM)
    .bind(guest_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        gst_tr_rows, 0,
        "0 transition rows after overlapping guest demotion"
    );
    assert_eq!(
        gst_notif_rows, 0,
        "0 notification rows after overlapping guest demotion"
    );
    assert_eq!(
        count_transition_outbox_for_agent(&su, ws, guest_agent).await,
        0,
        "0 outbox deliveries after overlapping guest demotion"
    );
    assert_eq!(
        gst_audit_rows, 0,
        "0 audit rows after overlapping guest demotion"
    );

    // 3c. Valid baseline + session token expiration before/after contrast (`token.expires_at`):
    //     before expiry, an active non-guest co-managing owner succeeds (200) with records & deliveries;
    //     after `token.expires_at` passes, reusing the exact same JWT is refused (401) across
    //     transfer, revert, detach, and notifications list with 0 new records & 0 deliveries.
    let (exp_owner, exp_owner_email) = seed_human(&su, ws, "member", "expown").await;
    let exp_owner_jwt = login(&http, &base, ws, &exp_owner_email).await;
    let exp_ok_tr_agent = seed_server_personal_agent(&su, ws, exp_owner).await;
    let exp_ok_rv_agent = seed_server_personal_agent(&su, ws, exp_owner).await;
    let exp_expired_agent = seed_server_personal_agent(&su, ws, exp_owner).await;
    for a in [exp_ok_tr_agent, exp_ok_rv_agent, exp_expired_agent] {
        promote_agent(&http, &base, ws, a, &exp_owner_jwt, &admin_jwt, json!({})).await;
    }

    // Valid (unexpired) credential succeeds on BOTH transfer-to-team and revert-to-personal, plus inbox read.
    let (st, ok_tr) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{exp_ok_tr_agent}/transfer-to-team"),
        &exp_owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(
        st, 200,
        "valid unexpired credential must succeed on transfer: {ok_tr}"
    );
    assert!(count_transition_outbox_for_agent(&su, ws, exp_ok_tr_agent).await >= 1);
    let (st, ok_rv) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{exp_ok_rv_agent}/revert-to-personal"),
        &exp_owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(
        st, 200,
        "valid unexpired credential must succeed on revert: {ok_rv}"
    );
    assert!(count_transition_outbox_for_agent(&su, ws, exp_ok_rv_agent).await >= 1);
    let (st, _) = get_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agent-ownership-notifications"),
        &exp_owner_jwt,
    )
    .await;
    assert_eq!(st, 200, "unexpired session can read notifications");

    // Expire `exp_owner`'s session token row (`expires_at` in the past).
    sqlx::query(
        "UPDATE token SET expires_at = now() - interval '1 second' \
          WHERE workspace_id = $1 AND actor_member_id = $2",
    )
    .bind(ws)
    .bind(exp_owner)
    .execute(&su)
    .await
    .unwrap();

    for (path, payload) in [
        (
            format!("{base}/v1/workspaces/{ws}/agents/{exp_expired_agent}/transfer-to-team"),
            json!({}),
        ),
        (
            format!("{base}/v1/workspaces/{ws}/agents/{exp_expired_agent}/revert-to-personal"),
            json!({}),
        ),
        (
            format!(
                "{base}/v1/workspaces/{ws}/agents/{exp_expired_agent}/personal-connections/detach"
            ),
            json!({"detachPersonalKey": true}),
        ),
    ] {
        let (st, body) = post_json(&http, &path, &exp_owner_jwt, payload).await;
        assert_eq!(
            st, 401,
            "expired session token must be refused on {path}: {body}"
        );
    }
    let (st, body) = get_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agent-ownership-notifications"),
        &exp_owner_jwt,
    )
    .await;
    assert_eq!(
        st, 401,
        "expired session token must be refused on notifications list: {body}"
    );
    let exp_tr_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_ownership_transition WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(exp_expired_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    let exp_notif_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_ownership_transition_notification WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(exp_expired_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(exp_tr_rows, 0, "0 transition rows after token expiry");
    assert_eq!(exp_notif_rows, 0, "0 notification rows after token expiry");
    assert_eq!(
        count_transition_outbox_for_agent(&su, ws, exp_expired_agent).await,
        0,
        "0 outbox deliveries after token expiry"
    );

    // 3d. Post-revocation check on `rev_agent` (suspended owner refused sequentially too).
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(owner)
        .execute(&su)
        .await
        .unwrap();
    let (st, _) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{rev_agent}/revert-to-personal"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert!(
        st == 401 || st == 403,
        "revoked/suspended co-owner must be refused: got {st}"
    );
    let rev_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_ownership_transition WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(rev_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(rev_rows, 0);

    // 4. Channel private conversion + viewer removal -> notification read re-masks channel name/id!
    sqlx::query("UPDATE channel SET kind = 'private' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(ch)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE membership SET left_at = now() WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(approver)
    .execute(&su)
    .await
    .unwrap();
    let (st, notifs_after_private) = get_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agent-ownership-notifications"),
        &approver_jwt,
    )
    .await;
    assert_eq!(st, 200, "{notifs_after_private}");
    let g_entry = notifs_after_private["notifications"][0]["remainingGrants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["grantId"] == json!(grant_id.to_string()))
        .unwrap();
    assert_eq!(
        g_entry["channelVisible"],
        json!(false),
        "after channel becomes private and viewer leaves, channel name/id must be masked"
    );
    assert_eq!(g_entry["channelId"], Value::Null);
    assert_eq!(g_entry["channelName"], Value::Null);

    // 5. Channel archived -> new message writes = 0 (409 channel_archived).
    let (st, _) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/archive"),
        &admin_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 200);
    let (st, _) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"),
        &admin_jwt,
        json!({"clientMsgId": Uuid::new_v4(), "body": "after archive"}),
    )
    .await;
    assert_eq!(st, 409, "writes to archived channel must be refused");
    let msg_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(msg_count, 0);
}

// ---------------------------------------------------------------------------
// AC5 · AC6 — Cross-workspace RLS isolation
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn ownership_transition_tables_enforce_cross_workspace_rls_isolation() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;

    let ws_a = seed_workspace(&su, "rlsa7787").await;
    let ws_b = seed_workspace(&su, "rlsb7787").await;
    let (admin_a, _) = seed_human(&su, ws_a, "owner", "adma").await;
    let (owner_a, _) = seed_human(&su, ws_a, "member", "owna").await;
    let agent_a = seed_server_personal_agent(&su, ws_a, owner_a).await;

    let prop_id = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            let p = momo_agent::propose_agent_promotion_in_tx(
                conn,
                ws_a,
                agent_a,
                owner_a,
                Some(momo_agent::PromotionDecisionRole::Owner),
                momo_agent::PromotionRetentionInput::default(),
            )
            .await?
            .expect("propose");
            momo_agent::decide_agent_promotion_in_tx(
                conn,
                ws_a,
                agent_a,
                p.proposal_id,
                admin_a,
                Some(momo_agent::PromotionDecisionRole::WorkspaceAdmin),
                momo_agent::PromotionDecisionKind::Approve,
                momo_agent::PromotionRetentionInput::default(),
            )
            .await?
            .expect("approve");
            Ok(p.proposal_id)
        })
    })
    .await
    .unwrap();
    let _ = prop_id;

    let transition_id = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            let out = momo_agent::transfer_agent_to_team_in_tx(
                conn,
                ws_a,
                agent_a,
                owner_a,
                momo_agent::TransferRetentionInput::default(),
                true,
            )
            .await?
            .expect("transfer in ws_a");
            Ok(out.transition_id)
        })
    })
    .await
    .unwrap();

    let (read_tr, read_notif, updated_notif) = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            let t: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM agent_ownership_transition WHERE id = $1",
            )
            .bind(transition_id)
            .fetch_one(&mut *conn)
            .await?;
            let n: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM agent_ownership_transition_notification WHERE transition_id = $1",
            )
            .bind(transition_id)
            .fetch_one(&mut *conn)
            .await?;
            let u = sqlx::query(
                "UPDATE agent_ownership_transition_notification SET read_at = now() WHERE transition_id = $1",
            )
            .bind(transition_id)
            .execute(&mut *conn)
            .await?
            .rows_affected();
            Ok((t, n, u))
        })
    })
    .await
    .unwrap();

    assert_eq!(read_tr, 0, "other workspace must read 0 transition rows");
    assert_eq!(read_notif, 0, "other workspace must read 0 notifications");
    assert_eq!(
        updated_notif, 0,
        "other workspace must update 0 notifications"
    );
}
