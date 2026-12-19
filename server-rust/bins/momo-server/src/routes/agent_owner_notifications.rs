//! 개인 에이전트 관리자 멈춤 · 내보내기 주인 알림 (#6651, ADR-0229 D1-3 · R06).
//!
//! ```text
//! GET /v1/workspaces/{ws}/agent-owner-notifications?agentMemberId=&limit= → 200 {notifications}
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

use axum::extract::{Path, Query, State};
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_agent::approval::is_active_human_member_in_tx;
use momo_agent::{
    active_co_managing_owner_in_tx, load_agent_subject_any_status_in_tx, member_qualification_in_tx,
};
use momo_auth::Principal;
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_messaging::read_state_channel;
use momo_outbox::{emit_outbox, OutboxKind};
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
}

impl OwnerNoticeAction {
    pub const fn as_db_label(self) -> &'static str {
        match self {
            Self::Paused => "paused",
            Self::Resumed => "resumed",
            Self::Archived => "archived",
            Self::Restored => "restored",
            Self::Suspended => "suspended",
            Self::Removed => "removed",
        }
    }
}

/// Resolution result for whether a personal-agent admin action should notify
/// an owner, evaluated inside the same tenant transaction as the state change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnerNotificationTarget {
    /// Target is not a `Classified + Personal` agent (Team or Pending).
    SkipNotPersonal,
    /// Actor is the personal agent's own owner (0 self-notifications).
    SkipSelfAction,
    /// Target is a `Personal` agent owned by someone else, but that owner is
    /// absent, suspended, or departed — record absence in audit and still proceed.
    SkipOwnerAbsentOrInactive { owner_member_id: Option<Uuid> },
    /// Active non-deleted human owner distinct from `actor_member_id`.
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
            Self::SkipNotPersonal => None,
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

/// Build the single secret-free summary line stored in
/// `agent_owner_notification.summary_line` (`<= 280` UTF-8 bytes).
pub fn personal_agent_owner_notice_line(
    action: OwnerNoticeAction,
    agent_display_name: &str,
) -> String {
    let cleaned: String = agent_display_name
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>();
    let trimmed = cleaned.trim();
    let short_name: String = if trimmed.is_empty() {
        "개인 에이전트".to_string()
    } else {
        trimmed.chars().take(48).collect()
    };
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

/// Thin realtime broadcast payload sent to the owner's personal channel.
/// Carries IDs and action kind only: zero free-text or settings payload.
#[allow(clippy::too_many_arguments)]
pub fn owner_notification_broadcast_payload(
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
    let envelope = BroadcastPayload {
        idempotency_key: Some(format!(
            "{channel}:agent_owner_notice:{audit_log_id}:{recipient_member_id}"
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
    workspace_id: Uuid,
    notification_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    recipient_member_id: Uuid,
    action: OwnerNoticeAction,
    audit_log_id: Uuid,
) -> Result<(), DbError> {
    let payload = owner_notification_broadcast_payload(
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

fn clamp_limit(raw: Option<i64>) -> i64 {
    raw.unwrap_or(DEFAULT_OWNER_NOTIFICATION_LIMIT)
        .clamp(1, MAX_OWNER_NOTIFICATION_LIMIT)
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
    require_human(
        &principal,
        "agent owner notifications are for human members",
    )?;
    if full_person_session.is_none() {
        return Err(ApiError::forbidden(
            "agent owner notifications require a full person session",
        ));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_filter = match query.agent_member_id.as_deref() {
        None | Some("") => None,
        Some(raw) => {
            Some(Uuid::parse_str(raw).map_err(|_| ApiError::bad_request("invalid agentMemberId"))?)
        }
    };
    let limit = clamp_limit(query.limit);
    let viewer_id = principal.member_id;

    let outcome: DbRejectable<Vec<AgentOwnerNotificationDto>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(role) =
                    momo_messaging::active_workspace_role(conn, workspace_id, viewer_id).await?
                else {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human workspace member",
                    )));
                };
                if !is_active_human_member_in_tx(conn, viewer_id).await? {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human workspace member",
                    )));
                }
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
                let rows = sqlx::query(
                    "SELECT id, workspace_id, agent_member_id, actor_member_id, \
                            action, audit_log_id, summary_line, created_at, read_at \
                       FROM agent_owner_notification \
                      WHERE workspace_id = $1 \
                        AND recipient_member_id = $2 \
                        AND ($3::uuid IS NULL OR agent_member_id = $3) \
                        AND (agent_member_id = ANY($5) OR ($6 AND action = 'removed')) \
                      ORDER BY created_at DESC, id DESC \
                      LIMIT $4",
                )
                .bind(workspace_id)
                .bind(viewer_id)
                .bind(agent_filter)
                .bind(limit)
                .bind(&visible_agents)
                .bind(allow_removed_own)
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
                    });
                }
                Ok(Ok(notifications))
            })
        })
        .await;

    let notifications = settle_db("agent_owner_notifications.list", outcome)?;
    Ok(Json(AgentOwnerNotificationListResponse { notifications }))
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
    }
}
