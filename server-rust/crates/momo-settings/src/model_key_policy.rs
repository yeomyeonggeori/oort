//! Live model call key candidate ordering and stop-reason policy (아16, #6469).
//!
//! Ground truth:
//! * ADR-0135 증보 (2026-12-02) D1 · D2 · 「아16 · 후보와 사유」
//! * ADR-0228 D3 · 「아16 · 후보」
//! * ADR-0147 증보 (2026-12-02) D1 · D2 (전송 전 비교 표)
//!
//! ## Boundary with [`crate::chain`]
//!
//! [`crate::chain`] owns **diagnostic connection probes** (ADR-0135 original D1).
//! A diagnostic probe failure — even `provider_no_credit`, `provider_unreachable`,
//! `provider_rate_limited`, or 5xx — must never be read as live key exhaustion and
//! must never increment live transmission or success counters.
//!
//! This module owns the **live-call** candidate order and the closed nine-reason
//! stop/failover split. Actual outbound failover transmission and ledger reservation
//! are wired in the worker (아17 · 로18); the live failover switch defaults to **off**.
//!
//! ## Secret / fingerprint invariant
//!
//! No type in this module holds raw API key material, sealed ciphertexts, or key
//! fingerprints. Candidates are identified solely by `key_id: Uuid`.

use std::collections::HashSet;
use std::fmt;

use uuid::Uuid;

use crate::model_key_ledger::MAX_KEY_LIMIT_MICRO_USD;

/// Maximum enabled fallback keys behind the single primary team key (ADR-0135 D1, ADR-0228 D3).
pub const MAX_TEAM_FALLBACK_KEYS: usize = 8;

/// Maximum alternate-key outbound transmissions allowed per job after the first send attempt
/// (ADR-0135 증보 불변식 2 · 아17 #7443).
pub const MAX_ALTERNATE_KEY_TRANSMISSIONS_PER_JOB: usize = 1;

/// Cooldown window after an unknown-outcome attempt for `(workspace, requester, key)`
/// (ADR-0147 증보 D2 #4: 15 minutes).
pub const UNKNOWN_COOLDOWN_MS: i64 = 15 * 60 * 1000;

/// Number of unresolved unknown attempts that triggers manual confirmation hold for
/// `(workspace, requester, key)` (ADR-0147 증보 D2 #5: 4 attempts).
pub const UNKNOWN_CONFIRMATION_HOLD_THRESHOLD: u32 = 4;

/// Environment switch for live-reply key failover (defaults to `false`; only an exact
/// `"true"` opens it). Actual transmission switching lands in 아17.
pub const LIVE_KEY_FAILOVER_ENV: &str = "OORT_LIVE_KEY_FAILOVER_ENABLED";

/// Parse the live key failover switch. Defaults to `false`; only `"true"` (trimmed) enables it.
pub fn live_key_failover_switch_on(raw: Option<&str>) -> bool {
    raw.map(str::trim) == Some("true")
}

/// Installation-level switch gating workspace team key execution and issuance
/// (ADR-0228 「상한과 끄는 값」 · 발1 #7794). Defaults to `false`; opens only on exact `"true"`.
///
/// When OFF:
/// * Workspaces that registered workspace team keys produce 0 transmissions and NEVER fall back
///   to installation team keys.
/// * Workspaces with NO workspace team keys continue using installation team keys unchanged.
pub const MODEL_KEY_ISSUANCE_ENV: &str = "OORT_MODEL_KEY_ISSUANCE_ENABLED";

/// Parse the workspace team key / issuance switch. Defaults to `false`; only `"true"` (trimmed)
/// enables it.
pub fn model_key_issuance_switch_on(raw: Option<&str>) -> bool {
    raw.map(str::trim) == Some("true")
}

/// Separates live reply/work calls from diagnostic connection probes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModelCallKind {
    /// Actual model call for a reply or background job.
    LiveCall,
    /// Read-only diagnostic connection probe (`POST /v1/provider/link/test`).
    DiagnosticProbe,
}

/// Separate accounting counters proving that diagnostic probes never count as live
/// transmissions or live successes.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct CallKindCounters {
    pub live_transmissions: u64,
    pub live_successes: u64,
    pub diagnostic_probes: u64,
}

impl CallKindCounters {
    /// Record one completed call attempt under its kind.
    ///
    /// A [`ModelCallKind::DiagnosticProbe`] increments only `diagnostic_probes` —
    /// `live_transmissions` and `live_successes` remain untouched.
    pub fn record(&mut self, kind: ModelCallKind, succeeded: bool) {
        match kind {
            ModelCallKind::LiveCall => {
                self.live_transmissions = self.live_transmissions.saturating_add(1);
                if succeeded {
                    self.live_successes = self.live_successes.saturating_add(1);
                }
            }
            ModelCallKind::DiagnosticProbe => {
                self.diagnostic_probes = self.diagnostic_probes.saturating_add(1);
            }
        }
    }
}

/// Effect of a diagnostic probe outcome on live-call key exhaustion state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiagnosticProbeEffect {
    /// Diagnostic only: never marks a live key exhausted and never opens a failover candidate.
    DiagnosticOnlyNeverExhaustsLiveKey,
}

/// Explicitly classify a diagnostic probe reason as having zero effect on live-call key
/// exhaustion or failover (ADR-0135 증보: 연결 확인의 장애를 키 소진으로 읽지 않는다).
pub fn classify_diagnostic_probe_effect(_probe_reason: Option<&str>) -> DiagnosticProbeEffect {
    DiagnosticProbeEffect::DiagnosticOnlyNeverExhaustsLiveKey
}

/// The three switchable purposes per team key (ADR-0147 증보 D1, ADR-0228 D3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum KeyUsagePurpose {
    /// 팀 에이전트 답
    TeamAgentReply,
    /// 저절로 도는 일 (채널 요약 · 팀 기억 정리 · 환영 인사 등)
    AutomatedWork,
    /// 음성 받아쓰기
    VoiceTranscription,
}

impl KeyUsagePurpose {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TeamAgentReply => "team_agent_reply",
            Self::AutomatedWork => "automated_work",
            Self::VoiceTranscription => "voice_transcription",
        }
    }
}

/// Per-key purpose enablement flags. All three default to enabled (`true`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyUsageFlags {
    pub team_agent_reply: bool,
    pub automated_work: bool,
    pub voice_transcription: bool,
}

impl Default for KeyUsageFlags {
    fn default() -> Self {
        Self {
            team_agent_reply: true,
            automated_work: true,
            voice_transcription: true,
        }
    }
}

impl KeyUsageFlags {
    pub fn allows(self, purpose: KeyUsagePurpose) -> bool {
        match purpose {
            KeyUsagePurpose::TeamAgentReply => self.team_agent_reply,
            KeyUsagePurpose::AutomatedWork => self.automated_work,
            KeyUsagePurpose::VoiceTranscription => self.voice_transcription,
        }
    }
}

/// Billing organization attached to a key (ADR-0135 증보 불변식 3, ADR-0147 증보 D1).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum BillingOrg {
    /// Confirmed billing organization identifier (normalized lowercase, non-empty).
    Known(String),
    /// Unknown relationship — displayed as 「확인 필요」 and never eligible for
    /// balance-exhausted failover.
    Unknown,
}

impl BillingOrg {
    /// Normalize an optional raw billing org string. Empty/whitespace becomes [`Self::Unknown`].
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            Some(org) => Self::Known(org.to_ascii_lowercase()),
            None => Self::Unknown,
        }
    }

    pub fn needs_confirmation(&self) -> bool {
        matches!(self, Self::Unknown)
    }

    pub fn status_code(&self) -> &'static str {
        match self {
            Self::Known(_) => "known",
            Self::Unknown => "needs_confirmation",
        }
    }

    /// Returns `true` **only** when both organizations are known and confirmed distinct.
    ///
    /// Same organization or either side [`Self::Unknown`] returns `false`.
    pub fn is_confirmed_different_from(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Known(a), Self::Known(b)) => a != b,
            _ => false,
        }
    }
}

/// One key's reported remaining balance paired with its billing organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgBalanceEntry {
    pub key_id: Uuid,
    pub billing_org: BillingOrg,
    pub remaining_micro_usd: Option<i64>,
}

/// Deduplicated balance summary across billing organizations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OrgBalanceSummary {
    /// Sum of remaining balances counting each known billing organization at most once.
    pub confirmed_total_micro_usd: i64,
    /// Distinct known organizations counted in `confirmed_total_micro_usd`.
    pub counted_orgs: usize,
    /// Number of additional keys sharing an already-counted organization (not double-counted).
    pub shared_org_duplicates_skipped: usize,
    /// Number of keys whose billing organization relationship is unknown (「확인 필요」).
    pub needs_confirmation_count: usize,
}

/// Sum remaining balances while counting each known billing organization only once.
/// Keys with [`BillingOrg::Unknown`] are never summed and are tallied under
/// `needs_confirmation_count`.
pub fn summarize_org_balances(entries: &[OrgBalanceEntry]) -> OrgBalanceSummary {
    let mut seen_orgs: HashSet<&str> = HashSet::new();
    let mut total: i128 = 0;
    let mut counted_orgs = 0usize;
    let mut shared_org_duplicates_skipped = 0usize;
    let mut needs_confirmation_count = 0usize;

    for entry in entries {
        match &entry.billing_org {
            BillingOrg::Unknown => {
                needs_confirmation_count += 1;
            }
            BillingOrg::Known(org) => {
                if !seen_orgs.insert(org.as_str()) {
                    shared_org_duplicates_skipped += 1;
                    continue;
                }
                counted_orgs += 1;
                if let Some(remaining) = entry.remaining_micro_usd {
                    total += i128::from(remaining.max(0));
                }
            }
        }
    }

    OrgBalanceSummary {
        confirmed_total_micro_usd: total.clamp(0, i128::from(i64::MAX)) as i64,
        counted_orgs,
        shared_org_duplicates_skipped,
        needs_confirmation_count,
    }
}

/// Closed stop/failover reason set for live-call key evaluation (ADR-0135 증보 D2 · 아16, #6475).
///
/// * Pre-send candidate evaluation ([`evaluate_candidates`]): only [`Self::KeyLimitReached`]
///   opens the next candidate.
/// * Post-attempt failure evaluation ([`evaluate_after_attempt_failure`]): only
///   [`Self::PreExecutionInsufficientBalance`] opens the next candidate — post-send errors
///   never reopen failover as [`Self::KeyLimitReached`].
/// * [`Self::ActiveReservationHeld`] and [`Self::Unknown`] are distinct stop reasons so
///   callers, UI, and notifications never misreport a normal in-flight reservation shortfall
///   as an unconfirmed/unknown amount hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModelKeyStopReason {
    /// 키 한도 도달 (끝난 쓰임 >= 선택 한도, 또는 이번 최대액만 남은 한도 초과)
    KeyLimitReached,
    /// 처리 전 잔액 없음 (한도 없는 후보의 처리·청구 전 잔액 부족 거절)
    PreExecutionInsufficientBalance,
    /// 정상 예약으로 모자람 (끝난 쓰임만 빼면 들어가지만 정상 진행 중 예약 때문에 부족; 불명 아님)
    ActiveReservationHeld,
    /// 불명 / 확인되지 않은 금액 (보낸 뒤 무응답·시간 초과·처리 여부 불명, 확인되지 않은 금액 묶임, 15분 쉼, 불명 4건 정지)
    Unknown,
    /// 부분 출력 (일부 출력·도구 실행 등 처리 흔적)
    PartialOutput,
    /// 권한 거부 (401/403 인증·권한 거부, 회수·중지, 고정/종전 부재)
    PermissionDenied,
    /// 지연 (5xx, 속도 제한 429, 지연·과부하 오류)
    LatencyOrRateLimit,
    /// 사람 한도 (「사람별 한도」에서 발급 키 회수·부재·사람 월 한도 도달)
    MemberLimitReached,
    /// 예산 부족 (작업 예산·공간 월 상한 도달, 단가/최대액 불명, 비용 주체 불명)
    BudgetExceeded,
}

impl ModelKeyStopReason {
    /// Exhaustive list of all closed stop reasons.
    pub const ALL: [ModelKeyStopReason; 9] = [
        Self::KeyLimitReached,
        Self::PreExecutionInsufficientBalance,
        Self::ActiveReservationHeld,
        Self::Unknown,
        Self::PartialOutput,
        Self::PermissionDenied,
        Self::LatencyOrRateLimit,
        Self::MemberLimitReached,
        Self::BudgetExceeded,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::KeyLimitReached => "key_limit_reached",
            Self::PreExecutionInsufficientBalance => "pre_execution_insufficient_balance",
            Self::ActiveReservationHeld => "active_reservation_held",
            Self::Unknown => "unknown",
            Self::PartialOutput => "partial_output",
            Self::PermissionDenied => "permission_denied",
            Self::LatencyOrRateLimit => "latency_or_rate_limit",
            Self::MemberLimitReached => "member_limit_reached",
            Self::BudgetExceeded => "budget_exceeded",
        }
    }

    /// Test-only union of [`Self::allows_next_candidate_before_send`] and
    /// [`Self::allows_next_candidate_after_send`]. Narrowed to test builds so production code
    /// can never accidentally open post-send failover on a pre-send-only reason (#7443).
    #[cfg(any(test, feature = "test-support"))]
    pub fn allows_next_candidate(self) -> bool {
        self.allows_next_candidate_before_send() || self.allows_next_candidate_after_send()
    }

    /// Whether this reason may skip to a next candidate **before** sending a request.
    ///
    /// Strictly `true` only for [`Self::KeyLimitReached`].
    pub fn allows_next_candidate_before_send(self) -> bool {
        matches!(self, Self::KeyLimitReached)
    }

    /// Whether this reason may evaluate a next candidate **after** a send attempt fails.
    ///
    /// Strictly `true` only for [`Self::PreExecutionInsufficientBalance`]. Post-send errors
    /// never open a next candidate via [`Self::KeyLimitReached`] (ADR-0147 증보 D2, #6475).
    pub fn allows_next_candidate_after_send(self) -> bool {
        matches!(self, Self::PreExecutionInsufficientBalance)
    }
}

impl fmt::Display for ModelKeyStopReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Live-call failure fact produced by the worker or pre-call evaluator, containing no
/// provider body text, key material, or fingerprint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LiveCallFailure {
    KeyLimitReached,
    PreExecutionInsufficientBalance,
    UnknownAfterSend,
    PartialOutput,
    PermissionDenied,
    LatencyOrRateLimit,
    MemberLimitReached,
    BudgetExceeded,
}

/// Map a live-call failure fact to the closed nine-reason enum.
pub fn classify_live_call_failure(failure: LiveCallFailure) -> ModelKeyStopReason {
    match failure {
        LiveCallFailure::KeyLimitReached => ModelKeyStopReason::KeyLimitReached,
        LiveCallFailure::PreExecutionInsufficientBalance => {
            ModelKeyStopReason::PreExecutionInsufficientBalance
        }
        LiveCallFailure::UnknownAfterSend => ModelKeyStopReason::Unknown,
        LiveCallFailure::PartialOutput => ModelKeyStopReason::PartialOutput,
        LiveCallFailure::PermissionDenied => ModelKeyStopReason::PermissionDenied,
        LiveCallFailure::LatencyOrRateLimit => ModelKeyStopReason::LatencyOrRateLimit,
        LiveCallFailure::MemberLimitReached => ModelKeyStopReason::MemberLimitReached,
        LiveCallFailure::BudgetExceeded => ModelKeyStopReason::BudgetExceeded,
    }
}

/// Team key limit mode (ADR-0135 증보 2026-12-03, ADR-0147 증보 D1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TeamLimitMode {
    /// 「자유롭게」 (default): zero per-member limit checks; only workspace monthly cap
    /// and per-key optional limits apply.
    #[default]
    Free,
    /// 「사람별 한도」: checks the attributed human member's issued key and monthly limit
    /// before evaluating candidate keys.
    PerMember,
}

/// Who bears a team-credit call (ADR-0135 증보 D1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamCostAttribution {
    /// Direct human call, allowed delegation (origin human), or scheduled run with active owner.
    HumanMember { member_id: Uuid },
    /// Server-initiated call (channel summary, memory consolidation, welcome).
    /// Charged to workspace share; never checks or deducts a human member limit.
    WorkspaceOwned,
    /// Unidentified caller (e.g. external trigger with no attributed human) -> 0 transmissions.
    Unidentified,
}

/// Selected entitlement for one call (ADR-0135 증보 D1, ADR-0228 D3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectedEntitlement {
    /// Team credit pool (primary 1 -> enabled fallbacks up to 8 -> end).
    TeamCredit {
        limit_mode: TeamLimitMode,
        attribution: TeamCostAttribution,
    },
    /// Pinned link: exactly 1 designated reference, 0 next candidates on any failure/limit.
    PinnedLink {
        pinned_key_id: Uuid,
        uses_team_credit: bool,
        limit_mode: TeamLimitMode,
        attribution: TeamCostAttribution,
    },
    /// Legacy admin-assigned personal key (`personal_provider_link`): owner-only, 1 key,
    /// 0 next candidates on any failure/limit.
    LegacyPersonalAssigned {
        owner_member_id: Uuid,
        assigned_key_id: Uuid,
    },
    /// Personal/team subscription or external runner self-auth: 0 server model key candidates.
    ExternalSubscriptionOrSelfAuth,
}

/// Where a candidate key comes from and its role in the order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyCandidateSource {
    /// Workspace-scoped team primary key (slot 0).
    WorkspaceTeamPrimary,
    /// Workspace-scoped team fallback key (position 1..=8).
    WorkspaceTeamFallback { position: u8 },
    /// Installation-scoped team primary key ("서버 설정에서 온 팀 키", slot 0).
    InstallTeamPrimary,
    /// Installation-scoped team fallback key (position 1..=8).
    InstallTeamFallback { position: u8 },
    /// Legacy per-owner personal key (`personal_provider_link`).
    LegacyPersonalAssigned { owner_member_id: Uuid },
    /// Direct user-registered personal key (handled in 로16, never a team candidate).
    DirectPersonalKey { owner_member_id: Uuid },
    /// Unspecified environment key — always excluded from candidates.
    UnspecifiedEnvironment,
    /// Legacy server subscription OAuth envelope (ADR-0228 D4) — always excluded.
    LegacyServerSubscriptionEnvelope,
}

impl KeyCandidateSource {
    fn is_workspace_team(self) -> bool {
        matches!(
            self,
            Self::WorkspaceTeamPrimary | Self::WorkspaceTeamFallback { .. }
        )
    }

    fn is_install_team(self) -> bool {
        matches!(
            self,
            Self::InstallTeamPrimary | Self::InstallTeamFallback { .. }
        )
    }

    /// Sort key `(is_fallback, position)` for team keys. Returns `None` for non-team sources
    /// or fallback positions outside `1..=MAX_TEAM_FALLBACK_KEYS`.
    fn team_order_key(self) -> Option<(u8, u8)> {
        match self {
            Self::WorkspaceTeamPrimary | Self::InstallTeamPrimary => Some((0, 0)),
            Self::WorkspaceTeamFallback { position } | Self::InstallTeamFallback { position }
                if (1..=MAX_TEAM_FALLBACK_KEYS as u8).contains(&position) =>
            {
                Some((1, position))
            }
            _ => None,
        }
    }
}

/// Model allowance on a candidate key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelAllowance {
    /// Key is restricted to this explicit model set (case-insensitive exact match).
    AllowList(Vec<String>),
    /// Key allows any model id (e.g. legacy installation link without model restrictions).
    AnyModel,
}

impl ModelAllowance {
    pub fn allows(&self, model: &str) -> bool {
        let target = model.trim();
        if target.is_empty() {
            return false;
        }
        match self {
            Self::AnyModel => true,
            Self::AllowList(models) => models
                .iter()
                .any(|allowed| allowed.trim().eq_ignore_ascii_case(target)),
        }
    }
}

/// Snapshot of a budget or cap window (workspace monthly cap, task budget, or member quota)
/// in integer micro-USD (ADR-0147: 1 USD = 1,000,000 micro-USD).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BudgetWindowState {
    pub limit_micro_usd: i64,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
}

impl BudgetWindowState {
    /// Returns `true` iff `confirmed < limit` and
    /// `confirmed + active_reserved + unknown_reserved + request_max <= limit`.
    ///
    /// A `0` limit fails even when spent and request cost are `0` (distinct from no limit).
    pub fn can_reserve(&self, request_max_micro_usd: i64) -> bool {
        if self.limit_micro_usd <= 0 || request_max_micro_usd < 0 {
            return false;
        }
        if self.confirmed_spent_micro_usd < 0
            || self.active_reserved_micro_usd < 0
            || self.unknown_reserved_micro_usd < 0
        {
            return false;
        }
        let limit = i128::from(self.limit_micro_usd);
        let confirmed = i128::from(self.confirmed_spent_micro_usd);
        if confirmed >= limit {
            return false;
        }
        let total = confirmed
            + i128::from(self.active_reserved_micro_usd)
            + i128::from(self.unknown_reserved_micro_usd)
            + i128::from(request_max_micro_usd);
        total <= limit
    }
}

/// Member issued-key & quota snapshot used only when [`TeamLimitMode::PerMember`] applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemberQuotaState {
    pub member_id: Uuid,
    pub issued_key_active: bool,
    pub budget: BudgetWindowState,
}

/// One key candidate input. Contains **no** secret key material and **no** fingerprint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyCandidate {
    pub key_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub source: KeyCandidateSource,
    pub provider: String,
    pub allowed_models: ModelAllowance,
    pub enabled: bool,
    pub revoked: bool,
    pub workspace_suspended: bool,
    pub usage_flags: KeyUsageFlags,
    pub billing_org: BillingOrg,
    pub confirmed_spent_micro_usd: i64,
    /// `None` = no limit; `Some(0)` = zero-dollar limit (always skips even at 0 spent).
    pub optional_limit_micro_usd: Option<i64>,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
    pub unknown_count: u32,
    pub confirmation_hold: bool,
    pub last_unknown_at_ms: Option<i64>,
}

impl KeyCandidate {
    /// Whether `(workspace, requester, key)` is within the 15-minute unknown cooldown.
    pub fn is_cooling_down(&self, now_ms: i64) -> bool {
        let Some(last) = self.last_unknown_at_ms else {
            return false;
        };
        if now_ms < last {
            // Clock skew backwards: fail closed (stay in cooldown).
            return true;
        }
        now_ms.saturating_sub(last) < UNKNOWN_COOLDOWN_MS
    }

    /// Whether manual confirmation hold applies (either explicit flag or >= 4 unknowns).
    pub fn is_on_confirmation_hold(&self) -> bool {
        self.confirmation_hold || self.unknown_count >= UNKNOWN_CONFIRMATION_HOLD_THRESHOLD
    }
}

/// Full input to the single-place candidate evaluator.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CandidateEvaluationInput {
    pub call_kind: ModelCallKind,
    pub workspace_id: Uuid,
    pub caller_member_id: Option<Uuid>,
    pub entitlement: SelectedEntitlement,
    pub provider: String,
    pub model: String,
    pub purpose: KeyUsagePurpose,
    /// Upper-bound estimated cost for this single request in micro-USD.
    /// `None` means unit price / max cost is unknown.
    pub estimated_max_cost_micro_usd: Option<i64>,
    pub workspace_monthly_cap: Option<BudgetWindowState>,
    pub task_budget: Option<BudgetWindowState>,
    pub member_quota: Option<MemberQuotaState>,
    pub now_ms: i64,
    /// Live-reply key failover switch. Defaults to `false`.
    pub live_key_failover_enabled: bool,
    pub candidates: Vec<KeyCandidate>,
}

/// Fine-grained explanation for why a candidate was selected, skipped, or stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CandidateDecisionDetail {
    Selected,
    /// Confirmed spent >= optional limit (including 0-limit at 0 spent).
    KeyLimitExhausted,
    /// Confirmed spent < optional limit, but `request_max > limit - confirmed_spent`.
    /// Skipped for this request only; key spend delta is 0.
    RequestMaxExceedsRemainingConfirmedLimit,
    /// Fits within confirmed limit, but blocked by active reservation.
    BlockedByActiveReservation,
    /// Fits within confirmed limit, but blocked by unresolved unknown reservation.
    BlockedByUnknownReservation,
    /// 15-minute cooldown after unknown attempt for this requester+key.
    UnknownCooldown15m,
    /// Confirmation hold (>= 4 unresolved unknowns or hold not yet cleared).
    UnknownConfirmationHold,
    /// Key has an optional limit but request max cost / unit price is unknown.
    MissingUnitPriceOrMaxCost,
    /// Failover was eligible by reason, but stopped because live failover switch is off.
    FailoverDisabledBySwitch,
    /// Single-key entitlement (pinned or legacy personal) never advances to a next candidate.
    SingleKeyNoFallback,
    /// Same billing organization or unknown billing organization after balance exhaustion.
    SameOrUnknownBillingOrgExcluded,
    /// Key with an optional limit returned insufficient balance before reaching its limit.
    LimitedKeyInsufficientBalanceStops,
    /// Idempotent replay of an already-recorded attempt; no fresh transmit right is granted.
    IdempotentReplayNoTransmitRight,
    /// Per-job cap of at most 1 alternate-key outbound transmission after first send was reached.
    JobAlternateTransmissionCapReached,
    /// Prior consent for switching to the alternate cost account/key is absent, mismatched, or
    /// the job already read personal app content (ADR-0135 D2 · ADR-0211 · #7443 AC7).
    PriorConsentMismatchOrAppRead,
}

/// Prior consent verification checked before switching to another candidate key / cost account
/// (ADR-0135 증보 D2 · ADR-0211 증보 · #7443 AC7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailoverPriorConsent {
    /// Whether switching to an alternate cost account / backup key was pre-consented.
    pub alternate_key_consented: bool,
    /// True when the job has read personal app content: any key switch is strictly forbidden.
    pub app_content_read: bool,
    /// Optional consented cost attribution; when present, must match the call's attribution.
    pub consented_attribution: Option<TeamCostAttribution>,
    /// Optional explicit set of candidate key IDs covered by prior consent.
    /// When `Some`, only candidate keys inside this list are permitted for failover.
    pub consented_key_ids: Option<Vec<Uuid>>,
}

impl FailoverPriorConsent {
    /// Fail-closed default: no prior consent to switch to an alternate key.
    pub fn unconsented() -> Self {
        Self {
            alternate_key_consented: false,
            app_content_read: false,
            consented_attribution: None,
            consented_key_ids: None,
        }
    }

    /// Pre-consented failover for a turn with no app content read.
    pub fn consented_no_app_content() -> Self {
        Self {
            alternate_key_consented: true,
            app_content_read: false,
            consented_attribution: None,
            consented_key_ids: None,
        }
    }

    fn allows_job_failover(&self, current_attribution: Option<TeamCostAttribution>) -> bool {
        if !self.alternate_key_consented || self.app_content_read {
            return false;
        }
        if let Some(expected) = self.consented_attribution {
            if current_attribution != Some(expected) {
                return false;
            }
        }
        true
    }

    fn allows_candidate(&self, candidate_key_id: Uuid) -> bool {
        match &self.consented_key_ids {
            Some(ids) => ids.contains(&candidate_key_id),
            None => true,
        }
    }
}

/// Per-job failover state passed into [`evaluate_after_attempt_failure`]
/// (ADR-0135 증보 불변식 2 · 3, 아17 #7443).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobFailoverContext<'a> {
    /// Alternate-key outbound transmissions already performed in this job (max 1).
    pub alternate_transmissions_used: usize,
    /// Billing organizations already confirmed to have pre-execution insufficient balance in this
    /// job. Any candidate belonging to one of these organizations (or `Unknown`) is excluded.
    pub exhausted_billing_orgs: &'a [BillingOrg],
    /// Prior consent verified before switching to another cost account / key.
    pub prior_consent: FailoverPriorConsent,
}

impl<'a> JobFailoverContext<'a> {
    /// Convenience constructor for the first failover check with prior consent granted and
    /// no previously exhausted billing organizations.
    pub fn first_failover_consented() -> Self {
        Self {
            alternate_transmissions_used: 0,
            exhausted_billing_orgs: &[],
            prior_consent: FailoverPriorConsent::consented_no_app_content(),
        }
    }
}

/// Verdict recorded for one evaluated candidate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CandidateDecision {
    pub key_id: Uuid,
    pub selected: bool,
    pub reason: Option<ModelKeyStopReason>,
    pub detail: CandidateDecisionDetail,
    /// Spend increment applied to this key during evaluation (always 0 in 아16).
    pub spent_delta_micro_usd: i64,
}

/// Output of pre-call candidate ordering and decision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CandidateEvaluationResult {
    /// True when the input was a diagnostic probe (not a live call).
    pub diagnostic_only: bool,
    /// Ordered eligible candidates matching entitlement, workspace, provider, model, and purpose.
    pub ordered_candidate_ids: Vec<Uuid>,
    /// Selected candidate key ID, if the call may proceed.
    pub selected_key_id: Option<Uuid>,
    /// Stop reason when `selected_key_id` is `None`.
    pub stop_reason: Option<ModelKeyStopReason>,
    /// Per-candidate evaluation trail (no secrets, no fingerprints).
    pub decisions: Vec<CandidateDecision>,
    /// Number of times per-member quota was inspected (`0` in 「자유롭게」 and workspace-owned calls).
    pub member_limit_checks: usize,
    /// Number of next-candidate evaluations performed after the first candidate.
    pub next_candidate_evaluations: usize,
    /// True when a candidate skip was halted solely because the failover switch is off.
    pub failover_blocked_by_switch: bool,
}

/// Output of post-failure failover evaluation (after an attempted key fails).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostFailureDecision {
    pub failure_reason: ModelKeyStopReason,
    pub next_key_id: Option<Uuid>,
    pub stop_reason: Option<ModelKeyStopReason>,
    pub detail: CandidateDecisionDetail,
    pub decisions: Vec<CandidateDecision>,
    pub member_limit_checks: usize,
    pub next_candidate_evaluations: usize,
    pub failover_blocked_by_switch: bool,
}

fn provider_matches(candidate_provider: &str, requested_provider: &str) -> bool {
    let a = candidate_provider.trim();
    let b = requested_provider.trim();
    !a.is_empty() && !b.is_empty() && a.eq_ignore_ascii_case(b)
}

fn entitlement_allows_chain_advance(entitlement: SelectedEntitlement) -> bool {
    matches!(entitlement, SelectedEntitlement::TeamCredit { .. })
}

/// Build the ordered, security-filtered list of eligible candidates for `input`.
///
/// Guarantees:
/// * Team credit: primary (<= 1) then enabled fallbacks sorted by `position` (<= 8).
///   If the workspace has any workspace-scoped team key registered (even disabled/exhausted),
///   installation team keys are excluded so a stopped workspace team key never falls over to
///   an installation key (ADR-0147 D1).
/// * Pinned link / legacy personal assigned: at most 1 key, 0 fallbacks.
/// * Disabled fallbacks, purpose-disabled keys, wrong provider/model, wrong workspace/owner,
///   revoked/suspended keys, unspecified env keys, and legacy server subscription envelopes
///   produce 0 candidates.
pub fn order_eligible_candidates(input: &CandidateEvaluationInput) -> Vec<&KeyCandidate> {
    if input.call_kind == ModelCallKind::DiagnosticProbe {
        return Vec::new();
    }

    match input.entitlement {
        SelectedEntitlement::ExternalSubscriptionOrSelfAuth => Vec::new(),

        SelectedEntitlement::TeamCredit { attribution, .. } => {
            if matches!(attribution, TeamCostAttribution::Unidentified) {
                return Vec::new();
            }

            // If this workspace registered any workspace-scoped team key (even if currently
            // disabled or revoked), never fall back to installation-scoped team keys.
            let workspace_has_own_team_keys = input.candidates.iter().any(|c| {
                c.workspace_id == Some(input.workspace_id) && c.source.is_workspace_team()
            });

            let mut eligible: Vec<((u8, u8), &KeyCandidate)> = Vec::new();
            for cand in &input.candidates {
                if !cand.enabled || cand.revoked || cand.workspace_suspended {
                    continue;
                }
                if !cand.usage_flags.allows(input.purpose) {
                    continue;
                }
                if !provider_matches(&cand.provider, &input.provider) {
                    continue;
                }
                if !cand.allowed_models.allows(&input.model) {
                    continue;
                }
                let source_ok = if workspace_has_own_team_keys {
                    cand.workspace_id == Some(input.workspace_id) && cand.source.is_workspace_team()
                } else {
                    cand.workspace_id.is_none() && cand.source.is_install_team()
                };
                if !source_ok {
                    continue;
                }
                if let Some(order_key) = cand.source.team_order_key() {
                    eligible.push((order_key, cand));
                }
            }

            eligible.sort_by_key(|(order_key, _)| *order_key);

            let mut seen_ids = HashSet::new();
            let mut primary_taken = false;
            let mut fallback_count = 0usize;
            let mut out = Vec::new();
            for ((is_fallback, _pos), cand) in eligible {
                if !seen_ids.insert(cand.key_id) {
                    continue;
                }
                if is_fallback == 0 {
                    if primary_taken {
                        continue;
                    }
                    primary_taken = true;
                } else {
                    if fallback_count >= MAX_TEAM_FALLBACK_KEYS {
                        continue;
                    }
                    fallback_count += 1;
                }
                out.push(cand);
            }
            out
        }

        SelectedEntitlement::PinnedLink {
            pinned_key_id,
            uses_team_credit,
            attribution,
            ..
        } => {
            if uses_team_credit && matches!(attribution, TeamCostAttribution::Unidentified) {
                return Vec::new();
            }
            input
                .candidates
                .iter()
                .find(|c| {
                    c.key_id == pinned_key_id
                        && c.enabled
                        && !c.revoked
                        && !c.workspace_suspended
                        && matches!(
                            c.source,
                            KeyCandidateSource::WorkspaceTeamPrimary
                                | KeyCandidateSource::WorkspaceTeamFallback { .. }
                                | KeyCandidateSource::InstallTeamPrimary
                                | KeyCandidateSource::InstallTeamFallback { .. }
                        )
                        && match c.workspace_id {
                            Some(ws) => ws == input.workspace_id,
                            None => c.source.is_install_team(),
                        }
                        && (!uses_team_credit || c.usage_flags.allows(input.purpose))
                        && provider_matches(&c.provider, &input.provider)
                        && c.allowed_models.allows(&input.model)
                })
                .into_iter()
                .collect()
        }

        SelectedEntitlement::LegacyPersonalAssigned {
            owner_member_id,
            assigned_key_id,
        } => {
            // Legacy personal keys are strictly owner-only.
            if input.caller_member_id != Some(owner_member_id) {
                return Vec::new();
            }
            input
                .candidates
                .iter()
                .find(|c| {
                    c.key_id == assigned_key_id
                        && c.workspace_id == Some(input.workspace_id)
                        && matches!(
                            c.source,
                            KeyCandidateSource::LegacyPersonalAssigned {
                                owner_member_id: cand_owner
                            } if cand_owner == owner_member_id
                        )
                        && c.enabled
                        && !c.revoked
                        && !c.workspace_suspended
                        && provider_matches(&c.provider, &input.provider)
                        && c.allowed_models.allows(&input.model)
                })
                .into_iter()
                .collect()
        }
    }
}

/// Evaluate call-level ceilings (member quota, task budget, workspace monthly cap) that no
/// candidate key may bypass. Returns `(stop_reason, member_limit_checks)`.
fn check_call_level_ceilings(
    input: &CandidateEvaluationInput,
) -> (Option<ModelKeyStopReason>, usize) {
    let mut member_limit_checks = 0usize;

    let (uses_team_credit, limit_mode, attribution) = match input.entitlement {
        SelectedEntitlement::TeamCredit {
            limit_mode,
            attribution,
        } => (true, limit_mode, Some(attribution)),
        SelectedEntitlement::PinnedLink {
            uses_team_credit,
            limit_mode,
            attribution,
            ..
        } => (uses_team_credit, limit_mode, Some(attribution)),
        SelectedEntitlement::LegacyPersonalAssigned { .. }
        | SelectedEntitlement::ExternalSubscriptionOrSelfAuth => (false, TeamLimitMode::Free, None),
    };

    if uses_team_credit {
        if let Some(TeamCostAttribution::Unidentified) = attribution {
            return (
                Some(ModelKeyStopReason::BudgetExceeded),
                member_limit_checks,
            );
        }

        if limit_mode == TeamLimitMode::PerMember {
            if let Some(TeamCostAttribution::HumanMember { member_id }) = attribution {
                member_limit_checks += 1;
                let Some(quota) = input.member_quota else {
                    return (
                        Some(ModelKeyStopReason::MemberLimitReached),
                        member_limit_checks,
                    );
                };
                if quota.member_id != member_id || !quota.issued_key_active {
                    return (
                        Some(ModelKeyStopReason::MemberLimitReached),
                        member_limit_checks,
                    );
                }
                let Some(request_max) = input.estimated_max_cost_micro_usd else {
                    return (
                        Some(ModelKeyStopReason::BudgetExceeded),
                        member_limit_checks,
                    );
                };
                if !quota.budget.can_reserve(request_max) {
                    return (
                        Some(ModelKeyStopReason::MemberLimitReached),
                        member_limit_checks,
                    );
                }
            }
        }
    }

    if let Some(task_budget) = input.task_budget {
        let Some(request_max) = input.estimated_max_cost_micro_usd else {
            return (
                Some(ModelKeyStopReason::BudgetExceeded),
                member_limit_checks,
            );
        };
        if !task_budget.can_reserve(request_max) {
            return (
                Some(ModelKeyStopReason::BudgetExceeded),
                member_limit_checks,
            );
        }
    }

    if uses_team_credit {
        if let Some(ws_cap) = input.workspace_monthly_cap {
            let Some(request_max) = input.estimated_max_cost_micro_usd else {
                return (
                    Some(ModelKeyStopReason::BudgetExceeded),
                    member_limit_checks,
                );
            };
            if !ws_cap.can_reserve(request_max) {
                return (
                    Some(ModelKeyStopReason::BudgetExceeded),
                    member_limit_checks,
                );
            }
        }
    }

    (None, member_limit_checks)
}

/// Shared tie-breaker for mixed active + unknown reservation shortfalls so pre-call candidate
/// evaluation, pure ledger checks, and SQL `model_key_ledger_reserve` all report the same stop
/// reason (`Unknown` vs `ActiveReservationHeld`, #6592).
pub(crate) fn is_blocked_by_unknown_reservation(
    limit: i64,
    confirmed: i64,
    active_reserved: i64,
    unknown_reserved: i64,
    request_max: i64,
) -> bool {
    if unknown_reserved <= 0 {
        return false;
    }
    let limit_128 = i128::from(limit);
    let confirmed_128 = i128::from(confirmed);
    let active_128 = i128::from(active_reserved);
    let unknown_128 = i128::from(unknown_reserved);
    let request_128 = i128::from(request_max);
    let fits_without_unknown = confirmed_128 + active_128 + request_128 <= limit_128;
    let blocked_by_unknown_alone = confirmed_128 + unknown_128 + request_128 > limit_128;
    fits_without_unknown || blocked_by_unknown_alone
}

/// Evaluate one candidate key against per-(requester, key) holds and optional key limit
/// (ADR-0135 증보 D2, ADR-0147 증보 D2 전송 전 비교 표).
fn evaluate_single_candidate(
    cand: &KeyCandidate,
    estimated_max_cost_micro_usd: Option<i64>,
    now_ms: i64,
) -> CandidateDecision {
    // 1. Per-(requester, key) holds come before amount checks (ADR-0147 증보 D2).
    if cand.is_on_confirmation_hold() {
        return CandidateDecision {
            key_id: cand.key_id,
            selected: false,
            reason: Some(ModelKeyStopReason::Unknown),
            detail: CandidateDecisionDetail::UnknownConfirmationHold,
            spent_delta_micro_usd: 0,
        };
    }
    if cand.is_cooling_down(now_ms) {
        return CandidateDecision {
            key_id: cand.key_id,
            selected: false,
            reason: Some(ModelKeyStopReason::Unknown),
            detail: CandidateDecisionDetail::UnknownCooldown15m,
            spent_delta_micro_usd: 0,
        };
    }

    // 2. Optional key limit check (`None` = no limit; `Some(0)` = 0-limit, distinct!).
    let Some(limit) = cand.optional_limit_micro_usd else {
        return CandidateDecision {
            key_id: cand.key_id,
            selected: true,
            reason: None,
            detail: CandidateDecisionDetail::Selected,
            spent_delta_micro_usd: 0,
        };
    };

    if limit <= 0 || cand.confirmed_spent_micro_usd >= limit {
        return CandidateDecision {
            key_id: cand.key_id,
            selected: false,
            reason: Some(ModelKeyStopReason::KeyLimitReached),
            detail: CandidateDecisionDetail::KeyLimitExhausted,
            spent_delta_micro_usd: 0,
        };
    }

    let Some(request_max) = estimated_max_cost_micro_usd else {
        return CandidateDecision {
            key_id: cand.key_id,
            selected: false,
            reason: Some(ModelKeyStopReason::BudgetExceeded),
            detail: CandidateDecisionDetail::MissingUnitPriceOrMaxCost,
            spent_delta_micro_usd: 0,
        };
    };
    if request_max < 0
        || cand.confirmed_spent_micro_usd < 0
        || cand.active_reserved_micro_usd < 0
        || cand.unknown_reserved_micro_usd < 0
    {
        return CandidateDecision {
            key_id: cand.key_id,
            selected: false,
            reason: Some(ModelKeyStopReason::BudgetExceeded),
            detail: CandidateDecisionDetail::MissingUnitPriceOrMaxCost,
            spent_delta_micro_usd: 0,
        };
    }

    let limit_128 = i128::from(limit);
    let confirmed_128 = i128::from(cand.confirmed_spent_micro_usd);
    let request_128 = i128::from(request_max);
    let remaining_confirmed = limit_128 - confirmed_128;

    // Confirmed < limit, but this single request's max cost alone does not fit:
    // skip this key for this request only with 0 spend increase.
    if request_128 > remaining_confirmed {
        return CandidateDecision {
            key_id: cand.key_id,
            selected: false,
            reason: Some(ModelKeyStopReason::KeyLimitReached),
            detail: CandidateDecisionDetail::RequestMaxExceedsRemainingConfirmedLimit,
            spent_delta_micro_usd: 0,
        };
    }

    // Fits against confirmed spent, now check active reservations and unknown holds:
    // if insufficient ONLY because of reservations/unknowns -> STOP, 0 next candidate checks.
    // Separate stop reasons (`ActiveReservationHeld` vs `Unknown`) ensure UI and alerts
    // distinguish a normal in-flight reservation shortfall from an unconfirmed amount hold.
    let active_128 = i128::from(cand.active_reserved_micro_usd);
    let unknown_128 = i128::from(cand.unknown_reserved_micro_usd);
    let total_with_holds = confirmed_128 + active_128 + unknown_128 + request_128;
    if total_with_holds > limit_128 {
        let (reason, detail) = if is_blocked_by_unknown_reservation(
            limit,
            cand.confirmed_spent_micro_usd,
            cand.active_reserved_micro_usd,
            cand.unknown_reserved_micro_usd,
            request_max,
        ) {
            (
                ModelKeyStopReason::Unknown,
                CandidateDecisionDetail::BlockedByUnknownReservation,
            )
        } else {
            (
                ModelKeyStopReason::ActiveReservationHeld,
                CandidateDecisionDetail::BlockedByActiveReservation,
            )
        };
        return CandidateDecision {
            key_id: cand.key_id,
            selected: false,
            reason: Some(reason),
            detail,
            spent_delta_micro_usd: 0,
        };
    }

    CandidateDecision {
        key_id: cand.key_id,
        selected: true,
        reason: None,
        detail: CandidateDecisionDetail::Selected,
        spent_delta_micro_usd: 0,
    }
}

/// Pre-call candidate evaluation gated by the installation-level workspace team key / issuance
/// switch (`OORT_MODEL_KEY_ISSUANCE_ENABLED`, ADR-0228 「상한과 끄는 값」 · 발1 #7794).
///
/// * When `issuance_enabled == false` AND this workspace has registered any workspace-scoped team
///   key (even disabled or revoked), team-credit / pinned-workspace-key calls stop immediately with
///   0 transmissions and NEVER fall back to installation-scoped team keys.
/// * When `issuance_enabled == false` AND this workspace has NO workspace-scoped team keys,
///   installation-scoped team keys continue serving unchanged.
pub fn evaluate_candidates_with_issuance(
    input: &CandidateEvaluationInput,
    issuance_enabled: bool,
) -> CandidateEvaluationResult {
    if !issuance_enabled && input.call_kind == ModelCallKind::LiveCall {
        let uses_workspace_team_scope = match input.entitlement {
            SelectedEntitlement::TeamCredit { .. } => input.candidates.iter().any(|c| {
                c.workspace_id == Some(input.workspace_id) && c.source.is_workspace_team()
            }),
            SelectedEntitlement::PinnedLink { pinned_key_id, .. } => {
                input.candidates.iter().any(|c| {
                    c.key_id == pinned_key_id
                        && c.workspace_id == Some(input.workspace_id)
                        && c.source.is_workspace_team()
                })
            }
            SelectedEntitlement::LegacyPersonalAssigned { .. }
            | SelectedEntitlement::ExternalSubscriptionOrSelfAuth => false,
        };
        if uses_workspace_team_scope {
            return CandidateEvaluationResult {
                diagnostic_only: false,
                ordered_candidate_ids: Vec::new(),
                selected_key_id: None,
                stop_reason: Some(ModelKeyStopReason::PermissionDenied),
                decisions: Vec::new(),
                member_limit_checks: 0,
                next_candidate_evaluations: 0,
                failover_blocked_by_switch: false,
            };
        }
    }
    evaluate_candidates(input)
}

/// Half-open monthly period `[start_ms, end_ms)` for per-member issuance carry-over (발2-1 #7944).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IssuancePeriod(pub i64, pub i64);

/// Current workspace membership state for per-member key issuance (ADR-0228 D4 · 266~268줄).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IssuanceMemberState {
    ActiveHuman,
    SuspendedHuman,
    LeftOrRemovedHuman,
    Guest,
    Agent,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExistingIssuanceStatus {
    Active(Uuid),
    Suspended(Uuid),
    Revoked(Uuid),
    UnissuedPeriodUsage,
}
/// Same-workspace, same-period spent/reserved micro-USD counters carried across rejoin/mode switch.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct IssuancePeriodBalance {
    pub spent: i64,
    pub reserved: i64,
    pub unknown_reserved: i64,
}
/// Existing issuance or same-period balance snapshot (zero secrets or fingerprints).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExistingMemberIssuance {
    pub workspace_id: Uuid,
    pub member_id: Uuid,
    pub status: ExistingIssuanceStatus,
    pub period: IssuancePeriod,
    pub balance: IssuancePeriodBalance,
}
/// Pure input to [`evaluate_member_key_issuance`] (ADR-0228 266~269줄 · 발2-1 #7944).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemberIssuanceInput<'a> {
    pub workspace_id: Uuid,
    pub issuance_enabled: bool,
    pub limit_mode: TeamLimitMode,
    /// `None` = unconfigured; `Some(0)` = configured $0 cap (distinct from `None`).
    pub monthly_limit_micro_usd: Option<i64>,
    pub current_period: IssuancePeriod,
    pub member_id: Uuid,
    pub member_state: IssuanceMemberState,
    pub existing: &'a [ExistingMemberIssuance],
}
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum IssuanceAction {
    CreateNew,
    ReissuePreservingPeriod,
    ReuseExisting(Uuid),
    ReactivatePreserved(Uuid),
    PreserveSuspended(Uuid),
    RevokeEntitlement(Uuid),
    #[default]
    Noop,
}
/// Pure, write-free verdict from [`evaluate_member_key_issuance`]. Never grants call authorization
/// on its own; callers still enforce existing auth, channel, and revocation gates.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct MemberIssuanceDecision {
    pub action: IssuanceAction,
    pub additional_creations: usize,
    pub queued_send_allowed: bool,
    pub new_send_allowed: bool,
    pub preserves_record: bool,
    pub ends_valid_entitlement: bool,
    pub preserved_balance: IssuancePeriodBalance,
    pub effective_limit_micro_usd: Option<i64>,
    pub stop_reason: Option<ModelKeyStopReason>,
}

impl MemberIssuanceDecision {
    pub fn to_member_quota_state(self, member_id: Uuid) -> Option<MemberQuotaState> {
        let limit_micro_usd = self.effective_limit_micro_usd?;
        let b = self.preserved_balance;
        Some(MemberQuotaState {
            member_id,
            issued_key_active: !self.ends_valid_entitlement && self.new_send_allowed,
            budget: BudgetWindowState {
                limit_micro_usd,
                confirmed_spent_micro_usd: b.spent,
                active_reserved_micro_usd: b.reserved,
                unknown_reserved_micro_usd: b.unknown_reserved,
            },
        })
    }
}

/// Decide per-member team-key issuance, rejoin carry-over, suspension preservation, or entitlement
/// termination from current membership state and existing records (ADR-0228 266~269줄 · #7944).
pub fn evaluate_member_key_issuance(input: &MemberIssuanceInput<'_>) -> MemberIssuanceDecision {
    use {
        ExistingIssuanceStatus as S, IssuanceAction as A, IssuanceMemberState as M,
        MemberIssuanceDecision as D, ModelKeyStopReason as R,
    };
    let blocked = |r| D {
        stop_reason: Some(r),
        ..Default::default()
    };
    if input.current_period.0 >= input.current_period.1 {
        return blocked(R::BudgetExceeded);
    }
    let (mut active_id, mut susp_id, mut has_period) = (None, None, false);
    let mut bal = IssuancePeriodBalance::default();
    for r in input.existing {
        if r.workspace_id != input.workspace_id || r.member_id != input.member_id {
            continue;
        }
        match r.status {
            S::Active(id) => active_id = active_id.or(Some(id)),
            S::Suspended(id) => susp_id = susp_id.or(Some(id)),
            S::Revoked(_) | S::UnissuedPeriodUsage => {}
        }
        if r.period == input.current_period {
            let b = r.balance;
            if b.spent < 0 || b.reserved < 0 || b.unknown_reserved < 0 {
                return blocked(R::BudgetExceeded);
            }
            has_period = true;
            bal.spent = bal.spent.max(b.spent);
            bal.reserved = bal.reserved.max(b.reserved);
            bal.unknown_reserved = bal.unknown_reserved.max(b.unknown_reserved);
        }
    }
    let unrevoked = active_id.or(susp_id);
    let mut out = D {
        preserved_balance: bal,
        ..blocked(R::PermissionDenied)
    };
    match input.member_state {
        M::LeftOrRemovedHuman | M::Guest | M::Agent => {
            out.action = unrevoked.map_or(A::Noop, A::RevokeEntitlement);
            out.ends_valid_entitlement =
                !matches!(input.member_state, M::Agent) || unrevoked.is_some();
            return out;
        }
        M::SuspendedHuman => {
            out.action = unrevoked.map_or(A::Noop, A::PreserveSuspended);
            out.preserves_record = unrevoked.is_some();
            return out;
        }
        M::ActiveHuman => out.preserves_record = unrevoked.is_some(),
    }
    if !input.issuance_enabled {
        return out;
    }
    if input.limit_mode == TeamLimitMode::Free {
        out.queued_send_allowed = true;
        out.new_send_allowed = true;
        out.stop_reason = None;
        return out;
    }
    let Some(limit) = input
        .monthly_limit_micro_usd
        .filter(|v| (0..=MAX_KEY_LIMIT_MICRO_USD).contains(v))
    else {
        out.stop_reason = Some(R::MemberLimitReached);
        return out;
    };
    (out.action, out.additional_creations, out.preserves_record) = match (active_id, susp_id) {
        (Some(id), _) => (A::ReuseExisting(id), 0, true),
        (None, Some(id)) => (A::ReactivatePreserved(id), 0, true),
        (None, None) if has_period => (A::ReissuePreservingPeriod, 1, false),
        (None, None) => (A::CreateNew, 1, false),
    };
    (out.queued_send_allowed, out.new_send_allowed) = (limit > 0, limit > 0);
    out.stop_reason = (limit == 0).then_some(R::MemberLimitReached);
    out.effective_limit_micro_usd = Some(limit);
    out
}

/// Single-place pre-call candidate ordering and decision (아16).
pub fn evaluate_candidates(input: &CandidateEvaluationInput) -> CandidateEvaluationResult {
    if input.call_kind == ModelCallKind::DiagnosticProbe {
        return CandidateEvaluationResult {
            diagnostic_only: true,
            ordered_candidate_ids: Vec::new(),
            selected_key_id: None,
            stop_reason: None,
            decisions: Vec::new(),
            member_limit_checks: 0,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    // 1. Call-level ceilings first (member limit, task budget, workspace cap).
    // When hit, no candidate is allowed (0 fallback candidates).
    let (ceiling_stop, member_limit_checks) = check_call_level_ceilings(input);
    if let Some(reason) = ceiling_stop {
        return CandidateEvaluationResult {
            diagnostic_only: false,
            ordered_candidate_ids: Vec::new(),
            selected_key_id: None,
            stop_reason: Some(reason),
            decisions: Vec::new(),
            member_limit_checks,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    let ordered = order_eligible_candidates(input);
    let ordered_candidate_ids: Vec<Uuid> = ordered.iter().map(|c| c.key_id).collect();
    if ordered.is_empty() {
        return CandidateEvaluationResult {
            diagnostic_only: false,
            ordered_candidate_ids,
            selected_key_id: None,
            stop_reason: Some(ModelKeyStopReason::PermissionDenied),
            decisions: Vec::new(),
            member_limit_checks,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    let can_advance = entitlement_allows_chain_advance(input.entitlement);
    let mut decisions = Vec::with_capacity(ordered.len());
    let mut next_candidate_evaluations = 0usize;

    for (idx, cand) in ordered.iter().enumerate() {
        if idx > 0 {
            next_candidate_evaluations += 1;
        }
        let decision =
            evaluate_single_candidate(cand, input.estimated_max_cost_micro_usd, input.now_ms);
        if decision.selected {
            decisions.push(decision);
            return CandidateEvaluationResult {
                diagnostic_only: false,
                ordered_candidate_ids,
                selected_key_id: Some(cand.key_id),
                stop_reason: None,
                decisions,
                member_limit_checks,
                next_candidate_evaluations,
                failover_blocked_by_switch: false,
            };
        }

        let reason = decision.reason.unwrap_or(ModelKeyStopReason::Unknown);
        decisions.push(decision);

        if !reason.allows_next_candidate_before_send() {
            return CandidateEvaluationResult {
                diagnostic_only: false,
                ordered_candidate_ids,
                selected_key_id: None,
                stop_reason: Some(reason),
                decisions,
                member_limit_checks,
                next_candidate_evaluations,
                failover_blocked_by_switch: false,
            };
        }

        if !can_advance {
            return CandidateEvaluationResult {
                diagnostic_only: false,
                ordered_candidate_ids,
                selected_key_id: None,
                stop_reason: Some(reason),
                decisions,
                member_limit_checks,
                next_candidate_evaluations,
                failover_blocked_by_switch: false,
            };
        }

        if !input.live_key_failover_enabled {
            return CandidateEvaluationResult {
                diagnostic_only: false,
                ordered_candidate_ids,
                selected_key_id: None,
                stop_reason: Some(reason),
                decisions,
                member_limit_checks,
                next_candidate_evaluations,
                failover_blocked_by_switch: true,
            };
        }
    }

    let last_reason = decisions
        .last()
        .and_then(|d| d.reason)
        .unwrap_or(ModelKeyStopReason::KeyLimitReached);
    CandidateEvaluationResult {
        diagnostic_only: false,
        ordered_candidate_ids,
        selected_key_id: None,
        stop_reason: Some(last_reason),
        decisions,
        member_limit_checks,
        next_candidate_evaluations,
        failover_blocked_by_switch: false,
    }
}

/// Evaluate whether a failed candidate attempt may advance to a next candidate (아16 · 아17, #6475 · #7443).
///
/// Guarantees:
/// * Only [`ModelKeyStopReason::PreExecutionInsufficientBalance`] can trigger a next
///   candidate evaluation after a send attempt; [`ModelKeyStopReason::KeyLimitReached`]
///   and every other reason return immediately with `next_candidate_evaluations == 0`
///   (ADR-0135 증보 D2 · 불변식 2, ADR-0147 증보 D2).
/// * Pinned links and legacy personal keys always stop with 0 next candidate evaluations.
/// * Per-job cap: at most [`MAX_ALTERNATE_KEY_TRANSMISSIONS_PER_JOB`] (`1`) alternate-key
///   transmission after the first send attempt (`alternate_transmissions_used >= 1` stops).
/// * Prior consent: if failover consent is absent/mismatched or `app_content_read` is true,
///   stops immediately with 0 next candidate evaluations (ADR-0135 증보 D2 · ADR-0211).
/// * On [`ModelKeyStopReason::PreExecutionInsufficientBalance`]:
///   - A key that has an optional limit stops immediately (ADR-0135 증보 D2).
///   - Only a subsequent candidate whose billing organization is **confirmed different**
///     from the failed key's billing organization AND from every organization already recorded
///     in `job_ctx.exhausted_billing_orgs` is considered; same-org and unknown-org candidates
///     are excluded.
/// * Re-checks call-level ceilings (member limit, task budget, workspace cap) and next
///   candidate's own budget/holds before advancing.
/// * When `live_key_failover_enabled` is `false`, stops with `next_candidate_evaluations == 0`.
pub fn evaluate_after_attempt_failure(
    input: &CandidateEvaluationInput,
    failed_key_id: Uuid,
    failure: LiveCallFailure,
    job_ctx: &JobFailoverContext<'_>,
) -> PostFailureDecision {
    let reason = classify_live_call_failure(failure);

    if input.call_kind == ModelCallKind::DiagnosticProbe {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(reason),
            detail: CandidateDecisionDetail::SingleKeyNoFallback,
            decisions: Vec::new(),
            member_limit_checks: 0,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    // Post-attempt failure gate: ONLY PreExecutionInsufficientBalance may open a next
    // candidate evaluation after a send attempt. KeyLimitReached is a pre-send confirmed-spend
    // skip and must NEVER open failover after a send failure.
    if !reason.allows_next_candidate_after_send() {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(reason),
            detail: CandidateDecisionDetail::SingleKeyNoFallback,
            decisions: Vec::new(),
            member_limit_checks: 0,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    if !entitlement_allows_chain_advance(input.entitlement) {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(reason),
            detail: CandidateDecisionDetail::SingleKeyNoFallback,
            decisions: Vec::new(),
            member_limit_checks: 0,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    if !input.live_key_failover_enabled {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(reason),
            detail: CandidateDecisionDetail::FailoverDisabledBySwitch,
            decisions: Vec::new(),
            member_limit_checks: 0,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: true,
        };
    }

    // ADR-0135 증보 불변식 2: at most 1 alternate-key transmission per job after first send.
    if job_ctx.alternate_transmissions_used >= MAX_ALTERNATE_KEY_TRANSMISSIONS_PER_JOB {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(reason),
            detail: CandidateDecisionDetail::JobAlternateTransmissionCapReached,
            decisions: Vec::new(),
            member_limit_checks: 0,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    // ADR-0135 증보 D2 · ADR-0211 · #7443 AC7: prior consent and app-content-read guard.
    let current_attribution = match input.entitlement {
        SelectedEntitlement::TeamCredit { attribution, .. }
        | SelectedEntitlement::PinnedLink { attribution, .. } => Some(attribution),
        SelectedEntitlement::LegacyPersonalAssigned { .. }
        | SelectedEntitlement::ExternalSubscriptionOrSelfAuth => None,
    };
    if !job_ctx
        .prior_consent
        .allows_job_failover(current_attribution)
    {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(ModelKeyStopReason::PermissionDenied),
            detail: CandidateDecisionDetail::PriorConsentMismatchOrAppRead,
            decisions: Vec::new(),
            member_limit_checks: 0,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    // Re-check call-level ceilings on candidate switch (ADR-0135 D2).
    let (ceiling_stop, member_limit_checks) = check_call_level_ceilings(input);
    if let Some(stop) = ceiling_stop {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(stop),
            detail: CandidateDecisionDetail::SingleKeyNoFallback,
            decisions: Vec::new(),
            member_limit_checks,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    let ordered = order_eligible_candidates(input);
    let Some(failed_pos) = ordered.iter().position(|c| c.key_id == failed_key_id) else {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(reason),
            detail: CandidateDecisionDetail::SingleKeyNoFallback,
            decisions: Vec::new(),
            member_limit_checks,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    };
    let failed_key = ordered[failed_pos];

    // ADR-0135 증보 D2: a key WITH an optional limit that returns insufficient balance
    // before hitting its limit must stop rather than failing over.
    if reason == ModelKeyStopReason::PreExecutionInsufficientBalance
        && failed_key.optional_limit_micro_usd.is_some()
    {
        return PostFailureDecision {
            failure_reason: reason,
            next_key_id: None,
            stop_reason: Some(reason),
            detail: CandidateDecisionDetail::LimitedKeyInsufficientBalanceStops,
            decisions: Vec::new(),
            member_limit_checks,
            next_candidate_evaluations: 0,
            failover_blocked_by_switch: false,
        };
    }

    let mut decisions = Vec::new();
    let mut next_candidate_evaluations = 0usize;
    let mut excluded_by_org = false;
    let mut excluded_by_consent = false;

    for cand in &ordered[(failed_pos + 1)..] {
        let excluded_for_org = reason == ModelKeyStopReason::PreExecutionInsufficientBalance
            && (!cand
                .billing_org
                .is_confirmed_different_from(&failed_key.billing_org)
                || job_ctx
                    .exhausted_billing_orgs
                    .iter()
                    .any(|exhausted| !cand.billing_org.is_confirmed_different_from(exhausted)));
        if excluded_for_org {
            excluded_by_org = true;
            decisions.push(CandidateDecision {
                key_id: cand.key_id,
                selected: false,
                reason: Some(ModelKeyStopReason::PreExecutionInsufficientBalance),
                detail: CandidateDecisionDetail::SameOrUnknownBillingOrgExcluded,
                spent_delta_micro_usd: 0,
            });
            continue;
        }

        if !job_ctx.prior_consent.allows_candidate(cand.key_id) {
            excluded_by_consent = true;
            decisions.push(CandidateDecision {
                key_id: cand.key_id,
                selected: false,
                reason: Some(ModelKeyStopReason::PermissionDenied),
                detail: CandidateDecisionDetail::PriorConsentMismatchOrAppRead,
                spent_delta_micro_usd: 0,
            });
            continue;
        }

        next_candidate_evaluations += 1;
        let decision =
            evaluate_single_candidate(cand, input.estimated_max_cost_micro_usd, input.now_ms);
        if decision.selected {
            decisions.push(decision);
            return PostFailureDecision {
                failure_reason: reason,
                next_key_id: Some(cand.key_id),
                stop_reason: None,
                detail: CandidateDecisionDetail::Selected,
                decisions,
                member_limit_checks,
                next_candidate_evaluations,
                failover_blocked_by_switch: false,
            };
        }

        let cand_reason = decision.reason.unwrap_or(ModelKeyStopReason::Unknown);
        let cand_detail = decision.detail;
        decisions.push(decision);

        if !cand_reason.allows_next_candidate_before_send() {
            return PostFailureDecision {
                failure_reason: reason,
                next_key_id: None,
                stop_reason: Some(cand_reason),
                detail: cand_detail,
                decisions,
                member_limit_checks,
                next_candidate_evaluations,
                failover_blocked_by_switch: false,
            };
        }
    }

    let (final_stop, final_detail) = if excluded_by_consent && next_candidate_evaluations == 0 {
        (
            ModelKeyStopReason::PermissionDenied,
            CandidateDecisionDetail::PriorConsentMismatchOrAppRead,
        )
    } else if excluded_by_org && next_candidate_evaluations == 0 {
        (
            reason,
            CandidateDecisionDetail::SameOrUnknownBillingOrgExcluded,
        )
    } else {
        (reason, CandidateDecisionDetail::SingleKeyNoFallback)
    };
    PostFailureDecision {
        failure_reason: reason,
        next_key_id: None,
        stop_reason: Some(final_stop),
        detail: final_detail,
        decisions,
        member_limit_checks,
        next_candidate_evaluations,
        failover_blocked_by_switch: false,
    }
}

/// Three-way pre-call judgment for one candidate key (ADR-0147 증보 D2, #6510 Goal):
/// 「들어간다 · 이 키만 건너뛴다 · 멈춘다」.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyLimitVerdict {
    /// Fits within the key's optional limit (or unlimited) and every active ceiling.
    Fits,
    /// Skip this key only for this call (limit reached or request max exceeds remaining
    /// confirmed allowance); 0 reservation, 0 spend increase, eligible to evaluate next candidate.
    SkipKeyOnly {
        reason: ModelKeyStopReason,
        detail: CandidateDecisionDetail,
    },
    /// Stop immediately; 0 reservation and 0 next-candidate evaluations.
    Stop {
        reason: ModelKeyStopReason,
        detail: CandidateDecisionDetail,
    },
}

impl KeyLimitVerdict {
    /// Whether this verdict permits evaluating a next candidate key (`0` next-candidate
    /// evaluations when `false`).
    pub fn allows_next_candidate(self) -> bool {
        matches!(self, Self::SkipKeyOnly { .. })
    }

    /// The closed stop/skip reason carried by this verdict (`None` only when [`Self::Fits`]).
    pub fn stop_reason(self) -> Option<ModelKeyStopReason> {
        match self {
            Self::Fits => None,
            Self::SkipKeyOnly { reason, .. } | Self::Stop { reason, .. } => Some(reason),
        }
    }
}

/// Evaluate one key against its optional limit, active/unknown reservations, and call-level
/// task/workspace ceilings to yield the three-way pre-call verdict (`Fits` / `SkipKeyOnly` / `Stop`)
/// together with `next_candidate_evaluations` (`1` only when skipping this key, `0` otherwise).
///
/// Pricing/unit-cost invariant (ADR-0147 증보 D2 · #6510 AC6):
/// * If **any** cap applies (key optional limit, task budget, or workspace monthly cap) or the
///   candidate is a team key and `estimated_max_cost_micro_usd` is `None`, stops immediately with
///   [`ModelKeyStopReason::BudgetExceeded`] and `next_candidate_evaluations == 0`.
/// * Never coerces an unknown/unpriced cost to `0`.
pub fn judge_single_key_pre_call(
    cand: &KeyCandidate,
    estimated_max_cost_micro_usd: Option<i64>,
    task_budget: Option<BudgetWindowState>,
    workspace_monthly_cap: Option<BudgetWindowState>,
    now_ms: i64,
) -> (KeyLimitVerdict, usize) {
    // 1. Missing pricing / max cost blocks whenever ANY cap applies or the key is a team key.
    let has_any_cap = cand.optional_limit_micro_usd.is_some()
        || task_budget.is_some()
        || workspace_monthly_cap.is_some();
    let is_team_key = cand.source.is_workspace_team() || cand.source.is_install_team();
    if (has_any_cap || is_team_key) && estimated_max_cost_micro_usd.is_none() {
        return (
            KeyLimitVerdict::Stop {
                reason: ModelKeyStopReason::BudgetExceeded,
                detail: CandidateDecisionDetail::MissingUnitPriceOrMaxCost,
            },
            0,
        );
    }

    // 2. Call-level ceilings override any per-key limit (ADR-0147 증보 D2 · #6510 AC2).
    if let Some(ws_cap) = workspace_monthly_cap {
        let request_max = estimated_max_cost_micro_usd.expect("checked above");
        if !ws_cap.can_reserve(request_max) {
            return (
                KeyLimitVerdict::Stop {
                    reason: ModelKeyStopReason::BudgetExceeded,
                    detail: CandidateDecisionDetail::SingleKeyNoFallback,
                },
                0,
            );
        }
    }
    if let Some(task_cap) = task_budget {
        let request_max = estimated_max_cost_micro_usd.expect("checked above");
        if !task_cap.can_reserve(request_max) {
            return (
                KeyLimitVerdict::Stop {
                    reason: ModelKeyStopReason::BudgetExceeded,
                    detail: CandidateDecisionDetail::SingleKeyNoFallback,
                },
                0,
            );
        }
    }

    // 3. Per-key holds and optional limit check.
    let decision = evaluate_single_candidate(cand, estimated_max_cost_micro_usd, now_ms);
    if decision.selected {
        return (KeyLimitVerdict::Fits, 0);
    }
    let reason = decision.reason.unwrap_or(ModelKeyStopReason::Unknown);
    if reason.allows_next_candidate_before_send() {
        (
            KeyLimitVerdict::SkipKeyOnly {
                reason,
                detail: decision.detail,
            },
            1,
        )
    } else {
        (
            KeyLimitVerdict::Stop {
                reason,
                detail: decision.detail,
            },
            0,
        )
    }
}

/// Evaluation phase distinguishing read-only preview from live pre-send enforcement (로5, #7790).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntitlementEvalPhase {
    /// Read-only preview: 0 ledger reservations, 0 outbound transmissions.
    Preview,
    /// Authoritative pre-send check immediately before outbound transmission.
    PreSend,
}

/// Execution site of the target agent (ADR-0228 D1 · D2 · D3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntitlementExecutionSite {
    Server,
    OwnerDevice,
    ExternalConnection,
}

/// Agent classification and teammate-calling authorization snapshot (ADR-0228 D1 · D3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntitlementAgentClass {
    Team,
    Personal {
        owner_member_id: Uuid,
        teammate_call_enabled: bool,
        owner_active_non_guest: bool,
    },
    Pending,
}

/// Authoritative cost bearer for one model call (ADR-0228 D3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CostBearer {
    /// Owner bears personal key and personal subscription calls (even when teammate calling is on).
    Owner { member_id: Uuid },
    /// Invoking human member bears team-credit calls.
    Caller { member_id: Uuid },
    /// Server-initiated automated work (welcome, summary, memory consolidation, diagnostic).
    WorkspaceOwned,
}

/// Work/job authorization binding checked against live call parameters (ADR-0228 D2 · D3, #7790).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkAuthorizationBinding {
    pub bound_workspace_id: Uuid,
    pub bound_run_id: Uuid,
    pub bound_requester_id: Option<Uuid>,
    /// Inclusive expiry cutoff: when `now_ms >= expires_at_ms`, the authorization cannot be reused.
    pub expires_at_ms: Option<i64>,
}

/// Device team-memory delivery policy snapshot (ADR-0228 D3 · 265줄, #7790).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeviceTeamMemoryPolicy {
    pub admin_grant_active: bool,
    pub admin_device_delivery_allowed: bool,
    pub caller_readable_chars: usize,
    pub caller_unreadable_chars: usize,
}

/// Compute team-memory characters permitted for `site`.
///
/// On [`EntitlementExecutionSite::OwnerDevice`], returns `0` unless both the admin team-memory
/// grant and the separate admin device-delivery approval are active; even when allowed,
/// caller-unreadable characters are always excluded (`0` chars).
pub fn allowed_device_team_memory_chars(
    site: EntitlementExecutionSite,
    policy: DeviceTeamMemoryPolicy,
) -> usize {
    if !policy.admin_grant_active {
        return 0;
    }
    if site == EntitlementExecutionSite::OwnerDevice && !policy.admin_device_delivery_allowed {
        return 0;
    }
    policy.caller_readable_chars
}

/// Full input shared by model entitlement preview and pre-send execution (로5, #7790).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelEntitlementInput {
    pub run_id: Uuid,
    pub execution_site: EntitlementExecutionSite,
    pub agent_class: EntitlementAgentClass,
    pub agent_active: bool,
    pub channel_archived: bool,
    pub caller_can_read_channel: bool,
    pub work_binding: WorkAuthorizationBinding,
    pub device_memory: Option<DeviceTeamMemoryPolicy>,
    /// In [`EntitlementEvalPhase::PreSend`] under [`TeamLimitMode::PerMember`], must be `true`
    /// (caller-share reservation confirmed) before transmitting.
    pub member_reservation_confirmed: bool,
    pub evaluation: CandidateEvaluationInput,
}

/// Shared verdict returned by both [`preview_model_entitlement`] and
/// [`evaluate_model_entitlement_pre_send`]. Holds zero secrets or fingerprints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelEntitlementDecision {
    pub phase: EntitlementEvalPhase,
    pub allowed: bool,
    pub selected_key_id: Option<Uuid>,
    pub stop_reason: Option<ModelKeyStopReason>,
    pub cost_bearer: Option<CostBearer>,
    pub requires_member_reservation: bool,
    /// Preview always performs 0 reservations.
    pub reservations_made: usize,
    /// Single-key / stopped paths never fall back to unspecified environment keys.
    pub env_fallback_allowed: bool,
    /// Team keys (original or sub-key) are never delivered to a user's device.
    pub deliver_team_key_to_device: bool,
    pub allowed_device_memory_chars: usize,
    pub single_key_verdict: Option<KeyLimitVerdict>,
}

fn select_and_judge_key(
    eval_in: &CandidateEvaluationInput,
    required_key_id: Option<Uuid>,
) -> Result<(Uuid, KeyLimitVerdict), (ModelKeyStopReason, Option<KeyLimitVerdict>)> {
    let eval = evaluate_candidates(eval_in);
    let sel_id = eval
        .selected_key_id
        .filter(|id| required_key_id.is_none_or(|req| *id == req))
        .ok_or((
            eval.stop_reason
                .unwrap_or(ModelKeyStopReason::PermissionDenied),
            None,
        ))?;
    let sel_cand = eval_in
        .candidates
        .iter()
        .find(|c| c.key_id == sel_id)
        .ok_or((ModelKeyStopReason::PermissionDenied, None))?;
    let has_any_cap = sel_cand.optional_limit_micro_usd.is_some()
        || eval_in.task_budget.is_some()
        || eval_in.workspace_monthly_cap.is_some();
    // When failover/ledger reservation is off and NO cap applies, `evaluate_candidates` has already
    // verified every non-cost entitlement rule (model allow-list, usage flags, PerMember, cooldown,
    // confirmation hold, pin, owner-only). Pricing is still required whenever failover/ledger
    // reservation is on or any cap applies (ADR-0147 D2, #7790).
    let (verdict, _) = if !eval_in.live_key_failover_enabled
        && !has_any_cap
        && eval_in.estimated_max_cost_micro_usd.is_none()
    {
        (KeyLimitVerdict::Fits, 0)
    } else {
        judge_single_key_pre_call(
            sel_cand,
            eval_in.estimated_max_cost_micro_usd,
            eval_in.task_budget,
            eval_in.workspace_monthly_cap,
            eval_in.now_ms,
        )
    };
    if verdict != KeyLimitVerdict::Fits {
        return Err((
            verdict
                .stop_reason()
                .unwrap_or(ModelKeyStopReason::BudgetExceeded),
            Some(verdict),
        ));
    }
    Ok((sel_id, verdict))
}

/// Single shared rule set for both entitlement preview and pre-send execution (ADR-0228 D3, #7790).
///
/// Combines liveness, channel archive/readability, work binding/expiry, teammate-calling gate,
/// cost-bearer attribution, [`evaluate_candidates`], and [`judge_single_key_pre_call`].
pub fn evaluate_model_entitlement(
    phase: EntitlementEvalPhase,
    input: &ModelEntitlementInput,
) -> ModelEntitlementDecision {
    let deny =
        |stop_reason: ModelKeyStopReason,
         requires_member_reservation: bool,
         single_key_verdict: Option<KeyLimitVerdict>| ModelEntitlementDecision {
            phase,
            allowed: false,
            selected_key_id: None,
            stop_reason: Some(stop_reason),
            cost_bearer: None,
            requires_member_reservation,
            reservations_made: 0,
            env_fallback_allowed: false,
            deliver_team_key_to_device: false,
            allowed_device_memory_chars: 0,
            single_key_verdict,
        };

    if !input.agent_active || input.channel_archived || !input.caller_can_read_channel {
        return deny(ModelKeyStopReason::PermissionDenied, false, None);
    }
    if input.work_binding.bound_workspace_id != input.evaluation.workspace_id
        || input.work_binding.bound_run_id != input.run_id
        || input.work_binding.bound_requester_id != input.evaluation.caller_member_id
        || input
            .work_binding
            .expires_at_ms
            .is_some_and(|exp| input.evaluation.now_ms >= exp)
    {
        return deny(ModelKeyStopReason::PermissionDenied, false, None);
    }

    let personal_owner_teammate_on = match input.agent_class {
        EntitlementAgentClass::Pending => {
            return deny(ModelKeyStopReason::PermissionDenied, false, None);
        }
        EntitlementAgentClass::Personal {
            owner_member_id,
            teammate_call_enabled,
            owner_active_non_guest,
        } => {
            let Some(caller) = input.evaluation.caller_member_id else {
                return deny(ModelKeyStopReason::PermissionDenied, false, None);
            };
            if !owner_active_non_guest || (caller != owner_member_id && !teammate_call_enabled) {
                return deny(ModelKeyStopReason::PermissionDenied, false, None);
            }
            Some((owner_member_id, teammate_call_enabled))
        }
        EntitlementAgentClass::Team => None,
    };

    let allowed_device_memory_chars = input
        .device_memory
        .map(|policy| allowed_device_team_memory_chars(input.execution_site, policy))
        .unwrap_or(0);
    let allow = |selected_key_id, cost_bearer, requires_member_reservation, single_key_verdict| {
        ModelEntitlementDecision {
            phase,
            allowed: true,
            selected_key_id,
            stop_reason: None,
            cost_bearer: Some(cost_bearer),
            requires_member_reservation,
            reservations_made: 0,
            env_fallback_allowed: false,
            deliver_team_key_to_device: false,
            allowed_device_memory_chars,
            single_key_verdict,
        }
    };

    match input.evaluation.entitlement {
        SelectedEntitlement::ExternalSubscriptionOrSelfAuth => {
            if input.evaluation.model.trim().is_empty() {
                return deny(ModelKeyStopReason::PermissionDenied, false, None);
            }
            let bearer = match personal_owner_teammate_on {
                Some((owner_member_id, _)) => CostBearer::Owner {
                    member_id: owner_member_id,
                },
                None => CostBearer::WorkspaceOwned,
            };
            allow(None, bearer, false, None)
        }

        SelectedEntitlement::LegacyPersonalAssigned {
            owner_member_id,
            assigned_key_id,
        } => {
            // ADR-0228 D3 · ADR-0147 증보 2026-12-02: legacy admin-assigned personal keys
            // (`personal_provider_link`) are strictly owner-only — distinct from self-registered
            // personal keys or shared-allowed entitlements, even when teammate calling is on.
            if let Some((agent_owner, _)) = personal_owner_teammate_on {
                if agent_owner != owner_member_id {
                    return deny(ModelKeyStopReason::PermissionDenied, false, None);
                }
            }
            if input.evaluation.caller_member_id != Some(owner_member_id) {
                return deny(ModelKeyStopReason::PermissionDenied, false, None);
            }
            match select_and_judge_key(&input.evaluation, Some(assigned_key_id)) {
                Ok((sel_id, verdict)) => allow(
                    Some(sel_id),
                    CostBearer::Owner {
                        member_id: owner_member_id,
                    },
                    false,
                    Some(verdict),
                ),
                Err((reason, verdict)) => deny(reason, false, verdict),
            }
        }

        SelectedEntitlement::TeamCredit {
            limit_mode,
            attribution,
        }
        | SelectedEntitlement::PinnedLink {
            uses_team_credit: true,
            limit_mode,
            attribution,
            ..
        } => {
            let bearer = match attribution {
                TeamCostAttribution::HumanMember { member_id } => {
                    if input.evaluation.caller_member_id != Some(member_id) {
                        return deny(ModelKeyStopReason::PermissionDenied, false, None);
                    }
                    CostBearer::Caller { member_id }
                }
                TeamCostAttribution::WorkspaceOwned => {
                    if input.evaluation.purpose != KeyUsagePurpose::AutomatedWork {
                        return deny(ModelKeyStopReason::PermissionDenied, false, None);
                    }
                    CostBearer::WorkspaceOwned
                }
                TeamCostAttribution::Unidentified => {
                    return deny(ModelKeyStopReason::BudgetExceeded, false, None);
                }
            };
            let requires_member_res = limit_mode == TeamLimitMode::PerMember
                && matches!(attribution, TeamCostAttribution::HumanMember { .. });
            match select_and_judge_key(&input.evaluation, None) {
                Ok((sel_id, verdict)) => {
                    if phase == EntitlementEvalPhase::PreSend
                        && requires_member_res
                        && !input.member_reservation_confirmed
                    {
                        return deny(
                            ModelKeyStopReason::MemberLimitReached,
                            requires_member_res,
                            Some(verdict),
                        );
                    }
                    allow(Some(sel_id), bearer, requires_member_res, Some(verdict))
                }
                Err((reason, verdict)) => deny(reason, requires_member_res, verdict),
            }
        }

        SelectedEntitlement::PinnedLink {
            uses_team_credit: false,
            ..
        } => {
            let bearer = match personal_owner_teammate_on {
                Some((owner_member_id, _)) => CostBearer::Owner {
                    member_id: owner_member_id,
                },
                None => CostBearer::WorkspaceOwned,
            };
            match select_and_judge_key(&input.evaluation, None) {
                Ok((sel_id, verdict)) => allow(Some(sel_id), bearer, false, Some(verdict)),
                Err((reason, verdict)) => deny(reason, false, verdict),
            }
        }
    }
}

/// Preview model entitlement without creating any ledger reservation (로5, #7790).
pub fn preview_model_entitlement(input: &ModelEntitlementInput) -> ModelEntitlementDecision {
    evaluate_model_entitlement(EntitlementEvalPhase::Preview, input)
}

/// Authoritative pre-send model entitlement check sharing the exact preview rule set (로5, #7790).
pub fn evaluate_model_entitlement_pre_send(
    input: &ModelEntitlementInput,
) -> ModelEntitlementDecision {
    evaluate_model_entitlement(EntitlementEvalPhase::PreSend, input)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW_MS: i64 = 1_700_000_000_000;

    fn ws_a() -> Uuid {
        Uuid::from_u128(0xAAAA)
    }

    fn ws_b() -> Uuid {
        Uuid::from_u128(0xBBBB)
    }

    fn human_1() -> Uuid {
        Uuid::from_u128(0x1001)
    }

    fn human_2() -> Uuid {
        Uuid::from_u128(0x1002)
    }

    fn key(n: u128) -> Uuid {
        Uuid::from_u128(0x9000 + n)
    }

    fn team_key(
        id: Uuid,
        workspace_id: Option<Uuid>,
        source: KeyCandidateSource,
        enabled: bool,
        billing_org: BillingOrg,
    ) -> KeyCandidate {
        KeyCandidate {
            key_id: id,
            workspace_id,
            source,
            provider: "openai".to_string(),
            allowed_models: ModelAllowance::AllowList(vec!["gpt-5".to_string()]),
            enabled,
            revoked: false,
            workspace_suspended: false,
            usage_flags: KeyUsageFlags::default(),
            billing_org,
            confirmed_spent_micro_usd: 0,
            optional_limit_micro_usd: None,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            unknown_count: 0,
            confirmation_hold: false,
            last_unknown_at_ms: None,
        }
    }

    fn base_team_input(candidates: Vec<KeyCandidate>) -> CandidateEvaluationInput {
        CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id: ws_a(),
            caller_member_id: Some(human_1()),
            entitlement: SelectedEntitlement::TeamCredit {
                limit_mode: TeamLimitMode::Free,
                attribution: TeamCostAttribution::HumanMember {
                    member_id: human_1(),
                },
            },
            provider: "openai".to_string(),
            model: "gpt-5".to_string(),
            purpose: KeyUsagePurpose::TeamAgentReply,
            estimated_max_cost_micro_usd: Some(2_000_000),
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: None,
            now_ms: NOW_MS,
            live_key_failover_enabled: true,
            candidates,
        }
    }

    /// Acceptance 1: primary 1 + fallbacks 8 (5 enabled, 3 disabled) ordering,
    /// plus strict exclusion of disabled/purpose-off/wrong-provider/wrong-model/
    /// other-workspace/other-person/unspecified-env/legacy-subscription keys.
    #[test]
    fn team_primary_plus_eight_fallbacks_matches_decision_table_and_excludes_disallowed_keys() {
        let mut candidates = vec![
            // Out-of-order positions to prove deterministic sorting.
            team_key(
                key(8),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamFallback { position: 8 },
                true,
                BillingOrg::parse(Some("org-8")),
            ),
            team_key(
                key(2),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamFallback { position: 2 },
                false, // disabled 1
                BillingOrg::parse(Some("org-2")),
            ),
            team_key(
                key(5),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamFallback { position: 5 },
                true,
                BillingOrg::parse(Some("org-5")),
            ),
            team_key(
                key(0),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamPrimary,
                true,
                BillingOrg::parse(Some("org-0")),
            ),
            team_key(
                key(1),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
                true,
                BillingOrg::parse(Some("org-1")),
            ),
            team_key(
                key(4),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamFallback { position: 4 },
                false, // disabled 2
                BillingOrg::parse(Some("org-4")),
            ),
            team_key(
                key(3),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamFallback { position: 3 },
                true,
                BillingOrg::parse(Some("org-3")),
            ),
            team_key(
                key(6),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamFallback { position: 6 },
                false, // disabled 3
                BillingOrg::parse(Some("org-6")),
            ),
            team_key(
                key(7),
                Some(ws_a()),
                KeyCandidateSource::WorkspaceTeamFallback { position: 7 },
                true,
                BillingOrg::parse(Some("org-7")),
            ),
        ];

        // Purpose turned off for TeamAgentReply.
        let mut purpose_off = team_key(
            key(101),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-purpose")),
        );
        purpose_off.usage_flags.team_agent_reply = false;
        candidates.push(purpose_off);

        // Wrong provider.
        let mut wrong_provider = team_key(
            key(102),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-prov")),
        );
        wrong_provider.provider = "anthropic".to_string();
        candidates.push(wrong_provider);

        // Wrong model.
        let mut wrong_model = team_key(
            key(103),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-model")),
        );
        wrong_model.allowed_models = ModelAllowance::AllowList(vec!["gpt-4o-mini".to_string()]);
        candidates.push(wrong_model);

        // Other workspace's team key.
        candidates.push(team_key(
            key(104),
            Some(ws_b()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-ws-b")),
        ));

        // Another person's personal keys (legacy + direct).
        candidates.push(team_key(
            key(105),
            Some(ws_a()),
            KeyCandidateSource::LegacyPersonalAssigned {
                owner_member_id: human_2(),
            },
            true,
            BillingOrg::parse(Some("org-h2")),
        ));
        candidates.push(team_key(
            key(106),
            Some(ws_a()),
            KeyCandidateSource::DirectPersonalKey {
                owner_member_id: human_2(),
            },
            true,
            BillingOrg::parse(Some("org-h2d")),
        ));

        // Unspecified environment key & legacy server subscription envelope.
        candidates.push(team_key(
            key(107),
            None,
            KeyCandidateSource::UnspecifiedEnvironment,
            true,
            BillingOrg::parse(Some("org-env")),
        ));
        candidates.push(team_key(
            key(108),
            None,
            KeyCandidateSource::LegacyServerSubscriptionEnvelope,
            true,
            BillingOrg::parse(Some("org-sub")),
        ));

        // Installation key must NOT sneak in while workspace has own team keys.
        candidates.push(team_key(
            key(109),
            None,
            KeyCandidateSource::InstallTeamPrimary,
            true,
            BillingOrg::parse(Some("org-inst")),
        ));

        // Fallback position 9 exceeds MAX_TEAM_FALLBACK_KEYS (8).
        candidates.push(team_key(
            key(110),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 9 },
            true,
            BillingOrg::parse(Some("org-pos9")),
        ));

        let input = base_team_input(candidates);
        let result = evaluate_candidates(&input);

        assert_eq!(
            result.ordered_candidate_ids,
            vec![key(0), key(1), key(3), key(5), key(7), key(8)],
            "exact order: primary 1 -> 5 enabled fallbacks (positions 1,3,5,7,8)"
        );
        assert_eq!(result.selected_key_id, Some(key(0)));
        assert_eq!(result.stop_reason, None);
    }

    /// Purpose flags work per-purpose: turning off one purpose excludes only that purpose.
    #[test]
    fn purpose_flags_filter_each_of_the_three_purposes_independently() {
        let mut k = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-a")),
        );
        k.usage_flags.voice_transcription = false;

        let mut voice_input = base_team_input(vec![k.clone()]);
        voice_input.purpose = KeyUsagePurpose::VoiceTranscription;
        assert!(order_eligible_candidates(&voice_input).is_empty());

        let mut auto_input = base_team_input(vec![k.clone()]);
        auto_input.purpose = KeyUsagePurpose::AutomatedWork;
        assert_eq!(order_eligible_candidates(&auto_input).len(), 1);

        let reply_input = base_team_input(vec![k]);
        assert_eq!(order_eligible_candidates(&reply_input).len(), 1);
    }

    /// Acceptance 2: pinned link and legacy personal assigned have 0 next candidates
    /// on absence, revocation, limit exhaustion, or any failure.
    #[test]
    fn pinned_and_legacy_personal_never_advance_to_a_next_candidate() {
        let fallback_team = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-other")),
        );

        // 1) Pinned link: present + exhausted limit -> 0 next candidates.
        let mut pinned_primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-a")),
        );
        pinned_primary.optional_limit_micro_usd = Some(10_000_000);
        pinned_primary.confirmed_spent_micro_usd = 10_000_000;

        let mut pinned_input = base_team_input(vec![pinned_primary.clone(), fallback_team.clone()]);
        pinned_input.entitlement = SelectedEntitlement::PinnedLink {
            pinned_key_id: key(0),
            uses_team_credit: true,
            limit_mode: TeamLimitMode::Free,
            attribution: TeamCostAttribution::HumanMember {
                member_id: human_1(),
            },
        };
        let pre = evaluate_candidates(&pinned_input);
        assert_eq!(pre.ordered_candidate_ids, vec![key(0)]);
        assert_eq!(pre.selected_key_id, None);
        assert_eq!(pre.stop_reason, Some(ModelKeyStopReason::KeyLimitReached));
        assert_eq!(pre.next_candidate_evaluations, 0);

        // Pinned link post-failure (even PreExecutionInsufficientBalance) -> 0 next candidates.
        pinned_input.candidates[0].optional_limit_micro_usd = None;
        let post = evaluate_after_attempt_failure(
            &pinned_input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(post.next_key_id, None);
        assert_eq!(post.next_candidate_evaluations, 0);

        // Pinned link absent / revoked -> 0 candidates.
        pinned_input.candidates[0].revoked = true;
        let revoked_pre = evaluate_candidates(&pinned_input);
        assert!(revoked_pre.ordered_candidate_ids.is_empty());
        assert_eq!(revoked_pre.selected_key_id, None);
        assert_eq!(revoked_pre.next_candidate_evaluations, 0);

        // 2) Legacy personal assigned: positive control for owner, negative control for teammate,
        // and 0 next candidates on limit / revocation / failure.
        let mut legacy = team_key(
            key(50),
            Some(ws_a()),
            KeyCandidateSource::LegacyPersonalAssigned {
                owner_member_id: human_1(),
            },
            true,
            BillingOrg::parse(Some("org-p1")),
        );
        let mut legacy_input = base_team_input(vec![legacy.clone(), fallback_team.clone()]);
        legacy_input.entitlement = SelectedEntitlement::LegacyPersonalAssigned {
            owner_member_id: human_1(),
            assigned_key_id: key(50),
        };
        // Positive control: owner gets exactly 1 candidate.
        let owner_ok = evaluate_candidates(&legacy_input);
        assert_eq!(owner_ok.ordered_candidate_ids, vec![key(50)]);
        assert_eq!(owner_ok.selected_key_id, Some(key(50)));

        // Negative control: another human calling owner's legacy key -> 0 candidates.
        let mut wrong_caller = legacy_input.clone();
        wrong_caller.caller_member_id = Some(human_2());
        assert!(order_eligible_candidates(&wrong_caller).is_empty());

        // Legacy personal limit reached -> 0 next candidates.
        legacy.optional_limit_micro_usd = Some(5_000_000);
        legacy.confirmed_spent_micro_usd = 5_000_000;
        let mut legacy_limited = legacy_input.clone();
        legacy_limited.candidates = vec![legacy.clone(), fallback_team.clone()];
        let legacy_limit_res = evaluate_candidates(&legacy_limited);
        assert_eq!(legacy_limit_res.selected_key_id, None);
        assert_eq!(legacy_limit_res.next_candidate_evaluations, 0);

        // Legacy personal post-failure -> 0 next candidates.
        let legacy_post = evaluate_after_attempt_failure(
            &legacy_input,
            key(50),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(legacy_post.next_key_id, None);
        assert_eq!(legacy_post.next_candidate_evaluations, 0);
    }

    /// Acceptance 3 (#6469) & Acceptance 1 (#6475): all closed stop reasons are distinct;
    /// pre-send opens next candidate ONLY on KeyLimitReached, and post-attempt failure
    /// evaluation opens next candidate ONLY on PreExecutionInsufficientBalance (NEVER on
    /// KeyLimitReached or any other post-send reason).
    #[test]
    fn nine_reasons_are_distinct_and_only_first_two_open_next_candidate() {
        let mut labels = HashSet::new();
        for reason in ModelKeyStopReason::ALL {
            assert!(
                labels.insert(reason.as_str()),
                "duplicate label for {reason:?}"
            );
        }
        assert_eq!(labels.len(), 9);
        assert_eq!(
            ModelKeyStopReason::ALL
                .into_iter()
                .filter(|r| r.allows_next_candidate())
                .collect::<Vec<_>>(),
            vec![
                ModelKeyStopReason::KeyLimitReached,
                ModelKeyStopReason::PreExecutionInsufficientBalance,
            ]
        );
        assert_eq!(
            ModelKeyStopReason::ALL
                .into_iter()
                .filter(|r| r.allows_next_candidate_before_send())
                .collect::<Vec<_>>(),
            vec![ModelKeyStopReason::KeyLimitReached]
        );
        assert_eq!(
            ModelKeyStopReason::ALL
                .into_iter()
                .filter(|r| r.allows_next_candidate_after_send())
                .collect::<Vec<_>>(),
            vec![ModelKeyStopReason::PreExecutionInsufficientBalance]
        );

        let primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        let fallback = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );
        let input = base_team_input(vec![primary.clone(), fallback.clone()]);

        // Pre-send KeyLimitReached still opens the next candidate once.
        let mut pre_limit_primary = primary;
        pre_limit_primary.optional_limit_micro_usd = Some(10_000_000);
        pre_limit_primary.confirmed_spent_micro_usd = 10_000_000;
        let pre_res = evaluate_candidates(&base_team_input(vec![pre_limit_primary, fallback]));
        assert_eq!(pre_res.selected_key_id, Some(key(1)));
        assert_eq!(pre_res.next_candidate_evaluations, 1);

        // Post-attempt failure evaluation: ONLY PreExecutionInsufficientBalance opens a next
        // candidate; KeyLimitReached and every other failure reason stop with 0 evaluations.
        let cases = [
            (
                LiveCallFailure::KeyLimitReached,
                ModelKeyStopReason::KeyLimitReached,
                true,  // allows_next_candidate (before send only)
                false, // allows_next_candidate_after_send -> MUST NOT open after send
            ),
            (
                LiveCallFailure::PreExecutionInsufficientBalance,
                ModelKeyStopReason::PreExecutionInsufficientBalance,
                true,
                true, // the ONLY reason that opens post-attempt failover
            ),
            (
                LiveCallFailure::UnknownAfterSend,
                ModelKeyStopReason::Unknown,
                false,
                false,
            ),
            (
                LiveCallFailure::PartialOutput,
                ModelKeyStopReason::PartialOutput,
                false,
                false,
            ),
            (
                LiveCallFailure::PermissionDenied,
                ModelKeyStopReason::PermissionDenied,
                false,
                false,
            ),
            (
                LiveCallFailure::LatencyOrRateLimit,
                ModelKeyStopReason::LatencyOrRateLimit,
                false,
                false,
            ),
            (
                LiveCallFailure::MemberLimitReached,
                ModelKeyStopReason::MemberLimitReached,
                false,
                false,
            ),
            (
                LiveCallFailure::BudgetExceeded,
                ModelKeyStopReason::BudgetExceeded,
                false,
                false,
            ),
        ];

        for (failure, expected_reason, expected_any_open, expected_post_send_open) in cases {
            let classified = classify_live_call_failure(failure);
            assert_eq!(classified, expected_reason);
            assert_eq!(
                classified.allows_next_candidate(),
                expected_any_open,
                "reason={classified:?}"
            );
            assert_eq!(
                classified.allows_next_candidate_after_send(),
                expected_post_send_open,
                "post-send reason={classified:?}"
            );

            let decision = evaluate_after_attempt_failure(
                &input,
                key(0),
                failure,
                &JobFailoverContext::first_failover_consented(),
            );
            if expected_post_send_open {
                assert_eq!(
                    decision.next_candidate_evaluations, 1,
                    "{classified:?} must evaluate the next candidate once after send"
                );
                assert_eq!(decision.next_key_id, Some(key(1)));
            } else {
                assert_eq!(
                    decision.next_candidate_evaluations, 0,
                    "{classified:?} must NOT open a next candidate evaluation after send"
                );
                assert_eq!(decision.next_key_id, None);
                assert_eq!(decision.stop_reason, Some(expected_reason));
            }
        }
    }

    /// Acceptance 4: boundary values for optional limit, 0-limit vs no-limit,
    /// per-request skip with 0 spend increase, and stop on active/unknown reservations
    /// plus 15-minute cooldown and 4-unknown confirmation hold.
    #[test]
    fn key_limit_and_reservation_boundaries_match_adr_0147_table() {
        let fallback = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );

        // (a) 0-dollar limit skips even at 0 spent; distinct from None (no limit).
        let mut zero_limit = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        zero_limit.optional_limit_micro_usd = Some(0);
        zero_limit.confirmed_spent_micro_usd = 0;
        let zero_res = evaluate_candidates(&base_team_input(vec![zero_limit, fallback.clone()]));
        assert_eq!(zero_res.selected_key_id, Some(key(1)));
        assert_eq!(zero_res.next_candidate_evaluations, 1);
        assert_eq!(
            zero_res.decisions[0].detail,
            CandidateDecisionDetail::KeyLimitExhausted
        );

        let no_limit = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        let no_limit_res = evaluate_candidates(&base_team_input(vec![no_limit, fallback.clone()]));
        assert_eq!(no_limit_res.selected_key_id, Some(key(0)));
        assert_eq!(no_limit_res.next_candidate_evaluations, 0);

        // (b) Limit 10, confirmed 8: max 2 fits (exact equality passes); max 2.4 skips this
        // request only with 0 spend increase.
        let mut partial_spent = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        partial_spent.optional_limit_micro_usd = Some(10_000_000);
        partial_spent.confirmed_spent_micro_usd = 8_000_000;

        let mut fits_input = base_team_input(vec![partial_spent.clone(), fallback.clone()]);
        fits_input.estimated_max_cost_micro_usd = Some(2_000_000);
        let fits_res = evaluate_candidates(&fits_input);
        assert_eq!(fits_res.selected_key_id, Some(key(0)));
        assert_eq!(fits_res.next_candidate_evaluations, 0);

        let mut skip_input = base_team_input(vec![partial_spent.clone(), fallback.clone()]);
        skip_input.estimated_max_cost_micro_usd = Some(2_400_000);
        let skip_res = evaluate_candidates(&skip_input);
        assert_eq!(skip_res.selected_key_id, Some(key(1)));
        assert_eq!(skip_res.next_candidate_evaluations, 1);
        assert_eq!(
            skip_res.decisions[0].detail,
            CandidateDecisionDetail::RequestMaxExceedsRemainingConfirmedLimit
        );
        assert_eq!(skip_res.decisions[0].spent_delta_micro_usd, 0);

        // (b2) #6475 Acceptance 3: exact equality WITH reservations included fits (<= limit),
        // while +1 micro-USD stops without advancing to a next candidate.
        let mut active_exact = partial_spent.clone();
        active_exact.confirmed_spent_micro_usd = 5_000_000;
        active_exact.active_reserved_micro_usd = 3_000_000;
        active_exact.unknown_reserved_micro_usd = 0;

        let mut active_exact_in = base_team_input(vec![active_exact.clone(), fallback.clone()]);
        active_exact_in.estimated_max_cost_micro_usd = Some(2_000_000); // 5 + 3 + 0 + 2 == 10
        let active_exact_res = evaluate_candidates(&active_exact_in);
        assert_eq!(active_exact_res.selected_key_id, Some(key(0)));
        assert_eq!(active_exact_res.stop_reason, None);
        assert_eq!(active_exact_res.next_candidate_evaluations, 0);

        active_exact_in.estimated_max_cost_micro_usd = Some(2_000_001); // 10_000_001 > 10
        let active_over_res = evaluate_candidates(&active_exact_in);
        assert_eq!(active_over_res.selected_key_id, None);
        assert_eq!(
            active_over_res.stop_reason,
            Some(ModelKeyStopReason::ActiveReservationHeld)
        );
        assert_eq!(active_over_res.next_candidate_evaluations, 0);

        let mut mixed_exact = partial_spent.clone();
        mixed_exact.confirmed_spent_micro_usd = 5_000_000;
        mixed_exact.active_reserved_micro_usd = 2_000_000;
        mixed_exact.unknown_reserved_micro_usd = 1_000_000;
        mixed_exact.unknown_count = 1;
        mixed_exact.last_unknown_at_ms = Some(NOW_MS - UNKNOWN_COOLDOWN_MS); // 15m cooldown over

        let mut mixed_exact_in = base_team_input(vec![mixed_exact.clone(), fallback.clone()]);
        mixed_exact_in.estimated_max_cost_micro_usd = Some(2_000_000); // 5 + 2 + 1 + 2 == 10
        let mixed_exact_res = evaluate_candidates(&mixed_exact_in);
        assert_eq!(mixed_exact_res.selected_key_id, Some(key(0)));
        assert_eq!(mixed_exact_res.stop_reason, None);
        assert_eq!(mixed_exact_res.next_candidate_evaluations, 0);

        mixed_exact_in.estimated_max_cost_micro_usd = Some(2_000_001); // blocked by unknown hold
        let mixed_over_res = evaluate_candidates(&mixed_exact_in);
        assert_eq!(mixed_over_res.selected_key_id, None);
        assert_eq!(
            mixed_over_res.stop_reason,
            Some(ModelKeyStopReason::Unknown)
        );
        assert_eq!(
            mixed_over_res.decisions[0].detail,
            CandidateDecisionDetail::BlockedByUnknownReservation
        );
        assert_eq!(mixed_over_res.next_candidate_evaluations, 0);

        // BudgetWindowState exact equality with reservations included.
        let window_with_holds = BudgetWindowState {
            limit_micro_usd: 10_000_000,
            confirmed_spent_micro_usd: 5_000_000,
            active_reserved_micro_usd: 2_000_000,
            unknown_reserved_micro_usd: 1_000_000,
        };
        assert!(window_with_holds.can_reserve(2_000_000)); // 5 + 2 + 1 + 2 == 10
        assert!(!window_with_holds.can_reserve(2_000_001)); // 10_000_001 > 10

        let mut ws_cap_exact = base_team_input(vec![fallback.clone()]);
        ws_cap_exact.workspace_monthly_cap = Some(window_with_holds);
        ws_cap_exact.estimated_max_cost_micro_usd = Some(2_000_000);
        assert_eq!(
            evaluate_candidates(&ws_cap_exact).selected_key_id,
            Some(key(1))
        );
        ws_cap_exact.estimated_max_cost_micro_usd = Some(2_000_001);
        assert_eq!(
            evaluate_candidates(&ws_cap_exact).stop_reason,
            Some(ModelKeyStopReason::BudgetExceeded)
        );

        // (c) Confirmed 6 < limit 10, request 2 fits confirmed (6+2 <= 10),
        // but unknown reservation 3 makes 6+3+2 = 11 > 10 -> STOP (Unknown), 0 next checks!
        let mut unknown_blocked = partial_spent.clone();
        unknown_blocked.confirmed_spent_micro_usd = 6_000_000;
        unknown_blocked.unknown_reserved_micro_usd = 3_000_000;
        let unknown_res =
            evaluate_candidates(&base_team_input(vec![unknown_blocked, fallback.clone()]));
        assert_eq!(unknown_res.selected_key_id, None);
        assert_eq!(unknown_res.stop_reason, Some(ModelKeyStopReason::Unknown));
        assert_eq!(unknown_res.next_candidate_evaluations, 0);
        assert_eq!(
            unknown_res.decisions[0].detail,
            CandidateDecisionDetail::BlockedByUnknownReservation
        );

        // (d) Active reservation alone makes it insufficient -> STOP (ActiveReservationHeld),
        // 0 next checks, and stop_reason alone distinguishes it from Unknown (#6475 Acceptance 4)!
        let mut active_blocked = partial_spent.clone();
        active_blocked.confirmed_spent_micro_usd = 6_000_000;
        active_blocked.active_reserved_micro_usd = 3_000_000;
        let active_res =
            evaluate_candidates(&base_team_input(vec![active_blocked, fallback.clone()]));
        assert_eq!(active_res.selected_key_id, None);
        assert_eq!(
            active_res.stop_reason,
            Some(ModelKeyStopReason::ActiveReservationHeld)
        );
        assert_eq!(active_res.next_candidate_evaluations, 0);
        assert_eq!(
            active_res.decisions[0].detail,
            CandidateDecisionDetail::BlockedByActiveReservation
        );
        assert_ne!(
            active_res.stop_reason, unknown_res.stop_reason,
            "stop_reason alone must distinguish active reservation shortfall from unknown amount hold"
        );
        assert_ne!(
            active_res.stop_reason.unwrap().as_str(),
            unknown_res.stop_reason.unwrap().as_str()
        );

        // (d2) Mixed active + unknown reservations:
        // - Active alone is already over limit (6+3+2=11 > 10) while unknown alone fits (6+1+2=9 <= 10)
        //   -> ActiveReservationHeld.
        let mut active_dominant = partial_spent.clone();
        active_dominant.confirmed_spent_micro_usd = 6_000_000;
        active_dominant.active_reserved_micro_usd = 3_000_000;
        active_dominant.unknown_reserved_micro_usd = 1_000_000;
        let active_dom_res =
            evaluate_candidates(&base_team_input(vec![active_dominant, fallback.clone()]));
        assert_eq!(
            active_dom_res.stop_reason,
            Some(ModelKeyStopReason::ActiveReservationHeld)
        );
        assert_eq!(
            active_dom_res.decisions[0].detail,
            CandidateDecisionDetail::BlockedByActiveReservation
        );
        assert_eq!(active_dom_res.next_candidate_evaluations, 0);

        // - Unknown alone is also over limit (6+3+2=11 > 10) -> Unknown.
        let mut both_dominant = partial_spent.clone();
        both_dominant.confirmed_spent_micro_usd = 6_000_000;
        both_dominant.active_reserved_micro_usd = 3_000_000;
        both_dominant.unknown_reserved_micro_usd = 3_000_000;
        let both_dom_res =
            evaluate_candidates(&base_team_input(vec![both_dominant, fallback.clone()]));
        assert_eq!(both_dom_res.stop_reason, Some(ModelKeyStopReason::Unknown));
        assert_eq!(
            both_dom_res.decisions[0].detail,
            CandidateDecisionDetail::BlockedByUnknownReservation
        );
        assert_eq!(both_dom_res.next_candidate_evaluations, 0);

        // (e) 15-minute cooldown before expiry -> STOP, 0 next candidate checks;
        // at exact 15 minutes -> allowed again.
        let mut cooling = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        cooling.unknown_count = 1;
        cooling.last_unknown_at_ms = Some(NOW_MS - UNKNOWN_COOLDOWN_MS + 1);
        let cooling_res =
            evaluate_candidates(&base_team_input(vec![cooling.clone(), fallback.clone()]));
        assert_eq!(cooling_res.selected_key_id, None);
        assert_eq!(cooling_res.stop_reason, Some(ModelKeyStopReason::Unknown));
        assert_eq!(cooling_res.next_candidate_evaluations, 0);

        cooling.last_unknown_at_ms = Some(NOW_MS - UNKNOWN_COOLDOWN_MS);
        let thawed_res =
            evaluate_candidates(&base_team_input(vec![cooling.clone(), fallback.clone()]));
        assert_eq!(thawed_res.selected_key_id, Some(key(0)));

        // (f) 4 unknowns -> STOP even after 15 minutes and 24 hours, 0 next candidate checks!
        cooling.unknown_count = 4;
        cooling.last_unknown_at_ms = Some(NOW_MS - 48 * 60 * 60 * 1000);
        let hold_res = evaluate_candidates(&base_team_input(vec![cooling, fallback]));
        assert_eq!(hold_res.selected_key_id, None);
        assert_eq!(hold_res.stop_reason, Some(ModelKeyStopReason::Unknown));
        assert_eq!(hold_res.next_candidate_evaluations, 0);
        assert_eq!(
            hold_res.decisions[0].detail,
            CandidateDecisionDetail::UnknownConfirmationHold
        );
    }

    /// Acceptance 5 & 6: member limit, task budget, and workspace monthly cap stop all
    /// candidates (0 fallbacks). In Free mode with no workspace cap, member limit checks = 0
    /// and exhausted primary advances to purpose-enabled fallback; with workspace cap hit,
    /// fallback candidates = 0.
    #[test]
    fn ceilings_and_free_vs_per_member_modes_match_contract() {
        let mut primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        primary.optional_limit_micro_usd = Some(10_000_000);
        primary.confirmed_spent_micro_usd = 10_000_000;

        let fallback = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );

        // Acceptance 6a: Free mode, empty workspace cap, primary limit reached ->
        // member_limit_checks == 0, next candidate is the purpose-enabled fallback.
        let free_res =
            evaluate_candidates(&base_team_input(vec![primary.clone(), fallback.clone()]));
        assert_eq!(free_res.member_limit_checks, 0);
        assert_eq!(free_res.selected_key_id, Some(key(1)));
        assert_eq!(free_res.next_candidate_evaluations, 1);

        // Acceptance 6b: Free mode, workspace monthly cap full -> 0 fallback candidates.
        let mut ws_capped = base_team_input(vec![primary.clone(), fallback.clone()]);
        ws_capped.workspace_monthly_cap = Some(BudgetWindowState {
            limit_micro_usd: 10_000_000,
            confirmed_spent_micro_usd: 10_000_000,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
        });
        let ws_cap_res = evaluate_candidates(&ws_capped);
        assert_eq!(ws_cap_res.member_limit_checks, 0);
        assert_eq!(ws_cap_res.selected_key_id, None);
        assert!(ws_cap_res.ordered_candidate_ids.is_empty());
        assert_eq!(
            ws_cap_res.stop_reason,
            Some(ModelKeyStopReason::BudgetExceeded)
        );
        assert_eq!(ws_cap_res.next_candidate_evaluations, 0);

        // Acceptance 5a: Task budget full -> 0 candidates.
        let mut task_capped = base_team_input(vec![primary.clone(), fallback.clone()]);
        task_capped.task_budget = Some(BudgetWindowState {
            limit_micro_usd: 5_000_000,
            confirmed_spent_micro_usd: 4_000_000,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
        });
        let task_res = evaluate_candidates(&task_capped);
        assert_eq!(task_res.selected_key_id, None);
        assert!(task_res.ordered_candidate_ids.is_empty());
        assert_eq!(
            task_res.stop_reason,
            Some(ModelKeyStopReason::BudgetExceeded)
        );
        assert_eq!(task_res.next_candidate_evaluations, 0);

        // Acceptance 5b: PerMember mode, member limit reached -> 0 candidates, 1 check.
        let mut per_member = base_team_input(vec![primary, fallback]);
        per_member.entitlement = SelectedEntitlement::TeamCredit {
            limit_mode: TeamLimitMode::PerMember,
            attribution: TeamCostAttribution::HumanMember {
                member_id: human_1(),
            },
        };
        per_member.member_quota = Some(MemberQuotaState {
            member_id: human_1(),
            issued_key_active: true,
            budget: BudgetWindowState {
                limit_micro_usd: 10_000_000,
                confirmed_spent_micro_usd: 9_000_000,
                active_reserved_micro_usd: 0,
                unknown_reserved_micro_usd: 0,
            },
        });
        let pm_res = evaluate_candidates(&per_member);
        assert_eq!(pm_res.member_limit_checks, 1);
        assert_eq!(pm_res.selected_key_id, None);
        assert!(pm_res.ordered_candidate_ids.is_empty());
        assert_eq!(
            pm_res.stop_reason,
            Some(ModelKeyStopReason::MemberLimitReached)
        );
        assert_eq!(pm_res.next_candidate_evaluations, 0);

        // Positive control for PerMember: when member has headroom and primary is at key limit,
        // it advances to fallback while keeping the same member's issued key check.
        per_member
            .member_quota
            .as_mut()
            .unwrap()
            .budget
            .confirmed_spent_micro_usd = 5_000_000;
        let pm_ok = evaluate_candidates(&per_member);
        assert_eq!(pm_ok.member_limit_checks, 1);
        assert_eq!(pm_ok.selected_key_id, Some(key(1)));
        assert_eq!(pm_ok.next_candidate_evaluations, 1);
    }

    /// Acceptance 7: same-org and unknown-org candidates are excluded after balance exhaustion;
    /// same-org balances are never double-counted.
    #[test]
    fn billing_org_deduplicates_balance_and_blocks_same_or_unknown_org_failover() {
        let primary_org_a = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("Org-Alpha")),
        );
        let fb1_same_org = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("  org-alpha  ")),
        );
        let fb2_unknown_org = team_key(
            key(2),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 2 },
            true,
            BillingOrg::parse(None),
        );
        let fb3_other_org = team_key(
            key(3),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 3 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );

        assert!(fb2_unknown_org.billing_org.needs_confirmation());
        assert_eq!(
            fb2_unknown_org.billing_org.status_code(),
            "needs_confirmation"
        );

        // Case 1: Only same-org and unknown-org fallbacks exist -> 0 failover candidates.
        let no_diff_input = base_team_input(vec![
            primary_org_a.clone(),
            fb1_same_org.clone(),
            fb2_unknown_org.clone(),
        ]);
        let no_diff = evaluate_after_attempt_failure(
            &no_diff_input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(no_diff.next_key_id, None);
        assert_eq!(no_diff.next_candidate_evaluations, 0);
        assert_eq!(
            no_diff.detail,
            CandidateDecisionDetail::SameOrUnknownBillingOrgExcluded
        );

        // Case 2: Confirmed different org (fb3) behind same-org (fb1) and unknown-org (fb2) ->
        // skips fb1 and fb2, evaluates and selects fb3.
        let with_diff_input = base_team_input(vec![
            primary_org_a,
            fb1_same_org,
            fb2_unknown_org,
            fb3_other_org,
        ]);
        let with_diff = evaluate_after_attempt_failure(
            &with_diff_input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(with_diff.next_key_id, Some(key(3)));
        assert_eq!(with_diff.next_candidate_evaluations, 1);

        // Case 3: Failed key itself has Unknown org -> cannot confirm any other key is different.
        let primary_unknown = team_key(
            key(10),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::Unknown,
        );
        let fb_known = team_key(
            key(11),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );
        let unknown_primary_res = evaluate_after_attempt_failure(
            &base_team_input(vec![primary_unknown, fb_known]),
            key(10),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(unknown_primary_res.next_key_id, None);
        assert_eq!(unknown_primary_res.next_candidate_evaluations, 0);

        // Case 4: Limited key returning insufficient balance before hitting its limit -> STOP.
        let mut limited_primary = team_key(
            key(20),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        limited_primary.optional_limit_micro_usd = Some(50_000_000);
        let other_fb = team_key(
            key(21),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );
        let limited_stop = evaluate_after_attempt_failure(
            &base_team_input(vec![limited_primary, other_fb]),
            key(20),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(limited_stop.next_key_id, None);
        assert_eq!(limited_stop.next_candidate_evaluations, 0);
        assert_eq!(
            limited_stop.detail,
            CandidateDecisionDetail::LimitedKeyInsufficientBalanceStops
        );

        // Case 5: Balance deduplication — two keys in org-alpha count balance once,
        // unknown org is tallied separately as needs_confirmation.
        let summary = summarize_org_balances(&[
            OrgBalanceEntry {
                key_id: key(0),
                billing_org: BillingOrg::parse(Some("org-alpha")),
                remaining_micro_usd: Some(25_000_000),
            },
            OrgBalanceEntry {
                key_id: key(1),
                billing_org: BillingOrg::parse(Some("ORG-ALPHA")),
                remaining_micro_usd: Some(25_000_000),
            },
            OrgBalanceEntry {
                key_id: key(2),
                billing_org: BillingOrg::Unknown,
                remaining_micro_usd: Some(99_000_000),
            },
            OrgBalanceEntry {
                key_id: key(3),
                billing_org: BillingOrg::parse(Some("org-beta")),
                remaining_micro_usd: Some(10_000_000),
            },
        ]);
        assert_eq!(summary.confirmed_total_micro_usd, 35_000_000);
        assert_eq!(summary.counted_orgs, 2);
        assert_eq!(summary.shared_org_duplicates_skipped, 1);
        assert_eq!(summary.needs_confirmation_count, 1);
    }

    /// Acceptance 8: diagnostic probe never increments live transmissions/successes
    /// and never marks a live key exhausted.
    #[test]
    fn diagnostic_probe_is_isolated_from_live_counts_and_key_exhaustion() {
        let mut counters = CallKindCounters::default();
        counters.record(ModelCallKind::DiagnosticProbe, true);
        counters.record(ModelCallKind::DiagnosticProbe, false);
        assert_eq!(counters.diagnostic_probes, 2);
        assert_eq!(counters.live_transmissions, 0);
        assert_eq!(counters.live_successes, 0);

        for probe_reason in [
            None,
            Some("provider_no_credit"),
            Some("provider_unreachable"),
            Some("provider_rate_limited"),
            Some("provider_status_503"),
        ] {
            assert_eq!(
                classify_diagnostic_probe_effect(probe_reason),
                DiagnosticProbeEffect::DiagnosticOnlyNeverExhaustsLiveKey
            );
        }

        let mut probe_input = base_team_input(vec![team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-a")),
        )]);
        probe_input.call_kind = ModelCallKind::DiagnosticProbe;
        let res = evaluate_candidates(&probe_input);
        assert!(res.diagnostic_only);
        assert_eq!(res.selected_key_id, None);
        assert!(res.ordered_candidate_ids.is_empty());
    }

    /// Failover switch defaults to off: when off, limits and stops still apply,
    /// while next-candidate failover evaluations stay 0.
    #[test]
    fn failover_switch_defaults_off_and_holds_next_candidate_at_zero() {
        assert!(!live_key_failover_switch_on(None));
        assert!(!live_key_failover_switch_on(Some("")));
        assert!(!live_key_failover_switch_on(Some("false")));
        assert!(!live_key_failover_switch_on(Some("1")));
        assert!(!live_key_failover_switch_on(Some("TRUE")));
        assert!(live_key_failover_switch_on(Some("true")));
        assert!(live_key_failover_switch_on(Some(" true ")));

        let mut primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        primary.optional_limit_micro_usd = Some(10_000_000);
        primary.confirmed_spent_micro_usd = 10_000_000;

        let fallback = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );

        let mut input = base_team_input(vec![primary, fallback]);
        input.live_key_failover_enabled = false;
        let pre = evaluate_candidates(&input);
        assert_eq!(pre.selected_key_id, None);
        assert_eq!(pre.stop_reason, Some(ModelKeyStopReason::KeyLimitReached));
        assert_eq!(pre.next_candidate_evaluations, 0);
        assert!(pre.failover_blocked_by_switch);

        input.candidates[0].optional_limit_micro_usd = None;
        let post = evaluate_after_attempt_failure(
            &input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(post.next_key_id, None);
        assert_eq!(post.next_candidate_evaluations, 0);
        assert!(post.failover_blocked_by_switch);
    }

    /// Acceptance 9: evaluation output, debug format, and reason strings carry
    /// zero raw key material and zero fingerprints.
    #[test]
    fn evaluation_results_and_logs_contain_zero_secrets_or_fingerprints() {
        let raw_secret = "sk-live-super-secret-6469-never-emit";
        let fp = crate::personal_link::key_fingerprint(raw_secret, "master-6469");

        let mut primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        primary.optional_limit_micro_usd = Some(1_000_000);
        primary.confirmed_spent_micro_usd = 1_000_000;
        let fallback = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );

        let input = base_team_input(vec![primary, fallback]);
        let pre = evaluate_candidates(&input);
        let post = evaluate_after_attempt_failure(
            &input,
            key(0),
            LiveCallFailure::PermissionDenied,
            &JobFailoverContext::first_failover_consented(),
        );
        let rendered = format!("{pre:?}\n{post:?}");
        assert!(!rendered.contains(raw_secret));
        assert!(!rendered.contains(&fp));
    }

    /// Install-level team keys are used ONLY when the workspace has no workspace-scoped team keys.
    #[test]
    fn install_team_keys_serve_workspaces_without_workspace_team_keys() {
        let inst_primary = team_key(
            key(70),
            None,
            KeyCandidateSource::InstallTeamPrimary,
            true,
            BillingOrg::parse(Some("org-inst-0")),
        );
        let inst_fb1 = team_key(
            key(71),
            None,
            KeyCandidateSource::InstallTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-inst-1")),
        );
        let res = evaluate_candidates(&base_team_input(vec![inst_primary, inst_fb1]));
        assert_eq!(res.ordered_candidate_ids, vec![key(70), key(71)]);
        assert_eq!(res.selected_key_id, Some(key(70)));
    }

    /// ADR-0147 D1: once a workspace registers its own team key (even disabled/exhausted),
    /// a stopped call never falls back to installation team keys.
    #[test]
    fn workspace_team_keys_never_fall_back_to_install_team_keys() {
        let ws_primary_disabled = team_key(
            key(80),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            false,
            BillingOrg::parse(Some("org-ws")),
        );
        let inst_primary = team_key(
            key(81),
            None,
            KeyCandidateSource::InstallTeamPrimary,
            true,
            BillingOrg::parse(Some("org-inst")),
        );
        let res = evaluate_candidates(&base_team_input(vec![ws_primary_disabled, inst_primary]));
        assert!(res.ordered_candidate_ids.is_empty());
        assert_eq!(res.selected_key_id, None);
    }

    /// ADR-0135 D1: server-initiated workspace-owned calls never inspect member quota
    /// even in PerMember mode, while obeying workspace monthly cap and purpose flags.
    #[test]
    fn workspace_owned_calls_skip_member_limit_and_obey_workspace_cap() {
        let primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-a")),
        );
        let mut input = base_team_input(vec![primary]);
        input.purpose = KeyUsagePurpose::AutomatedWork;
        input.entitlement = SelectedEntitlement::TeamCredit {
            limit_mode: TeamLimitMode::PerMember,
            attribution: TeamCostAttribution::WorkspaceOwned,
        };
        input.member_quota = None;
        let ok = evaluate_candidates(&input);
        assert_eq!(ok.member_limit_checks, 0);
        assert_eq!(ok.selected_key_id, Some(key(0)));

        input.workspace_monthly_cap = Some(BudgetWindowState {
            limit_micro_usd: 1_000_000,
            confirmed_spent_micro_usd: 1_000_000,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
        });
        let capped = evaluate_candidates(&input);
        assert_eq!(capped.member_limit_checks, 0);
        assert_eq!(capped.selected_key_id, None);
        assert_eq!(capped.stop_reason, Some(ModelKeyStopReason::BudgetExceeded));
    }

    /// ADR-0135 D1: unidentified callers and external subscriptions have 0 server key candidates.
    #[test]
    fn unidentified_caller_and_external_subscription_yield_zero_candidates() {
        let primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-a")),
        );

        let mut unidentified = base_team_input(vec![primary.clone()]);
        unidentified.entitlement = SelectedEntitlement::TeamCredit {
            limit_mode: TeamLimitMode::Free,
            attribution: TeamCostAttribution::Unidentified,
        };
        let u_res = evaluate_candidates(&unidentified);
        assert!(u_res.ordered_candidate_ids.is_empty());
        assert_eq!(u_res.selected_key_id, None);
        assert_eq!(u_res.stop_reason, Some(ModelKeyStopReason::BudgetExceeded));

        let mut sub = base_team_input(vec![primary]);
        sub.entitlement = SelectedEntitlement::ExternalSubscriptionOrSelfAuth;
        let s_res = evaluate_candidates(&sub);
        assert!(s_res.ordered_candidate_ids.is_empty());
        assert_eq!(s_res.selected_key_id, None);
    }

    /// ADR-0135 D2 & ADR-0147 D2: missing unit price / max cost stops whenever any ceiling
    /// (member, task, workspace, or key) applies; passes only when no ceiling is set.
    #[test]
    fn missing_unit_price_stops_whenever_any_ceiling_applies() {
        let mut primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-a")),
        );
        let fallback = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-b")),
        );

        // No ceilings at all + missing price -> allowed.
        let mut no_ceiling = base_team_input(vec![primary.clone(), fallback.clone()]);
        no_ceiling.estimated_max_cost_micro_usd = None;
        assert_eq!(
            evaluate_candidates(&no_ceiling).selected_key_id,
            Some(key(0))
        );

        // Key ceiling + missing price -> stop, 0 next candidate checks.
        primary.optional_limit_micro_usd = Some(10_000_000);
        let mut key_capped = base_team_input(vec![primary, fallback]);
        key_capped.estimated_max_cost_micro_usd = None;
        let res = evaluate_candidates(&key_capped);
        assert_eq!(res.selected_key_id, None);
        assert_eq!(res.stop_reason, Some(ModelKeyStopReason::BudgetExceeded));
        assert_eq!(res.next_candidate_evaluations, 0);
        assert_eq!(
            res.decisions[0].detail,
            CandidateDecisionDetail::MissingUnitPriceOrMaxCost
        );
    }

    /// ADR-0147 D2 #5: explicit confirmation hold stops even if unresolved count dropped to 0;
    /// revoked issued key stops PerMember mode; post-failure re-checks ceilings before failover.
    #[test]
    fn confirmation_hold_revoked_issued_key_and_post_failure_ceiling_recheck_stop() {
        let mut primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        let fallback = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );

        // Confirmation hold with 0 unresolved unknowns still stops.
        primary.unknown_count = 0;
        primary.confirmation_hold = true;
        let hold_res =
            evaluate_candidates(&base_team_input(vec![primary.clone(), fallback.clone()]));
        assert_eq!(hold_res.selected_key_id, None);
        assert_eq!(hold_res.stop_reason, Some(ModelKeyStopReason::Unknown));
        assert_eq!(hold_res.next_candidate_evaluations, 0);
        primary.confirmation_hold = false;

        // Revoked issued key in PerMember mode -> MemberLimitReached, 0 fallbacks.
        let mut revoked_member = base_team_input(vec![primary.clone(), fallback.clone()]);
        revoked_member.entitlement = SelectedEntitlement::TeamCredit {
            limit_mode: TeamLimitMode::PerMember,
            attribution: TeamCostAttribution::HumanMember {
                member_id: human_1(),
            },
        };
        revoked_member.member_quota = Some(MemberQuotaState {
            member_id: human_1(),
            issued_key_active: false,
            budget: BudgetWindowState {
                limit_micro_usd: 100_000_000,
                confirmed_spent_micro_usd: 0,
                active_reserved_micro_usd: 0,
                unknown_reserved_micro_usd: 0,
            },
        });
        let rev_res = evaluate_candidates(&revoked_member);
        assert_eq!(rev_res.member_limit_checks, 1);
        assert_eq!(rev_res.selected_key_id, None);
        assert_eq!(
            rev_res.stop_reason,
            Some(ModelKeyStopReason::MemberLimitReached)
        );
        assert_eq!(rev_res.next_candidate_evaluations, 0);

        // Post-failure ceiling re-check: workspace cap hit between attempts blocks failover.
        let mut post_capped = base_team_input(vec![primary, fallback]);
        post_capped.workspace_monthly_cap = Some(BudgetWindowState {
            limit_micro_usd: 5_000_000,
            confirmed_spent_micro_usd: 5_000_000,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
        });
        let post = evaluate_after_attempt_failure(
            &post_capped,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(post.next_key_id, None);
        assert_eq!(post.stop_reason, Some(ModelKeyStopReason::BudgetExceeded));
        assert_eq!(post.next_candidate_evaluations, 0);
    }

    /// #6475: post-attempt failure opens failover ONLY on PreExecutionInsufficientBalance;
    /// during that failover, a subsequent candidate already at its pre-send key limit is
    /// skipped (0 sends), whereas a candidate held by an active reservation stops with
    /// `ActiveReservationHeld` instead of `Unknown`.
    #[test]
    fn post_attempt_failover_skips_pre_send_key_limit_and_stops_on_active_reservation_hold() {
        let primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        let mut fb1_limit_full = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );
        fb1_limit_full.optional_limit_micro_usd = Some(10_000_000);
        fb1_limit_full.confirmed_spent_micro_usd = 10_000_000;

        let fb2_ready = team_key(
            key(2),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 2 },
            true,
            BillingOrg::parse(Some("org-gamma")),
        );

        // Key 0 fails with PreExecutionInsufficientBalance -> fb1 skipped (pre-send limit),
        // fb2 selected.
        let skip_res = evaluate_after_attempt_failure(
            &base_team_input(vec![primary.clone(), fb1_limit_full, fb2_ready.clone()]),
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(skip_res.next_key_id, Some(key(2)));
        assert_eq!(skip_res.next_candidate_evaluations, 2);

        // Key 0 fails with PreExecutionInsufficientBalance -> fb1 held by active reservation ->
        // stops with ActiveReservationHeld (never Unknown, never advances to fb2).
        let mut fb1_active_held = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );
        fb1_active_held.optional_limit_micro_usd = Some(10_000_000);
        fb1_active_held.confirmed_spent_micro_usd = 6_000_000;
        fb1_active_held.active_reserved_micro_usd = 3_000_000;

        let held_res = evaluate_after_attempt_failure(
            &base_team_input(vec![primary.clone(), fb1_active_held, fb2_ready.clone()]),
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(held_res.next_key_id, None);
        assert_eq!(
            held_res.stop_reason,
            Some(ModelKeyStopReason::ActiveReservationHeld)
        );
        assert_eq!(
            held_res.detail,
            CandidateDecisionDetail::BlockedByActiveReservation
        );
        assert_eq!(held_res.next_candidate_evaluations, 1);

        // Key 0 fails with KeyLimitReached after send -> 0 next candidate evaluations!
        let key_limit_post = evaluate_after_attempt_failure(
            &base_team_input(vec![primary, fb2_ready]),
            key(0),
            LiveCallFailure::KeyLimitReached,
            &JobFailoverContext::first_failover_consented(),
        );
        assert_eq!(key_limit_post.next_key_id, None);
        assert_eq!(
            key_limit_post.stop_reason,
            Some(ModelKeyStopReason::KeyLimitReached)
        );
        assert_eq!(key_limit_post.next_candidate_evaluations, 0);
    }

    /// #7443 AC4 · AC5 · AC7: per-job alternate-key transmission cap (max 1), carried-forward
    /// exhausted billing organization list, and prior consent / app-content-read enforcement.
    #[test]
    fn post_attempt_failover_enforces_job_cap_exhausted_orgs_and_prior_consent() {
        let primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        let fb1_org_beta = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );
        let fb2_org_gamma = team_key(
            key(2),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 2 },
            true,
            BillingOrg::parse(Some("org-gamma")),
        );
        let input = base_team_input(vec![
            primary.clone(),
            fb1_org_beta.clone(),
            fb2_org_gamma.clone(),
        ]);

        // AC4: once 1 alternate transmission was already used in this job, a second failover
        // returns 0 next candidates even when a healthy 3rd org exists.
        let cap_ctx = JobFailoverContext {
            alternate_transmissions_used: 1,
            exhausted_billing_orgs: &[BillingOrg::parse(Some("org-alpha"))],
            prior_consent: FailoverPriorConsent::consented_no_app_content(),
        };
        let capped = evaluate_after_attempt_failure(
            &input,
            key(1),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &cap_ctx,
        );
        assert_eq!(capped.next_key_id, None);
        assert_eq!(
            capped.detail,
            CandidateDecisionDetail::JobAlternateTransmissionCapReached
        );
        assert_eq!(capped.next_candidate_evaluations, 0);

        // AC5: carrying forward `org-beta` in `exhausted_billing_orgs` skips fb1 (org-beta)
        // with 0 evaluations on org-beta and selects fb2 (org-gamma).
        let exhausted = [BillingOrg::parse(Some("org-beta"))];
        let org_ctx = JobFailoverContext {
            alternate_transmissions_used: 0,
            exhausted_billing_orgs: &exhausted,
            prior_consent: FailoverPriorConsent::consented_no_app_content(),
        };
        let skipped_exhausted = evaluate_after_attempt_failure(
            &input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &org_ctx,
        );
        assert_eq!(skipped_exhausted.next_key_id, Some(key(2)));
        assert_eq!(skipped_exhausted.next_candidate_evaluations, 1);
        assert_eq!(
            skipped_exhausted.decisions[0].detail,
            CandidateDecisionDetail::SameOrUnknownBillingOrgExcluded
        );

        // AC7: unconsented failover -> 0 next candidates.
        let unconsented_ctx = JobFailoverContext {
            alternate_transmissions_used: 0,
            exhausted_billing_orgs: &[],
            prior_consent: FailoverPriorConsent::unconsented(),
        };
        let no_consent = evaluate_after_attempt_failure(
            &input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &unconsented_ctx,
        );
        assert_eq!(no_consent.next_key_id, None);
        assert_eq!(
            no_consent.stop_reason,
            Some(ModelKeyStopReason::PermissionDenied)
        );
        assert_eq!(
            no_consent.detail,
            CandidateDecisionDetail::PriorConsentMismatchOrAppRead
        );
        assert_eq!(no_consent.next_candidate_evaluations, 0);

        // AC7: app content read -> 0 next candidates even when alternate_key_consented is true.
        let app_read_ctx = JobFailoverContext {
            alternate_transmissions_used: 0,
            exhausted_billing_orgs: &[],
            prior_consent: FailoverPriorConsent {
                alternate_key_consented: true,
                app_content_read: true,
                consented_attribution: None,
                consented_key_ids: None,
            },
        };
        let app_read = evaluate_after_attempt_failure(
            &input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &app_read_ctx,
        );
        assert_eq!(app_read.next_key_id, None);
        assert_eq!(
            app_read.detail,
            CandidateDecisionDetail::PriorConsentMismatchOrAppRead
        );
        assert_eq!(app_read.next_candidate_evaluations, 0);

        // AC7: consented_key_ids excluding fb1 -> fb1 excluded, fb2 (consented) selected.
        let scoped_consent_ctx = JobFailoverContext {
            alternate_transmissions_used: 0,
            exhausted_billing_orgs: &[],
            prior_consent: FailoverPriorConsent {
                alternate_key_consented: true,
                app_content_read: false,
                consented_attribution: Some(TeamCostAttribution::HumanMember {
                    member_id: human_1(),
                }),
                consented_key_ids: Some(vec![key(2)]),
            },
        };
        let scoped = evaluate_after_attempt_failure(
            &input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &scoped_consent_ctx,
        );
        assert_eq!(scoped.next_key_id, Some(key(2)));
        assert_eq!(scoped.next_candidate_evaluations, 1);

        // AC7: mismatched attribution -> 0 next candidates.
        let wrong_attr_ctx = JobFailoverContext {
            alternate_transmissions_used: 0,
            exhausted_billing_orgs: &[],
            prior_consent: FailoverPriorConsent {
                alternate_key_consented: true,
                app_content_read: false,
                consented_attribution: Some(TeamCostAttribution::HumanMember {
                    member_id: human_2(),
                }),
                consented_key_ids: None,
            },
        };
        let wrong_attr = evaluate_after_attempt_failure(
            &input,
            key(0),
            LiveCallFailure::PreExecutionInsufficientBalance,
            &wrong_attr_ctx,
        );
        assert_eq!(wrong_attr.next_key_id, None);
        assert_eq!(
            wrong_attr.detail,
            CandidateDecisionDetail::PriorConsentMismatchOrAppRead
        );
        assert_eq!(wrong_attr.next_candidate_evaluations, 0);
    }

    fn entitlement_input(
        eval: CandidateEvaluationInput,
        agent_class: EntitlementAgentClass,
    ) -> ModelEntitlementInput {
        let run_id = Uuid::from_u128(0x7790_0001);
        ModelEntitlementInput {
            run_id,
            execution_site: EntitlementExecutionSite::Server,
            agent_class,
            agent_active: true,
            channel_archived: false,
            caller_can_read_channel: true,
            work_binding: WorkAuthorizationBinding {
                bound_workspace_id: eval.workspace_id,
                bound_run_id: run_id,
                bound_requester_id: eval.caller_member_id,
                expires_at_ms: Some(NOW_MS + 60_000),
            },
            device_memory: None,
            member_reservation_confirmed: false,
            evaluation: eval,
        }
    }

    /// #7790 AC1 · AC2 · AC3 · AC4 · AC5: preview and pre-send share one rule set across
    /// personal assigned keys, allowed team keys, pinned failure, teammate calling, PerMember
    /// reservation gate, work/requester/model/expiry/channel bounds, and owner-device memory.
    #[test]
    fn entitlement_preview_matches_pre_send_and_enforces_all_ro5_guards() {
        let primary = team_key(
            key(0),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamPrimary,
            true,
            BillingOrg::parse(Some("org-alpha")),
        );
        let fallback = team_key(
            key(1),
            Some(ws_a()),
            KeyCandidateSource::WorkspaceTeamFallback { position: 1 },
            true,
            BillingOrg::parse(Some("org-beta")),
        );
        let env_key = team_key(
            key(99),
            None,
            KeyCandidateSource::UnspecifiedEnvironment,
            true,
            BillingOrg::Unknown,
        );
        let mut personal_cand = team_key(
            key(50),
            Some(ws_a()),
            KeyCandidateSource::LegacyPersonalAssigned {
                owner_member_id: human_1(),
            },
            true,
            BillingOrg::Unknown,
        );
        personal_cand.allowed_models = ModelAllowance::AllowList(vec!["gpt-5".to_string()]);

        // 1. AC1: Allowed team key preview == pre-send (0 reservations on preview), and
        //    revoking between preview and send blocks pre-send.
        let mut team_in = entitlement_input(
            base_team_input(vec![primary.clone(), fallback.clone(), env_key.clone()]),
            EntitlementAgentClass::Team,
        );
        let team_prev = preview_model_entitlement(&team_in);
        let team_send = evaluate_model_entitlement_pre_send(&team_in);
        assert!(team_prev.allowed && team_send.allowed);
        assert_eq!(team_prev.selected_key_id, Some(key(0)));
        assert_eq!(team_send.selected_key_id, team_prev.selected_key_id);
        assert_eq!(team_prev.reservations_made, 0);
        assert_eq!(
            team_send.cost_bearer,
            Some(CostBearer::Caller {
                member_id: human_1()
            })
        );
        assert!(!team_send.deliver_team_key_to_device);

        // Unpriced team key stopped by `judge_single_key_pre_call` parity in both preview & send.
        let mut unpriced_team = team_in.clone();
        unpriced_team.evaluation.estimated_max_cost_micro_usd = None;
        let up_prev = preview_model_entitlement(&unpriced_team);
        let up_send = evaluate_model_entitlement_pre_send(&unpriced_team);
        assert!(!up_prev.allowed && !up_send.allowed);
        assert_eq!(
            up_prev.stop_reason,
            Some(ModelKeyStopReason::BudgetExceeded)
        );
        assert_eq!(up_send.stop_reason, up_prev.stop_reason);

        // Revoked team primary + no fallback -> pre-send blocked.
        team_in.evaluation.candidates = vec![
            {
                let mut c = primary.clone();
                c.revoked = true;
                c
            },
            env_key.clone(),
        ];
        assert!(!evaluate_model_entitlement_pre_send(&team_in).allowed);

        // 2. AC1 & AC3: Pinned key failure -> preview == pre-send refused, 0 fallback, 0 env key.
        let mut pinned_eval = base_team_input(vec![
            {
                let mut c = primary.clone();
                c.revoked = true;
                c
            },
            fallback.clone(),
            env_key.clone(),
        ]);
        pinned_eval.entitlement = SelectedEntitlement::PinnedLink {
            pinned_key_id: key(0),
            uses_team_credit: true,
            limit_mode: TeamLimitMode::Free,
            attribution: TeamCostAttribution::HumanMember {
                member_id: human_1(),
            },
        };
        let pinned_in = entitlement_input(pinned_eval, EntitlementAgentClass::Team);
        let pin_prev = preview_model_entitlement(&pinned_in);
        let pin_send = evaluate_model_entitlement_pre_send(&pinned_in);
        assert!(!pin_prev.allowed && !pin_send.allowed);
        assert_eq!(pin_prev.selected_key_id, None);
        assert_eq!(pin_send.selected_key_id, None);
        assert_eq!(pin_prev.stop_reason, pin_send.stop_reason);
        assert!(!pin_send.env_fallback_allowed);

        // 3. AC1, AC2 & AC3: Personal assigned key — owner allowed, teammate-off refused,
        //    teammate-on -> owner pays, revoked -> 0 other/env key.
        let mut pers_eval = base_team_input(vec![
            personal_cand.clone(),
            primary.clone(),
            env_key.clone(),
        ]);
        pers_eval.entitlement = SelectedEntitlement::LegacyPersonalAssigned {
            owner_member_id: human_1(),
            assigned_key_id: key(50),
        };
        let pers_owner_in = entitlement_input(
            pers_eval.clone(),
            EntitlementAgentClass::Personal {
                owner_member_id: human_1(),
                teammate_call_enabled: false,
                owner_active_non_guest: true,
            },
        );
        let po_prev = preview_model_entitlement(&pers_owner_in);
        let po_send = evaluate_model_entitlement_pre_send(&pers_owner_in);
        assert!(po_prev.allowed && po_send.allowed);
        assert_eq!(po_prev.selected_key_id, Some(key(50)));
        assert_eq!(po_send.selected_key_id, po_prev.selected_key_id);
        assert_eq!(
            po_send.cost_bearer,
            Some(CostBearer::Owner {
                member_id: human_1()
            })
        );

        // Teammate calling OFF -> colleague refused.
        let mut colleague_eval = pers_eval.clone();
        colleague_eval.caller_member_id = Some(human_2());
        let colleague_off = entitlement_input(
            colleague_eval.clone(),
            EntitlementAgentClass::Personal {
                owner_member_id: human_1(),
                teammate_call_enabled: false,
                owner_active_non_guest: true,
            },
        );
        assert!(!preview_model_entitlement(&colleague_off).allowed);
        assert!(!evaluate_model_entitlement_pre_send(&colleague_off).allowed);

        // Teammate calling ON + legacy personal assigned key -> STILL REFUSED (owner-only;
        // ADR-0228 D3, ADR-0147 증보 2026-12-02). Preview == pre-send refusal, 0 fallback.
        let mut colleague_on = colleague_off.clone();
        colleague_on.agent_class = EntitlementAgentClass::Personal {
            owner_member_id: human_1(),
            teammate_call_enabled: true,
            owner_active_non_guest: true,
        };
        let co_prev = preview_model_entitlement(&colleague_on);
        let co_send = evaluate_model_entitlement_pre_send(&colleague_on);
        assert!(!co_prev.allowed && !co_send.allowed);
        assert_eq!(co_prev.selected_key_id, None);
        assert_eq!(co_send.selected_key_id, None);
        assert_eq!(
            co_prev.stop_reason,
            Some(ModelKeyStopReason::PermissionDenied)
        );
        assert_eq!(co_send.stop_reason, co_prev.stop_reason);
        assert!(!co_send.env_fallback_allowed);

        // Teammate calling ON + shared-allowed personal subscription -> allowed, OWNER bears cost.
        let mut sub_on = colleague_on.clone();
        sub_on.evaluation.entitlement = SelectedEntitlement::ExternalSubscriptionOrSelfAuth;
        let sub_prev = preview_model_entitlement(&sub_on);
        let sub_send = evaluate_model_entitlement_pre_send(&sub_on);
        assert!(sub_prev.allowed && sub_send.allowed);
        assert_eq!(sub_prev.selected_key_id, None);
        assert_eq!(sub_send.selected_key_id, None);
        assert_eq!(
            sub_send.cost_bearer,
            Some(CostBearer::Owner {
                member_id: human_1()
            })
        );

        // Teammate calling ON + shared-allowed team credit -> allowed, CALLER bears cost.
        let mut tc_colleague = colleague_on.clone();
        tc_colleague.evaluation.entitlement = SelectedEntitlement::TeamCredit {
            limit_mode: TeamLimitMode::Free,
            attribution: TeamCostAttribution::HumanMember {
                member_id: human_2(),
            },
        };
        let tc_prev = preview_model_entitlement(&tc_colleague);
        let tc_send = evaluate_model_entitlement_pre_send(&tc_colleague);
        assert!(tc_prev.allowed && tc_send.allowed);
        assert_eq!(tc_prev.selected_key_id, Some(key(0)));
        assert_eq!(tc_send.selected_key_id, tc_prev.selected_key_id);
        assert_eq!(
            tc_send.cost_bearer,
            Some(CostBearer::Caller {
                member_id: human_2()
            })
        );

        // Revoked personal assigned key -> 0 fallback to team/env key.
        let mut revoked_pers = pers_owner_in.clone();
        revoked_pers.evaluation.candidates[0].revoked = true;
        let rp_send = evaluate_model_entitlement_pre_send(&revoked_pers);
        assert!(!rp_send.allowed);
        assert_eq!(rp_send.selected_key_id, None);
        assert!(!rp_send.env_fallback_allowed);

        // 4. AC2: PerMember requires caller's quota AND confirmed reservation on PreSend.
        let mut pm_in = entitlement_input(
            base_team_input(vec![primary.clone()]),
            EntitlementAgentClass::Team,
        );
        pm_in.evaluation.entitlement = SelectedEntitlement::TeamCredit {
            limit_mode: TeamLimitMode::PerMember,
            attribution: TeamCostAttribution::HumanMember {
                member_id: human_1(),
            },
        };
        // Missing member_quota -> both preview & pre-send refuse.
        assert_eq!(
            preview_model_entitlement(&pm_in).stop_reason,
            Some(ModelKeyStopReason::MemberLimitReached)
        );
        assert_eq!(
            evaluate_model_entitlement_pre_send(&pm_in).stop_reason,
            Some(ModelKeyStopReason::MemberLimitReached)
        );
        // Active quota -> preview allows (0 reservations), pre-send blocks until reserved.
        pm_in.evaluation.member_quota = Some(MemberQuotaState {
            member_id: human_1(),
            issued_key_active: true,
            budget: BudgetWindowState {
                limit_micro_usd: 10_000_000,
                confirmed_spent_micro_usd: 0,
                active_reserved_micro_usd: 0,
                unknown_reserved_micro_usd: 0,
            },
        });
        let pm_prev = preview_model_entitlement(&pm_in);
        assert!(pm_prev.allowed && pm_prev.requires_member_reservation);
        assert_eq!(pm_prev.reservations_made, 0);
        assert_eq!(
            evaluate_model_entitlement_pre_send(&pm_in).stop_reason,
            Some(ModelKeyStopReason::MemberLimitReached)
        );
        pm_in.member_reservation_confirmed = true;
        assert!(evaluate_model_entitlement_pre_send(&pm_in).allowed);

        // 5. AC3 & AC5: Wrong requester, wrong run, disallowed model, expired auth,
        //    archived channel, private/unreadable channel all refused.
        let mut wrong_req = pers_owner_in.clone();
        wrong_req.work_binding.bound_requester_id = Some(human_2());
        assert!(!evaluate_model_entitlement_pre_send(&wrong_req).allowed);

        let mut wrong_run = pers_owner_in.clone();
        wrong_run.work_binding.bound_run_id = Uuid::from_u128(0x7790_9999);
        assert!(!evaluate_model_entitlement_pre_send(&wrong_run).allowed);

        let mut bad_model = pers_owner_in.clone();
        bad_model.evaluation.model = "disallowed-model".to_string();
        assert!(!evaluate_model_entitlement_pre_send(&bad_model).allowed);

        let mut expired = pers_owner_in.clone();
        expired.work_binding.expires_at_ms = Some(NOW_MS);
        assert!(!evaluate_model_entitlement_pre_send(&expired).allowed);

        let mut archived = pers_owner_in.clone();
        archived.channel_archived = true;
        assert!(!evaluate_model_entitlement_pre_send(&archived).allowed);

        let mut private_lost = pers_owner_in.clone();
        private_lost.caller_can_read_channel = false;
        assert!(!evaluate_model_entitlement_pre_send(&private_lost).allowed);

        // 6. AC4: OwnerDevice team memory = 0 before separate admin approval, only readable chars
        //    after approval, and 0 team keys delivered to device.
        let mut dev_in = tc_colleague;
        dev_in.execution_site = EntitlementExecutionSite::OwnerDevice;
        dev_in.device_memory = Some(DeviceTeamMemoryPolicy {
            admin_grant_active: true,
            admin_device_delivery_allowed: false,
            caller_readable_chars: 240,
            caller_unreadable_chars: 500,
        });
        let dev_before = evaluate_model_entitlement_pre_send(&dev_in);
        assert!(dev_before.allowed);
        assert_eq!(dev_before.allowed_device_memory_chars, 0);
        assert!(!dev_before.deliver_team_key_to_device);

        dev_in.device_memory = Some(DeviceTeamMemoryPolicy {
            admin_grant_active: true,
            admin_device_delivery_allowed: true,
            caller_readable_chars: 240,
            caller_unreadable_chars: 500,
        });
        let dev_after = evaluate_model_entitlement_pre_send(&dev_in);
        assert!(dev_after.allowed);
        assert_eq!(dev_after.allowed_device_memory_chars, 240);
        assert!(!dev_after.deliver_team_key_to_device);
    }

    #[test]
    fn member_key_issuance_distinguishes_join_rejoin_lifecycle_and_never_bypasses_gates() {
        use {
            ExistingIssuanceStatus as S, IssuanceAction as A, IssuanceMemberState as M,
            ModelKeyStopReason as R, TeamLimitMode as L,
        };
        let (f, h) = (evaluate_member_key_issuance, human_1());
        let pre = evaluate_model_entitlement_pre_send;
        let (p1, p2) = (IssuancePeriod(1_000, 2_000), IssuancePeriod(2_000, 3_000));
        let (bad, iss1) = (IssuancePeriod(2_000, 2_000), Uuid::from_u128(0x7944_0001));
        let rec = |ws, status, spent, reserved| ExistingMemberIssuance {
            workspace_id: ws,
            member_id: h,
            status,
            period: p1,
            balance: IssuancePeriodBalance {
                spent,
                reserved,
                unknown_reserved: 0,
            },
        };
        fn mk(st: IssuanceMemberState, ex: &[ExistingMemberIssuance]) -> MemberIssuanceInput<'_> {
            MemberIssuanceInput {
                workspace_id: ws_a(),
                issuance_enabled: model_key_issuance_switch_on(Some("true")),
                limit_mode: TeamLimitMode::PerMember,
                monthly_limit_micro_usd: Some(10),
                current_period: IssuancePeriod(1_000, 2_000),
                member_id: human_1(),
                member_state: st,
                existing: ex,
            }
        }
        let act = |ex: &[ExistingMemberIssuance]| f(&mk(M::ActiveHuman, ex));
        let act1 = |r| act(&[r]);
        let chk = |d: MemberIssuanceDecision, action, creates, ok, (s, r)| {
            assert_eq!((d.action, d.additional_creations), (action, creates));
            assert!(d.queued_send_allowed == ok && d.new_send_allowed == ok);
            assert!(d.preserved_balance.spent == s && d.preserved_balance.reserved == r);
        };
        let cand = |e: &CandidateEvaluationInput| evaluate_candidates_with_issuance(e, true);

        // AC1 & AC4: create 1 when absent, 0 when active exists; idempotent; None/0/Free/off/bad.
        chk(act(&[]), A::CreateNew, 1, true, (0, 0));
        let active = [rec(ws_a(), S::Active(iss1), 0, 0)];
        let dup = act(&active);
        chk(dup, A::ReuseExisting(iss1), 0, true, (0, 0));
        assert_eq!(dup, act(&active));
        for (en, lim, mode, per, a, c, ok) in [
            (false, Some(10), L::PerMember, p1, A::Noop, 0, false),
            (true, None, L::PerMember, p1, A::Noop, 0, false),
            (true, Some(0), L::PerMember, p1, A::CreateNew, 1, false),
            (true, Some(10), L::Free, p1, A::Noop, 0, true),
            (true, Some(10), L::PerMember, bad, A::Noop, 0, false),
        ] {
            let mut i = mk(M::ActiveHuman, if en { &[] } else { &active });
            i.issuance_enabled = en && model_key_issuance_switch_on(Some("true"));
            (i.monthly_limit_micro_usd, i.limit_mode, i.current_period) = (lim, mode, per);
            chk(f(&i), a, c, ok, (0, 0));
        }
        // AC2: agent/guest 0 targets; suspended keeps record & blocks sends; leave/guest ends it.
        for st in [M::Agent, M::Guest] {
            chk(f(&mk(st, &[])), A::Noop, 0, false, (0, 0));
        }
        let susp = f(&mk(M::SuspendedHuman, &active));
        chk(susp, A::PreserveSuspended(iss1), 0, false, (0, 0));
        assert!(susp.preserves_record && !susp.ends_valid_entitlement);
        let rein = act1(rec(ws_a(), S::Suspended(iss1), 3, 2));
        chk(rein, A::ReactivatePreserved(iss1), 0, true, (3, 2));
        let mut left_in = mk(M::LeftOrRemovedHuman, &active);
        left_in.issuance_enabled = model_key_issuance_switch_on(None);
        let (left, gc) = (f(&left_in), f(&mk(M::Guest, &active)));
        for d in [left, gc] {
            chk(d, A::RevokeEntitlement(iss1), 0, false, (0, 0));
            assert!(!d.preserves_record && d.ends_valid_entitlement);
        }
        // AC3: same-month rejoin & mode switch keep spent=3, reserved=2; new period & other ws reset.
        let rev_same = [rec(ws_a(), S::Revoked(iss1), 3, 2)];
        let rejoin = act(&rev_same);
        chk(rejoin, A::ReissuePreservingPeriod, 1, true, (3, 2));
        let mode_sw = act1(rec(ws_a(), S::UnissuedPeriodUsage, 3, 2));
        chk(mode_sw, A::ReissuePreservingPeriod, 1, true, (3, 2));
        let mut np_in = mk(M::ActiveHuman, &rev_same);
        np_in.current_period = p2;
        let np = f(&np_in);
        chk(np, A::CreateNew, 1, true, (0, 0));
        let cross = act1(rec(ws_b(), S::Active(iss1), 3, 2));
        chk(cross, A::CreateNew, 1, true, (0, 0));
        let neg = act1(rec(ws_a(), S::Revoked(iss1), -1, 0));
        chk(neg, A::Noop, 0, false, (0, 0));
        // AC3+AC4: preserved (3,2) enforces ceiling in `evaluate_candidates_with_issuance`, and
        // `evaluate_model_entitlement_pre_send` still refuses revocation, guest, archive, private.
        let src = KeyCandidateSource::WorkspaceTeamPrimary;
        let k = team_key(key(1), Some(ws_a()), src, true, BillingOrg::Unknown);
        let mut ev = base_team_input(vec![k]);
        let attribution = TeamCostAttribution::HumanMember { member_id: h };
        ev.entitlement = SelectedEntitlement::TeamCredit {
            limit_mode: L::PerMember,
            attribution,
        };
        ev.member_quota = rejoin.to_member_quota_state(h);
        ev.estimated_max_cost_micro_usd = Some(5);
        assert_eq!(cand(&ev).selected_key_id, Some(key(1)));
        ev.estimated_max_cost_micro_usd = Some(6);
        assert_eq!(cand(&ev).stop_reason, Some(R::MemberLimitReached));
        ev.member_quota = np.to_member_quota_state(h);
        assert_eq!(cand(&ev).selected_key_id, Some(key(1)));
        let mut ent = entitlement_input(ev, EntitlementAgentClass::Team);
        ent.member_reservation_confirmed = true;
        assert!(pre(&ent).allowed);
        let (mut r_e, mut g_e, mut a_e, mut p_e) = (ent.clone(), ent.clone(), ent.clone(), ent);
        r_e.evaluation.candidates[0].revoked = true;
        g_e.evaluation.member_quota = gc.to_member_quota_state(h);
        a_e.channel_archived = true;
        p_e.caller_can_read_channel = false;
        assert!([r_e, g_e, a_e, p_e].iter().all(|d| !pre(d).allowed));
    }
}
