//! ADR-0239 D1 ~ D4 — the newest line of every conversation a person is in, for the phone's first screen.
//!
//! **One statement.** It starts at the viewer's own live memberships and reads `message` in the same statement, so the
//! floor of a 1:1 somebody left (`dm_leave_history_floor`, ADR-0177 D17) and the workspace boundary are the database's
//! to hold. That policy lets everything through when no requester is bound (background workers), so the statement
//! first asks whether `app.requester_member_id` is the viewer: unbound or somebody else is no rows at all.
//!
//! **Nothing is stored.** Every read is made from the messages as they are now: an edit shows the new words, a delete
//! shows the message before it.
//!
//! **What a line is**: the newest live message of the main flow — a top-level one, or a reply its author also sent to
//! the channel — that is not machine traffic. A room without one is left out: a group DM nobody has written in is
//! nobody's to see but its creator's (ADR-0221 D8).

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// How many conversations one read carries, and the most a caller may ask for (the channel list's own maximum).
pub const LATEST_LIMIT_MAX: i64 = 500;
/// Characters of a line's words.
pub const LATEST_TEXT_CHARS: usize = 80;
/// How long the statement may run. One room with a long tail of replies must not hold everybody's first screen.
pub const LATEST_TIMEOUT_MS: u32 = 2_000;

/// Characters of a body that leave the database. Far more than are shown: a link is masked by what stands in front of
/// its code, so a code that reached the first [`LATEST_TEXT_CHARS`] has that in here too. A body cut here may end inside
/// a code, which [`crate::invite_link::mask_links_of_first`] knows.
const BODY_READ_CHARS: usize = 2_000;

/// The newest line of one conversation, as this viewer may read it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LatestLine {
    pub channel_id: Uuid,
    pub message_id: Uuid,
    pub seq: i64,
    pub author_member_id: Uuid,
    /// `message.type`, as the history spells it.
    pub message_type: String,
    /// `props.kind` when it is a card's: that and nothing else of the card. A sender may put any string there, so only a
    /// short plain name (`[a-z0-9_.]`, 64 characters) leaves the database, and nothing longer weighs on the answer.
    pub card_kind: Option<String>,
    /// Only a `text` message's own words. An approval card has a body too, and it is not shown here.
    pub text: Option<String>,
    pub edited: bool,
    pub created_at: DateTime<Utc>,
    /// Completed files on it, counted by kind. Never a name (ADR-0231 D5).
    pub images: i64,
    pub videos: i64,
    pub files: i64,
}

const LATEST_SQL: &str = "\
WITH viewer AS ( \
  SELECT wm.member_id, (wm.role::text = 'guest') AS is_guest \
    FROM workspace_membership wm \
    JOIN member v ON v.workspace_id = wm.workspace_id AND v.id = wm.member_id \
   WHERE wm.workspace_id = $1 AND wm.member_id = $2 \
     AND v.status = 'active' AND v.deleted_at IS NULL \
     AND lower(NULLIF(current_setting('app.requester_member_id', true), '')) = ($2::uuid)::text \
) \
SELECT c.id AS channel_id, last.*, \
       (viewer.is_guest OR ms.role::text = 'guest') AS viewer_is_guest, \
       files.images, files.videos, files.total \
  FROM viewer \
  JOIN membership ms \
    ON ms.workspace_id = $1 AND ms.member_id = viewer.member_id AND ms.left_at IS NULL \
  JOIN channel c \
    ON c.workspace_id = ms.workspace_id AND c.id = ms.channel_id AND c.archived_at IS NULL \
 CROSS JOIN LATERAL ( \
       SELECT m.id AS message_id, m.seq, m.author_member_id, m.type::text AS message_type, \
              CASE WHEN m.type = 'text' THEN left(m.body, $4) END AS body, \
              jsonb_build_object( \
                'kind', CASE WHEN m.props->>'kind' ~ '^[a-z0-9_.]{1,64}$' THEN m.props->'kind' END, \
                'source', left(m.props->>'source', 65), \
                'subscription_notice', left(m.props->>'subscription_notice', 65)) AS props, \
              (m.edited_at IS NOT NULL) AS edited, m.created_at \
         FROM message m \
        WHERE m.workspace_id = c.workspace_id AND m.channel_id = c.id \
          AND m.deleted_at IS NULL AND m.state <> 'deleted' \
          AND (m.root_id IS NULL OR m.also_in_channel) \
          AND m.type NOT IN ('tool_call', 'tool_result', 'system') \
          AND (m.props->>'kind') IS DISTINCT FROM 'work_session' \
        ORDER BY m.seq DESC \
        LIMIT 1) last \
  LEFT JOIN LATERAL ( \
       SELECT count(*) FILTER (WHERE a.mime LIKE 'image/%' AND a.mime NOT LIKE 'image/svg%') AS images, \
              count(*) FILTER (WHERE a.mime LIKE 'video/%') AS videos, \
              count(*) AS total \
         FROM attachment a \
        WHERE a.workspace_id = c.workspace_id AND a.message_id = last.message_id \
          AND a.status = 'complete') files ON true \
 ORDER BY last.created_at DESC, c.id \
 LIMIT $3";

/// The newest line of each conversation `viewer` is in, newest first. Three settings of this transaction go with it:
/// * a time limit;
/// * no just-in-time compilation: the per-room estimate is high enough to set it off, and compiling costs many times
///   what the statement does;
/// * no sorting where an index has the order. The read policies make the planner expect no row in a room, and then it
///   would rather read and sort every message of the room (300 rooms: seconds, not milliseconds) than walk
///   `message_channel_seq_idx` from its end and stop at the first. The one sort left, of the lines themselves, has no
///   index to come from and stays.
///
/// They hold until the transaction ends, so call this as its **last** statement.
pub async fn latest_lines_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    limit: i64,
) -> Result<Vec<LatestLine>, DbError> {
    sqlx::query(
        "SELECT set_config('statement_timeout', $1, true), set_config('jit', 'off', true), \
                set_config('enable_sort', 'off', true)",
    )
    .bind(format!("{LATEST_TIMEOUT_MS}ms"))
    .execute(&mut *conn)
    .await?;
    let rows = sqlx::query(LATEST_SQL)
        .bind(workspace_id)
        .bind(viewer)
        .bind(limit.clamp(1, LATEST_LIMIT_MAX))
        .bind(BODY_READ_CHARS as i32)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(decode_line)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

fn decode_line(row: &sqlx::postgres::PgRow) -> Result<LatestLine, sqlx::Error> {
    let body: Option<String> = row.try_get("body")?;
    let props: Value = row.try_get("props")?;
    let (images, videos): (i64, i64) = (row.try_get("images")?, row.try_get("videos")?);
    Ok(LatestLine {
        channel_id: row.try_get("channel_id")?,
        message_id: row.try_get("message_id")?,
        seq: row.try_get("seq")?,
        author_member_id: row.try_get("author_member_id")?,
        message_type: row.try_get("message_type")?,
        card_kind: props["kind"].as_str().map(str::to_string),
        text: line_text(body.as_deref(), &props, row.try_get("viewer_is_guest")?),
        edited: row.try_get("edited")?,
        created_at: row.try_get("created_at")?,
        images,
        videos,
        files: row.try_get::<i64, _>("total")? - images - videos,
    })
}

/// The words of a `text` message on the list, in this order: the sentence without a name for a guest of this room
/// (#6521), no invite link — the team AI's own message says so by its kind, and gives no words at all — then the
/// inbox's shortening, whose cut comes last. The one place a body becomes a line.
fn line_text(body: Option<&str>, props: &Value, viewer_is_guest: bool) -> Option<String> {
    if crate::invite_link::is_marked(props) {
        return None;
    }
    let nameless = viewer_is_guest
        .then(|| crate::message::guest_redacted_subscription_notice_body(props))
        .flatten();
    let body = nameless.or(body)?;
    let masked = crate::invite_link::mask_links_of_first(body, BODY_READ_CHARS);
    Some(crate::inbox::make_preview_within(
        Some(&masked),
        LATEST_TEXT_CHARS,
    ))
    .filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const LINK: &str = "https://oort.example/join?code=Ab3-_xQ7zK9";

    #[test]
    fn a_line_gives_no_link_no_owner_name_and_no_more_than_it_says() {
        let text = |body: &str| line_text(Some(body), &json!({}), false);
        assert_eq!(
            text("  안녕\n\n하세요 {{ref:1}}"),
            Some("안녕 하세요 [참조]".into())
        );
        assert_eq!(text(" \n "), None);
        assert_eq!(line_text(None, &json!({}), true), None);
        // A pasted link is masked wherever the cut falls: on it, inside it, or after it.
        for before in 0..=LATEST_TEXT_CHARS {
            let line = text(&format!("{} {LINK}", "가".repeat(before))).unwrap_or_default();
            assert!(!line.contains("Ab3"), "{before}: {line}");
            assert!(line.chars().count() <= LATEST_TEXT_CHARS + 1, "{line}");
        }
        // Also when the database cut the body inside the link: here the words before it are links themselves, so
        // that the cut one is still among the characters that are shown.
        for address in [
            LINK,
            "https://oort.example/?code=Ab3-_xQ7zK9mN8vB4xC6lJ1hG5fD3sA",
        ] {
            for cut in 0..address.len() {
                let room = BODY_READ_CHARS - cut - 1;
                let long = format!("https://oort.example/join?code={}", "x".repeat(room - 31));
                let body = format!("{long} {}", &address[..cut]);
                assert_eq!(body.chars().count(), BODY_READ_CHARS);
                let line = text(&body).unwrap_or_default();
                assert!(!line.contains("Ab3"), "{cut}: {line}");
                assert!(line.starts_with(crate::invite_link::PLACEHOLDER), "{line}");
            }
        }
        // Every shape the app takes for an invite (ADR-0243 D12).
        let shown = momo_test_support::shapes_shown_by(|body| text(body).expect("words"));
        assert_eq!(shown, Vec::<String>::new());
        let posted = crate::invite_link::body(LINK);
        assert_eq!(
            line_text(Some(&posted), &crate::invite_link::props(), false),
            None
        );
        let notice = json!({"source": crate::message::SUBSCRIPTION_NOTICE_SOURCE,
                            "subscription_notice": "non_owner"});
        let named = Some("주인별명 님의 개인 에이전트예요");
        assert!(line_text(named, &notice, false).is_some_and(|t| t.contains("주인별명")));
        assert!(line_text(named, &notice, true).is_some_and(|t| !t.contains("주인별명")));
    }

    #[test]
    fn the_statement_asks_who_is_bound_and_reads_messages_once() {
        assert!(LATEST_SQL.contains("current_setting('app.requester_member_id', true)"));
        assert_eq!(LATEST_SQL.matches("FROM message m").count(), 1);
        assert!(LATEST_SQL.contains("CASE WHEN m.type = 'text' THEN"));
        for name in ["a.name", "history_from_seq"] {
            assert!(!LATEST_SQL.contains(name), "{name}");
        }
    }
}
