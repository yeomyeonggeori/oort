//! ADR-0241 D6 (#8175) — a person's own list of whom they do not want to hear from (`member_block`, migration 340).
//!
//! Only the person whose list it is reads or changes it: the row policy binds `app.requester_member_id`, which the caller's
//! transaction carries, and nothing here takes a list that is not the requester's. What the rest of the server may know is one
//! yes or no about one conversation, and it is asked elsewhere (`momo_messaging::dm_door`).
//!
//! No audit row and no log line is written of any of this: both would tell somebody else.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::DbError;

/// How many people one person may block. Counted from the rows, under a lock of the list.
pub const MEMBER_BLOCKS_MAX: i64 = 500;

/// One line of the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemberBlock {
    pub member_id: Uuid,
    pub blocked_at_ms: i64,
}

/// What came of [`block_in_tx`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockOutcome {
    /// The line that is there now. It was added by this call when `added`; asking twice gives the same line.
    Listed { block: MemberBlock, added: bool },
    /// [`MEMBER_BLOCKS_MAX`] is reached.
    Full,
}

const LINE_SQL: &str = "SELECT blocked_id, floor(extract(epoch from blocked_at) * 1000)::bigint \
                          FROM member_block WHERE workspace_id = $1 AND blocker_id = $2";

fn line((member_id, blocked_at_ms): (Uuid, i64)) -> MemberBlock {
    MemberBlock {
        member_id,
        blocked_at_ms,
    }
}

/// The whole list, newest first. Whoever left the workspace since is still on it.
pub async fn my_blocks_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    me: Uuid,
) -> Result<Vec<MemberBlock>, DbError> {
    let rows: Vec<(Uuid, i64)> =
        sqlx::query_as(&format!("{LINE_SQL} ORDER BY blocked_at DESC, blocked_id"))
            .bind(workspace_id)
            .bind(me)
            .fetch_all(&mut *conn)
            .await?;
    Ok(rows.into_iter().map(line).collect())
}

/// This one line of the list, if it is there.
pub async fn my_block_of_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    me: Uuid,
    whom: Uuid,
) -> Result<Option<MemberBlock>, DbError> {
    let row: Option<(Uuid, i64)> = sqlx::query_as(&format!("{LINE_SQL} AND blocked_id = $3"))
        .bind(workspace_id)
        .bind(me)
        .bind(whom)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(row.map(line))
}

/// Put `whom` on the list of `me`. Both must be people of this workspace, which the table checks.
///
/// The insert waits until everything that is being said between the two is said, so once this has committed nothing new lands
/// in a conversation of theirs. **The caller holds the workspace's membership lock (shared) first**: somebody who is leaving
/// takes this list with them, and asks about the same pairs on their way out.
pub async fn block_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    me: Uuid,
    whom: Uuid,
) -> Result<BlockOutcome, DbError> {
    // One change of a list at a time, or two that both counted 499 would both be the 500th.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('momo.member_block.list:' || $1::text || ':' || $2::text, 0))")
        .bind(workspace_id)
        .bind(me)
        .execute(&mut *conn)
        .await?;
    if let Some(block) = my_block_of_in_tx(&mut *conn, workspace_id, me, whom).await? {
        return Ok(BlockOutcome::Listed {
            block,
            added: false,
        });
    }
    let listed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM member_block WHERE workspace_id = $1 AND blocker_id = $2",
    )
    .bind(workspace_id)
    .bind(me)
    .fetch_one(&mut *conn)
    .await?;
    if listed >= MEMBER_BLOCKS_MAX {
        return Ok(BlockOutcome::Full);
    }
    let added: (Uuid, i64) = sqlx::query_as(
        "INSERT INTO member_block (workspace_id, blocker_id, blocked_id) VALUES ($1, $2, $3) \
         RETURNING blocked_id, floor(extract(epoch from blocked_at) * 1000)::bigint",
    )
    .bind(workspace_id)
    .bind(me)
    .bind(whom)
    .fetch_one(&mut *conn)
    .await?;
    Ok(BlockOutcome::Listed {
        block: line(added),
        added: true,
    })
}

/// Take `whom` off the list of `me`. Whether they were on it.
pub async fn unblock_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    me: Uuid,
    whom: Uuid,
) -> Result<bool, DbError> {
    let gone = sqlx::query(
        "DELETE FROM member_block WHERE workspace_id = $1 AND blocker_id = $2 AND blocked_id = $3",
    )
    .bind(workspace_id)
    .bind(me)
    .bind(whom)
    .execute(&mut *conn)
    .await?;
    Ok(gone.rows_affected() > 0)
}
