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
    TeamMemoryReadDenyReason, TeamMemoryReadVerdict, AUDIT_AGENT_TEAM_MEMORY_GRANTED,
    AUDIT_AGENT_TEAM_MEMORY_OWNER_OPTED_OUT, AUDIT_AGENT_TEAM_MEMORY_OWNER_RESUMED,
    AUDIT_AGENT_TEAM_MEMORY_REVOKED, CODE_TEAM_MEMORY_ADMIN_GRANT_REQUIRED,
    COHOSTED_HERMES_BASE_URL, EXECUTION_MODE_HOSTED_DIAL_IN, EXECUTION_MODE_MEMBER_HOST,
};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_server::config::SettingsConfig;
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_password,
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
        Box::pin(async move { evaluate_agent_team_memory_read_in_tx(conn, ws, agent).await })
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
        Box::pin(async move { can_agent_read_team_memory_in_tx(conn, ws_b, personal_a).await })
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
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::AdminGrantRevoked)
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
        TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::AdminGrantRevoked)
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
