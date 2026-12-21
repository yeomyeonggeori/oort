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

use momo_db::{sqlx, with_tenant_tx, DbError, PgPool};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use momo_webhook::{delete_expired_raw_payloads_in_tx, workspaces_with_expired_raw_payloads};

/// Counts only — never payload contents or identifiers.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WebhookPayloadRetentionStats {
    pub workspaces: usize,
    pub deleted: u64,
    pub failed: usize,
}

impl WebhookPayloadRetentionStats {
    /// Every workspace this tick tried failed (and there was at least one).
    pub fn all_failed(&self) -> bool {
        self.workspaces > 0 && self.failed >= self.workspaces
    }
}

/// The tick's verdict on one sweep (#6711): a per-workspace failure must not look
/// like a quiet "nothing expired".
///
/// - any failure: one `error` line with the two counts only (no ids, no payload);
/// - every workspace failed: `Err`, so the supervising loop reports the tick as
///   failed and backs off, the way it does when the run-event ledger sweep fails.
///   The process keeps running; the next tick retries.
pub fn tick_verdict(stats: &WebhookPayloadRetentionStats) -> Result<(), DbError> {
    if stats.failed > 0 {
        tracing::error!(
            workspaces = stats.workspaces,
            failed = stats.failed,
            "webhook raw payload retention sweep could not delete expired payloads in some workspaces"
        );
    }
    if stats.all_failed() {
        return Err(DbError::from(sqlx::Error::Protocol(format!(
            "webhook raw payload retention sweep failed in every workspace it tried ({} of {})",
            stats.failed, stats.workspaces
        ))));
    }
    Ok(())
}

/// One retention tick: [`sweep_expired_webhook_raw_payloads`] followed by
/// [`tick_verdict`]. This is what the notifier loop calls.
pub async fn run_webhook_payload_retention_tick(
    read_pool: &PgPool,
    write_pool: &PgPool,
    batch: i64,
) -> Result<WebhookPayloadRetentionStats, DbError> {
    let stats = sweep_expired_webhook_raw_payloads(read_pool, write_pool, batch).await?;
    tick_verdict(&stats)?;
    Ok(stats)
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
    use super::{tick_verdict, WebhookPayloadRetentionStats};

    fn stats(workspaces: usize, failed: usize) -> WebhookPayloadRetentionStats {
        WebhookPayloadRetentionStats {
            workspaces,
            deleted: 0,
            failed,
        }
    }

    #[test]
    fn tick_verdict_is_ok_with_no_work_and_with_no_failures() {
        assert!(tick_verdict(&stats(0, 0)).is_ok());
        assert!(tick_verdict(&stats(3, 0)).is_ok());
        assert!(!stats(0, 0).all_failed());
    }

    #[test]
    fn tick_verdict_keeps_a_partial_failure_ok_but_counted() {
        let partial = stats(3, 2);
        assert!(!partial.all_failed());
        assert!(tick_verdict(&partial).is_ok());
    }

    #[test]
    fn tick_verdict_fails_the_tick_when_every_workspace_failed() {
        for (workspaces, failed) in [(1, 1), (4, 4)] {
            let all = stats(workspaces, failed);
            assert!(all.all_failed());
            let error = tick_verdict(&all).expect_err("all-failed tick must not look healthy");
            let text = error.to_string();
            assert!(
                text.contains(&format!("({failed} of {workspaces})")),
                "verdict carries counts: {text}"
            );
        }
    }

    #[test]
    fn stats_default_starts_at_zero() {
        let stats = WebhookPayloadRetentionStats::default();
        assert_eq!(stats.workspaces, 0);
        assert_eq!(stats.deleted, 0);
        assert_eq!(stats.failed, 0);
    }
}
