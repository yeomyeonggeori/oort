//! `canDecide` — may the person who is reading decide this approval (ADR-0186 v6 R-f, #8126)?
//!
//! One answer for every read that shows an approval: the approval list, the inbox (its waiting
//! approvals and the number beside them) and a run's `bundle`. It is the **approve half** of what the
//! decision route asks of a person, judged as of now:
//!
//! * the approval is still pending and in time: a settled one is nobody's to decide;
//! * the role, the owner, the one person a card is about, whose machine a spawn is headed to —
//!   [`momo_push::may_approve_each_in_tx`], which the push audience asks too;
//! * live proposals, including the same DM invocation check as a yes under the room lock.
//!
//! A changed name or other stale proposal can still fail validation when pressed.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use momo_agent::approval::{is_overdue, PendingApproval};
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_push::may_approve_each_in_tx;
use uuid::Uuid;

use crate::AppState;

pub(crate) async fn decidable_in_tx(
    conn: &mut PgConnection,
    state: &AppState,
    workspace_id: Uuid,
    viewer: Uuid,
    approvals: impl IntoIterator<Item = PendingApproval>,
    now: DateTime<Utc>,
) -> Result<HashSet<Uuid>, DbError> {
    let approvals: Vec<PendingApproval> = approvals
        .into_iter()
        .filter(|approval| !is_overdue(approval.expires_at, now))
        .collect();
    let mut decidable = may_approve_each_in_tx(
        conn,
        workspace_id,
        &approvals,
        state.agent_port.config.claude_subscription_agents_enabled,
        viewer,
    )
    .await?;
    for approval in &approvals {
        if decidable.contains(&approval.id)
            && super::dm_agents::is_admission(&approval.payload)
            && !admission_available(conn, state, workspace_id, approval.id, viewer).await?
        {
            decidable.remove(&approval.id);
        }
    }
    Ok(decidable)
}

/// Mirror the vote's live checks without taking the room lock or settling the request.
async fn admission_available(
    conn: &mut PgConnection,
    state: &AppState,
    ws: Uuid,
    id: Uuid,
    viewer: Uuid,
) -> Result<bool, DbError> {
    let row = sqlx::query(
        "SELECT d.channel_id,d.requested_by,d.agent_member_id,d.connection_id,r.input \
         FROM approval a JOIN agent_run r ON r.workspace_id=a.workspace_id AND r.id=a.run_id \
         JOIN dm_agent_admission d ON d.workspace_id=a.workspace_id AND d.channel_id=a.channel_id \
              AND d.id::text=a.payload->>'dm_admission_id' \
         JOIN channel c ON c.workspace_id=d.workspace_id AND c.id=d.channel_id \
         WHERE a.workspace_id=$1 AND a.id=$2 AND c.kind='dm' AND c.archived_at IS NULL \
           AND d.revoked_at IS NULL AND d.admitted_at IS NULL AND d.expires_at>clock_timestamp() \
           AND $3=ANY(d.required_human_ids) \
           AND ARRAY(SELECT unnest(d.required_human_ids || d.requested_by) ORDER BY 1) = \
               ARRAY(SELECT m.id FROM membership ms JOIN member m ON m.workspace_id=ms.workspace_id AND m.id=ms.member_id \
                     WHERE ms.workspace_id=$1 AND ms.channel_id=d.channel_id AND ms.left_at IS NULL \
                       AND m.kind='human' AND m.status='active' AND m.deleted_at IS NULL ORDER BY m.id)")
        .bind(ws)
        .bind(id)
        .bind(viewer)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(false);
    };
    let channel = row.try_get("channel_id")?;
    let agent = row.try_get("agent_member_id")?;
    if momo_messaging::dm_unavailable_in_tx(conn, ws, channel, momo_messaging::DmWriter::Person)
        .await?
        || super::dm_agents::dm_room_at_member_cap_in_tx(conn, ws, channel, agent).await?
    {
        return Ok(false);
    }
    super::agent_mentions::reprove_dm_admission_in_tx(
        conn,
        state,
        ws,
        channel,
        row.try_get("requested_by")?,
        agent,
        row.try_get("connection_id")?,
        &row.try_get("input")?,
    )
    .await
}
