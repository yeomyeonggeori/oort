//! ADR-0241 D6 (#8175) — a person's own list of whom they do not want to hear from (`member_block`, migration 340).
//!
//! Only the person whose list it is reads or changes it: the row policy binds `app.requester_member_id`, which the caller's
//! transaction carries, and nothing here takes a list that is not the requester's. What the rest of the server may know is one
//! yes or no about one conversation, and it is asked elsewhere (`momo_messaging::dm_door`).
//!
//! No audit row and no log line is written of any of this: both would tell somebody else.

use std::collections::HashSet;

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

/// `people` 가운데 이 글의 쪽을 차단한 사람이에요(migration 359, `blocked_among`). 쪽은 쓴 사람, 쓴 것이 개인 에이전트면 그 주인, 출처 줄에 적힌
/// 부탁한 사람, 에이전트의 실행을 처음 요청한 사람이에요.
///
/// 알림과 부르기 수에서 뺄 때만 써요. 답 · 방의 통로 · 감사 · 로그에 싣지 않아요. 싣는 순간 차단이 드러나요.
pub async fn who_keeps_away_from_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    people: &[Uuid],
    message_id: Uuid,
) -> Result<HashSet<Uuid>, DbError> {
    let blockers: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT blocker_id FROM momo_block_private.blocked_among($1, $2, ARRAY[$3]::uuid[])",
    )
    .bind(workspace_id)
    .bind(people)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(blockers.into_iter().collect())
}

/// `message_ids` 가운데 `me`에게 가릴 글이에요(ADR-0241 D5). 차단한 사람이 글에 드러난 것만이에요: 쓴 사람, 개인 에이전트의 주인, 출처 줄에 적힌
/// 사람. 실행을 거슬러 올라가야 아는 사람이면 알림은 빼도 글은 가리지 않아요.
pub async fn messages_to_hide_from_me_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    me: Uuid,
    message_ids: &[Uuid],
) -> Result<HashSet<Uuid>, DbError> {
    if message_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let hidden: Vec<Uuid> = sqlx::query_scalar(
        "SELECT message_id FROM momo_block_private.blocked_among($1, ARRAY[$2]::uuid[], $3) WHERE shown",
    )
    .bind(workspace_id)
    .bind(me)
    .bind(message_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(hidden.into_iter().collect())
}

/// 개인 에이전트의 주인이 부른 사람을 차단했나(ADR-0241 D6). **새 부름이 들어오는 문에서, 지금의 판정이 「부를 수 있음」일 때만 맨 마지막에**
/// 물어요. 앞에서 묻거나 함께 쓰는 판정 함수 안에서 물으면, 멈춘 주인의 차단이나 이미 걸린 부름으로 차단이 드러나요.
pub async fn owner_keeps_away_from_caller_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner: Uuid,
    caller: Uuid,
) -> Result<bool, DbError> {
    if owner == caller {
        return Ok(false);
    }
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM momo_block_private.blocked_among($1, ARRAY[$2]::uuid[], NULL, $3))",
    )
    .bind(workspace_id)
    .bind(owner)
    .bind(caller)
    .fetch_one(&mut *conn)
    .await?)
}
