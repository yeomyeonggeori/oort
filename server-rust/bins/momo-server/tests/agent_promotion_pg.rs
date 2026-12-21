//! Conformance suite for #7756 (승2 — 개인 에이전트를 팀으로 올리기: 같은 제안에 두 자격으로 동의하기).
//!
//! | test | acceptance | sabotage that turns it red |
//! |---|---|---|
//! | `bootstrap_lockdown_blocks_and_openapi_contract_stay_in_lockstep` | AC6 (offline) | drift lockdown block or drop OpenAPI route/schema |
//! | `feature_switch_off_refuses_promotion_with_zero_writes_and_switch_on_allows` | AC5 | remove `if !state.agent_promotion_enabled` check |
//! | `owner_first_and_admin_first_single_party_reject_and_cross_proposal_replay` | AC1 | drop counterparty check in `evaluate_promotion_decisions` or reuse closed proposal decision |
//! | `sole_admin_owner_requires_two_role_decisions_and_second_admin_blocks_self_approval` | AC2 | weaken `!(has_owner_approval && has_admin_approval)` or drop `active_admin_count != 1` |
//! | `connections_detach_by_default_retain_only_owner_pays_confirmed_and_block_team_app_reads` | AC3 · AC4 | keep unselected connection, skip `owner_pays_confirmed`, drop `blocks_personal_app_reads_while_team_in_tx`, or alter channel grants |
//! | `promotion_tables_enforce_cross_workspace_rls_isolation` | AC6 | drop FORCE RLS or `ws_isolation` policy |

mod common;

use chrono::{DateTime, Utc};
use common::{
    login, serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD,
};
use momo_agent::{
    load_app_tool_grants_for_agent_in_tx, AUDIT_ACTION_AGENT_PROMOTION_PROMOTED,
    CODE_ACTING_ROLE_REQUIRED, CODE_OWNER_ONLY_CONNECTION_SELECTION,
    CODE_OWNER_PAYS_CONFIRMATION_REQUIRED, CODE_PROMOTION_PROPOSAL_CLOSED,
    CODE_SECOND_ADMIN_REQUIRED,
};
use momo_db::sqlx;
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_server::AppState;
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
        let begin = "-- BEGIN agent-promotion-lockdown";
        let end = "-- END agent-promotion-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        text[text.find(begin).unwrap()..text.find(end).unwrap() + end.len()].to_string()
    };

    let mig = extract("server/Migrations/295_agent_promotion.sql");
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
        "server-rust/bins/momo-notifier/tests/lockdown_tables.d/agent-promotion-lockdown.txt",
    ))
    .expect("read lockdown spec");
    for needle in [
        "agent_promotion_proposal",
        "agent_promotion_decision",
        "allow agent_promotion_proposal momo_app SELECT,INSERT,UPDATE",
        "allow agent_promotion_proposal momo_worker SELECT",
        "allow agent_promotion_decision momo_app SELECT,INSERT,UPDATE",
    ] {
        assert!(spec.contains(needle), "lockdown spec missing `{needle}`");
    }

    let openapi =
        std::fs::read_to_string(root.join("docs/api/openapi.yaml")).expect("read openapi");
    for needle in [
        "/v1/workspaces/{workspaceId}/agents/{agentId}/promotion-proposals:",
        "operationId: createAgentPromotionProposal",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/promotion-proposals/{proposalId}/decisions:",
        "operationId: decideAgentPromotionProposal",
        "CreateAgentPromotionProposalRequest:",
        "DecideAgentPromotionRequest:",
        "AgentPromotionProposalResponse:",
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
    let email = format!("{handle}@promo7756.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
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

async fn seed_channel(su: &PgPool, ws: Uuid, created_by: Uuid, name: &str) -> Uuid {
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

async fn seed_personal_sub_agent(
    su: &PgPool,
    ws: Uuid,
    owner: Uuid,
    harness: &str,
    with_connector_app: bool,
) -> Uuid {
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
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            invocation_scope, subscription_harness, personal_agent, \
                            connector_owner_human_id, classification, classification_status, \
                            classification_source, registered_by_member_id, classified_at) \
         VALUES ($1, $2, 'hosted-agent', 'https://personal.invalid/v1', $3, \
                 'owner_only', $4, true, $5, 'personal', 'classified', \
                 'self_registration', $3, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .bind(harness)
    .bind(with_connector_app.then_some(owner))
    .execute(su)
    .await
    .expect("seed personal subscription agent");
    id
}

async fn seed_personal_key_agent(
    su: &PgPool,
    ws: Uuid,
    owner: Uuid,
    with_connector_app: bool,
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
    .bind(with_connector_app.then_some(owner))
    .execute(su)
    .await
    .expect("seed personal key agent");
    (id, link_id)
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
    let digest = format!("sha256:{}", "b".repeat(64));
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
        "INSERT INTO plugin_grant (workspace_id, member_id, plugin_id, scope, granted_by, granted_audit_id) \
         VALUES ($1, $2, 'gmail', 'gmail:read', $2, $3) RETURNING id",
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
         VALUES ($1, $2, $3, 'gmail', 'gmail:read', 'search', '1.0.0', $4, 'read', 'read_only')",
    )
    .bind(grant_id)
    .bind(ws)
    .bind(member)
    .bind(&digest)
    .execute(su)
    .await
    .expect("seed plugin_capability_projection");
    grant_id
}

async fn start_server(app: PgPool, promotion_enabled: bool) -> String {
    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_owned(),
        DEFAULT_REALTIME_URL.to_owned(),
    )
    .with_agent_promotion_enabled(promotion_enabled);
    serve_state_with_connect_info(state).await
}

async fn post_json(http: &reqwest::Client, url: &str, jwt: &str, body: Value) -> (u16, Value) {
    let resp = http
        .post(url)
        .bearer_auth(jwt)
        .json(&body)
        .send()
        .await
        .expect("http post");
    let status = resp.status().as_u16();
    if status == 200 || status == 201 {
        assert_eq!(resp.headers()["cache-control"], "no-store");
    }
    let val = resp.json().await.unwrap_or(Value::Null);
    (status, val)
}

async fn agent_state(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
) -> (Option<String>, Option<Uuid>, bool, Option<Uuid>) {
    sqlx::query_as(
        "SELECT classification, co_managing_owner_id, personal_agent, connector_owner_human_id \
           FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("read agent state")
}

// ---------------------------------------------------------------------------
// AC5 — Default-off switch refuses promotion (0 writes) vs switch-on succeeds
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn feature_switch_off_refuses_promotion_with_zero_writes_and_switch_on_allows() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "sw").await;
    let (owner, owner_email) = seed_human(&su, ws, "member", "owner").await;
    let (_admin, admin_email) = seed_human(&su, ws, "admin", "admin").await;
    let agent = seed_personal_sub_agent(&su, ws, owner, "claude_code", false).await;

    let base_off = start_server(app.clone(), false).await;
    let base_on = start_server(app.clone(), true).await;
    let http = reqwest::Client::new();
    let owner_jwt = login(&http, &base_off, ws, &owner_email).await;
    let admin_jwt = login(&http, &base_on, ws, &admin_email).await;

    // Switch OFF -> 404, 0 proposals, classification unchanged
    let (st, _) = post_json(
        &http,
        &format!("{base_off}/v1/workspaces/{ws}/agents/{agent}/promotion-proposals"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 404);
    let prop_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent_promotion_proposal WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(prop_count, 0);
    assert_eq!(
        agent_state(&su, ws, agent).await.0.as_deref(),
        Some("personal")
    );

    // Switch ON -> 201 + 200 -> promoted
    let (st, p) = post_json(
        &http,
        &format!("{base_on}/v1/workspaces/{ws}/agents/{agent}/promotion-proposals"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "{p}");
    let prop_id = p["proposalId"].as_str().unwrap();
    let (st, d) = post_json(
        &http,
        &format!(
            "{base_on}/v1/workspaces/{ws}/agents/{agent}/promotion-proposals/{prop_id}/decisions"
        ),
        &admin_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{d}");
    assert_eq!(d["promoted"], json!(true));
    assert_eq!(agent_state(&su, ws, agent).await.0.as_deref(), Some("team"));
}

// ---------------------------------------------------------------------------
// AC1 — Owner-first & Admin-first, single-party / reject / cross-proposal = 0 changes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn owner_first_and_admin_first_single_party_reject_and_cross_proposal_replay() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "order").await;
    let other_ws = seed_workspace(&su, "other").await;
    let (owner, owner_email) = seed_human(&su, ws, "member", "owner").await;
    let (_admin, admin_email) = seed_human(&su, ws, "admin", "admin").await;
    let (_member, member_email) = seed_human(&su, ws, "member", "plain").await;
    let (_guest, guest_email) = seed_human(&su, ws, "guest", "guest").await;
    let (_other_admin, other_admin_email) = seed_human(&su, other_ws, "admin", "oadm").await;

    let agent_a = seed_personal_sub_agent(&su, ws, owner, "claude_code", true).await;
    let agent_b = seed_personal_sub_agent(&su, ws, owner, "codex", true).await;

    let base = start_server(app, true).await;
    let http = reqwest::Client::new();
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let member_jwt = login(&http, &base, ws, &member_email).await;
    let guest_jwt = login(&http, &base, ws, &guest_email).await;
    let other_admin_jwt = login(&http, &base, other_ws, &other_admin_email).await;

    // Negative callers refused with 0 changes
    for jwt in [&member_jwt, &guest_jwt, &other_admin_jwt] {
        let (st, _) = post_json(
            &http,
            &format!("{base}/v1/workspaces/{ws}/agents/{agent_a}/promotion-proposals"),
            jwt,
            json!({}),
        )
        .await;
        assert_eq!(st, 403);
    }

    // 1. Owner proposes P1 -> single party: 0 classification/connection changes
    let (st, p1) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent_a}/promotion-proposals"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "{p1}");
    assert_eq!(p1["status"], json!("pending"));
    assert_eq!(p1["promoted"], json!(false));
    assert_eq!(
        agent_state(&su, ws, agent_a).await,
        (Some("personal".into()), None, true, Some(owner))
    );

    // 2. Admin rejects P1 -> 0 classification/connection changes, P1 is closed
    let p1_id = p1["proposalId"].as_str().unwrap();
    let (st, rej) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_a}/promotion-proposals/{p1_id}/decisions"
        ),
        &admin_jwt,
        json!({"decision": "reject"}),
    )
    .await;
    assert_eq!(st, 200, "{rej}");
    assert_eq!(rej["status"], json!("rejected"));
    assert_eq!(rej["promoted"], json!(false));
    assert_eq!(
        agent_state(&su, ws, agent_a).await,
        (Some("personal".into()), None, true, Some(owner))
    );

    let (st, closed) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_a}/promotion-proposals/{p1_id}/decisions"
        ),
        &admin_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 409);
    assert_eq!(
        closed["error"]["code"],
        json!(CODE_PROMOTION_PROPOSAL_CLOSED)
    );

    // 3. Admin creates P2 (admin-first): P1's owner approval does NOT carry over -> still pending!
    let (st, p2) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent_a}/promotion-proposals"),
        &admin_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "{p2}");
    assert_eq!(p2["status"], json!("pending"));
    assert_eq!(p2["promoted"], json!(false));
    assert_eq!(
        agent_state(&su, ws, agent_a).await,
        (Some("personal".into()), None, true, Some(owner))
    );

    // Cross-agent proposal ID replay -> 404
    let p2_id = p2["proposalId"].as_str().unwrap();
    let (st, _) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_b}/promotion-proposals/{p2_id}/decisions"
        ),
        &owner_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 404);

    // Owner approves P2 -> promoted once, member_id unchanged, co_managing_owner_id = owner
    let (st, done_a) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_a}/promotion-proposals/{p2_id}/decisions"
        ),
        &owner_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{done_a}");
    assert_eq!(done_a["promoted"], json!(true));
    assert_eq!(done_a["promotedNow"], json!(true));
    assert_eq!(done_a["agentId"], json!(agent_a.to_string()));
    assert_eq!(done_a["coManagingOwnerId"], json!(owner.to_string()));
    assert_eq!(
        agent_state(&su, ws, agent_a).await,
        (Some("team".into()), Some(owner), false, None)
    );

    // Idempotent repeat does not write a second promotion audit
    let (st, repeat_a) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_a}/promotion-proposals/{p2_id}/decisions"
        ),
        &owner_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{repeat_a}");
    assert_eq!(repeat_a["promotedNow"], json!(false));
    let promoted_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND target_id = $2 AND action = $3",
    )
    .bind(ws)
    .bind(agent_a)
    .bind(AUDIT_ACTION_AGENT_PROMOTION_PROMOTED)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(promoted_audits, 1);

    // 4. Owner-first full flow on agent_b
    let (st, pb) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{agent_b}/promotion-proposals"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "{pb}");
    let pb_id = pb["proposalId"].as_str().unwrap();
    let (st, done_b) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_b}/promotion-proposals/{pb_id}/decisions"
        ),
        &admin_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{done_b}");
    assert_eq!(done_b["promoted"], json!(true));
    assert_eq!(
        agent_state(&su, ws, agent_b).await,
        (Some("team".into()), Some(owner), false, None)
    );
}

// ---------------------------------------------------------------------------
// AC2 — Sole admin who is owner must record two role decisions; 2nd admin blocks self-approval
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn sole_admin_owner_requires_two_role_decisions_and_second_admin_blocks_self_approval() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_server(app, true).await;
    let http = reqwest::Client::new();

    // Workspace 1: sole admin IS owner
    let ws1 = seed_workspace(&su, "sole").await;
    let (sole, sole_email) = seed_human(&su, ws1, "owner", "sole").await;
    let agent1 = seed_personal_sub_agent(&su, ws1, sole, "claude_code", false).await;
    let sole_jwt = login(&http, &base, ws1, &sole_email).await;

    // Dual-role holder omitting actingRole -> 400 acting_role_required
    let (st, err) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws1}/agents/{agent1}/promotion-proposals"),
        &sole_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 400);
    assert_eq!(err["error"]["code"], json!(CODE_ACTING_ROLE_REQUIRED));

    // Decision #1 as owner -> pending, classification still personal!
    let (st, p1) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws1}/agents/{agent1}/promotion-proposals"),
        &sole_jwt,
        json!({"actingRole": "owner"}),
    )
    .await;
    assert_eq!(st, 201, "{p1}");
    assert_eq!(p1["status"], json!("pending"));
    assert_eq!(p1["promoted"], json!(false));
    assert_eq!(p1["decisions"].as_array().unwrap().len(), 1);
    assert_eq!(
        agent_state(&su, ws1, agent1).await.0.as_deref(),
        Some("personal")
    );

    // Repeating same role -> still pending!
    let p1_id = p1["proposalId"].as_str().unwrap();
    let (st, dup) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws1}/agents/{agent1}/promotion-proposals/{p1_id}/decisions"
        ),
        &sole_jwt,
        json!({"actingRole": "owner", "decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{dup}");
    assert_eq!(dup["promoted"], json!(false));
    assert_eq!(dup["decisions"].as_array().unwrap().len(), 1);

    // Decision #2 as workspace_admin -> promoted once with 2 decision records!
    let (st, done) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws1}/agents/{agent1}/promotion-proposals/{p1_id}/decisions"
        ),
        &sole_jwt,
        json!({"actingRole": "workspace_admin", "decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{done}");
    assert_eq!(done["promoted"], json!(true));
    assert_eq!(done["soleAdminSelfPromotion"], json!(true));
    assert_eq!(done["decisions"].as_array().unwrap().len(), 2);
    assert_eq!(
        agent_state(&su, ws1, agent1).await.0.as_deref(),
        Some("team")
    );

    // Workspace 2: TWO active admins (admin1 == owner, admin2) -> admin1 cannot self-approve
    let ws2 = seed_workspace(&su, "two").await;
    let (admin1, admin1_email) = seed_human(&su, ws2, "owner", "adm1").await;
    let (_admin2, admin2_email) = seed_human(&su, ws2, "admin", "adm2").await;
    let agent2 = seed_personal_sub_agent(&su, ws2, admin1, "claude_code", false).await;
    let admin1_jwt = login(&http, &base, ws2, &admin1_email).await;
    let admin2_jwt = login(&http, &base, ws2, &admin2_email).await;

    let (st, p2) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws2}/agents/{agent2}/promotion-proposals"),
        &admin1_jwt,
        json!({"actingRole": "owner"}),
    )
    .await;
    assert_eq!(st, 201, "{p2}");
    let p2_id = p2["proposalId"].as_str().unwrap();

    let (st, blocked) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws2}/agents/{agent2}/promotion-proposals/{p2_id}/decisions"
        ),
        &admin1_jwt,
        json!({"actingRole": "workspace_admin", "decision": "approve"}),
    )
    .await;
    assert_eq!(st, 403, "{blocked}");
    assert_eq!(blocked["error"]["code"], json!(CODE_SECOND_ADMIN_REQUIRED));
    assert_eq!(
        agent_state(&su, ws2, agent2).await.0.as_deref(),
        Some("personal")
    );

    let (st, done2) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws2}/agents/{agent2}/promotion-proposals/{p2_id}/decisions"
        ),
        &admin2_jwt,
        json!({"actingRole": "workspace_admin", "decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{done2}");
    assert_eq!(done2["promoted"], json!(true));
    assert_eq!(done2["soleAdminSelfPromotion"], json!(false));
}

// ---------------------------------------------------------------------------
// AC3 & AC4 — 3 personal connections (detach vs owner-pays retention, owner rows untouched),
//             team personal app reads = 0 for owner & teammate, channel grants preserved
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn connections_detach_by_default_retain_only_owner_pays_confirmed_and_block_team_app_reads() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "conn").await;
    let (owner, owner_email) = seed_human(&su, ws, "member", "owner").await;
    let (owner2, owner2_email) = seed_human(&su, ws, "member", "owner2").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "admin").await;
    let (teammate, _) = seed_human(&su, ws, "member", "mate").await;

    let ch_live = seed_channel(&su, ws, admin, "live-ch").await;
    let ch_revoked = seed_channel(&su, ws, admin, "rev-ch").await;

    let owner_app_grant = seed_owner_personal_app_grant(&su, ws, owner).await;
    let _teammate_app_grant = seed_owner_personal_app_grant(&su, ws, teammate).await;

    // Subscription + app agents for detach vs retain tests
    let sub_detach = seed_personal_sub_agent(&su, ws, owner, "claude_code", true).await;
    let sub_keep = seed_personal_sub_agent(&su, ws, owner, "codex", true).await;

    // Seed live + revoked channel read grants on sub_keep before promotion
    let live_grant_id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4) RETURNING id",
    )
    .bind(ws)
    .bind(ch_live)
    .bind(sub_keep)
    .bind(admin)
    .fetch_one(&su)
    .await
    .unwrap();
    let live_approved_before: DateTime<Utc> =
        sqlx::query_scalar("SELECT approved_at FROM agent_channel_read_grant WHERE id = $1")
            .bind(live_grant_id)
            .fetch_one(&su)
            .await
            .unwrap();

    let revoked_grant_id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4) RETURNING id",
    )
    .bind(ws)
    .bind(ch_revoked)
    .bind(sub_keep)
    .bind(admin)
    .fetch_one(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE agent_channel_read_grant SET revoked_by_member_id = $2, revoked_at = now() WHERE id = $1",
    )
    .bind(revoked_grant_id)
    .bind(admin)
    .execute(&su)
    .await
    .unwrap();

    // Positive control BEFORE promotion: personal agent can read owner's personal app grant
    let pre_grants = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(
            async move { load_app_tool_grants_for_agent_in_tx(conn, ws, sub_keep, owner).await },
        )
    })
    .await
    .unwrap();
    assert_eq!(
        pre_grants.len(),
        1,
        "before promotion personal agent sees owner's app grant"
    );

    // Personal key agents (one detached, one retained)
    let (key_detach, key_detach_link) = seed_personal_key_agent(&su, ws, owner, true).await;
    let (key_keep, key_keep_link) = seed_personal_key_agent(&su, ws, owner2, false).await;

    let base = start_server(app, true).await;
    let http = reqwest::Client::new();
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let owner2_jwt = login(&http, &base, ws, &owner2_email).await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;

    // Admin trying to keep owner's connections -> 403 owner_only_connection_selection
    let (st, err) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_detach}/promotion-proposals"),
        &admin_jwt,
        json!({"keepPersonalSubscription": true, "ownerPaysConfirmed": true}),
    )
    .await;
    assert_eq!(st, 403);
    assert_eq!(
        err["error"]["code"],
        json!(CODE_OWNER_ONLY_CONNECTION_SELECTION)
    );

    // Owner trying to keep WITHOUT ownerPaysConfirmed -> 400 owner_pays_confirmation_required
    let (st, err) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_detach}/promotion-proposals"),
        &owner_jwt,
        json!({"keepPersonalSubscription": true, "ownerPaysConfirmed": false}),
    )
    .await;
    assert_eq!(st, 400);
    assert_eq!(
        err["error"]["code"],
        json!(CODE_OWNER_PAYS_CONFIRMATION_REQUIRED)
    );

    // A. Default detach (sub + app): both detached, owner's plugin_grant untouched
    let (st, p) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_detach}/promotion-proposals"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "{p}");
    let pid = p["proposalId"].as_str().unwrap();
    let (st, done) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{sub_detach}/promotion-proposals/{pid}/decisions"
        ),
        &admin_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{done}");
    assert_eq!(
        done["connections"]["personalSubscription"],
        json!("detached")
    );
    assert_eq!(done["connections"]["personalApp"], json!("detached"));
    assert_eq!(
        agent_state(&su, ws, sub_detach).await,
        (Some("team".into()), Some(owner), false, None)
    );

    // B. Owner-pays confirmed keep (sub + app): sub retained, app retained_suspended -> 0 reads for owner & teammate!
    let (st, p) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_keep}/promotion-proposals"),
        &owner_jwt,
        json!({"keepPersonalSubscription": true, "keepPersonalApp": true, "ownerPaysConfirmed": true}),
    )
    .await;
    assert_eq!(st, 201, "{p}");
    let pid = p["proposalId"].as_str().unwrap();
    let (st, done) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{sub_keep}/promotion-proposals/{pid}/decisions"),
        &admin_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{done}");
    assert_eq!(
        done["connections"]["personalSubscription"],
        json!("retained")
    );
    assert_eq!(
        done["connections"]["personalApp"],
        json!("retained_suspended")
    );
    assert_eq!(done["connections"]["ownerPaysConfirmed"], json!(true));

    // AC4: Retained personal app reads while team = 0 for BOTH owner and teammate!
    let owner_reads = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(
            async move { load_app_tool_grants_for_agent_in_tx(conn, ws, sub_keep, owner).await },
        )
    })
    .await
    .unwrap();
    let teammate_reads = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(
            async move { load_app_tool_grants_for_agent_in_tx(conn, ws, sub_keep, teammate).await },
        )
    })
    .await
    .unwrap();
    assert_eq!(
        owner_reads.len(),
        0,
        "owner reading retained personal app while team must be 0"
    );
    assert_eq!(
        teammate_reads.len(),
        0,
        "teammate reading retained personal app while team must be 0"
    );

    // Owner's original plugin_grant row is preserved untouched!
    let grant_status: String =
        sqlx::query_scalar("SELECT status FROM plugin_grant WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(owner_app_grant)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(grant_status, "active");

    // AC4: Live channel grants (count, tier, approved_at) preserved; revoked grant stays revoked!
    let live_rows: Vec<(Uuid, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, tier, approved_at FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL",
    )
    .bind(ws)
    .bind(sub_keep)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(live_rows.len(), 1);
    assert_eq!(
        live_rows[0],
        (
            live_grant_id,
            "since_approved".to_string(),
            live_approved_before
        )
    );
    let revoked_still_revoked: bool = sqlx::query_scalar(
        "SELECT revoked_at IS NOT NULL FROM agent_channel_read_grant WHERE id = $1",
    )
    .bind(revoked_grant_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        revoked_still_revoked,
        "revoked channel grant must stay revoked"
    );

    // C1. Personal key detached by default: read_owner_key_for_agent = None, owner's personal_provider_link intact!
    let (st, p) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_detach}/promotion-proposals"),
        &owner_jwt,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "{p}");
    let pid = p["proposalId"].as_str().unwrap();
    let (st, done) = post_json(
        &http,
        &format!(
            "{base}/v1/workspaces/{ws}/agents/{key_detach}/promotion-proposals/{pid}/decisions"
        ),
        &admin_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{done}");
    assert_eq!(done["connections"]["personalKey"], json!("detached"));
    let worker = momo_test_support::momo_worker_pool().await;
    let detached_key = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move { momo_settings::read_owner_key_for_agent(conn, ws, key_detach).await })
    })
    .await
    .unwrap();
    assert!(
        detached_key.is_none(),
        "detached personal key must not resolve for agent"
    );
    let link_still_active: bool =
        sqlx::query_scalar("SELECT revoked_at IS NULL FROM personal_provider_link WHERE id = $1")
            .bind(key_detach_link)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(
        link_still_active,
        "owner's original personal_provider_link must not be deleted or revoked"
    );

    // C2. Personal key retained with ownerPaysConfirmed = true: resolves for THIS promoted agent only!
    let (st, p) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_keep}/promotion-proposals"),
        &owner2_jwt,
        json!({"keepPersonalKey": true, "ownerPaysConfirmed": true}),
    )
    .await;
    assert_eq!(st, 201, "{p}");
    let pid = p["proposalId"].as_str().unwrap();
    let (st, done) = post_json(
        &http,
        &format!("{base}/v1/workspaces/{ws}/agents/{key_keep}/promotion-proposals/{pid}/decisions"),
        &admin_jwt,
        json!({"decision": "approve"}),
    )
    .await;
    assert_eq!(st, 200, "{done}");
    assert_eq!(done["connections"]["personalKey"], json!("retained"));
    let retained_key = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move { momo_settings::read_owner_key_for_agent(conn, ws, key_keep).await })
    })
    .await
    .unwrap();
    assert_eq!(retained_key.map(|k| k.link_id), Some(key_keep_link));
}

// ---------------------------------------------------------------------------
// AC6 — Cross-workspace RLS isolation (0 reads / 0 writes from another workspace session)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn promotion_tables_enforce_cross_workspace_rls_isolation() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws_a = seed_workspace(&su, "rlsa").await;
    let ws_b = seed_workspace(&su, "rlsb").await;
    let (owner_a, _) = seed_human(&su, ws_a, "member", "own-a").await;
    let agent_a = seed_personal_sub_agent(&su, ws_a, owner_a, "claude_code", false).await;

    let proposal_id = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            let outcome = momo_agent::propose_agent_promotion_in_tx(
                conn,
                ws_a,
                agent_a,
                owner_a,
                Some(momo_agent::PromotionDecisionRole::Owner),
                momo_agent::PromotionRetentionInput::default(),
            )
            .await?
            .expect("proposal created in ws_a");
            Ok(outcome.proposal_id)
        })
    })
    .await
    .expect("ws_a tx");

    let (read_props, read_decs, updated_props) = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            let p: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM agent_promotion_proposal WHERE id = $1",
            )
            .bind(proposal_id)
            .fetch_one(&mut *conn)
            .await?;
            let d: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM agent_promotion_decision WHERE proposal_id = $1",
            )
            .bind(proposal_id)
            .fetch_one(&mut *conn)
            .await?;
            let u = sqlx::query(
                "UPDATE agent_promotion_proposal SET status = 'rejected', settled_at = now() WHERE id = $1",
            )
            .bind(proposal_id)
            .execute(&mut *conn)
            .await?
            .rows_affected();
            Ok((p, d, u))
        })
    })
    .await
    .expect("ws_b tx");

    assert_eq!(
        read_props, 0,
        "other workspace must read 0 promotion proposals"
    );
    assert_eq!(
        read_decs, 0,
        "other workspace must read 0 promotion decisions"
    );
    assert_eq!(
        updated_props, 0,
        "other workspace must update 0 promotion proposals"
    );
}
