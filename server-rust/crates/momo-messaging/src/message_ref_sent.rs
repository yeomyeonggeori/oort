//! ADR-0226 증보 E5 (#7207, 가13 ②) — 「보낸 곳」: the reverse read of origin rows.
//!
//! Given the ids of messages a person asked in, list the messages whose **origin** row points at
//! each (ADR-0226 D3: an origin row's target is the message that woke the root run). One statement
//! ([`SENT_PLACES_SQL`]) built from [`RESOLVE_MESSAGE_REFS_SQL`]'s own viewer CTEs, so the asked
//! message passes the same `visible_source` judgement (D5 predicates 1 ~ 4, closed on an unbound
//! viewer GUC) and every sent message is judged through the same `visible_message`.
//!
//! A sent place the viewer cannot see carries its state word alone — no row, message or channel id,
//! no time — and such places sort after the visible ones, so their place in the list says nothing
//! about when they were sent (E5). They still count toward `more` (R3 「+n」).

use std::collections::BTreeMap;
use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::message::MessageType;
use crate::message_ref::{
    make_ref_excerpt, RefViewer, ResolvedMessageRefState, RESOLVE_MESSAGE_REFS_SQL,
};

/// ADR-0226 증보 E5 · 시안 R3: cards shown per asked message; the rest is `more`.
pub const SENT_PLACES_SHOWN: i64 = 3;

/// The reverse read: resolve's viewer CTEs through `visible_source`, then the origin rows that
/// point at each visible asked message, each sent message judged through `visible_message`.
pub static SENT_PLACES_SQL: LazyLock<String> = LazyLock::new(|| {
    let (viewer_ctes, _) = RESOLVE_MESSAGE_REFS_SQL
        .split_once(" SELECT r.message_id, ")
        .expect("the resolve statement ends with its select over visible_source");
    format!(
        "{viewer_ctes}, \
sent AS ( \
  SELECT vs.message_id AS asked_id, sm.id AS sent_id, sm.channel_id, sm.seq, sm.root_id, \
         sm.author_member_id, sm.message_type, sm.body, sm.created_at, \
         CASE WHEN sm.id IS NULL THEN 'hidden' \
              WHEN sm.state = 'deleted' OR sm.deleted_at IS NOT NULL THEN 'deleted' \
              ELSE 'ready' END AS state \
    FROM visible_source vs \
    JOIN message_ref r ON r.workspace_id = $1::uuid AND r.role = 'origin' \
     AND r.kind = 'message' AND r.target_id = vs.message_id \
    LEFT JOIN visible_message sm ON sm.id = r.message_id \
), \
ranked AS ( \
  SELECT s.*, count(*) OVER (PARTITION BY s.asked_id) AS total, \
         row_number() OVER (PARTITION BY s.asked_id \
                            ORDER BY s.sent_id IS NULL, s.created_at, s.sent_id) AS place \
    FROM sent s \
) \
SELECT asked_id, state, total, channel_id, sent_id, seq, root_id, author_member_id, \
       message_type, body, created_at \
  FROM ranked WHERE place <= $6 ORDER BY asked_id, place"
    )
});

/// One 「보낸 곳」 card as the viewer may see it (same three states as resolve, D5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentPlace {
    pub state: ResolvedMessageRefState,
    /// `ready` and `deleted` only.
    pub channel_id: Option<Uuid>,
    /// The fields below are `ready` only.
    pub message_id: Option<Uuid>,
    pub seq: Option<i64>,
    pub root_id: Option<Uuid>,
    pub author_member_id: Option<Uuid>,
    pub message_type: Option<MessageType>,
    pub excerpt: Option<String>,
    pub created_at_ms: Option<i64>,
}

/// The first [`SENT_PLACES_SHOWN`] cards of one asked message and how many more there are.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SentPlaces {
    pub places: Vec<SentPlace>,
    pub more: i64,
}

/// Every id in `asked_ids` is a key; unreadable, absent, foreign, deleted, below-floor and
/// never-sent-from asked messages all map to the identical empty [`SentPlaces`]. One statement.
pub async fn list_sent_places_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: RefViewer<'_>,
    asked_ids: &[Uuid],
) -> Result<BTreeMap<Uuid, SentPlaces>, DbError> {
    let mut out: BTreeMap<Uuid, SentPlaces> = asked_ids
        .iter()
        .map(|id| (*id, SentPlaces::default()))
        .collect();
    if out.is_empty() {
        return Ok(out);
    }
    let unique: Vec<Uuid> = out.keys().copied().collect();
    let rows = sqlx::query(SENT_PLACES_SQL.as_str())
        .bind(workspace_id)
        .bind(viewer.member_id())
        .bind(viewer.kind_label())
        .bind(viewer.approved_channel_ids())
        .bind(&unique)
        .bind(SENT_PLACES_SHOWN)
        .fetch_all(&mut *conn)
        .await?;
    for row in rows {
        let state_raw: String = row.try_get("state")?;
        let state = match state_raw.as_str() {
            "ready" => ResolvedMessageRefState::Ready,
            "deleted" => ResolvedMessageRefState::Deleted,
            _ => ResolvedMessageRefState::Hidden,
        };
        let ready = state == ResolvedMessageRefState::Ready;
        let shown = state != ResolvedMessageRefState::Hidden;
        let message_type = match row.try_get::<Option<String>, _>("message_type")? {
            Some(label) if ready => MessageType::from_db_label(&label),
            _ => None,
        };
        let body: Option<String> = row.try_get("body")?;
        let created_at: Option<DateTime<Utc>> = row.try_get("created_at")?;
        let entry = out.entry(row.try_get("asked_id")?).or_default();
        entry.places.push(SentPlace {
            state,
            channel_id: row
                .try_get::<Option<Uuid>, _>("channel_id")?
                .filter(|_| shown),
            message_id: row.try_get::<Option<Uuid>, _>("sent_id")?.filter(|_| ready),
            seq: row.try_get::<Option<i64>, _>("seq")?.filter(|_| ready),
            root_id: row.try_get::<Option<Uuid>, _>("root_id")?.filter(|_| ready),
            author_member_id: row
                .try_get::<Option<Uuid>, _>("author_member_id")?
                .filter(|_| ready),
            excerpt: message_type.and_then(|mt| make_ref_excerpt(mt, body.as_deref())),
            message_type,
            created_at_ms: created_at.filter(|_| ready).map(|at| at.timestamp_millis()),
        });
        let total: i64 = row.try_get("total")?;
        entry.more = total - entry.places.len() as i64;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reverse_read_judges_with_the_resolve_statements_own_viewer_ctes() {
        let (ctes, _) = RESOLVE_MESSAGE_REFS_SQL
            .split_once(" SELECT r.message_id, ")
            .expect("split");
        assert!(SENT_PLACES_SQL.starts_with(ctes));
        assert!(ctes.contains("visible_source AS ("));
        assert!(!SENT_PLACES_SQL.contains(';'));
        assert_eq!(
            SENT_PLACES_SQL.matches("FROM message ").count()
                + SENT_PLACES_SQL.matches("JOIN message ").count(),
            1,
            "asked and sent messages are both read only through visible_message"
        );
        assert!(SENT_PLACES_SQL.contains("FROM visible_source vs"));
        assert!(SENT_PLACES_SQL.contains("LEFT JOIN visible_message sm"));
        assert!(SENT_PLACES_SQL.contains("r.role = 'origin'"));
    }
}
