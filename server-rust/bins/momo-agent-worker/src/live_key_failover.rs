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

use chrono::{DateTime, Utc};
use momo_db::sqlx::{self, Row as _};
use momo_db::{
    with_tenant_tx, with_worker_key_ledger_tx, with_worker_workspace_key_tx, PgConnection,
};
use momo_outbox::ClaimedAgentJob;
use momo_settings::{
    decrypt_chain_entry, decrypt_chain_entry_for_vault, decrypt_link, decrypt_link_for_vault,
    decrypt_personal_link_for_vault, evaluate_after_attempt_failure, evaluate_candidates,
    evaluate_model_entitlement_pre_send, is_unsafe_secret, judge_single_key_pre_call,
    mark_unknown_model_key_attempt_in_worker_tx, open_workspace_team_key_for_vault,
    preview_model_entitlement, read_agent_pin, read_chain, read_link,
    read_model_key_budget_totals_in_worker_tx, read_model_key_period_state_in_worker_tx,
    read_model_key_unknown_state_in_worker_tx, read_model_rate_card_in_tx,
    read_owner_key_for_agent, read_owner_key_for_agent_for_share,
    read_workspace_and_task_caps_in_tx, read_workspace_team_keys_for_worker_in_tx,
    record_unknown_shortfall_alert_in_worker_tx, redacted_endpoint_label,
    release_model_key_attempt_in_worker_tx, reserve_model_key_attempt_in_worker_tx,
    settle_model_key_attempt_in_worker_tx, url_host, ActualUsageInput, AttemptCostState,
    BillingOrg, BudgetWindowState, CandidateDecision, CandidateDecisionDetail,
    CandidateEvaluationInput, EntitlementAgentClass, EntitlementExecutionSite,
    FailoverPriorConsent, JobFailoverContext, KeyCandidate, KeyCandidateSource, KeyLimitScope,
    KeyLimitVerdict, KeyUsageFlags, KeyUsagePurpose, LinkCredential, LiveCallFailure,
    MaxCostEstimateInput, ModelAllowance, ModelCallKind, ModelEntitlementDecision,
    ModelEntitlementInput, ModelKeyDbCaps, ModelKeyStopReason, PinKind, PinReadError,
    ProviderFormat, ProviderSource, RecordShortfallAlertRequest, ReserveAttemptRequest,
    ReserveOutcome, ReserveTransmitRight, SelectedEntitlement, SettleAttemptRequest,
    StoredAgentPin, StoredChainEntry, StoredOwnerKey, StoredProviderLink, StoredWorkspaceTeamKey,
    TeamCostAttribution, WorkAuthorizationBinding, WorkerKeyBudgetTotals,
    WORKSPACE_TEAM_KEY_SOURCE,
};
use momo_workspace_actions::model_name::model_to_send;
use uuid::Uuid;

use crate::partial;
use crate::payload::AgentJobPayload;
use crate::provider::{
    ChatCompletion, ChatRequest, ChatUsage, DeltaSink, ProviderEndpoint, ProviderError,
    ProviderWire,
};
use crate::stream;
use crate::thinking::output_ceiling;
use crate::{
    now_ms, redact_secrets, success_props, AgentWorker, LinkVaultMeta, ResolvedTransport,
    WorkspaceTeamTransport,
};

/// Pin / single-key context carried from turn resolution into live-key failover.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LiveKeyPinContext {
    NotPinned,
    PinnedTeamLink {
        key_ref_id: Uuid,
    },
    LegacyPersonalAssigned {
        owner_member_id: Uuid,
        key_ref_id: Uuid,
    },
}

/// Read-only preview request evaluated with the exact same live DB snapshot and rule set as
/// pre-send execution, creating 0 ledger reservations and 0 outbound sends (로5, #7790).
#[derive(Debug, Clone)]
pub struct LiveEntitlementPreviewRequest {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    pub run_id: Uuid,
    pub caller_member_id: Option<Uuid>,
    pub model: String,
    pub max_output_tokens: u32,
    pub prompt_chars: usize,
    pub is_welcome: bool,
    pub expires_at_ms: Option<i64>,
}

/// Pre-send eligibility outcome checked immediately before every outbound provider call (#7790).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreSendGuardVerdict {
    Allowed,
    SilentStop(&'static str),
}

/// Pre-send entitlement verdict for the non-failover (`live_key_failover_enabled == false`) path,
/// evaluated with the exact same `evaluate_model_entitlement_pre_send` rule set and 0 ledger
/// reservations (#7790).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NonFailoverEntitlementVerdict {
    Allowed,
    EntitlementRevoked(&'static str),
    StoppedBeforeSend(String),
}

struct LiveEntitlementDbSnapshot {
    channel_archived: bool,
    agent_active: bool,
    run_exists: bool,
    run_active_and_bound: bool,
    run_deadline_ms: Option<i64>,
    bound_requester_id: Option<Uuid>,
    caller_can_read_channel: bool,
    agent_class: EntitlementAgentClass,
    uses_owner_key: bool,
    agent_pin: Result<Option<StoredAgentPin>, &'static str>,
    owner_key: Option<StoredOwnerKey>,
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
    EmptyCompletion { usage: Option<ChatUsage> },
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
    /// Stopped silently before send due to revocation, archive, private-channel loss, or expiry
    /// (0 outbound calls, 0 channel writes, 0 ledger reservations; #7790).
    EntitlementRevoked { reason: &'static str },
}

struct LoadedTeamCandidates {
    stored_ws_keys: Vec<StoredWorkspaceTeamKey>,
    stored_primary: Option<StoredProviderLink>,
    stored_chain: Vec<StoredChainEntry>,
    candidates: Vec<KeyCandidate>,
    transports: HashMap<Uuid, ResolvedTransport>,
    primary_provider: Option<String>,
    direct_url_keys: HashSet<Uuid>,
}

impl LoadedTeamCandidates {
    /// Only the keys at whose address what was `asked` for goes out as `sent`, the name this request is priced,
    /// reserved and written with (#8097). A turn that asked for no model in particular is another company's default
    /// at another company's key, and a word of ours at a gateway's; it does not change its name on the way.
    fn retain_named(&mut self, sent: &str, asked: &str, agent_model: &str) {
        let transports = &self.transports;
        self.candidates.retain(|candidate| {
            transports.get(&candidate.key_id).is_none_or(|transport| {
                model_to_send(&transport.endpoint.base_url, asked, agent_model) == sent
            })
        });
    }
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
    totals: &WorkerKeyBudgetTotals,
) -> Option<BudgetWindowState> {
    let limit = cap_micro_usd?;
    Some(BudgetWindowState {
        limit_micro_usd: limit,
        confirmed_spent_micro_usd: totals.ws_confirmed_spent_micro_usd.max(0),
        active_reserved_micro_usd: totals.ws_active_reserved_micro_usd.max(0),
        unknown_reserved_micro_usd: totals.ws_unknown_reserved_micro_usd.max(0),
    })
}

fn build_task_budget_window(
    cap_micro_usd: Option<i64>,
    totals: &WorkerKeyBudgetTotals,
) -> Option<BudgetWindowState> {
    let limit = cap_micro_usd?;
    Some(BudgetWindowState {
        limit_micro_usd: limit,
        confirmed_spent_micro_usd: totals.task_confirmed_spent_micro_usd.max(0),
        active_reserved_micro_usd: totals.task_active_reserved_micro_usd.max(0),
        unknown_reserved_micro_usd: totals.task_unknown_reserved_micro_usd.max(0),
    })
}

fn should_mark_attempt_unknown(
    cost_state: AttemptCostState,
    confirmed_pre_execution_rejection: bool,
) -> bool {
    cost_state == AttemptCostState::Priced && !confirmed_pre_execution_rejection
}

fn resolve_pinned_team_key_id(
    pin: &StoredAgentPin,
    stored_primary: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
) -> Option<Uuid> {
    if pin.kind != PinKind::TeamLink {
        return None;
    }
    let (Some(position), Some(stored_label)) =
        (pin.link_position, pin.link_endpoint_label.as_deref())
    else {
        return None;
    };
    if position == 0 {
        let primary = stored_primary?;
        if redacted_endpoint_label(&primary.base_url) == stored_label {
            Some(primary.credential_id)
        } else {
            None
        }
    } else {
        stored_chain
            .iter()
            .find(|e| {
                e.position == position
                    && e.enabled
                    && redacted_endpoint_label(&e.base_url) == stored_label
            })
            .map(|e| e.id)
    }
}

#[allow(clippy::too_many_arguments)]
async fn load_live_entitlement_snapshot_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
    fallback_caller_id: Option<Uuid>,
    is_welcome: bool,
    lock_for_send: bool,
) -> Result<LiveEntitlementDbSnapshot, momo_db::DbError> {
    // When verifying immediately before an outbound send (`lock_for_send`), take `FOR SHARE` on
    // `channel`, `agent_run`, and `personal_provider_link` in fixed order so any in-flight
    // archive, cancellation, or personal-key revocation (`FOR NO KEY UPDATE` / `FOR UPDATE`)
    // commits first and is observed by this check (#7790).
    let channel_archived = if lock_for_send {
        let archived: Option<bool> = sqlx::query_scalar(
            "SELECT kind IN ('public', 'private') AND archived_at IS NOT NULL \
               FROM channel WHERE id = $1 FOR SHARE",
        )
        .bind(channel_id)
        .fetch_optional(&mut *conn)
        .await?;
        archived.unwrap_or(false)
    } else {
        momo_messaging::channel_archived_in_tx(conn, channel_id).await?
    };
    let agent_archived =
        momo_agent::is_agent_archived_in_tx(conn, workspace_id, agent_member_id).await?;
    let agent_live_in_channel: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM member m \
             JOIN membership ms \
               ON ms.workspace_id = m.workspace_id \
              AND ms.channel_id = $2 \
              AND ms.member_id = m.id \
              AND ms.left_at IS NULL \
            WHERE m.workspace_id = $1 AND m.id = $3 \
              AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
         )",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;

    let run_sql = if lock_for_send {
        "SELECT r.channel_id, r.agent_member_id, r.status::text AS status, \
                r.finished_at IS NOT NULL AS finished, \
                CASE WHEN r.deadline_at IS NOT NULL \
                     THEN floor(extract(epoch FROM r.deadline_at) * 1000)::bigint \
                END AS deadline_ms, \
                r.on_behalf_of_member_id \
           FROM agent_run r \
          WHERE r.workspace_id = $1 AND r.id = $2 \
          FOR SHARE"
    } else {
        "SELECT r.channel_id, r.agent_member_id, r.status::text AS status, \
                r.finished_at IS NOT NULL AS finished, \
                CASE WHEN r.deadline_at IS NOT NULL \
                     THEN floor(extract(epoch FROM r.deadline_at) * 1000)::bigint \
                END AS deadline_ms, \
                r.on_behalf_of_member_id \
           FROM agent_run r \
          WHERE r.workspace_id = $1 AND r.id = $2"
    };
    let run_row = sqlx::query(run_sql)
        .bind(workspace_id)
        .bind(run_id)
        .fetch_optional(&mut *conn)
        .await?;

    let (run_exists, run_active_and_bound, run_deadline_ms, on_behalf_of) = match run_row {
        Some(row) => {
            let r_ch: Uuid = row.try_get("channel_id")?;
            let r_agent: Uuid = row.try_get("agent_member_id")?;
            let r_status: String = row.try_get("status")?;
            let r_finished: bool = row.try_get("finished")?;
            let r_deadline: Option<i64> = row.try_get("deadline_ms")?;
            let r_behalf: Option<Uuid> = row.try_get("on_behalf_of_member_id")?;
            let active = r_ch == channel_id
                && r_agent == agent_member_id
                && matches!(r_status.as_str(), "queued" | "running")
                && !r_finished;
            (true, active, r_deadline, r_behalf)
        }
        None => (false, false, None, None),
    };

    let agent_row = sqlx::query(
        "SELECT classification, classification_status, uses_owner_key, owner_human_id \
           FROM agent \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let (uses_owner_key, stored_class, stored_status, owner_human_id) = match agent_row {
        Some(row) => {
            let raw_class: Option<String> = row.try_get("classification")?;
            let raw_status: String = row.try_get("classification_status")?;
            let (parsed_class, parsed_status) =
                momo_agent::parse_stored_classification(raw_class.as_deref(), &raw_status);
            (
                row.try_get::<bool, _>("uses_owner_key")?,
                parsed_class,
                parsed_status,
                row.try_get::<Option<Uuid>, _>("owner_human_id")?,
            )
        }
        None => (
            false,
            None,
            momo_agent::AgentClassificationStatus::Pending,
            None,
        ),
    };

    let call = momo_agent::teammate_call::server::queued_call_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        Some(run_id),
    )
    .await?;
    let trigger_author =
        momo_agent::teammate_call::run_trigger_author_in_tx(conn, workspace_id, run_id).await?;

    let (bound_requester_id, caller_can_read_channel, teammate_call_enabled, owner_active_hint) =
        match call {
            momo_agent::teammate_call::server::Call::Closed => (None, false, false, false),
            momo_agent::teammate_call::server::Call::Allowed { owner, caller } => {
                (Some(caller), true, caller != owner, true)
            }
            momo_agent::teammate_call::server::Call::Other => {
                let resolved_caller = on_behalf_of.or(trigger_author).or(fallback_caller_id);
                let readable = if is_welcome {
                    true
                } else if let Some(caller) = resolved_caller {
                    sqlx::query_scalar(
                        "SELECT EXISTS ( \
                           SELECT 1 FROM member m \
                             JOIN membership ms \
                               ON ms.workspace_id = m.workspace_id \
                              AND ms.channel_id = $2 \
                              AND ms.member_id = m.id \
                              AND ms.left_at IS NULL \
                            WHERE m.workspace_id = $1 AND m.id = $3 \
                              AND m.status = 'active' AND m.deleted_at IS NULL \
                         )",
                    )
                    .bind(workspace_id)
                    .bind(channel_id)
                    .bind(caller)
                    .fetch_one(&mut *conn)
                    .await?
                } else {
                    false
                };
                (resolved_caller, readable, false, false)
            }
        };

    let agent_class = if stored_status == momo_agent::AgentClassificationStatus::Classified
        && stored_class == Some(momo_agent::AgentClassification::Personal)
    {
        if let Some(owner_id) = owner_human_id {
            let owner_active_non_guest = if owner_active_hint {
                true
            } else {
                sqlx::query_scalar(
                    "SELECT EXISTS ( \
                       SELECT 1 FROM member o \
                         JOIN workspace_membership wm \
                           ON wm.workspace_id = o.workspace_id AND wm.member_id = o.id \
                        WHERE o.workspace_id = $1 AND o.id = $2 \
                          AND o.kind = 'human' AND o.status = 'active' AND o.deleted_at IS NULL \
                          AND wm.role <> 'guest' \
                     )",
                )
                .bind(workspace_id)
                .bind(owner_id)
                .fetch_one(&mut *conn)
                .await?
            };
            EntitlementAgentClass::Personal {
                owner_member_id: owner_id,
                teammate_call_enabled,
                owner_active_non_guest,
            }
        } else {
            EntitlementAgentClass::Pending
        }
    } else if uses_owner_key && stored_status != momo_agent::AgentClassificationStatus::Classified {
        EntitlementAgentClass::Pending
    } else {
        EntitlementAgentClass::Team
    };

    let agent_pin = match read_agent_pin(conn, workspace_id, agent_member_id).await {
        Ok(pin) => Ok(pin),
        Err(PinReadError::UnknownKind) => Err("unknown_pin_kind"),
        Err(PinReadError::Db(err)) => return Err(err),
    };
    let owner_key = if uses_owner_key {
        if lock_for_send {
            read_owner_key_for_agent_for_share(conn, workspace_id, agent_member_id).await?
        } else {
            read_owner_key_for_agent(conn, workspace_id, agent_member_id).await?
        }
    } else {
        None
    };

    Ok(LiveEntitlementDbSnapshot {
        channel_archived,
        agent_active: !agent_archived && agent_live_in_channel,
        run_exists,
        run_active_and_bound,
        run_deadline_ms,
        bound_requester_id,
        caller_can_read_channel,
        agent_class,
        uses_owner_key,
        agent_pin,
        owner_key,
    })
}

fn check_snapshot_revocation(snap: &LiveEntitlementDbSnapshot) -> Option<&'static str> {
    if snap.channel_archived {
        return Some("channel_archived");
    }
    if !snap.agent_active {
        return Some("agent_inactive_or_left");
    }
    if !snap.run_active_and_bound {
        return Some("run_not_active");
    }
    if snap.run_deadline_ms.is_some_and(|exp| now_ms() >= exp) {
        return Some("run_deadline_expired");
    }
    if !snap.caller_can_read_channel {
        return Some("caller_entitlement_revoked");
    }
    None
}

const SHORTFALL_ALERT_MAX_ATTEMPTS: usize = 3;
const SHORTFALL_ALERT_RETRY_BASE_MS: u64 = 25;

fn first_unknown_shortfall_alert_request(
    workspace_id: Uuid,
    requester_member_id: Option<Uuid>,
    decisions: &[CandidateDecision],
    eval_input: &CandidateEvaluationInput,
    period_starts: &HashMap<Uuid, DateTime<Utc>>,
) -> Option<RecordShortfallAlertRequest> {
    let blocked = decisions
        .iter()
        .find(|d| d.detail == CandidateDecisionDetail::BlockedByUnknownReservation)?;
    let &period_start = period_starts.get(&blocked.key_id)?;
    let cand = eval_input
        .candidates
        .iter()
        .find(|c| c.key_id == blocked.key_id)?;
    if cand.unknown_reserved_micro_usd <= 0 {
        return None;
    }
    let (key_scope, owner_member_id) = match cand.source {
        KeyCandidateSource::LegacyPersonalAssigned { owner_member_id } => {
            (KeyLimitScope::Personal, Some(owner_member_id))
        }
        _ => (KeyLimitScope::Team, None),
    };
    Some(RecordShortfallAlertRequest {
        workspace_id,
        key_ref_id: blocked.key_id,
        key_scope,
        owner_member_id,
        requester_member_id,
        period_start,
        unknown_reserved_micro_usd: cand.unknown_reserved_micro_usd,
    })
}

async fn record_shortfall_alert_with_retry<T, E, F, Fut>(
    max_attempts: usize,
    retry_base_delay: Duration,
    mut op: F,
) -> Result<T, E>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = Result<T, E>>,
{
    let attempts = max_attempts.max(1);
    for attempt in 1..=attempts {
        match op(attempt).await {
            Ok(value) => return Ok(value),
            Err(_err) if attempt < attempts => {
                if !retry_base_delay.is_zero() {
                    tokio::time::sleep(retry_base_delay * (attempt as u32)).await;
                }
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!("attempts >= 1")
}

fn is_workspace_team_source(source: KeyCandidateSource) -> bool {
    matches!(
        source,
        KeyCandidateSource::WorkspaceTeamPrimary | KeyCandidateSource::WorkspaceTeamFallback { .. }
    )
}

/// Filter team candidates for read-only live entitlement preview so workspace team keys take
/// exclusive precedence over installation keys whenever any workspace team key is registered
/// (even if only fallback slots `1..=8` exist, matching `resolve_workspace_team_transport_for_purpose`),
/// and non-failover installation calls never borrow fallback chain entries (#7790 · #7794).
fn filter_preview_team_candidates(
    workspace_id: Uuid,
    has_workspace_keys: bool,
    model_key_issuance_enabled: bool,
    live_key_failover_enabled: bool,
    candidates: Vec<KeyCandidate>,
) -> Vec<KeyCandidate> {
    if has_workspace_keys {
        if !model_key_issuance_enabled {
            Vec::new()
        } else {
            candidates
                .into_iter()
                .filter(|c| {
                    c.workspace_id == Some(workspace_id) && is_workspace_team_source(c.source)
                })
                .collect()
        }
    } else if live_key_failover_enabled {
        candidates
    } else {
        candidates
            .into_iter()
            .filter(|c| matches!(c.source, KeyCandidateSource::InstallTeamPrimary))
            .collect()
    }
}

/// Apply the ADR-0228 D4 (#7794 AC2) direct-URL pricing gate to preview decisions so preview
/// declines direct-URL workspace keys without a known unit price identically to live pre-send.
fn apply_preview_direct_url_pricing_gate(
    mut decision: ModelEntitlementDecision,
    direct_url_keys: &HashSet<Uuid>,
    estimated_max_cost_micro_usd: Option<i64>,
) -> ModelEntitlementDecision {
    if decision.allowed
        && estimated_max_cost_micro_usd.is_none()
        && decision
            .selected_key_id
            .is_some_and(|key_id| direct_url_keys.contains(&key_id))
    {
        decision.allowed = false;
        decision.selected_key_id = None;
        decision.stop_reason = Some(ModelKeyStopReason::BudgetExceeded);
        decision.cost_bearer = None;
        decision.single_key_verdict = Some(KeyLimitVerdict::Stop {
            reason: ModelKeyStopReason::BudgetExceeded,
            detail: CandidateDecisionDetail::MissingUnitPriceOrMaxCost,
        });
    }
    decision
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

    async fn record_unknown_shortfall_alert(
        &self,
        outbox_id: i64,
        req: RecordShortfallAlertRequest,
    ) {
        let pool = self.pool.clone();
        if let Err(err) = record_shortfall_alert_with_retry(
            SHORTFALL_ALERT_MAX_ATTEMPTS,
            Duration::from_millis(SHORTFALL_ALERT_RETRY_BASE_MS),
            |_| {
                let pool = pool.clone();
                async move {
                    with_worker_key_ledger_tx(&pool, req.workspace_id, move |conn| {
                        Box::pin(async move {
                            record_unknown_shortfall_alert_in_worker_tx(conn, &req).await
                        })
                    })
                    .await
                }
            },
        )
        .await
        {
            tracing::error!(
                outbox_id,
                key_id = %req.key_ref_id,
                attempts = SHORTFALL_ALERT_MAX_ATTEMPTS,
                error = %err,
                "model key unknown shortfall alert record failed after retries"
            );
        }
    }

    async fn record_shortfall_alert_from_decisions(
        &self,
        outbox_id: i64,
        workspace_id: Uuid,
        requester_member_id: Option<Uuid>,
        decisions: &[CandidateDecision],
        eval_input: &CandidateEvaluationInput,
        period_starts: &HashMap<Uuid, DateTime<Utc>>,
    ) {
        if let Some(req) = first_unknown_shortfall_alert_request(
            workspace_id,
            requester_member_id,
            decisions,
            eval_input,
            period_starts,
        ) {
            self.record_unknown_shortfall_alert(outbox_id, req).await;
        }
    }
    pub(crate) fn open_primary_for_failover(
        &self,
        stored: &StoredProviderLink,
    ) -> Option<ResolvedTransport> {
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
            relay: None,
        })
    }

    pub(crate) fn open_chain_entry_for_failover(
        &self,
        entry: &StoredChainEntry,
    ) -> Option<ResolvedTransport> {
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
        let credential = match decrypted.credential {
            LinkCredential::AnthropicKey(key) => LinkCredential::AnthropicKey(key),
            _ => LinkCredential::parse(&decrypted.bearer),
        };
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
            relay: None,
        })
    }

    pub(crate) fn open_workspace_team_key_for_execution(
        &self,
        stored: &StoredWorkspaceTeamKey,
    ) -> Option<ResolvedTransport> {
        if stored.meta.is_revoked() || !stored.meta.enabled {
            return None;
        }
        let master_key = self.config.provider_link_master_key.as_deref()?;
        let reader = self.model_vault_reader(master_key).ok()?;
        let opened = open_workspace_team_key_for_vault(stored, &reader).ok()?;
        let wire = if matches!(
            ProviderFormat::from_label(Some(stored.meta.provider_format.as_str())),
            Some(ProviderFormat::Anthropic)
        ) {
            ProviderWire::AnthropicMessages
        } else {
            ProviderWire::for_credential(&opened.credential)
        };
        Some(ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: stored.meta.base_url.clone(),
                bearer: opened.bearer,
                source: WORKSPACE_TEAM_KEY_SOURCE,
                wire,
                account_id: None,
            },
            credential: opened.credential,
            link_updated_at_ms: Some(stored.meta.updated_at.timestamp_millis()),
            link_vault_meta: None,
            key_ref_id: Some(stored.meta.id),
            relay: None,
        })
    }

    async fn refresh_candidate_ledger_states(
        &self,
        workspace_id: Uuid,
        run_id: Uuid,
        requester_member_id: Option<Uuid>,
        eval_input: &mut CandidateEvaluationInput,
        period_starts: &mut HashMap<Uuid, DateTime<Utc>>,
    ) -> Result<ModelKeyDbCaps, momo_db::DbError> {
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
            period_starts.insert(key_id, state.period_start);
            cand.optional_limit_micro_usd = state.optional_limit.as_opt_micro_usd();
            cand.confirmed_spent_micro_usd = state.confirmed_spent_micro_usd;
            cand.active_reserved_micro_usd = state.active_reserved_micro_usd;
            cand.unknown_reserved_micro_usd = state.unknown_reserved_micro_usd;
            cand.unknown_count = u32::try_from(unknown_state.pending_unknown_count).unwrap_or(0);
            cand.confirmation_hold = unknown_state.confirmation_hold;
            cand.last_unknown_at_ms = unknown_state
                .last_unknown_at
                .map(|ts| ts.timestamp_millis());
        }

        let totals = with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                read_model_key_budget_totals_in_worker_tx(conn, workspace_id, run_id).await
            })
        })
        .await?;

        let db_caps = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(
                async move { read_workspace_and_task_caps_in_tx(conn, workspace_id, run_id).await },
            )
        })
        .await?;

        eval_input.workspace_monthly_cap =
            build_workspace_budget_window(db_caps.workspace_monthly_cap_micro_usd, &totals);
        eval_input.task_budget = build_task_budget_window(db_caps.task_limit_micro_usd, &totals);
        eval_input.now_ms = totals.server_now.timestamp_millis();
        Ok(db_caps)
    }

    pub(crate) async fn detect_app_content_read(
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

    fn open_owner_key_for_failover(&self, stored: &StoredOwnerKey) -> Option<ResolvedTransport> {
        let master_key = self.config.provider_link_master_key.as_deref()?;
        let reader = self.model_vault_reader(master_key).ok()?;
        let opened = decrypt_personal_link_for_vault(stored, stored.workspace_id, &reader).ok()?;
        if url_host(&opened.base_url).is_none_or(|host| self.config.egress.host_exempt(&host)) {
            return None;
        }
        let bearer = opened.credential.presentable_bearer().to_string();
        if bearer.trim().is_empty() || is_unsafe_secret(&bearer) {
            return None;
        }
        Some(ResolvedTransport {
            endpoint: ProviderEndpoint {
                base_url: opened.base_url,
                bearer,
                source: crate::personal::PERSONAL_KEY_SOURCE,
                wire: ProviderWire::for_credential(&opened.credential),
                account_id: None,
            },
            credential: opened.credential,
            link_updated_at_ms: None,
            link_vault_meta: None,
            key_ref_id: Some(stored.link_id),
            relay: None,
        })
    }

    async fn load_team_candidates_from_db(
        &self,
        workspace_id: Uuid,
    ) -> Result<LoadedTeamCandidates, &'static str> {
        // 1. Load workspace team keys (`workspace_provider_link`) under RLS-bound
        //    `momo_workspace_key_worker`, plus installation primary (`provider_link`) and
        //    fallback hops (`provider_link_chain`) from PG.
        let stored_ws_keys = with_worker_workspace_key_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(
                async move { read_workspace_team_keys_for_worker_in_tx(conn, workspace_id).await },
            )
        })
        .await
        .map_err(|_| "workspace model key store unavailable")?;
        let (stored_primary, stored_chain) = {
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|_| "model key store unavailable")?;
            let primary = read_link(&mut conn)
                .await
                .map_err(|_| "model key store unavailable")?;
            let chain = read_chain(&mut conn)
                .await
                .map_err(|_| "model key chain unavailable")?;
            (primary, chain)
        };

        let mut transports: HashMap<Uuid, ResolvedTransport> = HashMap::new();
        let mut candidates: Vec<KeyCandidate> = Vec::new();
        let mut primary_provider: Option<String> = None;
        let mut direct_url_keys: HashSet<Uuid> = HashSet::new();

        for row in &stored_ws_keys {
            let mut cand = row.meta.to_key_candidate();
            if let Some(meta) = self.config.live_key_failover_meta.get(&row.meta.id) {
                cand.usage_flags = row.meta.usage_flags;
                if let Some(override_provider) = &meta.provider_override {
                    cand.provider = override_provider.clone();
                }
            }
            if row.meta.is_direct_url {
                direct_url_keys.insert(row.meta.id);
            }
            if primary_provider.is_none() && !row.meta.is_revoked() && row.meta.enabled {
                primary_provider = Some(cand.provider.clone());
            }
            if let Some(t) = self.open_workspace_team_key_for_execution(row) {
                transports.insert(row.meta.id, t);
            } else {
                cand.enabled = false;
            }
            candidates.push(cand);
        }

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
                if primary_provider.is_none() {
                    primary_provider = Some(provider.clone());
                }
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

        Ok(LoadedTeamCandidates {
            stored_ws_keys,
            stored_primary,
            stored_chain,
            candidates,
            transports,
            primary_provider,
            direct_url_keys,
        })
    }

    fn build_personal_candidate(
        &self,
        stored: &StoredOwnerKey,
        transport: &ResolvedTransport,
    ) -> KeyCandidate {
        let meta = self
            .config
            .live_key_failover_meta
            .get(&stored.link_id)
            .cloned()
            .unwrap_or_default();
        let is_anthropic = matches!(transport.credential, LinkCredential::AnthropicKey(_))
            || transport.endpoint.wire == ProviderWire::AnthropicMessages;
        let provider = meta.provider_override.unwrap_or_else(|| {
            infer_provider_id(&stored.base_url, Some(&stored.format), is_anthropic)
        });
        KeyCandidate {
            key_id: stored.link_id,
            workspace_id: Some(stored.workspace_id),
            source: KeyCandidateSource::LegacyPersonalAssigned {
                owner_member_id: stored.owner_member_id,
            },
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
        }
    }

    /// Re-verify channel archive/readability, agent liveness, run deadline, teammate-call
    /// revocation, and active personal/pinned key binding right before outbound send (#7790).
    ///
    /// Uses `FOR SHARE` on `channel`, `agent_run`, and `personal_provider_link` so concurrent
    /// archive/cancel/revoke updates commit before this final pre-send judgment reads them.
    #[allow(clippy::too_many_arguments)]
    pub async fn reverify_pre_send_guard(
        &self,
        workspace_id: Uuid,
        channel_id: Uuid,
        agent_member_id: Uuid,
        run_id: Uuid,
        fallback_caller_id: Option<Uuid>,
        is_welcome: bool,
        expected_owner_key_id: Option<Uuid>,
        expected_pinned_team_key_id: Option<Uuid>,
    ) -> Result<PreSendGuardVerdict, momo_db::DbError> {
        let snap = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                load_live_entitlement_snapshot_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_member_id,
                    run_id,
                    fallback_caller_id,
                    is_welcome,
                    true,
                )
                .await
            })
        })
        .await?;

        if let Some(reason) = check_snapshot_revocation(&snap) {
            return Ok(PreSendGuardVerdict::SilentStop(reason));
        }
        if let Some(expected_id) = expected_owner_key_id {
            let live_ok = snap
                .owner_key
                .as_ref()
                .is_some_and(|k| k.link_id == expected_id);
            if !live_ok {
                return Ok(PreSendGuardVerdict::SilentStop("personal_key_revoked"));
            }
        }
        if let Some(expected_pin_id) = expected_pinned_team_key_id {
            let Ok(Some(pin)) = snap.agent_pin.as_ref() else {
                return Ok(PreSendGuardVerdict::SilentStop("pinned_link_revoked"));
            };
            let Ok(loaded) = Box::pin(self.load_team_candidates_from_db(workspace_id)).await else {
                return Ok(PreSendGuardVerdict::SilentStop(
                    "model_key_store_unavailable",
                ));
            };
            if resolve_pinned_team_key_id(pin, loaded.stored_primary.as_ref(), &loaded.stored_chain)
                != Some(expected_pin_id)
            {
                return Ok(PreSendGuardVerdict::SilentStop("pinned_link_revoked"));
            }
        }
        Ok(PreSendGuardVerdict::Allowed)
    }

    /// Evaluate the exact same shared model entitlement rules (`evaluate_model_entitlement_pre_send`)
    /// for the non-failover (`live_key_failover_enabled == false`) outbound path with 0 ledger
    /// reservations (#7790).
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn check_non_failover_pre_send_entitlement(
        &self,
        workspace_id: Uuid,
        channel_id: Uuid,
        agent_member_id: Uuid,
        run_id: Uuid,
        fallback_caller_id: Option<Uuid>,
        is_welcome: bool,
        model: &str,
        max_output_tokens: u32,
        prompt_chars: usize,
        initial_transport: &ResolvedTransport,
        pin_ctx: Option<LiveKeyPinContext>,
    ) -> Result<NonFailoverEntitlementVerdict, momo_db::DbError> {
        let snap = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                load_live_entitlement_snapshot_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_member_id,
                    run_id,
                    fallback_caller_id,
                    is_welcome,
                    true,
                )
                .await
            })
        })
        .await?;

        if let Some(reason) = check_snapshot_revocation(&snap) {
            return Ok(NonFailoverEntitlementVerdict::EntitlementRevoked(reason));
        }

        let estimate = MaxCostEstimateInput {
            uncached_input_tokens: prompt_chars.max(1) as u64,
            cache_write_tokens: 0,
            cache_read_tokens: 0,
            max_output_tokens: max_output_tokens.max(1),
            max_reasoning_tokens: 0,
            max_tool_cost_micro_usd: 0,
        };
        let model_for_pricing = model.to_string();
        let rate_card = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            let model_for_pricing = model_for_pricing.clone();
            Box::pin(async move {
                read_model_rate_card_in_tx(conn, workspace_id, &model_for_pricing).await
            })
        })
        .await?;
        let estimated_max_cost_micro_usd = rate_card
            .as_ref()
            .and_then(|card| card.estimate_max_cost_micro_usd_ceil(&estimate).ok());

        let effective_caller = if is_welcome {
            None
        } else {
            snap.bound_requester_id.or(fallback_caller_id)
        };
        let attribution = if is_welcome {
            TeamCostAttribution::WorkspaceOwned
        } else if let Some(member_id) = effective_caller {
            TeamCostAttribution::HumanMember { member_id }
        } else {
            TeamCostAttribution::Unidentified
        };
        let purpose = if is_welcome {
            KeyUsagePurpose::AutomatedWork
        } else {
            KeyUsagePurpose::TeamAgentReply
        };

        let mut has_db_candidates = true;
        let (entitlement, candidates, requested_provider) = match pin_ctx {
            Some(LiveKeyPinContext::LegacyPersonalAssigned {
                owner_member_id,
                key_ref_id,
            }) => {
                let Some(stored) = &snap.owner_key else {
                    return Ok(NonFailoverEntitlementVerdict::EntitlementRevoked(
                        "personal_key_revoked",
                    ));
                };
                if stored.link_id != key_ref_id || stored.owner_member_id != owner_member_id {
                    return Ok(NonFailoverEntitlementVerdict::EntitlementRevoked(
                        "personal_key_revoked",
                    ));
                }
                let mut cands = Vec::new();
                let mut provider = String::from("openai");
                if let Some(t) = self.open_owner_key_for_failover(stored) {
                    let cand = self.build_personal_candidate(stored, &t);
                    provider = cand.provider.clone();
                    cands.push(cand);
                }
                (
                    SelectedEntitlement::LegacyPersonalAssigned {
                        owner_member_id,
                        assigned_key_id: key_ref_id,
                    },
                    cands,
                    provider,
                )
            }
            Some(LiveKeyPinContext::PinnedTeamLink { key_ref_id }) => {
                let Ok(loaded) = Box::pin(self.load_team_candidates_from_db(workspace_id)).await
                else {
                    return Ok(NonFailoverEntitlementVerdict::StoppedBeforeSend(
                        "model key store unavailable".to_string(),
                    ));
                };
                let valid = snap
                    .agent_pin
                    .as_ref()
                    .ok()
                    .and_then(Option::as_ref)
                    .is_some_and(|pin| {
                        resolve_pinned_team_key_id(
                            pin,
                            loaded.stored_primary.as_ref(),
                            &loaded.stored_chain,
                        ) == Some(key_ref_id)
                    });
                if !valid {
                    return Ok(NonFailoverEntitlementVerdict::EntitlementRevoked(
                        "pinned_link_revoked",
                    ));
                }
                let provider = loaded
                    .candidates
                    .iter()
                    .find(|c| c.key_id == key_ref_id)
                    .map(|c| c.provider.clone())
                    .or(loaded.primary_provider)
                    .unwrap_or_else(|| "openai".to_string());
                (
                    SelectedEntitlement::PinnedLink {
                        pinned_key_id: key_ref_id,
                        uses_team_credit: true,
                        limit_mode: self.config.team_limit_mode,
                        attribution,
                    },
                    loaded.candidates,
                    provider,
                )
            }
            Some(LiveKeyPinContext::NotPinned) => {
                if let Some(target_key_id) = initial_transport.key_ref_id {
                    let Ok(loaded) =
                        Box::pin(self.load_team_candidates_from_db(workspace_id)).await
                    else {
                        return Ok(NonFailoverEntitlementVerdict::StoppedBeforeSend(
                            "model key store unavailable".to_string(),
                        ));
                    };
                    if !self.config.model_key_issuance_enabled && !loaded.stored_ws_keys.is_empty()
                    {
                        return Ok(NonFailoverEntitlementVerdict::StoppedBeforeSend(
                            "workspace team key issuance disabled".to_string(),
                        ));
                    }
                    if loaded.direct_url_keys.contains(&target_key_id)
                        && estimated_max_cost_micro_usd.is_none()
                    {
                        return Ok(NonFailoverEntitlementVerdict::StoppedBeforeSend(
                            "model pricing required for direct destination".to_string(),
                        ));
                    }
                    let target_cand = loaded
                        .candidates
                        .iter()
                        .find(|c| c.key_id == target_key_id)
                        .cloned();
                    let is_primary = target_cand.as_ref().is_some_and(|c| {
                        matches!(
                            c.source,
                            KeyCandidateSource::InstallTeamPrimary
                                | KeyCandidateSource::WorkspaceTeamPrimary
                        )
                    });
                    let provider = target_cand
                        .as_ref()
                        .map(|c| c.provider.clone())
                        .or(loaded.primary_provider)
                        .unwrap_or_else(|| {
                            infer_provider_id(
                                &initial_transport.endpoint.base_url,
                                None,
                                initial_transport.endpoint.wire == ProviderWire::AnthropicMessages,
                            )
                        });
                    if is_primary {
                        (
                            SelectedEntitlement::TeamCredit {
                                limit_mode: self.config.team_limit_mode,
                                attribution,
                            },
                            target_cand.into_iter().collect(),
                            provider,
                        )
                    } else {
                        // A non-failover `default_ai` chain hop is evaluated against its own
                        // candidate rules without silently borrowing another key.
                        (
                            SelectedEntitlement::PinnedLink {
                                pinned_key_id: target_key_id,
                                uses_team_credit: true,
                                limit_mode: self.config.team_limit_mode,
                                attribution,
                            },
                            target_cand.into_iter().collect(),
                            provider,
                        )
                    }
                } else {
                    // Operator env provider (no DB provider_link row): evaluate the same
                    // call-level rules (PerMember, workspace/task caps, agent_class, binding)
                    // against the configured install-level transport without DB per-key lookups.
                    has_db_candidates = false;
                    let provider = infer_provider_id(
                        &initial_transport.endpoint.base_url,
                        None,
                        initial_transport.endpoint.wire == ProviderWire::AnthropicMessages,
                    );
                    let env_cand = KeyCandidate {
                        key_id: Uuid::nil(),
                        workspace_id: None,
                        source: KeyCandidateSource::InstallTeamPrimary,
                        provider: provider.clone(),
                        allowed_models: ModelAllowance::AnyModel,
                        enabled: true,
                        revoked: false,
                        workspace_suspended: false,
                        usage_flags: KeyUsageFlags::default(),
                        billing_org: BillingOrg::Unknown,
                        confirmed_spent_micro_usd: 0,
                        optional_limit_micro_usd: None,
                        active_reserved_micro_usd: 0,
                        unknown_reserved_micro_usd: 0,
                        unknown_count: 0,
                        confirmation_hold: false,
                        last_unknown_at_ms: None,
                    };
                    (
                        SelectedEntitlement::TeamCredit {
                            limit_mode: self.config.team_limit_mode,
                            attribution,
                        },
                        vec![env_cand],
                        provider,
                    )
                }
            }
            None => {
                // Co-hosted operator env pin / external subscription.
                has_db_candidates = false;
                (
                    SelectedEntitlement::ExternalSubscriptionOrSelfAuth,
                    Vec::new(),
                    infer_provider_id(
                        &initial_transport.endpoint.base_url,
                        None,
                        initial_transport.endpoint.wire == ProviderWire::AnthropicMessages,
                    ),
                )
            }
        };

        let mut eval_input = CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id,
            caller_member_id: effective_caller,
            entitlement,
            provider: requested_provider,
            model: model.to_string(),
            purpose,
            estimated_max_cost_micro_usd,
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: None,
            now_ms: now_ms(),
            live_key_failover_enabled: self.config.live_key_failover_enabled,
            candidates,
        };

        if has_db_candidates {
            let mut unused_period_starts = HashMap::new();
            let _ = Box::pin(self.refresh_candidate_ledger_states(
                workspace_id,
                run_id,
                if is_welcome { None } else { effective_caller },
                &mut eval_input,
                &mut unused_period_starts,
            ))
            .await?;
        } else if snap.run_exists {
            let totals = with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
                Box::pin(async move {
                    read_model_key_budget_totals_in_worker_tx(conn, workspace_id, run_id).await
                })
            })
            .await?;
            let db_caps = with_tenant_tx(&self.pool, workspace_id, move |conn| {
                Box::pin(async move {
                    read_workspace_and_task_caps_in_tx(conn, workspace_id, run_id).await
                })
            })
            .await?;
            eval_input.workspace_monthly_cap =
                build_workspace_budget_window(db_caps.workspace_monthly_cap_micro_usd, &totals);
            eval_input.task_budget =
                build_task_budget_window(db_caps.task_limit_micro_usd, &totals);
            eval_input.now_ms = totals.server_now.timestamp_millis();
        }

        let entitlement_input = ModelEntitlementInput {
            run_id,
            execution_site: EntitlementExecutionSite::Server,
            agent_class: snap.agent_class,
            agent_active: snap.agent_active && snap.run_active_and_bound,
            channel_archived: snap.channel_archived,
            caller_can_read_channel: snap.caller_can_read_channel,
            work_binding: WorkAuthorizationBinding {
                bound_workspace_id: workspace_id,
                bound_run_id: run_id,
                bound_requester_id: if is_welcome {
                    None
                } else {
                    snap.bound_requester_id
                },
                expires_at_ms: snap.run_deadline_ms,
            },
            device_memory: None,
            member_reservation_confirmed: false,
            evaluation: eval_input,
        };
        let decision = evaluate_model_entitlement_pre_send(&entitlement_input);
        if decision.allowed {
            Ok(NonFailoverEntitlementVerdict::Allowed)
        } else {
            Ok(NonFailoverEntitlementVerdict::StoppedBeforeSend(
                "model key unavailable".to_string(),
            ))
        }
    }

    /// Read-only live entitlement preview sharing the exact DB snapshot, candidate builder,
    /// ledger state read, and policy evaluator as pre-send execution — 0 reservations (로5, #7790).
    pub async fn preview_live_model_entitlement(
        &self,
        req: &LiveEntitlementPreviewRequest,
    ) -> Result<ModelEntitlementDecision, String> {
        let ws = req.workspace_id;
        let ch = req.channel_id;
        let agent = req.agent_member_id;
        let run = req.run_id;
        let caller = req.caller_member_id;
        let is_welcome = req.is_welcome;
        let snap = with_tenant_tx(&self.pool, ws, move |conn| {
            Box::pin(async move {
                load_live_entitlement_snapshot_in_tx(
                    conn, ws, ch, agent, run, caller, is_welcome, false,
                )
                .await
            })
        })
        .await
        .map_err(|e| format!("entitlement snapshot unavailable: {e}"))?;

        let estimate = MaxCostEstimateInput {
            uncached_input_tokens: req.prompt_chars.max(1) as u64,
            cache_write_tokens: 0,
            cache_read_tokens: 0,
            max_output_tokens: req.max_output_tokens.max(1),
            max_reasoning_tokens: 0,
            max_tool_cost_micro_usd: 0,
        };
        let model_for_pricing = req.model.clone();
        let rate_card = with_tenant_tx(&self.pool, ws, move |conn| {
            let model_for_pricing = model_for_pricing.clone();
            Box::pin(async move { read_model_rate_card_in_tx(conn, ws, &model_for_pricing).await })
        })
        .await
        .map_err(|e| format!("model pricing unavailable: {e}"))?;
        let estimated_max_cost_micro_usd = rate_card
            .as_ref()
            .and_then(|card| card.estimate_max_cost_micro_usd_ceil(&estimate).ok());

        let effective_caller = if is_welcome {
            None
        } else {
            req.caller_member_id.or(snap.bound_requester_id)
        };
        let attribution = if is_welcome {
            TeamCostAttribution::WorkspaceOwned
        } else if let Some(member_id) = effective_caller {
            TeamCostAttribution::HumanMember { member_id }
        } else {
            TeamCostAttribution::Unidentified
        };
        let purpose = if is_welcome {
            KeyUsagePurpose::AutomatedWork
        } else {
            KeyUsagePurpose::TeamAgentReply
        };

        let (entitlement, candidates, requested_provider, direct_url_keys) = if snap.uses_owner_key
        {
            let mut cands = Vec::new();
            let mut provider = String::from("openai");
            let ent = if let Some(stored) = &snap.owner_key {
                if let Some(t) = self.open_owner_key_for_failover(stored) {
                    let cand = self.build_personal_candidate(stored, &t);
                    provider = cand.provider.clone();
                    cands.push(cand);
                }
                SelectedEntitlement::LegacyPersonalAssigned {
                    owner_member_id: stored.owner_member_id,
                    assigned_key_id: stored.link_id,
                }
            } else {
                let owner_id = match snap.agent_class {
                    EntitlementAgentClass::Personal {
                        owner_member_id, ..
                    } => owner_member_id,
                    _ => Uuid::nil(),
                };
                SelectedEntitlement::LegacyPersonalAssigned {
                    owner_member_id: owner_id,
                    assigned_key_id: Uuid::nil(),
                }
            };
            (ent, cands, provider, HashSet::new())
        } else {
            let loaded = Box::pin(self.load_team_candidates_from_db(ws))
                .await
                .map_err(str::to_string)?;
            let stored_primary = loaded.stored_primary;
            let stored_chain = loaded.stored_chain;
            let cands = loaded.candidates;
            let primary_provider = loaded.primary_provider;
            let direct_url_keys = loaded.direct_url_keys;
            match &snap.agent_pin {
                Err(_) => (
                    SelectedEntitlement::PinnedLink {
                        pinned_key_id: Uuid::nil(),
                        uses_team_credit: true,
                        limit_mode: self.config.team_limit_mode,
                        attribution,
                    },
                    Vec::new(),
                    primary_provider.unwrap_or_else(|| "openai".to_string()),
                    direct_url_keys,
                ),
                Ok(Some(pin)) if pin.kind == PinKind::TeamLink => {
                    let resolved_id =
                        resolve_pinned_team_key_id(pin, stored_primary.as_ref(), &stored_chain);
                    let provider = resolved_id
                        .and_then(|id| cands.iter().find(|c| c.key_id == id))
                        .map(|c| c.provider.clone())
                        .or(primary_provider)
                        .unwrap_or_else(|| "openai".to_string());
                    (
                        SelectedEntitlement::PinnedLink {
                            pinned_key_id: resolved_id.unwrap_or_else(Uuid::nil),
                            uses_team_credit: true,
                            limit_mode: self.config.team_limit_mode,
                            attribution,
                        },
                        if resolved_id.is_some() {
                            cands
                        } else {
                            Vec::new()
                        },
                        provider,
                        direct_url_keys,
                    )
                }
                Ok(Some(_)) => (
                    SelectedEntitlement::ExternalSubscriptionOrSelfAuth,
                    Vec::new(),
                    primary_provider.unwrap_or_else(|| "openai".to_string()),
                    direct_url_keys,
                ),
                Ok(None) => {
                    let filtered = filter_preview_team_candidates(
                        ws,
                        !loaded.stored_ws_keys.is_empty(),
                        self.config.model_key_issuance_enabled,
                        self.config.live_key_failover_enabled,
                        cands,
                    );
                    (
                        SelectedEntitlement::TeamCredit {
                            limit_mode: self.config.team_limit_mode,
                            attribution,
                        },
                        filtered,
                        primary_provider.unwrap_or_else(|| "openai".to_string()),
                        direct_url_keys,
                    )
                }
            }
        };

        let mut eval_input = CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id: ws,
            caller_member_id: effective_caller,
            entitlement,
            provider: requested_provider,
            model: req.model.clone(),
            purpose,
            estimated_max_cost_micro_usd,
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: None,
            now_ms: now_ms(),
            live_key_failover_enabled: self.config.live_key_failover_enabled,
            candidates,
        };
        if snap.run_exists {
            let mut unused_period_starts = HashMap::new();
            let _ = Box::pin(self.refresh_candidate_ledger_states(
                ws,
                run,
                effective_caller,
                &mut eval_input,
                &mut unused_period_starts,
            ))
            .await
            .map_err(|e| format!("model key ledger unavailable: {e}"))?;
        }

        let expires_at_ms = match (snap.run_deadline_ms, req.expires_at_ms) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        let entitlement_input = ModelEntitlementInput {
            run_id: run,
            execution_site: EntitlementExecutionSite::Server,
            agent_class: snap.agent_class,
            agent_active: snap.agent_active && snap.run_active_and_bound,
            channel_archived: snap.channel_archived,
            caller_can_read_channel: snap.caller_can_read_channel,
            work_binding: WorkAuthorizationBinding {
                bound_workspace_id: ws,
                bound_run_id: run,
                bound_requester_id: if is_welcome {
                    None
                } else {
                    snap.bound_requester_id
                },
                expires_at_ms,
            },
            device_memory: None,
            member_reservation_confirmed: false,
            evaluation: eval_input,
        };
        let decision = preview_model_entitlement(&entitlement_input);
        Ok(apply_preview_direct_url_pricing_gate(
            decision,
            &direct_url_keys,
            estimated_max_cost_micro_usd,
        ))
    }

    /// Execute one live model call under the 아17 + 로5 policy, ledger reservation, and
    /// post-failure failover gate. Only called when `self.config.live_key_failover_enabled == true`.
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
        if self.check_vault_epoch_gate().await.is_err() {
            return LiveCallExecution::StoppedBeforeSend {
                reason: "model vault requires restore reconciliation before outbound calls"
                    .to_string(),
                endpoint: initial_transport.endpoint.clone(),
            };
        }

        let workspace_id = job.workspace_id;
        let fallback_caller = payload.approved_by.or(payload.author_member_id);
        let snap_ch = started_address.channel_id;
        let snap_agent = started_address.agent_member_id;
        let is_welcome = payload.is_welcome();
        let snap = match with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                load_live_entitlement_snapshot_in_tx(
                    conn,
                    workspace_id,
                    snap_ch,
                    snap_agent,
                    run_id,
                    fallback_caller,
                    is_welcome,
                    true,
                )
                .await
            })
        })
        .await
        {
            Ok(s) => s,
            Err(_) => {
                return LiveCallExecution::StoppedBeforeSend {
                    reason: "model entitlement snapshot unavailable".to_string(),
                    endpoint: initial_transport.endpoint.clone(),
                };
            }
        };

        if let Some(reason) = check_snapshot_revocation(&snap) {
            return LiveCallExecution::EntitlementRevoked { reason };
        }

        // 1-2. Load live credentials matching the turn's entitlement kind (personal vs team/pinned).
        let (
            mut stored_ws_keys,
            mut candidates,
            mut transports,
            primary_provider,
            mut direct_url_keys,
            pin_still_valid,
        ) = match pin_ctx {
            LiveKeyPinContext::LegacyPersonalAssigned {
                owner_member_id,
                key_ref_id,
            } => {
                let mut cands = Vec::new();
                let mut map = HashMap::new();
                let mut prov = None;
                if let Some(stored) = &snap.owner_key {
                    if stored.link_id == key_ref_id && stored.owner_member_id == owner_member_id {
                        if let Some(t) = self.open_owner_key_for_failover(stored) {
                            let cand = self.build_personal_candidate(stored, &t);
                            prov = Some(cand.provider.clone());
                            cands.push(cand);
                            map.insert(key_ref_id, t);
                        }
                    }
                }
                (Vec::new(), cands, map, prov, HashSet::new(), true)
            }
            LiveKeyPinContext::PinnedTeamLink { key_ref_id } => {
                let loaded = match Box::pin(self.load_team_candidates_from_db(workspace_id)).await {
                    Ok(loaded) => loaded,
                    Err(reason) => {
                        return LiveCallExecution::StoppedBeforeSend {
                            reason: reason.to_string(),
                            endpoint: initial_transport.endpoint.clone(),
                        };
                    }
                };
                let valid = snap
                    .agent_pin
                    .as_ref()
                    .ok()
                    .and_then(Option::as_ref)
                    .is_some_and(|pin| {
                        resolve_pinned_team_key_id(
                            pin,
                            loaded.stored_primary.as_ref(),
                            &loaded.stored_chain,
                        ) == Some(key_ref_id)
                    });
                (
                    loaded.stored_ws_keys,
                    loaded.candidates,
                    loaded.transports,
                    loaded.primary_provider,
                    loaded.direct_url_keys,
                    valid,
                )
            }
            LiveKeyPinContext::NotPinned => {
                let mut loaded =
                    match Box::pin(self.load_team_candidates_from_db(workspace_id)).await {
                        Ok(loaded) => loaded,
                        Err(reason) => {
                            return LiveCallExecution::StoppedBeforeSend {
                                reason: reason.to_string(),
                                endpoint: initial_transport.endpoint.clone(),
                            };
                        }
                    };
                loaded.retain_named(&request.model, &payload.model, &self.config.default_model);
                (
                    loaded.stored_ws_keys,
                    loaded.candidates,
                    loaded.transports,
                    loaded.primary_provider,
                    loaded.direct_url_keys,
                    true,
                )
            }
        };
        if !pin_still_valid {
            return LiveCallExecution::EntitlementRevoked {
                reason: "pinned_link_revoked",
            };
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

        // #7794 (ADR-0228 D3·D4): once a turn enters a continuation call (`iteration > 0`) or has
        // executed a private tool (`used_private_tool`), lock non-pinned team calls to the exact
        // key already used (`initial_transport.key_ref_id`) so mid-job revocation or purpose
        // disabling produces 0 additional transmissions instead of silently switching to another
        // key (potentially another billing organization).
        let lock_continuation =
            (iteration > 0 || used_private_tool) && matches!(pin_ctx, LiveKeyPinContext::NotPinned);
        let locked_continuation_key_id = if lock_continuation {
            initial_transport.key_ref_id
        } else {
            None
        };
        if lock_continuation {
            if let Some(locked_id) = locked_continuation_key_id {
                candidates.retain(|cand| {
                    cand.key_id == locked_id
                        && (stored_ws_keys.is_empty() || is_workspace_team_source(cand.source))
                });
            } else {
                candidates.clear();
            }
        }

        // Determine requested provider from pinned/personal key, locked continuation key, or primary key.
        let requested_provider = match pin_ctx {
            LiveKeyPinContext::PinnedTeamLink { key_ref_id }
            | LiveKeyPinContext::LegacyPersonalAssigned { key_ref_id, .. } => candidates
                .iter()
                .find(|c| c.key_id == key_ref_id)
                .map(|c| c.provider.clone()),
            LiveKeyPinContext::NotPinned => locked_continuation_key_id
                .and_then(|key_ref_id| {
                    candidates
                        .iter()
                        .find(|c| c.key_id == key_ref_id)
                        .map(|c| c.provider.clone())
                })
                .or_else(|| primary_provider.clone()),
        }
        .unwrap_or_else(|| {
            infer_provider_id(
                &initial_transport.endpoint.base_url,
                None,
                initial_transport.endpoint.wire == ProviderWire::AnthropicMessages,
            )
        });

        // 3. Build entitlement, purpose, and prior consent from authoritative snapshot.
        let caller_member_id = if is_welcome {
            None
        } else {
            snap.bound_requester_id.or(fallback_caller)
        };
        let ledger_requester_id = if is_welcome { None } else { caller_member_id };
        let attribution = if is_welcome {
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
                limit_mode: self.config.team_limit_mode,
                attribution,
            },
            LiveKeyPinContext::NotPinned => SelectedEntitlement::TeamCredit {
                limit_mode: self.config.team_limit_mode,
                attribution,
            },
            LiveKeyPinContext::LegacyPersonalAssigned {
                owner_member_id,
                key_ref_id,
            } => SelectedEntitlement::LegacyPersonalAssigned {
                owner_member_id,
                assigned_key_id: key_ref_id,
            },
        };
        let purpose = if is_welcome {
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

        // 4. Compute request max-cost estimate input matching the limit the request goes out with.
        let max_output_tokens = output_ceiling(
            &initial_transport.endpoint,
            request,
            self.config.max_output_tokens,
        )
        .unsigned_abs();
        let estimate = MaxCostEstimateInput {
            uncached_input_tokens: prompt_chars.max(1) as u64,
            cache_write_tokens: 0,
            cache_read_tokens: 0,
            max_output_tokens,
            max_reasoning_tokens: 0,
            max_tool_cost_micro_usd: 0,
        };
        let model_for_pricing = request.model.clone();
        let rate_card = match with_worker_workspace_key_tx(&self.pool, workspace_id, move |conn| {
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

        let mut period_starts: HashMap<Uuid, DateTime<Utc>> = HashMap::new();
        let mut db_caps = match Box::pin(self.refresh_candidate_ledger_states(
            workspace_id,
            run_id,
            ledger_requester_id,
            &mut eval_input,
            &mut period_starts,
        ))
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

        // 5. Issuance gate (#7794) + initial candidate selection via the shared preview/pre-send
        //    entitlement evaluator (`evaluate_model_entitlement_pre_send`, combining
        //    `evaluate_candidates` and `judge_single_key_pre_call`; 로5 #7790).
        if !self.config.model_key_issuance_enabled && !stored_ws_keys.is_empty() {
            return LiveCallExecution::StoppedBeforeSend {
                reason: "workspace team key issuance disabled".to_string(),
                endpoint: initial_transport.endpoint.clone(),
            };
        }
        let entitlement_input = ModelEntitlementInput {
            run_id,
            execution_site: EntitlementExecutionSite::Server,
            agent_class: snap.agent_class,
            agent_active: snap.agent_active && snap.run_active_and_bound,
            channel_archived: snap.channel_archived,
            caller_can_read_channel: snap.caller_can_read_channel,
            work_binding: WorkAuthorizationBinding {
                bound_workspace_id: workspace_id,
                bound_run_id: run_id,
                bound_requester_id: if is_welcome {
                    None
                } else {
                    snap.bound_requester_id
                },
                expires_at_ms: snap.run_deadline_ms,
            },
            device_memory: None,
            // Per-member caller-share reservation ledger lands in 발3; while absent, PerMember
            // mode fails closed with 0 transmissions (AC2).
            member_reservation_confirmed: false,
            evaluation: eval_input.clone(),
        };
        let initial_entitlement = evaluate_model_entitlement_pre_send(&entitlement_input);
        let Some(mut current_key_id) = initial_entitlement
            .allowed
            .then_some(initial_entitlement.selected_key_id)
            .flatten()
        else {
            if initial_entitlement.stop_reason == Some(ModelKeyStopReason::Unknown) {
                let initial_eval = evaluate_candidates(&eval_input);
                Box::pin(self.record_shortfall_alert_from_decisions(
                    job.id,
                    workspace_id,
                    ledger_requester_id,
                    &initial_eval.decisions,
                    &eval_input,
                    &period_starts,
                ))
                .await;
            }
            tracing::warn!(
                outbox_id = job.id,
                run_id = %run_id,
                call_seq,
                "live key entitlement declined all candidates before send"
            );
            return LiveCallExecution::StoppedBeforeSend {
                reason: "model key unavailable".to_string(),
                endpoint: initial_transport.endpoint.clone(),
            };
        };
        // ADR-0228 D4 (#7794 AC2): a direct-URL workspace team key without a known unit price
        // cannot price usage and must produce 0 transmissions.
        if direct_url_keys.contains(&current_key_id) && estimated_max_cost_micro_usd.is_none() {
            return LiveCallExecution::StoppedBeforeSend {
                reason: "model pricing required for direct destination".to_string(),
                endpoint: initial_transport.endpoint.clone(),
            };
        }

        let (key_scope, key_owner_member_id) = match pin_ctx {
            LiveKeyPinContext::LegacyPersonalAssigned {
                owner_member_id, ..
            } => (KeyLimitScope::Personal, Some(owner_member_id)),
            LiveKeyPinContext::NotPinned | LiveKeyPinContext::PinnedTeamLink { .. } => {
                (KeyLimitScope::Team, None)
            }
        };

        // 6. Attempt loop: (re-verify entitlement on retry) → reserve → final locked pre-send
        //    judgment → transmit → settle/release → post-failure failover gate.
        let mut attempt_no: i32 = 1;
        let mut sent_any_outbound = false;
        let mut pre_send_skipped_ids: HashSet<Uuid> = HashSet::new();
        let expected_owner_key_id = match pin_ctx {
            LiveKeyPinContext::LegacyPersonalAssigned { key_ref_id, .. } => Some(key_ref_id),
            LiveKeyPinContext::NotPinned | LiveKeyPinContext::PinnedTeamLink { .. } => None,
        };
        let expected_pinned_team_key_id = match pin_ctx {
            LiveKeyPinContext::PinnedTeamLink { key_ref_id } => Some(key_ref_id),
            LiveKeyPinContext::NotPinned | LiveKeyPinContext::LegacyPersonalAssigned { .. } => None,
        };

        loop {
            if attempt_no > 1 {
                // Re-verify vault restore reconciliation gate on EVERY failover / retry transition
                // (both reservation-denied and provider-failed paths, #7793).
                if self.check_vault_epoch_gate().await.is_err() {
                    return LiveCallExecution::StoppedBeforeSend {
                        reason: "model vault requires restore reconciliation before outbound calls"
                            .to_string(),
                        endpoint: initial_transport.endpoint.clone(),
                    };
                }
                // Re-verify live entitlement with `FOR SHARE` before reserving any retry /
                // fallback key so mid-flight channel archive, cancellation, revocation, or
                // budget exhaustion stops with 0 reservations and 0 outbound sends (#7790).
                let retry_snap = match with_tenant_tx(&self.pool, workspace_id, move |conn| {
                    Box::pin(async move {
                        load_live_entitlement_snapshot_in_tx(
                            conn,
                            workspace_id,
                            snap_ch,
                            snap_agent,
                            run_id,
                            fallback_caller,
                            is_welcome,
                            true,
                        )
                        .await
                    })
                })
                .await
                {
                    Ok(s) => s,
                    Err(_) => {
                        return LiveCallExecution::StoppedBeforeSend {
                            reason: "model entitlement snapshot unavailable".to_string(),
                            endpoint: initial_transport.endpoint.clone(),
                        };
                    }
                };
                if let Some(reason) = check_snapshot_revocation(&retry_snap) {
                    return LiveCallExecution::EntitlementRevoked { reason };
                }
                if let Some(expected_id) = expected_owner_key_id {
                    if retry_snap
                        .owner_key
                        .as_ref()
                        .is_none_or(|k| k.link_id != expected_id)
                    {
                        return LiveCallExecution::EntitlementRevoked {
                            reason: "personal_key_revoked",
                        };
                    }
                }
                if let Some(expected_pin_id) = expected_pinned_team_key_id {
                    let Ok(Some(pin)) = retry_snap.agent_pin.as_ref() else {
                        return LiveCallExecution::EntitlementRevoked {
                            reason: "pinned_link_revoked",
                        };
                    };
                    let Ok(loaded) =
                        Box::pin(self.load_team_candidates_from_db(workspace_id)).await
                    else {
                        return LiveCallExecution::StoppedBeforeSend {
                            reason: "model key store unavailable".to_string(),
                            endpoint: initial_transport.endpoint.clone(),
                        };
                    };
                    if resolve_pinned_team_key_id(
                        pin,
                        loaded.stored_primary.as_ref(),
                        &loaded.stored_chain,
                    ) != Some(expected_pin_id)
                    {
                        return LiveCallExecution::EntitlementRevoked {
                            reason: "pinned_link_revoked",
                        };
                    }
                }
                if matches!(pin_ctx, LiveKeyPinContext::NotPinned) {
                    // Reload workspace & installation team keys from DB on failover transitions so
                    // mid-flight revocation, disablement, purpose toggle, allowed-model change, or
                    // issuance-switch state is enforced before reserving the fallback key (#7790 · #7794).
                    let mut loaded =
                        match Box::pin(self.load_team_candidates_from_db(workspace_id)).await {
                            Ok(loaded) => loaded,
                            Err(reason) => {
                                return LiveCallExecution::StoppedBeforeSend {
                                    reason: reason.to_string(),
                                    endpoint: initial_transport.endpoint.clone(),
                                };
                            }
                        };
                    loaded.retain_named(&request.model, &payload.model, &self.config.default_model);
                    if !self.config.model_key_issuance_enabled && !loaded.stored_ws_keys.is_empty()
                    {
                        return LiveCallExecution::StoppedBeforeSend {
                            reason: "workspace team key issuance disabled".to_string(),
                            endpoint: initial_transport.endpoint.clone(),
                        };
                    }
                    stored_ws_keys = loaded.stored_ws_keys;
                    let mut refreshed_candidates = loaded.candidates;
                    if !stored_ws_keys.is_empty() {
                        refreshed_candidates.retain(|cand| {
                            cand.workspace_id == Some(workspace_id)
                                && is_workspace_team_source(cand.source)
                        });
                    }
                    if !job_state.exhausted_billing_orgs.is_empty() {
                        refreshed_candidates.retain(|cand| {
                            job_state.exhausted_billing_orgs.iter().all(|exhausted| {
                                cand.billing_org.is_confirmed_different_from(exhausted)
                            })
                        });
                    }
                    if lock_continuation {
                        if let Some(locked_id) = locked_continuation_key_id {
                            refreshed_candidates.retain(|cand| cand.key_id == locked_id);
                        } else {
                            refreshed_candidates.clear();
                        }
                    }
                    eval_input.candidates = refreshed_candidates;
                    transports = loaded.transports;
                    direct_url_keys = loaded.direct_url_keys;
                }
                match Box::pin(self.refresh_candidate_ledger_states(
                    workspace_id,
                    run_id,
                    ledger_requester_id,
                    &mut eval_input,
                    &mut period_starts,
                ))
                .await
                {
                    Ok(caps) => db_caps = caps,
                    Err(_) => {
                        return LiveCallExecution::StoppedBeforeSend {
                            reason: "model key ledger unavailable".to_string(),
                            endpoint: initial_transport.endpoint.clone(),
                        };
                    }
                }
                let mut retry_eval = eval_input.clone();
                retry_eval.candidates.retain(|c| c.key_id == current_key_id);
                let retry_entitlement = ModelEntitlementInput {
                    run_id,
                    execution_site: EntitlementExecutionSite::Server,
                    agent_class: retry_snap.agent_class,
                    agent_active: retry_snap.agent_active && retry_snap.run_active_and_bound,
                    channel_archived: retry_snap.channel_archived,
                    caller_can_read_channel: retry_snap.caller_can_read_channel,
                    work_binding: WorkAuthorizationBinding {
                        bound_workspace_id: workspace_id,
                        bound_run_id: run_id,
                        bound_requester_id: if is_welcome {
                            None
                        } else {
                            retry_snap.bound_requester_id
                        },
                        expires_at_ms: retry_snap.run_deadline_ms,
                    },
                    device_memory: None,
                    member_reservation_confirmed: false,
                    evaluation: retry_eval,
                };
                if !evaluate_model_entitlement_pre_send(&retry_entitlement).allowed {
                    return LiveCallExecution::StoppedBeforeSend {
                        reason: "model key unavailable".to_string(),
                        endpoint: initial_transport.endpoint.clone(),
                    };
                }
            }

            if direct_url_keys.contains(&current_key_id) && estimated_max_cost_micro_usd.is_none() {
                return LiveCallExecution::StoppedBeforeSend {
                    reason: "model pricing required for direct destination".to_string(),
                    endpoint: initial_transport.endpoint.clone(),
                };
            }

            let Some(mut current_transport) = transports.remove(&current_key_id) else {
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
                key_scope,
                key_owner_member_id,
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
                    if reserve_res.outcome == ReserveOutcome::StopBlockedByUnknownReservation
                        && reserve_res.unknown_reserved_micro_usd > 0
                    {
                        self.record_unknown_shortfall_alert(
                            job.id,
                            RecordShortfallAlertRequest {
                                workspace_id,
                                key_ref_id: current_key_id,
                                key_scope,
                                owner_member_id: key_owner_member_id,
                                requester_member_id: ledger_requester_id,
                                period_start: reserve_res.period_start,
                                unknown_reserved_micro_usd: reserve_res.unknown_reserved_micro_usd,
                            },
                        )
                        .await;
                    }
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
                        if let Ok(refreshed_caps) = Box::pin(self.refresh_candidate_ledger_states(
                            workspace_id,
                            run_id,
                            ledger_requester_id,
                            &mut eval_input,
                            &mut period_starts,
                        ))
                        .await
                        {
                            db_caps = refreshed_caps;
                        } else {
                            return LiveCallExecution::StoppedBeforeSend {
                                reason: "model key ledger unavailable".to_string(),
                                endpoint: current_transport.endpoint,
                            };
                        }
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
                        period_starts.insert(current_key_id, reserve_res.period_start);
                        let next_eval = evaluate_candidates(&eval_input);
                        if let Some(next_id) = next_eval
                            .selected_key_id
                            .filter(|id| !pre_send_skipped_ids.contains(id))
                        {
                            let next_fits = eval_input
                                .candidates
                                .iter()
                                .find(|c| c.key_id == next_id)
                                .is_some_and(|cand| {
                                    judge_single_key_pre_call(
                                        cand,
                                        eval_input.estimated_max_cost_micro_usd,
                                        eval_input.task_budget,
                                        eval_input.workspace_monthly_cap,
                                        eval_input.now_ms,
                                    )
                                    .0 == KeyLimitVerdict::Fits
                                });
                            if next_fits {
                                current_key_id = next_id;
                                attempt_no += 1;
                                continue;
                            }
                        }
                        Box::pin(self.record_shortfall_alert_from_decisions(
                            job.id,
                            workspace_id,
                            ledger_requester_id,
                            &next_eval.decisions,
                            &eval_input,
                            &period_starts,
                        ))
                        .await;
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

            // Final pre-send judgment point immediately before EVERY outbound transmission
            // (including primary and fallback attempts; locked `FOR SHARE`). If revoked after
            // reservation and before transmission, release the unused reservation and stop
            // silently with 0 outbound sends and 0 channel writes (#7790).
            match self
                .reverify_pre_send_guard(
                    workspace_id,
                    snap_ch,
                    snap_agent,
                    run_id,
                    fallback_caller,
                    is_welcome,
                    expected_owner_key_id,
                    expected_pinned_team_key_id,
                )
                .await
            {
                Ok(PreSendGuardVerdict::Allowed) => {}
                Ok(PreSendGuardVerdict::SilentStop(reason)) => {
                    let _ = with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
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
                    .await;
                    return LiveCallExecution::EntitlementRevoked { reason };
                }
                Err(_) => {
                    let _ = with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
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
                    .await;
                    return LiveCallExecution::StoppedBeforeSend {
                        reason: "pre-send entitlement check unavailable".to_string(),
                        endpoint: current_transport.endpoint,
                    };
                }
            }

            // Final pre-send workspace team key re-verification immediately after ledger
            // reservation: if the selected workspace team key was revoked, disabled, had its
            // purpose toggled off, or no longer permits the final model/pricing, release the
            // unused reservation and stop with 0 outbound transmissions (#7790 · #7794).
            if current_transport.endpoint.source == WORKSPACE_TEAM_KEY_SOURCE {
                match Box::pin(self.reverify_workspace_team_key_before_send(
                    workspace_id,
                    Some(current_key_id),
                    purpose,
                    &request.model,
                ))
                .await
                {
                    WorkspaceTeamTransport::Selected(fresh_transport) => {
                        current_transport = fresh_transport;
                    }
                    WorkspaceTeamTransport::Blocked(reason) => {
                        let _ = with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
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
                        .await;
                        return LiveCallExecution::StoppedBeforeSend {
                            reason: reason.to_string(),
                            endpoint: current_transport.endpoint,
                        };
                    }
                    WorkspaceTeamTransport::ReadFailed(_)
                    | WorkspaceTeamTransport::NoWorkspaceKeys => {
                        let _ = with_worker_key_ledger_tx(&self.pool, workspace_id, move |conn| {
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
                        .await;
                        return LiveCallExecution::StoppedBeforeSend {
                            reason: "workspace team key pre-send check unavailable".to_string(),
                            endpoint: current_transport.endpoint,
                        };
                    }
                }
            }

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
                )
                .held_by(job);
                pump = Some(partial::Pump::start(
                    self.pool.clone(),
                    started_address,
                    deltas,
                    partial::PARTIAL_WINDOW,
                    answer,
                ));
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
                Some(pump) => pump.finish().await,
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
                        usage: completion.usage,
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

                    if let Ok(refreshed_caps) = Box::pin(self.refresh_candidate_ledger_states(
                        workspace_id,
                        run_id,
                        ledger_requester_id,
                        &mut eval_input,
                        &mut period_starts,
                    ))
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

                    Box::pin(self.record_shortfall_alert_from_decisions(
                        job.id,
                        workspace_id,
                        ledger_requester_id,
                        &decision.decisions,
                        &eval_input,
                        &period_starts,
                    ))
                    .await;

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

    #[test]
    fn budget_windows_preserve_existing_workspace_and_task_spend_at_exact_boundary() {
        let totals = WorkerKeyBudgetTotals {
            ws_confirmed_spent_micro_usd: 400,
            ws_active_reserved_micro_usd: 150,
            ws_unknown_reserved_micro_usd: 50,
            task_confirmed_spent_micro_usd: 120,
            task_active_reserved_micro_usd: 30,
            task_unknown_reserved_micro_usd: 10,
            server_now: chrono::Utc::now(),
        };
        let ws_win = build_workspace_budget_window(Some(1_000), &totals).expect("ws cap");
        assert!(ws_win.can_reserve(400), "exact remaining (400) must fit");
        assert!(!ws_win.can_reserve(401), "1 micro-USD over must refuse");

        let task_win = build_task_budget_window(Some(200), &totals).expect("task cap");
        assert!(task_win.can_reserve(40), "exact remaining (40) must fit");
        assert!(!task_win.can_reserve(41), "1 micro-USD over must refuse");

        assert!(build_workspace_budget_window(None, &totals).is_none());
        assert!(build_task_budget_window(None, &totals).is_none());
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
            taken_over: false,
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
            relay: None,
        };
        let request = ChatRequest {
            model: "gpt-4o-mini".to_string(),
            provider: None,
            messages: vec![],
            max_tokens: Some(64),
            room: None,
            background: false,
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

    fn test_candidate(
        key_id: Uuid,
        source: KeyCandidateSource,
        org: &str,
        limit: Option<i64>,
        confirmed: i64,
        unknown_reserved: i64,
    ) -> KeyCandidate {
        KeyCandidate {
            key_id,
            workspace_id: None,
            source,
            provider: "openai".to_string(),
            allowed_models: momo_settings::ModelAllowance::AnyModel,
            enabled: true,
            revoked: false,
            workspace_suspended: false,
            usage_flags: momo_settings::KeyUsageFlags::default(),
            billing_org: BillingOrg::parse(Some(org)),
            confirmed_spent_micro_usd: confirmed,
            optional_limit_micro_usd: limit,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: unknown_reserved,
            unknown_count: if unknown_reserved > 0 { 1 } else { 0 },
            confirmation_hold: false,
            last_unknown_at_ms: if unknown_reserved > 0 {
                Some(1_000)
            } else {
                None
            },
        }
    }

    /// #8097: a gateway nobody named and api.openai.com are one provider to the evaluation (`infer_provider_id`), so
    /// without this a request built as `hermes-agent` for the first would be failed over, as it stands, to the second.
    #[test]
    fn a_request_goes_on_only_to_a_key_that_knows_it_by_the_name_it_has() {
        const GATEWAY: &str = "https://gateway.example/v1";
        const COMPANY: &str = "https://api.openai.com/v1";
        let (gateway, company, unopened) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let left = |sent: &str, asked: &str, agent_model: &str| {
            let fallback = |position| KeyCandidateSource::InstallTeamFallback { position };
            let opened = |base_url: &str| ResolvedTransport {
                endpoint: ProviderEndpoint {
                    base_url: base_url.to_string(),
                    ..ProviderEndpoint::default()
                },
                credential: LinkCredential::Bearer("sk-fixture".to_string()),
                link_updated_at_ms: None,
                link_vault_meta: None,
                key_ref_id: None,
                relay: None,
            };
            let mut loaded = LoadedTeamCandidates {
                stored_ws_keys: Vec::new(),
                stored_primary: None,
                stored_chain: Vec::new(),
                candidates: [
                    (gateway, KeyCandidateSource::InstallTeamPrimary),
                    (company, fallback(1)),
                    (unopened, fallback(2)),
                ]
                .map(|(key, source)| test_candidate(key, source, "org", None, 0, 0))
                .into(),
                transports: HashMap::from([(gateway, opened(GATEWAY)), (company, opened(COMPANY))]),
                primary_provider: None,
                direct_url_keys: HashSet::new(),
            };
            loaded.retain_named(sent, asked, agent_model);
            loaded
                .candidates
                .iter()
                .map(|candidate| candidate.key_id)
                .collect::<Vec<_>>()
        };
        // A key that would not open is judged for that, later and by others.
        let ours = "hermes-agent";
        assert_eq!(left(ours, ours, ours), [gateway, unopened]);
        assert_eq!(left("gpt-6.2-sol", ours, ours), [company, unopened]);
        assert_eq!(
            left("gpt-6-luna", "gpt-6-luna", ours),
            [gateway, company, unopened],
            "a model somebody picked is itself everywhere"
        );
        assert_eq!(left("gpt-6-luna", ours, "gpt-6-luna"), [company, unopened]);
    }

    #[test]
    fn shortfall_alert_request_detected_across_initial_reserve_reselect_and_post_failure_stages() {
        let ws = Uuid::new_v4();
        let requester_id = Uuid::new_v4();
        let requester = Some(requester_id);
        let primary_id = Uuid::new_v4();
        let fb1_id = Uuid::new_v4();
        let period_start = DateTime::from_timestamp(1_735_689_600, 0).expect("valid ts");
        let period_starts = HashMap::from([(primary_id, period_start), (fb1_id, period_start)]);
        let now_after_cooldown = 1_000 + momo_settings::UNKNOWN_COOLDOWN_MS + 1_000;

        let base_input = |candidates: Vec<KeyCandidate>| CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id: ws,
            caller_member_id: requester,
            entitlement: SelectedEntitlement::TeamCredit {
                limit_mode: momo_settings::TeamLimitMode::Free,
                attribution: TeamCostAttribution::HumanMember {
                    member_id: requester_id,
                },
            },
            provider: "openai".to_string(),
            model: "gpt-6-1-sol".to_string(),
            purpose: KeyUsagePurpose::TeamAgentReply,
            estimated_max_cost_micro_usd: Some(10_000),
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: None,
            now_ms: now_after_cooldown,
            live_key_failover_enabled: true,
            candidates,
        };

        // 1. Initial candidate selection stops directly on primary due to unknown reservation.
        let init_in = base_input(vec![
            test_candidate(
                primary_id,
                KeyCandidateSource::InstallTeamPrimary,
                "org-a",
                Some(1_000_000),
                0,
                1_000_000,
            ),
            test_candidate(
                fb1_id,
                KeyCandidateSource::InstallTeamFallback { position: 1 },
                "org-b",
                None,
                0,
                0,
            ),
        ]);
        let init_eval = evaluate_candidates(&init_in);
        assert!(init_eval.selected_key_id.is_none());
        let req = first_unknown_shortfall_alert_request(
            ws,
            requester,
            &init_eval.decisions,
            &init_in,
            &period_starts,
        )
        .expect("initial selection shortfall must emit alert request");
        assert_eq!(req.key_ref_id, primary_id);
        assert_eq!(req.period_start, period_start);
        assert_eq!(req.unknown_reserved_micro_usd, 1_000_000);

        // 2. Re-selection after reserve denial skips primary (confirmed limit reached) and stops on fb1.
        let reselect_in = base_input(vec![
            test_candidate(
                primary_id,
                KeyCandidateSource::InstallTeamPrimary,
                "org-a",
                Some(1_000_000),
                1_000_000,
                0,
            ),
            test_candidate(
                fb1_id,
                KeyCandidateSource::InstallTeamFallback { position: 1 },
                "org-b",
                Some(1_000_000),
                0,
                1_000_000,
            ),
        ]);
        let reselect_eval = evaluate_candidates(&reselect_in);
        assert!(reselect_eval.selected_key_id.is_none());
        let req2 = first_unknown_shortfall_alert_request(
            ws,
            requester,
            &reselect_eval.decisions,
            &reselect_in,
            &period_starts,
        )
        .expect("reserve-denial reselection shortfall on fb1 must emit alert request");
        assert_eq!(req2.key_ref_id, fb1_id);
        assert_eq!(req2.unknown_reserved_micro_usd, 1_000_000);

        // 3. Post-provider-failure re-selection (`PreExecutionInsufficientBalance` on primary)
        //    inspects fb1 and stops on `BlockedByUnknownReservation`.
        let post_fail_in = base_input(vec![
            test_candidate(
                primary_id,
                KeyCandidateSource::InstallTeamPrimary,
                "org-a",
                None,
                0,
                0,
            ),
            test_candidate(
                fb1_id,
                KeyCandidateSource::InstallTeamFallback { position: 1 },
                "org-b",
                Some(1_000_000),
                0,
                1_000_000,
            ),
        ]);
        let job_ctx = JobFailoverContext {
            alternate_transmissions_used: 0,
            exhausted_billing_orgs: &[BillingOrg::parse(Some("org-a"))],
            prior_consent: FailoverPriorConsent {
                alternate_key_consented: true,
                app_content_read: false,
                consented_attribution: None,
                consented_key_ids: Some(vec![primary_id, fb1_id]),
            },
        };
        let post_dec = evaluate_after_attempt_failure(
            &post_fail_in,
            primary_id,
            LiveCallFailure::PreExecutionInsufficientBalance,
            &job_ctx,
        );
        assert!(post_dec.next_key_id.is_none());
        let req3 = first_unknown_shortfall_alert_request(
            ws,
            requester,
            &post_dec.decisions,
            &post_fail_in,
            &period_starts,
        )
        .expect("post-provider-failure reselection shortfall on fb1 must emit alert request");
        assert_eq!(req3.key_ref_id, fb1_id);
        assert_eq!(req3.period_start, period_start);
        assert_eq!(req3.unknown_reserved_micro_usd, 1_000_000);
    }

    #[tokio::test]
    async fn shortfall_alert_retry_recovers_after_transient_failure_and_keeps_single_alert() {
        // Transient failures on attempts 1 and 2 succeed on attempt 3 with 1 stored alert.
        let mut stored = 0usize;
        let mut calls = 0usize;
        let res = record_shortfall_alert_with_retry(3, Duration::ZERO, |attempt| {
            calls += 1;
            let fail = attempt < 3;
            if !fail && stored == 0 {
                stored = 1;
            }
            async move {
                if fail {
                    Err("transient db error")
                } else {
                    Ok("recorded")
                }
            }
        })
        .await;
        assert_eq!(res, Ok("recorded"));
        assert_eq!(calls, 3);
        assert_eq!(stored, 1);

        // If all 3 attempts fail on stop #1, nothing is suppressed; stop #2 still records 1 alert.
        let mut stored2 = 0usize;
        let err: Result<&str, &str> =
            record_shortfall_alert_with_retry(3, Duration::ZERO, |_| async {
                Err("db unavailable")
            })
            .await;
        assert!(err.is_err());
        assert_eq!(stored2, 0);

        let recovered: Result<&str, &str> =
            record_shortfall_alert_with_retry(3, Duration::ZERO, |_| {
                if stored2 == 0 {
                    stored2 = 1;
                }
                async { Ok("recorded") }
            })
            .await;
        assert_eq!(recovered, Ok("recorded"));
        assert_eq!(stored2, 1);
    }

    #[test]
    fn preview_team_candidate_filter_and_direct_url_pricing_match_live_send() {
        let ws = Uuid::new_v4();
        let caller = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        let ws_fb_id = Uuid::new_v4();
        let install_pri_id = Uuid::new_v4();
        let install_fb_id = Uuid::new_v4();

        let make_cand = |key_id: Uuid,
                         workspace_id: Option<Uuid>,
                         source: KeyCandidateSource,
                         enabled: bool| KeyCandidate {
            key_id,
            workspace_id,
            source,
            provider: "openai".to_string(),
            allowed_models: ModelAllowance::AnyModel,
            enabled,
            revoked: false,
            workspace_suspended: false,
            usage_flags: KeyUsageFlags::default(),
            billing_org: BillingOrg::parse(Some("org-preview")),
            confirmed_spent_micro_usd: 0,
            optional_limit_micro_usd: None,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            unknown_count: 0,
            confirmation_hold: false,
            last_unknown_at_ms: None,
        };

        let make_preview_input =
            |candidates: Vec<KeyCandidate>,
             estimated_max_cost_micro_usd: Option<i64>,
             live_key_failover_enabled: bool| {
                ModelEntitlementInput {
                    run_id,
                    execution_site: EntitlementExecutionSite::Server,
                    agent_class: EntitlementAgentClass::Team,
                    agent_active: true,
                    channel_archived: false,
                    caller_can_read_channel: true,
                    work_binding: WorkAuthorizationBinding {
                        bound_workspace_id: ws,
                        bound_run_id: run_id,
                        bound_requester_id: Some(caller),
                        expires_at_ms: None,
                    },
                    device_memory: None,
                    member_reservation_confirmed: false,
                    evaluation: CandidateEvaluationInput {
                        call_kind: ModelCallKind::LiveCall,
                        workspace_id: ws,
                        caller_member_id: Some(caller),
                        entitlement: SelectedEntitlement::TeamCredit {
                            limit_mode: momo_settings::TeamLimitMode::Free,
                            attribution: TeamCostAttribution::HumanMember { member_id: caller },
                        },
                        provider: "openai".to_string(),
                        model: "gpt-6-1-sol".to_string(),
                        purpose: KeyUsagePurpose::TeamAgentReply,
                        estimated_max_cost_micro_usd,
                        workspace_monthly_cap: None,
                        task_budget: None,
                        member_quota: None,
                        now_ms: 1_700_000_000_000,
                        live_key_failover_enabled,
                        candidates,
                    },
                }
            };

        // 1. Workspace has ONLY fallback(1) (no primary 0) + install primary exists, failover OFF:
        //    preview must select workspace fallback and NEVER fall back to install primary (M1).
        let ws_only_fb_cands = vec![
            make_cand(
                ws_fb_id,
                Some(ws),
                KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
                true,
            ),
            make_cand(
                install_pri_id,
                None,
                KeyCandidateSource::InstallTeamPrimary,
                true,
            ),
        ];
        let filtered_ws_fb =
            filter_preview_team_candidates(ws, true, true, false, ws_only_fb_cands);
        assert_eq!(filtered_ws_fb.len(), 1);
        assert_eq!(filtered_ws_fb[0].key_id, ws_fb_id);
        let dec_ws_fb = preview_model_entitlement(&make_preview_input(filtered_ws_fb, None, false));
        assert!(dec_ws_fb.allowed);
        assert_eq!(dec_ws_fb.selected_key_id, Some(ws_fb_id));

        // 2. Workspace has ONLY a disabled fallback(1) + active install primary, failover OFF:
        //    preview must deny (never fall back to install primary).
        let ws_disabled_fb_cands = vec![
            make_cand(
                ws_fb_id,
                Some(ws),
                KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
                false,
            ),
            make_cand(
                install_pri_id,
                None,
                KeyCandidateSource::InstallTeamPrimary,
                true,
            ),
        ];
        let filtered_ws_disabled =
            filter_preview_team_candidates(ws, true, true, false, ws_disabled_fb_cands);
        assert_eq!(filtered_ws_disabled.len(), 1);
        assert_eq!(filtered_ws_disabled[0].key_id, ws_fb_id);
        let dec_disabled =
            preview_model_entitlement(&make_preview_input(filtered_ws_disabled, None, false));
        assert!(!dec_disabled.allowed);
        assert_eq!(dec_disabled.selected_key_id, None);

        // 3. Direct-URL workspace key selected without a rate card (estimated_max_cost_micro_usd = None):
        //    preview must deny identically to live pre-send (M1).
        let mut direct_url_keys = HashSet::new();
        direct_url_keys.insert(ws_fb_id);
        let denied_direct =
            apply_preview_direct_url_pricing_gate(dec_ws_fb, &direct_url_keys, None);
        assert!(!denied_direct.allowed);
        assert_eq!(denied_direct.selected_key_id, None);
        assert_eq!(
            denied_direct.stop_reason,
            Some(ModelKeyStopReason::BudgetExceeded)
        );
        assert_eq!(
            denied_direct.single_key_verdict,
            Some(KeyLimitVerdict::Stop {
                reason: ModelKeyStopReason::BudgetExceeded,
                detail: CandidateDecisionDetail::MissingUnitPriceOrMaxCost,
            })
        );
        // Once priced, the same direct-URL key is allowed.
        let allowed_direct =
            apply_preview_direct_url_pricing_gate(dec_ws_fb, &direct_url_keys, Some(500));
        assert!(allowed_direct.allowed);
        assert_eq!(allowed_direct.selected_key_id, Some(ws_fb_id));

        // 4. When workspace has NO own team keys and failover is OFF, only install primary is kept
        //    (never silently borrow an install fallback chain entry, #7790).
        let install_only = vec![
            make_cand(
                install_pri_id,
                None,
                KeyCandidateSource::InstallTeamPrimary,
                true,
            ),
            make_cand(
                install_fb_id,
                None,
                KeyCandidateSource::InstallTeamFallback { position: 1 },
                true,
            ),
        ];
        let filtered_install = filter_preview_team_candidates(ws, false, true, false, install_only);
        assert_eq!(filtered_install.len(), 1);
        assert_eq!(filtered_install[0].key_id, install_pri_id);
    }
}
