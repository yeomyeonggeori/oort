//! ADR-0249 §3, ADR-0219 D2/D8. Re-evaluate inside the caller's tenant transaction.

use momo_db::{guest::latest_history_start, DbError, PgConnection};
use sqlx::Row;
use uuid::Uuid;

/// Only a confirmed seat's NULL means full history (migration 180).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryFloor {
    Denied,
    Full,
    From(i64),
}

// One snapshot for all seats. Keep an unidentifiable occupant long enough to reject
// the room. Only humans need a workspace role (ADR-0219 §4.4); a room role can be stale.
// No row for an invisible, archived, empty or ambiguous room. Count guests even
// when every guest has full history.
const ROOM: &str = "
    WITH seats AS (
        SELECT s.member_id, s.history_from_seq, m.kind, wm.role,
               m.kind = 'human' AND wm.role = 'guest' AS guest
          FROM channel c
          JOIN membership s ON s.workspace_id = c.workspace_id AND s.channel_id = c.id
          LEFT JOIN member m ON m.workspace_id = s.workspace_id AND m.id = s.member_id
          LEFT JOIN workspace_membership wm
            ON wm.workspace_id = s.workspace_id AND wm.member_id = s.member_id
         WHERE c.workspace_id = $1 AND c.id = $2 AND c.archived_at IS NULL
           AND c.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
           AND s.left_at IS NULL
           AND (m.id IS NULL OR (m.status = 'active' AND m.deleted_at IS NULL))
    ), audience AS (
        SELECT bool_or(guest IS TRUE) AS has_guest,
               max(history_from_seq) FILTER (WHERE guest) AS guest_start
          FROM seats
        HAVING bool_and(kind IS NOT NULL AND (kind <> 'human' OR role IS NOT NULL))
    )";

/// Unknown audience, including a failed read, restricts the room like a guest.
pub async fn room_has_active_guest_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> bool {
    sqlx::query_scalar(&format!("{ROOM} SELECT has_guest FROM audience"))
        .bind(workspace_id)
        .bind(channel_id)
        .fetch_optional(conn)
        .await
        .unwrap_or(None)
        .unwrap_or(true)
}

/// The root message identifies the person, the current run identifies the agent.
/// Neither a payload nor an ambient requester can substitute for them. Propagate
/// database errors to abort the read, even under `momo_helper_read`.
pub async fn audience_history_floor(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    run_id: Uuid,
) -> Result<HistoryFloor, DbError> {
    let origin = crate::chain_origin_in_tx(conn, workspace_id, run_id).await?;
    let Some(requester) = origin.first_person.member_id() else {
        return Ok(HistoryFloor::Denied);
    };
    let row = sqlx::query(&format!(
        "{ROOM}
         SELECT p.history_from_seq AS person_start, a.history_from_seq AS agent_start,
                audience.guest_start
           FROM audience
           JOIN seats p ON p.member_id = $3 AND p.kind = 'human'
           JOIN agent_run r ON r.workspace_id = $1 AND r.id = $4 AND r.channel_id = $2
           JOIN seats a ON a.member_id = r.agent_member_id AND a.kind = 'agent'
           JOIN agent_run root ON root.workspace_id = $1 AND root.id = $5 AND root.channel_id = $2
          WHERE root.trigger_message_id IS NOT NULL
            AND (r.on_behalf_of_member_id IS NULL OR r.on_behalf_of_member_id = p.member_id)
            AND (root.on_behalf_of_member_id IS NULL OR root.on_behalf_of_member_id = p.member_id)"
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .bind(requester)
    .bind(run_id)
    .bind(origin.root_run_id)
    .fetch_optional(conn)
    .await?;
    let Some(row) = row else {
        return Ok(HistoryFloor::Denied);
    };
    Ok(latest_history_start(
        row.try_get("person_start")?,
        row.try_get("agent_start")?,
        row.try_get("guest_start")?,
    )
    .map_or(HistoryFloor::Full, HistoryFloor::From))
}
