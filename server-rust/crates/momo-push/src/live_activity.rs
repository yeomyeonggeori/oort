//! Live Activity token registration and single status-reduction source of truth
//! (ADR-0204 증보 8, #7520, LA-E1).
//!
//! ## Boundaries held here
//! 1. **One phone, one active Live Activity** — serialized by `device FOR UPDATE`
//!    and enforced at rest by `live_activity_device_active_uniq`.
//! 2. **Raw `activity_push_token` never leaves PostgreSQL on reads** — `LiveActivityRecord`
//!    carries only `token_suffix` (8 lowercase hex chars), `LiveActivityInput`'s
//!    `Debug` redacts the raw token, audit rows never embed it, and a unit test
//!    guards against selecting `activity_push_token`.
//! 3. **Single status reducer** — [`reduce_live_activity_status`] maps the 9
//!    [`RunPhase`] variants into the closed wire vocabulary, exposing
//!    `awaiting_approval` ONLY when [`crate::approvers::may_approve_in_tx`] and
//!    active membership in the approval's channel confirm the viewer can approve,
//!    and masking it as `running` otherwise.
//! 4. **No `outbox` SQL here** — `momo-outbox` owns `outbox`; the caller passes
//!    the delivery-job `leased` boolean from `momo_outbox::pending_job_facts_for_runs_in_tx`.

use std::fmt;

use chrono::{DateTime, Utc};
use momo_agent::{RunPhase, RunStatus};
use momo_auth::{lock_session_for_registration, RegistrationSession};
use momo_db::DbError;
use serde::Serialize;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::approvers::{may_approve_in_tx, ApprovalCard};

/// Default iOS bundle identifier (`clients/mobile/ios/MomoMobile.xcodeproj`).
pub const DEFAULT_IOS_BUNDLE_ID: &str = "app.momo.ios";

/// Apple ActivityKit remote-update APNs topic suffix.
pub const LIVE_ACTIVITY_TOPIC_SUFFIX: &str = ".push-type.liveactivity";

/// Maximum Live Activity registration lifetime (8 hours, ADR-0204 LA4-2).
pub const LIVE_ACTIVITY_MAX_TTL_SECS: i64 = 28_800;

/// Per-member cap on simultaneously active Live Activities across iOS devices
/// (ADR-0204 LA-P3 default, aligned with `SYSTEM_PUSH_MAX_TARGETS`).
pub const LIVE_ACTIVITY_MEMBER_MAX_ACTIVE: i64 = 5;

/// Bounded wait for lock acquisition (`SET LOCAL lock_timeout`), matching
/// `device::REGISTRATION_LOCK_WAIT_SECS`.
pub const LIVE_ACTIVITY_LOCK_WAIT_SECS: u64 = 3;

/// Per-device `PUT /live-activity` rate-limit budget (20 requests / 60s, ADR-0204 LA1-3).
pub const LIVE_ACTIVITY_PUT_RATE_LIMIT: u32 = 20;
pub const LIVE_ACTIVITY_PUT_RATE_WINDOW_SECS: u64 = 60;

/// Transaction-scoped advisory lock serializing one member's Live Activity mutations.
pub const LIVE_ACTIVITY_MEMBER_LOCK_SQL: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

/// Unique index / primary-key constraint names from the `live_activity_registration` migration.
const TOKEN_ACTIVE_UNIQ_CONSTRAINT: &str = "live_activity_token_active_uniq";
const TOKEN_PURPOSE_PK_CONSTRAINT: &str = "apns_token_purpose_pkey";
const SQLSTATE_UNIQUE_VIOLATION: &str = "23505";
const SQLSTATE_LOCK_NOT_AVAILABLE: &str = "55P03";
const SQLSTATE_DEADLOCK_DETECTED: &str = "40P01";

/// Closed purpose labels stored in `apns_token_purpose` to separate regular alert
/// push tokens from Live Activity push tokens atomically across workspaces (#7520).
pub const APNS_TOKEN_PURPOSE_ALERT: &str = "alert";
pub const APNS_TOKEN_PURPOSE_LIVE_ACTIVITY: &str = "live_activity";

/// Atomically claim `(token_hash, apns_env)` for `purpose` without exposing other workspaces.
pub const CLAIM_APNS_TOKEN_PURPOSE_SQL: &str = "\
    INSERT INTO apns_token_purpose (workspace_id, token_hash, apns_env, purpose) \
    VALUES ($1, sha256(convert_to($2, 'UTF8')), $3::push_env, $4) \
    ON CONFLICT (token_hash, apns_env) DO NOTHING \
    RETURNING purpose";

/// Inspect whether an already-claimed `(token_hash, apns_env)` belongs to THIS workspace
/// (FORCE RLS hides every other workspace, returning zero rows).
pub const LOOKUP_APNS_TOKEN_PURPOSE_SQL: &str = "\
    SELECT purpose \
      FROM apns_token_purpose \
     WHERE workspace_id = $1 \
       AND token_hash = sha256(convert_to($2, 'UTF8')) \
       AND apns_env = $3::push_env";

/// Token-rotation UPDATE for Case 1: preserves `session_id`, `selected_at`, and `expires_at`,
/// requires matching `session_id`, active `ended_at IS NULL`, and unexpired `expires_at > now()`.
pub const ROTATE_LIVE_ACTIVITY_TOKEN_SQL_PREFIX: &str = "\
    UPDATE live_activity_registration \
       SET activity_push_token = $3, \
           token_hash = sha256(convert_to($3, 'UTF8')), \
           token_suffix = right($3, 8), \
           apns_topic = $4, \
           last_confirmed_at = now(), \
           updated_at = now() \
     WHERE workspace_id = $1 \
       AND id = $2 \
       AND session_id = $5 \
       AND ended_at IS NULL \
       AND expires_at > now() \
    RETURNING ";

/// Lazy TTL-expiry scrub when a late PUT arrives after `expires_at` before the sweep runs.
const SCRUB_EXPIRED_LIVE_ACTIVITY_SQL: &str = "\
    UPDATE live_activity_registration \
       SET ended_at = now(), \
           end_reason = 'ttl_expired', \
           activity_push_token = NULL, \
           token_hash = NULL, \
           updated_at = now() \
     WHERE workspace_id = $1 \
       AND id = $2 \
       AND ended_at IS NULL \
       AND expires_at <= now()";

/// Run visibility, requester (`ActiveRunScope::Mine`), DM history floor, and non-terminal query.
/// Takes `FOR SHARE OF c, vm` to serialize with channel archive, leave, removal, and DM leave (R3).
pub const UPSERT_RUN_VISIBILITY_SQL: &str = "\
    SELECT r.channel_id, \
           r.agent_member_id, \
           r.status::text AS status, \
           ( \
             EXISTS (SELECT 1 FROM message tm \
                      WHERE tm.workspace_id = r.workspace_id \
                        AND tm.id = r.trigger_message_id \
                        AND tm.author_member_id = $2 \
                        AND (vm.history_from_seq IS NULL OR tm.seq >= vm.history_from_seq)) \
             OR EXISTS (SELECT 1 FROM audit_log al \
                         WHERE al.workspace_id = r.workspace_id \
                           AND al.run_id = r.id \
                           AND al.action = 'agent.work.queued' \
                           AND al.actor_member_id = $2) \
           ) AS is_requester \
      FROM agent_run r \
      JOIN channel c \
        ON c.workspace_id = r.workspace_id \
       AND c.id = r.channel_id \
       AND c.archived_at IS NULL \
      JOIN membership vm \
        ON vm.workspace_id = r.workspace_id \
       AND vm.channel_id = r.channel_id \
       AND vm.member_id = $2 \
       AND vm.left_at IS NULL \
     WHERE r.workspace_id = $1 \
       AND r.id = $3 \
       AND ( \
         r.trigger_message_id IS NULL \
         OR EXISTS ( \
           SELECT 1 FROM message tm_vis \
            WHERE tm_vis.workspace_id = r.workspace_id \
              AND tm_vis.id = r.trigger_message_id \
              AND (vm.history_from_seq IS NULL OR tm_vis.seq >= vm.history_from_seq) \
         ) \
       ) \
       FOR SHARE OF c, vm";

/// Audit actions written for Live Activity lifecycle mutations.
pub const AUDIT_LIVE_ACTIVITY_REGISTERED: &str = "live_activity.registered";
pub const AUDIT_LIVE_ACTIVITY_REGISTERED_SCHEMA: &str = "momo.live_activity.registered.v1";
pub const AUDIT_LIVE_ACTIVITY_UNREGISTERED: &str = "live_activity.unregistered";
pub const AUDIT_LIVE_ACTIVITY_UNREGISTERED_SCHEMA: &str = "momo.live_activity.unregistered.v1";

/// Build the advisory-lock key for one `(workspace, member)`.
pub fn live_activity_member_lock_key(workspace_id: Uuid, member_id: Uuid) -> String {
    format!("momo.live_activity.member:{workspace_id}:{member_id}")
}

/// Derive the exact required APNs Live Activity topic from the configured iOS bundle ID.
pub fn expected_live_activity_topic(ios_bundle_id: &str) -> String {
    format!("{ios_bundle_id}{LIVE_ACTIVITY_TOPIC_SUFFIX}")
}

// ---------------------------------------------------------------------------
// Single status-reduction source of truth (#7520 Acceptance 4 & 5)
// ---------------------------------------------------------------------------

/// Closed Live Activity wire status codes.
///
/// Contains NO display names, NO free text, NO stage strings, and NO approval IDs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveActivityStatus {
    /// Run is queued and no agent has leased its delivery job yet (대기 중).
    Queued,
    /// Agent leased the delivery job, no progress reported yet (가져감).
    Claimed,
    /// Run is actively working, OR parked on an approval the viewer cannot approve (작업 중).
    Running,
    /// Run is paused (일시정지).
    Paused,
    /// Run is awaiting approval AND this viewer is authorized to approve it (승인 필요).
    AwaitingApproval,
    /// Non-terminal run whose lease/confirmation is delayed (확인 지연 — delivery layer).
    Delayed,
    /// Run finished successfully (완료).
    Succeeded,
    /// Run finished with failure (실패).
    Failed,
    /// Run timed out (시간 초과).
    TimedOut,
    /// Run was cancelled (취소됨).
    Cancelled,
    /// Content-less immediate dismissal (revocation / replacement / stop / TTL).
    Ended,
}

impl LiveActivityStatus {
    pub const fn as_wire(self) -> &'static str {
        match self {
            LiveActivityStatus::Queued => "queued",
            LiveActivityStatus::Claimed => "claimed",
            LiveActivityStatus::Running => "running",
            LiveActivityStatus::Paused => "paused",
            LiveActivityStatus::AwaitingApproval => "awaiting_approval",
            LiveActivityStatus::Delayed => "delayed",
            LiveActivityStatus::Succeeded => "succeeded",
            LiveActivityStatus::Failed => "failed",
            LiveActivityStatus::TimedOut => "timed_out",
            LiveActivityStatus::Cancelled => "cancelled",
            LiveActivityStatus::Ended => "ended",
        }
    }

    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            LiveActivityStatus::Succeeded
                | LiveActivityStatus::Failed
                | LiveActivityStatus::TimedOut
                | LiveActivityStatus::Cancelled
                | LiveActivityStatus::Ended
        )
    }
}

/// Derive [`RunPhase`] from stored `agent_run.status` and delivery-job lease state.
///
/// Exact same rule as `momo_agent::run_progress::assemble_run_progress`:
/// `Queued` + `leased == true` becomes `Claimed`; all other statuses map 1:1.
pub const fn derive_run_phase(status: RunStatus, leased: bool) -> RunPhase {
    match status {
        RunStatus::Queued if leased => RunPhase::Claimed,
        RunStatus::Queued => RunPhase::Queued,
        RunStatus::Running => RunPhase::Running,
        RunStatus::AwaitingApproval => RunPhase::AwaitingApproval,
        RunStatus::Paused => RunPhase::Paused,
        RunStatus::Succeeded => RunPhase::Succeeded,
        RunStatus::Failed => RunPhase::Failed,
        RunStatus::TimedOut => RunPhase::TimedOut,
        RunStatus::Cancelled => RunPhase::Cancelled,
    }
}

/// The ONE pure reducer mapping a run's [`RunPhase`] and the viewer's approval
/// authority (`can_approve`) to a closed [`LiveActivityStatus`].
///
/// * `Queued` -> `queued` (대기 중)
/// * `Claimed` -> `claimed` (가져감)
/// * `Running` -> `running` (작업 중)
/// * `Paused` -> `paused` (일시정지)
/// * `AwaitingApproval` -> `awaiting_approval` ONLY when `can_approve` is true;
///   otherwise masked as `running` (작업 중) so non-approvers are never prompted.
/// * `Succeeded` / `Failed` / `TimedOut` / `Cancelled` -> distinct terminal codes.
pub const fn reduce_live_activity_status(phase: RunPhase, can_approve: bool) -> LiveActivityStatus {
    match phase {
        RunPhase::Queued => LiveActivityStatus::Queued,
        RunPhase::Claimed => LiveActivityStatus::Claimed,
        RunPhase::Running => LiveActivityStatus::Running,
        RunPhase::Paused => LiveActivityStatus::Paused,
        RunPhase::AwaitingApproval => {
            if can_approve {
                LiveActivityStatus::AwaitingApproval
            } else {
                LiveActivityStatus::Running
            }
        }
        RunPhase::Succeeded => LiveActivityStatus::Succeeded,
        RunPhase::Failed => LiveActivityStatus::Failed,
        RunPhase::TimedOut => LiveActivityStatus::TimedOut,
        RunPhase::Cancelled => LiveActivityStatus::Cancelled,
    }
}

/// Minimal closed `content_state` payload shared between server and phone (ADR-0204 LA3-3).
///
/// Strictly 3 keys (`status`, `selected_at`, `last_confirmed_at`): zero names,
/// zero free text, zero approval IDs, zero logo URLs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LiveActivityContentState {
    pub status: LiveActivityStatus,
    pub selected_at: i64,
    pub last_confirmed_at: i64,
}

/// Build the closed `content_state` for a run at a point in time.
///
/// When a non-terminal run is delayed (`is_delayed == true`), status becomes
/// `delayed` while preserving `last_confirmed_at` as the last confirmed past timestamp.
/// Terminal runs never turn into `delayed`.
pub const fn reduce_live_activity_content_state(
    phase: RunPhase,
    can_approve: bool,
    is_delayed: bool,
    selected_at_secs: i64,
    last_confirmed_at_secs: i64,
) -> LiveActivityContentState {
    let reduced = reduce_live_activity_status(phase, can_approve);
    let status = if is_delayed && !reduced.is_terminal() {
        LiveActivityStatus::Delayed
    } else {
        reduced
    };
    LiveActivityContentState {
        status,
        selected_at: selected_at_secs,
        last_confirmed_at: last_confirmed_at_secs,
    }
}

/// Content-less immediate dismissal state (`status = "ended"`, `0` / `0`, ADR-0204 LA3-3).
pub const fn ended_live_activity_content_state() -> LiveActivityContentState {
    LiveActivityContentState {
        status: LiveActivityStatus::Ended,
        selected_at: 0,
        last_confirmed_at: 0,
    }
}

// ---------------------------------------------------------------------------
// Validated input & errors
// ---------------------------------------------------------------------------

/// Input validation failures (all 400 `invalid_request`, zero DB writes, never echo raw token).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum LiveActivityInputError {
    #[error("runId must be a UUID")]
    RunId,
    #[error("activityId must be 1-128 non-whitespace printable characters")]
    ActivityId,
    #[error("activityPushToken must be a 16-512 char hex string")]
    ActivityPushToken,
    #[error("apnsEnv must be sandbox or production")]
    ApnsEnv,
    #[error("apnsTopic must match the server's Live Activity APNs topic")]
    ApnsTopic,
}

/// Validated `PUT .../devices/{deviceId}/live-activity` payload.
#[derive(Clone)]
pub struct LiveActivityInput {
    pub run_id: Uuid,
    pub activity_id: String,
    activity_push_token: String,
    token_suffix: String,
    pub apns_env: String,
    pub apns_topic: String,
}

impl fmt::Debug for LiveActivityInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LiveActivityInput")
            .field("run_id", &self.run_id)
            .field("activity_id", &self.activity_id)
            .field("activity_push_token", &"[REDACTED]")
            .field("token_suffix", &self.token_suffix)
            .field("apns_env", &self.apns_env)
            .field("apns_topic", &self.apns_topic)
            .finish()
    }
}

impl LiveActivityInput {
    pub fn parse(
        run_id: &str,
        activity_id: &str,
        activity_push_token: &str,
        apns_env: &str,
        apns_topic: &str,
        ios_bundle_id: &str,
    ) -> Result<Self, LiveActivityInputError> {
        let run_id = Uuid::parse_str(run_id.trim()).map_err(|_| LiveActivityInputError::RunId)?;
        let activity_id = validate_activity_id(activity_id)?;
        let activity_push_token = normalize_activity_push_token(activity_push_token)?;
        let token_suffix = activity_push_token[activity_push_token.len() - 8..].to_string();
        let apns_env = validate_apns_env(apns_env)?;
        let apns_topic = validate_live_activity_topic(apns_topic, ios_bundle_id)?;
        Ok(Self {
            run_id,
            activity_id,
            activity_push_token,
            token_suffix,
            apns_env,
            apns_topic,
        })
    }

    pub fn token_suffix(&self) -> &str {
        &self.token_suffix
    }
}

/// Validate an ActivityKit local activity identifier (`1..=128`, no whitespace or control chars).
pub fn validate_activity_id(raw: &str) -> Result<String, LiveActivityInputError> {
    let clean = raw
        .chars()
        .all(|c| !c.is_whitespace() && (c as u32) >= 0x20 && (c as u32) != 0x7F);
    let len = raw.chars().count();
    if (1..=128).contains(&len) && clean {
        Ok(raw.to_string())
    } else {
        Err(LiveActivityInputError::ActivityId)
    }
}

fn normalize_activity_push_token(raw: &str) -> Result<String, LiveActivityInputError> {
    let trimmed = raw.trim();
    if trimmed != raw {
        return Err(LiveActivityInputError::ActivityPushToken);
    }
    let lowered = raw.to_ascii_lowercase();
    let len = lowered.len();
    if (16..=512).contains(&len) && lowered.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(lowered)
    } else {
        Err(LiveActivityInputError::ActivityPushToken)
    }
}

fn validate_apns_env(raw: &str) -> Result<String, LiveActivityInputError> {
    match raw {
        "sandbox" | "production" => Ok(raw.to_string()),
        _ => Err(LiveActivityInputError::ApnsEnv),
    }
}

fn validate_live_activity_topic(
    raw: &str,
    ios_bundle_id: &str,
) -> Result<String, LiveActivityInputError> {
    let clean = raw
        .chars()
        .all(|c| !c.is_whitespace() && (c as u32) >= 0x20 && (c as u32) != 0x7F);
    let len = raw.chars().count();
    let expected = expected_live_activity_topic(ios_bundle_id);
    if (1..=256).contains(&len) && clean && raw == expected {
        Ok(raw.to_string())
    } else {
        Err(LiveActivityInputError::ApnsTopic)
    }
}

/// Domain rejections for Live Activity API calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveActivityRejection {
    /// Active non-deleted human workspace membership required (403 `forbidden`).
    NotActiveHuman,
    /// Calling session lineage ended or missing (401 `token_revoked`).
    SessionEnded,
    /// Device does not exist, belongs to another workspace (hidden by RLS), or is a
    /// dormant device owned by another member (404 `not_found`).
    DeviceNotFound,
    /// Device belongs to another member in this workspace and holds a live registration
    /// (403 `forbidden`).
    DeviceOwnedByAnotherMember,
    /// Device platform is not `ios` (409 `device_platform_not_ios`).
    DevicePlatformNotIos,
    /// Requested `apnsEnv` mismatches the device's active iOS push token env, server
    /// `MOMO_APNS_ENV`, or existing active activity env (409 `apns_env_mismatch`).
    ApnsEnvMismatch,
    /// Run does not exist, is in another workspace, is in an archived channel, or caller
    /// is not an active member of its channel (404 `not_found`).
    RunNotFound,
    /// Caller is an active member of the channel, but not the run's requester
    /// (403 `live_activity_requester_only`).
    RequesterOnly,
    /// Run is already terminal (`succeeded`/`failed`/`cancelled`/`timed_out`)
    /// (409 `run_already_finished`).
    RunAlreadyFinished,
    /// Requested `activityId` was already closed (`ended_at IS NOT NULL`)
    /// (409 `activity_already_ended`).
    ActivityAlreadyEnded,
    /// Requested `activityId` passed its 8h TTL (`expires_at <= now()`); the expired
    /// row has been scrubbed (`end_reason = 'ttl_expired'`, token cleared) and the
    /// renewal is rejected (409 `activity_already_ended`).
    ActivityExpired,
    /// Requested `activityId` belongs to a different session lineage (403 `forbidden`,
    /// zero writes; rotation never transfers an activity across sessions).
    SessionMismatch,
    /// Requested `activityId` is already bound to a different `runId`
    /// (409 `activity_run_mismatch`).
    ActivityRunMismatch,
    /// Token conflicts with an active Live Activity token anywhere (same or other
    /// workspace/member/device) OR with a regular alert `push_token`
    /// (409 `live_activity_token_conflict`, opaque single response).
    TokenConflict,
}

/// Pure decision verifying that a locked iOS device currently holds an active regular
/// `push_token` registration matching `requested_env` (and optional server `configured_apns_env`).
///
/// A revoked/dormant device (`active_device_envs.is_empty()`) MUST re-register via
/// `POST /devices` before any new Live Activity can be attached (ADR-0204 증보 8 R5).
pub fn check_active_device_env(
    active_device_envs: &[String],
    configured_apns_env: Option<&str>,
    requested_env: &str,
) -> Result<(), LiveActivityRejection> {
    if active_device_envs.is_empty() {
        return Err(LiveActivityRejection::DeviceNotFound);
    }
    if let Some(expected_env) = configured_apns_env {
        if expected_env != requested_env {
            return Err(LiveActivityRejection::ApnsEnvMismatch);
        }
    }
    if !active_device_envs.iter().any(|e| e == requested_env) {
        return Err(LiveActivityRejection::ApnsEnvMismatch);
    }
    Ok(())
}

/// Pure decision for the atomic `apns_token_purpose` claim.
///
/// * `inserted_purpose == Some(expected_purpose)` — fresh claim succeeded.
/// * `inserted_purpose == None` and `visible_workspace_purpose == Some(expected_purpose)` —
///   already claimed for the SAME purpose in THIS workspace (idempotent re-register/rotation).
/// * `visible_workspace_purpose == Some(other)` — same workspace, opposite purpose (`alert` vs
///   `live_activity`) -> conflict.
/// * `visible_workspace_purpose == None` — claimed in ANOTHER workspace (hidden by FORCE RLS) ->
///   conflict (opaque, indistinguishable from same-workspace conflict).
pub fn evaluate_token_purpose_claim(
    inserted_purpose: Option<&str>,
    visible_workspace_purpose: Option<&str>,
    expected_purpose: &str,
) -> Result<(), LiveActivityRejection> {
    if inserted_purpose == Some(expected_purpose) {
        return Ok(());
    }
    if visible_workspace_purpose == Some(expected_purpose) {
        return Ok(());
    }
    Err(LiveActivityRejection::TokenConflict)
}

/// Snapshot of an existing `(workspace_id, device_id, activity_id)` row used to decide
/// rotation vs rejection without ever mutating across session lineages or past TTL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExistingActivitySnapshot<'a> {
    pub run_id: Uuid,
    pub session_id: Uuid,
    pub apns_env: &'a str,
    pub ended: bool,
    pub expired: bool,
}

/// Outcome of evaluating an existing `(workspace_id, device_id, activity_id)` row on `PUT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExistingActivityDecision {
    /// Same active, unexpired activity in the same session lineage, run, and APNs env.
    Rotate,
    /// Row is already closed (`ended_at IS NOT NULL`): reject with zero writes.
    AlreadyEnded,
    /// Row belongs to a different session lineage: reject with 403 and zero writes.
    SessionMismatch,
    /// Row passed `expires_at` (`ended_at IS NULL` ∧ `expires_at <= now()`): scrub and reject.
    ExpiredNeedsScrub,
    /// Activity is bound to a different `run_id`.
    RunMismatch,
    /// Activity is bound to a different `apns_env`.
    EnvMismatch,
}

/// Pure decision for Case 1–3 when `(workspace_id, device_id, activity_id)` already exists.
///
/// Checks `ended` first, then `session_id` (so another session lineage never causes any write
/// or transfers ownership), then `expired` (8h TTL cap), then `run_id`, then `apns_env`.
pub fn evaluate_existing_activity(
    existing: &ExistingActivitySnapshot<'_>,
    caller_session_id: Uuid,
    requested_run_id: Uuid,
    requested_env: &str,
) -> ExistingActivityDecision {
    if existing.ended {
        return ExistingActivityDecision::AlreadyEnded;
    }
    if existing.session_id != caller_session_id {
        return ExistingActivityDecision::SessionMismatch;
    }
    if existing.expired {
        return ExistingActivityDecision::ExpiredNeedsScrub;
    }
    if existing.run_id != requested_run_id {
        return ExistingActivityDecision::RunMismatch;
    }
    if existing.apns_env != requested_env {
        return ExistingActivityDecision::EnvMismatch;
    }
    ExistingActivityDecision::Rotate
}

/// Failures that always abort and roll back the database transaction.
#[derive(Debug, thiserror::Error)]
pub enum LiveActivityError {
    #[error(transparent)]
    Db(#[from] DbError),
    /// Global active token unique conflict (`live_activity_token_active_uniq`, `23505`).
    #[error("activity push token is already in use")]
    TokenConflict,
    /// Lock timeout (`55P03`), deadlock (`40P01`), or concurrent device/activity race (`23505`).
    #[error("concurrent live activity update — retry")]
    ConcurrentUpdate,
}

impl From<sqlx::Error> for LiveActivityError {
    fn from(error: sqlx::Error) -> Self {
        LiveActivityError::Db(DbError::from(error))
    }
}

/// Returns `true` when a PostgreSQL unique-violation constraint name represents a global
/// token-ownership or token-purpose collision (mapped to opaque `409 live_activity_token_conflict`).
pub fn is_token_conflict_constraint(constraint: Option<&str>) -> bool {
    matches!(
        constraint,
        Some(TOKEN_ACTIVE_UNIQ_CONSTRAINT | TOKEN_PURPOSE_PK_CONSTRAINT)
    )
}

fn classify_write_error(error: sqlx::Error) -> LiveActivityError {
    if let Some(db_err) = error.as_database_error() {
        let code = db_err.code();
        match code.as_deref() {
            Some(SQLSTATE_UNIQUE_VIOLATION) => {
                if is_token_conflict_constraint(db_err.constraint()) {
                    return LiveActivityError::TokenConflict;
                }
                return LiveActivityError::ConcurrentUpdate;
            }
            Some(SQLSTATE_LOCK_NOT_AVAILABLE | SQLSTATE_DEADLOCK_DETECTED) => {
                return LiveActivityError::ConcurrentUpdate;
            }
            _ => {}
        }
    }
    LiveActivityError::from(error)
}

fn classify_lock_error(error: sqlx::Error) -> LiveActivityError {
    if let Some(db_err) = error.as_database_error() {
        if matches!(
            db_err.code().as_deref(),
            Some(SQLSTATE_LOCK_NOT_AVAILABLE | SQLSTATE_DEADLOCK_DETECTED)
        ) {
            return LiveActivityError::ConcurrentUpdate;
        }
    }
    LiveActivityError::from(error)
}

// ---------------------------------------------------------------------------
// Stored records (never carry raw `activity_push_token`)
// ---------------------------------------------------------------------------

/// Stored registration summary returned to the caller (raw token is unrepresentable).
#[derive(Debug, Clone)]
pub struct LiveActivityRecord {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub device_id: Uuid,
    pub member_id: Uuid,
    pub session_id: Uuid,
    pub run_id: Uuid,
    pub channel_id: Uuid,
    pub activity_id: String,
    pub token_suffix: String,
    pub apns_env: String,
    pub apns_topic: String,
    pub selected_at: DateTime<Utc>,
    pub last_confirmed_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

/// Outcome of `PUT .../live-activity` before status resolution.
#[derive(Debug, Clone)]
pub struct LiveActivityUpsertOutcome {
    pub record: LiveActivityRecord,
    pub agent_member_id: Uuid,
    pub run_status: RunStatus,
    /// `true` on initial insert or replacement (`201 Created`); `false` on repeat/rotation (`200 OK`).
    pub created: bool,
    /// `true` when an existing active Live Activity on this device was atomically replaced.
    pub replaced_previous: bool,
}

/// Outcome of `GET .../live-activity` before status resolution.
#[derive(Debug, Clone)]
pub struct LiveActivityLookup {
    pub record: LiveActivityRecord,
    pub agent_member_id: Uuid,
    pub run_status: RunStatus,
}

/// Outcome of `DELETE .../live-activity`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveActivityDeleteOutcome {
    Ended {
        activity_id: String,
        end_reason: &'static str,
    },
    AlreadyEndedOrReplaced,
    NoActiveRegistration,
}

/// Resolved live status for one run, computed by the single status reducer.
#[derive(Debug, Clone)]
pub struct ResolvedLiveActivityRunStatus {
    pub status: LiveActivityStatus,
    pub raw_status: RunStatus,
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub last_confirmed_at: DateTime<Utc>,
}

// ---------------------------------------------------------------------------
// Internal DB helpers (all run inside caller's RLS tenant transaction)
// ---------------------------------------------------------------------------

const LIVE_ACTIVITY_RECORD_COLS: &str = "\
    id, workspace_id, device_id, member_id, session_id, run_id, channel_id, \
    activity_id, token_suffix, apns_env::text AS apns_env, apns_topic, \
    selected_at, last_confirmed_at, expires_at";

fn decode_record(row: &sqlx::postgres::PgRow) -> Result<LiveActivityRecord, DbError> {
    Ok(LiveActivityRecord {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        device_id: row.try_get("device_id")?,
        member_id: row.try_get("member_id")?,
        session_id: row.try_get("session_id")?,
        run_id: row.try_get("run_id")?,
        channel_id: row.try_get("channel_id")?,
        activity_id: row.try_get("activity_id")?,
        token_suffix: row.try_get("token_suffix")?,
        apns_env: row.try_get("apns_env")?,
        apns_topic: row.try_get("apns_topic")?,
        selected_at: row.try_get("selected_at")?,
        last_confirmed_at: row.try_get("last_confirmed_at")?,
        expires_at: row.try_get("expires_at")?,
    })
}

async fn set_lock_timeout_in_tx(conn: &mut PgConnection) -> Result<(), LiveActivityError> {
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(format!("{LIVE_ACTIVITY_LOCK_WAIT_SECS}s"))
        .execute(&mut *conn)
        .await
        .map_err(classify_lock_error)?;
    Ok(())
}

async fn is_active_human_member_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM member m \
             JOIN workspace_membership wm \
               ON wm.workspace_id = m.workspace_id \
              AND wm.member_id = m.id \
            WHERE m.workspace_id = $1 \
              AND m.id = $2 \
              AND m.kind = 'human' \
              AND m.status = 'active' \
              AND m.deleted_at IS NULL \
         )",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await?)
}

async fn device_has_any_live_registration_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    device_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT ( \
           EXISTS (SELECT 1 FROM push_token \
                    WHERE workspace_id = $1 AND device_id = $2 AND invalidated_at IS NULL) \
           OR EXISTS (SELECT 1 FROM live_activity_registration \
                       WHERE workspace_id = $1 AND device_id = $2 AND ended_at IS NULL) \
         )",
    )
    .bind(workspace_id)
    .bind(device_id)
    .fetch_one(&mut *conn)
    .await?)
}

async fn lock_and_check_ios_device_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    device_id: Uuid,
    for_update: bool,
) -> Result<Result<(), LiveActivityRejection>, LiveActivityError> {
    let sql = if for_update {
        "SELECT member_id, platform::text AS platform \
           FROM device \
          WHERE workspace_id = $1 AND id = $2 \
          FOR UPDATE"
    } else {
        "SELECT member_id, platform::text AS platform \
           FROM device \
          WHERE workspace_id = $1 AND id = $2"
    };
    let row = sqlx::query(sql)
        .bind(workspace_id)
        .bind(device_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(classify_lock_error)?;

    let Some(row) = row else {
        return Ok(Err(LiveActivityRejection::DeviceNotFound));
    };
    let owner: Uuid = row.try_get("member_id").map_err(DbError::from)?;
    let platform: String = row.try_get("platform").map_err(DbError::from)?;
    if owner != member_id {
        let live = device_has_any_live_registration_in_tx(conn, workspace_id, device_id).await?;
        return Ok(Err(if live {
            LiveActivityRejection::DeviceOwnedByAnotherMember
        } else {
            LiveActivityRejection::DeviceNotFound
        }));
    }
    if platform != "ios" {
        return Ok(Err(LiveActivityRejection::DevicePlatformNotIos));
    }
    Ok(Ok(()))
}

async fn lock_live_session_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<Result<Uuid, LiveActivityRejection>, LiveActivityError> {
    let Some(token_id) = via_token_id else {
        return Ok(Err(LiveActivityRejection::SessionEnded));
    };
    match lock_session_for_registration(conn, workspace_id, member_id, token_id)
        .await
        .map_err(classify_lock_error)?
    {
        RegistrationSession::Live(Some(session_id)) => Ok(Ok(session_id)),
        RegistrationSession::Ended
        | RegistrationSession::NotASession
        | RegistrationSession::Live(None) => Ok(Err(LiveActivityRejection::SessionEnded)),
    }
}

/// Atomically claim `(token_hash, apns_env)` in `apns_token_purpose` for `expected_purpose`
/// (`"alert"` or `"live_activity"`). Shared by `device::register_device` and
/// `live_activity::upsert_live_activity_in_tx` so concurrent same- or cross-workspace
/// registrations serialize on `PRIMARY KEY (token_hash, apns_env)` without reading other
/// workspaces' rows (FORCE RLS).
pub(crate) async fn claim_apns_token_purpose_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    normalized_token: &str,
    apns_env: &str,
    expected_purpose: &str,
) -> Result<Result<(), LiveActivityRejection>, LiveActivityError> {
    let inserted: Option<String> = sqlx::query_scalar(CLAIM_APNS_TOKEN_PURPOSE_SQL)
        .bind(workspace_id)
        .bind(normalized_token)
        .bind(apns_env)
        .bind(expected_purpose)
        .fetch_optional(&mut *conn)
        .await
        .map_err(classify_write_error)?;

    let visible: Option<String> = if inserted.is_some() {
        None
    } else {
        sqlx::query_scalar(LOOKUP_APNS_TOKEN_PURPOSE_SQL)
            .bind(workspace_id)
            .bind(normalized_token)
            .bind(apns_env)
            .fetch_optional(&mut *conn)
            .await
            .map_err(DbError::from)?
    };

    Ok(evaluate_token_purpose_claim(
        inserted.as_deref(),
        visible.as_deref(),
        expected_purpose,
    ))
}

async fn is_regular_push_token_in_workspace_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    normalized_token: &str,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS ( \
           SELECT 1 FROM push_token \
            WHERE workspace_id = $1 AND apns_token = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(normalized_token)
    .fetch_one(&mut *conn)
    .await?)
}

/// Evict the oldest active registrations beyond `LIVE_ACTIVITY_MEMBER_MAX_ACTIVE`,
/// sparing `keep_id`. Clears `activity_push_token = NULL` and `token_hash = NULL` immediately.
const EVICT_OLDEST_MEMBER_LIVE_ACTIVITIES_SQL: &str = "\
    UPDATE live_activity_registration \
       SET ended_at = now(), \
           end_reason = 'replaced', \
           activity_push_token = NULL, \
           token_hash = NULL, \
           updated_at = now() \
     WHERE workspace_id = $1 \
       AND id IN ( \
         SELECT id \
           FROM live_activity_registration \
          WHERE workspace_id = $1 \
            AND member_id = $2 \
            AND ended_at IS NULL \
          ORDER BY (id = $3) DESC, selected_at DESC, id DESC \
         OFFSET $4 \
       )";

// ---------------------------------------------------------------------------
// Public DB operations (caller owns the tenant transaction)
// ---------------------------------------------------------------------------

/// Register, rotate, or atomically replace a device's single active Live Activity.
#[allow(clippy::too_many_arguments)]
pub async fn upsert_live_activity_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    device_id: Uuid,
    input: &LiveActivityInput,
    configured_apns_env: Option<&str>,
) -> Result<Result<LiveActivityUpsertOutcome, LiveActivityRejection>, LiveActivityError> {
    set_lock_timeout_in_tx(conn).await?;

    if !is_active_human_member_in_tx(conn, workspace_id, member_id).await? {
        return Ok(Err(LiveActivityRejection::NotActiveHuman));
    }

    // 1. Serialize per-member Live Activity mutations before taking row locks.
    sqlx::query(LIVE_ACTIVITY_MEMBER_LOCK_SQL)
        .bind(live_activity_member_lock_key(workspace_id, member_id))
        .execute(&mut *conn)
        .await
        .map_err(classify_lock_error)?;

    // 2. Share-lock the calling session lineage (serializes with logout / session_end).
    let session_id =
        match lock_live_session_in_tx(conn, workspace_id, member_id, via_token_id).await? {
            Ok(id) => id,
            Err(rej) => return Ok(Err(rej)),
        };

    // 3. Exclusively lock the device row (shared lock order with `device.rs`).
    if let Err(rej) =
        lock_and_check_ios_device_in_tx(conn, workspace_id, member_id, device_id, true).await?
    {
        return Ok(Err(rej));
    }

    // 4. Require an active iOS push_token registration on this locked device and enforce
    //    APNs environment match (server config + active iOS push_token env; ADR-0204 R5).
    let active_device_envs: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT env::text \
           FROM push_token \
          WHERE workspace_id = $1 \
            AND device_id = $2 \
            AND member_id = $3 \
            AND invalidated_at IS NULL",
    )
    .bind(workspace_id)
    .bind(device_id)
    .bind(member_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;
    if let Err(rej) =
        check_active_device_env(&active_device_envs, configured_apns_env, &input.apns_env)
    {
        return Ok(Err(rej));
    }

    // 5. Run visibility (unarchived channel + active membership + DM history floor),
    //    requester (ActiveRunScope::Mine), and non-terminal check (R3, R6).
    //    `FOR SHARE OF c, vm` serializes with channel archive/leave/removal/DM-leave.
    let run_row = sqlx::query(UPSERT_RUN_VISIBILITY_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(input.run_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(classify_lock_error)?;

    let Some(run_row) = run_row else {
        return Ok(Err(LiveActivityRejection::RunNotFound));
    };
    let is_requester: bool = run_row.try_get("is_requester").map_err(DbError::from)?;
    if !is_requester {
        return Ok(Err(LiveActivityRejection::RequesterOnly));
    }
    let channel_id: Uuid = run_row.try_get("channel_id").map_err(DbError::from)?;
    let agent_member_id: Uuid = run_row.try_get("agent_member_id").map_err(DbError::from)?;
    let raw_status_label: String = run_row.try_get("status").map_err(DbError::from)?;
    let run_status = RunStatus::from_db_label(&raw_status_label).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Protocol(format!(
            "unknown agent_run.status `{raw_status_label}`"
        )))
    })?;
    if run_status.is_terminal() {
        return Ok(Err(LiveActivityRejection::RunAlreadyFinished));
    }

    // 6. Inspect existing row for `(workspace_id, device_id, activity_id)` (Cases 1–3).
    let existing_activity = sqlx::query(
        "SELECT id, run_id, session_id, apns_env::text AS apns_env, ended_at, \
                (expires_at <= now()) AS is_expired \
           FROM live_activity_registration \
          WHERE workspace_id = $1 \
            AND device_id = $2 \
            AND activity_id = $3",
    )
    .bind(workspace_id)
    .bind(device_id)
    .bind(&input.activity_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    if let Some(existing) = existing_activity {
        let existing_id: Uuid = existing.try_get("id").map_err(DbError::from)?;
        let existing_run_id: Uuid = existing.try_get("run_id").map_err(DbError::from)?;
        let existing_session_id: Uuid = existing.try_get("session_id").map_err(DbError::from)?;
        let existing_env: String = existing.try_get("apns_env").map_err(DbError::from)?;
        let existing_ended_at: Option<DateTime<Utc>> =
            existing.try_get("ended_at").map_err(DbError::from)?;
        let is_expired: bool = existing.try_get("is_expired").map_err(DbError::from)?;

        let snapshot = ExistingActivitySnapshot {
            run_id: existing_run_id,
            session_id: existing_session_id,
            apns_env: &existing_env,
            ended: existing_ended_at.is_some(),
            expired: is_expired,
        };
        match evaluate_existing_activity(&snapshot, session_id, input.run_id, &input.apns_env) {
            ExistingActivityDecision::AlreadyEnded => {
                return Ok(Err(LiveActivityRejection::ActivityAlreadyEnded));
            }
            ExistingActivityDecision::SessionMismatch => {
                return Ok(Err(LiveActivityRejection::SessionMismatch));
            }
            ExistingActivityDecision::ExpiredNeedsScrub => {
                sqlx::query(SCRUB_EXPIRED_LIVE_ACTIVITY_SQL)
                    .bind(workspace_id)
                    .bind(existing_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(classify_write_error)?;
                return Ok(Err(LiveActivityRejection::ActivityExpired));
            }
            ExistingActivityDecision::RunMismatch => {
                return Ok(Err(LiveActivityRejection::ActivityRunMismatch));
            }
            ExistingActivityDecision::EnvMismatch => {
                return Ok(Err(LiveActivityRejection::ApnsEnvMismatch));
            }
            ExistingActivityDecision::Rotate => {}
        }

        // Atomically claim token purpose before rotating (blocks cross-workspace & concurrent alert mix).
        if let Err(rej) = claim_apns_token_purpose_in_tx(
            conn,
            workspace_id,
            &input.activity_push_token,
            &input.apns_env,
            APNS_TOKEN_PURPOSE_LIVE_ACTIVITY,
        )
        .await?
        {
            return Ok(Err(rej));
        }
        if is_regular_push_token_in_workspace_in_tx(conn, workspace_id, &input.activity_push_token)
            .await?
        {
            return Ok(Err(LiveActivityRejection::TokenConflict));
        }

        // Case 1: idempotent repeat or token rotation on the same active, unexpired activity
        // in the SAME session lineage. Preserves `session_id`, `selected_at`, and `expires_at`.
        let updated_row = sqlx::query(&format!(
            "{ROTATE_LIVE_ACTIVITY_TOKEN_SQL_PREFIX}{LIVE_ACTIVITY_RECORD_COLS}"
        ))
        .bind(workspace_id)
        .bind(existing_id)
        .bind(&input.activity_push_token)
        .bind(&input.apns_topic)
        .bind(session_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(classify_write_error)?;

        let Some(updated_row) = updated_row else {
            return Err(LiveActivityError::ConcurrentUpdate);
        };
        let record = decode_record(&updated_row)?;

        write_live_activity_registered_audit_in_tx(
            conn,
            workspace_id,
            member_id,
            via_token_id,
            &record,
            true,
            false,
            0,
        )
        .await?;

        return Ok(Ok(LiveActivityUpsertOutcome {
            record,
            agent_member_id,
            run_status,
            created: false,
            replaced_previous: false,
        }));
    }

    // 7. Atomically claim token purpose BEFORE touching any existing active registration on this
    //    device, so a rejected conflict leaves any current Live Activity completely intact.
    if let Err(rej) = claim_apns_token_purpose_in_tx(
        conn,
        workspace_id,
        &input.activity_push_token,
        &input.apns_env,
        APNS_TOKEN_PURPOSE_LIVE_ACTIVITY,
    )
    .await?
    {
        return Ok(Err(rej));
    }
    if is_regular_push_token_in_workspace_in_tx(conn, workspace_id, &input.activity_push_token)
        .await?
    {
        return Ok(Err(LiveActivityRejection::TokenConflict));
    }

    // 8. Case 4: atomically close any previous active Live Activity on this device
    //    before inserting the new one so `live_activity_device_active_uniq` stays clean.
    //    Already-expired rows close with `ttl_expired` rather than `replaced`.
    let closed_reasons: Vec<String> = sqlx::query_scalar(
        "UPDATE live_activity_registration \
            SET ended_at = now(), \
                end_reason = CASE WHEN expires_at <= now() THEN 'ttl_expired' ELSE 'replaced' END, \
                activity_push_token = NULL, \
                token_hash = NULL, \
                updated_at = now() \
          WHERE workspace_id = $1 \
            AND device_id = $2 \
            AND ended_at IS NULL \
         RETURNING end_reason",
    )
    .bind(workspace_id)
    .bind(device_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(classify_write_error)?;
    let replaced_previous = closed_reasons.iter().any(|r| r == "replaced");

    // 9. Insert new active registration row (storing both raw token and SHA-256 `token_hash`).
    let inserted_row = sqlx::query(&format!(
        "INSERT INTO live_activity_registration \
           (workspace_id, device_id, member_id, session_id, run_id, channel_id, \
            activity_id, activity_push_token, token_hash, token_suffix, apns_env, apns_topic, \
            selected_at, last_confirmed_at, expires_at) \
         VALUES \
           ($1, $2, $3, $4, $5, $6, \
            $7, $8, sha256(convert_to($8, 'UTF8')), right($8, 8), $9::push_env, $10, \
            now(), now(), now() + make_interval(secs => $11::double precision)) \
         RETURNING {LIVE_ACTIVITY_RECORD_COLS}"
    ))
    .bind(workspace_id)
    .bind(device_id)
    .bind(member_id)
    .bind(session_id)
    .bind(input.run_id)
    .bind(channel_id)
    .bind(&input.activity_id)
    .bind(&input.activity_push_token)
    .bind(&input.apns_env)
    .bind(&input.apns_topic)
    .bind(LIVE_ACTIVITY_MAX_TTL_SECS as f64)
    .fetch_one(&mut *conn)
    .await
    .map_err(classify_write_error)?;

    let record = decode_record(&inserted_row)?;

    // 10. Enforce per-member active cap (LA-P3, default 5), sparing the new row.
    let evicted = sqlx::query(EVICT_OLDEST_MEMBER_LIVE_ACTIVITIES_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(record.id)
        .bind(LIVE_ACTIVITY_MEMBER_MAX_ACTIVE)
        .execute(&mut *conn)
        .await
        .map_err(DbError::from)?
        .rows_affected();

    write_live_activity_registered_audit_in_tx(
        conn,
        workspace_id,
        member_id,
        via_token_id,
        &record,
        false,
        replaced_previous,
        evicted,
    )
    .await?;

    Ok(Ok(LiveActivityUpsertOutcome {
        record,
        agent_member_id,
        run_status,
        created: true,
        replaced_previous,
    }))
}

#[allow(clippy::too_many_arguments)]
async fn write_live_activity_registered_audit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    record: &LiveActivityRecord,
    rotated: bool,
    replaced_previous: bool,
    evicted: u64,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO audit_log \
           (workspace_id, actor_member_id, action, target_type, target_id, \
            run_id, via_token_id, detail) \
         VALUES ($1, $2, $3, 'device', $4, $5, $6, \
           jsonb_build_object( \
             'schema', $7::text, \
             'live_activity_id', $8::text, \
             'activity_id', $9::text, \
             'apns_env', $10::text, \
             'token_suffix', $11::text, \
             'rotated', $12::boolean, \
             'replaced_previous', $13::boolean, \
             'evicted_count', $14::bigint \
           ))",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(AUDIT_LIVE_ACTIVITY_REGISTERED)
    .bind(record.device_id)
    .bind(record.run_id)
    .bind(via_token_id)
    .bind(AUDIT_LIVE_ACTIVITY_REGISTERED_SCHEMA)
    .bind(record.id.to_string())
    .bind(&record.activity_id)
    .bind(&record.apns_env)
    .bind(&record.token_suffix)
    .bind(rotated)
    .bind(replaced_previous)
    .bind(evicted as i64)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Read the caller's current active, unexpired Live Activity for one iOS device.
///
/// Raw `activity_push_token` is never selected.
pub async fn get_active_live_activity_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    device_id: Uuid,
) -> Result<Result<Option<LiveActivityLookup>, LiveActivityRejection>, LiveActivityError> {
    if !is_active_human_member_in_tx(conn, workspace_id, member_id).await? {
        return Ok(Err(LiveActivityRejection::NotActiveHuman));
    }

    if let Err(rej) = lock_live_session_in_tx(conn, workspace_id, member_id, via_token_id).await? {
        return Ok(Err(rej));
    }

    if let Err(rej) =
        lock_and_check_ios_device_in_tx(conn, workspace_id, member_id, device_id, false).await?
    {
        return Ok(Err(rej));
    }

    let row = sqlx::query(&format!(
        "SELECT la.{cols}, r.agent_member_id, r.status::text AS run_status \
           FROM live_activity_registration la \
           JOIN agent_run r \
             ON r.workspace_id = la.workspace_id \
            AND r.id = la.run_id \
          WHERE la.workspace_id = $1 \
            AND la.device_id = $2 \
            AND la.member_id = $3 \
            AND la.ended_at IS NULL \
            AND la.expires_at > now()",
        cols = LIVE_ACTIVITY_RECORD_COLS.replace(", ", ", la.")
    ))
    .bind(workspace_id)
    .bind(device_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let Some(row) = row else {
        return Ok(Ok(None));
    };

    let record = decode_record(&row)?;
    let agent_member_id: Uuid = row.try_get("agent_member_id").map_err(DbError::from)?;
    let raw_status_label: String = row.try_get("run_status").map_err(DbError::from)?;
    let run_status = RunStatus::from_db_label(&raw_status_label).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Protocol(format!(
            "unknown agent_run.status `{raw_status_label}`"
        )))
    })?;

    Ok(Ok(Some(LiveActivityLookup {
        record,
        agent_member_id,
        run_status,
    })))
}

/// Unregister (stop) the caller's active Live Activity on one iOS device.
///
/// When `activity_id` is supplied, only closes if the currently active row matches
/// that exact `activity_id` (so a late DELETE from a replaced activity never stops
/// the replacement). Clears `activity_push_token = NULL` immediately.
pub async fn delete_live_activity_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    device_id: Uuid,
    activity_id: Option<&str>,
) -> Result<Result<LiveActivityDeleteOutcome, LiveActivityRejection>, LiveActivityError> {
    set_lock_timeout_in_tx(conn).await?;

    if !is_active_human_member_in_tx(conn, workspace_id, member_id).await? {
        return Ok(Err(LiveActivityRejection::NotActiveHuman));
    }

    if let Err(rej) = lock_live_session_in_tx(conn, workspace_id, member_id, via_token_id).await? {
        return Ok(Err(rej));
    }

    if let Err(rej) =
        lock_and_check_ios_device_in_tx(conn, workspace_id, member_id, device_id, true).await?
    {
        return Ok(Err(rej));
    }

    let active_row = sqlx::query(
        "SELECT id, run_id, activity_id, token_suffix, apns_env::text AS apns_env \
           FROM live_activity_registration \
          WHERE workspace_id = $1 \
            AND device_id = $2 \
            AND member_id = $3 \
            AND ended_at IS NULL",
    )
    .bind(workspace_id)
    .bind(device_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let Some(active_row) = active_row else {
        return Ok(Ok(if activity_id.is_some() {
            LiveActivityDeleteOutcome::AlreadyEndedOrReplaced
        } else {
            LiveActivityDeleteOutcome::NoActiveRegistration
        }));
    };

    let active_id: Uuid = active_row.try_get("id").map_err(DbError::from)?;
    let active_run_id: Uuid = active_row.try_get("run_id").map_err(DbError::from)?;
    let active_activity_id: String = active_row.try_get("activity_id").map_err(DbError::from)?;
    let active_token_suffix: String = active_row.try_get("token_suffix").map_err(DbError::from)?;
    let active_apns_env: String = active_row.try_get("apns_env").map_err(DbError::from)?;

    if let Some(requested_activity_id) = activity_id {
        if active_activity_id != requested_activity_id {
            return Ok(Ok(LiveActivityDeleteOutcome::AlreadyEndedOrReplaced));
        }
    }

    sqlx::query(
        "UPDATE live_activity_registration \
            SET ended_at = now(), \
                end_reason = 'stopped_by_user', \
                activity_push_token = NULL, \
                token_hash = NULL, \
                updated_at = now() \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND ended_at IS NULL",
    )
    .bind(workspace_id)
    .bind(active_id)
    .execute(&mut *conn)
    .await
    .map_err(classify_write_error)?;

    sqlx::query(
        "INSERT INTO audit_log \
           (workspace_id, actor_member_id, action, target_type, target_id, \
            run_id, via_token_id, detail) \
         VALUES ($1, $2, $3, 'device', $4, $5, $6, \
           jsonb_build_object( \
             'schema', $7::text, \
             'live_activity_id', $8::text, \
             'activity_id', $9::text, \
             'apns_env', $10::text, \
             'token_suffix', $11::text, \
             'end_reason', 'stopped_by_user' \
           ))",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(AUDIT_LIVE_ACTIVITY_UNREGISTERED)
    .bind(device_id)
    .bind(active_run_id)
    .bind(via_token_id)
    .bind(AUDIT_LIVE_ACTIVITY_UNREGISTERED_SCHEMA)
    .bind(active_id.to_string())
    .bind(&active_activity_id)
    .bind(&active_apns_env)
    .bind(&active_token_suffix)
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;

    Ok(Ok(LiveActivityDeleteOutcome::Ended {
        activity_id: active_activity_id,
        end_reason: "stopped_by_user",
    }))
}

/// Resolve the viewer's reduced [`LiveActivityStatus`] for `run_id` inside the
/// current RLS tenant transaction.
///
/// Returns `Ok(None)` when the run is missing, in an archived channel, or the
/// viewer is no longer an active member of the run's channel (fail-closed).
///
/// When `run.status == awaiting_approval`, checks:
/// 1. a `pending` approval row exists for `run_id`,
/// 2. the viewer is an active member of that approval's channel, AND
/// 3. [`may_approve_in_tx`] returns `true` for the viewer (using the exact same
///    routing projection of `approval.payload` as `judgment.rs` and the decision route).
///
/// Only when all 3 hold does [`reduce_live_activity_status`] emit `awaiting_approval`;
/// otherwise it masks the status as `running`.
pub async fn resolve_live_activity_status_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    viewer_member_id: Uuid,
    job_leased: bool,
) -> Result<Option<ResolvedLiveActivityRunStatus>, DbError> {
    let row = sqlx::query(
        "SELECT r.channel_id, \
                r.agent_member_id, \
                r.status::text AS status, \
                GREATEST( \
                  r.updated_at, \
                  COALESCE( \
                    (SELECT max(e.created_at) \
                       FROM agent_run_event e \
                      WHERE e.workspace_id = r.workspace_id \
                        AND e.run_id = r.id \
                        AND e.kind <> 'doorbell_rung'), \
                    r.updated_at \
                  ) \
                ) AS last_confirmed_at, \
                ap.id AS approval_id, \
                ap.channel_id AS approval_channel_id, \
                ap.action_type AS approval_action_type, \
                ap.approval_payload AS approval_payload \
           FROM agent_run r \
           JOIN channel c \
             ON c.workspace_id = r.workspace_id \
            AND c.id = r.channel_id \
            AND c.archived_at IS NULL \
           JOIN membership vm \
             ON vm.workspace_id = r.workspace_id \
            AND vm.channel_id = r.channel_id \
            AND vm.member_id = $2 \
            AND vm.left_at IS NULL \
           LEFT JOIN LATERAL ( \
             SELECT a.id, \
                    a.channel_id, \
                    a.action_type, \
                    jsonb_build_object( \
                      'action', jsonb_build_object( \
                        'id', a.payload#>'{action,id}', \
                        'pins', a.payload#>'{action,pins}', \
                        'args', CASE \
                          WHEN jsonb_typeof(a.payload#>'{action,args}') = 'object' \
                            THEN jsonb_strip_nulls(jsonb_build_object( \
                              'avatar', CASE WHEN jsonb_exists(a.payload#>'{action,args}', 'avatar') THEN true END, \
                              'displayName', CASE WHEN jsonb_exists(a.payload#>'{action,args}', 'displayName') THEN true END, \
                              'role', CASE WHEN a.payload#>>'{action,args,role}' = 'admin' THEN 'admin' END \
                            )) \
                          ELSE '{}'::jsonb END \
                      ), \
                      'tool_call', jsonb_build_object('name', a.payload#>'{tool_call,name}'), \
                      'execution', a.payload->'execution', \
                      'origin', a.payload->'origin' \
                    ) AS approval_payload \
               FROM approval a \
              WHERE r.status = 'awaiting_approval' \
                AND a.workspace_id = r.workspace_id \
                AND a.run_id = r.id \
                AND a.status = 'pending' \
                AND (a.expires_at IS NULL OR a.expires_at > clock_timestamp()) \
              ORDER BY a.created_at DESC, a.id DESC \
              LIMIT 1 \
           ) ap ON true \
          WHERE r.workspace_id = $1 \
            AND r.id = $3 \
            AND ( \
              r.trigger_message_id IS NULL \
              OR EXISTS ( \
                SELECT 1 FROM message tm_vis \
                 WHERE tm_vis.workspace_id = r.workspace_id \
                   AND tm_vis.id = r.trigger_message_id \
                   AND (vm.history_from_seq IS NULL OR tm_vis.seq >= vm.history_from_seq) \
              ) \
            )",
    )
    .bind(workspace_id)
    .bind(viewer_member_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };

    let channel_id: Uuid = row.try_get("channel_id")?;
    let agent_member_id: Uuid = row.try_get("agent_member_id")?;
    let raw_status_label: String = row.try_get("status")?;
    let raw_status = RunStatus::from_db_label(&raw_status_label).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Protocol(format!(
            "unknown agent_run.status `{raw_status_label}`"
        )))
    })?;
    let last_confirmed_at: DateTime<Utc> = row.try_get("last_confirmed_at")?;

    let phase = derive_run_phase(raw_status, job_leased);
    let can_approve = if phase == RunPhase::AwaitingApproval {
        let approval_id: Option<Uuid> = row.try_get("approval_id")?;
        let approval_channel_id: Option<Uuid> = row.try_get("approval_channel_id")?;
        let approval_action_type: Option<String> = row.try_get("approval_action_type")?;
        let approval_payload: Option<Value> = row.try_get("approval_payload")?;

        match (
            approval_id,
            approval_channel_id,
            approval_action_type,
            approval_payload,
        ) {
            (Some(approval_id), Some(approval_channel_id), Some(action_type), Some(payload)) => {
                // Approval may live in a different channel than the run: check active
                // membership in the approval's channel before asking `may_approve_in_tx`.
                let in_approval_channel: bool = if approval_channel_id == channel_id {
                    true
                } else {
                    sqlx::query_scalar::<_, bool>(
                        "SELECT EXISTS ( \
                           SELECT 1 \
                             FROM membership m \
                             JOIN channel c \
                               ON c.workspace_id = m.workspace_id \
                              AND c.id = m.channel_id \
                              AND c.archived_at IS NULL \
                            WHERE m.workspace_id = $1 \
                              AND m.channel_id = $2 \
                              AND m.member_id = $3 \
                              AND m.left_at IS NULL \
                         )",
                    )
                    .bind(workspace_id)
                    .bind(approval_channel_id)
                    .bind(viewer_member_id)
                    .fetch_one(&mut *conn)
                    .await?
                };
                if in_approval_channel {
                    let card = ApprovalCard {
                        approval_id,
                        action_type,
                        payload,
                    };
                    may_approve_in_tx(conn, workspace_id, &card, viewer_member_id).await?
                } else {
                    false
                }
            }
            _ => false,
        }
    } else {
        false
    };

    let status = reduce_live_activity_status(phase, can_approve);

    Ok(Some(ResolvedLiveActivityRunStatus {
        status,
        raw_status,
        agent_member_id,
        channel_id,
        last_confirmed_at,
    }))
}

// ---------------------------------------------------------------------------
// Revocation hooks (R1, R2, R3, R5 — ADR-0204 LA2-4)
// ---------------------------------------------------------------------------

const END_SESSION_LIVE_ACTIVITIES_SQL: &str = "\
    UPDATE live_activity_registration \
       SET ended_at = now(), \
           end_reason = 'session_ended', \
           activity_push_token = NULL, \
           token_hash = NULL, \
           updated_at = now() \
     WHERE workspace_id = $1 \
       AND member_id = $2 \
       AND session_id = $3 \
       AND ended_at IS NULL";

const END_MEMBER_LIVE_ACTIVITIES_SQL: &str = "\
    UPDATE live_activity_registration \
       SET ended_at = now(), \
           end_reason = 'session_ended', \
           activity_push_token = NULL, \
           token_hash = NULL, \
           updated_at = now() \
     WHERE workspace_id = $1 \
       AND member_id = $2 \
       AND ended_at IS NULL";

const END_DEVICE_LIVE_ACTIVITIES_SQL: &str = "\
    UPDATE live_activity_registration \
       SET ended_at = now(), \
           end_reason = 'device_revoked', \
           activity_push_token = NULL, \
           token_hash = NULL, \
           updated_at = now() \
     WHERE workspace_id = $1 \
       AND device_id = $2 \
       AND ended_at IS NULL";

const END_CHANNEL_MEMBER_LIVE_ACTIVITIES_SQL: &str = "\
    UPDATE live_activity_registration \
       SET ended_at = now(), \
           end_reason = 'permission_revoked', \
           activity_push_token = NULL, \
           token_hash = NULL, \
           updated_at = now() \
     WHERE workspace_id = $1 \
       AND channel_id = $2 \
       AND member_id = $3 \
       AND ended_at IS NULL";

const END_CHANNEL_LIVE_ACTIVITIES_SQL: &str = "\
    UPDATE live_activity_registration \
       SET ended_at = now(), \
           end_reason = 'permission_revoked', \
           activity_push_token = NULL, \
           token_hash = NULL, \
           updated_at = now() \
     WHERE workspace_id = $1 \
       AND channel_id = $2 \
       AND ended_at IS NULL";

/// Close every active Live Activity registered under one session lineage (R1).
pub async fn end_session_live_activities_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    session_id: Uuid,
) -> Result<u64, DbError> {
    Ok(sqlx::query(END_SESSION_LIVE_ACTIVITIES_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(session_id)
        .execute(&mut *conn)
        .await?
        .rows_affected())
}

/// Close every active Live Activity of a member across all sessions (R2).
pub async fn end_member_live_activities_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<u64, DbError> {
    Ok(sqlx::query(END_MEMBER_LIVE_ACTIVITIES_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .execute(&mut *conn)
        .await?
        .rows_affected())
}

/// Close any active Live Activity on a revoked or taken-over device (R5).
pub async fn end_device_live_activities_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    device_id: Uuid,
) -> Result<u64, DbError> {
    Ok(sqlx::query(END_DEVICE_LIVE_ACTIVITIES_SQL)
        .bind(workspace_id)
        .bind(device_id)
        .execute(&mut *conn)
        .await?
        .rows_affected())
}

/// Close any active Live Activity of one member in one channel on leave/removal/dm-leave (R3).
pub async fn end_channel_member_live_activities_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<u64, DbError> {
    Ok(sqlx::query(END_CHANNEL_MEMBER_LIVE_ACTIVITIES_SQL)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(member_id)
        .execute(&mut *conn)
        .await?
        .rows_affected())
}

/// Close every active Live Activity in an archived channel (R3).
pub async fn end_channel_live_activities_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<u64, DbError> {
    Ok(sqlx::query(END_CHANNEL_LIVE_ACTIVITIES_SQL)
        .bind(workspace_id)
        .bind(channel_id)
        .execute(&mut *conn)
        .await?
        .rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_reducer_maps_all_nine_phases_and_masks_unauthorized_approval() {
        // Non-terminal phases (AC 4)
        assert_eq!(
            reduce_live_activity_status(RunPhase::Queued, false),
            LiveActivityStatus::Queued
        );
        assert_eq!(
            reduce_live_activity_status(RunPhase::Claimed, false),
            LiveActivityStatus::Claimed
        );
        assert_eq!(
            reduce_live_activity_status(RunPhase::Running, false),
            LiveActivityStatus::Running
        );
        assert_eq!(
            reduce_live_activity_status(RunPhase::Paused, false),
            LiveActivityStatus::Paused
        );

        // Approval visibility masking (AC 4): ONLY when can_approve == true.
        assert_eq!(
            reduce_live_activity_status(RunPhase::AwaitingApproval, true),
            LiveActivityStatus::AwaitingApproval
        );
        assert_eq!(
            reduce_live_activity_status(RunPhase::AwaitingApproval, false),
            LiveActivityStatus::Running
        );

        // Terminal phases (AC 5)
        assert_eq!(
            reduce_live_activity_status(RunPhase::Succeeded, false),
            LiveActivityStatus::Succeeded
        );
        assert_eq!(
            reduce_live_activity_status(RunPhase::Failed, false),
            LiveActivityStatus::Failed
        );
        assert_eq!(
            reduce_live_activity_status(RunPhase::TimedOut, false),
            LiveActivityStatus::TimedOut
        );
        assert_eq!(
            reduce_live_activity_status(RunPhase::Cancelled, false),
            LiveActivityStatus::Cancelled
        );

        // Wire labels are exact snake_case codes.
        assert_eq!(LiveActivityStatus::Queued.as_wire(), "queued");
        assert_eq!(LiveActivityStatus::Claimed.as_wire(), "claimed");
        assert_eq!(LiveActivityStatus::Running.as_wire(), "running");
        assert_eq!(LiveActivityStatus::Paused.as_wire(), "paused");
        assert_eq!(
            LiveActivityStatus::AwaitingApproval.as_wire(),
            "awaiting_approval"
        );
        assert_eq!(LiveActivityStatus::Delayed.as_wire(), "delayed");
        assert_eq!(LiveActivityStatus::Succeeded.as_wire(), "succeeded");
        assert_eq!(LiveActivityStatus::Failed.as_wire(), "failed");
        assert_eq!(LiveActivityStatus::TimedOut.as_wire(), "timed_out");
        assert_eq!(LiveActivityStatus::Cancelled.as_wire(), "cancelled");
        assert_eq!(LiveActivityStatus::Ended.as_wire(), "ended");
    }

    #[test]
    fn derive_run_phase_splits_queued_and_claimed_by_delivery_lease() {
        assert_eq!(derive_run_phase(RunStatus::Queued, false), RunPhase::Queued);
        assert_eq!(derive_run_phase(RunStatus::Queued, true), RunPhase::Claimed);
        assert_eq!(
            derive_run_phase(RunStatus::Running, true),
            RunPhase::Running
        );
        assert_eq!(derive_run_phase(RunStatus::Paused, false), RunPhase::Paused);
        assert_eq!(
            derive_run_phase(RunStatus::AwaitingApproval, false),
            RunPhase::AwaitingApproval
        );
        assert_eq!(
            derive_run_phase(RunStatus::Succeeded, false),
            RunPhase::Succeeded
        );
        assert_eq!(derive_run_phase(RunStatus::Failed, false), RunPhase::Failed);
        assert_eq!(
            derive_run_phase(RunStatus::TimedOut, false),
            RunPhase::TimedOut
        );
        assert_eq!(
            derive_run_phase(RunStatus::Cancelled, false),
            RunPhase::Cancelled
        );
    }

    #[test]
    fn content_state_carries_only_closed_status_and_timestamps_with_zero_names_or_free_text() {
        let state = reduce_live_activity_content_state(
            RunPhase::AwaitingApproval,
            false,
            false,
            1_797_340_800,
            1_797_340_920,
        );
        assert_eq!(state.status, LiveActivityStatus::Running);
        let value = serde_json::to_value(state).expect("serialize content_state");
        let obj = value.as_object().expect("json object");
        let keys: std::collections::BTreeSet<&str> = obj.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            std::collections::BTreeSet::from(["last_confirmed_at", "selected_at", "status"])
        );

        // Delayed applies only to non-terminal phases, never overrides terminal outcomes.
        let delayed = reduce_live_activity_content_state(
            RunPhase::Running,
            false,
            true,
            1_797_340_800,
            1_797_340_920,
        );
        assert_eq!(delayed.status, LiveActivityStatus::Delayed);
        let terminal = reduce_live_activity_content_state(
            RunPhase::Succeeded,
            false,
            true,
            1_797_340_800,
            1_797_341_500,
        );
        assert_eq!(terminal.status, LiveActivityStatus::Succeeded);

        // Content-less immediate end carries 0 / 0 timestamps.
        let ended = ended_live_activity_content_state();
        assert_eq!(ended.status, LiveActivityStatus::Ended);
        assert_eq!(ended.selected_at, 0);
        assert_eq!(ended.last_confirmed_at, 0);
    }

    #[test]
    fn input_validation_enforces_exact_bundle_topic_hex_token_and_redacts_debug() {
        let run_id = Uuid::from_u128(0x5555).to_string();
        let raw_token = "0".repeat(56) + "9F0A1B2C";
        let expected_topic = expected_live_activity_topic(DEFAULT_IOS_BUNDLE_ID);
        assert_eq!(expected_topic, "app.momo.ios.push-type.liveactivity");

        let parsed = LiveActivityInput::parse(
            &run_id,
            "activity-01",
            &raw_token,
            "production",
            &expected_topic,
            DEFAULT_IOS_BUNDLE_ID,
        )
        .expect("valid input");
        assert_eq!(parsed.token_suffix(), "9f0a1b2c");
        assert_eq!(parsed.apns_env, "production");

        // Debug must never leak the raw token.
        let debug_text = format!("{parsed:?}");
        assert!(!debug_text.contains(&raw_token.to_ascii_lowercase()));
        assert!(!debug_text.contains(&raw_token));
        assert!(debug_text.contains("[REDACTED]"));
        assert!(debug_text.contains("9f0a1b2c"));

        // Regular alert topic (no `.push-type.liveactivity`) and foreign bundle prefix rejected.
        assert_eq!(
            LiveActivityInput::parse(
                &run_id,
                "activity-01",
                &raw_token,
                "production",
                DEFAULT_IOS_BUNDLE_ID,
                DEFAULT_IOS_BUNDLE_ID,
            )
            .unwrap_err(),
            LiveActivityInputError::ApnsTopic
        );
        assert_eq!(
            LiveActivityInput::parse(
                &run_id,
                "activity-01",
                &raw_token,
                "production",
                "com.other.app.push-type.liveactivity",
                DEFAULT_IOS_BUNDLE_ID,
            )
            .unwrap_err(),
            LiveActivityInputError::ApnsTopic
        );

        // Non-hex, short, padded, or overlong tokens rejected.
        assert_eq!(
            LiveActivityInput::parse(
                &run_id,
                "activity-01",
                "zzzzzzzzzzzzzzzz",
                "sandbox",
                &expected_topic,
                DEFAULT_IOS_BUNDLE_ID,
            )
            .unwrap_err(),
            LiveActivityInputError::ActivityPushToken
        );
        assert_eq!(
            LiveActivityInput::parse(
                &run_id,
                "activity-01",
                &"0".repeat(15),
                "sandbox",
                &expected_topic,
                DEFAULT_IOS_BUNDLE_ID,
            )
            .unwrap_err(),
            LiveActivityInputError::ActivityPushToken
        );
        assert_eq!(
            LiveActivityInput::parse(
                &run_id,
                "activity-01",
                &format!(" {}", "0".repeat(64)),
                "sandbox",
                &expected_topic,
                DEFAULT_IOS_BUNDLE_ID,
            )
            .unwrap_err(),
            LiveActivityInputError::ActivityPushToken
        );

        // Invalid env / activityId / runId rejected.
        assert_eq!(
            LiveActivityInput::parse(
                &run_id,
                "activity-01",
                &raw_token,
                "staging",
                &expected_topic,
                DEFAULT_IOS_BUNDLE_ID,
            )
            .unwrap_err(),
            LiveActivityInputError::ApnsEnv
        );
        assert_eq!(
            LiveActivityInput::parse(
                &run_id,
                "bad activity id",
                &raw_token,
                "sandbox",
                &expected_topic,
                DEFAULT_IOS_BUNDLE_ID,
            )
            .unwrap_err(),
            LiveActivityInputError::ActivityId
        );
        assert_eq!(
            LiveActivityInput::parse(
                "not-a-uuid",
                "activity-01",
                &raw_token,
                "sandbox",
                &expected_topic,
                DEFAULT_IOS_BUNDLE_ID,
            )
            .unwrap_err(),
            LiveActivityInputError::RunId
        );
    }

    #[test]
    fn revocation_sql_always_clears_raw_token_and_never_deletes() {
        for (name, sql) in [
            ("session", END_SESSION_LIVE_ACTIVITIES_SQL),
            ("member", END_MEMBER_LIVE_ACTIVITIES_SQL),
            ("device", END_DEVICE_LIVE_ACTIVITIES_SQL),
            ("channel_member", END_CHANNEL_MEMBER_LIVE_ACTIVITIES_SQL),
            ("channel", END_CHANNEL_LIVE_ACTIVITIES_SQL),
            ("evict", EVICT_OLDEST_MEMBER_LIVE_ACTIVITIES_SQL),
        ] {
            assert!(
                sql.contains("activity_push_token = NULL"),
                "{name} SQL must clear activity_push_token = NULL"
            );
            assert!(
                sql.contains("token_hash = NULL"),
                "{name} SQL must clear token_hash = NULL"
            );
            assert!(
                sql.contains("ended_at IS NULL"),
                "{name} SQL must guard ended_at IS NULL"
            );
            assert!(
                sql.contains("workspace_id = $1"),
                "{name} SQL must scope workspace_id = $1"
            );
            assert!(
                !sql.contains("DELETE"),
                "{name} SQL must close rows rather than DELETE"
            );
        }
    }

    /// Raw `activity_push_token` must never be projected out of PostgreSQL in any read path.
    #[test]
    fn no_read_path_selects_the_raw_activity_push_token() {
        let source = include_str!("live_activity.rs");
        let production = source
            .split("#[cfg(test)]")
            .next()
            .expect("source has production half");

        assert!(
            !production.contains("SELECT activity_push_token")
                && !production.contains("la.activity_push_token")
                && !production.contains("RETURNING id, workspace_id, device_id, member_id, session_id, run_id, channel_id, activity_id, activity_push_token"),
            "production code must never SELECT or RETURN raw activity_push_token"
        );
        assert!(
            !LIVE_ACTIVITY_RECORD_COLS.contains("activity_push_token"),
            "LIVE_ACTIVITY_RECORD_COLS must carry token_suffix only"
        );
    }

    /// High 1 (R5): a revoked/dormant device with zero active push tokens must be
    /// rejected before re-registration, while an actively registered matching env succeeds.
    #[test]
    fn high1_revoked_device_without_active_push_token_is_rejected() {
        assert_eq!(
            check_active_device_env(&[], None, "production"),
            Err(LiveActivityRejection::DeviceNotFound),
            "revoked device with zero active push tokens must be rejected"
        );
        assert_eq!(
            check_active_device_env(&[], Some("production"), "sandbox"),
            Err(LiveActivityRejection::DeviceNotFound),
            "revoked device must fail as DeviceNotFound even if env differs"
        );
        assert_eq!(
            check_active_device_env(&["sandbox".to_string()], None, "production"),
            Err(LiveActivityRejection::ApnsEnvMismatch),
            "active device with mismatched env must be rejected"
        );
        assert_eq!(
            check_active_device_env(&["production".to_string()], Some("sandbox"), "production"),
            Err(LiveActivityRejection::ApnsEnvMismatch),
            "server apns_env mismatch must be rejected"
        );
        assert_eq!(
            check_active_device_env(
                &["production".to_string()],
                Some("production"),
                "production"
            ),
            Ok(()),
            "re-registered active device with matching env must succeed"
        );
    }

    /// High 2: atomic `apns_token_purpose` claim rejects cross-workspace and opposite-purpose
    /// collisions while permitting fresh claims and same-workspace idempotent repeats.
    #[test]
    fn high2_token_purpose_claim_blocks_cross_workspace_and_opposite_purpose_mix() {
        // Fresh live_activity claim succeeds.
        assert_eq!(
            evaluate_token_purpose_claim(
                Some(APNS_TOKEN_PURPOSE_LIVE_ACTIVITY),
                None,
                APNS_TOKEN_PURPOSE_LIVE_ACTIVITY,
            ),
            Ok(())
        );
        // Same-workspace idempotent live_activity repeat succeeds (per-activity uniq arbitrates).
        assert_eq!(
            evaluate_token_purpose_claim(
                None,
                Some(APNS_TOKEN_PURPOSE_LIVE_ACTIVITY),
                APNS_TOKEN_PURPOSE_LIVE_ACTIVITY,
            ),
            Ok(())
        );
        // Same-workspace regular alert token submitted as activity token -> TokenConflict.
        assert_eq!(
            evaluate_token_purpose_claim(
                None,
                Some(APNS_TOKEN_PURPOSE_ALERT),
                APNS_TOKEN_PURPOSE_LIVE_ACTIVITY,
            ),
            Err(LiveActivityRejection::TokenConflict)
        );
        // Other-workspace token (hidden by FORCE RLS: inserted=None, visible=None) -> TokenConflict.
        assert_eq!(
            evaluate_token_purpose_claim(None, None, APNS_TOKEN_PURPOSE_LIVE_ACTIVITY),
            Err(LiveActivityRejection::TokenConflict)
        );
        // Reverse direction: alert registration attempting to claim a live_activity or foreign token.
        assert_eq!(
            evaluate_token_purpose_claim(
                None,
                Some(APNS_TOKEN_PURPOSE_LIVE_ACTIVITY),
                APNS_TOKEN_PURPOSE_ALERT,
            ),
            Err(LiveActivityRejection::TokenConflict)
        );
        assert_eq!(
            evaluate_token_purpose_claim(None, None, APNS_TOKEN_PURPOSE_ALERT),
            Err(LiveActivityRejection::TokenConflict)
        );
        // Same-workspace alert re-registration succeeds.
        assert_eq!(
            evaluate_token_purpose_claim(
                None,
                Some(APNS_TOKEN_PURPOSE_ALERT),
                APNS_TOKEN_PURPOSE_ALERT,
            ),
            Ok(())
        );
    }

    /// High 3 & Medium 2: rotation must reject other session lineages without mutating
    /// `session_id`, and must reject expired rows (> 8h TTL) without writing a new token.
    #[test]
    fn high3_and_medium2_rotation_preserves_session_lineage_and_blocks_expired_rows() {
        let run_a = Uuid::from_u128(0x101);
        let run_b = Uuid::from_u128(0x102);
        let sess_1 = Uuid::from_u128(0x201);
        let sess_2 = Uuid::from_u128(0x202);

        let active = ExistingActivitySnapshot {
            run_id: run_a,
            session_id: sess_1,
            apns_env: "production",
            ended: false,
            expired: false,
        };
        assert_eq!(
            evaluate_existing_activity(&active, sess_1, run_a, "production"),
            ExistingActivityDecision::Rotate,
            "same lineage active unexpired activity rotates"
        );
        assert_eq!(
            evaluate_existing_activity(&active, sess_2, run_a, "production"),
            ExistingActivityDecision::SessionMismatch,
            "different session lineage must be rejected without transferring session_id"
        );
        assert_eq!(
            evaluate_existing_activity(&active, sess_1, run_b, "production"),
            ExistingActivityDecision::RunMismatch
        );
        assert_eq!(
            evaluate_existing_activity(&active, sess_1, run_a, "sandbox"),
            ExistingActivityDecision::EnvMismatch
        );

        let expired = ExistingActivitySnapshot {
            expired: true,
            ..active
        };
        assert_eq!(
            evaluate_existing_activity(&expired, sess_1, run_a, "production"),
            ExistingActivityDecision::ExpiredNeedsScrub,
            "expired activity must be scrubbed and rejected instead of renewed"
        );
        assert_eq!(
            evaluate_existing_activity(&expired, sess_2, run_a, "production"),
            ExistingActivityDecision::SessionMismatch,
            "different session lineage must be rejected with zero writes even on expired row"
        );

        let ended = ExistingActivitySnapshot {
            ended: true,
            ..active
        };
        assert_eq!(
            evaluate_existing_activity(&ended, sess_1, run_a, "production"),
            ExistingActivityDecision::AlreadyEnded
        );

        // SQL guard: rotation UPDATE must NEVER overwrite `session_id` in SET, and MUST guard
        // `session_id = $5`, `ended_at IS NULL`, and `expires_at > now()` in WHERE.
        let (set_clause, where_clause) = ROTATE_LIVE_ACTIVITY_TOKEN_SQL_PREFIX
            .split_once("WHERE")
            .expect("rotation SQL has SET and WHERE");
        assert!(
            !set_clause.contains("session_id"),
            "rotation SET clause must never overwrite session_id: {set_clause}"
        );
        assert!(
            where_clause.contains("session_id = $5")
                && where_clause.contains("ended_at IS NULL")
                && where_clause.contains("expires_at > now()"),
            "rotation WHERE clause must guard session_id, ended_at IS NULL, and expires_at > now(): {where_clause}"
        );
        assert!(
            SCRUB_EXPIRED_LIVE_ACTIVITY_SQL.contains("end_reason = 'ttl_expired'")
                && SCRUB_EXPIRED_LIVE_ACTIVITY_SQL.contains("activity_push_token = NULL")
                && SCRUB_EXPIRED_LIVE_ACTIVITY_SQL.contains("token_hash = NULL"),
            "expired scrub SQL must set ttl_expired and clear raw token + hash"
        );
        assert!(
            UPSERT_RUN_VISIBILITY_SQL.contains("FOR SHARE OF c, vm")
                && UPSERT_RUN_VISIBILITY_SQL.contains("history_from_seq"),
            "run visibility SQL must share-lock channel/membership and enforce DM history_from_seq"
        );
    }

    #[test]
    fn r2_write_error_classifies_both_token_hash_uniq_and_purpose_pk_as_token_conflict() {
        use std::borrow::Cow;

        #[derive(Debug)]
        struct StubDbErr {
            code: &'static str,
            constraint: Option<&'static str>,
        }
        impl std::fmt::Display for StubDbErr {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                write!(f, "stub {}", self.code)
            }
        }
        impl std::error::Error for StubDbErr {}
        impl sqlx::error::DatabaseError for StubDbErr {
            fn message(&self) -> &str {
                "stub"
            }
            fn code(&self) -> Option<Cow<'_, str>> {
                Some(Cow::Borrowed(self.code))
            }
            fn constraint(&self) -> Option<&str> {
                self.constraint
            }
            fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
                self
            }
            fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
                self
            }
            fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
                self
            }
            fn kind(&self) -> sqlx::error::ErrorKind {
                sqlx::error::ErrorKind::UniqueViolation
            }
        }

        let err = |code: &'static str, constraint: Option<&'static str>| {
            classify_write_error(sqlx::Error::Database(Box::new(StubDbErr {
                code,
                constraint,
            })))
        };

        assert!(matches!(
            err("23505", Some("live_activity_token_active_uniq")),
            LiveActivityError::TokenConflict
        ));
        assert!(matches!(
            err("23505", Some("apns_token_purpose_pkey")),
            LiveActivityError::TokenConflict
        ));
        assert!(matches!(
            err("23505", Some("live_activity_device_active_uniq")),
            LiveActivityError::ConcurrentUpdate
        ));
        assert!(matches!(
            err("55P03", None),
            LiveActivityError::ConcurrentUpdate
        ));
    }
}
