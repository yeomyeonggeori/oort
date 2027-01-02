//! #6665 (ADR-0228 D4 금1 ②-1) — Isolated PostgreSQL conformance suite for
//! moving model key sealing on the 3 registration paths into `momo-agent-worker`.
//!
//! Run against an isolated PostgreSQL instance:
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!     --test model_vault_seal_pg -- --ignored --test-threads=1
//! ```
//!
//! Covers:
//! - Acceptance #2: All 3 paths (team primary, team fallback, personal assigned)
//!   register through `momo-agent-worker`'s internal seal door (even when API
//!   holds NO `PROVIDER_LINK_MASTER_KEY`) and the stored row is opened by
//!   `momo-agent-worker` to complete one real agent turn per path.
//! - Acceptance #3: When the worker seal door is unreachable, all 3 paths fail
//!   closed (503 `model_vault_sealer_unavailable`) with 0 DB changes and 0
//!   API-sealed rows (API cannot hold a master).
//! - Acceptance #4: Missing internal credential, wrong credential, expired
//!   request, and other `installation_id` are all rejected with 0 seals; valid
//!   credential succeeds.
//! - Acceptance #5: Purpose ↔ scope mismatches (installation-scoped purpose with
//!   `workspace_id` / `owner_member_id`, personal purpose missing
//!   `owner_member_id` / `workspace_id`) are rejected with 0 seals.
//! - Acceptance #6: Plaintext canary markers appear 0 times across HTTP
//!   responses, logs, errors, `audit_log`, and all DB queue tables (`outbox`,
//!   etc.); responses carry reference + masked state.
//! - Acceptance #7: Sending the same registration twice leaves exactly 1
//!   credential row (all 3 paths).
//! - Acceptance #8: Switch OFF (default) writes pre-PR legacy format 1 rows
//!   openable by `open_bearer`; switch ON writes v2 row-bound rows opened by
//!   `momo-agent-worker`.

#[path = "common/http.rs"]
mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;
use tracing::field::{Field, Visit};
use tracing::Subscriber;

use common::{
    login, serve_state, spawn_worker_seal_door, DEFAULT_REALTIME_URL, TEST_JWT_SECRET,
    TEST_PASSWORD,
};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::config::ModelVaultSealServerConfig;
use momo_agent_worker::provider::{ChatProvider, MockChatProvider};
use momo_agent_worker::vault_seal_door::{
    build_vault_seal_router, fill_missing_key_masks, ProbeDoorDeps, VaultSealDoorState,
    MODEL_VAULT_CUTOVER_LOCK_DOMAIN,
};
use momo_agent_worker::{AgentWorker, DrainStats, WorkerConfig};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_provider_probe::{
    GuardedProviderProbe, HostLookup, HttpModelVaultSealClient, ModelVaultSealClient, ProbeMethod,
    ProbeOutcome, ProbeReport, ProbeTarget, ProviderProbe, SealClientError,
    DEFAULT_VAULT_SEAL_TIMEOUT,
};
use momo_server::config::SettingsConfig;
use momo_server::routes::provider_link::{
    MODEL_VAULT_CLOSED_CODE, MODEL_VAULT_MASK_MISSING, MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
    MODEL_VAULT_WRITE_HELD_CODE,
};
use momo_server::AppState;
use momo_settings::{
    collect_model_vault_legacy_inventory, decrypt_chain_entry_for_vault, decrypt_link_for_vault,
    decrypt_personal_link_for_vault, generate_seal_nonce, key_fingerprint, open_bearer, read_chain,
    read_link, read_owner_key_for_agent, redacted_endpoint_label, replace_chain_entries,
    seal_bearer, seal_v2, sign_seal_request, upsert_agent_pin, upsert_link_envelope,
    ChainWriteEntry, EgressPolicy, LinkCredential, ModelCredentialPurpose, ModelCredentialScope,
    ModelVaultBinding, ModelVaultConfig, ModelVaultPhotoRequest, ModelVaultPhotoResponse,
    ModelVaultProbeRequest, ModelVaultProbeResponse, ModelVaultSealRequest, ModelVaultSealResponse,
    NewProviderLinkEnvelope, PinKind, ProviderConfig, ProviderMode, SealAuditContext, SealPayload,
    SealPlaintext, MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_FORMAT_V2,
    MODEL_ENVELOPE_VERSION_V2, MODEL_VAULT_PROBE_PATH, MODEL_VAULT_SEAL_PATH,
    PERSONAL_LINK_REVOKED_ACTION, VAULT_SEAL_EXP_HEADER, VAULT_SEAL_INSTANCE_HEADER,
    VAULT_SEAL_NONCE_HEADER, VAULT_SEAL_SIG_HEADER, VAULT_SEAL_TS_HEADER,
};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
    test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

const MASTER_KEY: &str = concat!("CANARY_MASTER_", "KEY_6665_", "NEVER_LEAK_EVER");
const INTERNAL_AUTH_KEY: &str = concat!(
    "a1b2c3d4e5f6",
    "a1b2c3d4e5f6",
    "a1b2c3d4e5f6",
    "a1b2c3d4e5f6"
);
const WRONG_AUTH_KEY: &str = concat!(
    "999988887777",
    "666655554444",
    "333322221111",
    "0000abcdef01"
);
const INSTALLATION_ID: &str = "inst-seal-pg-6665";
const OTHER_INSTALLATION_ID: &str = "inst-other-pg-6665";
const MASTER_KEY_REF: &str = "pg-model-master-v1";

struct Fixture {
    workspace: Uuid,
    owner: Uuid,
    email: String,
    channel: Uuid,
    team_agent: Uuid,
    pinned_agent: Uuid,
    personal_agent: Uuid,
}

async fn clear_tables(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep residual agent_jobs");
    for table in [
        "agent_provider_pin",
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
        "personal_provider_link",
        "model_vault_cutover_state",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("clear table");
    }
}

async fn seed_fixture(su: &PgPool, tag: &str) -> Fixture {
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
    let email = format!("{owner}@seal6665.test");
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

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', $3, $4)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("ch-{tag}"))
    .bind(owner)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel_seq");

    let team_agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(team_agent)
    .bind(workspace)
    .bind(format!("team-{}", team_agent.simple()))
    .execute(su)
    .await
    .expect("team agent member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(team_agent)
    .execute(su)
    .await
    .expect("team agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, \
                            classification, classification_status, classification_source, \
                            classified_at, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'team-model', 'agent', 'https://placeholder.invalid/v1', \
                 'team', 'classified', 'team_registration', now(), 4, 50, $3)",
    )
    .bind(team_agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("team agent");

    let pinned_agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(pinned_agent)
    .bind(workspace)
    .bind(format!("pin-{}", pinned_agent.simple()))
    .execute(su)
    .await
    .expect("pinned agent member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(pinned_agent)
    .execute(su)
    .await
    .expect("pinned agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, \
                            classification, classification_status, classification_source, \
                            classified_at, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'fallback-model', 'agent', 'https://placeholder.invalid/v1', \
                 'team', 'classified', 'team_registration', now(), 4, 50, $3)",
    )
    .bind(pinned_agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("pinned agent");

    // Personal owner_only agent satisfying CHECK `agent_owner_only_shape` and
    // `agent_classification_shape_ck`.
    let personal_agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(personal_agent)
    .bind(workspace)
    .bind(format!("pers-{}", personal_agent.simple()))
    .execute(su)
    .await
    .expect("personal agent member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(personal_agent)
    .execute(su)
    .await
    .expect("personal agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, \
                            owner_human_id, invocation_scope, uses_owner_key, \
                            classification, classification_status, classification_source, \
                            classified_at, max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'personal-model', 'agent', 'https://personal.invalid/v1', \
                 $3, 'owner_only', true, 'personal', 'classified', 'legacy_assigned_key', \
                 now(), 4, 50)",
    )
    .bind(personal_agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("owner_only personal agent");

    for member in [owner, team_agent, pinned_agent, personal_agent] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }

    Fixture {
        workspace,
        owner,
        email,
        channel,
        team_agent,
        pinned_agent,
        personal_agent,
    }
}

async fn enqueue_mention(pool: &PgPool, fx: &Fixture, agent_id: Uuid, model: &str) -> Uuid {
    let (workspace_id, channel_id, human) = (fx.workspace, fx.channel, fx.owner);
    let model = model.to_string();
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let sent = send_message_in_tx(
                conn,
                workspace_id,
                NewMessage::text(channel_id, human, "답해 줘".to_string()),
            )
            .await?;
            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: agent_id,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": "답해 줘",
                        "depth": 0,
                    }),
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "publish",
                &json!({
                    "run_id": created.id,
                    "workspace_id": workspace_id,
                    "channel_id": channel_id,
                    "agent_member_id": agent_id,
                    "author_member_id": human,
                    "trigger_message_id": sent.message.id,
                    "trigger_message_seq": sent.message.seq,
                    "model": model,
                    "model_source": "agent",
                    "prompt": "답해 줘",
                    "recent_messages": [{
                        "message_id": sent.message.id,
                        "channel_id": channel_id,
                        "seq": sent.message.seq,
                        "author_member_id": human,
                        "author_kind": "human",
                        "author_display": "operator",
                        "type": "text",
                        "body": "답해 줘",
                    }],
                    "max_output_tokens": 256,
                    "depth": 0,
                    "delivery": "worker",
                    "created_from": "server.message_send.agent_mention.v0",
                }),
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(created.id)
        })
    })
    .await
    .expect("enqueue mention")
}

async fn drain_jobs(worker: &AgentWorker) -> DrainStats {
    let mut total = DrainStats::default();
    for _ in 0..8 {
        let stats = worker.drain_once().await.expect("drain_once");
        total.claimed += stats.claimed;
        total.answered += stats.answered;
        total.skipped += stats.skipped;
        total.failed += stats.failed;
        if stats.claimed == 0 {
            break;
        }
    }
    total
}

fn build_worker(
    worker_pool: PgPool,
    provider: Arc<MockChatProvider>,
    model_vault: ModelVaultConfig,
) -> AgentWorker {
    let mut cfg = WorkerConfig::for_target(database_url())
        .with_model_vault(model_vault)
        .with_model_vault_seal(ModelVaultSealServerConfig {
            host: "127.0.0.1".to_string(),
            port: 0,
            internal_auth_key: Some(INTERNAL_AUTH_KEY.to_string()),
        });
    cfg.claim_batch_size = 10;
    cfg.provider_link_master_key = Some(MASTER_KEY.to_string());
    cfg.provider = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: "https://env-unused-6665.example.com/v1".to_string(),
        bearer: concat!("sk", "-", "env-unused-6665").to_string(),
        allow_local_loopback: false,
    };
    AgentWorker::new(worker_pool, provider as Arc<dyn ChatProvider>, cfg)
}

async fn assert_two_worker_restarts(
    worker_pool: &PgPool,
    fx: &Fixture,
    vault_cfg: &ModelVaultConfig,
    [primary, backup, personal]: [&str; 3],
) {
    // Restart twice in the deployed read-only rollout mode. The writer
    // switch is not needed to open an existing row or its original generation.
    for _ in 0..2 {
        let read_config = ModelVaultConfig {
            new_envelope_write_enabled: false,
            ..vault_cfg.clone()
        };
        // The integration runner passes the actual installer output. Normal
        // cargo-only runs retain the fixed test key and need no installer.
        let master = match std::env::var_os("OORT_TEST_MOVED_MODEL_FILE") {
            Some(path) => {
                let line = std::fs::read_to_string(path).expect("worker env file");
                let value = line
                    .trim_end()
                    .strip_prefix("PROVIDER_LINK_MASTER_KEY=")
                    .unwrap();
                assert!(value == MASTER_KEY, "upgrade changed the master");
                value.to_owned()
            }
            None => MASTER_KEY.to_owned(),
        };
        let mut config =
            WorkerConfig::for_target(database_url()).with_model_vault(read_config.clone());
        config.provider_link_master_key = Some(master.clone());
        let restarted = AgentWorker::new(
            worker_pool.clone(),
            Arc::new(MockChatProvider::echo()),
            config,
        );
        assert_eq!(restarted.resolve_transport().await.endpoint.bearer, primary);
        // Worker opens all 3 rows cleanly.
        let reader = read_config.reader(&master).unwrap();
        let mut conn = worker_pool.acquire().await.unwrap();
        let stored_link = read_link(&mut conn).await.unwrap().expect("primary row");
        assert_eq!(
            decrypt_link_for_vault(&stored_link, &reader)
                .unwrap()
                .credential
                .presentable_bearer(),
            primary
        );
        let stored_chain = read_chain(&mut conn).await.unwrap();
        assert_eq!(
            decrypt_chain_entry_for_vault(&stored_chain[0], &reader)
                .unwrap()
                .bearer,
            backup
        );
        let stored_personal = read_owner_key_for_agent(&mut conn, fx.workspace, fx.personal_agent)
            .await
            .unwrap()
            .expect("personal row");
        assert_eq!(
            decrypt_personal_link_for_vault(&stored_personal, fx.workspace, &reader)
                .unwrap()
                .credential
                .presentable_bearer(),
            personal
        );
    }
}

async fn spawn_door_from_worker(worker: &AgentWorker) -> (String, VaultSealDoorState) {
    let door_state = worker.vault_seal_door_state();
    let router = build_vault_seal_router(door_state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind seal door");
    let addr = listener.local_addr().expect("door addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (format!("http://{addr}"), door_state)
}

async fn boot_api_with_sealer(
    app_pool: PgPool,
    operator_email: &str,
    model_vault: ModelVaultConfig,
    sealer: Option<Arc<dyn ModelVaultSealClient>>,
) -> String {
    let mut state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        env_provider: ProviderConfig::default(),
        platform_admin_emails: vec![operator_email.to_ascii_lowercase()],
        environment: "local".to_string(),
    })
    .with_model_vault(model_vault);
    if let Some(sealer) = sealer {
        state = state.with_model_vault_sealer(sealer);
    }
    serve_state(state).await
}

#[derive(Default)]
struct LogCapture(Arc<Mutex<String>>);

struct LogBuf<'a>(&'a mut String);

impl Visit for LogBuf<'_> {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        use std::fmt::Write as _;
        let _ = write!(self.0, "{}={:?} ", field.name(), value);
    }
}

impl Subscriber for LogCapture {
    fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
        true
    }
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        let mut guard = self.0.lock().unwrap_or_else(|p| p.into_inner());
        event.record(&mut LogBuf(&mut guard));
        guard.push('\n');
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

/// Scan every audit / queue / async-job table in Postgres for canary leaks.
async fn assert_zero_canaries_in_db_audit_and_queues(su: &PgPool, canaries: &[&str]) {
    let queue_tables = [
        "audit_log",
        "outbox",
        "huddle_transcription_job",
        "unfurl_job",
        "push_dispatch_log",
        "hosted_agent_inbox_event",
        "hosted_agent_doorbell_ring",
        "scheduled_message",
        "agent_run",
        "message",
    ];
    for table in queue_tables {
        let rows: Vec<String> =
            sqlx::query_scalar(&format!("SELECT row_to_json(t)::text FROM {table} AS t"))
                .fetch_all(su)
                .await
                .unwrap_or_else(|e| panic!("scan table {table}: {e}"));
        let joined = rows.join("\n");
        for &canary in canaries {
            assert!(
                !joined.contains(canary),
                "canary `{canary}` leaked into DB table `{table}`"
            );
        }
    }
}

/// Acceptance #2, #6, #7, #8 (switch OFF default):
/// - API holds NO `PROVIDER_LINK_MASTER_KEY` at all — proves zero API-side
///   sealing and zero post-save decryption!
/// - All 3 registration paths go through `momo-agent-worker`'s seal door,
///   write pre-PR legacy format 1 rows, return masked state, leave exactly 1
///   row on duplicate registration, leak 0 canaries across responses /
///   `audit_log` / `outbox`, and each stored row is opened by `momo-agent-worker`
///   to complete one real agent turn.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn three_paths_seal_via_worker_complete_real_turns_dedup_and_leak_zero_canaries() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_tables(&su).await;
    let fx = seed_fixture(&su, "seal-v1").await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: false,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(
        worker_pool.clone(),
        Arc::clone(&provider),
        vault_cfg.clone(),
    );
    let (door_origin, door_state) = spawn_door_from_worker(&worker).await;
    let client = Arc::new(
        HttpModelVaultSealClient::new(
            &door_origin,
            INSTALLATION_ID,
            INTERNAL_AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .expect("seal client"),
    );

    // API has no master setting! Registration & response building
    // MUST succeed without API ever touching the master key.
    let api_base =
        boot_api_with_sealer(app_pool.clone(), &fx.email, vault_cfg.clone(), Some(client)).await;
    let http = reqwest::Client::new();
    let token = login(&http, &api_base, fx.workspace, &fx.email).await;

    const PRIMARY_SECRET: &str = concat!("sk", "-", "CANARY_PRIMARY_6665_1111");
    const FALLBACK_SECRET: &str = concat!("sk", "-", "CANARY_FALLBACK_6665_2222");
    const PERSONAL_SECRET: &str = concat!("sk", "-", "CANARY_PERSONAL_6665_3333");
    const PRIMARY_URL: &str = "https://primary-6665.example.com/v1";
    const FALLBACK_URL: &str = "https://fallback-6665.example.com/v1";
    const PERSONAL_URL: &str = "https://personal-6665.example.com/v1";

    let mut observed_responses = String::new();

    // --- Path 1: Team primary (`PUT /v1/provider/link`) + duplicate registration ---
    let put_primary_body = json!({
        "baseUrl": PRIMARY_URL,
        "bearer": PRIMARY_SECRET,
        "format": "openai",
    });
    let r1 = http
        .put(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&put_primary_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 200);
    let r1_text = r1.text().await.unwrap();
    let r1_json: Value = serde_json::from_str(&r1_text).unwrap();
    assert_eq!(r1_json["configured"], json!(true));
    assert_eq!(r1_json["bearerConfigured"], json!(true));
    assert_eq!(r1_json["bearerLast4"], json!("1111"));
    observed_responses.push_str(&r1_text);

    // Send the same primary registration a second time -> still 1 row (Acceptance #7).
    let r1_dup = http
        .put(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&put_primary_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r1_dup.status().as_u16(), 200);
    observed_responses.push_str(&r1_dup.text().await.unwrap());
    let primary_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM provider_link")
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(
        primary_count, 1,
        "duplicate primary registration must leave 1 row"
    );

    // --- Path 2: Team fallback (`PUT /v1/provider/link/chain`) + duplicate registration ---
    let put_chain_body = json!({
        "entries": [{
            "position": 1,
            "baseUrl": FALLBACK_URL,
            "bearer": FALLBACK_SECRET,
            "mode": "external-hermes",
            "enabled": true,
        }]
    });
    let r2 = http
        .put(format!("{api_base}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&put_chain_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 200);
    let r2_text = r2.text().await.unwrap();
    let r2_json: Value = serde_json::from_str(&r2_text).unwrap();
    assert_eq!(r2_json["fallbackCount"], json!(1));
    assert_eq!(r2_json["entries"][1]["bearerLast4"], json!("2222"));
    observed_responses.push_str(&r2_text);

    let r2_dup = http
        .put(format!("{api_base}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&put_chain_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r2_dup.status().as_u16(), 200);
    observed_responses.push_str(&r2_dup.text().await.unwrap());
    let chain_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM provider_link_chain")
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(
        chain_count, 1,
        "duplicate chain registration must leave 1 row"
    );

    // --- Path 3: Personal assigned (`POST /v1/workspaces/{ws}/personal-keys`) + duplicate ---
    let post_personal_body = json!({
        "ownerMemberId": fx.owner,
        "format": "openai",
        "baseUrl": PERSONAL_URL,
        "apiKey": PERSONAL_SECRET,
        "label": "내 테스트 키",
    });
    let r3 = http
        .post(format!(
            "{api_base}/v1/workspaces/{}/personal-keys",
            fx.workspace
        ))
        .bearer_auth(&token)
        .json(&post_personal_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status().as_u16(), 201);
    let r3_text = r3.text().await.unwrap();
    let r3_json: Value = serde_json::from_str(&r3_text).unwrap();
    assert!(r3_json["id"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(r3_json["status"], json!("active"));
    observed_responses.push_str(&r3_text);

    // Duplicate active personal key registration -> 409, row count remains 1 (Acceptance #7).
    let r3_dup = http
        .post(format!(
            "{api_base}/v1/workspaces/{}/personal-keys",
            fx.workspace
        ))
        .bearer_auth(&token)
        .json(&post_personal_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r3_dup.status().as_u16(), 409);
    let r3_dup_text = r3_dup.text().await.unwrap();
    let r3_dup_json: Value = serde_json::from_str(&r3_dup_text).unwrap();
    let dup_code = r3_dup_json["error"]["code"].as_str().unwrap_or("");
    assert!(
        dup_code == "personal_key_owner_has_active_key"
            || dup_code == "personal_key_already_attached",
        "unexpected duplicate error code: {r3_dup_text}"
    );
    observed_responses.push_str(&r3_dup_text);
    let personal_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM personal_provider_link WHERE workspace_id = $1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        personal_count, 1,
        "duplicate personal registration must leave 1 row"
    );

    // Worker performed the sealing (not API).
    assert!(door_state.seal_count() >= 5);

    // --- Acceptance #8 (switch OFF default): pre-PR legacy format 1 in all 3 tables ---
    for (table, expected_plain) in [
        ("provider_link", PRIMARY_SECRET),
        ("provider_link_chain", FALLBACK_SECRET),
        ("personal_provider_link", PERSONAL_SECRET),
    ] {
        let (fmt, has_v2, ct): (i16, bool, Option<Vec<u8>>) = sqlx::query_as(&format!(
            "SELECT envelope_format, sealed_envelope IS NOT NULL, bearer_ciphertext FROM {table} LIMIT 1"
        ))
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(
            fmt, MODEL_ENVELOPE_FORMAT_LEGACY,
            "{table} must stay format 1 when switch OFF"
        );
        assert!(
            !has_v2,
            "{table} must leave sealed_envelope NULL when switch OFF"
        );
        let ct = ct.expect("legacy bearer_ciphertext present");
        let opened = open_bearer(&ct, MASTER_KEY).expect("pre-PR open_bearer reads legacy row");
        assert_eq!(
            LinkCredential::parse(&opened).presentable_bearer(),
            expected_plain,
            "{table} legacy plaintext mismatch"
        );
    }

    assert_two_worker_restarts(
        &worker_pool,
        &fx,
        &vault_cfg,
        [PRIMARY_SECRET, FALLBACK_SECRET, PERSONAL_SECRET],
    )
    .await;

    // --- Acceptance #2: Worker opens all 3 rows and executes 1 real turn per path ---
    // Pin `pinned_agent` to chain position 1 (`FALLBACK_URL`).
    {
        let fallback_label = redacted_endpoint_label(FALLBACK_URL);
        let mut conn = su.acquire().await.unwrap();
        upsert_agent_pin(
            &mut conn,
            fx.workspace,
            fx.pinned_agent,
            PinKind::TeamLink,
            Some(1),
            Some(&fallback_label),
            fx.owner,
        )
        .await
        .expect("pin agent to fallback position 1");
    }

    // Turn 1: team primary
    let run_primary = enqueue_mention(&su, &fx, fx.team_agent, "team-model").await;
    assert_eq!(drain_jobs(&worker).await.answered, 1);

    // Turn 2: team fallback (pinned to chain position 1)
    let run_fallback = enqueue_mention(&su, &fx, fx.pinned_agent, "fallback-model").await;
    assert_eq!(drain_jobs(&worker).await.answered, 1);

    // Turn 3: personal assigned (`owner_only` + `uses_owner_key`)
    let run_personal = enqueue_mention(&su, &fx, fx.personal_agent, "personal-model").await;
    assert_eq!(drain_jobs(&worker).await.answered, 1);

    for (label, run_id) in [
        ("primary", run_primary),
        ("fallback", run_fallback),
        ("personal", run_personal),
    ] {
        let status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(run_id)
            .fetch_one(&su)
            .await
            .unwrap();
        assert_eq!(status, "succeeded", "{label} turn must succeed");
    }

    let calls = provider.calls();
    assert_eq!(calls.len(), 3, "expected 3 real model calls (one per path)");
    assert_eq!(calls[0].base_url, PRIMARY_URL);
    assert_eq!(calls[0].bearer, PRIMARY_SECRET);
    assert_eq!(calls[1].base_url, FALLBACK_URL);
    assert_eq!(calls[1].bearer, FALLBACK_SECRET);
    assert_eq!(calls[2].base_url, PERSONAL_URL);
    assert_eq!(calls[2].bearer, PERSONAL_SECRET);

    // --- Acceptance #6: Zero canary leaks across responses, audit_log, and ALL DB queue tables ---
    let canaries = [
        "CANARY_PRIMARY_6665",
        "CANARY_FALLBACK_6665",
        "CANARY_PERSONAL_6665",
        MASTER_KEY,
        INTERNAL_AUTH_KEY,
    ];
    for canary in canaries {
        assert!(
            !observed_responses.contains(canary),
            "canary leaked in HTTP response: {canary}"
        );
    }
    assert_zero_canaries_in_db_audit_and_queues(&su, &canaries).await;

    clear_tables(&su).await;
}

/// Acceptance #3: When the worker seal door is unreachable, ALL 3 registration
/// paths fail closed (503 `model_vault_sealer_unavailable`) with 0 DB changes
/// and 0 API-sealed rows — API cannot hold a master.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn unreachable_worker_fails_all_three_paths_with_zero_db_writes() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    clear_tables(&su).await;
    let fx = seed_fixture(&su, "seal-down").await;

    // Bind then immediately drop a listener so the port is guaranteed unreachable.
    let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: false,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let dead_client = Arc::new(
        HttpModelVaultSealClient::new(
            &format!("http://{dead_addr}"),
            INSTALLATION_ID,
            INTERNAL_AUTH_KEY,
            Duration::from_secs(2),
        )
        .expect("dead client"),
    );

    // No local fallback when the worker is down.
    let api_base =
        boot_api_with_sealer(app_pool.clone(), &fx.email, vault_cfg, Some(dead_client)).await;
    let http = reqwest::Client::new();
    let token = login(&http, &api_base, fx.workspace, &fx.email).await;

    const CANARY_DOWN: &str = "sk-CANARY_DOWN_6665_9999";

    let r1 = http
        .put(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&json!({
            "baseUrl": "https://primary-down.example.com/v1",
            "bearer": CANARY_DOWN,
            "format": "openai",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 503);
    let b1 = r1.text().await.unwrap();
    let j1: Value = serde_json::from_str(&b1).unwrap();
    assert_eq!(
        j1["error"]["code"],
        json!(MODEL_VAULT_SEALER_UNAVAILABLE_CODE)
    );
    assert!(!b1.contains(CANARY_DOWN));

    let r2 = http
        .put(format!("{api_base}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&json!({
            "entries": [{
                "position": 1,
                "baseUrl": "https://fallback-down.example.com/v1",
                "bearer": CANARY_DOWN,
                "mode": "external-hermes",
                "enabled": true,
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 503);
    let b2 = r2.text().await.unwrap();
    let j2: Value = serde_json::from_str(&b2).unwrap();
    assert_eq!(
        j2["error"]["code"],
        json!(MODEL_VAULT_SEALER_UNAVAILABLE_CODE)
    );
    assert!(!b2.contains(CANARY_DOWN));

    let r3 = http
        .post(format!(
            "{api_base}/v1/workspaces/{}/personal-keys",
            fx.workspace
        ))
        .bearer_auth(&token)
        .json(&json!({
            "ownerMemberId": fx.owner,
            "format": "openai",
            "baseUrl": "https://personal-down.example.com/v1",
            "apiKey": CANARY_DOWN,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status().as_u16(), 503);
    let b3 = r3.text().await.unwrap();
    let j3: Value = serde_json::from_str(&b3).unwrap();
    assert_eq!(
        j3["error"]["code"],
        json!(MODEL_VAULT_SEALER_UNAVAILABLE_CODE)
    );
    assert!(!b3.contains(CANARY_DOWN));

    for table in [
        "provider_link",
        "provider_link_chain",
        "personal_provider_link",
    ] {
        let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
            .fetch_one(&su)
            .await
            .unwrap();
        assert_eq!(
            count, 0,
            "{table} must have 0 rows when worker is unreachable"
        );
    }

    let audit_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_log \
          WHERE workspace_id = $1 \
            AND action IN ('provider_link.updated', 'provider_link_chain.updated', 'personal_provider_link.issued')",
    )
    .bind(fx.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        audit_count, 0,
        "0 credential audit rows when worker is unreachable"
    );

    clear_tables(&su).await;
}

/// Acceptance #4 & #5:
/// - 4 auth negatives (missing auth, wrong key, expired request, other
///   `installation_id`) rejected with 0 seals & 0 DB rows; positive valid auth
///   succeeds.
/// - Purpose ↔ scope mismatches rejected with 0 seals & 0 DB rows.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn worker_seal_door_enforces_four_auth_negatives_and_purpose_scope_rules() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_tables(&su).await;
    let fx = seed_fixture(&su, "seal-auth").await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: false,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let (door_origin, door_state) = spawn_worker_seal_door(
        worker_pool.clone(),
        Some(MASTER_KEY.to_string()),
        vault_cfg,
        Some(INTERNAL_AUTH_KEY.to_string()),
    )
    .await;
    let url = format!("{door_origin}{MODEL_VAULT_SEAL_PATH}");
    let http = reqwest::Client::new();
    let now = chrono::Utc::now().timestamp();

    let make_primary = |inst: &str, ws: Option<Uuid>, owner: Option<Uuid>| ModelVaultSealRequest {
        installation_id: inst.to_string(),
        list: None,
        purpose: ModelCredentialPurpose::InstanceTeamPrimary,
        workspace_id: ws,
        owner_member_id: owner,
        audit: SealAuditContext {
            audit_workspace_id: fx.workspace,
            actor_member_id: fx.owner,
            via_token_id: None,
        },
        payload: SealPayload::TeamPrimary {
            credential_row_id: Uuid::new_v4(),
            provider: "openai".to_string(),
            allowed_destination: "https://auth-test-6665.example.com/v1".to_string(),
            mode: "external-hermes".to_string(),
            plaintext: SealPlaintext::new("sk-CANARY_AUTH_6665_5555"),
            expected_updated_at_ms: None,
        },
    };

    let good_body = serde_json::to_vec(&make_primary(INSTALLATION_ID, None, None)).unwrap();

    // Negative 1: Missing internal auth headers -> 401, 0 seals.
    let r1 = http
        .post(&url)
        .header("content-type", "application/json")
        .body(good_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 401);
    assert_eq!(door_state.seal_count(), 0);

    // Negative 2: Wrong internal auth key -> 401, 0 seals.
    let h_wrong = sign_seal_request(
        WRONG_AUTH_KEY,
        "POST",
        MODEL_VAULT_SEAL_PATH,
        now,
        now + 30,
        &generate_seal_nonce().unwrap(),
        INSTALLATION_ID,
        &good_body,
    );
    let r2 = http
        .post(&url)
        .header("content-type", "application/json")
        .header(VAULT_SEAL_TS_HEADER, h_wrong.timestamp_secs.to_string())
        .header(VAULT_SEAL_EXP_HEADER, h_wrong.expires_at_secs.to_string())
        .header(VAULT_SEAL_NONCE_HEADER, &h_wrong.nonce)
        .header(VAULT_SEAL_INSTANCE_HEADER, &h_wrong.installation_id)
        .header(VAULT_SEAL_SIG_HEADER, &h_wrong.signature_hex)
        .body(good_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 401);
    assert_eq!(door_state.seal_count(), 0);

    // Negative 3: Expired request -> 401, 0 seals.
    let h_exp = sign_seal_request(
        INTERNAL_AUTH_KEY,
        "POST",
        MODEL_VAULT_SEAL_PATH,
        now - 90,
        now - 10,
        &generate_seal_nonce().unwrap(),
        INSTALLATION_ID,
        &good_body,
    );
    let r3 = http
        .post(&url)
        .header("content-type", "application/json")
        .header(VAULT_SEAL_TS_HEADER, h_exp.timestamp_secs.to_string())
        .header(VAULT_SEAL_EXP_HEADER, h_exp.expires_at_secs.to_string())
        .header(VAULT_SEAL_NONCE_HEADER, &h_exp.nonce)
        .header(VAULT_SEAL_INSTANCE_HEADER, &h_exp.installation_id)
        .header(VAULT_SEAL_SIG_HEADER, &h_exp.signature_hex)
        .body(good_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status().as_u16(), 401);
    assert_eq!(door_state.seal_count(), 0);

    // Negative 4: Other installation_id -> 403, 0 seals.
    let other_body = serde_json::to_vec(&make_primary(OTHER_INSTALLATION_ID, None, None)).unwrap();
    let h_other = sign_seal_request(
        INTERNAL_AUTH_KEY,
        "POST",
        MODEL_VAULT_SEAL_PATH,
        now,
        now + 30,
        &generate_seal_nonce().unwrap(),
        OTHER_INSTALLATION_ID,
        &other_body,
    );
    let r4 = http
        .post(&url)
        .header("content-type", "application/json")
        .header(VAULT_SEAL_TS_HEADER, h_other.timestamp_secs.to_string())
        .header(VAULT_SEAL_EXP_HEADER, h_other.expires_at_secs.to_string())
        .header(VAULT_SEAL_NONCE_HEADER, &h_other.nonce)
        .header(VAULT_SEAL_INSTANCE_HEADER, &h_other.installation_id)
        .header(VAULT_SEAL_SIG_HEADER, &h_other.signature_hex)
        .body(other_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r4.status().as_u16(), 403);
    assert_eq!(door_state.seal_count(), 0);

    // Acceptance #5: Purpose ↔ scope mismatches -> 400 `scope_purpose_mismatch`, 0 seals.
    let bad_scopes = [
        make_primary(INSTALLATION_ID, Some(fx.workspace), None),
        make_primary(INSTALLATION_ID, None, Some(fx.owner)),
        ModelVaultSealRequest {
            installation_id: INSTALLATION_ID.to_string(),
            list: None,
            purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
            workspace_id: Some(fx.workspace),
            owner_member_id: None,
            audit: SealAuditContext {
                audit_workspace_id: fx.workspace,
                actor_member_id: fx.owner,
                via_token_id: None,
            },
            payload: SealPayload::PersonalAssigned {
                credential_row_id: Uuid::new_v4(),
                provider: "openai".to_string(),
                allowed_destination: "https://personal-bad-scope.example.com/v1".to_string(),
                label: None,
                plaintext: SealPlaintext::new("sk-CANARY_AUTH_6665_5555"),
                replace_link_id: None,
            },
        },
        ModelVaultSealRequest {
            installation_id: INSTALLATION_ID.to_string(),
            list: None,
            purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
            workspace_id: None,
            owner_member_id: Some(fx.owner),
            audit: SealAuditContext {
                audit_workspace_id: fx.workspace,
                actor_member_id: fx.owner,
                via_token_id: None,
            },
            payload: SealPayload::PersonalAssigned {
                credential_row_id: Uuid::new_v4(),
                provider: "openai".to_string(),
                allowed_destination: "https://personal-bad-scope.example.com/v1".to_string(),
                label: None,
                plaintext: SealPlaintext::new("sk-CANARY_AUTH_6665_5555"),
                replace_link_id: None,
            },
        },
    ];
    for bad in bad_scopes {
        let body = serde_json::to_vec(&bad).unwrap();
        let h = sign_seal_request(
            INTERNAL_AUTH_KEY,
            "POST",
            MODEL_VAULT_SEAL_PATH,
            now,
            now + 30,
            &generate_seal_nonce().unwrap(),
            INSTALLATION_ID,
            &body,
        );
        let res = http
            .post(&url)
            .header("content-type", "application/json")
            .header(VAULT_SEAL_TS_HEADER, h.timestamp_secs.to_string())
            .header(VAULT_SEAL_EXP_HEADER, h.expires_at_secs.to_string())
            .header(VAULT_SEAL_NONCE_HEADER, &h.nonce)
            .header(VAULT_SEAL_INSTANCE_HEADER, &h.installation_id)
            .header(VAULT_SEAL_SIG_HEADER, &h.signature_hex)
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status().as_u16(), 400);
        let text = res.text().await.unwrap();
        assert!(text.contains("scope_purpose_mismatch"), "{text}");
        assert!(!text.contains("CANARY_AUTH_6665_5555"), "{text}");
        assert_eq!(door_state.seal_count(), 0);
    }

    let rows_before: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM provider_link")
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(rows_before, 0);

    // Positive control: valid auth + valid scope succeeds (1 seal, 1 row).
    let client = HttpModelVaultSealClient::new(
        &door_origin,
        INSTALLATION_ID,
        INTERNAL_AUTH_KEY,
        DEFAULT_VAULT_SEAL_TIMEOUT,
    )
    .unwrap();
    let ok = client
        .seal(&make_primary(INSTALLATION_ID, None, None))
        .await
        .expect("valid auth + valid scope must succeed");
    assert!(matches!(
        ok,
        momo_settings::ModelVaultSealResponse::TeamPrimary(_)
    ));
    assert_eq!(door_state.seal_count(), 1);
    let rows_after: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM provider_link")
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(rows_after, 1);

    clear_tables(&su).await;
}

/// Acceptance #8 (switch ON): When `MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED` is
/// ON on the worker, all 3 registration paths create row-bound format 2 rows
/// (`bearer_ciphertext IS NULL`, `sealed_envelope IS NOT NULL`) that the worker
/// reads back and uses for a real turn, with 0 canary leaks in logs/responses.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn switch_on_creates_v2_envelopes_for_all_three_paths_and_worker_opens_them() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_tables(&su).await;
    let fx = seed_fixture(&su, "seal-v2").await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(
        worker_pool.clone(),
        Arc::clone(&provider),
        vault_cfg.clone(),
    );
    let (door_origin, _door_state) = spawn_door_from_worker(&worker).await;
    let client = Arc::new(
        HttpModelVaultSealClient::new(
            &door_origin,
            INSTALLATION_ID,
            INTERNAL_AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .unwrap(),
    );

    let api_base =
        boot_api_with_sealer(app_pool.clone(), &fx.email, vault_cfg.clone(), Some(client)).await;
    let http = reqwest::Client::new();
    let token = login(&http, &api_base, fx.workspace, &fx.email).await;

    const V2_PRIMARY: &str = concat!("sk", "-ant-", "CANARY_V2_PRIMARY_6665_4444");
    const V2_FALLBACK: &str = concat!("sk", "-", "CANARY_V2_FALLBACK_6665_5555");
    const V2_PERSONAL: &str = concat!("sk", "-", "CANARY_V2_PERSONAL_6665_6666");

    // Capture tracing logs across the client/error path and verify 0 canary leaks.
    let log_buf = Arc::new(Mutex::new(String::new()));
    let subscriber = LogCapture(Arc::clone(&log_buf));
    let _log_guard = tracing::subscriber::set_default(subscriber);

    let r1 = http
        .put(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&json!({
            "baseUrl": "https://api.anthropic.com/v1",
            "bearer": V2_PRIMARY,
            "format": "anthropic",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 200);
    let t1 = r1.text().await.unwrap();
    assert!(t1.contains("\"bearerLast4\":\"4444\""), "{t1}");
    assert!(!t1.contains("CANARY_V2_PRIMARY_6665"));

    let r2 = http
        .put(format!("{api_base}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&json!({
            "entries": [{
                "position": 1,
                "baseUrl": "https://api.x.ai/v1",
                "bearer": V2_FALLBACK,
                "mode": "external-hermes",
                "enabled": true,
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 200);
    let t2 = r2.text().await.unwrap();
    assert!(t2.contains("\"bearerLast4\":\"5555\""), "{t2}");
    assert!(!t2.contains("CANARY_V2_FALLBACK_6665"));

    let r3 = http
        .post(format!(
            "{api_base}/v1/workspaces/{}/personal-keys",
            fx.workspace
        ))
        .bearer_auth(&token)
        .json(&json!({
            "ownerMemberId": fx.owner,
            "format": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": V2_PERSONAL,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status().as_u16(), 201);
    let t3 = r3.text().await.unwrap();
    assert!(!t3.contains("CANARY_V2_PERSONAL_6665"));

    for table in [
        "provider_link",
        "provider_link_chain",
        "personal_provider_link",
    ] {
        let (fmt, has_v2, legacy_null): (i16, bool, bool) = sqlx::query_as(&format!(
            "SELECT envelope_format, sealed_envelope IS NOT NULL, bearer_ciphertext IS NULL \
               FROM {table} LIMIT 1"
        ))
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(
            fmt, MODEL_ENVELOPE_FORMAT_V2,
            "{table} must store format 2 when switch ON"
        );
        assert!(has_v2, "{table} must store sealed_envelope");
        assert!(
            legacy_null,
            "{table} must leave legacy bearer_ciphertext NULL on v2 write"
        );
    }

    assert_two_worker_restarts(
        &worker_pool,
        &fx,
        &vault_cfg,
        [V2_PRIMARY, V2_FALLBACK, V2_PERSONAL],
    )
    .await;

    // And worker completes a real turn using the v2 primary row.
    let run_id = enqueue_mention(&su, &fx, fx.team_agent, "team-model").await;
    assert_eq!(drain_jobs(&worker).await.answered, 1);
    let status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run_id)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(status, "succeeded");
    assert_eq!(provider.calls()[0].bearer, V2_PRIMARY);

    let logs = log_buf.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let v2_canaries = [
        "CANARY_V2_PRIMARY_6665",
        "CANARY_V2_FALLBACK_6665",
        "CANARY_V2_PERSONAL_6665",
        MASTER_KEY,
        INTERNAL_AUTH_KEY,
    ];
    for canary in v2_canaries {
        assert!(!logs.contains(canary), "canary leaked in logs: {canary}");
    }
    assert_zero_canaries_in_db_audit_and_queues(&su, &v2_canaries).await;

    clear_tables(&su).await;
}

/// #7235 (ADR-0228 D4 금1 ②-2a): with **no master key in the API**, the team-key reads answer from
/// the masked state the worker recorded at seal time; a row with no recorded state reads as
/// "needs check" (still no master, so nothing can have been opened); saving again records it;
/// and the new columns stay behind the `provider_link` operator RLS policy.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn team_key_reads_answer_from_recorded_masked_state_without_any_master() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_tables(&su).await;
    let fx = seed_fixture(&su, "mask-7235").await;
    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: false,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };
    let worker = build_worker(
        worker_pool,
        Arc::new(MockChatProvider::echo()),
        vault_cfg.clone(),
    );
    let (door_origin, _door_state) = spawn_door_from_worker(&worker).await;
    let client = Arc::new(
        HttpModelVaultSealClient::new(
            &door_origin,
            INSTALLATION_ID,
            INTERNAL_AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .expect("seal client"),
    );
    let api_base =
        boot_api_with_sealer(app_pool.clone(), &fx.email, vault_cfg.clone(), Some(client)).await;
    let http = reqwest::Client::new();
    let token = login(&http, &api_base, fx.workspace, &fx.email).await;

    const PRIMARY_SECRET: &str = concat!("sk", "-", "CANARY_READ_7235_4321");
    const FALLBACK_SECRET: &str = concat!("sk", "-", "CANARY_READ_7235_8765");
    let put = |path: &'static str, body: Value| {
        let (http, token, api_base) = (http.clone(), token.clone(), api_base.clone());
        async move {
            let r = http
                .put(format!("{api_base}{path}"))
                .bearer_auth(&token)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert_eq!(r.status().as_u16(), 200, "PUT {path}");
        }
    };
    let get = |path: &'static str| {
        let (http, token, api_base) = (http.clone(), token.clone(), api_base.clone());
        async move {
            let r = http
                .get(format!("{api_base}{path}"))
                .bearer_auth(&token)
                .send()
                .await
                .unwrap();
            assert_eq!(
                r.status().as_u16(),
                200,
                "GET {path} answers without a master"
            );
            let text = r.text().await.unwrap();
            for canary in [PRIMARY_SECRET, FALLBACK_SECRET, MASTER_KEY] {
                assert!(!text.contains(canary), "GET {path} leaked a secret");
            }
            serde_json::from_str::<Value>(&text).unwrap()
        }
    };
    let primary = json!({"baseUrl": "https://primary-7235.example.com/v1", "bearer": PRIMARY_SECRET, "format": "openai"});
    put("/v1/provider/link", primary.clone()).await;
    put(
        "/v1/provider/link/chain",
        json!({"entries": [{"position": 1, "baseUrl": "https://fallback-7235.example.com/v1",
            "bearer": FALLBACK_SECRET, "mode": "external-hermes", "enabled": true}]}),
    )
    .await;

    // Positive: both reads answer from the recorded masked state.
    let link = get("/v1/provider/link").await;
    assert_eq!(link["bearerConfigured"], json!(true), "{link}");
    assert_eq!(link["bearerLast4"], json!("4321"), "{link}");
    assert_eq!(link["availability"], json!("available"), "{link}");
    let chain = get("/v1/provider/link/chain").await;
    assert_eq!(chain["entries"][0]["bearerLast4"], json!("4321"), "{chain}");
    assert_eq!(chain["entries"][1]["bearerLast4"], json!("8765"), "{chain}");
    assert_eq!(
        chain["entries"][1]["bearerUnavailable"],
        json!(false),
        "{chain}"
    );
    assert_eq!(chain["attemptableCount"], json!(2), "{chain}");
    let stored: (Option<String>, Option<String>, Option<bool>) =
        sqlx::query_as("SELECT bearer_kind, bearer_last4, bearer_unsafe FROM provider_link")
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        stored,
        (Some("bearer".into()), Some("4321".into()), Some(false))
    );

    // Re-saving the chain without a bearer (disable a hop) keeps its key and its recorded tail.
    put(
        "/v1/provider/link/chain",
        json!({"entries": [{"position": 1, "baseUrl": "https://fallback-7235.example.com/v1",
            "mode": "external-hermes", "enabled": false}]}),
    )
    .await;
    let chain = get("/v1/provider/link/chain").await;
    assert_eq!(chain["entries"][1]["enabled"], json!(false), "{chain}");
    assert_eq!(chain["entries"][1]["bearerLast4"], json!("8765"), "{chain}");
    assert_eq!(chain["attemptableCount"], json!(1), "{chain}");
    put(
        "/v1/provider/link/chain",
        json!({"entries": [{"position": 1, "baseUrl": "https://fallback-7235.example.com/v1",
            "mode": "external-hermes", "enabled": true}]}),
    )
    .await;

    // The new columns sit behind the operator policy: another workspace's plain tenant session
    // (and this one's) sees 0 rows; only the operator GUC shows them.
    for workspace in [Uuid::new_v4(), fx.workspace] {
        let mut tx = app_pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(workspace.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        for table in ["provider_link", "provider_link_chain"] {
            let seen: i64 = sqlx::query_scalar(&format!(
                "SELECT count(*) FROM {table} WHERE bearer_last4 IS NOT NULL"
            ))
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            assert_eq!(seen, 0, "{table} masked state visible to a tenant session");
        }
        sqlx::query("SELECT set_config('app.provider_link_admin', 'on', true)")
            .execute(&mut *tx)
            .await
            .unwrap();
        let seen: i64 =
            sqlx::query_scalar("SELECT count(*) FROM provider_link WHERE bearer_last4 IS NOT NULL")
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        assert_eq!(seen, 1, "the operator GUC shows the recorded masked state");
        tx.rollback().await.unwrap();
    }

    // A row sealed before migration 238 has no masked state: "needs check", nothing attemptable.
    for table in ["provider_link", "provider_link_chain"] {
        sqlx::query(&format!(
            "UPDATE {table} SET bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL"
        ))
        .execute(&su)
        .await
        .unwrap();
    }
    let link = get("/v1/provider/link").await;
    assert_eq!(link["configured"], json!(true), "{link}");
    assert_eq!(link["bearerConfigured"], json!(false), "{link}");
    assert_eq!(link["bearerLast4"], Value::Null, "{link}");
    assert_eq!(
        link["diagnostics"],
        json!([MODEL_VAULT_MASK_MISSING]),
        "{link}"
    );
    let chain = get("/v1/provider/link/chain").await;
    assert_eq!(
        chain["entries"][0]["source"],
        json!("provider_link"),
        "{chain}"
    );
    assert_eq!(
        chain["entries"][0]["bearerUnavailable"],
        json!(true),
        "{chain}"
    );
    assert_eq!(
        chain["entries"][1]["bearerUnavailable"],
        json!(true),
        "{chain}"
    );
    assert_eq!(chain["attemptableCount"], json!(0), "{chain}");

    // #7248: the worker's fill pass (its own pool, the master only it holds) opens each row left
    // empty and records its state; a row that already has one is never overwritten.
    let fill_pool = momo_worker_pool().await;
    let fill = || fill_missing_key_masks(&fill_pool, MASTER_KEY, &vault_cfg);
    sqlx::query("UPDATE provider_link_chain SET bearer_kind = 'bearer', bearer_last4 = '9999'")
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(fill().await.unwrap(), 1, "only the empty head is filled");
    let link = get("/v1/provider/link").await;
    assert_eq!(link["bearerConfigured"], json!(true), "{link}");
    assert_eq!(link["bearerLast4"], json!("4321"), "{link}");
    let chain = get("/v1/provider/link/chain").await;
    assert_eq!(chain["entries"][1]["bearerLast4"], json!("9999"), "{chain}");
    sqlx::query("UPDATE provider_link_chain SET bearer_kind = NULL, bearer_last4 = NULL")
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(fill().await.unwrap(), 1, "the empty hop is filled");
    let chain = get("/v1/provider/link/chain").await;
    assert_eq!(chain["entries"][1]["bearerLast4"], json!("8765"), "{chain}");
    assert_eq!(chain["attemptableCount"], json!(2), "{chain}");
    assert_eq!(
        fill().await.unwrap(),
        0,
        "a second pass finds nothing empty"
    );
    // What the fill wrote stays behind the operator policy for every tenant session.
    for workspace in [Uuid::new_v4(), fx.workspace] {
        let mut tx = app_pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(workspace.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let seen: i64 = sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM provider_link) + (SELECT count(*) FROM provider_link_chain)",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(seen, 0, "a tenant session sees a filled row");
        tx.rollback().await.unwrap();
    }

    // Saving a legacy row with no recorded masked state records it again (while all rows are still
    // legacy format 1 and before any non-legacy envelope holds format-1 writes).
    sqlx::query(
        "UPDATE provider_link SET bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL",
    )
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(get("/v1/provider/link").await["bearerLast4"], Value::Null);
    put("/v1/provider/link", primary.clone()).await;
    assert_eq!(get("/v1/provider/link").await["bearerLast4"], json!("4321"));

    // #7248: the worker's own start-up pass fills an old row nobody uses, without being asked.
    sqlx::query(
        "UPDATE provider_link SET bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL",
    )
    .execute(&su)
    .await
    .unwrap();
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let watch = async {
        for _ in 0..100 {
            let kind: Option<String> = sqlx::query_scalar("SELECT bearer_kind FROM provider_link")
                .fetch_one(&su)
                .await
                .unwrap();
            if kind.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let _ = stop_tx.send(());
    };
    let worker = Arc::new(worker);
    tokio::join!(worker.run(async { drop(stop_rx.await) }), watch);
    let link = get("/v1/provider/link").await;
    assert_eq!(link["bearerLast4"], json!("4321"), "start-up pass: {link}");

    // An envelope format this build does not know is closed on read even with a recorded masked
    // state: no tail, nothing attemptable, never the env or a fallback hop instead.
    for table in ["provider_link", "provider_link_chain"] {
        sqlx::query(&format!(
            "UPDATE {table} SET envelope_format = 9, bearer_ciphertext = NULL, \
                    sealed_envelope = '\\x01'::bytea, \
                    bearer_kind = 'bearer', bearer_last4 = '7235', bearer_unsafe = false"
        ))
        .execute(&su)
        .await
        .unwrap();
    }
    let link = get("/v1/provider/link").await;
    assert_eq!(link["source"], json!("database"), "{link}");
    assert_eq!(link["bearerConfigured"], json!(false), "{link}");
    assert_eq!(link["bearerLast4"], Value::Null, "{link}");
    assert_eq!(link["availability"], json!("unavailable"), "{link}");
    let chain = get("/v1/provider/link/chain").await;
    assert_eq!(chain["entries"][0]["bearerLast4"], Value::Null, "{chain}");
    assert_eq!(chain["entries"][1]["bearerLast4"], Value::Null, "{chain}");
    assert_eq!(chain["attemptableCount"], json!(0), "{chain}");
    // #7248: a row that does not open stays empty; the fill writes nothing for it.
    for table in ["provider_link", "provider_link_chain"] {
        sqlx::query(&format!(
            "UPDATE {table} SET bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL"
        ))
        .execute(&su)
        .await
        .unwrap();
    }
    assert_eq!(fill().await.unwrap(), 0, "an unknown format is not filled");

    // #7759: once a non-legacy envelope exists while new-envelope writes are disabled, saving
    // fails closed (503 model_vault_write_held) instead of downgrading back to legacy format 1.
    let held = http
        .put(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&primary)
        .send()
        .await
        .unwrap();
    assert_eq!(
        held.status().as_u16(),
        503,
        "PUT /v1/provider/link held while non-legacy envelope exists"
    );
    let held_body: Value = held.json().await.unwrap();
    assert_eq!(
        held_body["error"]["code"].as_str(),
        Some(MODEL_VAULT_WRITE_HELD_CODE),
        "{held_body}"
    );
    let fmt_after: i16 = sqlx::query_scalar("SELECT envelope_format FROM provider_link")
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(
        fmt_after, 9,
        "held write must not downgrade envelope_format"
    );
    clear_tables(&su).await;
}

/// #7436 (ADR-0228 D4 금1 ②-2 remaining slice): `POST /v1/provider/link/test` delegates envelope
/// opening and live provider reads to `momo-agent-worker`'s signed probe door.
///
/// Covers:
/// - Acceptance #3: succeeds when API has no master setting (positive), and fails
///   closed (`503 model_vault_sealer_unavailable`, 0 provider calls) when the door is shut down.
/// - Acceptance #4: 0 door requests on local configuration verdicts (`hop_disabled`,
///   legacy/env `not_external_provider`, `provider_not_configured`), while an enabled v2
///   non-external row still reaches the door (0 provider calls; tampered v2 closes 503
///   `model_vault_closed`, #7436 r1 Medium-3); exactly 1 provider read per live hop.
/// - Acceptance #5: per-operator 6/min rate limit (7th -> 429) and 20 s per-link reuse cache
///   (second check -> 0 provider calls, `cached: true`).
/// - Acceptance #6: response status and vocabulary agree across separate API instances.
/// - Acceptance #7: tampered v2 closes with `503 model_vault_closed` and 0 provider calls.
/// - Acceptance #8: missing sig, other installation id, workspace scope, and replayed nonce on
///   `POST /internal/v1/model-vault/probe` are refused with 0 provider calls.
/// - Acceptance #9: connect-time egress check runs on the worker; internal address gets 0 hits.
/// - Acceptance #10: 0 plaintext/master/auth canaries in logs, errors, responses, and `audit_log`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn connection_check_runs_through_worker_door_without_api_master_and_enforces_all_guards() {
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingDoorClient {
        inner: Arc<HttpModelVaultSealClient>,
        probe_calls: Arc<AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl ModelVaultSealClient for CountingDoorClient {
        async fn seal(
            &self,
            request: &ModelVaultSealRequest,
        ) -> Result<ModelVaultSealResponse, SealClientError> {
            self.inner.seal(request).await
        }

        async fn photo(
            &self,
            request: &ModelVaultPhotoRequest,
        ) -> Result<ModelVaultPhotoResponse, SealClientError> {
            self.inner.photo(request).await
        }

        async fn probe(
            &self,
            request: &ModelVaultProbeRequest,
        ) -> Result<ModelVaultProbeResponse, SealClientError> {
            self.probe_calls.fetch_add(1, Ordering::SeqCst);
            self.inner.probe(request).await
        }

        async fn revoke(
            &self,
            request: &momo_settings::ModelVaultRevokeRequest,
        ) -> Result<momo_settings::ModelVaultRevokeResponse, SealClientError> {
            self.inner.revoke(request).await
        }
    }

    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_tables(&su).await;
    let fx = seed_fixture(&su, "probe-7436").await;

    const HEAD_KEY: &str = concat!("sk", "-", "CANARY_PROBE_HEAD_7436_1111");
    const FALLBACK_KEY: &str = concat!("sk", "-", "CANARY_PROBE_FALL_7436_2222");

    // Loopback provider mock counting every read.
    let provider_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&provider_hits);
    let mock_app = axum::Router::new().route(
        "/v1/models",
        axum::routing::get(move || {
            let hits = Arc::clone(&hits_clone);
            async move {
                hits.fetch_add(1, Ordering::SeqCst);
                axum::Json(json!({"object": "list", "data": [{"id": "gpt-7436"}]}))
            }
        }),
    );
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_port = mock_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });
    let mock_url = format!("http://127.0.0.1:{mock_port}/v1");

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INSTALLATION_ID.to_string()),
        master_key_ref: MASTER_KEY_REF.to_string(),
        wrap_generation: 1,
    };

    // Spawn worker door with shutdown handle so we can verify downed-door fail-closed behavior.
    let door_state = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_KEY.to_string()),
        vault_cfg.clone(),
        Some(INTERNAL_AUTH_KEY.to_string()),
    )
    .with_probe(ProbeDoorDeps::new(
        Arc::new(GuardedProviderProbe::new(
            EgressPolicy {
                allow_local: true,
                local_hosts: Vec::new(),
                operator_hosts: Vec::new(),
            },
            Duration::from_secs(5),
        )),
        ProviderConfig::default(),
    ));
    let door_router = build_vault_seal_router(door_state);
    let door_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let door_addr = door_listener.local_addr().unwrap();
    let door_origin = format!("http://{door_addr}");
    let (door_stop_tx, door_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let door_task = tokio::spawn(async move {
        let _ = axum::serve(door_listener, door_router)
            .with_graceful_shutdown(async move {
                let _ = door_stop_rx.await;
            })
            .await;
    });

    let door_probe_calls = Arc::new(AtomicUsize::new(0));
    let raw_client = Arc::new(
        HttpModelVaultSealClient::new(
            &door_origin,
            INSTALLATION_ID,
            INTERNAL_AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .expect("door client"),
    );
    let counting_client: Arc<dyn ModelVaultSealClient> = Arc::new(CountingDoorClient {
        inner: Arc::clone(&raw_client),
        probe_calls: Arc::clone(&door_probe_calls),
    });

    // Boot API with no master setting and unconfigured external env_provider so we can verify
    // `provider_not_configured`, `hop_disabled`, and `not_external_provider` make 0 door calls.
    let unconfigured_env = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: "https://env-unconfigured.example.com/v1".to_string(),
        bearer: String::new(),
        allow_local_loopback: true,
    };
    let api_no_master = serve_state(
        AppState::new(
            app_pool.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_settings(SettingsConfig {
            env_provider: unconfigured_env.clone(),
            platform_admin_emails: vec![fx.email.to_ascii_lowercase()],
            environment: "local".to_string(),
        })
        .with_model_vault(vault_cfg.clone())
        .with_model_vault_sealer(Arc::clone(&counting_client)),
    )
    .await;

    let log_buf = Arc::new(Mutex::new(String::new()));
    let _log_guard = tracing::subscriber::set_default(LogCapture(Arc::clone(&log_buf)));

    let http = reqwest::Client::new();
    let token = login(&http, &api_no_master, fx.workspace, &fx.email).await;
    let mut observed_responses = String::new();

    // -- 1. Configuration verdicts: enabled v2 non-external must reach the door (#7436 r1
    // Medium-3), while unconfigured env, disabled v2 hop, and legacy v1 non-external hop
    // decide locally with 0 worker door calls and 0 provider calls -----------------------------
    let put_verdicts = http
        .put(format!("{api_no_master}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&json!({
            "entries": [
                {"position": 1, "baseUrl": mock_url, "bearer": FALLBACK_KEY, "mode": "external-hermes", "enabled": false},
                {"position": 2, "baseUrl": mock_url, "bearer": FALLBACK_KEY, "mode": "local-mock", "enabled": true},
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_verdicts.status().as_u16(), 200);

    // Separate API instance + counter so `api_no_master`'s 6/min budget and 0-call check stay exact.
    let v2_mock_door_calls = Arc::new(AtomicUsize::new(0));
    let v2_mock_client: Arc<dyn ModelVaultSealClient> = Arc::new(CountingDoorClient {
        inner: Arc::clone(&raw_client),
        probe_calls: Arc::clone(&v2_mock_door_calls),
    });
    let api_v2_mock = serve_state(
        AppState::new(
            app_pool.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_settings(SettingsConfig {
            env_provider: unconfigured_env.clone(),
            platform_admin_emails: vec![fx.email.to_ascii_lowercase()],
            environment: "local".to_string(),
        })
        .with_model_vault(vault_cfg.clone())
        .with_model_vault_sealer(v2_mock_client),
    )
    .await;
    let token_v2_mock = login(&http, &api_v2_mock, fx.workspace, &fx.email).await;
    let r_v2_mock = http
        .post(format!("{api_v2_mock}/v1/provider/link/test"))
        .bearer_auth(&token_v2_mock)
        .send()
        .await
        .unwrap();
    assert_eq!(r_v2_mock.status().as_u16(), 200);
    let v2_mock_text = r_v2_mock.text().await.unwrap();
    observed_responses.push_str(&v2_mock_text);
    let v2_mock_json: Value = serde_json::from_str(&v2_mock_text).unwrap();
    assert_eq!(
        v2_mock_json["entries"][2]["reason"],
        json!("not_external_provider")
    );
    assert_eq!(
        v2_mock_door_calls.load(Ordering::SeqCst),
        1,
        "enabled v2 non-external row must reach the worker door (#7436 r1 Medium-3)"
    );
    assert_eq!(provider_hits.load(Ordering::SeqCst), 0);

    // Tampering that enabled v2 non-external row must close as 503 `model_vault_closed`.
    sqlx::query(
        "UPDATE provider_link_chain \
            SET sealed_envelope = set_byte(sealed_envelope, octet_length(sealed_envelope) - 1, \
                                           get_byte(sealed_envelope, octet_length(sealed_envelope) - 1) # 1) \
          WHERE position = 2",
    )
    .execute(&su)
    .await
    .unwrap();
    let r_v2_mock_closed = http
        .post(format!("{api_v2_mock}/v1/provider/link/test"))
        .bearer_auth(&token_v2_mock)
        .send()
        .await
        .unwrap();
    assert_eq!(r_v2_mock_closed.status().as_u16(), 503);
    let v2_mock_closed_text = r_v2_mock_closed.text().await.unwrap();
    observed_responses.push_str(&v2_mock_closed_text);
    let v2_mock_closed_json: Value = serde_json::from_str(&v2_mock_closed_text).unwrap();
    assert_eq!(
        v2_mock_closed_json["error"]["code"],
        json!(MODEL_VAULT_CLOSED_CODE)
    );
    assert_eq!(v2_mock_door_calls.load(Ordering::SeqCst), 2);
    assert_eq!(provider_hits.load(Ordering::SeqCst), 0);

    // Convert position 2 to a legacy v1 `local-mock` hop so all three local configuration
    // verdicts (`provider_not_configured`, `hop_disabled`, legacy `not_external_provider`)
    // stay on the API without calling the worker door.
    let legacy_fallback = seal_bearer(FALLBACK_KEY, MASTER_KEY).expect("legacy v1 fallback");
    sqlx::query(
        "UPDATE provider_link_chain \
            SET envelope_format = $1, \
                bearer_ciphertext = $2, \
                sealed_envelope = NULL, \
                envelope_body_generation = NULL, \
                envelope_wrap_generation = NULL, \
                envelope_master_key_ref = NULL \
          WHERE position = 2",
    )
    .bind(MODEL_ENVELOPE_FORMAT_LEGACY)
    .bind(&legacy_fallback)
    .execute(&su)
    .await
    .unwrap();

    let r_cfg = http
        .post(format!("{api_no_master}/v1/provider/link/test"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r_cfg.status().as_u16(), 200);
    let cfg_text = r_cfg.text().await.unwrap();
    observed_responses.push_str(&cfg_text);
    let cfg_json: Value = serde_json::from_str(&cfg_text).unwrap();
    assert_eq!(cfg_json["reason"], json!("provider_not_configured"));
    assert_eq!(
        cfg_json["entries"][0]["reason"],
        json!("provider_not_configured")
    );
    assert_eq!(cfg_json["entries"][1]["reason"], json!("hop_disabled"));
    assert_eq!(cfg_json["entries"][1]["disposition"], json!("skipped"));
    assert_eq!(
        cfg_json["entries"][2]["reason"],
        json!("not_external_provider")
    );
    assert_eq!(
        door_probe_calls.load(Ordering::SeqCst),
        0,
        "configuration verdicts must make 0 worker door calls"
    );
    assert_eq!(provider_hits.load(Ordering::SeqCst), 0);

    // -- 2. Live cascade without API master -> 1 door call, 1 provider read per live hop --------
    let p_head = http
        .put(format!("{api_no_master}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&json!({"baseUrl": mock_url, "bearer": HEAD_KEY, "format": "openai"}))
        .send()
        .await
        .unwrap();
    assert_eq!(p_head.status().as_u16(), 200);
    let p_chain = http
        .put(format!("{api_no_master}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&json!({
            "entries": [
                {"position": 1, "baseUrl": mock_url, "bearer": FALLBACK_KEY, "mode": "external-hermes", "enabled": true},
                {"position": 2, "baseUrl": mock_url, "bearer": FALLBACK_KEY, "mode": "external-hermes", "enabled": false},
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(p_chain.status().as_u16(), 200);

    let r_live = http
        .post(format!("{api_no_master}/v1/provider/link/test"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r_live.status().as_u16(), 200);
    let live_text = r_live.text().await.unwrap();
    observed_responses.push_str(&live_text);
    let live_json: Value = serde_json::from_str(&live_text).unwrap();
    assert_eq!(live_json["schema"], json!("momo.provider_link.test.v0"));
    assert_eq!(live_json["ok"], json!(true));
    assert_eq!(live_json["cascadeOk"], json!(true));
    assert_eq!(live_json["entries"][0]["probe"]["outcome"], json!("ok"));
    assert_eq!(live_json["entries"][0]["probe"]["cached"], json!(false));
    assert_eq!(live_json["entries"][1]["probe"]["outcome"], json!("ok"));
    assert_eq!(live_json["entries"][1]["probe"]["cached"], json!(false));
    assert_eq!(live_json["entries"][2]["reason"], json!("hop_disabled"));
    assert_eq!(door_probe_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        provider_hits.load(Ordering::SeqCst),
        2,
        "exactly 1 provider read per live hop"
    );

    // -- 3. Second check inside reuse TTL -> 0 new provider calls, cached: true -----------------
    let r_cached = http
        .post(format!("{api_no_master}/v1/provider/link/test"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r_cached.status().as_u16(), 200);
    let cached_text = r_cached.text().await.unwrap();
    observed_responses.push_str(&cached_text);
    let cached_json: Value = serde_json::from_str(&cached_text).unwrap();
    assert_eq!(cached_json["entries"][0]["probe"]["cached"], json!(true));
    assert_eq!(cached_json["entries"][1]["probe"]["cached"], json!(true));
    assert_eq!(
        provider_hits.load(Ordering::SeqCst),
        2,
        "reuse window must send 0 provider calls"
    );

    // -- 4. Golden parity: a second API instance produces identical status & vocabulary -----------
    let api_second = serve_state(
        AppState::new(
            app_pool.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_settings(SettingsConfig {
            env_provider: unconfigured_env.clone(),
            platform_admin_emails: vec![fx.email.to_ascii_lowercase()],
            environment: "local".to_string(),
        })
        .with_model_vault(vault_cfg.clone())
        .with_model_vault_sealer(Arc::clone(&raw_client) as Arc<dyn ModelVaultSealClient>),
    )
    .await;
    let token_second = login(&http, &api_second, fx.workspace, &fx.email).await;
    let r_second = http
        .post(format!("{api_second}/v1/provider/link/test"))
        .bearer_auth(&token_second)
        .send()
        .await
        .unwrap();
    assert_eq!(r_second.status().as_u16(), 200);
    let second_json: Value = r_second.json().await.unwrap();
    for field in [
        "schema",
        "ok",
        "reason",
        "source",
        "mode",
        "endpointLabel",
        "cascadeOk",
    ] {
        assert_eq!(
            second_json[field], cached_json[field],
            "golden mismatch on `{field}`"
        );
    }
    assert_eq!(second_json["entries"], cached_json["entries"]);

    // -- 5. Four door negatives directly on POST /internal/v1/model-vault/probe -> 0 hits -------
    let probe_url = format!("{door_origin}{MODEL_VAULT_PROBE_PATH}");
    let now = chrono::Utc::now().timestamp();
    let make_door_req = |inst: &str, ws: Option<Uuid>| ModelVaultProbeRequest {
        installation_id: inst.to_string(),
        workspace_id: ws,
        positions: vec![0],
        list: false,
    };
    let good_probe_body = serde_json::to_vec(&make_door_req(INSTALLATION_ID, None)).unwrap();
    // (a) Missing signature -> 401
    let d1 = http
        .post(&probe_url)
        .header("content-type", "application/json")
        .body(good_probe_body)
        .send()
        .await
        .unwrap();
    assert_eq!(d1.status().as_u16(), 401);
    // (b) Other installation_id -> 403
    let other_body = serde_json::to_vec(&make_door_req(OTHER_INSTALLATION_ID, None)).unwrap();
    let h_other = sign_seal_request(
        INTERNAL_AUTH_KEY,
        "POST",
        MODEL_VAULT_PROBE_PATH,
        now,
        now + 30,
        &generate_seal_nonce().unwrap(),
        OTHER_INSTALLATION_ID,
        &other_body,
    );
    let d2 = http
        .post(&probe_url)
        .header("content-type", "application/json")
        .header(VAULT_SEAL_TS_HEADER, h_other.timestamp_secs.to_string())
        .header(VAULT_SEAL_EXP_HEADER, h_other.expires_at_secs.to_string())
        .header(VAULT_SEAL_NONCE_HEADER, &h_other.nonce)
        .header(VAULT_SEAL_INSTANCE_HEADER, &h_other.installation_id)
        .header(VAULT_SEAL_SIG_HEADER, &h_other.signature_hex)
        .body(other_body)
        .send()
        .await
        .unwrap();
    assert_eq!(d2.status().as_u16(), 403);
    // (c) Other workspace scope -> 400 scope_purpose_mismatch
    let ws_body = serde_json::to_vec(&make_door_req(INSTALLATION_ID, Some(fx.workspace))).unwrap();
    let h_ws = sign_seal_request(
        INTERNAL_AUTH_KEY,
        "POST",
        MODEL_VAULT_PROBE_PATH,
        now,
        now + 30,
        &generate_seal_nonce().unwrap(),
        INSTALLATION_ID,
        &ws_body,
    );
    let d3 = http
        .post(&probe_url)
        .header("content-type", "application/json")
        .header(VAULT_SEAL_TS_HEADER, h_ws.timestamp_secs.to_string())
        .header(VAULT_SEAL_EXP_HEADER, h_ws.expires_at_secs.to_string())
        .header(VAULT_SEAL_NONCE_HEADER, &h_ws.nonce)
        .header(VAULT_SEAL_INSTANCE_HEADER, &h_ws.installation_id)
        .header(VAULT_SEAL_SIG_HEADER, &h_ws.signature_hex)
        .body(ws_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(d3.status().as_u16(), 400);
    assert!(d3.text().await.unwrap().contains("scope_purpose_mismatch"));
    // (d) Replayed nonce -> 401
    let d4 = http
        .post(&probe_url)
        .header("content-type", "application/json")
        .header(VAULT_SEAL_TS_HEADER, h_ws.timestamp_secs.to_string())
        .header(VAULT_SEAL_EXP_HEADER, h_ws.expires_at_secs.to_string())
        .header(VAULT_SEAL_NONCE_HEADER, &h_ws.nonce)
        .header(VAULT_SEAL_INSTANCE_HEADER, &h_ws.installation_id)
        .header(VAULT_SEAL_SIG_HEADER, &h_ws.signature_hex)
        .body(ws_body)
        .send()
        .await
        .unwrap();
    assert_eq!(d4.status().as_u16(), 401);
    assert_eq!(provider_hits.load(Ordering::SeqCst), 2);

    // -- 6. Tampered v2 primary -> 503 model_vault_closed, 0 provider calls ---------------------
    sqlx::query(
        "UPDATE provider_link \
            SET sealed_envelope = set_byte(sealed_envelope, octet_length(sealed_envelope) - 1, \
                                           get_byte(sealed_envelope, octet_length(sealed_envelope) - 1) # 1)",
    )
    .execute(&su)
    .await
    .unwrap();
    let r_closed = http
        .post(format!("{api_no_master}/v1/provider/link/test"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r_closed.status().as_u16(), 503);
    let closed_text = r_closed.text().await.unwrap();
    observed_responses.push_str(&closed_text);
    let closed_json: Value = serde_json::from_str(&closed_text).unwrap();
    assert_eq!(closed_json["error"]["code"], json!(MODEL_VAULT_CLOSED_CODE));
    assert_eq!(provider_hits.load(Ordering::SeqCst), 2);

    // -- 7. Shut down the worker door -> 503 model_vault_sealer_unavailable, 0 provider calls ---
    let _ = door_stop_tx.send(());
    let _ = door_task.await;
    let r_down = http
        .post(format!("{api_no_master}/v1/provider/link/test"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r_down.status().as_u16(), 503);
    let down_text = r_down.text().await.unwrap();
    observed_responses.push_str(&down_text);
    let down_json: Value = serde_json::from_str(&down_text).unwrap();
    assert_eq!(
        down_json["error"]["code"],
        json!(MODEL_VAULT_SEALER_UNAVAILABLE_CODE)
    );
    assert_eq!(provider_hits.load(Ordering::SeqCst), 2);

    // -- 8. Per-operator rate limit (5 checks so far on `api_no_master`, limit 6/min -> 7th 429)
    let r_sixth = http
        .post(format!("{api_no_master}/v1/provider/link/test"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r_sixth.status().as_u16(), 503);
    let calls_before_429 = door_probe_calls.load(Ordering::SeqCst);
    let r_seventh = http
        .post(format!("{api_no_master}/v1/provider/link/test"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r_seventh.status().as_u16(), 429);
    assert!(r_seventh.headers().contains_key("retry-after"));
    assert_eq!(
        door_probe_calls.load(Ordering::SeqCst),
        calls_before_429,
        "429 must not call the worker door"
    );

    // -- 9. Connect-time egress check on worker refuses internal address with 0 transmissions ---
    struct LoopbackLookup;
    impl HostLookup for LoopbackLookup {
        fn lookup(
            &self,
            _host: String,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = std::io::Result<Vec<IpAddr>>> + Send>>
        {
            Box::pin(async { Ok(vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]) })
        }
    }
    let strict_door = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_KEY.to_string()),
        vault_cfg.clone(),
        Some(INTERNAL_AUTH_KEY.to_string()),
    )
    .with_probe(ProbeDoorDeps::new(
        Arc::new(GuardedProviderProbe::with_lookup(
            EgressPolicy::default(),
            Arc::new(LoopbackLookup),
            Duration::from_secs(5),
        )),
        ProviderConfig::default(),
    ));
    let strict_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let strict_origin = format!("http://{}", strict_listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(strict_listener, build_vault_seal_router(strict_door)).await;
    });
    let strict_client = Arc::new(
        HttpModelVaultSealClient::new(
            &strict_origin,
            INSTALLATION_ID,
            INTERNAL_AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .unwrap(),
    );
    let api_strict = serve_state(
        AppState::new(
            app_pool.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_settings(SettingsConfig {
            env_provider: unconfigured_env,
            platform_admin_emails: vec![fx.email.to_ascii_lowercase()],
            environment: "local".to_string(),
        })
        .with_model_vault(vault_cfg)
        .with_model_vault_sealer(strict_client),
    )
    .await;
    let token_strict = login(&http, &api_strict, fx.workspace, &fx.email).await;
    clear_tables(&su).await;
    let put_internal = http
        .put(format!("{api_strict}/v1/provider/link"))
        .bearer_auth(&token_strict)
        .json(&json!({
            "baseUrl": format!("https://internal-target.example.com:{mock_port}/v1"),
            "bearer": HEAD_KEY,
            "format": "openai"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_internal.status().as_u16(), 200);
    let r_egress = http
        .post(format!("{api_strict}/v1/provider/link/test"))
        .bearer_auth(&token_strict)
        .send()
        .await
        .unwrap();
    assert_eq!(r_egress.status().as_u16(), 200);
    let egress_text = r_egress.text().await.unwrap();
    observed_responses.push_str(&egress_text);
    let egress_json: Value = serde_json::from_str(&egress_text).unwrap();
    assert_eq!(egress_json["ok"], json!(false));
    assert_eq!(egress_json["reason"], json!("provider_egress_denied"));
    assert_eq!(
        provider_hits.load(Ordering::SeqCst),
        2,
        "internal address must receive 0 transmissions"
    );

    // -- 10. Zero canary leaks across logs, responses, audit_log, and DB queues -----------------
    let canaries = [
        "CANARY_PROBE_HEAD_7436",
        "CANARY_PROBE_FALL_7436",
        MASTER_KEY,
        INTERNAL_AUTH_KEY,
    ];
    let logs = log_buf.lock().unwrap_or_else(|p| p.into_inner()).clone();
    for canary in canaries {
        assert!(
            !observed_responses.contains(canary),
            "HTTP response leaked canary: {canary}"
        );
        assert!(!logs.contains(canary), "log leaked canary: {canary}");
    }
    assert_zero_canaries_in_db_audit_and_queues(&su, &canaries).await;

    clear_tables(&su).await;
}

#[tokio::test]
#[ignore = "needs isolated deployment roles"]
async fn only_worker_can_select_model_bodies() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    for (role, pool) in [
        ("momo_app", momo_app_pool().await),
        ("momo_relay", momo_test_support::momo_relay_pool().await),
        (
            "momo_notifier",
            momo_test_support::momo_notifier_pool().await,
        ),
        ("momo_worker", momo_worker_pool().await),
    ] {
        let login: (String, String) =
            sqlx::query_as("SELECT current_user::text, session_user::text")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(login, (role.to_owned(), role.to_owned()));
        for table in [
            "provider_link",
            "provider_link_chain",
            "personal_provider_link",
        ] {
            if role == "momo_app" {
                sqlx::query(&format!(
                    "SELECT id, envelope_format FROM public.{table} LIMIT 0"
                ))
                .execute(&pool)
                .await
                .expect("metadata remains readable");
            }
            for column in ["bearer_ciphertext", "sealed_envelope"] {
                let result = sqlx::query(&format!("SELECT {column} FROM public.{table} LIMIT 0"))
                    .execute(&pool)
                    .await;
                if role == "momo_worker" {
                    result.expect("worker must read both formats");
                } else {
                    let err = result.expect_err("only the worker may read sealed columns");
                    assert_eq!(
                        err.as_database_error().unwrap().code().as_deref(),
                        Some("42501"),
                        "{role} {table}.{column}"
                    );
                }
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs isolated deployment roles"]
async fn boot_master_controls_provider_calls_and_preserves_messaging() {
    // Start the real environment parser in a fresh process per sample. Hold the
    // shared database lock only in the parent, including across child restarts.
    const CASE: &str = "OORT_TEST_MODEL_BOOT_7662";
    const ENV_KEY: &str = "independent-provider-credential-7662";
    let Ok(case) = std::env::var(CASE) else {
        let _guard = test_lock().await;
        ensure_schema_and_roles();
        for (tag, key) in [
            ("missing", None),
            ("empty", Some("")),
            ("short", Some("0123456789abcdef0123456789abcde")),
            ("placeholder", Some("change-me-provider-link-master-key")),
            ("reused", Some(ENV_KEY)),
            ("valid", Some("0123456789abcdef0123456789abcdef")),
        ] {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child
                .args([
                    "--ignored",
                    "--exact",
                    "boot_master_controls_provider_calls_and_preserves_messaging",
                    "--nocapture",
                ])
                .env_clear()
                .env(CASE, tag)
                .env("DATABASE_URL", database_url())
                .env("MOMO_APP_PASSWORD", momo_test_support::momo_app_password())
                .env(
                    "MOMO_WORKER_PASSWORD",
                    momo_test_support::momo_worker_password(),
                )
                .env("MOMO_INSTANCE_ID", INSTALLATION_ID)
                .env("MODEL_VAULT_INTERNAL_AUTH_KEY", INTERNAL_AUTH_KEY)
                .env("AGENT_PROVIDER_MODE", "external-hermes")
                .env("HERMES_BASE_URL", "https://env-7662.example.com/v1")
                .env("HERMES_API_KEY", ENV_KEY);
            if let Some(key) = key {
                child.env("PROVIDER_LINK_MASTER_KEY", key);
            }
            let output = child.output().unwrap();
            let logs = String::from_utf8_lossy(&output.stdout).to_string()
                + &String::from_utf8_lossy(&output.stderr);
            for secret in [ENV_KEY, INTERNAL_AUTH_KEY, key.unwrap_or_default()] {
                assert!(
                    secret.is_empty() || !logs.contains(secret),
                    "secret in {tag} output"
                );
            }
            assert!(
                output.status.success() && logs.contains("test result: ok. 1 passed"),
                "{tag}: {logs}"
            );
        }
        return;
    };
    let config = WorkerConfig::from_env().expect("other features must still boot");
    let valid = case == "valid";
    assert_eq!(config.provider_link_master_key.is_some(), valid);
    let su = superuser_pool().await;
    clear_tables(&su).await;
    let fx = seed_fixture(&su, &case).await;
    let provider = Arc::new(MockChatProvider::echo());
    let vault = config.model_vault.clone();
    let worker = AgentWorker::new(momo_worker_pool().await, provider.clone(), config);
    if case == "missing" {
        let (origin, _state) = spawn_door_from_worker(&worker).await;
        let client = HttpModelVaultSealClient::new(
            &origin,
            INSTALLATION_ID,
            INTERNAL_AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .unwrap();
        let api = serve_state(
            AppState::new(
                momo_app_pool().await,
                TEST_JWT_SECRET.to_string(),
                DEFAULT_REALTIME_URL.to_string(),
            )
            .with_settings(SettingsConfig {
                env_provider: ProviderConfig::from_env(|name| std::env::var(name).ok()),
                platform_admin_emails: vec![fx.email.clone()],
                environment: "local".into(),
            })
            .with_model_vault(vault)
            .with_model_vault_sealer(Arc::new(client)),
        )
        .await;
        let http = reqwest::Client::new();
        let token = login(&http, &api, fx.workspace, &fx.email).await;
        let path = format!(
            "{api}/v1/workspaces/{}/channels/{}/messages",
            fx.workspace, fx.channel
        );
        let sent = http
            .post(&path)
            .bearer_auth(&token)
            .json(&json!({"clientMsgId": Uuid::new_v4(), "body":"ordinary-7662"}))
            .send()
            .await
            .unwrap();
        assert_eq!(sent.status().as_u16(), 201);
        let read = http.get(&path).bearer_auth(&token).send().await.unwrap();
        assert_eq!(read.status().as_u16(), 200);
        assert!(read.text().await.unwrap().contains("ordinary-7662"));
        let probe = http
            .post(format!("{api}/v1/provider/link/test"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(probe.status().as_u16(), 503);
        let closed = probe.text().await.unwrap();
        assert!(!closed.contains(ENV_KEY));
        assert_eq!(
            serde_json::from_str::<Value>(&closed).unwrap()["error"]["code"],
            MODEL_VAULT_CLOSED_CODE
        );
    }
    let run = enqueue_mention(&su, &fx, fx.team_agent, "team-model").await;
    let stats = drain_jobs(&worker).await;
    assert!(stats.claimed > 0);
    let status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(provider.calls().len(), usize::from(valid));
    assert_eq!(status, if valid { "succeeded" } else { "failed" });
}

/// #7759 (ADR-0228 D4 금1-3): default OFF, pre-first-write rollback, isolated switch-ON
/// register/replace/revoke + 2 restarts (legacy + v2) + reply/probe/photo, active-generation
/// lock revision/revocation re-check (0 late replaces after revoke), and post-v2 switch-OFF
/// compatible rollback (writes held, revoked keys send 0).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn envelope_write_enable_lock_revocation_and_two_rollbacks_7759() {
    use reqwest::Method;
    struct OkProbe;
    #[async_trait::async_trait]
    impl ProviderProbe for OkProbe {
        async fn probe(&self, _: &ProbeTarget) -> ProbeReport {
            ProbeReport {
                outcome: ProbeOutcome::Ok,
                reason: None,
                method: ProbeMethod::Models,
                http_status: Some(200),
                latency_ms: 1,
                model_count: Some(1),
                model_ids: Some(vec!["gpt-4o-mini".into()]),
                model_ids_truncated: false,
                rate_limit: None,
                retry_after_seconds: None,
                credit: None,
                account_credit: None,
                account_credit_needs_management_key: false,
            }
        }
    }
    async fn call(
        c: &reqwest::Client,
        m: Method,
        url: String,
        tok: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut req = c.request(m, url).bearer_auth(tok);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.unwrap();
        (res.status().as_u16(), res.json().await.unwrap())
    }
    async fn wait_for_worker_advisory_waiter(su: &PgPool) {
        for _ in 0..250 {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS( \
                     SELECT 1 \
                       FROM pg_locks l \
                       JOIN pg_stat_activity a ON a.pid = l.pid \
                      WHERE l.locktype = 'advisory' \
                        AND NOT l.granted \
                        AND a.usename = 'momo_worker' \
                 )",
            )
            .fetch_one(su)
            .await
            .unwrap();
            if waiting {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("switch-OFF worker transaction never blocked on cutover advisory lock");
    }
    let (su, app_pool, worker_pool) = (
        superuser_pool().await,
        momo_app_pool().await,
        momo_worker_pool().await,
    );
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    clear_tables(&su).await;
    let fx = seed_fixture(&su, "7759").await;
    assert!(!ModelVaultConfig::default().new_envelope_write_enabled);

    // 1) Pre-first-write rollback: legacy 3 kinds + 1 revoked personal reconciled & opened via v1.
    let (lp, lf, lk, lr) = ("val-lp-7759", "val-lf-7759", "val-lk-7759", "val-lr-7759");
    let (lp_ct, lf_ct, lk_ct, lr_ct) = (
        seal_bearer(lp, MASTER_KEY).unwrap(),
        seal_bearer(lf, MASTER_KEY).unwrap(),
        seal_bearer(lk, MASTER_KEY).unwrap(),
        seal_bearer(lr, MASTER_KEY).unwrap(),
    );
    sqlx::query("INSERT INTO provider_link (id, base_url, bearer_ciphertext, mode, updated_by) VALUES (true, 'https://api.openai.com/v1', $1, 'external-hermes', $2)").bind(&lp_ct).bind(fx.owner).execute(&su).await.unwrap();
    sqlx::query("INSERT INTO provider_link_chain (position, base_url, bearer_ciphertext, mode, enabled, updated_by) VALUES (1, 'https://api.x.ai/v1', $1, 'external-hermes', true, $2)").bind(&lf_ct).bind(fx.owner).execute(&su).await.unwrap();
    let old_k: Uuid = sqlx::query_scalar("INSERT INTO personal_provider_link (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by) VALUES ($1,$2,'openai','https://api.openai.com/v1',$3,$4,$2) RETURNING id").bind(fx.workspace).bind(fx.owner).bind(&lk_ct).bind(key_fingerprint(lk, MASTER_KEY)).fetch_one(&su).await.unwrap();
    sqlx::query("INSERT INTO personal_provider_link (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by, revoked_at, revoked_by) VALUES ($1,$2,'openai','https://api.openai.com/v1',$3,$4,$2,now(),$2)").bind(fx.workspace).bind(fx.owner).bind(&lr_ct).bind(key_fingerprint(lr, MASTER_KEY)).execute(&su).await.unwrap();
    let inv = collect_model_vault_legacy_inventory(
        &mut worker_pool.acquire().await.unwrap(),
        "local",
        false,
        &EgressPolicy::default(),
    )
    .await
    .unwrap();
    assert_eq!(
        (
            inv.counts.primary,
            inv.counts.enabled_fallback,
            inv.counts.active_personal,
            inv.counts.revoked,
            inv.counts.migrated_v2
        ),
        (1, 1, 1, 1, 0)
    );
    assert!(inv.quarantine.is_empty());
    assert_eq!(
        (
            open_bearer(&lp_ct, MASTER_KEY).unwrap(),
            open_bearer(&lf_ct, MASTER_KEY).unwrap(),
            open_bearer(&lk_ct, MASTER_KEY).unwrap()
        ),
        (lp.into(), lf.into(), lk.into())
    );
    assert_two_worker_restarts(
        &worker_pool,
        &fx,
        &ModelVaultConfig::default(),
        [lp, lf, lk],
    )
    .await;

    // 2) Switch ON (active wrap_gen=2): register/replace/revoke, 2 restarts (legacy+v2), reply/probe/photo.
    let v2_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INSTALLATION_ID.into()),
        master_key_ref: "pg-model-master-v2".into(),
        wrap_generation: 2,
    };
    let door_on = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_KEY.into()),
        v2_cfg.clone(),
        Some(INTERNAL_AUTH_KEY.into()),
    )
    .with_probe(ProbeDoorDeps::new(
        Arc::new(OkProbe),
        ProviderConfig::default(),
    ));
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin_on = format!("http://{}", lst.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(lst, build_vault_seal_router(door_on)).await;
    });
    let sealer_on = Arc::new(
        HttpModelVaultSealClient::new(
            &origin_on,
            INSTALLATION_ID,
            INTERNAL_AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .unwrap(),
    );
    let api = boot_api_with_sealer(
        app_pool.clone(),
        &fx.email,
        v2_cfg.clone(),
        Some(sealer_on.clone()),
    )
    .await;
    let http = reqwest::Client::new();
    let tok = login(&http, &api, fx.workspace, &fx.email).await;
    let log_buf = Arc::new(Mutex::new(String::new()));
    let _log = tracing::subscriber::set_default(LogCapture(Arc::clone(&log_buf)));

    let (p1, p2, f2, k1, k2) = (
        "val-p1-7759",
        "val-p2-7759",
        "val-f2-7759",
        "val-k1-7759",
        "val-k2-7759",
    );
    let (st_p1, r_p1) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link"),
        &tok,
        Some(json!({"baseUrl":"https://api.openai.com/v1","bearer":p1,"format":"openai"})),
    )
    .await;
    assert_eq!(st_p1, 200);
    let p_rev1 = r_p1["updatedAtMs"].as_i64().unwrap();
    // Positive HTTP replacement with matching expectedUpdatedAtMs succeeds.
    let (st_p2, r_p2) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link"),
        &tok,
        Some(json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": p2,
            "format": "openai",
            "expectedUpdatedAtMs": p_rev1
        })),
    )
    .await;
    assert_eq!(st_p2, 200);
    let p_rev2 = r_p2["updatedAtMs"].as_i64().unwrap();
    assert_ne!(p_rev1, p_rev2);

    let (st_c1, r_c1) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link/chain"),
        &tok,
        Some(json!({
            "entries": [
                {"position":1,"baseUrl":"https://api.x.ai/v1","mode":"external-hermes","enabled":true},
                {"position":2,"baseUrl":"https://api.anthropic.com/v1","bearer":"val-f2a-7759","mode":"external-hermes","enabled":true}
            ]
        })),
    )
    .await;
    assert_eq!(st_c1, 200);
    let chain_ms1 = r_c1["entries"][2]["updatedAtMs"].as_i64().unwrap();
    // Positive HTTP chain replacement with matching expectedUpdatedAtMs succeeds.
    let (st_c2, r_c2) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link/chain"),
        &tok,
        Some(json!({
            "entries": [
                {"position":1,"baseUrl":"https://api.x.ai/v1","mode":"external-hermes","enabled":true},
                {"position":2,"baseUrl":"https://api.anthropic.com/v1","bearer":f2,"mode":"external-hermes","enabled":true}
            ],
            "expectedUpdatedAtMs": chain_ms1
        })),
    )
    .await;
    assert_eq!(st_c2, 200);
    let chain_ms2 = r_c2["entries"][2]["updatedAtMs"].as_i64().unwrap();
    assert!(chain_ms2 > chain_ms1);

    assert_eq!(
        call(
            &http,
            Method::POST,
            format!(
                "{api}/v1/workspaces/{}/personal-keys/{old_k}/revoke",
                fx.workspace
            ),
            &tok,
            None
        )
        .await
        .0,
        200
    );
    let (st_k1, r_k1) = call(
        &http,
        Method::POST,
        format!("{api}/v1/workspaces/{}/personal-keys", fx.workspace),
        &tok,
        Some(json!({"ownerMemberId":fx.owner,"format":"openai","baseUrl":"https://api.openai.com/v1","apiKey":k1})),
    )
    .await;
    assert_eq!(st_k1, 201);
    let k1_id = r_k1["id"].as_str().unwrap().parse::<Uuid>().unwrap();
    // Positive HTTP atomic replacement with replaceLinkId succeeds in one tx.
    let (st_k2, r_k2) = call(
        &http,
        Method::POST,
        format!("{api}/v1/workspaces/{}/personal-keys", fx.workspace),
        &tok,
        Some(json!({
            "ownerMemberId": fx.owner,
            "format": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": k2,
            "replaceLinkId": k1_id
        })),
    )
    .await;
    assert_eq!(st_k2, 201);
    let k2_id = r_k2["id"].as_str().unwrap().parse::<Uuid>().unwrap();
    assert_ne!(k1_id, k2_id);
    let k1_revoked_audit: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(fx.workspace)
    .bind(PERSONAL_LINK_REVOKED_ACTION)
    .bind(k1_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(k1_revoked_audit, 1);

    for q in [
        "SELECT envelope_format, envelope_wrap_generation, envelope_master_key_ref, bearer_ciphertext IS NULL FROM provider_link WHERE id = true",
        "SELECT envelope_format, envelope_wrap_generation, envelope_master_key_ref, bearer_ciphertext IS NULL FROM provider_link_chain WHERE position = 2",
        "SELECT envelope_format, envelope_wrap_generation, envelope_master_key_ref, bearer_ciphertext IS NULL FROM personal_provider_link WHERE revoked_at IS NULL",
    ] {
        let (fmt, wg, kref, leg_null): (i16, Option<i32>, Option<String>, bool) =
            sqlx::query_as(q).fetch_one(&su).await.unwrap();
        assert_eq!(
            (fmt, wg, kref.as_deref(), leg_null),
            (MODEL_ENVELOPE_FORMAT_V2, Some(2), Some("pg-model-master-v2"), true)
        );
    }
    for _ in 0..2 {
        let rd = ModelVaultConfig {
            new_envelope_write_enabled: false,
            ..v2_cfg.clone()
        };
        assert_eq!(
            build_worker(
                worker_pool.clone(),
                Arc::new(MockChatProvider::echo()),
                rd.clone()
            )
            .resolve_transport()
            .await
            .endpoint
            .bearer,
            p2
        );
        let reader = rd.reader(MASTER_KEY).unwrap();
        let mut conn = worker_pool.acquire().await.unwrap();
        let ch = read_chain(&mut conn).await.unwrap();
        assert_eq!(
            (
                ch[0].envelope.envelope_format,
                ch[1].envelope.envelope_format
            ),
            (MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_FORMAT_V2)
        );
        assert_eq!(
            (
                decrypt_chain_entry_for_vault(&ch[0], &reader)
                    .unwrap()
                    .bearer,
                decrypt_chain_entry_for_vault(&ch[1], &reader)
                    .unwrap()
                    .bearer
            ),
            (lf.into(), f2.into())
        );
        let pk = read_owner_key_for_agent(&mut conn, fx.workspace, fx.personal_agent)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            decrypt_personal_link_for_vault(&pk, fx.workspace, &reader)
                .unwrap()
                .credential
                .presentable_bearer(),
            k2
        );
    }
    let prov = Arc::new(MockChatProvider::echo());
    let w_on = build_worker(worker_pool.clone(), prov.clone(), v2_cfg.clone());
    enqueue_mention(&su, &fx, fx.team_agent, "m").await;
    enqueue_mention(&su, &fx, fx.personal_agent, "m").await;
    assert_eq!(drain_jobs(&w_on).await.answered, 2);
    let sent: Vec<String> = prov.calls().into_iter().map(|c| c.bearer).collect();
    assert!(sent.contains(&p2.to_string()) && sent.contains(&k2.to_string()));
    assert_eq!(
        call(
            &http,
            Method::POST,
            format!("{api}/v1/provider/link/test"),
            &tok,
            None
        )
        .await
        .1["ok"],
        json!(true)
    );
    assert_eq!(
        call(
            &http,
            Method::GET,
            format!(
                "{api}/v1/workspaces/{}/expressions/photo-model",
                fx.workspace
            ),
            &tok,
            None
        )
        .await
        .1["provider"],
        json!("openai")
    );

    // 3) Lock revision + revocation re-check over real public HTTP routes:
    //    stale revision (409 credential_revision_mismatch) & late replace after revoke (409, 0 writes).
    let (st_bad_rev, _) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link"),
        &tok,
        Some(json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": "val-badrev-7759",
            "format": "openai",
            "expectedUpdatedAtMs": 0
        })),
    )
    .await;
    assert_eq!(st_bad_rev, 400);
    let (st_stale_p, v_stale_p) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link"),
        &tok,
        Some(json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": "val-stale-7759",
            "format": "openai",
            "expectedUpdatedAtMs": p_rev1
        })),
    )
    .await;
    assert_eq!(
        (st_stale_p, v_stale_p["error"]["code"].as_str()),
        (409, Some("credential_revision_mismatch"))
    );
    assert_eq!(
        call(
            &http,
            Method::DELETE,
            format!("{api}/v1/provider/link"),
            &tok,
            None
        )
        .await
        .0,
        200
    );
    let (st_late_p, v_late_p) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link"),
        &tok,
        Some(json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": "val-late-p-7759",
            "format": "openai",
            "expectedUpdatedAtMs": p_rev2
        })),
    )
    .await;
    assert_eq!(
        (st_late_p, v_late_p["error"]["code"].as_str()),
        (409, Some("credential_revoked"))
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM provider_link")
            .fetch_one(&su)
            .await
            .unwrap(),
        0
    );

    let (st_stale_c, v_stale_c) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link/chain"),
        &tok,
        Some(json!({
            "entries": [{"position":1,"baseUrl":"https://api.x.ai/v1","bearer":"val-stale-c-7759","mode":"external-hermes","enabled":true}],
            "expectedUpdatedAtMs": chain_ms1
        })),
    )
    .await;
    assert_eq!(
        (st_stale_c, v_stale_c["error"]["code"].as_str()),
        (409, Some("credential_revision_mismatch"))
    );
    assert_eq!(
        call(
            &http,
            Method::DELETE,
            format!("{api}/v1/provider/link/chain"),
            &tok,
            None
        )
        .await
        .0,
        200
    );
    let (st_late_c, v_late_c) = call(
        &http,
        Method::PUT,
        format!("{api}/v1/provider/link/chain"),
        &tok,
        Some(json!({
            "entries": [{"position":1,"baseUrl":"https://api.x.ai/v1","bearer":"val-late-c-7759","mode":"external-hermes","enabled":true}],
            "expectedUpdatedAtMs": chain_ms2
        })),
    )
    .await;
    assert_eq!(
        (st_late_c, v_late_c["error"]["code"].as_str()),
        (409, Some("credential_revoked"))
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM provider_link_chain")
            .fetch_one(&su)
            .await
            .unwrap(),
        0
    );

    let (st_nil_k, _) = call(
        &http,
        Method::POST,
        format!("{api}/v1/workspaces/{}/personal-keys", fx.workspace),
        &tok,
        Some(json!({
            "ownerMemberId": fx.owner,
            "format": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": "val-nil-k-7759",
            "replaceLinkId": Uuid::nil()
        })),
    )
    .await;
    assert_eq!(st_nil_k, 400);
    assert_eq!(
        call(
            &http,
            Method::POST,
            format!(
                "{api}/v1/workspaces/{}/personal-keys/{k2_id}/revoke",
                fx.workspace
            ),
            &tok,
            None
        )
        .await
        .0,
        200
    );
    let (st_late_k, v_late_k) = call(
        &http,
        Method::POST,
        format!("{api}/v1/workspaces/{}/personal-keys", fx.workspace),
        &tok,
        Some(json!({
            "ownerMemberId": fx.owner,
            "format": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": "val-late-k-7759",
            "replaceLinkId": k2_id
        })),
    )
    .await;
    assert_eq!(
        (st_late_k, v_late_k["error"]["code"].as_str()),
        (409, Some("personal_key_revoked"))
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM personal_provider_link WHERE revoked_at IS NULL"
        )
        .fetch_one(&su)
        .await
        .unwrap(),
        0
    );

    // 4) Post-v2 switch OFF compatible rollback: 3 writes held (503), active v2 reads work, revoked key sends 0.
    assert_eq!(
        call(
            &http,
            Method::PUT,
            format!("{api}/v1/provider/link"),
            &tok,
            Some(json!({"baseUrl":"https://api.openai.com/v1","bearer":p2,"format":"openai"}))
        )
        .await
        .0,
        200
    );
    let off_cfg = ModelVaultConfig {
        new_envelope_write_enabled: false,
        ..v2_cfg.clone()
    };
    let prov_off = Arc::new(MockChatProvider::echo());
    let w_off = build_worker(worker_pool.clone(), prov_off.clone(), off_cfg.clone());
    let (origin_off, door_off) = spawn_door_from_worker(&w_off).await;
    let api_off = boot_api_with_sealer(
        app_pool.clone(),
        &fx.email,
        off_cfg,
        Some(Arc::new(
            HttpModelVaultSealClient::new(
                &origin_off,
                INSTALLATION_ID,
                INTERNAL_AUTH_KEY,
                DEFAULT_VAULT_SEAL_TIMEOUT,
            )
            .unwrap(),
        )),
    )
    .await;
    let tok_off = login(&http, &api_off, fx.workspace, &fx.email).await;
    for (m, path, body) in [
        (
            Method::PUT,
            format!("{api_off}/v1/provider/link"),
            json!({"baseUrl":"https://api.openai.com/v1","bearer":"val-held-p-7759","format":"openai"}),
        ),
        (
            Method::PUT,
            format!("{api_off}/v1/provider/link/chain"),
            json!({"entries":[{"position":1,"baseUrl":"https://api.x.ai/v1","bearer":"val-held-c-7759","mode":"external-hermes","enabled":true}]}),
        ),
        (
            Method::POST,
            format!("{api_off}/v1/workspaces/{}/personal-keys", fx.workspace),
            json!({"ownerMemberId":fx.owner,"format":"openai","baseUrl":"https://api.openai.com/v1","apiKey":"val-held-k-7759"}),
        ),
    ] {
        let (st, v) = call(&http, m, path, &tok_off, Some(body)).await;
        assert_eq!(
            (st, v["error"]["code"].as_str()),
            (503, Some(MODEL_VAULT_WRITE_HELD_CODE))
        );
    }
    assert_eq!(door_off.seal_count(), 0);
    enqueue_mention(&su, &fx, fx.team_agent, "m").await;
    enqueue_mention(&su, &fx, fx.personal_agent, "m").await;
    assert_eq!(drain_jobs(&w_off).await.answered, 1);
    assert_eq!(prov_off.calls().len(), 1);
    assert_eq!(prov_off.calls()[0].bearer, p2);

    // 5) High 2a: Team-key-only v2 register -> DELETE removes all non-legacy rows across all 3
    //    tables (0 rows left), yet turning switch OFF STILL holds writes via monotonic cutover state.
    clear_tables(&su).await;
    assert_eq!(
        call(
            &http,
            Method::PUT,
            format!("{api}/v1/provider/link"),
            &tok,
            Some(json!({"baseUrl":"https://api.openai.com/v1","bearer":"val-teamonly-p-7759","format":"openai"}))
        )
        .await
        .0,
        200
    );
    assert_eq!(
        call(
            &http,
            Method::PUT,
            format!("{api}/v1/provider/link/chain"),
            &tok,
            Some(json!({"entries":[{"position":1,"baseUrl":"https://api.x.ai/v1","bearer":"val-teamonly-c-7759","mode":"external-hermes","enabled":true}]}))
        )
        .await
        .0,
        200
    );
    assert_eq!(
        call(
            &http,
            Method::DELETE,
            format!("{api}/v1/provider/link"),
            &tok,
            None
        )
        .await
        .0,
        200
    );
    assert_eq!(
        call(
            &http,
            Method::DELETE,
            format!("{api}/v1/provider/link/chain"),
            &tok,
            None
        )
        .await
        .0,
        200
    );
    for tbl in [
        "provider_link",
        "provider_link_chain",
        "personal_provider_link",
    ] {
        let cnt: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {tbl}"))
            .fetch_one(&su)
            .await
            .unwrap();
        assert_eq!(cnt, 0, "{tbl} must have 0 rows after team-only DELETE");
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM model_vault_cutover_state")
            .fetch_one(&su)
            .await
            .unwrap(),
        1
    );
    for (m, path, body) in [
        (
            Method::PUT,
            format!("{api_off}/v1/provider/link"),
            json!({"baseUrl":"https://api.openai.com/v1","bearer":"val-held-del-p-7759","format":"openai"}),
        ),
        (
            Method::PUT,
            format!("{api_off}/v1/provider/link/chain"),
            json!({"entries":[{"position":1,"baseUrl":"https://api.x.ai/v1","bearer":"val-held-del-c-7759","mode":"external-hermes","enabled":true}]}),
        ),
        (
            Method::POST,
            format!("{api_off}/v1/workspaces/{}/personal-keys", fx.workspace),
            json!({"ownerMemberId":fx.owner,"format":"openai","baseUrl":"https://api.openai.com/v1","apiKey":"val-held-del-k-7759"}),
        ),
    ] {
        let (st, v) = call(&http, m, path, &tok_off, Some(body)).await;
        assert_eq!(
            (st, v["error"]["code"].as_str()),
            (503, Some(MODEL_VAULT_WRITE_HELD_CODE))
        );
    }
    assert_eq!(door_off.seal_count(), 0);
    for tbl in [
        "provider_link",
        "provider_link_chain",
        "personal_provider_link",
    ] {
        let cnt: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {tbl}"))
            .fetch_one(&su)
            .await
            .unwrap();
        assert_eq!(cnt, 0, "{tbl} must remain empty while write-held");
    }

    // 6) High 2b: In-tx TOCTOU downgrade guard — switch-OFF worker passes pre-seal check before
    //    a concurrent v2 writer commits; under the cutover advisory lock, the switch-OFF tx must
    //    re-check and abort with 503 model_vault_write_held (0 v2 -> v1 downgrades).
    let (toctou_p_v1, toctou_p_v2, toctou_c_v1, toctou_c_v2) = (
        "val-toctou-p1-7759",
        "val-toctou-p2-7759",
        "val-toctou-c1-7759",
        "val-toctou-c2-7759",
    );
    let active_v2_key = v2_cfg.active_master_key(MASTER_KEY).unwrap();
    let v2_reader = v2_cfg.reader(MASTER_KEY).unwrap();

    // 6a. Team primary TOCTOU race
    clear_tables(&su).await;
    sqlx::query("INSERT INTO provider_link (id, base_url, bearer_ciphertext, mode, updated_by) VALUES (true, 'https://api.openai.com/v1', $1, 'external-hermes', $2)")
        .bind(&lp_ct)
        .bind(fx.owner)
        .execute(&su)
        .await
        .unwrap();
    let mut race_tx_p = su.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(MODEL_VAULT_CUTOVER_LOCK_DOMAIN)
        .execute(&mut *race_tx_p)
        .await
        .unwrap();
    let http_p = http.clone();
    let url_p = format!("{api_off}/v1/provider/link");
    let tok_p = tok_off.clone();
    let pending_p = tokio::spawn(async move {
        call(
            &http_p,
            Method::PUT,
            url_p,
            &tok_p,
            Some(json!({"baseUrl":"https://api.openai.com/v1","bearer":toctou_p_v1,"format":"openai"})),
        )
        .await
    });
    wait_for_worker_advisory_waiter(&su).await;
    let p_row_id = Uuid::new_v4();
    let p_v2_env = seal_v2(
        toctou_p_v2,
        &ModelVaultBinding {
            installation_id: INSTALLATION_ID.into(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: p_row_id,
            provider: "openai".into(),
            allowed_destination: "https://api.openai.com/v1".into(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        },
        &active_v2_key,
    )
    .unwrap();
    upsert_link_envelope(
        &mut race_tx_p,
        &NewProviderLinkEnvelope {
            credential_id: p_row_id,
            base_url: "https://api.openai.com/v1",
            mode: "external-hermes",
            provider_format: "openai",
            envelope: &p_v2_env,
            updated_by: fx.owner,
        },
    )
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO model_vault_cutover_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING",
    )
    .execute(&mut *race_tx_p)
    .await
    .unwrap();
    race_tx_p.commit().await.unwrap();
    let (st_race_p, v_race_p) = pending_p.await.unwrap();
    assert_eq!(
        (st_race_p, v_race_p["error"]["code"].as_str()),
        (503, Some(MODEL_VAULT_WRITE_HELD_CODE))
    );
    let stored_p = read_link(&mut worker_pool.acquire().await.unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored_p.envelope.envelope_format, MODEL_ENVELOPE_FORMAT_V2);
    assert!(stored_p.bearer_ciphertext.is_empty());
    assert_eq!(
        decrypt_link_for_vault(&stored_p, &v2_reader)
            .unwrap()
            .bearer,
        toctou_p_v2
    );

    // 6b. Team fallback chain TOCTOU race
    clear_tables(&su).await;
    sqlx::query("INSERT INTO provider_link_chain (position, base_url, bearer_ciphertext, mode, enabled, updated_by) VALUES (1, 'https://api.x.ai/v1', $1, 'external-hermes', true, $2)")
        .bind(&lf_ct)
        .bind(fx.owner)
        .execute(&su)
        .await
        .unwrap();
    let mut race_tx_c = su.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(MODEL_VAULT_CUTOVER_LOCK_DOMAIN)
        .execute(&mut *race_tx_c)
        .await
        .unwrap();
    let http_c = http.clone();
    let url_c = format!("{api_off}/v1/provider/link/chain");
    let tok_c = tok_off.clone();
    let pending_c = tokio::spawn(async move {
        call(
            &http_c,
            Method::PUT,
            url_c,
            &tok_c,
            Some(json!({"entries":[{"position":1,"baseUrl":"https://api.x.ai/v1","bearer":toctou_c_v1,"mode":"external-hermes","enabled":true}]})),
        )
        .await
    });
    wait_for_worker_advisory_waiter(&su).await;
    let c_row_id = Uuid::new_v4();
    let c_v2_env = seal_v2(
        toctou_c_v2,
        &ModelVaultBinding {
            installation_id: INSTALLATION_ID.into(),
            purpose: ModelCredentialPurpose::InstanceTeamFallback,
            credential_row_id: c_row_id,
            provider: "openai".into(),
            allowed_destination: "https://api.x.ai/v1".into(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        },
        &active_v2_key,
    )
    .unwrap();
    replace_chain_entries(
        &mut race_tx_c,
        &[ChainWriteEntry {
            id: c_row_id,
            position: 1,
            base_url: "https://api.x.ai/v1".into(),
            bearer_ciphertext: None,
            mode: "external-hermes".into(),
            enabled: true,
            provider_format: Some("openai".into()),
            envelope: c_v2_env.into_columns(),
        }],
        fx.owner,
    )
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO model_vault_cutover_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING",
    )
    .execute(&mut *race_tx_c)
    .await
    .unwrap();
    race_tx_c.commit().await.unwrap();
    let (st_race_c, v_race_c) = pending_c.await.unwrap();
    assert_eq!(
        (st_race_c, v_race_c["error"]["code"].as_str()),
        (503, Some(MODEL_VAULT_WRITE_HELD_CODE))
    );
    let stored_c = read_chain(&mut worker_pool.acquire().await.unwrap())
        .await
        .unwrap();
    assert_eq!(stored_c.len(), 1);
    assert_eq!(
        stored_c[0].envelope.envelope_format,
        MODEL_ENVELOPE_FORMAT_V2
    );
    assert!(stored_c[0].bearer_ciphertext.is_empty());
    assert_eq!(
        decrypt_chain_entry_for_vault(&stored_c[0], &v2_reader)
            .unwrap()
            .bearer,
        toctou_c_v2
    );

    let logs = log_buf.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let canaries = [
        lp,
        lf,
        lk,
        lr,
        p1,
        p2,
        f2,
        k1,
        k2,
        toctou_p_v1,
        toctou_p_v2,
        toctou_c_v1,
        toctou_c_v2,
        MASTER_KEY,
        INTERNAL_AUTH_KEY,
    ];
    for c in canaries {
        assert!(!logs.contains(c), "log leaked {c}");
    }
    assert_zero_canaries_in_db_audit_and_queues(&su, &canaries).await;
    clear_tables(&su).await;
}
