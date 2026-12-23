//! Which work item a run belongs to, as this viewer may be told (ADR-0222 증보 2026-12-22 K6).
//!
//! The run progress reads and the team board (`include=jobs`) show a run to everyone in its
//! channel. The work item's home channel need not be that channel, so seeing the run is not
//! seeing the item: the number is named only when the work item reads would show the item to the
//! same person. Both screens ask here, and the question is [`visible_item_sql`] itself rather than a
//! copy of it, so a rule added there holds here on the same day (an item of a project the viewer is not
//! in is not named, ADR-0236 D2).

use std::collections::{HashMap, HashSet};

use momo_db::{sqlx, PgConnection};
use uuid::Uuid;

use crate::routes::work_items::{visible_item_sql, Reach};

/// The number of each of `items` that `viewer` can see, in one read for the whole page. An item
/// they cannot see has no entry. `viewer` is a person on an app session (the callers' own door).
pub(crate) async fn visible_item_numbers_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    viewer: Uuid,
    items: impl IntoIterator<Item = Uuid>,
) -> Result<HashMap<Uuid, i64>, sqlx::Error> {
    let items: Vec<Uuid> = items
        .into_iter()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if items.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = format!(
        "SELECT w.id, w.number {} AND w.id = ANY($3)",
        visible_item_sql(reach)
    );
    let rows: Vec<(Uuid, i64)> = sqlx::query_as(&sql)
        .bind(workspace_id)
        .bind(viewer)
        .bind(items)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.into_iter().collect())
}
