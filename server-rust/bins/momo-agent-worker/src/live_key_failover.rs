//! Live-reply team-key failover and ledger reservation/settlement wiring (아17, #7443).
//!
//! Ground truth:
//! * ADR-0135 증보 (2026-12-02) D1 · D2 · 불변식 1~4 · 「아17 · 전환과 예약」
//! * ADR-0147 증보 (2026-12-02) D1 · D2 (전송 전 비교 표 · 시도당 전송권 한 번)
//! * ADR-0228 D3 · 「아17 · 실제 답」
//!
//! ## Boundary & invariants
//!
//! 1. **Switch off (`live_key_failover_enabled == false`)**: this module is never entered.
//!    The worker keeps its exact pre-#7443 provider request count, order, and response with
//!    0 ledger reservations.
//! 2. **Pre-send candidate evaluation & atomic reservation**: calls [`evaluate_candidates`]
//!    and [`reserve_model_key_attempt_in_worker_tx`] before every outbound transmission.
//!    Only [`ReserveTransmitRight::Granted`] authorizes sending. Denied reservations
//!    (limit exceeded, workspace/task cap exceeded, missing pricing) produce 0 transmissions.
//! 3. **Exact single-transition settlement / release**:
//!    * Provider success → [`settle_model_key_attempt_in_worker_tx`] once (`reserved` → `settled`).
//!    * Confirmed pre-execution rejection → [`release_model_key_attempt_in_worker_tx`] once
//!      (`reserved` → `released`).
//!    * Unknown outcome / partial output / timeout / bare 429 / 5xx on a priced reservation →
//!      [`mark_unknown_model_key_attempt_in_worker_tx`] once (`reserved` → `unknown`, stamping
//!      immutable `unknown_marked_at` for the 15-minute cooldown), 0 failover transmissions,
//!      0 outbox retries (ADR-0147 D2 4 · 6, #7701).
//! 4. **Post-failure failover gate**: uses ONLY [`evaluate_after_attempt_failure`] (which
//!    gates strictly on `allows_next_candidate_after_send()` — `PreExecutionInsufficientBalance`
//!    only). Enforces max 1 alternate-key transmission per job, carries forward the job's
//!    exhausted billing organizations, and verifies both cost-account budgets and prior consent.
//! 5. **Secret & code-name hygiene**: raw API keys and fingerprints never enter policy structs,
//!    logs, or errors. Internal `ModelKeyStopReason` code names (e.g. `"active_reservation_held"`)
//!    are never emitted in user-facing responses or notifications.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use momo_db::{with_tenant_tx, with_worker_key_ledger_tx};
use momo_outbox::ClaimedAgentJob;
use momo_settings::{
    decrypt_chain_entry, decrypt_chain_entry_for_vault, decrypt_link, decrypt_link_for_vault,
    evaluate_after_attempt_failure, evaluate_candidates, is_unsafe_secret,
    mark_unknown_model_key_attempt_in_worker_tx, read_chain, read_link,
    read_model_key_period_state_in_worker_tx, read_model_key_unknown_state_in_worker_tx,
    read_model_rate_card_in_tx, read_workspace_and_task_caps_in_tx,
    release_model_key_attempt_in_worker_tx, reserve_model_key_attempt_in_worker_tx,
    settle_model_key_attempt_in_worker_tx, url_host, ActualUsageInput, AttemptCostState,
    BillingOrg, BudgetWindowState, CandidateEvaluationInput, FailoverPriorConsent,
    JobFailoverContext, KeyCandidate, KeyCandidateSource, KeyLimitScope, KeyUsagePurpose,
    LinkCredential, LiveCallFailure, MaxCostEstimateInput, ModelCallKind, ModelKeyDbCaps,
    ProviderFormat, ProviderSource, ReserveAttemptRequest, ReserveTransmitRight,
    SelectedEntitlement, SettleAttemptRequest, StoredChainEntry, StoredProviderLink,
    TeamCostAttribution, TeamLimitMode,
};
use uuid::Uuid;

use crate::partial;
use crate::payload::AgentJobPayload;
use crate::provider::{
    ChatCompletion, ChatRequest, ChatUsage, DeltaSink, ProviderEndpoint, ProviderError,
    ProviderWire,
};
use crate::stream;
use crate::{now_ms, redact_secrets, success_props, AgentWorker, LinkVaultMeta, ResolvedTransport};

/// Pin context carried from the turn's pin resolution into live-key failover.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LiveKeyPinContext {
    NotPinned,
    PinnedTeamLink { key_ref_id: Uuid },
}

/// Per-job mutable failover state carried across model calls within one run.
#[derive(Debug, Default)]
pub(crate) struct LiveKeyJobState {
    /// Alternate-key outbound transmissions used after the first send in this job (max 1).
    pub alternate_transmissions_used: usize,
    /// Billing organizations confirmed to have pre-execution insufficient balance in this job.
    pub exhausted_billing_orgs: Vec<BillingOrg>,
}

/// Result of executing one live model call through the candidate/ledger failover gate.
pub(crate) enum LiveCallExecution {
    /// Model answered with text or tool calls; ledger attempt was settled once.
    Succeeded {
        completion: ChatCompletion,
        used_transport: ResolvedTransport,
    },
    /// Model returned HTTP 200 with empty text and no tool calls (settled, never failed over).
    EmptyCompletion { endpoint: ProviderEndpoint },
    /// Private tool loop wall-clock deadline expired mid-call (not released, never failed over).
    LoopTimedOut,
    /// Provider call failed and failover was not permitted or exhausted.
    ProviderFailed {
        error: ProviderError,
        reason: String,
        endpoint: ProviderEndpoint,
    },
    /// Stopped before outbound transmission (policy stop, ledger denial, or ledger error).
    StoppedBeforeSend {
        reason: String,
        endpoint: ProviderEndpoint,
    },
}

/// Delta sink wrapper that synchronously records whether ANY partial text delta was emitted
/// before a streaming attempt ended or failed.
struct TrackingDeltaSink<'a> {
    inner: &'a dyn DeltaSink,
    saw_delta: Arc<AtomicBool>,
}

impl DeltaSink for TrackingDeltaSink<'_> {
    fn text_delta(&self, delta: &str) {
        if !delta.is_empty() {
            self.saw_delta.store(true, Ordering::SeqCst);
        }
        self.inner.text_delta(delta);
    }
}

/// Infer canonical provider id (`"openai"`, `"anthropic"`, `"xai"`, `"openrouter"`) from
/// stored endpoint URL, format label, and credential kind (no secrets inspected).
pub(crate) fn infer_provider_id(
    base_url: &str,
    provider_format: Option<&str>,
    is_anthropic_cred: bool,
) -> String {
    if is_anthropic_cred {
        return "anthropic".to_string();
    }
    if let Some(host) = url_host(base_url) {
        match host.to_ascii_lowercase().as_str() {
            "api.openai.com" => return "openai".to_string(),
            "api.anthropic.com" => return "anthropic".to_string(),
            "api.x.ai" => return "xai".to_string(),
            "openrouter.ai" => return "openrouter".to_string(),
            _ => {}
        }
    }
    match ProviderFormat::from_label(provider_format) {
        Some(ProviderFormat::Anthropic) => "anthropic".to_string(),
        Some(ProviderFormat::Openai) | None => "openai".to_string(),
    }
}

fn chat_usage_to_actual(usage: Option<ChatUsage>) -> ActualUsageInput {
    match usage {
        Some(u) => ActualUsageInput {
            prompt_tokens: u32::try_from(u.prompt_tokens.max(0)).unwrap_or(0),
            completion_tokens: u32::try_from(u.completion_tokens.max(0)).unwrap_or(0),
            cache_write_tokens: 0,
            cached_tokens: u32::try_from(u.cached_tokens.max(0)).unwrap_or(0),
            reasoning_tokens: u32::try_from(u.reasoning_tokens.max(0)).unwrap_or(0),
            tool_cost_micro_usd: 0,
        },
        None => ActualUsageInput::default(),
    }
}

fn build_workspace_budget_window(
    cap_micro_usd: Option<i64>,
    candidates: &[KeyCandidate],
) -> Option<BudgetWindowState> {
    let limit = cap_micro_usd?;
    let mut confirmed: i64 = 0;
    let mut active: i64 = 0;
    let mut unknown: i64 = 0;
    for cand in candidates {
        confirmed = confirmed.saturating_add(cand.confirmed_spent_micro_usd.max(0));
        active = active.saturating_add(cand.active_reserved_micro_usd.max(0));
        unknown = unknown.saturating_add(cand.unknown_reserved_micro_usd.max(0));
    }
    Some(BudgetWindowState {
        limit_micro_usd: limit,
        confirmed_spent_micro_usd: confirmed,
        active_reserved_micro_usd: active,
        unknown_reserved_micro_usd: unknown,
    })
}

fn build_task_budget_window(cap_micro_usd: Option<i64>) -> Option<BudgetWindowState> {
    cap_micro_usd.map(|limit| BudgetWindowState {
        limit_micro_usd: limit,
        confirmed_spent_micro_usd: 0,
        active_reserved_micro_usd: 0,
        unknown_reserved_micro_usd: 0,
    })
}

fn should_mark_attempt_unknown(
    cost_state: AttemptCostState,
    confirmed_pre_execution_rejection: bool,
) -> bool {
    cost_state == AttemptCostState::Priced && !confirmed_pre_execution_rejection
}

impl AgentWorker {
    async fn mark_attempt_unknown_if_priced(
        &self,
        outbox_id: i64,
        workspace_id: Uuid,
        run_id: Uuid,
        attempt_id: Uuid,
        cost_state: AttemptCostState,
        requester_member_id: Option<Uuid>,
    ) {
        if !should_mark_attempt_unknown(cost_state, false) {
            return;
        }
        if let Err(mark_err) = with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                mark_unknown_model_key_attempt_in_worker_tx(
                    conn,
                    workspace_id,
                    run_id,
                    attempt_id,
                    requester_member_id,
                )
                .await
            })
        })
        .await
        {
            tracing::warn!(
                outbox_id,
                run_id = %run_id,
                attempt_id = %attempt_id,
                error = %mark_err,
                "model key attempt mark_unknown failed after lost response"
            );
        }
    }
    fn open_primary_for_failover(&self, stored: &StoredProviderLink) -> Option<ResolvedTransport> {
        let master_key = self.config.provider_link_master_key.as_deref()?;
        let decrypted = if stored.is_confirmed_unmigrated() {
            if !self.config.model_vault_legacy_read_enabled {
                return None;
            }
            decrypt_link(stored, master_key).ok()?
        } else {
            let reader = self.model_vault_reader(master_key).ok()?;
            decrypt_link_for_vault(stored, &reader).ok()?
        };
        if !decrypted.is_usable() {
            return None;
        }
        // ADR-0228 D4: legacy server OAuth subscription envelopes are excluded from model key failover.
        if decrypted.credential.as_openai_oauth().is_some() {
            return None;
        }
        let bearer = decrypted.bearer.trim();
        if bearer.is_empty() || is_unsafe_secret(bearer) {
            return None;
        }
        let wire = ProviderWire::for_credential(&decrypted.credential);
        Some(ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: decrypted.base_url,
                bearer: decrypted.bearer,
                source: ProviderSource::Database.as_str(),
                wire,
                account_id: None,
            },
            credential: decrypted.credential,
            link_updated_at_ms: Some(stored.updated_at_ms),
            link_vault_meta: Some(Box::new(LinkVaultMeta {
                credential_id: stored.credential_id,
                base_url: stored.base_url.clone(),
                provider_format: stored.provider_format.clone(),
                envelope_format: stored.envelope.envelope_format,
                body_generation: stored
                    .envelope
                    .body_generation
                    .and_then(|v| u32::try_from(v).ok()),
            })),
            key_ref_id: Some(stored.credential_id),
        })
    }

    fn open_chain_entry_for_failover(&self, entry: &StoredChainEntry) -> Option<ResolvedTransport> {
        if !entry.enabled {
            return None;
        }
        let master_key = self.config.provider_link_master_key.as_deref()?;
        let decrypted = if entry.is_confirmed_unmigrated() {
            if !self.config.model_vault_legacy_read_enabled {
                return None;
            }
            decrypt_chain_entry(entry, master_key)?
        } else {
            let reader = self.model_vault_reader(master_key).ok()?;
            decrypt_chain_entry_for_vault(entry, &reader).ok()?
        };
        if decrypted.base_url.trim().is_empty()
            || decrypted.bearer.trim().is_empty()
            || is_unsafe_secret(&decrypted.bearer)
        {
            return None;
        }
        let credential = LinkCredential::parse(&decrypted.bearer);
        if credential.as_openai_oauth().is_some() || !credential.is_present() {
            return None;
        }
        let presentable = credential.presentable_bearer().to_string();
        if presentable.trim().is_empty() || is_unsafe_secret(&presentable) {
            return None;
        }
        let wire = if matches!(
            ProviderFormat::from_label(entry.provider_format.as_deref()),
            Some(ProviderFormat::Anthropic)
        ) {
            ProviderWire::AnthropicMessages
        } else {
            ProviderWire::for_credential(&credential)
        };
        Some(ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: decrypted.base_url,
                bearer: presentable,
                source: ProviderSource::Database.as_str(),
                wire,
                account_id: None,
            },
            credential,
            link_updated_at_ms: None,
            link_vault_meta: None,
            key_ref_id: Some(entry.id),
        })
    }

    async fn refresh_candidate_ledger_states(
        &self,
        workspace_id: Uuid,
        run_id: Uuid,
        requester_member_id: Option<Uuid>,
        eval_input: &mut CandidateEvaluationInput,
    ) -> Result<ModelKeyDbCaps, momo_db::DbError> {
        let mut latest_server_now_ms: Option<i64> = None;
        for cand in &mut eval_input.candidates {
            let key_id = cand.key_id;
            let (state, unknown_state) =
                with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
                    Box::pin(async move {
                        let state = read_model_key_period_state_in_worker_tx(
                            conn,
                            workspace_id,
                            key_id,
                            "UTC",
                        )
                        .await?;
                        let unknown = read_model_key_unknown_state_in_worker_tx(
                            conn,
                            workspace_id,
                            key_id,
                            requester_member_id,
                        )
                        .await?;
                        Ok((state, unknown))
                    })
                })
                .await?;
            cand.optional_limit_micro_usd = state.optional_limit.as_opt_micro_usd();
            cand.confirmed_spent_micro_usd = state.confirmed_spent_micro_usd;
            cand.active_reserved_micro_usd = state.active_reserved_micro_usd;
            cand.unknown_reserved_micro_usd = state.unknown_reserved_micro_usd;
            cand.unknown_count = u32::try_from(unknown_state.pending_unknown_count).unwrap_or(0);
            cand.last_unknown_at_ms = unknown_state
                .last_unknown_at
                .map(|ts| ts.timestamp_millis());
            latest_server_now_ms = Some(unknown_state.server_now.timestamp_millis());
        }

        let db_caps = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(
                async move { read_workspace_and_task_caps_in_tx(conn, workspace_id, run_id).await },
            )
        })
        .await?;

        eval_input.workspace_monthly_cap = build_workspace_budget_window(
            db_caps.workspace_monthly_cap_micro_usd,
            &eval_input.candidates,
        );
        eval_input.task_budget = build_task_budget_window(db_caps.task_limit_micro_usd);
        eval_input.now_ms = latest_server_now_ms.unwrap_or_else(now_ms);
        Ok(db_caps)
    }

    async fn detect_app_content_read(
        &self,
        workspace_id: Uuid,
        payload: &AgentJobPayload,
    ) -> Result<bool, momo_db::DbError> {
        // Fail closed on the raw projection too: a non-empty `tool_grants` array whose entries do not
        // decode into grants (e.g. a missing `tool_name`) must not read as "no app content".
        if payload
            .tool_grants
            .as_ref()
            .and_then(|value| value.as_array())
            .is_some_and(|entries| !entries.is_empty())
        {
            return Ok(true);
        }
        if payload.grants().is_some_and(|grants| !grants.is_empty()) {
            return Ok(true);
        }
        let agent_member_id = payload.agent_member_id;
        let connector_owner = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                momo_agent::agent_connector_owner_in_tx(conn, workspace_id, agent_member_id).await
            })
        })
        .await?;
        Ok(connector_owner.is_some())
    }

    /// Execute one live model call under the 아17 policy + ledger reservation + post-failure
    /// failover gate. Only called when `self.config.live_key_failover_enabled == true`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn execute_live_call_with_failover(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        call_seq: i32,
        initial_transport: &ResolvedTransport,
        request: &ChatRequest,
        prompt_chars: usize,
        no_stream: bool,
        started_address: momo_agent::AgentRunAddress,
        quoted_message_id: Option<Uuid>,
        answer_root_id: Option<Uuid>,
        turn_started: Instant,
        turn_deadline: Duration,
        iteration: usize,
        pin_ctx: LiveKeyPinContext,
        used_private_tool: bool,
        job_state: &mut LiveKeyJobState,
        read_floor_snapshot: crate::read_floor::ReadFloorSnapshot,
    ) -> LiveCallExecution {
        let workspace_id = job.workspace_id;

        if self.check_vault_epoch_gate().await.is_err() {
            return LiveCallExecution::StoppedBeforeSend {
                reason: "model vault requires restore reconciliation before outbound calls"
                    .to_string(),
                endpoint: initial_transport.endpoint.clone(),
            };
        }

        // 1. Load primary (`provider_link`) and fallback hops (`provider_link_chain`) from PG.
        let (stored_primary, stored_chain) = {
            let mut conn = match self.pool.acquire().await {
                Ok(conn) => conn,
                Err(_) => {
                    return LiveCallExecution::StoppedBeforeSend {
                        reason: "model key store unavailable".to_string(),
                        endpoint: initial_transport.endpoint.clone(),
                    };
                }
            };
            let primary = match read_link(&mut conn).await {
                Ok(p) => p,
                Err(_) => {
                    return LiveCallExecution::StoppedBeforeSend {
                        reason: "model key store unavailable".to_string(),
                        endpoint: initial_transport.endpoint.clone(),
                    };
                }
            };
            let chain = match read_chain(&mut conn).await {
                Ok(c) => c,
                Err(_) => {
                    return LiveCallExecution::StoppedBeforeSend {
                        reason: "model key chain unavailable".to_string(),
                        endpoint: initial_transport.endpoint.clone(),
                    };
                }
            };
            (primary, chain)
        };

        // 2. Build non-secret `KeyCandidate` entries paired with in-memory decrypted transports.
        let mut transports: HashMap<Uuid, ResolvedTransport> = HashMap::new();
        let mut candidates: Vec<KeyCandidate> = Vec::new();
        let mut primary_provider: Option<String> = None;

        if let Some(stored) = &stored_primary {
            if let Some(t) = self.open_primary_for_failover(stored) {
                let key_id = stored.credential_id;
                let meta = self
                    .config
                    .live_key_failover_meta
                    .get(&key_id)
                    .cloned()
                    .unwrap_or_default();
                let is_anthropic = matches!(t.credential, LinkCredential::AnthropicKey(_))
                    || t.endpoint.wire == ProviderWire::AnthropicMessages;
                let provider = meta.provider_override.clone().unwrap_or_else(|| {
                    infer_provider_id(
                        &stored.base_url,
                        stored.provider_format.as_deref(),
                        is_anthropic,
                    )
                });
                primary_provider = Some(provider.clone());
                candidates.push(KeyCandidate {
                    key_id,
                    workspace_id: None,
                    source: KeyCandidateSource::InstallTeamPrimary,
                    provider,
                    allowed_models: meta.allowed_models,
                    enabled: true,
                    revoked: false,
                    workspace_suspended: false,
                    usage_flags: meta.usage_flags,
                    billing_org: meta.billing_org,
                    confirmed_spent_micro_usd: 0,
                    optional_limit_micro_usd: None,
                    active_reserved_micro_usd: 0,
                    unknown_reserved_micro_usd: 0,
                    unknown_count: 0,
                    confirmation_hold: false,
                    last_unknown_at_ms: None,
                });
                transports.insert(key_id, t);
            }
        }

        for entry in &stored_chain {
            let Some(t) = self.open_chain_entry_for_failover(entry) else {
                continue;
            };
            let Ok(pos) = u8::try_from(entry.position) else {
                continue;
            };
            let key_id = entry.id;
            let meta = self
                .config
                .live_key_failover_meta
                .get(&key_id)
                .cloned()
                .unwrap_or_default();
            let is_anthropic = matches!(t.credential, LinkCredential::AnthropicKey(_))
                || t.endpoint.wire == ProviderWire::AnthropicMessages;
            let provider = meta.provider_override.clone().unwrap_or_else(|| {
                infer_provider_id(
                    &entry.base_url,
                    entry.provider_format.as_deref(),
                    is_anthropic,
                )
            });
            candidates.push(KeyCandidate {
                key_id,
                workspace_id: None,
                source: KeyCandidateSource::InstallTeamFallback { position: pos },
                provider,
                allowed_models: meta.allowed_models,
                enabled: entry.enabled,
                revoked: false,
                workspace_suspended: false,
                usage_flags: meta.usage_flags,
                billing_org: meta.billing_org,
                confirmed_spent_micro_usd: 0,
                optional_limit_micro_usd: None,
                active_reserved_micro_usd: 0,
                unknown_reserved_micro_usd: 0,
                unknown_count: 0,
                confirmation_hold: false,
                last_unknown_at_ms: None,
            });
            transports.insert(key_id, t);
        }

        // Exclude billing organizations already confirmed exhausted earlier in this same job
        // (e.g. a previous private-tool loop iteration in the same run) so no candidate from an
        // exhausted org is re-selected or transmitted to again (AC5).
        if !job_state.exhausted_billing_orgs.is_empty() {
            candidates.retain(|cand| {
                job_state
                    .exhausted_billing_orgs
                    .iter()
                    .all(|exhausted| cand.billing_org.is_confirmed_different_from(exhausted))
            });
        }

        // Determine requested provider from pinned key (if pinned) or primary key.
        let requested_provider = match pin_ctx {
            LiveKeyPinContext::PinnedTeamLink { key_ref_id } => candidates
                .iter()
                .find(|c| c.key_id == key_ref_id)
                .map(|c| c.provider.clone()),
            LiveKeyPinContext::NotPinned => primary_provider.clone(),
        }
        .unwrap_or_else(|| {
            infer_provider_id(
                &initial_transport.endpoint.base_url,
                None,
                initial_transport.endpoint.wire == ProviderWire::AnthropicMessages,
            )
        });

        // 3. Build entitlement, purpose, and prior consent.
        let caller_member_id = payload.approved_by.or(payload.author_member_id);
        let ledger_requester_id = if payload.is_welcome() {
            None
        } else {
            caller_member_id
        };
        let attribution = if payload.is_welcome() {
            TeamCostAttribution::WorkspaceOwned
        } else if let Some(member_id) = caller_member_id {
            TeamCostAttribution::HumanMember { member_id }
        } else {
            TeamCostAttribution::Unidentified
        };
        let entitlement = match pin_ctx {
            LiveKeyPinContext::PinnedTeamLink { key_ref_id } => SelectedEntitlement::PinnedLink {
                pinned_key_id: key_ref_id,
                uses_team_credit: true,
                limit_mode: TeamLimitMode::Free,
                attribution,
            },
            LiveKeyPinContext::NotPinned => SelectedEntitlement::TeamCredit {
                limit_mode: TeamLimitMode::Free,
                attribution,
            },
        };
        let purpose = if payload.is_welcome() {
            KeyUsagePurpose::AutomatedWork
        } else {
            KeyUsagePurpose::TeamAgentReply
        };

        // Fail closed: if we cannot verify app-content status, forbid failover.
        let app_content_read = self
            .detect_app_content_read(workspace_id, payload)
            .await
            .unwrap_or(true);
        let consented_key_ids: Vec<Uuid> = candidates
            .iter()
            .filter(|c| {
                self.config
                    .live_key_failover_meta
                    .get(&c.key_id)
                    .is_some_and(|meta| meta.prior_consent_granted)
            })
            .map(|c| c.key_id)
            .collect();
        let prior_consent = FailoverPriorConsent {
            alternate_key_consented: !consented_key_ids.is_empty(),
            app_content_read,
            consented_attribution: None,
            consented_key_ids: Some(consented_key_ids),
        };

        // 4. Compute request max-cost estimate input matching outbound `request.max_tokens`.
        let max_output_tokens = request
            .max_tokens
            .unwrap_or(self.config.max_output_tokens)
            .max(1) as u32;
        let estimate = MaxCostEstimateInput {
            uncached_input_tokens: prompt_chars.max(1) as u64,
            cache_write_tokens: 0,
            cache_read_tokens: 0,
            max_output_tokens,
            max_reasoning_tokens: 0,
            max_tool_cost_micro_usd: 0,
        };
        let model_for_pricing = request.model.clone();
        let rate_card = match with_tenant_tx(&self.pool, workspace_id, move |conn| {
            let model_for_pricing = model_for_pricing.clone();
            Box::pin(async move {
                read_model_rate_card_in_tx(conn, workspace_id, &model_for_pricing).await
            })
        })
        .await
        {
            Ok(card) => card,
            Err(_) => {
                return LiveCallExecution::StoppedBeforeSend {
                    reason: "model pricing unavailable".to_string(),
                    endpoint: initial_transport.endpoint.clone(),
                };
            }
        };
        let estimated_max_cost_micro_usd = rate_card
            .as_ref()
            .and_then(|card| card.estimate_max_cost_micro_usd_ceil(&estimate).ok());

        let mut eval_input = CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id,
            caller_member_id,
            entitlement,
            provider: requested_provider,
            model: request.model.clone(),
            purpose,
            estimated_max_cost_micro_usd,
            // Initial placeholder only; populated immediately below by
            // `refresh_candidate_ledger_states` before any `evaluate_candidates` call (#7737).
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: None,
            now_ms: now_ms(),
            live_key_failover_enabled: self.config.live_key_failover_enabled,
            candidates,
        };

        let mut db_caps = match self
            .refresh_candidate_ledger_states(
                workspace_id,
                run_id,
                ledger_requester_id,
                &mut eval_input,
            )
            .await
        {
            Ok(caps) => caps,
            Err(_) => {
                return LiveCallExecution::StoppedBeforeSend {
                    reason: "model key ledger unavailable".to_string(),
                    endpoint: initial_transport.endpoint.clone(),
                };
            }
        };

        // 5. Initial candidate selection via `evaluate_candidates`.
        let initial_eval = evaluate_candidates(&eval_input);
        let Some(mut current_key_id) = initial_eval.selected_key_id else {
            tracing::warn!(
                outbox_id = job.id,
                run_id = %run_id,
                call_seq,
                "live key policy declined all candidates before send"
            );
            return LiveCallExecution::StoppedBeforeSend {
                reason: "model key unavailable".to_string(),
                endpoint: initial_transport.endpoint.clone(),
            };
        };

        // 6. Attempt loop: reserve → transmit → settle/release → post-failure failover gate.
        let mut attempt_no: i32 = 1;
        let mut sent_any_outbound = false;
        let mut pre_send_skipped_ids: HashSet<Uuid> = HashSet::new();

        loop {
            let Some(current_transport) = transports.remove(&current_key_id) else {
                return LiveCallExecution::StoppedBeforeSend {
                    reason: "model key unavailable".to_string(),
                    endpoint: initial_transport.endpoint.clone(),
                };
            };

            let idempotency_key =
                format!("run:{run_id}:call:{call_seq}:attempt:{attempt_no}:key:{current_key_id}");
            let reserve_req = ReserveAttemptRequest {
                workspace_id,
                run_id,
                call_seq,
                attempt_no,
                idempotency_key,
                key_ref_id: current_key_id,
                key_scope: KeyLimitScope::Team,
                key_owner_member_id: None,
                model: request.model.clone(),
                estimate,
                fallback_period_tz: "UTC".to_string(),
                task_limit_micro_usd: db_caps.task_limit_micro_usd,
                task_prior_confirmed_micro_usd: 0,
                task_prior_reserved_micro_usd: 0,
                workspace_limit_micro_usd: db_caps.workspace_monthly_cap_micro_usd,
                workspace_prior_confirmed_micro_usd: 0,
                workspace_prior_reserved_micro_usd: 0,
            };

            let reserve_res =
                match with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
                    let req = reserve_req.clone();
                    Box::pin(
                        async move { reserve_model_key_attempt_in_worker_tx(conn, &req).await },
                    )
                })
                .await
                {
                    Ok(res) => res,
                    Err(_) => {
                        tracing::warn!(
                            outbox_id = job.id,
                            run_id = %run_id,
                            call_seq,
                            attempt_no,
                            key_id = %current_key_id,
                            "model key ledger reservation call failed; aborting with 0 sends"
                        );
                        return LiveCallExecution::StoppedBeforeSend {
                            reason: "model key ledger unavailable".to_string(),
                            endpoint: current_transport.endpoint,
                        };
                    }
                };

            match reserve_res.transmit_right() {
                ReserveTransmitRight::Granted => {}
                ReserveTransmitRight::ReplayNoTransmitRight { .. } => {
                    tracing::warn!(
                        outbox_id = job.id,
                        run_id = %run_id,
                        call_seq,
                        attempt_no,
                        key_id = %current_key_id,
                        "model key reservation replay grants 0 transmit right"
                    );
                    return LiveCallExecution::StoppedBeforeSend {
                        reason: "model key attempt already recorded".to_string(),
                        endpoint: current_transport.endpoint,
                    };
                }
                ReserveTransmitRight::Denied(verdict) => {
                    tracing::info!(
                        outbox_id = job.id,
                        run_id = %run_id,
                        call_seq,
                        attempt_no,
                        key_id = %current_key_id,
                        "model key reservation declined before send"
                    );
                    if verdict.allows_next_candidate()
                        && !sent_any_outbound
                        && pre_send_skipped_ids.insert(current_key_id)
                    {
                        if let Some(c) = eval_input
                            .candidates
                            .iter_mut()
                            .find(|c| c.key_id == current_key_id)
                        {
                            c.optional_limit_micro_usd = reserve_res.optional_limit_micro_usd;
                            c.confirmed_spent_micro_usd = reserve_res.confirmed_spent_micro_usd;
                            c.active_reserved_micro_usd = reserve_res.active_reserved_micro_usd;
                            c.unknown_reserved_micro_usd = reserve_res.unknown_reserved_micro_usd;
                        }
                        eval_input.workspace_monthly_cap = build_workspace_budget_window(
                            db_caps.workspace_monthly_cap_micro_usd,
                            &eval_input.candidates,
                        );
                        let next_eval = evaluate_candidates(&eval_input);
                        if let Some(next_id) = next_eval
                            .selected_key_id
                            .filter(|id| !pre_send_skipped_ids.contains(id))
                        {
                            current_key_id = next_id;
                            attempt_no += 1;
                            continue;
                        }
                    }
                    return LiveCallExecution::StoppedBeforeSend {
                        reason: "model key reservation declined".to_string(),
                        endpoint: current_transport.endpoint,
                    };
                }
            }

            let Some(attempt_id) = reserve_res.attempt_id else {
                return LiveCallExecution::StoppedBeforeSend {
                    reason: "model key reservation missing attempt id".to_string(),
                    endpoint: current_transport.endpoint,
                };
            };

            if sent_any_outbound {
                job_state.alternate_transmissions_used += 1;
            }
            sent_any_outbound = true;

            // Outbound provider transmission (with synchronous partial-output tracking).
            let saw_delta = Arc::new(AtomicBool::new(false));
            let mut sink = None;
            let mut pump = None;
            let attempt = if no_stream {
                if iteration > 0 {
                    let remaining = turn_deadline.saturating_sub(turn_started.elapsed());
                    match tokio::time::timeout(
                        remaining,
                        self.provider.complete(&current_transport.endpoint, request),
                    )
                    .await
                    {
                        Ok(result) => result,
                        Err(_) => {
                            self.mark_attempt_unknown_if_priced(
                                job.id,
                                workspace_id,
                                run_id,
                                attempt_id,
                                reserve_res.cost_state,
                                ledger_requester_id,
                            )
                            .await;
                            return LiveCallExecution::LoopTimedOut;
                        }
                    }
                } else {
                    self.provider
                        .complete(&current_transport.endpoint, request)
                        .await
                }
            } else {
                let (delta_sink, deltas) = partial::delta_channel();
                let answer = stream::MessageStream::with_read_floor(
                    self.pool.clone(),
                    workspace_id,
                    payload.channel_id,
                    payload.agent_member_id,
                    run_id,
                    quoted_message_id,
                    answer_root_id,
                    success_props(payload, run_id),
                    read_floor_snapshot,
                    self.config.channel_access_layer_enabled,
                );
                pump = Some(tokio::spawn(partial::run_partial_pump(
                    self.pool.clone(),
                    started_address,
                    deltas,
                    partial::PARTIAL_WINDOW,
                    answer,
                )));
                let tracking_sink = TrackingDeltaSink {
                    inner: &delta_sink,
                    saw_delta: saw_delta.clone(),
                };
                let attempt = self
                    .provider
                    .complete_streaming(&current_transport.endpoint, request, &tracking_sink)
                    .await;
                sink = Some(delta_sink);
                attempt
            };

            drop(sink);
            let pumped = match pump {
                Some(pump) => pump.await.unwrap_or_default(),
                None => Default::default(),
            };
            let had_partial_output = saw_delta.load(Ordering::SeqCst)
                || pumped.frames > 0
                || pumped.slices > 0
                || used_private_tool;

            match attempt {
                Ok(completion)
                    if completion.text.trim().is_empty() && completion.tool_calls.is_empty() =>
                {
                    let settle_req = SettleAttemptRequest {
                        workspace_id,
                        run_id,
                        attempt_id,
                        settlement_idempotency_key: format!(
                            "run:{run_id}:call:{call_seq}:attempt:{attempt_no}:settle"
                        ),
                        usage: chat_usage_to_actual(completion.usage),
                    };
                    let _ = with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
                        let req = settle_req.clone();
                        Box::pin(
                            async move { settle_model_key_attempt_in_worker_tx(conn, &req).await },
                        )
                    })
                    .await;
                    return LiveCallExecution::EmptyCompletion {
                        endpoint: current_transport.endpoint,
                    };
                }
                Ok(completion) => {
                    let settle_req = SettleAttemptRequest {
                        workspace_id,
                        run_id,
                        attempt_id,
                        settlement_idempotency_key: format!(
                            "run:{run_id}:call:{call_seq}:attempt:{attempt_no}:settle"
                        ),
                        usage: chat_usage_to_actual(completion.usage),
                    };
                    if let Err(error) =
                        with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
                            let req = settle_req.clone();
                            Box::pin(async move {
                                settle_model_key_attempt_in_worker_tx(conn, &req).await
                            })
                        })
                        .await
                    {
                        tracing::warn!(
                            outbox_id = job.id,
                            run_id = %run_id,
                            attempt_id = %attempt_id,
                            error = %error,
                            "model key attempt settle failed after provider success"
                        );
                    }
                    return LiveCallExecution::Succeeded {
                        completion,
                        used_transport: current_transport,
                    };
                }
                Err(error) => {
                    let scrubbed_err = error.scrub(&current_transport.endpoint.bearer);
                    let hints = scrubbed_err.infer_live_failure_hints(had_partial_output);
                    let failure = scrubbed_err.classify_live_call_failure(hints);

                    if scrubbed_err.is_confirmed_pre_execution_rejection(hints) {
                        if let Err(rel_err) =
                            with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
                                Box::pin(async move {
                                    release_model_key_attempt_in_worker_tx(
                                        conn,
                                        workspace_id,
                                        run_id,
                                        attempt_id,
                                    )
                                    .await
                                })
                            })
                            .await
                        {
                            tracing::warn!(
                                outbox_id = job.id,
                                run_id = %run_id,
                                attempt_id = %attempt_id,
                                error = %rel_err,
                                "model key attempt release failed after pre-execution rejection"
                            );
                        }
                    } else if should_mark_attempt_unknown(reserve_res.cost_state, false) {
                        self.mark_attempt_unknown_if_priced(
                            job.id,
                            workspace_id,
                            run_id,
                            attempt_id,
                            reserve_res.cost_state,
                            ledger_requester_id,
                        )
                        .await;
                    }

                    if failure == LiveCallFailure::PreExecutionInsufficientBalance {
                        if let Some(failed_cand) = eval_input
                            .candidates
                            .iter()
                            .find(|c| c.key_id == current_key_id)
                        {
                            if !job_state
                                .exhausted_billing_orgs
                                .contains(&failed_cand.billing_org)
                            {
                                job_state
                                    .exhausted_billing_orgs
                                    .push(failed_cand.billing_org.clone());
                            }
                        }
                    }

                    if let Ok(refreshed_caps) = self
                        .refresh_candidate_ledger_states(
                            workspace_id,
                            run_id,
                            ledger_requester_id,
                            &mut eval_input,
                        )
                        .await
                    {
                        db_caps = refreshed_caps;
                    } else {
                        // Fail closed: cannot re-verify live ledger budgets before switching keys.
                        let reason = redact_secrets(
                            &scrubbed_err.to_string(),
                            &current_transport.endpoint.bearer,
                        );
                        return LiveCallExecution::ProviderFailed {
                            error: scrubbed_err,
                            reason,
                            endpoint: current_transport.endpoint,
                        };
                    }

                    let job_ctx = JobFailoverContext {
                        alternate_transmissions_used: job_state.alternate_transmissions_used,
                        exhausted_billing_orgs: &job_state.exhausted_billing_orgs,
                        prior_consent: prior_consent.clone(),
                    };
                    let decision = evaluate_after_attempt_failure(
                        &eval_input,
                        current_key_id,
                        failure,
                        &job_ctx,
                    );

                    if let Some(next_key_id) = decision.next_key_id {
                        if transports.contains_key(&next_key_id)
                            && self.check_vault_epoch_gate().await.is_ok()
                        {
                            tracing::info!(
                                outbox_id = job.id,
                                run_id = %run_id,
                                call_seq,
                                attempt_no,
                                from_key_id = %current_key_id,
                                to_key_id = %next_key_id,
                                "advancing live model call to next eligible candidate"
                            );
                            current_key_id = next_key_id;
                            attempt_no += 1;
                            continue;
                        }
                    }

                    let reason = redact_secrets(
                        &scrubbed_err.to_string(),
                        &current_transport.endpoint.bearer,
                    );
                    return LiveCallExecution::ProviderFailed {
                        error: scrubbed_err,
                        reason,
                        endpoint: current_transport.endpoint,
                    };
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infer_provider_id_maps_presets_and_keeps_providers_distinct() {
        assert_eq!(
            infer_provider_id("https://api.openai.com/v1", None, false),
            "openai"
        );
        assert_eq!(
            infer_provider_id("https://api.anthropic.com/v1", None, false),
            "anthropic"
        );
        assert_eq!(infer_provider_id("https://api.x.ai/v1", None, false), "xai");
        assert_eq!(
            infer_provider_id("https://openrouter.ai/api/v1", None, false),
            "openrouter"
        );
        assert_eq!(
            infer_provider_id(
                "https://custom.example.invalid/v1",
                Some("anthropic"),
                false
            ),
            "anthropic"
        );
        assert_eq!(
            infer_provider_id("https://custom.example.invalid/v1", None, true),
            "anthropic"
        );
        assert_eq!(
            infer_provider_id("https://custom.example.invalid/v1", Some("openai"), false),
            "openai"
        );
    }

    #[test]
    fn tracking_delta_sink_marks_partial_output_synchronously_on_non_empty_delta() {
        let saw = Arc::new(AtomicBool::new(false));
        let sink = TrackingDeltaSink {
            inner: &crate::provider::DiscardDeltas,
            saw_delta: Arc::clone(&saw),
        };
        sink.text_delta("");
        assert!(!saw.load(Ordering::SeqCst));
        sink.text_delta("hi");
        assert!(saw.load(Ordering::SeqCst));
    }

    #[test]
    fn should_mark_attempt_unknown_gates_on_priced_and_lost_response() {
        assert!(should_mark_attempt_unknown(AttemptCostState::Priced, false));
        assert!(!should_mark_attempt_unknown(AttemptCostState::Priced, true));
        assert!(!should_mark_attempt_unknown(
            AttemptCostState::UnknownUnpriced,
            false
        ));
        assert!(!should_mark_attempt_unknown(
            AttemptCostState::UnknownUnpriced,
            true
        ));
    }

    #[tokio::test]
    async fn failover_openers_enforce_legacy_read_cutoff_and_keep_v2_working() {
        use momo_settings::{
            seal_bearer, seal_v2, ModelCredentialPurpose, ModelCredentialScope,
            ModelEnvelopeColumns, ModelVaultBinding, ModelVaultConfig, ModelVaultMasterKey,
            MODEL_ENVELOPE_VERSION_V2,
        };

        const MASTER: &str = "failover-legacy-cutoff-master-7793";
        const INST: &str = "inst-failover-cutoff-7793";

        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://127.0.0.1:1/momo_unused")
            .expect("lazy pool");
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some(INST.to_string()),
            master_key_ref: "m-ref-v2".to_string(),
            wrap_generation: 2,
        };

        let mut cfg_closed = crate::WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
        cfg_closed.provider_link_master_key = Some(MASTER.to_string());
        cfg_closed.model_vault = vault_cfg.clone();
        cfg_closed.model_vault_legacy_read_enabled = false;
        cfg_closed.live_key_failover_enabled = true;
        let worker_closed = AgentWorker::new(
            pool.clone(),
            Arc::new(crate::provider::MockChatProvider::echo()),
            cfg_closed,
        );

        let mut cfg_open = crate::WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
        cfg_open.provider_link_master_key = Some(MASTER.to_string());
        cfg_open.model_vault = vault_cfg;
        cfg_open.model_vault_legacy_read_enabled = true;
        cfg_open.live_key_failover_enabled = true;
        let worker_open = AgentWorker::new(
            pool,
            Arc::new(crate::provider::MockChatProvider::echo()),
            cfg_open,
        );

        let legacy_primary = StoredProviderLink {
            credential_id: Uuid::new_v4(),
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: seal_bearer("sk-legacy-primary-7793", MASTER).expect("seal"),
            mode: "external-hermes".to_string(),
            provider_format: None,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 100,
        };
        let legacy_chain = StoredChainEntry {
            id: Uuid::new_v4(),
            position: 1,
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: seal_bearer("sk-legacy-backup-7793", MASTER).expect("seal"),
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: None,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 100,
        };

        assert!(
            worker_open
                .open_primary_for_failover(&legacy_primary)
                .is_some(),
            "positive control: legacy primary opens when legacy_read_enabled=true"
        );
        assert!(
            worker_open
                .open_chain_entry_for_failover(&legacy_chain)
                .is_some(),
            "positive control: legacy backup opens when legacy_read_enabled=true"
        );
        assert!(
            worker_closed
                .open_primary_for_failover(&legacy_primary)
                .is_none(),
            "legacy format 1 primary must be closed when MODEL_VAULT_LEGACY_READ_ENABLED=false"
        );
        assert!(
            worker_closed
                .open_chain_entry_for_failover(&legacy_chain)
                .is_none(),
            "legacy format 1 backup must be closed when MODEL_VAULT_LEGACY_READ_ENABLED=false"
        );

        let mk = ModelVaultMasterKey::new("m-ref-v2", 2, MASTER).expect("mk");
        let v2_primary_id = Uuid::new_v4();
        let v2_primary_env = seal_v2(
            "sk-v2-primary-7793",
            &ModelVaultBinding {
                installation_id: INST.to_string(),
                purpose: ModelCredentialPurpose::InstanceTeamPrimary,
                credential_row_id: v2_primary_id,
                provider: "openai".to_string(),
                allowed_destination: "https://api.openai.com/v1".to_string(),
                envelope_format: MODEL_ENVELOPE_VERSION_V2,
                body_generation: 1,
                scope: ModelCredentialScope::Installation,
            },
            &mk,
        )
        .expect("seal v2 primary");
        let v2_primary = StoredProviderLink {
            credential_id: v2_primary_id,
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "external-hermes".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: v2_primary_env.into_columns(),
            updated_by_member_id: None,
            updated_at_ms: 200,
        };
        let v2_chain_id = Uuid::new_v4();
        let v2_chain_env = seal_v2(
            "sk-v2-backup-7793",
            &ModelVaultBinding {
                installation_id: INST.to_string(),
                purpose: ModelCredentialPurpose::InstanceTeamFallback,
                credential_row_id: v2_chain_id,
                provider: "openai".to_string(),
                allowed_destination: "https://api.openai.com/v1".to_string(),
                envelope_format: MODEL_ENVELOPE_VERSION_V2,
                body_generation: 1,
                scope: ModelCredentialScope::Installation,
            },
            &mk,
        )
        .expect("seal v2 chain");
        let v2_chain = StoredChainEntry {
            id: v2_chain_id,
            position: 1,
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: Some("openai".to_string()),
            envelope: v2_chain_env.into_columns(),
            updated_by_member_id: None,
            updated_at_ms: 200,
        };
        assert!(
            worker_closed
                .open_primary_for_failover(&v2_primary)
                .is_some(),
            "v2 primary must still open when MODEL_VAULT_LEGACY_READ_ENABLED=false"
        );
        assert!(
            worker_closed
                .open_chain_entry_for_failover(&v2_chain)
                .is_some(),
            "v2 backup must still open when MODEL_VAULT_LEGACY_READ_ENABLED=false"
        );
    }

    #[tokio::test]
    async fn execute_live_call_with_failover_stops_before_send_when_epoch_gate_closed() {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://127.0.0.1:1/momo_unused")
            .expect("lazy pool");
        let provider = Arc::new(crate::provider::MockChatProvider::echo());
        let missing_ledger = std::env::temp_dir().join(format!(
            "momo-missing-epoch-failover-{}.json",
            Uuid::new_v4().simple()
        ));
        let mut cfg = crate::WorkerConfig::for_target("postgres://127.0.0.1:1/momo_unused");
        cfg.live_key_failover_enabled = true;
        cfg.model_vault_epoch_ledger_path = Some(missing_ledger);
        let worker = AgentWorker::new(pool, provider.clone(), cfg);

        let ws = Uuid::new_v4();
        let ch = Uuid::new_v4();
        let agent = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        let now = chrono::Utc::now();
        let job = ClaimedAgentJob {
            id: 1,
            workspace_id: ws,
            attempts: 1,
            method: "agent.job".to_string(),
            payload: "{}".to_string(),
            partition_key: Some(agent),
            lease_id: Uuid::new_v4(),
            lease_expires_at: now,
            created_at: now,
        };
        let payload: AgentJobPayload = serde_json::from_value(serde_json::json!({
            "channel_id": ch,
            "agent_member_id": agent,
            "model": "gpt-4o-mini",
            "author_member_id": Uuid::new_v4(),
            "run_id": run_id,
            "prompt": "hello"
        }))
        .expect("decode payload");
        let initial_transport = ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: "https://api.openai.com/v1".to_string(),
                bearer: "sk-initial-7793".to_string(),
                source: ProviderSource::Database.as_str(),
                wire: ProviderWire::ChatCompletions,
                account_id: None,
            },
            credential: LinkCredential::Bearer("sk-initial-7793".to_string()),
            link_updated_at_ms: Some(1),
            link_vault_meta: None,
            key_ref_id: Some(Uuid::new_v4()),
        };
        let request = ChatRequest {
            model: "gpt-4o-mini".to_string(),
            provider: None,
            messages: vec![],
            max_tokens: Some(64),
            tools: vec![],
            momo_tools: vec![],
        };
        let mut job_state = LiveKeyJobState::default();
        let execution = worker
            .execute_live_call_with_failover(
                &job,
                &payload,
                run_id,
                1,
                &initial_transport,
                &request,
                10,
                true,
                momo_agent::AgentRunAddress {
                    workspace_id: ws,
                    channel_id: ch,
                    agent_member_id: agent,
                    run_id,
                },
                None,
                None,
                Instant::now(),
                Duration::from_secs(30),
                0,
                LiveKeyPinContext::NotPinned,
                false,
                &mut job_state,
                crate::read_floor::ReadFloorSnapshot::Exempt,
            )
            .await;
        assert!(
            matches!(execution, LiveCallExecution::StoppedBeforeSend { .. }),
            "epoch gate failure must stop failover execution before any DB read or outbound call"
        );
        assert_eq!(provider.calls().len(), 0);
    }
}
