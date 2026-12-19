//! #7702 앞 절반 (ADR-0228 D2 · ADR-0229 R73) — 공동 실행기 개인 프로필 생성자 지정 · 해제 시험.
//!
//! | test | AC | sabotage that turns it red |
//! |---|---|---|
//! | `static_openapi_and_migration_contract_hold` | AC 13 · 15 | remove paths/schemas from OpenAPI or FORCE RLS / lockdown from migration 282 |
//! | `admin_designate_revoke_list_audit_dedup_and_role_guards` (`#[ignore]`) | AC 1 · 11 · 12 | drop admin check, target check, or `WHERE revoked_at IS NOT NULL` dedup |
//! | `rls_force_cross_workspace_zero_rows_and_zero_new_bypassrls` (`#[ignore]`) | AC 13 | drop ENABLE/FORCE RLS, `ws_isolation`, or add a new BYPASSRLS role |

mod common;

use common::{
    login, serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD,
};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, PgPool};
use momo_server::config::SettingsConfig;
use momo_server::routes::shared_runner_profiles::{
    AUDIT_ACTION_DESIGNATED, AUDIT_ACTION_REVOKED, CODE_INVALID_CREATOR_TARGET,
};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool, test_lock,
};
use reqwest::{Method, StatusCode};
use serde_json::Value;
use uuid::Uuid;

#[test]
fn static_openapi_and_migration_contract_hold() {
    let spec = include_str!("../../../../docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspace}/shared-runner/profile-creators:",
        "/v1/workspaces/{workspace}/shared-runner/profile-creators/{member}:",
        "listSharedRunnerProfileCreators",
        "designateSharedRunnerProfileCreator",
        "revokeSharedRunnerProfileCreator",
        "SharedRunnerProfileCreatorListResponse:",
        "SharedRunnerProfileCreatorMutationResponse:",
    ] {
        assert!(spec.contains(needle), "missing {needle} in openapi.yaml");
    }
    let mig = include_str!("../../../../server/Migrations/282_shared_runner_profile_creator.sql");
    assert!(mig.contains("ENABLE ROW LEVEL SECURITY"));
    assert!(mig.contains("FORCE ROW LEVEL SECURITY"));
    assert!(mig.contains("BEGIN shared-runner-profile-creator-lockdown"));
}

async fn seed_ws(su: &PgPool, tag: &str) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("srpc-{tag}-{}", &id.simple().to_string()[..8]);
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
    let email = format!("{id}@srpc.test");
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

async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("ag{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'Sample Agent', $3)",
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
    let bearer = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), ARRAY['messages:read'], 'srpc')",
    )
    .bind(ws)
    .bind(id)
    .bind(&bearer)
    .execute(su)
    .await
    .expect("seed agent bearer");
    (id, bearer)
}

async fn send(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    bearer: &str,
) -> (StatusCode, Value) {
    let resp = http
        .request(method, url)
        .bearer_auth(bearer)
        .send()
        .await
        .expect("http request");
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, body)
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with migration 282"]
async fn admin_designate_revoke_list_audit_dedup_and_role_guards() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(8).await;

    let ws_a = seed_ws(&su, "a").await;
    let ws_b = seed_ws(&su, "b").await;
    let (owner_a, owner_email) = seed_human(&su, ws_a, "owner", "active", "Owner A").await;
    let (_admin_a, admin_email) = seed_human(&su, ws_a, "admin", "active", "Admin A").await;
    let (ch_admin, ch_admin_email) = seed_human(&su, ws_a, "member", "active", "ChAdmin").await;
    let (member_a, member_email) = seed_human(&su, ws_a, "member", "active", "Member A").await;
    let (guest_a, guest_email) = seed_human(&su, ws_a, "guest", "active", "Guest A").await;
    let (suspended_a, _) = seed_human(&su, ws_a, "member", "suspended", "Suspended A").await;
    let (_pure_op, pure_op_email) = seed_human(&su, ws_a, "member", "active", "Pure Op").await;
    let (member_b, _) = seed_human(&su, ws_b, "member", "active", "Member B").await;
    let (agent_a, agent_bearer) = seed_agent(&su, ws_a, owner_a).await;

    // Make ch_admin a channel admin in ws_a (still workspace member, not workspace admin).
    let ch_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', 'srpc-ch', $3)",
    )
    .bind(ch_id)
    .bind(ws_a)
    .bind(owner_a)
    .execute(&su)
    .await
    .expect("seed channel");
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'admin')",
    )
    .bind(ws_a)
    .bind(ch_id)
    .bind(ch_admin)
    .execute(&su)
    .await
    .expect("seed channel admin");

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        platform_admin_emails: vec![pure_op_email.to_ascii_lowercase()],
        environment: "local".to_string(),
        ..SettingsConfig::default()
    });
    assert!(!state.shared_runner_profiles_enabled, "switch defaults off");
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();

    let owner_tok = login(&http, &base, ws_a, &owner_email).await;
    let admin_tok = login(&http, &base, ws_a, &admin_email).await;
    let ch_admin_tok = login(&http, &base, ws_a, &ch_admin_email).await;
    let member_tok = login(&http, &base, ws_a, &member_email).await;
    let guest_tok = login(&http, &base, ws_a, &guest_email).await;
    let pure_op_tok = login(&http, &base, ws_a, &pure_op_email).await;

    let list_url = format!("{base}/v1/workspaces/{ws_a}/shared-runner/profile-creators");
    let member_url = format!("{list_url}/{member_a}");

    // Unauthorized callers (channel admin, member, guest, agent, pure operator): 403 & 0 rows.
    for tok in [
        &ch_admin_tok,
        &member_tok,
        &guest_tok,
        &agent_bearer,
        &pure_op_tok,
    ] {
        for (method, url) in [
            (Method::GET, list_url.as_str()),
            (Method::PUT, member_url.as_str()),
            (Method::DELETE, member_url.as_str()),
        ] {
            let (st, _) = send(&http, method, url, tok).await;
            assert_eq!(st, StatusCode::FORBIDDEN);
        }
    }
    let rows_after_denied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shared_runner_profile_creator WHERE workspace_id = $1",
    )
    .bind(ws_a)
    .fetch_one(&su)
    .await
    .expect("count rows");
    assert_eq!(rows_after_denied, 0);

    // Invalid targets (guest, agent, suspended): 400 invalid_shared_runner_profile_creator; other ws: 404.
    for bad_target in [guest_a, agent_a, suspended_a] {
        let (st, body) = send(
            &http,
            Method::PUT,
            &format!("{list_url}/{bad_target}"),
            &owner_tok,
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], CODE_INVALID_CREATOR_TARGET);
    }
    let (st_other, _) = send(
        &http,
        Method::PUT,
        &format!("{list_url}/{member_b}"),
        &owner_tok,
    )
    .await;
    assert_eq!(st_other, StatusCode::NOT_FOUND);

    // Concurrent designate (owner + admin at once): 1 row, 1 audit.
    let (r1, r2) = tokio::join!(
        send(&http, Method::PUT, &member_url, &owner_tok),
        send(&http, Method::PUT, &member_url, &admin_tok),
    );
    assert_eq!(r1.0, StatusCode::OK);
    assert_eq!(r2.0, StatusCode::OK);
    assert_ne!(
        r1.1["changed"], r2.1["changed"],
        "exactly one concurrent designate changes state"
    );

    // Duplicate designate: changed=false, still 1 audit.
    let (st_dup, body_dup) = send(&http, Method::PUT, &member_url, &admin_tok).await;
    assert_eq!(st_dup, StatusCode::OK);
    assert_eq!(body_dup["designated"], true);
    assert_eq!(body_dup["changed"], false);

    // List succeeds while switch is OFF (AC 11) and returns member_a.
    let (st_list, body_list) = send(&http, Method::GET, &list_url, &admin_tok).await;
    assert_eq!(st_list, StatusCode::OK);
    assert_eq!(body_list["creationEnabled"], false);
    let items = body_list["items"].as_array().expect("items array");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["memberId"], member_a.to_string());

    // Revoke twice: 1st changed=true, 2nd changed=false, total revoke audit = 1.
    let (st_rev1, body_rev1) = send(&http, Method::DELETE, &member_url, &owner_tok).await;
    assert_eq!(st_rev1, StatusCode::OK);
    assert_eq!(body_rev1["designated"], false);
    assert_eq!(body_rev1["changed"], true);
    let (st_rev2, body_rev2) = send(&http, Method::DELETE, &member_url, &owner_tok).await;
    assert_eq!(st_rev2, StatusCode::OK);
    assert_eq!(body_rev2["changed"], false);

    let (st_empty, body_empty) = send(&http, Method::GET, &list_url, &owner_tok).await;
    assert_eq!(st_empty, StatusCode::OK);
    assert!(body_empty["items"].as_array().expect("items").is_empty());

    let designated_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws_a)
    .bind(AUDIT_ACTION_DESIGNATED)
    .fetch_one(&su)
    .await
    .expect("designated audits");
    let revoked_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws_a)
    .bind(AUDIT_ACTION_REVOKED)
    .fetch_one(&su)
    .await
    .expect("revoked audits");
    assert_eq!(designated_audits, 1);
    assert_eq!(revoked_audits, 1);
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with migration 282"]
async fn rls_force_cross_workspace_zero_rows_and_zero_new_bypassrls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(4).await;

    let rls_row = sqlx::query(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class \
          WHERE relnamespace = 'public'::regnamespace \
            AND relname = 'shared_runner_profile_creator'",
    )
    .fetch_one(&su)
    .await
    .expect("pg_class");
    assert!(rls_row.try_get::<bool, _>("relrowsecurity").expect("rls"));
    assert!(rls_row
        .try_get::<bool, _>("relforcerowsecurity")
        .expect("force rls"));

    let ws_a = seed_ws(&su, "rls-a").await;
    let ws_b = seed_ws(&su, "rls-b").await;
    let (owner_a, _) = seed_human(&su, ws_a, "owner", "active", "Owner RLS").await;
    let (member_a, _) = seed_human(&su, ws_a, "member", "active", "Member RLS").await;
    sqlx::query(
        "INSERT INTO shared_runner_profile_creator (workspace_id, member_id, designated_by_member_id) \
         VALUES ($1, $2, $3)",
    )
    .bind(ws_a)
    .bind(member_a)
    .bind(owner_a)
    .execute(&su)
    .await
    .expect("seed creator row");

    let ws_b_rows: i64 = with_tenant_tx(&app, ws_b, |conn| {
        Box::pin(async move {
            sqlx::query_scalar("SELECT count(*) FROM shared_runner_profile_creator")
                .fetch_one(&mut *conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("ws_b query");
    assert_eq!(ws_b_rows, 0, "other workspace session must read 0 rows");

    let mut tx = app.begin().await.expect("begin empty-guc tx");
    sqlx::query("SELECT set_config('app.workspace_id', '', true)")
        .execute(&mut *tx)
        .await
        .expect("set empty guc");
    let empty_guc_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM shared_runner_profile_creator")
            .fetch_one(&mut *tx)
            .await
            .expect("empty guc query");
    tx.commit().await.expect("commit");
    assert_eq!(empty_guc_rows, 0, "empty workspace GUC must read 0 rows");

    let unexpected_bypassrls: Vec<String> = sqlx::query_scalar(
        "SELECT rolname FROM pg_roles \
          WHERE rolbypassrls AND NOT rolsuper \
            AND rolname NOT IN ('momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin') \
          ORDER BY rolname",
    )
    .fetch_all(&su)
    .await
    .expect("bypassrls check");
    assert!(
        unexpected_bypassrls.is_empty(),
        "zero new BYPASSRLS roles allowed: {unexpected_bypassrls:?}"
    );
}
