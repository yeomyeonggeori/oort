//! Conformance suite for #7381 — team memory grant rollout notifications,
//! enriched eligible-agents list (`grantState`, `modelLicenseOwner`, `callableBy`),
//! teammate-call-enabled granter notification via existing inbox, and DB security
//! invariants.
//!
//! Grounded in ADR-0196 증보 2026-12-02 (Accepted 2026-12-03) 「배포 날의 자동 싣기」 ·
//! 「허용 뒤 팀원 호출을 켬」 and ADR-0229 D2 · D3 · R55.
//!
//! `#[ignore]`d — requires an isolated pgvector/pg18 PostgreSQL with all migrations
//! (including the #7381 `agent_team_memory_notifications` migration) plus
//! `infra/rust/sql/bootstrap_roles.sql` applied:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:<port>/momo_test \
//!   cargo test -p momo-server --test agent_team_memory_notifications_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `acc1_acc2_list_returns_all_four_grant_states_axes_and_zero_memory_content` | #1 · #2 | drop admin check, drop `grantState`/`modelLicenseOwner`/`callableBy`, or leak memory canary |
//! | `acc3_granted_rows_arise_only_through_admin_grant_with_audit_pair` | #3 | auto-insert a live grant row on agent creation or omit `memory.agent_grant.granted` audit |
//! | `acc4_acc6_rollout_notices_surface_in_existing_inbox_and_mark_read` | #4 · #6 | duplicate rollout notice on rerun, notify agentless ws, or expose to non-admin/dev-token |
//! | `acc5_acc6_enabling_teammate_call_notifies_granter_once_via_inbox` | #5 · #6 | drop `notify_granter_on_teammate_call_enabled_in_tx`, notify on re-save, or notify when ungranted/revoked |
//! | `acc9_notification_tables_enforce_rls_force_immutability_and_lockdown` | #9 | drop FORCE RLS, `ws_isolation`, immutability/recipient guard trigger, or role lockdown |

mod common;

use common::{
    login, serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD,
};
use momo_agent::memory::with_memory_tx;
use momo_agent::memory_items::{add_item, ItemOutcome, NewItem};
use momo_agent::{
    can_agent_read_team_memory_in_tx, emit_team_memory_rollout_notices_in_tx,
    AUDIT_AGENT_TEAM_MEMORY_GRANTED, COHOSTED_HERMES_BASE_URL, EXECUTION_MODE_HOSTED_DIAL_IN,
    EXECUTION_MODE_MEMBER_HOST, TEAM_MEMORY_NOTIF_KIND_ROLLOUT,
    TEAM_MEMORY_NOTIF_KIND_TEAMMATE_CALL,
};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_password,
    superuser_pool_with_max, test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use uuid::Uuid;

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
    let email = format!("{handle}@tmnotif.test");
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

async fn seed_channel(su: &PgPool, ws: Uuid, creator: Uuid, name: &str) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', $3, $4)",
    )
    .bind(ch)
    .bind(ws)
    .bind(format!("{name}-{}", &ch.simple().to_string()[..6]))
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
         VALUES ($1, $2, $3, $4::membership_role) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET role = EXCLUDED.role, left_at = NULL",
    )
    .bind(ws)
    .bind(ch)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("join channel");
}

async fn seed_personal_alias_agent(
    su: &PgPool,
    ws: Uuid,
    owner_id: Uuid,
    harness: &str,
    prefix: &str,
) -> Uuid {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("{prefix} {tag}"))
    .bind(format!("{prefix}-{tag}"))
    .execute(su)
    .await
    .expect("seed personal alias member");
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
    .expect("seed agent ws membership");
    id
}

async fn seed_personal_external_agent(
    su: &PgPool,
    ws: Uuid,
    owner_id: Uuid,
    channel_id: Uuid,
    display_name: &str,
    prefix: &str,
) -> (Uuid, Uuid) {
    let agent_id = Uuid::new_v4();
    let conn_id = Uuid::new_v4();
    let tag = &agent_id.simple().to_string()[..8];
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(display_name)
    .bind(format!("{prefix}-{tag}"))
    .execute(su)
    .await
    .expect("seed personal external member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, config, owner_human_id, \
            max_concurrent_runs, max_run_steps, invocation_scope, subscription_harness, \
            uses_owner_key, personal_agent, personal_external_owner_id, \
            classification, classification_status, classification_source, \
            registered_by_member_id, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', \
                 jsonb_build_object('execution_mode', $3::text), $4, \
                 2, 50, 'workspace', NULL, \
                 false, false, $4, \
                 'personal', 'classified', 'self_registration', \
                 $4, NULL, now())",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(EXECUTION_MODE_HOSTED_DIAL_IN)
    .bind(owner_id)
    .execute(su)
    .await
    .expect("seed personal external agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(agent_id)
    .execute(su)
    .await
    .expect("seed personal external ws membership");
    join_channel(su, ws, channel_id, agent_id, "member").await;

    let scopes = vec![
        "agent:port:connect".to_string(),
        "messages:read".to_string(),
        "messages:write".to_string(),
    ];
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
            detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by) \
         VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, $6, $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(agent_id)
    .bind(owner_id)
    .bind(vec![channel_id])
    .bind(&scopes)
    .execute(su)
    .await
    .expect("seed hosted connection detected");
    let raw_bearer = format!("momo_agent_v1.{ws}.{}", Uuid::new_v4().simple());
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
            credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'tmnotif', \
                 'hosted_active', $5, '/v1/mcp/agent-port', $6) RETURNING id",
    )
    .bind(ws)
    .bind(agent_id)
    .bind(&raw_bearer)
    .bind(&scopes)
    .bind(conn_id)
    .bind(owner_id)
    .fetch_one(su)
    .await
    .expect("seed hosted active token");
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', active_token_id = $3, proved_at = now(), proved_by = agent_member_id \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(conn_id)
    .bind(token_id)
    .execute(su)
    .await
    .expect("activate hosted connection");

    (agent_id, conn_id)
}

async fn seed_team_agent(
    su: &PgPool,
    ws: Uuid,
    admin_id: Uuid,
    execution_mode: Option<&str>,
    base_url: &str,
    prefix: &str,
) -> Uuid {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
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
    .bind(format!("{prefix} {tag}"))
    .bind(format!("{prefix}-{tag}"))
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
                 'team_registration', $5, NULL, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(base_url)
    .bind(config)
    .bind(admin_id)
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
    .expect("seed team agent ws membership");
    id
}

async fn bearer_for_agent(su: &PgPool, ws: Uuid, agent_id: Uuid) -> String {
    let raw = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let scopes = vec!["messages:write".to_string(), "messages:read".to_string()];
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'tmnotif-agent')",
    )
    .bind(ws)
    .bind(agent_id)
    .bind(&raw)
    .bind(&scopes)
    .execute(su)
    .await
    .expect("seed agent bearer");
    raw
}

async fn worker_pool() -> PgPool {
    let opts: PgConnectOptions = database_url()
        .parse::<PgConnectOptions>()
        .expect("parse DATABASE_URL")
        .username("momo_worker")
        .password(&momo_worker_password());
    PgPoolOptions::new()
        .max_connections(4)
        .connect_with(opts)
        .await
        .expect("connect as momo_worker")
}

async fn seed_canary_memory(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    author: Uuid,
) -> (&'static str, &'static str, &'static str) {
    let canary_digest = "CANARY_7381_DIGEST_SECRET";
    let canary_item = "CANARY_7381_ITEM_SECRET";
    let canary_subject = "CANARY_7381_TOPIC_TITLE";
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(ch)
    .fetch_one(su)
    .await
    .expect("bump channel_seq");
    let msg_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, type, body) VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', 'canary source')",
    )
    .bind(msg_id)
    .bind(ws)
    .bind(ch)
    .bind(seq)
    .bind(author)
    .execute(su)
    .await
    .expect("seed canary message");

    let wp = worker_pool().await;
    with_memory_tx(&wp, ws, move |conn| {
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
            Ok(())
        })
    })
    .await
    .expect("seed canary memory");

    (canary_digest, canary_item, canary_subject)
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
    let resp = req.send().await.expect("http request");
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
    (status, parsed)
}

// ---------------------------------------------------------------------------
// AC1 & AC2 — eligible list returns all 4 grant states, model license owner,
//             callableBy, zero memory content; 3 negative callers refused 403
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc1_acc2_list_returns_all_four_grant_states_axes_and_zero_memory_content() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_workspace(&su, "tm7381-a").await;
    let ws_b = seed_workspace(&su, "tm7381-b").await;
    let admin = seed_human(&su, ws_a, "owner", "admin").await;
    let owner = seed_human(&su, ws_a, "member", "owner").await;
    let other_ws_admin = seed_human(&su, ws_b, "owner", "other-admin").await;
    let ch = seed_channel(&su, ws_a, admin.id, "c-acc1").await;
    join_channel(&su, ws_a, ch, admin.id, "owner").await;
    join_channel(&su, ws_a, ch, owner.id, "member").await;

    let (canary_digest, canary_item, canary_subject) =
        seed_canary_memory(&su, ws_a, ch, admin.id).await;

    // 4 agents covering all 4 grantState values, 3 modelLicenseOwner values, and both callableBy values.
    let ag_not_granted = seed_personal_alias_agent(&su, ws_a, owner.id, "codex", "ag-none").await;
    let (ag_granted, conn_granted) =
        seed_personal_external_agent(&su, ws_a, owner.id, ch, "외부 개인 비서", "ag-grant").await;
    let ag_revoked = seed_team_agent(
        &su,
        ws_a,
        admin.id,
        None,
        COHOSTED_HERMES_BASE_URL,
        "ag-rev",
    )
    .await;
    let ag_owner_off =
        seed_personal_alias_agent(&su, ws_a, owner.id, "claude_code", "ag-off").await;
    let ag_team_ext = seed_team_agent(
        &su,
        ws_a,
        admin.id,
        Some(EXECUTION_MODE_HOSTED_DIAL_IN),
        "https://external-team.invalid/v1",
        "ag-text",
    )
    .await;

    let agent_bearer = bearer_for_agent(&su, ws_a, ag_not_granted).await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let admin_jwt = login(&http, &base, ws_a, &admin.email).await;
    let owner_jwt = login(&http, &base, ws_a, &owner.email).await;
    let other_ws_admin_jwt = login(&http, &base, ws_b, &other_ws_admin.email).await;

    // Set up grant states via real routes:
    // - ag_granted -> granted
    let (st, _) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws_a}/agents/{ag_granted}/team-memory-grant"),
        &admin_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    // - ag_revoked -> granted then revoked
    let (st, _) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws_a}/agents/{ag_revoked}/team-memory-grant"),
        &admin_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    let (st, _) = call_json(
        &http,
        Method::DELETE,
        format!("{base}/v1/workspaces/{ws_a}/agents/{ag_revoked}/team-memory-grant"),
        &admin_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    // - ag_owner_off -> granted then owner opts out
    let (st, _) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws_a}/agents/{ag_owner_off}/team-memory-grant"),
        &admin_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    let (st, _) = call_json(
        &http,
        Method::PUT,
        format!(
            "{base}/v1/workspaces/{ws_a}/agents/{ag_owner_off}/team-memory-grant/owner-opt-out"
        ),
        &owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st, 200);

    let list_url = format!("{base}/v1/workspaces/{ws_a}/memory/agent-grants");

    // 3 required negatives (AC1): non-admin member, other workspace admin, agent bearer -> 403.
    // Control: the agent bearer is a live credential (not 401) on an allow-listed route, so the
    // 403 below is the route refusing an agent, not a malformed token.
    let (st, body) = call_json(
        &http,
        Method::GET,
        format!("{base}/v1/workspaces/{ws_a}/expressions"),
        &agent_bearer,
        None,
    )
    .await;
    assert_ne!(st, 401, "control: agent bearer must authenticate: {body}");
    for (label, token) in [
        ("non-admin member", &owner_jwt),
        ("other workspace admin", &other_ws_admin_jwt),
        ("agent bearer", &agent_bearer),
    ] {
        let (st, body) = call_json(&http, Method::GET, list_url.clone(), token, None).await;
        assert_eq!(st, 403, "AC1 negative [{label}] must be 403: {body}");
        assert!(body.get("agents").is_none());
    }

    // Positive (AC1): workspace admin receives all 5 agents with exact fields.
    let (st, body) = call_json(&http, Method::GET, list_url.clone(), &admin_jwt, None).await;
    assert_eq!(st, 200, "admin list: {body}");
    let raw_body = body.to_string();
    for canary in [canary_digest, canary_item, canary_subject] {
        assert!(
            !raw_body.contains(canary),
            "AC2 list response leaked memory canary `{canary}`"
        );
    }
    let agents = body["agents"].as_array().expect("agents array");
    assert_eq!(agents.len(), 5);
    let find = |id: Uuid| -> &Value {
        agents
            .iter()
            .find(|a| a["agentId"] == id.to_string())
            .expect("agent in list")
    };

    let n = find(ag_not_granted);
    assert_eq!(n["grantState"], "not_granted");
    assert_eq!(n["classification"], "personal");
    assert_eq!(n["owner"]["id"], owner.id.to_string());
    assert_eq!(n["owner"]["displayName"], owner.display_name);
    assert_eq!(n["executionPlace"], "local_machine");
    assert_eq!(n["modelLicenseOwner"], "owner");
    assert_eq!(n["callableBy"], "owner_only");

    let g = find(ag_granted);
    assert_eq!(g["grantState"], "granted");
    assert_eq!(g["classification"], "personal");
    assert_eq!(g["executionPlace"], "external_connection");
    assert_eq!(g["modelLicenseOwner"], "owner");
    // Personal external connection starts with every channel at owner_only -> callableBy == owner_only.
    assert_eq!(g["callableBy"], "owner_only");

    let r = find(ag_revoked);
    assert_eq!(r["grantState"], "revoked");
    assert_eq!(r["classification"], "team");
    assert_eq!(r["executionPlace"], "same_server");
    assert_eq!(r["modelLicenseOwner"], "team");
    assert_eq!(r["callableBy"], "teammates");

    let o = find(ag_owner_off);
    assert_eq!(o["grantState"], "owner_opted_out");
    assert_eq!(o["canReadTeamMemory"], false);

    let te = find(ag_team_ext);
    assert_eq!(te["grantState"], "not_granted");
    assert_eq!(te["classification"], "team");
    assert_eq!(te["executionPlace"], "external_connection");
    assert_eq!(te["modelLicenseOwner"], "external_runtime");
    assert_eq!(te["callableBy"], "teammates");

    // Turning on teammate call for ag_granted flips callableBy from owner_only -> teammates.
    let (st_tc, body_tc) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws_a}/hosted-agent-connections/{conn_granted}/channels/{ch}/teammate-call"),
        &owner_jwt,
        Some(json!({ "value": "teammates" })),
    )
    .await;
    assert_eq!(st_tc, 200, "enable teammate call: {body_tc}");

    let (st_after, body_after) = call_json(&http, Method::GET, list_url, &admin_jwt, None).await;
    assert_eq!(st_after, 200);
    let g_after = body_after["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["agentId"] == ag_granted.to_string())
        .unwrap();
    assert_eq!(g_after["callableBy"], "teammates");
}

// ---------------------------------------------------------------------------
// AC3 — granted rows arise ONLY through admin grant route, paired 1:1 with audit
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc3_granted_rows_arise_only_through_admin_grant_with_audit_pair() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws = seed_workspace(&su, "tm7381-acc3").await;
    let admin = seed_human(&su, ws, "owner", "admin").await;
    let owner = seed_human(&su, ws, "member", "owner").await;

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin.email).await;
    let owner_jwt = login(&http, &base, ws, &owner.email).await;

    // 1. Newly created personal agent (real POST /personal-agents route) starts off (0 grant rows).
    let (st_p, body_p) = call_json(
        &http,
        Method::POST,
        format!("{base}/v1/workspaces/{ws}/personal-agents"),
        &owner_jwt,
        Some(json!({ "harness": "codex", "alias": "acc3-personal" })),
    )
    .await;
    assert_eq!(st_p, 201, "create personal agent: {body_p}");
    let personal_id = Uuid::parse_str(body_p["agent"]["id"].as_str().unwrap()).unwrap();

    // 2. Newly created team agent starts off (0 grant rows).
    let team_id = seed_team_agent(
        &su,
        ws,
        admin.id,
        None,
        "https://gateway.invalid/v1",
        "acc3-team",
    )
    .await;

    for (label, ag) in [("new personal", personal_id), ("new team", team_id)] {
        let allowed = with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move { can_agent_read_team_memory_in_tx(conn, ws, ag, true).await })
        })
        .await
        .expect("verdict");
        assert!(!allowed, "AC3 [{label}] must default to false");
    }

    let grant_rows_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent_team_memory_grant WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("count grants before");
    assert_eq!(grant_rows_before, 0, "no grant rows created automatically");

    // 3. Owner opt-out creates an OFF row (`granted_at IS NULL`, `owner_opted_out = true`), verdict false.
    let (st_off, body_off) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws}/agents/{personal_id}/team-memory-grant/owner-opt-out"),
        &owner_jwt,
        Some(json!({ "optedOut": true })),
    )
    .await;
    assert_eq!(st_off, 200, "owner opt-out: {body_off}");
    assert_eq!(body_off["grant"]["grantState"], "owner_opted_out");
    assert_eq!(body_off["grant"]["canReadTeamMemory"], false);

    // 4. Admin grant creates a live granted row paired 1:1 with `memory.agent_grant.granted` audit.
    let (st_g, body_g) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws}/agents/{team_id}/team-memory-grant"),
        &admin_jwt,
        None,
    )
    .await;
    assert_eq!(st_g, 200, "admin grant: {body_g}");
    assert_eq!(body_g["grant"]["grantState"], "granted");

    let live_grants: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_team_memory_grant \
          WHERE workspace_id = $1 AND granted_at IS NOT NULL AND revoked_at IS NULL",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("count live grants");
    let grant_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws)
    .bind(AUDIT_AGENT_TEAM_MEMORY_GRANTED)
    .fetch_one(&su)
    .await
    .expect("count grant audits");
    assert_eq!(live_grants, 1);
    assert_eq!(
        grant_audits, live_grants,
        "every granted row must be paired with an admin grant audit row"
    );
}

// ---------------------------------------------------------------------------
// AC4 & AC6 — rollout notices surface in existing GET /inbox and mark read
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc4_acc6_rollout_notices_surface_in_existing_inbox_and_mark_read() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws_with_agent = seed_workspace(&su, "tm7381-r1").await;
    let admin1 = seed_human(&su, ws_with_agent, "owner", "r-owner").await;
    let admin2 = seed_human(&su, ws_with_agent, "admin", "r-admin").await;
    let member = seed_human(&su, ws_with_agent, "member", "r-member").await;
    let _bot = seed_team_agent(
        &su,
        ws_with_agent,
        admin1.id,
        None,
        "https://gateway.invalid/v1",
        "r-bot",
    )
    .await;

    let ws_empty = seed_workspace(&su, "tm7381-r0").await;
    let empty_admin = seed_human(&su, ws_empty, "owner", "r-empty").await;

    // Emit rollout once for both workspaces on RLS-bound momo_app pool.
    let notices_a1 = with_tenant_tx(&app, ws_with_agent, move |conn| {
        Box::pin(async move { emit_team_memory_rollout_notices_in_tx(conn, ws_with_agent).await })
    })
    .await
    .expect("emit rollout ws_with_agent");
    assert_eq!(notices_a1.len(), 2);

    let notices_b1 = with_tenant_tx(&app, ws_empty, move |conn| {
        Box::pin(async move { emit_team_memory_rollout_notices_in_tx(conn, ws_empty).await })
    })
    .await
    .expect("emit rollout ws_empty");
    assert_eq!(notices_b1.len(), 0);

    // Second run (redeploy / worker restart): 0 new notices.
    let notices_a2 = with_tenant_tx(&app, ws_with_agent, move |conn| {
        Box::pin(async move { emit_team_memory_rollout_notices_in_tx(conn, ws_with_agent).await })
    })
    .await
    .expect("second rollout ws_with_agent");
    assert_eq!(notices_a2.len(), 0);

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let admin1_jwt = login(&http, &base, ws_with_agent, &admin1.email).await;
    let admin2_jwt = login(&http, &base, ws_with_agent, &admin2.email).await;
    let member_jwt = login(&http, &base, ws_with_agent, &member.email).await;
    let empty_admin_jwt = login(&http, &base, ws_empty, &empty_admin.email).await;

    // Both admins in ws_with_agent see exactly 1 rollout notice in existing GET /inbox.
    for (label, jwt) in [("admin1", &admin1_jwt), ("admin2", &admin2_jwt)] {
        let (st, inbox) = call_json(
            &http,
            Method::GET,
            format!("{base}/v1/workspaces/{ws_with_agent}/inbox"),
            jwt,
            None,
        )
        .await;
        assert_eq!(st, 200, "{label} inbox: {inbox}");
        let notices = inbox["teamMemoryNotices"]
            .as_array()
            .expect("teamMemoryNotices array");
        assert_eq!(notices.len(), 1, "{label} must see 1 rollout notice");
        assert_eq!(notices[0]["kind"], TEAM_MEMORY_NOTIF_KIND_ROLLOUT);
        assert!(notices[0]["readAt"].is_null());
        assert_eq!(inbox["unreadCount"], 0);
    }

    // Ordinary member sees 0 notices; agentless workspace admin sees 0 notices.
    let (st_m, inbox_m) = call_json(
        &http,
        Method::GET,
        format!("{base}/v1/workspaces/{ws_with_agent}/inbox"),
        &member_jwt,
        None,
    )
    .await;
    assert_eq!(st_m, 200);
    assert!(inbox_m.get("teamMemoryNotices").is_none());
    assert_eq!(inbox_m["unreadCount"], 0);

    let (st_e, inbox_e) = call_json(
        &http,
        Method::GET,
        format!("{base}/v1/workspaces/{ws_empty}/inbox"),
        &empty_admin_jwt,
        None,
    )
    .await;
    assert_eq!(st_e, 200);
    assert!(inbox_e.get("teamMemoryNotices").is_none());

    // An older client clears ordinary unread items without answering the ask.
    let (status, body) = call_json(
        &http,
        Method::POST,
        format!("{base}/v1/workspaces/{ws_with_agent}/inbox/read-all"),
        &admin1_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (_, page) = call_json(
        &http,
        Method::GET,
        format!("{base}/v1/workspaces/{ws_with_agent}/inbox"),
        &admin1_jwt,
        None,
    )
    .await;
    assert_eq!(page["teamMemoryNotices"][0]["kind"], "agent_default_ask");
    assert_eq!(page["unreadCount"], 0);

    // A targeted read is a personal dismissal. A retry must still succeed.
    let notice_id = notices_a1
        .iter()
        .find(|n| n.recipient_member_id == admin1.id)
        .unwrap()
        .id;
    let mut previous = None;
    for _ in 0..2 {
        let (st_read, body_read) = call_json(
            &http,
            Method::PUT,
            format!("{base}/v1/workspaces/{ws_with_agent}/inbox/{notice_id}/read"),
            &admin1_jwt,
            None,
        )
        .await;
        assert_eq!(st_read, 200, "mark notice read: {body_read}");
        assert_eq!(body_read["unreadCount"], 0);
        if let Some(first) = previous {
            assert_eq!(body_read, first);
        }
        previous = Some(body_read);
    }
    // Admin 2 cannot mark Admin 1's notice read (404 non-disclosing).
    let (st_other, _) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws_with_agent}/inbox/{notice_id}/read"),
        &admin2_jwt,
        None,
    )
    .await;
    assert_eq!(st_other, 404, "foreign recipient notice must return 404");
}

// ---------------------------------------------------------------------------
// AC5 & AC6 — turning on teammate call notifies granting admin once via inbox
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc5_acc6_enabling_teammate_call_notifies_granter_once_via_inbox() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let ws = seed_workspace(&su, "tm7381-acc5").await;
    let admin1 = seed_human(&su, ws, "owner", "granter").await;
    let admin2 = seed_human(&su, ws, "admin", "other-admin").await;
    let owner = seed_human(&su, ws, "member", "agent-owner").await;
    let ch = seed_channel(&su, ws, admin1.id, "c-acc5").await;
    join_channel(&su, ws, ch, admin1.id, "owner").await;
    join_channel(&su, ws, ch, admin2.id, "admin").await;
    join_channel(&su, ws, ch, owner.id, "member").await;

    let (canary_digest, canary_item, canary_subject) =
        seed_canary_memory(&su, ws, ch, admin1.id).await;

    let (p_granted, conn_granted) =
        seed_personal_external_agent(&su, ws, owner.id, ch, "허용된 개인 비서", "p-granted").await;
    let (_p_ungranted, conn_ungranted) =
        seed_personal_external_agent(&su, ws, owner.id, ch, "미허용 비서", "p-ungranted").await;
    let (p_revoked, conn_revoked) =
        seed_personal_external_agent(&su, ws, owner.id, ch, "회수된 비서", "p-revoked").await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let admin1_jwt = login(&http, &base, ws, &admin1.email).await;
    let admin2_jwt = login(&http, &base, ws, &admin2.email).await;
    let owner_jwt = login(&http, &base, ws, &owner.email).await;

    // Admin 1 grants p_granted; Admin 1 grants then revokes p_revoked; p_ungranted has no grant.
    let (st, _) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws}/agents/{p_granted}/team-memory-grant"),
        &admin1_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    let (st, _) = call_json(
        &http,
        Method::PUT,
        format!("{base}/v1/workspaces/{ws}/agents/{p_revoked}/team-memory-grant"),
        &admin1_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    let (st, _) = call_json(
        &http,
        Method::DELETE,
        format!("{base}/v1/workspaces/{ws}/agents/{p_revoked}/team-memory-grant"),
        &admin1_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);

    // 1. Owner turns on teammate call on granted personal agent -> 1 notice to admin1, 0 to admin2.
    let granted_tc_url = format!(
        "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_granted}/channels/{ch}/teammate-call"
    );
    let (st1, _) = call_json(
        &http,
        Method::PUT,
        granted_tc_url.clone(),
        &owner_jwt,
        Some(json!({ "value": "teammates" })),
    )
    .await;
    assert_eq!(st1, 200);

    // 2. Saving the SAME value again produces 0 additional notifications.
    let (st2, _) = call_json(
        &http,
        Method::PUT,
        granted_tc_url,
        &owner_jwt,
        Some(json!({ "value": "teammates" })),
    )
    .await;
    assert_eq!(st2, 200);

    // 3. Turning on teammate call on ungranted and revoked agents produces 0 notifications.
    for (label, conn_id) in [("ungranted", conn_ungranted), ("revoked", conn_revoked)] {
        let (st_neg, body_neg) = call_json(
            &http,
            Method::PUT,
            format!(
                "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/channels/{ch}/teammate-call"
            ),
            &owner_jwt,
            Some(json!({ "value": "teammates" })),
        )
        .await;
        assert_eq!(st_neg, 200, "enable teammate call [{label}]: {body_neg}");
    }

    // Admin 1 sees EXACTLY 1 notice in existing GET /inbox, naming ONLY the agent & changed fact.
    let (st_a1, inbox_a1) = call_json(
        &http,
        Method::GET,
        format!("{base}/v1/workspaces/{ws}/inbox"),
        &admin1_jwt,
        None,
    )
    .await;
    assert_eq!(st_a1, 200, "admin1 inbox: {inbox_a1}");
    let notices_a1 = inbox_a1["teamMemoryNotices"]
        .as_array()
        .expect("teamMemoryNotices");
    assert_eq!(notices_a1.len(), 1, "granter must see exactly 1 notice");
    assert_eq!(notices_a1[0]["kind"], TEAM_MEMORY_NOTIF_KIND_TEAMMATE_CALL);
    assert_eq!(notices_a1[0]["agentMemberId"], p_granted.to_string());
    let summary = notices_a1[0]["summaryLine"].as_str().unwrap();
    assert!(
        summary.contains("허용된 개인 비서"),
        "notice body must include the agent display name: {summary}"
    );
    let raw_a1 = inbox_a1.to_string();
    for canary in [canary_digest, canary_item, canary_subject] {
        assert!(
            !raw_a1.contains(canary),
            "AC6 inbox notice leaked memory canary `{canary}`"
        );
    }

    // Admin 2 (did not grant p_granted) sees 0 notices.
    let (st_a2, inbox_a2) = call_json(
        &http,
        Method::GET,
        format!("{base}/v1/workspaces/{ws}/inbox"),
        &admin2_jwt,
        None,
    )
    .await;
    assert_eq!(st_a2, 200);
    assert!(
        inbox_a2.get("teamMemoryNotices").is_none(),
        "non-granting admin must see 0 notices: {inbox_a2}"
    );
}

// ---------------------------------------------------------------------------
// AC9 — RLS ENABLE/FORCE, ws_isolation, empty GUC 0 rows, immutability & lockdown
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn acc9_notification_tables_enforce_rls_force_immutability_and_lockdown() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;

    for table in [
        "agent_team_memory_notification",
        "agent_team_memory_rollout",
    ] {
        let row = sqlx::query(
            "SELECT relrowsecurity, relforcerowsecurity \
               FROM pg_class WHERE oid = ($1)::regclass",
        )
        .bind(format!("public.{table}"))
        .fetch_one(&su)
        .await
        .expect("pg_class");
        let rls: bool = row.try_get("relrowsecurity").unwrap();
        let force: bool = row.try_get("relforcerowsecurity").unwrap();
        assert!(rls && force, "{table} must have ENABLE + FORCE RLS");
    }

    // Role lockdown: momo_app SELECT/INSERT/UPDATE on notification (no DELETE),
    // SELECT/INSERT on rollout; momo_notifier col-select workspace_id on rollout only;
    // every other role & PUBLIC 0.
    for role in [
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
    ] {
        // A role the bootstrap never created holds nothing by definition.
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(&su)
                .await
                .unwrap();
        if !exists {
            continue;
        }
        for priv_name in ["SELECT", "INSERT", "UPDATE", "DELETE"] {
            let has_notif: bool = sqlx::query_scalar(
                "SELECT has_table_privilege($1, 'public.agent_team_memory_notification', $2)",
            )
            .bind(role)
            .bind(priv_name)
            .fetch_one(&su)
            .await
            .unwrap();
            let want_notif =
                role == "momo_app" && matches!(priv_name, "SELECT" | "INSERT" | "UPDATE");
            assert_eq!(
                has_notif, want_notif,
                "{role} {priv_name} on agent_team_memory_notification"
            );

            let has_rollout: bool = sqlx::query_scalar(
                "SELECT has_table_privilege($1, 'public.agent_team_memory_rollout', $2)",
            )
            .bind(role)
            .bind(priv_name)
            .fetch_one(&su)
            .await
            .unwrap();
            let want_rollout = role == "momo_app" && matches!(priv_name, "SELECT" | "INSERT");
            assert_eq!(
                has_rollout, want_rollout,
                "{role} {priv_name} on agent_team_memory_rollout"
            );
        }
    }
    let notifier_ws_col: bool = sqlx::query_scalar(
        "SELECT has_column_privilege('momo_notifier', 'public.agent_team_memory_rollout', 'workspace_id', 'SELECT')",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        notifier_ws_col,
        "momo_notifier must hold col-select workspace_id on rollout"
    );
    let notifier_count_col: bool = sqlx::query_scalar(
        "SELECT has_column_privilege('momo_notifier', 'public.agent_team_memory_rollout', 'notified_admin_count', 'SELECT')",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        !notifier_count_col,
        "momo_notifier must NOT read non-workspace_id columns on rollout"
    );

    // Cross-workspace RLS isolation + empty GUC returns 0 rows.
    let ws_a = seed_workspace(&su, "tm7381-rls-a").await;
    let ws_b = seed_workspace(&su, "tm7381-rls-b").await;
    let admin_a = seed_human(&su, ws_a, "owner", "rls-a").await;
    let member_a = seed_human(&su, ws_a, "member", "rls-m").await;
    let _bot_a = seed_team_agent(
        &su,
        ws_a,
        admin_a.id,
        None,
        "https://gateway.invalid/v1",
        "rls-bot",
    )
    .await;

    let emitted = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move { emit_team_memory_rollout_notices_in_tx(conn, ws_a).await })
    })
    .await
    .expect("emit in ws_a");
    assert_eq!(emitted.len(), 1);

    let seen_in_b: i64 = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar("SELECT count(*) FROM agent_team_memory_notification")
                .fetch_one(&mut *conn)
                .await
                .map_err(Into::into)
        })
    })
    .await
    .expect("read ws_b");
    assert_eq!(seen_in_b, 0, "ws_b must see 0 rows from ws_a");

    let mut tx = app.begin().await.expect("empty guc tx");
    sqlx::query("SELECT set_config('app.workspace_id', '', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let seen_empty: i64 = sqlx::query_scalar("SELECT count(*) FROM agent_team_memory_notification")
        .fetch_one(&mut *tx)
        .await
        .expect("empty guc returns 0 rows without error");
    assert_eq!(seen_empty, 0);
    tx.rollback().await.ok();

    // Guard trigger refuses non-admin recipient on INSERT.
    let bad_recipient = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO agent_team_memory_notification \
                   (workspace_id, recipient_member_id, kind, dedup_key, summary_line) \
                 VALUES ($1, $2, 'rollout_required', 'bad_rcpt', 'test')",
            )
            .bind(ws_a)
            .bind(member_a.id)
            .execute(&mut *conn)
            .await
            .map_err(Into::into)
        })
    })
    .await;
    assert!(
        bad_recipient.is_err(),
        "guard trigger must reject non-admin recipient"
    );

    // Immutability trigger refuses changing summary_line on UPDATE.
    let nid = emitted[0].id;
    let mutate_summary = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE agent_team_memory_notification SET summary_line = 'tampered' WHERE id = $1",
            )
            .bind(nid)
            .execute(&mut *conn)
            .await
            .map_err(Into::into)
        })
    })
    .await;
    assert!(
        mutate_summary.is_err(),
        "guard trigger must keep summary_line immutable"
    );
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn mg2_choice_order_and_concurrent_first_decision_over_http() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(6).await;
    let app = momo_app_pool_with_max(6).await;
    let ws = seed_workspace(&su, "mg2").await;
    let a = seed_human(&su, ws, "owner", "mg-owner").await;
    let b = seed_human(&su, ws, "admin", "mg-admin").await;
    let team = seed_team_agent(&su, ws, a.id, None, COHOSTED_HERMES_BASE_URL, "mg-team").await;
    let device = seed_personal_alias_agent(&su, ws, a.id, "codex", "mg-device").await;
    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let closed = serve_state_with_connect_info(state.clone()).await;
    let base = serve_state_with_connect_info(state.with_memory_operator_switches(
        momo_agent::MemoryOperatorSwitches {
            agent_default_enabled: true,
            ..Default::default()
        },
    ))
    .await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, ws, &a.email).await;
    let admin = login(&http, &base, ws, &b.email).await;
    let root = format!("{base}/v1/workspaces/{ws}");
    let url = format!("{root}/memory/agent-default");
    let list = format!("{root}/memory/agent-grants");
    let team_url = format!("{root}/agents/{team}/team-memory-grant");
    let device_url = format!("{root}/agents/{device}/team-memory-grant");
    let request = |choice: &str, seq: i64| Some(json!({"choice":choice,"expectedSeq":seq}));
    let check = |body: &Value, id: Uuid, reason: &str, reads: bool| {
        let grant = body["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["agentId"] == id.to_string())
            .unwrap();
        assert_eq!(grant["reason"], reason, "{body}");
        assert_eq!(grant["canReadTeamMemory"], reads);
    };
    let (status, before) = call_json(&http, Method::GET, list.clone(), &owner, None).await;
    assert_eq!(status, 200, "{before}");
    assert_eq!(before["agentDefault"]["seq"], 0);
    assert_eq!(before["agentDefault"]["eligibleCount"], 1);
    assert!(before["agentDefault"]["defaultOn"].is_null());
    check(&before, team, "needs_grant", false);
    with_tenant_tx(&app, ws, move |c| {
        Box::pin(async move { emit_team_memory_rollout_notices_in_tx(c, ws).await })
    })
    .await
    .unwrap();
    let (first, second) = tokio::join!(
        call_json(
            &http,
            Method::PUT,
            url.clone(),
            &owner,
            request("all_on", 0)
        ),
        call_json(
            &http,
            Method::PUT,
            url.clone(),
            &admin,
            request("one_by_one", 0)
        )
    );
    let (winner, loser) = if first.0 == 200 {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!((winner.0, loser.0), (200, 409), "{winner:?} {loser:?}");
    assert_eq!(winner.1["agentDefault"], loser.1["agentDefault"]);
    assert_eq!(winner.1["agentDefault"]["seq"], 1);
    let count:i64=sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='memory.agent_default.changed'")
        .bind(ws).fetch_one(&su).await.unwrap();
    assert_eq!(count, 1);
    for token in [&owner, &admin] {
        let (st, inbox) = call_json(&http, Method::GET, format!("{root}/inbox"), token, None).await;
        assert_eq!(st, 200);
        assert_eq!(inbox["unreadCount"], 0);
        assert!(inbox.get("teamMemoryNotices").is_none());
    }
    let (_, on) = call_json(
        &http,
        Method::PUT,
        url.clone(),
        &admin,
        request("all_on", 1),
    )
    .await;
    let seq = on["agentDefault"]["seq"].as_i64().unwrap();
    let (_, after) = call_json(&http, Method::GET, list.clone(), &owner, None).await;
    check(&after, team, "workspace_default", true);
    check(&after, device, "needs_grant", false);
    let (_, halted) = call_json(
        &http,
        Method::GET,
        format!("{closed}/v1/workspaces/{ws}/memory/agent-grants"),
        &owner,
        None,
    )
    .await;
    check(&halted, team, "needs_grant", false);
    let (_, off) = call_json(&http, Method::DELETE, team_url.clone(), &admin, None).await;
    assert_eq!(off["grant"]["reason"], "admin_off");
    let (_, granted) = call_json(&http, Method::PUT, device_url.clone(), &admin, None).await;
    assert_eq!(granted["grant"]["reason"], "direct_grant");
    let opt_out = format!("{device_url}/owner-opt-out");
    let (_, paused) = call_json(
        &http,
        Method::PUT,
        opt_out.clone(),
        &owner,
        Some(json!({"optedOut":true})),
    )
    .await;
    assert_eq!(paused["grant"]["reason"], "owner_off");
    sqlx::query("UPDATE member SET status='suspended' WHERE id=$1")
        .bind(device)
        .execute(&su)
        .await
        .unwrap();
    check(
        &call_json(&http, Method::GET, list.clone(), &owner, None)
            .await
            .1,
        device,
        "agent_inactive",
        false,
    );
    sqlx::query("UPDATE member SET status='active' WHERE id=$1")
        .bind(device)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        call_json(
            &http,
            Method::PUT,
            opt_out,
            &owner,
            Some(json!({"optedOut":false}))
        )
        .await
        .0,
        200
    );
    assert_eq!(
        call_json(
            &http,
            Method::PUT,
            url.clone(),
            &owner,
            request("all_off", seq)
        )
        .await
        .0,
        200
    );
    let (_, again) = call_json(&http, Method::PUT, url, &owner, request("all_on", seq + 1)).await;
    assert_eq!(again["agentDefault"]["keptOffCount"], 1);
    let (_, final_list) = call_json(&http, Method::GET, list, &owner, None).await;
    check(&final_list, team, "admin_off", false);
    check(&final_list, device, "needs_grant", false);
    let (_, new_grant) = call_json(&http, Method::PUT, device_url, &admin, None).await;
    assert_eq!(new_grant["grant"]["reason"], "direct_grant");
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn mg7_legacy_inbox_later_expiry_and_individual_answers() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(6).await;
    let app = momo_app_pool_with_max(6).await;
    let base = serve_state_with_connect_info(AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    ))
    .await;
    let http = reqwest::Client::new();
    for (method, expired) in [
        (Method::PUT, false),
        (Method::DELETE, false),
        (Method::GET, true),
    ] {
        let ws = seed_workspace(&su, "mg7").await;
        let a = seed_human(&su, ws, "owner", "first").await;
        let b = seed_human(&su, ws, "admin", "second").await;
        let agent =
            seed_team_agent(&su, ws, a.id, None, COHOSTED_HERMES_BASE_URL, "mg-agent").await;
        let owner = login(&http, &base, ws, &a.email).await;
        let admin = login(&http, &base, ws, &b.email).await;
        let root = format!("{base}/v1/workspaces/{ws}");
        let inbox = format!("{root}/inbox");
        sqlx::query("UPDATE agent SET created_at=now()-interval '90 days' WHERE member_id=$1")
            .bind(agent)
            .execute(&su)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO audit_log(workspace_id,action,created_at)
             VALUES ($1,'memory.agent_grant.granted',now()-interval '60 days'),
                    ($1,'memory.agent_grant.revoked',now()-interval '59 days')",
        )
        .bind(ws)
        .execute(&su)
        .await
        .unwrap();
        sqlx::query("INSERT INTO agent_team_memory_rollout(workspace_id,ask_started_at) VALUES ($1,now()-CASE WHEN $2 THEN interval '30 days' ELSE interval '1 day' END)")
            .bind(ws).bind(expired).execute(&su).await.unwrap();
        sqlx::query("INSERT INTO agent_team_memory_notification(workspace_id,recipient_member_id,kind,dedup_key,summary_line)
            VALUES ($1,$2,'rollout_required','rollout_v1','old')")
            .bind(ws).bind(b.id).execute(&su).await.unwrap();
        if !expired {
            for token in [&owner, &admin] {
                let (_, page) = call_json(&http, Method::GET, inbox.clone(), token, None).await;
                assert_eq!(page["unreadCount"], 0, "{page}");
                assert_eq!(page["teamMemoryNotices"][0]["kind"], "agent_default_ask");
            }
            for changed in [true, false] {
                let (status, result) = call_json(
                    &http,
                    Method::POST,
                    format!("{root}/memory/agent-default/ask/later"),
                    &owner,
                    None,
                )
                .await;
                assert_eq!(status, 200, "{result}");
                assert_eq!(result["changed"], changed);
            }
            for (token, count) in [(&owner, 0), (&admin, 1)] {
                let (_, page) = call_json(&http, Method::GET, inbox.clone(), token, None).await;
                assert_eq!(page["unreadCount"], 0);
                assert_eq!(
                    page.get("teamMemoryNotices")
                        .and_then(Value::as_array)
                        .map_or(0, Vec::len),
                    count
                );
            }
            let (status, result) = call_json(
                &http,
                method,
                format!("{root}/agents/{agent}/team-memory-grant"),
                &owner,
                None,
            )
            .await;
            assert_eq!(status, 200, "{result}");
        }
        for token in [&owner, &admin] {
            let (status, page) = call_json(&http, Method::GET, inbox.clone(), token, None).await;
            assert_eq!(status, 200);
            assert_eq!(page["unreadCount"], 0, "{page}");
            assert!(page.get("teamMemoryNotices").is_none(), "{page}");
        }
        let defaults: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM workspace_agent_memory_default WHERE workspace_id=$1",
        )
        .bind(ws)
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(defaults, 0);
    }
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn mg1_upgrade_never_creates_a_default_or_opens_a_reader() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let ws = seed_workspace(&su, "mg1").await;
    let owner = seed_human(&su, ws, "owner", "old").await;
    let bot = seed_team_agent(&su, ws, owner.id, None, COHOSTED_HERMES_BASE_URL, "old-bot").await;
    let migration = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../server/Migrations/352_agent_memory_choices.sql");
    let mut tx = su.begin().await.unwrap();
    sqlx::raw_sql(&std::fs::read_to_string(migration).unwrap())
        .execute(&mut *tx)
        .await
        .unwrap();
    let state: (bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT FROM workspace_agent_memory_default WHERE workspace_id=$1),
        v.allowed FROM mem_agent_memory_verdict($1,$2,NULL,true,true) v",
    )
    .bind(ws)
    .bind(bot)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(state, (false, false));
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn mg5_hermes_replacement_inherits_off_and_non_admin_never_opens_it() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(2).await;
    for (admin, off, expected) in [
        (true, true, Some("inherited")),
        (false, false, Some("not_admin_added")),
        (true, false, None),
    ] {
        let ws = seed_workspace(&su, "mg5").await;
        let owner = seed_human(&su, ws, "owner", "first").await.id;
        let other = seed_human(&su, ws, "admin", "other").await.id;
        let actor = if admin {
            owner
        } else {
            seed_human(&su, ws, "member", "operator").await.id
        };
        let old = seed_team_agent(&su, ws, owner, None, COHOSTED_HERMES_BASE_URL, "before").await;
        if off {
            sqlx::query("INSERT INTO agent_team_memory_grant(workspace_id,agent_member_id,revoked_at,revoked_by_member_id) VALUES ($1,$2,now(),$3)")
                .bind(ws).bind(old).bind(owner).execute(&su).await.unwrap();
        }
        sqlx::query("UPDATE member SET status='deleted',deleted_at=now() WHERE id=$1")
            .bind(old)
            .execute(&su)
            .await
            .unwrap();
        let id = with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move {
                use momo_agent::team_memory_grant::{
                    initialize_default_in_tx, memory_on_join_in_tx,
                };
                initialize_default_in_tx(conn, ws).await?;
                let input = momo_agent::NewAgentMember {
                    handle: "replacement".into(),
                    display_name: "replacement".into(),
                    model: "hermes-agent".into(),
                    model_source: momo_agent::ModelSource::Agent,
                    base_url: COHOSTED_HERMES_BASE_URL.into(),
                    system_prompt: None,
                    config: json!({}),
                    owner_human_id: actor,
                    registration: momo_agent::AgentRegistrationMetadata::team(actor, Some(actor)),
                };
                let momo_agent::AgentCreation::Created(agent) =
                    momo_agent::create_agent_identity_in_tx(conn, ws, &input).await?
                else {
                    panic!("agent not created")
                };
                for _ in 0..2 {
                    assert_eq!(
                        memory_on_join_in_tx(conn, ws, agent.id, actor, true).await?,
                        expected.is_none()
                    );
                }
                Ok(agent.id)
            })
        })
        .await
        .unwrap();
        let reason:Option<String>=sqlx::query_scalar("SELECT revoked_reason FROM agent_team_memory_grant WHERE workspace_id=$1 AND agent_member_id=$2")
            .bind(ws).bind(id).fetch_optional(&su).await.unwrap();
        assert_eq!(reason.as_deref(), expected);
        let recipients:Vec<Uuid>=sqlx::query_scalar("SELECT recipient_member_id FROM agent_team_memory_notification WHERE workspace_id=$1 AND kind='agent_default_reading'")
            .bind(ws).fetch_all(&su).await.unwrap();
        assert_eq!(
            recipients,
            if expected.is_none() {
                vec![other]
            } else {
                vec![]
            }
        );
    }
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn mg7_old_marker_waits_for_first_agent_then_expires_once() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let ws = seed_workspace(&su, "late").await;
    let owner = seed_human(&su, ws, "owner", "late-owner").await;
    sqlx::query(
        "INSERT INTO agent_team_memory_rollout(workspace_id,ask_started_at)
                 VALUES ($1,now()-interval '60 days')",
    )
    .bind(ws)
    .execute(&su)
    .await
    .unwrap();
    let open = || {
        sqlx::query_scalar::<_, bool>("SELECT agent_memory_ask_open($1)")
            .bind(ws)
            .fetch_one(&su)
    };
    assert!(!open().await.unwrap());
    let first = seed_team_agent(&su, ws, owner.id, None, COHOSTED_HERMES_BASE_URL, "first").await;
    assert!(open().await.unwrap());
    sqlx::query("UPDATE agent SET created_at=now()-interval '31 days' WHERE member_id=$1")
        .bind(first)
        .execute(&su)
        .await
        .unwrap();
    assert!(!open().await.unwrap());
    sqlx::query("UPDATE member SET status='deleted', deleted_at=now() WHERE id=$1")
        .bind(first)
        .execute(&su)
        .await
        .unwrap();
    seed_team_agent(&su, ws, owner.id, None, COHOSTED_HERMES_BASE_URL, "later").await;
    assert!(!open().await.unwrap());
}
