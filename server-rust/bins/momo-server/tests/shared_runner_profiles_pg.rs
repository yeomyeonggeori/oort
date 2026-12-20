//! #7791 (ADR-0228 D2 · 로8 · ADR-0229 R04 · R08 · R73) — 공동 실행기 개인 프로필 생성 · 읽기 · 수정 · 주인 전용 호출 · 경합 · RLS 시험.
//!
//! | test | AC | sabotage that turns it red |
//! |---|---|---|
//! | `static_openapi_migration_and_inventory_contract_hold` | AC 5 · 6 · 7 | remove paths/schemas from OpenAPI, FORCE RLS/lockdown from migration 305, or entries from route/identity inventories |
//! | `slice1_creation_eligibility_idempotency_and_refusals` (`#[ignore]`) | AC 1 · 7 | drop switch check, `caller_can_create_profile`, `FOR UPDATE` idempotency, or `deny_unknown_fields` |
//! | `slice2_read_owner_isolation_and_allowed_model_enforcement` (`#[ignore]`) | AC 2 | drop `caller_owns_profile`, roster model redaction, or `shared_runner_model_is_allowed` on create/update |
//! | `slice3_owner_only_call_zero_code_zero_app_volume_races_and_rls` (`#[ignore]`) | AC 3 · 4 · 6 | drop `teammate_call::server`, personal app grant block, `FOR UPDATE` revocation serialization, archive/private check, or FORCE RLS |

mod common;

use common::{
    login, serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD,
};
use momo_agent::{
    load_app_tool_grants_for_agent_in_tx, load_shared_runner_workspace_policy_in_tx,
    shared_runner_model_is_allowed, shared_runner_tool_allowed,
    teammate_call::server::{queued_call_in_tx, Call},
};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, PgPool};
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, RateLimitConfig, SettingsConfig,
};
use momo_server::routes::shared_runner_profiles::{
    AUDIT_ACTION_PROFILE_CREATED, AUDIT_ACTION_PROFILE_UPDATED, CODE_CREATOR_REQUIRED,
    CODE_MODEL_NOT_ALLOWED, CODE_PERSONAL_APPS_FORBIDDEN, CODE_PROFILES_DISABLED,
    CODE_PROFILE_EXISTS, CODE_TOOLS_FORBIDDEN,
};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool, test_lock,
};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

#[test]
fn static_openapi_migration_and_inventory_contract_hold() {
    let spec = include_str!("../../../../docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspace}/shared-runner/profiles:",
        "/v1/workspaces/{workspace}/shared-runner/profiles/{agent}:",
        "createSharedRunnerProfile",
        "getSharedRunnerProfile",
        "updateSharedRunnerProfile",
        "CreateSharedRunnerProfileRequest:",
        "UpdateSharedRunnerProfileRequest:",
        "SharedRunnerProfileDto:",
        "SharedRunnerProfileResponse:",
    ] {
        assert!(spec.contains(needle), "missing {needle} in openapi.yaml");
    }
    let mig = include_str!("../../../../server/Migrations/305_shared_runner_profile.sql");
    for needle in [
        "ENABLE ROW LEVEL SECURITY",
        "FORCE ROW LEVEL SECURITY",
        "ws_isolation",
        "shared_runner_profile_owner_self_ck",
        "BEGIN shared-runner-profile-lockdown",
    ] {
        assert!(mig.contains(needle), "missing {needle} in migration 305");
    }
    let routes = include_str!("../route_inventory.tsv");
    for needle in [
        "POST\t/v1/workspaces/{ws}/shared-runner/profiles\troutes::shared_runner_profiles::create_profile",
        "GET\t/v1/workspaces/{ws}/shared-runner/profiles/{agent}\troutes::shared_runner_profiles::get_profile",
        "PATCH\t/v1/workspaces/{ws}/shared-runner/profiles/{agent}\troutes::shared_runner_profiles::update_profile",
    ] {
        assert!(routes.contains(needle), "missing {needle} in route_inventory.tsv");
    }
    let doors = include_str!("../agent_identity_doors/agents_and_runs.tsv");
    assert!(
        doors.contains("GET /v1/workspaces/{ws}/shared-runner/profiles/{agent}"),
        "missing get_profile in agent_identity_doors"
    );
}

async fn seed_ws(su: &PgPool, tag: &str) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("srp-{tag}-{}", &id.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&slug)
        .bind(format!("WS {tag}"))
        .execute(su)
        .await
        .expect("seed ws");
    id
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, status: &str, name: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let email = format!("{id}@srp.test");
    let handle = format!("u{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', $3::member_status, $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(status)
    .bind(name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed member");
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
    .expect("seed wm");
    (id, email)
}

async fn seed_agent_bearer(su: &PgPool, ws: Uuid, owner: Uuid) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("ag{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'Seed Agent', $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed agent wm");
    let raw = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), ARRAY['messages:read'], 'srp')",
    )
    .bind(ws)
    .bind(id)
    .bind(&raw)
    .execute(su)
    .await
    .expect("seed agent bearer");
    (id, raw)
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, name: &str, creator: Uuid) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(ch)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(creator)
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

async fn req_json(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    bearer: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = http.request(method, url).bearer_auth(bearer);
    if let Some(payload) = body {
        builder = builder.json(&payload);
    }
    let resp = builder.send().await.expect("http request");
    let status = resp.status();
    let json_body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, json_body)
}

fn state_for(app: PgPool, enabled: bool, runner_models: Vec<String>, op_email: &str) -> AppState {
    AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_shared_runner_profiles_enabled(enabled)
    .with_shared_runner_allowed_models(runner_models)
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "shared-runner-profiles-gw-val".to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_rate_limit(RateLimitConfig {
        per_ip_limit: 0,
        claim_per_ip_limit: 0,
        ..Default::default()
    })
    .with_settings(SettingsConfig {
        platform_admin_emails: vec![op_email.to_ascii_lowercase()],
        environment: "local".to_string(),
        ..SettingsConfig::default()
    })
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with migration 305"]
async fn slice1_creation_eligibility_idempotency_and_refusals() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_ws(&su, "s1a").await;
    let ws_b = seed_ws(&su, "s1b").await;
    let (owner_a, owner_email) = seed_human(&su, ws_a, "owner", "active", "Owner A").await;
    let (ch_admin, ch_admin_email) = seed_human(&su, ws_a, "member", "active", "ChAdmin A").await;
    let (member_a, member_a_email) = seed_human(&su, ws_a, "member", "active", "Member A").await;
    let (member_revoked, member_revoked_email) =
        seed_human(&su, ws_a, "member", "active", "Member Revoked").await;
    let (member_guest, member_guest_email) =
        seed_human(&su, ws_a, "member", "active", "Member Guest").await;
    let (member_susp, member_susp_email) =
        seed_human(&su, ws_a, "member", "active", "Member Susp").await;
    let (_guest_a, guest_email) = seed_human(&su, ws_a, "guest", "active", "Guest A").await;
    let (_pure_op, op_email) = seed_human(&su, ws_a, "member", "active", "Pure Op").await;
    let (_member_b, member_b_email) = seed_human(&su, ws_b, "member", "active", "Member B").await;
    let (_seed_ag, agent_bearer) = seed_agent_bearer(&su, ws_a, owner_a).await;

    let ch_a = seed_channel(&su, ws_a, "public", "srp-s1", owner_a).await;
    join_channel(&su, ws_a, ch_a, ch_admin, "admin").await;

    let http = reqwest::Client::new();

    // 1. Switch OFF: even designated creator gets 409 shared_runner_profiles_disabled, 0 writes.
    let base_off =
        serve_state_with_connect_info(state_for(app.clone(), false, vec![], &op_email)).await;
    let owner_tok_off = login(&http, &base_off, ws_a, &owner_email).await;
    let member_a_tok_off = login(&http, &base_off, ws_a, &member_a_email).await;
    let (st_des, _) = req_json(
        &http,
        Method::PUT,
        &format!("{base_off}/v1/workspaces/{ws_a}/shared-runner/profile-creators/{member_a}"),
        &owner_tok_off,
        None,
    )
    .await;
    assert_eq!(st_des, StatusCode::OK);
    let create_body = json!({
        "displayName": "Alice Runner",
        "handle": "alice-runner",
        "instructions": "Summarize my notes privately.",
        "model": "gpt-5.6-luna",
        "idempotencyKey": "srp-s1-alice"
    });
    let (st_off, body_off) = req_json(
        &http,
        Method::POST,
        &format!("{base_off}/v1/workspaces/{ws_a}/shared-runner/profiles"),
        &member_a_tok_off,
        Some(create_body.clone()),
    )
    .await;
    assert_eq!(st_off, StatusCode::CONFLICT);
    assert_eq!(body_off["error"]["code"], CODE_PROFILES_DISABLED);
    let count_off: i64 =
        sqlx::query_scalar("SELECT count(*) FROM shared_runner_profile WHERE workspace_id = $1")
            .bind(ws_a)
            .fetch_one(&su)
            .await
            .expect("count off");
    assert_eq!(count_off, 0);

    // 2. Switch ON: undesignated roles (admin, channel admin, member, guest, agent, pure op, other ws) refused.
    let base = serve_state_with_connect_info(state_for(app, true, vec![], &op_email)).await;
    let owner_tok = login(&http, &base, ws_a, &owner_email).await;
    let ch_admin_tok = login(&http, &base, ws_a, &ch_admin_email).await;
    let member_a_tok = login(&http, &base, ws_a, &member_a_email).await;
    let member_rev_tok = login(&http, &base, ws_a, &member_revoked_email).await;
    let member_guest_tok = login(&http, &base, ws_a, &member_guest_email).await;
    let member_susp_tok = login(&http, &base, ws_a, &member_susp_email).await;
    let guest_tok = login(&http, &base, ws_a, &guest_email).await;
    let op_tok = login(&http, &base, ws_a, &op_email).await;
    let member_b_tok = login(&http, &base, ws_b, &member_b_email).await;

    let create_url = format!("{base}/v1/workspaces/{ws_a}/shared-runner/profiles");
    for denied_tok in [
        &owner_tok,
        &ch_admin_tok,
        &guest_tok,
        &agent_bearer,
        &op_tok,
        &member_b_tok,
    ] {
        let (st, _) = req_json(
            &http,
            Method::POST,
            &create_url,
            denied_tok,
            Some(create_body.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // Proxy creation (naming another owner) rejected at decode (400/422) with 0 rows.
    let (st_proxy, _) = req_json(
        &http,
        Method::POST,
        &create_url,
        &member_a_tok,
        Some(json!({
            "displayName": "Proxy",
            "handle": "proxy-agent",
            "instructions": "x",
            "model": "gpt-5.6-luna",
            "ownerMemberId": owner_a
        })),
    )
    .await;
    assert!(
        st_proxy.is_client_error(),
        "proxy owner must be refused: {st_proxy}"
    );

    // 3. Concurrent duplicate create by designated member_a -> 1 member, 1 profile, 1 audit.
    let (r1, r2) = tokio::join!(
        req_json(
            &http,
            Method::POST,
            &create_url,
            &member_a_tok,
            Some(create_body.clone())
        ),
        req_json(
            &http,
            Method::POST,
            &create_url,
            &member_a_tok,
            Some(create_body.clone())
        ),
    );
    let statuses = [r1.0, r2.0];
    assert!(
        statuses.contains(&StatusCode::CREATED) && statuses.contains(&StatusCode::OK),
        "expected one 201 and one 200, got {statuses:?}"
    );
    let agent_id_1 = r1.1["profile"]["agentMemberId"].as_str().expect("id1");
    let agent_id_2 = r2.1["profile"]["agentMemberId"].as_str().expect("id2");
    assert_eq!(
        agent_id_1, agent_id_2,
        "concurrent duplicate must return same agent"
    );
    let agent_uuid = Uuid::parse_str(agent_id_1).expect("uuid");

    // Sequential duplicate returns 200 created=false; conflicting body returns 409.
    let (st_rep, body_rep) = req_json(
        &http,
        Method::POST,
        &create_url,
        &member_a_tok,
        Some(create_body.clone()),
    )
    .await;
    assert_eq!(st_rep, StatusCode::OK);
    assert_eq!(body_rep["created"], false);
    assert_eq!(body_rep["profile"]["agentMemberId"], agent_id_1);

    let (st_conflict, body_conflict) = req_json(
        &http,
        Method::POST,
        &create_url,
        &member_a_tok,
        Some(json!({
            "displayName": "Second Runner",
            "handle": "second-runner",
            "instructions": "different",
            "model": "gpt-5.6-luna"
        })),
    )
    .await;
    assert_eq!(st_conflict, StatusCode::CONFLICT);
    assert_eq!(body_conflict["error"]["code"], CODE_PROFILE_EXISTS);

    let profile_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM shared_runner_profile WHERE workspace_id = $1")
            .bind(ws_a)
            .fetch_one(&su)
            .await
            .expect("count profiles");
    let created_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws_a)
    .bind(AUDIT_ACTION_PROFILE_CREATED)
    .fetch_one(&su)
    .await
    .expect("count audits");
    let channel_seats: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws_a)
    .bind(agent_uuid)
    .fetch_one(&su)
    .await
    .expect("seats");
    let runs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws_a)
    .bind(agent_uuid)
    .fetch_one(&su)
    .await
    .expect("runs");
    assert_eq!(profile_rows, 1);
    assert_eq!(created_audits, 1);
    assert_eq!(channel_seats, 0, "zero channel memberships on create");
    assert_eq!(runs, 0, "zero runs on create");

    // 4. Designate then revoke / convert to guest / suspend -> 0 created for each.
    for target in [member_revoked, member_guest, member_susp] {
        let (st, _) = req_json(
            &http,
            Method::PUT,
            &format!("{base}/v1/workspaces/{ws_a}/shared-runner/profile-creators/{target}"),
            &owner_tok,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st_rev, _) = req_json(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws_a}/shared-runner/profile-creators/{member_revoked}"),
        &owner_tok,
        None,
    )
    .await;
    assert_eq!(st_rev, StatusCode::OK);
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws_a)
    .bind(member_guest)
    .execute(&su)
    .await
    .expect("convert to guest");
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(ws_a)
        .bind(member_susp)
        .execute(&su)
        .await
        .expect("suspend member");

    for (tok, handle) in [
        (&member_rev_tok, "revoked-agent"),
        (&member_guest_tok, "guest-agent"),
        (&member_susp_tok, "susp-agent"),
    ] {
        let (st, body) = req_json(
            &http,
            Method::POST,
            &create_url,
            tok,
            Some(json!({
                "displayName": handle,
                "handle": handle,
                "instructions": "should fail",
                "model": "gpt-5.6-luna"
            })),
        )
        .await;
        assert!(
            st == StatusCode::FORBIDDEN || st == StatusCode::UNAUTHORIZED,
            "ineligible creator {handle} must be blocked, got {st} {body}"
        );
        if st == StatusCode::FORBIDDEN {
            assert_eq!(body["error"]["code"], CODE_CREATOR_REQUIRED);
        }
    }
    let final_profiles: i64 =
        sqlx::query_scalar("SELECT count(*) FROM shared_runner_profile WHERE workspace_id = $1")
            .bind(ws_a)
            .fetch_one(&su)
            .await
            .expect("final profiles");
    assert_eq!(final_profiles, 1, "revoked/guest/suspended create 0 rows");
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with migration 305"]
async fn slice2_read_owner_isolation_and_allowed_model_enforcement() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_ws(&su, "s2a").await;
    let (owner_a, owner_email) = seed_human(&su, ws_a, "owner", "active", "Admin A").await;
    let (member_a, member_email) = seed_human(&su, ws_a, "member", "active", "Creator A").await;
    let (_teammate, teammate_email) = seed_human(&su, ws_a, "member", "active", "Teammate A").await;
    let (_guest, guest_email) = seed_human(&su, ws_a, "guest", "active", "Guest A").await;
    let (_op, op_email) = seed_human(&su, ws_a, "member", "active", "Op A").await;
    let (_seed_ag, agent_bearer) = seed_agent_bearer(&su, ws_a, owner_a).await;

    let runner_models = vec!["gpt-5.6-luna".to_string(), "gpt-5.6-sol".to_string()];
    let base = serve_state_with_connect_info(state_for(app, true, runner_models, &op_email)).await;
    let http = reqwest::Client::new();

    let admin_tok = login(&http, &base, ws_a, &owner_email).await;
    let creator_tok = login(&http, &base, ws_a, &member_email).await;
    let teammate_tok = login(&http, &base, ws_a, &teammate_email).await;
    let guest_tok = login(&http, &base, ws_a, &guest_email).await;
    let op_tok = login(&http, &base, ws_a, &op_email).await;

    let (st_des, _) = req_json(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws_a}/shared-runner/profile-creators/{member_a}"),
        &admin_tok,
        None,
    )
    .await;
    assert_eq!(st_des, StatusCode::OK);

    // 1. Disallowed model on create is refused (400 shared_runner_model_not_allowed, 0 writes).
    let create_url = format!("{base}/v1/workspaces/{ws_a}/shared-runner/profiles");
    for bad_model in ["unlisted-model", "gpt-5.4", "hermes-agent"] {
        let (st, body) = req_json(
            &http,
            Method::POST,
            &create_url,
            &creator_tok,
            Some(json!({
                "displayName": "Private Bot",
                "handle": "private-bot",
                "instructions": "Top secret owner instructions",
                "model": bad_model
            })),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "bad model {bad_model}");
        assert_eq!(body["error"]["code"], CODE_MODEL_NOT_ALLOWED);
    }

    // 2. Allowed model succeeds.
    let secret_instructions = "Owner private prompt 7791";
    let (st_ok, body_ok) = req_json(
        &http,
        Method::POST,
        &create_url,
        &creator_tok,
        Some(json!({
            "displayName": "Private Bot",
            "handle": "private-bot",
            "instructions": secret_instructions,
            "model": "gpt-5.6-luna"
        })),
    )
    .await;
    assert_eq!(st_ok, StatusCode::CREATED);
    let agent_id = body_ok["profile"]["agentMemberId"]
        .as_str()
        .expect("agent id");
    assert_eq!(body_ok["profile"]["displayName"], "Private Bot");
    assert_eq!(body_ok["profile"]["instructions"], secret_instructions);
    assert_eq!(body_ok["profile"]["ownerMemberId"], member_a.to_string());
    assert_eq!(body_ok["profile"]["model"], "gpt-5.6-luna");
    assert_eq!(
        body_ok["profile"]["allowedModels"],
        json!(["gpt-5.6-luna", "gpt-5.6-sol"])
    );
    assert_eq!(body_ok["profile"]["classification"], "personal");
    assert_eq!(body_ok["profile"]["invocationScope"], "owner_only");
    assert_eq!(body_ok["profile"]["executionPlace"], "shared_runner");
    assert_eq!(body_ok["profile"]["enabledTools"], json!([]));

    // 3. Owner reads match; non-owners (admin, teammate, guest, agent, op) get 0 instructions & 0 model.
    let profile_url = format!("{base}/v1/workspaces/{ws_a}/shared-runner/profiles/{agent_id}");
    let (st_owner_get, body_owner_get) =
        req_json(&http, Method::GET, &profile_url, &creator_tok, None).await;
    assert_eq!(st_owner_get, StatusCode::OK);
    assert_eq!(
        body_owner_get["profile"]["instructions"],
        secret_instructions
    );
    assert_eq!(body_owner_get["profile"]["model"], "gpt-5.6-luna");

    let generic_profile_url = format!("{base}/v1/workspaces/{ws_a}/agents/{agent_id}/profile");
    let allowed_models_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{agent_id}/allowed-models");
    let (st_am, body_am) =
        req_json(&http, Method::GET, &allowed_models_url, &creator_tok, None).await;
    assert_eq!(st_am, StatusCode::OK);
    assert_eq!(
        body_am["allowedAgentModels"],
        json!(["gpt-5.6-luna", "gpt-5.6-sol"])
    );

    for non_owner_tok in [
        &admin_tok,
        &teammate_tok,
        &guest_tok,
        &agent_bearer,
        &op_tok,
    ] {
        for url in [&profile_url, &generic_profile_url, &allowed_models_url] {
            let (st, body) = req_json(&http, Method::GET, url, non_owner_tok, None).await;
            assert!(
                st == StatusCode::FORBIDDEN || st == StatusCode::NOT_FOUND,
                "non-owner must not read {url}: got {st} {body}"
            );
            let raw = body.to_string();
            assert!(
                !raw.contains(secret_instructions),
                "leaked instructions: {raw}"
            );
            assert!(!raw.contains("gpt-5.6-luna"), "leaked model: {raw}");
        }
    }

    // Roster: owner sees model & shared_runner; admin & teammate see 0 model.
    let roster_url = format!("{base}/v1/workspaces/{ws_a}/roster");
    let (_, roster_owner) = req_json(&http, Method::GET, &roster_url, &creator_tok, None).await;
    let owner_row = roster_owner["members"]
        .as_array()
        .expect("members")
        .iter()
        .find(|m| m["id"] == agent_id)
        .expect("agent in owner roster");
    assert_eq!(owner_row["classification"], "personal");
    assert_eq!(owner_row["executionPlace"], "shared_runner");
    assert_eq!(owner_row["callableBy"], "owner_only");
    assert_eq!(owner_row["agentModel"], "gpt-5.6-luna");

    for non_owner_tok in [&admin_tok, &teammate_tok] {
        let (_, roster_other) =
            req_json(&http, Method::GET, &roster_url, non_owner_tok, None).await;
        let row = roster_other["members"]
            .as_array()
            .expect("members")
            .iter()
            .find(|m| m["id"] == agent_id)
            .expect("agent in roster");
        assert!(
            row.get("agentModel").is_none() || row["agentModel"].is_null(),
            "non-owner roster must redact model: {row}"
        );
        assert!(!row.to_string().contains(secret_instructions));
    }

    // 4. Update model enforcement (PATCH & generic PUT): disallowed model & tools refused, allowed model succeeds.
    let (st_non_owner_patch, _) = req_json(
        &http,
        Method::PATCH,
        &profile_url,
        &admin_tok,
        Some(json!({ "model": "gpt-5.6-sol" })),
    )
    .await;
    assert_eq!(st_non_owner_patch, StatusCode::FORBIDDEN);

    let (st_bad_patch, body_bad_patch) = req_json(
        &http,
        Method::PATCH,
        &profile_url,
        &creator_tok,
        Some(json!({ "model": "gpt-5.4" })),
    )
    .await;
    assert_eq!(st_bad_patch, StatusCode::BAD_REQUEST);
    assert_eq!(body_bad_patch["error"]["code"], CODE_MODEL_NOT_ALLOWED);

    let (st_bad_put_model, body_bad_put_model) = req_json(
        &http,
        Method::PUT,
        &generic_profile_url,
        &creator_tok,
        Some(json!({
            "instructions": secret_instructions,
            "modelPref": "gpt-5.4",
            "enabledTools": []
        })),
    )
    .await;
    assert_eq!(st_bad_put_model, StatusCode::BAD_REQUEST);
    assert_eq!(body_bad_put_model["error"]["code"], CODE_MODEL_NOT_ALLOWED);

    let (st_bad_put_tools, body_bad_put_tools) = req_json(
        &http,
        Method::PUT,
        &generic_profile_url,
        &creator_tok,
        Some(json!({
            "instructions": secret_instructions,
            "modelPref": "gpt-5.6-sol",
            "enabledTools": ["work.session.spawn"]
        })),
    )
    .await;
    assert_eq!(st_bad_put_tools, StatusCode::BAD_REQUEST);
    assert_eq!(body_bad_put_tools["error"]["code"], CODE_TOOLS_FORBIDDEN);

    let (st_good_patch, body_good_patch) = req_json(
        &http,
        Method::PATCH,
        &profile_url,
        &creator_tok,
        Some(json!({
            "instructions": "Updated owner instructions",
            "model": "gpt-5.6-sol"
        })),
    )
    .await;
    assert_eq!(st_good_patch, StatusCode::OK);
    assert_eq!(body_good_patch["profile"]["model"], "gpt-5.6-sol");
    assert_eq!(
        body_good_patch["profile"]["instructions"],
        "Updated owner instructions"
    );

    let update_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws_a)
    .bind(AUDIT_ACTION_PROFILE_UPDATED)
    .fetch_one(&su)
    .await
    .expect("update audits");
    assert_eq!(update_audits, 1);
}

async fn wait_for_blocked_by_holder<T>(
    su: &PgPool,
    holder_pid: i32,
    task: &tokio::task::JoinHandle<T>,
    label: &str,
) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        assert!(
            !task.is_finished(),
            "{label}: concurrent create finished before waiting on holder pid {holder_pid}"
        );
        let blocked: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 FROM pg_stat_activity \
                WHERE datname = current_database() \
                  AND wait_event_type = 'Lock' \
                  AND pid <> $1 \
                  AND $1 = ANY(pg_blocking_pids(pid)) \
             )",
        )
        .bind(holder_pid)
        .fetch_one(su)
        .await
        .expect("probe pg_blocking_pids");
        if blocked {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "{label}: timed out waiting for create transaction to block on holder pid {holder_pid}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with migration 305"]
async fn slice3_owner_only_call_zero_code_zero_app_volume_races_and_rls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_ws(&su, "s3a").await;
    let ws_b = seed_ws(&su, "s3b").await;
    let (admin_a, admin_email) = seed_human(&su, ws_a, "owner", "active", "Admin S3").await;
    let (owner_a, owner_email) = seed_human(&su, ws_a, "member", "active", "Owner S3").await;
    let (teammate_a, teammate_email) =
        seed_human(&su, ws_a, "member", "active", "Teammate S3").await;
    let (race_revoke_member, race_revoke_email) =
        seed_human(&su, ws_a, "member", "active", "Race Revoke S3").await;
    let (race_guest_member, race_guest_email) =
        seed_human(&su, ws_a, "member", "active", "Race Guest S3").await;
    let (race_suspend_member, race_suspend_email) =
        seed_human(&su, ws_a, "member", "active", "Race Suspend S3").await;
    let (_op, op_email) = seed_human(&su, ws_a, "member", "active", "Op S3").await;

    // Narrow the runner to a single model (`gpt-5.6-luna`) so mention/work/queued checks
    // contrast against both provider-catalog siblings (`gpt-5.6-sol`) and workspace-only
    // models (`gpt-5.4`).
    let runner_models = vec!["gpt-5.6-luna".to_string()];
    let base = serve_state_with_connect_info(state_for(
        app.clone(),
        true,
        runner_models.clone(),
        &op_email,
    ))
    .await;
    let http = reqwest::Client::new();

    let admin_tok = login(&http, &base, ws_a, &admin_email).await;
    let owner_tok = login(&http, &base, ws_a, &owner_email).await;
    let teammate_tok = login(&http, &base, ws_a, &teammate_email).await;
    let race_revoke_tok = login(&http, &base, ws_a, &race_revoke_email).await;
    let race_guest_tok = login(&http, &base, ws_a, &race_guest_email).await;
    let race_suspend_tok = login(&http, &base, ws_a, &race_suspend_email).await;

    // Designate owner_a and all three race subjects.
    for target in [
        owner_a,
        race_revoke_member,
        race_guest_member,
        race_suspend_member,
    ] {
        let (st, _) = req_json(
            &http,
            Method::PUT,
            &format!("{base}/v1/workspaces/{ws_a}/shared-runner/profile-creators/{target}"),
            &admin_tok,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Create owner_a's shared-runner personal profile.
    let create_url = format!("{base}/v1/workspaces/{ws_a}/shared-runner/profiles");
    let (st_create, body_create) = req_json(
        &http,
        Method::POST,
        &create_url,
        &owner_tok,
        Some(json!({
            "displayName": "Owner Solo",
            "handle": "owner-solo",
            "instructions": "Only answer my owner.",
            "model": "gpt-5.6-luna"
        })),
    )
    .await;
    assert_eq!(st_create, StatusCode::CREATED);
    let agent_id = Uuid::parse_str(
        body_create["profile"]["agentMemberId"]
            .as_str()
            .expect("agent id"),
    )
    .expect("uuid");

    // Seat owner_a, teammate_a, and agent_id in a public channel.
    let ch = seed_channel(&su, ws_a, "public", "srp-call", owner_a).await;
    for m in [owner_a, teammate_a, agent_id] {
        join_channel(&su, ws_a, ch, m, "member").await;
    }

    // 1. AC3: Teammate call = 0 runs; Owner call with allowed model = 1 run & 1 job;
    //    disallowed models on mention, work run, and queued execution = 0 deliveries.
    // Workspace lists `gpt-5.4` and `gpt-5.6-sol` alongside `gpt-5.6-luna`, while the
    // shared runner offers only `gpt-5.6-luna` -> effective intersection is `["gpt-5.6-luna"]`.
    sqlx::query("UPDATE workspace SET settings = $2 WHERE id = $1")
        .bind(ws_a)
        .bind(json!({"allowed_agent_models": ["gpt-5.6-luna", "gpt-5.4", "gpt-5.6-sol"]}))
        .execute(&su)
        .await
        .expect("set workspace allowed_agent_models");

    let runs_url = format!("{base}/v1/workspaces/{ws_a}/channels/{ch}/agent-runs");
    let (st_tm_run, _) = req_json(
        &http,
        Method::POST,
        &runs_url,
        &teammate_tok,
        Some(json!({
            "agent_member_id": agent_id,
            "client_run_id": Uuid::new_v4(),
            "input": {
                "type": "work",
                "title": "teammate call",
                "brief": "teammate asking owner profile"
            }
        })),
    )
    .await;
    assert_eq!(st_tm_run, StatusCode::FORBIDDEN);

    let msg_url = format!("{base}/v1/workspaces/{ws_a}/channels/{ch}/messages");
    let (st_tm_msg, _) = req_json(
        &http,
        Method::POST,
        &msg_url,
        &teammate_tok,
        Some(json!({
            "clientMsgId": Uuid::new_v4(),
            "body": "@owner-solo hello from teammate"
        })),
    )
    .await;
    assert_eq!(st_tm_msg, StatusCode::CREATED);
    let runs_after_teammate: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws_a)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .expect("runs after teammate");
    assert_eq!(runs_after_teammate, 0, "teammate call must create 0 runs");

    // Disallowed models via explicit mention routing (`gpt-5.4` in workspace settings,
    // `gpt-5.6-sol` in provider catalog, neither offered by runner) -> 400, 0 runs, 0 jobs.
    for disallowed_model in ["gpt-5.4", "gpt-5.6-sol", "hermes-agent"] {
        let (st_bad_model, _) = req_json(
            &http,
            Method::POST,
            &msg_url,
            &owner_tok,
            Some(json!({
                "clientMsgId": Uuid::new_v4(),
                "body": format!("@owner-solo try {disallowed_model}"),
                "routing": { "model": disallowed_model }
            })),
        )
        .await;
        assert_eq!(
            st_bad_model,
            StatusCode::BAD_REQUEST,
            "mention routing outside runner allow-list must fail: {disallowed_model}"
        );
    }
    let runs_after_bad_routing: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws_a)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .expect("runs after bad routing");
    let jobs_after_bad_routing: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND partition_key = $2",
    )
    .bind(ws_a)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .expect("jobs after bad routing");
    assert_eq!(
        runs_after_bad_routing, 0,
        "disallowed explicit model creates 0 runs"
    );
    assert_eq!(
        jobs_after_bad_routing, 0,
        "disallowed explicit model creates 0 agent_job rows"
    );

    // Allowed model (`gpt-5.6-luna`, in runner ∩ workspace) creates exactly 1 run and 1 job.
    let (st_owner_msg, _) = req_json(
        &http,
        Method::POST,
        &msg_url,
        &owner_tok,
        Some(json!({
            "clientMsgId": Uuid::new_v4(),
            "body": "@owner-solo hello from owner"
        })),
    )
    .await;
    assert_eq!(st_owner_msg, StatusCode::CREATED);
    let owner_run_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws_a)
    .bind(agent_id)
    .fetch_all(&su)
    .await
    .expect("owner run ids");
    assert_eq!(
        owner_run_ids.len(),
        1,
        "owner call must create exactly 1 run"
    );
    let owner_run_id = owner_run_ids[0];
    let queued_job_models: Vec<String> = sqlx::query_scalar(
        "SELECT payload->>'model' FROM outbox \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND partition_key = $2",
    )
    .bind(ws_a)
    .bind(agent_id)
    .fetch_all(&su)
    .await
    .expect("queued job models");
    assert_eq!(queued_job_models, vec!["gpt-5.6-luna".to_string()]);

    // Worker-side queued-job policy check passes while `gpt-5.6-luna` is in the intersection.
    let ws_policy_allowed = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(load_shared_runner_workspace_policy_in_tx(
            conn, ws_a, agent_id,
        ))
    })
    .await
    .expect("load policy")
    .expect("profile policy row");
    assert!(
        shared_runner_model_is_allowed("gpt-5.6-luna", &runner_models, &ws_policy_allowed),
        "allowed model passes worker policy check"
    );
    assert!(
        !shared_runner_model_is_allowed("gpt-5.4", &runner_models, &ws_policy_allowed),
        "workspace-only model outside runner list fails worker policy check"
    );
    assert!(
        !shared_runner_model_is_allowed("gpt-5.6-sol", &runner_models, &ws_policy_allowed),
        "provider-catalog sibling outside runner list fails worker policy check"
    );

    // Narrow workspace allow-list so the profile's stored model (`gpt-5.6-luna`) falls
    // outside runner ∩ workspace: plain owner mention -> 0 new runs & 0 new jobs, work run ->
    // 400 with 0 new runs, and queued-job worker check -> disallowed (0 deliveries).
    sqlx::query("UPDATE workspace SET settings = $2 WHERE id = $1")
        .bind(ws_a)
        .bind(json!({"allowed_agent_models": ["gpt-5.6-sol"]}))
        .execute(&su)
        .await
        .expect("narrow workspace allowed_agent_models");
    let (st_narrow_msg, _) = req_json(
        &http,
        Method::POST,
        &msg_url,
        &owner_tok,
        Some(json!({
            "clientMsgId": Uuid::new_v4(),
            "body": "@owner-solo after workspace narrowed model"
        })),
    )
    .await;
    assert_eq!(
        st_narrow_msg,
        StatusCode::CREATED,
        "human message still lands when agent model is skipped"
    );
    let (st_narrow_work, body_narrow_work) = req_json(
        &http,
        Method::POST,
        &runs_url,
        &owner_tok,
        Some(json!({
            "agent_member_id": agent_id,
            "client_run_id": Uuid::new_v4(),
            "input": {
                "type": "work",
                "title": "narrowed model work",
                "brief": "must refuse stored model outside intersection"
            }
        })),
    )
    .await;
    assert_eq!(st_narrow_work, StatusCode::BAD_REQUEST);
    assert_eq!(body_narrow_work["error"]["code"], CODE_MODEL_NOT_ALLOWED);

    let runs_after_narrow: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws_a)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .expect("runs after narrow");
    let jobs_after_narrow: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND partition_key = $2",
    )
    .bind(ws_a)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .expect("jobs after narrow");
    let skipped_model_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' \
            AND detail->>'reason' = 'shared_runner_model_not_allowed'",
    )
    .bind(ws_a)
    .fetch_one(&su)
    .await
    .expect("skipped model audits");
    assert_eq!(
        runs_after_narrow, 1,
        "narrowed model must enqueue 0 new runs"
    );
    assert_eq!(
        jobs_after_narrow, 1,
        "narrowed model must enqueue 0 new jobs"
    );
    assert_eq!(
        skipped_model_audits, 1,
        "narrowed implicit mention must record shared_runner_model_not_allowed skip"
    );
    let ws_policy_narrowed = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(load_shared_runner_workspace_policy_in_tx(
            conn, ws_a, agent_id,
        ))
    })
    .await
    .expect("load narrowed policy")
    .expect("profile narrowed policy row");
    assert!(
        !shared_runner_model_is_allowed("gpt-5.6-luna", &runner_models, &ws_policy_narrowed),
        "previously queued job model fails worker check once narrowed"
    );
    sqlx::query("UPDATE workspace SET settings = '{}'::jsonb WHERE id = $1")
        .bind(ws_a)
        .execute(&su)
        .await
        .expect("restore workspace settings");

    // 2. AC3: Zero arbitrary code & zero personal app volume access.
    assert!(!shared_runner_tool_allowed("exec_code"));
    assert!(!shared_runner_tool_allowed("work.session.spawn"));
    let (st_conn, body_conn) = req_json(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws_a}/agents/{agent_id}/connector-owner"),
        &owner_tok,
        Some(json!({ "enabled": true })),
    )
    .await;
    assert_eq!(st_conn, StatusCode::CONFLICT);
    assert_eq!(body_conn["error"]["code"], CODE_PERSONAL_APPS_FORBIDDEN);

    let app_grants = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            load_app_tool_grants_for_agent_in_tx(conn, ws_a, agent_id, owner_a).await
        })
    })
    .await
    .expect("load app grants");
    assert!(
        app_grants.is_empty(),
        "shared-runner profile gets 0 app grants"
    );

    // 3. AC4: Concurrent eligibility races proved via real PostgreSQL lock waits
    //    (`pg_blocking_pids`, no fixed sleep): revocation, guest conversion, and suspension
    //    finishing first each leave 0 new members, 0 profiles, and 0 created audits.
    let members_before_races: i64 =
        sqlx::query_scalar("SELECT count(*) FROM member WHERE workspace_id = $1")
            .bind(ws_a)
            .fetch_one(&su)
            .await
            .expect("members before races");

    // 3a. Revocation race (creator designation row locked FOR UPDATE).
    {
        let mut lock_tx = su.begin().await.expect("begin revoke race lock tx");
        let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *lock_tx)
            .await
            .expect("holder pid");
        sqlx::query(
            "SELECT 1 FROM shared_runner_profile_creator \
              WHERE workspace_id = $1 AND member_id = $2 FOR UPDATE",
        )
        .bind(ws_a)
        .bind(race_revoke_member)
        .execute(&mut *lock_tx)
        .await
        .expect("hold creator row lock");

        let http_clone = http.clone();
        let create_url_clone = create_url.clone();
        let race_tok_clone = race_revoke_tok.clone();
        let create_task = tokio::spawn(async move {
            req_json(
                &http_clone,
                Method::POST,
                &create_url_clone,
                &race_tok_clone,
                Some(json!({
                    "displayName": "Race Revoke Runner",
                    "handle": "race-revoke-runner",
                    "instructions": "raced revoke",
                    "model": "gpt-5.6-luna"
                })),
            )
            .await
        });
        wait_for_blocked_by_holder(&su, holder_pid, &create_task, "revoke race").await;
        sqlx::query(
            "UPDATE shared_runner_profile_creator \
                SET revoked_at = now(), revoked_by_member_id = $3 \
              WHERE workspace_id = $1 AND member_id = $2 AND revoked_at IS NULL",
        )
        .bind(ws_a)
        .bind(race_revoke_member)
        .bind(admin_a)
        .execute(&mut *lock_tx)
        .await
        .expect("revoke before commit");
        lock_tx.commit().await.expect("commit revoke first");

        let (st_raced, body_raced) = create_task.await.expect("join revoke create_task");
        assert_eq!(st_raced, StatusCode::FORBIDDEN);
        assert_eq!(body_raced["error"]["code"], CODE_CREATOR_REQUIRED);
    }

    // 3b. Guest conversion race (`workspace_membership` locked FOR UPDATE).
    {
        let mut lock_tx = su.begin().await.expect("begin guest race lock tx");
        let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *lock_tx)
            .await
            .expect("holder pid");
        sqlx::query(
            "SELECT 1 FROM workspace_membership \
              WHERE workspace_id = $1 AND member_id = $2 FOR UPDATE",
        )
        .bind(ws_a)
        .bind(race_guest_member)
        .execute(&mut *lock_tx)
        .await
        .expect("hold workspace_membership lock");

        let http_clone = http.clone();
        let create_url_clone = create_url.clone();
        let race_tok_clone = race_guest_tok.clone();
        let create_task = tokio::spawn(async move {
            req_json(
                &http_clone,
                Method::POST,
                &create_url_clone,
                &race_tok_clone,
                Some(json!({
                    "displayName": "Race Guest Runner",
                    "handle": "race-guest-runner",
                    "instructions": "raced guest",
                    "model": "gpt-5.6-luna"
                })),
            )
            .await
        });
        wait_for_blocked_by_holder(&su, holder_pid, &create_task, "guest conversion race").await;
        sqlx::query(
            "UPDATE workspace_membership \
                SET role = 'guest', updated_at = now() \
              WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(ws_a)
        .bind(race_guest_member)
        .execute(&mut *lock_tx)
        .await
        .expect("convert to guest before commit");
        lock_tx
            .commit()
            .await
            .expect("commit guest conversion first");

        let (st_raced, body_raced) = create_task.await.expect("join guest create_task");
        assert_eq!(st_raced, StatusCode::FORBIDDEN);
        assert_eq!(body_raced["error"]["code"], CODE_CREATOR_REQUIRED);
    }

    // 3c. Suspension race (`member` locked FOR NO KEY UPDATE).
    {
        let mut lock_tx = su.begin().await.expect("begin suspend race lock tx");
        let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *lock_tx)
            .await
            .expect("holder pid");
        sqlx::query(
            "SELECT 1 FROM member \
              WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
        )
        .bind(ws_a)
        .bind(race_suspend_member)
        .execute(&mut *lock_tx)
        .await
        .expect("hold member lock");

        let http_clone = http.clone();
        let create_url_clone = create_url.clone();
        let race_tok_clone = race_suspend_tok.clone();
        let create_task = tokio::spawn(async move {
            req_json(
                &http_clone,
                Method::POST,
                &create_url_clone,
                &race_tok_clone,
                Some(json!({
                    "displayName": "Race Suspend Runner",
                    "handle": "race-suspend-runner",
                    "instructions": "raced suspend",
                    "model": "gpt-5.6-luna"
                })),
            )
            .await
        });
        wait_for_blocked_by_holder(&su, holder_pid, &create_task, "suspension race").await;
        sqlx::query(
            "UPDATE member \
                SET status = 'suspended', updated_at = now() \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws_a)
        .bind(race_suspend_member)
        .execute(&mut *lock_tx)
        .await
        .expect("suspend member before commit");
        lock_tx.commit().await.expect("commit suspension first");

        let (st_raced, body_raced) = create_task.await.expect("join suspend create_task");
        assert_eq!(st_raced, StatusCode::FORBIDDEN);
        assert_eq!(body_raced["error"]["code"], CODE_CREATOR_REQUIRED);
    }

    let members_after_races: i64 =
        sqlx::query_scalar("SELECT count(*) FROM member WHERE workspace_id = $1")
            .bind(ws_a)
            .fetch_one(&su)
            .await
            .expect("members after races");
    assert_eq!(
        members_after_races, members_before_races,
        "revoke/guest/suspend races must create 0 new member rows"
    );
    for (label, raced_member) in [
        ("revoke", race_revoke_member),
        ("guest", race_guest_member),
        ("suspend", race_suspend_member),
    ] {
        let race_profiles: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shared_runner_profile \
              WHERE workspace_id = $1 AND owner_member_id = $2",
        )
        .bind(ws_a)
        .bind(raced_member)
        .fetch_one(&su)
        .await
        .expect("count raced profiles");
        let race_audits: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_log \
              WHERE workspace_id = $1 AND action = $2 AND actor_member_id = $3",
        )
        .bind(ws_a)
        .bind(AUDIT_ACTION_PROFILE_CREATED)
        .bind(raced_member)
        .fetch_one(&su)
        .await
        .expect("count raced audits");
        assert_eq!(
            race_profiles, 0,
            "{label} race must create 0 shared_runner_profile rows"
        );
        assert_eq!(
            race_audits, 0,
            "{label} race must create 0 profile.created audit rows"
        );
    }

    // 4. AC4: Channel archive -> queued delivery closed + new write refused.
    let call_before_archive = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move { queued_call_in_tx(conn, ws_a, agent_id, Some(owner_run_id)).await })
    })
    .await
    .expect("call before archive");
    assert!(call_before_archive.allowed());

    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws_a)
        .bind(ch)
        .execute(&su)
        .await
        .expect("archive channel");
    let call_after_archive = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move { queued_call_in_tx(conn, ws_a, agent_id, Some(owner_run_id)).await })
    })
    .await
    .expect("call after archive");
    assert_eq!(
        call_after_archive,
        Call::Closed,
        "archived channel closes delivery"
    );
    let (st_arch_msg, _) = req_json(
        &http,
        Method::POST,
        &msg_url,
        &owner_tok,
        Some(json!({
            "clientMsgId": Uuid::new_v4(),
            "body": "@owner-solo after archive"
        })),
    )
    .await;
    assert_eq!(
        st_arch_msg,
        StatusCode::CONFLICT,
        "archived channel refuses write: {st_arch_msg}"
    );

    // 5. AC4: Private conversion + membership removal -> queued delivery closed + new write refused.
    sqlx::query(
        "UPDATE channel SET archived_at = NULL, kind = 'private' WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws_a)
    .bind(ch)
    .execute(&su)
    .await
    .expect("make channel private");
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws_a)
    .bind(ch)
    .bind(owner_a)
    .execute(&su)
    .await
    .expect("remove owner from private channel");
    let call_after_private = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move { queued_call_in_tx(conn, ws_a, agent_id, Some(owner_run_id)).await })
    })
    .await
    .expect("call after private leave");
    assert_eq!(
        call_after_private,
        Call::Closed,
        "non-member of private channel closes delivery"
    );
    let (st_priv_run, _) = req_json(
        &http,
        Method::POST,
        &runs_url,
        &owner_tok,
        Some(json!({
            "agent_member_id": agent_id,
            "client_run_id": Uuid::new_v4(),
            "input": {
                "type": "work",
                "title": "after private leave",
                "brief": "owner removed from private channel"
            }
        })),
    )
    .await;
    assert_eq!(
        st_priv_run,
        StatusCode::FORBIDDEN,
        "private non-member refused: {st_priv_run}"
    );

    // 6. AC4: Expired credential cannot be reused (401 on create & read).
    let expired_jwt =
        momo_auth::sign_app_token(owner_a, ws_a, &[], "access", -120, TEST_JWT_SECRET)
            .expect("sign expired jwt")
            .token;
    let (st_exp_get, _) = req_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws_a}/shared-runner/profiles/{agent_id}"),
        &expired_jwt,
        None,
    )
    .await;
    assert_eq!(st_exp_get, StatusCode::UNAUTHORIZED);
    let (st_exp_post, _) = req_json(
        &http,
        Method::POST,
        &create_url,
        &expired_jwt,
        Some(json!({
            "displayName": "Expired",
            "handle": "expired-runner",
            "instructions": "no",
            "model": "gpt-5.6-luna"
        })),
    )
    .await;
    assert_eq!(st_exp_post, StatusCode::UNAUTHORIZED);

    // 7. AC6: FORCE RLS cross-workspace 0 rows, write refusal, 0 new BYPASSRLS.
    let rls_row = sqlx::query(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class \
          WHERE relnamespace = 'public'::regnamespace AND relname = 'shared_runner_profile'",
    )
    .fetch_one(&su)
    .await
    .expect("pg_class");
    assert!(rls_row.try_get::<bool, _>("relrowsecurity").expect("rls"));
    assert!(rls_row
        .try_get::<bool, _>("relforcerowsecurity")
        .expect("force rls"));

    let ws_b_rows: i64 = with_tenant_tx(&app, ws_b, |conn| {
        Box::pin(async move {
            sqlx::query_scalar("SELECT count(*) FROM shared_runner_profile")
                .fetch_one(&mut *conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("ws_b count");
    assert_eq!(ws_b_rows, 0, "other workspace must read 0 rows");

    let cross_write = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO shared_runner_profile \
                   (workspace_id, owner_member_id, agent_member_id, created_by_member_id) \
                 VALUES ($1, $2, $3, $2)",
            )
            .bind(ws_a)
            .bind(teammate_a)
            .bind(agent_id)
            .execute(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(
        cross_write.is_err(),
        "cross-workspace write must be refused by RLS"
    );

    let unexpected_bypassrls: Vec<String> = sqlx::query_scalar(
        "SELECT rolname FROM pg_roles \
          WHERE rolbypassrls AND NOT rolsuper \
            AND rolname NOT IN ('momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin') \
          ORDER BY rolname",
    )
    .fetch_all(&su)
    .await
    .expect("bypassrls");
    assert!(
        unexpected_bypassrls.is_empty(),
        "zero new BYPASSRLS: {unexpected_bypassrls:?}"
    );
}
