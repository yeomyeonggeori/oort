//! #7790 (로5) — model entitlement preview vs pre-send parity, live revocation/archive/private
//! guards, single-key no-fallback, legacy personal key owner-only vs shared-entitlement teammate
//! calling, failover-toggle parity (off & on), and read-only workspace/task spend parity.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test model_entitlement_parity_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::config::LiveKeyFailoverMeta;
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, MockChatProvider, ProviderEndpoint,
    ProviderError,
};
use momo_agent_worker::{
    AgentWorker, LiveEntitlementPreviewRequest, PreSendGuardVerdict, WorkerConfig,
};
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, with_worker_key_ledger_tx, PgPool};
use momo_messaging::{send_message_with_mentions_in_tx, NewMessage, SendExtras};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{
    issue_personal_link_in_tx, key_fingerprint, read_chain, read_link, read_model_rate_card_in_tx,
    redacted_endpoint_label, replace_chain, reserve_model_key_attempt_in_worker_tx, seal_bearer,
    settle_model_key_attempt_in_worker_tx, upsert_agent_pin, upsert_link, ActualUsageInput,
    CostBearer, KeyLimitScope, MaxCostEstimateInput, ModelAllowance, ModelKeyStopReason,
    NewPersonalLink, PinKind, ProviderConfig, ProviderFormat, ProviderMode, ReserveAttemptRequest,
    ReserveOutcome, ReserveTransmitRight, SettleAttemptRequest, TeamLimitMode,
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
/// `model_key_policy` entitlement evaluators, `live_key_failover.rs` reads authoritative
/// workspace/task budget totals and uses `FOR SHARE` for pre-send verification, never hardcodes
/// `TeamLimitMode::Free`, and `lib.rs` enforces the shared evaluator even with failover off and
/// settles revoked personal keys silently.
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
        "read_model_key_budget_totals_in_worker_tx(",
        "check_non_failover_pre_send_entitlement(",
        "FOR SHARE",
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
    for required in [
        "reverify_pre_send_guard(",
        "check_non_failover_pre_send_entitlement(",
        "settle_personal_key_revoked_silent(",
    ] {
        assert!(
            worker_lib_src.contains(required),
            "lib.rs must contain `{required}`"
        );
    }
}

const SEAL_LABEL: &str = "m7790-seal";
const CRED_PRIMARY: &str = "cred-primary-7790";
const CRED_HOP1: &str = "cred-hop1-7790";
const CRED_OWNER1: &str = "cred-owner1-7790";
const CRED_OWNER2: &str = "cred-owner2-7790";
const CRED_OWNER3: &str = "cred-owner3-7790";
const CRED_ENV: &str = "cred-env-7790";
const PRICED_MODEL: &str = "gpt-6-1-sol";
const DISALLOWED_PRICED_MODEL: &str = "gpt-6-luna";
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
    /// Legacy admin-assigned personal key agent (`uses_owner_key = true`, strictly owner-only).
    personal_agent: Uuid,
    /// Server personal agent on shared-allowed team credit (`uses_owner_key = false`).
    personal_team_credit_agent: Uuid,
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
        personal_team_credit_agent: Uuid::new_v4(),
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
        (
            f.personal_team_credit_agent,
            "agent",
            "member",
            format!(
                "ptc7790-{}",
                &f.personal_team_credit_agent.simple().to_string()[..6]
            ),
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
    .expect("personal legacy-key agent");

    // Server personal agent funded by team credit (shared-allowed entitlement when teammate calling is ON).
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, owner_human_id, \
                            invocation_scope, uses_owner_key, classification, classification_status, \
                            classification_source, classified_at, max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, $3, 'agent', $4, $5, 'workspace', false, 'personal', 'classified', \
                 'team_registration', now(), 4, 50)",
    )
    .bind(f.personal_team_credit_agent)
    .bind(f.ws)
    .bind(PRICED_MODEL)
    .bind(TEAM_BASE)
    .bind(f.owner)
    .execute(su)
    .await
    .expect("personal team-credit agent");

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
        f.personal_team_credit_agent,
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
    live_key_failover_enabled: bool,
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
    cfg.live_key_failover_enabled = live_key_failover_enabled;
    cfg.team_limit_mode = team_limit_mode;
    cfg.live_key_failover_meta = meta.into_iter().collect();
    cfg
}

/// Custom provider for testing mid-failover revocation: on the primary key call it returns a
/// pre-execution insufficient-balance 402 (which normally triggers failover to hop 1), optionally
/// archiving the channel in PostgreSQL before returning so the retry loop's final pre-send check
/// must catch the revocation and make 0 calls to hop 1.
struct FailoverRevocationProvider {
    su: PgPool,
    channel_id: Uuid,
    archive_on_primary_fail: bool,
    primary_calls: AtomicUsize,
    fallback_calls: AtomicUsize,
}

#[async_trait]
impl ChatProvider for FailoverRevocationProvider {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        _request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        if endpoint.bearer == CRED_PRIMARY {
            self.primary_calls.fetch_add(1, Ordering::SeqCst);
            if self.archive_on_primary_fail {
                sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
                    .bind(self.channel_id)
                    .execute(&self.su)
                    .await
                    .expect("archive channel mid-failover");
            }
            return Err(ProviderError::HttpStatus(
                402,
                r#"{"error":{"code":"insufficient_quota","message":"pre-execution insufficient balance"}}"#
                    .to_string(),
            ));
        }
        self.fallback_calls.fetch_add(1, Ordering::SeqCst);
        Ok(ChatCompletion {
            text: "fallback answered".to_string(),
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

/// AC1 · AC2 · AC3: preview == live send parity across BOTH `live_key_failover_enabled = false`
/// and `true`, team key, disallowed priced model, PerMember without caller reservation, pinned
/// key failure (0 fallback / 0 env key), revoked personal key (0 sends & 0 channel writes),
/// legacy personal assigned key strictly owner-only (even with teammate calling ON), and
/// shared-allowed personal agent on team credit (caller bears cost when teammate calling ON).
#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0228 로5 #7790)"]
async fn ac1_ac2_ac3_preview_matches_live_send_across_personal_team_pinned_and_per_member() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let f = seed_fixture(&su, "parity").await;
    let (primary_id, hop1_id) = seed_team_keys(&su, &f, true).await;
    let personal_id = seed_owner_key(&su, &f, CRED_OWNER1).await;

    // Pin pinned_agent to chain hop 1, then disable hop 1 later so the pin fails.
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
    let mut hop1_meta = LiveKeyFailoverMeta::consented("org-hop1");
    hop1_meta.allowed_models = ModelAllowance::AllowList(vec![PRICED_MODEL.to_string()]);
    let both_meta = vec![
        (primary_id, primary_meta.clone()),
        (hop1_id, hop1_meta.clone()),
    ];

    // 1 & 2 & 6 (High 3): Verify parity for BOTH `live_key_failover_enabled = false` (default)
    // and `live_key_failover_enabled = true`:
    //   - allowed model succeeds,
    //   - disallowed PRICED model produces 0 sends (proves allow-list, not missing pricing),
    //   - PerMember without caller reservation produces 0 sends & 0 new reservations.
    for failover_enabled in [false, true] {
        let provider = Arc::new(MockChatProvider::echo());
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            worker_cfg(failover_enabled, TeamLimitMode::Free, both_meta.clone()),
        );
        let attempts_before = attempt_count(&su, f.ws).await;

        // Allowed team key model: preview allowed (0 reservations) == live send (1 call on primary).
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
        assert!(prev.allowed, "failover={failover_enabled}: allowed model");
        assert_eq!(prev.selected_key_id, Some(primary_id));
        assert_eq!(prev.reservations_made, 0);
        assert_eq!(
            prev.cost_bearer,
            Some(CostBearer::Caller { member_id: f.owner })
        );
        assert_eq!(
            attempt_count(&su, f.ws).await,
            attempts_before,
            "preview must reserve 0"
        );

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
        let expected_attempts = if failover_enabled {
            attempts_before + 1
        } else {
            attempts_before
        };
        assert_eq!(attempt_count(&su, f.ws).await, expected_attempts);

        // Disallowed PRICED model -> preview refused (PermissionDenied), live send 0 calls.
        let bad_model_run = enqueue_run(
            &su,
            &f,
            f.team_agent,
            f.owner,
            DISALLOWED_PRICED_MODEL,
            "nope",
        )
        .await;
        let bad_prev = worker
            .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
                workspace_id: f.ws,
                channel_id: f.channel,
                agent_member_id: f.team_agent,
                run_id: bad_model_run,
                caller_member_id: Some(f.owner),
                model: DISALLOWED_PRICED_MODEL.to_string(),
                max_output_tokens: 128,
                prompt_chars: 16,
                is_welcome: false,
                expires_at_ms: None,
            })
            .await
            .expect("preview disallowed priced model");
        assert!(
            !bad_prev.allowed,
            "failover={failover_enabled}: disallowed priced model must be refused"
        );
        assert_eq!(
            bad_prev.stop_reason,
            Some(ModelKeyStopReason::PermissionDenied)
        );
        assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
        assert_eq!(
            provider.calls().len(),
            1,
            "failover={failover_enabled}: disallowed model must make 0 sends"
        );

        // PerMember mode without caller reservation -> 0 sends, 0 new reservations.
        let pm_worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            worker_cfg(
                failover_enabled,
                TeamLimitMode::PerMember,
                both_meta.clone(),
            ),
        );
        let pm_attempts_before = attempt_count(&su, f.ws).await;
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
        assert_eq!(
            provider.calls().len(),
            1,
            "failover={failover_enabled}: PerMember without reservation must make 0 sends"
        );
        assert_eq!(attempt_count(&su, f.ws).await, pm_attempts_before);
    }

    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(true, TeamLimitMode::Free, both_meta.clone()),
    );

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
    assert_eq!(provider.calls().len(), 0);

    // 4. High 2: Personal assigned key revoked between preview and send -> 0 sends AND 0 channel
    //    messages written (no system refusal notice).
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
    let msgs_before_rev = message_count(&su, f.ws, f.channel).await;
    sqlx::query("UPDATE personal_provider_link SET revoked_at = now() WHERE id = $1")
        .bind(personal_id)
        .execute(&su)
        .await
        .expect("revoke personal");
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(
        provider.calls().len(),
        0,
        "revoked personal key must make 0 sends to any key or env"
    );
    assert_eq!(
        message_count(&su, f.ws, f.channel).await,
        msgs_before_rev,
        "revoked personal key must write 0 channel messages (no system refusal notice)"
    );

    // 5. High 1 (AC2 · AC3): Legacy personal assigned key is STRICTLY owner-only even when
    //    teammate calling is enabled. Owner succeeds on owner key; colleague is refused in both
    //    preview and live send (0 calls, 0 channel writes). Colleague calling success is verified
    //    separately on the shared-allowed entitlement (personal agent on team credit).
    let personal_id2 = seed_owner_key(&su, &f, CRED_OWNER2).await;

    // 5a. Owner calling own legacy assigned key -> preview allowed & live send succeeds (1 call).
    let owner_run = enqueue_run(
        &su,
        &f,
        f.personal_agent,
        f.owner,
        PRICED_MODEL,
        "owner self",
    )
    .await;
    let owner_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.personal_agent,
            run_id: owner_run,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview owner self");
    assert!(owner_prev.allowed);
    assert_eq!(owner_prev.selected_key_id, Some(personal_id2));
    assert_eq!(
        owner_prev.cost_bearer,
        Some(CostBearer::Owner { member_id: f.owner })
    );
    assert_eq!(worker.drain_once().await.expect("drain").answered, 1);
    assert_eq!(provider.calls().len(), 1);
    assert_eq!(provider.calls()[0].bearer, CRED_OWNER2);

    // 5b. Colleague calling legacy assigned key with teammate calling OFF -> refused, 0 sends.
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

    // 5c. Enable teammate calling on legacy assigned key agent -> colleague STILL REFUSED
    //     (preview refused with PermissionDenied, 0 provider sends, 0 channel writes).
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
            .expect("setting legacy");
            assert!(s.enabled);
            Ok(())
        })
    })
    .await
    .expect("enable teammate call on legacy personal agent");

    let legacy_colleague_run = enqueue_run(
        &su,
        &f,
        f.personal_agent,
        f.teammate,
        PRICED_MODEL,
        "legacy colleague",
    )
    .await;
    let legacy_colleague_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: f.personal_agent,
            run_id: legacy_colleague_run,
            caller_member_id: Some(f.teammate),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview legacy colleague");
    assert!(
        !legacy_colleague_prev.allowed,
        "legacy assigned key must stay strictly owner-only even when teammate call is ON"
    );
    assert_eq!(
        legacy_colleague_prev.stop_reason,
        Some(ModelKeyStopReason::PermissionDenied)
    );
    let msgs_before_legacy_colleague = message_count(&su, f.ws, f.channel).await;
    assert_eq!(worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 1);
    assert_eq!(
        message_count(&su, f.ws, f.channel).await,
        msgs_before_legacy_colleague
    );

    // 5d. Positive control on shared-allowed entitlement: personal agent using team credit.
    //     Re-seed team keys so primary_id3 matches fresh metadata.
    let (primary_id3, hop1_id3) = seed_team_keys(&su, &f, true).await;
    let tc_worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(
            true,
            TeamLimitMode::Free,
            vec![
                (primary_id3, primary_meta.clone()),
                (hop1_id3, hop1_meta.clone()),
            ],
        ),
    );
    let ptc_agent = f.personal_team_credit_agent;
    // Before enabling teammate call -> colleague refused, 0 sends.
    let ptc_off_run = enqueue_run(&su, &f, ptc_agent, f.teammate, PRICED_MODEL, "ptc off").await;
    let ptc_off_prev = tc_worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: ptc_agent,
            run_id: ptc_off_run,
            caller_member_id: Some(f.teammate),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview ptc off");
    assert!(!ptc_off_prev.allowed);
    assert_eq!(tc_worker.drain_once().await.expect("drain").answered, 0);
    assert_eq!(provider.calls().len(), 1);

    // Enable teammate call on team-credit personal agent -> preview allowed (CALLER bears cost),
    // live send succeeds on team primary key.
    with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let s = momo_agent::teammate_call::server::setting_in_tx(
                conn,
                ws,
                ptc_agent,
                owner,
                Some(true),
            )
            .await?
            .expect("setting team-credit personal");
            assert!(s.enabled);
            Ok(())
        })
    })
    .await
    .expect("enable teammate call on team-credit personal agent");

    let ptc_on_run = enqueue_run(&su, &f, ptc_agent, f.teammate, PRICED_MODEL, "ptc on").await;
    let ptc_on_prev = tc_worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: f.ws,
            channel_id: f.channel,
            agent_member_id: ptc_agent,
            run_id: ptc_on_run,
            caller_member_id: Some(f.teammate),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 16,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview ptc on");
    assert!(ptc_on_prev.allowed);
    assert_eq!(ptc_on_prev.selected_key_id, Some(primary_id3));
    assert_eq!(
        ptc_on_prev.cost_bearer,
        Some(CostBearer::Caller {
            member_id: f.teammate
        })
    );
    assert_eq!(tc_worker.drain_once().await.expect("drain").answered, 1);
    assert_eq!(provider.calls().len(), 2);
    assert_eq!(provider.calls()[1].bearer, CRED_PRIMARY);
}

/// AC5 (High 2): expired deadline, private-channel access loss, channel archive, deterministic
/// revocation-before-send (proving 0 provider calls AND 0 channel writes on the exact same
/// request vs 1 answer in the unrevoked control), mid-failover revocation before fallback send,
/// and concurrent duplicate reservation idempotency (single effect).
#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0228 로5 #7790)"]
async fn ac5_revocation_race_archive_private_expiry_and_duplicate_idempotency() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let f = seed_fixture(&su, "race").await;
    let (primary_id, hop1_id) = seed_team_keys(&su, &f, true).await;
    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(true, TeamLimitMode::Free, vec![]),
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

    // Unarchive for deterministic revocation race, failover-retry revocation, and idempotency.
    sqlx::query("UPDATE channel SET archived_at = NULL, kind = 'public' WHERE id = $1")
        .bind(f.channel)
        .execute(&su)
        .await
        .expect("unarchive");

    // 4a. Deterministic revocation-first race on the SAME request:
    //     Hold a PG transaction that executes `UPDATE personal_provider_link SET revoked_at = now()`
    //     before the worker starts draining; the worker's `FOR SHARE` read blocks until the
    //     revocation commits, so revocation is guaranteed to finish BEFORE the final pre-send
    //     judgment. Must produce +0 provider calls AND +0 channel messages written.
    let personal_id = seed_owner_key(&su, &f, CRED_OWNER1).await;
    let _race_run = enqueue_run(&su, &f, f.personal_agent, f.owner, PRICED_MODEL, "race").await;
    let calls_before_race = provider.calls().len();
    let msgs_before_race = message_count(&su, f.ws, f.channel).await;

    let mut revoke_tx = su.begin().await.expect("begin revoke tx");
    sqlx::query("UPDATE personal_provider_link SET revoked_at = now() WHERE id = $1")
        .bind(personal_id)
        .execute(&mut *revoke_tx)
        .await
        .expect("uncommitted revoke");
    let commit_after_worker_enters = async {
        tokio::time::sleep(Duration::from_millis(60)).await;
        revoke_tx.commit().await.expect("commit revoke");
    };
    let (_, drain_res) = tokio::join!(commit_after_worker_enters, worker.drain_once());
    assert_eq!(
        drain_res.expect("drain race").answered,
        0,
        "revocation committed before send must answer 0"
    );
    assert_eq!(
        provider.calls().len(),
        calls_before_race,
        "revocation committed before send must make +0 provider calls"
    );
    assert_eq!(
        message_count(&su, f.ws, f.channel).await,
        msgs_before_race,
        "revocation committed before send must write +0 channel messages"
    );

    // 4b. Unrevoked positive control on the same agent/owner: answers exactly once (+1 call, +1 msg).
    let _active_personal_id = seed_owner_key(&su, &f, CRED_OWNER3).await;
    let _ctrl_run = enqueue_run(
        &su,
        &f,
        f.personal_agent,
        f.owner,
        PRICED_MODEL,
        "unrevoked",
    )
    .await;
    let calls_before_ctrl = provider.calls().len();
    let msgs_before_ctrl = message_count(&su, f.ws, f.channel).await;
    assert_eq!(worker.drain_once().await.expect("drain ctrl").answered, 1);
    assert_eq!(provider.calls().len(), calls_before_ctrl + 1);
    assert_eq!(provider.calls()[calls_before_ctrl].bearer, CRED_OWNER3);
    assert_eq!(
        message_count(&su, f.ws, f.channel).await,
        msgs_before_ctrl + 1
    );

    // 4c. Mid-failover revocation (High 2 retry loop final judgment):
    //     Primary returns pre-execution 402 AND archives the channel before hop 1 can run.
    //     The retry loop must re-verify before reserving/sending hop 1 -> 0 calls to hop 1,
    //     0 answers, +0 channel messages.
    let failover_meta = vec![
        (primary_id, LiveKeyFailoverMeta::consented("org-a")),
        (hop1_id, LiveKeyFailoverMeta::consented("org-b")),
    ];
    let archive_provider = Arc::new(FailoverRevocationProvider {
        su: su.clone(),
        channel_id: f.channel,
        archive_on_primary_fail: true,
        primary_calls: AtomicUsize::new(0),
        fallback_calls: AtomicUsize::new(0),
    });
    let fo_worker = AgentWorker::new(
        momo_worker_pool().await,
        archive_provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(true, TeamLimitMode::Free, failover_meta.clone()),
    );
    let _fo_rev_run = enqueue_run(
        &su,
        &f,
        f.team_agent,
        f.owner,
        PRICED_MODEL,
        "mid-failover archive",
    )
    .await;
    let msgs_before_fo_rev = message_count(&su, f.ws, f.channel).await;
    assert_eq!(
        fo_worker.drain_once().await.expect("drain fo rev").answered,
        0
    );
    assert_eq!(archive_provider.primary_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        archive_provider.fallback_calls.load(Ordering::SeqCst),
        0,
        "channel archived during attempt 1 must prevent hop 1 send"
    );
    assert_eq!(
        message_count(&su, f.ws, f.channel).await,
        msgs_before_fo_rev,
        "mid-failover revocation must write +0 channel messages"
    );

    // Positive control without archiving: primary 402 advances to hop 1 -> 1 answer (+1 msg).
    sqlx::query("UPDATE channel SET archived_at = NULL WHERE id = $1")
        .bind(f.channel)
        .execute(&su)
        .await
        .expect("unarchive after mid-failover");
    let ok_failover_provider = Arc::new(FailoverRevocationProvider {
        su: su.clone(),
        channel_id: f.channel,
        archive_on_primary_fail: false,
        primary_calls: AtomicUsize::new(0),
        fallback_calls: AtomicUsize::new(0),
    });
    let fo_ok_worker = AgentWorker::new(
        momo_worker_pool().await,
        ok_failover_provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(true, TeamLimitMode::Free, failover_meta),
    );
    let _fo_ok_run = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "failover ok").await;
    let msgs_before_fo_ok = message_count(&su, f.ws, f.channel).await;
    assert_eq!(
        fo_ok_worker
            .drain_once()
            .await
            .expect("drain fo ok")
            .answered,
        1
    );
    assert_eq!(ok_failover_provider.primary_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        ok_failover_provider.fallback_calls.load(Ordering::SeqCst),
        1
    );
    assert_eq!(
        message_count(&su, f.ws, f.channel).await,
        msgs_before_fo_ok + 1
    );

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

/// AC1 (High 4): Read-only preview aggregates the exact same workspace open-period balance
/// (including spend on non-candidate/retired keys) and per-run cumulative attempts as
/// `model_key_ledger_reserve`, with 0 reservations created by preview. Verifies exact-remaining
/// boundary (`remaining == request_max` -> allowed) vs 1 micro-USD short (`remaining == request_max - 1`
/// -> refused) for BOTH workspace monthly cap and task budget.
#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0228 로5 #7790)"]
async fn ac1_preview_matches_ledger_reserve_with_existing_workspace_and_task_spend() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let f = seed_fixture(&su, "budget").await;
    let (primary_id, _) = seed_team_keys(&su, &f, false).await;

    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        worker_cfg(
            true,
            TeamLimitMode::Free,
            vec![(primary_id, LiveKeyFailoverMeta::consented("org-primary"))],
        ),
    );
    let pool = momo_worker_pool().await;

    // Compute exact request max cost for `(prompt_chars = 20, max_output_tokens = 128)` on PRICED_MODEL.
    let estimate = MaxCostEstimateInput {
        uncached_input_tokens: 20,
        cache_write_tokens: 0,
        cache_read_tokens: 0,
        max_output_tokens: 128,
        max_reasoning_tokens: 0,
        max_tool_cost_micro_usd: 0,
    };
    let ws = f.ws;
    let rate_card = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move { read_model_rate_card_in_tx(conn, ws, PRICED_MODEL).await })
    })
    .await
    .expect("read rate card")
    .expect("PRICED_MODEL must have a rate card");
    let req_max = rate_card
        .estimate_max_cost_micro_usd_ceil(&estimate)
        .expect("estimate max cost");
    assert!(req_max > 0);

    // 1. Workspace monthly cap with prior settled spend on a NON-CANDIDATE (retired) key.
    let retired_key_id = Uuid::new_v4();
    let prior_run = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "prior").await;
    let prior_res = with_worker_key_ledger_tx(&pool, ws, move |conn| {
        let req = ReserveAttemptRequest {
            workspace_id: ws,
            run_id: prior_run,
            call_seq: 1,
            attempt_no: 1,
            idempotency_key: format!("run:{prior_run}:call:1:attempt:1:key:{retired_key_id}"),
            key_ref_id: retired_key_id,
            key_scope: KeyLimitScope::Team,
            key_owner_member_id: None,
            model: PRICED_MODEL.to_string(),
            estimate,
            fallback_period_tz: "UTC".to_string(),
            task_limit_micro_usd: None,
            task_prior_confirmed_micro_usd: 0,
            task_prior_reserved_micro_usd: 0,
            workspace_limit_micro_usd: None,
            workspace_prior_confirmed_micro_usd: 0,
            workspace_prior_reserved_micro_usd: 0,
        };
        Box::pin(async move { reserve_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
    .expect("reserve retired key");
    let prior_attempt_id = prior_res.attempt_id.expect("attempt id");
    let settled = with_worker_key_ledger_tx(&pool, ws, move |conn| {
        let req = SettleAttemptRequest {
            workspace_id: ws,
            run_id: prior_run,
            attempt_id: prior_attempt_id,
            settlement_idempotency_key: format!("settle:{prior_attempt_id}"),
            usage: ActualUsageInput {
                prompt_tokens: 50,
                completion_tokens: 40,
                ..Default::default()
            },
        };
        Box::pin(async move { settle_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
    .expect("settle retired key");
    let prior_ws_spent = settled.actual_cost_micro_usd.expect("settled actual cost");
    assert!(prior_ws_spent > 0);
    // Mark prior_run's outbox done so drain_once only targets the test runs below.
    sqlx::query("UPDATE outbox SET status = 'done', processed_at = now() WHERE workspace_id = $1")
        .bind(ws)
        .execute(&su)
        .await
        .expect("sweep prior outbox");

    // 1a. Workspace cap = prior_ws_spent + req_max - 1 (short by 1 micro-USD) ->
    //     preview refused (0 new reservations) AND real ledger reserve refused!
    let ws_run_short = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "ws short").await;
    sqlx::query("UPDATE workspace SET model_key_monthly_cap_micro_usd = $2 WHERE id = $1")
        .bind(ws)
        .bind(prior_ws_spent + req_max - 1)
        .execute(&su)
        .await
        .expect("set tight ws cap");
    let attempts_before = attempt_count(&su, ws).await;
    let ws_short_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: ws_run_short,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 20,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview ws short");
    assert!(
        !ws_short_prev.allowed,
        "workspace cap short by 1 micro-USD (including non-candidate key spend) must be refused in preview"
    );
    assert_eq!(
        ws_short_prev.stop_reason,
        Some(ModelKeyStopReason::BudgetExceeded)
    );
    assert_eq!(
        attempt_count(&su, ws).await,
        attempts_before,
        "preview must not change reservation count"
    );
    let ledger_ws_short = with_worker_key_ledger_tx(&pool, ws, move |conn| {
        let req = ReserveAttemptRequest {
            workspace_id: ws,
            run_id: ws_run_short,
            call_seq: 1,
            attempt_no: 1,
            idempotency_key: format!("run:{ws_run_short}:call:1:attempt:1:key:{primary_id}"),
            key_ref_id: primary_id,
            key_scope: KeyLimitScope::Team,
            key_owner_member_id: None,
            model: PRICED_MODEL.to_string(),
            estimate,
            fallback_period_tz: "UTC".to_string(),
            task_limit_micro_usd: None,
            task_prior_confirmed_micro_usd: 0,
            task_prior_reserved_micro_usd: 0,
            workspace_limit_micro_usd: Some(prior_ws_spent + req_max - 1),
            workspace_prior_confirmed_micro_usd: 0,
            workspace_prior_reserved_micro_usd: 0,
        };
        Box::pin(async move { reserve_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
    .expect("ledger ws short");
    assert_eq!(
        ledger_ws_short.outcome,
        ReserveOutcome::StopWorkspaceCapExceeded
    );

    // 1b. Workspace cap = prior_ws_spent + req_max (exact remaining == request_max) ->
    //     preview allowed (0 new reservations) AND real ledger reserve granted!
    sqlx::query("UPDATE workspace SET model_key_monthly_cap_micro_usd = $2 WHERE id = $1")
        .bind(ws)
        .bind(prior_ws_spent + req_max)
        .execute(&su)
        .await
        .expect("set exact ws cap");
    let attempts_before = attempt_count(&su, ws).await;
    let ws_exact_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: ws_run_short,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 20,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview ws exact");
    assert!(
        ws_exact_prev.allowed,
        "workspace cap exact fit (remaining == request_max) must be allowed in preview"
    );
    assert_eq!(
        attempt_count(&su, ws).await,
        attempts_before,
        "preview must not change reservation count"
    );
    let ledger_ws_exact = with_worker_key_ledger_tx(&pool, ws, move |conn| {
        let req = ReserveAttemptRequest {
            workspace_id: ws,
            run_id: ws_run_short,
            call_seq: 1,
            attempt_no: 2,
            idempotency_key: format!("run:{ws_run_short}:call:1:attempt:2:key:{primary_id}"),
            key_ref_id: primary_id,
            key_scope: KeyLimitScope::Team,
            key_owner_member_id: None,
            model: PRICED_MODEL.to_string(),
            estimate,
            fallback_period_tz: "UTC".to_string(),
            task_limit_micro_usd: None,
            task_prior_confirmed_micro_usd: 0,
            task_prior_reserved_micro_usd: 0,
            workspace_limit_micro_usd: Some(prior_ws_spent + req_max),
            workspace_prior_confirmed_micro_usd: 0,
            workspace_prior_reserved_micro_usd: 0,
        };
        Box::pin(async move { reserve_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
    .expect("ledger ws exact");
    assert_eq!(ledger_ws_exact.outcome, ReserveOutcome::Reserved);
    assert!(matches!(
        ledger_ws_exact.transmit_right(),
        ReserveTransmitRight::Granted
    ));

    // 2. Per-run task budget with prior settled attempt on the SAME `run_id`.
    sqlx::query("UPDATE workspace SET model_key_monthly_cap_micro_usd = NULL WHERE id = $1")
        .bind(ws)
        .execute(&su)
        .await
        .expect("clear ws cap");
    let task_run = enqueue_run(&su, &f, f.team_agent, f.owner, PRICED_MODEL, "task").await;
    let task_first = with_worker_key_ledger_tx(&pool, ws, move |conn| {
        let req = ReserveAttemptRequest {
            workspace_id: ws,
            run_id: task_run,
            call_seq: 1,
            attempt_no: 1,
            idempotency_key: format!("run:{task_run}:call:1:attempt:1:key:{primary_id}"),
            key_ref_id: primary_id,
            key_scope: KeyLimitScope::Team,
            key_owner_member_id: None,
            model: PRICED_MODEL.to_string(),
            estimate,
            fallback_period_tz: "UTC".to_string(),
            task_limit_micro_usd: None,
            task_prior_confirmed_micro_usd: 0,
            task_prior_reserved_micro_usd: 0,
            workspace_limit_micro_usd: None,
            workspace_prior_confirmed_micro_usd: 0,
            workspace_prior_reserved_micro_usd: 0,
        };
        Box::pin(async move { reserve_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
    .expect("reserve task attempt 1");
    let task_attempt_1_id = task_first.attempt_id.expect("task attempt 1 id");
    let task_settled = with_worker_key_ledger_tx(&pool, ws, move |conn| {
        let req = SettleAttemptRequest {
            workspace_id: ws,
            run_id: task_run,
            attempt_id: task_attempt_1_id,
            settlement_idempotency_key: format!("settle:{task_attempt_1_id}"),
            usage: ActualUsageInput {
                prompt_tokens: 30,
                completion_tokens: 20,
                ..Default::default()
            },
        };
        Box::pin(async move { settle_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
    .expect("settle task attempt 1");
    let prior_task_spent = task_settled
        .actual_cost_micro_usd
        .expect("task settled actual cost");
    assert!(prior_task_spent > 0);

    // 2a. Task limit = prior_task_spent + req_max - 1 (short by 1 micro-USD) ->
    //     preview refused (0 new reservations) AND ledger reserve refused!
    sqlx::query("UPDATE agent_run SET model_key_task_limit_micro_usd = $2 WHERE id = $1")
        .bind(task_run)
        .bind(prior_task_spent + req_max - 1)
        .execute(&su)
        .await
        .expect("set tight task cap");
    let attempts_before = attempt_count(&su, ws).await;
    let task_short_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: task_run,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 20,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview task short");
    assert!(
        !task_short_prev.allowed,
        "task cap short by 1 micro-USD after prior run spend must be refused in preview"
    );
    assert_eq!(
        task_short_prev.stop_reason,
        Some(ModelKeyStopReason::BudgetExceeded)
    );
    assert_eq!(
        attempt_count(&su, ws).await,
        attempts_before,
        "preview must not change reservation count"
    );
    let ledger_task_short = with_worker_key_ledger_tx(&pool, ws, move |conn| {
        let req = ReserveAttemptRequest {
            workspace_id: ws,
            run_id: task_run,
            call_seq: 2,
            attempt_no: 1,
            idempotency_key: format!("run:{task_run}:call:2:attempt:1:key:{primary_id}"),
            key_ref_id: primary_id,
            key_scope: KeyLimitScope::Team,
            key_owner_member_id: None,
            model: PRICED_MODEL.to_string(),
            estimate,
            fallback_period_tz: "UTC".to_string(),
            task_limit_micro_usd: Some(prior_task_spent + req_max - 1),
            task_prior_confirmed_micro_usd: 0,
            task_prior_reserved_micro_usd: 0,
            workspace_limit_micro_usd: None,
            workspace_prior_confirmed_micro_usd: 0,
            workspace_prior_reserved_micro_usd: 0,
        };
        Box::pin(async move { reserve_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
    .expect("ledger task short");
    assert_eq!(
        ledger_task_short.outcome,
        ReserveOutcome::StopTaskBudgetExceeded
    );

    // 2b. Task limit = prior_task_spent + req_max (exact remaining == request_max) ->
    //     preview allowed (0 new reservations) AND ledger reserve granted!
    sqlx::query("UPDATE agent_run SET model_key_task_limit_micro_usd = $2 WHERE id = $1")
        .bind(task_run)
        .bind(prior_task_spent + req_max)
        .execute(&su)
        .await
        .expect("set exact task cap");
    let attempts_before = attempt_count(&su, ws).await;
    let task_exact_prev = worker
        .preview_live_model_entitlement(&LiveEntitlementPreviewRequest {
            workspace_id: ws,
            channel_id: f.channel,
            agent_member_id: f.team_agent,
            run_id: task_run,
            caller_member_id: Some(f.owner),
            model: PRICED_MODEL.to_string(),
            max_output_tokens: 128,
            prompt_chars: 20,
            is_welcome: false,
            expires_at_ms: None,
        })
        .await
        .expect("preview task exact");
    assert!(
        task_exact_prev.allowed,
        "task cap exact fit (remaining == request_max) must be allowed in preview"
    );
    assert_eq!(
        attempt_count(&su, ws).await,
        attempts_before,
        "preview must not change reservation count"
    );
    let ledger_task_exact = with_worker_key_ledger_tx(&pool, ws, move |conn| {
        let req = ReserveAttemptRequest {
            workspace_id: ws,
            run_id: task_run,
            call_seq: 2,
            attempt_no: 2,
            idempotency_key: format!("run:{task_run}:call:2:attempt:2:key:{primary_id}"),
            key_ref_id: primary_id,
            key_scope: KeyLimitScope::Team,
            key_owner_member_id: None,
            model: PRICED_MODEL.to_string(),
            estimate,
            fallback_period_tz: "UTC".to_string(),
            task_limit_micro_usd: Some(prior_task_spent + req_max),
            task_prior_confirmed_micro_usd: 0,
            task_prior_reserved_micro_usd: 0,
            workspace_limit_micro_usd: None,
            workspace_prior_confirmed_micro_usd: 0,
            workspace_prior_reserved_micro_usd: 0,
        };
        Box::pin(async move { reserve_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
    .expect("ledger task exact");
    assert_eq!(ledger_task_exact.outcome, ReserveOutcome::Reserved);
    assert!(matches!(
        ledger_task_exact.transmit_right(),
        ReserveTransmitRight::Granted
    ));
}
