//! One-time rollout-day admin notification sweep for per-agent team memory
//! grants (#7381 AC4 · AC6 · AC9, ADR-0196 증보 「배포 날의 자동 싣기」).
//!
//! Same two-pool shape as [`crate::inbox_retention_sweep`] and
//! [`crate::work_permission_sweep`]:
//!
//! * **read pool** (BYPASSRLS `momo_notifier`): ONE cross-tenant read
//!   ([`momo_agent::workspaces_pending_team_memory_rollout`]) using column-only
//!   `SELECT (workspace_id)` on `agent_team_memory_rollout` to find workspaces
//!   that have at least one non-deleted agent and have not yet received their
//!   rollout notice. Writes nothing.
//! * **write pool** (RLS-bound `momo_app`, checked with
//!   [`ensure_write_pool_rls_bound`]): per workspace, one `with_tenant_tx`
//!   (`SET LOCAL app.workspace_id`, RLS FORCE) that atomically claims
//!   `agent_team_memory_rollout`, inserts one `agent_default_ask` notification
//!   per active workspace admin, and emits one thin realtime broadcast frame
//!   (`memory.agent_grant.admin_notified`) on each admin's personal channel.
//!
//! Workspaces with zero agents receive 0 notifications; re-running after a
//! deploy or worker restart produces 0 additional notifications.

use chrono::Utc;
use momo_agent::{
    emit_team_memory_rollout_notices_in_tx, team_memory_admin_notification_broadcast_payload,
    workspaces_pending_team_memory_rollout, TeamMemoryAdminNotice,
};
use momo_db::{with_tenant_tx, DbError, PgConnection, PgPool};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use momo_messaging::read_state_channel;
use momo_outbox::{emit_outbox, OutboxKind};

/// What one rollout sweep pass did. Counts only — never ids or text.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct TeamMemoryRolloutStats {
    pub workspaces: usize,
    pub notified: usize,
}

async fn emit_rollout_notification_frame_in_tx(
    conn: &mut PgConnection,
    notice: &TeamMemoryAdminNotice,
) -> Result<(), DbError> {
    let payload = team_memory_admin_notification_broadcast_payload(
        read_state_channel(notice.recipient_member_id),
        notice,
        Utc::now().timestamp_millis(),
    );
    emit_outbox(
        &mut *conn,
        notice.workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(notice.recipient_member_id),
    )
    .await
    .map_err(DbError::from)?;
    Ok(())
}

/// Notify every active workspace admin once for every workspace that has at
/// least one non-deleted agent and has not yet completed team-memory rollout
/// notification.
///
/// `read_pool` is the BYPASSRLS notifier pool (read-only candidate discovery);
/// `write_pool` MUST be RLS-bound (`momo_app`) or this refuses to run.
pub async fn sweep_team_memory_rollout_notices(
    read_pool: &PgPool,
    write_pool: &PgPool,
    batch: i64,
) -> Result<TeamMemoryRolloutStats, DbError> {
    ensure_write_pool_rls_bound(write_pool).await?;
    let mut conn = read_pool.acquire().await?;
    let workspaces = workspaces_pending_team_memory_rollout(&mut conn, batch).await?;
    drop(conn);

    let mut stats = TeamMemoryRolloutStats {
        workspaces: workspaces.len(),
        ..TeamMemoryRolloutStats::default()
    };
    for workspace_id in workspaces {
        let settled = with_tenant_tx(write_pool, workspace_id, move |conn| {
            Box::pin(async move {
                let notices = emit_team_memory_rollout_notices_in_tx(conn, workspace_id).await?;
                for notice in &notices {
                    emit_rollout_notification_frame_in_tx(conn, notice).await?;
                }
                Ok::<usize, DbError>(notices.len())
            })
        })
        .await;
        match settled {
            Ok(count) => stats.notified += count,
            Err(error) => {
                tracing::warn!(
                    workspace_id = %workspace_id,
                    error = %error,
                    "team memory rollout notification sweep failed for a workspace"
                );
            }
        }
    }
    if stats.notified > 0 {
        tracing::info!(
            workspaces = stats.workspaces,
            notified = stats.notified,
            "team memory rollout notification sweep notified workspace admins"
        );
    }
    Ok(stats)
}
