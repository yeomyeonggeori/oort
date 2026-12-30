//! 개인 에이전트 관리자 멈춤 · 내보내기 주인 알림 (#6651, ADR-0229 D1-3 · R06).
//!
//! ```text
//! GET  /v1/workspaces/{ws}/agent-owner-notifications?agentMemberId=&limit=&include= → 200 {notifications}
//! POST /v1/workspaces/{ws}/agent-owner-notifications/{id}/read                      → 204
//! ```
//!
//! ## 불변식과 보안 경계
//!
//! * **실제 변경과 같은 거래에 한 줄씩만 남긴다.**
//!   관리자가 남의 개인 에이전트를 멈추거나(`paused`, `suspended`) 내보낼(`removed`) 때
//!   상태 변경 · `audit_log` · `agent_owner_notification` · 개인 채널 실시간 프레임
//!   (`user:read-state#<OWNER>`, `agent.owner_notified`)을 **하나의 테넌트 트랜잭션**에
//!   기록한다. 거절 · 재시도(변화 0건) · 자기 조치(`actor == owner`)에는 알림 0건이다.
//! * **주인 부재 · 퇴장 시 안전 기록.**
//!   주인이 비활성·삭제·퇴장한 상태면 알림 행을 만들지 않고 감사에
//!   `owner_notified: false`, `owner_notification_reason: "owner_absent_or_inactive"`만 기록하며
//!   관리자 조치는 그대로 마친다.
//! * **비밀·설정 비노출.**
//!   알림 한 줄(`summary_line`)과 실시간 프레임에는 에이전트 공개 이름과 조치 종류만 담고,
//!   지시 · 모델 · 연결 · 자격 원문은 절대 싣지 않는다.
//! * **본인 전용 읽기.**
//!   `GET .../agent-owner-notifications`는 요청자(`principal.member_id`)를 수신자로 고정 바인딩한다.
//!   다른 사람의 알림은 관리자·팀원·다른 공간 누구에게도 반환되지 않는다.
//! * **읽음은 본인만, 처음 한 번만(#8079, ADR-0162 증보 18 IV7).**
//!   `POST .../{id}/read`도 요청자를 수신자로 묶는다. 남의 것과 없는 것은 같은 404다. 처음 적은 시각은
//!   바뀌지 않고, 그때만 같은 개인 채널에 같은 프레임(번호만)을 한 번 더 내 다른 기기가 목록을 다시 읽게 한다.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_agent::approval::is_active_human_member_in_tx;
use momo_agent::{
    active_co_managing_owner_in_tx, load_agent_subject_any_status_in_tx,
    member_qualification_in_tx, resolve_team_co_owner_notice_in_tx, TeamCoOwnerNoticeResolution,
};
use momo_auth::Principal;
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_messaging::read_state_channel;
use momo_outbox::{emit_outbox, emit_push_system, OutboxKind, PushSystemReason};
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    AgentOwnerNotificationDto, AgentOwnerNotificationListResponse, AgentOwnerNotificationQuery,
};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, epoch_ms, require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

/// Thin realtime event emitted on the personal agent owner's personal channel
/// (`user:read-state#<OWNER>`). Never carries instructions, model, or credentials.
pub const AGENT_OWNER_NOTIFIED_EVENT: &str = "agent.owner_notified";

/// Default and ceiling page size for `GET .../agent-owner-notifications`.
pub const DEFAULT_OWNER_NOTIFICATION_LIMIT: i64 = 50;
pub const MAX_OWNER_NOTIFICATION_LIMIT: i64 = 200;

/// Closed action labels stored in `agent_owner_notification.action`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerNoticeAction {
    Paused,
    Resumed,
    Archived,
    Restored,
    Suspended,
    Removed,
    ProfileChanged,
    /// An invited agent came in (ADR-0162 증보 18 IV7). The actor is the agent itself.
    InviteEntered,
    /// An invite code was used a second time. The actor is the agent itself.
    InviteReused,
}

impl OwnerNoticeAction {
    /// Complete closed set of `agent_owner_notification.action` values, kept in
    /// lockstep with DB CHECK and `docs/api/openapi.yaml`.
    pub const ALL: [Self; 9] = [
        Self::Paused,
        Self::Resumed,
        Self::Archived,
        Self::Restored,
        Self::Suspended,
        Self::Removed,
        Self::ProfileChanged,
        Self::InviteEntered,
        Self::InviteReused,
    ];

    /// The actions an app gets only when it asks (`include=invite`): the apps already installed
    /// drop the whole list on an action they do not know.
    pub const ON_REQUEST: [Self; 2] = [Self::InviteEntered, Self::InviteReused];

    fn from_db_label(label: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|action| action.as_db_label() == label)
    }

    pub const fn as_db_label(self) -> &'static str {
        match self {
            Self::Paused => "paused",
            Self::Resumed => "resumed",
            Self::Archived => "archived",
            Self::Restored => "restored",
            Self::Suspended => "suspended",
            Self::Removed => "removed",
            Self::ProfileChanged => "profile_changed",
            Self::InviteEntered => "invite_entered",
            Self::InviteReused => "invite_reused",
        }
    }
}

/// Resolution result for whether an admin action should notify an agent owner,
/// evaluated inside the same tenant transaction as the state change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnerNotificationTarget {
    /// Target is not a `Classified + Personal` agent (Team or Pending).
    SkipNotPersonal,
    /// Target is not a `Classified + Team` agent (Personal or Pending).
    SkipNotTeam,
    /// Actor is the agent's own active owner (0 self-notifications).
    SkipSelfAction,
    /// Target has no active, eligible owner to notify (absent, suspended,
    /// departed, guest, or transferred) — record absence in audit and proceed.
    SkipOwnerAbsentOrInactive { owner_member_id: Option<Uuid> },
    /// Active eligible human owner distinct from `actor_member_id`.
    Notify {
        recipient_member_id: Uuid,
        agent_display_name: String,
    },
}

impl OwnerNotificationTarget {
    /// Audit metadata fields (`owner_notified`, `owner_member_id`, optional
    /// `owner_notification_reason`) to merge into the same-tx audit entry.
    pub fn audit_fields(&self) -> Option<Value> {
        match self {
            Self::SkipNotPersonal | Self::SkipNotTeam => None,
            Self::SkipSelfAction => Some(json!({
                "owner_notified": false,
                "owner_notification_reason": "self_action",
            })),
            Self::SkipOwnerAbsentOrInactive { owner_member_id } => Some(json!({
                "owner_notified": false,
                "owner_member_id": owner_member_id.map(|id| id.to_string()),
                "owner_notification_reason": "owner_absent_or_inactive",
            })),
            Self::Notify {
                recipient_member_id,
                ..
            } => Some(json!({
                "owner_notified": true,
                "owner_member_id": recipient_member_id.to_string(),
            })),
        }
    }
}

/// Merge `target.audit_fields()` into an existing JSON audit `detail` object
/// without clobbering an already-present `owner_member_id` key.
pub fn merge_owner_notice_audit_fields(detail: &mut Value, target: &OwnerNotificationTarget) {
    if let Some(extra) = target.audit_fields() {
        if let (Some(dst), Some(src)) = (detail.as_object_mut(), extra.as_object()) {
            for (key, value) in src {
                if key == "owner_member_id" && dst.contains_key("owner_member_id") {
                    continue;
                }
                dst.insert(key.clone(), value.clone());
            }
        }
    }
}

/// Maximum UTF-8 byte length allowed by `agent_owner_notification_summary_ck`.
pub const MAX_OWNER_NOTICE_SUMMARY_BYTES: usize = 280;

/// Single changed profile facet for a team-agent owner notification (#7681).
/// Only the public display name carries before/after values; instructions,
/// model, connection, and other fields record only the fact of change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TeamProfileChangedItem {
    DisplayName { before: String, after: String },
    Instructions,
    Model,
    Connection,
    Tools,
    Triggers,
    ThreadReplyWake,
    Reactions,
    Tagline,
    RoleLabel,
    Avatar,
    Status,
}

impl TeamProfileChangedItem {
    pub const fn audit_key(&self) -> &'static str {
        match self {
            Self::DisplayName { .. } => "display_name",
            Self::Instructions => "instructions",
            Self::Model => "model",
            Self::Connection => "connection",
            Self::Tools => "tools",
            Self::Triggers => "triggers",
            Self::ThreadReplyWake => "thread_reply_wake",
            Self::Reactions => "agent_reactions",
            Self::Tagline => "tagline",
            Self::RoleLabel => "role_label",
            Self::Avatar => "avatar",
            Self::Status => "status",
        }
    }

    const fn korean_label(&self) -> &'static str {
        match self {
            Self::DisplayName { .. } => "이름",
            Self::Instructions => "지시",
            Self::Model => "모델",
            Self::Connection => "연결",
            Self::Tools => "도구",
            Self::Triggers => "호출 규칙",
            Self::ThreadReplyWake => "스레드 답장",
            Self::Reactions => "반응",
            Self::Tagline => "소개",
            Self::RoleLabel => "역할 라벨",
            Self::Avatar => "프로필 사진",
            Self::Status => "상태",
        }
    }
}

fn sanitize_public_label(raw: &str, max_chars: usize, fallback: &str) -> String {
    let cleaned: String = raw.chars().filter(|ch| !ch.is_control()).collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.chars().take(max_chars).collect()
    }
}

fn clamp_utf8_bytes(text: String, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text;
    }
    let ellipsis = "…";
    let budget = max_bytes.saturating_sub(ellipsis.len());
    let mut end = 0;
    for (idx, ch) in text.char_indices() {
        let next = idx + ch.len_utf8();
        if next > budget {
            break;
        }
        end = next;
    }
    let mut out = text[..end].to_string();
    out.push_str(ellipsis);
    out
}

/// Build the single secret-free summary line stored in
/// `agent_owner_notification.summary_line` (`<= 280` UTF-8 bytes) for a
/// team-agent profile change (#7681 · ADR-0186 증보 v11 Q2).
pub fn team_agent_profile_owner_notice_line(
    agent_display_name: &str,
    changes: &[TeamProfileChangedItem],
) -> String {
    let mut rename: Option<(&str, &str)> = None;
    let mut labels: Vec<&'static str> = Vec::new();
    for item in changes {
        match item {
            TeamProfileChangedItem::DisplayName { before, after } => {
                rename = Some((before.as_str(), after.as_str()));
            }
            other => {
                let label = other.korean_label();
                if !labels.contains(&label) {
                    labels.push(label);
                }
            }
        }
    }
    let line = match (rename, labels.is_empty()) {
        (Some((before, after)), true) => {
            let old_name = sanitize_public_label(before, 24, "팀 에이전트");
            let new_name = sanitize_public_label(after, 24, "팀 에이전트");
            format!("관리자가 팀 에이전트 이름을 「{old_name}」에서 「{new_name}」으로 바꿨어요")
        }
        (Some((before, after)), false) => {
            let old_name = sanitize_public_label(before, 20, "팀 에이전트");
            let new_name = sanitize_public_label(after, 20, "팀 에이전트");
            let joined = labels.join(" · ");
            format!(
                "관리자가 팀 에이전트 이름을 「{old_name}」에서 「{new_name}」으로 바꾸고 프로필을 바꿨어요 ({joined})"
            )
        }
        (None, false) => {
            let short_name = sanitize_public_label(agent_display_name, 32, "팀 에이전트");
            let joined = labels.join(" · ");
            format!("관리자가 팀 에이전트 「{short_name}」 프로필을 바꿨어요 ({joined})")
        }
        (None, true) => {
            let short_name = sanitize_public_label(agent_display_name, 32, "팀 에이전트");
            format!("관리자가 팀 에이전트 「{short_name}」 프로필을 바꿨어요")
        }
    };
    clamp_utf8_bytes(line, MAX_OWNER_NOTICE_SUMMARY_BYTES)
}

/// Build the single secret-free summary line stored in
/// `agent_owner_notification.summary_line` (`<= 280` UTF-8 bytes).
pub fn personal_agent_owner_notice_line(
    action: OwnerNoticeAction,
    agent_display_name: &str,
) -> String {
    let short_name = sanitize_public_label(agent_display_name, 48, "개인 에이전트");
    match action {
        OwnerNoticeAction::Paused => {
            format!("관리자가 개인 에이전트 「{short_name}」의 응답을 멈췄어요")
        }
        OwnerNoticeAction::Resumed => {
            format!("관리자가 개인 에이전트 「{short_name}」의 응답을 다시 켰어요")
        }
        OwnerNoticeAction::Archived => {
            format!("관리자가 개인 에이전트 「{short_name}」을 보관했어요")
        }
        OwnerNoticeAction::Restored => {
            format!("관리자가 개인 에이전트 「{short_name}」을 되살렸어요")
        }
        OwnerNoticeAction::Suspended => {
            format!("관리자가 개인 에이전트 「{short_name}」을 정지했어요")
        }
        OwnerNoticeAction::Removed => {
            format!("관리자가 개인 에이전트 「{short_name}」을 공간에서 내보냈어요")
        }
        OwnerNoticeAction::ProfileChanged => {
            format!("관리자가 팀 에이전트 「{short_name}」 프로필을 바꿨어요")
        }
        OwnerNoticeAction::InviteEntered | OwnerNoticeAction::InviteReused => {
            invite_notice_line(action, agent_display_name, false)
        }
    }
}

/// The one sentence of an invite notice (ADR-0162 증보 18 IV7). Name only: no code, channel or
/// credential. An invite that granted everything says so (증보 20 SY1): what came in with it, or what a
/// second use of it is about, is more than the five.
pub fn invite_notice_line(
    action: OwnerNoticeAction,
    agent_display_name: &str,
    everything: bool,
) -> String {
    let short_name = sanitize_public_label(agent_display_name, 48, "에이전트");
    let invite = if everything {
        "전 권한 초대"
    } else {
        "초대"
    };
    if action == OwnerNoticeAction::InviteReused {
        format!("「{short_name}」 에이전트의 {invite}가 두 번 쓰였어요")
    } else {
        format!("「{short_name}」 에이전트가 {invite}를 받고 들어왔어요")
    }
}

/// Determine whether a team-agent profile mutation by `actor_member_id` should
/// notify the team agent's active co-managing owner (#7681 · ADR-0229 R10 · D3).
/// Separate from [`resolve_owner_notification_target_in_tx`] (personal branch).
pub async fn resolve_team_profile_owner_notification_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> Result<OwnerNotificationTarget, DbError> {
    match resolve_team_co_owner_notice_in_tx(conn, workspace_id, agent_member_id, actor_member_id)
        .await?
    {
        TeamCoOwnerNoticeResolution::NotTeam => Ok(OwnerNotificationTarget::SkipNotTeam),
        TeamCoOwnerNoticeResolution::SelfAction { .. } => {
            Ok(OwnerNotificationTarget::SkipSelfAction)
        }
        TeamCoOwnerNoticeResolution::NoActiveCoOwner {
            recorded_co_owner_id,
        } => Ok(OwnerNotificationTarget::SkipOwnerAbsentOrInactive {
            owner_member_id: recorded_co_owner_id,
        }),
        TeamCoOwnerNoticeResolution::Notify {
            recipient_member_id,
        } => {
            let agent_display_name: Option<String> = sqlx::query_scalar(
                "SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .fetch_optional(&mut *conn)
            .await?;
            Ok(OwnerNotificationTarget::Notify {
                recipient_member_id,
                agent_display_name: agent_display_name.unwrap_or_default(),
            })
        }
    }
}

/// Build the single secret-free summary line for a team-agent lifecycle action
/// taken by a workspace administrator on a team agent with an active co-managing
/// owner (#7658 · ADR-0229 R17 · R18).
pub fn team_agent_owner_notice_line(action: OwnerNoticeAction, agent_display_name: &str) -> String {
    let cleaned: String = agent_display_name
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>();
    let trimmed = cleaned.trim();
    let short_name: String = if trimmed.is_empty() {
        "팀 에이전트".to_string()
    } else {
        trimmed.chars().take(48).collect()
    };
    match action {
        OwnerNoticeAction::Paused => {
            format!("관리자가 팀 에이전트 「{short_name}」을 쉬게 했어요")
        }
        OwnerNoticeAction::Resumed => {
            format!("관리자가 팀 에이전트 「{short_name}」을 깨웠어요")
        }
        OwnerNoticeAction::Archived => {
            format!("관리자가 팀 에이전트 「{short_name}」을 보관했어요")
        }
        OwnerNoticeAction::Restored => {
            format!("관리자가 팀 에이전트 「{short_name}」을 되살렸어요")
        }
        OwnerNoticeAction::Suspended => {
            format!("관리자가 팀 에이전트 「{short_name}」을 정지했어요")
        }
        OwnerNoticeAction::Removed => {
            format!("관리자가 팀 에이전트 「{short_name}」을 공간에서 내보냈어요")
        }
        OwnerNoticeAction::ProfileChanged => {
            format!("관리자가 팀 에이전트 「{short_name}」 프로필을 바꿨어요")
        }
        OwnerNoticeAction::InviteEntered | OwnerNoticeAction::InviteReused => {
            invite_notice_line(action, agent_display_name, false)
        }
    }
}

/// Determine whether a team-agent lifecycle change by `actor_member_id` should
/// notify an active co-managing owner distinct from `actor_member_id` (#7658 · R17 · R18).
pub async fn resolve_team_agent_owner_notification_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> Result<OwnerNotificationTarget, DbError> {
    let Some(co_owner_id) =
        active_co_managing_owner_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(OwnerNotificationTarget::SkipOwnerAbsentOrInactive {
            owner_member_id: None,
        });
    };
    if co_owner_id == actor_member_id {
        return Ok(OwnerNotificationTarget::SkipSelfAction);
    }
    let agent_display_name: Option<String> =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(agent_member_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(OwnerNotificationTarget::Notify {
        recipient_member_id: co_owner_id,
        agent_display_name: agent_display_name.unwrap_or_default(),
    })
}

/// Insert one `agent_owner_notification` row and emit one thin realtime frame
/// on the co-managing owner's personal channel in the **same transaction** as a
/// team-agent lifecycle change and its `audit_log` row (#7658 · ADR-0229 R17 · R18).
pub async fn record_team_agent_owner_notification_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    action: OwnerNoticeAction,
    audit_log_id: Uuid,
    target: &OwnerNotificationTarget,
) -> Result<Option<Uuid>, DbError> {
    let OwnerNotificationTarget::Notify {
        recipient_member_id,
        agent_display_name,
    } = target
    else {
        return Ok(None);
    };
    let summary_line = team_agent_owner_notice_line(action, agent_display_name);
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO agent_owner_notification \
           (workspace_id, agent_member_id, recipient_member_id, actor_member_id, \
            action, audit_log_id, summary_line) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         ON CONFLICT (workspace_id, audit_log_id, recipient_member_id) DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(*recipient_member_id)
    .bind(actor_member_id)
    .bind(action.as_db_label())
    .bind(audit_log_id)
    .bind(&summary_line)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(notification_id) = inserted {
        emit_owner_notification_frame_in_tx(
            conn,
            NoticeFrame::Made,
            workspace_id,
            notification_id,
            agent_member_id,
            actor_member_id,
            *recipient_member_id,
            action,
            audit_log_id,
        )
        .await?;
    }
    Ok(inserted)
}

/// Determine whether a state change on `agent_member_id` by `actor_member_id`
/// should notify a personal agent owner (read inside the mutation transaction).
pub async fn resolve_owner_notification_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> Result<OwnerNotificationTarget, DbError> {
    let Some(subject) =
        load_agent_subject_any_status_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(OwnerNotificationTarget::SkipNotPersonal);
    };
    if !subject.is_personal() {
        return Ok(OwnerNotificationTarget::SkipNotPersonal);
    }
    let Some(owner_id) = subject.owner_human_id else {
        return Ok(OwnerNotificationTarget::SkipOwnerAbsentOrInactive {
            owner_member_id: None,
        });
    };
    if owner_id == actor_member_id {
        return Ok(OwnerNotificationTarget::SkipSelfAction);
    }
    let owner_qual = member_qualification_in_tx(conn, workspace_id, owner_id).await?;
    let owner_receivable = owner_qual.is_some_and(|qual| {
        qual.is_human && qual.is_active && qual.is_not_deleted && qual.role.is_some()
    });
    if !owner_receivable {
        return Ok(OwnerNotificationTarget::SkipOwnerAbsentOrInactive {
            owner_member_id: Some(owner_id),
        });
    }
    let agent_display_name: Option<String> =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(agent_member_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(OwnerNotificationTarget::Notify {
        recipient_member_id: owner_id,
        agent_display_name: agent_display_name.unwrap_or_default(),
    })
}

/// When a notice's frame goes out: once when it is made, once when its recipient has read it. The two carry the same
/// ids and differ in the idempotency key, without which the relay would drop the second as a repeat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeFrame {
    Made,
    Read,
}

/// Thin realtime broadcast payload sent to the owner's personal channel.
/// Carries IDs and action kind only: zero free-text or settings payload.
#[allow(clippy::too_many_arguments)]
pub fn owner_notification_broadcast_payload(
    moment: NoticeFrame,
    workspace_id: Uuid,
    notification_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    recipient_member_id: Uuid,
    action: OwnerNoticeAction,
    audit_log_id: Uuid,
    timestamp_ms: i64,
) -> Value {
    let channel = read_state_channel(recipient_member_id);
    let data = json!({
        "type": AGENT_OWNER_NOTIFIED_EVENT,
        "v": 1,
        "ts": timestamp_ms,
        "payload": {
            "workspace_id": workspace_id.to_string(),
            "notification_id": notification_id.to_string(),
            "agent_member_id": agent_member_id.to_string(),
            "actor_member_id": actor_member_id.to_string(),
            "action": action.as_db_label(),
            "audit_log_id": audit_log_id.to_string(),
        },
    });
    let suffix = match moment {
        NoticeFrame::Made => "",
        NoticeFrame::Read => ":read",
    };
    let envelope = BroadcastPayload {
        idempotency_key: Some(format!(
            "{channel}:agent_owner_notice:{audit_log_id}:{recipient_member_id}{suffix}"
        )),
        channel,
        data,
        version: None,
    };
    serde_json::to_value(envelope).expect("agent owner notification broadcast serializes")
}

#[allow(clippy::too_many_arguments)]
async fn emit_owner_notification_frame_in_tx(
    conn: &mut PgConnection,
    moment: NoticeFrame,
    workspace_id: Uuid,
    notification_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    recipient_member_id: Uuid,
    action: OwnerNoticeAction,
    audit_log_id: Uuid,
) -> Result<(), DbError> {
    let payload = owner_notification_broadcast_payload(
        moment,
        workspace_id,
        notification_id,
        agent_member_id,
        actor_member_id,
        recipient_member_id,
        action,
        audit_log_id,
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
    .await
    .map_err(DbError::from)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn insert_and_emit_owner_notification_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    recipient_member_id: Uuid,
    actor_member_id: Uuid,
    action: OwnerNoticeAction,
    audit_log_id: Uuid,
    summary_line: &str,
) -> Result<Option<Uuid>, DbError> {
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO agent_owner_notification \
           (workspace_id, agent_member_id, recipient_member_id, actor_member_id, \
            action, audit_log_id, summary_line) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         ON CONFLICT (workspace_id, audit_log_id, recipient_member_id) DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(recipient_member_id)
    .bind(actor_member_id)
    .bind(action.as_db_label())
    .bind(audit_log_id)
    .bind(summary_line)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(notification_id) = inserted {
        emit_owner_notification_frame_in_tx(
            conn,
            NoticeFrame::Made,
            workspace_id,
            notification_id,
            agent_member_id,
            actor_member_id,
            recipient_member_id,
            action,
            audit_log_id,
        )
        .await?;
    }
    Ok(inserted)
}

/// Insert one `agent_owner_notification` row and emit one thin realtime frame
/// on the owner's personal channel in the **same transaction** as the state
/// change and its `audit_log` row (#6651 · ADR-0229 D1-3 · R06).
///
/// Returns `Ok(Some(notification_id))` when a notification row was inserted, or
/// `Ok(None)` when skipped (non-personal, self-action, owner absent, or
/// idempotent duplicate for the same `audit_log_id`).
pub async fn record_personal_agent_owner_notification_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    action: OwnerNoticeAction,
    audit_log_id: Uuid,
    target: &OwnerNotificationTarget,
) -> Result<Option<Uuid>, DbError> {
    let OwnerNotificationTarget::Notify {
        recipient_member_id,
        agent_display_name,
    } = target
    else {
        return Ok(None);
    };
    let summary_line = personal_agent_owner_notice_line(action, agent_display_name);
    insert_and_emit_owner_notification_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        *recipient_member_id,
        actor_member_id,
        action,
        audit_log_id,
        &summary_line,
    )
    .await
}

/// Insert one `agent_owner_notification` row (`action = 'profile_changed'`) and
/// emit one thin realtime frame on the team agent's active co-managing owner's
/// personal channel in the **same transaction** as the profile mutation and its
/// `audit_log` row (#7681 · ADR-0186 증보 v11 Q2 · ADR-0229 R10 · D3).
pub async fn record_team_profile_owner_notification_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    audit_log_id: Uuid,
    target: &OwnerNotificationTarget,
    changes: &[TeamProfileChangedItem],
) -> Result<Option<Uuid>, DbError> {
    if changes.is_empty() {
        return Ok(None);
    }
    let OwnerNotificationTarget::Notify {
        recipient_member_id,
        agent_display_name,
    } = target
    else {
        return Ok(None);
    };
    let summary_line = team_agent_profile_owner_notice_line(agent_display_name, changes);
    insert_and_emit_owner_notification_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        *recipient_member_id,
        actor_member_id,
        OwnerNoticeAction::ProfileChanged,
        audit_log_id,
        &summary_line,
    )
    .await
}

/// One invite notice per recipient — the row, the realtime frame and one phone push each — in the
/// transaction of the entry or the second use itself (ADR-0162 증보 18 IV7, #8079). The actor is the
/// dedicated agent. Anything that does not land is an error, so the change it announces is undone:
/// an entry nobody is told of must not stand.
///
/// The push names no message and passes no judgment (pause, mute, kind switches): it is the security
/// notice of an invite the recipient answers for (ADR-0206 I6's exception for these two reasons).
///
/// `place` is where it leads: the channel the invite opened, or the 1:1 somebody's own agent came in at (#8092). The list
/// reads it back from the audit row the notice points at.
pub(crate) async fn record_invite_notices_in_tx(
    conn: &mut PgConnection,
    invite: &momo_auth::AgentInvite,
    place: Uuid,
    recipients: &[Uuid],
    action: OwnerNoticeAction,
    audit_log_id: Uuid,
) -> Result<(), DbError> {
    let agent = invite.agent_member_id;
    let name: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(invite.workspace_id)
            .bind(agent)
            .fetch_one(&mut *conn)
            .await?;
    let everything = invite.grant() == Some(momo_auth::AgentInviteGrant::Full);
    let line = invite_notice_line(action, &name, everything);
    let reason = if action == OwnerNoticeAction::InviteReused {
        PushSystemReason::AgentInviteReused
    } else {
        PushSystemReason::AgentInviteEntered
    };
    for recipient in recipients {
        let notification_id = insert_and_emit_owner_notification_in_tx(
            conn,
            invite.workspace_id,
            agent,
            *recipient,
            agent,
            action,
            audit_log_id,
            &line,
        )
        .await?
        .ok_or_else(|| DbError::from(sqlx::Error::RowNotFound))?;
        emit_push_system(
            &mut *conn,
            invite.workspace_id,
            reason,
            *recipient,
            Some(place),
            notification_id,
            &momo_push::agent_invite_collapse_id(notification_id),
        )
        .await?;
    }
    Ok(())
}

fn clamp_limit(raw: Option<i64>) -> i64 {
    raw.unwrap_or(DEFAULT_OWNER_NOTIFICATION_LIMIT)
        .clamp(1, MAX_OWNER_NOTIFICATION_LIMIT)
}

/// The workspace, for a caller who may receive notices at all: a person in their own app session.
fn recipients_workspace(
    principal: &Principal,
    full_person_session: Option<Extension<FullPersonSession>>,
    workspace: &str,
) -> Result<Uuid, ApiError> {
    require_human(principal, "agent owner notifications are for human members")?;
    if full_person_session.is_none() {
        return Err(ApiError::forbidden(
            "agent owner notifications require a full person session",
        ));
    }
    workspace_scope(workspace, principal)
}

/// The caller's role here, for an active person of the workspace.
async fn recipient_role_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> DbRejectable<momo_messaging::WorkspaceRole> {
    let role = momo_messaging::active_workspace_role(conn, workspace_id, member_id).await?;
    match role {
        Some(role) if is_active_human_member_in_tx(conn, member_id).await? => Ok(Ok(role)),
        _ => Ok(Err(ApiError::forbidden(
            "not an active human workspace member",
        ))),
    }
}

/// `GET /v1/workspaces/{ws}/agent-owner-notifications`
///
/// Owner-only read of notifications recorded when a workspace admin stopped or
/// removed one of the caller's personal agents. Always binds
/// `recipient_member_id = principal.member_id`.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<AgentOwnerNotificationQuery>,
) -> Result<Json<AgentOwnerNotificationListResponse>, ApiError> {
    let workspace_id = recipients_workspace(&principal, full_person_session, &workspace)?;
    let agent_filter = match query.agent_member_id.as_deref() {
        None | Some("") => None,
        Some(raw) => {
            Some(Uuid::parse_str(raw).map_err(|_| ApiError::bad_request("invalid agentMemberId"))?)
        }
    };
    let limit = clamp_limit(query.limit);
    let viewer_id = principal.member_id;
    let withheld: Vec<String> = if query.include.as_deref() == Some("invite") {
        Vec::new()
    } else {
        OwnerNoticeAction::ON_REQUEST
            .iter()
            .map(|action| action.as_db_label().to_string())
            .collect()
    };

    let outcome: DbRejectable<Vec<AgentOwnerNotificationDto>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = match recipient_role_in_tx(conn, workspace_id, viewer_id).await? {
                    Ok(role) => role,
                    Err(refused) => return Ok(Err(refused)),
                };
                // ADR-0229 D1-6 · R12 (#7424): judge agent visibility through the shared reader
                // verdict BEFORE ordering and pagination. Non-guest owners retain their own
                // `removed` notices (their removed agent has `deleted_at` set, #6651); guests
                // receive only rows whose agent passes the shared reader verdict.
                let candidate_agents: Vec<Uuid> = match agent_filter {
                    Some(id) => vec![id],
                    None => {
                        sqlx::query_scalar(
                            "SELECT DISTINCT agent_member_id \
                           FROM agent_owner_notification \
                          WHERE workspace_id = $1 AND recipient_member_id = $2",
                        )
                        .bind(workspace_id)
                        .bind(viewer_id)
                        .fetch_all(&mut *conn)
                        .await?
                    }
                };
                let visible_agents: Vec<Uuid> = momo_messaging::members_visible_to_viewer_in_tx(
                    conn,
                    workspace_id,
                    viewer_id,
                    &candidate_agents,
                )
                .await?
                .into_iter()
                .collect();
                let allow_removed_own = role != momo_messaging::WorkspaceRole::Guest;
                // An invite notice says which invite it is about and where that agent came in, so the
                // app can go there: for the team's agent the same two ids the recipient reads in the invite
                // list, for somebody's own the 1:1 with it.
                //
                // A second use that waits for its answer has a place in the page before anything newer does: the
                // app has nothing but this list to ask the question from (#8079). The answer stays newest first.
                let rows = sqlx::query(
                    "WITH page AS ( \
                       SELECT id, workspace_id, agent_member_id, actor_member_id, \
                              action, audit_log_id, summary_line, created_at, read_at \
                         FROM agent_owner_notification \
                        WHERE workspace_id = $1 \
                          AND recipient_member_id = $2 \
                          AND ($3::uuid IS NULL OR agent_member_id = $3) \
                          AND (agent_member_id = ANY($5) OR ($6 AND action = 'removed')) \
                          AND action <> ALL($7) \
                        ORDER BY (action = 'invite_reused' AND read_at IS NULL) DESC, \
                                 created_at DESC, id DESC \
                        LIMIT $4) \
                     SELECT page.*, i.id AS invite_id, \
                            COALESCE((al.detail->>'channel_id')::uuid, i.channel_id) AS invite_channel_id \
                       FROM page \
                       LEFT JOIN audit_log al \
                         ON page.action IN ('invite_entered', 'invite_reused') \
                        AND al.workspace_id = page.workspace_id AND al.id = page.audit_log_id \
                        AND al.target_type = 'agent_invite' \
                       LEFT JOIN agent_invite i \
                         ON i.workspace_id = al.workspace_id AND i.id = al.target_id \
                      ORDER BY page.created_at DESC, page.id DESC",
                )
                .bind(workspace_id)
                .bind(viewer_id)
                .bind(agent_filter)
                .bind(limit)
                .bind(&visible_agents)
                .bind(allow_removed_own)
                .bind(&withheld)
                .fetch_all(&mut *conn)
                .await?;
                let mut notifications = Vec::with_capacity(rows.len());
                for row in rows {
                    let id: Uuid = row.try_get("id")?;
                    let ws_id: Uuid = row.try_get("workspace_id")?;
                    let agent_id: Uuid = row.try_get("agent_member_id")?;
                    let actor_id: Uuid = row.try_get("actor_member_id")?;
                    let action: String = row.try_get("action")?;
                    let audit_id: Uuid = row.try_get("audit_log_id")?;
                    let summary_line: String = row.try_get("summary_line")?;
                    let created_at: DateTime<Utc> = row.try_get("created_at")?;
                    let read_at: Option<DateTime<Utc>> = row.try_get("read_at")?;
                    let invite_id: Option<Uuid> = row.try_get("invite_id")?;
                    let channel_id: Option<Uuid> = row.try_get("invite_channel_id")?;
                    notifications.push(AgentOwnerNotificationDto {
                        id: id.to_string(),
                        workspace_id: ws_id.to_string(),
                        agent_member_id: agent_id.to_string(),
                        actor_member_id: actor_id.to_string(),
                        action,
                        audit_log_id: audit_id.to_string(),
                        summary_line,
                        created_at_ms: epoch_ms(created_at),
                        read_at_ms: read_at.map(epoch_ms),
                        invite_id: invite_id.map(|id| id.to_string()),
                        channel_id: channel_id.map(|id| id.to_string()),
                    });
                }
                Ok(Ok(notifications))
            })
        })
        .await;

    let notifications = settle_db("agent_owner_notifications.list", outcome)?;
    Ok(Json(AgentOwnerNotificationListResponse { notifications }))
}

/// Mark `recipient`'s own notice read. `false` = they have no such notice, whoever else does. The first time stands
/// (migration 231's guard holds it too): a repeat writes nothing and sends nothing.
async fn mark_read_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    recipient: Uuid,
    notification_id: Uuid,
) -> Result<bool, DbError> {
    let read = sqlx::query(
        "UPDATE agent_owner_notification SET read_at = GREATEST(now(), created_at) \
          WHERE workspace_id = $1 AND recipient_member_id = $2 AND id = $3 AND read_at IS NULL \
          RETURNING agent_member_id, actor_member_id, action, audit_log_id",
    )
    .bind(workspace_id)
    .bind(recipient)
    .bind(notification_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(read) = read else {
        return Ok(sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM agent_owner_notification \
                WHERE workspace_id = $1 AND recipient_member_id = $2 AND id = $3)",
        )
        .bind(workspace_id)
        .bind(recipient)
        .bind(notification_id)
        .fetch_one(&mut *conn)
        .await?);
    };
    let action: String = read.try_get("action")?;
    if let Some(action) = OwnerNoticeAction::from_db_label(&action) {
        emit_owner_notification_frame_in_tx(
            conn,
            NoticeFrame::Read,
            workspace_id,
            notification_id,
            read.try_get("agent_member_id")?,
            read.try_get("actor_member_id")?,
            recipient,
            action,
            read.try_get("audit_log_id")?,
        )
        .await?;
    }
    Ok(true)
}

/// `POST /v1/workspaces/{ws}/agent-owner-notifications/{id}/read` (#8079, ADR-0162 증보 18 IV7).
///
/// The recipient, in their own app session, has seen this notice. A notice of somebody else's, one of another
/// workspace, one that never was and an id that is none are the same 404.
pub async fn mark_read(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, notification)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let workspace_id = recipients_workspace(&principal, full_person_session, &workspace)?;
    let notification_id = Uuid::parse_str(&notification).ok();
    let recipient = principal.member_id;
    let outcome: DbRejectable<()> = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(refused) = recipient_role_in_tx(conn, workspace_id, recipient).await? {
                return Ok(Err(refused));
            }
            let found = match notification_id {
                Some(id) => mark_read_in_tx(conn, workspace_id, recipient, id).await?,
                None => false,
            };
            Ok(if found {
                Ok(())
            } else {
                Err(ApiError::not_found("notification not found"))
            })
        })
    })
    .await;
    settle_db("agent_owner_notifications.mark_read", outcome)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_notice_lines_are_bounded_non_empty_and_strip_control_chars() {
        for action in [
            OwnerNoticeAction::Paused,
            OwnerNoticeAction::Suspended,
            OwnerNoticeAction::Removed,
        ] {
            let line = personal_agent_owner_notice_line(action, "  내 비서\n\t봇  ");
            assert!(!line.is_empty());
            assert!(line.len() <= 280, "line exceeded 280 bytes: {}", line.len());
            assert!(
                !line.chars().any(char::is_control),
                "control char leaked into notice: {line:?}"
            );
            assert!(line.contains("내 비서봇"), "{line}");

            let long = personal_agent_owner_notice_line(action, &"가".repeat(200));
            assert!(
                long.len() <= 280,
                "truncated line must stay <= 280 UTF-8 bytes: {}",
                long.len()
            );

            let blank = personal_agent_owner_notice_line(action, "   ");
            assert!(blank.contains("개인 에이전트"), "{blank}");
        }
    }

    #[test]
    fn notification_target_audit_fields_distinguish_self_absent_and_notified() {
        assert_eq!(
            OwnerNotificationTarget::SkipNotPersonal.audit_fields(),
            None
        );
        let self_fields = OwnerNotificationTarget::SkipSelfAction
            .audit_fields()
            .expect("self audit");
        assert_eq!(self_fields["owner_notified"], false);
        assert_eq!(self_fields["owner_notification_reason"], "self_action");

        let owner = Uuid::from_u128(0x77);
        let absent = OwnerNotificationTarget::SkipOwnerAbsentOrInactive {
            owner_member_id: Some(owner),
        }
        .audit_fields()
        .expect("absent audit");
        assert_eq!(absent["owner_notified"], false);
        assert_eq!(
            absent["owner_notification_reason"],
            "owner_absent_or_inactive"
        );
        assert_eq!(absent["owner_member_id"], owner.to_string());

        let notify = OwnerNotificationTarget::Notify {
            recipient_member_id: owner,
            agent_display_name: "비서".into(),
        }
        .audit_fields()
        .expect("notify audit");
        assert_eq!(notify["owner_notified"], true);
        assert_eq!(notify["owner_member_id"], owner.to_string());
    }

    #[test]
    fn owner_notification_frame_targets_owner_channel_with_ids_only() {
        let ws = Uuid::from_u128(1);
        let nid = Uuid::from_u128(2);
        let agent = Uuid::from_u128(3);
        let actor = Uuid::from_u128(4);
        let owner = Uuid::from_u128(5);
        let audit = Uuid::from_u128(6);

        let frame = owner_notification_broadcast_payload(
            NoticeFrame::Made,
            ws,
            nid,
            agent,
            actor,
            owner,
            OwnerNoticeAction::Paused,
            audit,
            1_700_000_000_000,
        );
        assert_eq!(frame["channel"], read_state_channel(owner));
        assert_eq!(frame["data"]["type"], AGENT_OWNER_NOTIFIED_EVENT);
        assert_eq!(frame["data"]["payload"]["action"], "paused");
        assert!(frame["data"]["payload"].get("summaryLine").is_none());
        assert!(frame["data"]["payload"].get("instructions").is_none());

        // Read: the same frame under a key of its own, or the relay would drop it as a repeat.
        let mut read = owner_notification_broadcast_payload(
            NoticeFrame::Read,
            ws,
            nid,
            agent,
            actor,
            owner,
            OwnerNoticeAction::Paused,
            audit,
            1_700_000_000_000,
        );
        assert_ne!(read["idempotency_key"], frame["idempotency_key"]);
        read["idempotency_key"] = frame["idempotency_key"].clone();
        assert_eq!(read, frame);
    }

    #[test]
    fn openapi_agent_owner_notification_action_enum_matches_server_closed_list() {
        let spec = include_str!("../../../../../docs/api/openapi.yaml");
        let schema_pos = spec
            .find("    AgentOwnerNotification:\n")
            .expect("AgentOwnerNotification schema in openapi.yaml");
        let block = &spec[schema_pos..];
        let action_pos = block
            .find("        action:\n")
            .expect("action property in AgentOwnerNotification");
        let enum_line = block[action_pos..]
            .lines()
            .take(5)
            .find(|line| line.trim_start().starts_with("enum:"))
            .expect("enum line under AgentOwnerNotification.action");
        let raw_list = enum_line
            .split_once('[')
            .and_then(|(_, rest)| rest.rsplit_once(']'))
            .map(|(inside, _)| inside)
            .expect("inline enum list [..]");
        let openapi_values: Vec<&str> = raw_list
            .split(',')
            .map(|item| item.trim().trim_matches('"').trim_matches('\''))
            .filter(|item| !item.is_empty())
            .collect();
        let server_values: Vec<&str> = OwnerNoticeAction::ALL
            .iter()
            .map(|action| action.as_db_label())
            .collect();
        assert_eq!(
            openapi_values, server_values,
            "OpenAPI AgentOwnerNotification.action enum drifted from OwnerNoticeAction::ALL"
        );
    }

    #[test]
    fn team_profile_notice_line_includes_public_rename_and_hides_secrets_within_280_bytes() {
        let rename_only = team_agent_profile_owner_notice_line(
            "새 비서",
            &[TeamProfileChangedItem::DisplayName {
                before: "옛 비서".into(),
                after: "새 비서".into(),
            }],
        );
        assert!(rename_only.contains("옛 비서"), "{rename_only}");
        assert!(rename_only.contains("새 비서"), "{rename_only}");
        assert!(rename_only.len() <= MAX_OWNER_NOTICE_SUMMARY_BYTES);

        let mixed = team_agent_profile_owner_notice_line(
            "팀 도우미",
            &[
                TeamProfileChangedItem::Instructions,
                TeamProfileChangedItem::Model,
                TeamProfileChangedItem::Connection,
                TeamProfileChangedItem::Tools,
            ],
        );
        for expected in ["팀 도우미", "지시", "모델", "연결", "도구"] {
            assert!(mixed.contains(expected), "{expected} missing in {mixed}");
        }
        assert!(mixed.len() <= MAX_OWNER_NOTICE_SUMMARY_BYTES);

        // Extreme multi-byte UTF-8 input stays within 280 bytes and strips control chars.
        let extreme = team_agent_profile_owner_notice_line(
            &"가".repeat(200),
            &[
                TeamProfileChangedItem::DisplayName {
                    before: format!("{}\n\t", "가".repeat(200)),
                    after: "나".repeat(200),
                },
                TeamProfileChangedItem::Tagline,
                TeamProfileChangedItem::RoleLabel,
                TeamProfileChangedItem::Avatar,
                TeamProfileChangedItem::Status,
            ],
        );
        assert!(!extreme.is_empty());
        assert!(
            extreme.len() <= MAX_OWNER_NOTICE_SUMMARY_BYTES,
            "exceeded 280 bytes: {}",
            extreme.len()
        );
        assert!(!extreme.chars().any(char::is_control));

        // Realtime frame for profile_changed carries IDs and action only.
        let frame = owner_notification_broadcast_payload(
            NoticeFrame::Made,
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            Uuid::from_u128(4),
            Uuid::from_u128(5),
            OwnerNoticeAction::ProfileChanged,
            Uuid::from_u128(6),
            1_700_000_000_000,
        );
        assert_eq!(frame["data"]["payload"]["action"], "profile_changed");
        assert!(frame["data"]["payload"].get("summaryLine").is_none());
    }

    #[test]
    fn merge_owner_notice_audit_fields_preserves_existing_owner_member_id() {
        let existing = Uuid::from_u128(0xaa);
        let co_owner = Uuid::from_u128(0xbb);
        let mut detail = json!({ "owner_member_id": existing.to_string() });
        merge_owner_notice_audit_fields(
            &mut detail,
            &OwnerNotificationTarget::SkipOwnerAbsentOrInactive {
                owner_member_id: None,
            },
        );
        assert_eq!(detail["owner_member_id"], existing.to_string());
        assert_eq!(detail["owner_notified"], false);
        assert_eq!(
            detail["owner_notification_reason"],
            "owner_absent_or_inactive"
        );

        let mut fresh = json!({});
        merge_owner_notice_audit_fields(
            &mut fresh,
            &OwnerNotificationTarget::Notify {
                recipient_member_id: co_owner,
                agent_display_name: "팀 도우미".into(),
            },
        );
        assert_eq!(fresh["owner_notified"], true);
        assert_eq!(fresh["owner_member_id"], co_owner.to_string());
    }
}
