//! 작업 원장 인계 ① (#6499, ADR-0222 증보 2026-12-02 F1 · ADR-0229 R61 · R62 · R71) —
//! 담당자가 공간을 떠나거나 내보내진 열린 일감의 인계 대기, 홈 채널 관리자 개별 알림,
//! 무관리자 채널 안내 한 줄, 보류된 E6 질문 카드의 인계 뒤 1회 발송.
//!
//! ```text
//! GET /v1/workspaces/{ws}/work-item-handoffs?channelId=&status=&limit=               → 200 {handoffs}
//! GET /v1/workspaces/{ws}/work-item-handoffs/notifications?channelId=&status=&limit= → 200 {notifications}
//! ```
//!
//! ## 불변식과 보안 경계
//!
//! * **공간 퇴장·내보내기만 인계를 시작한다 (F1.2).** 채널만 나가기·정지·게스트 전환은
//!   [`should_trigger_work_item_handoff`]가 거절하며 인계 대기를 만들지 않는다.
//! * **일감당 열린 대기 최대 1, 같은 퇴장·일감·수신자에게 간 알림 최대 1건 (F1.5).**
//!   퇴장 처리와 `PUT .../assignee` 모두 `work_item` 행을 `FOR UPDATE`로 먼저 잠근 뒤
//!   `work_item_handoff` → `work_item_held_question` 순으로 잠가 경합을 직렬화한다.
//! * **홈 채널 경계 2중 확인 (F1.3 · F1.4 · R62).**
//!   - **전달할 때**: [`is_eligible_handoff_recipient`]가 `in_home_channel`을 반드시 확인한다.
//!     채널 밖 공간 관리자에게는 알림 0건·제목 노출 0건이다.
//!   - **열 때**: 두 읽기 핸들러는 현재 시점의 `channel.archived_at IS NULL` +
//!     `membership.left_at IS NULL` + `member.status = 'active'`를 조인해 확인한다.
//!     알림을 받은 뒤 채널 멤버십을 잃은 사람은 제목을 읽거나 담당을 고칠 수 없다.
//!   - 알림 행(`work_item_handoff_notification`)과 개인 채널 실시간 프레임
//!     (`user:read-state#<RECIPIENT>`, `work_item.handoff_notified`)에는 일감 제목·본문·채널 이름을
//!     싣지 않는다(ID만).
//!   - 받을 관리자가 없는 홈 채널에는 [`HANDOFF_NO_ADMIN_CHANNEL_NOTICE`] 한 줄만 남긴다(제목·본문 0자).
//! * **권한 경계 (R61 · R62 · R71).**
//!   - 인계 대기 중인 열린 일감에 한해 그 홈 채널의 관리자도 같은 채널의 활성 비게스트 사람에게
//!     다시 맡길 수 있다([`may_reassign_work_item`]).
//!   - 완료·취소 권한은 늘지 않으며, 알림 수신만으로 재배정 권한이 생기지 않는다.
//!   - 자동 배정과 일감 자동 닫힘은 없다.
//! * **보류 질문 (F1.5).**
//!   - 인계 대기 중 [`submit_work_item_question_in_tx`]는 질문 카드를 `work_item_held_question`에
//!     보류한다(발송 0건).
//!   - 다음 담당이 정해지면 대기를 닫고, 새 담당의 홈 채널 자격을 다시 확인한 뒤 보류 질문을
//!     새 담당에게 정확히 1건 보낸다. 응답 기한(`expires_at`)은 새 담당에게 보낸 시각부터 센다.
//! * **처음 값은 꺼짐 (ADR-0229 D3 · 되돌리는 법).**
//!   - `MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED`가 꺼져 있으면 새 인계 발송은 0건이고,
//!     끄기 전에 남긴 인계 대기는 그대로 보존·조회·재배정된다. 다시 켤 때 같은 `departure_id`로
//!     재처리해도 대기·알림·안내 줄 중복은 0건이다.

use std::collections::{BTreeSet, HashMap};

use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::{DateTime, Duration, Utc};
use momo_agent::approval::{
    attach_request_message_in_tx, create_pending_approval_in_tx, NewApproval,
};
use momo_agent::ACTION_TYPE_QUESTION;
use momo_auth::{active_workspace_role, Principal, WorkspaceRole};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Connection as _, Row};
use momo_db::{DbError, PgConnection};
use momo_messaging::{
    read_state_channel, send_line_or_skip_in_tx, send_message_in_tx, DmWriter, MessageType,
    NewMessage,
};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    WorkItemHandoffDto, WorkItemHandoffListQuery, WorkItemHandoffListResponse,
    WorkItemHandoffNotificationDto, WorkItemHandoffNotificationListResponse,
    WorkItemHandoffNotificationQuery, WorkItemPendingHandoffDto,
};
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, epoch_ms, settle_db, workspace_scope, DbRejectable};
use crate::routes::work_items::{
    checked_text_no_cf, person_session, DEFAULT_PAGE, MAX_PAGE, TITLE_ABOVE_FLOOR,
};
use crate::AppState;

/// 받을 홈 채널 관리자가 없을 때 그 홈 채널 안에 남기는 안내 한 줄 (ADR-0222 F1.4).
/// 제목·본문·채널 이름·담당자 이름을 절대 싣지 않는다.
pub const HANDOFF_NO_ADMIN_CHANNEL_NOTICE: &str = "담당자가 떠난 일감이 있어요";

/// `props.kind` of the fallback channel notice message.
pub const HANDOFF_NOTICE_PROPS_KIND: &str = "work_item_handoff_notice";

/// Display name of the workspace's dedicated non-login system author for fallback no-admin
/// channel notices (#6534).
pub const HANDOFF_SYSTEM_AUTHOR_DISPLAY_NAME: &str = "System";

/// Machine code for retryable Postgres lock / deadlock / serialization contention on work-item
/// and handoff-coupled membership paths (#6564 Acceptance #3, aligned with ADR-0222 #6463).
pub const CODE_WORK_ITEM_LOCK_CONFLICT: &str = "work_item_lock_conflict";

/// `Retry-After` seconds sent with retryable `409 Conflict` lock/deadlock responses (#6564).
pub const WORK_ITEM_LOCK_RETRY_AFTER_SECONDS: u64 = 1;

const SQLSTATE_DEADLOCK_DETECTED: &str = "40P01";
const SQLSTATE_LOCK_NOT_AVAILABLE: &str = "55P03";
const SQLSTATE_SERIALIZATION_FAILURE: &str = "40001";

/// Maximum re-lock iterations for [`submit_work_item_question_in_tx`] when concurrent reassignments
/// keep changing `work_item.assignee_member_id` between peek and `work_item FOR UPDATE` (#6564).
const MAX_QUESTION_ASSIGNEE_LOCK_ATTEMPTS: usize = 8;

/// Return the Postgres SQLSTATE when `error` is a retryable lock/deadlock/serialization failure
/// (`40P01` deadlock_detected, `55P03` lock_not_available, `40001` serialization_failure).
///
/// Used both to stop [`post_no_admin_channel_notice_guarded_in_tx`] from swallowing lock/deadlock
/// errors inside its SAVEPOINT and to map them in [`settle_work_item_db`] to retryable `409`
/// responses instead of opaque `500`s (#6564 Acceptance #3).
pub fn retryable_lock_sqlstate(error: &DbError) -> Option<&'static str> {
    let DbError::Sqlx(sqlx::Error::Database(db)) = error else {
        return None;
    };
    match db.code().as_deref()? {
        SQLSTATE_DEADLOCK_DETECTED => Some(SQLSTATE_DEADLOCK_DETECTED),
        SQLSTATE_LOCK_NOT_AVAILABLE => Some(SQLSTATE_LOCK_NOT_AVAILABLE),
        SQLSTATE_SERIALIZATION_FAILURE => Some(SQLSTATE_SERIALIZATION_FAILURE),
        _ => None,
    }
}

/// Settle a database transaction on work-item and handoff-coupled membership routes: retryable
/// Postgres lock/deadlock/serialization failures (`40P01`, `55P03`, `40001`) map to a closed,
/// retryable `409 Conflict` with `Retry-After` instead of an opaque `500` (#6564 Acceptance #3).
/// Unrelated DB errors stay opaque `500` via [`settle_db`], and domain rejections pass through
/// untouched without adding `Retry-After`.
pub(crate) fn settle_work_item_db<T>(
    context: &str,
    outcome: DbRejectable<T>,
) -> Result<T, ApiError> {
    if let Err(ref error) = outcome {
        if let Some(conflict) = work_item_lock_conflict(context, error) {
            return Err(conflict);
        }
    }
    settle_db(context, outcome)
}

/// The retryable 409 for a lock, deadlock or serialization failure; `None` for every other error.
/// Message edit and delete answer with it too: they carry a work item's title along (ADR-0222 증보 K7),
/// so they can meet a writer that holds the item and waits for the message.
pub(crate) fn work_item_lock_conflict(context: &str, error: &DbError) -> Option<ApiError> {
    let sqlstate = retryable_lock_sqlstate(error)?;
    tracing::warn!(
        context,
        sqlstate,
        code = CODE_WORK_ITEM_LOCK_CONFLICT,
        "work-item path hit retryable lock/deadlock contention; answering retryable 409"
    );
    Some(work_item_busy())
}

pub(crate) fn work_item_busy() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        CODE_WORK_ITEM_LOCK_CONFLICT,
        "the resource is busy due to a concurrent update; please retry",
    )
    .with_retry_after(WORK_ITEM_LOCK_RETRY_AFTER_SECONDS)
}

/// Thin realtime event emitted on each eligible home-channel manager's personal channel
/// (`user:read-state#<MEMBER>`). Carries IDs only — never title, body, or channel name.
pub const WORK_ITEM_HANDOFF_NOTIFIED_EVENT: &str = "work_item.handoff_notified";

/// `approval.payload.origin` for a work-item E6 question card.
pub const WORK_ITEM_QUESTION_ORIGIN: &str = "work_item_question";

/// Maximum characters for a work-item E6 question prompt text.
pub const QUESTION_TEXT_MAX_CHARS: usize = 500;
/// Default response TTL in seconds for a work-item question card (1 hour, counted from send time).
pub const DEFAULT_QUESTION_RESPONSE_TTL_SECONDS: i32 = 3_600;
pub const MIN_QUESTION_RESPONSE_TTL_SECONDS: i32 = 60;
pub const MAX_QUESTION_RESPONSE_TTL_SECONDS: i32 = 604_800;

/// Namespace UUIDs for deterministic ID generation (UUIDv5).
const NS_HANDOFF_CHANNEL_NOTICE: Uuid = Uuid::from_u128(0x6499_0001_0000_4000_8000_0000_0000_0001);
const NS_HELD_QUESTION_CARD: Uuid = Uuid::from_u128(0x6499_0002_0000_4000_8000_0000_0000_0002);
const NS_DIRECT_QUESTION_CARD: Uuid = Uuid::from_u128(0x6499_0003_0000_4000_8000_0000_0000_0003);
const NS_HANDOFF_SYSTEM_AUTHOR: Uuid = Uuid::from_u128(0x6534_0001_0000_4000_8000_0000_0000_0001);

/// Why a member departed the workspace and triggered work-item handoff (ADR-0222 F1.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DepartureKind {
    WorkspaceLeft,
    WorkspaceRemoved,
}

impl DepartureKind {
    pub fn as_db_label(self) -> &'static str {
        match self {
            Self::WorkspaceLeft => "workspace_left",
            Self::WorkspaceRemoved => "workspace_removed",
        }
    }
}

/// All member lifecycle transitions relevant to ADR-0222 F1.2 / ADR-0229 「업1 · 일감 인계」.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MembershipTransitionKind {
    WorkspaceLeft,
    WorkspaceRemoved,
    ChannelLeft,
    MemberSuspended,
    RoleChangedToGuest,
}

/// Only workspace leave and workspace removal start departure handoff (ADR-0222 F1.2).
/// Channel leave, suspension, and demotion to guest never start it.
pub fn should_trigger_work_item_handoff(kind: MembershipTransitionKind) -> bool {
    matches!(
        kind,
        MembershipTransitionKind::WorkspaceLeft | MembershipTransitionKind::WorkspaceRemoved
    )
}

/// Candidate evaluated for individual home-channel manager notification (ADR-0222 F1.4 · R62).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HandoffRecipientCandidate {
    pub member_id: Uuid,
    pub is_active_human: bool,
    pub workspace_role: Option<WorkspaceRole>,
    pub in_home_channel: bool,
    pub home_channel_role: Option<WorkspaceRole>,
}

/// Decide whether `candidate` may receive an individual handoff notification for a work item's
/// home channel (ADR-0222 F1.4 · ADR-0229 R62), optionally excluding `excluded_member_id`.
///
/// Only active, non-guest humans who are **currently in the work item's home channel** and hold
/// either channel admin (`owner`/`admin` in that channel) or workspace admin (`owner`/`admin` in
/// the workspace) qualify. A workspace admin outside the home channel is refused.
pub fn is_eligible_handoff_recipient_excluding(
    candidate: &HandoffRecipientCandidate,
    excluded_member_id: Option<Uuid>,
) -> bool {
    if excluded_member_id.is_some_and(|id| candidate.member_id == id) || !candidate.is_active_human
    {
        return false;
    }
    let Some(ws_role) = candidate.workspace_role else {
        return false;
    };
    if ws_role == WorkspaceRole::Guest {
        return false;
    }
    // Load-bearing home-channel boundary (Acceptance #3): removing this check leaks notifications
    // to workspace admins outside the work item's home channel.
    if !candidate.in_home_channel {
        return false;
    }
    ws_role.is_admin()
        || candidate
            .home_channel_role
            .is_some_and(|role| role.is_admin())
}

/// Decide whether `candidate` may receive an individual handoff notification for a work item's
/// home channel (ADR-0222 F1.4 · ADR-0229 R62).
pub fn is_eligible_handoff_recipient(
    candidate: &HandoffRecipientCandidate,
    departed_member_id: Uuid,
) -> bool {
    is_eligible_handoff_recipient_excluding(candidate, Some(departed_member_id))
}

/// Decide whether a visible home-channel viewer may reassign a work item (ADR-0222 F1.1 · F1.4,
/// ADR-0229 R61 · R71).
///
/// Precondition: the caller is already verified to be an active member of the non-archived home
/// channel (`VISIBLE_ITEM`).
///
/// * Workspace owner/admin in the home channel → allowed (R61).
/// * Current assignee who is an active non-guest member → allowed (R61).
/// * Channel owner/admin in the home channel (non-guest) → allowed **only** while the item is
///   open **and** has an open departure handoff (`pending`) (R71).
/// * Close (`done`/`cancelled`) does **not** use this function; it keeps `may_steer_in_tx` (R61).
pub fn may_reassign_work_item(
    workspace_role: Option<WorkspaceRole>,
    home_channel_role: Option<WorkspaceRole>,
    caller_is_current_assignee: bool,
    item_is_open: bool,
    has_pending_departure_handoff: bool,
) -> bool {
    let Some(ws_role) = workspace_role else {
        return false;
    };
    if ws_role.is_admin() {
        return true;
    }
    if ws_role == WorkspaceRole::Guest {
        return false;
    }
    if caller_is_current_assignee {
        return true;
    }
    item_is_open
        && has_pending_departure_handoff
        && home_channel_role.is_some_and(|role| role.is_admin())
}

/// Deterministic `client_msg_id` for the single no-admin channel notice per `(workspace, departure, home_channel)`.
pub fn handoff_channel_fallback_client_msg_id(
    workspace_id: Uuid,
    departure_id: Uuid,
    home_channel_id: Uuid,
) -> Uuid {
    let name = format!("{workspace_id}:{departure_id}:{home_channel_id}");
    Uuid::new_v5(&NS_HANDOFF_CHANNEL_NOTICE, name.as_bytes())
}

/// Deterministic `member.id` of the workspace's dedicated non-login system author used for
/// fallback no-admin channel notices (#6534 Acceptance #4).
///
/// Created lazily as `member(kind = 'agent', status = 'active')` with no `agent`,
/// `workspace_membership`, or `membership` row so it cannot sign in, cannot run as an agent,
/// and never appears on rosters or recipient lists.
pub fn handoff_system_author_member_id(workspace_id: Uuid) -> Uuid {
    Uuid::new_v5(&NS_HANDOFF_SYSTEM_AUTHOR, workspace_id.as_bytes())
}

/// Deterministic `client_msg_id` for a released held E6 question card.
pub fn held_question_card_client_msg_id(workspace_id: Uuid, held_question_id: Uuid) -> Uuid {
    let name = format!("{workspace_id}:{held_question_id}");
    Uuid::new_v5(&NS_HELD_QUESTION_CARD, name.as_bytes())
}

/// Deterministic `client_msg_id` for an immediately-sent E6 question card.
pub fn direct_question_card_client_msg_id(
    workspace_id: Uuid,
    work_item_id: Uuid,
    idempotency_key: &str,
) -> Uuid {
    let name = format!("{workspace_id}:{work_item_id}:{idempotency_key}");
    Uuid::new_v5(&NS_DIRECT_QUESTION_CARD, name.as_bytes())
}

/// Thin broadcast payload sent to one eligible home-channel manager's personal channel.
/// Carries IDs only: **0 chars of title, body, or channel name** (ADR-0222 F1.3).
#[allow(clippy::too_many_arguments)]
pub fn handoff_notification_broadcast_payload(
    workspace_id: Uuid,
    handoff_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    home_channel_id: Uuid,
    departure_id: Uuid,
    recipient_member_id: Uuid,
    timestamp_ms: i64,
) -> Value {
    let channel = read_state_channel(recipient_member_id);
    let data = json!({
        "type": WORK_ITEM_HANDOFF_NOTIFIED_EVENT,
        "v": 1,
        "ts": timestamp_ms,
        "payload": {
            "workspace_id": workspace_id.to_string(),
            "handoff_id": handoff_id.to_string(),
            "work_item_id": work_item_id.to_string(),
            "work_item_number": work_item_number,
            "home_channel_id": home_channel_id.to_string(),
            "departure_id": departure_id.to_string(),
        },
    });
    let envelope = BroadcastPayload {
        idempotency_key: Some(format!(
            "{channel}:work_item_handoff:{departure_id}:{work_item_id}:{recipient_member_id}"
        )),
        channel,
        data,
        version: None,
    };
    serde_json::to_value(envelope).expect("handoff notification broadcast serializes")
}

/// Build the `approval.payload` for a work-item E6 question card (ADR-0222 D4 · F1.5).
///
/// Pins `action.pins.target = recipient_member_id` (read by `momo_agent::pinned_target_member`
/// and `momo_push::approvers::CardAudience`) and deliberately carries no `action.id` or
/// executable payload so answering a question never satisfies any approval gate.
pub fn question_card_approval_payload(
    work_item_id: Uuid,
    work_item_number: i64,
    recipient_member_id: Uuid,
    question_text: &str,
    held_question_id: Option<Uuid>,
    extra: &Value,
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("origin".into(), json!(WORK_ITEM_QUESTION_ORIGIN));
    obj.insert("work_item_id".into(), json!(work_item_id.to_string()));
    obj.insert("work_item_number".into(), json!(work_item_number));
    obj.insert(
        "recipient_member_id".into(),
        json!(recipient_member_id.to_string()),
    );
    obj.insert("question".into(), json!(question_text));
    if let Some(held_id) = held_question_id {
        obj.insert("held_question_id".into(), json!(held_id.to_string()));
    }
    if let Some(options) = extra.get("options").filter(|v| v.is_array()) {
        obj.insert("options".into(), options.clone());
    }
    obj.insert(
        "action".into(),
        json!({
            "pins": {
                "target": recipient_member_id.to_string(),
            }
        }),
    );
    Value::Object(obj)
}

/// Result summary of processing a member's workspace departure inside a transaction.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DepartureHandoffReport {
    pub switch_enabled: bool,
    pub handoffs_created: usize,
    pub handoffs_reused_pending: usize,
    pub notifications_created: usize,
    pub fallback_notices_posted: usize,
}

impl DepartureHandoffReport {
    pub fn disabled() -> Self {
        Self::default()
    }
}

/// Locked pending handoff row for a single work item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PendingHandoffRow {
    pub id: Uuid,
    pub departure_id: Uuid,
    pub departed_member_id: Uuid,
}

/// Summary of closing a pending handoff during `PUT .../assignee`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedHandoffReport {
    pub handoff_id: Uuid,
    pub released_questions: Vec<SentWorkItemQuestion>,
}

/// One E6 question card sent to a work item's assignee.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentWorkItemQuestion {
    pub held_question_id: Option<Uuid>,
    pub approval_id: Uuid,
    pub request_message_id: Uuid,
    pub recipient_member_id: Uuid,
    pub sent_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

/// Input to submit a new E6 question card for a work item (ADR-0222 F1.5).
#[derive(Debug, Clone)]
pub struct NewWorkItemQuestion {
    pub work_item_id: Uuid,
    pub run_id: Uuid,
    pub requested_by: Uuid,
    pub question_text: String,
    pub extra_payload: Value,
    pub response_ttl_seconds: i32,
    pub idempotency_key: String,
}

/// Outcome of [`submit_work_item_question_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkItemQuestionSubmission {
    /// Held while a departure handoff is pending (0 approvals sent, 0 messages posted).
    Held {
        held_question_id: Uuid,
        handoff_id: Uuid,
        deduped: bool,
    },
    /// Sent immediately because no departure handoff is pending.
    Sent(SentWorkItemQuestion),
}

/// Refusal reasons for [`submit_work_item_question_in_tx`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkItemQuestionRejected {
    WorkItemNotFound,
    WorkItemClosed,
    InvalidQuestionText,
    InvalidTtl,
    InvalidIdempotencyKey,
    AssigneeIneligible,
    AssigneeChangedConcurrently,
    /// The home takes nothing new (ADR-0241 D6, #8175). A question can only be held for a handoff that is pending, so this
    /// one is not taken; the caller asks again later.
    HomeTakesNothingNew,
}

/// Record departure handoffs, home-channel manager notifications, and no-admin channel notices
/// for every open work item still assigned to `departed_member_id` (ADR-0222 F1 · ADR-0229 R62).
///
/// Called inside the same tenant transaction as workspace self-leave (`workspaces::leave`) or
/// workspace member removal (`member_lifecycle::remove`), and safe to re-run with the same
/// `departure_id` after re-enabling the switch or retrying:
///
/// * While `notifications_enabled` is `false`, returns immediately with 0 writes and 0 dispatches
///   while preserving any pre-existing handoff rows.
/// * Locks matching open `work_item` rows in ascending `id` order (`FOR UPDATE`) so concurrent
///   departure retries and `PUT .../assignee` calls serialize without deadlocks.
/// * Never assigns a new person automatically and never closes any work item.
pub async fn record_departure_handoffs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    departed_member_id: Uuid,
    departure_id: Uuid,
    kind: DepartureKind,
    notifications_enabled: bool,
) -> Result<DepartureHandoffReport, DbError> {
    if !notifications_enabled {
        return Ok(DepartureHandoffReport::disabled());
    }

    let mut report = DepartureHandoffReport {
        switch_enabled: true,
        ..DepartureHandoffReport::default()
    };

    // Global lock ordering (#6564 Acceptance #2):
    //   L0: lock_membership_mutation(ws) — taken first by membership lifecycle mutations,
    //       channel removal, and channel archive/unarchive (`lock_channel_archive_target_in_tx`)
    //   L1: membership (ORDER BY ms.id ASC FOR SHARE; channel leave takes `channel FOR NO KEY UPDATE`
    //       so concurrent sends' `message.channel_id` FK `FOR KEY SHARE` never blocks)
    //   L2: member (ORDER BY m.id ASC FOR SHARE OF m; lifecycle locks take `member FOR NO KEY UPDATE`
    //       so concurrent sends' `message.author_member_id` FK `FOR KEY SHARE` never blocks)
    //   L3: work_item (ORDER BY w.id ASC FOR UPDATE)
    //   L4: work_item_handoff (FOR UPDATE)
    //   L5: work_item_held_question (FOR UPDATE)
    //   L6: channel_seq / message
    //
    // Pre-load and lock recipients for every non-archived home channel touched by this departure
    // (both this member's open items and any pending handoffs where this member was notified)
    // BEFORE locking `work_item FOR UPDATE`, so workspace departures, channel leaves, and role
    // demotions all follow the exact same acyclic `L1 -> L2 -> L3 -> L4` order.
    let prelock_channels: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT ch_id FROM ( \
           SELECT w.home_channel_id AS ch_id \
             FROM work_item w \
             JOIN channel c \
               ON c.workspace_id = w.workspace_id AND c.id = w.home_channel_id \
              AND c.archived_at IS NULL \
            WHERE w.workspace_id = $1 \
              AND w.assignee_member_id = $2 \
              AND w.state = 'open' \
           UNION \
           SELECT h.home_channel_id AS ch_id \
             FROM work_item_handoff h \
             JOIN work_item w \
               ON w.workspace_id = h.workspace_id AND w.id = h.work_item_id \
              AND w.state = 'open' \
             JOIN channel c \
               ON c.workspace_id = h.workspace_id AND c.id = h.home_channel_id \
              AND c.archived_at IS NULL \
            WHERE h.workspace_id = $1 \
              AND h.status = 'pending' \
              AND h.fallback_message_id IS NULL \
              AND EXISTS ( \
                    SELECT 1 FROM work_item_handoff_notification n \
                     WHERE n.workspace_id = h.workspace_id \
                       AND n.handoff_id = h.id \
                       AND n.recipient_member_id = $2 \
                  ) \
         ) channels \
         ORDER BY ch_id ASC",
    )
    .bind(workspace_id)
    .bind(departed_member_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut recipients_by_channel: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for ch_id in prelock_channels {
        let loaded =
            eligible_handoff_recipients_in_tx(conn, workspace_id, ch_id, departed_member_id)
                .await?;
        recipients_by_channel.insert(ch_id, loaded);
    }

    // Lock open work items still assigned to the departing member in deterministic ID order.
    // Closed (`done`/`cancelled`) or already-reassigned items are excluded by the WHERE clause
    // (re-evaluated under READ COMMITTED row locks if a concurrent reassignment committed first).
    let open_items: Vec<(Uuid, i64, Uuid, bool)> = sqlx::query_as(
        "SELECT w.id, w.number, w.home_channel_id, (c.archived_at IS NOT NULL) AS is_archived \
           FROM work_item w \
           JOIN channel c \
             ON c.workspace_id = w.workspace_id AND c.id = w.home_channel_id \
          WHERE w.workspace_id = $1 \
            AND w.assignee_member_id = $2 \
            AND w.state = 'open' \
          ORDER BY w.id ASC \
          FOR UPDATE OF w",
    )
    .bind(workspace_id)
    .bind(departed_member_id)
    .fetch_all(&mut *conn)
    .await?;

    // Cache fallback notices per channel within this transaction so both this member's own open
    // items and any channels that just lost their last manager post at most one notice per channel.
    let mut fallback_msg_by_channel: HashMap<Uuid, Option<Uuid>> = HashMap::new();

    for (work_item_id, work_item_number, home_channel_id, is_archived) in open_items {
        // Attempt idempotent insert; conflicts on either (workspace_id, departure_id, work_item_id)
        // or the partial unique index (workspace_id, work_item_id) WHERE status = 'pending'.
        let inserted_id: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO work_item_handoff \
               (workspace_id, work_item_id, home_channel_id, departed_member_id, \
                departure_id, departure_kind, status) \
             VALUES ($1, $2, $3, $4, $5, $6, 'pending') \
             ON CONFLICT DO NOTHING \
             RETURNING id",
        )
        .bind(workspace_id)
        .bind(work_item_id)
        .bind(home_channel_id)
        .bind(departed_member_id)
        .bind(departure_id)
        .bind(kind.as_db_label())
        .fetch_optional(&mut *conn)
        .await?;

        let (handoff_id, created_now, effective_departure_id) = match inserted_id {
            Some(id) => {
                report.handoffs_created += 1;
                (id, true, departure_id)
            }
            None => {
                // Check if this departure already has a handoff row for this item.
                let same_dep: Option<(Uuid, String)> = sqlx::query_as(
                    "SELECT id, status \
                       FROM work_item_handoff \
                      WHERE workspace_id = $1 AND departure_id = $2 AND work_item_id = $3 \
                      FOR UPDATE",
                )
                .bind(workspace_id)
                .bind(departure_id)
                .bind(work_item_id)
                .fetch_optional(&mut *conn)
                .await?;
                match same_dep {
                    Some((id, status)) if status == "pending" => {
                        report.handoffs_reused_pending += 1;
                        (id, false, departure_id)
                    }
                    Some(_) => {
                        // Already resolved (`reassigned` or `closed`) for this departure: no-op.
                        continue;
                    }
                    None => {
                        // Another pending handoff already exists on this item (max 1 pending per item).
                        let existing_pending: Option<(Uuid, Uuid)> = sqlx::query_as(
                            "SELECT id, departure_id \
                               FROM work_item_handoff \
                              WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending' \
                              FOR UPDATE",
                        )
                        .bind(workspace_id)
                        .bind(work_item_id)
                        .fetch_optional(&mut *conn)
                        .await?;
                        let Some((id, existing_dep)) = existing_pending else {
                            continue;
                        };
                        report.handoffs_reused_pending += 1;
                        (id, false, existing_dep)
                    }
                }
            }
        };

        // Archived channels receive 0 notifications and 0 messages (ADR-0229 channel archive rule),
        // while the pending handoff row is still preserved in case the channel is restored.
        if is_archived {
            if created_now {
                write_handoff_opened_audit(
                    conn,
                    workspace_id,
                    departed_member_id,
                    work_item_id,
                    work_item_number,
                    home_channel_id,
                    handoff_id,
                    effective_departure_id,
                    kind,
                    0,
                    false,
                )
                .await?;
            }
            continue;
        }

        let recipients = if let Some(cached) = recipients_by_channel.get(&home_channel_id) {
            cached.clone()
        } else {
            let loaded = eligible_handoff_recipients_in_tx(
                conn,
                workspace_id,
                home_channel_id,
                departed_member_id,
            )
            .await?;
            recipients_by_channel.insert(home_channel_id, loaded.clone());
            loaded
        };

        if !recipients.is_empty() {
            let mut inserted_for_item = 0usize;
            for recipient_id in &recipients {
                let inserted_notif: Option<Uuid> = sqlx::query_scalar(
                    "INSERT INTO work_item_handoff_notification \
                       (workspace_id, handoff_id, work_item_id, home_channel_id, \
                        departure_id, recipient_member_id) \
                     VALUES ($1, $2, $3, $4, $5, $6) \
                     ON CONFLICT (workspace_id, departure_id, work_item_id, recipient_member_id) \
                     DO NOTHING \
                     RETURNING id",
                )
                .bind(workspace_id)
                .bind(handoff_id)
                .bind(work_item_id)
                .bind(home_channel_id)
                .bind(effective_departure_id)
                .bind(*recipient_id)
                .fetch_optional(&mut *conn)
                .await?;

                if inserted_notif.is_some() {
                    inserted_for_item += 1;
                    report.notifications_created += 1;
                    emit_handoff_notification_frame_in_tx(
                        conn,
                        workspace_id,
                        handoff_id,
                        work_item_id,
                        work_item_number,
                        home_channel_id,
                        effective_departure_id,
                        *recipient_id,
                    )
                    .await?;
                }
            }
            if created_now {
                write_handoff_opened_audit(
                    conn,
                    workspace_id,
                    departed_member_id,
                    work_item_id,
                    work_item_number,
                    home_channel_id,
                    handoff_id,
                    effective_departure_id,
                    kind,
                    inserted_for_item,
                    false,
                )
                .await?;
            }
        } else {
            // No eligible manager in this home channel: post a single title-free / body-free
            // system line inside the home channel and keep the handoff pending (ADR-0222 F1.4).
            // Departure must still complete even if no recipient exists (Acceptance #4).
            let notice_msg_id = if let Some(cached) = fallback_msg_by_channel.get(&home_channel_id)
            {
                *cached
            } else {
                let posted = post_no_admin_channel_notice_guarded_in_tx(
                    conn,
                    workspace_id,
                    home_channel_id,
                    effective_departure_id,
                )
                .await?;
                if let Some((_, true)) = posted {
                    report.fallback_notices_posted += 1;
                }
                let msg_id = posted.map(|(id, _)| id);
                fallback_msg_by_channel.insert(home_channel_id, msg_id);
                msg_id
            };

            if let Some(msg_id) = notice_msg_id {
                sqlx::query(
                    "UPDATE work_item_handoff \
                        SET fallback_message_id = COALESCE(fallback_message_id, $3), \
                            updated_at = now() \
                      WHERE workspace_id = $1 AND id = $2",
                )
                .bind(workspace_id)
                .bind(handoff_id)
                .bind(msg_id)
                .execute(&mut *conn)
                .await?;
            }

            if created_now {
                write_handoff_opened_audit(
                    conn,
                    workspace_id,
                    departed_member_id,
                    work_item_id,
                    work_item_number,
                    home_channel_id,
                    handoff_id,
                    effective_departure_id,
                    kind,
                    0,
                    notice_msg_id.is_some(),
                )
                .await?;
            }
        }
    }

    // #6534 Acceptance #2: if the departing member was notified on an existing pending handoff
    // whose home channel now has 0 eligible managers left, post the fallback no-admin system line
    // so notifications never terminate solely on departed managers.
    ensure_no_admin_notices_for_channels_losing_manager_in_tx(
        conn,
        workspace_id,
        departed_member_id,
        departure_id,
        &mut recipients_by_channel,
        &mut fallback_msg_by_channel,
        &mut report,
    )
    .await?;

    Ok(report)
}

/// When a member who was previously notified on a pending handoff leaves a home channel, is
/// removed from a home channel, is demoted from channel/workspace admin (or demoted to guest), or
/// is suspended, verify whether any affected non-archived home channel now has 0 eligible managers
/// left and — if so — post the single title-free system notice (`HANDOFF_NO_ADMIN_CHANNEL_NOTICE`)
/// and attach `fallback_message_id` to every open pending handoff in that channel (#6564 Acceptance #2).
///
/// Follows the global acyclic lock ordering (`L1: membership FOR SHARE` -> `L2: member FOR SHARE`
/// -> `L3: work_item FOR UPDATE` -> `L4: work_item_handoff FOR UPDATE` -> `L6: channel_seq/message`)
/// so concurrent workspace departures, channel leaves, role demotions, and work-item reassignments
/// never deadlock. Respects `notifications_enabled` (same switch rule as workspace departure).
pub async fn ensure_no_admin_notices_after_manager_loss_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    affected_member_id: Uuid,
    event_id: Uuid,
    channel_filter: Option<Uuid>,
    notifications_enabled: bool,
) -> Result<usize, DbError> {
    if !notifications_enabled {
        return Ok(0);
    }

    // Step 1 (unlocked discovery): find non-archived home channels where `affected_member_id` was
    // notified on an open pending handoff that does not yet have a fallback notice. Fast no-op
    // (0 extra row locks) for ordinary channel leaves and role changes with no pending handoffs.
    let candidate_channels: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT h.home_channel_id \
           FROM work_item_handoff h \
           JOIN work_item w \
             ON w.workspace_id = h.workspace_id AND w.id = h.work_item_id \
            AND w.state = 'open' \
           JOIN channel c \
             ON c.workspace_id = h.workspace_id AND c.id = h.home_channel_id \
            AND c.archived_at IS NULL \
          WHERE h.workspace_id = $1 \
            AND h.status = 'pending' \
            AND h.fallback_message_id IS NULL \
            AND ($3::uuid IS NULL OR h.home_channel_id = $3) \
            AND EXISTS ( \
                  SELECT 1 FROM work_item_handoff_notification n \
                   WHERE n.workspace_id = h.workspace_id \
                     AND n.handoff_id = h.id \
                     AND n.recipient_member_id = $2 \
                ) \
          ORDER BY h.home_channel_id ASC",
    )
    .bind(workspace_id)
    .bind(affected_member_id)
    .bind(channel_filter)
    .fetch_all(&mut *conn)
    .await?;

    if candidate_channels.is_empty() {
        return Ok(0);
    }

    // Step 2 (L1 -> L2, BEFORE locking `work_item`): lock home-channel `membership` rows and
    // candidate `member` rows `FOR SHARE` and evaluate current post-mutation eligibility with
    // `excluded_member_id = None` (so a channel-demoted member who is still a workspace admin, or
    // a workspace-demoted member who is still a channel admin, is still counted as eligible).
    let mut no_admin_channels: Vec<Uuid> = Vec::new();
    for ch_id in candidate_channels {
        let recipients =
            eligible_handoff_recipients_excluding_in_tx(conn, workspace_id, ch_id, None).await?;
        if recipients.is_empty() {
            no_admin_channels.push(ch_id);
        }
    }

    if no_admin_channels.is_empty() {
        return Ok(0);
    }

    // Step 3 (L3 -> L4): lock all open pending handoffs without a fallback notice in the now
    // manager-less channels in deterministic `work_item.id ASC` order. Under READ COMMITTED, if a
    // concurrent transaction already attached `fallback_message_id` or closed/reassigned the
    // handoff, Postgres re-evaluates the WHERE clause and yields 0 rows for that handoff so the
    // channel notice is posted at most once.
    let affected_handoffs: Vec<(Uuid, Uuid, i64, Uuid)> = sqlx::query_as(
        "SELECT h.id, h.work_item_id, w.number, h.home_channel_id \
           FROM work_item_handoff h \
           JOIN work_item w \
             ON w.workspace_id = h.workspace_id AND w.id = h.work_item_id \
           JOIN channel c \
             ON c.workspace_id = h.workspace_id AND c.id = h.home_channel_id \
            AND c.archived_at IS NULL \
          WHERE h.workspace_id = $1 \
            AND h.home_channel_id = ANY($2::uuid[]) \
            AND h.status = 'pending' \
            AND h.fallback_message_id IS NULL \
            AND w.state = 'open' \
          ORDER BY w.id ASC \
          FOR UPDATE OF w, h",
    )
    .bind(workspace_id)
    .bind(&no_admin_channels)
    .fetch_all(&mut *conn)
    .await?;

    let mut fallback_msg_by_channel: HashMap<Uuid, Option<Uuid>> = HashMap::new();
    let mut posted_count = 0usize;

    for (handoff_id, work_item_id, work_item_number, home_channel_id) in affected_handoffs {
        let notice_msg_id = if let Some(cached) = fallback_msg_by_channel.get(&home_channel_id) {
            *cached
        } else {
            let posted = post_no_admin_channel_notice_guarded_in_tx(
                conn,
                workspace_id,
                home_channel_id,
                event_id,
            )
            .await?;
            if let Some((_, true)) = posted {
                posted_count += 1;
            }
            let msg_id = posted.map(|(id, _)| id);
            fallback_msg_by_channel.insert(home_channel_id, msg_id);
            msg_id
        };

        if let Some(msg_id) = notice_msg_id {
            sqlx::query(
                "UPDATE work_item_handoff \
                    SET fallback_message_id = COALESCE(fallback_message_id, $3), \
                        updated_at = now() \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(handoff_id)
            .bind(msg_id)
            .execute(&mut *conn)
            .await?;

            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "work_item.handoff_fallback_posted")
                    .about(affected_member_id)
                    .target("work_item", work_item_id)
                    .with_schema(
                        "momo.work_item.handoff_fallback_posted.v1",
                        json!({
                            "handoff_id": handoff_id.to_string(),
                            "number": work_item_number,
                            "home_channel_id": home_channel_id.to_string(),
                            "departure_id": event_id.to_string(),
                            "fallback_message_id": msg_id.to_string(),
                        }),
                    ),
            )
            .await?;
        }
    }

    Ok(posted_count)
}

/// When a departing member was previously notified on an open pending handoff whose home channel
/// now has 0 eligible managers left, post the single title-free system notice in that channel and
/// attach `fallback_message_id` (#6534 Acceptance #2 · #4).
async fn ensure_no_admin_notices_for_channels_losing_manager_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    departed_member_id: Uuid,
    departure_id: Uuid,
    recipients_by_channel: &mut HashMap<Uuid, Vec<Uuid>>,
    fallback_msg_by_channel: &mut HashMap<Uuid, Option<Uuid>>,
    report: &mut DepartureHandoffReport,
) -> Result<(), DbError> {
    let affected_handoffs: Vec<(Uuid, Uuid, i64, Uuid)> = sqlx::query_as(
        "SELECT h.id, h.work_item_id, w.number, h.home_channel_id \
           FROM work_item_handoff h \
           JOIN work_item w \
             ON w.workspace_id = h.workspace_id AND w.id = h.work_item_id \
           JOIN channel c \
             ON c.workspace_id = h.workspace_id AND c.id = h.home_channel_id \
            AND c.archived_at IS NULL \
          WHERE h.workspace_id = $1 \
            AND h.status = 'pending' \
            AND h.fallback_message_id IS NULL \
            AND w.state = 'open' \
            AND EXISTS ( \
                  SELECT 1 FROM work_item_handoff_notification n \
                   WHERE n.workspace_id = h.workspace_id \
                     AND n.handoff_id = h.id \
                     AND n.recipient_member_id = $2 \
                ) \
          ORDER BY w.id ASC \
          FOR UPDATE OF w, h",
    )
    .bind(workspace_id)
    .bind(departed_member_id)
    .fetch_all(&mut *conn)
    .await?;

    for (handoff_id, work_item_id, work_item_number, home_channel_id) in affected_handoffs {
        let recipients = if let Some(cached) = recipients_by_channel.get(&home_channel_id) {
            cached.clone()
        } else {
            let loaded = eligible_handoff_recipients_in_tx(
                conn,
                workspace_id,
                home_channel_id,
                departed_member_id,
            )
            .await?;
            recipients_by_channel.insert(home_channel_id, loaded.clone());
            loaded
        };

        if !recipients.is_empty() {
            continue;
        }

        let notice_msg_id = if let Some(cached) = fallback_msg_by_channel.get(&home_channel_id) {
            *cached
        } else {
            let posted = post_no_admin_channel_notice_guarded_in_tx(
                conn,
                workspace_id,
                home_channel_id,
                departure_id,
            )
            .await?;
            if let Some((_, true)) = posted {
                report.fallback_notices_posted += 1;
            }
            let msg_id = posted.map(|(id, _)| id);
            fallback_msg_by_channel.insert(home_channel_id, msg_id);
            msg_id
        };

        if let Some(msg_id) = notice_msg_id {
            sqlx::query(
                "UPDATE work_item_handoff \
                    SET fallback_message_id = COALESCE(fallback_message_id, $3), \
                        updated_at = now() \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(handoff_id)
            .bind(msg_id)
            .execute(&mut *conn)
            .await?;

            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "work_item.handoff_fallback_posted")
                    .about(departed_member_id)
                    .target("work_item", work_item_id)
                    .with_schema(
                        "momo.work_item.handoff_fallback_posted.v1",
                        json!({
                            "handoff_id": handoff_id.to_string(),
                            "number": work_item_number,
                            "home_channel_id": home_channel_id.to_string(),
                            "departure_id": departure_id.to_string(),
                            "fallback_message_id": msg_id.to_string(),
                        }),
                    ),
            )
            .await?;
        }
    }

    Ok(())
}

/// Query candidate recipients for `home_channel_id` and apply
/// [`is_eligible_handoff_recipient_excluding`].
///
/// The SQL first locks active `membership` rows in `home_channel_id` (`FOR SHARE`) and then loads
/// candidate `member` rows (`FOR SHARE OF m`), keeping the same `L1: membership` -> `L2: member`
/// lock order as `terminate_workspace_membership_in_tx` and `leave_channel_in_tx` so concurrent
/// workspace departures, channel leaves, and role demotions serialize without deadlocks
/// (#6534 · #6564 Acceptance #2).
async fn eligible_handoff_recipients_excluding_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    home_channel_id: Uuid,
    excluded_member_id: Option<Uuid>,
) -> Result<Vec<Uuid>, DbError> {
    // Load-bearing recipient serialization (#6534 · #6564 Acceptance #2): lock active home-channel
    // membership rows first so an uncommitted channel leave, channel demotion, or workspace
    // departure commits before candidate selection evaluates the snapshot.
    let _: Vec<Uuid> = sqlx::query_scalar(
        "SELECT ms.id \
           FROM membership ms \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.left_at IS NULL \
          ORDER BY ms.id ASC \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(home_channel_id)
    .fetch_all(&mut *conn)
    .await?;

    let rows = sqlx::query(
        "SELECT m.id, \
                (m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL) AS is_active_human, \
                wm.role::text AS workspace_role, \
                (ms.id IS NOT NULL) AS in_home_channel, \
                ms.role::text AS home_channel_role \
           FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
           LEFT JOIN membership ms \
             ON ms.workspace_id = m.workspace_id \
            AND ms.channel_id = $2 \
            AND ms.member_id = m.id \
            AND ms.left_at IS NULL \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
            AND (ms.id IS NOT NULL OR wm.role IN ('owner', 'admin')) \
          ORDER BY m.id ASC \
          FOR SHARE OF m",
    )
    .bind(workspace_id)
    .bind(home_channel_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut eligible = BTreeSet::new();
    for row in rows {
        let member_id: Uuid = row.try_get("id")?;
        let is_active_human: bool = row.try_get("is_active_human")?;
        let ws_raw: String = row.try_get("workspace_role")?;
        let in_home_channel: bool = row.try_get("in_home_channel")?;
        let ch_raw: Option<String> = row.try_get("home_channel_role")?;
        let candidate = HandoffRecipientCandidate {
            member_id,
            is_active_human,
            workspace_role: WorkspaceRole::from_db_label(&ws_raw),
            in_home_channel,
            home_channel_role: ch_raw.as_deref().and_then(WorkspaceRole::from_db_label),
        };
        if is_eligible_handoff_recipient_excluding(&candidate, excluded_member_id) {
            eligible.insert(member_id);
        }
    }
    Ok(eligible.into_iter().collect())
}

/// Query candidate recipients for `home_channel_id` excluding `departed_member_id`.
///
/// Not judged by `membership.history_from_seq`, nor is `is_eligible_work_item_assignee_in_tx` (#8071 review
/// r1 L4). Today only leaving a 1:1 writes that floor and no work item lives in a DM. **When a channel
/// member can get a floor** (guests' history, ADR-0219), both must also ask
/// `work_items::TITLE_ABOVE_FLOOR`: the notice carries the item's number.
pub async fn eligible_handoff_recipients_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    home_channel_id: Uuid,
    departed_member_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    eligible_handoff_recipients_excluding_in_tx(
        conn,
        workspace_id,
        home_channel_id,
        Some(departed_member_id),
    )
    .await
}

/// Emit one thin broadcast frame on the recipient's personal channel (`user:read-state#<MEMBER>`).
/// Carries IDs only — never title, body, or channel name.
#[allow(clippy::too_many_arguments)]
async fn emit_handoff_notification_frame_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    handoff_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    home_channel_id: Uuid,
    departure_id: Uuid,
    recipient_member_id: Uuid,
) -> Result<(), DbError> {
    let payload = handoff_notification_broadcast_payload(
        workspace_id,
        handoff_id,
        work_item_id,
        work_item_number,
        home_channel_id,
        departure_id,
        recipient_member_id,
        Utc::now().timestamp_millis(),
    );
    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(recipient_member_id),
    )
    .await?;
    Ok(())
}

/// Ensure the workspace's dedicated non-login system author `member` row exists in the current
/// tenant transaction (#6534 Acceptance #4).
///
/// Uses a deterministic UUIDv5 `id` and unique handle `oort-system-<hex>` with `kind = 'agent'`,
/// `status = 'active'`, and no `agent`, `workspace_membership`, or `membership` row.
pub async fn ensure_handoff_system_author_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Uuid, DbError> {
    let system_member_id = handoff_system_author_member_id(workspace_id);
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member WHERE workspace_id = $1 AND id = $2)",
    )
    .bind(workspace_id)
    .bind(system_member_id)
    .fetch_one(&mut *conn)
    .await?;
    if exists {
        return Ok(system_member_id);
    }

    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("work-item-handoff-system-author:{workspace_id}"))
        .execute(&mut *conn)
        .await?;

    let handle = format!("oort-system-{}", system_member_id.simple());
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4) \
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(system_member_id)
    .bind(workspace_id)
    .bind(HANDOFF_SYSTEM_AUTHOR_DISPLAY_NAME)
    .bind(&handle)
    .execute(&mut *conn)
    .await?;

    Ok(system_member_id)
}

/// Post the single title-free, body-free fallback system notice inside `home_channel_id` when no
/// eligible home-channel manager exists. Authored by the workspace's dedicated system author
/// ([`ensure_handoff_system_author_in_tx`], never the departed member — #6534 Acceptance #4) and
/// guarded by a SAVEPOINT so departure always completes even if the channel lacks a `channel_seq`
/// row.
///
/// Returns `Ok(Some((message_id, newly_posted)))` on success, `Ok(None)` if guarded rollback ran, or if the home takes
/// nothing new (ADR-0241 D6, #8175).
async fn post_no_admin_channel_notice_guarded_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    home_channel_id: Uuid,
    departure_id: Uuid,
) -> Result<Option<(Uuid, bool)>, DbError> {
    let client_msg_id =
        handoff_channel_fallback_client_msg_id(workspace_id, departure_id, home_channel_id);
    let mut sp = conn.begin().await?;
    let sent = match ensure_handoff_system_author_in_tx(&mut sp, workspace_id).await {
        Ok(system_author_id) => {
            send_line_or_skip_in_tx(
                &mut sp,
                workspace_id,
                NewMessage {
                    channel_id: home_channel_id,
                    author_member_id: system_author_id,
                    message_type: MessageType::System,
                    body: Some(HANDOFF_NO_ADMIN_CHANNEL_NOTICE.to_string()),
                    props: json!({
                        "kind": HANDOFF_NOTICE_PROPS_KIND,
                        "departure_id": departure_id.to_string(),
                    }),
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: Some(client_msg_id),
                    run_id: None,
                    hlc_ts: None,
                    hlc_count: None,
                },
                DmWriter::AgentOrServer,
            )
            .await
        }
        Err(error) => Err(error),
    };
    match sent {
        Ok(Some(sent)) => {
            sp.commit().await?;
            Ok(Some((sent.message.id, !sent.deduped)))
        }
        Ok(None) => {
            sp.rollback().await?;
            Ok(None)
        }
        Err(error) => {
            // Load-bearing non-swallowing guard (#6564 Acceptance #3): never swallow retryable
            // deadlock (`40P01`), lock-timeout (`55P03`), or serialization (`40001`) errors inside
            // the savepoint — otherwise the outer departure/demotion commits while silently
            // dropping the no-admin fallback notice.
            if let Some(sqlstate) = retryable_lock_sqlstate(&error) {
                tracing::warn!(
                    workspace_id = %workspace_id,
                    channel_id = %home_channel_id,
                    sqlstate,
                    "work_item_handoff fallback channel notice hit lock/deadlock error; propagating instead of swallowing"
                );
                let _ = sp.rollback().await;
                return Err(error);
            }
            tracing::warn!(
                workspace_id = %workspace_id,
                channel_id = %home_channel_id,
                error = %error,
                "work_item_handoff fallback channel notice skipped inside savepoint so departure completes"
            );
            sp.rollback().await?;
            Ok(None)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn write_handoff_opened_audit(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    departed_member_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    home_channel_id: Uuid,
    handoff_id: Uuid,
    departure_id: Uuid,
    kind: DepartureKind,
    recipient_count: usize,
    fallback_posted: bool,
) -> Result<(), DbError> {
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "work_item.handoff_opened")
            .about(departed_member_id)
            .target("work_item", work_item_id)
            .with_schema(
                "momo.work_item.handoff_opened.v1",
                json!({
                    "handoff_id": handoff_id.to_string(),
                    "number": work_item_number,
                    "home_channel_id": home_channel_id.to_string(),
                    "departure_id": departure_id.to_string(),
                    "departure_kind": kind.as_db_label(),
                    "recipient_count": recipient_count,
                    "fallback_notice_posted": fallback_posted,
                }),
            ),
    )
    .await?;
    Ok(())
}

/// Lock the open (`status = 'pending'`) handoff row for `work_item_id`, if any.
/// Caller must already hold `work_item FOR UPDATE`.
pub async fn lock_pending_handoff_for_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
) -> Result<Option<PendingHandoffRow>, DbError> {
    let row: Option<(Uuid, Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, departure_id, departed_member_id \
           FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending' \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(
        row.map(|(id, departure_id, departed_member_id)| PendingHandoffRow {
            id,
            departure_id,
            departed_member_id,
        }),
    )
}

/// Read the active channel role (`owner` | `admin` | `member` | `guest`) of `member_id` in
/// `channel_id`, or `None` when not an active channel member.
pub async fn active_channel_role_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<Option<WorkspaceRole>, DbError> {
    let raw: Option<String> = sqlx::query_scalar(
        "SELECT ms.role::text \
           FROM membership ms \
           JOIN member m \
             ON m.workspace_id = ms.workspace_id AND m.id = ms.member_id \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(raw.as_deref().and_then(WorkspaceRole::from_db_label))
}

/// Lock a single `member` row `FOR SHARE` so concurrent workspace departure
/// (`UPDATE member SET status = 'deleted'`) serializes with work-item assignment and creation
/// (#6534 Acceptance #1).
///
/// Callers that also take `work_item FOR UPDATE` MUST call this **before** locking `work_item`
/// so every path follows the same `member` -> `work_item` -> `work_item_handoff` lock order as
/// `terminate_workspace_membership_in_tx` + `record_departure_handoffs_in_tx`.
pub async fn lock_member_for_handoff_serialization_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<(), DbError> {
    // Load-bearing serialization (#6534 Acceptance #1): removing `FOR SHARE` lets a concurrent
    // assignment pass against a pre-commit snapshot while departure is uncommitted, leaving an
    // open work item assigned to a deleted member with 0 pending handoffs.
    let _: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM member \
          WHERE workspace_id = $1 AND id = $2 \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(())
}

async fn is_eligible_work_item_assignee_unlocked_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    home_channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    let eligible: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM member m \
             JOIN channel c \
               ON c.workspace_id = m.workspace_id AND c.id = $3 AND c.archived_at IS NULL \
             JOIN membership ms \
               ON ms.workspace_id = m.workspace_id AND ms.member_id = m.id \
              AND ms.channel_id = $3 AND ms.left_at IS NULL \
             JOIN workspace_membership wm \
               ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
              AND wm.role <> 'guest' \
            WHERE m.workspace_id = $1 AND m.id = $2 AND m.kind = 'human' \
              AND m.status = 'active' AND m.deleted_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(home_channel_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(eligible)
}

/// Whether `member_id` is currently an active, non-guest human member of `home_channel_id`
/// (ADR-0222 F1.1 · F1.5 · #6534 Acceptance #1).
///
/// Locks `member(member_id)` `FOR SHARE` before evaluating eligibility on a fresh READ COMMITTED
/// statement snapshot, serializing with concurrent workspace departure.
pub async fn is_eligible_work_item_assignee_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    home_channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    lock_member_for_handoff_serialization_in_tx(conn, workspace_id, member_id).await?;
    is_eligible_work_item_assignee_unlocked_in_tx(conn, workspace_id, home_channel_id, member_id)
        .await
}

/// Load pending handoff summaries for a batch of visible work items (`WorkItemDto.pendingHandoff`).
pub async fn load_pending_handoffs_for_items_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_ids: &[Uuid],
) -> Result<HashMap<Uuid, WorkItemPendingHandoffDto>, DbError> {
    if work_item_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT h.id, h.work_item_id, h.departed_member_id, h.departure_kind, h.created_at, \
                (SELECT count(*) FROM work_item_held_question q \
                  WHERE q.workspace_id = h.workspace_id \
                    AND q.handoff_id = h.id \
                    AND q.status = 'held') AS held_question_count \
           FROM work_item_handoff h \
          WHERE h.workspace_id = $1 \
            AND h.work_item_id = ANY($2::uuid[]) \
            AND h.status = 'pending'",
    )
    .bind(workspace_id)
    .bind(work_item_ids)
    .fetch_all(&mut *conn)
    .await?;

    let mut out = HashMap::with_capacity(rows.len());
    for row in rows {
        let work_item_id: Uuid = row.try_get("work_item_id")?;
        let id: Uuid = row.try_get("id")?;
        let departed_member_id: Uuid = row.try_get("departed_member_id")?;
        let departure_kind: String = row.try_get("departure_kind")?;
        let created_at: DateTime<Utc> = row.try_get("created_at")?;
        let held_question_count: i64 = row.try_get("held_question_count")?;
        out.insert(
            work_item_id,
            WorkItemPendingHandoffDto {
                id: id.to_string(),
                departed_member_id: departed_member_id.to_string(),
                departure_kind,
                held_question_count,
                created_at_ms: epoch_ms(created_at),
            },
        );
    }
    Ok(out)
}

/// Close any pending handoff when the work item itself is closed (`done` or `cancelled`),
/// cancelling any held questions so none are ever sent after close. A question may be held without a
/// pending handoff: its home took nothing new when the item was handed on (ADR-0241 D6, #8175).
pub async fn close_pending_handoff_on_work_item_close_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    resolved_by: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let closed_handoff_id: Option<Uuid> = sqlx::query_scalar(
        "UPDATE work_item_handoff \
            SET status = 'closed', \
                resolved_by_member_id = $3, \
                resolved_at = now(), \
                updated_at = now() \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending' \
          RETURNING id",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .bind(resolved_by)
    .fetch_optional(&mut *conn)
    .await?;

    sqlx::query(
        "UPDATE work_item_held_question \
            SET status = 'cancelled', updated_at = now() \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'held'",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .execute(&mut *conn)
    .await?;
    Ok(closed_handoff_id)
}

/// Close a pending handoff upon manual reassignment and dispatch every held E6 question card
/// once to `new_assignee`, with response deadlines counted from send time (ADR-0222 F1.5).
///
/// Where the home takes nothing new (ADR-0241 D6, #8175) the item is handed on all the same and its questions go on being
/// held, without a card. They go out with the next handoff that finds the home open, or are cancelled with the item.
///
/// Caller holds `work_item FOR UPDATE` and `work_item_handoff FOR UPDATE` inside the same
/// tenant transaction as the `work_item.assignee_member_id` update.
#[allow(clippy::too_many_arguments)]
pub async fn resolve_handoff_and_release_questions_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    handoff_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    home_channel_id: Uuid,
    new_assignee: Uuid,
    resolved_by: Uuid,
    via_token: Option<Uuid>,
) -> Result<ResolvedHandoffReport, DbError> {
    let updated = sqlx::query(
        "UPDATE work_item_handoff \
            SET status = 'reassigned', \
                reassigned_to_member_id = $3, \
                resolved_by_member_id = $4, \
                resolved_at = now(), \
                updated_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND status = 'pending'",
    )
    .bind(workspace_id)
    .bind(handoff_id)
    .bind(new_assignee)
    .bind(resolved_by)
    .execute(&mut *conn)
    .await?;

    if updated.rows_affected() == 0 {
        return Ok(ResolvedHandoffReport {
            handoff_id,
            released_questions: Vec::new(),
        });
    }

    // ADR-0222 F1.5: after closing the handoff, re-verify the new assignee is still an eligible
    // active non-guest human in the home channel before dispatching held questions.
    let still_eligible =
        is_eligible_work_item_assignee_in_tx(conn, workspace_id, home_channel_id, new_assignee)
            .await?;

    let mut released_questions = Vec::new();
    if still_eligible {
        let held_rows = sqlx::query(
            "SELECT id, run_id, channel_id, requested_by, question_text, payload, \
                    response_ttl_seconds \
               FROM work_item_held_question \
              WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'held' \
              ORDER BY created_at ASC, id ASC \
              FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(work_item_id)
        .fetch_all(&mut *conn)
        .await?;
        let shut = !held_rows.is_empty()
            && takes_no_question_in_tx(conn, workspace_id, home_channel_id).await?;
        let held_rows = if shut { Vec::new() } else { held_rows };

        for row in held_rows {
            let held_id: Uuid = row.try_get("id")?;
            let run_id: Uuid = row.try_get("run_id")?;
            let channel_id: Uuid = row.try_get("channel_id")?;
            let requested_by: Uuid = row.try_get("requested_by")?;
            let question_text: String = row.try_get("question_text")?;
            let extra_payload: Value = row.try_get("payload")?;
            let ttl_seconds: i32 = row.try_get("response_ttl_seconds")?;

            let sent = send_question_card_in_tx(
                conn,
                workspace_id,
                work_item_id,
                work_item_number,
                channel_id,
                run_id,
                requested_by,
                new_assignee,
                &question_text,
                &extra_payload,
                ttl_seconds,
                Some(held_id),
                held_question_card_client_msg_id(workspace_id, held_id),
            )
            .await?;

            sqlx::query(
                "UPDATE work_item_held_question \
                    SET status = 'sent', \
                        recipient_member_id = $3, \
                        approval_id = $4, \
                        request_message_id = $5, \
                        sent_at = $6, \
                        expires_at = $7, \
                        updated_at = now() \
                  WHERE workspace_id = $1 AND id = $2 AND status = 'held'",
            )
            .bind(workspace_id)
            .bind(held_id)
            .bind(new_assignee)
            .bind(sent.approval_id)
            .bind(sent.request_message_id)
            .bind(sent.sent_at)
            .bind(sent.expires_at)
            .execute(&mut *conn)
            .await?;

            released_questions.push(sent);
        }
    }

    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "work_item.handoff_reassigned")
            .by(resolved_by)
            .about(new_assignee)
            .via_token(via_token)
            .target("work_item", work_item_id)
            .with_schema(
                "momo.work_item.handoff_reassigned.v1",
                json!({
                    "handoff_id": handoff_id.to_string(),
                    "number": work_item_number,
                    "home_channel_id": home_channel_id.to_string(),
                    "released_question_count": released_questions.len(),
                }),
            ),
    )
    .await?;

    Ok(ResolvedHandoffReport {
        handoff_id,
        released_questions,
    })
}

/// Submit a new E6 question card for a work item (ADR-0222 F1.5).
///
/// * If the work item has a `pending` departure handoff, the question is held in
///   `work_item_held_question` with 0 approvals and 0 messages sent.
/// * Otherwise, it is dispatched immediately to the current eligible assignee.
///
/// # Security preconditions (required before wiring to any HTTP route or agent tool — #6534)
///
/// This function is a transaction-layer helper with **no production caller** (guarded by the
/// static test `submit_work_item_question_has_no_unwired_production_callers` in
/// `tests/work_item_handoff_pg.rs`). It trusts `input.requested_by` and `input.run_id` as given
/// and performs **no caller authorization**.
///
/// Any future route or agent tool that wires this function MUST verify all of the following inside
/// the same tenant transaction before calling it, obtain a separate security review, and replace
/// the static unwired-caller test with positive and negative authorization tests:
///
/// 1. **Caller identity bound to `run_id`:** verify that the authenticated caller is the active
///    agent (with a valid lease / running execution) or authorized requester of `input.run_id` in
///    `workspace_id`, and derive `input.requested_by` from the verified caller/run rather than
///    trusting unverified request input.
/// 2. **Run–work-item binding and home-channel access:** verify that `input.run_id` belongs to
///    `input.work_item_id` and that the caller has current active access to the work item's
///    non-archived `home_channel_id` (same channel boundary as work-item reads/writes).
/// 3. **Channel-wide visibility of question text:** `question_text` is posted as an
///    `approval_request` message visible to every member of `home_channel_id`; callers must not
///    place private data from outside that channel's audience into `question_text`.
pub async fn submit_work_item_question_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewWorkItemQuestion,
) -> Result<Result<WorkItemQuestionSubmission, WorkItemQuestionRejected>, DbError> {
    let question_text = match checked_text_no_cf(
        &input.question_text,
        QUESTION_TEXT_MAX_CHARS,
        "bad question",
    ) {
        Ok(text) => text,
        Err(_) => return Ok(Err(WorkItemQuestionRejected::InvalidQuestionText)),
    };
    if !(MIN_QUESTION_RESPONSE_TTL_SECONDS..=MAX_QUESTION_RESPONSE_TTL_SECONDS)
        .contains(&input.response_ttl_seconds)
    {
        return Ok(Err(WorkItemQuestionRejected::InvalidTtl));
    }
    let idempotency_key = input.idempotency_key.trim();
    if idempotency_key.is_empty() || idempotency_key.chars().count() > 128 {
        return Ok(Err(WorkItemQuestionRejected::InvalidIdempotencyKey));
    }

    // Preserve global lock ordering (`member` -> `work_item` -> `work_item_handoff`) AND guarantee
    // that the locked assignee equals the assignee read under `work_item FOR UPDATE` (#6564
    // Acceptance #4). Each attempt runs inside a SAVEPOINT: if a concurrent reassignment changed
    // `assignee_member_id` between peek and `work_item FOR UPDATE`, rolling back the savepoint
    // releases both locks cleanly and the loop retries with the newly observed assignee locked
    // first. Releasing the savepoint (`sp.commit()`) hands both locks to the outer transaction.
    let mut target_assignee: Option<Uuid> = None;
    let mut locked_item: Option<(i64, Uuid, String, Uuid)> = None;
    for _attempt in 0..MAX_QUESTION_ASSIGNEE_LOCK_ATTEMPTS {
        let mut sp = conn.begin().await?;
        let candidate = match target_assignee {
            Some(id) => id,
            None => {
                let peeked: Option<Uuid> = sqlx::query_scalar(
                    "SELECT assignee_member_id FROM work_item WHERE workspace_id = $1 AND id = $2",
                )
                .bind(workspace_id)
                .bind(input.work_item_id)
                .fetch_optional(&mut *sp)
                .await?;
                match peeked {
                    Some(id) => id,
                    None => {
                        sp.rollback().await?;
                        return Ok(Err(WorkItemQuestionRejected::WorkItemNotFound));
                    }
                }
            }
        };

        lock_member_for_handoff_serialization_in_tx(&mut sp, workspace_id, candidate).await?;

        let item: Option<(i64, Uuid, String, Uuid)> = sqlx::query_as(
            // A question is posted in the home channel; an item of a project has none (ADR-0236 D1).
            "SELECT number, home_channel_id, state, assignee_member_id \
               FROM work_item \
              WHERE workspace_id = $1 AND id = $2 AND home_channel_id IS NOT NULL \
              FOR NO KEY UPDATE",
        )
        .bind(workspace_id)
        .bind(input.work_item_id)
        .fetch_optional(&mut *sp)
        .await?;
        let Some((work_item_number, home_channel_id, state, assignee_member_id)) = item else {
            sp.rollback().await?;
            return Ok(Err(WorkItemQuestionRejected::WorkItemNotFound));
        };

        if assignee_member_id == candidate {
            sp.commit().await?;
            locked_item = Some((work_item_number, home_channel_id, state, assignee_member_id));
            break;
        }

        sp.rollback().await?;
        target_assignee = Some(assignee_member_id);
    }

    let Some((work_item_number, home_channel_id, state, assignee_member_id)) = locked_item else {
        return Ok(Err(WorkItemQuestionRejected::AssigneeChangedConcurrently));
    };
    if state != "open" {
        return Ok(Err(WorkItemQuestionRejected::WorkItemClosed));
    }

    if let Some(pending) =
        lock_pending_handoff_for_item_in_tx(conn, workspace_id, input.work_item_id).await?
    {
        // Sanitize extra_payload: never allow executable `action` object inside held question payload.
        let sanitized_extra = match input.extra_payload.get("options") {
            Some(options) if options.is_array() => json!({ "options": options }),
            _ => json!({}),
        };
        let inserted: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO work_item_held_question \
               (workspace_id, work_item_id, handoff_id, run_id, channel_id, requested_by, \
                question_text, payload, response_ttl_seconds, status, idempotency_key) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'held', $10) \
             ON CONFLICT (workspace_id, work_item_id, idempotency_key) DO NOTHING \
             RETURNING id",
        )
        .bind(workspace_id)
        .bind(input.work_item_id)
        .bind(pending.id)
        .bind(input.run_id)
        .bind(home_channel_id)
        .bind(input.requested_by)
        .bind(&question_text)
        .bind(&sanitized_extra)
        .bind(input.response_ttl_seconds)
        .bind(idempotency_key)
        .fetch_optional(&mut *conn)
        .await?;

        let (held_question_id, deduped) = match inserted {
            Some(id) => (id, false),
            None => {
                let existing_id: Uuid = sqlx::query_scalar(
                    "SELECT id FROM work_item_held_question \
                      WHERE workspace_id = $1 AND work_item_id = $2 AND idempotency_key = $3",
                )
                .bind(workspace_id)
                .bind(input.work_item_id)
                .bind(idempotency_key)
                .fetch_one(&mut *conn)
                .await?;
                (existing_id, true)
            }
        };

        return Ok(Ok(WorkItemQuestionSubmission::Held {
            held_question_id,
            handoff_id: pending.id,
            deduped,
        }));
    }

    // `member(assignee_member_id) FOR SHARE` is already held from the converged re-lock loop above,
    // so evaluating eligibility here reads a post-commit snapshot serialized with departure.
    let assignee_eligible = is_eligible_work_item_assignee_unlocked_in_tx(
        conn,
        workspace_id,
        home_channel_id,
        assignee_member_id,
    )
    .await?;
    if !assignee_eligible {
        return Ok(Err(WorkItemQuestionRejected::AssigneeIneligible));
    }

    if takes_no_question_in_tx(conn, workspace_id, home_channel_id).await? {
        return Ok(Err(WorkItemQuestionRejected::HomeTakesNothingNew));
    }

    let sent = send_question_card_in_tx(
        conn,
        workspace_id,
        input.work_item_id,
        work_item_number,
        home_channel_id,
        input.run_id,
        input.requested_by,
        assignee_member_id,
        &question_text,
        &input.extra_payload,
        input.response_ttl_seconds,
        None,
        direct_question_card_client_msg_id(workspace_id, input.work_item_id, idempotency_key),
    )
    .await?;

    Ok(Ok(WorkItemQuestionSubmission::Sent(sent)))
}

/// A question is a card, and a card is something new (ADR-0241 D6, #8175). Asked before its approval is written.
async fn takes_no_question_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    home_channel_id: Uuid,
) -> Result<bool, DbError> {
    let by = DmWriter::AgentOrServer;
    momo_messaging::dm_unavailable_before_a_line_in_tx(conn, workspace_id, home_channel_id, by)
        .await
}

#[allow(clippy::too_many_arguments)]
async fn send_question_card_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    home_channel_id: Uuid,
    run_id: Uuid,
    requested_by: Uuid,
    recipient_member_id: Uuid,
    question_text: &str,
    extra_payload: &Value,
    response_ttl_seconds: i32,
    held_question_id: Option<Uuid>,
    client_msg_id: Uuid,
) -> Result<SentWorkItemQuestion, DbError> {
    // Count the response deadline strictly from the instant the card is sent to the new assignee
    // using the database clock (`clock_timestamp()`), never from when the question was held.
    let sent_at: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut *conn)
        .await?;
    let expires_at = sent_at + Duration::seconds(i64::from(response_ttl_seconds));

    let payload = question_card_approval_payload(
        work_item_id,
        work_item_number,
        recipient_member_id,
        question_text,
        held_question_id,
        extra_payload,
    );

    let approval_id = create_pending_approval_in_tx(
        conn,
        workspace_id,
        NewApproval {
            run_id,
            channel_id: home_channel_id,
            requested_by,
            action_type: ACTION_TYPE_QUESTION.to_string(),
            payload: payload.clone(),
            expires_at,
        },
    )
    .await?;

    let sent_msg = send_message_in_tx(
        conn,
        workspace_id,
        NewMessage {
            channel_id: home_channel_id,
            author_member_id: requested_by,
            message_type: MessageType::ApprovalRequest,
            body: Some(question_text.to_string()),
            props: json!({
                "approval_id": approval_id.to_string(),
                "action_type": ACTION_TYPE_QUESTION,
                "origin": WORK_ITEM_QUESTION_ORIGIN,
                "work_item_id": work_item_id.to_string(),
                "work_item_number": work_item_number,
                "recipient_member_id": recipient_member_id.to_string(),
                "status": "pending",
                "expires_at_ms": epoch_ms(expires_at),
            }),
            root_id: None,
            reply_to_id: None,
            client_msg_id: Some(client_msg_id),
            run_id: Some(run_id),
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;

    attach_request_message_in_tx(conn, workspace_id, approval_id, sent_msg.message.id).await?;

    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "work_item.question_sent")
            .by(requested_by)
            .about(recipient_member_id)
            .target("approval", approval_id)
            .run(run_id)
            .with_schema(
                "momo.work_item.question_sent.v1",
                json!({
                    "work_item_id": work_item_id.to_string(),
                    "number": work_item_number,
                    "home_channel_id": home_channel_id.to_string(),
                    "held_question_id": held_question_id.map(|id| id.to_string()),
                    "sent_at_ms": epoch_ms(sent_at),
                    "expires_at_ms": epoch_ms(expires_at),
                }),
            ),
    )
    .await?;

    Ok(SentWorkItemQuestion {
        held_question_id,
        approval_id,
        request_message_id: sent_msg.message.id,
        recipient_member_id,
        sent_at,
        expires_at,
    })
}

fn parse_handoff_status_filter(raw: Option<&str>) -> Result<Option<&'static str>, ApiError> {
    match raw {
        None | Some("pending") => Ok(Some("pending")),
        Some("all") => Ok(None),
        Some(_) => Err(ApiError::bad_request("status must be pending or all")),
    }
}

fn parse_optional_channel_id(raw: Option<&str>) -> Result<Option<Uuid>, ApiError> {
    raw.map(|value| Uuid::parse_str(value).map_err(|_| ApiError::bad_request("invalid channelId")))
        .transpose()
}

fn parse_limit(raw: Option<&str>) -> Result<i64, ApiError> {
    match raw {
        None => Ok(DEFAULT_PAGE),
        Some(value) => value
            .parse::<i64>()
            .ok()
            .filter(|n| (1..=MAX_PAGE).contains(n))
            .ok_or_else(|| ApiError::bad_request("limit must be 1...100")),
    }
}

/// `GET /v1/workspaces/{ws}/work-item-handoffs` — list visible work-item handoffs.
///
/// Full person app session only. Re-verifies current active membership in each non-archived home
/// channel on every read (ADR-0222 F1.3 · Acceptance #6) and works even while the dispatch switch
/// is turned off so pre-existing handoffs remain readable (Acceptance #9).
///
/// The row names the item's title, so it is shown only while the item still lives in the channel the
/// handoff was opened in: an item that moved to a project is that project's people's to see, and its old
/// handoffs are in no list and no count (ADR-0236 「데이터 계약」, #8191).
pub async fn list_handoffs(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    query: Result<Query<WorkItemHandoffListQuery>, QueryRejection>,
) -> Result<Json<WorkItemHandoffListResponse>, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let Query(query) = query.map_err(|_| ApiError::bad_request("invalid query"))?;
    let channel_id = parse_optional_channel_id(query.channel_id.as_deref())?;
    let status_filter = parse_handoff_status_filter(query.status.as_deref())?;
    let limit = parse_limit(query.limit.as_deref())?;
    let viewer = principal.member_id;

    let handoffs = settle_work_item_db(
        "work_item_handoffs.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let ws_role = active_workspace_role(conn, workspace_id, viewer).await?;
                let rows = sqlx::query(&format!(
                    "SELECT h.id, h.work_item_id, w.number, h.home_channel_id, w.title, \
                            w.state AS work_item_state, w.assignee_member_id, \
                            h.departed_member_id, h.departure_kind, h.status, \
                            h.reassigned_to_member_id, h.resolved_by_member_id, h.resolved_at, \
                            h.created_at, ms.role::text AS viewer_channel_role, \
                            (SELECT count(*) FROM work_item_held_question q \
                              WHERE q.workspace_id = h.workspace_id \
                                AND q.handoff_id = h.id \
                                AND q.status = 'held') AS held_question_count \
                       FROM work_item_handoff h \
                       JOIN work_item w \
                         ON w.workspace_id = h.workspace_id AND w.id = h.work_item_id \
                        AND w.home_channel_id = h.home_channel_id \
                       JOIN channel c \
                         ON c.workspace_id = h.workspace_id AND c.id = h.home_channel_id \
                        AND c.archived_at IS NULL \
                       JOIN membership ms \
                         ON ms.workspace_id = h.workspace_id AND ms.channel_id = h.home_channel_id \
                        AND ms.member_id = $2 AND ms.left_at IS NULL \
                       JOIN member v \
                         ON v.workspace_id = h.workspace_id AND v.id = ms.member_id \
                        AND v.status = 'active' AND v.deleted_at IS NULL \
                      WHERE h.workspace_id = $1 \
                        AND {TITLE_ABOVE_FLOOR} \
                        AND ($3::uuid IS NULL OR h.home_channel_id = $3) \
                        AND ($4::text IS NULL OR h.status = $4) \
                      ORDER BY h.created_at DESC, h.id DESC \
                      LIMIT $5",
                ))
                .bind(workspace_id)
                .bind(viewer)
                .bind(channel_id)
                .bind(status_filter)
                .bind(limit)
                .fetch_all(&mut *conn)
                .await?;

                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    let id: Uuid = row.try_get("id")?;
                    let work_item_id: Uuid = row.try_get("work_item_id")?;
                    let work_item_number: i64 = row.try_get("number")?;
                    let home_channel_id: Uuid = row.try_get("home_channel_id")?;
                    let title: String = row.try_get("title")?;
                    let work_item_state: String = row.try_get("work_item_state")?;
                    let assignee_member_id: Uuid = row.try_get("assignee_member_id")?;
                    let departed_member_id: Uuid = row.try_get("departed_member_id")?;
                    let departure_kind: String = row.try_get("departure_kind")?;
                    let status: String = row.try_get("status")?;
                    let reassigned_to_member_id: Option<Uuid> =
                        row.try_get("reassigned_to_member_id")?;
                    let resolved_by_member_id: Option<Uuid> =
                        row.try_get("resolved_by_member_id")?;
                    let resolved_at: Option<DateTime<Utc>> = row.try_get("resolved_at")?;
                    let created_at: DateTime<Utc> = row.try_get("created_at")?;
                    let viewer_channel_role_raw: String = row.try_get("viewer_channel_role")?;
                    let held_question_count: i64 = row.try_get("held_question_count")?;
                    let viewer_channel_role =
                        WorkspaceRole::from_db_label(&viewer_channel_role_raw);
                    let item_is_open = work_item_state == "open";
                    let has_pending = status == "pending";
                    let can_reassign = item_is_open
                        && may_reassign_work_item(
                            ws_role,
                            viewer_channel_role,
                            viewer == assignee_member_id,
                            item_is_open,
                            has_pending,
                        );
                    out.push(WorkItemHandoffDto {
                        id: id.to_string(),
                        work_item_id: work_item_id.to_string(),
                        work_item_number,
                        home_channel_id: home_channel_id.to_string(),
                        title,
                        work_item_state,
                        departed_member_id: departed_member_id.to_string(),
                        departure_kind,
                        status,
                        reassigned_to_member_id: reassigned_to_member_id.map(|id| id.to_string()),
                        resolved_by_member_id: resolved_by_member_id.map(|id| id.to_string()),
                        resolved_at_ms: resolved_at.map(epoch_ms),
                        held_question_count,
                        can_reassign,
                        created_at_ms: epoch_ms(created_at),
                    });
                }
                Ok(Ok(out))
            })
        })
        .await,
    )?;

    Ok(Json(WorkItemHandoffListResponse { handoffs }))
}

/// `GET /v1/workspaces/{ws}/work-item-handoffs/notifications` — list the caller's own individual
/// home-channel manager notifications.
///
/// Full person app session only. Re-verifies active membership in the non-archived home channel
/// on every read (ADR-0222 F1.3 · F1.4 · Acceptance #3 · #6): if a recipient loses membership in
/// `home_channel_id` after being notified, that item disappears with 0 bytes of title exposed. So does an
/// item that no longer lives in that channel (see [`list_handoffs`]).
pub async fn list_notifications(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    query: Result<Query<WorkItemHandoffNotificationQuery>, QueryRejection>,
) -> Result<Json<WorkItemHandoffNotificationListResponse>, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let Query(query) = query.map_err(|_| ApiError::bad_request("invalid query"))?;
    let channel_id = parse_optional_channel_id(query.channel_id.as_deref())?;
    let status_filter = parse_handoff_status_filter(query.status.as_deref())?;
    let limit = parse_limit(query.limit.as_deref())?;
    let viewer = principal.member_id;

    let notifications = settle_work_item_db(
        "work_item_handoffs.list_notifications",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let ws_role = active_workspace_role(conn, workspace_id, viewer).await?;
                let rows = sqlx::query(&format!(
                    "SELECT n.id, n.handoff_id, n.work_item_id, w.number, n.home_channel_id, \
                            w.title, w.state AS work_item_state, w.assignee_member_id, \
                            h.departed_member_id, h.departure_kind, h.status AS handoff_status, \
                            n.created_at, n.read_at, ms.role::text AS viewer_channel_role, \
                            (SELECT count(*) FROM work_item_held_question q \
                              WHERE q.workspace_id = h.workspace_id \
                                AND q.handoff_id = h.id \
                                AND q.status = 'held') AS held_question_count \
                       FROM work_item_handoff_notification n \
                       JOIN work_item_handoff h \
                         ON h.workspace_id = n.workspace_id AND h.id = n.handoff_id \
                       JOIN work_item w \
                         ON w.workspace_id = n.workspace_id AND w.id = n.work_item_id \
                        AND w.home_channel_id = n.home_channel_id \
                       JOIN channel c \
                         ON c.workspace_id = n.workspace_id AND c.id = n.home_channel_id \
                        AND c.archived_at IS NULL \
                       JOIN membership ms \
                         ON ms.workspace_id = n.workspace_id AND ms.channel_id = n.home_channel_id \
                        AND ms.member_id = $2 AND ms.left_at IS NULL \
                       JOIN member v \
                         ON v.workspace_id = n.workspace_id AND v.id = ms.member_id \
                        AND v.status = 'active' AND v.deleted_at IS NULL \
                      WHERE n.workspace_id = $1 \
                        AND {TITLE_ABOVE_FLOOR} \
                        AND n.recipient_member_id = $2 \
                        AND ($3::uuid IS NULL OR n.home_channel_id = $3) \
                        AND ($4::text IS NULL OR h.status = $4) \
                      ORDER BY n.created_at DESC, n.id DESC \
                      LIMIT $5",
                ))
                .bind(workspace_id)
                .bind(viewer)
                .bind(channel_id)
                .bind(status_filter)
                .bind(limit)
                .fetch_all(&mut *conn)
                .await?;

                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    let id: Uuid = row.try_get("id")?;
                    let handoff_id: Uuid = row.try_get("handoff_id")?;
                    let work_item_id: Uuid = row.try_get("work_item_id")?;
                    let work_item_number: i64 = row.try_get("number")?;
                    let home_channel_id: Uuid = row.try_get("home_channel_id")?;
                    let title: String = row.try_get("title")?;
                    let work_item_state: String = row.try_get("work_item_state")?;
                    let assignee_member_id: Uuid = row.try_get("assignee_member_id")?;
                    let departed_member_id: Uuid = row.try_get("departed_member_id")?;
                    let departure_kind: String = row.try_get("departure_kind")?;
                    let handoff_status: String = row.try_get("handoff_status")?;
                    let created_at: DateTime<Utc> = row.try_get("created_at")?;
                    let read_at: Option<DateTime<Utc>> = row.try_get("read_at")?;
                    let viewer_channel_role_raw: String = row.try_get("viewer_channel_role")?;
                    let held_question_count: i64 = row.try_get("held_question_count")?;
                    let viewer_channel_role =
                        WorkspaceRole::from_db_label(&viewer_channel_role_raw);
                    let item_is_open = work_item_state == "open";
                    let has_pending = handoff_status == "pending";
                    let can_reassign = item_is_open
                        && may_reassign_work_item(
                            ws_role,
                            viewer_channel_role,
                            viewer == assignee_member_id,
                            item_is_open,
                            has_pending,
                        );
                    out.push(WorkItemHandoffNotificationDto {
                        id: id.to_string(),
                        handoff_id: handoff_id.to_string(),
                        work_item_id: work_item_id.to_string(),
                        work_item_number,
                        home_channel_id: home_channel_id.to_string(),
                        title,
                        departed_member_id: departed_member_id.to_string(),
                        departure_kind,
                        handoff_status,
                        held_question_count,
                        can_reassign,
                        created_at_ms: epoch_ms(created_at),
                        read_at_ms: read_at.map(epoch_ms),
                    });
                }
                Ok(Ok(out))
            })
        })
        .await,
    )?;

    Ok(Json(WorkItemHandoffNotificationListResponse {
        notifications,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_workspace_leave_and_removal_trigger_handoff() {
        assert!(should_trigger_work_item_handoff(
            MembershipTransitionKind::WorkspaceLeft
        ));
        assert!(should_trigger_work_item_handoff(
            MembershipTransitionKind::WorkspaceRemoved
        ));
        assert!(!should_trigger_work_item_handoff(
            MembershipTransitionKind::ChannelLeft
        ));
        assert!(!should_trigger_work_item_handoff(
            MembershipTransitionKind::MemberSuspended
        ));
        assert!(!should_trigger_work_item_handoff(
            MembershipTransitionKind::RoleChangedToGuest
        ));
    }

    /// Acceptance #3 (sabotage pin): dropping `if !candidate.in_home_channel { return false; }`
    /// turns this test red because a workspace owner/admin outside the home channel would receive
    /// a handoff notification.
    #[test]
    fn channel_outside_workspace_admin_gets_zero_notifications_while_in_channel_managers_qualify() {
        let departed = Uuid::from_u128(1);
        let in_ch_channel_admin = HandoffRecipientCandidate {
            member_id: Uuid::from_u128(2),
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Member),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Admin),
        };
        let in_ch_workspace_admin = HandoffRecipientCandidate {
            member_id: Uuid::from_u128(3),
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Admin),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Member),
        };
        let in_ch_workspace_owner = HandoffRecipientCandidate {
            member_id: Uuid::from_u128(4),
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Owner),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Member),
        };
        let outside_workspace_admin = HandoffRecipientCandidate {
            member_id: Uuid::from_u128(5),
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Admin),
            in_home_channel: false,
            home_channel_role: None,
        };
        let outside_workspace_owner = HandoffRecipientCandidate {
            member_id: Uuid::from_u128(6),
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Owner),
            in_home_channel: false,
            home_channel_role: None,
        };
        let in_ch_plain_member = HandoffRecipientCandidate {
            member_id: Uuid::from_u128(7),
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Member),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Member),
        };
        let in_ch_guest_with_channel_admin = HandoffRecipientCandidate {
            member_id: Uuid::from_u128(8),
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Guest),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Admin),
        };
        let departed_self = HandoffRecipientCandidate {
            member_id: departed,
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Admin),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Admin),
        };
        let suspended_admin = HandoffRecipientCandidate {
            member_id: Uuid::from_u128(9),
            is_active_human: false,
            workspace_role: Some(WorkspaceRole::Admin),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Admin),
        };

        // Positive controls: managers inside the home channel qualify.
        assert!(is_eligible_handoff_recipient(
            &in_ch_channel_admin,
            departed
        ));
        assert!(is_eligible_handoff_recipient(
            &in_ch_workspace_admin,
            departed
        ));
        assert!(is_eligible_handoff_recipient(
            &in_ch_workspace_owner,
            departed
        ));

        // Negative controls: outside workspace admins/owners, plain members, guests, self, inactive.
        assert!(!is_eligible_handoff_recipient(
            &outside_workspace_admin,
            departed
        ));
        assert!(!is_eligible_handoff_recipient(
            &outside_workspace_owner,
            departed
        ));
        assert!(!is_eligible_handoff_recipient(
            &in_ch_plain_member,
            departed
        ));
        assert!(!is_eligible_handoff_recipient(
            &in_ch_guest_with_channel_admin,
            departed
        ));
        assert!(!is_eligible_handoff_recipient(&departed_self, departed));
        assert!(!is_eligible_handoff_recipient(&suspended_admin, departed));
    }

    /// ADR-0229 R61 · R71 permission matrix for work-item reassignment.
    #[test]
    fn r61_and_r71_reassignment_matrix_is_exact() {
        // R71 positive: channel admin (workspace member) MAY reassign an open item with pending handoff.
        assert!(may_reassign_work_item(
            Some(WorkspaceRole::Member),
            Some(WorkspaceRole::Admin),
            false,
            true,
            true
        ));
        assert!(may_reassign_work_item(
            Some(WorkspaceRole::Member),
            Some(WorkspaceRole::Owner),
            false,
            true,
            true
        ));

        // R61 negative: channel admin MAY NOT reassign another person's item when NO pending handoff.
        assert!(!may_reassign_work_item(
            Some(WorkspaceRole::Member),
            Some(WorkspaceRole::Admin),
            false,
            true,
            false
        ));

        // R71 negative: channel admin MAY NOT reassign a closed item even if a handoff flag were true.
        assert!(!may_reassign_work_item(
            Some(WorkspaceRole::Member),
            Some(WorkspaceRole::Admin),
            false,
            false,
            true
        ));

        // R61/R71 negative: plain member cannot reassign even during pending handoff.
        assert!(!may_reassign_work_item(
            Some(WorkspaceRole::Member),
            Some(WorkspaceRole::Member),
            false,
            true,
            true
        ));

        // R61/R71 negative: guest cannot reassign even if they are current assignee or channel admin.
        assert!(!may_reassign_work_item(
            Some(WorkspaceRole::Guest),
            Some(WorkspaceRole::Admin),
            true,
            true,
            true
        ));

        // R61 positive: workspace admin/owner and active non-guest current assignee.
        assert!(may_reassign_work_item(
            Some(WorkspaceRole::Admin),
            Some(WorkspaceRole::Member),
            false,
            true,
            false
        ));
        assert!(may_reassign_work_item(
            Some(WorkspaceRole::Member),
            Some(WorkspaceRole::Member),
            true,
            true,
            false
        ));
        assert!(!may_reassign_work_item(
            None,
            Some(WorkspaceRole::Admin),
            true,
            true,
            true
        ));
    }

    #[test]
    fn handoff_notification_frame_and_channel_notice_carry_zero_title_or_body_text() {
        let ws = Uuid::from_u128(10);
        let handoff = Uuid::from_u128(11);
        let item = Uuid::from_u128(12);
        let ch = Uuid::from_u128(13);
        let dep = Uuid::from_u128(14);
        let rcpt = Uuid::from_u128(15);

        let frame = handoff_notification_broadcast_payload(ws, handoff, item, 7, ch, dep, rcpt, 42);
        let serialized = frame.to_string();
        assert_eq!(frame["channel"], read_state_channel(rcpt));
        assert_eq!(frame["data"]["type"], WORK_ITEM_HANDOFF_NOTIFIED_EVENT);
        assert!(frame["data"]["payload"].get("title").is_none());
        assert!(frame["data"]["payload"].get("body").is_none());
        assert!(frame["data"]["payload"].get("channel_name").is_none());
        assert!(!serialized.contains("title"));
        assert!(!serialized.contains("channel_name"));

        assert_eq!(
            HANDOFF_NO_ADMIN_CHANNEL_NOTICE,
            "담당자가 떠난 일감이 있어요"
        );
    }

    #[test]
    fn question_card_payload_pins_recipient_and_carries_no_executable_action() {
        let item = Uuid::from_u128(20);
        let recipient = Uuid::from_u128(21);
        let held = Uuid::from_u128(22);
        let payload = question_card_approval_payload(
            item,
            3,
            recipient,
            "어느 안으로 진행할까요?",
            Some(held),
            &json!({
                "options": ["A안", "B안"],
                "action": { "id": "channel.create", "args": {} }
            }),
        );
        assert_eq!(momo_agent::pinned_target_member(&payload), Some(recipient));
        assert!(
            payload["action"].get("id").is_none(),
            "question card must never carry an executable action id: {payload}"
        );
        assert!(
            payload["action"].get("args").is_none(),
            "question card must never carry executable action args: {payload}"
        );
        assert_eq!(payload["options"], json!(["A안", "B안"]));
    }

    #[test]
    fn deterministic_client_msg_ids_are_stable_and_distinct() {
        let ws = Uuid::from_u128(100);
        let dep = Uuid::from_u128(101);
        let ch_a = Uuid::from_u128(102);
        let ch_b = Uuid::from_u128(103);

        let id1 = handoff_channel_fallback_client_msg_id(ws, dep, ch_a);
        let id2 = handoff_channel_fallback_client_msg_id(ws, dep, ch_a);
        let id_other_ch = handoff_channel_fallback_client_msg_id(ws, dep, ch_b);
        assert_eq!(id1, id2);
        assert_ne!(id1, id_other_ch);

        let q1 = held_question_card_client_msg_id(ws, ch_a);
        let q2 = held_question_card_client_msg_id(ws, ch_a);
        assert_eq!(q1, q2);
        assert_ne!(q1, id1);
    }

    #[test]
    fn system_author_id_is_deterministic_per_workspace_and_distinct_across_workspaces() {
        let ws_a = Uuid::from_u128(200);
        let ws_b = Uuid::from_u128(201);

        let sys_a1 = handoff_system_author_member_id(ws_a);
        let sys_a2 = handoff_system_author_member_id(ws_a);
        let sys_b = handoff_system_author_member_id(ws_b);

        assert_eq!(sys_a1, sys_a2);
        assert_ne!(sys_a1, sys_b);
        assert_ne!(sys_a1, ws_a);
        assert_eq!(sys_a1.get_version_num(), 5);
        assert_eq!(HANDOFF_SYSTEM_AUTHOR_DISPLAY_NAME, "System");
    }

    #[test]
    fn eligibility_without_exclusion_keeps_dual_role_manager_and_rejects_guest_demotion() {
        let member_id = Uuid::from_u128(300);

        // Positive control 1: channel role demoted to member, still a workspace admin in the channel.
        let still_ws_admin = HandoffRecipientCandidate {
            member_id,
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Admin),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Member),
        };
        assert!(is_eligible_handoff_recipient_excluding(
            &still_ws_admin,
            None
        ));

        // Positive control 2: workspace role demoted to member, still a channel admin in the channel.
        let still_ch_admin = HandoffRecipientCandidate {
            member_id,
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Member),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Admin),
        };
        assert!(is_eligible_handoff_recipient_excluding(
            &still_ch_admin,
            None
        ));

        // Negative control 1: workspace role demoted to guest disqualifies even a channel admin.
        let demoted_to_guest = HandoffRecipientCandidate {
            member_id,
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Guest),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Admin),
        };
        assert!(!is_eligible_handoff_recipient_excluding(
            &demoted_to_guest,
            None
        ));

        // Negative control 2: left the home channel -> ineligible even if workspace admin.
        let left_channel = HandoffRecipientCandidate {
            member_id,
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Admin),
            in_home_channel: false,
            home_channel_role: None,
        };
        assert!(!is_eligible_handoff_recipient_excluding(
            &left_channel,
            None
        ));

        // Negative control 3: plain member in both scopes -> ineligible.
        let demoted_plain = HandoffRecipientCandidate {
            member_id,
            is_active_human: true,
            workspace_role: Some(WorkspaceRole::Member),
            in_home_channel: true,
            home_channel_role: Some(WorkspaceRole::Member),
        };
        assert!(!is_eligible_handoff_recipient_excluding(
            &demoted_plain,
            None
        ));
    }

    #[derive(Debug)]
    struct FakeSqlstate(&'static str);

    impl std::fmt::Display for FakeSqlstate {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(
                f,
                "simulated postgres error on work_item_handoff ({})",
                self.0
            )
        }
    }

    impl std::error::Error for FakeSqlstate {}

    impl sqlx::error::DatabaseError for FakeSqlstate {
        fn message(&self) -> &str {
            "simulated postgres lock/deadlock error"
        }
        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(std::borrow::Cow::Borrowed(self.0))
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
            sqlx::error::ErrorKind::Other
        }
    }

    /// #6564 Acceptance #3: deadlock (`40P01`), lock wait failure (`55P03`), and serialization
    /// failure (`40001`) map to retryable `409 Conflict` with `Retry-After` and closed code,
    /// while unrelated DB errors stay opaque `500` and domain rejections keep their status.
    #[tokio::test]
    async fn retryable_lock_sqlstates_map_to_409_with_retry_after_and_others_stay_500() {
        use axum::response::IntoResponse as _;

        for sqlstate in [
            SQLSTATE_DEADLOCK_DETECTED,
            SQLSTATE_LOCK_NOT_AVAILABLE,
            SQLSTATE_SERIALIZATION_FAILURE,
        ] {
            let db_err = DbError::Sqlx(sqlx::Error::Database(Box::new(FakeSqlstate(sqlstate))));
            assert_eq!(retryable_lock_sqlstate(&db_err), Some(sqlstate));

            let err =
                settle_work_item_db::<()>("work_items.test", Err(db_err)).expect_err(sqlstate);
            assert_eq!(err.status, StatusCode::CONFLICT, "{sqlstate}");
            assert_eq!(err.code, Some(CODE_WORK_ITEM_LOCK_CONFLICT), "{sqlstate}");
            assert_eq!(
                err.retry_after_seconds,
                Some(WORK_ITEM_LOCK_RETRY_AFTER_SECONDS),
                "{sqlstate}"
            );

            let resp = err.into_response();
            assert_eq!(resp.status(), StatusCode::CONFLICT, "{sqlstate}");
            assert_eq!(
                resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok()),
                Some(WORK_ITEM_LOCK_RETRY_AFTER_SECONDS.to_string().as_str()),
                "{sqlstate} must emit Retry-After header"
            );
            let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024)
                .await
                .unwrap();
            let json: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(
                json["error"]["code"].as_str(),
                Some(CODE_WORK_ITEM_LOCK_CONFLICT)
            );
            let msg = json["error"]["message"].as_str().unwrap_or_default();
            assert!(
                !msg.contains(sqlstate) && !msg.contains("work_item_handoff"),
                "client message must not leak raw SQLSTATE or table names: {msg}"
            );
        }

        for sqlstate in ["23505", "42501", "23503", "XX000"] {
            let db_err = DbError::Sqlx(sqlx::Error::Database(Box::new(FakeSqlstate(sqlstate))));
            assert_eq!(retryable_lock_sqlstate(&db_err), None);
            let err =
                settle_work_item_db::<()>("work_items.test", Err(db_err)).expect_err(sqlstate);
            assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR, "{sqlstate}");
            assert_eq!(err.code, None, "{sqlstate}");
            assert_eq!(err.retry_after_seconds, None, "{sqlstate}");
        }

        // Domain 409 passes through untouched without Retry-After.
        let domain_err = settle_work_item_db::<()>(
            "work_items.test",
            Ok(Err(ApiError::new(
                StatusCode::CONFLICT,
                "work item is already closed",
            ))),
        )
        .expect_err("domain conflict");
        assert_eq!(domain_err.status, StatusCode::CONFLICT);
        assert_eq!(domain_err.code, None);
        assert_eq!(domain_err.retry_after_seconds, None);
    }
}
