//! #7793 (ADR-0228 D4 금2 · 재봉인 · 복원 차단) — isolated PostgreSQL conformance
//! suite covering:
//! 1. Legacy inventory vs `routes::vault_status::build_vault_status` remaining counts,
//!    approved quarantine list, row-locked reseal with interrupt/resume/rerun,
//!    1 effective envelope per active row, 0 old/new fingerprint duplication, and
//!    legacy read cutoff blocking format-1 downgrades.
//! 2. Concurrent revocation vs reseal/replace revision checks, concurrent identical
//!    reseal single-effect, expired internal credential rejection, and PG race of
//!    revocation / channel archive / private conversion with worker delivery.
//! 3. Isolated backup restore gate: 0 model calls and 0 diagnostic probes until the
//!    DB-external change epoch and revocation ledger match, and 0 dispatches of
//!    already-queued jobs using a revoked key even after reconciliation.
//!
//! Run against an isolated PostgreSQL instance:
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -j 4 -p momo-server --test model_vault_reseal_pg -- --ignored --test-threads=1
//! ```

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::MockChatProvider;
use momo_agent_worker::vault_seal_door::{
    serve_vault_seal_door, ProbeDoorDeps, VaultSealDoorState,
};
use momo_agent_worker::{AgentWorker, DrainStats, WorkerConfig, VAULT_CLOSED_SOURCE};
use momo_db::sqlx;
use momo_db::{with_provider_link_admin_readonly_tx, with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_provider_probe::{ProbeMethod, ProbeOutcome, ProbeReport, ProbeTarget, ProviderProbe};
use momo_server::routes::vault_status::{
    build_vault_status, InstallationScopeInput, VaultStatusInput, WorkspaceScopeInput,
};
use momo_settings::{
    check_personal_issue_fingerprints_in_tx, collect_model_vault_legacy_inventory,
    initialize_epoch_ledger_in_pg, key_fingerprint, read_installation_vault_team_keys_in_tx,
    reconcile_restored_vault_in_pg, record_vault_revocation_epoch_in_pg, reseal_chain_row_in_pg,
    reseal_model_vault_in_pg, reseal_personal_row_in_pg, reseal_primary_row_in_pg, seal_bearer,
    seal_v2, sign_seal_request, verify_vault_epoch_gate_in_pg, EgressPolicy, EpochLedgerError,
    FingerprintReconcileBlocked, LegacyCutoffBlocked, LegacyRowTable, ModelCredentialPurpose,
    ModelCredentialScope, ModelVaultBinding, ModelVaultConfig, ModelVaultKeyRing,
    ModelVaultMasterKey, ModelVaultProbeRequest, ModelVaultSealRequest, ProviderConfig,
    ProviderMode, ResealConfig, ResealRowOutcome, SealAuditContext, SealPayload, SealPlaintext,
    SelfLegacyAssignedKeys, VaultEpochBlocked, VaultRevocationEvent, MODEL_ENVELOPE_FORMAT_V2,
    MODEL_ENVELOPE_VERSION_V2, MODEL_VAULT_PROBE_PATH, MODEL_VAULT_SEAL_PATH,
    VAULT_SEAL_EXP_HEADER, VAULT_SEAL_INSTANCE_HEADER, VAULT_SEAL_NONCE_HEADER,
    VAULT_SEAL_SIG_HEADER, VAULT_SEAL_TS_HEADER,
};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool, test_lock,
};
use reqwest::StatusCode;
use serde_json::{json, Value};
use uuid::Uuid;

const INST_ID: &str = "inst-7793";
const MASTER_A: &str = "m-7793-a";
const MASTER_B: &str = "m-7793-b";
const AUTH_7793: &str = "a-7793-internal";

struct CountingProbe {
    calls: AtomicUsize,
}

#[async_trait::async_trait]
impl ProviderProbe for CountingProbe {
    async fn probe(&self, _target: &ProbeTarget) -> ProbeReport {
        self.calls.fetch_add(1, Ordering::SeqCst);
        ProbeReport {
            outcome: ProbeOutcome::Ok,
            method: ProbeMethod::Models,
            http_status: Some(200),
            latency_ms: 1,
            model_count: Some(1),
            model_ids: Some(vec!["syn-m1".into()]),
            model_ids_truncated: false,
            rate_limit: None,
            retry_after_seconds: None,
            credit: None,
            account_credit: None,
            account_credit_needs_management_key: false,
            reason: None,
        }
    }
}

async fn clear_vault_tables(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep outbox");
    for table in [
        "agent_provider_pin",
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
        "personal_provider_link",
        "workspace_provider_link",
        "model_vault_cutover_state",
        "model_vault_change_epoch",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .unwrap_or_else(|e| panic!("clear {table}: {e}"));
    }
}

async fn seed_ws_and_humans(su: &PgPool, tag: &str) -> (Uuid, Uuid, Uuid, Uuid) {
    let ws = Uuid::new_v4();
    let h1 = Uuid::new_v4();
    let h2 = Uuid::new_v4();
    let ch = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("ws-{tag}-{}", &ws.simple().to_string()[..8]))
        .execute(su)
        .await
        .unwrap();
    for (id, role, name) in [(h1, "owner", "owner"), (h2, "member", "member")] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human', $3, $4)",
        )
        .bind(id)
        .bind(ws)
        .bind(name)
        .bind(format!("h{}", &id.simple().to_string()[..10]))
        .execute(su)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, $3::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .bind(role)
        .execute(su)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(ch)
        .bind(ws)
        .bind(format!("ch-{tag}"))
        .execute(su)
        .await
        .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .unwrap();
    for m in [h1, h2] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(ch)
        .bind(m)
        .execute(su)
        .await
        .unwrap();
    }
    (ws, h1, h2, ch)
}

async fn seed_personal_agent(su: &PgPool, ws: Uuid, owner: Uuid, ch: Uuid) -> Uuid {
    let ag = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'PersonalBot', $3)",
    )
    .bind(ag)
    .bind(ws)
    .bind(format!("ag{}", &ag.simple().to_string()[..10]))
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(ag)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, config, \
           max_concurrent_runs, max_run_steps, owner_human_id, invocation_scope, \
           uses_owner_key, classification, classification_status, classification_source, \
           classified_at, registered_by_member_id) \
         VALUES ($1, $2, 'syn-m1', 'https://api.openai.com/v1', '{}'::jsonb, \
                 2, 10, $3, 'owner_only', true, 'personal', 'classified', \
                 'self_registration', now(), $3)",
    )
    .bind(ag)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(ws)
    .bind(ch)
    .bind(ag)
    .execute(su)
    .await
    .unwrap();
    ag
}

async fn seed_team_agent(su: &PgPool, ws: Uuid, creator: Uuid, ch: Uuid) -> Uuid {
    let ag = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'TeamBot', $3)",
    )
    .bind(ag)
    .bind(ws)
    .bind(format!("tg{}", &ag.simple().to_string()[..10]))
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(ag)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, config, \
           max_concurrent_runs, max_run_steps, owner_human_id, invocation_scope, \
           uses_owner_key, classification, classification_status, classification_source, \
           classified_at, registered_by_member_id) \
         VALUES ($1, $2, 'syn-m1', 'https://api.openai.com/v1', '{}'::jsonb, \
                 2, 10, $3, 'workspace', false, 'team', 'classified', \
                 'team_registration', now(), $3)",
    )
    .bind(ag)
    .bind(ws)
    .bind(creator)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(ws)
    .bind(ch)
    .bind(ag)
    .execute(su)
    .await
    .unwrap();
    ag
}

async fn enqueue_mention_job(su: &PgPool, ws: Uuid, ch: Uuid, sender: Uuid, agent: Uuid) {
    with_tenant_tx(su, ws, move |conn| {
        Box::pin(async move {
            let sent =
                send_message_in_tx(conn, ws, NewMessage::text(ch, sender, "hello".to_string()))
                    .await?;
            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 10,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": "hello",
                        "depth": 0,
                    }),
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &json!({
                    "run_id": run.id,
                    "workspace_id": ws,
                    "channel_id": ch,
                    "agent_member_id": agent,
                    "author_member_id": sender,
                    "trigger_message_id": sent.message.id,
                    "trigger_message_seq": sent.message.seq,
                    "model": "syn-m1",
                    "model_source": "agent",
                    "prompt": "hello",
                    "recent_messages": [{
                        "message_id": sent.message.id,
                        "channel_id": ch,
                        "seq": sent.message.seq,
                        "author_member_id": sender,
                        "author_kind": "human",
                        "author_display": "owner",
                        "type": "text",
                        "body": "hello",
                    }],
                    "max_output_tokens": 128,
                    "depth": 0,
                    "delivery": "worker",
                    "created_from": "server.message_send.agent_mention.v0",
                }),
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(())
        })
    })
    .await
    .expect("enqueue mention job");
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

async fn spawn_door(state: VaultSealDoorState) -> (String, tokio::sync::oneshot::Sender<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind vault door");
    let addr = listener.local_addr().expect("door addr");
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        serve_vault_seal_door(listener, state, async move {
            let _ = rx.await;
        })
        .await;
    });
    (format!("http://{addr}"), tx)
}

async fn post_internal_signed(
    base: &str,
    path: &str,
    body_bytes: Vec<u8>,
    ts: i64,
    exp: i64,
    nonce: &str,
) -> (StatusCode, Value) {
    let signed = sign_seal_request(
        AUTH_7793,
        "POST",
        path,
        ts,
        exp,
        nonce,
        INST_ID,
        &body_bytes,
    );
    let resp = reqwest::Client::new()
        .post(format!("{base}{path}"))
        .header("content-type", "application/json")
        .header(VAULT_SEAL_INSTANCE_HEADER, signed.installation_id)
        .header(VAULT_SEAL_TS_HEADER, signed.timestamp_secs.to_string())
        .header(VAULT_SEAL_EXP_HEADER, signed.expires_at_secs.to_string())
        .header(VAULT_SEAL_NONCE_HEADER, signed.nonce)
        .header(VAULT_SEAL_SIG_HEADER, signed.signature_hex)
        .body(body_bytes)
        .send()
        .await
        .expect("send signed door request");
    let status = resp.status();
    let bytes = resp.bytes().await.expect("read door body");
    let val = serde_json::from_slice(&bytes).unwrap_or(json!({}));
    (status, val)
}

fn build_worker(
    pool: PgPool,
    provider: Arc<MockChatProvider>,
    master_key: &str,
    vault_cfg: ModelVaultConfig,
    legacy_read_enabled: bool,
    epoch_path: Option<std::path::PathBuf>,
) -> AgentWorker {
    let mut cfg = WorkerConfig::for_target("postgres://unused")
        .with_model_vault(vault_cfg)
        .with_model_vault_legacy_read_enabled(legacy_read_enabled);
    cfg.provider_link_master_key = Some(master_key.to_string());
    cfg.provider = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: "https://env.example.test/v1".into(),
        bearer: "syn-env-7793".into(),
        allow_local_loopback: false,
    };
    if let Some(p) = epoch_path {
        cfg = cfg.with_model_vault_epoch_ledger_path(p);
    }
    AgentWorker::new(pool, provider, cfg)
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL with migrations 001..303 and bootstrap_roles.sql"]
async fn slice1_and_2_inventory_vault_status_reseal_interrupt_resume_and_fingerprints_7793() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;
    let app_pool = momo_app_pool().await;
    clear_vault_tables(&su).await;

    let (ws, owner, member2, _ch) = seed_ws_and_humans(&su, "s12").await;

    // Seed all 5 categories: primary(v1), disabled backup(v1), unknown backup(0x7f),
    // active personal(v1), revoked personal(v1).
    let primary_cred = Uuid::new_v4();
    let disabled_backup_id = Uuid::new_v4();
    let unknown_backup_id = Uuid::new_v4();
    let active_personal_id = Uuid::new_v4();
    let revoked_personal_id = Uuid::new_v4();

    sqlx::query(
        "INSERT INTO provider_link (id, credential_id, base_url, bearer_ciphertext, mode, updated_by, envelope_format) \
         VALUES (true, $1, 'https://api.openai.com/v1', $2, 'external-hermes', $3, 1)",
    )
    .bind(primary_cred)
    .bind(seal_bearer("syn-prim-7793", MASTER_A).unwrap())
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO provider_link_chain (id, position, base_url, bearer_ciphertext, mode, enabled, updated_by, envelope_format) \
         VALUES ($1, 1, 'https://api.anthropic.com/v1', $2, 'external-hermes', false, $3, 1), \
                ($4, 2, 'https://api.x.ai/v1', $5, 'external-hermes', false, $3, 1)",
    )
    .bind(disabled_backup_id)
    .bind(seal_bearer("syn-dis-7793", MASTER_A).unwrap())
    .bind(owner)
    .bind(unknown_backup_id)
    .bind(vec![0x7fu8; 40])
    .execute(&su)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by, envelope_format) \
         VALUES ($1, $2, $3, 'openai', 'https://api.openai.com/v1', $4, $5, $3, 1)",
    )
    .bind(active_personal_id)
    .bind(ws)
    .bind(owner)
    .bind(seal_bearer("syn-pers-7793", MASTER_A).unwrap())
    .bind(key_fingerprint("syn-pers-7793", MASTER_A))
    .execute(&su)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by, revoked_at, revoked_by, envelope_format) \
         VALUES ($1, $2, $3, 'openai', 'https://api.openai.com/v1', $4, $5, $6, now(), $6, 1)",
    )
    .bind(revoked_personal_id)
    .bind(ws)
    .bind(member2)
    .bind(seal_bearer("syn-rev-7793", MASTER_A).unwrap())
    .bind(key_fingerprint("syn-rev-7793", MASTER_A))
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();

    // ① Compare inventory counts against routes/vault_status.rs::build_vault_status BEFORE reseal.
    let mut wconn = worker_pool.acquire().await.unwrap();
    let inv_before =
        collect_model_vault_legacy_inventory(&mut wconn, "local", false, &EgressPolicy::default())
            .await
            .unwrap();
    drop(wconn);
    assert_eq!(inv_before.counts.primary, 1);
    assert_eq!(inv_before.counts.disabled_fallback, 1);
    assert_eq!(inv_before.counts.active_personal, 1);
    assert_eq!(inv_before.counts.revoked, 1);
    assert_eq!(inv_before.counts.unknown_format, 1);
    assert_eq!(inv_before.counts.migrated_v2, 0);
    assert!(matches!(
        inv_before.check_legacy_cutoff_ready(&[]),
        Err(LegacyCutoffBlocked::QuarantineListMismatch { .. })
    ));

    let inst_before = with_provider_link_admin_readonly_tx(&app_pool, ws, |conn| {
        Box::pin(async move { read_installation_vault_team_keys_in_tx(conn).await })
    })
    .await
    .unwrap();
    let status_before = serde_json::to_value(build_vault_status(VaultStatusInput {
        workspace_id: ws,
        viewer_member_id: owner,
        workspace_role: momo_auth::WorkspaceRole::Owner,
        observed_at_ms: 1_765_000_000_000,
        env_provider: &ProviderConfig::default(),
        installation: InstallationScopeInput::Allowed {
            team_keys: &inst_before,
        },
        workspace: WorkspaceScopeInput::NoPermission,
        self_legacy_keys: &SelfLegacyAssignedKeys::from_rows_for_test(vec![]),
    }))
    .unwrap();
    assert_eq!(
        status_before["sections"]["installation"]["rows"][1]["value"]["legacyV1"],
        json!(inv_before.remaining_team_legacy_count())
    );
    assert_eq!(
        status_before["sections"]["installation"]["rows"][1]["value"]["envelopeV2"],
        json!(0)
    );
    assert_eq!(
        status_before["sections"]["installation"]["rows"][1]["value"]["unknownFormat"],
        json!(inv_before.counts.unknown_format)
    );

    // ② Row-locked reseal with interruption (max_rows = 1), dual-fingerprint guard, resume, rerun.
    let target_mk = ModelVaultMasterKey::new("m-ref-v2", 2, MASTER_B).unwrap();
    let mut rcfg = ResealConfig {
        installation_id: INST_ID.into(),
        active_master_key: target_mk.clone(),
        legacy_master_key: MASTER_A.into(),
        old_key_ring: ModelVaultKeyRing::with_single(target_mk),
        previous_fingerprint_masters: vec![MASTER_A.into()],
        environment: "local".into(),
        allow_local_loopback: false,
        egress: EgressPolicy::default(),
        max_rows: Some(1),
    };
    let r1 = reseal_model_vault_in_pg(&worker_pool, &rcfg).await.unwrap();
    assert_eq!(r1.resealed, 1);
    assert!(r1.stopped_early);

    // Mixed generation fingerprint guard while active_personal is still v1 (MASTER_A):
    {
        let mut conn = worker_pool.acquire().await.unwrap();
        // Without old master key -> blocked (PreviousMasterRequired).
        assert_eq!(
            check_personal_issue_fingerprints_in_tx(
                &mut conn,
                "syn-pers-7793",
                MASTER_B,
                "m-ref-v2",
                2,
                &[],
                None,
            )
            .await
            .unwrap_err()
            .unwrap(),
            FingerprintReconcileBlocked::PreviousMasterRequired
        );
        // With old master key -> detects duplicate across old/new fingerprint (0 duplicates).
        assert_eq!(
            check_personal_issue_fingerprints_in_tx(
                &mut conn,
                "syn-pers-7793",
                MASTER_B,
                "m-ref-v2",
                2,
                &[MASTER_A.to_string()],
                None,
            )
            .await
            .unwrap_err()
            .unwrap(),
            FingerprintReconcileBlocked::DuplicateFingerprint
        );
    }

    // Resume to completion.
    rcfg.max_rows = None;
    let r2 = reseal_model_vault_in_pg(&worker_pool, &rcfg).await.unwrap();
    assert_eq!(r2.already_current, 1);
    assert_eq!(r2.resealed, 2);
    assert_eq!(r2.skipped_revoked, 1);
    assert_eq!(r2.quarantined, 1);

    // Idempotent rerun: 0 additional reseals.
    let r3 = reseal_model_vault_in_pg(&worker_pool, &rcfg).await.unwrap();
    assert_eq!(r3.resealed, 0);
    assert_eq!(r3.already_current, 3);
    assert_eq!(r3.skipped_revoked, 1);
    assert_eq!(r3.quarantined, 1);

    // Verify 1 effective envelope per active row & updated fingerprint.
    let (p_fmt, p_leg_null): (i16, bool) = sqlx::query_as(
        "SELECT envelope_format, bearer_ciphertext IS NULL FROM provider_link WHERE id = true",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!((p_fmt, p_leg_null), (MODEL_ENVELOPE_FORMAT_V2, true));

    let (ap_fmt, ap_leg_null, ap_fp): (i16, bool, String) = sqlx::query_as(
        "SELECT envelope_format, bearer_ciphertext IS NULL, key_fingerprint \
           FROM personal_provider_link WHERE id = $1",
    )
    .bind(active_personal_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        (ap_fmt, ap_leg_null, ap_fp),
        (
            MODEL_ENVELOPE_FORMAT_V2,
            true,
            key_fingerprint("syn-pers-7793", MASTER_B)
        )
    );

    // Trigger still forbids v2 -> v1 downgrade on personal_provider_link even as momo_worker.
    let mut tx = worker_pool.begin().await.unwrap();
    sqlx::query("SET LOCAL app.model_vault_reseal = 'on'")
        .execute(&mut *tx)
        .await
        .unwrap();
    let downgrade_err = sqlx::query(
        "UPDATE personal_provider_link \
            SET envelope_format = 1, bearer_ciphertext = $1, sealed_envelope = NULL, \
                envelope_body_generation = NULL, envelope_wrap_generation = NULL, \
                envelope_master_key_ref = NULL \
          WHERE id = $2",
    )
    .bind(seal_bearer("syn-pers-7793", MASTER_B).unwrap())
    .bind(active_personal_id)
    .execute(&mut *tx)
    .await;
    assert!(downgrade_err.is_err(), "v2->v1 downgrade must fail trigger");
    let _ = tx.rollback().await;

    // Inventory & build_vault_status match AFTER reseal; cutoff passes with approved quarantine list.
    let mut wconn = worker_pool.acquire().await.unwrap();
    let inv_after =
        collect_model_vault_legacy_inventory(&mut wconn, "local", false, &EgressPolicy::default())
            .await
            .unwrap();
    drop(wconn);
    assert_eq!(inv_after.remaining_active_legacy_count(), 0);
    assert_eq!(inv_after.counts.migrated_v2, 3);
    assert_eq!(inv_after.counts.unknown_format, 1);
    assert_eq!(inv_after.counts.revoked, 1);
    assert_eq!(
        inv_after
            .check_legacy_cutoff_ready(&[(LegacyRowTable::ProviderLinkChain, unknown_backup_id)]),
        Ok(())
    );

    let inst_after = with_provider_link_admin_readonly_tx(&app_pool, ws, |conn| {
        Box::pin(async move { read_installation_vault_team_keys_in_tx(conn).await })
    })
    .await
    .unwrap();
    let status_after = serde_json::to_value(build_vault_status(VaultStatusInput {
        workspace_id: ws,
        viewer_member_id: owner,
        workspace_role: momo_auth::WorkspaceRole::Owner,
        observed_at_ms: 1_765_000_001_000,
        env_provider: &ProviderConfig::default(),
        installation: InstallationScopeInput::Allowed {
            team_keys: &inst_after,
        },
        workspace: WorkspaceScopeInput::NoPermission,
        self_legacy_keys: &SelfLegacyAssignedKeys::from_rows_for_test(vec![]),
    }))
    .unwrap();
    let fmt_after = &status_after["sections"]["installation"]["rows"][1]["value"];
    assert_eq!(fmt_after["totalSealed"], json!(3));
    assert_eq!(
        fmt_after["legacyV1"],
        json!(inv_after.remaining_team_legacy_count())
    );
    assert_eq!(fmt_after["envelopeV2"], json!(2));
    assert_eq!(
        fmt_after["unknownFormat"],
        json!(inv_after.counts.unknown_format)
    );

    // Worker with legacy_read_enabled = false reads v2 primary, but blocks DB format-1 downgrade.
    let v2_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.into()),
        master_key_ref: "m-ref-v2".into(),
        wrap_generation: 2,
    };
    let worker_ok = build_worker(
        worker_pool.clone(),
        Arc::new(MockChatProvider::echo()),
        MASTER_B,
        v2_cfg.clone(),
        false,
        None,
    );
    assert_eq!(
        worker_ok.resolve_transport().await.endpoint.bearer,
        "syn-prim-7793"
    );

    // Force DB downgrade on provider_link to legacy v1 -> closed with 0 env fallback.
    sqlx::query(
        "UPDATE provider_link \
            SET envelope_format = 1, bearer_ciphertext = $1, sealed_envelope = NULL, \
                envelope_body_generation = NULL, envelope_wrap_generation = NULL, \
                envelope_master_key_ref = NULL, updated_at = updated_at + interval '1 second' \
          WHERE id = true",
    )
    .bind(seal_bearer("syn-prim-7793", MASTER_B).unwrap())
    .execute(&su)
    .await
    .unwrap();

    let worker_closed = build_worker(
        worker_pool.clone(),
        Arc::new(MockChatProvider::echo()),
        MASTER_B,
        v2_cfg,
        false,
        None,
    );
    let tr = worker_closed.resolve_transport().await;
    assert_eq!(tr.endpoint.source, VAULT_CLOSED_SOURCE);
    assert!(tr.endpoint.bearer.is_empty());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL with migrations 001..303 and bootstrap_roles.sql"]
async fn slice3_revocation_race_channel_archive_private_expiry_and_concurrent_idempotency_7793() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_vault_tables(&su).await;

    let (ws, owner, _m2, ch) = seed_ws_and_humans(&su, "s3").await;
    let ag = seed_personal_agent(&su, ws, owner, ch).await;

    // 1) Revocation racing reseal: snapshot -> revoke -> reseal must return ConflictRevoked (0 writes).
    let prim_id = Uuid::new_v4();
    let chain_id = Uuid::new_v4();
    let pers_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO provider_link (id, credential_id, base_url, bearer_ciphertext, mode, updated_by, envelope_format) \
         VALUES (true, $1, 'https://api.openai.com/v1', $2, 'external-hermes', $3, 1)",
    )
    .bind(prim_id)
    .bind(seal_bearer("syn-r-p-7793", MASTER_A).unwrap())
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO provider_link_chain (id, position, base_url, bearer_ciphertext, mode, enabled, updated_by, envelope_format) \
         VALUES ($1, 1, 'https://api.anthropic.com/v1', $2, 'external-hermes', true, $3, 1)",
    )
    .bind(chain_id)
    .bind(seal_bearer("syn-r-c-7793", MASTER_A).unwrap())
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by, envelope_format) \
         VALUES ($1, $2, $3, 'openai', 'https://api.openai.com/v1', $4, $5, $3, 1)",
    )
    .bind(pers_id)
    .bind(ws)
    .bind(owner)
    .bind(seal_bearer("syn-r-k-7793", MASTER_A).unwrap())
    .bind(key_fingerprint("syn-r-k-7793", MASTER_A))
    .execute(&su)
    .await
    .unwrap();

    let p_ms: i64 = sqlx::query_scalar(
        "SELECT floor(extract(epoch from updated_at) * 1000)::bigint FROM provider_link WHERE id = true",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    let c_ms: i64 = sqlx::query_scalar(
        "SELECT floor(extract(epoch from updated_at) * 1000)::bigint FROM provider_link_chain WHERE id = $1",
    )
    .bind(chain_id)
    .fetch_one(&su)
    .await
    .unwrap();

    let target_mk = ModelVaultMasterKey::new("m-ref-v2", 2, MASTER_B).unwrap();
    let rcfg = ResealConfig {
        installation_id: INST_ID.into(),
        active_master_key: target_mk.clone(),
        legacy_master_key: MASTER_A.into(),
        old_key_ring: ModelVaultKeyRing::with_single(target_mk),
        previous_fingerprint_masters: vec![MASTER_A.into()],
        environment: "local".into(),
        allow_local_loopback: false,
        egress: EgressPolicy::default(),
        max_rows: None,
    };

    // Stale revision check BEFORE revocation -> ConflictRevisionMismatch.
    assert_eq!(
        reseal_primary_row_in_pg(&worker_pool, &rcfg, prim_id, p_ms - 1)
            .await
            .unwrap(),
        ResealRowOutcome::ConflictRevisionMismatch
    );
    // Revoke all three rows, then attempt reseal with stale snapshots -> ConflictRevoked (0 writes).
    sqlx::query("DELETE FROM provider_link")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("DELETE FROM provider_link_chain")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("UPDATE personal_provider_link SET revoked_at = now() WHERE id = $1")
        .bind(pers_id)
        .execute(&su)
        .await
        .unwrap();

    assert_eq!(
        reseal_primary_row_in_pg(&worker_pool, &rcfg, prim_id, p_ms)
            .await
            .unwrap(),
        ResealRowOutcome::ConflictRevoked
    );
    assert_eq!(
        reseal_chain_row_in_pg(&worker_pool, &rcfg, chain_id, c_ms)
            .await
            .unwrap(),
        ResealRowOutcome::ConflictRevoked
    );
    assert_eq!(
        reseal_personal_row_in_pg(&worker_pool, &rcfg, pers_id, 1, None)
            .await
            .unwrap(),
        ResealRowOutcome::ConflictRevoked
    );

    // 2) Concurrent identical reseal requests produce effect strictly ONCE per row.
    let prim2 = Uuid::new_v4();
    let pers2 = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO provider_link (id, credential_id, base_url, bearer_ciphertext, mode, updated_by, envelope_format) \
         VALUES (true, $1, 'https://api.openai.com/v1', $2, 'external-hermes', $3, 1)",
    )
    .bind(prim2)
    .bind(seal_bearer("syn-c-p-7793", MASTER_A).unwrap())
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by, envelope_format) \
         VALUES ($1, $2, $3, 'openai', 'https://api.openai.com/v1', $4, $5, $3, 1)",
    )
    .bind(pers2)
    .bind(ws)
    .bind(owner)
    .bind(seal_bearer("syn-c-k-7793", MASTER_A).unwrap())
    .bind(key_fingerprint("syn-c-k-7793", MASTER_A))
    .execute(&su)
    .await
    .unwrap();

    let (ra, rb) = tokio::join!(
        reseal_model_vault_in_pg(&worker_pool, &rcfg),
        reseal_model_vault_in_pg(&worker_pool, &rcfg),
    );
    let (ra, rb) = (ra.unwrap(), rb.unwrap());
    assert_eq!(
        ra.resealed + rb.resealed,
        2,
        "concurrent identical reseals must apply once per active row"
    );

    // 3) Expired internal seal credential & replayed nonce rejected with 0 seals.
    let v2_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.into()),
        master_key_ref: "m-ref-v2".into(),
        wrap_generation: 2,
    };
    let door_state = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_B.into()),
        v2_cfg.clone(),
        Some(AUTH_7793.into()),
    );
    let seal_counter = door_state.seal_counter();
    let (door_base, door_stop) = spawn_door(door_state).await;
    let req_body = serde_json::to_vec(&ModelVaultSealRequest {
        installation_id: INST_ID.into(),
        list: None,
        purpose: ModelCredentialPurpose::InstanceTeamPrimary,
        workspace_id: None,
        owner_member_id: None,
        audit: SealAuditContext {
            audit_workspace_id: ws,
            actor_member_id: owner,
            via_token_id: None,
        },
        payload: SealPayload::TeamPrimary {
            credential_row_id: Uuid::new_v4(),
            provider: "openai".into(),
            allowed_destination: "https://api.openai.com/v1".into(),
            mode: "external-hermes".into(),
            plaintext: SealPlaintext::new("syn-exp-7793"),
            expected_updated_at_ms: None,
        },
    })
    .unwrap();
    let now = chrono::Utc::now().timestamp();
    let (exp_status, _) = post_internal_signed(
        &door_base,
        MODEL_VAULT_SEAL_PATH,
        req_body,
        now - 400,
        now - 300,
        "nonce-expired-7793",
    )
    .await;
    let _ = door_stop.send(());
    assert_eq!(exp_status, StatusCode::UNAUTHORIZED);
    assert_eq!(seal_counter.load(Ordering::SeqCst), 0);

    // 4) PG race: revocation / channel archive / private conversion -> 0 writes & 0 delivery.
    let provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(
        worker_pool.clone(),
        provider.clone(),
        MASTER_B,
        v2_cfg.clone(),
        false,
        None,
    );

    // Case A: Personal key revoked before worker drains queued job -> 0 calls, 0 assistant messages.
    enqueue_mention_job(&su, ws, ch, owner, ag).await;
    sqlx::query("UPDATE personal_provider_link SET revoked_at = now() WHERE id = $1")
        .bind(pers2)
        .execute(&su)
        .await
        .unwrap();
    let before_text_msgs_a: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE channel_id = $1 AND author_member_id = $2 AND type = 'text'",
    )
    .bind(ch)
    .bind(ag)
    .fetch_one(&su)
    .await
    .unwrap();
    let stats_a = drain_jobs(&worker).await;
    let after_text_msgs_a: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE channel_id = $1 AND author_member_id = $2 AND type = 'text'",
    )
    .bind(ch)
    .bind(ag)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(stats_a.claimed, 1);
    assert_eq!(stats_a.answered, 0);
    assert_eq!(provider.calls().len(), 0, "revoked key must send 0 calls");
    assert_eq!(after_text_msgs_a, before_text_msgs_a);

    // Issue fresh v2 personal key for owner so Cases B & C test archive/private gates specifically.
    let pers3 = Uuid::new_v4();
    let mk_b = ModelVaultMasterKey::new("m-ref-v2", 2, MASTER_B).unwrap();
    let env_p3 = seal_v2(
        "syn-p3-7793",
        &ModelVaultBinding {
            installation_id: INST_ID.into(),
            purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
            credential_row_id: pers3,
            provider: "openai".into(),
            allowed_destination: "https://api.openai.com/v1".into(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Personal {
                workspace_id: ws,
                owner_member_id: owner,
            },
        },
        &mk_b,
    )
    .unwrap();
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, \
            issued_by, envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope) \
         VALUES ($1, $2, $3, 'openai', 'https://api.openai.com/v1', NULL, $4, $3, 2, 1, 2, 'm-ref-v2', $5)",
    )
    .bind(pers3)
    .bind(ws)
    .bind(owner)
    .bind(key_fingerprint("syn-p3-7793", MASTER_B))
    .bind(&env_p3.bytes)
    .execute(&su)
    .await
    .unwrap();

    // Case B: Channel archived before worker drain -> 0 calls, 0 new messages of any type.
    enqueue_mention_job(&su, ws, ch, owner, ag).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(ch)
        .execute(&su)
        .await
        .unwrap();
    let before_all_msgs_b: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(ch)
    .bind(ag)
    .fetch_one(&su)
    .await
    .unwrap();
    let stats_b = drain_jobs(&worker).await;
    let after_all_msgs_b: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(ch)
    .bind(ag)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(stats_b.claimed, 1);
    assert_eq!(stats_b.answered, 0);
    assert_eq!(
        provider.calls().len(),
        0,
        "archived channel must send 0 calls"
    );
    assert_eq!(after_all_msgs_b, before_all_msgs_b);

    // Case C: Channel converted to private and agent seat removed -> 0 calls, 0 new messages.
    let ch2 = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', 'ch-priv-7793')")
        .bind(ch2)
        .bind(ws)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch2)
        .bind(ws)
        .execute(&su)
        .await
        .unwrap();
    for m in [owner, ag] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(ch2)
        .bind(m)
        .execute(&su)
        .await
        .unwrap();
    }
    enqueue_mention_job(&su, ws, ch2, owner, ag).await;
    sqlx::query("UPDATE channel SET kind = 'private' WHERE id = $1")
        .bind(ch2)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("DELETE FROM membership WHERE channel_id = $1 AND member_id = $2")
        .bind(ch2)
        .bind(ag)
        .execute(&su)
        .await
        .unwrap();
    let stats_c = drain_jobs(&worker).await;
    let after_msgs_c: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(ch2)
    .bind(ag)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(stats_c.claimed, 1);
    assert_eq!(stats_c.answered, 0);
    assert_eq!(
        provider.calls().len(),
        0,
        "private conversion without seat must send 0 calls"
    );
    assert_eq!(after_msgs_c, 0);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL with migrations 001..303 and bootstrap_roles.sql"]
async fn slice4_isolated_restore_epoch_gate_and_queued_revoked_job_7793() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_vault_tables(&su).await;

    let tmp_dir =
        std::env::temp_dir().join(format!("momo-restore-7793-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let epoch_path = tmp_dir.join("epoch-ledger.json");

    // Initialize empty DB + external ledger together at epoch 0.
    let init_ledger = initialize_epoch_ledger_in_pg(&worker_pool, INST_ID, &epoch_path)
        .await
        .unwrap();
    assert_eq!(init_ledger.change_epoch, 0);

    let (ws, owner, _m2, ch) = seed_ws_and_humans(&su, "s4").await;
    let team_ag = seed_team_agent(&su, ws, owner, ch).await;
    let pers_ag = seed_personal_agent(&su, ws, owner, ch).await;

    // Seed v2 primary team key and active v2 personal key `k_revoke`.
    let mk = ModelVaultMasterKey::new("m-ref-v2", 2, MASTER_B).unwrap();
    let prim_id = Uuid::new_v4();
    let prim_env = seal_v2(
        "syn-s4-team-7793",
        &ModelVaultBinding {
            installation_id: INST_ID.into(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: prim_id,
            provider: "openai".into(),
            allowed_destination: "https://api.openai.com/v1".into(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        },
        &mk,
    )
    .unwrap();
    sqlx::query(
        "INSERT INTO provider_link \
           (id, credential_id, base_url, bearer_ciphertext, mode, provider_format, updated_by, \
            envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope) \
         VALUES (true, $1, 'https://api.openai.com/v1', NULL, 'external-hermes', 'openai', $2, \
                 2, 1, 2, 'm-ref-v2', $3)",
    )
    .bind(prim_id)
    .bind(owner)
    .bind(&prim_env.bytes)
    .execute(&su)
    .await
    .unwrap();

    // Existing installation must refuse re-initializing a blank ledger.
    assert!(matches!(
        initialize_epoch_ledger_in_pg(&worker_pool, INST_ID, &epoch_path).await,
        Err(EpochLedgerError::ExistingInstallationRefused)
    ));

    let k_revoke = Uuid::new_v4();
    let pers_env = seal_v2(
        "syn-s4-revk-7793",
        &ModelVaultBinding {
            installation_id: INST_ID.into(),
            purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
            credential_row_id: k_revoke,
            provider: "openai".into(),
            allowed_destination: "https://api.openai.com/v1".into(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Personal {
                workspace_id: ws,
                owner_member_id: owner,
            },
        },
        &mk,
    )
    .unwrap();
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, \
            issued_by, envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope) \
         VALUES ($1, $2, $3, 'openai', 'https://api.openai.com/v1', NULL, $4, $3, 2, 1, 2, 'm-ref-v2', $5)",
    )
    .bind(k_revoke)
    .bind(ws)
    .bind(owner)
    .bind(key_fingerprint("syn-s4-revk-7793", MASTER_B))
    .bind(&pers_env.bytes)
    .execute(&su)
    .await
    .unwrap();

    // Record revocation of k_revoke in BOTH external ledger and DB (epoch -> 1).
    let next_epoch = record_vault_revocation_epoch_in_pg(
        &worker_pool,
        &epoch_path,
        INST_ID,
        VaultRevocationEvent::PersonalKey(k_revoke),
    )
    .await
    .unwrap();
    assert_eq!(next_epoch, 1);

    // Simulate isolated DB restore to an older backup (epoch = 0, k_revoke still active in DB)
    // while external ledger still stands at epoch = 1 with k_revoke revoked.
    sqlx::query("DELETE FROM personal_provider_link WHERE id = $1")
        .bind(k_revoke)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, \
            issued_by, envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope) \
         VALUES ($1, $2, $3, 'openai', 'https://api.openai.com/v1', NULL, $4, $3, 2, 1, 2, 'm-ref-v2', $5)",
    )
    .bind(k_revoke)
    .bind(ws)
    .bind(owner)
    .bind(key_fingerprint("syn-s4-revk-7793", MASTER_B))
    .bind(&pers_env.bytes)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE model_vault_change_epoch SET change_epoch = 0, last_revocation_digest = $1 WHERE id = true",
    )
    .bind(init_ledger.revocation_digest())
    .execute(&su)
    .await
    .unwrap();

    // Queue a pending job for the revoked personal agent BEFORE reconciliation.
    enqueue_mention_job(&su, ws, ch, owner, pers_ag).await;

    // Gate MUST report DbEpochBehind and block ALL calls & diagnostics (0 outbound calls/probes).
    assert_eq!(
        verify_vault_epoch_gate_in_pg(&worker_pool, Some(INST_ID), &epoch_path).await,
        Err(VaultEpochBlocked::DbEpochBehind {
            db_epoch: 0,
            external_epoch: 1
        })
    );

    let v2_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.into()),
        master_key_ref: "m-ref-v2".into(),
        wrap_generation: 2,
    };
    let chat_provider = Arc::new(MockChatProvider::echo());
    let worker = build_worker(
        worker_pool.clone(),
        chat_provider.clone(),
        MASTER_B,
        v2_cfg.clone(),
        false,
        Some(epoch_path.clone()),
    );
    assert_eq!(
        worker.resolve_transport().await.endpoint.source,
        VAULT_CLOSED_SOURCE
    );

    let probe = Arc::new(CountingProbe {
        calls: AtomicUsize::new(0),
    });
    let door = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_B.into()),
        v2_cfg.clone(),
        Some(AUTH_7793.into()),
    )
    .with_legacy_read_enabled(false)
    .with_epoch_ledger_path(epoch_path.clone())
    .with_probe(ProbeDoorDeps::new(probe.clone(), ProviderConfig::default()));

    let (door_base, door_stop) = spawn_door(door).await;
    let probe_body = serde_json::to_vec(&ModelVaultProbeRequest {
        installation_id: INST_ID.into(),
        workspace_id: None,
        positions: vec![0],
        list: false,
    })
    .unwrap();
    let now = chrono::Utc::now().timestamp();
    let (probe_st_before, probe_val_before) = post_internal_signed(
        &door_base,
        MODEL_VAULT_PROBE_PATH,
        probe_body.clone(),
        now,
        now + 60,
        "nonce-probe-before-7793",
    )
    .await;
    assert_eq!(probe_st_before, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        probe_val_before["code"],
        json!("model_vault_restore_sync_required")
    );
    assert_eq!(probe.calls.load(Ordering::SeqCst), 0);
    assert_eq!(chat_provider.calls().len(), 0);

    // Reconcile restored DB against external epoch & revocation ledger.
    let reconciled = reconcile_restored_vault_in_pg(
        &worker_pool,
        INST_ID,
        &epoch_path,
        "local",
        false,
        &EgressPolicy::default(),
    )
    .await
    .unwrap();
    assert_eq!(reconciled.aligned_epoch, 1);
    assert_eq!(reconciled.personal_revocations_applied, 1);
    assert!(
        verify_vault_epoch_gate_in_pg(&worker_pool, Some(INST_ID), &epoch_path)
            .await
            .is_ok()
    );

    // After reconciliation: diagnostic probe works AND active team agent answers,
    // while the ALREADY-QUEUED job for the revoked personal key still makes 0 calls!
    let now_after = chrono::Utc::now().timestamp();
    let (probe_st_after, _) = post_internal_signed(
        &door_base,
        MODEL_VAULT_PROBE_PATH,
        probe_body,
        now_after,
        now_after + 60,
        "nonce-probe-after-7793",
    )
    .await;
    let _ = door_stop.send(());
    assert_eq!(probe_st_after, StatusCode::OK);
    assert_eq!(probe.calls.load(Ordering::SeqCst), 1);

    enqueue_mention_job(&su, ws, ch, owner, team_ag).await;
    let drain_stats = drain_jobs(&worker).await;
    assert_eq!(drain_stats.claimed, 2);
    assert_eq!(drain_stats.answered, 1);
    let bearers: Vec<String> = chat_provider
        .calls()
        .into_iter()
        .map(|c| c.bearer)
        .collect();
    assert!(
        bearers.contains(&"syn-s4-team-7793".to_string()),
        "active team key must resume after reconciliation"
    );
    assert!(
        !bearers.contains(&"syn-s4-revk-7793".to_string()),
        "revoked personal key must never dispatch queued job even after reconciliation"
    );

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL with migrations 001..303 and bootstrap_roles.sql"]
async fn slice5_failover_cutoff_operator_env_pin_and_http_epoch_ledger_7793() {
    use momo_agent_worker::config::LiveKeyFailoverMeta;
    use momo_agent_worker::provider::{
        ChatCompletion, ChatProvider, ChatRequest, ProviderEndpoint, ProviderError,
    };
    use momo_provider_probe::{HttpModelVaultSealClient, DEFAULT_VAULT_SEAL_TIMEOUT};
    use momo_server::config::SettingsConfig;
    use momo_server::{build_app, AppState};
    use momo_settings::{upsert_agent_pin, BillingOrg, ExternalVaultEpochLedger, PinKind};

    struct RejectPrimaryEchoBackup {
        calls: std::sync::Mutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl ChatProvider for RejectPrimaryEchoBackup {
        async fn complete(
            &self,
            endpoint: &ProviderEndpoint,
            _request: &ChatRequest,
        ) -> Result<ChatCompletion, ProviderError> {
            self.calls.lock().unwrap().push(endpoint.bearer.clone());
            if endpoint.bearer == "syn-s5-v2-primary-7793" {
                return Err(ProviderError::HttpStatus(
                    402,
                    r#"{"error":{"code":"insufficient_quota","message":"insufficient balance"}}"#
                        .into(),
                ));
            }
            Ok(ChatCompletion {
                text: "ok".to_string(),
                usage: Default::default(),
                tool_calls: vec![],
                web_search_requests: 0,
            })
        }
    }

    const HTTP_AUTH_7793: &str = "a-7793-internal-http-auth-key-32bytes-minimum-ok";
    const JWT_SECRET_7793: &str = "momo-reseal-slice5-jwt-signing-secret-7793";

    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_vault_tables(&su).await;

    let tmp_dir =
        std::env::temp_dir().join(format!("momo-slice5-7793-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let epoch_path = tmp_dir.join("epoch-ledger.json");
    let init_ledger = initialize_epoch_ledger_in_pg(&worker_pool, INST_ID, &epoch_path)
        .await
        .unwrap();
    assert_eq!(init_ledger.change_epoch, 0);

    let (ws, owner, _m2, ch) = seed_ws_and_humans(&su, "s5").await;
    let owner_email = format!("s5-owner-{}@test.invalid", &owner.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified) \
         VALUES ($1, $2, $3, true)",
    )
    .bind(owner)
    .bind(ws)
    .bind(&owner_email)
    .execute(&su)
    .await
    .unwrap();
    let token = momo_auth::sign_access(owner, ws, &[], JWT_SECRET_7793)
        .unwrap()
        .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), ARRAY[]::text[], 's5-session')",
    )
    .bind(ws)
    .bind(owner)
    .bind(&token)
    .execute(&su)
    .await
    .unwrap();

    // --- High-3: HTTP seal / replace / revoke / delete advance DB + external epoch ledger ---
    let v2_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.into()),
        master_key_ref: "m-ref-v2".into(),
        wrap_generation: 2,
    };
    let door_state = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_B.into()),
        v2_cfg.clone(),
        Some(HTTP_AUTH_7793.into()),
    )
    .with_legacy_read_enabled(false)
    .with_epoch_ledger_path(epoch_path.clone());
    let seal_counter = door_state.seal_counter();
    let (door_base, door_stop) = spawn_door(door_state).await;
    let sealer = Arc::new(
        HttpModelVaultSealClient::new(
            &door_base,
            INST_ID,
            HTTP_AUTH_7793,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .unwrap(),
    );
    let api_state = AppState::new(
        app_pool,
        JWT_SECRET_7793.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_settings(SettingsConfig {
        env_provider: ProviderConfig::default(),
        platform_admin_emails: vec![owner_email.clone()],
        environment: "local".to_string(),
    })
    .with_model_vault(v2_cfg.clone())
    .with_model_vault_sealer(sealer);
    let api_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_base = format!("http://{api_addr}");
    tokio::spawn(async move {
        let _ = axum::serve(api_listener, build_app(api_state)).await;
    });

    let http = reqwest::Client::new();
    let assert_epoch = |expected: u64| {
        let path = epoch_path.clone();
        let pool = worker_pool.clone();
        async move {
            let status = verify_vault_epoch_gate_in_pg(&pool, Some(INST_ID), &path)
                .await
                .expect("epoch gate must stay aligned after HTTP mutation");
            assert_eq!(status.change_epoch, expected);
            let ledger = ExternalVaultEpochLedger::load(&path).unwrap();
            assert_eq!(ledger.change_epoch, expected);
            assert!(ledger.pending_epoch.is_none());
            ledger
        }
    };

    // 1. PUT /v1/provider/link (new primary) -> epoch 1
    let r = http
        .put(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": "sk-s5-primary-1-7793",
            "format": "openai"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let p1_id: Uuid = sqlx::query_scalar("SELECT credential_id FROM provider_link WHERE id = true")
        .fetch_one(&su)
        .await
        .unwrap();
    assert_epoch(1).await;

    // 2. PUT /v1/provider/link (replace primary) -> epoch 2 + old p1_id recorded as revoked
    let r = http
        .put(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": "sk-s5-primary-2-7793",
            "format": "openai"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let p2_id: Uuid = sqlx::query_scalar("SELECT credential_id FROM provider_link WHERE id = true")
        .fetch_one(&su)
        .await
        .unwrap();
    assert_ne!(p1_id, p2_id);
    let l2 = assert_epoch(2).await;
    assert!(l2.revoked_primary_credential_ids.contains(&p1_id));

    // 3. PUT /v1/provider/link/chain (add 2 hops) -> epoch 3
    let r = http
        .put(format!("{api_base}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&json!({
            "entries": [
                {"position": 1, "baseUrl": "https://api.openai.com/v1", "bearer": "sk-s5-hop1-7793", "mode": "external-hermes", "enabled": true},
                {"position": 2, "baseUrl": "https://api.anthropic.com/v1", "bearer": "sk-s5-hop2-7793", "mode": "external-hermes", "enabled": true}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let chain_ids_before: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM provider_link_chain ORDER BY position ASC")
            .fetch_all(&su)
            .await
            .unwrap();
    assert_eq!(chain_ids_before.len(), 2);
    assert_epoch(3).await;

    // 4. PUT /v1/provider/link/chain (keep hop 1, drop hop 2) -> epoch 4 + hop2 recorded revoked
    let r = http
        .put(format!("{api_base}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .json(&json!({
            "entries": [
                {"position": 1, "baseUrl": "https://api.openai.com/v1", "mode": "external-hermes", "enabled": true}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let l4 = assert_epoch(4).await;
    assert!(l4.revoked_chain_entry_ids.contains(&chain_ids_before[1]));
    assert!(!l4.revoked_chain_entry_ids.contains(&chain_ids_before[0]));

    // 5. POST /personal-keys (issue k1) -> epoch 5
    let r = http
        .post(format!("{api_base}/v1/workspaces/{ws}/personal-keys"))
        .bearer_auth(&token)
        .json(&json!({
            "ownerMemberId": owner,
            "format": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": "sk-s5-pers1-7793"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::CREATED);
    let k1_json: Value = r.json().await.unwrap();
    let k1_id: Uuid = k1_json["id"].as_str().unwrap().parse().unwrap();
    assert_epoch(5).await;

    // 6. POST /personal-keys with replaceLinkId=k1_id -> epoch 6 + k1_id recorded revoked
    let r = http
        .post(format!("{api_base}/v1/workspaces/{ws}/personal-keys"))
        .bearer_auth(&token)
        .json(&json!({
            "ownerMemberId": owner,
            "format": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": "sk-s5-pers2-7793",
            "replaceLinkId": k1_id
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::CREATED);
    let k2_json: Value = r.json().await.unwrap();
    let k2_id: Uuid = k2_json["id"].as_str().unwrap().parse().unwrap();
    let l6 = assert_epoch(6).await;
    assert!(l6.revoked_personal_link_ids.contains(&k1_id));

    // 7. POST /personal-keys/{k2_id}/revoke -> epoch 7 + k2_id recorded; repeat revoke stays epoch 7
    let r = http
        .post(format!(
            "{api_base}/v1/workspaces/{ws}/personal-keys/{k2_id}/revoke"
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let l7 = assert_epoch(7).await;
    assert!(l7.revoked_personal_link_ids.contains(&k2_id));
    let r_dup = http
        .post(format!(
            "{api_base}/v1/workspaces/{ws}/personal-keys/{k2_id}/revoke"
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r_dup.status(), StatusCode::OK);
    assert_epoch(7).await;

    // 8. DELETE /v1/provider/link -> epoch 8 + p2_id recorded revoked
    let r = http
        .delete(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let l8 = assert_epoch(8).await;
    assert!(l8.revoked_primary_credential_ids.contains(&p2_id));

    // 9. DELETE /v1/provider/link/chain -> epoch 9 + remaining hop1 recorded revoked
    let r = http
        .delete(format!("{api_base}/v1/provider/link/chain"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let l9 = assert_epoch(9).await;
    assert!(l9.revoked_chain_entry_ids.contains(&chain_ids_before[0]));

    // 10. Concurrent record_vault_revocation_epoch_in_pg: 0 lost revocations, epoch -> 11
    let (conc_id1, conc_id2) = (Uuid::new_v4(), Uuid::new_v4());
    let (e1, e2) = tokio::join!(
        record_vault_revocation_epoch_in_pg(
            &worker_pool,
            &epoch_path,
            INST_ID,
            VaultRevocationEvent::PersonalKey(conc_id1),
        ),
        record_vault_revocation_epoch_in_pg(
            &worker_pool,
            &epoch_path,
            INST_ID,
            VaultRevocationEvent::PersonalKey(conc_id2),
        ),
    );
    let (e1, e2) = (e1.unwrap(), e2.unwrap());
    assert_ne!(e1, e2);
    assert_eq!(e1.max(e2), 11);
    let l11 = assert_epoch(11).await;
    assert!(l11.revoked_personal_link_ids.contains(&conc_id1));
    assert!(l11.revoked_personal_link_ids.contains(&conc_id2));

    // 11. Simulate stale DB restore (epoch = 0) -> handle_seal blocks ALL writes with 0 seals!
    sqlx::query(
        "UPDATE model_vault_change_epoch SET change_epoch = 0, last_revocation_digest = $1 WHERE id = true",
    )
    .bind(init_ledger.revocation_digest())
    .execute(&su)
    .await
    .unwrap();
    let seals_before = seal_counter.load(Ordering::SeqCst);
    for (method, path, body) in [
        (
            reqwest::Method::PUT,
            format!("{api_base}/v1/provider/link"),
            json!({"baseUrl": "https://api.openai.com/v1", "bearer": "sk-s5-blocked-p-7793", "format": "openai"}),
        ),
        (
            reqwest::Method::PUT,
            format!("{api_base}/v1/provider/link/chain"),
            json!({"entries": [{"position": 1, "baseUrl": "https://api.openai.com/v1", "bearer": "sk-s5-blocked-c-7793", "mode": "external-hermes", "enabled": true}]}),
        ),
        (
            reqwest::Method::POST,
            format!("{api_base}/v1/workspaces/{ws}/personal-keys"),
            json!({"ownerMemberId": owner, "format": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-s5-blocked-k-7793"}),
        ),
    ] {
        let resp = http
            .request(method, path)
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        let v: Value = resp.json().await.unwrap();
        assert_eq!(
            v["error"]["code"],
            json!("model_vault_restore_sync_required")
        );
    }
    assert_eq!(
        seal_counter.load(Ordering::SeqCst),
        seals_before,
        "handle_seal must perform 0 seals when DB restore sync is required"
    );
    let _ = door_stop.send(());

    // --- High-2: PinKind::OperatorEnv pinned agent blocked before restore sync (0 calls) ---
    let op_pin_ag = seed_team_agent(&su, ws, owner, ch).await;
    {
        let mut conn = su.acquire().await.unwrap();
        upsert_agent_pin(
            &mut conn,
            ws,
            op_pin_ag,
            PinKind::OperatorEnv,
            None,
            None,
            owner,
        )
        .await
        .unwrap();
    }
    let op_provider = Arc::new(MockChatProvider::echo());
    let mut op_cfg = WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
    op_cfg.provider_link_master_key = Some(MASTER_B.into());
    op_cfg.model_vault = v2_cfg.clone();
    op_cfg.model_vault_legacy_read_enabled = false;
    op_cfg.model_vault_epoch_ledger_path = Some(epoch_path.clone());
    op_cfg.provider = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: "https://operator-env.example.com/v1".into(),
        bearer: "sk-s5-operator-env-7793".into(),
        allow_local_loopback: true,
    };
    let op_worker = AgentWorker::new(worker_pool.clone(), op_provider.clone(), op_cfg);

    enqueue_mention_job(&su, ws, ch, owner, op_pin_ag).await;
    let stats_blocked = drain_jobs(&op_worker).await;
    assert_eq!(stats_blocked.claimed, 1);
    assert_eq!(stats_blocked.answered, 0);
    assert_eq!(
        op_provider.calls().len(),
        0,
        "OperatorEnv pinned agent must send 0 outbound calls before restore reconciliation"
    );

    // Reconcile restored DB -> OperatorEnv pinned agent resumes.
    reconcile_restored_vault_in_pg(
        &worker_pool,
        INST_ID,
        &epoch_path,
        "local",
        false,
        &EgressPolicy::default(),
    )
    .await
    .unwrap();
    enqueue_mention_job(&su, ws, ch, owner, op_pin_ag).await;
    let stats_resumed = drain_jobs(&op_worker).await;
    assert_eq!(stats_resumed.claimed, 1);
    assert_eq!(stats_resumed.answered, 1);
    assert_eq!(op_provider.calls().len(), 1);

    // --- High-1: OORT_LIVE_KEY_FAILOVER_ENABLED=true + MODEL_VAULT_LEGACY_READ_ENABLED=false ---
    // Seed v2 primary + legacy format 1 backup hop (downgrade attack) -> 0 calls on legacy backup!
    let mk = ModelVaultMasterKey::new("m-ref-v2", 2, MASTER_B).unwrap();
    let v2_prim_id = Uuid::new_v4();
    let v2_prim_env = seal_v2(
        "syn-s5-v2-primary-7793",
        &ModelVaultBinding {
            installation_id: INST_ID.into(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: v2_prim_id,
            provider: "openai".into(),
            allowed_destination: "https://api.openai.com/v1".into(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        },
        &mk,
    )
    .unwrap();
    sqlx::query(
        "INSERT INTO provider_link \
           (id, credential_id, base_url, bearer_ciphertext, mode, provider_format, updated_by, \
            envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope) \
         VALUES (true, $1, 'https://api.openai.com/v1', NULL, 'external-hermes', 'openai', $2, \
                 2, 1, 2, 'm-ref-v2', $3)",
    )
    .bind(v2_prim_id)
    .bind(owner)
    .bind(&v2_prim_env.bytes)
    .execute(&su)
    .await
    .unwrap();
    let legacy_hop_id = Uuid::new_v4();
    let legacy_hop_ct = seal_bearer("syn-s5-legacy-hop-7793", MASTER_B).unwrap();
    sqlx::query(
        "INSERT INTO provider_link_chain \
           (id, position, base_url, bearer_ciphertext, mode, enabled, updated_by, envelope_format) \
         VALUES ($1, 1, 'https://api.openai.com/v1', $2, 'external-hermes', true, $3, 1)",
    )
    .bind(legacy_hop_id)
    .bind(&legacy_hop_ct)
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO model_pricing \
           (workspace_id, model, currency, input_micro_usd_per_token, \
            output_micro_usd_per_token, cache_read_micro_usd_per_token, effective_from) \
         VALUES ($1, 'syn-m1', 'USD', 1, 1, 1, now() - interval '120 days')",
    )
    .bind(ws)
    .execute(&su)
    .await
    .unwrap();

    let failover_provider = Arc::new(RejectPrimaryEchoBackup {
        calls: std::sync::Mutex::new(Vec::new()),
    });
    let mut fo_cfg = WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
    fo_cfg.provider_link_master_key = Some(MASTER_B.into());
    fo_cfg.model_vault = v2_cfg;
    fo_cfg.model_vault_legacy_read_enabled = false;
    fo_cfg.model_vault_epoch_ledger_path = Some(epoch_path.clone());
    fo_cfg.live_key_failover_enabled = true;
    fo_cfg.live_key_failover_meta.insert(
        v2_prim_id,
        LiveKeyFailoverMeta {
            billing_org: BillingOrg::Known("org-primary".to_string()),
            prior_consent_granted: true,
            ..LiveKeyFailoverMeta::default()
        },
    );
    fo_cfg.live_key_failover_meta.insert(
        legacy_hop_id,
        LiveKeyFailoverMeta {
            billing_org: BillingOrg::Known("org-backup".to_string()),
            prior_consent_granted: true,
            ..LiveKeyFailoverMeta::default()
        },
    );
    let fo_worker = AgentWorker::new(worker_pool.clone(), failover_provider.clone(), fo_cfg);
    let fo_team_ag = seed_team_agent(&su, ws, owner, ch).await;
    enqueue_mention_job(&su, ws, ch, owner, fo_team_ag).await;
    let fo_stats = drain_jobs(&fo_worker).await;
    assert_eq!(fo_stats.claimed, 1);
    assert_eq!(fo_stats.answered, 0);
    let fo_bearers = failover_provider.calls.lock().unwrap().clone();
    assert_eq!(
        fo_bearers,
        vec!["syn-s5-v2-primary-7793".to_string()],
        "legacy format 1 backup key must receive 0 calls when MODEL_VAULT_LEGACY_READ_ENABLED=false"
    );

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL with migrations 001..307 and bootstrap_roles.sql"]
async fn slice6_workspace_team_key_epoch_ledger_restore_and_issuance_7852() {
    use momo_agent_worker::WorkspaceTeamTransport;
    use momo_provider_probe::{HttpModelVaultSealClient, DEFAULT_VAULT_SEAL_TIMEOUT};
    use momo_server::config::SettingsConfig;
    use momo_server::{build_app, AppState};
    use momo_settings::{
        ExternalVaultEpochLedger, KeyUsagePurpose, RevokedWorkspaceTeamKey,
        WORKSPACE_TEAM_KEY_SOURCE,
    };

    const HTTP_AUTH_7852: &str = "a-7852-internal-door-value-32bytes-ok";
    const JWT_SIGN_7852: &str = "momo-reseal-slice6-jwt-sign-val-7852";
    const SAMPLE_WS_VAL_A: &str = "oort-ws-7852-sample-a-1111";
    const SAMPLE_WS_VAL_B: &str = "oort-ws-7852-sample-b-2222";

    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    clear_vault_tables(&su).await;

    let tmp_dir =
        std::env::temp_dir().join(format!("momo-slice6-7852-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let epoch_path = tmp_dir.join("epoch-ledger.json");

    let init_ledger = initialize_epoch_ledger_in_pg(&worker_pool, INST_ID, &epoch_path)
        .await
        .expect("initialize empty epoch ledger");
    assert_eq!(init_ledger.change_epoch, 0);
    assert!(init_ledger.revoked_workspace_team_keys.is_empty());

    let (ws, owner, _member, ch) = seed_ws_and_humans(&su, "s6").await;
    let owner_email = format!("s6-owner-{}@test.invalid", &owner.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified) \
         VALUES ($1, $2, $3, true)",
    )
    .bind(owner)
    .bind(ws)
    .bind(&owner_email)
    .execute(&su)
    .await
    .unwrap();
    let owner_jwt = momo_auth::sign_access(owner, ws, &[], JWT_SIGN_7852)
        .unwrap()
        .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), ARRAY[]::text[], 's6-owner')",
    )
    .bind(ws)
    .bind(owner)
    .bind(&owner_jwt)
    .execute(&su)
    .await
    .unwrap();

    // Seed a guest member in the same workspace to confirm guest calls remain rejected (0 bumps).
    let guest = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', 'guest', $3)",
    )
    .bind(guest)
    .bind(ws)
    .bind(format!("gu{}", &guest.simple().to_string()[..10]))
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'guest'::membership_role)",
    )
    .bind(ws)
    .bind(guest)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified) \
         VALUES ($1, $2, $3, true)",
    )
    .bind(guest)
    .bind(ws)
    .bind(format!(
        "s6-guest-{}@test.invalid",
        &guest.simple().to_string()[..8]
    ))
    .execute(&su)
    .await
    .unwrap();
    let guest_jwt = momo_auth::sign_access(guest, ws, &[], JWT_SIGN_7852)
        .unwrap()
        .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), ARRAY[]::text[], 's6-guest')",
    )
    .bind(ws)
    .bind(guest)
    .bind(&guest_jwt)
    .execute(&su)
    .await
    .unwrap();

    // Seed a second workspace without workspace team keys to verify default issuance=false
    // preserves the existing installation-key path unchanged (AC3).
    let (ws_install, owner_install, _m_install, ch_install) = seed_ws_and_humans(&su, "s6i").await;
    let install_team_ag = seed_team_agent(&su, ws_install, owner_install, ch_install).await;
    let team_ag = seed_team_agent(&su, ws, owner, ch).await;

    let v2_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.into()),
        master_key_ref: "m-ref-v2".into(),
        wrap_generation: 2,
    };
    let door_state = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_B.into()),
        v2_cfg.clone(),
        Some(HTTP_AUTH_7852.into()),
    )
    .with_legacy_read_enabled(false)
    .with_epoch_ledger_path(epoch_path.clone());
    let (door_base, door_stop) = spawn_door(door_state).await;
    let sealer = Arc::new(
        HttpModelVaultSealClient::new(
            &door_base,
            INST_ID,
            HTTP_AUTH_7852,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .unwrap(),
    );
    let api_state = AppState::new(
        app_pool,
        JWT_SIGN_7852.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_settings(SettingsConfig {
        env_provider: ProviderConfig::default(),
        platform_admin_emails: vec![owner_email.clone()],
        environment: "local".to_string(),
    })
    .with_model_vault(v2_cfg.clone())
    .with_model_vault_sealer(sealer);
    let api_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_base = format!("http://{api_addr}");
    tokio::spawn(async move {
        let _ = axum::serve(api_listener, build_app(api_state)).await;
    });

    let http = reqwest::Client::new();
    let ws_keys_url = format!("{api_base}/v1/workspaces/{ws}/team-keys");

    let assert_epoch = |expected: u64| {
        let path = epoch_path.clone();
        let pool = worker_pool.clone();
        async move {
            let status = verify_vault_epoch_gate_in_pg(&pool, Some(INST_ID), &path)
                .await
                .expect("epoch gate must stay aligned");
            assert_eq!(status.change_epoch, expected);
            let ledger = ExternalVaultEpochLedger::load(&path).unwrap();
            assert_eq!(ledger.change_epoch, expected);
            assert!(ledger.pending_epoch.is_none());
            ledger
        }
    };

    // Seed an installation primary key via HTTP PUT -> epoch 1 (used for AC3 fallback check).
    let put_install = http
        .put(format!("{api_base}/v1/provider/link"))
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": "oort-inst-7852-val-0000",
            "format": "openai"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_install.status(), StatusCode::OK);
    assert_epoch(1).await;

    // Guest registration must be rejected with 403 and 0 epoch bump (AC4).
    let guest_create = http
        .post(&ws_keys_url)
        .bearer_auth(&guest_jwt)
        .json(&json!({
            "slotKind": "primary",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "billingOrg": "org-s6",
            "apiKey": SAMPLE_WS_VAL_A
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(guest_create.status(), StatusCode::FORBIDDEN);
    assert_epoch(1).await;

    // AC1: POST /v1/workspaces/{ws}/team-keys advances DB + external epoch (1 -> 2).
    let idem_a = format!("idem-7852-{}", Uuid::new_v4().simple());
    let create_body = json!({
        "slotKind": "primary",
        "provider": "openai",
        "baseUrl": "https://api.openai.com/v1",
        "billingOrg": "org-s6",
        "apiKey": SAMPLE_WS_VAL_A
    });
    let r_create = http
        .post(&ws_keys_url)
        .bearer_auth(&owner_jwt)
        .header("idempotency-key", &idem_a)
        .json(&create_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r_create.status(), StatusCode::CREATED);
    let created_json: Value = r_create.json().await.unwrap();
    let key_a_id = Uuid::parse_str(created_json["id"].as_str().unwrap()).unwrap();
    let ledger_after_create = assert_epoch(2).await;
    assert!(ledger_after_create.revoked_workspace_team_keys.is_empty());

    // AC4: Idempotent replay returns 200 with the same key ID and 0 extra epoch bumps.
    let r_replay = http
        .post(&ws_keys_url)
        .bearer_auth(&owner_jwt)
        .header("idempotency-key", &idem_a)
        .json(&create_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r_replay.status(), StatusCode::OK);
    let replay_json: Value = r_replay.json().await.unwrap();
    assert_eq!(replay_json["id"], json!(key_a_id.to_string()));
    assert_epoch(2).await;

    // Blank ledger initialization must be refused once keys exist.
    assert!(matches!(
        initialize_epoch_ledger_in_pg(&worker_pool, INST_ID, &epoch_path).await,
        Err(EpochLedgerError::ExistingInstallationRefused)
    ));

    // AC3: With default issuance=false, workspace with team keys is blocked (0 sends),
    // while workspace without team keys still uses the installation key unchanged.
    let provider_off = Arc::new(MockChatProvider::echo());
    let mut cfg_off = WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
    cfg_off.provider_link_master_key = Some(MASTER_B.into());
    cfg_off.model_vault = v2_cfg.clone();
    cfg_off.model_vault_legacy_read_enabled = false;
    cfg_off.model_vault_epoch_ledger_path = Some(epoch_path.clone());
    assert!(
        !cfg_off.model_key_issuance_enabled,
        "issuance switch must default to false"
    );
    let worker_off = AgentWorker::new(worker_pool.clone(), provider_off.clone(), cfg_off);
    assert!(matches!(
        worker_off
            .resolve_workspace_team_transport_for_purpose(
                ws,
                KeyUsagePurpose::TeamAgentReply,
                Some("syn-m1")
            )
            .await,
        WorkspaceTeamTransport::Blocked("model_key_issuance_disabled")
    ));
    enqueue_mention_job(&su, ws, ch, owner, team_ag).await;
    enqueue_mention_job(&su, ws_install, ch_install, owner_install, install_team_ag).await;
    let stats_off = drain_jobs(&worker_off).await;
    assert_eq!(stats_off.claimed, 2);
    assert_eq!(stats_off.answered, 1);
    let off_bearers: Vec<String> = provider_off.calls().into_iter().map(|c| c.bearer).collect();
    assert_eq!(
        off_bearers,
        vec!["oort-inst-7852-val-0000".to_string()],
        "issuance=false must send 0 workspace team calls and keep installation key path"
    );

    // Positive control with issuance=true: workspace team key is selected and answers.
    let provider_on = Arc::new(MockChatProvider::echo());
    let mut cfg_on = WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
    cfg_on.provider_link_master_key = Some(MASTER_B.into());
    cfg_on.model_vault = v2_cfg.clone();
    cfg_on.model_vault_legacy_read_enabled = false;
    cfg_on.model_vault_epoch_ledger_path = Some(epoch_path.clone());
    cfg_on.model_key_issuance_enabled = true;
    let worker_on = AgentWorker::new(worker_pool.clone(), provider_on.clone(), cfg_on.clone());
    let selected = worker_on
        .resolve_workspace_team_transport_for_purpose(
            ws,
            KeyUsagePurpose::TeamAgentReply,
            Some("syn-m1"),
        )
        .await;
    match selected {
        WorkspaceTeamTransport::Selected(t) => {
            assert_eq!(t.endpoint.source, WORKSPACE_TEAM_KEY_SOURCE);
            assert_eq!(t.endpoint.bearer, SAMPLE_WS_VAL_A);
        }
        WorkspaceTeamTransport::Blocked(reason) => {
            panic!("expected workspace team key selected, got Blocked({reason})")
        }
        WorkspaceTeamTransport::NoWorkspaceKeys => {
            panic!("expected workspace team key selected, got NoWorkspaceKeys")
        }
        WorkspaceTeamTransport::ReadFailed(reason) => {
            panic!("expected workspace team key selected, got ReadFailed({reason})")
        }
    }
    enqueue_mention_job(&su, ws, ch, owner, team_ag).await;
    let stats_on = drain_jobs(&worker_on).await;
    assert_eq!(stats_on.answered, 1);
    assert_eq!(provider_on.calls().len(), 1);
    assert_eq!(provider_on.calls()[0].bearer, SAMPLE_WS_VAL_A);

    // Snapshot the pre-revocation sealed_envelope so we can simulate an isolated DB backup
    // restore to epoch 2 right after revoking key_a_id.
    let saved_envelope: Vec<u8> =
        sqlx::query_scalar("SELECT sealed_envelope FROM workspace_provider_link WHERE id = $1")
            .bind(key_a_id)
            .fetch_one(&su)
            .await
            .unwrap();
    let pre_revoke_digest = ledger_after_create.revocation_digest();

    // Guest revoke must be refused with 403 and 0 epoch bump (AC4).
    let revoke_a_url = format!("{ws_keys_url}/{key_a_id}/revoke");
    let guest_revoke = http
        .post(&revoke_a_url)
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(guest_revoke.status(), StatusCode::FORBIDDEN);
    assert_epoch(2).await;

    // AC1: POST /v1/workspaces/{ws}/team-keys/{key_id}/revoke advances epoch (2 -> 3)
    // and records RevokedWorkspaceTeamKey { workspace_id, key_id } in the external ledger.
    let r_revoke = http
        .post(&revoke_a_url)
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(r_revoke.status(), StatusCode::OK);
    let revoked_json: Value = r_revoke.json().await.unwrap();
    assert_eq!(revoked_json["status"], json!("revoked"));
    let ledger_after_revoke = assert_epoch(3).await;
    assert!(
        ledger_after_revoke
            .revoked_workspace_team_keys
            .contains(&RevokedWorkspaceTeamKey {
                workspace_id: ws,
                key_id: key_a_id,
            }),
        "external epoch ledger must record revoked workspace team key"
    );
    assert_ne!(
        ledger_after_revoke.revocation_digest(),
        pre_revoke_digest,
        "revocation digest must change after workspace team key revocation"
    );

    // AC4: Second identical revoke returns 200 idempotently with 0 extra epoch bumps & 1 audit row.
    let r_revoke_again = http
        .post(&revoke_a_url)
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(r_revoke_again.status(), StatusCode::OK);
    assert_epoch(3).await;
    let revoke_audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'workspace_team_key.revoked' AND target_id = $2",
    )
    .bind(ws)
    .bind(key_a_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(revoke_audit_count, 1);

    // AC2: Simulate DB restore to older backup (epoch = 2, pre-revocation digest, and key_a_id
    // back as active with revoked_at IS NULL, enabled = true) while external ledger stays at 3!
    sqlx::query("DELETE FROM workspace_provider_link WHERE id = $1")
        .bind(key_a_id)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO workspace_provider_link ( \
            id, workspace_id, slot_kind, position, provider, provider_format, \
            base_url, is_direct_url, billing_org, allowed_models, pricing_version, \
            key_source, use_team_agent_reply, use_automated_work, use_voice_transcription, \
            enabled, envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope, bearer_kind, bearer_last4, bearer_unsafe, \
            revision, idempotency_key, created_by, updated_by \
         ) VALUES ( \
            $1, $2, 'primary', 0, 'openai', 'openai', \
            'https://api.openai.com/v1', false, 'org-s6', '{}'::text[], NULL, \
            'workspace_team', true, true, true, \
            true, 2, 1, 2, 'm-ref-v2', $3, 'bearer', '1111', false, \
            1, $4, $5, $5 \
         )",
    )
    .bind(key_a_id)
    .bind(ws)
    .bind(&saved_envelope)
    .bind(&idem_a)
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE model_vault_change_epoch \
            SET change_epoch = 2, last_revocation_digest = $1 \
          WHERE id = true",
    )
    .bind(&pre_revoke_digest)
    .execute(&su)
    .await
    .unwrap();

    // Restore gate MUST detect DbEpochBehind and block reads, reverification, and outbound sends!
    assert_eq!(
        verify_vault_epoch_gate_in_pg(&worker_pool, Some(INST_ID), &epoch_path).await,
        Err(VaultEpochBlocked::DbEpochBehind {
            db_epoch: 2,
            external_epoch: 3,
        })
    );
    let provider_restored = Arc::new(MockChatProvider::echo());
    let worker_restored = AgentWorker::new(
        worker_pool.clone(),
        provider_restored.clone(),
        cfg_on.clone(),
    );
    assert!(matches!(
        worker_restored
            .resolve_workspace_team_transport_for_purpose(
                ws,
                KeyUsagePurpose::TeamAgentReply,
                Some("syn-m1"),
            )
            .await,
        WorkspaceTeamTransport::Blocked("vault_restore_sync_required")
    ));
    assert!(matches!(
        worker_restored
            .reverify_workspace_team_key_before_send(
                ws,
                Some(key_a_id),
                KeyUsagePurpose::TeamAgentReply,
                "syn-m1",
            )
            .await,
        WorkspaceTeamTransport::Blocked("vault_restore_sync_required")
    ));
    enqueue_mention_job(&su, ws, ch, owner, team_ag).await;
    let stats_blocked = drain_jobs(&worker_restored).await;
    assert_eq!(stats_blocked.answered, 0);
    assert_eq!(
        provider_restored.calls().len(),
        0,
        "restored DB behind external epoch must make 0 outbound calls"
    );

    // Even if DB epoch & digest are tampered to match epoch 3 without re-revoking the row,
    // `count_unapplied_revocations_in_conn` MUST catch the active revoked workspace team key!
    sqlx::query(
        "UPDATE model_vault_change_epoch \
            SET change_epoch = 3, last_revocation_digest = $1 \
          WHERE id = true",
    )
    .bind(ledger_after_revoke.revocation_digest())
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(
        verify_vault_epoch_gate_in_pg(&worker_pool, Some(INST_ID), &epoch_path).await,
        Err(VaultEpochBlocked::UnappliedRevocations { count: 1 })
    );
    assert!(matches!(
        worker_restored
            .resolve_workspace_team_transport_for_purpose(
                ws,
                KeyUsagePurpose::TeamAgentReply,
                Some("syn-m1"),
            )
            .await,
        WorkspaceTeamTransport::Blocked("vault_restore_sync_required")
    ));

    // Reconcile restored DB -> re-applies workspace team key revocation under FORCE RLS!
    let reconciled = reconcile_restored_vault_in_pg(
        &worker_pool,
        INST_ID,
        &epoch_path,
        "local",
        false,
        &EgressPolicy::default(),
    )
    .await
    .expect("reconcile restored vault");
    assert_eq!(reconciled.aligned_epoch, 3);
    assert_eq!(reconciled.workspace_team_revocations_applied, 1);
    assert_epoch(3).await;

    let (revoked_ts_opt, enabled_after): (Option<chrono::DateTime<chrono::Utc>>, bool) =
        sqlx::query_as("SELECT revoked_at, enabled FROM workspace_provider_link WHERE id = $1")
            .bind(key_a_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(revoked_ts_opt.is_some(), "reconcile must set revoked_at");
    assert!(!enabled_after, "reconcile must set enabled = false");

    // After reconciliation, the revoked key stays blocked (0 sends)...
    assert!(matches!(
        worker_restored
            .resolve_workspace_team_transport_for_purpose(
                ws,
                KeyUsagePurpose::TeamAgentReply,
                Some("syn-m1"),
            )
            .await,
        WorkspaceTeamTransport::Blocked("no_eligible_workspace_team_key")
    ));
    enqueue_mention_job(&su, ws, ch, owner, team_ag).await;
    let stats_after_reconcile_revoked = drain_jobs(&worker_restored).await;
    assert_eq!(stats_after_reconcile_revoked.answered, 0);
    assert_eq!(provider_restored.calls().len(), 0);

    // ...and registering a fresh replacement workspace team key (epoch 3 -> 4) resumes sends,
    // while archived and private-without-membership channels remain refused (AC4).
    let r_create_b = http
        .post(&ws_keys_url)
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "slotKind": "primary",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "billingOrg": "org-s6",
            "apiKey": SAMPLE_WS_VAL_B
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_create_b.status(), StatusCode::CREATED);
    assert_epoch(4).await;

    enqueue_mention_job(&su, ws, ch, owner, team_ag).await;
    let stats_resumed = drain_jobs(&worker_restored).await;
    assert_eq!(stats_resumed.answered, 1);
    assert_eq!(provider_restored.calls().len(), 1);
    assert_eq!(provider_restored.calls()[0].bearer, SAMPLE_WS_VAL_B);

    // Archived channel remains rejected (0 extra sends).
    let ch_archived = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) \
         VALUES ($1, $2, 'public', 'ch-s6-arch')",
    )
    .bind(ch_archived)
    .bind(ws)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch_archived)
        .bind(ws)
        .execute(&su)
        .await
        .unwrap();
    for m in [owner, team_ag] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(ch_archived)
        .bind(m)
        .execute(&su)
        .await
        .unwrap();
    }
    enqueue_mention_job(&su, ws, ch_archived, owner, team_ag).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(ch_archived)
        .execute(&su)
        .await
        .unwrap();
    let stats_arch = drain_jobs(&worker_restored).await;
    assert_eq!(stats_arch.claimed, 1);
    assert_eq!(stats_arch.answered, 0);
    assert_eq!(
        provider_restored.calls().len(),
        1,
        "archived channel must produce 0 outbound calls"
    );

    // Private channel without agent membership remains rejected (0 extra sends).
    let ch_priv = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) \
         VALUES ($1, $2, 'private', 'ch-s6-priv')",
    )
    .bind(ch_priv)
    .bind(ws)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch_priv)
        .bind(ws)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(ws)
    .bind(ch_priv)
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    enqueue_mention_job(&su, ws, ch_priv, owner, team_ag).await;
    let stats_priv = drain_jobs(&worker_restored).await;
    assert_eq!(stats_priv.claimed, 1);
    assert_eq!(stats_priv.answered, 0);
    assert_eq!(
        provider_restored.calls().len(),
        1,
        "private channel without membership must produce 0 outbound calls"
    );

    let _ = door_stop.send(());
    let _ = std::fs::remove_dir_all(&tmp_dir);
}
