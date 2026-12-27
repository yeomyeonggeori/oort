//! Cutting the open realtime subscriptions of a member who stopped being in a room
//! (ADR-0221 D9 후속 서버-4, #5393).
//!
//! The subscribe proxy judges membership when a subscription **opens**. Nothing re-judges one that
//! is already open, so ending a membership has to end the subscription too. The transaction that
//! ends the membership writes a **release row** here; `momo-relay` turns it into Centrifugo's
//! `unsubscribe` (or `disconnect`) call.
//!
//! A release row is a `kind='broadcast'` outbox row with `method='unsubscribe'`, on the room's
//! partition (`partition_key = channel_id`): the relay's own feed, no new table and no new label.
//!
//! ## The order it guarantees
//!
//! While a release row is waiting, the relay publishes **nothing** to that room except the frames
//! named in the row's `before` list. The list is read inside the leaving transaction, so every frame
//! on it was committed before the leave was. A frame committed after the leave is never on it, and
//! any claim that can see the frame can also see the release row (its commit came first), so the
//! frame waits until the release has succeeded. This does not lean on `outbox.id` order, which is
//! insert order and not commit order.
//!
//! The other half — frames from before the leave still go out — is what `before` is for: a release
//! waits for them, but only while they are on their first attempt and for at most
//! [`BEFORE_FRAMES_GRACE_SECONDS`]. A stuck publish must not keep a leaver connected.
//!
//! ## It never gives up
//!
//! A release row stays `pending` until it has succeeded: claiming it only pushes `available_at`
//! forward (a lease), so a relay that dies mid-call leaves a row that comes back by itself. There is
//! no attempt limit, because giving up would let the leaver read on. A row that keeps failing shows
//! in the relay heartbeat (waiting rows only) and in the relay's error log.
//!
//! ## The second pass
//!
//! The proxy may have said yes just before the leave committed, with its answer reaching the broker
//! after the release ran. Centrifugo 6.9.1 was measured to drop such a half-open subscription by
//! itself, but nothing it documents promises that. So a successful release runs once more,
//! [`RECHECK_DELAY_SECONDS`] later (`method='unsubscribe.recheck'`), which holds no frames.

use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::emit::{emit_outbox, emit_outbox_batch, OutboxKind};

/// `outbox.method` of a release that has not succeeded yet. Its room is held.
pub const RELEASE_METHOD: &str = "unsubscribe";
/// `outbox.method` of the second pass. Holds nothing.
pub const RELEASE_RECHECK_METHOD: &str = "unsubscribe.recheck";
pub const RELEASE_SCHEMA: &str = "momo.realtime_release.v1";

/// How long a release waits for the frames committed before it.
pub const BEFORE_FRAMES_GRACE_SECONDS: i32 = 5;
/// Longer than the broker's subscribe-proxy timeout (Centrifugo default 1 s): any subscription the
/// proxy allowed before the leave committed is registered, or has failed, by then.
pub const RECHECK_DELAY_SECONDS: i32 = 3;
/// How long a claimed release is out of reach of another claim. Above the time the relay gives one
/// release (2 s).
pub const RELEASE_LEASE_SECONDS: i32 = 30;
/// Upper bound of one row's `before` list. Frames past it wait for the release instead (closed).
const BEFORE_LIMIT: i64 = 1000;

/// The payload of a release row: ids only. The relay builds the channel names. It deliberately has
/// no `channel` or `data`, so a relay that does not know this method cannot publish it as a frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RealtimeRelease {
    pub schema: String,
    pub member_id: Uuid,
    /// The room's agents: each has its own progress rail that room members may observe.
    pub agent_ids: Vec<Uuid>,
    /// The member left the workspace: end their connections, not only this room's subscriptions.
    pub disconnect: bool,
    /// Outbox ids of this room's frames that were committed before the leave and not yet claimed.
    pub before: Vec<i64>,
}

impl RealtimeRelease {
    fn new(member_id: Uuid, disconnect: bool) -> Self {
        RealtimeRelease {
            schema: RELEASE_SCHEMA.to_string(),
            member_id,
            agent_ids: Vec::new(),
            disconnect,
            before: Vec::new(),
        }
    }

    fn into_value(self) -> Result<serde_json::Value, sqlx::Error> {
        serde_json::to_value(self).map_err(|error| sqlx::Error::Encode(Box::new(error)))
    }
}

/// The frames of `$2` (rooms) that are waiting now, oldest first.
const WAITING_FRAMES_SQL: &str = "SELECT partition_key, id FROM outbox \
      WHERE workspace_id = $1 \
        AND partition_key = ANY($2) \
        AND status = 'pending' \
        AND kind = 'broadcast' \
        AND method NOT IN ('unsubscribe', 'unsubscribe.recheck', 'history.clear') \
      ORDER BY id \
      LIMIT $3";

/// One member stopped being in one room. Call it in the transaction that ends the membership.
pub async fn emit_room_release_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<i64, sqlx::Error> {
    let mut release = RealtimeRelease::new(member_id, false);
    // Every agent that is or was seated: an observer rail opened while the agent was here stays
    // open after the agent left.
    release.agent_ids = sqlx::query_scalar(
        "SELECT DISTINCT ms.member_id \
           FROM membership ms \
           JOIN member m ON m.id = ms.member_id AND m.workspace_id = ms.workspace_id \
          WHERE ms.workspace_id = $1 AND ms.channel_id = $2 AND m.kind = 'agent' \
          ORDER BY ms.member_id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_all(&mut *conn)
    .await?;
    release.before = sqlx::query_as::<_, (Uuid, i64)>(WAITING_FRAMES_SQL)
        .bind(workspace_id)
        .bind(vec![channel_id])
        .bind(BEFORE_LIMIT)
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .map(|(_, id)| id)
        .collect();
    let payload = release.into_value()?;
    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        RELEASE_METHOD,
        &payload,
        Some(channel_id),
    )
    .await
}

/// One member left the workspace: end their connections, and hold every room they were in until that
/// is done. Call it in the same transaction, **before** the membership rows are deleted (they are
/// the list of rooms). Returns the number of rows written.
pub async fn emit_workspace_release_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<u64, sqlx::Error> {
    let rooms: Vec<Uuid> = sqlx::query_scalar(
        "SELECT channel_id FROM membership \
          WHERE workspace_id = $1 AND member_id = $2 AND left_at IS NULL \
          ORDER BY channel_id",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_all(&mut *conn)
    .await?;
    if rooms.is_empty() {
        let payload = RealtimeRelease::new(member_id, true).into_value()?;
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            RELEASE_METHOD,
            &payload,
            None,
        )
        .await?;
        return Ok(1);
    }
    let waiting: Vec<(Uuid, i64)> = sqlx::query_as(WAITING_FRAMES_SQL)
        .bind(workspace_id)
        .bind(&rooms)
        .bind(BEFORE_LIMIT)
        .fetch_all(&mut *conn)
        .await?;
    let rows = rooms
        .into_iter()
        .map(|room| {
            let mut release = RealtimeRelease::new(member_id, true);
            release.before = waiting
                .iter()
                .filter(|(of, _)| *of == room)
                .map(|(_, id)| *id)
                .collect();
            Ok((release.into_value()?, Some(room)))
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    emit_outbox_batch(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        RELEASE_METHOD,
        &rows,
    )
    .await
}

/// A claimed release row. It is still `pending` in the table (see the module docs).
#[derive(Debug, Clone)]
pub struct ClaimedRelease {
    pub id: i64,
    pub workspace_id: Uuid,
    /// The room, or `None` for a member who left the workspace without being in any room.
    pub channel_id: Option<Uuid>,
    pub attempts: i32,
    /// The second pass.
    pub recheck: bool,
    pub payload: String,
}

/// Claim up to `batch_size` release rows that are due, in `id` order.
pub async fn claim_release_batch(
    pool: &PgPool,
    batch_size: i64,
) -> Result<Vec<ClaimedRelease>, sqlx::Error> {
    let mut rows: Vec<ClaimedRelease> =
        sqlx::query_as::<_, (i64, Uuid, Option<Uuid>, i32, bool, String)>(
            "WITH due AS ( \
             SELECT r.id FROM outbox r \
              WHERE r.kind = 'broadcast' \
                AND r.status = 'pending' \
                AND r.method IN ('unsubscribe', 'unsubscribe.recheck') \
                AND r.available_at <= now() \
                AND (r.method = 'unsubscribe.recheck' \
                     OR r.attempts > 0 \
                     OR r.created_at <= now() - ($2::int * interval '1 second') \
                     OR NOT EXISTS ( \
                          SELECT 1 FROM outbox b \
                           WHERE b.partition_key = r.partition_key \
                             AND b.status = 'pending' \
                             AND b.attempts = 0 \
                             AND r.payload->'before' @> to_jsonb(b.id))) \
              ORDER BY r.id \
              FOR UPDATE OF r SKIP LOCKED \
              LIMIT $1 \
         ) \
         UPDATE outbox o \
            SET attempts = o.attempts + 1, \
                available_at = now() + ($3::int * interval '1 second') \
           FROM due \
          WHERE o.id = due.id \
          RETURNING o.id, o.workspace_id, o.partition_key, o.attempts, \
                    o.method = 'unsubscribe.recheck', o.payload::text",
        )
        .bind(batch_size)
        .bind(BEFORE_FRAMES_GRACE_SECONDS)
        .bind(RELEASE_LEASE_SECONDS)
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(
            |(id, workspace_id, channel_id, attempts, recheck, payload)| ClaimedRelease {
                id,
                workspace_id,
                channel_id,
                attempts,
                recheck,
                payload,
            },
        )
        .collect();
    rows.sort_by_key(|row| row.id);
    Ok(rows)
}

/// The first pass succeeded: free the room and queue the second pass.
pub async fn schedule_release_recheck(pool: &PgPool, id: i64) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE outbox \
            SET method = 'unsubscribe.recheck', \
                attempts = 0, \
                last_error = NULL, \
                available_at = now() + ($2::int * interval '1 second') \
          WHERE id = $1 AND status = 'pending' AND method = 'unsubscribe'",
    )
    .bind(id)
    .bind(RECHECK_DELAY_SECONDS)
    .execute(pool)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A relay that does not know this method decodes a row as `{channel, data}` and publishes it.
    /// A release must not decode as that.
    #[test]
    fn a_release_payload_is_not_a_frame() {
        let mut release = RealtimeRelease::new(Uuid::from_u128(7), false);
        release.before = vec![41, 42];
        let value = release.clone().into_value().expect("serialize");
        assert!(value.get("channel").is_none());
        assert!(value.get("data").is_none());
        assert_eq!(
            serde_json::from_value::<RealtimeRelease>(value).expect("round trip"),
            release
        );
    }
}
