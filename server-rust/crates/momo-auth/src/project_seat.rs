//! Who sees a project now (ADR-0236 D2, #8191). The one text of the rule: the project and work-item reads
//! of the server start from it, and so does every judgement of a developer connection narrowed to a project
//! — when it is made, approved, exchanged and refreshed (D9).

use sqlx::PgConnection;
use uuid::Uuid;

/// A person or agent who can act in the workspace now. `m` is the member and `wm` their workspace
/// row. An allow list: a missing or unknown role closes it. The one text for 「활성 비게스트」 here.
pub const STANDING_SQL: &str = "(m.status = 'active' AND m.deleted_at IS NULL \
    AND wm.role IS NOT NULL AND wm.role IN ('owner', 'admin', 'member'))";

/// `FROM project p … WHERE …`: the projects the member `viewer` names (a parameter or a column of the outer
/// query) sees now — a current seat of an active, non-guest person. `$1` is the workspace, `pm` the seat.
pub fn visible_project_sql(viewer: &str) -> String {
    format!(
        "FROM project p \
         JOIN project_member pm \
           ON pm.workspace_id = p.workspace_id AND pm.project_id = p.id \
          AND pm.member_id = {viewer} AND pm.left_at IS NULL \
         JOIN member m ON m.workspace_id = pm.workspace_id AND m.id = pm.member_id \
         JOIN workspace_membership wm \
           ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
        WHERE p.workspace_id = $1 AND m.kind = 'human' AND {STANDING_SQL}"
    )
}

/// Whether `member` sees `project` now. An unknown project, another workspace's and one they are not in are
/// one `false`.
pub async fn sees_project_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    member: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(&format!(
        "SELECT EXISTS (SELECT 1 {} AND p.id = $3)",
        visible_project_sql("$2")
    ))
    .bind(workspace_id)
    .bind(member)
    .bind(project_id)
    .fetch_one(&mut *conn)
    .await
}
