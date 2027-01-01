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
use std::sync::LazyLock;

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
/// Carries only the reference row id, role, kind and ordinal (ADR-0226 증보 E3 — 0 is the origin row,
/// 1 ~ 5 the `{{ref:N}}` a picked row answers) — structurally incapable of holding a target id, display
/// name, channel name, excerpt, timestamp, or `on_behalf_of_member_id` (I1 ②).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRefStub {
    pub id: Uuid,
    pub role: MessageRefRole,
    pub kind: MessageRefKind,
    pub ordinal: i16,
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
    pub ordinal: i16,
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
            ordinal: self.ordinal,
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
    let masked = crate::invite_link::mask_links(body?);
    let collapsed: String = masked.split_whitespace().collect::<Vec<_>>().join(" ");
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
        "SELECT message_id, id, role, kind, ordinal \
           FROM message_ref \
          WHERE workspace_id = $1 \
            AND message_id = ANY($2::uuid[]) \
          ORDER BY message_id, ordinal ASC",
    )
    .bind(workspace_id)
    .bind(&unique)
    .fetch_all(&mut *conn)
    .await?;
    decode_stubs(rows, &mut out)?;
    Ok(out)
}

/// 홈 · 검색 · 고정의 답에 싣는 표시예요(ADR-0241 D5). 이 답들에는 글쓴이가 에이전트인 글의 부탁한 사람이 없어서, 앱이 표시를 보고 지금 있는
/// 풀기 길로 가릴지를 정해요. 규칙은 받은함과 같아요: 지운 글의 것과 게스트가 읽는 것은 없어요. 부탁한 사람은 여기에도 없어요.
pub async fn list_message_ref_stubs_for_viewer_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    message_ids: &[Uuid],
) -> Result<BTreeMap<Uuid, Vec<MessageRefStub>>, DbError> {
    let mut out: BTreeMap<Uuid, Vec<MessageRefStub>> = BTreeMap::new();
    if message_ids.is_empty() {
        return Ok(out);
    }
    let rows = sqlx::query(STUBS_FOR_VIEWER_SQL)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(message_ids)
        .fetch_all(&mut *conn)
        .await?;
    decode_stubs(rows, &mut out)?;
    Ok(out)
}

const STUBS_FOR_VIEWER_SQL: &str = "\
    SELECT r.message_id, r.id, r.role, r.kind, r.ordinal \
      FROM message_ref r \
      JOIN message m ON m.workspace_id = r.workspace_id AND m.id = r.message_id \
       AND m.deleted_at IS NULL AND m.state <> 'deleted' \
     WHERE r.workspace_id = $1 AND r.message_id = ANY($3::uuid[]) \
       AND NOT EXISTS (SELECT 1 FROM workspace_membership wm \
                        WHERE wm.workspace_id = $1 AND wm.member_id = $2 AND wm.role = 'guest') \
       AND NOT EXISTS (SELECT 1 FROM membership ms \
                        WHERE ms.workspace_id = $1 AND ms.channel_id = m.channel_id \
                          AND ms.member_id = $2 AND ms.left_at IS NULL AND ms.role = 'guest') \
     ORDER BY r.message_id, r.ordinal";

fn decode_stubs(
    rows: Vec<sqlx::postgres::PgRow>,
    out: &mut BTreeMap<Uuid, Vec<MessageRefStub>>,
) -> Result<(), DbError> {
    for row in rows {
        let message_id: Uuid = row.try_get("message_id")?;
        let id: Uuid = row.try_get("id")?;
        let role_raw: String = row.try_get("role")?;
        let kind_raw: String = row.try_get("kind")?;
        let ordinal: i16 = row.try_get("ordinal")?;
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
        out.entry(message_id).or_default().push(MessageRefStub {
            id,
            role,
            kind,
            ordinal,
        });
    }
    Ok(())
}

/// The single SQL statement that judges both source-message readability and reference-target
/// readability (ADR-0226 D5 · I2 · I8).
///
/// The viewer CTEs (`viewer_ctx` · `visible_channel` · `visible_message`) live in one constant,
/// [`REF_VIEWER_CTES`], shared with the pick check (#7206) — D5 「판정은 한 곳」.
///
/// Exposed so static contract tests can pin that:
/// * it is one statement (constant statement count across every hidden / empty case);
/// * `message` is read in exactly one CTE (`visible_message`), shared by source and target alike;
/// * `viewer_ctx` closes when the viewer's GUC (`app.requester_member_id` / `app.agent_member_id`)
///   is unbound or disagrees with `$2`;
/// * `deleted` is decided only after a target passes `visible_message`.
const REF_VIEWER_CTES: &str = "\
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
)";

/// [`REF_VIEWER_CTES`] followed by the resolve projection, built once.
pub static RESOLVE_MESSAGE_REFS_SQL: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{REF_VIEWER_CTES}, \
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
       r.ordinal, \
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
 ORDER BY r.message_id, r.ordinal ASC"
    )
});

/// ADR-0226 D10 · 증보 E2: the most references an agent may pick for one message.
pub const MAX_PICKED_REFS: usize = 5;

/// The ordinals of the `{{ref:N}}` markers (N = 1 ~ 5) **outside code**, in order (ADR-0226 증보 E1).
///
/// Never wider than the shared renderer (`packages/momo-core/src/features/timeline/markdown.ts`, web and
/// phone alike): a line is code when that parser's fences make it code (ported exactly — [`renderer_fence`])
/// **or** when a wider rule does (a fence opened inside a quote or a list item, closed only by the same mark
/// at least as long; a line indented four spaces), and a marker inside a line counts only when no backtick
/// run before it could open a code span that closes after it ([`inline_markers`]).
pub fn ref_markers(body: &str) -> Vec<i16> {
    let mut found = Vec::new();
    let (mut renderer, mut wide) = (None::<char>, None::<(u8, usize)>);
    for line in body.split('\n') {
        let fence_line = renderer_fence(line);
        let in_renderer_code = match renderer {
            Some(mark) => {
                if fence_line == Some((mark, true)) {
                    renderer = None;
                }
                true
            }
            None => match fence_line {
                Some((mark, _)) => {
                    renderer = Some(mark);
                    true
                }
                None => false,
            },
        };
        let lead = line.trim_start_matches([' ', '\t']);
        let in_wide_code = match wide {
            Some((mark, open)) => {
                let run = lead.bytes().take_while(|byte| *byte == mark).count();
                let indent = &line[..line.len() - lead.len()];
                if indent.len() <= 3
                    && !indent.contains('\t')
                    && run >= open
                    && lead[run..].trim().is_empty()
                {
                    wide = None;
                }
                true
            }
            None => {
                let opener = lead
                    .trim_start_matches(|c: char| " \t>-*+.)".contains(c) || c.is_ascii_digit());
                let mark = opener
                    .bytes()
                    .next()
                    .filter(|byte| matches!(byte, b'`' | b'~'));
                let run = mark.map_or(0, |mark| {
                    opener.bytes().take_while(|byte| *byte == mark).count()
                });
                if let (Some(mark), true) = (mark, run >= 3) {
                    wide = Some((mark, run));
                }
                wide.is_some()
            }
        };
        if in_renderer_code || in_wide_code || line.starts_with("    ") || line.starts_with('\t') {
            continue;
        }
        inline_markers(line, &mut found);
    }
    found
}

/// JavaScript's `\s`: Rust's whitespace less U+0085, plus U+FEFF (#7232).
fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// The shared parser's `FENCE` (`^\s{0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$`): the mark, and whether the info
/// string is empty (only such a line closes a fence, whatever its length).
fn renderer_fence(line: &str) -> Option<(char, bool)> {
    let lead = line.trim_start_matches(js_space);
    if line[..line.len() - lead.len()].chars().count() > 3 {
        return None;
    }
    let mark = lead
        .chars()
        .next()
        .filter(|mark| matches!(mark, '`' | '~'))?;
    let after = lead.trim_start_matches(mark);
    if lead.len() - after.len() < 3 {
        return None;
    }
    let info = after.trim_matches(js_space);
    info.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '+' | '-'))
        .then_some((mark, info.is_empty()))
}

/// Markers on one non-code line. The shared parser opens a code span at a backtick run (or what is left of
/// one) and closes it at the first equal run after it, whatever links or emphasis consume around it; so a
/// marker counts only when no backtick before it could reach past it.
fn inline_markers(line: &str, found: &mut Vec<i16>) {
    let bytes = line.as_bytes();
    let (mut i, mut reach) = (0, 0);
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let run = bytes[i..].iter().take_while(|byte| **byte == b'`').count();
            for n in 1..=run {
                if let Some(close) = line[i + run..].find(&"`".repeat(n)) {
                    reach = reach.max(i + run + close + n);
                }
            }
            i += run;
        } else if i >= reach
            && bytes[i..].starts_with(b"{{ref:")
            && matches!(bytes.get(i + 6), Some(b'1'..=b'5'))
            && bytes[i + 7..].starts_with(b"}}")
        {
            found.push(i16::from(bytes[i + 6] - b'0'));
            i += 9;
        } else {
            i += 1;
        }
    }
}

/// ADR-0226 증보 E4: what a `{{ref:N}}` marker reads as where a body leaves as plain text.
pub const REF_MARKER_WORD: &str = "[참조]";

/// ADR-0226 증보 E4 · I12: every `{{ref:N}}` (N = 1 ~ 5) becomes [`REF_MARKER_WORD`], never resolved —
/// before any cut, so no half marker is left. Search does the same in SQL (`search.rs` `SEARCH_FROM`).
pub fn ref_markers_as_word(text: &str) -> String {
    let (mut out, mut rest) = (String::with_capacity(text.len()), text);
    while let Some(at) = rest.find("{{ref:") {
        let tail = &rest.as_bytes()[at..];
        let marker = tail.len() >= 9 && matches!(tail[6], b'1'..=b'5') && tail[7..9] == *b"}}";
        out.push_str(&rest[..at]);
        out.push_str(if marker { REF_MARKER_WORD } else { "{{ref:" });
        rest = &rest[at + if marker { 9 } else { 6 }..];
    }
    out.push_str(rest);
    out
}

/// ADR-0226 증보 E2: the markers outside code are exactly `ordinals` (ascending), each once — so a
/// marker with no row, a row with no marker, a repeated N and a marker only inside code all fail.
pub fn ref_markers_pair(body: &str, ordinals: &[i16]) -> bool {
    let mut markers = ref_markers(body);
    markers.sort_unstable();
    markers == ordinals
}

/// The pick check on the resolve statement's own viewer CTEs ([`REF_VIEWER_CTES`]), so a pick is
/// judged by the same text that resolves it (D5).
static PICKS_READABLE_SQL: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{REF_VIEWER_CTES} SELECT count(*) FROM unnest($5::text[], $6::uuid[]) AS p(kind, target_id) \
          WHERE (p.kind = 'message' AND EXISTS (SELECT 1 FROM visible_message tm \
                  WHERE tm.id = p.target_id AND tm.state <> 'deleted' AND tm.deleted_at IS NULL)) \
             OR (p.kind = 'channel' AND EXISTS (SELECT 1 FROM visible_channel tc \
                  WHERE tc.channel_id = p.target_id))"
    )
});

/// ADR-0226 D4: can `viewer` read every picked target right now? One statement and one answer for
/// unreadable, missing, foreign, deleted and below-floor targets alike.
pub async fn picked_refs_readable_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: RefViewer<'_>,
    picks: &[(MessageRefKind, Uuid)],
) -> Result<bool, DbError> {
    let kinds: Vec<&str> = picks.iter().map(|(kind, _)| kind.as_db_label()).collect();
    let targets: Vec<Uuid> = picks.iter().map(|(_, target)| *target).collect();
    let readable: i64 = sqlx::query_scalar(PICKS_READABLE_SQL.as_str())
        .bind(workspace_id)
        .bind(viewer.member_id())
        .bind(viewer.kind_label())
        .bind(viewer.approved_channel_ids())
        .bind(&kinds)
        .bind(&targets)
        .fetch_one(&mut *conn)
        .await?;
    Ok(readable == picks.len() as i64)
}

/// ADR-0226 D4 · 증보 E2: append the picked rows of a just-sent message as ordinals 1 ~ n, in the
/// send's own transaction. Callers have already paired the markers and judged readability.
pub async fn insert_picked_refs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    picks: &[(MessageRefKind, Uuid)],
) -> Result<Vec<MessageRefStub>, DbError> {
    let mut stubs = Vec::with_capacity(picks.len());
    for (ordinal, (kind, target_id)) in (1_i16..).zip(picks) {
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO message_ref (workspace_id, message_id, ordinal, role, kind, target_id) \
             VALUES ($1, $2, $3, 'mention', $4, $5) RETURNING id",
        )
        .bind(workspace_id)
        .bind(message_id)
        .bind(ordinal)
        .bind(kind.as_db_label())
        .bind(target_id)
        .fetch_one(&mut *conn)
        .await?;
        stubs.push(MessageRefStub {
            id,
            role: MessageRefRole::Mention,
            kind: *kind,
            ordinal,
        });
    }
    Ok(stubs)
}

/// The ordinals of a message's picked rows, ascending — what an agent's edit must keep (증보 E2).
pub async fn picked_ref_ordinals_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Vec<i16>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT ordinal FROM message_ref \
          WHERE workspace_id = $1 AND message_id = $2 AND role = 'mention' ORDER BY ordinal",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?)
}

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

    let rows = sqlx::query(RESOLVE_MESSAGE_REFS_SQL.as_str())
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
        let ordinal: i16 = row.try_get("ordinal")?;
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
                ordinal,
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
                ordinal,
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
                    ordinal,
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

    /// ADR-0243 D12: a person's invite, in every shape the app takes for one, is not in this copy.
    #[test]
    fn a_reference_to_a_message_shows_no_invite() {
        let excerpt = |text: &str| make_ref_excerpt(MessageType::Text, Some(text)).expect("words");
        let shown = momo_test_support::shapes_shown_by(excerpt);
        assert_eq!(shown, Vec::<String>::new());
    }

    #[test]
    fn excerpt_collapses_whitespace_cuts_at_80_chars_and_skips_non_text() {
        assert_eq!(
            make_ref_excerpt(MessageType::Text, Some("  안녕\n\n  하세요  ")),
            Some("안녕 하세요".to_string())
        );
        assert_eq!(make_ref_excerpt(MessageType::Text, Some("   \n\t ")), None);
        assert_eq!(make_ref_excerpt(MessageType::Text, None), None);
        // An invite link is masked before the cut, wherever the cut falls on it (#4965).
        for before in 0..=MESSAGE_REF_EXCERPT_CHARS {
            let body = format!("{} https://oort.example/join?code=Ab3", "가".repeat(before));
            let excerpt = make_ref_excerpt(MessageType::Text, Some(&body)).expect("words");
            assert!(!excerpt.contains("http"), "{before}: {excerpt}");
        }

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
    fn stub_serializes_only_id_role_kind_and_ordinal() {
        let stub = MessageRefStub {
            id: Uuid::from_u128(7),
            role: MessageRefRole::Origin,
            kind: MessageRefKind::Message,
            ordinal: 0,
        };
        let json = serde_json::to_value(stub).expect("serialize");
        let obj = json.as_object().expect("object");
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["id", "kind", "ordinal", "role"]);
        assert_eq!(obj["ordinal"], 0);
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

    #[test]
    fn markers_pair_only_outside_code_once_each() {
        let pair = |body: &str, ordinals: &[i16]| ref_markers_pair(body, ordinals);
        assert!(pair("{{ref:1}} 보고 {{ref:2}}", &[1, 2]));
        assert!(pair("{{ref:2}} 먼저, 그다음 {{ref:1}}", &[1, 2]));
        assert!(pair("표시 없는 글", &[]));
        assert!(!pair("{{ref:1}}", &[1, 2]), "a row with no marker");
        assert!(!pair("{{ref:1}} {{ref:2}}", &[1]), "a marker with no row");
        assert!(!pair("{{ref:1}} {{ref:1}}", &[1]), "the same N twice");
        assert!(!pair("{{ref:1}}", &[]), "a marker without refs");
        for code in [
            "`{{ref:1}}`",
            "```\n{{ref:1}}\n```",
            "~~~\n{{ref:1}}",
            "    {{ref:1}}",
            "````\n```\n{{ref:1}}\n````",
            // The shared parser opens a fence on the second line of each (r1 M1): a list item, a quote, a
            // numbered item, an info string the parser refuses, and a reopened longer fence.
            "- ```\n```\n{{ref:1}}",
            "> ```\n```\n{{ref:1}}",
            "1. ```\n```\n{{ref:1}}",
            "```a`b\n```\n{{ref:1}}",
            "````\n```\n````\n{{ref:1}}",
            // …and an inline span it opens on what is left of a longer run.
            "``a```b``{{ref:1}}``",
            "[`a](https://x.test) `{{ref:1}}`",
            "```\n~~~\n{{ref:1}}\n```",
            "```\n    ```\n{{ref:1}}\n```",
            "> ```\n> {{ref:1}}\n> ```",
            "- ```\n  {{ref:1}}",
            // The parser's `\s` takes U+FEFF and not U+0085 (r2): a fence it opens, one it does not.
            "\u{feff}```\n{{ref:1}}",
            "- ```\n\u{85}```\n```\n{{ref:1}}",
            "```\n```\u{85}\n{{ref:1}}",
        ] {
            assert!(!pair(code, &[1]), "inside code: {code:?}");
            assert!(pair(code, &[]), "inside code is plain text: {code:?}");
        }
        for plain in [
            "{{ ref:1 }}",
            "{{REF:1}}",
            "{{ref:01}}",
            "{{ref:6}}",
            "{{ref:0}}",
        ] {
            assert!(ref_markers(plain).is_empty(), "not a marker: {plain:?}");
        }
        assert!(pair("`{{ref:1}}` 그리고 {{ref:1}}", &[1]));
        assert!(
            pair("```\n코드\n```\n{{ref:1}}", &[1]),
            "after a closed fence"
        );
        // What the shared parser shows as text is text here too.
        assert!(
            pair("`안 닫힘 {{ref:1}}", &[1]),
            "an unclosed backtick is literal"
        );
        assert!(
            pair("``a`\n{{ref:1}}", &[1]),
            "a code span never crosses a line"
        );
    }

    #[test]
    fn markers_leave_as_a_word_and_nothing_else_does() {
        assert_eq!(
            ref_markers_as_word("{{ref:1}}와 {{ref:5}}, {{ref:0}} {{ref:6}} {{ ref:1 }} {{ref:2"),
            "[참조]와 [참조], {{ref:0}} {{ref:6}} {{ ref:1 }} {{ref:2"
        );
        assert_eq!(ref_markers_as_word("{{ref:{{ref:3}}"), "{{ref:[참조]");
    }

    #[test]
    fn the_pick_check_judges_with_the_resolve_statements_own_viewer_ctes() {
        assert!(PICKS_READABLE_SQL.starts_with(REF_VIEWER_CTES));
        assert!(RESOLVE_MESSAGE_REFS_SQL.starts_with(REF_VIEWER_CTES));
        assert_eq!(
            REF_VIEWER_CTES.matches("FROM message ").count(),
            1,
            "the one message read is the shared visible_message CTE"
        );
        assert!(!PICKS_READABLE_SQL.contains(';'));
        assert_eq!(
            PICKS_READABLE_SQL.matches("FROM message ").count()
                + PICKS_READABLE_SQL.matches("JOIN message ").count(),
            1,
            "the pick check reads message only through visible_message"
        );
    }
}
