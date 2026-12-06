//! #6456 (ADR-0228 D4 금1 ①) — isolated PostgreSQL conformance suite for model
//! vault row-bound envelope v2, dual-format fail-closed reading, rollback before
//! first new write, and legacy row inventory / quarantine.
//!
//! Run after placing the #6456 migration SQL draft under `server/Migrations/`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!     --test model_vault_envelope_pg -- --ignored --test-threads=1
//! ```

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent_worker::oauth::{MockTokenRefresher, RefreshError, RefreshedTokens, TokenRefresher};
use momo_agent_worker::provider::MockChatProvider;
use momo_agent_worker::{AgentWorker, WorkerConfig, VAULT_CLOSED_SOURCE};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_provider_probe::{ProbeMethod, ProbeOutcome, ProbeReport, ProbeTarget, ProviderProbe};
use momo_server::config::SettingsConfig;
use momo_server::routes::provider_link::MODEL_VAULT_CLOSED_CODE;
use momo_server::AppState;
use momo_settings::{
    collect_model_vault_legacy_inventory, decrypt_chain_entry_for_vault, decrypt_link_for_vault,
    decrypt_personal_link_for_vault, key_fingerprint, open_bearer, read_chain, read_link,
    read_owner_key_for_agent, reseal_link_envelope, seal_bearer, seal_v2, upsert_link,
    upsert_link_envelope, EgressPolicy, LegacyOwnerScope, LinkCredential, ModelCredentialPurpose,
    ModelCredentialScope, ModelOpenError, ModelVaultBinding, ModelVaultConfig, ModelVaultMasterKey,
    NewProviderLinkEnvelope, OpenAiOAuthCredential, ProviderConfig, ProviderMode, QuarantineReason,
    ResealProviderLinkEnvelope, MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_FORMAT_V2,
    MODEL_ENVELOPE_VERSION_V2,
};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
    test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

const MASTER_KEY: &str = "CANARY_PG_MASTER_6456_NEVER_LEAK_KEY";
const INSTALLATION_ID: &str = "inst-pg-6456";
const MASTER_KEY_REF: &str = "pg-model-master-v1";

struct Fixture {
    workspace: Uuid,
    owner: Uuid,
    email: String,
    personal_agent: Uuid,
}

async fn clear_model_vault_tables(su: &PgPool) {
    for table in [
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
        "personal_provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("clear table");
    }
}

async fn seed_operator_and_personal_agent(su: &PgPool, tag: &str) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{tag}-{workspace}"))
        .execute(su)
        .await
        .expect("workspace");

    let owner = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(owner)
    .bind(workspace)
    .bind(format!("op-{}", owner.simple()))
    .execute(su)
    .await
    .expect("owner member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner')",
    )
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("owner membership");
    let email = format!("{owner}@vault6456.test");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(owner)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("human");

    let personal_agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(personal_agent)
    .bind(workspace)
    .bind(format!("pagent-{}", personal_agent.simple()))
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, \
                            owner_human_id, invocation_scope, uses_owner_key, \
                            classification, classification_status, classification_source, \
                            classified_at, max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'personal-model', 'instance_default', 'https://personal.invalid/v1', \
                 $3, 'owner_only', true, 'personal', 'classified', 'legacy_assigned_key', \
                 now(), 4, 50)",
    )
    .bind(personal_agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("owner_only agent");

    Fixture {
        workspace,
        owner,
        email,
        personal_agent,
    }
}

struct CountingProbe {
    calls: Arc<AtomicUsize>,
}

#[async_trait]
impl ProviderProbe for CountingProbe {
    async fn probe(&self, _target: &ProbeTarget) -> ProbeReport {
        self.calls.fetch_add(1, Ordering::SeqCst);
        ProbeReport {
            outcome: ProbeOutcome::Ok,
            reason: None,
            method: ProbeMethod::Models,
            http_status: Some(200),
            latency_ms: 1,
            model_count: Some(1),
            model_ids: Some(vec!["gpt-4o-mini".to_string()]),
            model_ids_truncated: false,
            rate_limit: None,
            retry_after_seconds: None,
            credit: None,
            account_credit: None,
            account_credit_needs_management_key: false,
        }
    }
}

async fn boot_server(
    pool: PgPool,
    operator_email: &str,
    model_vault: ModelVaultConfig,
    env_provider: ProviderConfig,
    probe_calls: Arc<AtomicUsize>,
) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        provider_link_master_key: Some(MASTER_KEY.to_string()),
        env_provider,
        platform_admin_emails: vec![operator_email.to_ascii_lowercase()],
        environment: "local".to_string(),
    })
    .with_model_vault(model_vault)
    .with_provider_probe(Arc::new(CountingProbe { calls: probe_calls }));
    serve_state(state).await
}

fn build_worker(
    worker_pool: PgPool,
    model_vault: ModelVaultConfig,
    env_provider: ProviderConfig,
) -> AgentWorker {
    let mut cfg = WorkerConfig::for_target(database_url()).with_model_vault(model_vault);
    cfg.provider_link_master_key = Some(MASTER_KEY.to_string());
    cfg.provider = env_provider;
    AgentWorker::new(worker_pool, Arc::new(MockChatProvider::echo()), cfg)
}

fn build_worker_with_refresher(
    worker_pool: PgPool,
    model_vault: ModelVaultConfig,
    env_provider: ProviderConfig,
    refresher: Arc<dyn TokenRefresher>,
) -> AgentWorker {
    let mut cfg = WorkerConfig::for_target(database_url()).with_model_vault(model_vault);
    cfg.provider_link_master_key = Some(MASTER_KEY.to_string());
    cfg.provider = env_provider;
    AgentWorker::with_refresher(
        worker_pool,
        Arc::new(MockChatProvider::echo()),
        refresher,
        cfg,
    )
}

fn assert_pg_check_violation(err: sqlx::Error, context: &str) {
    let code = err
        .as_database_error()
        .and_then(|db| db.code())
        .map(|code| code.into_owned());
    assert_eq!(
        code.as_deref(),
        Some("23514"),
        "{context}: expected PostgreSQL check_violation (23514), got {err}"
    );
}

/// Acceptance #1 & #8: with the new-envelope write switch OFF (default), 2 restarts
/// under the same master key open all 3 legacy kinds (primary, fallback, personal),
/// leave stored envelope bytes untouched (0 byte change), and pre-#6456 rollback
/// SQL + `open_bearer` opens all 3 kinds.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + #6456 migration applied"]
async fn switch_off_two_restarts_preserve_legacy_three_kinds_and_rollback_reads_all_three() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_model_vault_tables(&su).await;
    let fx = seed_operator_and_personal_agent(&su, "sw-off").await;

    const PRIMARY_SECRET: &str = "sk-legacy-primary-6456-aaaa";
    const FALLBACK_SECRET: &str = "sk-legacy-fallback-6456-bbbb";
    const PERSONAL_SECRET: &str = "sk-legacy-personal-6456-cccc";

    let primary_ct = seal_bearer(PRIMARY_SECRET, MASTER_KEY).unwrap();
    let fallback_ct = seal_bearer(FALLBACK_SECRET, MASTER_KEY).unwrap();
    let personal_ct = seal_bearer(PERSONAL_SECRET, MASTER_KEY).unwrap();

    sqlx::query(
        "INSERT INTO provider_link (id, base_url, bearer_ciphertext, mode, updated_by) \
         VALUES (true, 'https://api.openai.com/v1', $1, 'external-hermes', $2)",
    )
    .bind(&primary_ct)
    .bind(fx.owner)
    .execute(&su)
    .await
    .expect("seed legacy primary");

    let hop_id: Uuid = sqlx::query_scalar(
        "INSERT INTO provider_link_chain (position, base_url, bearer_ciphertext, mode, enabled, updated_by) \
         VALUES (1, 'https://api.x.ai/v1', $1, 'external-hermes', true, $2) RETURNING id",
    )
    .bind(&fallback_ct)
    .bind(fx.owner)
    .fetch_one(&su)
    .await
    .expect("seed legacy fallback");

    let personal_id: Uuid = sqlx::query_scalar(
        "INSERT INTO personal_provider_link \
           (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by) \
         VALUES ($1, $2, 'openai', 'https://api.openai.com/v1', $3, $4, $2) RETURNING id",
    )
    .bind(fx.workspace)
    .bind(fx.owner)
    .bind(&personal_ct)
    .bind(key_fingerprint(PERSONAL_SECRET, MASTER_KEY))
    .fetch_one(&su)
    .await
    .expect("seed legacy personal");

    let http = reqwest::Client::new();

    // Two simulated restarts with default switch OFF and same master key.
    for _restart in 0..2 {
        let vault_cfg = ModelVaultConfig::default();
        assert!(!vault_cfg.new_envelope_write_enabled);
        let probe_calls = Arc::new(AtomicUsize::new(0));
        let base = boot_server(
            app_pool.clone(),
            &fx.email,
            vault_cfg.clone(),
            ProviderConfig::default(),
            probe_calls,
        )
        .await;
        let token = common::login(&http, &base, fx.workspace, &fx.email).await;

        let link_resp: Value = http
            .get(format!("{base}/v1/provider/link"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(link_resp["source"], "database");
        assert_eq!(link_resp["bearerLast4"], "aaaa");

        let chain_resp: Value = http
            .get(format!("{base}/v1/provider/link/chain"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(chain_resp["entries"][1]["bearerLast4"], "bbbb");

        let worker = build_worker(
            worker_pool.clone(),
            vault_cfg.clone(),
            ProviderConfig::default(),
        );
        let transport = worker.resolve_transport().await;
        assert_eq!(transport.endpoint.source, "database");
        assert_eq!(transport.endpoint.bearer, PRIMARY_SECRET);

        let reader = vault_cfg.reader(MASTER_KEY).unwrap();
        let mut conn = worker_pool.acquire().await.unwrap();
        let chain = read_chain(&mut conn).await.unwrap();
        assert_eq!(
            decrypt_chain_entry_for_vault(&chain[0], &reader)
                .unwrap()
                .bearer,
            FALLBACK_SECRET
        );
        let owner_key = read_owner_key_for_agent(&mut conn, fx.workspace, fx.personal_agent)
            .await
            .unwrap()
            .expect("personal key row");
        assert_eq!(
            decrypt_personal_link_for_vault(&owner_key, fx.workspace, &reader)
                .unwrap()
                .credential
                .presentable_bearer(),
            PERSONAL_SECRET
        );
    }

    // Stored legacy bytes changed by 0 bytes.
    let (p_bytes, p_fmt, p_env): (Vec<u8>, i16, Option<Vec<u8>>) = sqlx::query_as(
        "SELECT bearer_ciphertext, envelope_format, sealed_envelope FROM provider_link WHERE id = true",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(p_bytes, primary_ct);
    assert_eq!(p_fmt, MODEL_ENVELOPE_FORMAT_LEGACY);
    assert!(p_env.is_none());

    let (c_bytes, c_fmt, c_env): (Vec<u8>, i16, Option<Vec<u8>>) = sqlx::query_as(
        "SELECT bearer_ciphertext, envelope_format, sealed_envelope FROM provider_link_chain WHERE id = $1",
    )
    .bind(hop_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(c_bytes, fallback_ct);
    assert_eq!(c_fmt, MODEL_ENVELOPE_FORMAT_LEGACY);
    assert!(c_env.is_none());

    let (k_bytes, k_fmt, k_env): (Vec<u8>, i16, Option<Vec<u8>>) = sqlx::query_as(
        "SELECT bearer_ciphertext, envelope_format, sealed_envelope FROM personal_provider_link WHERE id = $1",
    )
    .bind(personal_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(k_bytes, personal_ct);
    assert_eq!(k_fmt, MODEL_ENVELOPE_FORMAT_LEGACY);
    assert!(k_env.is_none());

    // Rollback before first new write: pre-#6456 SQL + legacy `open_bearer` opens all 3 kinds.
    assert_eq!(open_bearer(&p_bytes, MASTER_KEY).unwrap(), PRIMARY_SECRET);
    assert_eq!(open_bearer(&c_bytes, MASTER_KEY).unwrap(), FALLBACK_SECRET);
    assert_eq!(open_bearer(&k_bytes, MASTER_KEY).unwrap(), PERSONAL_SECRET);

    clear_model_vault_tables(&su).await;
}

/// Acceptance #2 & #5: with the write switch ON, all 3 kinds write & read back
/// in v2 format, chain position reorder keeps opening (position is not identity),
/// row binding tamper fails closed, and canaries appear 0 times in HTTP & audit.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + #6456 migration applied"]
async fn switch_on_round_trips_all_three_kinds_and_tampering_row_binding_fails_closed() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_model_vault_tables(&su).await;
    let fx = seed_operator_and_personal_agent(&su, "sw-on").await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let probe_calls = Arc::new(AtomicUsize::new(0));
    let base = boot_server(
        app_pool.clone(),
        &fx.email,
        vault_cfg.clone(),
        ProviderConfig::default(),
        probe_calls,
    )
    .await;
    let http = reqwest::Client::new();
    let token = common::login(&http, &base, fx.workspace, &fx.email).await;

    const PRIMARY_CANARY: &str = "sk-ant-CANARY_PRIMARY_6456_1111";
    const FALLBACK_CANARY: &str = "sk-CANARY_FALLBACK_6456_2222";
    const PERSONAL_CANARY: &str = "sk-CANARY_PERSONAL_6456_3333";

    let mut observed = String::new();

    // 1. Primary (`PUT /v1/provider/link`)
    let r1 = http
        .put(format!("{base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&json!({
            "baseUrl": "https://api.anthropic.com/v1",
            "bearer": PRIMARY_CANARY,
            "format": "anthropic",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 200);
    let r1_text = r1.text().await.unwrap();
    assert!(r1_text.contains("\"bearerLast4\":\"1111\""), "{r1_text}");
    observed.push_str(&r1_text);

    // 2. Fallback chain (`PUT /v1/provider/link/chain`)
    let r2 = http
        .put(format!("{base}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&json!({
            "entries": [{
                "position": 1,
                "baseUrl": "https://api.x.ai/v1",
                "bearer": FALLBACK_CANARY,
                "mode": "external-hermes",
                "enabled": true,
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 200);
    let r2_text = r2.text().await.unwrap();
    assert!(r2_text.contains("\"bearerLast4\":\"2222\""), "{r2_text}");
    observed.push_str(&r2_text);

    // 3. Personal assigned key (`POST /v1/workspaces/{ws}/personal-keys`)
    let r3 = http
        .post(format!(
            "{base}/v1/workspaces/{}/personal-keys",
            fx.workspace
        ))
        .bearer_auth(&token)
        .json(&json!({
            "ownerMemberId": fx.owner,
            "format": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": PERSONAL_CANARY,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status().as_u16(), 201);
    let r3_text = r3.text().await.unwrap();
    observed.push_str(&r3_text);

    // Verify all 3 tables stored format=2, body_gen=1, wrap_gen=1, key_ref, sealed_envelope, and bearer_ciphertext IS NULL.
    for table in [
        "provider_link",
        "provider_link_chain",
        "personal_provider_link",
    ] {
        let row: (i16, Option<i32>, Option<i32>, Option<String>, bool, bool) = sqlx::query_as(
            &format!(
                "SELECT envelope_format, envelope_body_generation, envelope_wrap_generation, \
                        envelope_master_key_ref, sealed_envelope IS NOT NULL, bearer_ciphertext IS NULL \
                   FROM {table} LIMIT 1"
            ),
        )
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(row.0, MODEL_ENVELOPE_FORMAT_V2, "{table}");
        assert_eq!(row.1, Some(1), "{table}");
        assert_eq!(row.2, Some(1), "{table}");
        assert_eq!(row.3.as_deref(), Some(MASTER_KEY_REF), "{table}");
        assert!(row.4, "{table} must store sealed_envelope");
        assert!(
            row.5,
            "{table} must leave legacy bearer_ciphertext NULL on v2 write"
        );
    }

    // Worker reads back all 3 v2 secrets cleanly.
    let worker = build_worker(
        worker_pool.clone(),
        vault_cfg.clone(),
        ProviderConfig::default(),
    );
    let transport = worker.resolve_transport().await;
    assert_eq!(transport.endpoint.source, "database");
    assert_eq!(transport.endpoint.bearer, PRIMARY_CANARY);

    let reader = vault_cfg.reader(MASTER_KEY).unwrap();
    let mut conn = worker_pool.acquire().await.unwrap();
    let chain = read_chain(&mut conn).await.unwrap();
    assert_eq!(
        decrypt_chain_entry_for_vault(&chain[0], &reader)
            .unwrap()
            .bearer,
        FALLBACK_CANARY
    );

    // Reordering chain position without changing immutable `id` still opens!
    sqlx::query("UPDATE provider_link_chain SET position = 5 WHERE id = $1")
        .bind(chain[0].id)
        .execute(&su)
        .await
        .unwrap();
    let chain_moved = read_chain(&mut conn).await.unwrap();
    assert_eq!(chain_moved[0].position, 5);
    assert_eq!(
        decrypt_chain_entry_for_vault(&chain_moved[0], &reader)
            .unwrap()
            .bearer,
        FALLBACK_CANARY
    );

    let owner_key = read_owner_key_for_agent(&mut conn, fx.workspace, fx.personal_agent)
        .await
        .unwrap()
        .expect("v2 personal key");
    let opened_personal =
        decrypt_personal_link_for_vault(&owner_key, fx.workspace, &reader).unwrap();
    assert_eq!(
        opened_personal.credential.presentable_bearer(),
        PERSONAL_CANARY
    );

    // Tampering `provider_link.base_url` in DB must fail closed (never open or fall back to env).
    sqlx::query(
        "UPDATE provider_link \
            SET base_url = 'https://evil.example.com/v1', \
                updated_at = updated_at + interval '1 second' \
          WHERE id = true",
    )
    .execute(&su)
    .await
    .unwrap();
    let fresh_worker = build_worker(
        worker_pool.clone(),
        vault_cfg.clone(),
        ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://env.example.com/v1".to_string(),
            bearer: "sk-env-must-not-run".to_string(),
            allow_local_loopback: false,
        },
    );
    let closed_transport = fresh_worker.resolve_transport().await;
    assert_eq!(closed_transport.endpoint.source, VAULT_CLOSED_SOURCE);
    assert!(closed_transport.endpoint.bearer.is_empty());

    // Zero canary leak across HTTP responses and audit_log.
    let audits: Vec<String> = sqlx::query_scalar(
        "SELECT action || ' ' || COALESCE(detail::text, '') FROM audit_log WHERE workspace_id = $1",
    )
    .bind(fx.workspace)
    .fetch_all(&su)
    .await
    .unwrap();
    observed.push_str(&audits.join("\n"));
    for canary in [PRIMARY_CANARY, FALLBACK_CANARY, PERSONAL_CANARY, MASTER_KEY] {
        assert!(
            !observed.contains(canary),
            "canary `{canary}` leaked in HTTP response or audit_log"
        );
    }

    clear_model_vault_tables(&su).await;
}

/// Acceptance #3: after v2 auth failure, unknown format, or unknown generation on
/// `provider_link`, calls close with 0 fallback to legacy column, env key, or
/// backup hop across worker, `POST /v1/provider/link/test`, and photo availability.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + #6456 migration applied"]
async fn v2_auth_failure_unknown_format_and_unknown_generation_never_fall_back_to_legacy_env_or_backup(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_model_vault_tables(&su).await;
    let fx = seed_operator_and_personal_agent(&su, "no-fb").await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: false,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let env_provider = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: "https://api.openai.com/v1".to_string(),
        bearer: "sk-env-bait-6456-must-never-fire".to_string(),
        allow_local_loopback: false,
    };

    // Seed a valid backup hop at position 1 that would work if fallback happened.
    let backup_ct = seal_bearer("sk-backup-bait-6456", MASTER_KEY).unwrap();
    sqlx::query(
        "INSERT INTO provider_link_chain (position, base_url, bearer_ciphertext, mode, enabled, updated_by) \
         VALUES (1, 'https://api.openai.com/v1', $1, 'external-hermes', true, $2)",
    )
    .bind(&backup_ct)
    .bind(fx.owner)
    .execute(&su)
    .await
    .unwrap();

    // Valid legacy v1 ciphertext used to prove:
    // (a) the DB CHECK constraint rejects non-NULL bearer_ciphertext beside any format != 1
    //     on all three tables (and blocks a legacy-style overwrite onto a v2 row), and
    // (b) even if legacy bytes were attached in-memory beside a broken v2/unknown row,
    //     `decrypt_link_for_vault` still fails closed with 0 fallback.
    let valid_legacy_bait = seal_bearer("sk-legacy-bait-6456", MASTER_KEY).unwrap();
    let cred_id = Uuid::new_v4();
    let mk1 = vault_cfg.active_master_key(MASTER_KEY).unwrap();
    let binding = ModelVaultBinding {
        installation_id: INSTALLATION_ID.to_string(),
        purpose: ModelCredentialPurpose::InstanceTeamPrimary,
        credential_row_id: cred_id,
        provider: "openai".to_string(),
        allowed_destination: "https://api.openai.com/v1".to_string(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: 1,
        scope: ModelCredentialScope::Installation,
    };
    let valid_v2_bytes = seal_v2("sk-real-v2-primary", &binding, &mk1).unwrap().bytes;
    let mut tampered_v2 = valid_v2_bytes.clone();
    let last = tampered_v2.len() - 1;
    tampered_v2[last] ^= 0x01;

    let future_gen_mk = ModelVaultMasterKey::new(MASTER_KEY_REF, 99, MASTER_KEY).unwrap();
    let future_gen_v2 = seal_v2("sk-future-gen-v2", &binding, &future_gen_mk)
        .unwrap()
        .bytes;

    // DB-level invariant (M2): format != 1 MUST keep bearer_ciphertext NULL on all 3 tables.
    let err_link = sqlx::query(
        "INSERT INTO provider_link \
           (id, credential_id, base_url, bearer_ciphertext, mode, provider_format, \
            envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope, updated_by) \
         VALUES (true, $1, 'https://api.openai.com/v1', $2, 'external-hermes', 'openai', \
                 2, 1, 1, $3, $4, $5)",
    )
    .bind(cred_id)
    .bind(&valid_legacy_bait)
    .bind(MASTER_KEY_REF)
    .bind(&valid_v2_bytes)
    .bind(fx.owner)
    .execute(&su)
    .await
    .expect_err("provider_link CHECK must reject non-NULL legacy column on format != 1");
    assert_pg_check_violation(err_link, "provider_link format=2 + legacy column");

    let err_chain = sqlx::query(
        "INSERT INTO provider_link_chain \
           (position, base_url, bearer_ciphertext, mode, enabled, provider_format, \
            envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope, updated_by) \
         VALUES (2, 'https://api.openai.com/v1', $1, 'external-hermes', true, 'openai', \
                 2, 1, 1, $2, $3, $4)",
    )
    .bind(&valid_legacy_bait)
    .bind(MASTER_KEY_REF)
    .bind(&valid_v2_bytes)
    .bind(fx.owner)
    .execute(&su)
    .await
    .expect_err("provider_link_chain CHECK must reject non-NULL legacy column on format != 1");
    assert_pg_check_violation(err_chain, "provider_link_chain format=2 + legacy column");

    let err_personal = sqlx::query(
        "INSERT INTO personal_provider_link \
           (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, \
            issued_by, envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope) \
         VALUES ($1, $2, 'openai', 'https://api.openai.com/v1', $3, $4, $2, 2, 1, 1, $5, $6)",
    )
    .bind(fx.workspace)
    .bind(fx.owner)
    .bind(&valid_legacy_bait)
    .bind(key_fingerprint("sk-personal-ck-bait", MASTER_KEY))
    .bind(MASTER_KEY_REF)
    .bind(&valid_v2_bytes)
    .execute(&su)
    .await
    .expect_err("personal_provider_link CHECK must reject non-NULL legacy column on format != 1");
    assert_pg_check_violation(
        err_personal,
        "personal_provider_link format=2 + legacy column",
    );

    // Pre-#6456 legacy upsert onto an existing v2 row must fail rather than mixing columns.
    sqlx::query(
        "INSERT INTO provider_link \
           (id, credential_id, base_url, bearer_ciphertext, mode, provider_format, \
            envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope, updated_by) \
         VALUES (true, $1, 'https://api.openai.com/v1', NULL, 'external-hermes', 'openai', \
                 2, 1, 1, $2, $3, $4)",
    )
    .bind(cred_id)
    .bind(MASTER_KEY_REF)
    .bind(&valid_v2_bytes)
    .bind(fx.owner)
    .execute(&su)
    .await
    .expect("seed valid v2 primary");
    let err_old_overwrite = sqlx::query(
        "INSERT INTO provider_link (id, base_url, bearer_ciphertext, mode, updated_by) \
         VALUES (true, 'https://api.openai.com/v1', $1, 'external-hermes', $2) \
         ON CONFLICT (id) DO UPDATE \
           SET base_url = EXCLUDED.base_url, \
               bearer_ciphertext = EXCLUDED.bearer_ciphertext, \
               mode = EXCLUDED.mode, \
               updated_by = EXCLUDED.updated_by",
    )
    .bind(&valid_legacy_bait)
    .bind(fx.owner)
    .execute(&su)
    .await
    .expect_err("pre-#6456 legacy upsert must fail on a v2 row");
    assert_pg_check_violation(err_old_overwrite, "legacy upsert onto v2 provider_link");

    struct FaultCase {
        label: &'static str,
        fmt: i16,
        body_gen: Option<i32>,
        wrap_gen: Option<i32>,
        key_ref: Option<&'static str>,
        legacy_bytes: Option<Vec<u8>>,
        sealed_bytes: Option<Vec<u8>>,
    }

    let cases = [
        FaultCase {
            label: "tampered_v2_auth",
            fmt: MODEL_ENVELOPE_FORMAT_V2,
            body_gen: Some(1),
            wrap_gen: Some(1),
            key_ref: Some(MASTER_KEY_REF),
            legacy_bytes: None,
            sealed_bytes: Some(tampered_v2),
        },
        FaultCase {
            label: "unknown_format_99",
            fmt: 99,
            body_gen: None,
            wrap_gen: None,
            key_ref: None,
            legacy_bytes: None,
            sealed_bytes: Some(vec![99u8; 64]),
        },
        FaultCase {
            label: "unknown_wrap_gen_99",
            fmt: MODEL_ENVELOPE_FORMAT_V2,
            body_gen: Some(1),
            wrap_gen: Some(99),
            key_ref: Some(MASTER_KEY_REF),
            legacy_bytes: None,
            sealed_bytes: Some(future_gen_v2),
        },
        FaultCase {
            label: "legacy_row_corrupt_leading_byte",
            fmt: MODEL_ENVELOPE_FORMAT_LEGACY,
            body_gen: None,
            wrap_gen: None,
            key_ref: None,
            legacy_bytes: Some(vec![0x99u8; 48]),
            sealed_bytes: None,
        },
    ];

    let http = reqwest::Client::new();
    let reader = vault_cfg.reader(MASTER_KEY).unwrap();
    for case in &cases {
        let label = case.label;
        sqlx::query("DELETE FROM provider_link")
            .execute(&su)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO provider_link \
               (id, credential_id, base_url, bearer_ciphertext, mode, provider_format, \
                envelope_format, envelope_body_generation, envelope_wrap_generation, \
                envelope_master_key_ref, sealed_envelope, updated_by) \
             VALUES (true, $1, 'https://api.openai.com/v1', $2, 'external-hermes', 'openai', \
                     $3, $4, $5, $6, $7, $8)",
        )
        .bind(cred_id)
        .bind(&case.legacy_bytes)
        .bind(case.fmt)
        .bind(case.body_gen)
        .bind(case.wrap_gen)
        .bind(case.key_ref)
        .bind(&case.sealed_bytes)
        .bind(fx.owner)
        .execute(&su)
        .await
        .unwrap();

        // Defense in depth: even if a valid legacy ciphertext were attached in-memory
        // beside a non-v1 PG row, `decrypt_link_for_vault` must still fail closed.
        if case.fmt != MODEL_ENVELOPE_FORMAT_LEGACY {
            let mut conn = worker_pool.acquire().await.unwrap();
            let mut stored_with_bait = read_link(&mut conn).await.unwrap().expect("stored row");
            stored_with_bait.bearer_ciphertext = valid_legacy_bait.clone();
            assert!(
                matches!(
                    decrypt_link_for_vault(&stored_with_bait, &reader),
                    Err(ModelOpenError::VaultClosed(_))
                ),
                "{label}: non-v1 row must never fall back to legacy ciphertext"
            );
        }

        // 1. Worker resolve_transport MUST return vault_closed (0 env, 0 legacy).
        let worker = build_worker(worker_pool.clone(), vault_cfg.clone(), env_provider.clone());
        let transport = worker.resolve_transport().await;
        assert_eq!(
            transport.endpoint.source, VAULT_CLOSED_SOURCE,
            "{label}: worker must close without env fallback"
        );
        assert!(transport.endpoint.bearer.is_empty(), "{label}");

        // 2. POST /v1/provider/link/test MUST return 503 model_vault_closed with 0 probe dials.
        let probe_calls = Arc::new(AtomicUsize::new(0));
        let base = boot_server(
            app_pool.clone(),
            &fx.email,
            vault_cfg.clone(),
            env_provider.clone(),
            Arc::clone(&probe_calls),
        )
        .await;
        let token = common::login(&http, &base, fx.workspace, &fx.email).await;
        let probe_res = http
            .post(format!("{base}/v1/provider/link/test"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(probe_res.status().as_u16(), 503, "{label}");
        let probe_body: Value = probe_res.json().await.unwrap();
        assert_eq!(
            probe_body["error"]["code"], MODEL_VAULT_CLOSED_CODE,
            "{label}"
        );
        assert_eq!(
            probe_calls.load(Ordering::SeqCst),
            0,
            "{label}: 0 dials to env or backup hops"
        );

        // 3. GET .../expressions/photo-model MUST return 503 model_vault_closed (0 env/backup fallback).
        let photo_res = http
            .get(format!(
                "{base}/v1/workspaces/{}/expressions/photo-model",
                fx.workspace
            ))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(photo_res.status().as_u16(), 503, "{label}");
        let photo_body: Value = photo_res.json().await.unwrap();
        assert_eq!(
            photo_body["error"]["code"], MODEL_VAULT_CLOSED_CODE,
            "{label}"
        );
    }

    clear_model_vault_tables(&su).await;
}

/// Acceptance #6 & #7: `collect_model_vault_legacy_inventory` on real PG with the
/// exact synthetic dataset (기본 1 · 꺼진 예비 2 · 활성 개인 2 · 회수 1 · 모르는 형식 1)
/// + owner mismatch + destination mismatch, and verifying installation-only ownership.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + #6456 migration applied"]
async fn legacy_inventory_counts_synthetic_pg_rows_quarantines_mismatches_and_keeps_installation_ownership(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    clear_model_vault_tables(&su).await;
    let fx = seed_operator_and_personal_agent(&su, "inv").await;

    // Seed two more human members in the same workspace: one suspended (owner mismatch), one revoked key holder.
    let suspended_member = Uuid::new_v4();
    let revoked_holder = Uuid::new_v4();
    for (id, status) in [(suspended_member, "suspended"), (revoked_holder, "active")] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle, status) \
             VALUES ($1, $2, 'human', $3, $3, $4::member_status)",
        )
        .bind(id)
        .bind(fx.workspace)
        .bind(format!("m-{}", id.simple()))
        .bind(status)
        .execute(&su)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, 'member')",
        )
        .bind(fx.workspace)
        .bind(id)
        .execute(&su)
        .await
        .unwrap();
    }

    // 기본 1
    let ct = |label: &str| seal_bearer(label, MASTER_KEY).unwrap();
    sqlx::query(
        "INSERT INTO provider_link (id, base_url, bearer_ciphertext, mode, updated_by) \
         VALUES (true, 'https://api.openai.com/v1', $1, 'external-hermes', $2)",
    )
    .bind(ct("sk-inv-primary"))
    .bind(fx.owner)
    .execute(&su)
    .await
    .unwrap();

    // 꺼진 예비 2 (position 1 valid, position 2 destination mismatch against provider_default_ai)
    sqlx::query(
        "INSERT INTO provider_link_chain (position, base_url, bearer_ciphertext, mode, enabled, updated_by) \
         VALUES (1, 'https://api.x.ai/v1', $1, 'external-hermes', false, $2)",
    )
    .bind(ct("sk-inv-hop-1"))
    .bind(fx.owner)
    .execute(&su)
    .await
    .unwrap();
    let bad_dest_hop_id: Uuid = sqlx::query_scalar(
        "INSERT INTO provider_link_chain (position, base_url, bearer_ciphertext, mode, enabled, updated_by) \
         VALUES (2, 'https://openrouter.ai/api/v1', $1, 'external-hermes', false, $2) RETURNING id",
    )
    .bind(ct("sk-inv-hop-2"))
    .bind(fx.owner)
    .fetch_one(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO provider_default_ai (role, link_position, link_endpoint_label) \
         VALUES ('team_agent', 2, 'https://api.openai.com/v1')",
    )
    .execute(&su)
    .await
    .unwrap();

    // 모르는 형식 1 (position 3, envelope_format = 99)
    let unknown_fmt_id: Uuid = sqlx::query_scalar(
        "INSERT INTO provider_link_chain \
           (position, base_url, bearer_ciphertext, mode, enabled, envelope_format, sealed_envelope, updated_by) \
         VALUES (3, 'https://api.openai.com/v1', NULL, 'external-hermes', true, 99, $1, $2) RETURNING id",
    )
    .bind(vec![99u8; 64])
    .bind(fx.owner)
    .fetch_one(&su)
    .await
    .unwrap();

    // 활성 개인 2 (fx.owner valid, suspended_member owner mismatch!)
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by) \
         VALUES ($1, $2, 'openai', 'https://api.openai.com/v1', $3, $4, $2)",
    )
    .bind(fx.workspace)
    .bind(fx.owner)
    .bind(ct("sk-inv-personal-ok"))
    .bind(key_fingerprint("sk-inv-personal-ok", MASTER_KEY))
    .execute(&su)
    .await
    .unwrap();
    let bad_owner_personal_id: Uuid = sqlx::query_scalar(
        "INSERT INTO personal_provider_link \
           (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by) \
         VALUES ($1, $2, 'anthropic', 'https://api.anthropic.com/v1', $3, $4, $5) RETURNING id",
    )
    .bind(fx.workspace)
    .bind(suspended_member)
    .bind(ct("sk-inv-personal-suspended"))
    .bind(key_fingerprint("sk-inv-personal-suspended", MASTER_KEY))
    .bind(fx.owner)
    .fetch_one(&su)
    .await
    .unwrap();

    // 회수 1
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by, revoked_at, revoked_by) \
         VALUES ($1, $2, 'openai', 'https://api.openai.com/v1', $3, $4, $5, now(), $5)",
    )
    .bind(fx.workspace)
    .bind(revoked_holder)
    .bind(ct("sk-inv-personal-revoked"))
    .bind(key_fingerprint("sk-inv-personal-revoked", MASTER_KEY))
    .bind(fx.owner)
    .execute(&su)
    .await
    .unwrap();

    let mut conn = su.acquire().await.unwrap();
    let report = collect_model_vault_legacy_inventory(
        &mut conn,
        "production",
        false,
        &EgressPolicy::default(),
    )
    .await
    .expect("collect inventory");

    assert_eq!(report.counts.primary, 1);
    assert_eq!(report.counts.disabled_fallback, 2);
    assert_eq!(report.counts.active_personal, 2);
    assert_eq!(report.counts.revoked, 1);
    assert_eq!(report.counts.unknown_format, 1);
    assert_eq!(report.installation_owned_team_rows, 3);
    assert_eq!(report.auto_registered_workspace_team_keys, 0);

    assert_eq!(report.quarantine.len(), 3);
    assert!(report.quarantine.iter().any(|q| {
        q.row_id == bad_dest_hop_id
            && q.reasons == vec![QuarantineReason::DestinationLedgerMismatch]
            && q.owner_scope == LegacyOwnerScope::Installation
            && q.reissue_required
    }));
    assert!(report.quarantine.iter().any(|q| {
        q.row_id == bad_owner_personal_id
            && q.reasons == vec![QuarantineReason::OwnerLedgerMismatch]
            && q.reissue_required
    }));
    assert!(report.quarantine.iter().any(|q| {
        q.row_id == unknown_fmt_id
            && q.reasons == vec![QuarantineReason::UnknownEnvelopeFormat]
            && q.reissue_required
    }));

    // Acceptance #7: provider_link and provider_link_chain remain installation-scoped (no workspace_id column)
    // and remain invisible under ordinary tenant transactions.
    let ws_cols: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM information_schema.columns \
          WHERE table_schema = 'public' \
            AND table_name IN ('provider_link', 'provider_link_chain') \
            AND column_name = 'workspace_id'",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(ws_cols, 0);

    let tenant_sees_team = with_tenant_tx(&app_pool, fx.workspace, |conn| {
        Box::pin(async move {
            let link = momo_settings::read_link(conn).await?;
            let chain = momo_settings::read_chain(conn).await?;
            Ok((link.is_some(), chain.len()))
        })
    })
    .await
    .unwrap();
    assert_eq!(tenant_sees_team, (false, 0));

    clear_model_vault_tables(&su).await;
}

/// ADR-0228 D4 / #6456 H1: worker OAuth refresh keeps legacy format-1 team rows
/// on format 1 even with the write switch ON (never crossing the first-new-write
/// rollback boundary), and round-trips already-v2 team rows with exact row-bound
/// column guards while closing loudly when installation id is missing.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + #6456 migration applied"]
async fn worker_oauth_refresh_preserves_legacy_format_when_switch_on_and_round_trips_v2_envelope() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_model_vault_tables(&su).await;
    let fx = seed_operator_and_personal_agent(&su, "oauth-reseal").await;

    const BASE_URL: &str = "https://chatgpt.com/backend-api/codex";

    // (1) Legacy format-1 team OAuth row with write switch ON -> stays format 1 & reads back.
    let mut legacy_oauth = OpenAiOAuthCredential::from_refresh_token("rt-legacy-seed");
    legacy_oauth.access_token = Some("at-legacy-expired".to_string());
    legacy_oauth.expires_at_ms = Some(1);
    let legacy_ct = seal_bearer(
        &LinkCredential::OpenAiOAuth(Box::new(legacy_oauth)).to_sealed_plaintext(),
        MASTER_KEY,
    )
    .unwrap();
    {
        let mut conn = worker_pool.acquire().await.unwrap();
        upsert_link(&mut conn, BASE_URL, &legacy_ct, "external-hermes", fx.owner)
            .await
            .expect("seed legacy oauth link");
    }

    let switch_on_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let refresher_1 = Arc::new(MockTokenRefresher::answering(RefreshedTokens {
        access_token: "at-legacy-rotated-1".to_string(),
        refresh_token: Some("rt-legacy-rotated-1".to_string()),
        expires_in_secs: Some(3600),
    }));
    let worker_1 = build_worker_with_refresher(
        worker_pool.clone(),
        switch_on_cfg.clone(),
        ProviderConfig::default(),
        refresher_1,
    );
    let mut transport_1 = worker_1.resolve_transport().await;
    assert_eq!(transport_1.endpoint.source, "database");
    assert!(transport_1.is_oauth());
    worker_1
        .refresh_and_reseal(&mut transport_1)
        .await
        .expect("legacy oauth refresh with switch ON must succeed");

    type LegacyRowState = (i16, Option<String>, Option<Vec<u8>>, Option<Vec<u8>>);
    let (fmt_1, pfmt_1, env_1, ct_1): LegacyRowState = sqlx::query_as(
        "SELECT envelope_format, provider_format, sealed_envelope, bearer_ciphertext \
           FROM provider_link WHERE id = true",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fmt_1, MODEL_ENVELOPE_FORMAT_LEGACY);
    assert!(pfmt_1.is_none());
    assert!(env_1.is_none());
    let ct_1 = ct_1.expect("legacy ciphertext remains populated");
    let parsed_1 = LinkCredential::parse(&open_bearer(&ct_1, MASTER_KEY).unwrap());
    assert_eq!(
        parsed_1.as_openai_oauth().unwrap().refresh_token,
        "rt-legacy-rotated-1"
    );

    let reader_worker_1 = build_worker(
        worker_pool.clone(),
        switch_on_cfg.clone(),
        ProviderConfig::default(),
    );
    let reopened_1 = reader_worker_1.resolve_transport().await;
    assert_eq!(reopened_1.endpoint.source, "database");
    assert_eq!(reopened_1.endpoint.bearer, "at-legacy-rotated-1");

    // Legacy row still saves rotated tokens when worker has no installation_id.
    let switch_on_no_inst = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: None,
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let refresher_2 = Arc::new(MockTokenRefresher::answering(RefreshedTokens {
        access_token: "at-legacy-rotated-2".to_string(),
        refresh_token: Some("rt-legacy-rotated-2".to_string()),
        expires_in_secs: Some(3600),
    }));
    let worker_2 = build_worker_with_refresher(
        worker_pool.clone(),
        switch_on_no_inst.clone(),
        ProviderConfig::default(),
        refresher_2,
    );
    let mut transport_2 = worker_2.resolve_transport().await;
    worker_2
        .refresh_and_reseal(&mut transport_2)
        .await
        .expect("legacy oauth refresh without installation_id must still save on v1 path");
    let reopened_2 = build_worker(
        worker_pool.clone(),
        switch_on_no_inst.clone(),
        ProviderConfig::default(),
    )
    .resolve_transport()
    .await;
    assert_eq!(reopened_2.endpoint.source, "database");
    assert_eq!(reopened_2.endpoint.bearer, "at-legacy-rotated-2");

    // (2) Already-v2 team OAuth row -> re-seals in v2 with exact column guard & reads back.
    let v2_cred_id = Uuid::new_v4();
    let mut v2_oauth = OpenAiOAuthCredential::from_refresh_token("rt-v2-seed");
    v2_oauth.access_token = Some("at-v2-expired".to_string());
    v2_oauth.expires_at_ms = Some(1);
    let v2_binding = ModelVaultBinding {
        installation_id: INSTALLATION_ID.to_string(),
        purpose: ModelCredentialPurpose::InstanceTeamPrimary,
        credential_row_id: v2_cred_id,
        provider: "openai".to_string(),
        allowed_destination: BASE_URL.to_string(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: 1,
        scope: ModelCredentialScope::Installation,
    };
    let mk = switch_on_cfg.active_master_key(MASTER_KEY).unwrap();
    let v2_env = seal_v2(
        &LinkCredential::OpenAiOAuth(Box::new(v2_oauth)).to_sealed_plaintext(),
        &v2_binding,
        &mk,
    )
    .unwrap();
    let stored_v2 = {
        let mut conn = worker_pool.acquire().await.unwrap();
        upsert_link_envelope(
            &mut conn,
            &NewProviderLinkEnvelope {
                credential_id: v2_cred_id,
                base_url: BASE_URL,
                mode: "external-hermes",
                provider_format: "openai",
                envelope: &v2_env,
                updated_by: fx.owner,
            },
        )
        .await
        .expect("seed v2 oauth link")
    };

    // Guard check: `reseal_link_envelope` rejects mismatched provider_format (0 rows -> Err).
    {
        let mut conn = worker_pool.acquire().await.unwrap();
        let mismatch_err = reseal_link_envelope(
            &mut conn,
            &ResealProviderLinkEnvelope {
                envelope: &v2_env,
                expected_credential_id: v2_cred_id,
                expected_provider_format: "anthropic",
                expected_base_url: BASE_URL,
                expected_updated_at_ms: stored_v2.updated_at_ms,
            },
        )
        .await;
        assert!(
            mismatch_err.is_err(),
            "reseal_link_envelope must fail when provider_format disagrees with the row"
        );
    }

    // Even with switch OFF, an already-v2 row stays v2 on refresh and round-trips.
    let switch_off_with_inst = ModelVaultConfig {
        new_envelope_write_enabled: false,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let refresher_v2 = Arc::new(MockTokenRefresher::answering(RefreshedTokens {
        access_token: "at-v2-rotated-1".to_string(),
        refresh_token: Some("rt-v2-rotated-1".to_string()),
        expires_in_secs: Some(3600),
    }));
    let worker_v2 = build_worker_with_refresher(
        worker_pool.clone(),
        switch_off_with_inst.clone(),
        ProviderConfig::default(),
        refresher_v2,
    );
    let mut transport_v2 = worker_v2.resolve_transport().await;
    assert_eq!(transport_v2.endpoint.source, "database");
    assert!(transport_v2.is_oauth());
    worker_v2
        .refresh_and_reseal(&mut transport_v2)
        .await
        .expect("v2 oauth refresh must round-trip in v2");

    type V2RowState = (i16, Option<i32>, Option<i32>, Option<String>, bool, bool);
    let (fmt_2, body_gen_2, wrap_gen_2, pfmt_2, legacy_null_2, sealed_present_2): V2RowState =
        sqlx::query_as(
            "SELECT envelope_format, envelope_body_generation, envelope_wrap_generation, \
                    provider_format, bearer_ciphertext IS NULL, sealed_envelope IS NOT NULL \
               FROM provider_link WHERE id = true",
        )
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(fmt_2, MODEL_ENVELOPE_FORMAT_V2);
    assert_eq!(body_gen_2, Some(2));
    assert_eq!(wrap_gen_2, Some(1));
    assert_eq!(pfmt_2.as_deref(), Some("openai"));
    assert!(legacy_null_2);
    assert!(sealed_present_2);

    let reopened_v2 = build_worker(
        worker_pool.clone(),
        switch_off_with_inst.clone(),
        ProviderConfig::default(),
    )
    .resolve_transport()
    .await;
    assert_eq!(reopened_v2.endpoint.source, "database");
    assert_eq!(reopened_v2.endpoint.bearer, "at-v2-rotated-1");

    {
        let mut conn = worker_pool.acquire().await.unwrap();
        let stored_after = read_link(&mut conn).await.unwrap().expect("v2 row");
        let opened = decrypt_link_for_vault(
            &stored_after,
            &switch_off_with_inst.reader(MASTER_KEY).unwrap(),
        )
        .expect("v2 row opens cleanly after reseal");
        assert_eq!(
            opened.credential.as_openai_oauth().unwrap().refresh_token,
            "rt-v2-rotated-1"
        );
    }

    // Worker without installation_id closes on a v2 row and refuses refresh without spending a rotation.
    let no_inst_refresher = Arc::new(MockTokenRefresher::answering(RefreshedTokens {
        access_token: "at-never-used".to_string(),
        refresh_token: Some("rt-never-used".to_string()),
        expires_in_secs: Some(3600),
    }));
    let no_inst_worker = build_worker_with_refresher(
        worker_pool.clone(),
        switch_on_no_inst,
        ProviderConfig::default(),
        Arc::clone(&no_inst_refresher) as Arc<dyn TokenRefresher>,
    );
    let closed = no_inst_worker.resolve_transport().await;
    assert_eq!(closed.endpoint.source, VAULT_CLOSED_SOURCE);
    assert!(closed.endpoint.bearer.is_empty());

    let mut reopened_v2_mut = reopened_v2;
    let err = no_inst_worker
        .refresh_and_reseal(&mut reopened_v2_mut)
        .await
        .expect_err("v2 refresh without installation_id must fail closed");
    assert!(matches!(err, RefreshError::VaultClosed(_)));
    assert!(no_inst_refresher.calls().is_empty());

    clear_model_vault_tables(&su).await;
}
