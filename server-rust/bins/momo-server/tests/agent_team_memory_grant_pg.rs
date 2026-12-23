//! Conformance suite for #6668 — per-agent team memory read grants
//! (storage, single verdict, R55 admin grant/revoke/list, R56 owner opt-out/resume).
//!
//! Grounded in ADR-0196 증보 2026-12-02 (Accepted 2026-12-03) 불변식 4 · R55 · R56
//! and ADR-0229 R55 · R56.
//!
//! `#[ignore]`d — requires an isolated pgvector/pg18 PostgreSQL with all
//! migrations (including the #6668 `agent_team_memory_grant` migration) plus
//! `infra/rust/sql/bootstrap_roles.sql` applied:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:<port>/momo_test \
//!   cargo test -p momo-server --test agent_team_memory_grant_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `acc1_acc2_default_false_and_grant_scoped_to_one_agent_and_workspace` | #1 · #2 | default allow for missing row or cross-agent/cross-workspace verdict leak |
//! | `acc3_admin_grant_and_revoke_allow_workspace_admin_and_refuse_all_seven_negatives` | #3 | drop workspace-admin guard in `authorize_team_memory_admin` (all 7 negatives red) |
//! | `acc4_acc6_owner_opt_out_and_resume_enforce_live_admin_grant_order_and_immediate_verdict` | #4 · #6 | drop `!admin_grant_live` check in `decide_owner_opt_out_change` (post-revoke resume turns 200 instead of 409) |
//! | `acc5_non_owners_including_workspace_admin_are_refused_on_owner_opt_out` | #5 | let workspace admin or other non-owner write `owner_opted_out` |
//! | `acc7_idempotent_duplicate_writes_and_refusals_emit_exact_audit_counts` | #7 | write duplicate DB/audit rows on repeated grant/revoke/opt-out or on refusal |
//! | `acc8_eligible_agents_list_is_admin_only_and_carries_required_fields` | #8 | open list to non-admins or omit agent/classification/owner/scope/executionPlace |
//! | `acc9_responses_and_audit_rows_contain_zero_memory_titles_bodies_or_counts` | #9 | include memory title/body/count in HTTP responses or `audit_log.detail` |
//! | `acc11_two_workspaces_rls_isolation_empty_guc_zero_rows_and_role_lockdown` | #11 | drop FORCE RLS, `NULLIF` on empty GUC, role lockdown, or trigger guard |

mod common;

use common::{
    login, serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD,
};
use momo_agent::memory::with_memory_tx;
use momo_agent::memory_items::{add_item, ItemOutcome, NewItem};
use momo_agent::{
    can_agent_read_team_memory_in_tx, evaluate_agent_team_memory_read_in_tx,
    list_agent_team_memory_grants_in_tx, list_agent_team_memory_grants_with_policy_in_tx,
    read_workspace_admin_team_agent_default_model_in_tx, TeamMemoryGrantModel,
    TeamMemoryGrantModelPolicy, TeamMemoryModelUnknownReason, TeamMemoryReadDenyReason,
    TeamMemoryReadVerdict, AUDIT_AGENT_TEAM_MEMORY_GRANTED,
    AUDIT_AGENT_TEAM_MEMORY_OWNER_OPTED_OUT, AUDIT_AGENT_TEAM_MEMORY_OWNER_RESUMED,
    AUDIT_AGENT_TEAM_MEMORY_REVOKED, CODE_TEAM_MEMORY_ADMIN_GRANT_REQUIRED,
    COHOSTED_HERMES_BASE_URL, EXECUTION_MODE_DEDICATED_RUNNER, EXECUTION_MODE_HOSTED_DIAL_IN,
    EXECUTION_MODE_MEMBER_HOST,
};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_server::config::SettingsConfig;
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool_with_max, momo_notifier_pool_with_max,
    momo_relay_pool_with_max, momo_worker_password, momo_worker_pool_with_max,
    superuser_pool_with_max, test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Seed and HTTP helpers
// ---------------------------------------------------------------------------

struct Human {
    id: Uuid,
    email: String,
    display_name: String,
}

async fn seed_workspace(su: &PgPool, prefix: &str) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("{prefix}-{}", &id.simple().to_string()[..10]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(id)
        .bind(&slug)
        .execute(su)
        .await
        .expect("seed workspace");
    id
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, prefix: &str) -> Human {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
    let handle = format!("{prefix}-{tag}");
    let display_name = format!("{prefix} {tag}");
    let email = format!("{handle}@tmgrant.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(&display_name)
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
    .expect("seed workspace_membership");
    Human {
        id,
        email,
        display_name,
    }
}

/// Seed a classified personal `owner_only` subscription-alias agent (`local_machine`)
/// satisfying `agent_owner_only_shape` (117), `agent_personal_shape` (123), and
/// `agent_classification_shape_ck` (205).
async fn seed_personal_alias_agent(
    su: &PgPool,
    ws: Uuid,
    owner_id: Uuid,
    harness: &str,
    prefix: &str,
) -> Uuid {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
    let handle = format!("{prefix}-{tag}");
    let display_name = format!("{prefix} {tag}");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(&display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed personal agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, config, owner_human_id, \
            max_concurrent_runs, max_run_steps, invocation_scope, subscription_harness, \
            uses_owner_key, personal_agent, classification, classification_status, \
            classification_source, registered_by_member_id, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, 'codex-agent', 'https://gateway.invalid/v1', \
                 jsonb_build_object('execution_mode', $3::text), $4, \
                 2, 50, 'owner_only', $5, \
                 false, true, 'personal', 'classified', \
                 'self_registration', $4, NULL, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(EXECUTION_MODE_MEMBER_HOST)
    .bind(owner_id)
    .bind(harness)
    .execute(su)
    .await
    .expect("seed personal alias agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed personal agent workspace_membership");
    id
}

/// Seed a classified personal `owner_only` personal-key agent (`shared_runner`)
/// satisfying `agent_owner_only_shape` (117: `uses_owner_key = true`, `subscription_harness = NULL`).
async fn seed_personal_key_agent(su: &PgPool, ws: Uuid, owner_id: Uuid, prefix: &str) -> Uuid {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
    let handle = format!("{prefix}-{tag}");
    let display_name = format!("{prefix} {tag}");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(&display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed personal-key agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, config, owner_human_id, \
            max_concurrent_runs, max_run_steps, invocation_scope, subscription_harness, \
            uses_owner_key, personal_agent, classification, classification_status, \
            classification_source, registered_by_member_id, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', '{}'::jsonb, $3, \
                 2, 50, 'owner_only', NULL, \
                 true, false, 'personal', 'classified', \
                 'self_registration', $3, NULL, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(owner_id)
    .execute(su)
    .await
    .expect("seed personal-key agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed personal-key agent workspace_membership");
    id
}

/// Seed a classified team workspace-scoped agent (`shared_runner`, `same_server`, or `external_connection`).
async fn seed_team_agent(
    su: &PgPool,
    ws: Uuid,
    admin_id: Uuid,
    co_owner_id: Option<Uuid>,
    execution_mode: Option<&str>,
    base_url: &str,
    prefix: &str,
) -> Uuid {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
    let handle = format!("{prefix}-{tag}");
    let display_name = format!("{prefix} {tag}");
    let config = match execution_mode {
        Some(mode) => json!({ "execution_mode": mode }),
        None => json!({}),
    };
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(&display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed team agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, config, owner_human_id, \
            max_concurrent_runs, max_run_steps, invocation_scope, subscription_harness, \
            uses_owner_key, personal_agent, classification, classification_status, \
            classification_source, registered_by_member_id, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, 'hermes-agent', $3, $4, $5, \
                 2, 50, 'workspace', NULL, \
                 false, false, 'team', 'classified', \
                 'team_registration', $6, $7, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(base_url)
    .bind(config)
    .bind(co_owner_id.unwrap_or(admin_id))
    .bind(admin_id)
    .bind(co_owner_id)
    .execute(su)
    .await
    .expect("seed team agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed team agent workspace_membership");
    id
}

async fn bearer_for_agent(su: &PgPool, ws: Uuid, agent: Uuid) -> String {
    let token = format!(
        "momo_agent_v1.{}.{}{}",
        ws.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'tmgrant-test')",
    )
    .bind(ws)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

async fn seed_channel(su: &PgPool, ws: Uuid, creator: Uuid, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', $3, '', $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("{name}-{}", &id.simple().to_string()[..6]))
    .bind(creator)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn join_channel(su: &PgPool, ws: Uuid, ch: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET role = EXCLUDED.role, left_at = NULL",
    )
    .bind(ws)
    .bind(ch)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seed channel membership");
}

async fn call_json(
    http: &reqwest::Client,
    method: Method,
    url: String,
    token: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.expect("http send");
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
    (status, parsed)
}

async fn grant_audit_count(su: &PgPool, ws: Uuid, agent: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 \
            AND target_type = 'agent' \
            AND target_id = $2 \
            AND action LIKE 'memory.agent_grant.%'",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("count grant audits")
}

async fn grant_row_count(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM agent_team_memory_grant WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count grant rows")
}

async fn verdict_via_app_pool(app: &PgPool, ws: Uuid, agent: Uuid) -> TeamMemoryReadVerdict {
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move { evaluate_agent_team_memory_read_in_tx(conn, ws, agent, true).await })
    })
    .await
    .expect("evaluate verdict in tenant tx")
}

async fn worker_pool() -> PgPool {
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    let password = momo_worker_password();
    PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options.username("momo_worker").password(&password))
        .await
        .expect("connect as momo_worker")
}

// ---------------------------------------------------------------------------
// Acceptance #1 · #2 — default false + single-agent & workspace scoping
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc1_acc2_default_false_and_grant_scoped_to_one_agent_and_workspace() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_workspace(&su, "tmg-a1").await;
    let ws_b = seed_workspace(&su, "tmg-b1").await;
    let admin_a = seed_human(&su, ws_a, "owner", "admin-a").await;
    let owner_a = seed_human(&su, ws_a, "member", "owner-a").await;
    let admin_b = seed_human(&su, ws_b, "owner", "admin-b").await;

    // Newly added personal + team agent in WS_A, plus an agent in WS_B.
    let personal_a = seed_personal_alias_agent(&su, ws_a, owner_a.id, "codex", "pers-a").await;
    let team_a = seed_team_agent(
        &su,
        ws_a,
        admin_a.id,
        Some(admin_a.id),
        None,
        "https://gateway.invalid/v1",
        "team-a",
    )
    .await;
    let team_b = seed_team_agent(
        &su,
        ws_b,
        admin_b.id,
        Some(admin_b.id),
        None,
        "https://gateway.invalid/v1",
        "team-b",
    )
    .await;

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_a_jwt = login(&http, &base, ws_a, &admin_a.email).await;
    let admin_b_jwt = login(&http, &base, ws_b, &admin_b.email).await;

    // Acceptance #2: newly added personal and team agents both start false.
    assert_eq!(
        verdict_via_app_pool(&app, ws_a, personal_a).await,
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::NoGrant)
    );
    assert_eq!(
        verdict_via_app_pool(&app, ws_a, team_a).await,
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::NoGrant)
    );
    assert_eq!(
        verdict_via_app_pool(&app, ws_b, team_b).await,
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::NoGrant)
    );

    // Grant ONLY personal_a in WS_A.
    let (st, body) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws_a}/agents/{personal_a}/team-memory-grant"),
        &admin_a_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200, "admin_a grant personal_a: {body}");
    assert_eq!(body["changed"], true);
    assert_eq!(body["grant"]["adminGranted"], true);
    assert_eq!(body["grant"]["canReadTeamMemory"], true);

    // Acceptance #1: in WS_A, ONLY personal_a is true; team_a stays false.
    assert_eq!(
        verdict_via_app_pool(&app, ws_a, personal_a).await,
        TeamMemoryReadVerdict::Allow
    );
    assert_eq!(
        verdict_via_app_pool(&app, ws_a, team_a).await,
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::NoGrant)
    );

    // Acceptance #1: same agent ID evaluated in WS_B is false, and WS_B's own agent is false.
    let cross_ws_verdict = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(
            async move { can_agent_read_team_memory_in_tx(conn, ws_b, personal_a, true).await },
        )
    })
    .await
    .expect("cross-ws verdict");
    assert!(
        !cross_ws_verdict,
        "a grant in workspace A must evaluate to false inside workspace B"
    );
    assert_eq!(
        verdict_via_app_pool(&app, ws_b, team_b).await,
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::NoGrant)
    );

    // WS_B admin reading personal_a in WS_B does not see WS_A's grant (404).
    let (st_b, _) = call_json(
        &http,
        Method::GET,
        format!("{base}/v1/workspaces/{ws_b}/agents/{personal_a}/team-memory-grant"),
        &admin_b_jwt,
        None,
    )
    .await;
    assert_eq!(st_b, 404);
}

// ---------------------------------------------------------------------------
// Acceptance #3 — R55 admin grant/revoke positive + all 7 negatives
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc3_admin_grant_and_revoke_allow_workspace_admin_and_refuse_all_seven_negatives() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_workspace(&su, "tmg-r55-a").await;
    let ws_b = seed_workspace(&su, "tmg-r55-b").await;
    let op_ws = seed_workspace(&su, "tmg-r55-op").await;

    // Positives: owner and admin of WS_A.
    let ws_owner = seed_human(&su, ws_a, "owner", "ws-owner").await;
    let ws_admin = seed_human(&su, ws_a, "admin", "ws-admin").await;

    // All 7 negatives:
    // 1. Non-admin owner of the target agent
    let non_admin_owner = seed_human(&su, ws_a, "member", "ag-owner").await;
    // 2a. Pure installation operator in separate workspace listed in PLATFORM_ADMIN_EMAILS
    let pure_operator = seed_human(&su, op_ws, "owner", "pure-op").await;
    // 2b. Installation operator listed in PLATFORM_ADMIN_EMAILS who is only a member in WS_A
    let member_operator = seed_human(&su, ws_a, "member", "mem-op").await;
    // 3. Ordinary member
    let member = seed_human(&su, ws_a, "member", "member").await;
    // 4. Channel admin (member at workspace level, admin in a channel containing the agent)
    let channel_admin = seed_human(&su, ws_a, "member", "ch-admin").await;
    // 5. Guest
    let guest = seed_human(&su, ws_a, "guest", "guest").await;
    // 6. Agent itself
    let agent = seed_personal_alias_agent(&su, ws_a, non_admin_owner.id, "codex", "target").await;
    let agent_bearer = bearer_for_agent(&su, ws_a, agent).await;
    // 7. Admin of another workspace (WS_B)
    let other_ws_admin = seed_human(&su, ws_b, "owner", "other-admin").await;

    let ch = seed_channel(&su, ws_a, ws_owner.id, "r55-ch").await;
    join_channel(&su, ws_a, ch, channel_admin.id, "admin").await;
    join_channel(&su, ws_a, ch, agent, "member").await;

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        platform_admin_emails: vec![
            pure_operator.email.to_ascii_lowercase(),
            member_operator.email.to_ascii_lowercase(),
        ],
        environment: "local".to_string(),
        ..SettingsConfig::default()
    });
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let ws_owner_jwt = login(&http, &base, ws_a, &ws_owner.email).await;
    let ws_admin_jwt = login(&http, &base, ws_a, &ws_admin.email).await;
    let negatives: Vec<(&str, String)> = vec![
        (
            "1. non-admin agent owner",
            login(&http, &base, ws_a, &non_admin_owner.email).await,
        ),
        (
            "2a. pure installation operator (other ws)",
            login(&http, &base, op_ws, &pure_operator.email).await,
        ),
        (
            "2b. installation operator with only member role in ws",
            login(&http, &base, ws_a, &member_operator.email).await,
        ),
        (
            "3. ordinary member",
            login(&http, &base, ws_a, &member.email).await,
        ),
        (
            "4. channel admin",
            login(&http, &base, ws_a, &channel_admin.email).await,
        ),
        ("5. guest", login(&http, &base, ws_a, &guest.email).await),
        ("6. agent itself", agent_bearer),
        (
            "7. other workspace admin",
            login(&http, &base, ws_b, &other_ws_admin.email).await,
        ),
    ];

    let grant_url = format!("{base}/v1/workspaces/{ws_a}/agents/{agent}/team-memory-grant");

    // Every negative attempting GRANT is refused 403 with 0 DB rows and 0 audit rows.
    for (label, token) in &negatives {
        let (st, body) = call_json(&http, Method::PUT, grant_url.clone(), token, None).await;
        assert_eq!(st, 403, "R55 grant negative [{label}] must be 403: {body}");
        assert_eq!(
            grant_row_count(&su, ws_a).await,
            0,
            "negative [{label}] must write 0 grant rows"
        );
        assert_eq!(
            grant_audit_count(&su, ws_a, agent).await,
            0,
            "negative [{label}] must write 0 audit rows"
        );
    }

    // Positive: workspace admin succeeds on GRANT.
    let (st, body) = call_json(&http, Method::PUT, grant_url.clone(), &ws_admin_jwt, None).await;
    assert_eq!(st, 200, "workspace admin grant: {body}");
    assert_eq!(body["changed"], true);
    assert_eq!(body["grant"]["adminGranted"], true);
    assert_eq!(body["grant"]["grantedByMemberId"], ws_admin.id.to_string());
    assert_eq!(grant_audit_count(&su, ws_a, agent).await, 1);

    // Every negative attempting REVOKE is refused 403 with grant still live and 0 new audits.
    for (label, token) in &negatives {
        let (st, body) = call_json(&http, Method::DELETE, grant_url.clone(), token, None).await;
        assert_eq!(st, 403, "R55 revoke negative [{label}] must be 403: {body}");
        assert_eq!(
            verdict_via_app_pool(&app, ws_a, agent).await,
            TeamMemoryReadVerdict::Allow,
            "negative [{label}] revoke must leave grant live"
        );
        assert_eq!(
            grant_audit_count(&su, ws_a, agent).await,
            1,
            "negative [{label}] revoke must write 0 audits"
        );
    }

    // Positive: workspace owner succeeds on REVOKE.
    let (st, body) = call_json(&http, Method::DELETE, grant_url, &ws_owner_jwt, None).await;
    assert_eq!(st, 200, "workspace owner revoke: {body}");
    assert_eq!(body["changed"], true);
    assert_eq!(body["grant"]["adminGranted"], false);
    assert_eq!(body["grant"]["revokedByMemberId"], ws_owner.id.to_string());
    assert_eq!(grant_audit_count(&su, ws_a, agent).await, 2);
}

// ---------------------------------------------------------------------------
// Acceptance #4 · #6 — R56 owner opt-out/resume order + immediate post-commit verdict
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc4_acc6_owner_opt_out_and_resume_enforce_live_admin_grant_order_and_immediate_verdict() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws = seed_workspace(&su, "tmg-r56").await;
    let admin = seed_human(&su, ws, "owner", "admin").await;
    let owner = seed_human(&su, ws, "member", "owner").await;
    let agent = seed_personal_alias_agent(&su, ws, owner.id, "codex", "r56-ag").await;

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin.email).await;
    let owner_jwt = login(&http, &base, ws, &owner.email).await;

    let grant_url = format!("{base}/v1/workspaces/{ws}/agents/{agent}/team-memory-grant");
    let opt_out_url = format!("{grant_url}/owner-opt-out");

    // Resuming BEFORE any admin grant is refused 409 team_memory_admin_grant_required.
    let (st, body) = call_json(
        &http,
        Method::PUT,
        opt_out_url.clone(),
        &owner_jwt,
        Some(json!({ "optedOut": false })),
    )
    .await;
    assert_eq!(st, 409, "resume before admin grant must be 409: {body}");
    assert_eq!(body["error"]["code"], CODE_TEAM_MEMORY_ADMIN_GRANT_REQUIRED);
    assert_eq!(grant_row_count(&su, ws).await, 0);
    assert_eq!(grant_audit_count(&su, ws, agent).await, 0);

    // Admin grants -> immediate verdict true.
    let (st, _) = call_json(&http, Method::PUT, grant_url.clone(), &admin_jwt, None).await;
    assert_eq!(st, 200);
    assert_eq!(
        verdict_via_app_pool(&app, ws, agent).await,
        TeamMemoryReadVerdict::Allow
    );

    // Owner opts out -> succeeds, and IMMEDIATELY next read after commit is false (Acceptance #4 & #6).
    let (st, body) = call_json(
        &http,
        Method::PUT,
        opt_out_url.clone(),
        &owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st, 200, "owner opt-out: {body}");
    assert_eq!(body["changed"], true);
    assert_eq!(body["grant"]["ownerOptedOut"], true);
    assert_eq!(body["grant"]["canReadTeamMemory"], false);
    assert_eq!(
        verdict_via_app_pool(&app, ws, agent).await,
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::OwnerOptedOut)
    );

    // Owner resumes while admin grant is STILL live -> succeeds, verdict true.
    let (st, body) = call_json(
        &http,
        Method::PUT,
        opt_out_url.clone(),
        &owner_jwt,
        Some(json!({ "optedOut": false })),
    )
    .await;
    assert_eq!(st, 200, "owner resume under live grant: {body}");
    assert_eq!(body["changed"], true);
    assert_eq!(body["grant"]["ownerOptedOut"], false);
    assert_eq!(body["grant"]["canReadTeamMemory"], true);
    assert_eq!(
        verdict_via_app_pool(&app, ws, agent).await,
        TeamMemoryReadVerdict::Allow
    );

    // Owner opts out again, then admin revokes -> immediately false (Acceptance #6).
    let (st, _) = call_json(
        &http,
        Method::PUT,
        opt_out_url.clone(),
        &owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st, 200);
    let (st, body) = call_json(&http, Method::DELETE, grant_url.clone(), &admin_jwt, None).await;
    assert_eq!(st, 200, "admin revoke: {body}");
    assert_eq!(body["grant"]["adminGranted"], false);
    assert_eq!(body["grant"]["canReadTeamMemory"], false);
    assert_eq!(
        verdict_via_app_pool(&app, ws, agent).await,
        // Both turned it off: the owner's comes first in the table (ADR-0196 MG2, #8222).
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::OwnerOptedOut)
    );

    let audits_before_refused_resume = grant_audit_count(&su, ws, agent).await;

    // Acceptance #4 last line: owner trying to resume AFTER admin revoked MUST be refused.
    let (st, body) = call_json(
        &http,
        Method::PUT,
        opt_out_url,
        &owner_jwt,
        Some(json!({ "optedOut": false })),
    )
    .await;
    assert_eq!(
        st, 409,
        "owner resume after admin revoke must be 409: {body}"
    );
    assert_eq!(body["error"]["code"], CODE_TEAM_MEMORY_ADMIN_GRANT_REQUIRED);
    assert_eq!(
        grant_audit_count(&su, ws, agent).await,
        audits_before_refused_resume,
        "refused resume must write 0 audits"
    );
    let still_opted_out: bool = sqlx::query_scalar(
        "SELECT owner_opted_out FROM agent_team_memory_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(&su)
    .await
    .expect("read owner_opted_out");
    assert!(
        still_opted_out,
        "refused resume must not clear owner_opted_out"
    );
    assert_eq!(
        verdict_via_app_pool(&app, ws, agent).await,
        // Both turned it off: the owner's comes first in the table (ADR-0196 MG2, #8222).
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::OwnerOptedOut)
    );
}

// ---------------------------------------------------------------------------
// Acceptance #5 — non-owners (including workspace admin) refused on owner-opt-out
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc5_non_owners_including_workspace_admin_are_refused_on_owner_opt_out() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_workspace(&su, "tmg-acc5-a").await;
    let ws_b = seed_workspace(&su, "tmg-acc5-b").await;
    let ws_owner = seed_human(&su, ws_a, "owner", "ws-owner").await;
    let ws_admin = seed_human(&su, ws_a, "admin", "ws-admin").await;
    let ag_owner = seed_human(&su, ws_a, "member", "ag-owner").await;
    let other_member = seed_human(&su, ws_a, "member", "other-mem").await;
    let ch_admin = seed_human(&su, ws_a, "member", "ch-admin").await;
    let guest = seed_human(&su, ws_a, "guest", "guest").await;
    let other_ws_admin = seed_human(&su, ws_b, "owner", "other-ws").await;

    let personal_agent = seed_personal_alias_agent(&su, ws_a, ag_owner.id, "codex", "owned").await;
    let agent_bearer = bearer_for_agent(&su, ws_a, personal_agent).await;
    // Transferred team agent: co_managing_owner_id = NULL even though owner_human_id = ws_owner.id.
    let transferred_team_agent = seed_team_agent(
        &su,
        ws_a,
        ws_owner.id,
        None,
        None,
        "https://gateway.invalid/v1",
        "team-no-owner",
    )
    .await;

    let ch = seed_channel(&su, ws_a, ws_owner.id, "acc5-ch").await;
    join_channel(&su, ws_a, ch, ch_admin.id, "admin").await;
    join_channel(&su, ws_a, ch, personal_agent, "member").await;

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let ws_owner_jwt = login(&http, &base, ws_a, &ws_owner.email).await;
    let ws_admin_jwt = login(&http, &base, ws_a, &ws_admin.email).await;
    let other_member_jwt = login(&http, &base, ws_a, &other_member.email).await;
    let ch_admin_jwt = login(&http, &base, ws_a, &ch_admin.email).await;
    let guest_jwt = login(&http, &base, ws_a, &guest.email).await;
    let other_ws_admin_jwt = login(&http, &base, ws_b, &other_ws_admin.email).await;

    // Admin grants personal_agent first so verdict is true.
    let grant_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{personal_agent}/team-memory-grant");
    let opt_out_url = format!("{grant_url}/owner-opt-out");
    let (st, _) = call_json(&http, Method::PUT, grant_url, &ws_owner_jwt, None).await;
    assert_eq!(st, 200);
    let audits_before = grant_audit_count(&su, ws_a, personal_agent).await;

    for (label, token) in [
        ("non-owner workspace owner", &ws_owner_jwt),
        ("non-owner workspace admin", &ws_admin_jwt),
        ("other member", &other_member_jwt),
        ("channel admin", &ch_admin_jwt),
        ("guest", &guest_jwt),
        ("agent itself", &agent_bearer),
        ("other workspace admin", &other_ws_admin_jwt),
    ] {
        for opted_out in [true, false] {
            let (st, body) = call_json(
                &http,
                Method::PUT,
                opt_out_url.clone(),
                token,
                Some(json!({ "optedOut": opted_out })),
            )
            .await;
            assert_eq!(
                st, 403,
                "non-owner [{label}] opt-out={opted_out} must be 403: {body}"
            );
        }
    }

    assert_eq!(
        grant_audit_count(&su, ws_a, personal_agent).await,
        audits_before
    );
    assert_eq!(
        verdict_via_app_pool(&app, ws_a, personal_agent).await,
        TeamMemoryReadVerdict::Allow,
        "non-owner requests must not change verdict"
    );

    // Transferred team agent (no co_managing_owner_id): even workspace owner is refused on R56.
    let (st, body) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws_a}/agents/{transferred_team_agent}/team-memory-grant/owner-opt-out"),
        &ws_owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(
        st, 403,
        "team agent with no co-managing owner must refuse R56 opt-out: {body}"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #7 — idempotent duplicate writes & zero audits on refusals
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc7_idempotent_duplicate_writes_and_refusals_emit_exact_audit_counts() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws = seed_workspace(&su, "tmg-acc7").await;
    let admin = seed_human(&su, ws, "owner", "admin").await;
    let owner = seed_human(&su, ws, "member", "owner").await;
    let agent = seed_personal_alias_agent(&su, ws, owner.id, "codex", "idem-ag").await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin.email).await;
    let owner_jwt = login(&http, &base, ws, &owner.email).await;

    let grant_url = format!("{base}/v1/workspaces/{ws}/agents/{agent}/team-memory-grant");
    let opt_out_url = format!("{grant_url}/owner-opt-out");

    // 1) Duplicate GRANT -> 1 change, 1 audit, timestamps unchanged on 2nd call.
    let (st1, b1) = call_json(&http, Method::PUT, grant_url.clone(), &admin_jwt, None).await;
    assert_eq!(st1, 200);
    assert_eq!(b1["changed"], true);
    let granted_at_1 = b1["grant"]["grantedAtMs"].clone();
    assert_eq!(grant_audit_count(&su, ws, agent).await, 1);

    let (st2, b2) = call_json(&http, Method::PUT, grant_url.clone(), &admin_jwt, None).await;
    assert_eq!(st2, 200);
    assert_eq!(b2["changed"], false);
    assert_eq!(b2["grant"]["grantedAtMs"], granted_at_1);
    assert_eq!(grant_audit_count(&su, ws, agent).await, 1);

    // 2) Duplicate owner OPT-OUT -> 1 change, 1 audit.
    let (st3, b3) = call_json(
        &http,
        Method::PUT,
        opt_out_url.clone(),
        &owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st3, 200);
    assert_eq!(b3["changed"], true);
    assert_eq!(grant_audit_count(&su, ws, agent).await, 2);

    let (st4, b4) = call_json(
        &http,
        Method::PUT,
        opt_out_url.clone(),
        &owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st4, 200);
    assert_eq!(b4["changed"], false);
    assert_eq!(grant_audit_count(&su, ws, agent).await, 2);

    // 3) Duplicate owner RESUME -> 1 change, 1 audit.
    let (st5, b5) = call_json(
        &http,
        Method::PUT,
        opt_out_url.clone(),
        &owner_jwt,
        Some(json!({ "optedOut": false })),
    )
    .await;
    assert_eq!(st5, 200);
    assert_eq!(b5["changed"], true);
    assert_eq!(grant_audit_count(&su, ws, agent).await, 3);

    let (st6, b6) = call_json(
        &http,
        Method::PUT,
        opt_out_url,
        &owner_jwt,
        Some(json!({ "optedOut": false })),
    )
    .await;
    assert_eq!(st6, 200);
    assert_eq!(b6["changed"], false);
    assert_eq!(grant_audit_count(&su, ws, agent).await, 3);

    // 4) Duplicate REVOKE -> 1 change, 1 audit.
    let (st7, b7) = call_json(&http, Method::DELETE, grant_url.clone(), &admin_jwt, None).await;
    assert_eq!(st7, 200);
    assert_eq!(b7["changed"], true);
    assert_eq!(grant_audit_count(&su, ws, agent).await, 4);

    let (st8, b8) = call_json(&http, Method::DELETE, grant_url, &admin_jwt, None).await;
    assert_eq!(st8, 200);
    assert_eq!(b8["changed"], false);
    assert_eq!(grant_audit_count(&su, ws, agent).await, 4);

    // Verify exact sequence of 4 distinct audit actions.
    let actions: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM audit_log \
          WHERE workspace_id = $1 AND target_type = 'agent' AND target_id = $2 \
            AND action LIKE 'memory.agent_grant.%' \
          ORDER BY created_at ASC, id ASC",
    )
    .bind(ws)
    .bind(agent)
    .fetch_all(&su)
    .await
    .expect("fetch audit actions");
    assert_eq!(
        actions,
        vec![
            AUDIT_AGENT_TEAM_MEMORY_GRANTED.to_string(),
            AUDIT_AGENT_TEAM_MEMORY_OWNER_OPTED_OUT.to_string(),
            AUDIT_AGENT_TEAM_MEMORY_OWNER_RESUMED.to_string(),
            AUDIT_AGENT_TEAM_MEMORY_REVOKED.to_string(),
        ]
    );
}

// ---------------------------------------------------------------------------
// Acceptance #8 — admin-only eligible list with required 5 axes + single-agent read
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc8_eligible_agents_list_is_admin_only_and_carries_required_fields() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_workspace(&su, "tmg-acc8-a").await;
    let ws_b = seed_workspace(&su, "tmg-acc8-b").await;
    let admin = seed_human(&su, ws_a, "owner", "admin").await;
    let owner = seed_human(&su, ws_a, "member", "owner").await;
    let member = seed_human(&su, ws_a, "member", "member").await;
    let ch_admin = seed_human(&su, ws_a, "member", "ch-admin").await;
    let guest = seed_human(&su, ws_a, "guest", "guest").await;
    let other_ws_admin = seed_human(&su, ws_b, "owner", "other-admin").await;

    let personal_local = seed_personal_alias_agent(&su, ws_a, owner.id, "codex", "p-local").await;
    let personal_shared = seed_personal_key_agent(&su, ws_a, owner.id, "p-shared").await;
    let team_hermes = seed_team_agent(
        &su,
        ws_a,
        admin.id,
        Some(admin.id),
        None,
        COHOSTED_HERMES_BASE_URL,
        "t-hermes",
    )
    .await;
    let team_external = seed_team_agent(
        &su,
        ws_a,
        admin.id,
        None,
        Some(EXECUTION_MODE_HOSTED_DIAL_IN),
        "https://external.invalid/v1",
        "t-ext",
    )
    .await;
    let agent_bearer = bearer_for_agent(&su, ws_a, personal_local).await;

    let ch = seed_channel(&su, ws_a, admin.id, "acc8-ch").await;
    join_channel(&su, ws_a, ch, ch_admin.id, "admin").await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let admin_jwt = login(&http, &base, ws_a, &admin.email).await;
    let owner_jwt = login(&http, &base, ws_a, &owner.email).await;
    let member_jwt = login(&http, &base, ws_a, &member.email).await;
    let ch_admin_jwt = login(&http, &base, ws_a, &ch_admin.email).await;
    let guest_jwt = login(&http, &base, ws_a, &guest.email).await;
    let other_ws_admin_jwt = login(&http, &base, ws_b, &other_ws_admin.email).await;

    let list_url = format!("{base}/v1/workspaces/{ws_a}/memory/agent-grants");

    // Non-admin roles receive 403 and 0 agent rows.
    for (label, token) in [
        ("non-admin owner", &owner_jwt),
        ("member", &member_jwt),
        ("channel admin", &ch_admin_jwt),
        ("guest", &guest_jwt),
        ("agent itself", &agent_bearer),
        ("other workspace admin", &other_ws_admin_jwt),
    ] {
        let (st, body) = call_json(&http, Method::GET, list_url.clone(), token, None).await;
        assert_eq!(st, 403, "list must be 403 for [{label}]: {body}");
        assert!(
            body.get("agents").is_none(),
            "refused list must expose 0 rows for [{label}]"
        );
    }

    // Workspace admin sees all 4 agents with exact classification, owner, invocationScope, executionPlace.
    let (st, body) = call_json(&http, Method::GET, list_url, &admin_jwt, None).await;
    assert_eq!(st, 200, "admin list: {body}");
    let agents = body["agents"].as_array().expect("agents array");
    assert_eq!(agents.len(), 4, "expected 4 seeded agents in WS_A: {body}");

    let find = |id: Uuid| -> &Value {
        let needle = id.to_string();
        agents
            .iter()
            .find(|item| item["agentId"] == needle)
            .unwrap_or_else(|| panic!("agent {id} missing from list: {body}"))
    };

    let p_local = find(personal_local);
    assert_eq!(p_local["classification"], "personal");
    assert_eq!(p_local["owner"]["id"], owner.id.to_string());
    assert_eq!(p_local["owner"]["displayName"], owner.display_name);
    assert_eq!(p_local["invocationScope"], "owner_only");
    assert_eq!(p_local["executionPlace"], "local_machine");
    assert_eq!(p_local["canReadTeamMemory"], false);

    let p_shared = find(personal_shared);
    assert_eq!(p_shared["classification"], "personal");
    assert_eq!(p_shared["owner"]["id"], owner.id.to_string());
    assert_eq!(p_shared["invocationScope"], "owner_only");
    assert_eq!(p_shared["executionPlace"], "shared_runner");

    let t_hermes = find(team_hermes);
    assert_eq!(t_hermes["classification"], "team");
    assert_eq!(t_hermes["owner"]["id"], admin.id.to_string());
    assert_eq!(t_hermes["invocationScope"], "workspace");
    assert_eq!(t_hermes["executionPlace"], "same_server");

    let t_ext = find(team_external);
    assert_eq!(t_ext["classification"], "team");
    assert!(
        t_ext.get("owner").is_none(),
        "team agent without co-managing owner omits owner"
    );
    assert_eq!(t_ext["invocationScope"], "workspace");
    assert_eq!(t_ext["executionPlace"], "external_connection");

    // Single-agent status read: open to admin AND the agent's own owner; 403 for others.
    let single_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{personal_local}/team-memory-grant");
    let (st_admin, _) = call_json(&http, Method::GET, single_url.clone(), &admin_jwt, None).await;
    assert_eq!(st_admin, 200);
    let (st_owner, body_owner) =
        call_json(&http, Method::GET, single_url.clone(), &owner_jwt, None).await;
    assert_eq!(
        st_owner, 200,
        "owner can read own agent status: {body_owner}"
    );
    assert_eq!(body_owner["grant"]["agentId"], personal_local.to_string());
    for (label, token) in [
        ("other member", &member_jwt),
        ("channel admin", &ch_admin_jwt),
        ("guest", &guest_jwt),
        ("agent itself", &agent_bearer),
        ("other workspace admin", &other_ws_admin_jwt),
    ] {
        let (st_deny, _) = call_json(&http, Method::GET, single_url.clone(), token, None).await;
        assert_eq!(st_deny, 403, "single-agent read must be 403 for [{label}]");
    }
}

// ---------------------------------------------------------------------------
// Acceptance #9 — zero memory titles, bodies, or counts in responses & audits
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc9_responses_and_audit_rows_contain_zero_memory_titles_bodies_or_counts() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;
    let worker = worker_pool().await;

    let ws = seed_workspace(&su, "tmg-acc9").await;
    let admin = seed_human(&su, ws, "owner", "admin").await;
    let owner = seed_human(&su, ws, "member", "owner").await;
    let agent = seed_personal_alias_agent(&su, ws, owner.id, "codex", "canary-ag").await;
    let ch = seed_channel(&su, ws, admin.id, "canary-ch").await;
    join_channel(&su, ws, ch, admin.id, "admin").await;
    join_channel(&su, ws, ch, owner.id, "member").await;

    // Seed real team memory rows containing distinctive canary strings.
    let canary_digest = "CANARY_DIGEST_BODY_6668_NEVER_LEAK";
    let canary_item = "CANARY_ITEM_BODY_6668_NEVER_LEAK";
    let canary_subject = "CANARY_SUBJECT_TITLE_6668";

    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(ch)
    .fetch_one(&su)
    .await
    .expect("bump channel_seq");
    let msg_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, type, body) VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6)",
    )
    .bind(msg_id)
    .bind(ws)
    .bind(ch)
    .bind(seq)
    .bind(admin.id)
    .bind("source message for canary memory")
    .execute(&su)
    .await
    .expect("seed message");

    let digest_id = with_memory_tx(&worker, ws, move |conn| {
        Box::pin(async move {
            let snapshots: Vec<Option<chrono::DateTime<chrono::Utc>>> = vec![None];
            let digest_id: Uuid = sqlx::query_scalar(
                "SELECT mem_apply_digest($1, NULL, 'window', $2, $3, $4, '{}'::uuid[], \
                 'm', 'agent', 'v1', $5, $6, now())",
            )
            .bind(ch)
            .bind(seq)
            .bind(seq)
            .bind(canary_digest)
            .bind(&[msg_id][..])
            .bind(&snapshots)
            .fetch_one(&mut *conn)
            .await?;

            let added = add_item(
                conn,
                digest_id,
                &NewItem {
                    kind: "decision",
                    body: canary_item.to_string(),
                    subject_key: Some(canary_subject.to_string()),
                    evidence: vec![msg_id],
                    confidence: 0.95,
                    ephemeral: false,
                },
                "test-model",
            )
            .await?;
            assert!(matches!(added, ItemOutcome::Added(_)));
            Ok(digest_id)
        })
    })
    .await
    .expect("seed real memory digest + item");
    assert_ne!(digest_id, Uuid::nil());

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin.email).await;
    let owner_jwt = login(&http, &base, ws, &owner.email).await;

    let list_url = format!("{base}/v1/workspaces/{ws}/memory/agent-grants");
    let grant_url = format!("{base}/v1/workspaces/{ws}/agents/{agent}/team-memory-grant");
    let opt_out_url = format!("{grant_url}/owner-opt-out");

    let mut payloads: Vec<Value> = Vec::new();
    for (method, url, token, body) in [
        (Method::GET, list_url.clone(), admin_jwt.as_str(), None),
        (Method::PUT, grant_url.clone(), admin_jwt.as_str(), None),
        (Method::GET, grant_url.clone(), owner_jwt.as_str(), None),
        (
            Method::PUT,
            opt_out_url.clone(),
            owner_jwt.as_str(),
            Some(json!({"optedOut": true})),
        ),
        (
            Method::PUT,
            opt_out_url,
            owner_jwt.as_str(),
            Some(json!({"optedOut": false})),
        ),
        (Method::DELETE, grant_url, admin_jwt.as_str(), None),
        (Method::GET, list_url, admin_jwt.as_str(), None),
    ] {
        let (st, resp_body) = call_json(&http, method, url, token, body).await;
        assert_eq!(st, 200, "lifecycle step failed: {resp_body}");
        payloads.push(resp_body);
    }

    let audit_details: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'memory.agent_grant.%'",
    )
    .bind(ws)
    .fetch_all(&su)
    .await
    .expect("fetch grant audit details");
    assert_eq!(audit_details.len(), 4);

    let forbidden_keys = [
        "title",
        "body",
        "summary",
        "content",
        "count",
        "itemCount",
        "digestCount",
        "topicCount",
        "memoryCount",
        "subjectKey",
    ];

    for blob in payloads.iter().chain(audit_details.iter()) {
        let serialized = blob.to_string();
        for canary in [canary_digest, canary_item, canary_subject] {
            assert!(
                !serialized.contains(canary),
                "canary `{canary}` leaked into payload/audit: {serialized}"
            );
        }
        assert_no_forbidden_keys(blob, &forbidden_keys);
    }
}

fn assert_no_forbidden_keys(value: &Value, forbidden: &[&str]) {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                assert!(
                    !forbidden.contains(&k.as_str()),
                    "forbidden memory key `{k}` present in response/audit: {value}"
                );
                assert_no_forbidden_keys(v, forbidden);
            }
        }
        Value::Array(items) => {
            for item in items {
                assert_no_forbidden_keys(item, forbidden);
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Acceptance #11 — cross-workspace RLS isolation (incl. empty GUC) + role lockdown + DB trigger
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc11_two_workspaces_rls_isolation_empty_guc_zero_rows_and_role_lockdown() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_workspace(&su, "tmg-rls-a").await;
    let ws_b = seed_workspace(&su, "tmg-rls-b").await;
    let admin_a = seed_human(&su, ws_a, "owner", "rls-admin-a").await;
    let agent_a = seed_team_agent(
        &su,
        ws_a,
        admin_a.id,
        Some(admin_a.id),
        None,
        "https://gateway.invalid/v1",
        "rls-ag-a",
    )
    .await;

    // Seed a live grant in WS_A via momo_app inside WS_A's tenant tx.
    with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO agent_team_memory_grant \
                   (workspace_id, agent_member_id, granted_by_member_id, granted_at, owner_opted_out) \
                 VALUES ($1, $2, $3, clock_timestamp(), false)",
            )
            .bind(ws_a)
            .bind(agent_a)
            .bind(admin_a.id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect("momo_app inserts grant in own workspace");

    // 1) In WS_B context as momo_app: read 0 rows and cross-tenant write refused (42501).
    let ws_b_rows: i64 = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar::<_, i64>("SELECT count(*) FROM agent_team_memory_grant")
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .expect("select in ws_b");
    assert_eq!(ws_b_rows, 0, "ws_b must read 0 rows from ws_a");

    let cross_insert = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO agent_team_memory_grant \
                   (workspace_id, agent_member_id, granted_by_member_id, granted_at, owner_opted_out) \
                 VALUES ($1, $2, $3, clock_timestamp(), false)",
            )
            .bind(ws_a)
            .bind(agent_a)
            .bind(admin_a.id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        cross_insert.is_err(),
        "cross-workspace INSERT must fail under FORCE RLS"
    );

    // 2) With empty app.workspace_id = '' as momo_app: SELECT returns 0 rows (not 22P02!),
    //    and INSERT fails with 42501.
    let mut tx = app.begin().await.expect("begin empty-guc tx");
    sqlx::query("SELECT set_config('app.workspace_id', '', true)")
        .execute(&mut *tx)
        .await
        .expect("set empty guc");
    let empty_guc_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM agent_team_memory_grant")
        .fetch_one(&mut *tx)
        .await
        .expect("empty app.workspace_id must return 0 rows, not 22P02");
    assert_eq!(empty_guc_rows, 0);
    let empty_guc_insert = sqlx::query(
        "INSERT INTO agent_team_memory_grant \
           (workspace_id, agent_member_id, granted_by_member_id, granted_at, owner_opted_out) \
         VALUES ($1, $2, $3, clock_timestamp(), false)",
    )
    .bind(ws_a)
    .bind(agent_a)
    .bind(admin_a.id)
    .execute(&mut *tx)
    .await;
    assert!(empty_guc_insert.is_err(), "empty GUC INSERT must fail");
    tx.rollback().await.expect("rollback empty-guc tx");

    // 3) momo_app holds no DELETE privilege on agent_team_memory_grant.
    let delete_attempt = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "DELETE FROM agent_team_memory_grant WHERE workspace_id = $1 AND agent_member_id = $2",
            )
            .bind(ws_a)
            .bind(agent_a)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        delete_attempt.is_err(),
        "momo_app must not hold DELETE on agent_team_memory_grant"
    );

    // 4) DB trigger blocks owner resume after admin revoke even in direct SQL.
    with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE agent_team_memory_grant \
                    SET owner_opted_out = true, owner_opted_out_by = $3, owner_opted_out_at = clock_timestamp() \
                  WHERE workspace_id = $1 AND agent_member_id = $2",
            )
            .bind(ws_a)
            .bind(agent_a)
            .bind(admin_a.id)
            .execute(&mut *conn)
            .await?;
            sqlx::query(
                "UPDATE agent_team_memory_grant \
                    SET revoked_by_member_id = $3, revoked_at = GREATEST(clock_timestamp(), granted_at) \
                  WHERE workspace_id = $1 AND agent_member_id = $2",
            )
            .bind(ws_a)
            .bind(agent_a)
            .bind(admin_a.id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect("opt-out then revoke");

    let illegal_resume = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE agent_team_memory_grant \
                    SET owner_opted_out = false, owner_opted_out_by = NULL, owner_opted_out_at = NULL \
                  WHERE workspace_id = $1 AND agent_member_id = $2",
            )
            .bind(ws_a)
            .bind(agent_a)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    let err = illegal_resume.expect_err("DB trigger must refuse owner resume after revoke");
    match err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(db)) => {
            assert_eq!(
                db.code().as_deref(),
                Some("23514"),
                "expected check_violation 23514"
            );
        }
        other => panic!("expected SQLSTATE 23514, got {other:?}"),
    }

    // 5) RLS ENABLE + FORCE + ws_isolation + least-privilege matrix + 0 new BYPASSRLS roles.
    let row = sqlx::query(
        "SELECT c.relrowsecurity, c.relforcerowsecurity \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relname = 'agent_team_memory_grant'",
    )
    .fetch_one(&su)
    .await
    .expect("catalog row");
    assert!(row.try_get::<bool, _>("relrowsecurity").expect("rls"));
    assert!(row
        .try_get::<bool, _>("relforcerowsecurity")
        .expect("force rls"));

    let unexpected_bypassrls: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles \
          WHERE rolbypassrls AND NOT rolsuper \
            AND rolname NOT IN ('momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin') \
            AND rolname NOT LIKE 'pg\\_%'",
    )
    .fetch_all(&su)
    .await
    .expect("check bypassrls roles");
    assert!(
        unexpected_bypassrls.is_empty(),
        "zero new BYPASSRLS roles allowed: {unexpected_bypassrls:?}"
    );
}

// ---------------------------------------------------------------------------
// #7428 — Verified modelName / modelUnknownReason across all 7 cases,
// placeholders, viewer visibility (R04), all 5 endpoints, and tenant isolation
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
async fn seed_custom_agent(
    su: &PgPool,
    ws: Uuid,
    prefix: &str,
    model: &str,
    model_source: &str,
    base_url: &str,
    config: Value,
    owner_human_id: Option<Uuid>,
    invocation_scope: &str,
    uses_owner_key: bool,
    classification: Option<&str>,
    classification_status: &str,
    classification_source: Option<&str>,
    classification_pending_reason: Option<&str>,
    registered_by: Uuid,
    co_owner: Option<Uuid>,
) -> Uuid {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
    let handle = format!("{prefix}-{tag}");
    let display_name = format!("{prefix} {tag}");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(&display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed custom agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, model_source, base_url, config, owner_human_id, \
            max_concurrent_runs, max_run_steps, invocation_scope, subscription_harness, \
            uses_owner_key, personal_agent, classification, classification_status, \
            classification_source, classification_pending_reason, registered_by_member_id, \
            co_managing_owner_id, classified_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, \
                 2, 50, $8, NULL, \
                 $9, false, $10, $11, \
                 $12, $13, $14, \
                 $15, CASE WHEN $11 = 'classified' THEN now() ELSE NULL END)",
    )
    .bind(id)
    .bind(ws)
    .bind(model)
    .bind(model_source)
    .bind(base_url)
    .bind(config)
    .bind(owner_human_id)
    .bind(invocation_scope)
    .bind(uses_owner_key)
    .bind(classification)
    .bind(classification_status)
    .bind(classification_source)
    .bind(classification_pending_reason)
    .bind(registered_by)
    .bind(co_owner)
    .execute(su)
    .await
    .expect("seed custom agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed custom agent workspace_membership");
    id
}

fn assert_grant_model_fields(
    grant_obj: &Value,
    expected_name: Option<&str>,
    expected_reason: Option<&str>,
    context: &str,
) {
    let obj = grant_obj
        .as_object()
        .unwrap_or_else(|| panic!("{context}: expected JSON object, got {grant_obj}"));
    assert!(
        obj.contains_key("modelName"),
        "{context}: modelName key must be explicitly present (never omitted): {grant_obj}"
    );
    assert!(
        obj.contains_key("modelUnknownReason"),
        "{context}: modelUnknownReason key must be explicitly present (never omitted): {grant_obj}"
    );
    match (expected_name, expected_reason) {
        (Some(name), None) => {
            assert_eq!(
                obj["modelName"],
                Value::String(name.to_string()),
                "{context}: {grant_obj}"
            );
            assert!(
                obj["modelUnknownReason"].is_null(),
                "{context}: modelUnknownReason must be explicit null when modelName is set: {grant_obj}"
            );
        }
        (None, Some(reason)) => {
            assert!(
                obj["modelName"].is_null(),
                "{context}: modelName must be explicit null when unknown: {grant_obj}"
            );
            assert_eq!(
                obj["modelUnknownReason"],
                Value::String(reason.to_string()),
                "{context}: {grant_obj}"
            );
        }
        _ => panic!("test bug: strictly one of expected_name / expected_reason must be Some"),
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc12_7428_model_names_all_seven_cases_placeholders_and_isolation() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    // Ensure no leftover team_agent default AI row interferes with the absent-default assertion here
    // (D-3 present/null/absent coverage lives in `acc_7462_d2_d3_personal_and_team_default_ai_model_open_and_boundaries`).
    sqlx::query("DELETE FROM provider_default_ai WHERE role = 'team_agent'")
        .execute(&su)
        .await
        .expect("clear team_agent default ai row");

    let ws_a = seed_workspace(&su, "tmg7428-a").await;
    let ws_b = seed_workspace(&su, "tmg7428-b").await;
    let op_ws = seed_workspace(&su, "tmg7428-op").await;

    // Configure WS_A allow-list so profile model_pref gating uses the exact runtime helper.
    sqlx::query("UPDATE workspace SET settings = $2 WHERE id = $1")
        .bind(ws_a)
        .bind(json!({
            "allowed_agent_models": ["m7428-pref-allowed", "m7428-base-shared"]
        }))
        .execute(&su)
        .await
        .expect("set ws_a allowed_agent_models");

    let ws_owner = seed_human(&su, ws_a, "owner", "ws-owner").await;
    let ag_owner = seed_human(&su, ws_a, "member", "ag-owner").await;
    let member = seed_human(&su, ws_a, "member", "member").await;
    let ch_admin = seed_human(&su, ws_a, "member", "ch-admin").await;
    let guest = seed_human(&su, ws_a, "guest", "guest").await;
    let mem_op = seed_human(&su, ws_a, "member", "mem-op").await;
    let pure_op = seed_human(&su, op_ws, "owner", "pure-op").await;
    let admin_b = seed_human(&su, ws_b, "owner", "admin-b").await;

    // Case 1a: shared runner team agent following instance_default BUT with an allowed profile model_pref.
    let c1_pref = seed_custom_agent(
        &su,
        ws_a,
        "c1-pref",
        "team-ai-default",
        "instance_default",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, model_pref, updated_by) \
         VALUES ($1, $2, 'm7428-pref-allowed', $3)",
    )
    .bind(c1_pref)
    .bind(ws_a)
    .bind(ws_owner.id)
    .execute(&su)
    .await
    .expect("seed c1_pref profile");

    // Case 1b: shared runner team agent with own base model (disallowed model_pref ignored).
    let c1_base = seed_custom_agent(
        &su,
        ws_a,
        "c1-base",
        "m7428-base-shared",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, model_pref, updated_by) \
         VALUES ($1, $2, 'm7428-disallowed-pref', $3)",
    )
    .bind(c1_base)
    .bind(ws_a)
    .bind(ws_owner.id)
    .execute(&su)
    .await
    .expect("seed c1_base profile");

    // Case 1c: dedicated runner team agent with own model.
    let c1_dedicated = seed_custom_agent(
        &su,
        ws_a,
        "c1-ded",
        "m7428-dedicated-own",
        "agent",
        "https://gateway.invalid/v1",
        json!({ "execution_mode": EXECUTION_MODE_DEDICATED_RUNNER }),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;

    // Case 2: co-hosted Hermes with a pinned (model_provider, model_id) pair.
    let c2_hermes_pinned = seed_custom_agent(
        &su,
        ws_a,
        "c2-hermes",
        "hermes-agent",
        "agent",
        COHOSTED_HERMES_BASE_URL,
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_provider_pin \
           (agent_member_id, workspace_id, kind, pinned_by, model_provider, model_id) \
         VALUES ($1, $2, 'operator_env', $3, 'anthropic', 'm7428-hermes-pinned')",
    )
    .bind(c2_hermes_pinned)
    .bind(ws_a)
    .bind(ws_owner.id)
    .execute(&su)
    .await
    .expect("seed c2 hermes pinned route");

    // Case 3: co-hosted Hermes without a pinned pair (even with a non-empty agent.model).
    let c3_hermes_default = seed_custom_agent(
        &su,
        ws_a,
        "c3-hermes",
        "m7428-hermes-bare-ignored",
        "agent",
        COHOSTED_HERMES_BASE_URL,
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) \
         VALUES ($1, $2, 'operator_env', $3)",
    )
    .bind(c3_hermes_default)
    .bind(ws_a)
    .bind(ws_owner.id)
    .execute(&su)
    .await
    .expect("seed c3 hermes unpinned");

    // Case 4: team default AI (instance_default with no applied profile model).
    let c4_team_default = seed_custom_agent(
        &su,
        ws_a,
        "c4-def",
        "team-ai-default",
        "instance_default",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;

    // Case 5a: server-side personal agent owned by ag_owner (non-admin).
    let c5_personal_other = seed_custom_agent(
        &su,
        ws_a,
        "c5-pers",
        "m7428-personal-other-secret",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ag_owner.id),
        "owner_only",
        true,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        ag_owner.id,
        None,
    )
    .await;

    // Case 5b: server-side personal agent owned by ws_owner (admin who IS the owner).
    let c5_personal_admin = seed_custom_agent(
        &su,
        ws_a,
        "c5-adm",
        "m7428-personal-admin-owned",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ws_owner.id),
        "owner_only",
        true,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;

    // Case 5c: pending-classification server agent owned by ag_owner (fail-closed to non-owner admin).
    let c5_pending = seed_custom_agent(
        &su,
        ws_a,
        "c5-pend",
        "m7428-pending-secret",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ag_owner.id),
        "workspace",
        false,
        None,
        "pending",
        None,
        Some("missing_evidence"),
        ag_owner.id,
        None,
    )
    .await;

    // Case 6: local machine personal alias.
    let c6_local = seed_personal_alias_agent(&su, ws_a, ag_owner.id, "codex", "c6-local").await;

    // Case 7a: external connection (hosted dial-in).
    let c7_hosted = seed_custom_agent(
        &su,
        ws_a,
        "c7-host",
        "hosted-agent",
        "agent",
        "https://hosted-agent.invalid/disabled",
        json!({ "execution_mode": EXECUTION_MODE_HOSTED_DIAL_IN }),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;

    // Case 7b: external connection (confirmed A2A card registration).
    let c7_card = seed_custom_agent(
        &su,
        ws_a,
        "c7-card",
        "m7428-card-ignored",
        "agent",
        "https://card.invalid/v1",
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_card_registration \
           (workspace_id, source_url, card_url, name, agent_url, capabilities, \
            security_schemes, raw_card, status, created_by, agent_member_id, confirmed_at) \
         VALUES ($1, 'https://card.invalid', 'https://card.invalid/card.json', 'Card', \
                 'https://card.invalid/a2a', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, \
                 'confirmed', $2, $3, now())",
    )
    .bind(ws_a)
    .bind(ws_owner.id)
    .bind(c7_card)
    .execute(&su)
    .await
    .expect("seed confirmed agent_card_registration");

    // Placeholder sample in Case 1: team shared runner whose base_model is a placeholder literal.
    let c1_placeholder = seed_custom_agent(
        &su,
        ws_a,
        "c1-ph",
        "hermes-agent",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;

    // Workspace B agent with a distinct seeded model name (must NEVER appear in WS_A).
    let ws_b_agent = seed_custom_agent(
        &su,
        ws_b,
        "wsb-ag",
        "m7428-ws-b-secret-model",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(admin_b.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        admin_b.id,
        None,
    )
    .await;

    let ch = seed_channel(&su, ws_a, ws_owner.id, "ch7428").await;
    join_channel(&su, ws_a, ch, ch_admin.id, "admin").await;
    let agent_bearer = bearer_for_agent(&su, ws_a, c1_base).await;

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        platform_admin_emails: vec![
            pure_op.email.to_ascii_lowercase(),
            mem_op.email.to_ascii_lowercase(),
        ],
        environment: "local".to_string(),
        ..SettingsConfig::default()
    });
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let ws_owner_jwt = login(&http, &base, ws_a, &ws_owner.email).await;
    let ag_owner_jwt = login(&http, &base, ws_a, &ag_owner.email).await;
    let member_jwt = login(&http, &base, ws_a, &member.email).await;
    let ch_admin_jwt = login(&http, &base, ws_a, &ch_admin.email).await;
    let guest_jwt = login(&http, &base, ws_a, &guest.email).await;
    let mem_op_jwt = login(&http, &base, ws_a, &mem_op.email).await;
    let pure_op_jwt = login(&http, &base, op_ws, &pure_op.email).await;
    let admin_b_jwt = login(&http, &base, ws_b, &admin_b.email).await;

    let list_a_url = format!("{base}/v1/workspaces/{ws_a}/memory/agent-grants");
    let list_b_url = format!("{base}/v1/workspaces/{ws_b}/memory/agent-grants");

    // 1) All 7 non-admin roles receive 403 on list with 0 seeded model names leaked.
    let seeded_model_canaries = [
        "m7428-pref-allowed",
        "m7428-base-shared",
        "m7428-dedicated-own",
        "m7428-hermes-pinned",
        "m7428-personal-other-secret",
        "m7428-personal-admin-owned",
        "m7428-pending-secret",
        "m7428-ws-b-secret-model",
    ];
    for (label, token) in [
        ("1. channel admin", &ch_admin_jwt),
        ("2. ordinary member", &member_jwt),
        ("3. guest", &guest_jwt),
        ("4. non-admin owner", &ag_owner_jwt),
        ("5. agent itself", &agent_bearer),
        ("6a. installation operator (other ws)", &pure_op_jwt),
        ("6b. installation operator (member in ws)", &mem_op_jwt),
        ("7. other workspace admin", &admin_b_jwt),
    ] {
        let (st, body) = call_json(&http, Method::GET, list_a_url.clone(), token, None).await;
        assert_eq!(st, 403, "list must be 403 for [{label}]: {body}");
        let raw = body.to_string();
        for canary in seeded_model_canaries {
            assert!(
                !raw.contains(canary),
                "refused list for [{label}] must leak 0 model names (found `{canary}`): {raw}"
            );
        }
    }

    // 2) WS_A admin list returns all 13 WS_A agents, 0 WS_B agents, 0 WS_B model names,
    //    and exact expected modelName / modelUnknownReason across Cases 1-7 + placeholder.
    let (st_a, body_a) = call_json(&http, Method::GET, list_a_url, &ws_owner_jwt, None).await;
    assert_eq!(st_a, 200, "ws_a admin list: {body_a}");
    let body_a_text = body_a.to_string();
    assert!(
        !body_a_text.contains(&ws_b_agent.to_string()),
        "ws_a list must contain 0 ws_b agents"
    );
    assert!(
        !body_a_text.contains("m7428-ws-b-secret-model"),
        "ws_a list must contain 0 ws_b model names"
    );

    let agents_a = body_a["agents"].as_array().expect("ws_a agents array");
    assert_eq!(
        agents_a.len(),
        13,
        "expected 13 seeded agents in WS_A: {body_a}"
    );
    let find_a = |id: Uuid| -> &Value {
        let needle = id.to_string();
        agents_a
            .iter()
            .find(|item| item["agentId"] == needle)
            .unwrap_or_else(|| panic!("agent {id} missing from ws_a list"))
    };

    assert_grant_model_fields(
        find_a(c1_pref),
        Some("m7428-pref-allowed"),
        None,
        "case 1a pref over default",
    );
    assert_grant_model_fields(
        find_a(c1_base),
        Some("m7428-base-shared"),
        None,
        "case 1b own base model",
    );
    assert_grant_model_fields(
        find_a(c1_dedicated),
        Some("m7428-dedicated-own"),
        None,
        "case 1c dedicated runner",
    );
    assert_grant_model_fields(
        find_a(c2_hermes_pinned),
        Some("m7428-hermes-pinned"),
        None,
        "case 2 hermes pinned",
    );
    assert_grant_model_fields(
        find_a(c3_hermes_default),
        None,
        Some("hermes_default"),
        "case 3 hermes default",
    );
    assert_grant_model_fields(
        find_a(c4_team_default),
        None,
        Some("team_default_ai"),
        "case 4 team default ai",
    );
    assert_grant_model_fields(
        find_a(c5_personal_other),
        Some("m7428-personal-other-secret"),
        None,
        "case 5a personal non-owner admin (D-2 open)",
    );
    assert_grant_model_fields(
        find_a(c5_personal_admin),
        Some("m7428-personal-admin-owned"),
        None,
        "case 5b personal admin-is-owner",
    );
    assert_grant_model_fields(
        find_a(c5_pending),
        Some("m7428-pending-secret"),
        None,
        "case 5c pending non-owner admin (D-2 open)",
    );
    assert_grant_model_fields(
        find_a(c6_local),
        None,
        Some("local_machine"),
        "case 6 local machine",
    );
    assert_grant_model_fields(
        find_a(c7_hosted),
        None,
        Some("external_runtime"),
        "case 7a hosted dial-in",
    );
    assert_grant_model_fields(
        find_a(c7_card),
        None,
        Some("external_runtime"),
        "case 7b confirmed card",
    );
    assert_grant_model_fields(
        find_a(c1_placeholder),
        None,
        Some("unknown"),
        "placeholder in case 1",
    );

    // 3) WS_B admin list sees WS_B's model and 0 WS_A agents / model names.
    let (st_b, body_b) = call_json(&http, Method::GET, list_b_url, &admin_b_jwt, None).await;
    assert_eq!(st_b, 200, "ws_b admin list: {body_b}");
    let agents_b = body_b["agents"].as_array().expect("ws_b agents array");
    assert_eq!(
        agents_b.len(),
        1,
        "ws_b list must contain only ws_b agent: {body_b}"
    );
    assert_grant_model_fields(
        &agents_b[0],
        Some("m7428-ws-b-secret-model"),
        None,
        "ws_b agent",
    );
    let body_b_text = body_b.to_string();
    for ws_a_canary in [
        "m7428-pref-allowed",
        "m7428-base-shared",
        "m7428-hermes-pinned",
        "m7428-personal-admin-owned",
    ] {
        assert!(
            !body_b_text.contains(ws_a_canary),
            "ws_b list must contain 0 ws_a model names (found `{ws_a_canary}`)"
        );
    }

    // Also verify the SQL workspace filter directly on superuser (defense in depth beside RLS).
    // Bind workspace + human requester GUCs inside the transaction, matching the production contract
    // required by the D-3 definer function.
    let mut su_tx = su.begin().await.expect("begin su tx");
    sqlx::query(
        "SELECT set_config('app.workspace_id', $1, true), \
                set_config('app.requester_member_id', $2, true)",
    )
    .bind(ws_a.to_string())
    .bind(ws_owner.id.to_string())
    .execute(&mut *su_tx)
    .await
    .expect("bind su tx GUCs");
    let su_views_a = list_agent_team_memory_grants_in_tx(&mut su_tx, ws_a, ws_owner.id, true)
        .await
        .expect("su list ws_a");
    assert!(
        su_views_a.iter().all(|v| v.agent_member_id != ws_b_agent),
        "SQL query itself must filter workspace_id = $1 without relying solely on RLS"
    );
    su_tx.rollback().await.expect("rollback su tx");

    // 4) Case 5 / D-2 pair & all 5 endpoints (get, grant, revoke, owner-opt-out):
    //    - Non-owner admin gets the verified model name on GET / PUT grant / DELETE revoke of c5_personal_other (D-2).
    //    - Owner (ag_owner) gets the real model name on GET and PUT owner-opt-out of c5_personal_other.
    //    - Admin who IS the owner gets the real model name on PUT grant / DELETE revoke of c5_personal_admin.
    //    - Local-machine owner still gets local_machine on GET / PUT owner-opt-out of c6_local.
    let c5_other_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{c5_personal_other}/team-memory-grant");
    let c5_other_opt_url = format!("{c5_other_url}/owner-opt-out");
    let c5_admin_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{c5_personal_admin}/team-memory-grant");
    let c5_pending_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{c5_pending}/team-memory-grant");
    let c6_local_url = format!("{base}/v1/workspaces/{ws_a}/agents/{c6_local}/team-memory-grant");

    let (st, b) = call_json(
        &http,
        Method::GET,
        c5_other_url.clone(),
        &ws_owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-personal-other-secret"),
        None,
        "get c5_personal_other as non-owner admin (D-2)",
    );

    let (st, b) = call_json(
        &http,
        Method::PUT,
        c5_other_url.clone(),
        &ws_owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-personal-other-secret"),
        None,
        "grant c5_personal_other as non-owner admin (D-2)",
    );

    let (st, b) = call_json(
        &http,
        Method::GET,
        c5_other_url.clone(),
        &ag_owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-personal-other-secret"),
        None,
        "get c5_personal_other as owner",
    );

    let (st, b) = call_json(
        &http,
        Method::PUT,
        c5_other_opt_url.clone(),
        &ag_owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-personal-other-secret"),
        None,
        "owner-opt-out c5_personal_other as owner",
    );

    let (st, b) = call_json(&http, Method::DELETE, c5_other_url, &ws_owner_jwt, None).await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-personal-other-secret"),
        None,
        "revoke c5_personal_other as non-owner admin (D-2)",
    );

    let (st, b) = call_json(
        &http,
        Method::PUT,
        c5_admin_url.clone(),
        &ws_owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-personal-admin-owned"),
        None,
        "grant c5_personal_admin as admin-owner",
    );
    let (st, b) = call_json(&http, Method::DELETE, c5_admin_url, &ws_owner_jwt, None).await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-personal-admin-owned"),
        None,
        "revoke c5_personal_admin as admin-owner",
    );

    let (st, b) = call_json(
        &http,
        Method::GET,
        c5_pending_url.clone(),
        &ws_owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-pending-secret"),
        None,
        "get c5_pending as non-owner admin (D-2)",
    );
    let (st, b) = call_json(&http, Method::GET, c5_pending_url, &ag_owner_jwt, None).await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7428-pending-secret"),
        None,
        "get c5_pending as owner",
    );

    let (st, b) = call_json(&http, Method::GET, c6_local_url, &ag_owner_jwt, None).await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        None,
        Some("local_machine"),
        "get c6_local as owner",
    );

    // 5) Audit detail shape is unchanged: zero model fields written to audit_log.
    let audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'memory.agent_grant.%'",
    )
    .bind(ws_a)
    .fetch_all(&su)
    .await
    .expect("fetch ws_a grant audits");
    assert!(!audits.is_empty(), "expected grant/opt-out/revoke audits");
    for detail in &audits {
        let obj = detail.as_object().expect("audit detail object");
        for forbidden_model_key in ["model", "modelName", "model_name", "modelUnknownReason"] {
            assert!(
                !obj.contains_key(forbidden_model_key),
                "audit_log.detail must not add `{forbidden_model_key}`: {detail}"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// #7462 — D-2 (server-side personal model open to workspace admin on R55)
//         D-3 (team default AI single-column definer function + RLS + role
//              attributes + column grants + search_path + single requester GUC)
// ---------------------------------------------------------------------------

async fn call_definer_sqlstate(
    pool: &PgPool,
    ws: Option<Uuid>,
    requester: Option<Uuid>,
    legacy_member_id: Option<Uuid>,
) -> Result<Option<String>, String> {
    let mut tx = pool.begin().await.expect("begin definer tx");
    if let Some(ws_id) = ws {
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws_id.to_string())
            .execute(&mut *tx)
            .await
            .expect("set app.workspace_id");
    }
    if let Some(req_id) = requester {
        sqlx::query("SELECT set_config('app.requester_member_id', $1, true)")
            .bind(req_id.to_string())
            .execute(&mut *tx)
            .await
            .expect("set app.requester_member_id");
    }
    if let Some(mem_id) = legacy_member_id {
        sqlx::query("SELECT set_config('app.member_id', $1, true)")
            .bind(mem_id.to_string())
            .execute(&mut *tx)
            .await
            .expect("set app.member_id");
    }
    let result = read_workspace_admin_team_agent_default_model_in_tx(&mut tx).await;
    let _ = tx.rollback().await;
    match result {
        Ok(val) => Ok(val),
        Err(momo_db::DbError::Sqlx(sqlx::Error::Database(db))) => {
            Err(db.code().unwrap_or_default().to_string())
        }
        Err(other) => panic!("expected DB error or Ok, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc_7462_d2_d3_personal_and_team_default_ai_model_open_and_boundaries() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    // -----------------------------------------------------------------------
    // 1. DB catalog, role attributes, column grants, search_path, and 1-column
    //    return contract (AC #2 · #6 · issue comment 3 checks).
    // -----------------------------------------------------------------------
    let fn_sig = "momo_default_ai_private.workspace_admin_team_agent_model_id()";
    let definer_role = "momo_default_ai_model_definer";

    let fn_row = sqlx::query(
        "SELECT p.prosecdef, \
                pg_get_userbyid(p.proowner)::text AS owner_name, \
                COALESCE(p.proconfig, ARRAY[]::text[]) AS proconfig \
           FROM pg_proc p \
          WHERE p.oid = to_regprocedure($1)",
    )
    .bind(fn_sig)
    .fetch_one(&su)
    .await
    .expect("workspace_admin_team_agent_model_id must exist in pg_proc");
    assert!(
        fn_row.try_get::<bool, _>("prosecdef").expect("prosecdef"),
        "must be SECURITY DEFINER"
    );
    assert_eq!(
        fn_row.try_get::<String, _>("owner_name").expect("owner"),
        definer_role
    );
    let proconfig: Vec<String> = fn_row.try_get("proconfig").expect("proconfig");
    assert!(
        proconfig
            .iter()
            .any(|entry| entry == "search_path=pg_catalog, pg_temp"),
        "search_path must pin pg_catalog, pg_temp: {proconfig:?}"
    );

    let out_cols: Vec<String> = sqlx::query_scalar(
        "SELECT a.attname::text \
           FROM pg_proc p, unnest(p.proargnames) WITH ORDINALITY AS a(attname, n) \
          WHERE p.oid = to_regprocedure($1) \
            AND p.proargmodes[a.n] = 't' \
          ORDER BY a.n",
    )
    .bind(fn_sig)
    .fetch_all(&su)
    .await
    .expect("output column names");
    assert_eq!(
        out_cols,
        vec!["model_id"],
        "definer function must return strictly the single model_id column"
    );

    let role_row = sqlx::query(
        "SELECT rolsuper, rolbypassrls, rolcanlogin, rolcreatedb, rolcreaterole, rolreplication \
           FROM pg_roles WHERE rolname = $1",
    )
    .bind(definer_role)
    .fetch_one(&su)
    .await
    .expect("definer role row");
    for attr in [
        "rolsuper",
        "rolbypassrls",
        "rolcanlogin",
        "rolcreatedb",
        "rolcreaterole",
        "rolreplication",
    ] {
        assert!(
            !role_row.try_get::<bool, _>(attr).expect(attr),
            "{definer_role} must have {attr} = false"
        );
    }

    let member_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_auth_members m \
           JOIN pg_roles g ON g.oid = m.roleid \
          WHERE g.rolname = $1",
    )
    .bind(definer_role)
    .fetch_one(&su)
    .await
    .expect("definer membership count");
    assert_eq!(member_count, 0, "no role may be a member of {definer_role}");

    // Column grants on provider_default_ai: strictly (role, model_id) SELECT only, 0 writes.
    let readable_cols: Vec<String> = sqlx::query_scalar(
        "SELECT a.attname::text \
           FROM pg_attribute a \
          WHERE a.attrelid = 'public.provider_default_ai'::regclass \
            AND a.attnum > 0 AND NOT a.attisdropped \
            AND has_column_privilege($1, a.attrelid, a.attnum, 'SELECT') \
          ORDER BY a.attname",
    )
    .bind(definer_role)
    .fetch_all(&su)
    .await
    .expect("readable columns");
    assert_eq!(
        readable_cols,
        vec!["model_id", "role"],
        "{definer_role} must hold SELECT only on provider_default_ai(role, model_id)"
    );
    for write_priv in ["INSERT", "UPDATE", "DELETE"] {
        let can_write: bool =
            sqlx::query_scalar("SELECT has_table_privilege($1, 'public.provider_default_ai', $2)")
                .bind(definer_role)
                .bind(write_priv)
                .fetch_one(&su)
                .await
                .expect("write priv check");
        assert!(
            !can_write,
            "{definer_role} must not hold {write_priv} on provider_default_ai"
        );
    }
    for link_tbl in ["public.provider_link", "public.provider_link_chain"] {
        let can_read_link: bool =
            sqlx::query_scalar("SELECT has_any_column_privilege($1, $2, 'SELECT')")
                .bind(definer_role)
                .bind(link_tbl)
                .fetch_one(&su)
                .await
                .expect("link table priv check");
        assert!(
            !can_read_link,
            "{definer_role} must hold zero privileges on {link_tbl}"
        );
    }

    // PUBLIC and non-API runtime roles hold 0 EXECUTE / schema USAGE; momo_app holds EXECUTE.
    let public_exec: bool =
        sqlx::query_scalar("SELECT has_function_privilege('public', $1, 'EXECUTE')")
            .bind(fn_sig)
            .fetch_one(&su)
            .await
            .expect("public exec");
    assert!(!public_exec, "PUBLIC must hold 0 EXECUTE");
    let public_schema: bool = sqlx::query_scalar(
        "SELECT has_schema_privilege('public', 'momo_default_ai_private', 'USAGE')",
    )
    .fetch_one(&su)
    .await
    .expect("public schema");
    assert!(!public_schema, "PUBLIC must hold 0 schema USAGE");
    let app_exec: bool =
        sqlx::query_scalar("SELECT has_function_privilege('momo_app', $1, 'EXECUTE')")
            .bind(fn_sig)
            .fetch_one(&su)
            .await
            .expect("momo_app exec");
    assert!(app_exec, "momo_app must hold EXECUTE");

    let rls_row = sqlx::query(
        "SELECT c.relrowsecurity, c.relforcerowsecurity \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relname = 'provider_default_ai'",
    )
    .fetch_one(&su)
    .await
    .expect("provider_default_ai RLS state");
    assert!(rls_row.try_get::<bool, _>("relrowsecurity").expect("rls"));
    assert!(rls_row
        .try_get::<bool, _>("relforcerowsecurity")
        .expect("force rls"));

    // Zero new BYPASSRLS roles.
    let unexpected_bypassrls: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles \
          WHERE rolbypassrls AND NOT rolsuper \
            AND rolname NOT IN ('momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin') \
            AND rolname NOT LIKE 'pg\\_%'",
    )
    .fetch_all(&su)
    .await
    .expect("check bypassrls");
    assert!(
        unexpected_bypassrls.is_empty(),
        "zero new BYPASSRLS roles allowed: {unexpected_bypassrls:?}"
    );

    // -----------------------------------------------------------------------
    // 2. Seed two workspaces, roles, agents, and provider_default_ai rows.
    // -----------------------------------------------------------------------
    let ws_a = seed_workspace(&su, "tmg7462-a").await;
    let ws_b = seed_workspace(&su, "tmg7462-b").await;
    let op_ws = seed_workspace(&su, "tmg7462-op").await;

    sqlx::query("UPDATE workspace SET settings = $2 WHERE id = $1")
        .bind(ws_a)
        .bind(json!({
            "allowed_agent_models": ["m7462-profile-pinned", "m7462-personal-own"]
        }))
        .execute(&su)
        .await
        .expect("set ws_a allowed_agent_models");

    let ws_owner = seed_human(&su, ws_a, "owner", "ws-owner").await;
    let ws_admin = seed_human(&su, ws_a, "admin", "ws-admin").await;
    let suspended_admin = seed_human(&su, ws_a, "admin", "susp-admin").await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1 AND workspace_id = $2")
        .bind(suspended_admin.id)
        .bind(ws_a)
        .execute(&su)
        .await
        .expect("suspend admin");
    let ag_owner = seed_human(&su, ws_a, "member", "ag-owner").await;
    let member = seed_human(&su, ws_a, "member", "member").await;
    let ch_admin = seed_human(&su, ws_a, "member", "ch-admin").await;
    let guest = seed_human(&su, ws_a, "guest", "guest").await;
    let pure_op = seed_human(&su, op_ws, "owner", "pure-op").await;
    let admin_b = seed_human(&su, ws_b, "owner", "admin-b").await;

    let ch_a = seed_channel(&su, ws_a, ws_owner.id, "ch7462").await;
    join_channel(&su, ws_a, ch_a, ch_admin.id, "admin").await;

    // Seed provider_default_ai: both `team_agent` and `summary` rows with distinct canaries.
    let team_default_live = "m7462-team-default-live";
    let label_canary = "https://secret-label-7462.invalid/v1";
    let summary_canary = "m7462-summary-secret-7462";
    sqlx::query("DELETE FROM provider_default_ai")
        .execute(&su)
        .await
        .expect("clear provider_default_ai");
    sqlx::query(
        "INSERT INTO provider_default_ai (role, link_position, link_endpoint_label, model_id, updated_by) \
         VALUES ('team_agent', 0, $1, $2, $3), \
                ('summary', 0, 'https://summary-label-7462.invalid/v1', $4, $3)",
    )
    .bind(label_canary)
    .bind(team_default_live)
    .bind(ws_owner.id)
    .bind(summary_canary)
    .execute(&su)
    .await
    .expect("seed provider_default_ai rows");

    // Server-side personal agent owned by non-admin `ag_owner` with its own model + personal instructions.
    let personal_own = seed_custom_agent(
        &su,
        ws_a,
        "p7462-own",
        "m7462-personal-own",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ag_owner.id),
        "owner_only",
        true,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        ag_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, instructions, updated_by) \
         VALUES ($1, $2, 'PERSONAL-PROMPT-SECRET-7462', $3)",
    )
    .bind(personal_own)
    .bind(ws_a)
    .bind(ag_owner.id)
    .execute(&su)
    .await
    .expect("seed personal_own profile");

    // Server-side personal co-hosted Hermes with pinned pair vs unpinned.
    let personal_hermes_pin = seed_custom_agent(
        &su,
        ws_a,
        "p7462-hpin",
        "hermes-agent",
        "agent",
        COHOSTED_HERMES_BASE_URL,
        json!({}),
        Some(ag_owner.id),
        "workspace",
        false,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        ag_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_provider_pin \
           (agent_member_id, workspace_id, kind, pinned_by, model_provider, model_id) \
         VALUES ($1, $2, 'operator_env', $3, 'anthropic', 'm7462-personal-hermes-pin')",
    )
    .bind(personal_hermes_pin)
    .bind(ws_a)
    .bind(ws_owner.id)
    .execute(&su)
    .await
    .expect("seed personal hermes pin");

    let personal_hermes_unpinned = seed_custom_agent(
        &su,
        ws_a,
        "p7462-hdef",
        "m7462-hermes-unpinned-ignored",
        "agent",
        COHOSTED_HERMES_BASE_URL,
        json!({}),
        Some(ag_owner.id),
        "workspace",
        false,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        ag_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) \
         VALUES ($1, $2, 'operator_env', $3)",
    )
    .bind(personal_hermes_unpinned)
    .bind(ws_a)
    .bind(ws_owner.id)
    .execute(&su)
    .await
    .expect("seed personal hermes unpinned");

    // Server-side personal agent following team default AI (owned by non-admin `ag_owner`).
    let personal_default_ai = seed_custom_agent(
        &su,
        ws_a,
        "p7462-def",
        "team-ai-default",
        "instance_default",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ag_owner.id),
        "workspace",
        false,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        ag_owner.id,
        None,
    )
    .await;

    // Server-side personal agent following team default AI, owned by workspace admin `ws_admin` (admin=owner R56).
    let admin_owned_default_ai = seed_custom_agent(
        &su,
        ws_a,
        "p7462-admdef",
        "team-ai-default",
        "instance_default",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ws_admin.id),
        "workspace",
        false,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        ws_admin.id,
        None,
    )
    .await;

    // Pending-classification server-side agent owned by `ag_owner`.
    let pending_own = seed_custom_agent(
        &su,
        ws_a,
        "p7462-pend",
        "m7462-pending-own",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ag_owner.id),
        "workspace",
        false,
        None,
        "pending",
        None,
        Some("missing_evidence"),
        ag_owner.id,
        None,
    )
    .await;

    // Team agent following team default AI (instance_default, no model_pref).
    let team_default_ai = seed_custom_agent(
        &su,
        ws_a,
        "t7462-def",
        "team-ai-default",
        "instance_default",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;

    // AC #7: Team agent & personal agent with profile-pinned model_pref over instance_default
    // — MUST keep `m7462-profile-pinned` and NEVER be overwritten by `m7462-team-default-live`.
    let team_pref_pinned = seed_custom_agent(
        &su,
        ws_a,
        "t7462-pin",
        "team-ai-default",
        "instance_default",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, model_pref, updated_by) \
         VALUES ($1, $2, 'm7462-profile-pinned', $3)",
    )
    .bind(team_pref_pinned)
    .bind(ws_a)
    .bind(ws_owner.id)
    .execute(&su)
    .await
    .expect("seed team_pref_pinned");

    let personal_pref_pinned = seed_custom_agent(
        &su,
        ws_a,
        "p7462-pin",
        "team-ai-default",
        "instance_default",
        "https://gateway.invalid/v1",
        json!({}),
        Some(ag_owner.id),
        "workspace",
        false,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        ag_owner.id,
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, model_pref, updated_by) \
         VALUES ($1, $2, 'm7462-profile-pinned', $3)",
    )
    .bind(personal_pref_pinned)
    .bind(ws_a)
    .bind(ag_owner.id)
    .execute(&su)
    .await
    .expect("seed personal_pref_pinned");

    // External connection agent (zero extra external calls, always external_runtime).
    let external_agent = seed_custom_agent(
        &su,
        ws_a,
        "e7462-ext",
        "hosted-agent",
        "agent",
        "https://hosted-agent.invalid/disabled",
        json!({ "execution_mode": EXECUTION_MODE_HOSTED_DIAL_IN }),
        Some(ws_owner.id),
        "workspace",
        false,
        Some("team"),
        "classified",
        Some("team_registration"),
        None,
        ws_owner.id,
        None,
    )
    .await;

    // Workspace B personal agent (must stay isolated from WS_A).
    let ws_b_personal = seed_custom_agent(
        &su,
        ws_b,
        "wsb7462-p",
        "m7462-ws-b-personal-secret",
        "agent",
        "https://gateway.invalid/v1",
        json!({}),
        Some(admin_b.id),
        "owner_only",
        true,
        Some("personal"),
        "classified",
        Some("self_registration"),
        None,
        admin_b.id,
        None,
    )
    .await;

    // -----------------------------------------------------------------------
    // 3. Direct DB checks as `momo_app` and non-API runtime roles (AC #2 · #3).
    // -----------------------------------------------------------------------
    // Direct table read on `provider_default_ai` by `momo_app` in a normal tenant tx -> 0 rows.
    let direct_rows: i64 = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM provider_default_ai")
                .fetch_one(&mut *conn)
                .await?;
            Ok(count)
        })
    })
    .await
    .expect("direct provider_default_ai count");
    assert_eq!(
        direct_rows, 0,
        "normal tenant tx as momo_app must read 0 rows directly from provider_default_ai"
    );

    // Non-API runtime roles are refused 42501 on EXECUTE.
    for (role_name, pool) in [
        ("momo_relay", momo_relay_pool_with_max(1).await),
        ("momo_worker", momo_worker_pool_with_max(1).await),
        ("momo_notifier", momo_notifier_pool_with_max(1).await),
    ] {
        assert_eq!(
            call_definer_sqlstate(&pool, Some(ws_a), Some(ws_owner.id), None)
                .await
                .expect_err("non-API role must be refused"),
            "42501",
            "{role_name} must get 42501 on workspace_admin_team_agent_model_id"
        );
    }

    // Positive controls as `momo_app`: active human owner & admin of WS_A, and owner of WS_B.
    assert_eq!(
        call_definer_sqlstate(&app, Some(ws_a), Some(ws_owner.id), None).await,
        Ok(Some(team_default_live.to_string())),
        "ws_a owner must read team_agent model_id"
    );
    assert_eq!(
        call_definer_sqlstate(&app, Some(ws_a), Some(ws_admin.id), None).await,
        Ok(Some(team_default_live.to_string())),
        "ws_a admin must read team_agent model_id"
    );
    assert_eq!(
        call_definer_sqlstate(&app, Some(ws_b), Some(admin_b.id), None).await,
        Ok(Some(team_default_live.to_string())),
        "ws_b owner must read team_agent model_id"
    );

    // Negative controls as `momo_app`: every non-admin / wrong-ws / suspended / missing-GUC /
    // legacy-`app.member_id`-only caller is refused 42501 in PostgreSQL.
    for (label, ws_opt, req_opt, legacy_opt) in [
        ("non-admin agent owner", Some(ws_a), Some(ag_owner.id), None),
        ("ordinary member", Some(ws_a), Some(member.id), None),
        ("channel admin", Some(ws_a), Some(ch_admin.id), None),
        ("guest", Some(ws_a), Some(guest.id), None),
        ("agent member", Some(ws_a), Some(personal_own), None),
        (
            "suspended admin",
            Some(ws_a),
            Some(suspended_admin.id),
            None,
        ),
        ("other workspace admin", Some(ws_a), Some(admin_b.id), None),
        ("missing app.workspace_id", None, Some(ws_owner.id), None),
        ("missing app.requester_member_id", Some(ws_a), None, None),
        (
            "only legacy app.member_id set (single requester GUC enforced)",
            Some(ws_a),
            None,
            Some(ws_owner.id),
        ),
    ] {
        assert_eq!(
            call_definer_sqlstate(&app, ws_opt, req_opt, legacy_opt)
                .await
                .unwrap_err(),
            "42501",
            "definer function must refuse [{label}] with 42501"
        );
    }

    // -----------------------------------------------------------------------
    // 4. HTTP checks across all 5 endpoints, all roles, roster (R12),
    //    personal settings (R04), audits, and two workspaces (AC #1 · #3 · #4 · #7).
    // -----------------------------------------------------------------------
    let agent_bearer = bearer_for_agent(&su, ws_a, team_default_ai).await;
    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        platform_admin_emails: vec![pure_op.email.to_ascii_lowercase()],
        environment: "local".to_string(),
        ..SettingsConfig::default()
    });
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let ws_owner_jwt = login(&http, &base, ws_a, &ws_owner.email).await;
    let ws_admin_jwt = login(&http, &base, ws_a, &ws_admin.email).await;
    let ag_owner_jwt = login(&http, &base, ws_a, &ag_owner.email).await;
    let member_jwt = login(&http, &base, ws_a, &member.email).await;
    let ch_admin_jwt = login(&http, &base, ws_a, &ch_admin.email).await;
    let guest_jwt = login(&http, &base, ws_a, &guest.email).await;
    let pure_op_jwt = login(&http, &base, op_ws, &pure_op.email).await;
    let admin_b_jwt = login(&http, &base, ws_b, &admin_b.email).await;

    let assert_no_forbidden_leaks = |raw: &str, ctx: &str| {
        for forbidden in [
            label_canary,
            "summary-label-7462.invalid",
            summary_canary,
            "PERSONAL-PROMPT-SECRET-7462",
        ] {
            assert!(
                !raw.contains(forbidden),
                "{ctx}: forbidden secret/label/prompt `{forbidden}` leaked: {raw}"
            );
        }
    };

    // 4a. Non-owner workspace admin (`ws_admin`) on R55 list: sees personal models, team default AI,
    //     and profile-pinned models unchanged; 0 WS_B rows; 0 forbidden leaks.
    let list_a_url = format!("{base}/v1/workspaces/{ws_a}/memory/agent-grants");
    let (st, list_body) =
        call_json(&http, Method::GET, list_a_url.clone(), &ws_admin_jwt, None).await;
    assert_eq!(st, 200, "ws_admin list: {list_body}");
    let list_raw = list_body.to_string();
    assert_no_forbidden_leaks(&list_raw, "ws_admin list");
    assert!(
        !list_raw.contains(&ws_b_personal.to_string())
            && !list_raw.contains("m7462-ws-b-personal-secret"),
        "ws_a list must contain 0 ws_b agents/models"
    );

    let agents_a = list_body["agents"].as_array().expect("agents array");
    let find_a = |id: Uuid| -> &Value {
        let needle = id.to_string();
        agents_a
            .iter()
            .find(|item| item["agentId"] == needle)
            .unwrap_or_else(|| panic!("agent {id} missing from list"))
    };
    assert_grant_model_fields(
        find_a(personal_own),
        Some("m7462-personal-own"),
        None,
        "list personal_own as non-owner admin (D-2)",
    );
    assert_grant_model_fields(
        find_a(personal_hermes_pin),
        Some("m7462-personal-hermes-pin"),
        None,
        "list personal_hermes_pin as non-owner admin (D-2)",
    );
    assert_grant_model_fields(
        find_a(personal_hermes_unpinned),
        None,
        Some("hermes_default"),
        "list personal_hermes_unpinned (zero Hermes HTTP)",
    );
    assert_grant_model_fields(
        find_a(personal_default_ai),
        Some(team_default_live),
        None,
        "list personal_default_ai as non-owner admin (D-2 + D-3)",
    );
    assert_grant_model_fields(
        find_a(pending_own),
        Some("m7462-pending-own"),
        None,
        "list pending_own as non-owner admin (D-2)",
    );
    assert_grant_model_fields(
        find_a(team_default_ai),
        Some(team_default_live),
        None,
        "list team_default_ai as admin (D-3)",
    );
    assert_grant_model_fields(
        find_a(team_pref_pinned),
        Some("m7462-profile-pinned"),
        None,
        "list team_pref_pinned keeps profile pin (AC #7)",
    );
    assert_grant_model_fields(
        find_a(personal_pref_pinned),
        Some("m7462-profile-pinned"),
        None,
        "list personal_pref_pinned keeps profile pin (AC #7)",
    );
    assert_grant_model_fields(
        find_a(external_agent),
        None,
        Some("external_runtime"),
        "list external_agent stays external_runtime",
    );

    let (st_owner, owner_list_body) =
        call_json(&http, Method::GET, list_a_url.clone(), &ws_owner_jwt, None).await;
    assert_eq!(st_owner, 200, "ws_owner list: {owner_list_body}");
    assert_no_forbidden_leaks(&owner_list_body.to_string(), "ws_owner list");
    let owner_agents = owner_list_body["agents"]
        .as_array()
        .expect("owner agents array");
    let find_owner = |id: Uuid| -> &Value {
        let needle = id.to_string();
        owner_agents
            .iter()
            .find(|item| item["agentId"] == needle)
            .unwrap_or_else(|| panic!("agent {id} missing from ws_owner list"))
    };
    assert_grant_model_fields(
        find_owner(personal_own),
        Some("m7462-personal-own"),
        None,
        "list personal_own as workspace owner (D-2)",
    );
    assert_grant_model_fields(
        find_owner(team_default_ai),
        Some(team_default_live),
        None,
        "list team_default_ai as workspace owner (D-3)",
    );

    // 4b. R55 single GET · PUT grant · DELETE revoke for both personal_own (D-2) and team_default_ai (D-3).
    for (label, agent_id, expected_model) in [
        ("personal_own (D-2)", personal_own, "m7462-personal-own"),
        ("team_default_ai (D-3)", team_default_ai, team_default_live),
        (
            "team_pref_pinned (AC #7)",
            team_pref_pinned,
            "m7462-profile-pinned",
        ),
    ] {
        let url = format!("{base}/v1/workspaces/{ws_a}/agents/{agent_id}/team-memory-grant");
        for (verb_label, method) in [
            ("GET", Method::GET),
            ("PUT grant", Method::PUT),
            ("DELETE revoke", Method::DELETE),
        ] {
            let (st, b) = call_json(&http, method, url.clone(), &ws_admin_jwt, None).await;
            assert_eq!(st, 200, "{verb_label} {label}: {b}");
            assert_no_forbidden_leaks(&b.to_string(), &format!("{verb_label} {label}"));
            assert_grant_model_fields(
                &b["grant"],
                Some(expected_model),
                None,
                &format!("{verb_label} {label} as non-owner admin"),
            );
        }
    }

    // Non-owner admin calling owner-opt-out on personal_own MUST still be 403 (R56 boundary).
    let personal_own_opt_url = format!(
        "{base}/v1/workspaces/{ws_a}/agents/{personal_own}/team-memory-grant/owner-opt-out"
    );
    let (st, b) = call_json(
        &http,
        Method::PUT,
        personal_own_opt_url.clone(),
        &ws_admin_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st, 403, "non-owner admin owner-opt-out must be 403: {b}");

    // 4c. Non-admin owner (`ag_owner`) on R56 GET & PUT owner-opt-out:
    //     - personal_own -> real model name
    //     - personal_default_ai -> `null` + `"team_default_ai"` (owner request NEVER opens admin lookup!)
    //     - personal_pref_pinned -> `"m7462-profile-pinned"`
    let p_def_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{personal_default_ai}/team-memory-grant");
    let p_def_opt_url = format!("{p_def_url}/owner-opt-out");
    let (st, b) = call_json(&http, Method::GET, p_def_url.clone(), &ag_owner_jwt, None).await;
    assert_eq!(st, 200, "non-admin owner GET personal_default_ai: {b}");
    assert!(
        !b.to_string().contains(team_default_live),
        "non-admin owner GET must NEVER receive team_default_ai model_id: {b}"
    );
    assert_grant_model_fields(
        &b["grant"],
        None,
        Some("team_default_ai"),
        "non-admin owner GET personal_default_ai stays team_default_ai",
    );

    let (st, b) = call_json(
        &http,
        Method::PUT,
        p_def_opt_url,
        &ag_owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st, 200, "non-admin owner opt-out personal_default_ai: {b}");
    assert!(
        !b.to_string().contains(team_default_live),
        "non-admin owner opt-out must NEVER receive team_default_ai model_id: {b}"
    );
    assert_grant_model_fields(
        &b["grant"],
        None,
        Some("team_default_ai"),
        "non-admin owner opt-out personal_default_ai stays team_default_ai",
    );

    let (st, b) = call_json(
        &http,
        Method::PUT,
        personal_own_opt_url,
        &ag_owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st, 200, "non-admin owner opt-out personal_own: {b}");
    assert_grant_model_fields(
        &b["grant"],
        Some("m7462-personal-own"),
        None,
        "non-admin owner opt-out personal_own",
    );

    let p_pin_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{personal_pref_pinned}/team-memory-grant");
    let (st, b) = call_json(&http, Method::GET, p_pin_url, &ag_owner_jwt, None).await;
    assert_eq!(st, 200, "non-admin owner GET personal_pref_pinned: {b}");
    assert_grant_model_fields(
        &b["grant"],
        Some("m7462-profile-pinned"),
        None,
        "non-admin owner GET personal_pref_pinned keeps profile pin",
    );

    // 4d. Admin who IS the owner (`ws_admin`) on R56 GET & PUT owner-opt-out for admin_owned_default_ai:
    //     receives team_default_ai model_id (ADR-0229 table row for admin-owner R56).
    let adm_def_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{admin_owned_default_ai}/team-memory-grant");
    let adm_def_opt_url = format!("{adm_def_url}/owner-opt-out");
    let (st, b) = call_json(&http, Method::GET, adm_def_url, &ws_admin_jwt, None).await;
    assert_eq!(st, 200, "admin-owner GET admin_owned_default_ai: {b}");
    assert_grant_model_fields(
        &b["grant"],
        Some(team_default_live),
        None,
        "admin-owner GET admin_owned_default_ai",
    );
    let (st, b) = call_json(
        &http,
        Method::PUT,
        adm_def_opt_url,
        &ws_admin_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st, 200, "admin-owner opt-out admin_owned_default_ai: {b}");
    assert_grant_model_fields(
        &b["grant"],
        Some(team_default_live),
        None,
        "admin-owner opt-out admin_owned_default_ai",
    );

    // 4e. All non-admin roles refused 403 on list & team_default_ai get/grant/revoke with 0 model leaks.
    let team_def_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{team_default_ai}/team-memory-grant");
    let canaries = [
        "m7462-personal-own",
        "m7462-personal-hermes-pin",
        "m7462-pending-own",
        "m7462-profile-pinned",
        team_default_live,
        label_canary,
        summary_canary,
        "m7462-ws-b-personal-secret",
    ];
    for (label, token) in [
        ("non-admin owner", &ag_owner_jwt),
        ("ordinary member", &member_jwt),
        ("channel admin", &ch_admin_jwt),
        ("guest", &guest_jwt),
        ("agent bearer", &agent_bearer),
        ("pure installation operator", &pure_op_jwt),
        ("other workspace admin", &admin_b_jwt),
    ] {
        for (ep, method, url) in [
            ("list", Method::GET, list_a_url.clone()),
            ("get team_default_ai", Method::GET, team_def_url.clone()),
            ("grant team_default_ai", Method::PUT, team_def_url.clone()),
            (
                "revoke team_default_ai",
                Method::DELETE,
                team_def_url.clone(),
            ),
        ] {
            let (st, body) = call_json(&http, method, url, token, None).await;
            assert_eq!(st, 403, "{ep} must be 403 for [{label}]: {body}");
            let raw = body.to_string();
            for canary in canaries {
                assert!(
                    !raw.contains(canary),
                    "{ep} error for [{label}] must not leak `{canary}`: {raw}"
                );
            }
        }
    }

    // 4f. Roster (R12) and personal settings (R04) stay closed for non-owner admin (AC #4).
    let roster_url = format!("{base}/v1/workspaces/{ws_a}/roster");
    let (st, roster_body) = call_json(&http, Method::GET, roster_url, &ws_admin_jwt, None).await;
    assert_eq!(st, 200, "roster as ws_admin: {roster_body}");
    let roster_raw = roster_body.to_string();
    assert_no_forbidden_leaks(&roster_raw, "roster as ws_admin");
    assert!(
        !roster_raw.contains("m7462-personal-own") && !roster_raw.contains(team_default_live),
        "R12 roster must not leak personal model or team_default_ai model: {roster_raw}"
    );
    let roster_members = roster_body["members"]
        .as_array()
        .expect("roster members array");
    let personal_roster_row = roster_members
        .iter()
        .find(|m| m["id"] == personal_own.to_string())
        .expect("personal_own in roster");
    assert!(
        personal_roster_row.get("agentModel").is_none()
            || personal_roster_row["agentModel"].is_null(),
        "R12 roster must keep personal agentModel masked for non-owner admin: {personal_roster_row}"
    );
    assert!(
        personal_roster_row.get("maxConcurrentRuns").is_none()
            || personal_roster_row["maxConcurrentRuns"].is_null(),
        "R12 roster must keep maxConcurrentRuns masked for non-owner admin: {personal_roster_row}"
    );
    assert!(
        personal_roster_row.get("maxRunSteps").is_none()
            || personal_roster_row["maxRunSteps"].is_null(),
        "R12 roster must keep maxRunSteps masked for non-owner admin: {personal_roster_row}"
    );

    let profile_url = format!("{base}/v1/workspaces/{ws_a}/agents/{personal_own}/profile");
    let (st, prof_get) =
        call_json(&http, Method::GET, profile_url.clone(), &ws_admin_jwt, None).await;
    assert_eq!(
        st, 403,
        "R04 GET personal profile by non-owner admin must be 403: {prof_get}"
    );
    assert_no_forbidden_leaks(&prof_get.to_string(), "R04 GET personal profile 403");
    let (st, prof_put) = call_json(
        &http,
        Method::PUT,
        profile_url,
        &ws_admin_jwt,
        Some(json!({ "instructions": "hijack", "modelPref": "m7462-profile-pinned" })),
    )
    .await;
    assert_eq!(
        st, 403,
        "R04 PUT personal profile by non-owner admin must be 403: {prof_put}"
    );

    // Audit entries carry zero model / label / personal settings.
    let audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'memory.agent_grant.%'",
    )
    .bind(ws_a)
    .fetch_all(&su)
    .await
    .expect("fetch ws_a grant audits");
    assert!(!audits.is_empty(), "expected ws_a grant audits");
    for detail in &audits {
        let raw = detail.to_string();
        assert_no_forbidden_leaks(&raw, "audit_log.detail");
        assert!(
            !raw.contains("m7462-personal-own") && !raw.contains(team_default_live),
            "audit_log.detail must not carry model names: {raw}"
        );
    }

    // -----------------------------------------------------------------------
    // 5. Absent row / NULL model_id / placeholder model_id (AC #4).
    // -----------------------------------------------------------------------
    // 5a. model_id IS NULL -> null + team_default_ai (profile pin still untouched).
    sqlx::query("UPDATE provider_default_ai SET model_id = NULL WHERE role = 'team_agent'")
        .execute(&su)
        .await
        .expect("set team_agent model_id NULL");
    let (st, b) = call_json(
        &http,
        Method::GET,
        team_def_url.clone(),
        &ws_admin_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        None,
        Some("team_default_ai"),
        "NULL model_id -> null + team_default_ai",
    );
    let team_pin_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{team_pref_pinned}/team-memory-grant");
    let (st, b) = call_json(&http, Method::GET, team_pin_url, &ws_admin_jwt, None).await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        Some("m7462-profile-pinned"),
        None,
        "profile pin stays intact when team_agent model_id is NULL",
    );

    // 5b. Placeholder model_id (`team-ai-default`) -> null + unknown.
    sqlx::query(
        "UPDATE provider_default_ai SET model_id = 'team-ai-default' WHERE role = 'team_agent'",
    )
    .execute(&su)
    .await
    .expect("set team_agent model_id placeholder");
    let (st, b) = call_json(
        &http,
        Method::GET,
        team_def_url.clone(),
        &ws_admin_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_grant_model_fields(
        &b["grant"],
        None,
        Some("unknown"),
        "placeholder model_id -> null + unknown",
    );

    // 5c. No `team_agent` row (`summary` row still exists) -> definer returns None,
    //     HTTP returns null + team_default_ai (never falls back to summary row).
    sqlx::query("DELETE FROM provider_default_ai WHERE role = 'team_agent'")
        .execute(&su)
        .await
        .expect("delete team_agent row");
    assert_eq!(
        call_definer_sqlstate(&app, Some(ws_a), Some(ws_admin.id), None).await,
        Ok(None),
        "absent team_agent row must return None (never read summary row)"
    );
    let (st, b) = call_json(&http, Method::GET, team_def_url, &ws_admin_jwt, None).await;
    assert_eq!(st, 200);
    assert_no_forbidden_leaks(&b.to_string(), "absent team_agent row");
    assert_grant_model_fields(
        &b["grant"],
        None,
        Some("team_default_ai"),
        "absent team_agent row -> null + team_default_ai",
    );

    // -----------------------------------------------------------------------
    // 6. Rollback check (AC #5 · ADR-0229 rollback criteria): closing D-2 and
    //    D-3 restores `owner_only` / `team_default_ai` with 0 hidden model strings.
    // -----------------------------------------------------------------------
    sqlx::query(
        "INSERT INTO provider_default_ai (role, link_position, link_endpoint_label, model_id, updated_by) \
         VALUES ('team_agent', 0, $1, $2, $3)",
    )
    .bind(label_canary)
    .bind(team_default_live)
    .bind(ws_owner.id)
    .execute(&su)
    .await
    .expect("re-seed team_agent row for rollback check");

    let mut rb_tx = app.begin().await.expect("begin rollback check tx");
    sqlx::query(
        "SELECT set_config('app.workspace_id', $1, true), \
                set_config('app.requester_member_id', $2, true)",
    )
    .bind(ws_a.to_string())
    .bind(ws_admin.id.to_string())
    .execute(&mut *rb_tx)
    .await
    .expect("bind rollback tx GUCs");
    let closed_views = list_agent_team_memory_grants_with_policy_in_tx(
        &mut rb_tx,
        ws_a,
        ws_admin.id,
        true,
        TeamMemoryGrantModelPolicy::CLOSED,
    )
    .await
    .expect("closed policy list");
    rb_tx.rollback().await.expect("rollback rb_tx");

    let find_closed = |id: Uuid| -> &TeamMemoryGrantModel {
        &closed_views
            .iter()
            .find(|v| v.agent_member_id == id)
            .expect("agent present in closed list")
            .model
    };
    assert_eq!(
        find_closed(personal_own),
        &TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::OwnerOnly),
        "closing D-2 must revert personal_own to owner_only"
    );
    assert_eq!(
        find_closed(pending_own),
        &TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::OwnerOnly),
        "closing D-2 must revert pending_own to owner_only"
    );
    assert_eq!(
        find_closed(team_default_ai),
        &TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::TeamDefaultAi),
        "closing D-3 must revert team_default_ai to team_default_ai"
    );
    assert_eq!(
        find_closed(team_pref_pinned),
        &TeamMemoryGrantModel::Known("m7462-profile-pinned".to_string()),
        "closing D-2/D-3 must keep team profile-pinned model intact"
    );

    // Clean up instance-global rows so later tests start clean.
    sqlx::query("DELETE FROM provider_default_ai")
        .execute(&su)
        .await
        .expect("cleanup provider_default_ai");
}
