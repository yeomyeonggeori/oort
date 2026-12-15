//! Built-in agent tool message payload retention sweep (#7414, ADR-0196 증보 2026-12-14 D29,
//! ADR-0200): past `retention_days` (default 30; `0` disables pruning), blanks
//! `tool_call.props.arguments`, `tool_result.props.output`, and `tool_result.body` in place
//! while preserving the row, `seq`, tool name, `is_error`, and original character length.
//!
//! Same two-pool shape as the share, inbox, run-event, and webhook-payload retention sweeps:
//! one cross-tenant READ on the notifier's BYPASSRLS pool (`momo_notifier`, SELECT only) to
//! learn which workspaces have due work, then one `with_tenant_tx` per workspace on an
//! RLS-bound `momo_app` pool so every UPDATE runs under `app.workspace_id` with RLS FORCE.
//! Refuses a write pool whose role bypasses RLS. Idempotent and bounded per tick.

use momo_db::{sqlx, with_tenant_tx, DbError, PgPool};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use momo_messaging::{prune_expired_tool_messages_in_tx, workspaces_with_expired_tool_messages};

/// Counts only — never message bodies, tool arguments, tool outputs, or identifiers.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ToolMessageRetentionStats {
    pub workspaces: usize,
    pub pruned_tool_calls: u64,
    pub pruned_tool_results: u64,
    pub failed: usize,
}

impl ToolMessageRetentionStats {
    pub fn pruned(&self) -> u64 {
        self.pruned_tool_calls + self.pruned_tool_results
    }

    /// Every workspace this tick tried failed (and there was at least one).
    pub fn all_failed(&self) -> bool {
        self.workspaces > 0 && self.failed >= self.workspaces
    }
}

/// The tick's verdict on one sweep: a per-workspace failure must not look like a quiet
/// "nothing expired".
pub fn tick_verdict(stats: &ToolMessageRetentionStats) -> Result<(), DbError> {
    if stats.failed > 0 {
        tracing::error!(
            workspaces = stats.workspaces,
            failed = stats.failed,
            "tool message retention sweep could not prune expired tool messages in some workspaces"
        );
    }
    if stats.all_failed() {
        return Err(DbError::from(sqlx::Error::Protocol(format!(
            "tool message retention sweep failed in every workspace it tried ({} of {})",
            stats.failed, stats.workspaces
        ))));
    }
    Ok(())
}

/// One retention tick: [`sweep_expired_tool_messages`] followed by [`tick_verdict`].
/// This is what the notifier loop calls.
pub async fn run_tool_message_retention_tick(
    read_pool: &PgPool,
    write_pool: &PgPool,
    retention_days: i32,
    batch: i64,
) -> Result<ToolMessageRetentionStats, DbError> {
    let stats = sweep_expired_tool_messages(read_pool, write_pool, retention_days, batch).await?;
    tick_verdict(&stats)?;
    Ok(stats)
}

/// Prune expired built-in agent `tool_call` / `tool_result` message payloads, up to `batch`
/// rows per workspace per tick.
///
/// * `retention_days == 0`: retention disabled ("정리 안 함"); returns immediately with zero DB
///   queries.
/// * `retention_days < 0`: refused with a protocol error.
/// * `read_pool` is the BYPASSRLS notifier pool (read-only candidate discovery);
/// * `write_pool` MUST be RLS-bound (`momo_app`) or this refuses to run.
pub async fn sweep_expired_tool_messages(
    read_pool: &PgPool,
    write_pool: &PgPool,
    retention_days: i32,
    batch: i64,
) -> Result<ToolMessageRetentionStats, DbError> {
    if retention_days == 0 {
        return Ok(ToolMessageRetentionStats::default());
    }
    if retention_days < 0 {
        return Err(DbError::from(sqlx::Error::Protocol(format!(
            "tool message retention_days must be >= 0, got {retention_days}"
        ))));
    }
    if batch <= 0 {
        return Err(DbError::from(sqlx::Error::Protocol(format!(
            "tool message retention batch must be >= 1, got {batch}"
        ))));
    }

    ensure_write_pool_rls_bound(write_pool).await?;
    let mut conn = read_pool.acquire().await?;
    let workspaces =
        workspaces_with_expired_tool_messages(&mut conn, retention_days, batch).await?;
    drop(conn);

    let mut stats = ToolMessageRetentionStats {
        workspaces: workspaces.len(),
        ..ToolMessageRetentionStats::default()
    };
    for workspace_id in workspaces {
        let settled = with_tenant_tx(write_pool, workspace_id, move |conn| {
            Box::pin(async move {
                prune_expired_tool_messages_in_tx(conn, workspace_id, retention_days, batch).await
            })
        })
        .await;
        match settled {
            Ok(counts) => {
                stats.pruned_tool_calls += counts.tool_calls;
                stats.pruned_tool_results += counts.tool_results;
            }
            Err(error) => {
                stats.failed += 1;
                tracing::warn!(
                    workspace_id = %workspace_id,
                    error = %error,
                    "tool message retention sweep failed for a workspace"
                );
            }
        }
    }
    if stats.pruned() > 0 {
        tracing::info!(
            workspaces = stats.workspaces,
            pruned_tool_calls = stats.pruned_tool_calls,
            pruned_tool_results = stats.pruned_tool_results,
            "tool message retention sweep blanked expired tool payloads"
        );
    }
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::{tick_verdict, ToolMessageRetentionStats};

    fn stats(workspaces: usize, failed: usize) -> ToolMessageRetentionStats {
        ToolMessageRetentionStats {
            workspaces,
            pruned_tool_calls: 0,
            pruned_tool_results: 0,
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
    fn stats_pruned_sums_calls_and_results() {
        let s = ToolMessageRetentionStats {
            workspaces: 2,
            pruned_tool_calls: 3,
            pruned_tool_results: 5,
            failed: 0,
        };
        assert_eq!(s.pruned(), 8);
        assert_eq!(ToolMessageRetentionStats::default().pruned(), 0);
    }
}
