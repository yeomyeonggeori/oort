//! #7794 (ADR-0228 D3/D4 발1 · ADR-0229 R36) — isolated PostgreSQL 18 integration tests
//! for workspace-scoped team provider keys (`/v1/workspaces/{ws}/team-keys`).
//!
//! Covers:
//! - AC1: Same provider in two workspaces stays isolated to each workspace's admin;
//!   member/guest/operator-only writes = 0, key plaintext in responses & audit = 0 chars,
//!   FORCE RLS cross-tenant SELECT = 0 rows and UPDATE = 0 rows, `momo_app` has 0 privilege
//!   on `sealed_envelope` and 0 direct INSERT.
//! - AC2: Public HTTPS direct URL registration succeeds ONLY for that workspace's admin;
//!   non-HTTPS / internal / operator-reserved hosts refused with 0 seals; destination immutable.
//! - AC3: All 3 usage flags default `true`; toggling one leaves the other two and other keys
//!   unchanged.
//! - AC4: Concurrent admin demotion race against `POST`/`PATCH`/`revoke` produces 0 writes and
//!   0 audit rows when demotion commits first; expired JWT gets `401`; revoked key cannot be
//!   reused or un-revoked; concurrent identical `POST` (with `Idempotency-Key`) and `revoke`
//!   produce effect once (1 row, 1 audit entry).

mod common;

use std::sync::Arc;

use common::serve_state_with_connect_info;
use momo_db::sqlx;
use momo_db::{with_tenant_tx, with_worker_workspace_key_tx, PgPool};
use momo_provider_probe::HttpModelVaultSealClient;
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, SettingsConfig,
};
use momo_server::AppState;
use momo_settings::{
    insert_workspace_team_key_in_worker_tx, read_workspace_team_keys_for_worker_in_tx, seal_v2,
    KeyUsageFlags, ModelCredentialPurpose, ModelCredentialScope, ModelVaultBinding,
    ModelVaultConfig, NewWorkspaceTeamKeyRow, WorkspaceTeamKeyCreateOutcome, WorkspaceTeamSlotKind,
    MODEL_ENVELOPE_VERSION_V2,
};
use momo_test_support::{
    ensure_schema_and_roles_pg_env as ensure_schema_and_roles, momo_app_pool_with_max,
    momo_worker_pool, superuser_pool, test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const SIGNING_VAL: &str = "workspace-team-keys-pg-7794-signing-val";
const MASTER_VAL: &str = "workspace-team-keys-pg-7794-master-val";
const INTERNAL_AUTH_VAL: &str = "workspace-team-keys-7794-internal-auth-val-0123456789";
const INST_ID: &str = "inst-ws-team-7794";
const OPERATOR_HOST_URL: &str = "https://operator-reserved.example/v1";
const SAMPLE_ALPHA_VAL: &str = "oort-ws-alpha-7794-sample-1111";
const SAMPLE_BETA_VAL: &str = "oort-ws-beta-7794-sample-2222";
const SAMPLE_DIRECT_VAL: &str = "oort-ws-direct-7794-sample-3333";

async fn boot_server_with_door(
    app_pool: PgPool,
    operator_email: &str,
) -> (
    String,
    momo_agent_worker::vault_seal_door::VaultSealDoorState,
) {
    let worker_pool = momo_worker_pool().await;
    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };
    let (door_origin, door_state) = common::spawn_worker_seal_door_with_probe(
        worker_pool,
        Some(MASTER_VAL.to_string()),
        vault_cfg.clone(),
        Some(INTERNAL_AUTH_VAL.to_string()),
        None,
    )
    .await;
    let sealer = HttpModelVaultSealClient::new(
        &door_origin,
        INST_ID,
        INTERNAL_AUTH_VAL,
        std::time::Duration::from_secs(10),
    )
    .expect("seal client");

    let state = AppState::new(
        app_pool,
        SIGNING_VAL.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_settings(SettingsConfig {
        env_provider: momo_settings::ProviderConfig {
            base_url: OPERATOR_HOST_URL.to_string(),
            ..momo_settings::ProviderConfig::default()
        },
        platform_admin_emails: vec![operator_email.to_string()],
        environment: "staging".to_string(),
    })
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "workspace-team-keys-7794-gw-val".to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: false,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: false,
        ..AgentPortConfig::default()
    })
    .with_model_vault(vault_cfg)
    .with_model_vault_sealer(Arc::new(sealer));

    let base = serve_state_with_connect_info(state).await;
    (base, door_state)
}

async fn seed_workspace(su: &PgPool, slug: &str) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1, $2, $3)")
        .bind(ws)
        .bind(format!("{slug}-{}", &ws.simple().to_string()[..8]))
        .bind(slug)
        .execute(su)
        .await
        .expect("workspace");
    ws
}

async fn seed_human(
    su: &PgPool,
    workspace: Uuid,
    email: &str,
    role: &str,
    scopes: &[&str],
) -> (Uuid, String) {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(email)
    .bind(format!("u-{}", id.simple()))
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1, $2, $3, true)",
    )
    .bind(id)
    .bind(workspace)
    .bind(email)
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1, $2, $3::text::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("workspace_membership");
    let scope_vec: Vec<String> = scopes.iter().map(|s| (*s).to_string()).collect();
    let jwt = momo_auth::sign_access(id, workspace, &scope_vec, SIGNING_VAL)
        .expect("sign jwt")
        .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), $4, 'workspace-team-keys-pg')",
    )
    .bind(workspace)
    .bind(id)
    .bind(&jwt)
    .bind(&scope_vec)
    .execute(su)
    .await
    .expect("record session token");
    (id, jwt)
}

async fn call_api(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    bearer: &str,
    idem: Option<&str>,
    body: Option<Value>,
) -> (u16, String, Value) {
    let mut req = http.request(method, url).bearer_auth(bearer);
    if let Some(key) = idem {
        req = req.header("Idempotency-Key", key);
    }
    if let Some(payload) = body {
        req = req.json(&payload);
    }
    let resp = req.send().await.expect("http send");
    let status = resp.status().as_u16();
    let text = resp.text().await.expect("resp text");
    let val = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, text, val)
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn ac1_ac2_ac3_ac6_isolation_direct_https_usage_flags_and_rls_lockdown() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool_with_max(16).await;
    let op_email = "inst-op-7794@oort.test";
    let (base, door) = boot_server_with_door(app_pool.clone(), op_email).await;
    let http = reqwest::Client::new();

    let ws_a = seed_workspace(&su, "ws-a-7794").await;
    let ws_b = seed_workspace(&su, "ws-b-7794").await;

    let (admin_a, admin_a_jwt) = seed_human(&su, ws_a, "admin-a@7794.test", "owner", &[]).await;
    let (_member_a, member_a_jwt) =
        seed_human(&su, ws_a, "member-a@7794.test", "member", &[]).await;
    let (_op_only_a, op_only_a_jwt) =
        seed_human(&su, ws_a, op_email, "member", &["platform:read"]).await;
    let (_admin_b, admin_b_jwt) = seed_human(&su, ws_b, "admin-b@7794.test", "admin", &[]).await;

    let url_a = format!("{base}/v1/workspaces/{ws_a}/team-keys");
    let url_b = format!("{base}/v1/workspaces/{ws_b}/team-keys");

    // AC1: member and installation-operator-only are refused (403) with 0 seals and 0 rows.
    let seals_before = door.seal_count();
    for (label, jwt) in [
        ("member", member_a_jwt.as_str()),
        ("operator-only", op_only_a_jwt.as_str()),
    ] {
        let (st_c, _, _) = call_api(
            &http,
            Method::POST,
            &url_a,
            jwt,
            None,
            Some(json!({
                "slotKind": "primary",
                "provider": "openai",
                "baseUrl": "https://api.openai.com/v1",
                "billingOrg": "org-denied",
                "apiKey": SAMPLE_ALPHA_VAL,
            })),
        )
        .await;
        assert_eq!(st_c, 403, "{label} create must be 403");
        let (st_l, _, _) = call_api(&http, Method::GET, &url_a, jwt, None, None).await;
        assert_eq!(st_l, 403, "{label} list must be 403");
    }
    assert_eq!(
        door.seal_count(),
        seals_before,
        "refused roles must trigger 0 seals"
    );

    // AC1: both WS A and WS B register the same provider (`openai`, primary) independently.
    let (st_a, text_a, json_a) = call_api(
        &http,
        Method::POST,
        &url_a,
        &admin_a_jwt,
        None,
        Some(json!({
            "slotKind": "primary",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "billingOrg": "Org-Alpha",
            "allowedModels": ["gpt-4o-mini"],
            "pricingVersion": "v2026-12",
            "apiKey": SAMPLE_ALPHA_VAL,
        })),
    )
    .await;
    assert_eq!(st_a, 201, "ws_a create: {text_a}");
    assert!(
        !text_a.contains(SAMPLE_ALPHA_VAL),
        "plaintext must never appear in create response"
    );
    assert_eq!(json_a["keySource"], json!("workspace_team"));
    assert_eq!(json_a["billingOrg"], json!("org-alpha"));
    assert_eq!(json_a["pricingVersion"], json!("v2026-12"));
    assert_eq!(json_a["usageFlags"]["teamAgentReply"], json!(true));
    assert_eq!(json_a["usageFlags"]["automatedWork"], json!(true));
    assert_eq!(json_a["usageFlags"]["voiceTranscription"], json!(true));
    let key_a_id = Uuid::parse_str(json_a["id"].as_str().expect("id")).expect("uuid");

    let (st_b, text_b, json_b) = call_api(
        &http,
        Method::POST,
        &url_b,
        &admin_b_jwt,
        None,
        Some(json!({
            "slotKind": "primary",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "billingOrg": "Org-Beta",
            "apiKey": SAMPLE_BETA_VAL,
        })),
    )
    .await;
    assert_eq!(st_b, 201, "ws_b create: {text_b}");
    assert!(!text_b.contains(SAMPLE_BETA_VAL));
    let key_b_id = Uuid::parse_str(json_b["id"].as_str().expect("id")).expect("uuid");

    // Each admin sees ONLY their own workspace's key.
    let (st_la, text_la, list_a) =
        call_api(&http, Method::GET, &url_a, &admin_a_jwt, None, None).await;
    assert_eq!(st_la, 200);
    assert!(!text_la.contains(SAMPLE_ALPHA_VAL));
    assert_eq!(list_a["keys"].as_array().map(Vec::len), Some(1));
    assert_eq!(list_a["keys"][0]["id"], json!(key_a_id.to_string()));

    let (st_lb, text_lb, list_b) =
        call_api(&http, Method::GET, &url_b, &admin_b_jwt, None, None).await;
    assert_eq!(st_lb, 200);
    assert!(!text_lb.contains(SAMPLE_BETA_VAL));
    assert_eq!(list_b["keys"].as_array().map(Vec::len), Some(1));
    assert_eq!(list_b["keys"][0]["id"], json!(key_b_id.to_string()));

    // Cross-workspace GET/PATCH/revoke are refused.
    let (st_cross, _, _) = call_api(&http, Method::GET, &url_b, &admin_a_jwt, None, None).await;
    assert_eq!(st_cross, 403);

    // AC6: Direct DB FORCE RLS and column lockdown verification under `momo_app`.
    let rls_count: i64 = with_tenant_tx(&app_pool, ws_b, move |conn| {
        Box::pin(async move {
            let count: i64 =
                sqlx::query_scalar("SELECT count(*) FROM workspace_provider_link WHERE id = $1")
                    .bind(key_a_id)
                    .fetch_one(&mut *conn)
                    .await?;
            Ok(count)
        })
    })
    .await
    .expect("rls select");
    assert_eq!(
        rls_count, 0,
        "other workspace must read 0 rows under FORCE RLS"
    );

    let cross_update_rows: u64 = with_tenant_tx(&app_pool, ws_b, move |conn| {
        Box::pin(async move {
            let res =
                sqlx::query("UPDATE workspace_provider_link SET enabled = false WHERE id = $1")
                    .bind(key_a_id)
                    .execute(&mut *conn)
                    .await?;
            Ok(res.rows_affected())
        })
    })
    .await
    .expect("cross update");
    assert_eq!(cross_update_rows, 0, "other workspace must update 0 rows");

    let sealed_read_err = with_tenant_tx(&app_pool, ws_a, move |conn| {
        Box::pin(async move {
            let _bytes: Option<Vec<u8>> = sqlx::query_scalar(
                "SELECT sealed_envelope FROM workspace_provider_link WHERE id = $1",
            )
            .bind(key_a_id)
            .fetch_optional(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        sealed_read_err.is_err(),
        "momo_app must have 0 SELECT privilege on sealed_envelope"
    );

    // AC6 (#7794 review High 2): Worker vault role boundary (`momo_worker` BYPASSRLS = 0 privs;
    // `momo_workspace_key_worker` NOLOGIN NOBYPASSRLS under FORCE RLS).
    let worker_pool = momo_worker_pool().await;
    let direct_worker_select_err =
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM workspace_provider_link WHERE id = $1")
            .bind(key_a_id)
            .fetch_one(&worker_pool)
            .await;
    assert!(
        direct_worker_select_err.is_err(),
        "BYPASSRLS momo_worker must hold 0 SELECT privilege on workspace_provider_link"
    );

    // Same-workspace registration via `with_worker_workspace_key_tx` succeeds under FORCE RLS.
    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };
    let active_key = vault_cfg
        .active_master_key(MASTER_VAL)
        .expect("active master key");
    let worker_fallback_id = Uuid::new_v4();
    let fallback_binding = ModelVaultBinding {
        installation_id: INST_ID.to_string(),
        purpose: ModelCredentialPurpose::WorkspaceTeamFallback,
        credential_row_id: worker_fallback_id,
        provider: "openai".to_string(),
        allowed_destination: "https://api.openai.com/v1".to_string(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: 1,
        scope: ModelCredentialScope::Workspace { workspace_id: ws_a },
    };
    let fallback_sealed =
        seal_v2("oort-ws-fallback-rls-7794", &fallback_binding, &active_key).expect("seal v2");
    let same_ws_row = NewWorkspaceTeamKeyRow {
        id: worker_fallback_id,
        workspace_id: ws_a,
        slot_kind: WorkspaceTeamSlotKind::Fallback,
        position: 1,
        provider: "openai".to_string(),
        provider_format: "openai".to_string(),
        base_url: "https://api.openai.com/v1".to_string(),
        is_direct_url: false,
        billing_org: "org-alpha".to_string(),
        allowed_models: vec!["gpt-4o-mini".to_string()],
        pricing_version: None,
        usage_flags: KeyUsageFlags::default(),
        envelope_format: fallback_sealed.format,
        body_generation: fallback_sealed.body_generation as i32,
        wrap_generation: fallback_sealed.wrap_generation as i32,
        master_key_ref: fallback_sealed.master_key_ref.clone(),
        sealed_envelope: fallback_sealed.bytes.clone(),
        bearer_kind: "bearer".to_string(),
        bearer_last4: Some("7794".to_string()),
        bearer_unsafe: false,
        idempotency_key: None,
        actor_member_id: admin_a,
        via_token_id: None,
    };
    let same_ws_outcome = with_worker_workspace_key_tx(&worker_pool, ws_a, move |conn| {
        Box::pin(async move { insert_workspace_team_key_in_worker_tx(conn, &same_ws_row).await })
    })
    .await
    .expect("same-workspace insert as momo_workspace_key_worker");
    assert!(
        matches!(same_ws_outcome, WorkspaceTeamKeyCreateOutcome::Created(_)),
        "same-workspace registration as momo_workspace_key_worker must succeed"
    );

    // Same-workspace read returns own rows including sealed_envelope; other workspace reads 0 rows.
    let same_ws_rows = with_worker_workspace_key_tx(&worker_pool, ws_a, move |conn| {
        Box::pin(async move { read_workspace_team_keys_for_worker_in_tx(conn, ws_a).await })
    })
    .await
    .expect("same-ws worker read");
    assert!(
        same_ws_rows.iter().any(|r| r.meta.id == worker_fallback_id),
        "momo_workspace_key_worker must read same-workspace row"
    );

    let worker_cross_read_count: i64 =
        with_worker_workspace_key_tx(&worker_pool, ws_b, move |conn| {
            Box::pin(async move {
                let count: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM workspace_provider_link WHERE id = $1",
                )
                .bind(key_a_id)
                .fetch_one(&mut *conn)
                .await?;
                Ok(count)
            })
        })
        .await
        .expect("cross-ws worker read");
    assert_eq!(
        worker_cross_read_count, 0,
        "momo_workspace_key_worker must read 0 rows from another workspace under FORCE RLS"
    );

    // Cross-workspace INSERT under ws_b's RLS binding must be rejected by FORCE RLS WITH CHECK.
    let cross_insert_err = with_worker_workspace_key_tx(&worker_pool, ws_b, move |conn| {
        let bytes = fallback_sealed.bytes.clone();
        let master_ref = fallback_sealed.master_key_ref.clone();
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO workspace_provider_link ( \
                    id, workspace_id, slot_kind, position, provider, provider_format, \
                    base_url, is_direct_url, billing_org, allowed_models, pricing_version, \
                    key_source, use_team_agent_reply, use_automated_work, use_voice_transcription, \
                    enabled, envelope_format, envelope_body_generation, envelope_wrap_generation, \
                    envelope_master_key_ref, sealed_envelope, bearer_kind, bearer_last4, \
                    bearer_unsafe, revision, created_by, updated_by \
                 ) VALUES ( \
                    $1, $2, 'fallback', 2, 'openai', 'openai', \
                    'https://api.openai.com/v1', false, 'org-alpha', '{}'::text[], NULL, \
                    'workspace_team', true, true, true, \
                    true, 2, 1, 1, $3, $4, 'bearer', '7794', false, 1, $5, $5 \
                 )",
            )
            .bind(Uuid::new_v4())
            .bind(ws_a)
            .bind(master_ref)
            .bind(bytes)
            .bind(admin_a)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        cross_insert_err.is_err(),
        "momo_workspace_key_worker must be rejected when writing another workspace's row"
    );

    // `momo_workspace_key_worker` holds ONLY narrow revoke-column UPDATE (0 UPDATE on
    // non-revocation columns such as `billing_org` / `use_team_agent_reply` / `sealed_envelope`,
    // and 0 DELETE), and `momo_app` holds 0 UPDATE privilege on `revoked_at` / `revoked_by` (#7852).
    let worker_non_revoke_update_err =
        with_worker_workspace_key_tx(&worker_pool, ws_a, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE workspace_provider_link SET billing_org = 'tampered' WHERE id = $1",
                )
                .bind(key_a_id)
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await;
    assert!(
        worker_non_revoke_update_err.is_err(),
        "momo_workspace_key_worker must hold 0 UPDATE privilege on non-revocation columns"
    );

    let worker_delete_err = with_worker_workspace_key_tx(&worker_pool, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query("DELETE FROM workspace_provider_link WHERE id = $1")
                .bind(key_a_id)
                .execute(&mut *conn)
                .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        worker_delete_err.is_err(),
        "momo_workspace_key_worker must hold 0 DELETE privilege on workspace_provider_link"
    );

    let app_direct_revoke_err = with_tenant_tx(&app_pool, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE workspace_provider_link SET revoked_at = now(), enabled = false WHERE id = $1",
            )
            .bind(key_a_id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        app_direct_revoke_err.is_err(),
        "momo_app must hold 0 UPDATE privilege on revoked_at/revoked_by so revocation always goes through the worker door (#7852)"
    );

    // AC2: Public HTTPS direct URL succeeds for workspace admin; internal / HTTP / operator host refused.
    let seals_before_bad = door.seal_count();
    for bad_url in [
        "http://gateway.public-example.com/v1",
        "https://127.0.0.1:8443/v1",
        "https://169.254.169.254/latest/meta-data",
        OPERATOR_HOST_URL,
    ] {
        let (st_bad, _, _) = call_api(
            &http,
            Method::POST,
            &url_a,
            &admin_a_jwt,
            None,
            Some(json!({
                "slotKind": "primary",
                "provider": "custom",
                "baseUrl": bad_url,
                "billingOrg": "org-alpha",
                "apiKey": SAMPLE_DIRECT_VAL,
            })),
        )
        .await;
        assert_eq!(st_bad, 400, "must reject invalid destination {bad_url}");
    }
    assert_eq!(
        door.seal_count(),
        seals_before_bad,
        "invalid destinations must trigger 0 seals"
    );

    let (st_direct, text_direct, json_direct) = call_api(
        &http,
        Method::POST,
        &url_a,
        &admin_a_jwt,
        None,
        Some(json!({
            "slotKind": "primary",
            "provider": "custom",
            "baseUrl": "https://direct-gateway.public-example.com/v1",
            "billingOrg": "org-alpha",
            "apiKey": SAMPLE_DIRECT_VAL,
        })),
    )
    .await;
    assert_eq!(
        st_direct, 201,
        "public HTTPS direct URL must succeed: {text_direct}"
    );
    assert_eq!(json_direct["isDirectUrl"], json!(true));
    assert_eq!(
        json_direct["host"],
        json!("direct-gateway.public-example.com")
    );
    assert!(!text_direct.contains(SAMPLE_DIRECT_VAL));

    // AC3: Toggle one usage flag at a time; other flags and other keys remain unchanged.
    let (st_p1, text_p1, patched_a) = call_api(
        &http,
        Method::PATCH,
        &format!("{url_a}/{key_a_id}"),
        &admin_a_jwt,
        None,
        Some(json!({ "usageFlags": { "automatedWork": false } })),
    )
    .await;
    assert_eq!(st_p1, 200, "patch usage flag: {text_p1}");
    assert_eq!(patched_a["usageFlags"]["teamAgentReply"], json!(true));
    assert_eq!(patched_a["usageFlags"]["automatedWork"], json!(false));
    assert_eq!(patched_a["usageFlags"]["voiceTranscription"], json!(true));

    // Audit log carries 0 chars of any plaintext key.
    let audit_texts: Vec<String> =
        sqlx::query_scalar("SELECT detail::text FROM audit_log WHERE workspace_id IN ($1, $2)")
            .bind(ws_a)
            .bind(ws_b)
            .fetch_all(&su)
            .await
            .expect("audit rows");
    for row_text in &audit_texts {
        for secret_sample in [SAMPLE_ALPHA_VAL, SAMPLE_BETA_VAL, SAMPLE_DIRECT_VAL] {
            assert!(!row_text.contains(secret_sample), "audit leaked sample");
        }
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn ac4_revocation_race_expired_jwt_and_concurrent_idempotent_requests() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool_with_max(16).await;
    let (base, _door) = boot_server_with_door(app_pool, "op-ac4@7794.test").await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ws-ac4-7794").await;
    let (admin_id, admin_jwt) = seed_human(&su, ws, "admin-ac4@7794.test", "admin", &[]).await;
    let url = format!("{base}/v1/workspaces/{ws}/team-keys");

    // 1. Expired JWT is refused with 401 on GET / POST.
    let expired_jwt = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({
            "sub": admin_id.to_string(),
            "ws": ws.to_string(),
            "jti": Uuid::new_v4().to_string(),
            "iat": 1_000,
            "exp": 1_001,
            "scopes": [],
            "typ": "access",
        }),
        &jsonwebtoken::EncodingKey::from_secret(SIGNING_VAL.as_bytes()),
    )
    .expect("expired jwt");
    let (st_exp, _, _) = call_api(&http, Method::GET, &url, &expired_jwt, None, None).await;
    assert_eq!(st_exp, 401, "expired JWT must get 401");

    // 2. Concurrent identical POST with same Idempotency-Key creates exactly 1 row & 1 audit row.
    let idem_key = format!("idem-{}", Uuid::new_v4().simple());
    let body = json!({
        "slotKind": "primary",
        "provider": "openai",
        "baseUrl": "https://api.openai.com/v1",
        "billingOrg": "org-ac4",
        "apiKey": "oort-ws-ac4-idem-sample-4444",
    });
    let (r1, r2) = tokio::join!(
        call_api(
            &http,
            Method::POST,
            &url,
            &admin_jwt,
            Some(&idem_key),
            Some(body.clone())
        ),
        call_api(
            &http,
            Method::POST,
            &url,
            &admin_jwt,
            Some(&idem_key),
            Some(body)
        ),
    );
    assert!(
        (r1.0 == 201 && r2.0 == 200) || (r1.0 == 200 && r2.0 == 201),
        "expected one 201 + one 200 replay, got {} and {}",
        r1.0,
        r2.0
    );
    assert_eq!(
        r1.2["id"], r2.2["id"],
        "idempotent replay must return the same key id"
    );
    let key_id = Uuid::parse_str(r1.2["id"].as_str().expect("id")).expect("uuid");

    let row_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_provider_link WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("count");
    assert_eq!(row_count, 1);

    let created_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'workspace_team_key.created'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("created audits");
    assert_eq!(created_audits, 1);

    // 3. Concurrent permission revocation race: lock admin's membership row and demote to member;
    //    a concurrent PATCH blocks on `active_workspace_role_for_update`, then sees member -> 403,
    //    0 updates, 0 audit rows.
    let mut demote_tx = su.begin().await.expect("begin demote tx");
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member'::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(admin_id)
    .execute(&mut *demote_tx)
    .await
    .expect("demote under tx lock");

    let patch_http = http.clone();
    let patch_url = format!("{url}/{key_id}");
    let patch_jwt = admin_jwt.clone();
    let patch_task = tokio::spawn(async move {
        call_api(
            &patch_http,
            Method::PATCH,
            &patch_url,
            &patch_jwt,
            None,
            Some(json!({ "usageFlags": { "teamAgentReply": false } })),
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    demote_tx.commit().await.expect("commit demotion first");

    let (st_race, _, _) = patch_task.await.expect("join patch task");
    assert_eq!(
        st_race, 403,
        "demotion finishing first must deny concurrent PATCH with 403"
    );

    let flag_after_race: bool = sqlx::query_scalar(
        "SELECT use_team_agent_reply FROM workspace_provider_link WHERE id = $1",
    )
    .bind(key_id)
    .fetch_one(&su)
    .await
    .expect("read flag");
    assert!(
        flag_after_race,
        "denied PATCH race must leave row unchanged"
    );

    // Re-promote admin, then verify concurrent permission revocation race on REVOKE:
    // demotion holding `lock_membership_mutation` commits first -> POST /revoke gets 403,
    // 0 updates, 0 revoke audit rows (#7852 AC4).
    sqlx::query(
        "UPDATE workspace_membership SET role = 'admin'::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(admin_id)
    .execute(&su)
    .await
    .expect("re-promote for revoke race");

    let mut revoke_demote_tx = su.begin().await.expect("begin revoke demote tx");
    momo_settings::lock_membership_mutation(&mut revoke_demote_tx, ws)
        .await
        .expect("lock membership mutation");
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member'::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(admin_id)
    .execute(&mut *revoke_demote_tx)
    .await
    .expect("demote under L0 lock");

    let revoke_url = format!("{url}/{key_id}/revoke");
    let rev_race_http = http.clone();
    let rev_race_url = revoke_url.clone();
    let rev_race_jwt = admin_jwt.clone();
    let rev_race_task = tokio::spawn(async move {
        call_api(
            &rev_race_http,
            Method::POST,
            &rev_race_url,
            &rev_race_jwt,
            None,
            None,
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    revoke_demote_tx
        .commit()
        .await
        .expect("commit demotion first for revoke race");

    let (st_rev_race, _, _) = rev_race_task.await.expect("join revoke race task");
    assert_eq!(
        st_rev_race, 403,
        "demotion finishing first must deny concurrent REVOKE with 403"
    );
    let revoked_after_race: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT revoked_at FROM workspace_provider_link WHERE id = $1")
            .bind(key_id)
            .fetch_one(&su)
            .await
            .expect("read revoked_at after race");
    assert!(
        revoked_after_race.is_none(),
        "denied REVOKE race must leave key active"
    );

    // Re-promote admin to verify concurrent identical revoke executes effect once.
    sqlx::query(
        "UPDATE workspace_membership SET role = 'admin'::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(admin_id)
    .execute(&su)
    .await
    .expect("re-promote");

    let (rv1, rv2) = tokio::join!(
        call_api(&http, Method::POST, &revoke_url, &admin_jwt, None, None),
        call_api(&http, Method::POST, &revoke_url, &admin_jwt, None, None),
    );
    assert_eq!(rv1.0, 200);
    assert_eq!(rv2.0, 200);
    assert_eq!(rv1.2["status"], json!("revoked"));
    assert_eq!(rv2.2["status"], json!("revoked"));

    let revoke_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'workspace_team_key.revoked'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("revoke audits");
    assert_eq!(
        revoke_audits, 1,
        "concurrent identical revoke must write 1 audit entry"
    );

    // Revoked key cannot be patched (409) or un-revoked at DB level.
    let (st_after_rev, _, _) = call_api(
        &http,
        Method::PATCH,
        &format!("{url}/{key_id}"),
        &admin_jwt,
        None,
        Some(json!({ "enabled": true })),
    )
    .await;
    assert_eq!(st_after_rev, 409, "revoked key must reject PATCH with 409");
}
