//! Mention re-notification retention sweep (#7508 A1, ADR-0199 증보 3 R5):
//! `mention_renotify_request` rows past `retain_until < now()` (7 days after
//! request creation, covering the full 7-day source-message eligibility window)
//! are deleted in bounded batches per workspace.
//!
//! Same two-pool pattern as `inbox_retention_sweep` and
//! `webhook_payload_retention_sweep`: one cross-tenant READ on the notifier's
//! BYPASSRLS pool (`momo_notifier`, column-scoped `SELECT (workspace_id,
//! retain_until)` only — zero DELETE privileges), then one `with_tenant_tx` per
//! workspace on an RLS-bound `momo_app` pool so the `DELETE` runs under
//! `app.workspace_id` with RLS FORCE. Refuses a write pool whose role bypasses
//! RLS.

use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use momo_messaging::{
    delete_expired_mention_renotify_requests_in_tx,
    workspaces_with_expired_mention_renotify_requests,
};

/// Counts only — never member ids, message ids, or text.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct MentionRenotifyRetentionStats {
    pub workspaces: usize,
    pub deleted: u64,
}

/// Delete expired `mention_renotify_request` rows (`retain_until < now()`),
/// one bounded batch per workspace.
///
/// `read_pool` is the BYPASSRLS notifier pool (column-level SELECT discovery);
/// `write_pool` must be RLS-bound (`momo_app`) or this refuses to run.
pub async fn sweep_expired_mention_renotify_requests(
    read_pool: &PgPool,
    write_pool: &PgPool,
    batch: i64,
) -> Result<MentionRenotifyRetentionStats, DbError> {
    ensure_write_pool_rls_bound(write_pool).await?;
    let mut conn = read_pool.acquire().await?;
    let workspaces = workspaces_with_expired_mention_renotify_requests(&mut conn, batch).await?;
    drop(conn);

    let mut stats = MentionRenotifyRetentionStats {
        workspaces: workspaces.len(),
        ..MentionRenotifyRetentionStats::default()
    };
    for workspace_id in workspaces {
        let settled = with_tenant_tx(write_pool, workspace_id, move |conn| {
            Box::pin(async move {
                delete_expired_mention_renotify_requests_in_tx(conn, workspace_id, batch).await
            })
        })
        .await;
        match settled {
            Ok(deleted) => stats.deleted += deleted,
            Err(error) => {
                tracing::warn!(
                    workspace_id = %workspace_id,
                    error = %error,
                    "mention renotify retention sweep failed for a workspace"
                );
            }
        }
    }
    if stats.deleted > 0 {
        tracing::info!(
            workspaces = stats.workspaces,
            deleted = stats.deleted,
            "mention renotify retention sweep deleted expired requests"
        );
    }
    Ok(stats)
}
