//! #1800 — `workspace.settings` 읽기·쓰기 REST 컨포먼스.
//!
//! Red: 표면 부재(404)·전 멤버 우회·미지 키 수용·부분 병합이 다른 키를 지움.
//! Green: operator GET/PATCH, RFC 7396 동형 최상위 병합, allowlist, 상한, audit,
//! `GET /v1/workspaces/{ws}` 에 settings bag 미포함(roleLabels 는 키별 파생).
//! `role_labels` 는 수용(#1770) — 객체 통째 교체, null 은 키 삭제.
//! PATCH 읽기는 `FOR UPDATE` 로 직렬화되어 동시 병합이 서로의 키를 지우지 않는다.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-server --test workspace_settings_conformance_pg -- --ignored --nocapture
//! ```

mod common;

use std::time::Duration;

use common::{login, start_server, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::{rebind_tenant_guc, with_tenant_tx, PgPool};
use momo_messaging::{read_workspace_for_active_member, WorkspaceRead};
use momo_settings::read_workspace_settings_for_update;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

struct Human {
    id: Uuid,
    email: String,
}

struct Fixture {
    workspace: Uuid,
    owner: Human,
    admin: Human,
    member: Human,
    guest: Human,
    agent: Uuid,
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@workspace-settings.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(id)
    .bind(workspace)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("set-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent membership");
    agent
}

async fn seed(su: &PgPool, hint: &str) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let owner = seed_human(su, workspace, "owner").await;
    let admin = seed_human(su, workspace, "admin").await;
    let member = seed_human(su, workspace, "member").await;
    let guest = seed_human(su, workspace, "guest").await;
    let agent = seed_agent(su, workspace, owner.id).await;
    Fixture {
        workspace,
        owner,
        admin,
        member,
        guest,
        agent,
    }
}

async fn agent_bearer(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{workspace}.{secret}");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write']::text[], 'settings-conformance')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

fn settings_url(base: &str, workspace: Uuid) -> String {
    format!("{base}/v1/workspaces/{workspace}/settings")
}

async fn get_settings(http: &reqwest::Client, url: &str, token: &str) -> reqwest::Response {
    http.get(url)
        .bearer_auth(token)
        .send()
        .await
        .expect("GET settings")
}

async fn patch_settings(
    http: &reqwest::Client,
    url: &str,
    token: &str,
    body: &Value,
) -> reqwest::Response {
    http.patch(url)
        .bearer_auth(token)
        .json(body)
        .send()
        .await
        .expect("PATCH settings")
}

async fn get_identity(http: &reqwest::Client, base: &str, workspace: Uuid, token: &str) -> Value {
    let response = http
        .get(format!("{base}/v1/workspaces/{workspace}"))
        .bearer_auth(token)
        .send()
        .await
        .expect("GET workspace identity");
    assert_eq!(response.status(), 200, "identity GET");
    response.json().await.expect("identity body")
}

async fn stored_settings(su: &PgPool, workspace: Uuid) -> Value {
    sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("read stored settings")
}

async fn write_settings_sql(su: &PgPool, workspace: Uuid, settings: Value) {
    sqlx::query("UPDATE workspace SET settings = $2 WHERE id = $1")
        .bind(workspace)
        .bind(settings)
        .execute(su)
        .await
        .expect("seed settings via SQL");
}

async fn audit_count(su: &PgPool, workspace: Uuid, action: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(workspace)
    .bind(action)
    .fetch_one(su)
    .await
    .expect("count audit rows")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn member_and_guest_are_forbidden_on_get_and_patch() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "roles").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let url = settings_url(&base, fixture.workspace);
    for email in [&fixture.member.email, &fixture.guest.email] {
        let token = login(&http, &base, fixture.workspace, email).await;
        let got = get_settings(&http, &url, &token).await;
        assert_eq!(got.status(), 403, "GET as {email}");
        let patched = patch_settings(
            &http,
            &url,
            &token,
            &json!({"allowed_agent_models": ["hermes-agent"]}),
        )
        .await;
        assert_eq!(patched.status(), 403, "PATCH as {email}");
        let labels = patch_settings(
            &http,
            &url,
            &token,
            &json!({"role_labels": {"owner": "마스터"}}),
        )
        .await;
        assert_eq!(labels.status(), 403, "role_labels PATCH as {email}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn agent_bearer_is_forbidden() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "agent").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = agent_bearer(&su, fixture.workspace, fixture.agent).await;
    let url = settings_url(&base, fixture.workspace);
    let got = get_settings(&http, &url, &token).await;
    assert_eq!(got.status(), 403, "agent GET must not reach the bag");
    let patched = patch_settings(
        &http,
        &url,
        &token,
        &json!({"allowed_agent_models": ["hermes-agent"]}),
    )
    .await;
    assert_eq!(patched.status(), 403, "agent PATCH must not write the bag");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn owner_and_admin_can_read_and_write() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "ops").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let url = settings_url(&base, fixture.workspace);
    for email in [&fixture.owner.email, &fixture.admin.email] {
        let token = login(&http, &base, fixture.workspace, email).await;
        let got = get_settings(&http, &url, &token).await;
        assert_eq!(got.status(), 200, "GET as {email}");
        let patched = patch_settings(
            &http,
            &url,
            &token,
            &json!({"allowed_agent_models": ["hermes-agent"]}),
        )
        .await;
        assert_eq!(patched.status(), 200, "PATCH as {email}");
        let body: Value = patched.json().await.expect("operator PATCH body");
        assert_eq!(body["allowed_agent_models"], json!(["hermes-agent"]));
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn foreign_workspace_is_rejected_and_rls_hides_settings() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let owner = seed(&su, "owner").await;
    let stranger = seed(&su, "stranger").await;
    write_settings_sql(
        &su,
        owner.workspace,
        json!({"allowed_agent_models": ["hermes-fast"]}),
    )
    .await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, stranger.workspace, &stranger.owner.email).await;
    let foreign = get_settings(&http, &settings_url(&base, owner.workspace), &token).await;
    assert_eq!(
        foreign.status(),
        403,
        "path workspace ≠ credential workspace"
    );
    let patched = patch_settings(
        &http,
        &settings_url(&base, owner.workspace),
        &token,
        &json!({"allowed_agent_models": ["hermes-agent"]}),
    )
    .await;
    assert_eq!(patched.status(), 403);

    let owner_workspace = owner.workspace;
    with_tenant_tx(&app, stranger.workspace, move |conn| {
        Box::pin(async move {
            let rows: Vec<Value> =
                sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
                    .bind(owner_workspace)
                    .fetch_all(&mut *conn)
                    .await?;
            assert!(
                rows.is_empty(),
                "foreign GUC must not see the owner's workspace.settings: {rows:?}"
            );
            Ok(())
        })
    })
    .await
    .expect("foreign tenant read");

    with_tenant_tx(&app, owner.workspace, move |conn| {
        Box::pin(async move {
            let settings: Value =
                sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
                    .bind(owner_workspace)
                    .fetch_one(&mut *conn)
                    .await?;
            assert_eq!(settings["allowed_agent_models"], json!(["hermes-fast"]));
            Ok(())
        })
    })
    .await
    .expect("owner tenant read");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn empty_workspace_get_returns_empty_object() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "empty").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let got = get_settings(&http, &settings_url(&base, fixture.workspace), &token).await;
    assert_eq!(got.status(), 200);
    let body: Value = got.json().await.expect("empty GET body");
    assert_eq!(body, json!({}));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn partial_merge_preserves_other_keys_and_null_deletes() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "merge").await;
    write_settings_sql(
        &su,
        fixture.workspace,
        json!({"role_labels": {"owner": "대표"}}),
    )
    .await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let url = settings_url(&base, fixture.workspace);

    let patched = patch_settings(
        &http,
        &url,
        &token,
        &json!({"allowed_agent_models": ["hermes-agent"]}),
    )
    .await;
    assert_eq!(patched.status(), 200);
    let body: Value = patched.json().await.expect("merge PATCH body");
    assert_eq!(body["allowed_agent_models"], json!(["hermes-agent"]));
    assert_eq!(body["role_labels"], json!({"owner": "대표"}));
    assert_eq!(
        stored_settings(&su, fixture.workspace).await["role_labels"],
        json!({"owner": "대표"}),
        "SQL-seeded key A must survive a PATCH of key B"
    );

    let deleted = patch_settings(&http, &url, &token, &json!({"allowed_agent_models": null})).await;
    assert_eq!(deleted.status(), 200);
    let body: Value = deleted.json().await.expect("null PATCH body");
    assert!(
        body.get("allowed_agent_models").is_none(),
        "null must delete the key: {body}"
    );
    assert_eq!(body["role_labels"], json!({"owner": "대표"}));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn unknown_key_is_rejected() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "unknown").await;
    write_settings_sql(
        &su,
        fixture.workspace,
        json!({"allowed_agent_models": ["keep"]}),
    )
    .await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let url = settings_url(&base, fixture.workspace);
    for body in [
        json!({"totally_unknown": true}),
        json!({"allowedAgentModels": ["hermes-agent"]}),
    ] {
        let patched = patch_settings(&http, &url, &token, &body).await;
        assert_eq!(patched.status(), 400, "unknown key must 400: {body}");
        let err: Value = patched.json().await.expect("error envelope");
        assert!(err["error"]["message"].is_string(), "{err}");
    }
    assert_eq!(
        stored_settings(&su, fixture.workspace).await["allowed_agent_models"],
        json!(["keep"]),
        "a refused PATCH must not mutate the bag"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn allowed_agent_models_shape_violations_are_rejected() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "shape").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let url = settings_url(&base, fixture.workspace);
    for body in [
        json!({"allowed_agent_models": "hermes-agent"}),
        json!({"allowed_agent_models": [1]}),
        json!({"allowed_agent_models": [null]}),
        json!({"allowed_agent_models": [{"id": "hermes-agent"}]}),
    ] {
        let patched = patch_settings(&http, &url, &token, &body).await;
        assert_eq!(patched.status(), 400, "shape violation must 400: {body}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn oversized_payload_is_rejected() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "limit").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let url = settings_url(&base, fixture.workspace);

    let too_many: Vec<String> = (0..33).map(|i| format!("model-{i}")).collect();
    let count = patch_settings(
        &http,
        &url,
        &token,
        &json!({"allowed_agent_models": too_many}),
    )
    .await;
    assert_eq!(count.status(), 400, "33 models must 400");

    let too_long = "m".repeat(65);
    let length = patch_settings(
        &http,
        &url,
        &token,
        &json!({"allowed_agent_models": [too_long]}),
    )
    .await;
    assert_eq!(length.status(), 400, "65-byte model id must 400");

    let huge = patch_settings(
        &http,
        &url,
        &token,
        &json!({"allowed_agent_models": ["ok"], "pad": "x".repeat(9_000)}),
    )
    .await;
    assert!(
        matches!(huge.status().as_u16(), 400 | 413),
        "oversize body must close with 400/413, got {}",
        huge.status()
    );
    let err: Value = huge.json().await.expect("closed error envelope");
    assert!(err["error"]["message"].is_string(), "{err}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn patch_writes_an_audit_row() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "audit").await;
    let before = audit_count(&su, fixture.workspace, "workspace_setting.updated").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let patched = patch_settings(
        &http,
        &settings_url(&base, fixture.workspace),
        &token,
        &json!({"allowed_agent_models": ["hermes-agent"]}),
    )
    .await;
    assert_eq!(patched.status(), 200);
    let after = audit_count(&su, fixture.workspace, "workspace_setting.updated").await;
    assert!(after > before, "PATCH must leave workspace_setting.updated");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn workspace_identity_get_still_omits_settings() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "identity").await;
    write_settings_sql(
        &su,
        fixture.workspace,
        json!({"allowed_agent_models": ["secret-to-members"]}),
    )
    .await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.member.email).await;
    let response = http
        .get(format!("{base}/v1/workspaces/{}", fixture.workspace))
        .bearer_auth(token)
        .send()
        .await
        .expect("GET workspace identity");
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.expect("identity body");
    assert!(
        body["workspace"].get("settings").is_none(),
        "GET /v1/workspaces/{{ws}} must not grow a settings field: {body}"
    );
    let encoded = body.to_string();
    assert!(
        !encoded.contains("allowed_agent_models") && !encoded.contains("secret-to-members"),
        "identity GET must not leak operator-only settings keys or their values: {encoded}"
    );
    assert_eq!(
        body["workspace"]["roleLabels"],
        json!({}),
        "absent role_labels projects as empty object, not a bag leak: {body}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn role_labels_patch_round_trips_to_member_identity() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "role-labels").await;
    write_settings_sql(
        &su,
        fixture.workspace,
        json!({"allowed_agent_models": ["hermes-agent"]}),
    )
    .await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let member = login(&http, &base, fixture.workspace, &fixture.member.email).await;
    let url = settings_url(&base, fixture.workspace);

    let patched = patch_settings(
        &http,
        &url,
        &owner,
        &json!({"role_labels": {"owner": "마스터", "admin": "운영"}}),
    )
    .await;
    assert_eq!(patched.status(), 200, "operator role_labels PATCH must 200");
    let bag: Value = patched.json().await.expect("operator PATCH body");
    assert_eq!(
        bag["role_labels"],
        json!({"owner": "마스터", "admin": "운영"})
    );
    assert_eq!(
        bag["allowed_agent_models"],
        json!(["hermes-agent"]),
        "top-level merge must keep the other key"
    );

    let identity = get_identity(&http, &base, fixture.workspace, &member).await;
    assert!(
        identity["workspace"].get("settings").is_none(),
        "derived roleLabels must not grow a settings bag: {identity}"
    );
    assert_eq!(
        identity["workspace"]["roleLabels"],
        json!({"owner": "마스터", "admin": "운영"})
    );
    let encoded = identity.to_string();
    assert!(
        !encoded.contains("allowed_agent_models") && !encoded.contains("hermes-agent"),
        "identity GET must not leak the sibling settings key: {encoded}"
    );

    let replaced = patch_settings(
        &http,
        &url,
        &owner,
        &json!({"role_labels": {"owner": "마스터"}}),
    )
    .await;
    assert_eq!(replaced.status(), 200);
    let replaced_bag: Value = replaced.json().await.expect("replace body");
    assert_eq!(replaced_bag["role_labels"], json!({"owner": "마스터"}));
    assert!(
        replaced_bag["role_labels"].get("admin").is_none(),
        "object replace drops omitted role keys: {replaced_bag}"
    );
    let after_replace = get_identity(&http, &base, fixture.workspace, &member).await;
    assert_eq!(
        after_replace["workspace"]["roleLabels"],
        json!({"owner": "마스터"})
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn role_labels_shape_violations_are_rejected() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "role-shape").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let url = settings_url(&base, fixture.workspace);
    let too_long = "가".repeat(17);
    assert!(too_long.len() > 48, "49-byte+ UTF-8 fixture");
    for body in [
        json!({"role_labels": {"hermes": "봇"}}),
        json!({"role_labels": {"owner": ""}}),
        json!({"role_labels": {"owner": "   "}}),
        json!({"role_labels": {"owner": too_long}}),
        json!({"role_labels": {"owner": 1}}),
        json!({"role_labels": ["owner"]}),
        json!({"role_labels": "owner"}),
    ] {
        let patched = patch_settings(&http, &url, &token, &body).await;
        assert_eq!(patched.status(), 400, "shape violation must 400: {body}");
        assert_eq!(
            stored_settings(&su, fixture.workspace).await,
            json!({}),
            "a refused role_labels PATCH must not mutate the bag"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn role_labels_null_restores_empty_identity_projection() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "role-null").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let member = login(&http, &base, fixture.workspace, &fixture.member.email).await;
    let url = settings_url(&base, fixture.workspace);

    let patched = patch_settings(
        &http,
        &url,
        &owner,
        &json!({"role_labels": {"guest": "손님"}}),
    )
    .await;
    assert_eq!(patched.status(), 200);
    assert_eq!(
        get_identity(&http, &base, fixture.workspace, &member).await["workspace"]["roleLabels"],
        json!({"guest": "손님"})
    );

    let deleted = patch_settings(&http, &url, &owner, &json!({"role_labels": null})).await;
    assert_eq!(deleted.status(), 200);
    let bag: Value = deleted.json().await.expect("null PATCH body");
    assert!(
        bag.get("role_labels").is_none(),
        "null must delete the key: {bag}"
    );
    assert_eq!(
        get_identity(&http, &base, fixture.workspace, &member).await["workspace"]["roleLabels"],
        json!({}),
        "deleted key restores the empty member projection"
    );
}

/// Domain-layer lock proof: A's `FOR UPDATE` read keeps B's `FOR UPDATE` unread
/// until A commits. HTTP cannot show this — a request is committed when it
/// answers. Drop the lock and B finishes during the short wait.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn for_update_read_blocks_a_second_for_update() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "for-update").await;
    let workspace = fixture.workspace;

    let mut tx_a = app.begin().await.expect("begin A");
    rebind_tenant_guc(&mut tx_a, workspace)
        .await
        .expect("bind A's tenant GUC");
    sqlx::query("SET LOCAL lock_timeout = '30s'")
        .execute(&mut *tx_a)
        .await
        .expect("arm A's hang guard");
    let held = read_workspace_settings_for_update(&mut tx_a, workspace)
        .await
        .expect("A takes the row");
    assert!(held.is_some(), "A must see the workspace row");

    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
    let app_b = app.clone();
    let b = tokio::spawn(async move {
        let mut tx_b = app_b.begin().await.expect("begin B");
        rebind_tenant_guc(&mut tx_b, workspace)
            .await
            .expect("bind B's tenant GUC");
        sqlx::query("SET LOCAL lock_timeout = '30s'")
            .execute(&mut *tx_b)
            .await
            .expect("arm B's hang guard");
        let _ = ready_tx.send(());
        let settings = read_workspace_settings_for_update(&mut tx_b, workspace).await;
        tx_b.commit().await.expect("commit B");
        settings
    });

    ready_rx.await.expect("B reached the for-update");
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        !b.is_finished(),
        "B's for-update must still be blocked while A holds the row"
    );

    tx_a.commit().await.expect("commit A");
    let settings = tokio::time::timeout(Duration::from_secs(5), b)
        .await
        .expect("B must finish after A commits")
        .expect("B task")
        .expect("B for-update");
    assert!(settings.is_some(), "B must see the workspace row after A");
}

/// ADR-0174 증보 2026-11-30 W1·W2 (#6647): member, guest, and agent writes to
/// `default_appearance` are 403 with zero DB/audit writes; owner and admin succeed with 200.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn default_appearance_write_permissions_and_audit() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "da-perms").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let url = settings_url(&base, fixture.workspace);
    let audit_before = audit_count(&su, fixture.workspace, "workspace_setting.updated").await;

    // Negative controls: member, guest, and agent are all refused (403) with zero writes.
    for email in [&fixture.member.email, &fixture.guest.email] {
        let token = login(&http, &base, fixture.workspace, email).await;
        let res = patch_settings(
            &http,
            &url,
            &token,
            &json!({"default_appearance": {"theme": "graphite"}}),
        )
        .await;
        assert_eq!(res.status(), 403, "default_appearance PATCH as {email}");
    }
    let agent_token = agent_bearer(&su, fixture.workspace, fixture.agent).await;
    let agent_res = patch_settings(
        &http,
        &url,
        &agent_token,
        &json!({"default_appearance": {"theme": "graphite"}}),
    )
    .await;
    assert_eq!(agent_res.status(), 403, "default_appearance PATCH as agent");
    assert_eq!(
        stored_settings(&su, fixture.workspace).await,
        json!({}),
        "refused writes must leave workspace.settings untouched"
    );
    assert_eq!(
        audit_count(&su, fixture.workspace, "workspace_setting.updated").await,
        audit_before,
        "refused writes must leave zero audit rows"
    );

    // Positive controls: owner and admin succeed with 200 and audit the write.
    let owner_token = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let owner_res = patch_settings(
        &http,
        &url,
        &owner_token,
        &json!({
            "default_appearance": {
                "theme": "graphite",
                "accent": "seongun",
                "wallpaper": "saebyeok"
            }
        }),
    )
    .await;
    assert_eq!(owner_res.status(), 200, "owner PATCH must 200");
    let owner_bag: Value = owner_res.json().await.expect("owner PATCH body");
    assert_eq!(
        owner_bag["default_appearance"],
        json!({
            "theme": "graphite",
            "accent": "seongun",
            "wallpaper": "saebyeok"
        })
    );

    let admin_token = login(&http, &base, fixture.workspace, &fixture.admin.email).await;
    let admin_res = patch_settings(
        &http,
        &url,
        &admin_token,
        &json!({"default_appearance": {"theme": "catalog:nord"}}),
    )
    .await;
    assert_eq!(admin_res.status(), 200, "admin PATCH must 200");
    let admin_bag: Value = admin_res.json().await.expect("admin PATCH body");
    assert_eq!(
        admin_bag["default_appearance"],
        json!({"theme": "catalog:nord"}),
        "whole-object replace drops omitted fields"
    );
    assert_eq!(
        audit_count(&su, fixture.workspace, "workspace_setting.updated").await,
        audit_before + 2
    );
}

/// ADR-0174 W Acceptance #2 · #3 · #8 · #11 (#6647): out-of-vocabulary samples (8 categories),
/// theme files, and two-stop gradients are all 400 with zero writes; 64-char ids and unknown
/// syntax-valid catalog ids succeed with 200.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn default_appearance_rejects_invalid_values_with_zero_writes_and_accepts_syntax_bounds() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "da-valid").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let url = settings_url(&base, fixture.workspace);
    let audit_before = audit_count(&su, fixture.workspace, "workspace_setting.updated").await;

    let plain_65 = "a".repeat(65);
    let catalog_65 = format!("catalog:{}", "b".repeat(57));
    for refused in [
        // 1) color scheme
        json!({"default_appearance": {"scheme": "dark"}}),
        // 2) font
        json!({"default_appearance": {"fontSans": "Inter"}}),
        // 3) unknown key
        json!({"default_appearance": {"theme": "dawnsky", "density": "compact"}}),
        // 4) user: reference
        json!({"default_appearance": {"theme": "user:team-custom"}}),
        // 5) #RRGGBB
        json!({"default_appearance": {"accent": "#336699"}}),
        // 6) photo kind (object, string kind, and attachment ref)
        json!({"default_appearance": {"wallpaper": {"kind": "image", "rev": 1}}}),
        json!({"default_appearance": {"wallpaper": {"kind": "photo", "file": "bg-1.jpg"}}}),
        json!({"default_appearance": {"wallpaper": "image"}}),
        json!({"default_appearance": {"wallpaper": "photo"}}),
        json!({"default_appearance": {"wallpaper": "attachment:00000000-0000-0000-0000-000000000001"}}),
        // 7) URL shape
        json!({"default_appearance": {"wallpaper": "https://example.com/bg.png"}}),
        json!({"default_appearance": {"theme": "data:text/css,body{}"}}),
        // 8) 65-char id
        json!({"default_appearance": {"theme": plain_65}}),
        json!({"default_appearance": {"theme": catalog_65}}),
        json!({"default_appearance": {"accent": plain_65}}),
        json!({"default_appearance": {"wallpaper": plain_65}}),
        // Theme file object
        json!({"default_appearance": {"v": 1, "name": "Team", "colors": {"surface": "#111111"}}}),
        json!({"default_appearance": {"theme": {"v": 1, "name": "Team", "colors": {"surface": "#111111"}}}}),
        // Two-stop gradient with direction
        json!({"default_appearance": {"wallpaper": "linear:#112233:#445566:right"}}),
        json!({"default_appearance": {"wallpaper": "linear:#112233:#445566:down"}}),
        json!({"default_appearance": {"accent": "linear:#112233:#445566:right"}}),
        json!({"default_appearance": {"wallpaper": {"colors": ["#112233", "#445566"], "direction": "right"}}}),
    ] {
        let res = patch_settings(&http, &url, &owner, &refused).await;
        assert_eq!(res.status(), 400, "invalid payload must 400: {refused}");
        assert_eq!(
            stored_settings(&su, fixture.workspace).await,
            json!({}),
            "refused payload must write 0 rows: {refused}"
        );
    }
    assert_eq!(
        audit_count(&su, fixture.workspace, "workspace_setting.updated").await,
        audit_before,
        "refused payloads must write 0 audit rows"
    );

    // Exact 64-char ids pass.
    let plain_64 = "a".repeat(64);
    let catalog_64 = format!("catalog:{}", "b".repeat(56));
    let at_limit = patch_settings(
        &http,
        &url,
        &owner,
        &json!({
            "default_appearance": {
                "theme": catalog_64,
                "accent": plain_64,
                "wallpaper": plain_64
            }
        }),
    )
    .await;
    assert_eq!(at_limit.status(), 200, "64-char ids must 200");

    // Server validates syntax only: an id absent from the current catalog persists.
    let unknown_catalog = patch_settings(
        &http,
        &url,
        &owner,
        &json!({"default_appearance": {"theme": "catalog:not-in-catalog-2027"}}),
    )
    .await;
    assert_eq!(
        unknown_catalog.status(),
        200,
        "syntax-valid unknown catalog id must 200"
    );
    assert_eq!(
        stored_settings(&su, fixture.workspace).await["default_appearance"],
        json!({"theme": "catalog:not-in-catalog-2027"})
    );
}

/// ADR-0174 W2 Acceptance #4 (#6647): member and guest identity responses project
/// `defaultAppearance`, leak zero sibling bag keys, and omit `defaultAppearance` when cleared.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn default_appearance_projects_to_members_and_guests_and_omits_when_cleared() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "da-proj").await;
    write_settings_sql(
        &su,
        fixture.workspace,
        json!({"allowed_agent_models": ["secret-to-members"]}),
    )
    .await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fixture.workspace, &fixture.owner.email).await;
    let member = login(&http, &base, fixture.workspace, &fixture.member.email).await;
    let guest = login(&http, &base, fixture.workspace, &fixture.guest.email).await;
    let url = settings_url(&base, fixture.workspace);

    // Absent before set (both member and guest).
    for token in [&member, &guest] {
        let identity = get_identity(&http, &base, fixture.workspace, token).await;
        assert!(
            identity["workspace"].get("defaultAppearance").is_none(),
            "unset defaultAppearance must be omitted: {identity}"
        );
        assert!(identity["workspace"].get("settings").is_none());
        let encoded = identity.to_string();
        assert!(
            !encoded.contains("allowed_agent_models") && !encoded.contains("secret-to-members"),
            "identity GET must not leak other bag keys: {encoded}"
        );
    }

    // Set default_appearance; both member and guest read the projection without sibling keys.
    let set = patch_settings(
        &http,
        &url,
        &owner,
        &json!({
            "default_appearance": {
                "theme": "catalog:future-theme-2027",
                "accent": "seongun",
                "wallpaper": "saebyeok"
            }
        }),
    )
    .await;
    assert_eq!(set.status(), 200);
    for token in [&member, &guest] {
        let identity = get_identity(&http, &base, fixture.workspace, token).await;
        assert_eq!(
            identity["workspace"]["defaultAppearance"],
            json!({
                "theme": "catalog:future-theme-2027",
                "accent": "seongun",
                "wallpaper": "saebyeok"
            })
        );
        assert!(identity["workspace"].get("settings").is_none());
        let encoded = identity.to_string();
        assert!(
            !encoded.contains("allowed_agent_models") && !encoded.contains("secret-to-members"),
            "identity GET must not leak other bag keys: {encoded}"
        );
    }

    // Clear with `null`: key disappears from member and guest responses while sibling key stays.
    let cleared_null =
        patch_settings(&http, &url, &owner, &json!({"default_appearance": null})).await;
    assert_eq!(cleared_null.status(), 200);
    for token in [&member, &guest] {
        let identity = get_identity(&http, &base, fixture.workspace, token).await;
        assert!(
            identity["workspace"].get("defaultAppearance").is_none(),
            "cleared defaultAppearance must be omitted: {identity}"
        );
    }
    assert_eq!(
        stored_settings(&su, fixture.workspace).await["allowed_agent_models"],
        json!(["secret-to-members"])
    );

    // Clear with `{}`: key also disappears.
    let reset = patch_settings(
        &http,
        &url,
        &owner,
        &json!({"default_appearance": {"theme": "dawnsky"}}),
    )
    .await;
    assert_eq!(reset.status(), 200);
    let cleared_empty =
        patch_settings(&http, &url, &owner, &json!({"default_appearance": {}})).await;
    assert_eq!(cleared_empty.status(), 200);
    let after_empty = get_identity(&http, &base, fixture.workspace, &member).await;
    assert!(
        after_empty["workspace"].get("defaultAppearance").is_none(),
        "empty default_appearance must omit the projection key: {after_empty}"
    );
}

/// ADR-0174 W Acceptance #9 (#6647): under another workspace's tenant context, RLS returns 0 rows
/// for `default_appearance` and `read_workspace_for_active_member`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn default_appearance_rls_isolates_foreign_workspace_to_zero_rows() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let owner = seed(&su, "da-rls-a").await;
    let stranger = seed(&su, "da-rls-b").await;
    write_settings_sql(
        &su,
        owner.workspace,
        json!({"default_appearance": {"theme": "catalog:nord", "accent": "seongun"}}),
    )
    .await;

    // HTTP cross-workspace attempts are 403.
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let stranger_token = login(&http, &base, stranger.workspace, &stranger.owner.email).await;
    let foreign_get = http
        .get(format!("{base}/v1/workspaces/{}", owner.workspace))
        .bearer_auth(&stranger_token)
        .send()
        .await
        .expect("foreign identity GET");
    assert_eq!(foreign_get.status(), 403);
    let foreign_patch = patch_settings(
        &http,
        &settings_url(&base, owner.workspace),
        &stranger_token,
        &json!({"default_appearance": {"theme": "graphite"}}),
    )
    .await;
    assert_eq!(foreign_patch.status(), 403);

    // Direct DB under stranger tenant GUC: 0 rows.
    let owner_ws = owner.workspace;
    let owner_member_id = owner.member.id;
    with_tenant_tx(&app, stranger.workspace, move |conn| {
        Box::pin(async move {
            let rows: Vec<Option<Value>> = sqlx::query_scalar(
                "SELECT settings->'default_appearance' FROM workspace WHERE id = $1",
            )
            .bind(owner_ws)
            .fetch_all(&mut *conn)
            .await?;
            assert!(
                rows.is_empty(),
                "foreign tenant GUC must see 0 rows: {rows:?}"
            );
            let identity =
                read_workspace_for_active_member(&mut *conn, owner_ws, owner_member_id).await?;
            assert_eq!(
                identity,
                WorkspaceRead::NotFound,
                "foreign tenant GUC must not see owner workspace identity"
            );
            Ok(())
        })
    })
    .await
    .expect("foreign tenant read");

    // Positive control under owner tenant GUC: row and projection are visible.
    with_tenant_tx(&app, owner.workspace, move |conn| {
        Box::pin(async move {
            let identity =
                read_workspace_for_active_member(&mut *conn, owner_ws, owner_member_id).await?;
            match identity {
                WorkspaceRead::Found(ws) => assert_eq!(
                    ws.default_appearance,
                    Some(json!({"theme": "catalog:nord", "accent": "seongun"}))
                ),
                other => panic!("expected owner workspace identity, got {other:?}"),
            }
            Ok(())
        })
    })
    .await
    .expect("owner tenant read");
}
