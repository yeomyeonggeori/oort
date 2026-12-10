//! Raw JSON webhook payload retention (#6711): `webhook_raw_payload` rows whose
//! `expires_at <= now()` are physically deleted in bounded batches per workspace.
//! The channel summary `message` and `webhook_receipt` rows are never touched.
//!
//! Same two-pool shape as the share, inbox, and run-event retention sweeps: one
//! cross-tenant READ on the notifier's BYPASSRLS pool (`momo_notifier`, which
//! holds column-level `SELECT (workspace_id, expires_at)` ONLY — never
//! `payload_json`, never DELETE) to learn which workspaces have work, then one
//! `with_tenant_tx` per workspace on an RLS-bound `momo_app` pool so the DELETE
//! runs under `app.workspace_id` with RLS FORCE. Refuses a write pool whose
//! role bypasses RLS.

use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use momo_webhook::{delete_expired_raw_payloads_in_tx, workspaces_with_expired_raw_payloads};

/// Counts only — never payload contents or identifiers.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WebhookPayloadRetentionStats {
    pub workspaces: usize,
    pub deleted: u64,
    pub failed: usize,
}

/// Delete expired `webhook_raw_payload` rows, a bounded batch per workspace.
///
/// `read_pool` is the BYPASSRLS notifier pool (column-level SELECT discovery);
/// `write_pool` must be RLS-bound (`momo_app`) or this refuses to run.
pub async fn sweep_expired_webhook_raw_payloads(
    read_pool: &PgPool,
    write_pool: &PgPool,
    batch: i64,
) -> Result<WebhookPayloadRetentionStats, DbError> {
    ensure_write_pool_rls_bound(write_pool).await?;
    let mut conn = read_pool.acquire().await?;
    let workspaces = workspaces_with_expired_raw_payloads(&mut conn, batch).await?;
    drop(conn);

    let mut stats = WebhookPayloadRetentionStats {
        workspaces: workspaces.len(),
        ..WebhookPayloadRetentionStats::default()
    };
    for workspace_id in workspaces {
        let settled = with_tenant_tx(write_pool, workspace_id, move |conn| {
            Box::pin(
                async move { delete_expired_raw_payloads_in_tx(conn, workspace_id, batch).await },
            )
        })
        .await;
        match settled {
            Ok(deleted) => stats.deleted += deleted,
            Err(error) => {
                stats.failed += 1;
                tracing::warn!(
                    workspace_id = %workspace_id,
                    error = %error,
                    "webhook raw payload retention sweep failed for a workspace"
                );
            }
        }
    }
    if stats.deleted > 0 {
        tracing::info!(
            workspaces = stats.workspaces,
            deleted = stats.deleted,
            "webhook raw payload retention sweep deleted expired payloads"
        );
    }
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::WebhookPayloadRetentionStats;

    #[test]
    fn stats_default_starts_at_zero() {
        let stats = WebhookPayloadRetentionStats::default();
        assert_eq!(stats.workspaces, 0);
        assert_eq!(stats.deleted, 0);
        assert_eq!(stats.failed, 0);
    }
}
