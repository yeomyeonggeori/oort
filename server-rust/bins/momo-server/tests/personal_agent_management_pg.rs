//! Conformance suite for #6651 (아11 · 개인 에이전트의 편집 권한 — 주인만 고치고
//! 관리자는 멈춤 · 내보내기만).
//!
//! Covers ADR-0229 D1-3 · R03 · R04 · R05 · R06 · 수용 기준 「아11·아12 · 개인 관리」,
//! ADR-0186 증보 v11 Q1, and ADR-0198 증보 3 D9.
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `owner_notification_lockdown_block_matches_across_bootstrap_role_files` | static role lockdown | drift or drop `agent-owner-notification-lockdown` between bootstrap role files |
//! | `openapi_declares_agent_owner_notifications_and_paused_by_admin` | static contract | drop `/agent-owner-notifications` or `pausedByAdmin` from `docs/api/openapi.yaml` |
//! | `owner_positive_three_paths_direct_rename_name_card_and_mixed_profile_card` (`#[ignore]`) | AC #1 · #3 | break owner check on direct rename, `agent.rename`, or mixed `agent.profile.update`, or apply mixed fields before human decision |
//! | `non_owner_admin_is_refused_across_all_edit_card_and_settings_doors_with_zero_writes` (`#[ignore]`) | AC #2 · #9 | remove personal owner-only branch from `agent_editor_authorizes`, `agent_connection_manager_authorizes`, `agent_provider_pin::AgentFacts::allows_operator`, `momo_expressions::self_register::may_give_grant_in_tx`, doorbell/OAuth gates, or reject/push gates |
//! | `admin_stop_blocks_owner_resume_and_alias_enable_while_owner_pause_clears_and_retries_are_idempotent` (`#[ignore]`) | AC #4 · #5 · #7 · #9 | drop `paused_by_admin` check in `put_pause` / `personal_agents::enable`, omit `pause_profile_dto` redaction on non-editor pause/lift/retry, allow duplicate audits/notifications on retry, or drop ADR-0128 hierarchy |
//! | `personal_provider_pin_clear_and_expression_grant_write_enforce_owner_only_and_preserve_team` (`#[ignore]`) | AC #2 · #8 · #9 | allow non-owner operator to clear personal provider pin, allow non-owner admin to write personal expression grant, or regress team clear/grant paths |
//! | `departed_owner_and_other_workspace_owner_edits_are_refused` (`#[ignore]`) | AC #6 · #9 | drop active/non-deleted human qualification or workspace scope check |
//! | `three_role_read_comparison_hides_instructions_model_and_connection_from_admin_and_member` (`#[ignore]`) | AC #7 | expose `agentModel` on roster or allow non-owner admin/member reads on profile, allowed-models, hosted connections, liveness, or credentials |
//! | `personal_connection_read_and_disconnect_stay_owner_only_including_external_and_suspended_agents` (`#[ignore]`) | AC #2 · #7 · #9 (merge with #6760) | let a non-owner admin read · disconnect · regenerate a personal connection (#6760 `OwnerOrAdmin`, or a `personal_external_owner_id`-only test), or skip the liveness owner check when the personal agent is not active |
//! | `team_agent_regression_and_pending_classification_guard_remain_intact` (`#[ignore]`) | AC #8 | break admin/co-owner team editing or weaken `#6521` pending guards |
//! | `agent_owner_notification_rls_force_and_role_lockdown` (`#[ignore]`) | RLS FORCE & role lockdown | weaken RLS FORCE or grant `agent_owner_notification` privileges to BYPASSRLS roles |

#[path = "common/apps_pg.rs"]
mod apps_pg;
mod common;

use common::{login, TEST_PASSWORD};
use momo_agent::{
    actions::{action_by_id, ACTION_AGENT_PROFILE_UPDATE, ACTION_AGENT_RENAME},
    CODE_CLASSIFICATION_PENDING, CODE_PERSONAL_AGENT_ADMIN_PAUSED,
};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_push::approvers::{may_approve_in_tx, ApprovalCard};
use momo_server::config::{
    AgentPortConfig, AgentPortOauthConfig, RateLimitConfig, RegisteredOauthClient, SettingsConfig,
    WebhookSettings,
};
use momo_server::AppState;
use momo_settings::{ProviderConfig, ProviderMode};
use momo_test_support::{ensure_schema_and_roles, momo_app_password, role_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Offline static guards (no DB required)
// ---------------------------------------------------------------------------

#[test]
fn owner_notification_lockdown_block_matches_across_bootstrap_role_files() {
    let roles = include_str!("../../../../infra/rust/sql/bootstrap_roles.sql");
    let runtime = include_str!("../../../../infra/rust/sql/bootstrap_runtime_roles.sql");
    let extract = |src: &str, name: &str| -> String {
        let start = src
            .find("-- BEGIN agent-owner-notification-lockdown")
            .unwrap_or_else(|| panic!("{name} missing BEGIN agent-owner-notification-lockdown"));
        let end = src[start..]
            .find("-- END agent-owner-notification-lockdown")
            .unwrap_or_else(|| panic!("{name} missing END agent-owner-notification-lockdown"));
        src[start..start + end + "-- END agent-owner-notification-lockdown".len()].to_string()
    };
    let a = extract(roles, "bootstrap_roles.sql");
    let b = extract(runtime, "bootstrap_runtime_roles.sql");
    assert_eq!(a, b, "lockdown block drifted between bootstrap SQL files");
    assert!(
        a.contains("REVOKE ALL ON TABLE public.%I FROM PUBLIC"),
        "lockdown block must revoke PUBLIC privileges"
    );
    assert!(
        a.contains("WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']"),
        "lockdown block must grant only SELECT/INSERT/UPDATE to momo_app"
    );
}

#[test]
fn openapi_declares_agent_owner_notifications_and_paused_by_admin() {
    let spec = include_str!("../../../../docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/agent-owner-notifications:",
        "operationId: listAgentOwnerNotifications",
        "AgentOwnerNotification:",
        "AgentOwnerNotificationListResponse:",
        "pausedByAdmin:",
    ] {
        assert!(
            spec.contains(needle),
            "docs/api/openapi.yaml missing expected #6651 contract entry `{needle}`"
        );
    }
}

// ---------------------------------------------------------------------------
// Isolated PG helpers
// ---------------------------------------------------------------------------

async fn start_test_server(app_pool: PgPool) -> String {
    let port_config = AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        ..AgentPortConfig::default()
    };
    let state = AppState::new(
        app_pool,
        common::TEST_JWT_SECRET.to_string(),
        common::DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(RateLimitConfig {
        per_ip_limit: 0,
        claim_per_ip_limit: 0,
        ..RateLimitConfig::default()
    })
    .with_agent_port(port_config);
    common::serve_state_with_connect_info(state).await
}

const TEST_OAUTH_ISSUER: &str = "https://oort.p6651.test";
const TEST_OAUTH_CONSENT_URL: &str = "https://app.oort.p6651.test/oauth/consent";
const TEST_OAUTH_CLIENT_ID: &str = "p6651-oauth-client";
const TEST_OAUTH_REDIRECT_URI: &str = "https://client.p6651.test/callback";
const TEST_OAUTH_CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const TEST_ENV_PROVIDER_URL: &str = "http://hermes.railway.internal:8642/v1";

/// Test server with doorbell, OAuth consent, and operator provider-pin surfaces enabled
/// so negative door checks prove the owner gate itself (not a disabled feature flag).
async fn start_test_server_with_surfaces(app_pool: PgPool, operator_emails: Vec<String>) -> String {
    let port_config = AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        oauth: AgentPortOauthConfig::for_tests(
            TEST_OAUTH_ISSUER,
            TEST_OAUTH_CONSENT_URL,
            vec![RegisteredOauthClient {
                client_id: TEST_OAUTH_CLIENT_ID.to_string(),
                redirect_uris: vec![TEST_OAUTH_REDIRECT_URI.to_string()],
            }],
        ),
        ..AgentPortConfig::default()
    };
    let state = AppState::new(
        app_pool,
        common::TEST_JWT_SECRET.to_string(),
        common::DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(RateLimitConfig {
        per_ip_limit: 0,
        claim_per_ip_limit: 0,
        ..RateLimitConfig::default()
    })
    .with_agent_port(port_config)
    .with_webhook(WebhookSettings {
        ingress_master_key: "p6651-test-ingress-master-key".to_string(),
        outbound_master_key: "p6651-test-outbound-master-key".to_string(),
        allow_development_http: false,
        doorbell_enabled: true,
        per_installation_limit: 60,
    })
    .with_settings(SettingsConfig {
        provider_link_master_key: Some("p6651-test-provider-master-key".to_string()),
        env_provider: ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: TEST_ENV_PROVIDER_URL.to_string(),
            bearer: "p6651-test-env-key".to_string(),
            allow_local_loopback: true,
        },
        platform_admin_emails: operator_emails,
        environment: "local".to_string(),
    });
    common::serve_state_with_connect_info(state).await
}

async fn verify_human_email(su: &PgPool, ws: Uuid, member_id: Uuid) {
    sqlx::query(
        "UPDATE human SET email_verified = true WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(member_id)
    .execute(su)
    .await
    .expect("verify human email");
}

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    let slug = format!("p6651-{tag}-{}", &ws.simple().to_string()[..8]);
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
    let email = format!("{handle}@p6651.test");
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

async fn join_channel(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role)",
    )
    .bind(ws)
    .bind(channel)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("join channel");
}

const DEFAULT_AGENT_BASE_URL: &str = "https://provider.example/v1";
const HOSTED_SENTINEL_MODEL: &str = "hosted-agent";
const HOSTED_SENTINEL_BASE_URL: &str = "https://hosted-agent.invalid/disabled";

struct AgentSeed<'a> {
    handle_prefix: &'a str,
    display_name: &'a str,
    model: &'a str,
    base_url: &'a str,
    owner: Option<Uuid>,
    classification: Option<&'a str>,
    classification_status: &'a str,
    classification_source: Option<&'a str>,
    co_managing_owner: Option<Uuid>,
    invocation_scope: &'a str,
    subscription_harness: Option<&'a str>,
    uses_owner_key: bool,
    config: Value,
}

async fn seed_classified_agent(su: &PgPool, ws: Uuid, seed: AgentSeed<'_>) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("{}-{}", seed.handle_prefix, &id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(seed.display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    let classified_at_sql = if seed.classification_status == "classified" {
        "now()"
    } else {
        "NULL"
    };
    let pending_reason: Option<&str> = if seed.classification_status == "pending" {
        Some("missing_evidence")
    } else {
        None
    };
    let sql = format!(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, owner_human_id, config, \
            invocation_scope, subscription_harness, uses_owner_key, \
            classification, classification_status, classification_source, \
            classification_pending_reason, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, {classified_at_sql})"
    );
    sqlx::query(&sql)
        .bind(id)
        .bind(ws)
        .bind(seed.model)
        .bind(seed.base_url)
        .bind(seed.owner)
        .bind(seed.config)
        .bind(seed.invocation_scope)
        .bind(seed.subscription_harness)
        .bind(seed.uses_owner_key)
        .bind(seed.classification)
        .bind(seed.classification_status)
        .bind(seed.classification_source)
        .bind(pending_reason)
        .bind(seed.co_managing_owner)
        .execute(su)
        .await
        .expect("seed agent row");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");
    (id, handle)
}

async fn seed_personal_key_agent(
    su: &PgPool,
    ws: Uuid,
    handle_prefix: &str,
    display_name: &str,
    model: &str,
    owner: Uuid,
    config: Value,
) -> (Uuid, String) {
    seed_classified_agent(
        su,
        ws,
        AgentSeed {
            handle_prefix,
            display_name,
            model,
            base_url: DEFAULT_AGENT_BASE_URL,
            owner: Some(owner),
            classification: Some("personal"),
            classification_status: "classified",
            classification_source: Some("self_registration"),
            co_managing_owner: None,
            invocation_scope: "owner_only",
            subscription_harness: None,
            uses_owner_key: true,
            config,
        },
    )
    .await
}

async fn seed_personal_hosted_agent(
    su: &PgPool,
    ws: Uuid,
    handle_prefix: &str,
    display_name: &str,
    owner: Uuid,
) -> (Uuid, String) {
    seed_classified_agent(
        su,
        ws,
        AgentSeed {
            handle_prefix,
            display_name,
            model: HOSTED_SENTINEL_MODEL,
            base_url: HOSTED_SENTINEL_BASE_URL,
            owner: Some(owner),
            classification: Some("personal"),
            classification_status: "classified",
            classification_source: Some("self_registration"),
            co_managing_owner: None,
            invocation_scope: "owner_only",
            subscription_harness: Some("codex"),
            uses_owner_key: false,
            config: json!({ "execution_mode": "hosted_dial_in" }),
        },
    )
    .await
}

async fn seed_profile(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    updated_by: Uuid,
    instructions: &str,
    model_pref: Option<&str>,
) {
    sqlx::query(
        "INSERT INTO agent_profile \
           (agent_member_id, workspace_id, instructions, model_pref, updated_by) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(agent)
    .bind(ws)
    .bind(instructions)
    .bind(model_pref)
    .bind(updated_by)
    .execute(su)
    .await
    .expect("seed agent_profile");
}

async fn seed_hosted_connection(su: &PgPool, ws: Uuid, agent: Uuid, created_by: Uuid) -> Uuid {
    use sha2::{Digest, Sha256};

    let conn_id = Uuid::new_v4();
    let challenge_hash = Sha256::digest(format!("pair-{conn_id}").as_bytes()).to_vec();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, auth_mode, audience, \
            pairing_challenge_hash, pairing_expires_at, \
            approved_channel_ids, approved_scopes, created_by) \
         VALUES ($1, $2, $3, 'pairing_pending', 'static_bearer', '/v1/mcp/agent-port', \
                 $4, now() + interval '10 minutes', \
                 '{}'::uuid[], ARRAY['agent:port:connect'], $5)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(agent)
    .bind(&challenge_hash)
    .bind(created_by)
    .execute(su)
    .await
    .expect("seed hosted_agent_connection");
    conn_id
}

async fn seed_detected_hosted_connection(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    created_by: Uuid,
) -> Uuid {
    let conn_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, auth_mode, audience, \
            pairing_consumed_at, detected_at, detected_by, \
            approved_channel_ids, approved_scopes, created_by) \
         VALUES ($1, $2, $3, 'detected', 'static_bearer', '/v1/mcp/agent-port', \
                 now(), now(), $4, \
                 '{}'::uuid[], ARRAY[]::text[], $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(agent)
    .bind(created_by)
    .execute(su)
    .await
    .expect("seed detected hosted_agent_connection");
    conn_id
}

async fn seed_active_hosted_connection(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    owner: Uuid,
    channel: Uuid,
) -> Uuid {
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
    .expect("seed active-prep hosted_agent_connection");
    let raw_bearer = format!(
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
    .bind(&raw_bearer)
    .bind(conn_id)
    .bind(owner)
    .fetch_one(su)
    .await
    .expect("seed active hosted bearer");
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
    conn_id
}

async fn seed_oauth_pending_connection(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    created_by: Uuid,
) -> Uuid {
    let conn_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, auth_mode, pairing_expires_at, created_by) \
         VALUES ($1, $2, $3, 'pairing_pending', 'oauth', now() + interval '15 minutes', $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(agent)
    .bind(created_by)
    .execute(su)
    .await
    .expect("seed oauth pairing_pending connection");
    conn_id
}

async fn seed_doorbell(su: &PgPool, ws: Uuid, conn_id: Uuid, registered_by: Uuid) {
    let sealed = vec![0xABu8; 40];
    sqlx::query(
        "INSERT INTO hosted_agent_doorbell \
           (workspace_id, connection_id, url, secret_sealed, secret_masked, registered_by) \
         VALUES ($1, $2, 'https://doorbell.example.invalid/wake', $3, '****1234', $4)",
    )
    .bind(ws)
    .bind(conn_id)
    .bind(&sealed)
    .bind(registered_by)
    .execute(su)
    .await
    .expect("seed hosted_agent_doorbell");
}

async fn seed_legacy_provider_pin(su: &PgPool, ws: Uuid, agent: Uuid, pinned_by: Uuid) {
    sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) \
         VALUES ($1, $2, 'operator_env', $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(pinned_by)
    .execute(su)
    .await
    .expect("seed legacy agent_provider_pin");
}

fn percent_decode_query(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).expect("ascii hex");
            out.push(u8::from_str_radix(hex, 16).expect("valid hex"));
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).expect("utf-8 query value")
}

async fn obtain_oauth_request_envelope(base: &str) -> String {
    let no_redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("build no-redirect client");
    let resource = format!("{TEST_OAUTH_ISSUER}/v1/mcp/agent-port");
    let params = [
        ("response_type", "code"),
        ("client_id", TEST_OAUTH_CLIENT_ID),
        ("redirect_uri", TEST_OAUTH_REDIRECT_URI),
        ("scope", "agent:port:connect messages:read"),
        ("state", "p6651-state"),
        ("code_challenge", TEST_OAUTH_CHALLENGE),
        ("code_challenge_method", "S256"),
        ("resource", resource.as_str()),
    ];
    let query = params
        .iter()
        .map(|(k, v)| {
            format!(
                "{}={}",
                momo_mcp::oauth::percent_encode_query_value(k),
                momo_mcp::oauth::percent_encode_query_value(v)
            )
        })
        .collect::<Vec<_>>()
        .join("&");
    let resp = no_redirect
        .get(format!("{base}/v1/oauth/authorize?{query}"))
        .send()
        .await
        .expect("oauth authorize");
    assert_eq!(resp.status().as_u16(), 302, "oauth authorize must redirect");
    let location = resp
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .expect("consent redirect location");
    let (_, raw_envelope) = location
        .split_once("request=")
        .expect("consent redirect carries request envelope");
    percent_decode_query(raw_envelope)
}

fn assert_pause_response_redacted(
    label: &str,
    raw_text: &str,
    body: &Value,
    secret_instructions: &str,
    secret_model: &str,
    expected_paused: bool,
    expected_paused_by_admin: bool,
) {
    assert!(
        !raw_text.contains(secret_instructions),
        "{label}: non-owner pause response leaked instructions: {raw_text}"
    );
    assert!(
        !raw_text.contains(secret_model),
        "{label}: non-owner pause response leaked modelPref: {raw_text}"
    );
    let profile = body["profile"]
        .as_object()
        .unwrap_or_else(|| panic!("{label}: missing profile object: {body}"));
    assert_eq!(
        profile.get("paused"),
        Some(&json!(expected_paused)),
        "{label}: paused mismatch: {body}"
    );
    assert_eq!(
        profile.get("pausedByAdmin"),
        Some(&json!(expected_paused_by_admin)),
        "{label}: pausedByAdmin mismatch: {body}"
    );
    assert!(
        profile.get("version").and_then(Value::as_i64).is_some(),
        "{label}: version must be present: {body}"
    );
    for forbidden_key in [
        "instructions",
        "modelPref",
        "effortPref",
        "enabledTools",
        "triggers",
        "modelSource",
        "threadReplyWake",
        "agentReactions",
        "updatedBy",
        "updatedAtMs",
    ] {
        assert!(
            !profile.contains_key(forbidden_key),
            "{label}: non-owner pause response must omit {forbidden_key}: {body}"
        );
    }
}

async fn seed_run_and_approval_card(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    action_id: &str,
    args: Value,
    with_staged_avatar: bool,
) -> (Uuid, Option<(Uuid, String)>) {
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
           (id, workspace_id, channel_id, agent_member_id, status, input, deadline_at) \
         VALUES ($1, $2, $3, $4, 'awaiting_approval'::run_status, '{}'::jsonb, now() + interval '1 hour')",
    )
    .bind(run_id)
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed run");

    let (resolved_args, mut pins) = with_tenant_tx(su, ws, move |conn| {
        let action_id = action_id.to_string();
        let args = args.clone();
        Box::pin(async move {
            let action = action_by_id(&action_id).expect("registered action");
            let now_ms = chrono::Utc::now().timestamp_millis();
            let resolved = momo_workspace_actions::action_resolve::resolve_action_in_tx(
                conn,
                ws,
                agent,
                Some(run_id),
                action,
                &args,
                now_ms,
            )
            .await?
            .expect("resolve action");
            Ok((resolved.validated.normalized, resolved.pins))
        })
    })
    .await
    .expect("resolve in tx");

    let mut normalized_args = resolved_args;
    let mut staged_info: Option<(Uuid, String)> = None;
    if with_staged_avatar {
        let png_bytes: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, b'I', b'D', b'A', b'T', 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
        ];
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(png_bytes);
        let digest = hasher.finalize();
        let sha_hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        let image_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_avatar_image \
               (id, workspace_id, member_id, proposed_by, source, status, \
                mime, width, height, size_bytes, sha256, bytes) \
             VALUES ($1, $2, $3, $3, 'generated', 'staged', \
                     'image/png', 1, 1, $4, $5, $6)",
        )
        .bind(image_id)
        .bind(ws)
        .bind(agent)
        .bind(png_bytes.len() as i32)
        .bind(digest.as_slice())
        .bind(png_bytes)
        .execute(su)
        .await
        .expect("insert staged avatar image");

        if let Some(obj) = normalized_args.as_object_mut() {
            obj.insert(
                "avatar".into(),
                json!({
                    "source": "staged",
                    "imageId": image_id.to_string(),
                    "sha256": sha_hex,
                    "origin": "generated",
                }),
            );
        }
        if let Some(obj) = pins.as_object_mut() {
            obj.insert(
                "avatar".into(),
                json!({"imageId": image_id.to_string(), "sha256": sha_hex}),
            );
        }
        staged_info = Some((image_id, sha_hex));
    }

    let payload = json!({
        "action": {
            "id": action_id,
            "args": normalized_args,
            "pins": pins,
        }
    });
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 \
          WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq",
    )
    .bind(ws)
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("bump channel_seq");
    let msg_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props, run_id) \
         VALUES ($1, $2, $3, $4, $5, $6, 'approval_request'::message_type, '카드', '{}'::jsonb, $7)",
    )
    .bind(msg_id)
    .bind(ws)
    .bind(channel)
    .bind(seq)
    .bind(1_700_000_000_000i64 + seq)
    .bind(agent)
    .bind(run_id)
    .execute(su)
    .await
    .expect("insert card message");

    let approval_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO approval \
           (id, workspace_id, run_id, channel_id, request_message_id, requested_by, \
            action_type, payload, status, expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6, 'workspace_action', $7, 'pending', now() + interval '1 hour')",
    )
    .bind(approval_id)
    .bind(ws)
    .bind(run_id)
    .bind(channel)
    .bind(msg_id)
    .bind(agent)
    .bind(&payload)
    .execute(su)
    .await
    .expect("insert approval");

    if let Some((image_id, _)) = &staged_info {
        sqlx::query(
            "UPDATE agent_avatar_image SET approval_id = $3 \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(image_id)
        .bind(approval_id)
        .execute(su)
        .await
        .expect("bind staged image to approval");
    }

    (approval_id, staged_info)
}

async fn count_audits(su: &PgPool, ws: Uuid, action: Option<&str>) -> i64 {
    match action {
        Some(action) => sqlx::query_scalar(
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2",
        )
        .bind(ws)
        .bind(action)
        .fetch_one(su)
        .await
        .expect("count audits"),
        None => sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(su)
            .await
            .expect("count audits"),
    }
}

async fn count_owner_notifications(su: &PgPool, ws: Uuid, recipient: Option<Uuid>) -> i64 {
    match recipient {
        Some(recipient) => sqlx::query_scalar(
            "SELECT count(*) FROM agent_owner_notification \
              WHERE workspace_id = $1 AND recipient_member_id = $2",
        )
        .bind(ws)
        .bind(recipient)
        .fetch_one(su)
        .await
        .expect("count owner notifications"),
        None => sqlx::query_scalar(
            "SELECT count(*) FROM agent_owner_notification WHERE workspace_id = $1",
        )
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count owner notifications"),
    }
}

async fn decide_card(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    approval_id: Uuid,
    jwt: &str,
    approve: bool,
) -> (u16, Value) {
    let resp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/approvals/{approval_id}/decision"
        ))
        .bearer_auth(jwt)
        .json(&json!({
            "approvalId": approval_id.to_string(),
            "approve": approve,
            "clientDecisionId": Uuid::new_v4().to_string(),
        }))
        .send()
        .await
        .expect("decide card");
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    (status, body)
}

// ---------------------------------------------------------------------------
// Acceptance #1 & #3: Owner positive 3 paths + mixed proposal 0 writes before human decision
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn owner_positive_three_paths_direct_rename_name_card_and_mixed_profile_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac1").await;
    let (admin_id, _) = seed_human(&su, ws, "owner", "관리자", "admin").await;
    let (owner_id, owner_email) = seed_human(&su, ws, "member", "주인", "owner").await;
    let ch = seed_channel(&su, ws, "general", admin_id).await;
    join_channel(&su, ws, ch, admin_id, "owner").await;
    join_channel(&su, ws, ch, owner_id, "member").await;

    let (agent_id, _) = seed_personal_key_agent(
        &su,
        ws,
        "mypet",
        "초기이름",
        "claude-sonnet-4-5",
        owner_id,
        json!({}),
    )
    .await;
    join_channel(&su, ws, ch, agent_id, "member").await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;

    // Positive path 1: direct rename (`PATCH /agents/{agent}`).
    let resp = http
        .patch(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "displayName": "직접바꾼이름" }))
        .send()
        .await
        .expect("direct rename");
    assert_eq!(resp.status().as_u16(), 200);
    let stored_name: String = sqlx::query_scalar("SELECT display_name FROM member WHERE id = $1")
        .bind(agent_id)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(stored_name, "직접바꾼이름");

    // Positive path 2: name-only `agent.rename` approval card.
    let (rename_card, _) = seed_run_and_approval_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_RENAME,
        json!({ "displayName": "카드바꾼이름" }),
        false,
    )
    .await;
    // Before human decision: 0 writes.
    let before_name: String = sqlx::query_scalar("SELECT display_name FROM member WHERE id = $1")
        .bind(agent_id)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(before_name, "직접바꾼이름");
    let (status, body) = decide_card(&http, &base, ws, rename_card, &owner_jwt, true).await;
    assert_eq!(status, 200, "owner must approve name card: {body}");
    let after_name: String = sqlx::query_scalar("SELECT display_name FROM member WHERE id = $1")
        .bind(agent_id)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(after_name, "카드바꾼이름");

    // Positive path 3 & Acceptance #3: mixed profile card (`displayName` + `tagline` + `roleLabel` + staged image `avatar`).
    let (mixed_card, staged) = seed_run_and_approval_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_PROFILE_UPDATE,
        json!({
            "displayName": "혼합새이름",
            "tagline": "개인 일정 정리 도우미",
            "roleLabel": "일정 비서",
        }),
        true,
    )
    .await;
    let (staged_image_id, sha_hex) = staged.expect("staged avatar");

    // Acceptance #3: WITHOUT a human decision, 0 fields have been applied!
    let pre_row = sqlx::query(
        "SELECT m.display_name, m.avatar_image_id, \
                a.config->>'tagline' AS tagline, \
                a.config->>'roleLabel' AS role_label \
           FROM member m \
           JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
          WHERE m.id = $1",
    )
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(pre_row.get::<String, _>("display_name"), "카드바꾼이름");
    assert_eq!(pre_row.get::<Option<String>, _>("tagline"), None);
    assert_eq!(pre_row.get::<Option<String>, _>("role_label"), None);
    assert_eq!(pre_row.get::<Option<Uuid>, _>("avatar_image_id"), None);

    // Owner can preview the staged avatar and approve the mixed card.
    let preview_status = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/approvals/{mixed_card}/avatar-preview?v={sha_hex}"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .expect("owner preview")
        .status()
        .as_u16();
    assert_eq!(preview_status, 200, "owner must preview staged avatar");

    let (status, body) = decide_card(&http, &base, ws, mixed_card, &owner_jwt, true).await;
    assert_eq!(status, 200, "owner must approve mixed profile card: {body}");

    let post_row = sqlx::query(
        "SELECT m.display_name, m.avatar_image_id, \
                a.config->>'tagline' AS tagline, \
                a.config->>'roleLabel' AS role_label \
           FROM member m \
           JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
          WHERE m.id = $1",
    )
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(post_row.get::<String, _>("display_name"), "혼합새이름");
    assert_eq!(
        post_row.get::<Option<String>, _>("tagline").as_deref(),
        Some("개인 일정 정리 도우미")
    );
    assert_eq!(
        post_row.get::<Option<String>, _>("role_label").as_deref(),
        Some("일정 비서")
    );
    assert_eq!(
        post_row.get::<Option<Uuid>, _>("avatar_image_id"),
        Some(staged_image_id)
    );
    let active_img: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_avatar_image \
          WHERE workspace_id = $1 AND member_id = $2 AND status = 'applied'",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(active_img, 1, "staged image applied upon owner approval");
}

// ---------------------------------------------------------------------------
// Acceptance #2 & #9: Non-owner workspace admin refused across every edit/card/settings door
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn non_owner_admin_is_refused_across_all_edit_card_and_settings_doors_with_zero_writes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac2").await;
    let (admin_id, admin_email) = seed_human(&su, ws, "owner", "공간관리자", "admin").await;
    verify_human_email(&su, ws, admin_id).await;
    let (owner_id, owner_email) = seed_human(&su, ws, "member", "주인", "owner").await;
    let base = start_test_server_with_surfaces(app, vec![admin_email.to_ascii_lowercase()]).await;
    let ch = seed_channel(&su, ws, "general", admin_id).await;
    join_channel(&su, ws, ch, admin_id, "owner").await;
    join_channel(&su, ws, ch, owner_id, "member").await;

    let (agent_id, _) = seed_personal_key_agent(
        &su,
        ws,
        "secretbot",
        "원래이름",
        "claude-sonnet-secret",
        owner_id,
        json!({}),
    )
    .await;
    join_channel(&su, ws, ch, agent_id, "member").await;
    seed_profile(
        &su,
        ws,
        agent_id,
        owner_id,
        "주인 전용 비밀 지시문",
        Some("claude-sonnet-secret"),
    )
    .await;
    let (hosted_agent_id, _) =
        seed_personal_hosted_agent(&su, ws, "secrethost", "호스트개인비서", owner_id).await;
    join_channel(&su, ws, ch, hosted_agent_id, "member").await;
    let conn_id = seed_hosted_connection(&su, ws, hosted_agent_id, owner_id).await;

    // Additional personal hosted agents for confirm (`detected`), doorbell + expression-grant (`active`),
    // and OAuth preview/approve/deny (`pairing_pending` + `auth_mode='oauth'`).
    let (detected_hosted_id, _) =
        seed_personal_hosted_agent(&su, ws, "detechost", "감지개인비서", owner_id).await;
    join_channel(&su, ws, ch, detected_hosted_id, "member").await;
    let detected_conn_id =
        seed_detected_hosted_connection(&su, ws, detected_hosted_id, owner_id).await;

    let (active_hosted_id, _) =
        seed_personal_hosted_agent(&su, ws, "acthost", "활성개인비서", owner_id).await;
    join_channel(&su, ws, ch, active_hosted_id, "member").await;
    seed_profile(&su, ws, active_hosted_id, owner_id, "활성비서지시", None).await;
    let active_conn_id =
        seed_active_hosted_connection(&su, ws, active_hosted_id, owner_id, ch).await;
    seed_doorbell(&su, ws, active_conn_id, owner_id).await;

    let (oauth_hosted_id, _) =
        seed_personal_hosted_agent(&su, ws, "oauthhost", "오스개인비서", owner_id).await;
    join_channel(&su, ws, ch, oauth_hosted_id, "member").await;
    let oauth_conn_id = seed_oauth_pending_connection(&su, ws, oauth_hosted_id, owner_id).await;

    // Personal classified agent (`workspace` scope) carrying a legacy provider pin so we prove
    // that non-owner listed operators cannot read, overwrite, or clear it.
    let (pin_personal_id, _) = seed_classified_agent(
        &su,
        ws,
        AgentSeed {
            handle_prefix: "pinpers",
            display_name: "고정개인비서",
            model: "claude-sonnet-4-5",
            base_url: DEFAULT_AGENT_BASE_URL,
            owner: Some(owner_id),
            classification: Some("personal"),
            classification_status: "classified",
            classification_source: Some("self_registration"),
            co_managing_owner: None,
            invocation_scope: "workspace",
            subscription_harness: None,
            uses_owner_key: false,
            config: json!({}),
        },
    )
    .await;
    join_channel(&su, ws, ch, pin_personal_id, "member").await;
    seed_legacy_provider_pin(&su, ws, pin_personal_id, owner_id).await;

    // Seed three pending cards: name-only (`agent.rename`), mixed (`displayName`+`roleLabel`+image), tagline+preset.
    let (rename_card, _) = seed_run_and_approval_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_RENAME,
        json!({ "displayName": "바꾸려는새이름" }),
        false,
    )
    .await;
    let (mixed_card, mixed_staged) = seed_run_and_approval_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_PROFILE_UPDATE,
        json!({
            "displayName": "혼합침입이름",
            "tagline": "침입소개",
            "roleLabel": "침입역할",
        }),
        true,
    )
    .await;
    let (_, mixed_sha) = mixed_staged.expect("staged");
    let (tagline_card, _) = seed_run_and_approval_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_PROFILE_UPDATE,
        json!({
            "tagline": "소개단독침입",
            "avatar": { "source": "preset", "presetId": "comet" },
        }),
        false,
    )
    .await;

    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;

    // Owner issues one generic bearer credential on their personal key agent so revoke below
    // targets a real active credential (and proves owner positive create).
    let owner_cred_resp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/credentials"
        ))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "scopes": ["messages:write"], "label": "owner-cred" }))
        .send()
        .await
        .expect("owner issue credential");
    assert_eq!(
        owner_cred_resp.status().as_u16(),
        201,
        "personal agent owner must be able to issue generic credential"
    );
    let owner_cred_body: Value = owner_cred_resp.json().await.unwrap();
    let owner_cred_id: Uuid = owner_cred_body["credential"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    let audits_before = count_audits(&su, ws, None).await;
    let notifs_before = count_owner_notifications(&su, ws, None).await;

    // 1. Direct rename refused.
    let r = http
        .patch(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "관리자직접수정" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 403, "non-owner admin direct rename");

    // 2. Name-only card approve & reject refused.
    let (st, body) = decide_card(&http, &base, ws, rename_card, &admin_jwt, true).await;
    assert_eq!(st, 403, "non-owner admin name card approve: {body}");
    let (st, body) = decide_card(&http, &base, ws, rename_card, &admin_jwt, false).await;
    assert_eq!(st, 403, "non-owner admin name card reject: {body}");

    // 3. Mixed profile card approve, reject, and avatar preview refused.
    let (st, body) = decide_card(&http, &base, ws, mixed_card, &admin_jwt, true).await;
    assert_eq!(st, 403, "non-owner admin mixed card approve: {body}");
    let (st, body) = decide_card(&http, &base, ws, mixed_card, &admin_jwt, false).await;
    assert_eq!(st, 403, "non-owner admin mixed card reject: {body}");
    let preview = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/approvals/{mixed_card}/avatar-preview?v={mixed_sha}"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        preview.status().as_u16(),
        404,
        "non-owner admin staged avatar preview must be 404"
    );

    // 4. Tagline + preset avatar approval refused.
    let (st, body) = decide_card(&http, &base, ws, tagline_card, &admin_jwt, true).await;
    assert_eq!(st, 403, "non-owner admin tagline/preset approve: {body}");

    // 5. Instructions & model settings read + write refused.
    let r = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/profile"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 403, "non-owner admin GET profile");
    let r = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/profile"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "instructions": "덮어쓰기시도",
            "enabledTools": [],
            "triggers": { "mention": true }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 403, "non-owner admin PUT profile");
    let r = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/allowed-models"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        r.status().as_u16(),
        403,
        "non-owner admin GET allowed-models"
    );

    // 6. Connection settings read + write refused.
    let list_body: Value = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        list_body["connections"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["id"] != json!(conn_id.to_string())),
        "non-owner admin must see 0 personal connections of others: {list_body}"
    );
    for (method, path) in [
        (
            reqwest::Method::GET,
            format!("{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}"),
        ),
        (
            reqwest::Method::POST,
            format!("{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/pairing-challenge/regenerate"),
        ),
        (
            reqwest::Method::POST,
            format!("{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/disconnect"),
        ),
        (
            reqwest::Method::GET,
            format!("{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/dm-approvals"),
        ),
        // #6767 door merged from the track: the signal status of another person's
        // personal connection is owner-only like every connection read above.
        (
            reqwest::Method::GET,
            format!("{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/event-signal"),
        ),
        (
            reqwest::Method::GET,
            format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/credentials"),
        ),
        (
            reqwest::Method::GET,
            format!("{base}/v1/workspaces/{ws}/agents/{hosted_agent_id}/credentials"),
        ),
    ] {
        let resp = http
            .request(method.clone(), &path)
            .bearer_auth(&admin_jwt)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status().as_u16(),
            403,
            "non-owner admin {method} {path} must be 403"
        );
    }
    let liveness = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agents/{hosted_agent_id}/liveness"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        liveness.status().as_u16(),
        404,
        "non-owner admin GET personal liveness must be 404"
    );

    // 6b. Negative matrix rows: credentials create/revoke, hosted confirm,
    // doorbell register/unregister/ring, OAuth preview/approve/deny,
    // provider-pin get/clear/put, and expression-grant put.
    let cred_create = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/credentials"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "scopes": ["messages:write"], "label": "admin-try" }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        cred_create.status().as_u16(),
        403,
        "non-owner admin POST personal credentials must be 403"
    );
    let cred_create_body: Value = cred_create.json().await.unwrap();
    assert_eq!(cred_create_body["error"]["message"], "agent owner required");

    let cred_revoke = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/credentials/{owner_cred_id}/revoke"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "reason": "admin-try" }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        cred_revoke.status().as_u16(),
        403,
        "non-owner admin POST personal credential revoke must be 403"
    );
    let cred_revoke_body: Value = cred_revoke.json().await.unwrap();
    assert_eq!(cred_revoke_body["error"]["message"], "agent owner required");

    let confirm_resp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{detected_conn_id}/confirm"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "agentMemberId": detected_hosted_id,
            "audience": "/v1/mcp/agent-port",
            "approvedChannelIds": [ch],
            "approvedScopes": ["agent:port:connect"],
            "authMode": "static_bearer",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        confirm_resp.status().as_u16(),
        403,
        "non-owner admin POST hosted confirm must be 403"
    );
    let confirm_body: Value = confirm_resp.json().await.unwrap();
    assert_eq!(confirm_body["error"]["message"], "agent owner required");

    let bell_put = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{active_conn_id}/doorbell"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "url": "https://doorbell.example.invalid/overwrite",
            "secret": "crsr_live_admin_try_doorbell_secret",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        bell_put.status().as_u16(),
        403,
        "non-owner admin PUT personal doorbell must be 403"
    );
    let bell_put_body: Value = bell_put.json().await.unwrap();
    assert_eq!(bell_put_body["error"]["message"], "agent owner required");

    let bell_del = http
        .delete(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{active_conn_id}/doorbell"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        bell_del.status().as_u16(),
        403,
        "non-owner admin DELETE personal doorbell must be 403"
    );
    let bell_del_body: Value = bell_del.json().await.unwrap();
    assert_eq!(bell_del_body["error"]["message"], "agent owner required");

    let bell_ring = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{active_conn_id}/doorbell/ring"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        bell_ring.status().as_u16(),
        404,
        "non-owner admin POST personal doorbell ring must be non-disclosing 404"
    );
    let bell_ring_body: Value = bell_ring.json().await.unwrap();
    assert_eq!(
        bell_ring_body["error"]["message"],
        "hosted connection not found"
    );

    let oauth_req = obtain_oauth_request_envelope(&base).await;
    let encoded_oauth_req = momo_mcp::oauth::percent_encode_query_value(&oauth_req);
    let owner_preview_resp = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/oauth/authorization-requests/preview?request={encoded_oauth_req}"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        owner_preview_resp.status().as_u16(),
        200,
        "personal agent owner must preview their OAuth candidate"
    );
    let owner_preview: Value = owner_preview_resp.json().await.unwrap();
    assert!(
        owner_preview["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["connectionId"] == json!(oauth_conn_id.to_string())),
        "owner OAuth preview must list their personal connection: {owner_preview}"
    );
    let admin_preview_resp = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/oauth/authorization-requests/preview?request={encoded_oauth_req}"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(admin_preview_resp.status().as_u16(), 200);
    let admin_preview: Value = admin_preview_resp.json().await.unwrap();
    assert!(
        admin_preview["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["connectionId"] != json!(oauth_conn_id.to_string())),
        "non-owner admin OAuth preview must hide others' personal connections: {admin_preview}"
    );

    let oauth_approve = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/oauth/authorization-requests/approve"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "request": oauth_req,
            "connectionId": oauth_conn_id,
            "approvedScopes": ["agent:port:connect"],
            "approvedChannelIds": [ch],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        oauth_approve.status().as_u16(),
        404,
        "non-owner admin POST OAuth approve on personal connection must be 404"
    );
    let oauth_approve_body: Value = oauth_approve.json().await.unwrap();
    assert_eq!(oauth_approve_body["error"]["message"], "not found");

    let oauth_deny = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/oauth/authorization-requests/deny"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "request": oauth_req,
            "connectionId": oauth_conn_id,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        oauth_deny.status().as_u16(),
        404,
        "non-owner admin POST OAuth deny on personal connection must be 404"
    );
    let oauth_deny_body: Value = oauth_deny.json().await.unwrap();
    assert_eq!(oauth_deny_body["error"]["message"], "not found");

    // Provider-pin read, clear, and write by a listed non-owner operator must all be 403.
    let pin_get = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agents/{pin_personal_id}/provider-pin"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        pin_get.status().as_u16(),
        403,
        "non-owner listed operator GET personal provider-pin must be 403"
    );
    let pin_get_body: Value = pin_get.json().await.unwrap();
    assert_eq!(pin_get_body["error"]["message"], "agent owner required");

    let pin_clear = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{pin_personal_id}/provider-pin"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "kind": "default" }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        pin_clear.status().as_u16(),
        403,
        "non-owner listed operator clearing personal provider-pin must be 403"
    );
    let pin_clear_body: Value = pin_clear.json().await.unwrap();
    assert_eq!(pin_clear_body["error"]["message"], "agent owner required");

    let pin_put = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{pin_personal_id}/provider-pin"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "kind": "operator_env" }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        pin_put.status().as_u16(),
        403,
        "non-owner listed operator writing personal provider-pin must be 403"
    );
    let pin_put_body: Value = pin_put.json().await.unwrap();
    assert_eq!(pin_put_body["error"]["message"], "agent owner required");

    // Expression-grant write on another person's personal agent must be 403.
    let expr_grant = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{active_hosted_id}/expression-grant"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        expr_grant.status().as_u16(),
        403,
        "non-owner admin PUT personal expression-grant must be 403"
    );
    let expr_grant_body: Value = expr_grant.json().await.unwrap();
    assert_eq!(expr_grant_body["error"]["code"], "expression_role_required");

    // 7. Push approval audience agrees: owner=true, non-owner admin=false.
    let card = ApprovalCard {
        approval_id: rename_card,
        action_type: "workspace_action".into(),
        payload: json!({
            "action": {
                "id": ACTION_AGENT_RENAME,
                "pins": { "target": agent_id.to_string() },
            }
        }),
    };
    let (owner_push, admin_push) = with_tenant_tx(&su, ws, move |conn| {
        let card = card.clone();
        Box::pin(async move {
            let o = may_approve_in_tx(conn, ws, &card, owner_id).await?;
            let a = may_approve_in_tx(conn, ws, &card, admin_id).await?;
            Ok((o, a))
        })
    })
    .await
    .expect("push audience check");
    assert!(owner_push, "owner must be in push audience");
    assert!(
        !admin_push,
        "non-owner admin must NOT be in push audience for personal agent card"
    );

    // 8. Acceptance #2 & #9: ZERO storage mutations, ZERO audits, ZERO notifications.
    let row = sqlx::query(
        "SELECT m.display_name, m.avatar_image_id, \
                a.config->>'tagline' AS tagline, \
                a.config->>'roleLabel' AS role_label, \
                a.config->>'avatarPreset' AS avatar_preset, \
                ap.instructions, ap.version \
           FROM member m \
           JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
           JOIN agent_profile ap ON ap.workspace_id = m.workspace_id AND ap.agent_member_id = m.id \
          WHERE m.id = $1",
    )
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(row.get::<String, _>("display_name"), "원래이름");
    assert_eq!(row.get::<Option<Uuid>, _>("avatar_image_id"), None);
    assert_eq!(row.get::<Option<String>, _>("tagline"), None);
    assert_eq!(row.get::<Option<String>, _>("role_label"), None);
    assert_eq!(row.get::<Option<String>, _>("avatar_preset"), None);
    assert_eq!(
        row.get::<String, _>("instructions"),
        "주인 전용 비밀 지시문"
    );
    assert_eq!(row.get::<i32, _>("version"), 1);

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM approval WHERE id IN ($1, $2, $3) AND status = 'pending'",
    )
    .bind(rename_card)
    .bind(mixed_card)
    .bind(tagline_card)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(pending_count, 3, "all three cards must remain pending");

    // Verify zero storage writes across all added doors (credentials, confirm, doorbell, OAuth, pin, expression-grant).
    let active_cred_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token \
          WHERE workspace_id = $1 AND actor_member_id = $2 \
            AND kind = 'agent_bearer' AND revoked_at IS NULL",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        active_cred_count, 1,
        "refused admin create/revoke must leave only the owner's active credential"
    );
    let detected_status: String = sqlx::query_scalar(
        "SELECT status FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(detected_conn_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(detected_status, "detected");
    let (bell_url, bell_pending): (String, bool) = sqlx::query_as(
        "SELECT url, pending_trailing FROM hosted_agent_doorbell \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(ws)
    .bind(active_conn_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(bell_url, "https://doorbell.example.invalid/wake");
    assert!(
        !bell_pending,
        "refused doorbell ring must not arm trailing flag"
    );
    let ring_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_agent_doorbell_ring WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(ws)
    .bind(active_conn_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(ring_rows, 0, "refused doorbell ring must write 0 ring rows");
    let oauth_req_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_oauth_authorization_request WHERE workspace_id = $1",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        oauth_req_rows, 0,
        "refused OAuth approve/deny must write 0 rows"
    );
    let oauth_status: String = sqlx::query_scalar(
        "SELECT status FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(oauth_conn_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(oauth_status, "pairing_pending");
    let pin_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_provider_pin \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND kind = 'operator_env'",
    )
    .bind(ws)
    .bind(pin_personal_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        pin_rows, 1,
        "refused non-owner provider-pin clear/put must leave the legacy pin untouched"
    );
    let expr_grant_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM expression_agent_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(active_hosted_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        expr_grant_rows, 0,
        "refused non-owner expression-grant put must write 0 rows"
    );

    assert_eq!(
        count_audits(&su, ws, None).await,
        audits_before,
        "refused admin actions must write 0 audits"
    );
    assert_eq!(
        count_owner_notifications(&su, ws, None).await,
        notifs_before,
        "refused admin actions must write 0 notifications"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #4, #5, #9: Admin pause/suspend/remove, owner lock, retry idempotency
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn admin_stop_blocks_owner_resume_and_alias_enable_while_owner_pause_clears_and_retries_are_idempotent(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac45").await;
    let (ws_owner_id, ws_owner_email) = seed_human(&su, ws, "owner", "공간주인", "wsown").await;
    let (_ws_admin_id, ws_admin_email) = seed_human(&su, ws, "admin", "공간관리자", "wsadm").await;
    let (owner_id, owner_email) = seed_human(&su, ws, "member", "별칭주인", "aliasown").await;
    let (_mate_id, mate_email) = seed_human(&su, ws, "member", "일반팀원", "mate").await;

    let ws_owner_jwt = login(&http, &base, ws, &ws_owner_email).await;
    let ws_admin_jwt = login(&http, &base, ws, &ws_admin_email).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let mate_jwt = login(&http, &base, ws, &mate_email).await;

    // Owner enables a real personal alias (`classification = 'personal'`, `classified`).
    let alias_handle = format!("p6651-{}", &Uuid::new_v4().simple().to_string()[..8]);
    let enabled_resp = http
        .post(format!("{base}/v1/workspaces/{ws}/personal-agents"))
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "harness": "claude_code",
            "alias": alias_handle,
            "displayName": "내클로드",
        }))
        .send()
        .await
        .expect("enable personal alias");
    assert_eq!(enabled_resp.status().as_u16(), 201);
    let enabled: Value = enabled_resp.json().await.unwrap();
    let agent_id: Uuid = enabled["agent"]["id"].as_str().unwrap().parse().unwrap();

    // Seed owner-only profile settings so every pause/lift/retry response below proves
    // positive inclusion for the owner and zero-field redaction for a non-owner admin.
    let secret_pause_instructions = "주인전용비밀지시6651H1";
    let secret_pause_model = "claude-sonnet-secret-h1";
    sqlx::query(
        "INSERT INTO agent_profile \
           (agent_member_id, workspace_id, instructions, model_pref, effort_pref, enabled_tools, updated_by) \
         VALUES ($1, $2, $3, $4, 'high', '[\"web_search\"]'::jsonb, $5) \
         ON CONFLICT (agent_member_id) DO UPDATE \
           SET instructions = EXCLUDED.instructions, \
               model_pref = EXCLUDED.model_pref, \
               effort_pref = EXCLUDED.effort_pref, \
               enabled_tools = EXCLUDED.enabled_tools, \
               updated_by = EXCLUDED.updated_by",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(secret_pause_instructions)
    .bind(secret_pause_model)
    .bind(owner_id)
    .execute(&su)
    .await
    .expect("seed personal profile for pause redaction test");

    // 1. Owner pauses and clears their own pause; owner response keeps full profile; 0 owner notifications.
    let r = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/pause"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "paused": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 200);
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["profile"]["paused"], true);
    assert_eq!(body["profile"]["pausedByAdmin"], false);
    assert_eq!(body["profile"]["instructions"], secret_pause_instructions);
    assert_eq!(body["profile"]["modelPref"], secret_pause_model);
    assert_eq!(body["profile"]["effortPref"], "high");
    assert_eq!(body["profile"]["enabledTools"], json!(["web_search"]));
    assert_eq!(count_owner_notifications(&su, ws, Some(owner_id)).await, 0);

    let r = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/pause"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "paused": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 200);
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["profile"]["paused"], false);
    assert_eq!(body["profile"]["instructions"], secret_pause_instructions);

    // 2. Owner disables alias; non-owner admin cannot reinstate an owner-disabled alias; owner re-enables.
    let r = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/personal-agents/{agent_id}/disable"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 200);
    let reinstate_refused = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/members/{agent_id}/reinstate"
        ))
        .bearer_auth(&ws_owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        reinstate_refused.status().as_u16(),
        403,
        "admin must not reinstate a personal agent disabled by its owner"
    );
    let reenabled = http
        .post(format!("{base}/v1/workspaces/{ws}/personal-agents"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "harness": "claude_code" }))
        .send()
        .await
        .unwrap();
    assert_eq!(reenabled.status().as_u16(), 200);

    // 3. Admin pause TWICE → 1 actual change, 1 audit, 1 notification, AND 0 owner-only fields leaked on apply + NoOp retry.
    let pause_audits_before = count_audits(&su, ws, Some("agent.profile.paused")).await;
    let first_admin_pause = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/pause"))
        .bearer_auth(&ws_owner_jwt)
        .json(&json!({ "paused": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(first_admin_pause.status().as_u16(), 200);
    let first_raw = first_admin_pause.text().await.unwrap();
    let first_body: Value = serde_json::from_str(&first_raw).unwrap();
    assert_pause_response_redacted(
        "ApplyAdminPause",
        &first_raw,
        &first_body,
        secret_pause_instructions,
        secret_pause_model,
        true,
        true,
    );
    let version_after_first = first_body["profile"]["version"].as_i64().unwrap();

    let second_admin_pause = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/pause"))
        .bearer_auth(&ws_owner_jwt)
        .json(&json!({ "paused": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(second_admin_pause.status().as_u16(), 200);
    let second_raw = second_admin_pause.text().await.unwrap();
    let second_body: Value = serde_json::from_str(&second_raw).unwrap();
    assert_pause_response_redacted(
        "NoOpAdminPauseRetry",
        &second_raw,
        &second_body,
        secret_pause_instructions,
        secret_pause_model,
        true,
        true,
    );
    assert_eq!(
        second_body["profile"]["version"].as_i64(),
        Some(version_after_first),
        "duplicate admin pause must be a no-op"
    );
    assert_eq!(
        count_audits(&su, ws, Some("agent.profile.paused")).await - pause_audits_before,
        1,
        "duplicate admin pause must write exactly 1 audit"
    );
    assert_eq!(
        count_owner_notifications(&su, ws, Some(owner_id)).await,
        1,
        "duplicate admin pause must write exactly 1 owner notification"
    );

    // 4. After admin pause: owner resume AND owner alias enable both FAIL (409), and owner cannot downgrade paused_by_admin.
    let owner_downgrade = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/pause"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "paused": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(owner_downgrade.status().as_u16(), 200);
    let downgrade_body: Value = owner_downgrade.json().await.unwrap();
    assert_eq!(
        downgrade_body["profile"]["pausedByAdmin"], true,
        "owner pausing again must not clear pausedByAdmin"
    );

    let owner_resume = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/pause"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "paused": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(owner_resume.status().as_u16(), 409);
    let resume_err: Value = owner_resume.json().await.unwrap();
    assert_eq!(
        resume_err["error"]["code"],
        CODE_PERSONAL_AGENT_ADMIN_PAUSED
    );

    let owner_alias_enable = http
        .post(format!("{base}/v1/workspaces/{ws}/personal-agents"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "harness": "claude_code" }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        owner_alias_enable.status().as_u16(),
        409,
        "alias enable must fail after admin pause"
    );
    let enable_err: Value = owner_alias_enable.json().await.unwrap();
    assert_eq!(enable_err["error"]["code"], "personal_agent_suspended");

    // Notification visibility: owner sees 1; admin & teammate see 0.
    let owner_notifs: Value = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agent-owner-notifications"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(owner_notifs["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(owner_notifs["notifications"][0]["action"], "paused");
    for (label, jwt) in [("admin", &ws_owner_jwt), ("teammate", &mate_jwt)] {
        let seen: Value = http
            .get(format!(
                "{base}/v1/workspaces/{ws}/agent-owner-notifications"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            seen["notifications"].as_array().unwrap().is_empty(),
            "{label} must not see owner's notifications: {seen}"
        );
    }

    // 4b. Admin lifts the active admin pause (200, redacted); repeating `paused: false` once no
    // admin pause remains is refused (403, ADR-0229 R05/R06) with 0 writes, 0 audits, and 0 leaks.
    let resume_audits_before = count_audits(&su, ws, Some("agent.profile.resumed")).await;
    let admin_lift = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/pause"))
        .bearer_auth(&ws_owner_jwt)
        .json(&json!({ "paused": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(admin_lift.status().as_u16(), 200);
    let lift_raw = admin_lift.text().await.unwrap();
    let lift_body: Value = serde_json::from_str(&lift_raw).unwrap();
    assert_pause_response_redacted(
        "ApplyAdminLift",
        &lift_raw,
        &lift_body,
        secret_pause_instructions,
        secret_pause_model,
        false,
        false,
    );
    let version_after_lift = lift_body["profile"]["version"].as_i64().unwrap();
    assert_eq!(
        count_audits(&su, ws, Some("agent.profile.resumed")).await - resume_audits_before,
        1,
        "admin lift must write exactly 1 resume audit"
    );

    let admin_lift_retry = http
        .put(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/pause"))
        .bearer_auth(&ws_owner_jwt)
        .json(&json!({ "paused": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        admin_lift_retry.status().as_u16(),
        403,
        "repeating paused=false after admin pause is already cleared must be refused"
    );
    let lift_retry_raw = admin_lift_retry.text().await.unwrap();
    assert!(
        !lift_retry_raw.contains(secret_pause_instructions)
            && !lift_retry_raw.contains(secret_pause_model),
        "refused admin lift retry must not leak owner-only profile fields: {lift_retry_raw}"
    );
    assert_eq!(
        count_audits(&su, ws, Some("agent.profile.resumed")).await - resume_audits_before,
        1,
        "refused admin lift retry must write 0 additional audits"
    );
    assert_eq!(
        count_owner_notifications(&su, ws, Some(owner_id)).await,
        1,
        "admin lift and refused retry must write 0 owner notifications"
    );
    let (paused_after_retry, paused_by_admin_after_retry, version_after_retry): (bool, bool, i32) =
        sqlx::query_as(
            "SELECT paused, paused_by_admin, version FROM agent_profile \
              WHERE workspace_id = $1 AND agent_member_id = $2",
        )
        .bind(ws)
        .bind(agent_id)
        .fetch_one(&su)
        .await
        .unwrap();
    assert!(!paused_after_retry);
    assert!(!paused_by_admin_after_retry);
    assert_eq!(i64::from(version_after_retry), version_after_lift);

    // 5. Admin suspend TWICE → 1 actual change, 1 audit, 1 notification; alias enable fails.
    let susp_audits_before = count_audits(&su, ws, Some("member.suspended")).await;
    let first_suspend = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/members/{agent_id}/suspend"
        ))
        .bearer_auth(&ws_owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(first_suspend.status().as_u16(), 200);
    let second_suspend = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/members/{agent_id}/suspend"
        ))
        .bearer_auth(&ws_owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(second_suspend.status().as_u16(), 409);
    assert_eq!(
        count_audits(&su, ws, Some("member.suspended")).await - susp_audits_before,
        1
    );
    assert_eq!(count_owner_notifications(&su, ws, Some(owner_id)).await, 2);
    let enable_after_suspend = http
        .post(format!("{base}/v1/workspaces/{ws}/personal-agents"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "harness": "claude_code" }))
        .send()
        .await
        .unwrap();
    assert_eq!(enable_after_suspend.status().as_u16(), 409);
    let enable_after_suspend_err: Value = enable_after_suspend.json().await.unwrap();
    assert_eq!(
        enable_after_suspend_err["error"]["code"],
        "personal_agent_suspended"
    );

    // 6. Admin remove TWICE → 1 actual change, 1 audit, 1 notification.
    let rem_audits_before = count_audits(&su, ws, Some("member.removed")).await;
    let first_remove = http
        .delete(format!("{base}/v1/workspaces/{ws}/members/{agent_id}"))
        .bearer_auth(&ws_owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(first_remove.status().as_u16(), 200);
    let second_remove = http
        .delete(format!("{base}/v1/workspaces/{ws}/members/{agent_id}"))
        .bearer_auth(&ws_owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(second_remove.status().as_u16(), 404);
    assert_eq!(
        count_audits(&su, ws, Some("member.removed")).await - rem_audits_before,
        1
    );
    assert_eq!(count_owner_notifications(&su, ws, Some(owner_id)).await, 3);

    // 7. ADR-0128 hierarchy: workspace `admin` cannot stop or remove workspace `owner`'s personal agent.
    let (ws_owner_personal, _) = seed_personal_key_agent(
        &su,
        ws,
        "ownerpet",
        "대표에이전트",
        "claude-sonnet-4-5",
        ws_owner_id,
        json!({}),
    )
    .await;
    let audits_pre_hier = count_audits(&su, ws, None).await;
    let notifs_pre_hier = count_owner_notifications(&su, ws, None).await;
    assert_eq!(
        http.put(format!(
            "{base}/v1/workspaces/{ws}/agents/{ws_owner_personal}/pause"
        ))
        .bearer_auth(&ws_admin_jwt)
        .json(&json!({ "paused": true }))
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        403
    );
    assert_eq!(
        http.post(format!(
            "{base}/v1/workspaces/{ws}/members/{ws_owner_personal}/suspend"
        ))
        .bearer_auth(&ws_admin_jwt)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        403
    );
    assert_eq!(
        http.delete(format!(
            "{base}/v1/workspaces/{ws}/members/{ws_owner_personal}"
        ))
        .bearer_auth(&ws_admin_jwt)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        403
    );
    assert_eq!(count_audits(&su, ws, None).await, audits_pre_hier);
    assert_eq!(
        count_owner_notifications(&su, ws, None).await,
        notifs_pre_hier
    );
}

// ---------------------------------------------------------------------------
// Acceptance #6 & #9: Departed owner & other-workspace owner refused
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn departed_owner_and_other_workspace_owner_edits_are_refused() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws_a = seed_workspace(&su, "ac6a").await;
    let ws_b = seed_workspace(&su, "ac6b").await;
    let (admin_a, admin_a_email) = seed_human(&su, ws_a, "owner", "공간A관리자", "adma").await;
    let (owner_a, owner_a_email) = seed_human(&su, ws_a, "member", "떠날주인", "depa").await;
    let (_owner_b, owner_b_email) = seed_human(&su, ws_b, "owner", "공간B주인", "ownb").await;
    let ch_a = seed_channel(&su, ws_a, "general", admin_a).await;
    join_channel(&su, ws_a, ch_a, admin_a, "owner").await;
    join_channel(&su, ws_a, ch_a, owner_a, "member").await;

    let (agent_a, _) =
        seed_personal_hosted_agent(&su, ws_a, "orphanbot", "유지이름", owner_a).await;
    join_channel(&su, ws_a, ch_a, agent_a, "member").await;
    seed_profile(&su, ws_a, agent_a, owner_a, "원래지시", None).await;
    let conn_a = seed_hosted_connection(&su, ws_a, agent_a, owner_a).await;

    let departed_jwt = login(&http, &base, ws_a, &owner_a_email).await;
    let other_ws_jwt = login(&http, &base, ws_b, &owner_b_email).await;
    let admin_a_jwt = login(&http, &base, ws_a, &admin_a_email).await;

    // Owner leaves workspace A.
    let leave = http
        .delete(format!("{base}/v1/workspaces/{ws_a}/members/me"))
        .bearer_auth(&departed_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(leave.status().as_u16(), 200);

    let audits_before = count_audits(&su, ws_a, None).await;
    let notifs_before = count_owner_notifications(&su, ws_a, None).await;

    // Both the departed owner and workspace B's owner are refused on every edit/settings route.
    for (label, jwt) in [
        ("departed owner", &departed_jwt),
        ("other workspace owner", &other_ws_jwt),
    ] {
        let r1 = http
            .patch(format!("{base}/v1/workspaces/{ws_a}/agents/{agent_a}"))
            .bearer_auth(jwt)
            .json(&json!({ "displayName": "외부수정" }))
            .send()
            .await
            .unwrap();
        assert!(
            matches!(r1.status().as_u16(), 401 | 403),
            "{label} rename status={}",
            r1.status()
        );
        let r2 = http
            .put(format!(
                "{base}/v1/workspaces/{ws_a}/agents/{agent_a}/profile"
            ))
            .bearer_auth(jwt)
            .json(&json!({
                "instructions": "외부지시",
                "enabledTools": [],
                "triggers": { "mention": true }
            }))
            .send()
            .await
            .unwrap();
        assert!(
            matches!(r2.status().as_u16(), 401 | 403),
            "{label} profile status={}",
            r2.status()
        );
        let r3 = http
            .get(format!(
                "{base}/v1/workspaces/{ws_a}/hosted-agent-connections/{conn_a}"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap();
        assert!(
            matches!(r3.status().as_u16(), 401 | 403),
            "{label} connection status={}",
            r3.status()
        );
    }

    let still_name: String = sqlx::query_scalar("SELECT display_name FROM member WHERE id = $1")
        .bind(agent_a)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(still_name, "유지이름");
    assert_eq!(count_audits(&su, ws_a, None).await, audits_before);
    assert_eq!(
        count_owner_notifications(&su, ws_a, None).await,
        notifs_before
    );

    // Workspace A admin removes the departed owner's orphaned personal agent: succeeds, 0 notifications, audit notes owner absence.
    let rem = http
        .delete(format!("{base}/v1/workspaces/{ws_a}/members/{agent_a}"))
        .bearer_auth(&admin_a_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(rem.status().as_u16(), 200);
    assert_eq!(
        count_owner_notifications(&su, ws_a, None).await,
        notifs_before,
        "departed owner gets 0 notifications"
    );
    let detail: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'member.removed' AND subject_member_id = $2 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws_a)
    .bind(agent_a)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(detail["owner_notified"], false);
    assert_eq!(
        detail["owner_notification_reason"],
        "owner_absent_or_inactive"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #7: 3-role read comparison (owner vs workspace admin vs regular member)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn three_role_read_comparison_hides_instructions_model_and_connection_from_admin_and_member()
{
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac7").await;
    let (admin_id, admin_email) = seed_human(&su, ws, "owner", "관리자", "adm7").await;
    let (owner_id, owner_email) = seed_human(&su, ws, "member", "주인", "own7").await;
    let (mate_id, mate_email) = seed_human(&su, ws, "member", "팀원", "mat7").await;
    let ch = seed_channel(&su, ws, "general", admin_id).await;
    join_channel(&su, ws, ch, admin_id, "owner").await;
    join_channel(&su, ws, ch, owner_id, "member").await;
    join_channel(&su, ws, ch, mate_id, "member").await;

    let secret_model = "claude-sonnet-personal-6651-secret";
    let secret_instructions = "절대비공개개인에이전트지시6651";
    let (agent_id, _) = seed_personal_key_agent(
        &su,
        ws,
        "view3",
        "개인비서표시이름",
        secret_model,
        owner_id,
        json!({
            "tagline": "공개소개",
            "roleLabel": "공개역할",
        }),
    )
    .await;
    join_channel(&su, ws, ch, agent_id, "member").await;
    seed_profile(
        &su,
        ws,
        agent_id,
        owner_id,
        secret_instructions,
        Some(secret_model),
    )
    .await;
    let (hosted_agent_id, _) =
        seed_personal_hosted_agent(&su, ws, "view3host", "개인호스트비서", owner_id).await;
    join_channel(&su, ws, ch, hosted_agent_id, "member").await;
    let conn_id = seed_hosted_connection(&su, ws, hosted_agent_id, owner_id).await;

    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let mate_jwt = login(&http, &base, ws, &mate_email).await;

    // 1. Owner sees instructions, model, and connection.
    let owner_roster: Value = http
        .get(format!("{base}/v1/workspaces/{ws}/roster"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let owner_row = owner_roster["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == json!(agent_id.to_string()))
        .expect("agent on owner roster");
    assert_eq!(owner_row["agentModel"], secret_model);
    assert_eq!(owner_row["tagline"], "공개소개");

    let owner_profile: Value = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/profile"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        owner_profile["profile"]["instructions"],
        secret_instructions
    );

    let owner_allowed = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/allowed-models"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(owner_allowed.status().as_u16(), 200);

    let owner_conns: Value = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        owner_conns["connections"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == json!(conn_id.to_string())),
        "owner must see their personal connection: {owner_conns}"
    );
    assert_eq!(
        http.get(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        200
    );
    // The non-admin owner reads their own connection's signal status (#6767 door).
    let owner_signal = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/event-signal"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        owner_signal.status().as_u16(),
        200,
        "non-admin owner must read their own connection's signal status"
    );
    let owner_signal: Value = owner_signal.json().await.unwrap();
    assert_eq!(owner_signal["connectionId"], json!(conn_id.to_string()));
    assert_eq!(
        http.get(format!(
            "{base}/v1/workspaces/{ws}/agents/{hosted_agent_id}/liveness"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        200
    );

    // 2. Non-owner workspace admin AND regular member: 0 hidden fields across every read endpoint.
    for (label, jwt) in [
        ("workspace admin", &admin_jwt),
        ("regular member", &mate_jwt),
    ] {
        let roster: Value = http
            .get(format!("{base}/v1/workspaces/{ws}/roster"))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let row = roster["members"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == json!(agent_id.to_string()))
            .expect("agent on viewer roster");
        assert_eq!(row["displayName"], "개인비서표시이름");
        assert_eq!(row["tagline"], "공개소개");
        assert_eq!(row["roleLabel"], "공개역할");
        assert!(
            row.get("agentModel").is_none(),
            "{label} roster leaked agentModel: {row}"
        );
        assert!(
            row.get("maxConcurrentRuns").is_none(),
            "{label} roster leaked maxConcurrentRuns: {row}"
        );
        assert!(
            row.get("maxRunSteps").is_none(),
            "{label} roster leaked maxRunSteps: {row}"
        );
        let row_str = row.to_string();
        assert!(
            !row_str.contains(secret_model),
            "{label} roster leaked model string"
        );
        assert!(
            !row_str.contains(secret_instructions),
            "{label} roster leaked instructions"
        );
        let hosted_row = roster["members"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == json!(hosted_agent_id.to_string()))
            .expect("hosted agent on viewer roster");
        assert!(
            hosted_row.get("agentModel").is_none(),
            "{label} roster leaked hosted personal agentModel: {hosted_row}"
        );

        let prof = http
            .get(format!(
                "{base}/v1/workspaces/{ws}/agents/{agent_id}/profile"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap();
        assert_eq!(
            prof.status().as_u16(),
            403,
            "{label} GET profile must be 403"
        );
        assert!(!prof.text().await.unwrap().contains(secret_instructions));

        let models = http
            .get(format!(
                "{base}/v1/workspaces/{ws}/agents/{agent_id}/allowed-models"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap();
        assert_eq!(
            models.status().as_u16(),
            403,
            "{label} GET allowed-models must be 403"
        );
        assert!(!models.text().await.unwrap().contains(secret_model));

        let conns: Value = http
            .get(format!(
                "{base}/v1/workspaces/{ws}/hosted-agent-connections"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            conns["connections"]
                .as_array()
                .unwrap()
                .iter()
                .all(|c| c["id"] != json!(conn_id.to_string())),
            "{label} connection list leaked personal connection: {conns}"
        );

        assert_eq!(
            http.get(format!(
                "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            403,
            "{label} GET personal connection must be 403"
        );
        assert_eq!(
            http.get(format!(
                "{base}/v1/workspaces/{ws}/agents/{agent_id}/credentials"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            403,
            "{label} GET personal credentials must be 403"
        );
        assert_eq!(
            http.get(format!(
                "{base}/v1/workspaces/{ws}/agents/{hosted_agent_id}/credentials"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            403,
            "{label} GET personal hosted credentials must be 403"
        );
        assert_eq!(
            http.get(format!(
                "{base}/v1/workspaces/{ws}/agents/{hosted_agent_id}/liveness"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            404,
            "{label} GET personal liveness must be 404"
        );
    }
}

// ---------------------------------------------------------------------------
// Merge with #6760 (personal external connections): connection read ·
// disconnect stay owner-only, also for a personal agent whose own member row
// is no longer active.
// ---------------------------------------------------------------------------

/// ADR-0229 R04 (connection settings read · write = owner only) and ADR-0162
/// 증보 13 PX1 (a personal connection's owner disconnects it; a workspace admin's
/// acts on it are stopping and removing the agent). A member's own external
/// connection (#6760: `agent.personal_external_owner_id` set) and a personal
/// agent without that column both go through the one classification gate, so a
/// non-owner admin's read and disconnect are refused (403, `agent owner
/// required`) with nothing written, while the owner reads it (positive control).
/// The liveness door keeps the owner-only rule when the personal agent itself is
/// suspended: the owner still reads it (200), a non-owner admin
/// and a teammate who share the channel get the not-found answer.
#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn personal_connection_read_and_disconnect_stay_owner_only_including_external_and_suspended_agents(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "px1").await;
    let (admin_id, admin_email) = seed_human(&su, ws, "owner", "관리자", "admpx").await;
    let (owner_id, owner_email) = seed_human(&su, ws, "member", "주인", "ownpx").await;
    let (mate_id, mate_email) = seed_human(&su, ws, "member", "팀원", "matpx").await;
    let ch = seed_channel(&su, ws, "general", admin_id).await;
    join_channel(&su, ws, ch, admin_id, "owner").await;
    join_channel(&su, ws, ch, owner_id, "member").await;
    join_channel(&su, ws, ch, mate_id, "member").await;

    verify_human_email(&su, ws, admin_id).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let mate_jwt = login(&http, &base, ws, &mate_email).await;

    // A member's own external connection, registered through the real #6760 door
    // (workspace switch R87 on, the member registers with invocationScope owner_channels).
    let switch_on = http
        .patch(format!("{base}/v1/workspaces/{ws}/settings"))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "member_personal_hosted_connections": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(switch_on.status().as_u16(), 200, "turning R87 on");
    let registered = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections"
        ))
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "displayName": "바깥개인비서",
            "handle": format!("pxext{}", &Uuid::new_v4().simple().to_string()[..8]),
            "invocationScope": "owner_channels",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        registered.status().as_u16(),
        201,
        "the member registers their own connection"
    );
    let registered: Value = registered.json().await.unwrap();
    let external_conn: Uuid = registered["connection"]["id"]
        .as_str()
        .and_then(|id| id.parse().ok())
        .unwrap_or_else(|| panic!("registered connection id: {registered}"));
    let external_id: Uuid = registered["connection"]["agentMemberId"]
        .as_str()
        .and_then(|id| id.parse().ok())
        .unwrap_or_else(|| panic!("registered agent id: {registered}"));
    // The stored row is what the gate reads: classified personal, owned by the member.
    let (classification, classification_status, owner_human, external_owner): (
        Option<String>,
        String,
        Option<Uuid>,
        Option<Uuid>,
    ) = sqlx::query_as(
        "SELECT classification, classification_status::text, owner_human_id, \
                personal_external_owner_id \
           FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(external_id)
    .fetch_one(&su)
    .await
    .expect("read the registered agent");
    assert_eq!(classification.as_deref(), Some("personal"));
    assert_eq!(classification_status, "classified");
    assert_eq!(owner_human, Some(owner_id));
    assert_eq!(external_owner, Some(owner_id));

    // A personal agent without personal_external_owner_id (a subscription harness).
    let (harness_id, _) =
        seed_personal_hosted_agent(&su, ws, "pxsub", "구독개인비서", owner_id).await;
    join_channel(&su, ws, ch, harness_id, "member").await;
    let harness_conn = seed_hosted_connection(&su, ws, harness_id, owner_id).await;

    let connection_status = |conn_id: Uuid| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, String>(
                "SELECT status::text FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2",
            )
            .bind(ws)
            .bind(conn_id)
            .fetch_one(&su)
            .await
            .expect("connection status")
        }
    };
    let audits_before = count_audits(&su, ws, None).await;

    for (label, conn_id) in [("external", external_conn), ("harness", harness_conn)] {
        // Positive control: the owner reads their own connection.
        let owner_read = http
            .get(format!(
                "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}"
            ))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap();
        assert_eq!(
            owner_read.status().as_u16(),
            200,
            "{label}: the owner must read their own connection"
        );

        // Non-owner admin: read and disconnect refused with the owner code.
        for (method, path) in [
            (
                reqwest::Method::GET,
                format!("{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}"),
            ),
            (
                reqwest::Method::POST,
                format!("{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/disconnect"),
            ),
            (
                reqwest::Method::POST,
                format!("{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/pairing-challenge/regenerate"),
            ),
        ] {
            let resp = http
                .request(method.clone(), &path)
                .bearer_auth(&admin_jwt)
                .send()
                .await
                .unwrap();
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            assert_eq!(
                status, 403,
                "{label}: non-owner admin {method} {path} must be 403: {body}"
            );
            assert!(
                body.contains("agent owner required"),
                "{label}: non-owner admin {method} {path} must get the owner code: {body}"
            );
        }
        // A teammate who is not the owner: the same refusal on read.
        let mate_read = http
            .get(format!(
                "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}"
            ))
            .bearer_auth(&mate_jwt)
            .send()
            .await
            .unwrap();
        assert_eq!(
            mate_read.status().as_u16(),
            403,
            "{label}: a teammate must not read another member's connection"
        );
        assert_eq!(
            connection_status(conn_id).await,
            "pairing_pending",
            "{label}: the refused disconnect must leave the connection as it was"
        );
    }
    assert_eq!(
        count_audits(&su, ws, None).await,
        audits_before,
        "refused reads and disconnects write no audit row"
    );
    assert_eq!(
        count_owner_notifications(&su, ws, None).await,
        0,
        "refused reads and disconnects write no owner notification"
    );

    // The personal agent itself suspended: the liveness owner check still applies.
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(harness_id)
        .execute(&su)
        .await
        .expect("suspend the personal agent");
    let liveness = |jwt: String| {
        let http = http.clone();
        let base = base.clone();
        async move {
            http.get(format!(
                "{base}/v1/workspaces/{ws}/agents/{harness_id}/liveness"
            ))
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
        }
    };
    assert_eq!(
        liveness(owner_jwt.clone()).await,
        200,
        "the owner still reads a suspended personal agent's liveness"
    );
    assert_eq!(
        liveness(admin_jwt.clone()).await,
        404,
        "a non-owner admin sharing the channel must not read a suspended personal agent's liveness"
    );
    assert_eq!(
        liveness(mate_jwt.clone()).await,
        404,
        "a teammate sharing the channel must not read a suspended personal agent's liveness"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #8: Team agent regression + Pending classification guard intact
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn team_agent_regression_and_pending_classification_guard_remain_intact() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac8").await;
    let (admin_id, admin_email) = seed_human(&su, ws, "owner", "관리자", "adm8").await;
    let (co_owner_id, co_owner_email) = seed_human(&su, ws, "member", "공동주인", "co8").await;
    let (mate_id, mate_email) = seed_human(&su, ws, "member", "일반팀원", "mat8").await;
    let ch = seed_channel(&su, ws, "general", admin_id).await;
    join_channel(&su, ws, ch, admin_id, "owner").await;
    join_channel(&su, ws, ch, co_owner_id, "member").await;
    join_channel(&su, ws, ch, mate_id, "member").await;

    // 1. Classified Team agent with co-managing owner (managed for edit/card + hosted for connection).
    let (team_agent, _) = seed_classified_agent(
        &su,
        ws,
        AgentSeed {
            handle_prefix: "teambot",
            display_name: "팀에이전트",
            model: "gpt-4o",
            base_url: DEFAULT_AGENT_BASE_URL,
            owner: Some(co_owner_id),
            classification: Some("team"),
            classification_status: "classified",
            classification_source: Some("team_registration"),
            co_managing_owner: Some(co_owner_id),
            invocation_scope: "workspace",
            subscription_harness: None,
            uses_owner_key: false,
            config: json!({}),
        },
    )
    .await;
    join_channel(&su, ws, ch, team_agent, "member").await;
    seed_profile(&su, ws, team_agent, admin_id, "팀 기본 지시", None).await;
    let (team_hosted_agent, _) = seed_classified_agent(
        &su,
        ws,
        AgentSeed {
            handle_prefix: "teamhost",
            display_name: "팀호스트에이전트",
            model: HOSTED_SENTINEL_MODEL,
            base_url: HOSTED_SENTINEL_BASE_URL,
            owner: Some(co_owner_id),
            classification: Some("team"),
            classification_status: "classified",
            classification_source: Some("team_registration"),
            co_managing_owner: Some(co_owner_id),
            invocation_scope: "workspace",
            subscription_harness: None,
            uses_owner_key: false,
            config: json!({ "execution_mode": "hosted_dial_in" }),
        },
    )
    .await;
    join_channel(&su, ws, ch, team_hosted_agent, "member").await;
    let team_conn = seed_hosted_connection(&su, ws, team_hosted_agent, admin_id).await;

    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let co_owner_jwt = login(&http, &base, ws, &co_owner_email).await;
    let mate_jwt = login(&http, &base, ws, &mate_email).await;

    // Both admin and the registered owner (here also the co-managing owner) can edit
    // the team agent — the unchanged pre-#6651 rule (Acceptance #8); a regular member cannot.
    assert_eq!(
        http.patch(format!("{base}/v1/workspaces/{ws}/agents/{team_agent}"))
            .bearer_auth(&admin_jwt)
            .json(&json!({ "displayName": "관리자팀이름" }))
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        200
    );
    assert_eq!(
        http.patch(format!("{base}/v1/workspaces/{ws}/agents/{team_agent}"))
            .bearer_auth(&co_owner_jwt)
            .json(&json!({ "displayName": "공동주인팀이름" }))
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        200
    );
    assert_eq!(
        http.patch(format!("{base}/v1/workspaces/{ws}/agents/{team_agent}"))
            .bearer_auth(&mate_jwt)
            .json(&json!({ "displayName": "팀원침입" }))
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        403
    );
    // Admin can still read/write team profile, approve team cards, and manage team connections.
    assert_eq!(
        http.get(format!(
            "{base}/v1/workspaces/{ws}/agents/{team_agent}/profile"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        200
    );
    assert_eq!(
        http.get(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{team_conn}"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        200
    );
    // The team connection's signal status keeps the admin rule (#6767 door):
    // the admin reads it, a plain teammate is refused.
    assert_eq!(
        http.get(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{team_conn}/event-signal"
        ))
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        200,
        "admin must still read a team connection's signal status"
    );
    assert_eq!(
        http.get(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{team_conn}/event-signal"
        ))
        .bearer_auth(&mate_jwt)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16(),
        403,
        "a non-admin teammate must not read a team connection's signal status"
    );
    let (team_card, _) = seed_run_and_approval_card(
        &su,
        ws,
        ch,
        team_agent,
        ACTION_AGENT_RENAME,
        json!({ "displayName": "팀카드이름" }),
        false,
    )
    .await;
    let (st, body) = decide_card(&http, &base, ws, team_card, &admin_jwt, true).await;
    assert_eq!(st, 200, "admin must approve team rename card: {body}");

    // 2. Pending classification row preserves existing admin edit AND existing #6521 pending guard.
    let (pending_agent, _) = seed_classified_agent(
        &su,
        ws,
        AgentSeed {
            handle_prefix: "pendbot",
            display_name: "보류에이전트",
            model: "gpt-4o",
            base_url: DEFAULT_AGENT_BASE_URL,
            owner: Some(co_owner_id),
            classification: None,
            classification_status: "pending",
            classification_source: None,
            co_managing_owner: None,
            invocation_scope: "owner_only",
            subscription_harness: None,
            uses_owner_key: true,
            config: json!({}),
        },
    )
    .await;
    join_channel(&su, ws, ch, pending_agent, "member").await;
    // Pending guard on personal-billed run (`POST /channels/{ch}/agent-runs`) remains intact (`409 classification_pending`).
    let run_resp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/agent-runs"
        ))
        .bearer_auth(&co_owner_jwt)
        .json(&json!({
            "agent_member_id": pending_agent,
            "client_run_id": Uuid::new_v4(),
            "input": {
                "type": "work",
                "title": "보류 가드 확인",
                "brief": "분류 보류 상태에서 개인 키 작업 요청 거절 확인",
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(run_resp.status().as_u16(), 409);
    let run_body: Value = run_resp.json().await.unwrap();
    assert_eq!(run_body["error"]["code"], CODE_CLASSIFICATION_PENDING);
}

// ---------------------------------------------------------------------------
// RLS FORCE + role lockdown on `agent_owner_notification`
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn agent_owner_notification_rls_force_and_role_lockdown() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;

    let (rls, force): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity \
           FROM pg_class WHERE oid = 'public.agent_owner_notification'::regclass",
    )
    .fetch_one(&su)
    .await
    .expect("rls flags");
    assert!(rls && force, "agent_owner_notification must have FORCE RLS");

    // Verify role lockdown privileges.
    for (role, priv_name, expected) in [
        ("momo_app", "SELECT", true),
        ("momo_app", "INSERT", true),
        ("momo_app", "UPDATE", true),
        ("momo_app", "DELETE", false),
        ("momo_relay", "SELECT", false),
        ("momo_worker", "SELECT", false),
        ("momo_notifier", "SELECT", false),
    ] {
        let has: bool = sqlx::query_scalar(
            "SELECT has_table_privilege($1, 'public.agent_owner_notification', $2)",
        )
        .bind(role)
        .bind(priv_name)
        .fetch_one(&su)
        .await
        .expect("priv check");
        assert_eq!(
            has, expected,
            "role {role} {priv_name} on agent_owner_notification"
        );
    }

    // Two workspaces: workspace B transaction sees 0 rows of workspace A.
    let ws_a = seed_workspace(&su, "rlsa").await;
    let ws_b = seed_workspace(&su, "rlsb").await;
    let (admin_a, _) = seed_human(&su, ws_a, "owner", "관리자A", "rla").await;
    let (owner_a, _) = seed_human(&su, ws_a, "member", "주인A", "rlo").await;
    let (agent_a, _) =
        seed_personal_key_agent(&su, ws_a, "rlsbot", "비서A", "gpt-4o", owner_a, json!({})).await;
    let audit_a: Uuid = sqlx::query_scalar(
        "INSERT INTO audit_log (workspace_id, actor_member_id, subject_member_id, action, detail) \
         VALUES ($1, $2, $3, 'agent.profile.paused', '{}'::jsonb) RETURNING id",
    )
    .bind(ws_a)
    .bind(admin_a)
    .bind(agent_a)
    .fetch_one(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent_owner_notification \
           (workspace_id, agent_member_id, recipient_member_id, actor_member_id, \
            action, audit_log_id, summary_line) \
         VALUES ($1, $2, $3, $4, 'paused', $5, '관리자가 개인 에이전트를 멈췄어요')",
    )
    .bind(ws_a)
    .bind(agent_a)
    .bind(owner_a)
    .bind(admin_a)
    .bind(audit_a)
    .execute(&su)
    .await
    .unwrap();

    let count_in_a: i64 = with_tenant_tx(&app, ws_a, |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar("SELECT count(*) FROM agent_owner_notification")
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .unwrap();
    let count_in_b: i64 = with_tenant_tx(&app, ws_b, |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar("SELECT count(*) FROM agent_owner_notification")
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .unwrap();
    assert_eq!(count_in_a, 1);
    assert_eq!(
        count_in_b, 0,
        "RLS must hide workspace A notifications from workspace B"
    );

    // Empty session GUC (`app.workspace_id = ''`) must return 0 rows, not a uuid cast error.
    let mut empty_guc_tx = app.begin().await.expect("begin empty-guc tx");
    sqlx::query("SELECT set_config('app.workspace_id', '', true)")
        .execute(&mut *empty_guc_tx)
        .await
        .expect("set empty app.workspace_id");
    let count_empty_guc: i64 = sqlx::query_scalar("SELECT count(*) FROM agent_owner_notification")
        .fetch_one(&mut *empty_guc_tx)
        .await
        .expect("empty app.workspace_id must yield 0 rows without uuid syntax error");
    empty_guc_tx.commit().await.expect("commit empty-guc tx");
    assert_eq!(
        count_empty_guc, 0,
        "RLS must yield 0 rows when app.workspace_id is empty"
    );
}

// ---------------------------------------------------------------------------
// Provider-pin clear & expression-grant write: personal owner-only + team intact
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#6651)"]
async fn personal_provider_pin_clear_and_expression_grant_write_enforce_owner_only_and_preserve_team(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "pinexpr").await;
    let (ws_owner_id, ws_owner_email) = seed_human(&su, ws, "owner", "공간대표", "peown").await;
    let (ws_admin_id, ws_admin_email) = seed_human(&su, ws, "admin", "공간관리자", "peadm").await;
    let (member_id, member_email) = seed_human(&su, ws, "member", "일반팀원", "pemem").await;
    verify_human_email(&su, ws, ws_owner_id).await;
    verify_human_email(&su, ws, ws_admin_id).await;
    let base = start_test_server_with_surfaces(
        app,
        vec![
            ws_owner_email.to_ascii_lowercase(),
            ws_admin_email.to_ascii_lowercase(),
        ],
    )
    .await;

    let ch = seed_channel(&su, ws, "general", ws_owner_id).await;
    join_channel(&su, ws, ch, ws_owner_id, "owner").await;
    join_channel(&su, ws, ch, ws_admin_id, "admin").await;
    join_channel(&su, ws, ch, member_id, "member").await;

    // 1. Personal agent with a legacy provider pin owned by `ws_owner_id`.
    let (own_personal_pin_agent, _) = seed_classified_agent(
        &su,
        ws,
        AgentSeed {
            handle_prefix: "ownpin",
            display_name: "대표개인고정",
            model: "claude-sonnet-4-5",
            base_url: DEFAULT_AGENT_BASE_URL,
            owner: Some(ws_owner_id),
            classification: Some("personal"),
            classification_status: "classified",
            classification_source: Some("self_registration"),
            co_managing_owner: None,
            invocation_scope: "workspace",
            subscription_harness: None,
            uses_owner_key: false,
            config: json!({}),
        },
    )
    .await;
    seed_legacy_provider_pin(&su, ws, own_personal_pin_agent, ws_owner_id).await;

    // 2. Team agent with a provider pin (owned/co-managed by `member_id`).
    let (team_pin_agent, _) = seed_classified_agent(
        &su,
        ws,
        AgentSeed {
            handle_prefix: "teampin",
            display_name: "팀고정봇",
            model: "gpt-4o",
            base_url: DEFAULT_AGENT_BASE_URL,
            owner: Some(member_id),
            classification: Some("team"),
            classification_status: "classified",
            classification_source: Some("team_registration"),
            co_managing_owner: Some(member_id),
            invocation_scope: "workspace",
            subscription_harness: None,
            uses_owner_key: false,
            config: json!({}),
        },
    )
    .await;
    seed_legacy_provider_pin(&su, ws, team_pin_agent, ws_owner_id).await;

    // 3. Personal hosted agent (active connection) owned by `ws_owner_id`.
    let (own_personal_hosted, _) =
        seed_personal_hosted_agent(&su, ws, "ownhost", "대표개인호스트", ws_owner_id).await;
    join_channel(&su, ws, ch, own_personal_hosted, "member").await;
    seed_profile(
        &su,
        ws,
        own_personal_hosted,
        ws_owner_id,
        "대표개인호스트지시",
        None,
    )
    .await;
    let _own_personal_conn =
        seed_active_hosted_connection(&su, ws, own_personal_hosted, ws_owner_id, ch).await;

    // 4. Team hosted agent (active connection) co-managed by `member_id`.
    let (team_hosted, _) = seed_classified_agent(
        &su,
        ws,
        AgentSeed {
            handle_prefix: "teamexhost",
            display_name: "팀표현호스트",
            model: HOSTED_SENTINEL_MODEL,
            base_url: HOSTED_SENTINEL_BASE_URL,
            owner: Some(member_id),
            classification: Some("team"),
            classification_status: "classified",
            classification_source: Some("team_registration"),
            co_managing_owner: Some(member_id),
            invocation_scope: "workspace",
            subscription_harness: None,
            uses_owner_key: false,
            config: json!({ "execution_mode": "hosted_dial_in" }),
        },
    )
    .await;
    join_channel(&su, ws, ch, team_hosted, "member").await;
    seed_profile(&su, ws, team_hosted, ws_owner_id, "팀호스트지시", None).await;
    let _team_conn = seed_active_hosted_connection(&su, ws, team_hosted, ws_owner_id, ch).await;

    let ws_owner_jwt = login(&http, &base, ws, &ws_owner_email).await;
    let ws_admin_jwt = login(&http, &base, ws, &ws_admin_email).await;
    let member_jwt = login(&http, &base, ws, &member_email).await;

    // --- Provider-pin clear: non-owner listed operator refused (0 writes / 0 audits), owner succeeds, team clear stays open ---
    let audits_pre_pin = count_audits(&su, ws, Some("agent.provider_pin.updated")).await;
    let non_owner_clear = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{own_personal_pin_agent}/provider-pin"
        ))
        .bearer_auth(&ws_admin_jwt)
        .json(&json!({ "kind": "default" }))
        .send()
        .await
        .unwrap();
    assert_eq!(non_owner_clear.status().as_u16(), 403);
    assert_eq!(
        count_audits(&su, ws, Some("agent.provider_pin.updated")).await,
        audits_pre_pin,
        "refused personal pin clear must write 0 audits"
    );
    let pin_still_there: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_provider_pin WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(own_personal_pin_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(pin_still_there, 1);

    let owner_get_pin = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agents/{own_personal_pin_agent}/provider-pin"
        ))
        .bearer_auth(&ws_owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(owner_get_pin.status().as_u16(), 200);
    let owner_get_body: Value = owner_get_pin.json().await.unwrap();
    assert_eq!(owner_get_body["pin"]["kind"], "operator_env");

    let owner_clear = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{own_personal_pin_agent}/provider-pin"
        ))
        .bearer_auth(&ws_owner_jwt)
        .json(&json!({ "kind": "default" }))
        .send()
        .await
        .unwrap();
    assert_eq!(owner_clear.status().as_u16(), 200);
    let owner_clear_body: Value = owner_clear.json().await.unwrap();
    assert!(owner_clear_body["pin"].is_null());

    // Team agent clear stays open for a non-owner listed operator.
    let team_clear = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{team_pin_agent}/provider-pin"
        ))
        .bearer_auth(&ws_admin_jwt)
        .json(&json!({ "kind": "default" }))
        .send()
        .await
        .unwrap();
    assert_eq!(team_clear.status().as_u16(), 200);
    let team_clear_body: Value = team_clear.json().await.unwrap();
    assert!(team_clear_body["pin"].is_null());

    // --- Expression-grant write: non-owner admin refused (0 writes / 0 audits), owner succeeds, team admin succeeds ---
    let grant_audits_before = count_audits(&su, ws, Some("expression.grant.given")).await;
    let non_owner_grant = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{own_personal_hosted}/expression-grant"
        ))
        .bearer_auth(&ws_admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(non_owner_grant.status().as_u16(), 403);
    let non_owner_grant_body: Value = non_owner_grant.json().await.unwrap();
    assert_eq!(
        non_owner_grant_body["error"]["code"],
        "expression_role_required"
    );
    assert_eq!(
        count_audits(&su, ws, Some("expression.grant.given")).await,
        grant_audits_before,
        "refused personal expression-grant write must write 0 audits"
    );

    let owner_grant = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{own_personal_hosted}/expression-grant"
        ))
        .bearer_auth(&ws_owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(owner_grant.status().as_u16(), 200);
    let owner_grant_body: Value = owner_grant.json().await.unwrap();
    assert_eq!(owner_grant_body["granted"], true);

    // Team agent expression-grant remains admin-writable and member-refused.
    let team_admin_grant = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{team_hosted}/expression-grant"
        ))
        .bearer_auth(&ws_admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(team_admin_grant.status().as_u16(), 200);
    let team_admin_grant_body: Value = team_admin_grant.json().await.unwrap();
    assert_eq!(team_admin_grant_body["granted"], true);

    let team_member_grant = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{team_hosted}/expression-grant"
        ))
        .bearer_auth(&member_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(team_member_grant.status().as_u16(), 403);
    let team_member_grant_body: Value = team_member_grant.json().await.unwrap();
    assert_eq!(
        team_member_grant_body["error"]["code"],
        "expression_role_required"
    );
}

#[path = "personal_agent_management/teammate_call_7657.rs"]
mod teammate_call_7657;
