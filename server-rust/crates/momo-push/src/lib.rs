//! `momo-push` — the push chain's domain layer (ADR-0120, batch P2).
//!
//! Two surfaces that share one subject (`device` / `push_token` /
//! `push_dispatch_log`) and therefore one crate:
//!
//! 1. **Registration** ([`device`]) — the `/v1/workspaces/{ws}/devices` REST
//!    lifecycle the server routes call into.
//! 2. **Delivery** ([`judgment`], [`dispatch_log`], [`dispatch`]) — who to
//!    notify for a committed message, the idempotency claim that stops a
//!    redelivered candidate sending twice, and the id-only wire payload.
//! 3. **Diagnostics and the test push** ([`diagnostics`], [`system`], ADR-0206
//!    D11·D15, #4341) — why a member's push might not arrive, as closed codes, and
//!    the delivery half of a push that names no message.
//!
//! ## The boundary this crate exists to hold
//!
//! ADR-0120 D2-A: **대화 내용이 우리 인프라를 지나지 않는다.** A self-hosted momo
//! server cannot hold Apple's APNs key, so pushes must traverse a relay run by
//! someone else. What makes that tolerable is that the relay learns *nothing*:
//! the payload carries ids, and the client wakes and fetches the content from
//! its own server. [`dispatch::PushDispatch`] is that contract as a type, and
//! its tests are the enforcement.
//!
//! ## What is deliberately *not* here
//!
//! * **No HTTP.** The transport is the [`dispatch::PushDispatcher`] trait; the
//!   notifier binary owns the signing HTTP client. Keeping `reqwest` out of this
//!   crate is what lets `momo-server` depend on it for the devices route without
//!   acquiring an outbound HTTP client (invariant #2).
//! * **No APNs.** Contacting Apple is the relay's job and its key. There is no
//!   `.p8` in this repo, this crate, or this server.
//! * **No `outbox` SQL.** The candidate claim lives in
//!   [`momo_outbox::push`](../momo_outbox/push/index.html), which owns that
//!   table (invariant #3).

pub mod approvers;
pub mod candidate;
pub mod device;
pub mod diagnostics;
pub mod dispatch;
pub mod dispatch_log;
pub mod error;
pub mod judgment;
pub mod live_activity;
pub mod live_activity_delivery;
pub mod live_activity_dispatch;
pub mod refine;
pub mod system;

pub use approvers::{may_approve_each_in_tx, may_approve_in_tx, ApprovalCard, CardAudience};
pub use candidate::PushCandidate;
pub use device::{
    invalidate_member_push_tokens_in_tx, invalidate_session_push_tokens_in_tx, list_devices,
    member_registration_lock_key, register_device, revoke_device, DeviceRecord, DeviceRegistration,
    PushTokenRecord, RegisterOutcome, RevokeOutcome, MEMBER_MAX_ACTIVE_TOKENS,
    MEMBER_REGISTRATION_LOCK_SQL,
};
pub use diagnostics::{
    apns_reason_code, classify_last_test, compute_diagnostics, is_relay_vocabulary_refusal,
    reserve_test_push_in_tx, retry_after_secs, Blocker, BlockerCode, DeviceCounts, Diagnostics,
    LastTest, LastTestStatus, TestDispatchRow, TestPushSlot, LAST_TEST_ROWS_SQL,
    TEST_PUSH_PER_WINDOW, TEST_PUSH_WINDOW_SECS, TEST_STALLED_AFTER_SECS,
};
pub use dispatch::{
    category_for, collapse_id, DispatchOutcome, DispatchTarget, PushCategory, PushDispatch,
    PushDispatcher, PushReason, DISPATCH_SCHEMA, RELAY_RATE_LIMITED,
};
pub use dispatch_log::{
    claim_dispatch, claim_system_dispatch, dead_token_reason, invalidate_dead_token_if_needed,
    is_dispatch_settled, settle_dispatch, settle_dispatch_and_invalidate, settle_relay_refusal,
    settle_system_dispatch_unsent, DeadTokenReason, DispatchClaim, RefusalOutcome, RelayRefusal,
    SettleOutcome, AUDIT_RELAY_REFUSED, AUDIT_RELAY_REFUSED_SCHEMA, BUDGET_SPENT_REASON,
    BUDGET_SPENT_STATUS, RELAY_DROPPED_REASON, SERVER_DROP_REASONS, TEST_EXPIRED_REASON,
    TEST_EXPIRED_STATUS,
};
pub use error::{DeviceInputError, DeviceRejection, PushError};
pub use judgment::{
    judge_candidate_targets, judge_targets, unread_badge, JudgedTarget,
    WORK_COMPLETE_FOREGROUND_WINDOW_SECS, WORK_COMPLETE_MIN_RAN_MS,
    WORK_PERMISSION_PUSH_WINDOW_SECS,
};
pub use live_activity::{
    check_active_device_env, delete_live_activity_in_tx, derive_run_phase,
    end_channel_live_activities_in_tx, end_channel_member_live_activities_in_tx,
    end_device_live_activities_in_tx, end_member_live_activities_in_tx,
    end_session_live_activities_in_tx, ended_live_activity_content_state,
    evaluate_existing_activity, evaluate_token_purpose_claim, expected_live_activity_topic,
    get_active_live_activity_in_tx, is_token_conflict_constraint, live_activity_member_lock_key,
    reduce_live_activity_content_state, reduce_live_activity_status,
    resolve_live_activity_status_in_tx, upsert_live_activity_in_tx, validate_activity_id,
    ExistingActivityDecision, ExistingActivitySnapshot, LiveActivityContentState,
    LiveActivityDeleteOutcome, LiveActivityError, LiveActivityInput, LiveActivityInputError,
    LiveActivityLookup, LiveActivityRecord, LiveActivityRejection, LiveActivityStatus,
    LiveActivityUpsertOutcome, ResolvedLiveActivityRunStatus, APNS_TOKEN_PURPOSE_ALERT,
    APNS_TOKEN_PURPOSE_LIVE_ACTIVITY, AUDIT_LIVE_ACTIVITY_REGISTERED,
    AUDIT_LIVE_ACTIVITY_REGISTERED_SCHEMA, AUDIT_LIVE_ACTIVITY_UNREGISTERED,
    AUDIT_LIVE_ACTIVITY_UNREGISTERED_SCHEMA, CLAIM_APNS_TOKEN_PURPOSE_SQL, DEFAULT_IOS_BUNDLE_ID,
    LIVE_ACTIVITY_LOCK_WAIT_SECS, LIVE_ACTIVITY_MAX_TTL_SECS, LIVE_ACTIVITY_MEMBER_LOCK_SQL,
    LIVE_ACTIVITY_MEMBER_MAX_ACTIVE, LIVE_ACTIVITY_PUT_RATE_LIMIT,
    LIVE_ACTIVITY_PUT_RATE_WINDOW_SECS, LIVE_ACTIVITY_TOPIC_SUFFIX, LOOKUP_APNS_TOKEN_PURPOSE_SQL,
    ROTATE_LIVE_ACTIVITY_TOKEN_SQL_PREFIX, UPSERT_RUN_VISIBILITY_SQL,
};
pub use refine::{
    decide, delay_applies, has_delayable_targets, is_delayable_reason, refine_targets,
    DelayVerdict, MemberFacts, Refined, ACTIVITY_WINDOW_SECS, PHONE_DELAY_DEFAULT_SECS,
    PHONE_DELAY_MAX_SECS,
};
pub use system::{
    agent_invite_collapse_id, badge_sync_collapse_id, badge_sync_dispatch_target,
    claim_report_push_in_tx, ios_badge_sync_targets, moderation_report_collapse_id,
    notice_dispatch_target, system_dispatch_target, system_targets, test_notification_collapse_id,
    test_notification_dispatch_target, ReportPushGate, SystemPush, SystemTarget,
    AGENT_INVITE_PUSH_MAX_AGE_SECS, BADGE_SYNC_MAX_AGE_SECS, MODERATION_REPORT_PUSH_MAX_AGE_SECS,
    SYSTEM_PUSH_MAX_TARGETS, TEST_NOTIFICATION_MAX_AGE_SECS,
};
