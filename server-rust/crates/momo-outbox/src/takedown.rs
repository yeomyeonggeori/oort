//! The outbox half of taking a message out of the broker's history (ADR-0241 D7 · §10, #8175). `momo_relay::takedown` is the
//! other half and documents the order.
//!
//! The row is the ordinary frame that announces a message was taken down ([`TAKEDOWN_EVENT`]): nothing else is written for
//! it, so a row from an older server is worked on the same way. Two things set it apart from every other frame:
//!
//! - **It is never given up.** Claiming it only pushes `available_at` forward (a lease), as for a release
//!   ([`crate::release`]): a relay that dies with it in hand leaves a row that comes back by itself.
//! - **Frames look out for it.** `outbox.id` tells what was written before it: everything a message says is written under a
//!   lock on that message, and so is its takedown. A frame that is sent later than a takedown it should have come before
//!   ([`overtaken_by_a_takedown`]) may have put something back.

use std::collections::HashSet;

use sqlx::PgPool;
use uuid::Uuid;

/// `data.type` of the frame that announces a message was taken down.
pub const TAKEDOWN_EVENT: &str = "message.deleted";
/// How long a claimed takedown is out of reach of another claim. A second relay that gets it in hand too does no harm:
/// both calls are safe to repeat.
pub const TAKEDOWN_LEASE_SECONDS: i32 = 30;

/// A frame that the broker has taken, and the room it is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SentFrame {
    pub id: i64,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
}

/// Reads the rows after the oldest of the frames, by primary key: next to nothing, unless a frame was tried for minutes.
const OVERTAKEN_SQL: &str = "WITH takedown AS MATERIALIZED ( \
         SELECT d.id, d.workspace_id, d.partition_key FROM outbox d \
          WHERE d.id > $4 \
            AND d.kind = 'broadcast' \
            AND d.method = 'publish' \
            AND d.attempts > 0 \
            AND d.partition_key = ANY($3) \
            AND d.payload->'data'->>'type' = $5 \
            AND d.id <> ALL($6) \
     ) \
     SELECT DISTINCT f.id \
       FROM unnest($1::bigint[], $2::uuid[], $3::uuid[]) AS f (id, workspace_id, channel_id) \
       JOIN takedown d \
         ON d.id > f.id AND d.workspace_id = f.workspace_id AND d.partition_key = f.channel_id";

/// Of `frames`, the ones a takedown in the same room was written after, if somebody has had that takedown in hand already.
/// One that nobody has claimed yet comes after the frame in any case. `in_hand` are the takedowns of the caller's own
/// batch, whose turn comes after the frame's as well.
pub async fn overtaken_by_a_takedown(
    pool: &PgPool,
    frames: &[SentFrame],
    in_hand: &[i64],
) -> Result<HashSet<i64>, sqlx::Error> {
    let Some(oldest) = frames.iter().map(|frame| frame.id).min() else {
        return Ok(HashSet::new());
    };
    let ids: Vec<i64> = frames.iter().map(|frame| frame.id).collect();
    let workspaces: Vec<Uuid> = frames.iter().map(|frame| frame.workspace_id).collect();
    let channels: Vec<Uuid> = frames.iter().map(|frame| frame.channel_id).collect();
    let overtaken: Vec<i64> = sqlx::query_scalar(OVERTAKEN_SQL)
        .bind(ids)
        .bind(workspaces)
        .bind(channels)
        .bind(oldest)
        .bind(TAKEDOWN_EVENT)
        .bind(in_hand)
        .fetch_all(pool)
        .await?;
    Ok(overtaken.into_iter().collect())
}
