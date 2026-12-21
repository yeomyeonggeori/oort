//! Per-key optional spend limits, workspace-timezone monthly periods, and attempt
//! reservation/settlement ledger (로18 ①, #6510).
//!
//! Ground truth:
//! * ADR-0147 증보 (2026-12-02) D1 · D2 (1~2 · 전송 전 비교 표) · 「로18 · 후보 키와 기간」 ·
//!   「로18 · 단가와 묶인 금액」 · 「정해진 것」(한도의 단위와 범위)
//! * ADR-0228 D3 「발급과 장부의 최소 기록」 · 「보내기 전」 · 「응답 뒤」
//!
//! ## Core invariants
//!
//! 1. **Unit & bounds**: every stored and computed dollar amount is integer micro-USD
//!    (`1 USD = 1,000,000 micro-USD`). Optional per-key limits are either `None` (no limit) or
//!    `Some(0..=1_000_000_000_000)` (`0..=$1,000,000 USD`). `Some(0)` and `None` are distinct.
//! 2. **Ceiling rounding**: maximum reservation estimates and priced settlement amounts use exact
//!    integer fixed-point arithmetic (pico-USD per token, `1 micro-USD = 1,000,000 pico-USD`) and
//!    always round **up** (`div_ceil`). Unknown/missing pricing is never coerced to `0`.
//! 3. **Position- and secret-independent key identity**: limits, period balances, and attempts are
//!    keyed by `(workspace_id, key_ref_id: Uuid)` — never by chain position, raw key, or
//!    fingerprint. Reordering positions or rotating key material preserves spend and reservations.
//! 4. **Workspace-timezone monthly period**: periods reset on the 1st at 00:00 in the workspace's
//!    IANA time zone. Once a period is open, its `[period_start, period_end)` stays fixed even if
//!    the workspace time zone changes mid-month; settlements always land on the attempt's original
//!    reservation period even after month rollover.
//! 5. **Tenant isolation & worker privilege boundary**: every table carries `workspace_id` +
//!    FORCE RLS. The BYPASSRLS `momo_worker` role has **zero** direct table privileges on the
//!    ledger tables and calls only the narrow run-bound `SECURITY DEFINER` functions inside
//!    [`momo_db::with_worker_key_ledger_tx`] (`SET LOCAL ROLE momo_key_ledger_worker` +
//!    `SET LOCAL app.workspace_id`). Team key reference checks from workspace transactions run
//!    inside plain tenant transactions through `public.model_key_team_ref_exists(uuid, boolean)`
//!    (read-only `momo_key_ref_definer`, column-only SELECT, zero installation-operator GUC).
//! 6. **No secrets, no fingerprints, no provider-wide "actual balance"**: no type, SQL query,
//!    error, or audit row here contains raw key material, sealed ciphertext, key fingerprints, or
//!    a field that can be read as an external/provider-wide remaining balance.

use chrono::{DateTime, Datelike, FixedOffset, NaiveDate, TimeZone, Utc};
use momo_auth::WorkspaceRole;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use serde_json::json;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::model_key_policy::{
    is_blocked_by_unknown_reservation, BudgetWindowState, CandidateDecisionDetail, KeyCandidate,
    KeyLimitVerdict, ModelKeyStopReason,
};

/// 1 USD in integer micro-USD (ADR-0147 「정해진 것」).
pub const MICRO_USD_PER_USD: i64 = 1_000_000;
/// 1 micro-USD in pico-USD — exact integer scale for `model_pricing` `numeric(20,6)` rates.
pub const PICO_USD_PER_MICRO_USD: u128 = 1_000_000;
/// Maximum configurable per-key monthly limit in USD ($1,000,000).
pub const MAX_KEY_LIMIT_USD: i64 = 1_000_000;
/// Maximum configurable per-key monthly limit in micro-USD ($1,000,000 = 10^12 micro-USD).
pub const MAX_KEY_LIMIT_MICRO_USD: i64 = 1_000_000_000_000;

/// Audit action recorded in the same transaction as every allowed key-limit write.
pub const MODEL_KEY_LIMIT_AUDIT_ACTION: &str = "model_key_limit.updated";
/// Audit detail schema version.
pub const MODEL_KEY_LIMIT_AUDIT_SCHEMA: &str = "momo.model_key_limit.audit.v1";
/// Audit action recorded in the same transaction as every workspace monthly cap change (#7737).
pub const WORKSPACE_MODEL_KEY_MONTHLY_CAP_AUDIT_ACTION: &str =
    "workspace_model_key_monthly_cap.updated";
/// Audit detail schema version for workspace monthly cap changes (#7737).
pub const WORKSPACE_MODEL_KEY_MONTHLY_CAP_AUDIT_SCHEMA: &str =
    "momo.workspace_model_key_monthly_cap.audit.v1";
/// Audit action recorded in the same transaction when an authorized human confirms an unknown hold (#7792).
pub const MODEL_KEY_UNKNOWN_HOLD_CONFIRM_AUDIT_ACTION: &str = "model_key.unknown_hold.confirmed";
/// Audit detail schema version for unknown-hold confirmations (#7792).
pub const MODEL_KEY_UNKNOWN_HOLD_CONFIRM_AUDIT_SCHEMA: &str =
    "momo.model_key_unknown_hold_confirm.v1";
/// Explicit non-balance scope marker carried on read/write responses (AC10).
pub const WORKSPACE_ESTIMATE_SCOPE_NOTE: &str = "workspace_recorded_estimate_only";

/// Closed scope of a key whose optional limit is tracked in `model_key_limit`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum KeyLimitScope {
    Team,
    Personal,
}

impl KeyLimitScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Team => "team",
            Self::Personal => "personal",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "team" => Some(Self::Team),
            "personal" => Some(Self::Personal),
            _ => None,
        }
    }
}

/// Optional per-key monthly spend limit.
///
/// Explicitly distinguishes [`Self::Unlimited`] (`None`) from [`Self::Capped(0)`] (`Some(0)`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OptionalKeyLimit {
    /// No per-key limit set (`NULL` in SQL).
    Unlimited,
    /// Explicit cap in `0..=MAX_KEY_LIMIT_MICRO_USD` micro-USD (`0` is valid and distinct from
    /// `Unlimited`).
    Capped(i64),
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KeyLimitInvalid {
    #[error(
        "optional limit must be between 0 and 1,000,000 USD (0..=1,000,000,000,000 micro-USD)"
    )]
    LimitOutOfRange,
    #[error("key scope must be 'team' or 'personal'")]
    InvalidKeyScope,
    #[error("period_tz must be a known IANA time zone name (1..=64 chars)")]
    InvalidTimeZone,
    #[error("requested keyScope does not match the referenced key")]
    ScopeMismatch,
    #[error("key_scope and owner_member_id mismatch")]
    OwnerScopeMismatch,
    #[error("cannot change key_scope or owner_member_id of an existing key limit")]
    ImmutableScopeOrOwner,
}

impl OptionalKeyLimit {
    /// Validate an optional micro-USD limit (`None` = unlimited, `Some(0..=1e12)` = capped).
    pub fn from_opt_micro_usd(raw: Option<i64>) -> Result<Self, KeyLimitInvalid> {
        match raw {
            None => Ok(Self::Unlimited),
            Some(v) if (0..=MAX_KEY_LIMIT_MICRO_USD).contains(&v) => Ok(Self::Capped(v)),
            Some(_) => Err(KeyLimitInvalid::LimitOutOfRange),
        }
    }

    /// Convert a UI-entered USD amount (`None` = unlimited, `Some(0.0..=1_000_000.0)` = capped)
    /// into exact integer micro-USD.
    pub fn from_opt_usd(raw: Option<f64>) -> Result<Self, KeyLimitInvalid> {
        match raw {
            None => Ok(Self::Unlimited),
            Some(usd) if usd.is_finite() && (0.0..=(MAX_KEY_LIMIT_USD as f64)).contains(&usd) => {
                let micro = (usd * MICRO_USD_PER_USD as f64).round();
                if !(0.0..=(MAX_KEY_LIMIT_MICRO_USD as f64)).contains(&micro) {
                    return Err(KeyLimitInvalid::LimitOutOfRange);
                }
                Ok(Self::Capped(micro as i64))
            }
            Some(_) => Err(KeyLimitInvalid::LimitOutOfRange),
        }
    }

    pub fn as_opt_micro_usd(self) -> Option<i64> {
        match self {
            Self::Unlimited => None,
            Self::Capped(v) => Some(v),
        }
    }
}

/// Closed cost accounting state of one attempt row (AC6: never coerce unpriced calls to 0).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptCostState {
    Priced,
    UnknownUnpriced,
}

impl AttemptCostState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Priced => "priced",
            Self::UnknownUnpriced => "unknown_unpriced",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "priced" => Some(Self::Priced),
            "unknown_unpriced" => Some(Self::UnknownUnpriced),
            _ => None,
        }
    }
}

/// Closed lifecycle status of a `model_key_attempt` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptStatus {
    Reserved,
    Settled,
    Released,
    Unknown,
}

impl AttemptStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Reserved => "reserved",
            Self::Settled => "settled",
            Self::Released => "released",
            Self::Unknown => "unknown",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "reserved" => Some(Self::Reserved),
            "settled" => Some(Self::Settled),
            "released" => Some(Self::Released),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

/// Exact integer pricing snapshot in pico-USD per token (`1 micro-USD = 1,000,000 pico-USD`).
/// Matches `model_pricing`'s `numeric(20,6)` micro-USD/token columns with zero rounding drift.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelRateCard {
    pub pricing_version: String,
    pub pricing_row_id: Option<Uuid>,
    pub input_pico_usd_per_token: u64,
    pub output_pico_usd_per_token: u64,
    pub cache_write_pico_usd_per_token: u64,
    pub cache_read_pico_usd_per_token: u64,
    pub reasoning_pico_usd_per_token: Option<u64>,
}

/// Inputs to estimate the maximum cost of a single outbound model call (ADR-0228 D3).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MaxCostEstimateInput {
    pub uncached_input_tokens: u64,
    pub cache_write_tokens: u64,
    pub cache_read_tokens: u64,
    /// Must match the `max_output_tokens` ceiling sent on the outbound request.
    pub max_output_tokens: u32,
    pub max_reasoning_tokens: u64,
    /// Upper bound on billed tool charges (e.g. provider-side web search), integer micro-USD.
    pub max_tool_cost_micro_usd: u64,
}

/// Actual token and tool usage reported for one completed attempt.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ActualUsageInput {
    /// Total prompt tokens (includes `cached_tokens`, matching provider reports and `usage_ledger`).
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
    pub cache_write_tokens: u32,
    pub cached_tokens: u32,
    pub reasoning_tokens: u32,
    pub tool_cost_micro_usd: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LedgerCalcError {
    #[error("cost calculation overflowed integer micro-USD bounds")]
    Overflow,
}

impl ModelRateCard {
    fn effective_reasoning_pico(&self) -> u64 {
        self.reasoning_pico_usd_per_token
            .unwrap_or(self.output_pico_usd_per_token)
    }

    /// Estimate the maximum cost of one request in integer micro-USD, always rounding **up**
    /// (ceiling division; ADR-0147 「정해진 것」, ADR-0228 D3 「보내기 전」).
    pub fn estimate_max_cost_micro_usd_ceil(
        &self,
        input: &MaxCostEstimateInput,
    ) -> Result<i64, LedgerCalcError> {
        let total_pico = checked_cost_pico(
            input.uncached_input_tokens,
            self.input_pico_usd_per_token,
            input.cache_write_tokens,
            self.cache_write_pico_usd_per_token,
            input.cache_read_tokens,
            self.cache_read_pico_usd_per_token,
            u64::from(input.max_output_tokens),
            self.output_pico_usd_per_token,
            input.max_reasoning_tokens,
            self.effective_reasoning_pico(),
            input.max_tool_cost_micro_usd,
        )?;
        pico_to_ceil_micro_usd(total_pico)
    }

    /// Compute the actual settled cost of one attempt using the attempt's own rate snapshot
    /// (`div_ceil` to integer micro-USD).
    pub fn compute_actual_cost_micro_usd_ceil(
        &self,
        usage: &ActualUsageInput,
    ) -> Result<i64, LedgerCalcError> {
        let effective_cached = u64::from(usage.cached_tokens.min(usage.prompt_tokens));
        let uncached_prompt = u64::from(usage.prompt_tokens).saturating_sub(effective_cached);
        let total_pico = checked_cost_pico(
            uncached_prompt,
            self.input_pico_usd_per_token,
            u64::from(usage.cache_write_tokens),
            self.cache_write_pico_usd_per_token,
            effective_cached,
            self.cache_read_pico_usd_per_token,
            u64::from(usage.completion_tokens),
            self.output_pico_usd_per_token,
            u64::from(usage.reasoning_tokens),
            self.effective_reasoning_pico(),
            usage.tool_cost_micro_usd,
        )?;
        pico_to_ceil_micro_usd(total_pico)
    }
}

#[allow(clippy::too_many_arguments)]
fn checked_cost_pico(
    uncached_input: u64,
    input_pico: u64,
    cache_write: u64,
    cache_write_pico: u64,
    cache_read: u64,
    cache_read_pico: u64,
    output: u64,
    output_pico: u64,
    reasoning: u64,
    reasoning_pico: u64,
    tool_micro_usd: u64,
) -> Result<u128, LedgerCalcError> {
    let mut sum: u128 = 0;
    for (qty, rate) in [
        (u128::from(uncached_input), u128::from(input_pico)),
        (u128::from(cache_write), u128::from(cache_write_pico)),
        (u128::from(cache_read), u128::from(cache_read_pico)),
        (u128::from(output), u128::from(output_pico)),
        (u128::from(reasoning), u128::from(reasoning_pico)),
        (u128::from(tool_micro_usd), PICO_USD_PER_MICRO_USD),
    ] {
        let term = qty.checked_mul(rate).ok_or(LedgerCalcError::Overflow)?;
        sum = sum.checked_add(term).ok_or(LedgerCalcError::Overflow)?;
    }
    Ok(sum)
}

fn pico_to_ceil_micro_usd(total_pico: u128) -> Result<i64, LedgerCalcError> {
    let micro = total_pico.div_ceil(PICO_USD_PER_MICRO_USD);
    i64::try_from(micro).map_err(|_| LedgerCalcError::Overflow)
}

/// Half-open monthly period window `[period_start, period_end)` anchored on the 1st at 00:00 in
/// `period_tz` (ADR-0147 증보 D2, ADR-0228 D3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MonthlyPeriodWindow {
    pub period_tz: String,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
}

impl MonthlyPeriodWindow {
    /// True iff `period_start <= at < period_end`.
    pub fn contains(&self, at: DateTime<Utc>) -> bool {
        self.period_start <= at && at < self.period_end
    }
}

/// Compute `[period_start, period_end)` for a fixed UTC offset (e.g. `Asia/Seoul` = `+9 * 3600`,
/// `UTC` = `0`). Used for deterministic pure unit tests; PostgreSQL production paths compute full
/// IANA DST-aware bounds via `model_key_ledger_period_bounds(period_tz, at)`.
pub fn fixed_offset_month_bounds(
    tz_label: &str,
    offset_east_secs: i32,
    at: DateTime<Utc>,
) -> Result<MonthlyPeriodWindow, KeyLimitInvalid> {
    let tz = tz_label.trim();
    if tz.is_empty() || tz.chars().count() > 64 {
        return Err(KeyLimitInvalid::InvalidTimeZone);
    }
    let offset = FixedOffset::east_opt(offset_east_secs).ok_or(KeyLimitInvalid::InvalidTimeZone)?;
    let local = at.with_timezone(&offset);
    let year = local.year();
    let month = local.month();
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let start_naive = NaiveDate::from_ymd_opt(year, month, 1)
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .ok_or(KeyLimitInvalid::InvalidTimeZone)?;
    let end_naive = NaiveDate::from_ymd_opt(next_year, next_month, 1)
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .ok_or(KeyLimitInvalid::InvalidTimeZone)?;
    let period_start = offset
        .from_local_datetime(&start_naive)
        .single()
        .ok_or(KeyLimitInvalid::InvalidTimeZone)?
        .with_timezone(&Utc);
    let period_end = offset
        .from_local_datetime(&end_naive)
        .single()
        .ok_or(KeyLimitInvalid::InvalidTimeZone)?
        .with_timezone(&Utc);
    Ok(MonthlyPeriodWindow {
        period_tz: tz.to_string(),
        period_start,
        period_end,
    })
}

/// Preserve an already-open period window when `at` still falls inside `[start, end)` even if the
/// workspace time zone changed mid-month (ADR-0228 D3).
pub fn resolve_open_period(
    existing_open: Option<&MonthlyPeriodWindow>,
    next_bounds: MonthlyPeriodWindow,
    at: DateTime<Utc>,
) -> MonthlyPeriodWindow {
    if let Some(open) = existing_open {
        if open.contains(at) {
            return open.clone();
        }
    }
    next_bounds
}

/// Workspace-recorded spend and reservation counters for one `(workspace_id, key_ref_id, period)`.
///
/// Explicitly scoped to **this workspace's own ledger** — never an external provider balance.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceKeyPeriodBalance {
    pub workspace_id: Uuid,
    pub key_ref_id: Uuid,
    pub period_tz: String,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
    pub unpriced_attempt_count: i32,
}

impl WorkspaceKeyPeriodBalance {
    pub fn empty(workspace_id: Uuid, key_ref_id: Uuid, period: &MonthlyPeriodWindow) -> Self {
        Self {
            workspace_id,
            key_ref_id,
            period_tz: period.period_tz.clone(),
            period_start: period.period_start,
            period_end: period.period_end,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            unpriced_attempt_count: 0,
        }
    }

    /// Populate a [`KeyCandidate`]'s live spend and reservation numbers from this workspace period.
    pub fn apply_to_candidate(&self, optional_limit: OptionalKeyLimit, cand: &mut KeyCandidate) {
        cand.optional_limit_micro_usd = optional_limit.as_opt_micro_usd();
        cand.confirmed_spent_micro_usd = self.confirmed_spent_micro_usd;
        cand.active_reserved_micro_usd = self.active_reserved_micro_usd;
        cand.unknown_reserved_micro_usd = self.unknown_reserved_micro_usd;
    }
}

/// Stored `model_key_limit` row. Holds **zero** secret key material or fingerprints.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelKeyLimitRecord {
    pub workspace_id: Uuid,
    pub key_ref_id: Uuid,
    pub key_scope: KeyLimitScope,
    pub owner_member_id: Option<Uuid>,
    pub optional_limit: OptionalKeyLimit,
    pub period_tz: String,
    pub limit_version: i64,
    pub updated_by: Option<Uuid>,
    pub updated_at: DateTime<Utc>,
}

/// Limit row paired with the current workspace period's recorded spend estimate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelKeyLimitWithSpend {
    pub limit: ModelKeyLimitRecord,
    pub balance: WorkspaceKeyPeriodBalance,
}

/// Before/after snapshot recorded inside `audit_log.detail` on every allowed limit write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyLimitAuditSnapshot {
    pub optional_limit_micro_usd: Option<i64>,
    pub period_tz: String,
    pub limit_version: i64,
}

/// Pure authorization context for `PUT /v1/workspaces/{ws}/model-key-limits/{keyRefId}` (AC9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LimitWriteActor {
    pub is_human: bool,
    pub has_full_person_session: bool,
    pub principal_workspace_id: Uuid,
    pub actor_member_id: Uuid,
    /// Active membership role in `target_workspace_id` (`None` if not an active member).
    pub workspace_role: Option<WorkspaceRole>,
    /// Recorded explicitly so tests prove installation-operator status alone NEVER grants
    /// workspace team-key or personal-key limit write authority (ADR-0147 증보 D1, #6510 AC9).
    pub is_installation_operator: bool,
}

/// Server-resolved identity of a real key record in this workspace (#6510).
///
/// Always derived from PostgreSQL key records (`provider_link.credential_id`,
/// `provider_link_chain.id`, `personal_provider_link.id`) — never from client claims.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedKeyRef {
    pub key_ref_id: Uuid,
    pub key_scope: KeyLimitScope,
    pub owner_member_id: Option<Uuid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum LimitWriteDenied {
    #[error("a human full app session is required to change a model key limit")]
    HumanFullSessionRequired,
    #[error("workspace scope mismatch")]
    WorkspaceMismatch,
    #[error("active non-guest workspace membership required")]
    ActiveMemberRequired,
    #[error("workspace owner or admin role required")]
    WorkspaceAdminRequired,
    /// Uniform refusal returned for missing references, cross-workspace references, and any
    /// reference the caller is not permitted to manage so existence and scope never leak.
    #[error("model key not found")]
    KeyNotAccessible,
}

/// Strict authorization rule for reading or changing the workspace-wide monthly team-key cap
/// (ADR-0147 증보 D1 · D2 「로18 · 공간 전체 월 상한」, #7737):
/// * ONLY an active `Owner` or `Admin` of `target_workspace_id` on a human full app session.
/// * Regular members, guests, agents, non-full sessions, admins of another workspace, and
///   installation-operator-only credentials are all refused.
pub fn authorize_workspace_monthly_cap_access(
    actor: &LimitWriteActor,
    target_workspace_id: Uuid,
) -> Result<(), LimitWriteDenied> {
    if !actor.is_human || !actor.has_full_person_session {
        return Err(LimitWriteDenied::HumanFullSessionRequired);
    }
    if actor.principal_workspace_id != target_workspace_id {
        return Err(LimitWriteDenied::WorkspaceMismatch);
    }
    // Deliberately ignore `actor.is_installation_operator`: installation operator privileges
    // must NEVER elevate into per-workspace monthly cap reads or writes.
    let _ = actor.is_installation_operator;

    match actor.workspace_role {
        Some(WorkspaceRole::Owner | WorkspaceRole::Admin) => Ok(()),
        _ => Err(LimitWriteDenied::WorkspaceAdminRequired),
    }
}

/// Persisted workspace-wide monthly team-key spend cap (`workspace.model_key_monthly_cap_micro_usd`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkspaceMonthlyCapRecord {
    pub workspace_id: Uuid,
    pub monthly_cap: OptionalKeyLimit,
    pub updated_at: DateTime<Utc>,
}

/// Outcome of `set_workspace_monthly_cap_with_audit_in_tx`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SetWorkspaceMonthlyCapOutcome {
    pub record: WorkspaceMonthlyCapRecord,
    pub changed: bool,
    pub audit_id: Option<Uuid>,
}

/// Build the `audit_log` entry written inside the same transaction as every workspace monthly cap
/// change (#7737). Contains actor, timestamp, and before/after values — zero secrets or provider
/// response bodies.
pub fn build_workspace_monthly_cap_audit(
    workspace_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
    changed_at: DateTime<Utc>,
    before: OptionalKeyLimit,
    after: OptionalKeyLimit,
) -> AuditEntry {
    AuditEntry::new(workspace_id, WORKSPACE_MODEL_KEY_MONTHLY_CAP_AUDIT_ACTION)
        .by(actor_member_id)
        .target("workspace", workspace_id)
        .via_token(via_token_id)
        .with_schema(
            WORKSPACE_MODEL_KEY_MONTHLY_CAP_AUDIT_SCHEMA,
            json!({
                "changed_at_ms": changed_at.timestamp_millis(),
                "before_monthly_cap_micro_usd": before.as_opt_micro_usd(),
                "after_monthly_cap_micro_usd": after.as_opt_micro_usd(),
            }),
        )
}

/// Strict authorization rule for key-limit writes (ADR-0147 증보 D1, #6510 AC9):
/// * **Team key**: ONLY an active `Owner` or `Admin` of `target_workspace_id`. Normal members,
///   guests, admins of another workspace, and installation-operator-only credentials are refused.
/// * **Personal key**: ONLY the active non-guest human `owner_member_id` in `target_workspace_id`.
///   Other members, workspace admins (non-owner), other-workspace admins, and installation
///   operators are refused.
/// * Missing references and references the caller cannot manage return the exact same
///   [`LimitWriteDenied::KeyNotAccessible`] refusal.
pub fn authorize_limit_write(
    actor: &LimitWriteActor,
    target_workspace_id: Uuid,
    resolved_key: Option<ResolvedKeyRef>,
) -> Result<ResolvedKeyRef, LimitWriteDenied> {
    if !actor.is_human || !actor.has_full_person_session {
        return Err(LimitWriteDenied::HumanFullSessionRequired);
    }
    if actor.principal_workspace_id != target_workspace_id {
        return Err(LimitWriteDenied::WorkspaceMismatch);
    }
    // Deliberately ignore `actor.is_installation_operator`: installation operator privileges
    // must NEVER elevate into per-workspace key limit changes (ADR-0147 증보 D1).
    let _ = actor.is_installation_operator;

    let role = match actor.workspace_role {
        Some(role @ (WorkspaceRole::Owner | WorkspaceRole::Admin | WorkspaceRole::Member)) => role,
        _ => return Err(LimitWriteDenied::ActiveMemberRequired),
    };

    let Some(key) = resolved_key else {
        return Err(LimitWriteDenied::KeyNotAccessible);
    };

    match (key.key_scope, key.owner_member_id) {
        (KeyLimitScope::Team, None) => match role {
            WorkspaceRole::Owner | WorkspaceRole::Admin => Ok(key),
            WorkspaceRole::Member | WorkspaceRole::Guest => Err(LimitWriteDenied::KeyNotAccessible),
        },
        (KeyLimitScope::Personal, Some(owner_id)) => {
            if owner_id == actor.actor_member_id {
                Ok(key)
            } else {
                Err(LimitWriteDenied::KeyNotAccessible)
            }
        }
        // Fail closed on any inconsistent key record shape.
        _ => Err(LimitWriteDenied::KeyNotAccessible),
    }
}

/// Build the `audit_log` entry written inside the same transaction as every allowed limit change.
/// Contains actor, timestamp, target key reference, and before/after values — zero secrets or
/// fingerprints.
#[allow(clippy::too_many_arguments)]
pub fn build_limit_change_audit(
    workspace_id: Uuid,
    key_ref_id: Uuid,
    key_scope: KeyLimitScope,
    owner_member_id: Option<Uuid>,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
    changed_at: DateTime<Utc>,
    before: Option<&KeyLimitAuditSnapshot>,
    after: &KeyLimitAuditSnapshot,
) -> AuditEntry {
    let before_json = match before {
        Some(snap) => json!({
            "optional_limit_micro_usd": snap.optional_limit_micro_usd,
            "period_tz": snap.period_tz,
            "limit_version": snap.limit_version,
        }),
        None => serde_json::Value::Null,
    };
    let after_json = json!({
        "optional_limit_micro_usd": after.optional_limit_micro_usd,
        "period_tz": after.period_tz,
        "limit_version": after.limit_version,
    });
    AuditEntry::new(workspace_id, MODEL_KEY_LIMIT_AUDIT_ACTION)
        .by(actor_member_id)
        .about_optional(owner_member_id)
        .target("model_key", key_ref_id)
        .via_token(via_token_id)
        .with_schema(
            MODEL_KEY_LIMIT_AUDIT_SCHEMA,
            json!({
                "key_ref_id": key_ref_id.to_string(),
                "key_scope": key_scope.as_str(),
                "changed_at_ms": changed_at.timestamp_millis(),
                "before": before_json,
                "after": after_json,
            }),
        )
}

/// Closed outcome returned by `model_key_ledger_reserve`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReserveOutcome {
    Reserved,
    IdempotentReplay,
    SkipKeyLimitExhausted,
    SkipRequestExceedsRemaining,
    StopBlockedByActiveReservation,
    StopBlockedByUnknownReservation,
    StopTaskBudgetExceeded,
    StopWorkspaceCapExceeded,
    StopMissingPricing,
}

impl ReserveOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Reserved => "reserved",
            Self::IdempotentReplay => "idempotent_replay",
            Self::SkipKeyLimitExhausted => "skip_key_limit_exhausted",
            Self::SkipRequestExceedsRemaining => "skip_request_exceeds_remaining",
            Self::StopBlockedByActiveReservation => "stop_blocked_by_active_reservation",
            Self::StopBlockedByUnknownReservation => "stop_blocked_by_unknown_reservation",
            Self::StopTaskBudgetExceeded => "stop_task_budget_exceeded",
            Self::StopWorkspaceCapExceeded => "stop_workspace_cap_exceeded",
            Self::StopMissingPricing => "stop_missing_pricing",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "reserved" => Some(Self::Reserved),
            "idempotent_replay" => Some(Self::IdempotentReplay),
            "skip_key_limit_exhausted" => Some(Self::SkipKeyLimitExhausted),
            "skip_request_exceeds_remaining" => Some(Self::SkipRequestExceedsRemaining),
            "stop_blocked_by_active_reservation" => Some(Self::StopBlockedByActiveReservation),
            "stop_blocked_by_unknown_reservation" => Some(Self::StopBlockedByUnknownReservation),
            "stop_task_budget_exceeded" => Some(Self::StopTaskBudgetExceeded),
            "stop_workspace_cap_exceeded" => Some(Self::StopWorkspaceCapExceeded),
            "stop_missing_pricing" => Some(Self::StopMissingPricing),
            _ => None,
        }
    }

    /// Translate the DB/pure reserve outcome together with the persisted attempt status (if any)
    /// into the pre-call verdict.
    ///
    /// An [`Self::IdempotentReplay`] NEVER yields [`KeyLimitVerdict::Fits`] (especially for
    /// already-finished `settled` / `released` or `unknown` attempts): only a fresh
    /// [`Self::Reserved`] holds the single transmit right (ADR-0147 증보 D2 #1, #6592).
    pub fn verdict_with_status(self, attempt_status: Option<AttemptStatus>) -> KeyLimitVerdict {
        match self {
            Self::Reserved => KeyLimitVerdict::Fits,
            Self::IdempotentReplay => {
                let reason = match attempt_status {
                    Some(AttemptStatus::Reserved) => ModelKeyStopReason::ActiveReservationHeld,
                    Some(AttemptStatus::Unknown) => ModelKeyStopReason::Unknown,
                    Some(AttemptStatus::Settled | AttemptStatus::Released) | None => {
                        ModelKeyStopReason::PermissionDenied
                    }
                };
                KeyLimitVerdict::Stop {
                    reason,
                    detail: CandidateDecisionDetail::IdempotentReplayNoTransmitRight,
                }
            }
            Self::SkipKeyLimitExhausted => KeyLimitVerdict::SkipKeyOnly {
                reason: ModelKeyStopReason::KeyLimitReached,
                detail: CandidateDecisionDetail::KeyLimitExhausted,
            },
            Self::SkipRequestExceedsRemaining => KeyLimitVerdict::SkipKeyOnly {
                reason: ModelKeyStopReason::KeyLimitReached,
                detail: CandidateDecisionDetail::RequestMaxExceedsRemainingConfirmedLimit,
            },
            Self::StopBlockedByActiveReservation => KeyLimitVerdict::Stop {
                reason: ModelKeyStopReason::ActiveReservationHeld,
                detail: CandidateDecisionDetail::BlockedByActiveReservation,
            },
            Self::StopBlockedByUnknownReservation => KeyLimitVerdict::Stop {
                reason: ModelKeyStopReason::Unknown,
                detail: CandidateDecisionDetail::BlockedByUnknownReservation,
            },
            Self::StopTaskBudgetExceeded | Self::StopWorkspaceCapExceeded => {
                KeyLimitVerdict::Stop {
                    reason: ModelKeyStopReason::BudgetExceeded,
                    detail: CandidateDecisionDetail::SingleKeyNoFallback,
                }
            }
            Self::StopMissingPricing => KeyLimitVerdict::Stop {
                reason: ModelKeyStopReason::BudgetExceeded,
                detail: CandidateDecisionDetail::MissingUnitPriceOrMaxCost,
            },
        }
    }

    /// Translate the DB/pure reserve outcome into the pre-call verdict without status context.
    /// Replays never yield [`KeyLimitVerdict::Fits`]; prefer [`ReserveAttemptResult::verdict`] or
    /// [`ReserveAttemptResult::transmit_right`] when an attempt status is available.
    pub fn verdict(self) -> KeyLimitVerdict {
        self.verdict_with_status(None)
    }

    /// `true` iff this call freshly created a reservation and holds the single outbound transmit
    /// right (`IdempotentReplay` never grants a new transmit right).
    pub fn has_transmit_right(self) -> bool {
        matches!(self, Self::Reserved)
    }

    /// `true` iff this call freshly created a reservation (replays return `false` so finished or
    /// duplicate requests are never mistaken for a fresh transmit grant).
    pub fn is_reserved(self) -> bool {
        self.has_transmit_right()
    }

    /// `true` iff the caller may advance to inspect the next candidate key.
    pub fn allows_next_candidate(self) -> bool {
        matches!(
            self,
            Self::SkipKeyLimitExhausted | Self::SkipRequestExceedsRemaining
        )
    }
}

/// Transmission authority decision derived from a [`ReserveAttemptResult`] (#6592).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReserveTransmitRight {
    /// Freshly created reservation (`Reserved` + `AttemptStatus::Reserved`): caller owns the
    /// single outbound transmit right.
    Granted,
    /// Idempotent replay of an existing attempt: carries its persisted status, grants zero
    /// transmit right (`settled`, `released`, `unknown`, or in-flight `reserved`).
    ReplayNoTransmitRight { existing_status: AttemptStatus },
    /// Pre-call limit/ceiling check rejected the reservation (skip key or stop).
    Denied(KeyLimitVerdict),
}

pub mod unknown;

/// Pure single-step decision function matching `model_key_ledger_reserve`'s exact branch order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PreCallReserveCheckInput {
    pub key_scope: KeyLimitScope,
    pub optional_limit: OptionalKeyLimit,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
    /// `None` means no `model_pricing` row existed for this model.
    pub estimated_max_cost_micro_usd: Option<i64>,
    pub task_budget: Option<BudgetWindowState>,
    pub workspace_cap: Option<BudgetWindowState>,
}

/// Pure pre-call check returning `(ReserveOutcome, AttemptCostState, next_candidate_evaluations)`.
/// Mirrors the PostgreSQL `model_key_ledger_reserve` decision tree line-for-line.
pub fn evaluate_pre_call_reserve(
    input: &PreCallReserveCheckInput,
) -> (ReserveOutcome, AttemptCostState, usize) {
    let has_any_cap = input.optional_limit.as_opt_micro_usd().is_some()
        || input.task_budget.is_some()
        || input.workspace_cap.is_some();

    let Some(request_max) = input.estimated_max_cost_micro_usd else {
        if has_any_cap || input.key_scope == KeyLimitScope::Team {
            return (
                ReserveOutcome::StopMissingPricing,
                AttemptCostState::UnknownUnpriced,
                0,
            );
        }
        return (
            ReserveOutcome::Reserved,
            AttemptCostState::UnknownUnpriced,
            0,
        );
    };

    if request_max < 0
        || input.confirmed_spent_micro_usd < 0
        || input.active_reserved_micro_usd < 0
        || input.unknown_reserved_micro_usd < 0
    {
        return (
            ReserveOutcome::StopMissingPricing,
            AttemptCostState::Priced,
            0,
        );
    }

    if let Some(ws_cap) = input.workspace_cap {
        if !ws_cap.can_reserve(request_max) {
            return (
                ReserveOutcome::StopWorkspaceCapExceeded,
                AttemptCostState::Priced,
                0,
            );
        }
    }
    if let Some(task_cap) = input.task_budget {
        if !task_cap.can_reserve(request_max) {
            return (
                ReserveOutcome::StopTaskBudgetExceeded,
                AttemptCostState::Priced,
                0,
            );
        }
    }

    if let OptionalKeyLimit::Capped(limit) = input.optional_limit {
        if limit <= 0 || input.confirmed_spent_micro_usd >= limit {
            return (
                ReserveOutcome::SkipKeyLimitExhausted,
                AttemptCostState::Priced,
                1,
            );
        }
        let limit_128 = i128::from(limit);
        let confirmed_128 = i128::from(input.confirmed_spent_micro_usd);
        let request_128 = i128::from(request_max);
        if request_128 > (limit_128 - confirmed_128) {
            return (
                ReserveOutcome::SkipRequestExceedsRemaining,
                AttemptCostState::Priced,
                1,
            );
        }
        let total_with_holds = confirmed_128
            + i128::from(input.active_reserved_micro_usd)
            + i128::from(input.unknown_reserved_micro_usd)
            + request_128;
        if total_with_holds > limit_128 {
            let outcome = if is_blocked_by_unknown_reservation(
                limit,
                input.confirmed_spent_micro_usd,
                input.active_reserved_micro_usd,
                input.unknown_reserved_micro_usd,
                request_max,
            ) {
                ReserveOutcome::StopBlockedByUnknownReservation
            } else {
                ReserveOutcome::StopBlockedByActiveReservation
            };
            return (outcome, AttemptCostState::Priced, 0);
        }
    }

    (ReserveOutcome::Reserved, AttemptCostState::Priced, 0)
}

/// Request sent to `model_key_ledger_reserve` inside [`momo_db::with_worker_key_ledger_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReserveAttemptRequest {
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub call_seq: i32,
    pub attempt_no: i32,
    pub idempotency_key: String,
    pub key_ref_id: Uuid,
    pub key_scope: KeyLimitScope,
    /// Calling context's key owner (`None` for team keys, `Some(owner)` for personal keys).
    /// Checked inside `model_key_ledger_reserve` against `model_key_limit.owner_member_id`.
    pub key_owner_member_id: Option<Uuid>,
    pub model: String,
    pub estimate: MaxCostEstimateInput,
    pub fallback_period_tz: String,
    pub task_limit_micro_usd: Option<i64>,
    pub task_prior_confirmed_micro_usd: i64,
    pub task_prior_reserved_micro_usd: i64,
    pub workspace_limit_micro_usd: Option<i64>,
    pub workspace_prior_confirmed_micro_usd: i64,
    pub workspace_prior_reserved_micro_usd: i64,
}

/// Output row returned by `model_key_ledger_reserve`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReserveAttemptResult {
    pub outcome: ReserveOutcome,
    pub attempt_id: Option<Uuid>,
    /// Persisted `model_key_attempt.status` for newly created (`Reserved`) or replayed
    /// (`IdempotentReplay`) attempts; `None` when no attempt was created.
    pub attempt_status: Option<AttemptStatus>,
    pub cost_state: AttemptCostState,
    pub pricing_version: Option<String>,
    pub period_tz: String,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub optional_limit_micro_usd: Option<i64>,
    pub max_reserved_micro_usd: Option<i64>,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
    pub next_candidate_allowed: bool,
}

impl ReserveAttemptResult {
    pub fn verdict(&self) -> KeyLimitVerdict {
        self.outcome.verdict_with_status(self.attempt_status)
    }

    /// `true` iff this call freshly created a `reserved` attempt and therefore holds the single
    /// outbound transmit right. Any replay (`settled`, `released`, `unknown`, or in-flight
    /// `reserved`) returns `false`.
    pub fn has_transmit_right(&self) -> bool {
        self.outcome == ReserveOutcome::Reserved
            && self.attempt_status == Some(AttemptStatus::Reserved)
    }

    /// Explicit transmit-right decision separating fresh grants, idempotent replays (with their
    /// persisted attempt status), and pre-call denials.
    pub fn transmit_right(&self) -> ReserveTransmitRight {
        match self.outcome {
            ReserveOutcome::Reserved if self.attempt_status == Some(AttemptStatus::Reserved) => {
                ReserveTransmitRight::Granted
            }
            ReserveOutcome::IdempotentReplay => match self.attempt_status {
                Some(existing_status) => {
                    ReserveTransmitRight::ReplayNoTransmitRight { existing_status }
                }
                None => ReserveTransmitRight::Denied(self.verdict()),
            },
            _ => ReserveTransmitRight::Denied(self.verdict()),
        }
    }
}

/// Closed outcome returned by `model_key_ledger_settle`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettleOutcome {
    Settled,
    AlreadySettled,
    DuplicateSettlementKey,
}

impl SettleOutcome {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "settled" => Some(Self::Settled),
            "already_settled" => Some(Self::AlreadySettled),
            "duplicate_settlement_key" => Some(Self::DuplicateSettlementKey),
            _ => None,
        }
    }
}

/// Request sent to `model_key_ledger_settle` inside [`momo_db::with_worker_key_ledger_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettleAttemptRequest {
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub attempt_id: Uuid,
    pub settlement_idempotency_key: String,
    pub usage: ActualUsageInput,
}

/// Output row returned by `model_key_ledger_settle`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettleAttemptResult {
    pub outcome: SettleOutcome,
    pub attempt_id: Uuid,
    pub cost_state: AttemptCostState,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub max_reserved_micro_usd: Option<i64>,
    pub actual_cost_micro_usd: Option<i64>,
    pub overage_micro_usd: i64,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
}

/// Closed outcome returned by `model_key_ledger_release`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseOutcome {
    Released,
    AlreadyReleased,
}

impl ReleaseOutcome {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "released" => Some(Self::Released),
            "already_released" => Some(Self::AlreadyReleased),
            _ => None,
        }
    }
}

/// Output row returned by `model_key_ledger_release`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseAttemptResult {
    pub outcome: ReleaseOutcome,
    pub attempt_id: Uuid,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
}

/// Closed outcome returned by `model_key_ledger_mark_unknown`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarkUnknownOutcome {
    MarkedUnknown,
    AlreadyUnknown,
}

impl MarkUnknownOutcome {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "marked_unknown" => Some(Self::MarkedUnknown),
            "already_unknown" => Some(Self::AlreadyUnknown),
            _ => None,
        }
    }
}

/// Output row returned by `model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkUnknownAttemptResult {
    pub outcome: MarkUnknownOutcome,
    pub attempt_id: Uuid,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
    pub unknown_marked_at: DateTime<Utc>,
}

/// Per-(workspace, key, requester) unknown-attempt and persisted confirmation-hold snapshot
/// returned by `model_key_ledger_unknown_hold_state` for the worker role (#7701 · #7792).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerKeyUnknownState {
    pub pending_unknown_count: i32,
    pub last_unknown_at: Option<DateTime<Utc>>,
    pub confirmation_hold: bool,
    pub active_hold_id: Option<Uuid>,
    pub held_at: Option<DateTime<Utc>>,
    pub server_now: DateTime<Utc>,
}

/// Read-only workspace period and per-run task budget totals returned by
/// `model_key_ledger_budget_totals` for the worker role (#7790).
///
/// Aggregates the exact same tables and filters as `model_key_ledger_reserve`
/// (`model_key_period_balance` across all keys in the workspace's open period, and
/// `model_key_attempt` across all attempts of `run_id`), with 0 reservations made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkerKeyBudgetTotals {
    pub ws_confirmed_spent_micro_usd: i64,
    pub ws_active_reserved_micro_usd: i64,
    pub ws_unknown_reserved_micro_usd: i64,
    pub task_confirmed_spent_micro_usd: i64,
    pub task_active_reserved_micro_usd: i64,
    pub task_unknown_reserved_micro_usd: i64,
    pub server_now: DateTime<Utc>,
}

/// Open-period totals from [`read_model_key_budget_totals_in_worker_tx`] with workspace & period (#7943).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkspaceBudgetTotalsSnapshot {
    pub workspace_id: Uuid,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub totals: WorkerKeyBudgetTotals,
}

/// Alert candidate when a priced settlement moves workspace confirmed spend from `< cap` to `>= cap` (#7943).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkspaceMonthlyCapReachedCandidate {
    pub workspace_id: Uuid,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub attempt_id: Uuid,
    pub workspace_monthly_cap_micro_usd: i64,
    pub before_confirmed_spent_micro_usd: i64,
    pub after_confirmed_spent_micro_usd: i64,
    pub settled_actual_cost_micro_usd: i64,
}

/// Pure judgment for whether a settlement crossed the workspace monthly cap (ADR-0147 로18, #7943).
pub fn evaluate_workspace_monthly_cap_crossing(
    cap: OptionalKeyLimit,
    before: &WorkspaceBudgetTotalsSnapshot,
    after: &WorkspaceBudgetTotalsSnapshot,
    settlement: Option<(Uuid, &SettleAttemptResult)>,
) -> Option<WorkspaceMonthlyCapReachedCandidate> {
    let OptionalKeyLimit::Capped(cap) = cap else {
        return None;
    };
    let (ws_settle, settle) = settlement?;
    let actual = settle.actual_cost_micro_usd?;
    let span = (settle.period_start, settle.period_end);
    if cap <= 0
        || cap > MAX_KEY_LIMIT_MICRO_USD
        || settle.outcome != SettleOutcome::Settled
        || settle.cost_state != AttemptCostState::Priced
        || actual <= 0
        || before.workspace_id.is_nil()
        || before.workspace_id != after.workspace_id
        || before.workspace_id != ws_settle
        || span.0 >= span.1
        || (before.period_start, before.period_end) != span
        || (after.period_start, after.period_end) != span
    {
        return None;
    }
    let (bt, at) = (&before.totals, &after.totals);
    let in_period = |t| span.0 <= t && t < span.1;
    let non_neg = |t: &WorkerKeyBudgetTotals| {
        t.ws_confirmed_spent_micro_usd >= 0
            && t.ws_active_reserved_micro_usd >= 0
            && t.ws_unknown_reserved_micro_usd >= 0
    };
    let (b_conf, a_conf) = (
        bt.ws_confirmed_spent_micro_usd,
        at.ws_confirmed_spent_micro_usd,
    );
    if !in_period(bt.server_now)
        || !in_period(at.server_now)
        || at.server_now < bt.server_now
        || !non_neg(bt)
        || !non_neg(at)
        || i128::from(a_conf) - i128::from(b_conf) < i128::from(actual)
    {
        return None;
    }
    (b_conf < cap && a_conf >= cap).then_some(WorkspaceMonthlyCapReachedCandidate {
        workspace_id: before.workspace_id,
        period_start: span.0,
        period_end: span.1,
        attempt_id: settle.attempt_id,
        workspace_monthly_cap_micro_usd: cap,
        before_confirmed_spent_micro_usd: b_conf,
        after_confirmed_spent_micro_usd: a_conf,
        settled_actual_cost_micro_usd: actual,
    })
}

/// Closed outcome returned by `model_key_ledger_record_shortfall_alert` (#7792).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortfallAlertOutcome {
    Recorded,
    AlreadyRecorded,
}

impl ShortfallAlertOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Recorded => "recorded",
            Self::AlreadyRecorded => "already_recorded",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "recorded" => Some(Self::Recorded),
            "already_recorded" => Some(Self::AlreadyRecorded),
            _ => None,
        }
    }
}

/// Worker request to record a deduplicated shortfall alert when a request stops because of
/// bound `unknown_reserved_micro_usd` (#7792).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecordShortfallAlertRequest {
    pub workspace_id: Uuid,
    pub key_ref_id: Uuid,
    pub key_scope: KeyLimitScope,
    pub owner_member_id: Option<Uuid>,
    pub requester_member_id: Option<Uuid>,
    pub period_start: DateTime<Utc>,
    pub unknown_reserved_micro_usd: i64,
}

/// Output row returned by `model_key_ledger_record_shortfall_alert` (#7792).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecordShortfallAlertResult {
    pub outcome: ShortfallAlertOutcome,
    pub alert_id: Uuid,
}

/// Closed alert reason persisted in `model_key_unknown_alert` (#7792).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelKeyUnknownAlertReason {
    UnknownThresholdHold,
    UnknownReservationShortfall,
}

impl ModelKeyUnknownAlertReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UnknownThresholdHold => "unknown_threshold_hold",
            Self::UnknownReservationShortfall => "unknown_reservation_shortfall",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "unknown_threshold_hold" => Some(Self::UnknownThresholdHold),
            "unknown_reservation_shortfall" => Some(Self::UnknownReservationShortfall),
            _ => None,
        }
    }
}

/// Closed target audience persisted in `model_key_unknown_alert` (#7792).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelKeyUnknownAlertAudience {
    WorkspaceAdmins,
    KeyOwner,
}

impl ModelKeyUnknownAlertAudience {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WorkspaceAdmins => "workspace_admins",
            Self::KeyOwner => "key_owner",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "workspace_admins" => Some(Self::WorkspaceAdmins),
            "key_owner" => Some(Self::KeyOwner),
            _ => None,
        }
    }
}

/// Persisted `model_key_unknown_hold` row (#7792). Holds zero secret key material.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelKeyUnknownHoldRecord {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub key_ref_id: Uuid,
    pub key_scope: KeyLimitScope,
    pub owner_member_id: Option<Uuid>,
    pub requester_member_id: Option<Uuid>,
    pub trigger_attempt_id: Uuid,
    pub held_at: DateTime<Utc>,
    pub confirmed_at: Option<DateTime<Utc>>,
    pub confirmed_by: Option<Uuid>,
}

/// Persisted `model_key_unknown_alert` row (#7792). Holds zero secret key material.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelKeyUnknownAlertRecord {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub key_ref_id: Uuid,
    pub key_scope: KeyLimitScope,
    pub owner_member_id: Option<Uuid>,
    pub requester_member_id: Option<Uuid>,
    pub reason: ModelKeyUnknownAlertReason,
    pub target_audience: ModelKeyUnknownAlertAudience,
    pub hold_id: Option<Uuid>,
    pub period_start: Option<DateTime<Utc>>,
    pub pending_unknown_count: i32,
    pub unknown_reserved_micro_usd: i64,
    pub created_at: DateTime<Utc>,
}

/// Visible holds and deduplicated alerts returned by `list_model_key_unknown_holds_and_alerts_in_tx`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelKeyUnknownHoldsAndAlerts {
    pub holds: Vec<ModelKeyUnknownHoldRecord>,
    pub alerts: Vec<ModelKeyUnknownAlertRecord>,
}

/// Closed outcome of confirming one `model_key_unknown_hold` row (#7792).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfirmUnknownHoldOutcome {
    Confirmed,
    AlreadyConfirmed,
}

impl ConfirmUnknownHoldOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::AlreadyConfirmed => "already_confirmed",
        }
    }
}

/// Result of `confirm_model_key_unknown_hold_with_audit_in_tx` (#7792).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmUnknownHoldResult {
    pub outcome: ConfirmUnknownHoldOutcome,
    pub changed: bool,
    pub hold: ModelKeyUnknownHoldRecord,
    pub audit_id: Option<Uuid>,
}

/// Failure modes for confirming a `model_key_unknown_hold` row (#7792).
#[derive(Debug, thiserror::Error)]
pub enum ConfirmUnknownHoldError {
    #[error("{0}")]
    Denied(#[from] LimitWriteDenied),
    #[error(
        "cannot confirm hold while {pending_unknown_count} unknown attempts remain unresolved"
    )]
    PendingUnresolved { pending_unknown_count: i32 },
    #[error("database error: {0}")]
    Db(#[from] DbError),
}

/// Closed billing-evidence verdict for closing an unknown model key attempt (#7252 · #7995).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnknownAttemptCloseEvidence {
    Billed,
    NotBilled,
}

impl UnknownAttemptCloseEvidence {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Billed => "billed",
            Self::NotBilled => "not_billed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "billed" => Some(Self::Billed),
            "not_billed" => Some(Self::NotBilled),
            _ => None,
        }
    }
}

/// Validation failure modes for closing an unknown model key attempt (#7995).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CloseUnknownAttemptInvalid {
    #[error("evidence must be billed or not_billed")]
    InvalidEvidence,
    #[error("evidenceRef must be 1..=200 ASCII characters in [A-Za-z0-9._:#/-]")]
    InvalidEvidenceRef,
    #[error("billed evidence requires actualCostMicroUsd in 0..=1000000000000; not_billed requires null")]
    InvalidActualCost,
}

/// Returns `true` iff `raw` matches `^[A-Za-z0-9._:#/-]{1,200}$` enforced by
/// `public.model_key_ledger_close_unknown` (#7252 · #7995).
pub fn is_valid_unknown_close_evidence_ref(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 200
        && raw.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'#' | b'/' | b'-')
        })
}

/// Validated billing-evidence input forwarded to `public.model_key_ledger_close_unknown` (#7995).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloseUnknownAttemptInput {
    pub evidence: UnknownAttemptCloseEvidence,
    pub evidence_ref: String,
    pub actual_cost_micro_usd: Option<i64>,
}

impl CloseUnknownAttemptInput {
    pub fn new(
        evidence: UnknownAttemptCloseEvidence,
        evidence_ref: impl Into<String>,
        actual_cost_micro_usd: Option<i64>,
    ) -> Result<Self, CloseUnknownAttemptInvalid> {
        let evidence_ref = evidence_ref.into();
        if !is_valid_unknown_close_evidence_ref(&evidence_ref) {
            return Err(CloseUnknownAttemptInvalid::InvalidEvidenceRef);
        }
        match (evidence, actual_cost_micro_usd) {
            (UnknownAttemptCloseEvidence::Billed, Some(cost))
                if (0..=MAX_KEY_LIMIT_MICRO_USD).contains(&cost) => {}
            (UnknownAttemptCloseEvidence::NotBilled, None) => {}
            _ => return Err(CloseUnknownAttemptInvalid::InvalidActualCost),
        }
        Ok(Self {
            evidence,
            evidence_ref,
            actual_cost_micro_usd,
        })
    }
}

/// Closed outcome returned by `public.model_key_ledger_close_unknown` (#7252 · #7995).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseUnknownAttemptOutcome {
    Closed,
    AlreadyClosed,
}

impl CloseUnknownAttemptOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::AlreadyClosed => "already_closed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "closed" => Some(Self::Closed),
            "already_closed" => Some(Self::AlreadyClosed),
            _ => None,
        }
    }
}

/// Pending unknown attempt row visible to an authorized caller (#7995). Holds zero secret key
/// material, zero fingerprints, and zero provider response bodies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelKeyUnknownAttemptRecord {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub key_ref_id: Uuid,
    pub key_scope: KeyLimitScope,
    pub owner_member_id: Option<Uuid>,
    pub requester_member_id: Option<Uuid>,
    pub model: String,
    pub period_tz: String,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub max_reserved_micro_usd: i64,
    pub unknown_marked_at: DateTime<Utc>,
}

/// Result of closing one unknown attempt via `public.model_key_ledger_close_unknown` (#7995).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloseUnknownAttemptResult {
    pub outcome: CloseUnknownAttemptOutcome,
    pub changed: bool,
    pub attempt_id: Uuid,
    pub period_start: DateTime<Utc>,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
}

/// Failure modes for closing an unknown `model_key_attempt` row (#7995).
#[derive(Debug, thiserror::Error)]
pub enum CloseUnknownAttemptError {
    #[error("{0}")]
    Denied(#[from] LimitWriteDenied),
    #[error("{0}")]
    Invalid(#[from] CloseUnknownAttemptInvalid),
    #[error("only an unknown attempt can be closed")]
    NotUnknown,
    #[error("database error: {0}")]
    Db(#[from] DbError),
}

/// Server-authorized target produced only after verifying actor session, active membership,
/// and team/personal key ownership inside the tenant transaction (#7995).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthorizedUnknownAttemptClose {
    workspace_id: Uuid,
    run_id: Uuid,
    attempt_id: Uuid,
}

/// Strict authorization rule for closing an unknown model key attempt
/// (ADR-0147 389·392·536줄, ADR-0228 281줄, R77, #7995):
/// * **Team key**: ONLY an active human `Owner` or `Admin` of `target_workspace_id`.
/// * **Personal key**: ONLY the active non-guest human `owner_member_id` recorded on
///   `personal_provider_link` in `target_workspace_id` (even workspace owners/admins who are not
///   the key owner are refused).
/// * Installation-operator status NEVER elevates into workspace unknown-attempt closure.
pub fn authorize_unknown_attempt_close(
    actor: &LimitWriteActor,
    target_workspace_id: Uuid,
    attempt_key_scope: KeyLimitScope,
    personal_key_owner_member_id: Option<Uuid>,
) -> Result<(), LimitWriteDenied> {
    if !actor.is_human || !actor.has_full_person_session {
        return Err(LimitWriteDenied::HumanFullSessionRequired);
    }
    if actor.principal_workspace_id != target_workspace_id {
        return Err(LimitWriteDenied::WorkspaceMismatch);
    }
    // Deliberately ignore `actor.is_installation_operator`: installation operator status
    // must NEVER elevate into workspace unknown-attempt closures (ADR-0229 R77).
    let _ = actor.is_installation_operator;

    let role = match actor.workspace_role {
        Some(role @ (WorkspaceRole::Owner | WorkspaceRole::Admin | WorkspaceRole::Member)) => role,
        _ => return Err(LimitWriteDenied::ActiveMemberRequired),
    };

    match attempt_key_scope {
        KeyLimitScope::Team => match role {
            WorkspaceRole::Owner | WorkspaceRole::Admin => Ok(()),
            WorkspaceRole::Member | WorkspaceRole::Guest => Err(LimitWriteDenied::KeyNotAccessible),
        },
        KeyLimitScope::Personal => {
            if personal_key_owner_member_id == Some(actor.actor_member_id) {
                Ok(())
            } else {
                Err(LimitWriteDenied::KeyNotAccessible)
            }
        }
    }
}

/// Strict authorization rule for confirming a persisted 4-unknown confirmation hold
/// (ADR-0147 389·444·538줄, ADR-0228 281줄, R77, #7792):
/// * **Team key**: ONLY an active human `Owner` or `Admin` of `target_workspace_id`.
///   Regular members, channel admins, guests, agents, foreign-workspace admins, and
///   installation-operator-only credentials are refused.
/// * **Personal key**: ONLY the active non-guest human `owner_member_id` matching both the hold
///   and the server-side `personal_provider_link` record in `target_workspace_id`. Even workspace
///   owners/admins who are not the key owner are refused.
pub fn authorize_unknown_hold_confirm(
    actor: &LimitWriteActor,
    target_workspace_id: Uuid,
    hold_key_scope: KeyLimitScope,
    hold_owner_member_id: Option<Uuid>,
    personal_key_owner_member_id: Option<Uuid>,
) -> Result<(), LimitWriteDenied> {
    if !actor.is_human || !actor.has_full_person_session {
        return Err(LimitWriteDenied::HumanFullSessionRequired);
    }
    if actor.principal_workspace_id != target_workspace_id {
        return Err(LimitWriteDenied::WorkspaceMismatch);
    }
    // Deliberately ignore `actor.is_installation_operator`: installation operator status
    // must NEVER elevate into workspace hold confirmations (ADR-0229 R77).
    let _ = actor.is_installation_operator;

    let role = match actor.workspace_role {
        Some(role @ (WorkspaceRole::Owner | WorkspaceRole::Admin | WorkspaceRole::Member)) => role,
        _ => return Err(LimitWriteDenied::ActiveMemberRequired),
    };

    match (hold_key_scope, hold_owner_member_id) {
        (KeyLimitScope::Team, None) => match role {
            WorkspaceRole::Owner | WorkspaceRole::Admin => Ok(()),
            WorkspaceRole::Member | WorkspaceRole::Guest => Err(LimitWriteDenied::KeyNotAccessible),
        },
        (KeyLimitScope::Personal, Some(owner_id)) => {
            if owner_id == actor.actor_member_id
                && personal_key_owner_member_id == Some(actor.actor_member_id)
            {
                Ok(())
            } else {
                Err(LimitWriteDenied::KeyNotAccessible)
            }
        }
        _ => Err(LimitWriteDenied::KeyNotAccessible),
    }
}

/// Build the `audit_log` entry written inside the same transaction as an allowed confirmation of
/// a persisted 4-unknown hold (#7792). Contains zero secrets, fingerprints, or provider bodies.
pub fn build_unknown_hold_confirm_audit(
    hold: &ModelKeyUnknownHoldRecord,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
    confirmed_at: DateTime<Utc>,
) -> AuditEntry {
    AuditEntry::new(
        hold.workspace_id,
        MODEL_KEY_UNKNOWN_HOLD_CONFIRM_AUDIT_ACTION,
    )
    .by(actor_member_id)
    .about_optional(hold.requester_member_id)
    .target("model_key_unknown_hold", hold.id)
    .via_token(via_token_id)
    .with_schema(
        MODEL_KEY_UNKNOWN_HOLD_CONFIRM_AUDIT_SCHEMA,
        json!({
            "hold_id": hold.id.to_string(),
            "key_ref_id": hold.key_ref_id.to_string(),
            "key_scope": hold.key_scope.as_str(),
            "requester_member_id": hold.requester_member_id.map(|id| id.to_string()),
            "held_at_ms": hold.held_at.timestamp_millis(),
            "confirmed_at_ms": confirmed_at.timestamp_millis(),
        }),
    )
}

/// Snapshot returned by `model_key_ledger_period_state` for the worker role.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerKeyPeriodState {
    pub key_scope: Option<KeyLimitScope>,
    pub optional_limit: OptionalKeyLimit,
    pub limit_version: Option<i64>,
    pub period_tz: String,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
    pub unpriced_attempt_count: i32,
}

/// Input for writing/updating a key's optional limit (API path, inside a tenant transaction).
///
/// Scope and owner are ALWAYS determined server-side from the real key tables; `expected_key_scope`
/// is checked strictly after authorization succeeds and never decides scope or ownership.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetModelKeyLimitInput {
    pub key_ref_id: Uuid,
    pub expected_key_scope: Option<KeyLimitScope>,
    pub optional_limit: OptionalKeyLimit,
    /// `None` preserves the existing row's `period_tz` (or defaults to `"UTC"` on first insert).
    pub period_tz: Option<String>,
}

/// Result of an atomic key-limit write + audit log insert.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetModelKeyLimitOutcome {
    pub limit: ModelKeyLimitRecord,
    pub balance: WorkspaceKeyPeriodBalance,
    pub audit_id: Uuid,
}

#[derive(Debug, thiserror::Error)]
pub enum KeyLimitWriteError {
    #[error("{0}")]
    Invalid(#[from] KeyLimitInvalid),
    #[error("{0}")]
    Denied(#[from] LimitWriteDenied),
    #[error("database error: {0}")]
    Db(#[from] DbError),
}

// ---------------------------------------------------------------------------
// API-side SQL (`momo_app`, inside `momo_db::with_tenant_tx`)
// ---------------------------------------------------------------------------

/// Verify whether `tz` is a known IANA name in `pg_timezone_names`.
pub async fn is_valid_pg_timezone_in_tx(
    conn: &mut PgConnection,
    tz: &str,
) -> Result<bool, DbError> {
    let trimmed = tz.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 64 {
        return Ok(false);
    }
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1)")
            .bind(trimmed)
            .fetch_one(&mut *conn)
            .await?;
    Ok(exists)
}

/// Compute `[period_start, period_end)` for `tz` at `at` using PostgreSQL's IANA tzdata.
pub async fn compute_period_bounds_in_tx(
    conn: &mut PgConnection,
    tz: &str,
    at: DateTime<Utc>,
) -> Result<MonthlyPeriodWindow, DbError> {
    let row = sqlx::query(
        "SELECT period_start, period_end \
           FROM model_key_ledger_period_bounds($1, $2)",
    )
    .bind(tz)
    .bind(at)
    .fetch_one(&mut *conn)
    .await?;
    Ok(MonthlyPeriodWindow {
        period_tz: tz.to_string(),
        period_start: row.try_get("period_start")?,
        period_end: row.try_get("period_end")?,
    })
}

/// Read one `model_key_limit` row under RLS (`workspace_id = app.workspace_id`).
pub async fn read_model_key_limit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key_ref_id: Uuid,
) -> Result<Option<ModelKeyLimitRecord>, DbError> {
    let row = sqlx::query(
        "SELECT workspace_id, key_ref_id, key_scope, owner_member_id, \
                optional_limit_micro_usd, period_tz, limit_version, updated_by, updated_at \
           FROM model_key_limit \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(workspace_id)
    .bind(key_ref_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|r| parse_limit_row(&r)).transpose()
}

/// Read the currently open period balance row (if any) for `(workspace_id, key_ref_id)` at `at`.
pub async fn read_open_key_period_balance_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key_ref_id: Uuid,
    fallback_tz: &str,
    at: DateTime<Utc>,
) -> Result<WorkspaceKeyPeriodBalance, DbError> {
    let row = sqlx::query(
        "SELECT workspace_id, key_ref_id, period_tz, period_start, period_end, \
                confirmed_spent_micro_usd, active_reserved_micro_usd, \
                unknown_reserved_micro_usd, unpriced_attempt_count \
           FROM model_key_period_balance \
          WHERE workspace_id = $1 \
            AND key_ref_id = $2 \
            AND period_start <= $3 \
            AND $3 < period_end \
          ORDER BY period_start DESC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(key_ref_id)
    .bind(at)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(r) = row {
        return Ok(WorkspaceKeyPeriodBalance {
            workspace_id: r.try_get("workspace_id")?,
            key_ref_id: r.try_get("key_ref_id")?,
            period_tz: r.try_get("period_tz")?,
            period_start: r.try_get("period_start")?,
            period_end: r.try_get("period_end")?,
            confirmed_spent_micro_usd: r.try_get("confirmed_spent_micro_usd")?,
            active_reserved_micro_usd: r.try_get("active_reserved_micro_usd")?,
            unknown_reserved_micro_usd: r.try_get("unknown_reserved_micro_usd")?,
            unpriced_attempt_count: r.try_get("unpriced_attempt_count")?,
        });
    }
    let bounds = compute_period_bounds_in_tx(conn, fallback_tz, at).await?;
    Ok(WorkspaceKeyPeriodBalance::empty(
        workspace_id,
        key_ref_id,
        &bounds,
    ))
}

/// Resolve `key_ref_id` against this workspace's real key records without reading secret columns
/// or enabling any installation-operator session setting.
///
/// * Personal keys: `personal_provider_link (workspace_id, id)` -> `(Personal, Some(owner_member_id))`.
/// * Team keys (queried only when `include_team_keys` is true for verified workspace owners/admins):
///   `public.model_key_team_ref_exists($1, true)` (narrow read-only SECURITY DEFINER returning only
///   a boolean) -> `(Team, None)`.
pub async fn resolve_model_key_ref_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key_ref_id: Uuid,
    include_team_keys: bool,
) -> Result<Option<ResolvedKeyRef>, DbError> {
    let personal_owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT owner_member_id \
           FROM personal_provider_link \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(key_ref_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(owner_member_id) = personal_owner {
        return Ok(Some(ResolvedKeyRef {
            key_ref_id,
            key_scope: KeyLimitScope::Personal,
            owner_member_id: Some(owner_member_id),
        }));
    }

    if include_team_keys {
        let is_team_key: bool =
            sqlx::query_scalar("SELECT public.model_key_team_ref_exists($1, true)")
                .bind(key_ref_id)
                .fetch_one(&mut *conn)
                .await?;
        if is_team_key {
            return Ok(Some(ResolvedKeyRef {
                key_ref_id,
                key_scope: KeyLimitScope::Team,
                owner_member_id: None,
            }));
        }
    }

    Ok(None)
}

/// List key limits visible to the caller in `workspace_id`, paired with each key's current open
/// workspace period balance.
///
/// Period spend is returned ONLY for keys whose backing record the caller is authorized to view:
/// * Workspace owner/admin (`include_team_keys = true`): active server-configured team keys plus
///   the caller's own `personal_provider_link` rows.
/// * Active non-admin member (`include_team_keys = false`): **only** the caller's own
///   `personal_provider_link` rows.
pub async fn list_model_key_limits_with_spend_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller_member_id: Uuid,
    include_team_keys: bool,
) -> Result<Vec<ModelKeyLimitWithSpend>, DbError> {
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&mut *conn)
        .await?;
    let rows = sqlx::query(
        "SELECT l.workspace_id, l.key_ref_id, l.key_scope, l.owner_member_id, \
                l.optional_limit_micro_usd, l.period_tz, l.limit_version, l.updated_by, l.updated_at \
           FROM model_key_limit l \
          WHERE l.workspace_id = $1 \
            AND ( \
              (CASE \
                 WHEN $3::boolean AND l.key_scope = 'team' AND l.owner_member_id IS NULL \
                 THEN public.model_key_team_ref_exists(l.key_ref_id, true) \
                 ELSE false \
               END) \
              OR ( \
                l.key_scope = 'personal' \
                AND l.owner_member_id = $2 \
                AND EXISTS ( \
                  SELECT 1 FROM personal_provider_link ppl \
                   WHERE ppl.workspace_id = l.workspace_id \
                     AND ppl.id = l.key_ref_id \
                     AND ppl.owner_member_id = $2 \
                ) \
              ) \
            ) \
          ORDER BY l.key_scope ASC, l.key_ref_id ASC",
    )
    .bind(workspace_id)
    .bind(caller_member_id)
    .bind(include_team_keys)
    .fetch_all(&mut *conn)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let limit = parse_limit_row(row)?;
        let balance = read_open_key_period_balance_in_tx(
            conn,
            workspace_id,
            limit.key_ref_id,
            &limit.period_tz,
            now,
        )
        .await?;
        out.push(ModelKeyLimitWithSpend { limit, balance });
    }
    Ok(out)
}

/// Atomically resolve the real key record, verify authorization from server-resolved scope/owner,
/// upsert `model_key_limit`, and write one `audit_log` row in the **same** tenant transaction
/// (#6510 AC9).
///
/// Missing references, cross-workspace references, and references the caller may not manage all
/// return the identical [`LimitWriteDenied::KeyNotAccessible`] refusal with zero rows written and
/// zero spend figures read. If `write_audit` fails for any reason, this returns
/// `Err(KeyLimitWriteError::Db(_))` so the transaction rolls back completely.
pub async fn set_model_key_limit_with_audit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &LimitWriteActor,
    via_token_id: Option<Uuid>,
    input: &SetModelKeyLimitInput,
) -> Result<SetModelKeyLimitOutcome, KeyLimitWriteError> {
    // 1. Pre-lookup actor/session/workspace/active-membership check (before inspecting keys).
    if !actor.is_human || !actor.has_full_person_session {
        return Err(LimitWriteDenied::HumanFullSessionRequired.into());
    }
    if actor.principal_workspace_id != workspace_id {
        return Err(LimitWriteDenied::WorkspaceMismatch.into());
    }
    let can_see_team_keys = match actor.workspace_role {
        Some(WorkspaceRole::Owner | WorkspaceRole::Admin) => true,
        Some(WorkspaceRole::Member) => false,
        _ => return Err(LimitWriteDenied::ActiveMemberRequired.into()),
    };

    // 2. Determine authoritative key scope and owner from real key records in PostgreSQL.
    let resolved_opt =
        resolve_model_key_ref_in_tx(conn, workspace_id, input.key_ref_id, can_see_team_keys)
            .await?;

    // 3. Authorize strictly against the server-resolved scope and owner.
    let resolved = authorize_limit_write(actor, workspace_id, resolved_opt)?;

    // 4. Only after the caller is authorized for this key, verify optional request keyScope parity.
    if let Some(expected_scope) = input.expected_key_scope {
        if expected_scope != resolved.key_scope {
            return Err(KeyLimitInvalid::ScopeMismatch.into());
        }
    }

    // 5. Lock existing row (if any) so before-value is exact and persisted identity matches.
    let existing_row = sqlx::query(
        "SELECT workspace_id, key_ref_id, key_scope, owner_member_id, \
                optional_limit_micro_usd, period_tz, limit_version, updated_by, updated_at \
           FROM model_key_limit \
          WHERE workspace_id = $1 AND key_ref_id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(resolved.key_ref_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let existing = existing_row.as_ref().map(parse_limit_row).transpose()?;
    if let Some(prev) = &existing {
        if prev.key_scope != resolved.key_scope || prev.owner_member_id != resolved.owner_member_id
        {
            return Err(KeyLimitInvalid::ImmutableScopeOrOwner.into());
        }
    }

    // 6. Resolve and validate IANA time zone.
    let effective_tz = match &input.period_tz {
        Some(raw_tz) => {
            let trimmed = raw_tz.trim();
            if !is_valid_pg_timezone_in_tx(conn, trimmed).await? {
                return Err(KeyLimitInvalid::InvalidTimeZone.into());
            }
            trimmed.to_string()
        }
        None => existing
            .as_ref()
            .map(|row| row.period_tz.clone())
            .unwrap_or_else(|| "UTC".to_string()),
    };

    // 7. Upsert `model_key_limit` using ONLY server-resolved scope and owner.
    let upserted = sqlx::query(
        "INSERT INTO model_key_limit \
           (workspace_id, key_ref_id, key_scope, owner_member_id, \
            optional_limit_micro_usd, period_tz, limit_version, updated_by) \
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7) \
         ON CONFLICT (workspace_id, key_ref_id) DO UPDATE SET \
           optional_limit_micro_usd = EXCLUDED.optional_limit_micro_usd, \
           period_tz = EXCLUDED.period_tz, \
           limit_version = model_key_limit.limit_version + 1, \
           updated_by = EXCLUDED.updated_by, \
           updated_at = now() \
         RETURNING workspace_id, key_ref_id, key_scope, owner_member_id, \
                   optional_limit_micro_usd, period_tz, limit_version, updated_by, updated_at",
    )
    .bind(workspace_id)
    .bind(resolved.key_ref_id)
    .bind(resolved.key_scope.as_str())
    .bind(resolved.owner_member_id)
    .bind(input.optional_limit.as_opt_micro_usd())
    .bind(&effective_tz)
    .bind(actor.actor_member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let saved = parse_limit_row(&upserted)?;

    // 8. Write exactly one audit row in the SAME transaction. Failure rolls back step 7.
    let before_snap = existing.as_ref().map(|prev| KeyLimitAuditSnapshot {
        optional_limit_micro_usd: prev.optional_limit.as_opt_micro_usd(),
        period_tz: prev.period_tz.clone(),
        limit_version: prev.limit_version,
    });
    let after_snap = KeyLimitAuditSnapshot {
        optional_limit_micro_usd: saved.optional_limit.as_opt_micro_usd(),
        period_tz: saved.period_tz.clone(),
        limit_version: saved.limit_version,
    };
    let audit = build_limit_change_audit(
        workspace_id,
        saved.key_ref_id,
        saved.key_scope,
        saved.owner_member_id,
        actor.actor_member_id,
        via_token_id,
        saved.updated_at,
        before_snap.as_ref(),
        &after_snap,
    );
    let audit_id = write_audit(conn, &audit).await?;

    // 9. Read current open period balance ONLY for this authorized key (read-only).
    let balance = read_open_key_period_balance_in_tx(
        conn,
        workspace_id,
        saved.key_ref_id,
        &saved.period_tz,
        saved.updated_at,
    )
    .await?;

    Ok(SetModelKeyLimitOutcome {
        limit: saved,
        balance,
        audit_id,
    })
}

fn parse_limit_row(row: &sqlx::postgres::PgRow) -> Result<ModelKeyLimitRecord, DbError> {
    let scope_raw: String = row.try_get("key_scope")?;
    let key_scope = KeyLimitScope::parse(&scope_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown model_key_limit.key_scope: {scope_raw}").into(),
        ))
    })?;
    let opt_raw: Option<i64> = row.try_get("optional_limit_micro_usd")?;
    let optional_limit = OptionalKeyLimit::from_opt_micro_usd(opt_raw)
        .map_err(|err| DbError::Sqlx(sqlx::Error::Decode(err.to_string().into())))?;
    Ok(ModelKeyLimitRecord {
        workspace_id: row.try_get("workspace_id")?,
        key_ref_id: row.try_get("key_ref_id")?,
        key_scope,
        owner_member_id: row.try_get("owner_member_id")?,
        optional_limit,
        period_tz: row.try_get("period_tz")?,
        limit_version: row.try_get("limit_version")?,
        updated_by: row.try_get("updated_by")?,
        updated_at: row.try_get("updated_at")?,
    })
}

// ---------------------------------------------------------------------------
// Worker-side SQL (`momo_worker` inside `momo_db::with_worker_key_ledger_tx`)
// ---------------------------------------------------------------------------

/// Reserve one model-call attempt through the narrow worker-only `model_key_ledger_reserve`
/// function. Must run inside [`momo_db::with_worker_key_ledger_tx`].
pub async fn reserve_model_key_attempt_in_worker_tx(
    conn: &mut PgConnection,
    req: &ReserveAttemptRequest,
) -> Result<ReserveAttemptResult, DbError> {
    let uncached_in = i64::try_from(req.estimate.uncached_input_tokens).map_err(|_| {
        DbError::Sqlx(sqlx::Error::Protocol(
            "uncached_input_tokens overflow".into(),
        ))
    })?;
    let cache_w = i64::try_from(req.estimate.cache_write_tokens)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("cache_write_tokens overflow".into())))?;
    let cache_r = i64::try_from(req.estimate.cache_read_tokens)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("cache_read_tokens overflow".into())))?;
    let max_out = i32::try_from(req.estimate.max_output_tokens)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("max_output_tokens overflow".into())))?;
    let max_reason = i64::try_from(req.estimate.max_reasoning_tokens).map_err(|_| {
        DbError::Sqlx(sqlx::Error::Protocol(
            "max_reasoning_tokens overflow".into(),
        ))
    })?;
    let max_tool = i64::try_from(req.estimate.max_tool_cost_micro_usd).map_err(|_| {
        DbError::Sqlx(sqlx::Error::Protocol(
            "max_tool_cost_micro_usd overflow".into(),
        ))
    })?;

    let row = sqlx::query(
        "SELECT outcome, attempt_id, cost_state, pricing_version, \
                period_tz, period_start, period_end, \
                optional_limit_micro_usd, max_reserved_micro_usd, \
                confirmed_spent_micro_usd, active_reserved_micro_usd, \
                unknown_reserved_micro_usd, next_candidate_allowed, attempt_status \
           FROM model_key_ledger_reserve(\
             $1, $2, $3, $4, $5, $6, $7, $8, $9, \
             $10, $11, $12, $13, $14, $15, $16, \
             $17, $18, $19, $20, $21, $22)",
    )
    .bind(req.workspace_id)
    .bind(req.run_id)
    .bind(req.call_seq)
    .bind(req.attempt_no)
    .bind(&req.idempotency_key)
    .bind(req.key_ref_id)
    .bind(req.key_scope.as_str())
    .bind(req.key_owner_member_id)
    .bind(&req.model)
    .bind(uncached_in)
    .bind(cache_w)
    .bind(cache_r)
    .bind(max_out)
    .bind(max_reason)
    .bind(max_tool)
    .bind(&req.fallback_period_tz)
    .bind(req.task_limit_micro_usd)
    .bind(req.task_prior_confirmed_micro_usd)
    .bind(req.task_prior_reserved_micro_usd)
    .bind(req.workspace_limit_micro_usd)
    .bind(req.workspace_prior_confirmed_micro_usd)
    .bind(req.workspace_prior_reserved_micro_usd)
    .fetch_one(&mut *conn)
    .await?;

    let outcome_raw: String = row.try_get("outcome")?;
    let outcome = ReserveOutcome::parse(&outcome_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown reserve outcome: {outcome_raw}").into(),
        ))
    })?;
    let cost_raw: String = row.try_get("cost_state")?;
    let cost_state = AttemptCostState::parse(&cost_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown cost_state: {cost_raw}").into(),
        ))
    })?;
    let status_raw: Option<String> = row.try_get("attempt_status")?;
    let attempt_status = status_raw
        .as_deref()
        .map(|raw| {
            AttemptStatus::parse(raw).ok_or_else(|| {
                DbError::Sqlx(sqlx::Error::Decode(
                    format!("unknown attempt_status: {raw}").into(),
                ))
            })
        })
        .transpose()?;
    if matches!(
        outcome,
        ReserveOutcome::Reserved | ReserveOutcome::IdempotentReplay
    ) && attempt_status.is_none()
    {
        return Err(DbError::Sqlx(sqlx::Error::Decode(
            format!("reserve outcome `{outcome_raw}` missing attempt_status").into(),
        )));
    }

    Ok(ReserveAttemptResult {
        outcome,
        attempt_id: row.try_get("attempt_id")?,
        attempt_status,
        cost_state,
        pricing_version: row.try_get("pricing_version")?,
        period_tz: row.try_get("period_tz")?,
        period_start: row.try_get("period_start")?,
        period_end: row.try_get("period_end")?,
        optional_limit_micro_usd: row.try_get("optional_limit_micro_usd")?,
        max_reserved_micro_usd: row.try_get("max_reserved_micro_usd")?,
        confirmed_spent_micro_usd: row.try_get("confirmed_spent_micro_usd")?,
        active_reserved_micro_usd: row.try_get("active_reserved_micro_usd")?,
        unknown_reserved_micro_usd: row.try_get("unknown_reserved_micro_usd")?,
        next_candidate_allowed: row.try_get("next_candidate_allowed")?,
    })
}

/// Settle one reserved attempt through `model_key_ledger_settle` (idempotent per attempt and per
/// `settlement_idempotency_key`, always applied to the attempt's original reservation period).
/// Must run inside [`momo_db::with_worker_key_ledger_tx`].
pub async fn settle_model_key_attempt_in_worker_tx(
    conn: &mut PgConnection,
    req: &SettleAttemptRequest,
) -> Result<SettleAttemptResult, DbError> {
    let prompt = i32::try_from(req.usage.prompt_tokens)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("prompt_tokens overflow".into())))?;
    let completion = i32::try_from(req.usage.completion_tokens)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("completion_tokens overflow".into())))?;
    let cache_w = i32::try_from(req.usage.cache_write_tokens)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("cache_write_tokens overflow".into())))?;
    let cached = i32::try_from(req.usage.cached_tokens)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("cached_tokens overflow".into())))?;
    let reasoning = i32::try_from(req.usage.reasoning_tokens)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("reasoning_tokens overflow".into())))?;
    let tool_cost = i64::try_from(req.usage.tool_cost_micro_usd)
        .map_err(|_| DbError::Sqlx(sqlx::Error::Protocol("tool_cost_micro_usd overflow".into())))?;

    let row = sqlx::query(
        "SELECT outcome, attempt_id, cost_state, period_start, period_end, \
                max_reserved_micro_usd, actual_cost_micro_usd, overage_micro_usd, \
                confirmed_spent_micro_usd, active_reserved_micro_usd, unknown_reserved_micro_usd \
           FROM model_key_ledger_settle($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(req.workspace_id)
    .bind(req.run_id)
    .bind(req.attempt_id)
    .bind(&req.settlement_idempotency_key)
    .bind(prompt)
    .bind(completion)
    .bind(cache_w)
    .bind(cached)
    .bind(reasoning)
    .bind(tool_cost)
    .fetch_one(&mut *conn)
    .await?;

    let outcome_raw: String = row.try_get("outcome")?;
    let outcome = SettleOutcome::parse(&outcome_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown settle outcome: {outcome_raw}").into(),
        ))
    })?;
    let cost_raw: String = row.try_get("cost_state")?;
    let cost_state = AttemptCostState::parse(&cost_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown cost_state: {cost_raw}").into(),
        ))
    })?;

    Ok(SettleAttemptResult {
        outcome,
        attempt_id: row.try_get("attempt_id")?,
        cost_state,
        period_start: row.try_get("period_start")?,
        period_end: row.try_get("period_end")?,
        max_reserved_micro_usd: row.try_get("max_reserved_micro_usd")?,
        actual_cost_micro_usd: row.try_get("actual_cost_micro_usd")?,
        overage_micro_usd: row.try_get("overage_micro_usd")?,
        confirmed_spent_micro_usd: row.try_get("confirmed_spent_micro_usd")?,
        active_reserved_micro_usd: row.try_get("active_reserved_micro_usd")?,
        unknown_reserved_micro_usd: row.try_get("unknown_reserved_micro_usd")?,
    })
}

/// Release an unused reservation (pre-send failure or confirmed pre-execution rejection).
/// Must run inside [`momo_db::with_worker_key_ledger_tx`].
pub async fn release_model_key_attempt_in_worker_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    attempt_id: Uuid,
) -> Result<ReleaseAttemptResult, DbError> {
    let row = sqlx::query(
        "SELECT outcome, attempt_id, period_start, period_end, \
                confirmed_spent_micro_usd, active_reserved_micro_usd, unknown_reserved_micro_usd \
           FROM model_key_ledger_release($1, $2, $3)",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(attempt_id)
    .fetch_one(&mut *conn)
    .await?;

    let outcome_raw: String = row.try_get("outcome")?;
    let outcome = ReleaseOutcome::parse(&outcome_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown release outcome: {outcome_raw}").into(),
        ))
    })?;

    Ok(ReleaseAttemptResult {
        outcome,
        attempt_id: row.try_get("attempt_id")?,
        period_start: row.try_get("period_start")?,
        period_end: row.try_get("period_end")?,
        confirmed_spent_micro_usd: row.try_get("confirmed_spent_micro_usd")?,
        active_reserved_micro_usd: row.try_get("active_reserved_micro_usd")?,
        unknown_reserved_micro_usd: row.try_get("unknown_reserved_micro_usd")?,
    })
}

/// Read the current open period's limit and balance for a key from the worker role without direct
/// table privileges. Must run inside [`momo_db::with_worker_key_ledger_tx`].
pub async fn read_model_key_period_state_in_worker_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key_ref_id: Uuid,
    fallback_period_tz: &str,
) -> Result<WorkerKeyPeriodState, DbError> {
    let row = sqlx::query(
        "SELECT key_scope, optional_limit_micro_usd, limit_version, \
                period_tz, period_start, period_end, \
                confirmed_spent_micro_usd, active_reserved_micro_usd, \
                unknown_reserved_micro_usd, unpriced_attempt_count \
           FROM model_key_ledger_period_state($1, $2, $3)",
    )
    .bind(workspace_id)
    .bind(key_ref_id)
    .bind(fallback_period_tz)
    .fetch_one(&mut *conn)
    .await?;

    let scope_raw: Option<String> = row.try_get("key_scope")?;
    let key_scope = scope_raw
        .as_deref()
        .map(|raw| {
            KeyLimitScope::parse(raw).ok_or_else(|| {
                DbError::Sqlx(sqlx::Error::Decode(
                    format!("unknown key_scope: {raw}").into(),
                ))
            })
        })
        .transpose()?;
    let opt_raw: Option<i64> = row.try_get("optional_limit_micro_usd")?;
    let optional_limit = OptionalKeyLimit::from_opt_micro_usd(opt_raw)
        .map_err(|err| DbError::Sqlx(sqlx::Error::Decode(err.to_string().into())))?;

    Ok(WorkerKeyPeriodState {
        key_scope,
        optional_limit,
        limit_version: row.try_get("limit_version")?,
        period_tz: row.try_get("period_tz")?,
        period_start: row.try_get("period_start")?,
        period_end: row.try_get("period_end")?,
        confirmed_spent_micro_usd: row.try_get("confirmed_spent_micro_usd")?,
        active_reserved_micro_usd: row.try_get("active_reserved_micro_usd")?,
        unknown_reserved_micro_usd: row.try_get("unknown_reserved_micro_usd")?,
        unpriced_attempt_count: row.try_get("unpriced_attempt_count")?,
    })
}

/// Move one in-flight priced reservation into `unknown_reserved` and stamp its immutable
/// `unknown_marked_at` timestamp (ADR-0147 D2 4 · 6, #7701). Must run inside
/// [`momo_db::with_worker_key_ledger_tx`].
pub async fn mark_unknown_model_key_attempt_in_worker_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    attempt_id: Uuid,
    requester_member_id: Option<Uuid>,
) -> Result<MarkUnknownAttemptResult, DbError> {
    let row = sqlx::query(
        "SELECT outcome, attempt_id, period_start, period_end, \
                confirmed_spent_micro_usd, active_reserved_micro_usd, \
                unknown_reserved_micro_usd, unknown_marked_at \
           FROM model_key_ledger_mark_unknown($1, $2, $3, $4)",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(attempt_id)
    .bind(requester_member_id)
    .fetch_one(&mut *conn)
    .await?;

    let outcome_raw: String = row.try_get("outcome")?;
    let outcome = MarkUnknownOutcome::parse(&outcome_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown mark_unknown outcome: {outcome_raw}").into(),
        ))
    })?;

    Ok(MarkUnknownAttemptResult {
        outcome,
        attempt_id: row.try_get("attempt_id")?,
        period_start: row.try_get("period_start")?,
        period_end: row.try_get("period_end")?,
        confirmed_spent_micro_usd: row.try_get("confirmed_spent_micro_usd")?,
        active_reserved_micro_usd: row.try_get("active_reserved_micro_usd")?,
        unknown_reserved_micro_usd: row.try_get("unknown_reserved_micro_usd")?,
        unknown_marked_at: row.try_get("unknown_marked_at")?,
    })
}

/// Read the pending unknown count, latest `unknown_marked_at`, and persisted confirmation-hold
/// state for `(workspace, key, requester)` without direct table privileges (#7701 · #7792).
/// Must run inside [`momo_db::with_worker_key_ledger_tx`].
pub async fn read_model_key_unknown_state_in_worker_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key_ref_id: Uuid,
    requester_member_id: Option<Uuid>,
) -> Result<WorkerKeyUnknownState, DbError> {
    let row = sqlx::query(
        "SELECT pending_unknown_count, last_unknown_at, confirmation_hold, \
                active_hold_id, held_at, server_now \
           FROM model_key_ledger_unknown_hold_state($1, $2, $3)",
    )
    .bind(workspace_id)
    .bind(key_ref_id)
    .bind(requester_member_id)
    .fetch_one(&mut *conn)
    .await?;

    Ok(WorkerKeyUnknownState {
        pending_unknown_count: row.try_get("pending_unknown_count")?,
        last_unknown_at: row.try_get("last_unknown_at")?,
        confirmation_hold: row.try_get("confirmation_hold")?,
        active_hold_id: row.try_get("active_hold_id")?,
        held_at: row.try_get("held_at")?,
        server_now: row.try_get("server_now")?,
    })
}

/// Read the workspace-wide open-period totals and per-run cumulative task totals without direct
/// table privileges (read-only, 0 reservations; #7790). Must run inside
/// [`momo_db::with_worker_key_ledger_tx`].
pub async fn read_model_key_budget_totals_in_worker_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<WorkerKeyBudgetTotals, DbError> {
    let row = sqlx::query(
        "SELECT ws_confirmed_spent_micro_usd, ws_active_reserved_micro_usd, \
                ws_unknown_reserved_micro_usd, task_confirmed_spent_micro_usd, \
                task_active_reserved_micro_usd, task_unknown_reserved_micro_usd, \
                server_now \
           FROM model_key_ledger_budget_totals($1, $2)",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_one(&mut *conn)
    .await?;

    Ok(WorkerKeyBudgetTotals {
        ws_confirmed_spent_micro_usd: row.try_get("ws_confirmed_spent_micro_usd")?,
        ws_active_reserved_micro_usd: row.try_get("ws_active_reserved_micro_usd")?,
        ws_unknown_reserved_micro_usd: row.try_get("ws_unknown_reserved_micro_usd")?,
        task_confirmed_spent_micro_usd: row.try_get("task_confirmed_spent_micro_usd")?,
        task_active_reserved_micro_usd: row.try_get("task_active_reserved_micro_usd")?,
        task_unknown_reserved_micro_usd: row.try_get("task_unknown_reserved_micro_usd")?,
        server_now: row.try_get("server_now")?,
    })
}

/// Record a deduplicated alert when a request stops for the first time due to bound
/// `unknown_reserved_micro_usd` in `(workspace, key, requester, period_start)` (#7792).
/// Counted separately from 4-unknown threshold hold alerts. Must run inside
/// [`momo_db::with_worker_key_ledger_tx`].
pub async fn record_unknown_shortfall_alert_in_worker_tx(
    conn: &mut PgConnection,
    req: &RecordShortfallAlertRequest,
) -> Result<RecordShortfallAlertResult, DbError> {
    let row = sqlx::query(
        "SELECT outcome, alert_id \
           FROM model_key_ledger_record_shortfall_alert($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(req.workspace_id)
    .bind(req.key_ref_id)
    .bind(req.key_scope.as_str())
    .bind(req.owner_member_id)
    .bind(req.requester_member_id)
    .bind(req.period_start)
    .bind(req.unknown_reserved_micro_usd)
    .fetch_one(&mut *conn)
    .await?;

    let outcome_raw: String = row.try_get("outcome")?;
    let outcome = ShortfallAlertOutcome::parse(&outcome_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown shortfall alert outcome: {outcome_raw}").into(),
        ))
    })?;
    Ok(RecordShortfallAlertResult {
        outcome,
        alert_id: row.try_get("alert_id")?,
    })
}

fn parse_unknown_hold_row(
    row: &sqlx::postgres::PgRow,
) -> Result<ModelKeyUnknownHoldRecord, DbError> {
    let scope_raw: String = row.try_get("key_scope")?;
    let key_scope = KeyLimitScope::parse(&scope_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown model_key_unknown_hold.key_scope: {scope_raw}").into(),
        ))
    })?;
    Ok(ModelKeyUnknownHoldRecord {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        key_ref_id: row.try_get("key_ref_id")?,
        key_scope,
        owner_member_id: row.try_get("owner_member_id")?,
        requester_member_id: row.try_get("requester_member_id")?,
        trigger_attempt_id: row.try_get("trigger_attempt_id")?,
        held_at: row.try_get("held_at")?,
        confirmed_at: row.try_get("confirmed_at")?,
        confirmed_by: row.try_get("confirmed_by")?,
    })
}

fn parse_unknown_alert_row(
    row: &sqlx::postgres::PgRow,
) -> Result<ModelKeyUnknownAlertRecord, DbError> {
    let scope_raw: String = row.try_get("key_scope")?;
    let key_scope = KeyLimitScope::parse(&scope_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown model_key_unknown_alert.key_scope: {scope_raw}").into(),
        ))
    })?;
    let reason_raw: String = row.try_get("reason")?;
    let reason = ModelKeyUnknownAlertReason::parse(&reason_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown model_key_unknown_alert.reason: {reason_raw}").into(),
        ))
    })?;
    let audience_raw: String = row.try_get("target_audience")?;
    let target_audience = ModelKeyUnknownAlertAudience::parse(&audience_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown model_key_unknown_alert.target_audience: {audience_raw}").into(),
        ))
    })?;
    Ok(ModelKeyUnknownAlertRecord {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        key_ref_id: row.try_get("key_ref_id")?,
        key_scope,
        owner_member_id: row.try_get("owner_member_id")?,
        requester_member_id: row.try_get("requester_member_id")?,
        reason,
        target_audience,
        hold_id: row.try_get("hold_id")?,
        period_start: row.try_get("period_start")?,
        pending_unknown_count: row.try_get("pending_unknown_count")?,
        unknown_reserved_micro_usd: row.try_get("unknown_reserved_micro_usd")?,
        created_at: row.try_get("created_at")?,
    })
}

/// List persisted unknown-hold records and deduplicated alerts visible to `caller_member_id`
/// in `workspace_id` under FORCE RLS (`momo_app`, #7792):
/// * Active workspace owner/admin (`include_team_keys = true`): team keys in this workspace plus
///   the caller's own personal keys (never another member's personal keys).
/// * Active regular member (`include_team_keys = false`): ONLY the caller's own personal keys.
pub async fn list_model_key_unknown_holds_and_alerts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller_member_id: Uuid,
    include_team_keys: bool,
) -> Result<ModelKeyUnknownHoldsAndAlerts, DbError> {
    let hold_rows = sqlx::query(
        "SELECT id, workspace_id, key_ref_id, key_scope, owner_member_id, \
                requester_member_id, trigger_attempt_id, held_at, confirmed_at, confirmed_by \
           FROM model_key_unknown_hold \
          WHERE workspace_id = $1 \
            AND ( \
              ($3::boolean AND key_scope = 'team' AND owner_member_id IS NULL) \
              OR (key_scope = 'personal' AND owner_member_id = $2) \
            ) \
          ORDER BY held_at DESC, id DESC",
    )
    .bind(workspace_id)
    .bind(caller_member_id)
    .bind(include_team_keys)
    .fetch_all(&mut *conn)
    .await?;

    let alert_rows = sqlx::query(
        "SELECT id, workspace_id, key_ref_id, key_scope, owner_member_id, \
                requester_member_id, reason, target_audience, hold_id, period_start, \
                pending_unknown_count, unknown_reserved_micro_usd, created_at \
           FROM model_key_unknown_alert \
          WHERE workspace_id = $1 \
            AND ( \
              ($3::boolean AND key_scope = 'team' AND owner_member_id IS NULL) \
              OR (key_scope = 'personal' AND owner_member_id = $2) \
            ) \
          ORDER BY created_at DESC, id DESC",
    )
    .bind(workspace_id)
    .bind(caller_member_id)
    .bind(include_team_keys)
    .fetch_all(&mut *conn)
    .await?;

    let mut holds = Vec::with_capacity(hold_rows.len());
    for row in &hold_rows {
        holds.push(parse_unknown_hold_row(row)?);
    }
    let mut alerts = Vec::with_capacity(alert_rows.len());
    for row in &alert_rows {
        alerts.push(parse_unknown_alert_row(row)?);
    }
    Ok(ModelKeyUnknownHoldsAndAlerts { holds, alerts })
}

/// Atomically verify authorization against server-resolved hold/key ownership, check that pending
/// unknown attempts are below the threshold (< 4), confirm the hold once, and write one
/// `audit_log` row in the SAME tenant transaction (#7792).
///
/// * Touches **0** balance rows (`model_key_period_balance`), **0** attempt rows
///   (`model_key_attempt`), and **0** outbox rows (never replays stopped/queued runs).
/// * Idempotent: concurrent or repeat confirms on an already-confirmed hold return
///   [`ConfirmUnknownHoldOutcome::AlreadyConfirmed`] with `changed: false` and 0 extra audit rows.
/// * Caller must already have locked `workspace_membership` (`active_workspace_role_for_update`)
///   so concurrent permission revocations serialize before any hold write.
pub async fn confirm_model_key_unknown_hold_with_audit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &LimitWriteActor,
    via_token_id: Option<Uuid>,
    hold_id: Uuid,
) -> Result<ConfirmUnknownHoldResult, ConfirmUnknownHoldError> {
    if !actor.is_human || !actor.has_full_person_session {
        return Err(LimitWriteDenied::HumanFullSessionRequired.into());
    }
    if actor.principal_workspace_id != workspace_id {
        return Err(LimitWriteDenied::WorkspaceMismatch.into());
    }
    if !matches!(
        actor.workspace_role,
        Some(WorkspaceRole::Owner | WorkspaceRole::Admin | WorkspaceRole::Member)
    ) {
        return Err(LimitWriteDenied::ActiveMemberRequired.into());
    }

    // Lock actor's `member` row FOR SHARE so concurrent suspension/deletion serializes.
    let active_human: Option<bool> = sqlx::query_scalar(
        "SELECT (kind = 'human' AND status = 'active' AND deleted_at IS NULL) \
           FROM member \
          WHERE workspace_id = $1 AND id = $2 \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(actor.actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    if active_human != Some(true) {
        return Err(LimitWriteDenied::ActiveMemberRequired.into());
    }

    let meta_row = sqlx::query(
        "SELECT id, workspace_id, key_ref_id, key_scope, owner_member_id, \
                requester_member_id, trigger_attempt_id, held_at, confirmed_at, confirmed_by \
           FROM model_key_unknown_hold \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(hold_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(meta_row) = meta_row else {
        return Err(LimitWriteDenied::KeyNotAccessible.into());
    };
    let meta = parse_unknown_hold_row(&meta_row)?;

    let personal_owner: Option<Uuid> = if meta.key_scope == KeyLimitScope::Personal {
        sqlx::query_scalar(
            "SELECT owner_member_id \
               FROM personal_provider_link \
              WHERE workspace_id = $1 AND id = $2 \
              FOR SHARE",
        )
        .bind(workspace_id)
        .bind(meta.key_ref_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(DbError::from)?
    } else {
        None
    };

    authorize_unknown_hold_confirm(
        actor,
        workspace_id,
        meta.key_scope,
        meta.owner_member_id,
        personal_owner,
    )?;

    // Acquire the canonical per-key advisory lock BEFORE locking the hold row FOR UPDATE so lock
    // order matches `model_key_ledger_mark_unknown` and `model_key_ledger_close_unknown`.
    sqlx::query(
        "SELECT pg_catalog.pg_advisory_xact_lock(\
           pg_catalog.hashtextextended('momo.model_key_ref:' || $1::text || ':' || $2::text, 0))",
    )
    .bind(workspace_id)
    .bind(meta.key_ref_id)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let locked_row = sqlx::query(
        "SELECT id, workspace_id, key_ref_id, key_scope, owner_member_id, \
                requester_member_id, trigger_attempt_id, held_at, confirmed_at, confirmed_by \
           FROM model_key_unknown_hold \
          WHERE workspace_id = $1 AND id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(hold_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(locked_row) = locked_row else {
        return Err(LimitWriteDenied::KeyNotAccessible.into());
    };
    let locked = parse_unknown_hold_row(&locked_row)?;

    if locked.confirmed_at.is_some() {
        return Ok(ConfirmUnknownHoldResult {
            outcome: ConfirmUnknownHoldOutcome::AlreadyConfirmed,
            changed: false,
            hold: locked,
            audit_id: None,
        });
    }

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) \
           FROM model_key_attempt \
          WHERE workspace_id = $1 \
            AND key_ref_id = $2 \
            AND requester_member_id IS NOT DISTINCT FROM $3 \
            AND status = 'unknown'",
    )
    .bind(workspace_id)
    .bind(locked.key_ref_id)
    .bind(locked.requester_member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)?;
    if pending_count >= i64::from(crate::model_key_policy::UNKNOWN_CONFIRMATION_HOLD_THRESHOLD) {
        return Err(ConfirmUnknownHoldError::PendingUnresolved {
            pending_unknown_count: i32::try_from(pending_count).unwrap_or(i32::MAX),
        });
    }

    let updated_row = sqlx::query(
        "UPDATE model_key_unknown_hold \
            SET confirmed_at = now(), \
                confirmed_by = $3, \
                updated_at = now() \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND confirmed_at IS NULL \
          RETURNING id, workspace_id, key_ref_id, key_scope, owner_member_id, \
                    requester_member_id, trigger_attempt_id, held_at, confirmed_at, confirmed_by",
    )
    .bind(workspace_id)
    .bind(hold_id)
    .bind(actor.actor_member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let confirmed = parse_unknown_hold_row(&updated_row)?;
    let confirmed_at = confirmed.confirmed_at.unwrap_or_else(Utc::now);
    let audit = build_unknown_hold_confirm_audit(
        &confirmed,
        actor.actor_member_id,
        via_token_id,
        confirmed_at,
    );
    let audit_id = write_audit(conn, &audit).await?;

    Ok(ConfirmUnknownHoldResult {
        outcome: ConfirmUnknownHoldOutcome::Confirmed,
        changed: true,
        hold: confirmed,
        audit_id: Some(audit_id),
    })
}

fn parse_unknown_attempt_row(
    row: &sqlx::postgres::PgRow,
) -> Result<ModelKeyUnknownAttemptRecord, DbError> {
    let scope_raw: String = row.try_get("key_scope")?;
    let key_scope = KeyLimitScope::parse(&scope_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown model_key_attempt.key_scope: {scope_raw}").into(),
        ))
    })?;
    Ok(ModelKeyUnknownAttemptRecord {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        run_id: row.try_get("run_id")?,
        key_ref_id: row.try_get("key_ref_id")?,
        key_scope,
        owner_member_id: row.try_get("owner_member_id")?,
        requester_member_id: row.try_get("requester_member_id")?,
        model: row.try_get("model")?,
        period_tz: row.try_get("period_tz")?,
        period_start: row.try_get("period_start")?,
        period_end: row.try_get("period_end")?,
        max_reserved_micro_usd: row.try_get("max_reserved_micro_usd")?,
        unknown_marked_at: row.try_get("unknown_marked_at")?,
    })
}

/// List pending `status = 'unknown'` attempts visible to `caller_member_id` in `workspace_id`
/// under FORCE RLS (`momo_app`, #7995):
/// * Active workspace owner/admin (`include_team_keys = true`): team-key unknown attempts in this
///   workspace plus the caller's own personal-key unknown attempts (never another member's).
/// * Active regular member (`include_team_keys = false`): ONLY the caller's own personal-key
///   unknown attempts.
pub async fn list_model_key_unknown_attempts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller_member_id: Uuid,
    include_team_keys: bool,
) -> Result<Vec<ModelKeyUnknownAttemptRecord>, DbError> {
    let rows = sqlx::query(
        "SELECT a.id, a.workspace_id, a.run_id, a.key_ref_id, a.key_scope, \
                p.owner_member_id, a.requester_member_id, a.model, \
                a.period_tz, a.period_start, a.period_end, \
                COALESCE(a.max_reserved_micro_usd, 0) AS max_reserved_micro_usd, \
                COALESCE(a.unknown_marked_at, a.updated_at) AS unknown_marked_at \
           FROM model_key_attempt a \
           LEFT JOIN personal_provider_link p \
             ON a.key_scope = 'personal' \
            AND p.workspace_id = a.workspace_id \
            AND p.id = a.key_ref_id \
          WHERE a.workspace_id = $1 \
            AND a.status = 'unknown' \
            AND ( \
              ($3::boolean AND a.key_scope = 'team') \
              OR (a.key_scope = 'personal' AND p.owner_member_id = $2) \
            ) \
          ORDER BY COALESCE(a.unknown_marked_at, a.updated_at) DESC, a.id DESC",
    )
    .bind(workspace_id)
    .bind(caller_member_id)
    .bind(include_team_keys)
    .fetch_all(&mut *conn)
    .await?;

    let mut attempts = Vec::with_capacity(rows.len());
    for row in &rows {
        attempts.push(parse_unknown_attempt_row(row)?);
    }
    Ok(attempts)
}

/// Lock the actor's `member` row (`FOR SHARE`), look up `attempt_id` in `workspace_id`, resolve
/// personal-key ownership (`FOR SHARE`), and authorize closing the attempt (#7995).
///
/// Missing, cross-workspace, and inaccessible attempts return an identical
/// [`LimitWriteDenied::KeyNotAccessible`] so existence and scope never leak.
/// Caller must already have locked `workspace_membership` (`active_workspace_role_for_update`)
/// so concurrent role revocations serialize before any ledger write.
pub async fn authorize_unknown_attempt_close_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &LimitWriteActor,
    attempt_id: Uuid,
) -> Result<AuthorizedUnknownAttemptClose, CloseUnknownAttemptError> {
    if !actor.is_human || !actor.has_full_person_session {
        return Err(LimitWriteDenied::HumanFullSessionRequired.into());
    }
    if actor.principal_workspace_id != workspace_id {
        return Err(LimitWriteDenied::WorkspaceMismatch.into());
    }
    if !matches!(
        actor.workspace_role,
        Some(WorkspaceRole::Owner | WorkspaceRole::Admin | WorkspaceRole::Member)
    ) {
        return Err(LimitWriteDenied::ActiveMemberRequired.into());
    }

    let active_human: Option<bool> = sqlx::query_scalar(
        "SELECT (kind = 'human' AND status = 'active' AND deleted_at IS NULL) \
           FROM member \
          WHERE workspace_id = $1 AND id = $2 \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(actor.actor_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    if active_human != Some(true) {
        return Err(LimitWriteDenied::ActiveMemberRequired.into());
    }

    let meta_row = sqlx::query(
        "SELECT run_id, key_ref_id, key_scope \
           FROM model_key_attempt \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(attempt_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(meta_row) = meta_row else {
        return Err(LimitWriteDenied::KeyNotAccessible.into());
    };
    let run_id: Uuid = meta_row.try_get("run_id").map_err(DbError::from)?;
    let key_ref_id: Uuid = meta_row.try_get("key_ref_id").map_err(DbError::from)?;
    let scope_raw: String = meta_row.try_get("key_scope").map_err(DbError::from)?;
    let key_scope = KeyLimitScope::parse(&scope_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown model_key_attempt.key_scope: {scope_raw}").into(),
        ))
    })?;

    let personal_owner: Option<Uuid> = if key_scope == KeyLimitScope::Personal {
        sqlx::query_scalar(
            "SELECT owner_member_id \
               FROM personal_provider_link \
              WHERE workspace_id = $1 AND id = $2 \
              FOR SHARE",
        )
        .bind(workspace_id)
        .bind(key_ref_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(DbError::from)?
    } else {
        None
    };

    authorize_unknown_attempt_close(actor, workspace_id, key_scope, personal_owner)?;

    Ok(AuthorizedUnknownAttemptClose {
        workspace_id,
        run_id,
        attempt_id,
    })
}

/// Execute `public.model_key_ledger_close_unknown` for an already-authorized target inside a
/// `momo_app` tenant transaction where `app.member_id` and `app.requester_member_id` are bound to
/// the authenticated human actor (#7252 · #7995).
///
/// The database function re-verifies actor/requester/role/ownership, acquires the canonical
/// per-key advisory lock, settles or releases the attempt in its original reservation period,
/// writes one `model_key.unknown_attempt.closed` audit row in the same transaction, and leaves
/// any persisted 4-unknown confirmation hold untouched (separate confirm step).
pub async fn close_authorized_unknown_attempt_in_tx(
    conn: &mut PgConnection,
    target: AuthorizedUnknownAttemptClose,
    input: &CloseUnknownAttemptInput,
) -> Result<CloseUnknownAttemptResult, CloseUnknownAttemptError> {
    let row = sqlx::query(
        "SELECT outcome, attempt_id, period_start, confirmed_spent_micro_usd, \
                active_reserved_micro_usd, unknown_reserved_micro_usd \
           FROM model_key_ledger_close_unknown($1, $2, $3, $4, $5, $6)",
    )
    .bind(target.workspace_id)
    .bind(target.run_id)
    .bind(target.attempt_id)
    .bind(input.evidence.as_str())
    .bind(&input.evidence_ref)
    .bind(input.actual_cost_micro_usd)
    .fetch_one(&mut *conn)
    .await
    .map_err(|err| match &err {
        sqlx::Error::Database(db_err) => match db_err.code().as_deref() {
            Some("55000") => CloseUnknownAttemptError::NotUnknown,
            Some("22023") => {
                CloseUnknownAttemptError::Invalid(CloseUnknownAttemptInvalid::InvalidEvidence)
            }
            Some("23503") => CloseUnknownAttemptError::Denied(LimitWriteDenied::KeyNotAccessible),
            Some("42501") => {
                CloseUnknownAttemptError::Denied(LimitWriteDenied::ActiveMemberRequired)
            }
            _ => CloseUnknownAttemptError::Db(DbError::from(err)),
        },
        _ => CloseUnknownAttemptError::Db(DbError::from(err)),
    })?;

    let outcome_raw: String = row.try_get("outcome").map_err(DbError::from)?;
    let outcome = CloseUnknownAttemptOutcome::parse(&outcome_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unknown close_unknown outcome: {outcome_raw}").into(),
        ))
    })?;
    Ok(CloseUnknownAttemptResult {
        outcome,
        changed: outcome == CloseUnknownAttemptOutcome::Closed,
        attempt_id: row.try_get("attempt_id").map_err(DbError::from)?,
        period_start: row.try_get("period_start").map_err(DbError::from)?,
        confirmed_spent_micro_usd: row
            .try_get("confirmed_spent_micro_usd")
            .map_err(DbError::from)?,
        active_reserved_micro_usd: row
            .try_get("active_reserved_micro_usd")
            .map_err(DbError::from)?,
        unknown_reserved_micro_usd: row
            .try_get("unknown_reserved_micro_usd")
            .map_err(DbError::from)?,
    })
}

/// Authorize and close one unknown attempt in a single call (#7995).
pub async fn close_model_key_unknown_attempt_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &LimitWriteActor,
    attempt_id: Uuid,
    input: &CloseUnknownAttemptInput,
) -> Result<CloseUnknownAttemptResult, CloseUnknownAttemptError> {
    let target =
        authorize_unknown_attempt_close_in_tx(conn, workspace_id, actor, attempt_id).await?;
    close_authorized_unknown_attempt_in_tx(conn, target, input).await
}

/// DB-stored workspace monthly cap and per-run task budget caps read by the worker
/// before evaluating candidates (enforced authoritatively inside `model_key_ledger_reserve`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ModelKeyDbCaps {
    pub workspace_monthly_cap_micro_usd: Option<i64>,
    pub task_limit_micro_usd: Option<i64>,
}

/// Read the active `model_pricing` rate card for `(workspace_id, model)` using the exact same
/// prefix-matching and precedence rules as `model_key_ledger_reserve` (workspace override first,
/// longest prefix match, `effective_from <= now()`).
pub async fn read_model_rate_card_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    model: &str,
) -> Result<Option<ModelRateCard>, DbError> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let row = sqlx::query(
        "SELECT mp.id, \
                'model_pricing:' || mp.id::text || '@' \
                  || pg_catalog.floor(EXTRACT(EPOCH FROM mp.effective_from))::bigint::text AS pricing_version, \
                pg_catalog.round(mp.input_micro_usd_per_token * 1000000)::bigint AS in_pico, \
                pg_catalog.round(mp.output_micro_usd_per_token * 1000000)::bigint AS out_pico, \
                pg_catalog.round(mp.cache_write_micro_usd_per_token * 1000000)::bigint AS cw_pico, \
                pg_catalog.round(mp.cache_read_micro_usd_per_token * 1000000)::bigint AS cr_pico, \
                CASE WHEN mp.reasoning_micro_usd_per_token IS NULL THEN NULL \
                     ELSE pg_catalog.round(mp.reasoning_micro_usd_per_token * 1000000)::bigint \
                END AS reason_pico \
           FROM public.model_pricing mp \
          WHERE (mp.workspace_id IS NULL OR mp.workspace_id = $1) \
            AND mp.currency = 'USD' \
            AND mp.effective_from <= now() \
            AND pg_catalog.starts_with( \
                  pg_catalog.replace(pg_catalog.regexp_replace(pg_catalog.lower($2), '^[^/]+/', ''), '.', '-'), \
                  mp.model \
                ) \
          ORDER BY (mp.workspace_id IS NULL) ASC, pg_catalog.length(mp.model) DESC, mp.effective_from DESC, mp.id ASC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(trimmed)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };
    let in_pico: i64 = row.try_get("in_pico")?;
    let out_pico: i64 = row.try_get("out_pico")?;
    let cw_pico: i64 = row.try_get("cw_pico")?;
    let cr_pico: i64 = row.try_get("cr_pico")?;
    let reason_pico: Option<i64> = row.try_get("reason_pico")?;

    Ok(Some(ModelRateCard {
        pricing_version: row.try_get("pricing_version")?,
        pricing_row_id: Some(row.try_get("id")?),
        input_pico_usd_per_token: u64::try_from(in_pico.max(0)).unwrap_or(0),
        output_pico_usd_per_token: u64::try_from(out_pico.max(0)).unwrap_or(0),
        cache_write_pico_usd_per_token: u64::try_from(cw_pico.max(0)).unwrap_or(0),
        cache_read_pico_usd_per_token: u64::try_from(cr_pico.max(0)).unwrap_or(0),
        reasoning_pico_usd_per_token: reason_pico.map(|v| u64::try_from(v.max(0)).unwrap_or(0)),
    }))
}

/// Read DB-stored workspace monthly cap and run task limit for candidate pre-evaluation.
/// Must run inside a workspace-scoped transaction (`with_tenant_tx`).
pub async fn read_workspace_and_task_caps_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<ModelKeyDbCaps, DbError> {
    let ws_cap: Option<Option<i64>> =
        sqlx::query_scalar("SELECT model_key_monthly_cap_micro_usd FROM workspace WHERE id = $1")
            .bind(workspace_id)
            .fetch_optional(&mut *conn)
            .await?;
    let task_cap: Option<Option<i64>> = sqlx::query_scalar(
        "SELECT model_key_task_limit_micro_usd FROM agent_run WHERE id = $1 AND workspace_id = $2",
    )
    .bind(run_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(ModelKeyDbCaps {
        workspace_monthly_cap_micro_usd: ws_cap.flatten(),
        task_limit_micro_usd: task_cap.flatten(),
    })
}

/// Read the workspace-wide monthly team-key spend cap for an authorized workspace owner/admin
/// inside a workspace-scoped tenant transaction (`with_tenant_tx`).
pub async fn read_workspace_monthly_cap_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &LimitWriteActor,
) -> Result<Option<WorkspaceMonthlyCapRecord>, KeyLimitWriteError> {
    authorize_workspace_monthly_cap_access(actor, workspace_id)?;
    let row = sqlx::query(
        "SELECT model_key_monthly_cap_micro_usd, updated_at \
           FROM workspace \
          WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let raw_cap: Option<i64> = row
        .try_get("model_key_monthly_cap_micro_usd")
        .map_err(DbError::from)?;
    let monthly_cap = OptionalKeyLimit::from_opt_micro_usd(raw_cap)?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at").map_err(DbError::from)?;
    Ok(Some(WorkspaceMonthlyCapRecord {
        workspace_id,
        monthly_cap,
        updated_at,
    }))
}

/// Atomically update `workspace.model_key_monthly_cap_micro_usd` and write one `audit_log` row in
/// the **same** tenant transaction (#7737).
///
/// * If the stored cap already equals `new_cap`, performs 0 updates and 0 audit writes (sending
///   the same value twice yields 1 change and 1 audit row total).
/// * If `write_audit` fails for any reason, returns `Err(KeyLimitWriteError::Db(_))` so the
///   enclosing transaction rolls back with 0 changes persisted.
pub async fn set_workspace_monthly_cap_with_audit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &LimitWriteActor,
    via_token_id: Option<Uuid>,
    new_cap: OptionalKeyLimit,
) -> Result<Option<SetWorkspaceMonthlyCapOutcome>, KeyLimitWriteError> {
    authorize_workspace_monthly_cap_access(actor, workspace_id)?;
    let existing = sqlx::query(
        "SELECT model_key_monthly_cap_micro_usd, updated_at \
           FROM workspace \
          WHERE id = $1 AND deleted_at IS NULL \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;
    let Some(existing_row) = existing else {
        return Ok(None);
    };
    let raw_before: Option<i64> = existing_row
        .try_get("model_key_monthly_cap_micro_usd")
        .map_err(DbError::from)?;
    let before = OptionalKeyLimit::from_opt_micro_usd(raw_before)?;
    let existing_updated_at: DateTime<Utc> =
        existing_row.try_get("updated_at").map_err(DbError::from)?;

    if before == new_cap {
        return Ok(Some(SetWorkspaceMonthlyCapOutcome {
            record: WorkspaceMonthlyCapRecord {
                workspace_id,
                monthly_cap: before,
                updated_at: existing_updated_at,
            },
            changed: false,
            audit_id: None,
        }));
    }

    let updated = sqlx::query(
        "UPDATE workspace \
            SET model_key_monthly_cap_micro_usd = $2, \
                updated_at = now() \
          WHERE id = $1 AND deleted_at IS NULL \
          RETURNING model_key_monthly_cap_micro_usd, updated_at",
    )
    .bind(workspace_id)
    .bind(new_cap.as_opt_micro_usd())
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let saved_raw: Option<i64> = updated
        .try_get("model_key_monthly_cap_micro_usd")
        .map_err(DbError::from)?;
    let saved_cap = OptionalKeyLimit::from_opt_micro_usd(saved_raw)?;
    let saved_updated_at: DateTime<Utc> = updated.try_get("updated_at").map_err(DbError::from)?;

    let audit = build_workspace_monthly_cap_audit(
        workspace_id,
        actor.actor_member_id,
        via_token_id,
        saved_updated_at,
        before,
        saved_cap,
    );
    let audit_id = write_audit(conn, &audit).await?;

    Ok(Some(SetWorkspaceMonthlyCapOutcome {
        record: WorkspaceMonthlyCapRecord {
            workspace_id,
            monthly_cap: saved_cap,
            updated_at: saved_updated_at,
        },
        changed: true,
        audit_id: Some(audit_id),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_key_policy::{
        evaluate_candidates, judge_single_key_pre_call, BillingOrg, CandidateEvaluationInput,
        KeyCandidateSource, KeyUsageFlags, KeyUsagePurpose, ModelAllowance, ModelCallKind,
        SelectedEntitlement, TeamCostAttribution, TeamLimitMode,
    };

    const USD: i64 = MICRO_USD_PER_USD;

    fn ws_a() -> Uuid {
        Uuid::from_u128(0xAAAA_0001)
    }

    fn ws_b() -> Uuid {
        Uuid::from_u128(0xBBBB_0002)
    }

    fn human(n: u128) -> Uuid {
        Uuid::from_u128(0x1000 + n)
    }

    fn key_ref(n: u128) -> Uuid {
        Uuid::from_u128(0x9000 + n)
    }

    fn at_rfc3339(iso: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(iso)
            .expect("valid RFC3339")
            .with_timezone(&Utc)
    }

    fn sample_candidate(id: Uuid, optional_limit: Option<i64>) -> KeyCandidate {
        KeyCandidate {
            key_id: id,
            workspace_id: Some(ws_a()),
            source: KeyCandidateSource::WorkspaceTeamPrimary,
            provider: "openai".to_string(),
            allowed_models: ModelAllowance::AllowList(vec!["gpt-5".to_string()]),
            enabled: true,
            revoked: false,
            workspace_suspended: false,
            usage_flags: KeyUsageFlags::default(),
            billing_org: BillingOrg::parse(Some("org-a")),
            confirmed_spent_micro_usd: 0,
            optional_limit_micro_usd: optional_limit,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            unknown_count: 0,
            confirmation_hold: false,
            last_unknown_at_ms: None,
        }
    }

    /// AC1: optional limit 0 and no limit are distinct; limit 10 / confirmed 8 / max 2 fits;
    /// max 2.4 skips only this request with spent=8 and reserved=0.
    #[test]
    fn ac1_zero_limit_differs_from_unlimited_and_exact_fit_vs_single_request_skip() {
        let zero = OptionalKeyLimit::from_opt_micro_usd(Some(0)).expect("0 is valid");
        let unlimited = OptionalKeyLimit::from_opt_micro_usd(None).expect("None is valid");
        assert_ne!(zero, unlimited);
        assert_eq!(zero.as_opt_micro_usd(), Some(0));
        assert_eq!(unlimited.as_opt_micro_usd(), None);

        // Bounds check: 0..=1,000,000 USD in micro-USD.
        assert_eq!(
            OptionalKeyLimit::from_opt_micro_usd(Some(MAX_KEY_LIMIT_MICRO_USD)),
            Ok(OptionalKeyLimit::Capped(1_000_000_000_000))
        );
        assert_eq!(
            OptionalKeyLimit::from_opt_micro_usd(Some(-1)),
            Err(KeyLimitInvalid::LimitOutOfRange)
        );
        assert_eq!(
            OptionalKeyLimit::from_opt_micro_usd(Some(MAX_KEY_LIMIT_MICRO_USD + 1)),
            Err(KeyLimitInvalid::LimitOutOfRange)
        );
        assert_eq!(
            OptionalKeyLimit::from_opt_usd(Some(f64::NAN)),
            Err(KeyLimitInvalid::LimitOutOfRange)
        );
        assert_eq!(
            OptionalKeyLimit::from_opt_usd(Some(0.0)),
            Ok(OptionalKeyLimit::Capped(0))
        );

        // Limit 0 skips even at 0 spent and 0 request cost; Unlimited fits.
        let (zero_outcome, _, zero_next) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: zero,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(0),
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(zero_outcome, ReserveOutcome::SkipKeyLimitExhausted);
        assert_eq!(zero_next, 1);
        assert!(zero_outcome.verdict().allows_next_candidate());

        let (unlim_outcome, _, unlim_next) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: unlimited,
            confirmed_spent_micro_usd: 100 * USD,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(50 * USD),
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(unlim_outcome, ReserveOutcome::Reserved);
        assert_eq!(unlim_next, 0);
        assert_eq!(unlim_outcome.verdict(), KeyLimitVerdict::Fits);

        // Limit 10, confirmed 8, max 2 -> Fits (equal to remaining).
        let (fit_outcome, _, fit_next) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(10 * USD),
            confirmed_spent_micro_usd: 8 * USD,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(2 * USD),
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(fit_outcome, ReserveOutcome::Reserved);
        assert_eq!(fit_next, 0);
        assert_eq!(fit_outcome.verdict(), KeyLimitVerdict::Fits);

        // Limit 10, confirmed 8, max 2.4 -> skip this request only; spent stays 8, reserved stays 0.
        let (skip_outcome, _, skip_next) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(10 * USD),
            confirmed_spent_micro_usd: 8 * USD,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(2_400_000),
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(skip_outcome, ReserveOutcome::SkipRequestExceedsRemaining);
        assert_eq!(skip_next, 1);
        assert_eq!(
            skip_outcome.verdict(),
            KeyLimitVerdict::SkipKeyOnly {
                reason: ModelKeyStopReason::KeyLimitReached,
                detail: CandidateDecisionDetail::RequestMaxExceedsRemainingConfirmedLimit,
            }
        );

        // Verify parity with `model_key_policy::judge_single_key_pre_call`.
        let mut cand = sample_candidate(key_ref(1), Some(10 * USD));
        cand.confirmed_spent_micro_usd = 8 * USD;
        let (verdict_2, next_2) = judge_single_key_pre_call(&cand, Some(2 * USD), None, None, 0);
        assert_eq!(verdict_2, KeyLimitVerdict::Fits);
        assert_eq!(next_2, 0);
        let (verdict_24, next_24) =
            judge_single_key_pre_call(&cand, Some(2_400_000), None, None, 0);
        assert_eq!(verdict_24, skip_outcome.verdict());
        assert_eq!(next_24, 1);
    }

    /// AC2: limit 10 / confirmed 6 / reserved 3 / new max 2 -> Stop + 0 next candidates;
    /// raising key limit to 12 while task or workspace ceiling is 10 -> still Stop + 0 next candidates.
    #[test]
    fn ac2_reservation_hold_stops_with_zero_next_candidates_and_ceilings_override_key_limit() {
        let (hold_outcome, _, hold_next) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(10 * USD),
            confirmed_spent_micro_usd: 6 * USD,
            active_reserved_micro_usd: 3 * USD,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(2 * USD),
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(hold_outcome, ReserveOutcome::StopBlockedByActiveReservation);
        assert_eq!(hold_next, 0);
        assert!(!hold_outcome.allows_next_candidate());

        // Even with a healthy fallback key present, `evaluate_candidates` checks 0 next candidates.
        let mut primary = sample_candidate(key_ref(1), Some(10 * USD));
        primary.confirmed_spent_micro_usd = 6 * USD;
        primary.active_reserved_micro_usd = 3 * USD;
        let mut fallback = sample_candidate(key_ref(2), None);
        fallback.source = KeyCandidateSource::WorkspaceTeamFallback { position: 1 };
        let eval = evaluate_candidates(&CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id: ws_a(),
            caller_member_id: Some(human(1)),
            entitlement: SelectedEntitlement::TeamCredit {
                limit_mode: TeamLimitMode::Free,
                attribution: TeamCostAttribution::HumanMember {
                    member_id: human(1),
                },
            },
            provider: "openai".to_string(),
            model: "gpt-5".to_string(),
            purpose: KeyUsagePurpose::TeamAgentReply,
            estimated_max_cost_micro_usd: Some(2 * USD),
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: None,
            now_ms: 1_700_000_000_000,
            live_key_failover_enabled: true,
            candidates: vec![primary.clone(), fallback.clone()],
        });
        assert_eq!(eval.selected_key_id, None);
        assert_eq!(eval.next_candidate_evaluations, 0);
        assert_eq!(
            eval.stop_reason,
            Some(ModelKeyStopReason::ActiveReservationHeld)
        );

        // Key limit raised to 12, but task ceiling is 10 -> Stop, 0 next candidates.
        let cap_10 = BudgetWindowState {
            limit_micro_usd: 10 * USD,
            confirmed_spent_micro_usd: 6 * USD,
            active_reserved_micro_usd: 3 * USD,
            unknown_reserved_micro_usd: 0,
        };
        let (task_stop, _, task_next) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(12 * USD),
            confirmed_spent_micro_usd: 6 * USD,
            active_reserved_micro_usd: 3 * USD,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(2 * USD),
            task_budget: Some(cap_10),
            workspace_cap: None,
        });
        assert_eq!(task_stop, ReserveOutcome::StopTaskBudgetExceeded);
        assert_eq!(task_next, 0);

        // Key limit raised to 12, but workspace cap is 10 -> Stop, 0 next candidates.
        let (ws_stop, _, ws_next) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(12 * USD),
            confirmed_spent_micro_usd: 6 * USD,
            active_reserved_micro_usd: 3 * USD,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(2 * USD),
            task_budget: None,
            workspace_cap: Some(cap_10),
        });
        assert_eq!(ws_stop, ReserveOutcome::StopWorkspaceCapExceeded);
        assert_eq!(ws_next, 0);

        primary.optional_limit_micro_usd = Some(12 * USD);
        let (v_task, n_task) =
            judge_single_key_pre_call(&primary, Some(2 * USD), Some(cap_10), None, 0);
        assert!(!v_task.allows_next_candidate());
        assert_eq!(n_task, 0);
        let (v_ws, n_ws) =
            judge_single_key_pre_call(&primary, Some(2 * USD), None, Some(cap_10), 0);
        assert!(!v_ws.allows_next_candidate());
        assert_eq!(n_ws, 0);
    }

    /// Ceiling math: fractional micro-USD ALWAYS rounds UP (never truncated to 0); confirmed
    /// zero price is 0 (distinct from missing pricing).
    #[test]
    fn ceiling_rounding_rounds_up_fractional_micro_usd_and_preserves_confirmed_zero_rate() {
        // Rate = 0.1 micro-USD/token (= 100,000 pico-USD/token).
        let rates = ModelRateCard {
            pricing_version: "model_pricing:test@1".to_string(),
            pricing_row_id: None,
            input_pico_usd_per_token: 100_000,
            output_pico_usd_per_token: 250_000,
            cache_write_pico_usd_per_token: 125_000,
            cache_read_pico_usd_per_token: 10_000,
            reasoning_pico_usd_per_token: None, // falls back to output rate
        };

        // 1 input token = 0.1 micro-USD -> ceiling MUST be 1 micro-USD (not 0!).
        let ceil_one = rates
            .estimate_max_cost_micro_usd_ceil(&MaxCostEstimateInput {
                uncached_input_tokens: 1,
                ..Default::default()
            })
            .expect("estimate");
        assert_eq!(ceil_one, 1);

        // 10 input tokens = 1.0 micro-USD exact -> 1 micro-USD.
        let exact_one = rates
            .estimate_max_cost_micro_usd_ceil(&MaxCostEstimateInput {
                uncached_input_tokens: 10,
                ..Default::default()
            })
            .expect("estimate");
        assert_eq!(exact_one, 1);

        // 11 input tokens = 1.1 micro-USD -> ceiling MUST be 2 micro-USD.
        let ceil_two = rates
            .estimate_max_cost_micro_usd_ceil(&MaxCostEstimateInput {
                uncached_input_tokens: 11,
                ..Default::default()
            })
            .expect("estimate");
        assert_eq!(ceil_two, 2);

        // Reasoning tokens default to output rate (250,000 pico/token) + tool cost in micro-USD.
        let with_reasoning_and_tool = rates
            .estimate_max_cost_micro_usd_ceil(&MaxCostEstimateInput {
                uncached_input_tokens: 0,
                cache_write_tokens: 1,       // 0.125 micro
                cache_read_tokens: 1,        // 0.010 micro
                max_output_tokens: 1,        // 0.250 micro
                max_reasoning_tokens: 1,     // 0.250 micro
                max_tool_cost_micro_usd: 10, // 10.000 micro -> total 10.635 -> ceil 11
            })
            .expect("estimate");
        assert_eq!(with_reasoning_and_tool, 11);

        // Actual usage: cached_tokens is a subset of prompt_tokens (not double-counted).
        // prompt=100, cached=40 -> 60 uncached * 0.1 (6.0) + 40 cached * 0.01 (0.4) + 1 out * 0.25 (0.25) = 6.65 -> ceil 7.
        let actual = rates
            .compute_actual_cost_micro_usd_ceil(&ActualUsageInput {
                prompt_tokens: 100,
                completion_tokens: 1,
                cache_write_tokens: 0,
                cached_tokens: 40,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            })
            .expect("actual");
        assert_eq!(actual, 7);

        // Confirmed zero-price row produces 0 micro-USD.
        let free_model = ModelRateCard {
            pricing_version: "model_pricing:free@1".to_string(),
            pricing_row_id: None,
            input_pico_usd_per_token: 0,
            output_pico_usd_per_token: 0,
            cache_write_pico_usd_per_token: 0,
            cache_read_pico_usd_per_token: 0,
            reasoning_pico_usd_per_token: Some(0),
        };
        assert_eq!(
            free_model
                .estimate_max_cost_micro_usd_ceil(&MaxCostEstimateInput {
                    uncached_input_tokens: 1_000,
                    max_output_tokens: 500,
                    ..Default::default()
                })
                .expect("free"),
            0
        );
    }

    /// AC5: workspace timezone month rollover (Asia/Seoul +09:00) vs UTC; mid-month tz change
    /// preserves open period bounds.
    #[test]
    fn ac5_workspace_timezone_month_boundary_and_mid_month_tz_change_preservation() {
        let kst = 9 * 3600;
        // 2026-11-30 23:59:59 KST == 2026-11-30T14:59:59Z (1 second before Dec 1 KST).
        let before_kst_rollover = at_rfc3339("2026-11-30T14:59:59Z");
        // 2026-12-01 00:00:00 KST == 2026-11-30T15:00:00Z (exact midnight KST, still Nov in UTC!).
        let at_kst_rollover = at_rfc3339("2026-11-30T15:00:00Z");
        let after_kst_rollover = at_rfc3339("2026-11-30T15:00:01Z");

        let nov_kst = fixed_offset_month_bounds("Asia/Seoul", kst, before_kst_rollover).unwrap();
        let dec_kst = fixed_offset_month_bounds("Asia/Seoul", kst, at_kst_rollover).unwrap();
        let dec_kst_after =
            fixed_offset_month_bounds("Asia/Seoul", kst, after_kst_rollover).unwrap();
        let utc_at_kst_midnight = fixed_offset_month_bounds("UTC", 0, at_kst_rollover).unwrap();

        assert_eq!(nov_kst.period_start, at_rfc3339("2026-10-31T15:00:00Z"));
        assert_eq!(nov_kst.period_end, at_rfc3339("2026-11-30T15:00:00Z"));
        assert!(nov_kst.contains(before_kst_rollover));
        assert!(!nov_kst.contains(at_kst_rollover));

        assert_eq!(dec_kst.period_start, at_rfc3339("2026-11-30T15:00:00Z"));
        assert_eq!(dec_kst.period_end, at_rfc3339("2026-12-31T15:00:00Z"));
        assert_eq!(dec_kst, dec_kst_after);
        assert!(dec_kst.contains(at_kst_rollover));

        // Prove workspace timezone differs from UTC at the exact same instant.
        assert_eq!(
            utc_at_kst_midnight.period_start,
            at_rfc3339("2026-11-01T00:00:00Z")
        );
        assert_ne!(dec_kst.period_start, utc_at_kst_midnight.period_start);

        // Mid-month timezone change preserves the already-open November KST period.
        let mid_nov = at_rfc3339("2026-11-15T12:00:00Z");
        let utc_mid = fixed_offset_month_bounds("UTC", 0, mid_nov).unwrap();
        let preserved = resolve_open_period(Some(&nov_kst), utc_mid, mid_nov);
        assert_eq!(preserved, nov_kst);

        // Once the open period ends, the new timezone takes effect cleanly.
        let rolled = resolve_open_period(Some(&nov_kst), dec_kst.clone(), after_kst_rollover);
        assert_eq!(rolled, dec_kst);
    }

    /// AC6: unpriced path rejected under each cap (key, task, workspace) and for team keys;
    /// unlimited personal key allows attempt with `AttemptCostState::UnknownUnpriced` (never $0).
    #[test]
    fn ac6_unpriced_rejected_under_every_cap_and_unlimited_personal_stays_unknown() {
        let cap = BudgetWindowState {
            limit_micro_usd: 10 * USD,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
        };

        // 1) Key limit set + missing pricing -> rejected.
        let (r_key, cs_key, next_key) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Personal,
            optional_limit: OptionalKeyLimit::Capped(10 * USD),
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: None,
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(r_key, ReserveOutcome::StopMissingPricing);
        assert_eq!(cs_key, AttemptCostState::UnknownUnpriced);
        assert_eq!(next_key, 0);

        // 2) Task budget set + missing pricing -> rejected.
        let (r_task, _, next_task) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Personal,
            optional_limit: OptionalKeyLimit::Unlimited,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: None,
            task_budget: Some(cap),
            workspace_cap: None,
        });
        assert_eq!(r_task, ReserveOutcome::StopMissingPricing);
        assert_eq!(next_task, 0);

        // 3) Workspace cap set + missing pricing -> rejected.
        let (r_ws, _, next_ws) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Personal,
            optional_limit: OptionalKeyLimit::Unlimited,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: None,
            task_budget: None,
            workspace_cap: Some(cap),
        });
        assert_eq!(r_ws, ReserveOutcome::StopMissingPricing);
        assert_eq!(next_ws, 0);

        // 4) Team key without pricing (even with no key cap) -> rejected (ADR-0228 D4).
        let (r_team, _, next_team) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Unlimited,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: None,
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(r_team, ReserveOutcome::StopMissingPricing);
        assert_eq!(next_team, 0);

        // 5) Personal key with ZERO caps + missing pricing -> allowed with UnknownUnpriced (never 0).
        let (r_pers, cs_pers, next_pers) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Personal,
            optional_limit: OptionalKeyLimit::Unlimited,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: None,
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(r_pers, ReserveOutcome::Reserved);
        assert_eq!(cs_pers, AttemptCostState::UnknownUnpriced);
        assert_eq!(next_pers, 0);
    }

    /// AC9: strict write authorization matrix — scope and owner come strictly from server-resolved
    /// key records, and missing / non-visible / unauthorized references collapse to the same denial.
    #[test]
    fn ac9_limit_write_authorization_denies_member_foreign_admin_and_install_operator_only() {
        let owner_a = human(1);
        let member_a = human(2);
        let admin_b = human(3);
        let team_key = ResolvedKeyRef {
            key_ref_id: key_ref(10),
            key_scope: KeyLimitScope::Team,
            owner_member_id: None,
        };
        let member_personal_key = ResolvedKeyRef {
            key_ref_id: key_ref(20),
            key_scope: KeyLimitScope::Personal,
            owner_member_id: Some(member_a),
        };

        // Positive control: workspace owner/admin on full person session -> allowed for team key.
        for role in [WorkspaceRole::Owner, WorkspaceRole::Admin] {
            let actor = LimitWriteActor {
                is_human: true,
                has_full_person_session: true,
                principal_workspace_id: ws_a(),
                actor_member_id: owner_a,
                workspace_role: Some(role),
                is_installation_operator: false,
            };
            assert_eq!(
                authorize_limit_write(&actor, ws_a(), Some(team_key)),
                Ok(team_key)
            );
        }

        // Negative 1: normal member in ws_a targeting team key -> same KeyNotAccessible as missing.
        let normal_member = LimitWriteActor {
            is_human: true,
            has_full_person_session: true,
            principal_workspace_id: ws_a(),
            actor_member_id: member_a,
            workspace_role: Some(WorkspaceRole::Member),
            is_installation_operator: false,
        };
        assert_eq!(
            authorize_limit_write(&normal_member, ws_a(), Some(team_key)),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        assert_eq!(
            authorize_limit_write(&normal_member, ws_a(), None),
            Err(LimitWriteDenied::KeyNotAccessible)
        );

        // Negative 2: admin of another workspace (ws_b) targeting ws_a -> WorkspaceMismatch.
        let foreign_admin = LimitWriteActor {
            is_human: true,
            has_full_person_session: true,
            principal_workspace_id: ws_b(),
            actor_member_id: admin_b,
            workspace_role: Some(WorkspaceRole::Admin),
            is_installation_operator: false,
        };
        assert_eq!(
            authorize_limit_write(&foreign_admin, ws_a(), Some(team_key)),
            Err(LimitWriteDenied::WorkspaceMismatch)
        );

        // Negative 3: installation operator credential ONLY (member in ws_a with operator flag,
        // or owner in ws_b with operator flag) -> denied for ws_a team key!
        let install_op_member = LimitWriteActor {
            is_human: true,
            has_full_person_session: true,
            principal_workspace_id: ws_a(),
            actor_member_id: member_a,
            workspace_role: Some(WorkspaceRole::Member),
            is_installation_operator: true,
        };
        assert_eq!(
            authorize_limit_write(&install_op_member, ws_a(), Some(team_key)),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        let install_op_foreign = LimitWriteActor {
            is_human: true,
            has_full_person_session: true,
            principal_workspace_id: ws_b(),
            actor_member_id: admin_b,
            workspace_role: Some(WorkspaceRole::Owner),
            is_installation_operator: true,
        };
        assert_eq!(
            authorize_limit_write(&install_op_foreign, ws_a(), Some(team_key)),
            Err(LimitWriteDenied::WorkspaceMismatch)
        );

        // Negative 4: guest or narrow/developer token -> refused before key lookup.
        let guest = LimitWriteActor {
            is_human: true,
            has_full_person_session: true,
            principal_workspace_id: ws_a(),
            actor_member_id: member_a,
            workspace_role: Some(WorkspaceRole::Guest),
            is_installation_operator: true,
        };
        assert_eq!(
            authorize_limit_write(&guest, ws_a(), Some(team_key)),
            Err(LimitWriteDenied::ActiveMemberRequired)
        );
        assert_eq!(
            authorize_limit_write(&guest, ws_a(), None),
            Err(LimitWriteDenied::ActiveMemberRequired)
        );
        let dev_token = LimitWriteActor {
            is_human: true,
            has_full_person_session: false,
            principal_workspace_id: ws_a(),
            actor_member_id: owner_a,
            workspace_role: Some(WorkspaceRole::Owner),
            is_installation_operator: true,
        };
        assert_eq!(
            authorize_limit_write(&dev_token, ws_a(), Some(team_key)),
            Err(LimitWriteDenied::HumanFullSessionRequired)
        );

        // Personal key: owner (even normal member) allowed; workspace admin targeting another
        // member's personal key receives the exact same KeyNotAccessible as a missing reference.
        assert_eq!(
            authorize_limit_write(&normal_member, ws_a(), Some(member_personal_key)),
            Ok(member_personal_key)
        );
        let ws_admin = LimitWriteActor {
            is_human: true,
            has_full_person_session: true,
            principal_workspace_id: ws_a(),
            actor_member_id: owner_a,
            workspace_role: Some(WorkspaceRole::Admin),
            is_installation_operator: true,
        };
        assert_eq!(
            authorize_limit_write(&ws_admin, ws_a(), Some(member_personal_key)),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        assert_eq!(
            authorize_limit_write(&ws_admin, ws_a(), None),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
    }

    /// AC9 & AC10: audit entry carries actor, timestamp, before/after values and zero secrets/fingerprints.
    #[test]
    fn ac9_and_ac10_audit_entry_carries_actor_time_before_after_and_zero_secrets() {
        let changed_at = at_rfc3339("2026-12-01T00:00:05Z");
        let before = KeyLimitAuditSnapshot {
            optional_limit_micro_usd: None,
            period_tz: "UTC".to_string(),
            limit_version: 1,
        };
        let after = KeyLimitAuditSnapshot {
            optional_limit_micro_usd: Some(10 * USD),
            period_tz: "Asia/Seoul".to_string(),
            limit_version: 2,
        };
        let entry = build_limit_change_audit(
            ws_a(),
            key_ref(7),
            KeyLimitScope::Team,
            None,
            human(1),
            Some(Uuid::from_u128(0x7777)),
            changed_at,
            Some(&before),
            &after,
        );
        assert_eq!(entry.action, MODEL_KEY_LIMIT_AUDIT_ACTION);
        assert_eq!(entry.actor_member_id, Some(human(1)));
        assert_eq!(entry.target_type.as_deref(), Some("model_key"));
        assert_eq!(entry.target_id, Some(key_ref(7)));
        assert_eq!(entry.detail["schema"], json!(MODEL_KEY_LIMIT_AUDIT_SCHEMA));
        assert_eq!(
            entry.detail["changed_at_ms"],
            json!(changed_at.timestamp_millis())
        );
        assert_eq!(
            entry.detail["before"]["optional_limit_micro_usd"],
            serde_json::Value::Null
        );
        assert_eq!(
            entry.detail["after"]["optional_limit_micro_usd"],
            json!(10 * USD)
        );
        assert_eq!(entry.detail["before"]["period_tz"], json!("UTC"));
        assert_eq!(entry.detail["after"]["period_tz"], json!("Asia/Seoul"));

        let rendered = entry.detail.to_string();
        for forbidden in [
            "apiKey",
            "api_key",
            "bearer",
            "ciphertext",
            "fingerprint",
            "remainingBalance",
            "actualBalance",
            "providerBalance",
        ] {
            assert!(
                !rendered.contains(forbidden),
                "audit detail must not contain `{forbidden}`"
            );
        }
    }

    /// AC7: reordering candidate positions does not alter key_ref_id or its period balances.
    #[test]
    fn ac7_reordering_positions_preserves_key_ref_balance_binding() {
        let period =
            fixed_offset_month_bounds("Asia/Seoul", 9 * 3600, at_rfc3339("2026-12-01T01:00:00Z"))
                .unwrap();
        let balance = WorkspaceKeyPeriodBalance {
            workspace_id: ws_a(),
            key_ref_id: key_ref(42),
            period_tz: period.period_tz.clone(),
            period_start: period.period_start,
            period_end: period.period_end,
            confirmed_spent_micro_usd: 8 * USD,
            active_reserved_micro_usd: USD,
            unknown_reserved_micro_usd: 0,
            unpriced_attempt_count: 0,
        };

        let mut cand_pos1 = sample_candidate(key_ref(42), None);
        cand_pos1.source = KeyCandidateSource::WorkspaceTeamFallback { position: 1 };
        balance.apply_to_candidate(OptionalKeyLimit::Capped(10 * USD), &mut cand_pos1);

        let mut cand_pos5 = sample_candidate(key_ref(42), None);
        cand_pos5.source = KeyCandidateSource::WorkspaceTeamFallback { position: 5 };
        balance.apply_to_candidate(OptionalKeyLimit::Capped(10 * USD), &mut cand_pos5);

        assert_eq!(cand_pos1.key_id, cand_pos5.key_id);
        assert_eq!(cand_pos1.confirmed_spent_micro_usd, 8 * USD);
        assert_eq!(cand_pos5.confirmed_spent_micro_usd, 8 * USD);
        assert_eq!(cand_pos1.active_reserved_micro_usd, USD);
        assert_eq!(cand_pos5.active_reserved_micro_usd, USD);
    }

    /// AC3 (offline concurrency model): 100 rounds of two simultaneous max-2 requests racing for
    /// the last remaining 2 USD under serialized single-transaction check+reserve -> exactly 1
    /// succeeds per round, 0 over-reservations. (The real PostgreSQL `FOR UPDATE` + advisory lock
    /// proof runs in `model_key_ledger_conformance_pg`.)
    #[test]
    fn ac3_concurrent_atomic_check_and_reserve_100_rounds_zero_overreservation() {
        use std::sync::{Arc, Barrier, Mutex};

        struct BalanceCell {
            confirmed: i64,
            reserved: i64,
            limit: i64,
        }

        for round in 0..100 {
            let cell = Arc::new(Mutex::new(BalanceCell {
                confirmed: 8 * USD,
                reserved: 0,
                limit: 10 * USD,
            }));
            let barrier = Arc::new(Barrier::new(2));
            let mut handles = Vec::with_capacity(2);
            for _ in 0..2 {
                let cell = Arc::clone(&cell);
                let barrier = Arc::clone(&barrier);
                handles.push(std::thread::spawn(move || {
                    barrier.wait();
                    let mut guard = cell.lock().expect("balance mutex");
                    let (outcome, _, _) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
                        key_scope: KeyLimitScope::Team,
                        optional_limit: OptionalKeyLimit::Capped(guard.limit),
                        confirmed_spent_micro_usd: guard.confirmed,
                        active_reserved_micro_usd: guard.reserved,
                        unknown_reserved_micro_usd: 0,
                        estimated_max_cost_micro_usd: Some(2 * USD),
                        task_budget: None,
                        workspace_cap: None,
                    });
                    if outcome == ReserveOutcome::Reserved {
                        guard.reserved += 2 * USD;
                        true
                    } else {
                        false
                    }
                }));
            }
            let successes: usize = handles
                .into_iter()
                .map(|h| usize::from(h.join().expect("worker thread")))
                .sum();
            let guard = cell.lock().expect("balance mutex");
            assert_eq!(
                successes, 1,
                "round {round}: exactly one concurrent request may win the final 2 USD"
            );
            assert_eq!(
                guard.reserved,
                2 * USD,
                "round {round}: active_reserved must never exceed remaining 2 USD"
            );
            assert!(
                guard.confirmed + guard.reserved <= guard.limit,
                "round {round}: over-reservation must be 0"
            );
        }
    }

    /// AC4 (offline settlement model): duplicate settlement idempotency keys settle only once;
    /// settlement clears active_reserved to 0 and records full actual cost including overage,
    /// causing the next reservation to be rejected.
    #[test]
    fn ac4_idempotent_settlement_zeroes_reservation_and_records_overage_blocking_next_reserve() {
        use std::collections::HashSet;

        struct LedgerSim {
            limit: i64,
            confirmed: i64,
            reserved: i64,
            attempt_settled: bool,
            attempt_reserved: i64,
            seen_settlement_keys: HashSet<String>,
        }
        impl LedgerSim {
            fn settle(&mut self, key: &str, actual: i64) -> (SettleOutcome, i64) {
                if self.attempt_settled {
                    return (SettleOutcome::AlreadySettled, 0);
                }
                if !self.seen_settlement_keys.insert(key.to_string()) {
                    return (SettleOutcome::DuplicateSettlementKey, 0);
                }
                let overage = (actual - self.attempt_reserved).max(0);
                self.reserved -= self.attempt_reserved;
                self.confirmed += actual;
                self.attempt_settled = true;
                (SettleOutcome::Settled, overage)
            }
        }

        // Start: limit 10, confirmed 7, reserve 2 -> active_reserved 2.
        let (res, _, _) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(10 * USD),
            confirmed_spent_micro_usd: 7 * USD,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(2 * USD),
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(res, ReserveOutcome::Reserved);

        let mut sim = LedgerSim {
            limit: 10 * USD,
            confirmed: 7 * USD,
            reserved: 2 * USD,
            attempt_settled: false,
            attempt_reserved: 2 * USD,
            seen_settlement_keys: HashSet::new(),
        };

        // First settlement: actual 3 > reserved 2 -> overage 1, confirmed = 10, reserved = 0.
        let (first_outcome, overage) = sim.settle("usage-dedup-1", 3 * USD);
        assert_eq!(first_outcome, SettleOutcome::Settled);
        assert_eq!(overage, USD);
        assert_eq!(sim.reserved, 0);
        assert_eq!(sim.confirmed, 10 * USD);

        // Duplicate settlement with the same idempotency key -> no second charge.
        let (second_outcome, second_overage) = sim.settle("usage-dedup-1", 3 * USD);
        assert_eq!(second_outcome, SettleOutcome::AlreadySettled);
        assert_eq!(second_overage, 0);
        assert_eq!(sim.reserved, 0);
        assert_eq!(sim.confirmed, 10 * USD);

        // Next reservation (even tiny 0.01 USD) must be rejected because confirmed == limit.
        let (next_outcome, _, _) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(sim.limit),
            confirmed_spent_micro_usd: sim.confirmed,
            active_reserved_micro_usd: sim.reserved,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(10_000),
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(next_outcome, ReserveOutcome::SkipKeyLimitExhausted);
    }

    /// #6592 AC1: idempotent replay carries existing attempt status and NEVER grants a fresh
    /// transmit right or `KeyLimitVerdict::Fits` (especially for finished `settled`/`released`
    /// and `unknown` attempts). Only a fresh `Reserved` result holds the transmit right.
    #[test]
    fn replay_carries_existing_status_and_denies_transmit_right_for_finished_attempts() {
        let start = at_rfc3339("2026-12-01T00:00:00Z");
        let end = at_rfc3339("2027-01-01T00:00:00Z");
        let make_res = |outcome, attempt_status| ReserveAttemptResult {
            outcome,
            attempt_id: Some(Uuid::from_u128(0xdead_beef)),
            attempt_status,
            cost_state: AttemptCostState::Priced,
            pricing_version: Some("model_pricing:test@1".to_string()),
            period_tz: "UTC".to_string(),
            period_start: start,
            period_end: end,
            optional_limit_micro_usd: Some(10 * USD),
            max_reserved_micro_usd: Some(2 * USD),
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 2 * USD,
            unknown_reserved_micro_usd: 0,
            next_candidate_allowed: false,
        };

        // Positive control: fresh reservation holds transmit right and Fits.
        let fresh = make_res(ReserveOutcome::Reserved, Some(AttemptStatus::Reserved));
        assert!(fresh.has_transmit_right());
        assert!(fresh.outcome.has_transmit_right());
        assert!(fresh.outcome.is_reserved());
        assert_eq!(fresh.verdict(), KeyLimitVerdict::Fits);
        assert_eq!(fresh.transmit_right(), ReserveTransmitRight::Granted);

        // Negative controls: replay of every status carries that status, NEVER returns Fits,
        // NEVER grants transmit right, and NEVER opens the next candidate.
        assert!(!ReserveOutcome::IdempotentReplay.has_transmit_right());
        assert!(!ReserveOutcome::IdempotentReplay.is_reserved());
        assert_ne!(
            ReserveOutcome::IdempotentReplay.verdict(),
            KeyLimitVerdict::Fits
        );

        for (status, expected_reason) in [
            (AttemptStatus::Settled, ModelKeyStopReason::PermissionDenied),
            (
                AttemptStatus::Released,
                ModelKeyStopReason::PermissionDenied,
            ),
            (AttemptStatus::Unknown, ModelKeyStopReason::Unknown),
            (
                AttemptStatus::Reserved,
                ModelKeyStopReason::ActiveReservationHeld,
            ),
        ] {
            let replay = make_res(ReserveOutcome::IdempotentReplay, Some(status));
            assert_eq!(replay.attempt_status, Some(status));
            assert!(
                !replay.has_transmit_right(),
                "replay({status:?}) must not grant transmit right"
            );
            assert_ne!(
                replay.verdict(),
                KeyLimitVerdict::Fits,
                "replay({status:?}) must not yield Fits"
            );
            assert!(!replay.verdict().allows_next_candidate());
            assert_eq!(
                replay.verdict(),
                KeyLimitVerdict::Stop {
                    reason: expected_reason,
                    detail: CandidateDecisionDetail::IdempotentReplayNoTransmitRight,
                }
            );
            assert_eq!(
                replay.transmit_right(),
                ReserveTransmitRight::ReplayNoTransmitRight {
                    existing_status: status,
                }
            );
        }
    }

    /// #6592 AC4: stop reason names stay identical across all pre-call evaluators
    /// (`model_key_policy::evaluate_candidates`, `model_key_policy::judge_single_key_pre_call`,
    /// `model_key_ledger::evaluate_pre_call_reserve` -> `ReserveOutcome::verdict`, and
    /// `unknown::Stop::stop_reason`), including every mixed active+unknown reservation branch.
    #[test]
    fn stop_reason_names_match_across_policy_and_ledger_evaluators() {
        type ParityCase = (
            &'static str,
            i64,
            i64,
            i64,
            i64,
            Option<i64>,
            Option<&'static str>,
            bool,
        );
        let cases: &[ParityCase] = &[
            // (label, limit, confirmed, active, unknown, req_max, expected_stop_reason_str, allows_next)
            (
                "fits exact",
                10 * USD,
                8 * USD,
                0,
                0,
                Some(2 * USD),
                None,
                false,
            ),
            (
                "zero limit skips",
                0,
                0,
                0,
                0,
                Some(0),
                Some("key_limit_reached"),
                true,
            ),
            (
                "confirmed exhausted skips",
                10 * USD,
                10 * USD,
                0,
                0,
                Some(USD),
                Some("key_limit_reached"),
                true,
            ),
            (
                "single request exceeds remaining skips",
                10 * USD,
                8 * USD,
                0,
                0,
                Some(2_400_000),
                Some("key_limit_reached"),
                true,
            ),
            (
                "active reservation only blocks",
                10 * USD,
                6 * USD,
                3 * USD,
                0,
                Some(2 * USD),
                Some("active_reservation_held"),
                false,
            ),
            (
                "unknown reservation only blocks",
                10 * USD,
                6 * USD,
                0,
                3 * USD,
                Some(2 * USD),
                Some("unknown"),
                false,
            ),
            (
                "mixed active+unknown where active alone blocks and unknown alone fits",
                10 * USD,
                6 * USD,
                3 * USD,
                USD,
                Some(2 * USD),
                Some("active_reservation_held"),
                false,
            ),
            (
                "mixed active+unknown where fits without unknown",
                10 * USD,
                5 * USD,
                2 * USD,
                USD,
                Some(2_000_001),
                Some("unknown"),
                false,
            ),
            (
                "mixed active+unknown where both alone block",
                10 * USD,
                6 * USD,
                3 * USD,
                3 * USD,
                Some(2 * USD),
                Some("unknown"),
                false,
            ),
            (
                "missing pricing under cap stops",
                10 * USD,
                0,
                0,
                0,
                None,
                Some("budget_exceeded"),
                false,
            ),
        ];

        for &(label, limit, confirmed, active, unknown, req_max, want_reason, want_next) in cases {
            let (ledger_outcome, _, ledger_next) =
                evaluate_pre_call_reserve(&PreCallReserveCheckInput {
                    key_scope: KeyLimitScope::Team,
                    optional_limit: OptionalKeyLimit::Capped(limit),
                    confirmed_spent_micro_usd: confirmed,
                    active_reserved_micro_usd: active,
                    unknown_reserved_micro_usd: unknown,
                    estimated_max_cost_micro_usd: req_max,
                    task_budget: None,
                    workspace_cap: None,
                });
            let ledger_verdict = ledger_outcome.verdict();

            let mut cand = sample_candidate(key_ref(1), Some(limit));
            cand.confirmed_spent_micro_usd = confirmed;
            cand.active_reserved_micro_usd = active;
            cand.unknown_reserved_micro_usd = unknown;
            let (judge_verdict, judge_next) =
                judge_single_key_pre_call(&cand, req_max, None, None, 0);

            let eval = evaluate_candidates(&CandidateEvaluationInput {
                call_kind: ModelCallKind::LiveCall,
                workspace_id: ws_a(),
                caller_member_id: Some(human(1)),
                entitlement: SelectedEntitlement::TeamCredit {
                    limit_mode: TeamLimitMode::Free,
                    attribution: TeamCostAttribution::HumanMember {
                        member_id: human(1),
                    },
                },
                provider: "openai".to_string(),
                model: "gpt-5".to_string(),
                purpose: KeyUsagePurpose::TeamAgentReply,
                estimated_max_cost_micro_usd: req_max,
                workspace_monthly_cap: None,
                task_budget: None,
                member_quota: None,
                now_ms: 0,
                live_key_failover_enabled: false,
                candidates: vec![cand],
            });

            let ledger_reason = ledger_verdict.stop_reason().map(ModelKeyStopReason::as_str);
            let judge_reason = judge_verdict.stop_reason().map(ModelKeyStopReason::as_str);
            let eval_reason = eval.stop_reason.map(ModelKeyStopReason::as_str);

            assert_eq!(ledger_reason, want_reason, "{label}: ledger reason");
            assert_eq!(judge_reason, want_reason, "{label}: judge reason");
            assert_eq!(
                eval_reason, want_reason,
                "{label}: evaluate_candidates reason"
            );
            assert_eq!(ledger_verdict, judge_verdict, "{label}: verdict parity");
            assert_eq!(ledger_next, usize::from(want_next), "{label}: ledger next");
            assert_eq!(judge_next, usize::from(want_next), "{label}: judge next");
        }

        // Team key with unlimited optional limit and missing pricing stops consistently.
        let unlim_team = sample_candidate(key_ref(2), None);
        let (j_unlim, j_unlim_next) = judge_single_key_pre_call(&unlim_team, None, None, None, 0);
        let (l_unlim, _, l_unlim_next) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Unlimited,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: None,
            task_budget: None,
            workspace_cap: None,
        });
        assert_eq!(j_unlim, l_unlim.verdict());
        assert_eq!(
            j_unlim.stop_reason().map(ModelKeyStopReason::as_str),
            Some("budget_exceeded")
        );
        assert_eq!((j_unlim_next, l_unlim_next), (0, 0));

        // Unknown-history stops map to the same canonical `"unknown"` reason.
        for stop in [
            unknown::Stop::Cooldown,
            unknown::Stop::ConfirmationRequired,
            unknown::Stop::StoppedRun,
        ] {
            assert_eq!(stop.stop_reason().as_str(), "unknown");
        }
    }

    /// AC10 static source guard: production half of `model_key_ledger.rs` never touches secrets,
    /// ciphertexts, fingerprints, or outbound HTTP.
    #[test]
    fn ac10_static_source_guard_forbids_secrets_and_fingerprints_in_ledger_module() {
        let src = include_str!("model_key_ledger.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("production half");
        assert!(src.contains("pub async fn reserve_model_key_attempt_in_worker_tx("));
        assert!(src.contains("pub async fn settle_model_key_attempt_in_worker_tx("));
        assert!(src.contains("pub async fn mark_unknown_model_key_attempt_in_worker_tx("));
        assert!(src.contains("pub async fn read_model_key_unknown_state_in_worker_tx("));
        assert!(src.contains("pub async fn record_unknown_shortfall_alert_in_worker_tx("));
        assert!(src.contains("pub async fn list_model_key_unknown_holds_and_alerts_in_tx("));
        assert!(src.contains("pub async fn confirm_model_key_unknown_hold_with_audit_in_tx("));
        assert!(src.contains("pub async fn set_model_key_limit_with_audit_in_tx("));
        assert!(src.contains("pub async fn read_workspace_monthly_cap_in_tx("));
        assert!(src.contains("pub async fn set_workspace_monthly_cap_with_audit_in_tx("));
        assert_eq!(
            MarkUnknownOutcome::parse("marked_unknown"),
            Some(MarkUnknownOutcome::MarkedUnknown)
        );
        assert_eq!(
            MarkUnknownOutcome::parse("already_unknown"),
            Some(MarkUnknownOutcome::AlreadyUnknown)
        );
        assert_eq!(MarkUnknownOutcome::parse("other"), None);
        for forbidden in [
            "bearer_ciphertext",
            "open_bearer",
            "seal_bearer",
            "key_fingerprint",
            "remainingBalance",
            "actualBalance",
            "providerBalance",
            "reqwest",
        ] {
            assert!(
                !src.contains(forbidden),
                "model_key_ledger.rs production code must not contain `{forbidden}`"
            );
        }
    }

    #[test]
    fn workspace_monthly_cap_auth_allows_only_same_ws_owner_or_admin_and_audits_before_after() {
        let a = ws_a();
        let b = ws_b();
        let member_id = Uuid::from_u128(0x9001);
        let mk = |is_human, full, p_ws, role, install_op| LimitWriteActor {
            is_human,
            has_full_person_session: full,
            principal_workspace_id: p_ws,
            actor_member_id: member_id,
            workspace_role: role,
            is_installation_operator: install_op,
        };

        assert_eq!(
            authorize_workspace_monthly_cap_access(
                &mk(true, true, a, Some(WorkspaceRole::Owner), false),
                a
            ),
            Ok(())
        );
        assert_eq!(
            authorize_workspace_monthly_cap_access(
                &mk(true, true, a, Some(WorkspaceRole::Admin), false),
                a
            ),
            Ok(())
        );
        // Four negative controls + install-operator non-elevation.
        assert_eq!(
            authorize_workspace_monthly_cap_access(
                &mk(true, true, a, Some(WorkspaceRole::Member), true),
                a
            ),
            Err(LimitWriteDenied::WorkspaceAdminRequired)
        );
        assert_eq!(
            authorize_workspace_monthly_cap_access(
                &mk(true, true, a, Some(WorkspaceRole::Guest), false),
                a
            ),
            Err(LimitWriteDenied::WorkspaceAdminRequired)
        );
        assert_eq!(
            authorize_workspace_monthly_cap_access(
                &mk(false, true, a, Some(WorkspaceRole::Admin), false),
                a
            ),
            Err(LimitWriteDenied::HumanFullSessionRequired)
        );
        assert_eq!(
            authorize_workspace_monthly_cap_access(
                &mk(true, false, a, Some(WorkspaceRole::Owner), false),
                a
            ),
            Err(LimitWriteDenied::HumanFullSessionRequired)
        );
        assert_eq!(
            authorize_workspace_monthly_cap_access(
                &mk(true, true, b, Some(WorkspaceRole::Admin), true),
                a
            ),
            Err(LimitWriteDenied::WorkspaceMismatch)
        );

        let ts = Utc.with_ymd_and_hms(2026, 12, 20, 4, 0, 0).unwrap();
        let audit = build_workspace_monthly_cap_audit(
            a,
            member_id,
            None,
            ts,
            OptionalKeyLimit::Unlimited,
            OptionalKeyLimit::Capped(10 * USD),
        );
        assert_eq!(audit.action, WORKSPACE_MODEL_KEY_MONTHLY_CAP_AUDIT_ACTION);
        assert_eq!(audit.actor_member_id, Some(member_id));
        assert_eq!(audit.target_type.as_deref(), Some("workspace"));
        assert_eq!(audit.target_id, Some(a));
        assert_eq!(audit.detail["changed_at_ms"], ts.timestamp_millis());
        assert!(audit.detail["before_monthly_cap_micro_usd"].is_null());
        assert_eq!(audit.detail["after_monthly_cap_micro_usd"], 10 * USD);
    }

    #[test]
    fn unknown_hold_confirm_auth_matches_r77_matrix_for_team_and_personal_keys() {
        let a = ws_a();
        let b = ws_b();
        let owner_id = human(1);
        let other_id = human(2);
        let mk = |is_human, full, p_ws, actor_id, role, install_op| LimitWriteActor {
            is_human,
            has_full_person_session: full,
            principal_workspace_id: p_ws,
            actor_member_id: actor_id,
            workspace_role: role,
            is_installation_operator: install_op,
        };

        // Team key hold: ONLY active human Owner/Admin in same workspace.
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Owner), false),
                a,
                KeyLimitScope::Team,
                None,
                None,
            ),
            Ok(())
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Admin), false),
                a,
                KeyLimitScope::Team,
                None,
                None,
            ),
            Ok(())
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Member), true),
                a,
                KeyLimitScope::Team,
                None,
                None,
            ),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Guest), false),
                a,
                KeyLimitScope::Team,
                None,
                None,
            ),
            Err(LimitWriteDenied::ActiveMemberRequired)
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(false, true, a, other_id, Some(WorkspaceRole::Admin), false),
                a,
                KeyLimitScope::Team,
                None,
                None,
            ),
            Err(LimitWriteDenied::HumanFullSessionRequired)
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, false, a, other_id, Some(WorkspaceRole::Owner), false),
                a,
                KeyLimitScope::Team,
                None,
                None,
            ),
            Err(LimitWriteDenied::HumanFullSessionRequired)
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, b, other_id, Some(WorkspaceRole::Owner), true),
                a,
                KeyLimitScope::Team,
                None,
                None,
            ),
            Err(LimitWriteDenied::WorkspaceMismatch)
        );

        // Personal key hold: ONLY the active non-guest human key owner (NOT workspace owner/admin).
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, owner_id, Some(WorkspaceRole::Member), false),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
                Some(owner_id),
            ),
            Ok(())
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Owner), true),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
                Some(owner_id),
            ),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Admin), false),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
                Some(owner_id),
            ),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, owner_id, Some(WorkspaceRole::Guest), false),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
                Some(owner_id),
            ),
            Err(LimitWriteDenied::ActiveMemberRequired)
        );
        assert_eq!(
            authorize_unknown_hold_confirm(
                &mk(true, true, a, owner_id, Some(WorkspaceRole::Member), false),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
                None,
            ),
            Err(LimitWriteDenied::KeyNotAccessible)
        );

        // Parsers & confirm audit entry.
        assert_eq!(
            ShortfallAlertOutcome::parse("recorded"),
            Some(ShortfallAlertOutcome::Recorded)
        );
        assert_eq!(
            ShortfallAlertOutcome::parse("already_recorded"),
            Some(ShortfallAlertOutcome::AlreadyRecorded)
        );
        assert_eq!(ShortfallAlertOutcome::parse("x"), None);
        assert_eq!(
            ModelKeyUnknownAlertReason::parse("unknown_threshold_hold"),
            Some(ModelKeyUnknownAlertReason::UnknownThresholdHold)
        );
        assert_eq!(
            ModelKeyUnknownAlertReason::parse("unknown_reservation_shortfall"),
            Some(ModelKeyUnknownAlertReason::UnknownReservationShortfall)
        );
        assert_eq!(
            ModelKeyUnknownAlertAudience::parse("workspace_admins"),
            Some(ModelKeyUnknownAlertAudience::WorkspaceAdmins)
        );
        assert_eq!(
            ModelKeyUnknownAlertAudience::parse("key_owner"),
            Some(ModelKeyUnknownAlertAudience::KeyOwner)
        );

        let ts = Utc.with_ymd_and_hms(2026, 12, 20, 6, 0, 0).unwrap();
        let hold = ModelKeyUnknownHoldRecord {
            id: Uuid::from_u128(0x5001),
            workspace_id: a,
            key_ref_id: key_ref(1),
            key_scope: KeyLimitScope::Team,
            owner_member_id: None,
            requester_member_id: Some(owner_id),
            trigger_attempt_id: Uuid::from_u128(0x5002),
            held_at: ts,
            confirmed_at: Some(ts),
            confirmed_by: Some(other_id),
        };
        let audit = build_unknown_hold_confirm_audit(&hold, other_id, None, ts);
        assert_eq!(audit.action, MODEL_KEY_UNKNOWN_HOLD_CONFIRM_AUDIT_ACTION);
        assert_eq!(audit.actor_member_id, Some(other_id));
        assert_eq!(audit.target_type.as_deref(), Some("model_key_unknown_hold"));
        assert_eq!(audit.target_id, Some(hold.id));
        assert_eq!(audit.detail["key_scope"], "team");
        assert_eq!(audit.detail["confirmed_at_ms"], ts.timestamp_millis());
    }

    #[test]
    fn unknown_attempt_close_auth_and_evidence_validation_match_r77_and_sql_contract() {
        let a = ws_a();
        let b = ws_b();
        let owner_id = human(1);
        let other_id = human(2);
        let mk = |is_human, full, p_ws, actor_id, role, install_op| LimitWriteActor {
            is_human,
            has_full_person_session: full,
            principal_workspace_id: p_ws,
            actor_member_id: actor_id,
            workspace_role: role,
            is_installation_operator: install_op,
        };

        // Team key unknown attempt: ONLY active human Owner/Admin in same workspace.
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Owner), false),
                a,
                KeyLimitScope::Team,
                None,
            ),
            Ok(())
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Admin), false),
                a,
                KeyLimitScope::Team,
                None,
            ),
            Ok(())
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Member), true),
                a,
                KeyLimitScope::Team,
                None,
            ),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Guest), true),
                a,
                KeyLimitScope::Team,
                None,
            ),
            Err(LimitWriteDenied::ActiveMemberRequired)
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(false, true, a, other_id, Some(WorkspaceRole::Owner), false),
                a,
                KeyLimitScope::Team,
                None,
            ),
            Err(LimitWriteDenied::HumanFullSessionRequired)
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, false, a, other_id, Some(WorkspaceRole::Owner), false),
                a,
                KeyLimitScope::Team,
                None,
            ),
            Err(LimitWriteDenied::HumanFullSessionRequired)
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, b, other_id, Some(WorkspaceRole::Owner), true),
                a,
                KeyLimitScope::Team,
                None,
            ),
            Err(LimitWriteDenied::WorkspaceMismatch)
        );

        // Personal key unknown attempt: ONLY active non-guest human key owner (NOT ws owner/admin).
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, owner_id, Some(WorkspaceRole::Member), false),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
            ),
            Ok(())
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Owner), true),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
            ),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, other_id, Some(WorkspaceRole::Admin), false),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
            ),
            Err(LimitWriteDenied::KeyNotAccessible)
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, owner_id, Some(WorkspaceRole::Guest), false),
                a,
                KeyLimitScope::Personal,
                Some(owner_id),
            ),
            Err(LimitWriteDenied::ActiveMemberRequired)
        );
        assert_eq!(
            authorize_unknown_attempt_close(
                &mk(true, true, a, owner_id, Some(WorkspaceRole::Member), false),
                a,
                KeyLimitScope::Personal,
                None,
            ),
            Err(LimitWriteDenied::KeyNotAccessible)
        );

        // Evidence validation mirrors `model_key_ledger_close_unknown` (#7252).
        assert_eq!(
            UnknownAttemptCloseEvidence::parse("billed"),
            Some(UnknownAttemptCloseEvidence::Billed)
        );
        assert_eq!(
            UnknownAttemptCloseEvidence::parse("not_billed"),
            Some(UnknownAttemptCloseEvidence::NotBilled)
        );
        assert_eq!(UnknownAttemptCloseEvidence::parse(" billed "), None);
        assert_eq!(
            CloseUnknownAttemptOutcome::parse("closed"),
            Some(CloseUnknownAttemptOutcome::Closed)
        );
        assert_eq!(
            CloseUnknownAttemptOutcome::parse("already_closed"),
            Some(CloseUnknownAttemptOutcome::AlreadyClosed)
        );
        assert_eq!(CloseUnknownAttemptOutcome::parse("other"), None);

        assert!(CloseUnknownAttemptInput::new(
            UnknownAttemptCloseEvidence::Billed,
            "inv-2026.12_01:req#42/a",
            Some(0),
        )
        .is_ok());
        assert!(CloseUnknownAttemptInput::new(
            UnknownAttemptCloseEvidence::Billed,
            "r".repeat(200),
            Some(MAX_KEY_LIMIT_MICRO_USD),
        )
        .is_ok());
        assert!(CloseUnknownAttemptInput::new(
            UnknownAttemptCloseEvidence::NotBilled,
            "usage-ref#1",
            None,
        )
        .is_ok());

        for bad_ref in ["", "has space", "inv?1", "한글", &"a".repeat(201)] {
            assert_eq!(
                CloseUnknownAttemptInput::new(
                    UnknownAttemptCloseEvidence::NotBilled,
                    bad_ref,
                    None,
                ),
                Err(CloseUnknownAttemptInvalid::InvalidEvidenceRef),
                "bad_ref={bad_ref:?}"
            );
        }
        assert_eq!(
            CloseUnknownAttemptInput::new(UnknownAttemptCloseEvidence::Billed, "inv-1", None),
            Err(CloseUnknownAttemptInvalid::InvalidActualCost)
        );
        assert_eq!(
            CloseUnknownAttemptInput::new(UnknownAttemptCloseEvidence::Billed, "inv-1", Some(-1)),
            Err(CloseUnknownAttemptInvalid::InvalidActualCost)
        );
        assert_eq!(
            CloseUnknownAttemptInput::new(
                UnknownAttemptCloseEvidence::Billed,
                "inv-1",
                Some(MAX_KEY_LIMIT_MICRO_USD + 1),
            ),
            Err(CloseUnknownAttemptInvalid::InvalidActualCost)
        );
        assert_eq!(
            CloseUnknownAttemptInput::new(
                UnknownAttemptCloseEvidence::NotBilled,
                "usage-1",
                Some(0),
            ),
            Err(CloseUnknownAttemptInvalid::InvalidActualCost)
        );
    }

    #[test]
    fn workspace_monthly_cap_crossing_matches_confirmed_boundaries_and_rejects_noise() {
        use AttemptCostState::{Priced, UnknownUnpriced};
        use OptionalKeyLimit::{Capped, Unlimited};
        use SettleOutcome::{AlreadySettled, DuplicateSettlementKey, Settled};
        let p0 = Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap();
        let (p1, p2) = (
            p0 + chrono::Duration::days(31),
            p0 + chrono::Duration::days(62),
        );
        let (t0, t1) = (
            p0 + chrono::Duration::days(19),
            p0 + chrono::Duration::days(20),
        );
        let (wa, wb, cap10) = (ws_a(), ws_b(), Capped(10 * USD));
        let snap = |ws, s, e, c, a, u, now| WorkspaceBudgetTotalsSnapshot {
            workspace_id: ws,
            period_start: s,
            period_end: e,
            totals: WorkerKeyBudgetTotals {
                ws_confirmed_spent_micro_usd: c,
                ws_active_reserved_micro_usd: a,
                ws_unknown_reserved_micro_usd: u,
                task_confirmed_spent_micro_usd: 0,
                task_active_reserved_micro_usd: 0,
                task_unknown_reserved_micro_usd: 0,
                server_now: now,
            },
        };
        let mk_s = |outcome, cost_state, actual| SettleAttemptResult {
            outcome,
            attempt_id: Uuid::from_u128(0x7943),
            cost_state,
            period_start: p0,
            period_end: p1,
            max_reserved_micro_usd: Some(2 * USD),
            actual_cost_micro_usd: actual,
            overage_micro_usd: 0,
            confirmed_spent_micro_usd: 6 * USD,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
        };
        let b8 = snap(wa, p0, p1, 8 * USD, 2 * USD, 0, t0);
        let a9 = snap(wa, p0, p1, 9 * USD, 0, 0, t1);
        let a10 = snap(wa, p0, p1, 10 * USD, 0, 0, t1);
        let a11 = snap(wa, p0, p1, 11 * USD, 0, 0, t1);
        let b8_u2 = snap(wa, p0, p1, 8 * USD, 0, 2 * USD, t0);
        let a9_u2 = snap(wa, p0, p1, 9 * USD, 0, 2 * USD, t1);
        let b8_u3 = snap(wa, p0, p1, 8 * USD, 2 * USD, 3 * USD, t0);
        let a10_u3 = snap(wa, p0, p1, 10 * USD, 0, 3 * USD, t1);
        let a10_wsb = snap(wb, p0, p1, 10 * USD, 0, 0, t1);
        let a10_next = snap(wa, p1, p2, 10 * USD, 0, 0, p1);
        let a10_roll = snap(wa, p0, p1, 10 * USD, 0, 0, p1);
        let b8_late = snap(wa, p0, p1, 8 * USD, 2 * USD, 0, t1);
        let a10_early = snap(wa, p0, p1, 10 * USD, 0, 0, t0);
        let b8_nil = snap(Uuid::nil(), p0, p1, 8 * USD, 2 * USD, 0, t0);
        let a10_nil = snap(Uuid::nil(), p0, p1, 10 * USD, 0, 0, t1);
        let s1 = mk_s(Settled, Priced, Some(USD));
        let s2 = mk_s(Settled, Priced, Some(2 * USD));
        let s3 = mk_s(Settled, Priced, Some(3 * USD));
        let s0 = mk_s(Settled, Priced, Some(0));
        let s_rep = mk_s(AlreadySettled, Priced, Some(2 * USD));
        let s_dup = mk_s(DuplicateSettlementKey, Priced, Some(2 * USD));
        let s_unp = mk_s(Settled, UnknownUnpriced, None);
        let eval = evaluate_workspace_monthly_cap_crossing;
        let hit10 = eval(cap10, &b8, &a10, Some((wa, &s2))).expect("8->10");
        assert_eq!(hit10.before_confirmed_spent_micro_usd, 8 * USD);
        assert_eq!(hit10.after_confirmed_spent_micro_usd, 10 * USD);
        assert_eq!(hit10.settled_actual_cost_micro_usd, 2 * USD);
        assert_eq!(eval(cap10, &b8, &a10, Some((wa, &s2))), Some(hit10));
        let hit11 = eval(cap10, &b8, &a11, Some((wa, &s3))).expect("8->11");
        assert_eq!(hit11.after_confirmed_spent_micro_usd, 11 * USD);
        assert!(eval(cap10, &b8_u3, &a10_u3, Some((wa, &s2))).is_some());
        for (label, cap, before, after, s) in [
            ("reserve only", cap10, &b8, &b8, None),
            ("ends at 9", cap10, &b8, &a9, Some((wa, &s1))),
            ("zero actual", cap10, &b8, &a10, Some((wa, &s0))),
            ("replay", cap10, &b8, &a10, Some((wa, &s_rep))),
            ("dup key", cap10, &b8, &a10, Some((wa, &s_dup))),
            ("unpriced", cap10, &b8, &a10, Some((wa, &s_unp))),
            ("already 10->11", cap10, &a10, &a11, Some((wa, &s1))),
            ("unknown+confirmed", cap10, &b8_u2, &a9_u2, Some((wa, &s1))),
            ("unlimited", Unlimited, &b8, &a10, Some((wa, &s2))),
            ("zero cap", Capped(0), &b8, &a10, Some((wa, &s2))),
            ("nil ws", cap10, &b8_nil, &a10_nil, Some((Uuid::nil(), &s2))),
            ("mixed after ws", cap10, &b8, &a10_wsb, Some((wa, &s2))),
            ("mixed settle ws", cap10, &b8, &a10, Some((wb, &s2))),
            ("mixed month", cap10, &b8, &a10_next, Some((wa, &s2))),
            ("rolled server_now", cap10, &b8, &a10_roll, Some((wa, &s2))),
            ("reversed ts", cap10, &b8_late, &a10_early, Some((wa, &s2))),
            ("actual > delta", cap10, &b8, &a10, Some((wa, &s3))),
        ] {
            assert_eq!(eval(cap, before, after, s), None, "{label}");
        }
    }
}
