//! ADR-0239 D7 — the agent a person put on their 「부르기」 button (`member_main_agent`, migration 328).
//!
//! It chooses a face and nothing more: **no judgement about calling, reading or cost reads this table**. The one other
//! reader is the route that answers it, and a test holds the source to that. The database keeps the row to its owner
//! (the policy binds `app.requester_member_id`) and drops it when either of the two leaves the workspace.

use momo_db::DbError;
use sqlx::PgConnection;
use uuid::Uuid;

/// The stored choice, whether or not it can still be shown.
pub async fn main_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT agent_member_id FROM member_main_agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?)
}

/// Choose `agent`, or go back to the workspace's default with `None`. The caller judged the agent.
pub async fn set_main_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    agent: Option<Uuid>,
) -> Result<(), DbError> {
    let Some(agent) = agent else {
        sqlx::query("DELETE FROM member_main_agent WHERE workspace_id = $1 AND member_id = $2")
            .bind(workspace_id)
            .bind(member_id)
            .execute(&mut *conn)
            .await?;
        return Ok(());
    };
    sqlx::query(
        "INSERT INTO member_main_agent (workspace_id, member_id, agent_member_id) VALUES ($1, $2, $3) \
         ON CONFLICT (workspace_id, member_id) \
         DO UPDATE SET agent_member_id = EXCLUDED.agent_member_id, updated_at = now()",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(agent)
    .execute(&mut *conn)
    .await?;
    Ok(())
}
