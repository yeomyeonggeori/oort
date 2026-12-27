//! Asking the relay to empty everything the broker still keeps of one workspace (ADR-0242 D8 「실시간 이력」, #8176).
//! `momo_relay::workspace_history` does it.
//!
//! The request is a `kind='broadcast'` row with its own `method`, like a release ([`crate::release`]): the relay's own feed,
//! no new table and no new label. It names no room, so it holds up no frame.
//!
//! **`done` means emptied, and nothing else does.** Whoever asked looks at the row again and does what this table says.
//! Emptying twice does no harm.
//!
//! | the row is | because | so |
//! |---|---|---|
//! | `done` | every rail was emptied | count it |
//! | `pending` | a relay that knows the method never gives up: its claim only leases the row, so one that dies with it in hand leaves a row that comes back by itself | wait |
//! | `failed` | a relay that does not know the method took it for a frame, and found neither `channel` nor `data` in it | ask again |
//! | `processing` | such a relay has it in hand, or died with it. It never becomes `done`, and in the second case it stays like this for good | ask again |
//! | gone | [`crate::forget`] deletes it a day after it ended | ask again |

use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::emit::{emit_outbox, OutboxKind};

/// `outbox.method` of the request.
pub const HISTORY_CLEAR_METHOD: &str = "history.clear";
pub const HISTORY_CLEAR_SCHEMA: &str = "momo.workspace_history_clear.v1";
/// How long a claimed request is out of reach of another claim. Longer than one call to the broker may take (10 s): the
/// relay takes hold of it again before every call.
pub const HISTORY_CLEAR_LEASE_SECONDS: i32 = 30;

/// Ask for every rail of `workspace_id` to be emptied. Returns the number of the request, to be read back in another
/// transaction.
///
/// **What is still waiting to be sent goes out afterwards.** Take the frames that must not come back out of the outbox
/// first, in this transaction or an earlier one. A frame that a relay had in hand at that moment may still land after the
/// rails were emptied, so ask a second time later on.
pub async fn ask_to_clear_workspace_history_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<i64, sqlx::Error> {
    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        HISTORY_CLEAR_METHOD,
        &json!({ "schema": HISTORY_CLEAR_SCHEMA }),
        None,
    )
    .await
}

/// A claimed request. It is still `pending` in the table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClaimedHistoryClear {
    pub id: i64,
    pub workspace_id: Uuid,
    pub attempts: i32,
}

/// Lease the oldest request that is due.
pub async fn claim_history_clear(
    pool: &PgPool,
) -> Result<Option<ClaimedHistoryClear>, sqlx::Error> {
    let claimed: Option<(i64, Uuid, i32)> = sqlx::query_as(
        "WITH due AS ( \
             SELECT id FROM outbox \
              WHERE partition_key IS NULL \
                AND status = 'pending' \
                AND kind = 'broadcast' \
                AND method = $1 \
                AND available_at <= now() \
              ORDER BY id \
                FOR UPDATE SKIP LOCKED \
              LIMIT 1 \
         ) \
         UPDATE outbox o \
            SET attempts = o.attempts + 1, \
                available_at = now() + ($2::int * interval '1 second') \
           FROM due \
          WHERE o.id = due.id \
          RETURNING o.id, o.workspace_id, o.attempts",
    )
    .bind(HISTORY_CLEAR_METHOD)
    .bind(HISTORY_CLEAR_LEASE_SECONDS)
    .fetch_optional(pool)
    .await?;
    Ok(
        claimed.map(|(id, workspace_id, attempts)| ClaimedHistoryClear {
            id,
            workspace_id,
            attempts,
        }),
    )
}

/// Lengthen the lease of a request that is being worked on.
pub async fn hold_history_clear(pool: &PgPool, id: i64) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE outbox SET available_at = now() + ($2::int * interval '1 second') \
          WHERE id = $1 AND status = 'pending'",
    )
    .bind(id)
    .bind(HISTORY_CLEAR_LEASE_SECONDS)
    .execute(pool)
    .await?;
    Ok(())
}
