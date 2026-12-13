//! ADR-0226 D1 · D5 · D6 · D10 (#6366, R2) — structured message reference stubs and
//! viewer-scoped resolution.
//!
//! Two distinct read shapes live here, and only one of them ever looks at a target:
//!
//! * [`list_message_ref_stubs_in_tx`] — projects the **stub** alone (`id`, `role`, `kind`),
//!   never selecting `target_id`, `run_id`, or `on_behalf_of_member_id`. Used on narrow-credential
//!   history reads (developer token, agent bearer, push-fetch token), Agent Port conversation reads,
//!   and message edit re-broadcasts.
//! * [`resolve_message_refs_in_tx`] — the **single** visibility judgement ([`RESOLVE_MESSAGE_REFS_SQL`]),
//!   one SQL statement for every call. Both the source message that carries a reference and the
//!   referenced target (message or channel) are judged through the same `visible_channel` /
//!   `visible_message` CTEs:
//!   1. same workspace (`workspace_id = $1`, backed by RLS `ws_isolation`);
//!   2. active workspace member (`workspace_membership` + `member.status = 'active'` + `deleted_at IS NULL`);
//!   3. current channel member (`membership.left_at IS NULL` — even for browse-listed public channels);
//!   4. message history floors (`dm_leave_history_floor` and `dm_agent_read_boundary`, enforced by
//!      reading `message` with the viewer's transaction GUC bound);
//!   5. for an agent viewer, channel in `approved_channel_ids`.
//!
//! **Fail-closed on unbound viewer GUC (D5 / I2).** Both existing `message` read policies let a
//! query through when `app.requester_member_id` / `app.agent_member_id` is empty. `viewer_ctx`
//! therefore requires the matching GUC to be non-empty and equal to the viewer's member id; an
//! unbound transaction yields zero rows for every source message and every target.
//!
//! **Permission before deletion (I2).** A target message's `deleted` state is computed only after it
//! passes `visible_message`. A deleted target the viewer cannot see (not a member, left, another
//! workspace, or below their leave/admission floor) fails the join and becomes `hidden`, byte-for-byte
//! identical to every other hidden case.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde::Serialize;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::message::MessageType;

/// ADR-0226 D10: maximum number of message ids accepted in one batch resolve request.
pub const MAX_RESOLVE_MESSAGE_IDS: usize = 50;

/// ADR-0226 D5 · D10: maximum length of a resolved text target excerpt, in Unicode scalar values.
pub const MESSAGE_REF_EXCERPT_CHARS: usize = 80;

/// Why a message carries a reference row (`message_ref.role`, ADR-0226 D1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageRefRole {
    Origin,
    Mention,
}

impl MessageRefRole {
    pub fn as_db_label(self) -> &'static str {
        match self {
            MessageRefRole::Origin => "origin",
            MessageRefRole::Mention => "mention",
        }
    }

    pub fn from_db_label(label: &str) -> Option<Self> {
        match label {
            "origin" => Some(MessageRefRole::Origin),
            "mention" => Some(MessageRefRole::Mention),
            _ => None,
        }
    }
}

/// What kind of entity a reference points at (`message_ref.kind`, ADR-0226 D1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageRefKind {
    Message,
    Channel,
}

impl MessageRefKind {
    pub fn as_db_label(self) -> &'static str {
        match self {
            MessageRefKind::Message => "message",
            MessageRefKind::Channel => "channel",
        }
    }

    pub fn from_db_label(label: &str) -> Option<Self> {
        match label {
            "message" => Some(MessageRefKind::Message),
            "channel" => Some(MessageRefKind::Channel),
            _ => None,
        }
    }
}

/// The non-sensitive placeholder attached to message projections and realtime frames (ADR-0226 D5).
///
/// Carries only the reference row id, role, and kind — structurally incapable of holding a target
/// id, display name, channel name, excerpt, timestamp, or `on_behalf_of_member_id` (I1 ②).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRefStub {
    pub id: Uuid,
    pub role: MessageRefRole,
    pub kind: MessageRefKind,
}

/// Visibility outcome of one resolved reference row for a specific viewer (ADR-0226 D5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolvedMessageRefState {
    Ready,
    Deleted,
    Hidden,
}

impl ResolvedMessageRefState {
    pub fn as_wire_label(self) -> &'static str {
        match self {
            ResolvedMessageRefState::Ready => "ready",
            ResolvedMessageRefState::Deleted => "deleted",
            ResolvedMessageRefState::Hidden => "hidden",
        }
    }

    fn from_sql_label(label: &str) -> Option<Self> {
        match label {
            "ready" => Some(ResolvedMessageRefState::Ready),
            "deleted" => Some(ResolvedMessageRefState::Deleted),
            "hidden" => Some(ResolvedMessageRefState::Hidden),
            _ => None,
        }
    }
}

/// Viewer-resolved details for one reference row (ADR-0226 D5).
///
/// Names (channel name, author display name, requester display name) and URLs are deliberately
/// absent: the client resolves ids against its own channel list / roster and navigates only through
/// in-app routes (D5 · I5 ①).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedMessageRef {
    pub id: Uuid,
    pub role: MessageRefRole,
    pub kind: MessageRefKind,
    pub state: ResolvedMessageRefState,
    /// Present only on `origin` rows and only when the viewer is not a guest (D5 · owner E).
    pub on_behalf_of_member_id: Option<Uuid>,
    /// Present on `ready` (message or channel) and `deleted` (message) only; `None` on `hidden`.
    pub channel_id: Option<Uuid>,
    /// Present on `ready` + `kind == Message` only.
    pub message_id: Option<Uuid>,
    /// Present on `ready` + `kind == Message` only.
    pub seq: Option<i64>,
    /// Present on `ready` + `kind == Message` when the target is a thread reply.
    pub root_id: Option<Uuid>,
    /// Present on `ready` + `kind == Message` only.
    pub author_member_id: Option<Uuid>,
    /// Present on `ready` + `kind == Message` only; carries the non-text type marker as well.
    pub message_type: Option<MessageType>,
    /// Present on `ready` + `kind == Message` + `message_type == Text` with non-whitespace body,
    /// collapsed and cut to at most [`MESSAGE_REF_EXCERPT_CHARS`] characters.
    pub excerpt: Option<String>,
    /// Present on `ready` + `kind == Message` only (epoch milliseconds).
    pub created_at_ms: Option<i64>,
}

impl ResolvedMessageRef {
    /// Extract the non-sensitive stub from a resolved reference row.
    pub fn stub(&self) -> MessageRefStub {
        MessageRefStub {
            id: self.id,
            role: self.role,
            kind: self.kind,
        }
    }
}

/// The authenticated viewer on whose behalf [`resolve_message_refs_in_tx`] judges visibility.
///
/// The database transaction must already carry the matching `SET LOCAL` GUC
/// (`app.requester_member_id` for [`RefViewer::Human`], `app.agent_member_id` for
/// [`RefViewer::Agent`]); otherwise the statement closes and returns nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefViewer<'a> {
    Human {
        member_id: Uuid,
    },
    Agent {
        member_id: Uuid,
        approved_channel_ids: &'a [Uuid],
    },
}

impl<'a> RefViewer<'a> {
    pub(crate) fn member_id(self) -> Uuid {
        match self {
            RefViewer::Human { member_id } | RefViewer::Agent { member_id, .. } => member_id,
        }
    }

    pub(crate) fn kind_label(self) -> &'static str {
        match self {
            RefViewer::Human { .. } => "human",
            RefViewer::Agent { .. } => "agent",
        }
    }

    pub(crate) fn approved_channel_ids(self) -> &'a [Uuid] {
        match self {
            RefViewer::Human { .. } => &[],
            RefViewer::Agent {
                approved_channel_ids,
                ..
            } => approved_channel_ids,
        }
    }
}

/// Collapse whitespace and cut a text message body to at most [`MESSAGE_REF_EXCERPT_CHARS`]
/// Unicode scalar values. Non-text messages and empty/whitespace-only bodies return `None`
/// (clients render the `message_type` marker in the viewer's locale).
pub fn make_ref_excerpt(message_type: MessageType, body: Option<&str>) -> Option<String> {
    if message_type != MessageType::Text {
        return None;
    }
    let collapsed: String = body?.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.chars().count() <= MESSAGE_REF_EXCERPT_CHARS {
        Some(collapsed)
    } else {
        Some(collapsed.chars().take(MESSAGE_REF_EXCERPT_CHARS).collect())
    }
}

/// Read only the non-sensitive stub columns (`id`, `role`, `kind`) for `message_ids`.
///
/// Callers must pass only live (non-deleted) message ids they already authorized (e.g., from a
/// history page or edit projection). This query never selects `target_id`, `run_id`, or
/// `on_behalf_of_member_id` and never reads `message`.
pub async fn list_message_ref_stubs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_ids: &[Uuid],
) -> Result<BTreeMap<Uuid, Vec<MessageRefStub>>, DbError> {
    let mut out: BTreeMap<Uuid, Vec<MessageRefStub>> = BTreeMap::new();
    if message_ids.is_empty() {
        return Ok(out);
    }
    let mut unique: Vec<Uuid> = message_ids.to_vec();
    unique.sort_unstable();
    unique.dedup();
    let rows = sqlx::query(
        "SELECT message_id, id, role, kind \
           FROM message_ref \
          WHERE workspace_id = $1 \
            AND message_id = ANY($2::uuid[]) \
          ORDER BY message_id, ordinal ASC",
    )
    .bind(workspace_id)
    .bind(&unique)
    .fetch_all(&mut *conn)
    .await?;
    for row in rows {
        let message_id: Uuid = row.try_get("message_id")?;
        let id: Uuid = row.try_get("id")?;
        let role_raw: String = row.try_get("role")?;
        let kind_raw: String = row.try_get("kind")?;
        let role = MessageRefRole::from_db_label(&role_raw).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                format!("unknown message_ref.role '{role_raw}'").into(),
            ))
        })?;
        let kind = MessageRefKind::from_db_label(&kind_raw).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                format!("unknown message_ref.kind '{kind_raw}'").into(),
            ))
        })?;
        out.entry(message_id)
            .or_default()
            .push(MessageRefStub { id, role, kind });
    }
    Ok(out)
}

/// The single SQL statement that judges both source-message readability and reference-target
/// readability (ADR-0226 D5 · I2 · I8).
///
/// Exposed as a constant so static contract tests can pin that:
/// * it is one statement (constant statement count across every hidden / empty case);
/// * `message` is read in exactly one CTE (`visible_message`), shared by source and target alike;
/// * `viewer_ctx` closes when the viewer's GUC (`app.requester_member_id` / `app.agent_member_id`)
///   is unbound or disagrees with `$2`;
/// * `deleted` is decided only after a target passes `visible_message`.
pub const RESOLVE_MESSAGE_REFS_SQL: &str = "\
WITH \
viewer_ctx AS ( \
  SELECT wm.workspace_id, \
         wm.member_id, \
         (wm.role::text = 'guest') AS is_ws_guest \
    FROM workspace_membership wm \
    JOIN member v \
      ON v.workspace_id = wm.workspace_id \
     AND v.id = wm.member_id \
   WHERE wm.workspace_id = $1::uuid \
     AND wm.member_id = $2::uuid \
     AND v.status = 'active' \
     AND v.deleted_at IS NULL \
     AND ( \
       ($3::text = 'human' AND lower(NULLIF(current_setting('app.requester_member_id', true), '')) = ($2::uuid)::text) \
       OR ($3::text = 'agent' AND lower(NULLIF(current_setting('app.agent_member_id', true), '')) = ($2::uuid)::text) \
     ) \
), \
visible_channel AS ( \
  SELECT vc.workspace_id, \
         vc.member_id, \
         vc.is_ws_guest, \
         ms.channel_id, \
         (ms.role::text = 'guest') AS is_channel_guest \
    FROM viewer_ctx vc \
    JOIN membership ms \
      ON ms.workspace_id = vc.workspace_id \
     AND ms.member_id = vc.member_id \
     AND ms.left_at IS NULL \
    JOIN channel c \
      ON c.workspace_id = vc.workspace_id \
     AND c.id = ms.channel_id \
   WHERE ($3::text <> 'agent' OR ms.channel_id = ANY($4::uuid[])) \
), \
visible_message AS NOT MATERIALIZED ( \
  SELECT m.id, \
         m.workspace_id, \
         m.channel_id, \
         m.seq, \
         m.root_id, \
         m.author_member_id, \
         m.type::text AS message_type, \
         m.state::text AS state, \
         m.body, \
         m.props, \
         m.created_at, \
         m.deleted_at, \
         (vc.is_ws_guest OR vc.is_channel_guest) AS viewer_is_guest \
    FROM message m \
    JOIN visible_channel vc \
      ON vc.workspace_id = m.workspace_id \
     AND vc.channel_id = m.channel_id \
   WHERE m.workspace_id = $1::uuid \
), \
visible_source AS ( \
  SELECT src.id AS message_id, \
         src.viewer_is_guest \
    FROM (SELECT DISTINCT req_id FROM unnest($5::uuid[]) AS req(req_id)) ids \
    JOIN visible_message src \
      ON src.id = ids.req_id \
   WHERE src.state <> 'deleted' \
     AND src.deleted_at IS NULL \
) \
SELECT r.message_id, \
       r.id AS ref_id, \
       r.role, \
       r.kind, \
       CASE WHEN vs.viewer_is_guest THEN NULL ELSE r.on_behalf_of_member_id END AS on_behalf_of_member_id, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL THEN \
           CASE \
             WHEN tm.state = 'deleted' OR tm.deleted_at IS NOT NULL THEN 'deleted' \
             ELSE 'ready' \
           END \
         WHEN r.kind = 'channel' AND tc.channel_id IS NOT NULL THEN 'ready' \
         ELSE 'hidden' \
       END AS state, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL THEN tm.channel_id \
         WHEN r.kind = 'channel' AND tc.channel_id IS NOT NULL THEN tc.channel_id \
         ELSE NULL \
       END AS target_channel_id, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL \
          AND tm.state <> 'deleted' AND tm.deleted_at IS NULL \
         THEN tm.id \
         ELSE NULL \
       END AS target_message_id, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL \
          AND tm.state <> 'deleted' AND tm.deleted_at IS NULL \
         THEN tm.seq \
         ELSE NULL \
       END AS target_seq, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL \
          AND tm.state <> 'deleted' AND tm.deleted_at IS NULL \
         THEN tm.root_id \
         ELSE NULL \
       END AS target_root_id, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL \
          AND tm.state <> 'deleted' AND tm.deleted_at IS NULL \
         THEN tm.author_member_id \
         ELSE NULL \
       END AS target_author_member_id, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL \
          AND tm.state <> 'deleted' AND tm.deleted_at IS NULL \
         THEN tm.message_type \
         ELSE NULL \
       END AS target_message_type, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL \
          AND tm.state <> 'deleted' AND tm.deleted_at IS NULL \
          AND tm.message_type = 'text' \
         THEN CASE \
                WHEN vs.viewer_is_guest \
                 AND tm.props->>'source' = 'server.subscription_agent.notice.v1' \
                 AND tm.props->>'subscription_notice' = 'non_owner' \
                THEN '개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요.' \
                WHEN vs.viewer_is_guest \
                 AND tm.props->>'source' = 'server.subscription_agent.notice.v1' \
                 AND tm.props->>'subscription_notice' = 'connector_non_owner' \
                THEN '이 에이전트는 주인의 앱 권한으로 움직여서, 주인만 부를 수 있어요.' \
                ELSE tm.body \
              END \
         ELSE NULL \
       END AS target_body, \
       CASE \
         WHEN r.kind = 'message' AND tm.id IS NOT NULL \
          AND tm.state <> 'deleted' AND tm.deleted_at IS NULL \
         THEN tm.created_at \
         ELSE NULL \
       END AS target_created_at \
  FROM visible_source vs \
  JOIN message_ref r \
    ON r.workspace_id = $1::uuid \
   AND r.message_id = vs.message_id \
  LEFT JOIN visible_message tm \
    ON r.kind = 'message' \
   AND tm.id = r.target_id \
  LEFT JOIN visible_channel tc \
    ON r.kind = 'channel' \
   AND tc.channel_id = r.target_id \
 ORDER BY r.message_id, r.ordinal ASC";

/// Resolve all references carried by `message_ids` for `viewer`, inside a tenant transaction whose
/// viewer GUC is already bound.
///
/// Every id in `message_ids` appears as a key in the returned map; unreadable, absent, foreign,
/// deleted, below-floor, and ref-less messages all map to an identical empty `Vec`. When
/// `message_ids` is non-empty, this executes [`RESOLVE_MESSAGE_REFS_SQL`] — **one statement**,
/// regardless of which visibility branch any id hits.
pub async fn resolve_message_refs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: RefViewer<'_>,
    message_ids: &[Uuid],
) -> Result<BTreeMap<Uuid, Vec<ResolvedMessageRef>>, DbError> {
    let mut out: BTreeMap<Uuid, Vec<ResolvedMessageRef>> = BTreeMap::new();
    for &id in message_ids {
        out.entry(id).or_default();
    }
    if out.is_empty() {
        return Ok(out);
    }
    let unique: Vec<Uuid> = out.keys().copied().collect();

    let rows = sqlx::query(RESOLVE_MESSAGE_REFS_SQL)
        .bind(workspace_id)
        .bind(viewer.member_id())
        .bind(viewer.kind_label())
        .bind(viewer.approved_channel_ids())
        .bind(&unique)
        .fetch_all(&mut *conn)
        .await?;

    for row in rows {
        let message_id: Uuid = row.try_get("message_id")?;
        let ref_id: Uuid = row.try_get("ref_id")?;
        let role_raw: String = row.try_get("role")?;
        let kind_raw: String = row.try_get("kind")?;
        let state_raw: String = row.try_get("state")?;

        let role = MessageRefRole::from_db_label(&role_raw).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                format!("unknown message_ref.role '{role_raw}'").into(),
            ))
        })?;
        let kind = MessageRefKind::from_db_label(&kind_raw).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                format!("unknown message_ref.kind '{kind_raw}'").into(),
            ))
        })?;
        let state = ResolvedMessageRefState::from_sql_label(&state_raw).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                format!("unknown resolved message ref state '{state_raw}'").into(),
            ))
        })?;

        let on_behalf_of_member_id: Option<Uuid> = row.try_get("on_behalf_of_member_id")?;
        let target_channel_id: Option<Uuid> = row.try_get("target_channel_id")?;
        let target_message_id: Option<Uuid> = row.try_get("target_message_id")?;
        let target_seq: Option<i64> = row.try_get("target_seq")?;
        let target_root_id: Option<Uuid> = row.try_get("target_root_id")?;
        let target_author_member_id: Option<Uuid> = row.try_get("target_author_member_id")?;
        let target_message_type_raw: Option<String> = row.try_get("target_message_type")?;
        let target_body: Option<String> = row.try_get("target_body")?;
        let target_created_at: Option<DateTime<Utc>> = row.try_get("target_created_at")?;

        let target_message_type = match target_message_type_raw.as_deref() {
            Some(label) => Some(MessageType::from_db_label(label).ok_or_else(|| {
                DbError::from(sqlx::Error::Decode(
                    format!("unknown target message_type '{label}'").into(),
                ))
            })?),
            None => None,
        };

        let resolved = match state {
            ResolvedMessageRefState::Hidden => ResolvedMessageRef {
                id: ref_id,
                role,
                kind,
                state,
                on_behalf_of_member_id,
                channel_id: None,
                message_id: None,
                seq: None,
                root_id: None,
                author_member_id: None,
                message_type: None,
                excerpt: None,
                created_at_ms: None,
            },
            ResolvedMessageRefState::Deleted => ResolvedMessageRef {
                id: ref_id,
                role,
                kind,
                state,
                on_behalf_of_member_id,
                channel_id: target_channel_id,
                message_id: None,
                seq: None,
                root_id: None,
                author_member_id: None,
                message_type: None,
                excerpt: None,
                created_at_ms: None,
            },
            ResolvedMessageRefState::Ready => {
                let excerpt =
                    target_message_type.and_then(|mt| make_ref_excerpt(mt, target_body.as_deref()));
                ResolvedMessageRef {
                    id: ref_id,
                    role,
                    kind,
                    state,
                    on_behalf_of_member_id,
                    channel_id: target_channel_id,
                    message_id: target_message_id,
                    seq: target_seq,
                    root_id: target_root_id,
                    author_member_id: target_author_member_id,
                    message_type: target_message_type,
                    excerpt,
                    created_at_ms: target_created_at.map(|at| at.timestamp_millis()),
                }
            }
        };

        out.entry(message_id).or_default().push(resolved);
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpt_collapses_whitespace_cuts_at_80_chars_and_skips_non_text() {
        assert_eq!(
            make_ref_excerpt(MessageType::Text, Some("  안녕\n\n  하세요  ")),
            Some("안녕 하세요".to_string())
        );
        assert_eq!(make_ref_excerpt(MessageType::Text, Some("   \n\t ")), None);
        assert_eq!(make_ref_excerpt(MessageType::Text, None), None);

        let exact_80 = "가".repeat(80);
        assert_eq!(
            make_ref_excerpt(MessageType::Text, Some(&exact_80)),
            Some(exact_80)
        );

        let over_80 = "한".repeat(95);
        let cut = make_ref_excerpt(MessageType::Text, Some(&over_80)).expect("cut");
        assert_eq!(cut.chars().count(), 80);
        assert_eq!(cut, "한".repeat(80));

        for non_text in [
            MessageType::ToolCall,
            MessageType::ToolResult,
            MessageType::Diff,
            MessageType::Artifact,
            MessageType::ApprovalRequest,
            MessageType::System,
        ] {
            assert_eq!(
                make_ref_excerpt(non_text, Some("secret body")),
                None,
                "{non_text:?} must carry a type marker instead of an excerpt"
            );
        }
    }

    #[test]
    fn stub_serializes_only_id_role_and_kind() {
        let stub = MessageRefStub {
            id: Uuid::from_u128(7),
            role: MessageRefRole::Origin,
            kind: MessageRefKind::Message,
        };
        let json = serde_json::to_value(stub).expect("serialize");
        let obj = json.as_object().expect("object");
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["id", "kind", "role"]);
        assert_eq!(obj["role"], "origin");
        assert_eq!(obj["kind"], "message");
    }

    #[test]
    fn resolve_sql_is_one_statement_with_one_message_read_and_bound_guc_gate() {
        assert!(
            !RESOLVE_MESSAGE_REFS_SQL.contains(';'),
            "resolve query must stay one SQL statement"
        );
        // `FROM message ` appears once — inside `visible_message` — shared by source and target.
        let message_reads = RESOLVE_MESSAGE_REFS_SQL.matches("FROM message ").count()
            + RESOLVE_MESSAGE_REFS_SQL.matches("JOIN message ").count();
        assert_eq!(
            message_reads, 1,
            "source and target must share the single visible_message read"
        );
        assert!(
            RESOLVE_MESSAGE_REFS_SQL.contains("current_setting('app.requester_member_id', true)")
        );
        assert!(RESOLVE_MESSAGE_REFS_SQL.contains("current_setting('app.agent_member_id', true)"));
        assert!(RESOLVE_MESSAGE_REFS_SQL.contains("v.status = 'active'"));
        assert!(RESOLVE_MESSAGE_REFS_SQL.contains("v.deleted_at IS NULL"));
        assert!(RESOLVE_MESSAGE_REFS_SQL.contains("ms.left_at IS NULL"));
        assert!(RESOLVE_MESSAGE_REFS_SQL.contains("ms.channel_id = ANY($4::uuid[])"));
        assert!(RESOLVE_MESSAGE_REFS_SQL.contains("JOIN visible_message src"));
        assert!(RESOLVE_MESSAGE_REFS_SQL.contains("LEFT JOIN visible_message tm"));
    }
}
