//! 팀 구독의 차례(요청자별 동시·60분 제한 · 시작 직전 재검사 · 로그인 담당자 퇴장/재연결) (#7757 · 발5).
//!
//! Grounded in ADR-0228 D3 「구독의 차례」 · 「상한과 끄는 값」 · 「로9 · 구독 차례」 (Accepted).
//!
//! ## Core invariants
//!
//! 1. **Classified team subscription agents only.** Personal agents (`classification = 'personal'`,
//!    `invocation_scope = 'owner_only'`, `personal_agent`, `uses_owner_key`, `subscription_harness`,
//!    `personal_external_owner_id`) and team API-key agents never match and incur 0 restrictions.
//! 2. **Zero secrets, zero vault writes, zero amount reservations.** Logins live solely on the
//!    execution runtime (e.g. co-hosted Hermes). This module stores only non-secret login keys
//!    (`operator_env:<provider>`), requester turn counts, and active/stopped state.
//! 3. **Shared login accounting.** Two team agents attached to the same `(workspace_id, login_key)`
//!    share per-requester concurrency slots (default 1) and rolling 60-minute request counts
//!    (default 20). Different logins and different requesters are tracked independently.
//! 4. **Pre-execution recheck.** Before any waiting turn starts executing, live checks re-verify
//!    login availability + generation, agent active/unarchived/unpaused/in-channel state, channel
//!    unarchived state, requester active non-guest + channel membership, policy limits (`0` blocks),
//!    and concurrency slot availability under a per-`(workspace, login_key, requester)` advisory lock.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Default per-requester concurrent executions on one team subscription login (ADR-0228 D3).
pub const DEFAULT_MAX_CONCURRENT_PER_REQUESTER: i32 = 1;
/// Default per-requester executions per rolling 60-minute window on one login (ADR-0228 D3).
pub const DEFAULT_MAX_HOURLY_PER_REQUESTER: i32 = 20;
/// Conservative default installation ceiling for concurrent executions per requester.
pub const DEFAULT_CEILING_CONCURRENT_PER_REQUESTER: i32 = 10;
/// Conservative default installation ceiling for 60-minute executions per requester.
pub const DEFAULT_CEILING_HOURLY_PER_REQUESTER: i32 = 200;
/// Hard DB upper bounds matching migration 288 CHECK constraints.
pub const DB_MAX_CONCURRENT_PER_REQUESTER: i32 = 100;
pub const DB_MAX_HOURLY_PER_REQUESTER: i32 = 1000;
/// Rolling count window in seconds (60 minutes).
pub const HOURLY_WINDOW_SECONDS: i64 = 3600;

/// Skip / refusal reason codes (closed vocabulary, secret-free).
pub const SKIP_TEAM_SUBSCRIPTION_HOURLY_LIMIT: &str = "team_subscription_hourly_limit_reached";
pub const SKIP_TEAM_SUBSCRIPTION_LIMIT_ZERO: &str = "team_subscription_turn_limit_zero";
pub const SKIP_TEAM_SUBSCRIPTION_LOGIN_UNAVAILABLE: &str =
    "team_subscription_login_owner_unavailable";
pub const SKIP_TEAM_SUBSCRIPTION_SIGNAL_UNSUPPORTED: &str =
    "team_subscription_signal_not_supported";

/// Pre-execution cancel reasons (stored in `team_subscription_turn.cancel_reason`).
pub const CANCEL_REASON_REQUESTER_INELIGIBLE: &str = "requester_ineligible";
pub const CANCEL_REASON_AGENT_INELIGIBLE: &str = "agent_ineligible";
pub const CANCEL_REASON_LOGIN_UNAVAILABLE: &str = "login_owner_unavailable";
pub const CANCEL_REASON_LIMIT_ZERO: &str = "turn_limit_zero";

/// Thin realtime event emitted to workspace admins when a team subscription login steward departs
/// or is suspended.
pub const TEAM_SUBSCRIPTION_ADMIN_NOTIFIED_EVENT: &str =
    "team_subscription.login_owner_unavailable";

/// Installation-level upper bounds that workspace admins cannot exceed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamSubscriptionTurnCaps {
    pub max_concurrent_ceiling: i32,
    pub max_hourly_ceiling: i32,
}

impl Default for TeamSubscriptionTurnCaps {
    fn default() -> Self {
        Self {
            max_concurrent_ceiling: DEFAULT_CEILING_CONCURRENT_PER_REQUESTER,
            max_hourly_ceiling: DEFAULT_CEILING_HOURLY_PER_REQUESTER,
        }
    }
}

impl TeamSubscriptionTurnCaps {
    pub fn clamped(self) -> Self {
        Self {
            max_concurrent_ceiling: self
                .max_concurrent_ceiling
                .clamp(1, DB_MAX_CONCURRENT_PER_REQUESTER),
            max_hourly_ceiling: self
                .max_hourly_ceiling
                .clamp(1, DB_MAX_HOURLY_PER_REQUESTER),
        }
    }
}

/// Persisted (or default) per-workspace team subscription turn policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamSubscriptionTurnPolicy {
    pub workspace_id: Uuid,
    pub max_concurrent_per_requester: i32,
    pub max_hourly_per_requester: i32,
    pub is_default: bool,
    pub updated_by: Option<Uuid>,
    pub updated_at: Option<DateTime<Utc>>,
}

impl TeamSubscriptionTurnPolicy {
    pub fn defaults(workspace_id: Uuid) -> Self {
        Self {
            workspace_id,
            max_concurrent_per_requester: DEFAULT_MAX_CONCURRENT_PER_REQUESTER,
            max_hourly_per_requester: DEFAULT_MAX_HOURLY_PER_REQUESTER,
            is_default: true,
            updated_by: None,
            updated_at: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamSubscriptionPolicyInvalid {
    ConcurrentOutOfRange { ceiling: i32 },
    HourlyOutOfRange { ceiling: i32 },
}

/// Pure validator for workspace admin policy edits (`0..=ceiling`; `0` disables execution).
pub fn validate_policy_values(
    max_concurrent: i32,
    max_hourly: i32,
    caps: TeamSubscriptionTurnCaps,
) -> Result<(i32, i32), TeamSubscriptionPolicyInvalid> {
    let caps = caps.clamped();
    if max_concurrent < 0 || max_concurrent > caps.max_concurrent_ceiling {
        return Err(TeamSubscriptionPolicyInvalid::ConcurrentOutOfRange {
            ceiling: caps.max_concurrent_ceiling,
        });
    }
    if max_hourly < 0 || max_hourly > caps.max_hourly_ceiling {
        return Err(TeamSubscriptionPolicyInvalid::HourlyOutOfRange {
            ceiling: caps.max_hourly_ceiling,
        });
    }
    Ok((max_concurrent, max_hourly))
}

/// Canonical login key for a co-hosted `operator_env` team subscription agent.
pub fn canonical_operator_env_login_key(model_provider: Option<&str>) -> String {
    let suffix = model_provider
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    format!("operator_env:{suffix}")
}

/// Validates a wire-supplied login key against the migration 288 closed pattern.
pub fn is_valid_login_key(raw: &str) -> bool {
    let Some(suffix) = raw.strip_prefix("operator_env:") else {
        return false;
    };
    if suffix.is_empty() || suffix.len() > 64 {
        return false;
    }
    let mut chars = suffix.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamSubscriptionTarget {
    pub login_key: String,
    pub fallback_owner_member_id: Option<Uuid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamSubscriptionRefusal {
    LoginOwnerUnavailable,
    DisabledByLimit,
    HourlyLimitReached,
}

impl TeamSubscriptionRefusal {
    pub const fn skip_reason(self) -> &'static str {
        match self {
            Self::LoginOwnerUnavailable => SKIP_TEAM_SUBSCRIPTION_LOGIN_UNAVAILABLE,
            Self::DisabledByLimit => SKIP_TEAM_SUBSCRIPTION_LIMIT_ZERO,
            Self::HourlyLimitReached => SKIP_TEAM_SUBSCRIPTION_HOURLY_LIMIT,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TeamSubscriptionEnqueueDecision {
    /// Not a classified team subscription agent (personal agents, team API-key agents, etc.).
    NotApplicable,
    /// Admitted to enqueue a turn on `(login_key, login_generation)`.
    Admitted {
        login_key: String,
        login_generation: i64,
    },
    /// Refused before creating any run/job/turn.
    Refused(TeamSubscriptionRefusal),
}

/// Pure enqueue admission decision (used by unit tests and DB admission path).
pub fn decide_enqueue(
    login_active: bool,
    max_concurrent: i32,
    max_hourly: i32,
    hourly_used: i64,
) -> Result<(), TeamSubscriptionRefusal> {
    if !login_active {
        return Err(TeamSubscriptionRefusal::LoginOwnerUnavailable);
    }
    if max_concurrent <= 0 || max_hourly <= 0 {
        return Err(TeamSubscriptionRefusal::DisabledByLimit);
    }
    if hourly_used >= i64::from(max_hourly) {
        return Err(TeamSubscriptionRefusal::HourlyLimitReached);
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamSubscriptionCancelReason {
    RequesterIneligible,
    AgentIneligible,
    LoginOwnerUnavailable,
    DisabledByLimit,
}

impl TeamSubscriptionCancelReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RequesterIneligible => CANCEL_REASON_REQUESTER_INELIGIBLE,
            Self::AgentIneligible => CANCEL_REASON_AGENT_INELIGIBLE,
            Self::LoginOwnerUnavailable => CANCEL_REASON_LOGIN_UNAVAILABLE,
            Self::DisabledByLimit => CANCEL_REASON_LIMIT_ZERO,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamSubscriptionStartVerdict {
    /// Not a team subscription turn (personal / API-key agent).
    NotApplicable,
    /// Pre-execution checks passed and concurrency slot acquired (`status = 'running'`).
    Acquired,
    /// Requester's concurrency slots on this login are full; keep waiting.
    Wait,
    /// Pre-execution check failed; cancel run and retire job with 0 deliveries.
    Cancel(TeamSubscriptionCancelReason),
}

/// Inputs to [`decide_pre_execution`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PreExecutionFacts {
    pub login_active: bool,
    pub agent_eligible: bool,
    pub requester_eligible: bool,
    pub max_concurrent: i32,
    pub max_hourly: i32,
    pub running_for_requester: i64,
}

/// Pure pre-execution verdict evaluated right before any waiting turn runs.
pub fn decide_pre_execution(facts: PreExecutionFacts) -> TeamSubscriptionStartVerdict {
    if !facts.login_active {
        return TeamSubscriptionStartVerdict::Cancel(
            TeamSubscriptionCancelReason::LoginOwnerUnavailable,
        );
    }
    if !facts.agent_eligible {
        return TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::AgentIneligible);
    }
    if !facts.requester_eligible {
        return TeamSubscriptionStartVerdict::Cancel(
            TeamSubscriptionCancelReason::RequesterIneligible,
        );
    }
    if facts.max_concurrent <= 0 || facts.max_hourly <= 0 {
        return TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::DisabledByLimit);
    }
    if facts.running_for_requester >= i64::from(facts.max_concurrent) {
        return TeamSubscriptionStartVerdict::Wait;
    }
    TeamSubscriptionStartVerdict::Acquired
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamSubscriptionDepartureReason {
    OwnerLeft,
    OwnerRemoved,
    OwnerSuspended,
}

impl TeamSubscriptionDepartureReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OwnerLeft => "owner_left",
            Self::OwnerRemoved => "owner_removed",
            Self::OwnerSuspended => "owner_suspended",
        }
    }

    pub const fn summary_line(self) -> &'static str {
        match self {
            Self::OwnerLeft => {
                "팀 구독 로그인 담당자가 워크스페이스를 떠나 새 실행을 멈췄어요. 새 로그인으로 다시 연결해 주세요."
            }
            Self::OwnerRemoved => {
                "팀 구독 로그인 담당자가 워크스페이스에서 제거되어 새 실행을 멈췄어요. 새 로그인으로 다시 연결해 주세요."
            }
            Self::OwnerSuspended => {
                "팀 구독 로그인 담당자가 정지되어 새 실행을 멈췄어요. 새 로그인으로 다시 연결해 주세요."
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamSubscriptionLoginState {
    pub workspace_id: Uuid,
    pub login_key: String,
    pub owner_member_id: Uuid,
    pub owner_source: String,
    pub status: String,
    pub stopped_reason: Option<String>,
    pub stopped_at: Option<DateTime<Utc>>,
    pub reconnected_by: Option<Uuid>,
    pub reconnected_at: Option<DateTime<Utc>>,
    pub generation: i64,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamSubscriptionAdminNotice {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub recipient_member_id: Uuid,
    pub login_key: String,
    pub departed_owner_member_id: Uuid,
    pub reason: String,
    pub summary_line: String,
    pub created_at: DateTime<Utc>,
    pub read_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoginOwnerLossOutcome {
    pub stopped_login_keys: Vec<String>,
    pub cancelled_run_ids: Vec<Uuid>,
    pub notices: Vec<TeamSubscriptionAdminNotice>,
}

/// Resolve whether `agent_member_id` is a classified team subscription agent (co-hosted Hermes
/// `operator_env` pin). Always returns `Ok(None)` for personal agents, personal subscriptions,
/// personal external connections, owner-key agents, pending-classification agents, and team
/// API-key agents.
pub async fn resolve_team_subscription_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<TeamSubscriptionTarget>, DbError> {
    let row = sqlx::query(
        "SELECT p.model_provider, COALESCE(p.pinned_by, a.owner_human_id) AS fallback_owner \
           FROM agent a \
           JOIN member m \
             ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
           JOIN agent_provider_pin p \
             ON p.workspace_id = a.workspace_id AND p.agent_member_id = a.member_id \
          WHERE a.workspace_id = $1 \
            AND a.member_id = $2 \
            AND m.kind = 'agent' \
            AND a.classification_status = 'classified' \
            AND a.classification = 'team' \
            AND a.invocation_scope = 'workspace' \
            AND NOT a.personal_agent \
            AND NOT a.uses_owner_key \
            AND a.subscription_harness IS NULL \
            AND a.personal_external_owner_id IS NULL \
            AND p.kind = 'operator_env'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };
    let model_provider: Option<String> = row.try_get("model_provider")?;
    let fallback_owner_member_id: Option<Uuid> = row.try_get("fallback_owner")?;
    Ok(Some(TeamSubscriptionTarget {
        login_key: canonical_operator_env_login_key(model_provider.as_deref()),
        fallback_owner_member_id,
    }))
}

/// Read the workspace's team subscription turn policy (defaults to 1 concurrent / 20 per hour).
pub async fn read_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<TeamSubscriptionTurnPolicy, DbError> {
    let row = sqlx::query(
        "SELECT max_concurrent_per_requester, max_hourly_per_requester, updated_by, updated_at \
           FROM team_subscription_turn_policy \
          WHERE workspace_id = $1",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(TeamSubscriptionTurnPolicy::defaults(workspace_id));
    };
    Ok(TeamSubscriptionTurnPolicy {
        workspace_id,
        max_concurrent_per_requester: row.try_get("max_concurrent_per_requester")?,
        max_hourly_per_requester: row.try_get("max_hourly_per_requester")?,
        is_default: false,
        updated_by: row.try_get("updated_by")?,
        updated_at: Some(row.try_get("updated_at")?),
    })
}

/// Upsert the workspace's team subscription turn policy. Returns `(before, after, changed)`.
pub async fn set_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    max_concurrent: i32,
    max_hourly: i32,
) -> Result<(TeamSubscriptionTurnPolicy, TeamSubscriptionTurnPolicy, bool), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("team_sub_policy:{workspace_id}"))
        .execute(&mut *conn)
        .await?;
    let before = read_policy_in_tx(conn, workspace_id).await?;
    if !before.is_default
        && before.max_concurrent_per_requester == max_concurrent
        && before.max_hourly_per_requester == max_hourly
    {
        return Ok((before.clone(), before, false));
    }
    let row = sqlx::query(
        "INSERT INTO team_subscription_turn_policy \
           (workspace_id, max_concurrent_per_requester, max_hourly_per_requester, updated_by, updated_at) \
         VALUES ($1, $2, $3, $4, now()) \
         ON CONFLICT (workspace_id) DO UPDATE \
           SET max_concurrent_per_requester = EXCLUDED.max_concurrent_per_requester, \
               max_hourly_per_requester = EXCLUDED.max_hourly_per_requester, \
               updated_by = EXCLUDED.updated_by, \
               updated_at = now() \
         RETURNING max_concurrent_per_requester, max_hourly_per_requester, updated_by, updated_at",
    )
    .bind(workspace_id)
    .bind(max_concurrent)
    .bind(max_hourly)
    .bind(actor_member_id)
    .fetch_one(&mut *conn)
    .await?;
    let after = TeamSubscriptionTurnPolicy {
        workspace_id,
        max_concurrent_per_requester: row.try_get("max_concurrent_per_requester")?,
        max_hourly_per_requester: row.try_get("max_hourly_per_requester")?,
        is_default: false,
        updated_by: row.try_get("updated_by")?,
        updated_at: Some(row.try_get("updated_at")?),
    };
    Ok((before, after, true))
}

async fn is_active_non_guest_human_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM member m \
             JOIN workspace_membership wm \
               ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
            WHERE m.workspace_id = $1 \
              AND m.id = $2 \
              AND m.kind = 'human' \
              AND m.status = 'active' \
              AND m.deleted_at IS NULL \
              AND wm.role <> 'guest' \
         )",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

async fn is_active_channel_human_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM member m \
             JOIN workspace_membership wm \
               ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
             JOIN membership ms \
               ON ms.workspace_id = m.workspace_id \
              AND ms.channel_id = $2 \
              AND ms.member_id = m.id \
            WHERE m.workspace_id = $1 \
              AND m.id = $3 \
              AND m.kind = 'human' \
              AND m.status = 'active' \
              AND m.deleted_at IS NULL \
              AND wm.role <> 'guest' \
              AND ms.left_at IS NULL \
              AND ms.role <> 'guest' \
         )",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

async fn login_active_and_generation_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    login_key: &str,
    fallback_owner: Option<Uuid>,
) -> Result<(bool, i64), DbError> {
    let row = sqlx::query(
        "SELECT owner_member_id, status, generation \
           FROM team_subscription_login_state \
          WHERE workspace_id = $1 AND login_key = $2",
    )
    .bind(workspace_id)
    .bind(login_key)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(row) = row {
        let status: String = row.try_get("status")?;
        let owner_member_id: Uuid = row.try_get("owner_member_id")?;
        let generation: i64 = row.try_get("generation")?;
        if status != "active" {
            return Ok((false, generation));
        }
        let owner_ok = is_active_non_guest_human_in_tx(conn, workspace_id, owner_member_id).await?;
        return Ok((owner_ok, generation));
    }
    let Some(owner_member_id) = fallback_owner else {
        return Ok((false, 1));
    };
    let owner_ok = is_active_non_guest_human_in_tx(conn, workspace_id, owner_member_id).await?;
    Ok((owner_ok, 1))
}

async fn lock_requester_login_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    login_key: &str,
    requester_member_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!(
            "team_sub_turn:{workspace_id}:{login_key}:{requester_member_id}"
        ))
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Check at enqueue time (`enqueue_turn_in_tx`, work run, A2A delegation) whether a call to
/// `agent_member_id` by `requester_member_id` is subject to team subscription turn rules and,
/// if so, whether it is admitted or refused.
pub async fn admit_team_subscription_turn_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    requester_member_id: Uuid,
) -> Result<TeamSubscriptionEnqueueDecision, DbError> {
    let Some(target) =
        resolve_team_subscription_target_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(TeamSubscriptionEnqueueDecision::NotApplicable);
    };
    lock_requester_login_in_tx(conn, workspace_id, &target.login_key, requester_member_id).await?;

    let (login_active, login_generation) = login_active_and_generation_in_tx(
        conn,
        workspace_id,
        &target.login_key,
        target.fallback_owner_member_id,
    )
    .await?;
    let policy = read_policy_in_tx(conn, workspace_id).await?;
    let hourly_used: i64 = sqlx::query_scalar(
        "SELECT count(*) \
           FROM team_subscription_turn \
          WHERE workspace_id = $1 \
            AND login_key = $2 \
            AND requester_member_id = $3 \
            AND status IN ('waiting', 'running', 'completed') \
            AND created_at > now() - make_interval(secs => $4)",
    )
    .bind(workspace_id)
    .bind(&target.login_key)
    .bind(requester_member_id)
    .bind(HOURLY_WINDOW_SECONDS as f64)
    .fetch_one(&mut *conn)
    .await?;

    match decide_enqueue(
        login_active,
        policy.max_concurrent_per_requester,
        policy.max_hourly_per_requester,
        hourly_used,
    ) {
        Ok(()) => Ok(TeamSubscriptionEnqueueDecision::Admitted {
            login_key: target.login_key,
            login_generation,
        }),
        Err(refusal) => Ok(TeamSubscriptionEnqueueDecision::Refused(refusal)),
    }
}

/// Insert the queued turn row in the same transaction as `create_agent_run_in_tx`.
#[allow(clippy::too_many_arguments)]
pub async fn record_team_subscription_turn_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    requester_member_id: Uuid,
    login_key: &str,
    login_generation: i64,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO team_subscription_turn \
           (workspace_id, run_id, agent_member_id, channel_id, requester_member_id, \
            login_key, login_generation, status) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'waiting') \
         ON CONFLICT (workspace_id, run_id) DO NOTHING",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(requester_member_id)
    .bind(login_key)
    .bind(login_generation)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Pre-execution recheck and concurrency-slot acquisition right before executing a run.
///
/// Re-verifies login availability + generation, agent active/unarchived/unpaused/in-channel state,
/// channel unarchived state, requester active non-guest + channel membership, policy limits,
/// and per-requester concurrency slots under an advisory lock.
pub async fn recheck_and_acquire_team_subscription_turn_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<TeamSubscriptionStartVerdict, DbError> {
    let row = sqlx::query(
        "SELECT agent_member_id, channel_id, requester_member_id, login_key, login_generation, status \
           FROM team_subscription_turn \
          WHERE workspace_id = $1 AND run_id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(TeamSubscriptionStartVerdict::NotApplicable);
    };
    let agent_member_id: Uuid = row.try_get("agent_member_id")?;
    let channel_id: Uuid = row.try_get("channel_id")?;
    let requester_member_id: Uuid = row.try_get("requester_member_id")?;
    let login_key: String = row.try_get("login_key")?;
    let login_generation: i64 = row.try_get("login_generation")?;
    let status: String = row.try_get("status")?;

    if status == "cancelled" || status == "completed" {
        return Ok(TeamSubscriptionStartVerdict::Cancel(
            TeamSubscriptionCancelReason::AgentIneligible,
        ));
    }

    lock_requester_login_in_tx(conn, workspace_id, &login_key, requester_member_id).await?;

    let target =
        resolve_team_subscription_target_in_tx(conn, workspace_id, agent_member_id).await?;
    let target_matches = target.as_ref().is_some_and(|t| t.login_key == login_key);

    let agent_ready: bool = if target_matches {
        sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 \
                 FROM member m \
                 JOIN channel c \
                   ON c.workspace_id = m.workspace_id AND c.id = $3 \
                 JOIN membership ms \
                   ON ms.workspace_id = m.workspace_id \
                  AND ms.channel_id = c.id \
                  AND ms.member_id = m.id \
                 LEFT JOIN agent_profile ap \
                   ON ap.workspace_id = m.workspace_id AND ap.agent_member_id = m.id \
                 LEFT JOIN team_agent_lifecycle tal \
                   ON tal.workspace_id = m.workspace_id AND tal.agent_member_id = m.id \
                WHERE m.workspace_id = $1 \
                  AND m.id = $2 \
                  AND m.kind = 'agent' \
                  AND m.status = 'active' \
                  AND m.deleted_at IS NULL \
                  AND c.archived_at IS NULL \
                  AND ms.left_at IS NULL \
                  AND COALESCE(ap.paused, false) = false \
                  AND COALESCE(tal.state, 'active') = 'active' \
             )",
        )
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(channel_id)
        .fetch_one(&mut *conn)
        .await?
    } else {
        false
    };

    let (login_live, current_generation) = login_active_and_generation_in_tx(
        conn,
        workspace_id,
        &login_key,
        target.as_ref().and_then(|t| t.fallback_owner_member_id),
    )
    .await?;
    let login_active = login_live && current_generation == login_generation;

    let requester_eligible =
        is_active_channel_human_in_tx(conn, workspace_id, channel_id, requester_member_id).await?;

    let policy = read_policy_in_tx(conn, workspace_id).await?;
    let running_for_requester: i64 = sqlx::query_scalar(
        "SELECT count(*) \
           FROM team_subscription_turn tst \
           JOIN agent_run r \
             ON r.workspace_id = tst.workspace_id AND r.id = tst.run_id \
          WHERE tst.workspace_id = $1 \
            AND tst.login_key = $2 \
            AND tst.requester_member_id = $3 \
            AND tst.status = 'running' \
            AND r.status IN ('queued', 'running', 'awaiting_approval') \
            AND NOT (r.status = 'awaiting_approval' \
                     AND (COALESCE(r.input->>'hold', '') = 'expression_card' \
                          OR COALESCE(r.deadline_at <= now(), false))) \
            AND tst.run_id <> $4",
    )
    .bind(workspace_id)
    .bind(&login_key)
    .bind(requester_member_id)
    .bind(run_id)
    .fetch_one(&mut *conn)
    .await?;

    let verdict = decide_pre_execution(PreExecutionFacts {
        login_active,
        agent_eligible: agent_ready,
        requester_eligible,
        max_concurrent: policy.max_concurrent_per_requester,
        max_hourly: policy.max_hourly_per_requester,
        running_for_requester,
    });

    match verdict {
        TeamSubscriptionStartVerdict::Acquired => {
            sqlx::query(
                "UPDATE team_subscription_turn \
                    SET status = 'running', \
                        started_at = COALESCE(started_at, now()), \
                        updated_at = now() \
                  WHERE workspace_id = $1 AND run_id = $2",
            )
            .bind(workspace_id)
            .bind(run_id)
            .execute(&mut *conn)
            .await?;
        }
        TeamSubscriptionStartVerdict::Cancel(reason) => {
            sqlx::query(
                "UPDATE team_subscription_turn \
                    SET status = 'cancelled', \
                        cancel_reason = $3, \
                        finished_at = now(), \
                        updated_at = now() \
                  WHERE workspace_id = $1 AND run_id = $2 \
                    AND status IN ('waiting', 'running')",
            )
            .bind(workspace_id)
            .bind(run_id)
            .bind(reason.as_str())
            .execute(&mut *conn)
            .await?;
        }
        TeamSubscriptionStartVerdict::Wait | TeamSubscriptionStartVerdict::NotApplicable => {}
    }
    Ok(verdict)
}

/// Settle a turn row when its `agent_run` ends (`finish_run_in_tx` or `cancel_run_in_tx`).
pub(crate) async fn settle_turn_on_run_end_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    completed: bool,
    cancel_reason: Option<&str>,
) -> Result<(), DbError> {
    if completed {
        sqlx::query(
            "UPDATE team_subscription_turn \
                SET status = 'completed', \
                    finished_at = COALESCE(finished_at, now()), \
                    updated_at = now() \
              WHERE workspace_id = $1 AND run_id = $2 AND status IN ('waiting', 'running')",
        )
        .bind(workspace_id)
        .bind(run_id)
        .execute(&mut *conn)
        .await?;
    } else {
        sqlx::query(
            "UPDATE team_subscription_turn \
                SET status = 'cancelled', \
                    cancel_reason = COALESCE(cancel_reason, $3), \
                    finished_at = COALESCE(finished_at, now()), \
                    updated_at = now() \
              WHERE workspace_id = $1 AND run_id = $2 AND status IN ('waiting', 'running')",
        )
        .bind(workspace_id)
        .bind(run_id)
        .bind(cancel_reason)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// Record initial login owner when a co-hosted team subscription agent is connected (no-op if
/// already tracked).
pub async fn ensure_login_owner_registered_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    login_key: &str,
    owner_member_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO team_subscription_login_state \
           (workspace_id, login_key, owner_member_id, owner_source, status, generation, updated_at) \
         VALUES ($1, $2, $3, 'connection_register', 'active', 1, now()) \
         ON CONFLICT (workspace_id, login_key) DO NOTHING",
    )
    .bind(workspace_id)
    .bind(login_key)
    .bind(owner_member_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Check whether `login_key` exists in this workspace (either on an active classified team
/// `operator_env` pin or in `team_subscription_login_state`).
pub async fn workspace_has_team_subscription_login_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    login_key: &str,
) -> Result<bool, DbError> {
    let exists_state: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM team_subscription_login_state \
            WHERE workspace_id = $1 AND login_key = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(login_key)
    .fetch_one(&mut *conn)
    .await?;
    if exists_state {
        return Ok(true);
    }
    let exists_pin: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM agent a \
             JOIN member m \
               ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
             JOIN agent_provider_pin p \
               ON p.workspace_id = a.workspace_id AND p.agent_member_id = a.member_id \
            WHERE a.workspace_id = $1 \
              AND m.kind = 'agent' \
              AND m.deleted_at IS NULL \
              AND a.classification_status = 'classified' \
              AND a.classification = 'team' \
              AND a.invocation_scope = 'workspace' \
              AND NOT a.personal_agent \
              AND NOT a.uses_owner_key \
              AND a.subscription_harness IS NULL \
              AND a.personal_external_owner_id IS NULL \
              AND p.kind = 'operator_env' \
              AND ('operator_env:' || COALESCE(NULLIF(btrim(p.model_provider), ''), 'default')) = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(login_key)
    .fetch_one(&mut *conn)
    .await?;
    Ok(exists_pin)
}

/// Reconnect a team subscription login under a new active owner (`admin_reconnect` or
/// `login_relay`), advancing `generation` so any stale waiting turns from before stop cannot run.
pub async fn record_login_reconnected_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    login_key: &str,
    actor_member_id: Uuid,
    owner_source: &str,
) -> Result<(Option<Uuid>, TeamSubscriptionLoginState), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("team_sub_login:{workspace_id}:{login_key}"))
        .execute(&mut *conn)
        .await?;
    let previous_owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT owner_member_id FROM team_subscription_login_state \
          WHERE workspace_id = $1 AND login_key = $2",
    )
    .bind(workspace_id)
    .bind(login_key)
    .fetch_optional(&mut *conn)
    .await?;
    let row = sqlx::query(
        "INSERT INTO team_subscription_login_state \
           (workspace_id, login_key, owner_member_id, owner_source, status, \
            stopped_reason, stopped_at, reconnected_by, reconnected_at, generation, updated_at) \
         VALUES ($1, $2, $3, $4, 'active', NULL, NULL, $3, now(), 2, now()) \
         ON CONFLICT (workspace_id, login_key) DO UPDATE \
           SET owner_member_id = EXCLUDED.owner_member_id, \
               owner_source = EXCLUDED.owner_source, \
               status = 'active', \
               stopped_reason = NULL, \
               stopped_at = NULL, \
               reconnected_by = EXCLUDED.reconnected_by, \
               reconnected_at = now(), \
               generation = team_subscription_login_state.generation + 1, \
               updated_at = now() \
         RETURNING workspace_id, login_key, owner_member_id, owner_source, status, \
                   stopped_reason, stopped_at, reconnected_by, reconnected_at, generation, updated_at",
    )
    .bind(workspace_id)
    .bind(login_key)
    .bind(actor_member_id)
    .bind(owner_source)
    .fetch_one(&mut *conn)
    .await?;
    Ok((
        previous_owner,
        TeamSubscriptionLoginState {
            workspace_id: row.try_get("workspace_id")?,
            login_key: row.try_get("login_key")?,
            owner_member_id: row.try_get("owner_member_id")?,
            owner_source: row.try_get("owner_source")?,
            status: row.try_get("status")?,
            stopped_reason: row.try_get("stopped_reason")?,
            stopped_at: row.try_get("stopped_at")?,
            reconnected_by: row.try_get("reconnected_by")?,
            reconnected_at: row.try_get("reconnected_at")?,
            generation: row.try_get("generation")?,
            updated_at: row.try_get("updated_at")?,
        },
    ))
}

/// Called in the same transaction when a human member leaves, is removed, or is suspended.
///
/// Finds every team subscription login owned by `departed_member_id` (either recorded in
/// `team_subscription_login_state` or fallen back to `COALESCE(pin.pinned_by, agent.owner_human_id)`),
/// marks each login `owner_unavailable`, cancels waiting turns & runs on those logins, and inserts
/// one admin notification per active workspace admin (excluding `departed_member_id`).
pub async fn on_member_unavailable_for_team_subscriptions_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    departed_member_id: Uuid,
    reason: TeamSubscriptionDepartureReason,
) -> Result<LoginOwnerLossOutcome, DbError> {
    // 1. Collect all login keys owned by this member (recorded state OR unrecorded fallback pin).
    let login_keys: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT login_key FROM ( \
           SELECT s.login_key \
             FROM team_subscription_login_state s \
            WHERE s.workspace_id = $1 \
              AND s.owner_member_id = $2 \
              AND s.status = 'active' \
           UNION \
           SELECT ('operator_env:' || COALESCE(NULLIF(btrim(p.model_provider), ''), 'default')) AS login_key \
             FROM agent a \
             JOIN member m \
               ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
             JOIN agent_provider_pin p \
               ON p.workspace_id = a.workspace_id AND p.agent_member_id = a.member_id \
            WHERE a.workspace_id = $1 \
              AND m.kind = 'agent' \
              AND m.deleted_at IS NULL \
              AND a.classification_status = 'classified' \
              AND a.classification = 'team' \
              AND a.invocation_scope = 'workspace' \
              AND NOT a.personal_agent \
              AND NOT a.uses_owner_key \
              AND a.subscription_harness IS NULL \
              AND a.personal_external_owner_id IS NULL \
              AND p.kind = 'operator_env' \
              AND COALESCE(p.pinned_by, a.owner_human_id) = $2 \
              AND NOT EXISTS ( \
                SELECT 1 FROM team_subscription_login_state s2 \
                 WHERE s2.workspace_id = a.workspace_id \
                   AND s2.login_key = ('operator_env:' || COALESCE(NULLIF(btrim(p.model_provider), ''), 'default')) \
              ) \
         ) affected \
         ORDER BY login_key",
    )
    .bind(workspace_id)
    .bind(departed_member_id)
    .fetch_all(&mut *conn)
    .await?;

    if login_keys.is_empty() {
        return Ok(LoginOwnerLossOutcome::default());
    }

    let mut outcome = LoginOwnerLossOutcome::default();
    let admin_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT m.id \
           FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
            AND wm.role IN ('owner', 'admin') \
            AND m.id <> $2 \
          ORDER BY m.id",
    )
    .bind(workspace_id)
    .bind(departed_member_id)
    .fetch_all(&mut *conn)
    .await?;

    for login_key in login_keys {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("team_sub_login:{workspace_id}:{login_key}"))
            .execute(&mut *conn)
            .await?;

        let generation: Option<i64> = sqlx::query_scalar(
            "INSERT INTO team_subscription_login_state \
               (workspace_id, login_key, owner_member_id, owner_source, status, \
                stopped_reason, stopped_at, generation, updated_at) \
             VALUES ($1, $2, $3, 'connection_register', 'owner_unavailable', $4, now(), 1, now()) \
             ON CONFLICT (workspace_id, login_key) DO UPDATE \
               SET status = 'owner_unavailable', \
                   stopped_reason = EXCLUDED.stopped_reason, \
                   stopped_at = now(), \
                   updated_at = now() \
             WHERE team_subscription_login_state.owner_member_id = $3 \
               AND team_subscription_login_state.status = 'active' \
             RETURNING generation",
        )
        .bind(workspace_id)
        .bind(&login_key)
        .bind(departed_member_id)
        .bind(reason.as_str())
        .fetch_optional(&mut *conn)
        .await?;

        let Some(generation) = generation else {
            // Reconnected to another active owner or already stopped while awaiting the lock.
            continue;
        };

        // Cancel all waiting turns & runs on this login.
        let waiting_runs: Vec<Uuid> = sqlx::query_scalar(
            "UPDATE team_subscription_turn \
                SET status = 'cancelled', \
                    cancel_reason = $3, \
                    finished_at = now(), \
                    updated_at = now() \
              WHERE workspace_id = $1 \
                AND login_key = $2 \
                AND status = 'waiting' \
             RETURNING run_id",
        )
        .bind(workspace_id)
        .bind(&login_key)
        .bind(CANCEL_REASON_LOGIN_UNAVAILABLE)
        .fetch_all(&mut *conn)
        .await?;

        // Return waiting run IDs so the caller cancels each `agent_run`, retires its outbox job,
        // and clears its status eye reaction in the same transaction (ADR-0200 L4).
        outcome.cancelled_run_ids.extend(waiting_runs);

        // Notify every active workspace admin.
        let dedup_key = format!(
            "login_owner_unavailable:{login_key}:{departed_member_id}:g{generation}:{}",
            reason.as_str()
        );
        let summary_line = reason.summary_line();
        for admin_id in &admin_ids {
            let inserted = sqlx::query(
                "INSERT INTO team_subscription_admin_notification \
                   (workspace_id, recipient_member_id, login_key, departed_owner_member_id, \
                    reason, dedup_key, summary_line) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7) \
                 ON CONFLICT (workspace_id, recipient_member_id, dedup_key) DO NOTHING \
                 RETURNING id, workspace_id, recipient_member_id, login_key, \
                           departed_owner_member_id, reason, summary_line, created_at, read_at",
            )
            .bind(workspace_id)
            .bind(admin_id)
            .bind(&login_key)
            .bind(departed_member_id)
            .bind(reason.as_str())
            .bind(&dedup_key)
            .bind(summary_line)
            .fetch_optional(&mut *conn)
            .await?;

            if let Some(row) = inserted {
                outcome.notices.push(TeamSubscriptionAdminNotice {
                    id: row.try_get("id")?,
                    workspace_id: row.try_get("workspace_id")?,
                    recipient_member_id: row.try_get("recipient_member_id")?,
                    login_key: row.try_get("login_key")?,
                    departed_owner_member_id: row.try_get("departed_owner_member_id")?,
                    reason: row.try_get("reason")?,
                    summary_line: row.try_get("summary_line")?,
                    created_at: row.try_get("created_at")?,
                    read_at: row.try_get("read_at")?,
                });
            }
        }
        outcome.stopped_login_keys.push(login_key);
    }

    Ok(outcome)
}

/// List notifications strictly bound to `recipient_member_id` (caller-only inbox).
pub async fn list_admin_notifications_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    recipient_member_id: Uuid,
    limit: i64,
) -> Result<Vec<TeamSubscriptionAdminNotice>, DbError> {
    let clamped = limit.clamp(1, 200);
    let rows = sqlx::query(
        "SELECT id, workspace_id, recipient_member_id, login_key, departed_owner_member_id, \
                reason, summary_line, created_at, read_at \
           FROM team_subscription_admin_notification \
          WHERE workspace_id = $1 AND recipient_member_id = $2 \
          ORDER BY created_at DESC, id DESC \
          LIMIT $3",
    )
    .bind(workspace_id)
    .bind(recipient_member_id)
    .bind(clamped)
    .fetch_all(&mut *conn)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(TeamSubscriptionAdminNotice {
            id: row.try_get("id")?,
            workspace_id: row.try_get("workspace_id")?,
            recipient_member_id: row.try_get("recipient_member_id")?,
            login_key: row.try_get("login_key")?,
            departed_owner_member_id: row.try_get("departed_owner_member_id")?,
            reason: row.try_get("reason")?,
            summary_line: row.try_get("summary_line")?,
            created_at: row.try_get("created_at")?,
            read_at: row.try_get("read_at")?,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_validation_allow_zero_and_reject_out_of_range() {
        let ws = Uuid::from_u128(1);
        let d = TeamSubscriptionTurnPolicy::defaults(ws);
        assert_eq!(d.max_concurrent_per_requester, 1);
        assert_eq!(d.max_hourly_per_requester, 20);
        assert!(d.is_default);

        let caps = TeamSubscriptionTurnCaps::default();
        assert_eq!(validate_policy_values(0, 0, caps), Ok((0, 0)));
        assert_eq!(validate_policy_values(1, 20, caps), Ok((1, 20)));
        assert_eq!(validate_policy_values(10, 200, caps), Ok((10, 200)));
        assert_eq!(
            validate_policy_values(-1, 20, caps),
            Err(TeamSubscriptionPolicyInvalid::ConcurrentOutOfRange { ceiling: 10 })
        );
        assert_eq!(
            validate_policy_values(11, 20, caps),
            Err(TeamSubscriptionPolicyInvalid::ConcurrentOutOfRange { ceiling: 10 })
        );
        assert_eq!(
            validate_policy_values(1, -1, caps),
            Err(TeamSubscriptionPolicyInvalid::HourlyOutOfRange { ceiling: 200 })
        );
        assert_eq!(
            validate_policy_values(1, 201, caps),
            Err(TeamSubscriptionPolicyInvalid::HourlyOutOfRange { ceiling: 200 })
        );
    }

    #[test]
    fn enqueue_decision_enforces_login_zero_and_20_per_hour() {
        assert_eq!(
            decide_enqueue(false, 1, 20, 0),
            Err(TeamSubscriptionRefusal::LoginOwnerUnavailable)
        );
        assert_eq!(
            decide_enqueue(true, 0, 20, 0),
            Err(TeamSubscriptionRefusal::DisabledByLimit)
        );
        assert_eq!(
            decide_enqueue(true, 1, 0, 0),
            Err(TeamSubscriptionRefusal::DisabledByLimit)
        );
        assert_eq!(decide_enqueue(true, 1, 20, 19), Ok(()));
        assert_eq!(
            decide_enqueue(true, 1, 20, 20),
            Err(TeamSubscriptionRefusal::HourlyLimitReached)
        );
    }

    #[test]
    fn pre_execution_verdict_checks_requester_agent_login_limit_and_slot() {
        let open = PreExecutionFacts {
            login_active: true,
            agent_eligible: true,
            requester_eligible: true,
            max_concurrent: 1,
            max_hourly: 20,
            running_for_requester: 0,
        };
        assert_eq!(
            decide_pre_execution(open),
            TeamSubscriptionStartVerdict::Acquired
        );
        // Same requester already running 1 -> Wait (slot full).
        assert_eq!(
            decide_pre_execution(PreExecutionFacts {
                running_for_requester: 1,
                ..open
            }),
            TeamSubscriptionStartVerdict::Wait
        );
        // Departed requester while waiting -> Cancel(RequesterIneligible).
        assert_eq!(
            decide_pre_execution(PreExecutionFacts {
                requester_eligible: false,
                ..open
            }),
            TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::RequesterIneligible)
        );
        // Archived / paused / removed agent while waiting -> Cancel(AgentIneligible).
        assert_eq!(
            decide_pre_execution(PreExecutionFacts {
                agent_eligible: false,
                ..open
            }),
            TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::AgentIneligible)
        );
        // Login owner departed / suspended -> Cancel(LoginOwnerUnavailable).
        assert_eq!(
            decide_pre_execution(PreExecutionFacts {
                login_active: false,
                ..open
            }),
            TeamSubscriptionStartVerdict::Cancel(
                TeamSubscriptionCancelReason::LoginOwnerUnavailable
            )
        );
        // Admin set either limit to 0 -> Cancel(DisabledByLimit).
        assert_eq!(
            decide_pre_execution(PreExecutionFacts {
                max_concurrent: 0,
                ..open
            }),
            TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::DisabledByLimit)
        );
    }

    #[test]
    fn login_key_formatting_and_validation() {
        assert_eq!(
            canonical_operator_env_login_key(None),
            "operator_env:default"
        );
        assert_eq!(
            canonical_operator_env_login_key(Some("openai-codex")),
            "operator_env:openai-codex"
        );
        assert!(is_valid_login_key("operator_env:default"));
        assert!(is_valid_login_key("operator_env:openai-codex"));
        assert!(is_valid_login_key("operator_env:anthropic"));
        assert!(!is_valid_login_key("team_link:0"));
        assert!(!is_valid_login_key("operator_env:"));
        assert!(!is_valid_login_key("operator_env:../bad"));
        assert!(!is_valid_login_key("operator_env:UPPER"));
    }
}
