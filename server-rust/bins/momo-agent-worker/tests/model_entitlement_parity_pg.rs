//! #7790 (로5) — model entitlement preview vs pre-send parity, live revocation/archive/private
//! guards, single-key no-fallback, teammate calling cost bearer, and PerMember reservation gate.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test model_entitlement_parity_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```

use std::sync::Arc;

use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::config::LiveKeyFailoverMeta;
use momo_agent_worker::provider::{ChatProvider, MockChatProvider};
use momo_agent_worker::{
    AgentWorker, LiveEntitlementPreviewRequest, PreSendGuardVerdict, WorkerConfig,
};
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, with_worker_key_ledger_tx, PgPool};
use momo_messaging::{send_message_with_mentions_in_tx, NewMessage, SendExtras};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{
    issue_personal_link_in_tx, key_fingerprint, read_chain, read_link, redacted_endpoint_label,
    replace_chain, reserve_model_key_attempt_in_worker_tx, seal_bearer, upsert_agent_pin,
    upsert_link, CostBearer, KeyLimitScope, MaxCostEstimateInput, ModelAllowance,
    ModelKeyStopReason, NewPersonalLink, PinKind, ProviderConfig, ProviderFormat, ProviderMode,
    ReserveAttemptRequest, ReserveTransmitRight, TeamLimitMode,
};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool};
use serde_json::json;
use uuid::Uuid;

fn production_code_only(source: &str) -> String {
    source
        .split("#[cfg(test)]")
        .next()
        .unwrap_or(source)
        .lines()
        .map(|line| line.split("//").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Structural guard (runs without PostgreSQL): pins that preview and pre-send share
/// `model_key_policy` entitlement evaluators, `live_key_failover.rs` no longer hardcodes
/// `TeamLimitMode::Free`, and `lib.rs` re-verifies pre-send eligibility before outbound send.
#[test]
fn ro5_wiring_shares_entitlement_evaluator_and_forbids_hardcoded_free_mode() {
    let failover_src = production_code_only(include_str!("../src/live_key_failover.rs"));
    let worker_lib_src = production_code_only(include_str!("../src/lib.rs"));

    for required in [
        "preview_model_entitlement(",
        "evaluate_model_entitlement_pre_send(",
        "judge_single_key_pre_call(",
        "self.config.team_limit_mode",
        "reverify_pre_send_guard(",
    ] {
        assert!(
            failover_src.contains(required),
            "live_key_failover.rs must contain `{required}`"
        );
    }
    assert!(
        !failover_src.contains("limit_mode: TeamLimitMode::Free"),
        "live_key_failover.rs must not hardcode TeamLimitMode::Free"
    );
    assert!(
        worker_lib_src.contains("reverify_pre_send_guard("),
        "lib.rs must run reverify_pre_send_guard before calling provider"
    );
}

const SEAL_LABEL: &str = "m7790-seal";
const CRED_PRIMARY: &str = "cred-primary-7790";
const CRED_HOP1: &str = "cred-hop1-7790";
const CRED_OWNER1: &str = "cred-owner1-7790";
const CRED_OWNER2: &str = "cred-owner2-7790";
const CRED_ENV: &str = "cred-env-7790";
const PRICED_MODEL: &str = "gpt-6-1-sol";
const PERSONAL_BASE: &str = "https://api.personal-7790.example/v1";
const TEAM_BASE: &str = "https://api.openai.com/v1";
const HOP1_BASE: &str = "https://api.hop1-7790.example/v1";

struct Fixture {
    ws: Uuid,
    owner: Uuid,
    teammate: Uuid,
    channel: Uuid,
    team_agent: Uuid,
    pinned_agent: Uuid,
    personal_agent: Uuid,
}

async fn reset_instance(su: &PgPool) {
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
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("clear table");
    }
}

async fn seed_fixture(su: &PgPool, tag: &str) -> Fixture {
    let f = Fixture {
        ws: Uuid::new_v4(),
        owner: Uuid::new_v4(),
        teammate: Uuid::new_v4(),
        channel: Uuid::new_v4(),
        team_agent: Uuid::new_v4(),
        pinned_agent: Uuid::new_v4(),
        personal_agent: Uuid::new_v4(),
    };
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(f.ws)
        .bind(format!("ws7790-{tag}-{}", &f.ws.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("workspace");
    for (id, kind, role, handle) in [
        (
            f.owner,
            "human",
            "owner",
            format!("o7790-{}", &f.owner.simple().to_string()[..6]),
        ),
        (
            f.teammate,
            "human",
            "member",
            format!("t7790-{}", &f.teammate.simple().to_string()[..6]),
        ),
        (
            f.team_agent,
            "agent",
            "member",
            format!("ta7790-{}", &f.team_agent.simple().to_string()[..6]),
        ),
        (
            f.pinned_agent,
            "agent",
            "member",
            format!("pa7790-{}", &f.pinned_agent.simple().to_string()[..6]),
        ),
        (
            f.personal_agent,
            "agent",
            "member",
            format!("per7790-{}", &f.personal_agent.simple().to_string()[..6]),
        ),
    ] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, 'active', $4, $4)",
        )
        .bind(id)
        .bind(f.ws)
        .bind(kind)
        .bind(handle)
        .execute(su)
        .await
        .expect("member");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, $3::membership_role)",
        )
        .bind(f.ws)
        .bind(id)
        .bind(role)
        .execute(su)
        .await
        .expect("ws_membership");
    }
    for agent in [f.team_agent, f.pinned_agent] {
        sqlx::query(
            "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, owner_human_id, \
                                classification, classification_status, classification_source, \
                                classified_at, max_concurrent_runs, max_run_steps) \
             VALUES ($1, $2, $3, 'agent', $4, $5, 'team', 'classified', 'team_registration', now(), 4, 50)",
        )
        .bind(agent)
        .bind(f.ws)
        .bind(PRICED_MODEL)
        .bind(TEAM_BASE)
        .bind(f.owner)
        .execute(su)
        .await
        .expect("team/pinned agent");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, owner_human_id, \
                            invocation_scope, uses_owner_key, classification, classification_status, \
                            classification_source, classified_at, max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, $3, 'agent', $4, $5, 'owner_only', true, 'personal', 'classified', \
                 'legacy_assigned_key', now(), 4, 50)",
    )
    .bind(f.personal_agent)
    .bind(f.ws)
    .bind(PRICED_MODEL)
    .bind(PERSONAL_BASE)
    .bind(f.owner)
    .execute(su)
    .await
    .expect("personal agent");

    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(f.channel)
        .bind(f.ws)
        .bind(format!(
            "c7790-{tag}-{}",
            &f.channel.simple().to_string()[..6]
        ))
        .execute(su)
        .await
        .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(f.channel)
        .bind(f.ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for id in [
        f.owner,
        f.teammate,
        f.team_agent,
        f.pinned_agent,
        f.personal_agent,
    ] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(f.ws)
        .bind(f.channel)
        .bind(id)
        .execute(su)
        .await
        .expect("membership");
    }
    f
}

async fn seed_team_keys(su: &PgPool, f: &Fixture, hop1_enabled: bool) -> (Uuid, Uuid) {
    let sealed_p = seal_bearer(CRED_PRIMARY, SEAL_LABEL).expect("seal primary");
    let sealed_h = seal_bearer(CRED_HOP1, SEAL_LABEL).expect("seal hop1");
    let ws = f.ws;
    let owner = f.owner;
    with_provider_link_admin_tx(su, ws, move |conn| {
        let sealed_p = sealed_p.clone();
        let sealed_h = sealed_h.clone();
        Box::pin(async move {
            upsert_link(
                conn,
                TEAM_BASE,
                &sealed_p,
                ProviderMode::ExternalHermes.as_str(),
                owner,
            )
            .await?;
            replace_chain(
                conn,
                &[(
                    1,
                    HOP1_BASE.to_string(),
                    sealed_h,
                    ProviderMode::ExternalHermes.as_str().to_string(),
                    hop1_enabled,
                )],
                owner,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("seed team keys");
    let mut conn = su.acquire().await.expect("conn");
    let primary_id = read_link(&mut conn)
        .await
        .expect("read_link")
        .expect("primary")
        .credential_id;
    let hop1_id = read_chain(&mut conn).await.expect("read_chain")[0].id;
    (primary_id, hop1_id)
}

async fn seed_owner_key(su: &PgPool, f: &Fixture, cred: &str) -> Uuid {
    let sealed = seal_bearer(cred, SEAL_LABEL).expect("seal personal");
    let fp = key_fingerprint(cred, SEAL_LABEL);
    let ws = f.ws;
    let owner = f.owner;
    let outcome = with_tenant_tx(su, ws, move |conn| {
        let sealed = sealed.clone();
        let fp = fp.clone();
        Box::pin(async move {
            issue_personal_link_in_tx(
                conn,
                ws,
                &NewPersonalLink {
                    owner_member_id: owner,
                    format: ProviderFormat::Openai,
                    base_url: PERSONAL_BASE,
                    bearer_ciphertext: &sealed,
                    key_fingerprint: &fp,
                    label: Some("personal-7790"),
                    issued_by: owner,
                },
            )
            .await
        })
    })
    .await
    .expect("issue personal link");
    match outcome {
        momo_settings::IssueOutcome::Issued(info) => info.id,
        other => panic!("unexpected personal issue outcome: {other:?}"),
    }
}

async fn enqueue_run(
    su: &PgPool,
    f: &Fixture,
    agent: Uuid,
    caller: Uuid,
    model: &str,
    prompt: &str,
) -> Uuid {
    let ws = f.ws;
    let ch = f.channel;
    let model = model.to_string();
    let prompt = prompt.to_string();
    with_tenant_tx(su, ws, move |conn| {
        let model = model.clone();
        let prompt = prompt.clone();
        Box::pin(async move {
            let sent = send_message_with_mentions_in_tx(
                conn,
                ws,
                NewMessage::text(ch, caller, prompt.clone()),
                SendExtras::default(),
            )
            .await?
            .expect("send trigger");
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
                    max_steps: 20,
                    depth: 0,
                    input: json!({ "prompt": prompt }),
                },
            )
            .await?;
            let payload = json!({
                "schema": "momo.agent_job.v0",
                "run_id": run.id,
                "channel_id": ch,
                "agent_member_id": agent,
                "trigger_message_id": sent.message.id,
                "author_member_id": caller,
                "model": model,
                "prompt": prompt,
                "recent_messages": [],
                "max_output_tokens": 128,
                "depth": 0,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            emit_outbox(
                conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent),
            )
            .await?;
            Ok(run.id)
        })
    })
    .await
    .expect("enqueue_run")
}

async fn attempt_count(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM model_key_attempt WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("attempt_count")
}

async fn message_count(su: &PgPool, ws: Uuid, ch: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2")
        .bind(ws)
        .bind(ch)
        .fetch_one(su)
        .await
        .expect("message_count")
}

fn worker_cfg(
    team_limit_mode: TeamLimitMode,
    meta: Vec<(Uuid, LiveKeyFailoverMeta)>,
) -> WorkerConfig {
    let mut cfg = WorkerConfig::for_target("postgres://unused/momo");
    cfg.provider_link_master_key = Some(SEAL_LABEL.to_string());
    cfg.provider = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: "https://env-7790.example/v1".to_string(),
        bearer: CRED_ENV.to_string(),
        allow_local_loopback: false,
    };
    cfg.live_key_failover_enabled = true;
    cfg.team_limit_mode = team_limit_mode;
    cfg.live_key_failover_meta = meta.into_iter().collect();
    cfg
}

/// AC1 · AC2 · AC3: preview == live send parity across team key, personal assigned key,
/// pinned key failure (0 fallback / 0 env key), teammate-call off vs on (owner pays),
/// PerMember without caller reservation -> 0 sends, and wrong requester / disallowed model.
#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0228 로5 #7790)"]
async fn ac1_ac2_ac3_preview_matches_live_send_across_personal_team_pinned_and_per_member() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let f = seed_fixture(&su, "parity").await;
    let (primary_id, _hop1_id) = seed_team_keys(&su, &f, true).await;
    let personal_id = seed_owner_key(&su, &f, CRED_OWNER1).await;

    // Pin pinned_agent to chain hop 1, then disable hop 1 so the pin fails.
    let ws = f.ws;
    let pinned_agent = f.pinned_agent;
    let owner = f.owner;
    with_provider_link_admin_tx(&su, ws, move |conn| {
        Box::pin(async move {
            upsert_agent_pin(
                conn,
                ws,
                pinned_agent,
                PinKind::TeamLink,
                Some(1),
                Some(&redacted_endpoint_label(HOP1_BASE)),
                owner,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("pin agent");

    let mut primary_meta = LiveKeyFailoverMeta::consented("org-primary");
    primary_meta.allowed_models = ModelAllowance::AllowList(vec![PRICED_MODEL.to_string()]);
    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(
            TeamLimitMode::Free,
            vec![(primary_id, primary_meta.clone())],
        ),
    );

    // 1. Allowed team key: preview allowed (0 reservations) == live send (1 call on primary).
    let team_run = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "team ok").await;
    let prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: team_run,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview team");
    assert!(prev.allowed);
    assert_eq!(prev.selected_key_id, Some(primary_id));
    assert_eq!(prev.reservations_made, 0);
    assert_eq!(
        prev.cost_bearer,
        Some(CostBearer::Caller { member_id: f.owner })
    );
    assert_eq!(attempt_count(&su, f.ws).await, 0, "preview must reserve 0");

    // Wrong requester on preview -> refused.
    let wrong_req = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: team_run,
            caller_member_id: Some(f.teammate),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview wrong req");
    assert!(!wrong_req.allowed);

    assert_eq!(worker.drain_once().await.expect("drain").answered, 1);
    assert_eq!(provider.calls().len(), 1);
    assert_eq!(provider.calls()[0].bearer, CRED_PRIMARY);
    assert_eq!(attempt_count(&su, f.ws).await, 1);

    // 2. Disallowed model -> preview refused, live send 0 calls.
    let bad_model_run =
        enqueue_run(&su, &f, f.team_agent, f.owner, "disallowed-model", "nope").await;
    let bad_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: bad_model_run,
            caller_member_id: Some(f.owner),
            model: "disallowed-model".to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview disallowed model");
    assert!(!bad_prev.allowed);
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 1);

    // 3. Pinned key failure (disable hop 1 while primary + env key are live):
    //    preview refused & live send produces 0 calls to primary or env key.
    let _ = seed_team_keys(&su, &f, false).await;
    let pin_run = enqueue_run(&su, &f, f.pinned_agent, f.owner, PRICED_MODEL, "pin fail").await;
    let pin_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.pinned_agent,
            run_id: pin_run,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview pin fail");
    assert!(!pin_prev.allowed);
    assert_eq!(pin_prev.selected_key_id, None);
    assert!(!pin_prev.env_fallback_allowed);
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 1);

    // 4. Personal assigned key: preview allowed -> revoke between preview & send -> 0 sends!
    let pers_rev_run =
        enqueue_run(&su, &f, f.personal_agent, f.owner, PRICED_MODEL, "pers rev").await;
    let pers_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.personal_agent,
            run_id: pers_rev_run,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview personal");
    assert!(pers_prev.allowed);
    assert_eq!(pers_prev.selected_key_id, Some(personal_id));
    assert_eq!(
        pers_prev.cost_bearer,
        Some(CostBearer::Owner { member_id: f.owner })
    );
    sqlx::query("UPDATE personal_provider_link SET revoked_at = now() WHERE id = $1")
        .bind(personal_id)
        .execute(&su)
        .await
        .expect("revoke personal");
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(
        provider.calls().len(),
        1,
        "revoked personal key must make 0 sends to any key or env"
    );

    // 5. AC2: Teammate calling OFF -> 0 calls; ON -> owner pays & 1 call on owner key.
    let personal_id2 = seed_owner_key(&su, &f, CRED_OWNER2).await;
    let off_run = enqueue_run(&su, &f, f.personal_agent, f.teammate, PRICED_MODEL, "off").await;
    let off_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.personal_agent,
            run_id: off_run,
            caller_member_id: Some(f.teammate),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview off");
    assert!(!off_prev.allowed);
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 1);

    let app = momo_app_pool().await;
    let p_agent = f.personal_agent;
    with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let s = momo_agent::teammate_call::server::setting_in_tx(
                conn,
                ws,
                p_agent,
                owner,
                Some(true),
            )
            .await?
            .expect("setting");
            assert!(s.enabled);
            Ok(())
        })
    })
    .await
    .expect("enable teammate call");

    let on_run = enqueue_run(&su, &f, f.personal_agent, f.teammate, PRICED_MODEL, "on").await;
    let on_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.personal_agent,
            run_id: on_run,
            caller_member_id: Some(f.teammate),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview on");
    assert!(on_prev.allowed);
    assert_eq!(on_prev.selected_key_id, Some(personal_id2));
    assert_eq!(
        on_prev.cost_bearer,
        Some(CostBearer::Owner { member_id: f.owner })
    );
    assert_eq!(worker.drain_once().await.expect("drain").answered, 1);
    assert_eq!(provider.calls().len(), 2);
    assert_eq!(provider.calls()[1].bearer, CRED_OWNER2);

    // 6. AC2: PerMember mode without caller reservation -> 0 sends, 0 new reservations.
    let (primary_id2, _) = seed_team_keys(&su, &f, true).await;
    let pm_worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(TeamLimitMode::PerMember, vec![(primary_id2, primary_meta)]),
    );
    let attempts_before = attempt_count(&su, f.ws).await;
    let pm_run = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "pm").await;
    let pm_prev = pm_worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: pm_run,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview per_member");
    assert!(!pm_prev.allowed);
    assert_eq!(
        pm_prev.stop_reason,
        Some(ModelKeyStopReason::MemberLimitReached)
    );
    assert_eq!(pm_worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 2);
    assert_eq!(attempt_count(&su, f.ws).await, attempts_before);
}

/// AC5: channel archive, private-channel access loss, expired deadline, concurrent revocation
/// race, and concurrent duplicate reservation idempotency (single effect).
#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0228 로5 #7790)"]
async fn ac5_revocation_race_archive_private_expiry_and_duplicate_idempotency() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let f = seed_fixture(&su, "race").await;
    let (primary_id, _) = seed_team_keys(&su, &f, true).await;
    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(TeamLimitMode::Free, vec![]),
    );

    // 1. Expired deadline -> preview refused, drain makes 0 sends & 0 writes.
    let exp_run = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "expired").await;
    sqlx::query("UPDATE agent_run SET deadline_at = now() - interval '10 seconds' WHERE id = $1")
        .bind(exp_run)
        .execute(&su)
        .await
        .expect("expire run");
    let msgs_before = message_count(&su, f.ws, f.channel).await;
    let exp_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: exp_run,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview expired");
    assert!(!exp_prev.allowed);
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 0);
    assert_eq!(message_count(&su, f.ws, f.channel).await, msgs_before);

    // 2. Private transition + caller removed -> 0 sends & 0 writes.
    let _priv_run = enqueue_run(&su, &f, f.team_agent, f.teammate, PRICED_MODEL, "priv").await;
    sqlx::query("UPDATE channel SET kind = 'private' WHERE id = $1")
        .bind(f.channel)
        .execute(&su)
        .await
        .expect("private");
    sqlx::query(
        "UPDATE membership SET left_at = now() WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(f.ws)
    .bind(f.channel)
    .bind(f.teammate)
    .execute(&su)
    .await
    .expect("remove caller");
    let msgs_before = message_count(&su, f.ws, f.channel).await;
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 0);
    assert_eq!(message_count(&su, f.ws, f.channel).await, msgs_before);

    // 3. Channel archived -> 0 sends & 0 writes (pre-send reverify guard + live drain).
    let arch_run = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "arch").await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(f.channel)
        .execute(&su)
        .await
        .expect("archive");
    let arch_guard = worker
        .reverify_pre_send_guard(
            f.ws,
            f.channel,
            f.team_agent,
            arch_run,
            Some(f.owner),
            false,
            None,
            None,
        )
        .await
        .expect("reverify archived");
    assert_eq!(
        arch_guard,
        PreSendGuardVerdict::SilentStop("channel_archived"),
        "pre-send guard must reject archived channel before outbound send"
    );
    let msgs_before = message_count(&su, f.ws, f.channel).await;
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 0);
    assert_eq!(message_count(&su, f.ws, f.channel).await, msgs_before);

    // Unarchive for race + idempotency tests.
    sqlx::query("UPDATE channel SET archived_at = NULL, kind = 'public' WHERE id = $1")
        .bind(f.channel)
        .execute(&su)
        .await
        .expect("unarchive");

    // 4. Concurrent personal-key revocation vs worker drain (`tokio::join!`).
    let personal_id = seed_owner_key(&su, &f, CRED_OWNER1).await;
    let _race_run = enqueue_run(&su, &f, f.personal_agent, f.owner, PRICED_MODEL, "race").await;
    let revoke_fut = async {
        sqlx::query("UPDATE personal_provider_link SET revoked_at = now() WHERE id = $1")
            .bind(personal_id)
            .execute(&su)
            .await
            .expect("revoke race");
    };
    let drain_fut = worker.drain_once();
    let (_, drain_res) = tokio::join!(revoke_fut, drain_fut);
    let answered = drain_res.expect("drain race").answered;
    assert!(answered <= 1);
    assert_eq!(provider.calls().len(), answered);
    // After revocation completed, a subsequent run must produce 0 sends.
    let calls_after_race = provider.calls().len();
    let _post_rev_run =
        enqueue_run(&su, &f, f.personal_agent, f.owner, PRICED_MODEL, "post-rev").await;
    assert_eq!(
        worker.drain_once().await.expect("drain post-rev").answered,
        0
    );
    assert_eq!(provider.calls().len(), calls_after_race);

    // 5. Concurrent duplicate reservation with the same idempotency key -> exactly 1 Granted.
    let dup_run = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "dup").await;
    let pool = momo_worker_pool().await;
    let req = ReserveAttemptRequest {
        workspace_id: f.ws,
        run_id: dup_run,
        call_seq: 1,
        attempt_no: 1,
        idempotency_key: format!("run:{dup_run}:call:1:attempt:1:key:{primary_id}"),
        key_ref_id: primary_id,
        key_scope: KeyLimitScope::Team,
        key_owner_member_id: None,
        model: PRICED_MODEL.to_string(),
        estimate: MaxCostEstimateInput {
            uncached_input_tokens: 16,
            max_output_tokens: 64,
            ..Default::default()
        },
        fallback_period_tz: "UTC".to_string(),
        task_limit_micro_usd: None,
        task_prior_confirmed_micro_usd: 0,
        task_prior_reserved_micro_usd: 0,
        workspace_limit_micro_usd: None,
        workspace_prior_confirmed_micro_usd: 0,
        workspace_prior_reserved_micro_usd: 0,
    };
    let call_reserve = |p: PgPool, r: ReserveAttemptRequest| async move {
        let ws = r.workspace_id;
        with_worker_key_ledger_tx(&p, ws, move |conn| {
            let r = r.clone();
            Box::pin(async move { reserve_model_key_attempt_in_worker_tx(conn, &r).await })
        })
        .await
        .expect("reserve")
    };
    let (r1, r2) = tokio::join!(
        call_reserve(pool.clone(), req.clone()),
        call_reserve(pool, req)
    );
    let granted = [r1.transmit_right(), r2.transmit_right()]
        .into_iter()
        .filter(|tr| matches!(tr, ReserveTransmitRight::Granted))
        .count();
    let replayed = [r1.transmit_right(), r2.transmit_right()]
        .into_iter()
        .filter(|tr| matches!(tr, ReserveTransmitRight::ReplayNoTransmitRight { .. }))
        .count();
    assert_eq!(granted, 1, "concurrent duplicate reserve must grant once");
    assert_eq!(
        replayed, 1,
        "second concurrent reserve must replay with 0 transmit right"
    );
}
