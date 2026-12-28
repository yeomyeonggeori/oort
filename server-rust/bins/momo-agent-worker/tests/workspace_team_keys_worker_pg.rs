//! #7794 (ADR-0228 D3/D4 발1) — worker execution tests for workspace team keys:
//! - Offline structural guard verifying production worker wiring for issuance switch,
//!   three usage purposes, strict workspace egress, and install-key regression path.
//! - Isolated PG tests covering:
//!   * AC3: toggling `team_agent_reply` / `automated_work` / `voice_transcription` one at a time
//!     blocks ONLY that purpose on that key; turning `model_key_issuance_enabled = false` gives
//!     0 workspace-key sends while keeping existing installation-key reply, summary, and photo!
//!   * AC4: archived channel and private channel without membership produce 0 model calls and
//!     0 message writes even when the workspace team key and issuance switch are active.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use momo_agent::tools::{PrivateToolApprovalMode, ToolCall};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::config::LiveKeyFailoverMeta;
use momo_agent_worker::private_tools::{
    PrivateToolContext, PrivateToolExecutor, PrivateToolOutcome, PrivateToolRegistry,
    PrivateToolSpec,
};
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, MockChatProvider, ProviderEndpoint,
    ProviderError, ProviderToolCall,
};
use momo_agent_worker::vault_seal_door::{
    build_vault_seal_router, PhotoDoorDeps, VaultSealDoorState,
};
use momo_agent_worker::{
    verify_voice_requester_and_channel_in_rls_tx, AgentWorker, WorkerConfig, WorkspaceTeamTransport,
};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, with_worker_workspace_key_tx, PgPool};
use momo_image_model::{GuardedImageModel, ImageModelConfig, ImageProvider};
use momo_messaging::{send_message_with_mentions_in_tx, NewMessage, SendExtras};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_provider_probe::{HttpModelVaultSealClient, ModelVaultSealClient};
use momo_settings::{
    insert_workspace_team_key_in_worker_tx, redacted_endpoint_label, seal_v2, upsert_link_with_id,
    KeyUsageFlags, KeyUsagePurpose, ModelCredentialPurpose, ModelCredentialScope,
    ModelVaultBinding, ModelVaultConfig, ModelVaultPhotoRequest, NewWorkspaceTeamKeyRow,
    PhotoDoorOp, ProviderConfig, ProviderMode, WorkspaceTeamSlotKind, MODEL_ENVELOPE_VERSION_V2,
    WORKSPACE_TEAM_KEY_SOURCE,
};
use momo_settings::{
    lock_membership_mutation, revoke_workspace_team_key_in_worker_tx, seal_bearer,
    upsert_default_ai, upsert_link, DefaultAiRole, WorkspaceTeamKeyMutationDenied,
    WorkspaceTeamKeyRevokeOutcome,
};
use momo_test_support::{
    ensure_schema_and_roles_pg_env as ensure_schema_and_roles, momo_worker_pool, superuser_pool,
    test_lock,
};
use momo_workspace_actions::team_ai_tools::{enter_helper_read_role, HELPER_READ_ROLE};
use serde_json::json;
use uuid::Uuid;

#[test]
fn worker_wires_issuance_switch_three_purposes_and_strict_workspace_egress() {
    let worker_lib = include_str!("../src/lib.rs");
    let worker_provider = include_str!("../src/provider.rs");
    let worker_summary = include_str!("../src/summary.rs");
    let worker_photo = include_str!("../src/photo_keys.rs");
    let worker_failover = include_str!("../src/live_key_failover.rs");
    let worker_seal_door = include_str!("../src/vault_seal_door.rs");

    assert!(worker_lib.contains("resolve_workspace_team_transport_for_purpose("));
    assert!(worker_lib.contains("reverify_workspace_team_key_before_send("));
    assert!(worker_lib.contains("resolve_voice_transcription_transport("));
    assert!(worker_lib.contains("reverify_pending_voice_transcription_before_send("));
    assert!(worker_lib.contains("enter_helper_read_role("));
    assert!(worker_lib.contains("verify_voice_requester_and_channel_in_rls_tx("));
    assert!(worker_lib.contains("with_worker_workspace_key_tx("));
    assert!(worker_lib.contains("self.config.model_key_issuance_enabled"));
    assert!(worker_provider.contains("WORKSPACE_TEAM_KEY_SOURCE"));
    assert!(worker_provider.contains("strict_public_only()"));
    assert!(worker_summary.contains("resolve_summary_model_for_workspace("));
    assert!(worker_summary.contains("Some(&model)"));
    assert!(worker_photo.contains("read_photo_target_for_workspace("));
    assert!(worker_photo.contains("with_worker_workspace_key_tx("));
    assert!(worker_photo.contains("read_model_rate_card_in_tx("));
    assert!(worker_photo.contains("allowed_models"));
    assert!(worker_failover.contains("read_workspace_team_keys_for_worker_in_tx("));
    assert!(worker_failover.contains("with_worker_workspace_key_tx("));
    assert!(worker_failover.contains("reverify_workspace_team_key_before_send("));
    assert!(
        worker_failover.matches("check_vault_epoch_gate(").count() >= 2,
        "live_key_failover.rs must enforce check_vault_epoch_gate on initial entry and retry/failover transitions"
    );
    assert!(
        worker_seal_door
            .matches("run_as_worker_workspace_key_in_tx(")
            .count()
            >= 2,
        "vault_seal_door.rs must run both workspace team key registration and revocation inside run_as_worker_workspace_key_in_tx (#7852)"
    );
    assert!(
        worker_seal_door.contains("VaultRevocationEvent::WorkspaceTeamKey"),
        "vault_seal_door.rs must record VaultRevocationEvent::WorkspaceTeamKey on revocation (#7852)"
    );
    assert_eq!(
        momo_agent::tools::validate_private_tool_registration(
            MID_JOB_MUTATE_TOOL,
            PrivateToolApprovalMode::NoApproval,
        ),
        Ok(()),
        "mid-job probe tool name must satisfy migration 133 ^oort_[a-z_]{{1,40}}$ constraint"
    );
}

struct CountingProvider {
    calls: Arc<AtomicUsize>,
}

#[async_trait]
impl ChatProvider for CountingProvider {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        _request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(ChatCompletion {
            text: "ok-7794".to_string(),
            tool_calls: Vec::new(),
            usage: None,
            web_search_requests: 0,
        })
    }
}

const MASTER_VAL: &str = "worker-ws-team-7794-master-val";
const INST_ID: &str = "inst-worker-7794";
const PRICED_MODEL: &str = "gpt-6-1-sol";

async fn reset_instance(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep agent_job");
    for table in [
        "agent_provider_pin",
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty instance table");
    }
}

async fn seed_team_agent(su: &PgPool, ws: Uuid, owner: Uuid, model: &str) -> Uuid {
    let agent_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, status, display_name, handle) \
         VALUES($1, $2, 'agent', 'active', 'TeamBot', $3)",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(format!("bot-{}", agent_id.simple()))
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(agent_id)
    .execute(su)
    .await
    .expect("agent workspace_membership");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, system_prompt, \
                           owner_human_id, max_concurrent_runs, max_run_steps) \
         VALUES($1, $2, $3, 'https://api.openai.com/v1', 'reply briefly', $4, 4, 50)",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(model)
    .bind(owner)
    .execute(su)
    .await
    .expect("agent row");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1, $2, $3, false)",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("agent_profile row");
    agent_id
}

async fn seed_channel(su: &PgPool, ws: Uuid, members: &[Uuid], name: &str) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query("INSERT INTO channel(id, workspace_id, kind, name) VALUES($1, $2, 'public', $3)")
        .bind(ch)
        .bind(ws)
        .bind(format!("{name}-{}", &ch.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for m in members {
        sqlx::query(
            "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1, $2, $3)",
        )
        .bind(ws)
        .bind(ch)
        .bind(m)
        .execute(su)
        .await
        .expect("membership");
    }
    ch
}

async fn seed_channel_and_mention_job(
    su: &PgPool,
    ws: Uuid,
    admin: Uuid,
    agent_id: Uuid,
    name: &str,
    model: &str,
) -> Uuid {
    let ch = seed_channel(su, ws, &[admin, agent_id], name).await;
    let model = model.to_string();
    with_tenant_tx(su, ws, move |conn| {
        let model = model.clone();
        Box::pin(async move {
            let sent = send_message_with_mentions_in_tx(
                conn,
                ws,
                NewMessage::text(ch, admin, "ping".to_string()),
                SendExtras::default(),
            )
            .await?
            .expect("send trigger msg");
            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: agent_id,
                    },
                    parent_run_id: None,
                    max_steps: 10,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": "ping",
                        "depth": 0,
                    }),
                },
            )
            .await?;
            let payload = json!({
                "run_id": run.id,
                "workspace_id": ws,
                "channel_id": ch,
                "agent_member_id": agent_id,
                "author_member_id": admin,
                "trigger_message_id": sent.message.id,
                "trigger_message_seq": sent.message.seq,
                "model": model,
                "prompt": "ping",
                "recent_messages": [{
                    "message_id": sent.message.id,
                    "channel_id": ch,
                    "seq": sent.message.seq,
                    "author_member_id": admin,
                    "author_kind": "human",
                    "author_display": "Admin",
                    "type": "text",
                    "body": "ping",
                }],
                "max_output_tokens": 128,
                "depth": 0,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(())
        })
    })
    .await
    .expect("enqueue job");
    ch
}

async fn seed_ws_and_admin(su: &PgPool, slug: &str) -> (Uuid, Uuid) {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1, $2, $3)")
        .bind(ws)
        .bind(format!("{slug}-{}", &ws.simple().to_string()[..8]))
        .bind(slug)
        .execute(su)
        .await
        .expect("workspace");
    let admin = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1, $2, 'human', 'Admin', $3)",
    )
    .bind(admin)
    .bind(ws)
    .bind(format!("adm-{}", admin.simple()))
    .execute(su)
    .await
    .expect("admin member");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1, $2, 'owner'::membership_role)",
    )
    .bind(ws)
    .bind(admin)
    .execute(su)
    .await
    .expect("admin membership");
    (ws, admin)
}

async fn seed_workspace_team_key(
    worker_pool: &PgPool,
    ws: Uuid,
    admin: Uuid,
    vault_cfg: &ModelVaultConfig,
    bearer_val: &str,
) -> Uuid {
    let key_id = Uuid::new_v4();
    let active_key = vault_cfg.active_master_key(MASTER_VAL).expect("master key");
    let binding = ModelVaultBinding {
        installation_id: INST_ID.to_string(),
        purpose: ModelCredentialPurpose::WorkspaceTeamPrimary,
        credential_row_id: key_id,
        provider: "openai".to_string(),
        allowed_destination: "https://api.openai.com/v1".to_string(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: 1,
        scope: ModelCredentialScope::Workspace { workspace_id: ws },
    };
    let sealed = seal_v2(bearer_val, &binding, &active_key).expect("seal v2");
    let row = NewWorkspaceTeamKeyRow {
        id: key_id,
        workspace_id: ws,
        slot_kind: WorkspaceTeamSlotKind::Primary,
        position: 0,
        provider: "openai".to_string(),
        provider_format: "openai".to_string(),
        base_url: "https://api.openai.com/v1".to_string(),
        is_direct_url: false,
        billing_org: "org-worker-7794".to_string(),
        allowed_models: vec![],
        pricing_version: None,
        usage_flags: KeyUsageFlags::default(),
        envelope_format: sealed.format,
        body_generation: sealed.body_generation as i32,
        wrap_generation: sealed.wrap_generation as i32,
        master_key_ref: sealed.master_key_ref,
        sealed_envelope: sealed.bytes,
        bearer_kind: "bearer".to_string(),
        bearer_last4: Some("7794".to_string()),
        bearer_unsafe: false,
        idempotency_key: None,
        actor_member_id: admin,
        via_token_id: None,
    };
    with_worker_workspace_key_tx(worker_pool, ws, move |conn| {
        Box::pin(async move {
            insert_workspace_team_key_in_worker_tx(conn, &row).await?;
            Ok(())
        })
    })
    .await
    .expect("insert workspace team key");
    key_id
}

#[allow(clippy::too_many_arguments)]
async fn seed_workspace_team_key_custom(
    worker_pool: &PgPool,
    ws: Uuid,
    admin: Uuid,
    vault_cfg: &ModelVaultConfig,
    slot_kind: WorkspaceTeamSlotKind,
    position: i32,
    provider: &str,
    base_url: &str,
    is_direct_url: bool,
    allowed_models: Vec<String>,
    bearer_val: &str,
) -> Uuid {
    let key_id = Uuid::new_v4();
    let active_key = vault_cfg.active_master_key(MASTER_VAL).expect("master key");
    let purpose = match slot_kind {
        WorkspaceTeamSlotKind::Primary => ModelCredentialPurpose::WorkspaceTeamPrimary,
        WorkspaceTeamSlotKind::Fallback => ModelCredentialPurpose::WorkspaceTeamFallback,
    };
    let binding = ModelVaultBinding {
        installation_id: INST_ID.to_string(),
        purpose,
        credential_row_id: key_id,
        provider: "openai".to_string(),
        allowed_destination: base_url.to_string(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: 1,
        scope: ModelCredentialScope::Workspace { workspace_id: ws },
    };
    let sealed = seal_v2(bearer_val, &binding, &active_key).expect("seal v2");
    let row = NewWorkspaceTeamKeyRow {
        id: key_id,
        workspace_id: ws,
        slot_kind,
        position,
        provider: provider.to_string(),
        provider_format: "openai".to_string(),
        base_url: base_url.to_string(),
        is_direct_url,
        billing_org: "org-worker-7794".to_string(),
        allowed_models,
        pricing_version: None,
        usage_flags: KeyUsageFlags::default(),
        envelope_format: sealed.format,
        body_generation: sealed.body_generation as i32,
        wrap_generation: sealed.wrap_generation as i32,
        master_key_ref: sealed.master_key_ref,
        sealed_envelope: sealed.bytes,
        bearer_kind: "bearer".to_string(),
        bearer_last4: Some("7794".to_string()),
        bearer_unsafe: false,
        idempotency_key: None,
        actor_member_id: admin,
        via_token_id: None,
    };
    with_worker_workspace_key_tx(worker_pool, ws, move |conn| {
        Box::pin(async move {
            insert_workspace_team_key_in_worker_tx(conn, &row).await?;
            Ok(())
        })
    })
    .await
    .expect("insert custom workspace team key");
    key_id
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn ac3_three_purposes_toggle_and_issuance_off_keeps_install_reply_summary_photo() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let worker_pool = momo_worker_pool().await;

    let (ws_a, admin_a) = seed_ws_and_admin(&su, "ws-worker-a").await;
    let (ws_b, admin_b) = seed_ws_and_admin(&su, "ws-worker-b").await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };

    // Seed installation-global key (used by WS B which has 0 workspace team keys).
    let install_ct = momo_settings::seal_bearer("oort-install-val-7794", MASTER_VAL).expect("seal");
    {
        let mut conn = worker_pool.acquire().await.expect("conn");
        upsert_link_with_id(
            &mut conn,
            Uuid::new_v4(),
            "https://api.openai.com/v1",
            &install_ct,
            "external-hermes",
            admin_a,
        )
        .await
        .expect("upsert install link");
    }

    // Seed workspace team key in WS A ONLY.
    let key_a = seed_workspace_team_key(
        &worker_pool,
        ws_a,
        admin_a,
        &vault_cfg,
        "oort-ws-a-val-7794",
    )
    .await;

    let make_worker = |issuance_enabled: bool| {
        let mut cfg = WorkerConfig::for_target("postgres://unused");
        cfg.provider = ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://api.openai.com/v1".to_string(),
            bearer: "oort-env-fallback-7794".to_string(),
            allow_local_loopback: false,
        };
        cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
        cfg.model_vault = vault_cfg.clone();
        cfg.model_key_issuance_enabled = issuance_enabled;
        let calls = Arc::new(AtomicUsize::new(0));
        let worker = AgentWorker::new(
            worker_pool.clone(),
            Arc::new(CountingProvider {
                calls: calls.clone(),
            }),
            cfg,
        );
        (worker, calls)
    };

    // 1. Issuance ON: all 3 purposes initially enabled on WS A's key.
    let (worker_on, _) = make_worker(true);
    for purpose in [
        KeyUsagePurpose::TeamAgentReply,
        KeyUsagePurpose::AutomatedWork,
        KeyUsagePurpose::VoiceTranscription,
    ] {
        match worker_on
            .resolve_workspace_team_transport_for_purpose(ws_a, purpose, None)
            .await
        {
            WorkspaceTeamTransport::Selected(t) => {
                assert_eq!(t.endpoint.source, WORKSPACE_TEAM_KEY_SOURCE);
                assert_eq!(t.endpoint.base_url, "https://api.openai.com/v1");
            }
            _ => panic!("expected ws_a key selected for {purpose:?}"),
        }
    }

    // 2. Toggle each purpose off one by one: ONLY that purpose is blocked; other two stay selected.
    for (col, blocked_purpose) in [
        ("use_team_agent_reply", KeyUsagePurpose::TeamAgentReply),
        ("use_automated_work", KeyUsagePurpose::AutomatedWork),
        (
            "use_voice_transcription",
            KeyUsagePurpose::VoiceTranscription,
        ),
    ] {
        sqlx::query(
            "UPDATE workspace_provider_link \
                SET use_team_agent_reply = true, \
                    use_automated_work = true, \
                    use_voice_transcription = true \
              WHERE id = $1",
        )
        .bind(key_a)
        .execute(&su)
        .await
        .expect("reset flags");

        let sql = format!("UPDATE workspace_provider_link SET {col} = false WHERE id = $1");
        sqlx::query(&sql)
            .bind(key_a)
            .execute(&su)
            .await
            .expect("disable one flag");

        for purpose in [
            KeyUsagePurpose::TeamAgentReply,
            KeyUsagePurpose::AutomatedWork,
            KeyUsagePurpose::VoiceTranscription,
        ] {
            let verdict = worker_on
                .resolve_workspace_team_transport_for_purpose(ws_a, purpose, None)
                .await;
            if purpose == blocked_purpose {
                assert!(
                    matches!(verdict, WorkspaceTeamTransport::Blocked(_)),
                    "disabling {col} must block {purpose:?}"
                );
            } else {
                assert!(
                    matches!(verdict, WorkspaceTeamTransport::Selected(_)),
                    "disabling {col} must keep {purpose:?} enabled"
                );
            }
        }
    }

    // Restore all 3 flags to true.
    sqlx::query(
        "UPDATE workspace_provider_link \
            SET use_team_agent_reply = true, \
                use_automated_work = true, \
                use_voice_transcription = true \
          WHERE id = $1",
    )
    .bind(key_a)
    .execute(&su)
    .await
    .expect("restore flags");

    // 3. Issuance OFF: WS A (has workspace team key) produces 0 workspace sends AND 0 install fallback.
    //    WS B (no workspace team keys) keeps installation-key reply, summary, and photo working!
    let (worker_off, _) = make_worker(false);
    for purpose in [
        KeyUsagePurpose::TeamAgentReply,
        KeyUsagePurpose::AutomatedWork,
        KeyUsagePurpose::VoiceTranscription,
    ] {
        assert!(
            matches!(
                worker_off
                    .resolve_workspace_team_transport_for_purpose(ws_a, purpose, None)
                    .await,
                WorkspaceTeamTransport::Blocked("model_key_issuance_disabled")
            ),
            "issuance OFF must block ws_a {purpose:?} with 0 install fallback"
        );
    }

    // WS B reply: NoWorkspaceKeys -> installation key resolves cleanly.
    assert!(matches!(
        worker_off
            .resolve_workspace_team_transport_for_purpose(
                ws_b,
                KeyUsagePurpose::TeamAgentReply,
                None
            )
            .await,
        WorkspaceTeamTransport::NoWorkspaceKeys
    ));
    let install_transport = worker_off.resolve_transport().await;
    assert_eq!(install_transport.endpoint.source, "database");

    // WS B summary: resolve_summary_model_for_workspace stays available when default-ai summary row exists.
    let install_endpoint_label = redacted_endpoint_label("https://api.openai.com/v1");
    sqlx::query(
        "INSERT INTO provider_default_ai(role, link_position, model_id, link_endpoint_label) \
         VALUES('summary', 0, 'gpt-4o-mini', $1) \
         ON CONFLICT (role) DO UPDATE \
           SET link_position = 0, model_id = 'gpt-4o-mini', link_endpoint_label = EXCLUDED.link_endpoint_label",
    )
    .bind(&install_endpoint_label)
    .execute(&su)
    .await
    .expect("seed default ai summary");
    assert!(
        matches!(
            worker_off.resolve_summary_model_for_workspace(ws_b).await,
            momo_agent_worker::summary::SummaryModel::Ready { .. }
        ),
        "install-only workspace B summary must stay Ready when issuance is OFF"
    );
    assert!(
        matches!(
            worker_off.resolve_summary_model_for_workspace(ws_a).await,
            momo_agent_worker::summary::SummaryModel::NotConfigured { .. }
        ),
        "workspace A with workspace team key must stay blocked for summary when issuance is OFF"
    );

    // Live failover reply check with issuance OFF:
    // - WS A (has workspace team key, even with a pinned installation link) must hit the
    //   `live_key_failover` issuance gate and produce 0 transmissions / 0 replies.
    // - WS B (no workspace team keys) keeps installation-key reply working end-to-end.
    let mut failover_off_cfg = WorkerConfig::for_target("postgres://unused");
    failover_off_cfg.provider = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: "https://api.openai.com/v1".to_string(),
        bearer: "oort-env-fallback-7794".to_string(),
        allow_local_loopback: false,
    };
    failover_off_cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
    failover_off_cfg.model_vault = vault_cfg.clone();
    failover_off_cfg.model_key_issuance_enabled = false;
    failover_off_cfg.live_key_failover_enabled = true;
    let failover_calls = Arc::new(AtomicUsize::new(0));
    let worker_failover_off = AgentWorker::new(
        worker_pool.clone(),
        Arc::new(CountingProvider {
            calls: failover_calls.clone(),
        }),
        failover_off_cfg,
    );

    let agent_a = seed_team_agent(&su, ws_a, admin_a, PRICED_MODEL).await;
    sqlx::query(
        "INSERT INTO agent_provider_pin \
           (agent_member_id, workspace_id, kind, link_position, link_endpoint_label, pinned_by) \
         VALUES ($1, $2, 'team_link', 0, $3, $4)",
    )
    .bind(agent_a)
    .bind(ws_a)
    .bind(&install_endpoint_label)
    .bind(admin_a)
    .execute(&su)
    .await
    .expect("pin ws_a agent to team_link");
    let ch_a =
        seed_channel_and_mention_job(&su, ws_a, admin_a, agent_a, "ac3a", PRICED_MODEL).await;
    let stats_a = worker_failover_off
        .drain_once()
        .await
        .expect("drain ws_a issuance-off failover");
    assert_eq!(
        stats_a.answered, 0,
        "issuance OFF must not answer ws_a via live failover"
    );
    assert_eq!(
        stats_a.failed, 1,
        "issuance OFF must settle ws_a turn as failed before send"
    );
    assert_eq!(
        failover_calls.load(Ordering::SeqCst),
        0,
        "issuance OFF must block live failover reply for ws_a with 0 transmissions"
    );
    let attempts_a: i64 =
        sqlx::query_scalar("SELECT count(*) FROM model_key_attempt WHERE workspace_id = $1")
            .bind(ws_a)
            .fetch_one(&su)
            .await
            .expect("count ws_a attempts");
    assert_eq!(
        attempts_a, 0,
        "issuance OFF must create 0 model_key_attempt ledger rows in ws_a"
    );
    let (run_status_a, run_reason_a): (String, Option<String>) = sqlx::query_as(
        "SELECT status::text, error->>'reason' FROM agent_run \
          WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws_a)
    .bind(ch_a)
    .fetch_one(&su)
    .await
    .expect("query ws_a run");
    assert_eq!(run_status_a, "failed");
    assert_eq!(
        run_reason_a.as_deref(),
        Some("workspace team key issuance disabled")
    );
    let reply_msgs_a: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE channel_id = $1 AND author_member_id = $2 \
            AND props->>'source' = 'agent_worker.final_text.v0'",
    )
    .bind(ch_a)
    .bind(agent_a)
    .fetch_one(&su)
    .await
    .expect("count ws_a final replies");
    assert_eq!(
        reply_msgs_a, 0,
        "issuance OFF must write 0 agent answer messages in ws_a"
    );
    // `StoppedBeforeSend` settles via `settle_terminal_failure`, which posts only the
    // user-visible failure notice (`agent_worker.provider_failure.v0`) and never a model reply.
    let notice_rows_a: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT props->>'source', body FROM message \
          WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(ch_a)
    .bind(agent_a)
    .fetch_all(&su)
    .await
    .expect("query ws_a agent messages");
    assert_eq!(
        notice_rows_a,
        vec![(
            Some("agent_worker.provider_failure.v0".to_string()),
            Some(momo_agent_worker::degraded_provider_message().to_string()),
        )],
        "issuance OFF in ws_a must post only the terminal failure notice (0 model replies)"
    );

    let agent_b = seed_team_agent(&su, ws_b, admin_b, PRICED_MODEL).await;
    let ch_b =
        seed_channel_and_mention_job(&su, ws_b, admin_b, agent_b, "ac3b", PRICED_MODEL).await;
    let stats_b = worker_failover_off
        .drain_once()
        .await
        .expect("drain ws_b install-key reply");
    assert_eq!(
        stats_b.answered, 1,
        "install-only workspace B reply must answer when issuance is OFF"
    );
    assert_eq!(
        failover_calls.load(Ordering::SeqCst),
        1,
        "install-only workspace B reply must succeed when issuance is OFF"
    );
    let reply_rows_b: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT props->>'source', body FROM message \
          WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(ch_b)
    .bind(agent_b)
    .fetch_all(&su)
    .await
    .expect("query ws_b msgs");
    assert_eq!(
        reply_rows_b,
        vec![(
            Some("agent_worker.final_text.v0".to_string()),
            Some("ok-7794".to_string()),
        )],
        "install-only workspace B must post its installation-key reply"
    );

    // Photo door check with issuance OFF: WS B (install key) stays available; WS A (ws key) is unavailable.
    let auth_val = "worker-photo-7794-internal-auth-val-0123456789";
    let door_state = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_VAL.to_string()),
        vault_cfg.clone(),
        Some(auth_val.to_string()),
    )
    .with_model_key_issuance(false);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind photo door");
    let addr = listener.local_addr().expect("door addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, build_vault_seal_router(door_state)).await;
    });
    let door_origin = format!("http://{addr}");
    let door_client = HttpModelVaultSealClient::new(
        &door_origin,
        INST_ID,
        auth_val,
        std::time::Duration::from_secs(5),
    )
    .expect("door client");

    let photo_b = door_client
        .photo(&ModelVaultPhotoRequest {
            installation_id: INST_ID.to_string(),
            workspace_id: ws_b,
            op: PhotoDoorOp::Which,
        })
        .await
        .expect("photo which ws_b");
    assert_eq!(
        photo_b.provider.as_deref(),
        Some("openai"),
        "install-only workspace B photo must remain available when issuance is OFF"
    );

    let photo_a = door_client
        .photo(&ModelVaultPhotoRequest {
            installation_id: INST_ID.to_string(),
            workspace_id: ws_a,
            op: PhotoDoorOp::Which,
        })
        .await
        .expect("photo which ws_a");
    assert_eq!(
        photo_a.provider, None,
        "workspace A with workspace team key must not fall back to install key for photo when issuance is OFF"
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn ac4_archived_and_private_channel_blocks_workspace_team_key_execution() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let worker_pool = momo_worker_pool().await;

    let (ws, admin) = seed_ws_and_admin(&su, "ws-ac4-worker").await;
    let agent_id = seed_team_agent(&su, ws, admin, PRICED_MODEL).await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };
    let _key_id = seed_workspace_team_key(
        &worker_pool,
        ws,
        admin,
        &vault_cfg,
        "oort-ws-ac4-worker-val-7794",
    )
    .await;

    let mut cfg = WorkerConfig::for_target("postgres://unused");
    cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
    cfg.model_vault = vault_cfg;
    cfg.model_key_issuance_enabled = true;
    let calls = Arc::new(AtomicUsize::new(0));
    let worker = AgentWorker::new(
        worker_pool.clone(),
        Arc::new(CountingProvider {
            calls: calls.clone(),
        }),
        cfg,
    );

    // 0. Anti-vacuity baseline: active public channel with membership executes and replies once.
    let ch_active =
        seed_channel_and_mention_job(&su, ws, admin, agent_id, "open7794", PRICED_MODEL).await;
    let stats_active = worker
        .drain_once()
        .await
        .expect("drain active public channel");
    assert_eq!(
        stats_active.answered, 1,
        "active channel baseline must answer once via workspace team key"
    );
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "active channel baseline must invoke the model once via workspace team key"
    );
    let active_rows: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT props->>'source', body FROM message \
          WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(ch_active)
    .bind(agent_id)
    .fetch_all(&su)
    .await
    .expect("query active msgs");
    assert_eq!(
        active_rows,
        vec![(
            Some("agent_worker.final_text.v0".to_string()),
            Some("ok-7794".to_string()),
        )],
        "active channel baseline must reply with model output"
    );

    // 1. Archive channel before worker drains -> 0 new model calls, 0 agent messages.
    let ch_archived =
        seed_channel_and_mention_job(&su, ws, admin, agent_id, "arch7794", PRICED_MODEL).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(ch_archived)
        .execute(&su)
        .await
        .expect("archive channel");

    worker.drain_once().await.expect("drain archived channel");
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "archived channel must produce 0 additional model transmissions"
    );
    let agent_msgs_archived: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(ch_archived)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .expect("count msgs");
    assert_eq!(
        agent_msgs_archived, 0,
        "archived channel must write 0 agent messages"
    );

    // 2. Convert channel to private and remove agent membership -> 0 new model calls, 0 agent messages.
    let ch_private =
        seed_channel_and_mention_job(&su, ws, admin, agent_id, "priv7794", PRICED_MODEL).await;
    sqlx::query("UPDATE channel SET kind = 'private'::channel_kind WHERE id = $1")
        .bind(ch_private)
        .execute(&su)
        .await
        .expect("make private");
    sqlx::query("DELETE FROM membership WHERE channel_id = $1 AND member_id = $2")
        .bind(ch_private)
        .bind(agent_id)
        .execute(&su)
        .await
        .expect("remove agent membership");

    worker.drain_once().await.expect("drain private channel");
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "private channel without agent membership must produce 0 additional model transmissions"
    );
    let agent_msgs_private: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(ch_private)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .expect("count msgs");
    assert_eq!(
        agent_msgs_private, 0,
        "private channel must write 0 agent messages"
    );
}

const MID_JOB_MUTATE_TOOL: &str = "oort_probe_mid_job_mutate";

struct MidJobSqlMutatorTool {
    su: PgPool,
    sql: String,
    key_id: Uuid,
}

#[async_trait]
impl PrivateToolExecutor for MidJobSqlMutatorTool {
    async fn execute(
        &self,
        _context: &PrivateToolContext,
        _call: &ToolCall,
    ) -> Result<PrivateToolOutcome, momo_db::DbError> {
        sqlx::query(&self.sql)
            .bind(self.key_id)
            .execute(&self.su)
            .await?;
        Ok(PrivateToolOutcome::Ok("ok".to_string()))
    }
}

fn mid_job_mutator_registry(su: PgPool, sql: &str, key_id: Uuid) -> PrivateToolRegistry {
    let mut registry = PrivateToolRegistry::with_allowed_names_for_tests(&[MID_JOB_MUTATE_TOOL]);
    registry
        .register(
            PrivateToolSpec {
                name: MID_JOB_MUTATE_TOOL,
                description: "Test-only private tool that mutates workspace_provider_link mid-job.",
                parameters: json!({
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }),
                approval_mode: PrivateToolApprovalMode::NoApproval,
            },
            Arc::new(MidJobSqlMutatorTool {
                su,
                sql: sql.to_string(),
                key_id,
            }),
        )
        .expect("register mid-job mutator tool");
    registry
}

async fn seed_channel_and_private_tool_mention_job(
    su: &PgPool,
    ws: Uuid,
    admin: Uuid,
    agent_id: Uuid,
    name: &str,
    model: &str,
) -> Uuid {
    let ch = seed_channel(su, ws, &[admin, agent_id], name).await;
    let model = model.to_string();
    with_tenant_tx(su, ws, move |conn| {
        let model = model.clone();
        Box::pin(async move {
            let sent = send_message_with_mentions_in_tx(
                conn,
                ws,
                NewMessage::text(ch, admin, "ping".to_string()),
                SendExtras::default(),
            )
            .await?
            .expect("send trigger msg");
            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: ch,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: agent_id,
                    },
                    parent_run_id: None,
                    max_steps: 10,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": "ping",
                        "depth": 0,
                    }),
                },
            )
            .await?;
            let payload = json!({
                "run_id": run.id,
                "workspace_id": ws,
                "channel_id": ch,
                "agent_member_id": agent_id,
                "author_member_id": admin,
                "trigger_message_id": sent.message.id,
                "trigger_message_seq": sent.message.seq,
                "model": model,
                "prompt": "ping",
                "recent_messages": [{
                    "message_id": sent.message.id,
                    "channel_id": ch,
                    "seq": sent.message.seq,
                    "author_member_id": admin,
                    "author_kind": "human",
                    "author_display": "Admin",
                    "type": "text",
                    "body": "ping",
                }],
                "enabled_tools": [MID_JOB_MUTATE_TOOL],
                "max_output_tokens": 128,
                "depth": 0,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(())
        })
    })
    .await
    .expect("enqueue private-tool job");
    ch
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn ac3_normal_reply_rechecks_purpose_and_revocation_mid_job_with_failover_off() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let worker_pool = momo_worker_pool().await;

    let (ws_a, admin_a) = seed_ws_and_admin(&su, "ws-midjob-a").await;
    let (ws_b, admin_b) = seed_ws_and_admin(&su, "ws-midjob-b").await;
    let agent_a = seed_team_agent(&su, ws_a, admin_a, PRICED_MODEL).await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };
    let key_a_primary = seed_workspace_team_key(
        &worker_pool,
        ws_a,
        admin_a,
        &vault_cfg,
        "oort-ws-midjob-a1-7794",
    )
    .await;
    let _key_a_fallback = seed_workspace_team_key_custom(
        &worker_pool,
        ws_a,
        admin_a,
        &vault_cfg,
        WorkspaceTeamSlotKind::Fallback,
        1,
        "openai",
        "https://api.openai.com/v1",
        false,
        vec![],
        "oort-ws-midjob-a2-7794",
    )
    .await;
    let _key_b = seed_workspace_team_key(
        &worker_pool,
        ws_b,
        admin_b,
        &vault_cfg,
        "oort-ws-midjob-b1-7794",
    )
    .await;

    let make_worker = |sql_on_tool: &str, target_key: Uuid| {
        let mut cfg = WorkerConfig::for_target("postgres://unused");
        cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
        cfg.model_vault = vault_cfg.clone();
        cfg.model_key_issuance_enabled = true;
        cfg.live_key_failover_enabled = false; // default path under test
        let provider = Arc::new(MockChatProvider::echo().with_tool_calls([
            vec![ProviderToolCall {
                id: "midjob-call-1".to_string(),
                name: MID_JOB_MUTATE_TOOL.to_string(),
                arguments: json!({}).to_string(),
            }],
            vec![],
        ]));
        let worker = AgentWorker::new(
            worker_pool.clone(),
            provider.clone() as Arc<dyn ChatProvider>,
            cfg,
        )
        .with_private_tools(mid_job_mutator_registry(
            su.clone(),
            sql_on_tool,
            target_key,
        ));
        (worker, provider)
    };

    // Case 1: Mid-job admin disables `use_team_agent_reply = false` on key_a_primary.
    // Call 1 runs before change; Call 2 sees the disabled purpose and makes 0 further calls.
    let _ch_1 = seed_channel_and_private_tool_mention_job(
        &su,
        ws_a,
        admin_a,
        agent_a,
        "midpurpose",
        PRICED_MODEL,
    )
    .await;
    let (worker_purpose, provider_purpose) = make_worker(
        "UPDATE workspace_provider_link SET use_team_agent_reply = false WHERE id = $1",
        key_a_primary,
    );
    let stats_1 = worker_purpose
        .drain_once()
        .await
        .expect("drain mid-job purpose toggle");
    assert_eq!(stats_1.answered, 0, "blocked mid-job turn must not answer");
    assert_eq!(
        provider_purpose.calls().len(),
        1,
        "must execute 1 call before purpose toggle and 0 additional calls after"
    );

    // Other two purposes on key_a_primary remain enabled; other workspace's key_b stays untouched.
    for kept_purpose in [
        KeyUsagePurpose::AutomatedWork,
        KeyUsagePurpose::VoiceTranscription,
    ] {
        assert!(
            matches!(
                worker_purpose
                    .reverify_workspace_team_key_before_send(
                        ws_a,
                        Some(key_a_primary),
                        kept_purpose,
                        PRICED_MODEL,
                    )
                    .await,
                WorkspaceTeamTransport::Selected(_)
            ),
            "disabling team_agent_reply must preserve {kept_purpose:?} on key_a_primary"
        );
    }
    for purpose in [
        KeyUsagePurpose::TeamAgentReply,
        KeyUsagePurpose::AutomatedWork,
        KeyUsagePurpose::VoiceTranscription,
    ] {
        assert!(
            matches!(
                worker_purpose
                    .resolve_workspace_team_transport_for_purpose(ws_b, purpose, Some(PRICED_MODEL))
                    .await,
                WorkspaceTeamTransport::Selected(_)
            ),
            "disabling ws_a key purpose must preserve ws_b key for {purpose:?}"
        );
    }

    // Re-enable `use_team_agent_reply` on key_a_primary and test Case 2: mid-job revocation.
    sqlx::query("UPDATE workspace_provider_link SET use_team_agent_reply = true WHERE id = $1")
        .bind(key_a_primary)
        .execute(&su)
        .await
        .expect("restore team_agent_reply");

    let _ch_2 = seed_channel_and_private_tool_mention_job(
        &su,
        ws_a,
        admin_a,
        agent_a,
        "midrevoke",
        PRICED_MODEL,
    )
    .await;
    let (worker_revoke, provider_revoke) = make_worker(
        "UPDATE workspace_provider_link SET revoked_at = now(), enabled = false WHERE id = $1",
        key_a_primary,
    );
    let stats_2 = worker_revoke
        .drain_once()
        .await
        .expect("drain mid-job revoke");
    assert_eq!(stats_2.answered, 0, "revoked mid-job turn must not answer");
    assert_eq!(
        provider_revoke.calls().len(),
        1,
        "must execute 1 call before revocation and 0 additional calls after"
    );

    // Revoked key_a_primary is blocked for all purposes; fallback and other workspace's key_b remain intact.
    for purpose in [
        KeyUsagePurpose::TeamAgentReply,
        KeyUsagePurpose::AutomatedWork,
        KeyUsagePurpose::VoiceTranscription,
    ] {
        assert!(
            matches!(
                worker_revoke
                    .reverify_workspace_team_key_before_send(
                        ws_a,
                        Some(key_a_primary),
                        purpose,
                        PRICED_MODEL,
                    )
                    .await,
                WorkspaceTeamTransport::Blocked(_)
            ),
            "revoked key_a_primary must stay blocked for {purpose:?}"
        );
        assert!(
            matches!(
                worker_revoke
                    .resolve_workspace_team_transport_for_purpose(ws_b, purpose, Some(PRICED_MODEL))
                    .await,
                WorkspaceTeamTransport::Selected(_)
            ),
            "revoking ws_a key must keep ws_b key active for {purpose:?}"
        );
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn ac4_final_model_checked_against_allowed_models_and_direct_url_pricing_across_reply_summary_photo(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let worker_pool = momo_worker_pool().await;

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };

    // --- Part A: Official key with narrow allowed_models = [PRICED_MODEL] ---
    let (ws_allow, admin_allow) = seed_ws_and_admin(&su, "ws-model-allow").await;
    let agent_allow = seed_team_agent(&su, ws_allow, admin_allow, PRICED_MODEL).await;
    seed_workspace_team_key_custom(
        &worker_pool,
        ws_allow,
        admin_allow,
        &vault_cfg,
        WorkspaceTeamSlotKind::Primary,
        0,
        "openai",
        "https://api.openai.com/v1",
        false,
        vec![PRICED_MODEL.to_string()],
        "oort-ws-allow-7794",
    )
    .await;

    let make_worker_with_default_model = |default_model: &str| {
        let mut cfg = WorkerConfig::for_target("postgres://unused");
        cfg.default_model = default_model.to_string();
        cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
        cfg.model_vault = vault_cfg.clone();
        cfg.model_key_issuance_enabled = true;
        cfg.live_key_failover_enabled = false;
        let calls = Arc::new(AtomicUsize::new(0));
        let worker = AgentWorker::new(
            worker_pool.clone(),
            Arc::new(CountingProvider {
                calls: calls.clone(),
            }),
            cfg,
        );
        (worker, calls)
    };

    // Normal reply: allowed model succeeds (1 call); model outside allowlist makes 0 calls
    // even when `config.default_model` is in the allowlist.
    let (worker_allow, calls_allow) = make_worker_with_default_model(PRICED_MODEL);
    seed_channel_and_mention_job(
        &su,
        ws_allow,
        admin_allow,
        agent_allow,
        "okmod",
        PRICED_MODEL,
    )
    .await;
    let stats_ok = worker_allow.drain_once().await.expect("drain allowed");
    assert_eq!(stats_ok.answered, 1, "allowed model must answer");
    assert_eq!(calls_allow.load(Ordering::SeqCst), 1);

    seed_channel_and_mention_job(
        &su,
        ws_allow,
        admin_allow,
        agent_allow,
        "badmod",
        "gpt-disallowed-7794",
    )
    .await;
    let stats_bad = worker_allow.drain_once().await.expect("drain disallowed");
    assert_eq!(stats_bad.answered, 0, "disallowed model must not answer");
    assert_eq!(
        calls_allow.load(Ordering::SeqCst),
        1,
        "model outside allowlist must produce 0 additional mock sends"
    );

    // Summary: checks final default_model against allowed_models.
    assert!(
        matches!(
            worker_allow
                .resolve_summary_model_for_workspace(ws_allow)
                .await,
            momo_agent_worker::summary::SummaryModel::Ready { .. }
        ),
        "summary with allowed default_model must be Ready"
    );
    let (worker_summary_bad, _) = make_worker_with_default_model("gpt-disallowed-7794");
    assert!(
        matches!(
            worker_summary_bad
                .resolve_summary_model_for_workspace(ws_allow)
                .await,
            momo_agent_worker::summary::SummaryModel::NotConfigured { .. }
        ),
        "summary with default_model outside allowlist must be blocked"
    );

    // --- Part B: Direct-URL key with allowed_models = [PRICED_MODEL, "gpt-direct-unpriced-7794"] ---
    let (ws_direct, admin_direct) = seed_ws_and_admin(&su, "ws-direct-price").await;
    let agent_direct = seed_team_agent(&su, ws_direct, admin_direct, PRICED_MODEL).await;
    let unpriced_model = "gpt-direct-unpriced-7794";
    seed_workspace_team_key_custom(
        &worker_pool,
        ws_direct,
        admin_direct,
        &vault_cfg,
        WorkspaceTeamSlotKind::Primary,
        0,
        "custom",
        "https://direct-gateway.public-example.com/v1",
        true,
        vec![PRICED_MODEL.to_string(), unpriced_model.to_string()],
        "oort-ws-direct-7794",
    )
    .await;

    let (worker_direct, calls_direct) = make_worker_with_default_model(PRICED_MODEL);
    seed_channel_and_mention_job(
        &su,
        ws_direct,
        admin_direct,
        agent_direct,
        "dirpriced",
        PRICED_MODEL,
    )
    .await;
    let stats_dp = worker_direct
        .drain_once()
        .await
        .expect("drain priced direct");
    assert_eq!(stats_dp.answered, 1, "priced direct-URL model must answer");
    assert_eq!(calls_direct.load(Ordering::SeqCst), 1);

    seed_channel_and_mention_job(
        &su,
        ws_direct,
        admin_direct,
        agent_direct,
        "dirunpriced",
        unpriced_model,
    )
    .await;
    let stats_du = worker_direct
        .drain_once()
        .await
        .expect("drain unpriced direct");
    assert_eq!(
        stats_du.answered, 0,
        "unpriced direct-URL model must not answer"
    );
    assert_eq!(
        calls_direct.load(Ordering::SeqCst),
        1,
        "direct URL without pricing for the final request model must produce 0 additional sends"
    );

    // Summary on direct-URL key: priced default_model succeeds, unpriced default_model blocks.
    assert!(
        matches!(
            worker_direct
                .resolve_summary_model_for_workspace(ws_direct)
                .await,
            momo_agent_worker::summary::SummaryModel::Ready { .. }
        ),
        "summary with priced direct-URL default_model must be Ready"
    );
    let (worker_direct_summary_unpriced, _) = make_worker_with_default_model(unpriced_model);
    assert!(
        matches!(
            worker_direct_summary_unpriced
                .resolve_summary_model_for_workspace(ws_direct)
                .await,
            momo_agent_worker::summary::SummaryModel::NotConfigured { .. }
        ),
        "summary with unpriced direct-URL default_model must be blocked"
    );

    // --- Part C: Photo door enforces allowed_models and direct-URL pricing for image model ---
    let images = ImageModelConfig::from_env().with_test_host(
        "direct-photo.public-example.com",
        ImageProvider::OpenAi,
        "https://direct-photo.public-example.com/v1",
    );
    let openai_image_model = images.model_for(ImageProvider::OpenAi).to_string();

    let (ws_photo_ok, admin_photo_ok) = seed_ws_and_admin(&su, "ws-photo-ok").await;
    seed_workspace_team_key_custom(
        &worker_pool,
        ws_photo_ok,
        admin_photo_ok,
        &vault_cfg,
        WorkspaceTeamSlotKind::Primary,
        0,
        "openai",
        "https://api.openai.com/v1",
        false,
        vec![openai_image_model.clone()],
        "oort-ws-photo-ok-7794",
    )
    .await;

    let (ws_photo_direct, admin_photo_direct) = seed_ws_and_admin(&su, "ws-photo-direct").await;
    seed_workspace_team_key_custom(
        &worker_pool,
        ws_photo_direct,
        admin_photo_direct,
        &vault_cfg,
        WorkspaceTeamSlotKind::Primary,
        0,
        "custom",
        "https://direct-photo.public-example.com/v1",
        true,
        vec![openai_image_model.clone()],
        "oort-ws-photo-direct-7794",
    )
    .await;

    let auth_val = "worker-photo-ac4-7794-auth-val-0123456789";
    let door_state = VaultSealDoorState::new(
        worker_pool.clone(),
        Some(MASTER_VAL.to_string()),
        vault_cfg.clone(),
        Some(auth_val.to_string()),
    )
    .with_model_key_issuance(true)
    .with_photo(PhotoDoorDeps {
        client: Arc::new(GuardedImageModel::new(
            momo_settings::EgressPolicy::default(),
            momo_image_model::DEFAULT_DEADLINE,
        )),
        images: Arc::new(images),
        env_provider: ProviderConfig::default(),
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind photo door");
    let addr = listener.local_addr().expect("door addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, build_vault_seal_router(door_state)).await;
    });
    let door_client = HttpModelVaultSealClient::new(
        &format!("http://{addr}"),
        INST_ID,
        auth_val,
        std::time::Duration::from_secs(5),
    )
    .expect("door client");

    // ws_allow has allowed_models = [PRICED_MODEL] (does NOT allow openai_image_model) -> None.
    let photo_disallowed = door_client
        .photo(&ModelVaultPhotoRequest {
            installation_id: INST_ID.to_string(),
            workspace_id: ws_allow,
            op: PhotoDoorOp::Which,
        })
        .await
        .expect("photo which disallowed");
    assert_eq!(
        photo_disallowed.provider, None,
        "photo key whose allowed_models excludes {openai_image_model} must return None"
    );

    // ws_photo_ok allows openai_image_model -> Some("openai").
    let photo_allowed = door_client
        .photo(&ModelVaultPhotoRequest {
            installation_id: INST_ID.to_string(),
            workspace_id: ws_photo_ok,
            op: PhotoDoorOp::Which,
        })
        .await
        .expect("photo which allowed");
    assert_eq!(
        photo_allowed.provider.as_deref(),
        Some("openai"),
        "photo key allowing {openai_image_model} must succeed"
    );

    // ws_photo_direct is direct URL with no pricing for openai_image_model -> None (0 sends).
    let photo_direct_unpriced = door_client
        .photo(&ModelVaultPhotoRequest {
            installation_id: INST_ID.to_string(),
            workspace_id: ws_photo_direct,
            op: PhotoDoorOp::Which,
        })
        .await
        .expect("photo which direct unpriced");
    assert_eq!(
        photo_direct_unpriced.provider, None,
        "direct-URL photo key without pricing for {openai_image_model} must return None"
    );

    // Once workspace rate card for openai_image_model is seeded, direct-URL photo succeeds.
    let normalized_photo_model = openai_image_model.to_ascii_lowercase().replace('.', "-");
    sqlx::query(
        "INSERT INTO model_pricing \
            (workspace_id, model, currency, input_micro_usd_per_token, output_micro_usd_per_token, \
             cache_write_micro_usd_per_token, cache_read_micro_usd_per_token, effective_from) \
         VALUES ($1, $2, 'USD', 5.0, 15.0, 0.0, 0.0, now() - interval '1 minute')",
    )
    .bind(ws_photo_direct)
    .bind(&normalized_photo_model)
    .execute(&su)
    .await
    .expect("seed workspace rate card for photo model");

    let photo_direct_priced = door_client
        .photo(&ModelVaultPhotoRequest {
            installation_id: INST_ID.to_string(),
            workspace_id: ws_photo_direct,
            op: PhotoDoorOp::Which,
        })
        .await
        .expect("photo which direct priced");
    assert_eq!(
        photo_direct_priced.provider.as_deref(),
        Some("openai"),
        "direct-URL photo key with pricing for {openai_image_model} must succeed"
    );
}

// ---------------------------------------------------------------------------
// #8097 — the summaries of a workspace that brought its own keys
// ---------------------------------------------------------------------------

async fn say(su: &PgPool, ws: Uuid, ch: Uuid, author: Uuid, body: &str) {
    let body = body.to_string();
    with_tenant_tx(su, ws, move |conn| {
        Box::pin(async move {
            let new = NewMessage::text(ch, author, body);
            momo_messaging::send_message_in_tx(conn, ws, new).await?;
            Ok(())
        })
    })
    .await
    .expect("say");
}

/// The first greeting of `person`, as the join route queues it for an agent on the instance default.
async fn enqueue_welcome(su: &PgPool, ws: Uuid, ch: Uuid, agent: Uuid, person: Uuid) {
    with_tenant_tx(su, ws, move |conn| {
        Box::pin(async move {
            let payload = json!({
                "workspace_id": ws,
                "channel_id": ch,
                "agent_member_id": agent,
                "author_member_id": person,
                "model": PRICED_MODEL,
                "model_source": "instance_default",
                "prompt": "첫 인사",
                "welcome_kind": "opener",
                "created_from": momo_agent::WELCOME_JOB_CREATED_FROM,
            });
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(())
        })
    })
    .await
    .expect("enqueue welcome");
}

/// The installation's team key and its 「기본 AI」 rows are not this workspace's. Its summaries, their
/// upkeep and the first greeting go out on its own key, with no team key beside it and with a team agent
/// row that no longer resolves.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_workspace_with_its_own_key_is_summarised_and_greets_on_it_whatever_the_installation_has()
{
    const OWN_KEY: &str = "oort-ws-own-8097";
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;
    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };

    for broken_team_row in [false, true] {
        reset_instance(&su).await;
        sqlx::query("UPDATE channel SET archived_at = now() WHERE archived_at IS NULL")
            .execute(&su)
            .await
            .expect("archive foreign channels");
        let (ws, admin) = seed_ws_and_admin(&su, "ws-own-8097").await;
        let agent = seed_team_agent(&su, ws, admin, PRICED_MODEL).await;
        seed_workspace_team_key(&worker_pool, ws, admin, &vault_cfg, OWN_KEY).await;
        if broken_team_row {
            let mut conn = su.acquire().await.unwrap();
            let head = seal_bearer("sk-installation-8097", MASTER_VAL).unwrap();
            let url = "https://team-gw.example/v1";
            upsert_link(&mut conn, url, &head, "external-hermes", admin)
                .await
                .expect("installation link");
            upsert_default_ai(
                &mut conn,
                DefaultAiRole::TeamAgent,
                0,
                "https://someone-else.example",
                Some("installation-model"),
                admin,
            )
            .await
            .expect("a row whose link moved");
        }

        let mut cfg = WorkerConfig::for_target("postgres://unused");
        cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
        cfg.model_vault = vault_cfg.clone();
        cfg.model_key_issuance_enabled = true;
        cfg.memory.window_min_messages = 1;
        let provider = Arc::new(MockChatProvider::echo());
        let worker = AgentWorker::new(worker_pool.clone(), provider.clone(), cfg);

        let ch = seed_channel(&su, ws, &[admin, agent], "own").await;
        enqueue_welcome(&su, ws, ch, agent, admin).await;
        worker.drain_once().await.expect("drain the greeting");
        let greeted = provider.calls();
        assert_eq!(greeted.len(), 1, "the greeting asks a model");
        assert_eq!(greeted[0].bearer, OWN_KEY);
        // The key is api.openai.com's and nobody picked a model for the summaries: the company's own default.
        const NOBODY_PICKED: &str = "gpt-6.2-sol";

        say(&su, ws, ch, admin, "오늘은 이것까지 해요").await;
        let swept = worker.summary_sweep().await;
        assert_eq!(
            (swept.windows, swept.not_configured),
            (1, None),
            "{swept:?}"
        );
        for call in &provider.calls()[1..] {
            let asked = (call.bearer.as_str(), call.model.as_str());
            assert_eq!(asked, (OWN_KEY, NOBODY_PICKED));
        }
        let kept = worker.consolidate_workspace_now(ws).await;
        assert_eq!((kept.channels, kept.not_configured), (1, None), "{kept:?}");
    }
    reset_instance(&su).await;
}

/// #8097 — the list a key is kept to is held against the name that goes out at its address, not against our word
/// for 「whatever」: a key kept to its company's default answers though nobody picked a model.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_key_kept_to_a_list_is_asked_by_the_name_its_company_has() {
    use momo_agent_worker::summary::SummaryModel;

    const COMPANY: &str = "https://api.anthropic.com/v1";
    const DEFAULT: &str = "claude-sonnet-5-6";
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker_pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };
    // (the list, `AGENT_MODEL`, the name that goes out — or none, and the key rests)
    for (list, agent_model, goes_out) in [
        (vec![], "hermes-agent", Some(DEFAULT)),
        (vec![DEFAULT], "hermes-agent", Some(DEFAULT)),
        (vec!["claude-haiku-5-5"], "hermes-agent", None),
        (
            vec!["claude-haiku-5-5"],
            "claude-haiku-5-5",
            Some("claude-haiku-5-5"),
        ),
        (vec!["hermes-agent"], "hermes-agent", None),
    ] {
        let (ws, admin) = seed_ws_and_admin(&su, "ws-list-8097").await;
        seed_workspace_team_key_custom(
            &worker_pool,
            ws,
            admin,
            &vault_cfg,
            WorkspaceTeamSlotKind::Primary,
            0,
            "anthropic",
            COMPANY,
            false,
            list.iter().map(|name| name.to_string()).collect(),
            "oort-ws-list-8097",
        )
        .await;
        let mut cfg = WorkerConfig::for_target("postgres://unused");
        cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
        cfg.model_vault = vault_cfg.clone();
        cfg.model_key_issuance_enabled = true;
        cfg.default_model = agent_model.to_string();
        let provider = Arc::new(MockChatProvider::echo());
        let worker = AgentWorker::new(worker_pool.clone(), provider.clone(), cfg);
        let named = match worker.resolve_summary_model_for_workspace(ws).await {
            SummaryModel::Ready { transport, model } => {
                assert_eq!(transport.endpoint.base_url, COMPANY);
                Some(model)
            }
            SummaryModel::NotConfigured { .. } => None,
            SummaryModel::Transient(error) => panic!("{error}"),
        };
        assert_eq!(named.as_deref(), goes_out, "{list:?} {agent_model}");

        // …and a turn of an agent that asks for none in particular
        let agent = seed_team_agent(&su, ws, admin, "hermes-agent").await;
        seed_channel_and_mention_job(&su, ws, admin, agent, "list", "hermes-agent").await;
        worker.drain_once().await.expect("drain the mention");
        let asked: Vec<String> = provider.calls().into_iter().map(|c| c.model).collect();
        assert_eq!(asked, Vec::from_iter(goes_out), "{list:?} {agent_model}");
    }
    reset_instance(&su).await;
}

/// One workspace that may not use its own key rests alone. The next ones in the same sweep are summarised
/// whole, not one channel each.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_workspace_that_rests_does_not_cut_the_sweep_short_for_the_others() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE archived_at IS NULL")
        .execute(&su)
        .await
        .expect("archive foreign channels");
    let worker_pool = momo_worker_pool().await;
    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };
    // The sweep goes by workspace id, and the one that rests has to come first.
    let mut spaces = [
        seed_ws_and_admin(&su, "ws-sweep-8097").await,
        seed_ws_and_admin(&su, "ws-sweep-8097").await,
    ];
    spaces.sort();
    let [(resting, resting_admin), (other, other_admin)] = spaces;
    seed_workspace_team_key(
        &worker_pool,
        resting,
        resting_admin,
        &vault_cfg,
        "oort-ws-rests-8097",
    )
    .await;
    {
        let mut conn = su.acquire().await.unwrap();
        let head = seal_bearer("sk-installation-8097", MASTER_VAL).unwrap();
        let url = "https://team-gw.example/v1";
        upsert_link(&mut conn, url, &head, "external-hermes", other_admin)
            .await
            .expect("installation link");
    }
    for (ws, person) in [
        (resting, resting_admin),
        (other, other_admin),
        (other, other_admin),
    ] {
        let ch = seed_channel(&su, ws, &[person], "sweep").await;
        say(&su, ws, ch, person, "오늘은 이것까지 해요").await;
    }

    let mut cfg = WorkerConfig::for_target("postgres://unused");
    cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
    cfg.model_vault = vault_cfg;
    cfg.model_key_issuance_enabled = false;
    cfg.memory.window_min_messages = 1;
    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(worker_pool, provider.clone(), cfg);
    let swept = worker.summary_sweep().await;
    assert_eq!((swept.channels, swept.windows), (2, 2), "{swept:?}");
    assert_eq!(
        swept.not_configured,
        Some("no_team_key"),
        "and the one that rests is still told apart: {swept:?}"
    );
    reset_instance(&su).await;
}

#[allow(clippy::too_many_arguments)]
async fn seed_workspace_team_key_with_org(
    worker_pool: &PgPool,
    ws: Uuid,
    admin: Uuid,
    vault_cfg: &ModelVaultConfig,
    slot_kind: WorkspaceTeamSlotKind,
    position: i32,
    billing_org: &str,
    bearer_val: &str,
) -> Uuid {
    let key_id = Uuid::new_v4();
    let active_key = vault_cfg.active_master_key(MASTER_VAL).expect("master key");
    let purpose = match slot_kind {
        WorkspaceTeamSlotKind::Primary => ModelCredentialPurpose::WorkspaceTeamPrimary,
        WorkspaceTeamSlotKind::Fallback => ModelCredentialPurpose::WorkspaceTeamFallback,
    };
    let binding = ModelVaultBinding {
        installation_id: INST_ID.to_string(),
        purpose,
        credential_row_id: key_id,
        provider: "openai".to_string(),
        allowed_destination: "https://api.openai.com/v1".to_string(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: 1,
        scope: ModelCredentialScope::Workspace { workspace_id: ws },
    };
    let sealed = seal_v2(bearer_val, &binding, &active_key).expect("seal v2");
    let row = NewWorkspaceTeamKeyRow {
        id: key_id,
        workspace_id: ws,
        slot_kind,
        position,
        provider: "openai".to_string(),
        provider_format: "openai".to_string(),
        base_url: "https://api.openai.com/v1".to_string(),
        is_direct_url: false,
        billing_org: billing_org.to_string(),
        allowed_models: vec![],
        pricing_version: None,
        usage_flags: KeyUsageFlags::default(),
        envelope_format: sealed.format,
        body_generation: sealed.body_generation as i32,
        wrap_generation: sealed.wrap_generation as i32,
        master_key_ref: sealed.master_key_ref,
        sealed_envelope: sealed.bytes,
        bearer_kind: "bearer".to_string(),
        bearer_last4: Some("7844".to_string()),
        bearer_unsafe: false,
        idempotency_key: None,
        actor_member_id: admin,
        via_token_id: None,
    };
    with_worker_workspace_key_tx(worker_pool, ws, move |conn| {
        Box::pin(async move {
            insert_workspace_team_key_in_worker_tx(conn, &row).await?;
            Ok(())
        })
    })
    .await
    .expect("insert workspace team key with org");
    key_id
}

struct FailoverMutatingProvider {
    slot_by_bearer: HashMap<String, &'static str>,
    calls: Arc<Mutex<Vec<&'static str>>>,
    su: PgPool,
    sql_on_primary: Option<(String, Uuid)>,
}

impl FailoverMutatingProvider {
    fn new(
        su: PgPool,
        primary_bearer: &str,
        fallback_bearer: &str,
        sql_on_primary: Option<(&str, Uuid)>,
    ) -> Self {
        let mut slot_by_bearer = HashMap::new();
        slot_by_bearer.insert(primary_bearer.to_string(), "primary");
        slot_by_bearer.insert(fallback_bearer.to_string(), "fallback");
        Self {
            slot_by_bearer,
            calls: Arc::new(Mutex::new(Vec::new())),
            su,
            sql_on_primary: sql_on_primary.map(|(sql, id)| (sql.to_string(), id)),
        }
    }

    fn call_slots(&self) -> Vec<&'static str> {
        self.calls.lock().expect("calls lock").clone()
    }
}

#[async_trait]
impl ChatProvider for FailoverMutatingProvider {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        _request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let slot = self
            .slot_by_bearer
            .get(&endpoint.bearer)
            .copied()
            .unwrap_or("unknown");
        self.calls.lock().expect("calls lock").push(slot);
        if slot == "primary" {
            if let Some((sql, key_id)) = &self.sql_on_primary {
                sqlx::query(sql)
                    .bind(*key_id)
                    .execute(&self.su)
                    .await
                    .expect("mutate fallback workspace team key during attempt 1");
            }
            return Err(ProviderError::HttpStatus(
                429,
                r#"{"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"quota exhausted"}}"#
                    .into(),
            ));
        }
        Ok(ChatCompletion {
            text: "ok-h1-fallback".to_string(),
            tool_calls: Vec::new(),
            usage: Some(ChatUsage {
                prompt_tokens: 10,
                completion_tokens: 6,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            web_search_requests: 0,
        })
    }
}

/// H1 regression (#7844): during `live_key_failover_enabled = true`, if a fallback workspace team
/// key has its purpose turned off or is revoked while attempt 1 is in flight, attempt 2 MUST
/// reload workspace team keys from DB, decline the fallback key with 0 reservations and 0 outbound
/// transmissions.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn h1_failover_attempt_rechecks_workspace_team_key_revocation_and_purpose_before_second_send()
{
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let worker_pool = momo_worker_pool().await;

    let (ws, admin) = seed_ws_and_admin(&su, "ws-h1-failover").await;
    let agent = seed_team_agent(&su, ws, admin, PRICED_MODEL).await;
    sqlx::query(
        "UPDATE agent \
            SET classification = 'team', classification_status = 'classified', \
                classification_source = 'team_registration', classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(&su)
    .await
    .expect("classify team agent");

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };
    let primary_bearer = "oort-ws-h1-primary-7844";
    let fallback_bearer = "oort-ws-h1-fallback-7844";
    let key_primary = seed_workspace_team_key_with_org(
        &worker_pool,
        ws,
        admin,
        &vault_cfg,
        WorkspaceTeamSlotKind::Primary,
        0,
        "org-h1-a",
        primary_bearer,
    )
    .await;
    let key_fallback = seed_workspace_team_key_with_org(
        &worker_pool,
        ws,
        admin,
        &vault_cfg,
        WorkspaceTeamSlotKind::Fallback,
        1,
        "org-h1-b",
        fallback_bearer,
    )
    .await;

    let make_worker = |sql_on_primary: Option<(&str, Uuid)>| {
        let mut cfg = WorkerConfig::for_target("postgres://unused");
        cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
        cfg.model_vault = vault_cfg.clone();
        cfg.model_key_issuance_enabled = true;
        cfg.live_key_failover_enabled = true;
        cfg.live_key_failover_meta
            .insert(key_primary, LiveKeyFailoverMeta::consented("org-h1-a"));
        cfg.live_key_failover_meta
            .insert(key_fallback, LiveKeyFailoverMeta::consented("org-h1-b"));
        let provider = Arc::new(FailoverMutatingProvider::new(
            su.clone(),
            primary_bearer,
            fallback_bearer,
            sql_on_primary,
        ));
        let worker = AgentWorker::new(
            worker_pool.clone(),
            provider.clone() as Arc<dyn ChatProvider>,
            cfg,
        );
        (worker, provider)
    };

    let fallback_attempt_count = |su: PgPool, ws: Uuid, key_id: Uuid| async move {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM model_key_attempt \
              WHERE workspace_id = $1 AND key_ref_id = $2",
        )
        .bind(ws)
        .bind(key_id)
        .fetch_one(&su)
        .await
        .expect("count fallback attempts");
        count
    };

    // Baseline control: when fallback key remains active with purpose enabled, failover reaches it.
    seed_channel_and_mention_job(&su, ws, admin, agent, "h1base", PRICED_MODEL).await;
    let (worker_base, provider_base) = make_worker(None);
    let stats_base = worker_base.drain_once().await.expect("drain h1 baseline");
    assert_eq!(stats_base.answered, 1, "healthy fallback must succeed");
    assert_eq!(provider_base.call_slots(), vec!["primary", "fallback"]);
    assert_eq!(
        fallback_attempt_count(su.clone(), ws, key_fallback).await,
        1
    );

    // Case 1: Mid-flight during attempt 1, admin disables `use_team_agent_reply` on key_fallback.
    // Attempt 2 must reload from DB and stop with 0 reservations and 0 outbound sends to fallback.
    seed_channel_and_mention_job(&su, ws, admin, agent, "h1purp", PRICED_MODEL).await;
    let (worker_purpose, provider_purpose) = make_worker(Some((
        "UPDATE workspace_provider_link SET use_team_agent_reply = false WHERE id = $1",
        key_fallback,
    )));
    let stats_purpose = worker_purpose
        .drain_once()
        .await
        .expect("drain h1 purpose off");
    assert_eq!(
        stats_purpose.answered, 0,
        "fallback with purpose disabled mid-flight must not answer"
    );
    assert_eq!(
        provider_purpose.call_slots(),
        vec!["primary"],
        "attempt 2 must make 0 outbound sends when fallback purpose was disabled"
    );
    assert_eq!(
        fallback_attempt_count(su.clone(), ws, key_fallback).await,
        1,
        "purpose-disabled fallback must create 0 new ledger reservations"
    );

    // Restore purpose on key_fallback, then test Case 2: mid-flight revocation of key_fallback.
    sqlx::query("UPDATE workspace_provider_link SET use_team_agent_reply = true WHERE id = $1")
        .bind(key_fallback)
        .execute(&su)
        .await
        .expect("restore fallback purpose");

    seed_channel_and_mention_job(&su, ws, admin, agent, "h1rev", PRICED_MODEL).await;
    let (worker_revoke, provider_revoke) = make_worker(Some((
        "UPDATE workspace_provider_link SET revoked_at = now(), enabled = false WHERE id = $1",
        key_fallback,
    )));
    let stats_revoke = worker_revoke.drain_once().await.expect("drain h1 revoke");
    assert_eq!(
        stats_revoke.answered, 0,
        "fallback revoked mid-flight must not answer"
    );
    assert_eq!(
        provider_revoke.call_slots(),
        vec!["primary"],
        "attempt 2 must make 0 outbound sends when fallback was revoked"
    );
    assert_eq!(
        fallback_attempt_count(su.clone(), ws, key_fallback).await,
        1,
        "revoked fallback must create 0 new ledger reservations"
    );
}

/// H2 regression (#7844): when `live_key_failover_enabled = true` and a private tool loop
/// (`iteration > 0`) revokes or disables the purpose of the prior workspace team key, the worker
/// MUST NOT silently switch to an active consented fallback key — it must stop with 0 additional
/// transmissions and 0 fallback reservations.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn h2_private_tool_loop_blocks_key_switch_when_failover_enabled_and_key_revoked_or_purpose_off(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let worker_pool = momo_worker_pool().await;

    let (ws, admin) = seed_ws_and_admin(&su, "ws-h2-tool").await;
    let agent = seed_team_agent(&su, ws, admin, PRICED_MODEL).await;
    sqlx::query(
        "UPDATE agent \
            SET classification = 'team', classification_status = 'classified', \
                classification_source = 'team_registration', classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(&su)
    .await
    .expect("classify team agent");

    let vault_cfg = ModelVaultConfig {
        new_envelope_write_enabled: true,
        installation_id: Some(INST_ID.to_string()),
        ..ModelVaultConfig::default()
    };
    let key_primary = seed_workspace_team_key_with_org(
        &worker_pool,
        ws,
        admin,
        &vault_cfg,
        WorkspaceTeamSlotKind::Primary,
        0,
        "org-h2-a",
        "oort-ws-h2-primary-7844",
    )
    .await;
    let key_fallback = seed_workspace_team_key_with_org(
        &worker_pool,
        ws,
        admin,
        &vault_cfg,
        WorkspaceTeamSlotKind::Fallback,
        1,
        "org-h2-b",
        "oort-ws-h2-fallback-7844",
    )
    .await;

    let make_worker = |sql_on_tool: &str, target_key: Uuid| {
        let mut cfg = WorkerConfig::for_target("postgres://unused");
        cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
        cfg.model_vault = vault_cfg.clone();
        cfg.model_key_issuance_enabled = true;
        cfg.live_key_failover_enabled = true;
        cfg.live_key_failover_meta
            .insert(key_primary, LiveKeyFailoverMeta::consented("org-h2-a"));
        cfg.live_key_failover_meta
            .insert(key_fallback, LiveKeyFailoverMeta::consented("org-h2-b"));
        let provider = Arc::new(MockChatProvider::echo().with_tool_calls([
            vec![ProviderToolCall {
                id: "h2-tool-call-1".to_string(),
                name: MID_JOB_MUTATE_TOOL.to_string(),
                arguments: json!({}).to_string(),
            }],
            vec![],
        ]));
        let worker = AgentWorker::new(
            worker_pool.clone(),
            provider.clone() as Arc<dyn ChatProvider>,
            cfg,
        )
        .with_private_tools(mid_job_mutator_registry(
            su.clone(),
            sql_on_tool,
            target_key,
        ));
        (worker, provider)
    };

    // Case 1: Mid-tool-loop purpose disabled on key_primary while key_fallback stays active.
    let _ch_1 =
        seed_channel_and_private_tool_mention_job(&su, ws, admin, agent, "h2purp", PRICED_MODEL)
            .await;
    let (worker_purpose, provider_purpose) = make_worker(
        "UPDATE workspace_provider_link SET use_team_agent_reply = false WHERE id = $1",
        key_primary,
    );
    let stats_1 = worker_purpose
        .drain_once()
        .await
        .expect("drain h2 purpose off");
    assert_eq!(stats_1.answered, 0, "blocked mid-job turn must not answer");
    assert_eq!(
        provider_purpose.calls().len(),
        1,
        "failover-enabled tool loop must make 0 additional sends after purpose toggle"
    );
    let fb_attempts_after_purpose: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM model_key_attempt \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(ws)
    .bind(key_fallback)
    .fetch_one(&su)
    .await
    .expect("count fallback attempts after purpose toggle");
    assert_eq!(
        fb_attempts_after_purpose, 0,
        "must not switch to or reserve fallback key on iteration > 0"
    );

    // Re-enable purpose on key_primary and test Case 2: mid-tool-loop revocation.
    sqlx::query("UPDATE workspace_provider_link SET use_team_agent_reply = true WHERE id = $1")
        .bind(key_primary)
        .execute(&su)
        .await
        .expect("restore primary purpose");

    let _ch_2 =
        seed_channel_and_private_tool_mention_job(&su, ws, admin, agent, "h2rev", PRICED_MODEL)
            .await;
    let (worker_revoke, provider_revoke) = make_worker(
        "UPDATE workspace_provider_link SET revoked_at = now(), enabled = false WHERE id = $1",
        key_primary,
    );
    let stats_2 = worker_revoke.drain_once().await.expect("drain h2 revoke");
    assert_eq!(stats_2.answered, 0, "revoked mid-job turn must not answer");
    assert_eq!(
        provider_revoke.calls().len(),
        1,
        "failover-enabled tool loop must make 0 additional sends after revocation"
    );
    let fb_attempts_after_revoke: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM model_key_attempt \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(ws)
    .bind(key_fallback)
    .fetch_one(&su)
    .await
    .expect("count fallback attempts after revoke");
    assert_eq!(
        fb_attempts_after_revoke, 0,
        "must not switch to or reserve fallback key after mid-job revocation"
    );
}

fn voice_res(v: WorkspaceTeamTransport) -> Result<Uuid, &'static str> {
    match v {
        WorkspaceTeamTransport::Selected(t) => {
            assert_eq!(t.endpoint.source, WORKSPACE_TEAM_KEY_SOURCE);
            Ok(t.key_ref_id().expect("key_ref_id"))
        }
        WorkspaceTeamTransport::Blocked(r) => Err(r),
        _ => panic!("unexpected voice verdict"),
    }
}

async fn exec_ids(su: &PgPool, sql: &str, ids: &[Uuid]) {
    let mut q = sqlx::query(sql);
    for &id in ids {
        q = q.bind(id);
    }
    q.execute(su).await.expect(sql);
}

async fn seed_vch(su: &PgPool, ws: Uuid, who: Uuid) -> Uuid {
    let ch = Uuid::new_v4();
    let s1 = "INSERT INTO channel(id, workspace_id, kind, name) VALUES($1,$2,'public','v-'||substr($1::text,1,8))";
    let s2 = "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)";
    exec_ids(su, s1, &[ch, ws]).await;
    exec_ids(su, s2, &[ws, ch, who]).await;
    ch
}

async fn send_voice(
    w: &AgentWorker,
    p: (Uuid, Uuid, Uuid, Uuid),
    audio: &[u8],
    sink: &mut (usize, usize),
) -> Result<(), &'static str> {
    let v = w.reverify_pending_voice_transcription_before_send(
        p.0,
        Some(p.1),
        p.2,
        Some(p.3),
        PRICED_MODEL,
    );
    assert_eq!(voice_res(v.await)?, p.1);
    (sink.0, sink.1) = (sink.0 + 1, sink.1 + audio.len());
    Ok(())
}

async fn worker_revoke(pool: &PgPool, ws: Uuid, k: Uuid, who: Uuid) -> &'static str {
    let res = with_worker_workspace_key_tx(pool, ws, move |c| {
        Box::pin(async move { revoke_workspace_team_key_in_worker_tx(c, ws, k, who, None).await })
    })
    .await
    .expect("r");
    use WorkspaceTeamKeyRevokeOutcome as R;
    match res {
        Ok(R::Revoked(_)) => "revoked",
        Ok(R::AlreadyRevoked(_)) => "already_revoked",
        Err(WorkspaceTeamKeyMutationDenied::Forbidden) => "forbidden",
        _ => panic!("unexpected revoke outcome"),
    }
}

async fn wait_for_advisory_waiter<T>(
    su: &PgPool,
    holder_pid: i32,
    task: &tokio::task::JoinHandle<T>,
) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if task.is_finished() {
            return false;
        }
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 FROM pg_locks holder \
               JOIN pg_locks waiter \
                 ON waiter.locktype = 'advisory' \
                AND waiter.database IS NOT DISTINCT FROM holder.database \
                AND waiter.classid IS NOT DISTINCT FROM holder.classid \
                AND waiter.objid IS NOT DISTINCT FROM holder.objid \
                AND waiter.objsubid IS NOT DISTINCT FROM holder.objsubid \
                AND NOT waiter.granted \
                AND waiter.pid <> holder.pid \
               WHERE holder.pid = $1 \
                 AND holder.locktype = 'advisory' \
                 AND holder.granted \
             )",
        )
        .bind(holder_pid)
        .fetch_one(su)
        .await
        .expect("read pg_locks advisory waiter");
        if waiting {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn voice_transcription_pending_rechecks_revocation_purpose_and_eligibility_7942() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let (su, wp) = (superuser_pool().await, momo_worker_pool().await);
    reset_instance(&su).await;
    let url = "https://api.openai.com/v1";

    let (ws_a, adm_a) = seed_ws_and_admin(&su, "ws-va").await;
    let (ws_b, adm_b) = seed_ws_and_admin(&su, "ws-vb").await;
    let (ws_e, _) = seed_ws_and_admin(&su, "ws-ve").await;
    let mem_a = Uuid::new_v4();
    let qm = "INSERT INTO member(id, workspace_id, kind, display_name, handle) VALUES($1,$2,'human','VM','vm-'||substr($1::text,1,8))";
    let qwm = "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member'::membership_role)";
    exec_ids(&su, qm, &[mem_a, ws_a]).await;
    exec_ids(&su, qwm, &[ws_a, mem_a]).await;
    let ch_a = seed_vch(&su, ws_a, mem_a).await;
    let ch_b = seed_vch(&su, ws_b, adm_b).await;

    let mut vc = ModelVaultConfig::default();
    (vc.new_envelope_write_enabled, vc.installation_id) = (true, Some(INST_ID.to_string()));
    let ct = momo_settings::seal_bearer("oort-inst-7942", MASTER_VAL).expect("seal");
    let mut c = wp.acquire().await.expect("conn");
    let u = upsert_link_with_id(&mut c, Uuid::new_v4(), url, &ct, "external-hermes", adm_a);
    u.await.expect("i");
    drop(c);

    let key_a = seed_workspace_team_key(&wp, ws_a, adm_a, &vc, "oort-ws-a-7942").await;
    let key_b = seed_workspace_team_key(&wp, ws_b, adm_b, &vc, "oort-ws-b-7942").await;
    let mut cfg = WorkerConfig::for_target("postgres://unused");
    (cfg.provider.base_url, cfg.provider.bearer) = (url.into(), "oort-env-7942".into());
    cfg.provider_link_master_key = Some(MASTER_VAL.to_string());
    (cfg.model_vault, cfg.model_key_issuance_enabled) = (vc.clone(), true);
    let mp = Arc::new(MockChatProvider::echo());
    let w = Arc::new(AgentWorker::new(wp.clone(), mp, cfg));
    let rv = |ws| {
        let w = w.clone();
        async move {
            let v = w.resolve_voice_transcription_transport(ws, Some(PRICED_MODEL));
            voice_res(v.await)
        }
    };

    // Baseline (AC1/AC2): both workspaces ready; 0-key workspace blocks with 0 install bypass.
    let (pre_a, pre_b) = (rv(ws_a).await.expect("a"), rv(ws_b).await.expect("b"));
    assert_eq!((pre_a, pre_b), (key_a, key_b));
    assert_eq!(rv(ws_e).await, Err("workspace_team_key_missing"));

    // AC2: voice-only off keeps reply & automated work, blocks voice with 0 fallback/other/install bypass.
    let q_off = "UPDATE workspace_provider_link SET use_voice_transcription=false WHERE id=$1";
    exec_ids(&su, q_off, &[key_a]).await;
    assert_eq!(rv(ws_a).await, Err("no_eligible_workspace_team_key"));
    use KeyUsagePurpose as P;
    for p in [P::TeamAgentReply, P::AutomatedWork] {
        let v = w.resolve_workspace_team_transport_for_purpose(ws_a, p, Some(PRICED_MODEL));
        assert_eq!(voice_res(v.await), Ok(key_a));
    }
    let fb = WorkspaceTeamSlotKind::Fallback;
    let key_fb = seed_workspace_team_key_custom(
        &wp,
        ws_a,
        adm_a,
        &vc,
        fb,
        1,
        "openai",
        url,
        false,
        vec![],
        "oort-ws-afb-7942",
    )
    .await;
    let mut s_a = (0, 0);
    let r_off = send_voice(&w, (ws_a, pre_a, mem_a, ch_a), b"va", &mut s_a).await;
    assert_eq!((r_off, s_a), (Err("workspace_team_key_ineligible"), (0, 0)));
    let q_on = "UPDATE workspace_provider_link SET use_voice_transcription=true WHERE id=$1";
    let q_ret = "UPDATE workspace_provider_link SET revoked_at=now(), enabled=false WHERE id=$1";
    exec_ids(&su, q_on, &[key_a]).await;
    exec_ids(&su, q_ret, &[key_fb]).await;

    // Real momo_worker connection: eligibility check must drop BYPASSRLS to NOBYPASSRLS
    // `momo_helper_read` with matching `app.workspace_id` so PostgreSQL enforces FORCE RLS.
    let (raw_role, raw_bypass, raw_err): (String, bool, bool) =
        with_tenant_tx(&wp, ws_a, move |conn| {
            Box::pin(async move {
                let (u, b): (String, bool) = sqlx::query_as(
                    "SELECT current_user::text, \
                            (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user)",
                )
                .fetch_one(&mut *conn)
                .await?;
                let err =
                    verify_voice_requester_and_channel_in_rls_tx(conn, ws_a, mem_a, Some(ch_a))
                        .await
                        .is_err();
                Ok((u, b, err))
            })
        })
        .await
        .expect("raw worker check");
    assert_eq!(
        (raw_role.as_str(), raw_bypass, raw_err),
        ("momo_worker", true, true)
    );

    let (rls_role, rls_super, rls_bypass, rls_ws, rls_ok): (String, bool, bool, String, bool) =
        with_tenant_tx(&wp, ws_a, move |conn| {
            Box::pin(async move {
                enter_helper_read_role(conn).await?;
                let (u, sup, byp, guc): (String, bool, bool, String) = sqlx::query_as(
                    "SELECT current_user::text, \
                            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user), \
                            (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user), \
                            COALESCE(current_setting('app.workspace_id', true), '')",
                )
                .fetch_one(&mut *conn)
                .await?;
                let ok =
                    verify_voice_requester_and_channel_in_rls_tx(conn, ws_a, mem_a, Some(ch_a))
                        .await?
                        .is_ok();
                Ok((u, sup, byp, guc, ok))
            })
        })
        .await
        .expect("rls worker check");
    assert_eq!(
        (rls_role.as_str(), rls_super, rls_bypass, rls_ws, rls_ok),
        (HELPER_READ_ROLE, false, false, ws_a.to_string(), true)
    );

    let (mismatch_err, cross_mem, cross_ch): (bool, i64, i64) =
        with_tenant_tx(&wp, ws_b, move |conn| {
            Box::pin(async move {
                enter_helper_read_role(conn).await?;
                let err =
                    verify_voice_requester_and_channel_in_rls_tx(conn, ws_a, mem_a, Some(ch_a))
                        .await
                        .is_err();
                let m_cnt: i64 = sqlx::query_scalar("SELECT count(*) FROM member WHERE id = $1")
                    .bind(mem_a)
                    .fetch_one(&mut *conn)
                    .await?;
                let c_cnt: i64 = sqlx::query_scalar("SELECT count(*) FROM channel WHERE id = $1")
                    .bind(ch_a)
                    .fetch_one(&mut *conn)
                    .await?;
                Ok((err, m_cnt, c_cnt))
            })
        })
        .await
        .expect("cross-workspace rls check");
    assert_eq!((mismatch_err, cross_mem, cross_ch), (true, 0, 0));

    let x_req = w
        .reverify_pending_voice_transcription_before_send(
            ws_b,
            Some(key_b),
            mem_a,
            Some(ch_a),
            PRICED_MODEL,
        )
        .await;
    assert_eq!(voice_res(x_req), Err("voice_requester_ineligible"));
    let x_ch = w
        .reverify_pending_voice_transcription_before_send(
            ws_b,
            Some(key_b),
            adm_b,
            Some(ch_a),
            PRICED_MODEL,
        )
        .await;
    assert_eq!(voice_res(x_ch), Err("voice_channel_missing"));

    // AC4: concurrent guest race, channel archive, and private-channel removal block send.
    let mut gtx = su.begin().await.expect("guest tx");
    lock_membership_mutation(&mut gtx, ws_a).await.expect("L0");
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gtx)
        .await
        .expect("holder pid");
    let q_g = "UPDATE workspace_membership SET role='guest'::membership_role WHERE workspace_id=$1 AND member_id=$2";
    sqlx::query(q_g)
        .bind(ws_a)
        .bind(mem_a)
        .execute(&mut *gtx)
        .await
        .expect("g");
    let wr = w.clone();
    let race = tokio::spawn(async move {
        let p = (ws_a, Some(key_a), mem_a, Some(ch_a), PRICED_MODEL);
        voice_res(
            wr.reverify_pending_voice_transcription_before_send(p.0, p.1, p.2, p.3, p.4)
                .await,
        )
    });
    assert!(
        wait_for_advisory_waiter(&su, holder_pid, &race).await,
        "worker reverify must wait on exclusive L0 membership lock in pg_locks before guest commit"
    );
    gtx.commit().await.expect("commit guest");
    assert_eq!(race.await.expect("join"), Err("voice_requester_ineligible"));
    let q_rm = "UPDATE workspace_membership SET role='member'::membership_role WHERE workspace_id=$1 AND member_id=$2";
    exec_ids(&su, q_rm, &[ws_a, mem_a]).await;
    let ok1 = send_voice(&w, (ws_a, key_a, mem_a, ch_a), b"ok", &mut s_a).await;
    assert_eq!(ok1, Ok(()));
    let q_ar = "UPDATE channel SET archived_at=now() WHERE id=$1";
    exec_ids(&su, q_ar, &[ch_a]).await;
    let r_ar = send_voice(&w, (ws_a, key_a, mem_a, ch_a), b"no", &mut s_a).await;
    assert_eq!(r_ar, Err("voice_channel_archived"));
    let q_pr = "UPDATE channel SET archived_at=NULL, kind='private'::channel_kind WHERE id=$1";
    let q_dm = "DELETE FROM membership WHERE channel_id=$1 AND member_id=$2";
    exec_ids(&su, q_pr, &[ch_a]).await;
    exec_ids(&su, q_dm, &[ch_a, mem_a]).await;
    let r_pr = send_voice(&w, (ws_a, key_a, mem_a, ch_a), b"no", &mut s_a).await;
    assert_eq!(r_pr, Err("voice_channel_membership_required"));

    // AC1/AC3/AC4: non-admin revoke refused; duplicate revoke once; ws_a 0B vs ws_b 1 call.
    let ch_l = seed_vch(&su, ws_a, mem_a).await;
    assert_eq!(worker_revoke(&wp, ws_a, key_a, mem_a).await, "forbidden");
    assert_eq!(worker_revoke(&wp, ws_a, key_a, adm_a).await, "revoked");
    let r_dup = worker_revoke(&wp, ws_a, key_a, adm_a).await;
    assert_eq!(r_dup, "already_revoked");
    let qa = "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='workspace_team_key.revoked' AND target_id=$2";
    let q = sqlx::query_scalar::<_, i64>(qa).bind(ws_a).bind(key_a);
    assert_eq!(q.fetch_one(&su).await.expect("aud"), 1);

    // Same worker holding pre-revocation `pre_a`/`pre_b`: reusing `pre_a` fails; ws_a = 0B, ws_b = 1 call.
    assert_eq!(rv(ws_a).await, Err("no_eligible_workspace_team_key"));
    let (mut post_a, mut post_b) = ((0, 0), (0, 0));
    let ra = send_voice(&w, (ws_a, pre_a, mem_a, ch_l), b"audio-a", &mut post_a).await;
    assert_eq!((ra, post_a), (Err("workspace_team_key_ineligible"), (0, 0)));
    assert_eq!(rv(ws_b).await, Ok(key_b));
    let rb = send_voice(&w, (ws_b, pre_b, adm_b, ch_b), b"audio-b", &mut post_b).await;
    assert_eq!((rb, post_b), (Ok(()), (1, b"audio-b".len())));
}
