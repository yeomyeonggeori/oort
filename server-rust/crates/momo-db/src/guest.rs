//! Whether a member is a guest (ADR-0219 D1): the one definition, asked by every rule that holds a guest back.
//!
//! It lives here, as the audit writer and the report calls do, because the crates that ask it do not depend on
//! each other: who may start an agent's run (`momo-agent`) and whose messages an agent outside this server is
//! told of (`momo-messaging`).

use sqlx::PgConnection;
use uuid::Uuid;

use crate::DbError;

/// Is this member a guest? A guest may not call an agent that runs outside this server (ADR-0219 D8-2), nor
/// spend its vendor quota (#3531 review L5).
///
/// A person whose role **in the workspace** is guest, and a person who has none there. The role somebody has in a
/// room says nothing: it can outlive the day a guest became a member. Whoever is not a person is no guest.
pub async fn is_guest_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    let guest: Option<bool> = sqlx::query_scalar(
        "SELECT m.kind = 'human' AND COALESCE(wm.role = 'guest', true) \
           FROM member m \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 AND m.id = $2",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    // Nobody this workspace knows is held back too.
    Ok(guest.unwrap_or(true))
}

/// Combine **known** inclusive starts (ADR-0249 §3). A NULL on a confirmed seat means
/// full history (migration 180). A missing required seat must be refused before this step.
pub fn latest_history_start(
    requester: Option<i64>,
    agent: Option<i64>,
    guests: Option<i64>,
) -> Option<i64> {
    [requester, agent, guests].into_iter().flatten().max()
}
