//! The api's **follow-up removal** of agent status eyes (ADR-0200 증보 8 L7 5, #6067).
//!
//! Two terminal writes are the notifier's — the approval-expiry sweep and the abandoned-lease sweep —
//! and the notifier has no `reaction` privilege and gets none (L7 4, LA12). The eye a run of either
//! held is therefore removed here, by the api's own `momo_app` pool (NOBYPASSRLS — [`start`]
//! refuses a role that bypasses row security), in one tenant transaction per workspace
//! (`SET LOCAL app.workspace_id`), exactly like a request.
//!
//! **Which workspaces.** This process cannot list tenants (it is RLS-bound), so it walks the
//! workspaces it has **served an authenticated request for since it started**
//! ([`StatusReactionTouched`], filled by `auth::require_principal` from the credential's own
//! workspace — never a request body). That is the attachment-reclaim precedent
//! (`attachment_reclaim::TouchedWorkspaces`), with the same bound: an api that restarted removes a
//! workspace's stale eyes within [`momo_messaging::status_reaction::FOLLOW_UP_REMOVAL_BOUND_SECS`] of
//! that workspace's first request — before that, nobody reads that workspace through this api.
//!
//! **The same pass also closes expired 「확인 뒤 전달」 requests** (#6760 fix2,
//! [`crate::routes::agent_mentions::close_expired_forwards_in_tx`]) — same touched set, same bound:
//! a request in a workspace this process has not served since it started is closed on that
//! workspace's first request after a restart, and until then the decision route still judges its
//! deadline (no job can come of it either way).
//!
//! **No window.** Each pass starts from the eye rows themselves
//! (`sweep_settled_eyes_in_tx`), so a run that ended long before this process started is found.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use momo_db::{DbError, PgConnection, PgPool};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use momo_messaging::read_state_channel;
use momo_messaging::status_reaction::sweep_settled_eyes_in_tx;
use momo_outbox::{emit_outbox, OutboxKind};
use tokio::sync::watch;
use uuid::Uuid;

use crate::attachment_reclaim::TouchedWorkspaces;

/// The touched set this tick walks — the same type as the attachment reclaim's, a separate set.
pub type StatusReactionTouched = TouchedWorkspaces;

/// One pass every 20 seconds: well inside the 60-second bound, with room for a slow pass.
pub const TICK: Duration = Duration::from_secs(20);
/// Eyes removed per workspace per pass.
pub const BATCH_PER_WORKSPACE: i64 = 200;
/// Workspaces looked at per pass. A set larger than this is walked window by window.
pub const WORKSPACES_PER_PASS: usize = 500;
/// Minimum interval between 90-day channel read-grant reconfirmation sweeps per
/// workspace in the background loop (ADR-0229 D2 R29, #7758 review High-2).
///
/// 90-day reconfirmation has a 90-day cadence and never expires grants, so
/// checking each workspace at most once every 15 minutes avoids opening
/// redundant tenant transactions on every 20-second status-eye tick while still
/// delivering notices promptly on restart and after the 90-day mark.
pub const RECONFIRM_90D_COOLDOWN: Duration = Duration::from_secs(15 * 60);

/// Tracks the last successful 90-day reconfirmation sweep timestamp per
/// workspace so [`run_loop`] skips workspaces still inside
/// [`RECONFIRM_90D_COOLDOWN`]. Direct callers of
/// [`sweep_workspace_channel_read_reconfirm_in_tx`] remain immediate.
#[derive(Debug, Default)]
pub struct ReconfirmSweepTracker {
    last_swept: HashMap<Uuid, DateTime<Utc>>,
}

impl ReconfirmSweepTracker {
    /// Returns `true` when `workspace_id` has not yet been swept in this
    /// process or at least [`RECONFIRM_90D_COOLDOWN`] has elapsed since its
    /// last successful sweep.
    pub fn is_due(&self, workspace_id: Uuid, now: DateTime<Utc>) -> bool {
        let Some(&last) = self.last_swept.get(&workspace_id) else {
            return true;
        };
        let Ok(cooldown) = chrono::Duration::from_std(RECONFIRM_90D_COOLDOWN) else {
            return true;
        };
        now.signed_duration_since(last) >= cooldown
    }

    /// Record a successful sweep for `workspace_id` at `now`. Failed sweeps
    /// intentionally skip this call so the next tick can retry.
    pub fn record_swept(&mut self, workspace_id: Uuid, now: DateTime<Utc>) {
        self.last_swept.insert(workspace_id, now);
    }
}

/// Emit any due 90-day channel read-grant reconfirmation notifications for
/// `workspace_id` at `now` and enqueue one thin realtime broadcast frame per
/// newly created notification inside the caller's tenant transaction
/// (ADR-0229 D2 R29 · D3, #7758).
pub async fn sweep_workspace_channel_read_reconfirm_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    now: DateTime<Utc>,
) -> Result<usize, DbError> {
    let notices =
        momo_agent::emit_due_read_grant_reconfirm_notices_in_tx(conn, workspace_id, now).await?;
    for notice in &notices {
        let payload = momo_agent::channel_access_notification_realtime_payload(
            read_state_channel(notice.recipient_member_id),
            notice,
        );
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &payload,
            Some(notice.recipient_member_id),
        )
        .await
        .map_err(DbError::from)?;
    }
    Ok(notices.len())
}

/// One pass over (up to [`WORKSPACES_PER_PASS`] of) the touched workspaces. Returns the eyes
/// removed. A workspace whose transaction fails is skipped; the next pass retries it.
pub async fn sweep_once(
    touched: &TouchedWorkspaces,
    pool: &PgPool,
    cursor: &mut Option<Uuid>,
) -> u64 {
    sweep_once_with_options(touched, pool, cursor, false, Utc::now()).await
}

/// Same pass as [`sweep_once`], also running 90-day channel read-grant
/// reconfirmation notifications at `now` when `channel_access_layer_enabled`
/// is `true` (ADR-0229 D2 R29 · D3 「처음 값은 꺼짐」, #7758).
pub async fn sweep_once_with_options(
    touched: &TouchedWorkspaces,
    pool: &PgPool,
    cursor: &mut Option<Uuid>,
    channel_access_layer_enabled: bool,
    now: DateTime<Utc>,
) -> u64 {
    sweep_once_with_reconfirm_tracker(
        touched,
        pool,
        cursor,
        channel_access_layer_enabled,
        now,
        None,
    )
    .await
}

/// Same pass as [`sweep_once_with_options`], optionally throttling per-workspace
/// 90-day reconfirmation sweeps with `reconfirm_tracker`
/// ([`RECONFIRM_90D_COOLDOWN`]).
pub async fn sweep_once_with_reconfirm_tracker(
    touched: &TouchedWorkspaces,
    pool: &PgPool,
    cursor: &mut Option<Uuid>,
    channel_access_layer_enabled: bool,
    now: DateTime<Utc>,
    mut reconfirm_tracker: Option<&mut ReconfirmSweepTracker>,
) -> u64 {
    let batch = touched.next_batch(*cursor, WORKSPACES_PER_PASS);
    let mut removed = 0;
    for &workspace_id in &batch {
        let outcome = momo_db::with_tenant_tx(pool, workspace_id, move |conn| {
            Box::pin(async move {
                sweep_settled_eyes_in_tx(conn, workspace_id, BATCH_PER_WORKSPACE).await
            })
        })
        .await;
        match outcome {
            Ok(count) => removed += count,
            Err(_) => tracing::warn!(
                "agent status eye follow-up removal: one workspace failed (database error)"
            ),
        }
        // #6760 fix2: the same pass closes the workspace's 「확인 뒤 전달」 requests whose deadline
        // passed with nobody deciding, in a transaction of its own (one failing does not undo the
        // eyes). Before this only a decision judged the deadline.
        let closed = momo_db::with_tenant_tx(pool, workspace_id, move |conn| {
            Box::pin(async move {
                crate::routes::agent_mentions::close_expired_forwards_in_tx(conn, workspace_id)
                    .await
            })
        })
        .await;
        match closed {
            Ok(count) if count > 0 => {
                tracing::info!(closed = count, "expired teammate forward requests closed")
            }
            Ok(_) => {}
            Err(_) => {
                tracing::warn!("teammate forward expiry: one workspace failed (database error)")
            }
        }
        let reconfirm_due = channel_access_layer_enabled
            && reconfirm_tracker
                .as_deref()
                .is_none_or(|tracker| tracker.is_due(workspace_id, now));
        if reconfirm_due {
            let reconfirmed = momo_db::with_tenant_tx(pool, workspace_id, move |conn| {
                Box::pin(async move {
                    sweep_workspace_channel_read_reconfirm_in_tx(conn, workspace_id, now).await
                })
            })
            .await;
            match reconfirmed {
                Ok(count) => {
                    if let Some(tracker) = reconfirm_tracker.as_deref_mut() {
                        tracker.record_swept(workspace_id, now);
                    }
                    if count > 0 {
                        tracing::info!(
                            notified = count,
                            "90-day channel read-grant reconfirmation notifications emitted"
                        );
                    }
                }
                Err(_) => {
                    tracing::warn!(
                        "90-day channel read-grant reconfirmation: one workspace failed (database error)"
                    )
                }
            }
        }
    }
    *cursor = batch.last().copied();
    removed
}

/// Start the tick, or `None` when the pool's role bypasses row security (or cannot be asked):
/// its writes must be filtered by the tenant policies like a request's.
pub async fn start(
    touched: Arc<TouchedWorkspaces>,
    pool: PgPool,
    stop: watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    start_with_options(touched, pool, false, stop).await
}

/// Same as [`start`], forwarding `channel_access_layer_enabled` so 90-day
/// channel read-grant reconfirmation notifications run only when the access
/// layer switch is on (ADR-0229 D3 「처음 값은 꺼짐」, #7758).
pub async fn start_with_options(
    touched: Arc<TouchedWorkspaces>,
    pool: PgPool,
    channel_access_layer_enabled: bool,
    stop: watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    if let Err(error) = ensure_write_pool_rls_bound(&pool).await {
        let error: DbError = error;
        tracing::error!(
            error = %error,
            "agent status eye follow-up removal is NOT running: its database role could not be \
             confirmed as row-level-security bound"
        );
        return None;
    }
    Some(tokio::spawn(run_loop(
        touched,
        pool,
        channel_access_layer_enabled,
        stop,
    )))
}

async fn run_loop(
    touched: Arc<TouchedWorkspaces>,
    pool: PgPool,
    channel_access_layer_enabled: bool,
    mut stop: watch::Receiver<bool>,
) {
    let mut cursor: Option<Uuid> = None;
    let mut reconfirm_tracker = ReconfirmSweepTracker::default();
    loop {
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() {
                    break;
                }
            }
            _ = tokio::time::sleep(TICK) => {}
        }
        if *stop.borrow() {
            break;
        }
        let removed = sweep_once_with_reconfirm_tracker(
            &touched,
            &pool,
            &mut cursor,
            channel_access_layer_enabled,
            Utc::now(),
            Some(&mut reconfirm_tracker),
        )
        .await;
        if removed > 0 {
            tracing::info!(removed, "agent status eye follow-up removal");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tick_runs_well_inside_the_bound() {
        // A pass may start up to one TICK after the commit; two ticks still fit the bound.
        assert!(TICK.as_secs() * 2 < momo_messaging::status_reaction::FOLLOW_UP_REMOVAL_BOUND_SECS);
    }

    #[test]
    fn reconfirm_tracker_throttles_per_workspace_across_20s_ticks() {
        let mut tracker = ReconfirmSweepTracker::default();
        let ws1 = Uuid::from_u128(0x7758_0000_0000_4000_8000_0000_0000_0101);
        let ws2 = Uuid::from_u128(0x7758_0000_0000_4000_8000_0000_0000_0102);
        let t0 = DateTime::from_timestamp_millis(1_800_000_000_000).expect("ts");
        let cooldown = chrono::Duration::from_std(RECONFIRM_90D_COOLDOWN).expect("cooldown");

        assert!(
            RECONFIRM_90D_COOLDOWN > TICK,
            "90-day reconfirm cooldown must exceed the 20s status-eye tick"
        );
        assert!(tracker.is_due(ws1, t0), "first tick for ws1 is due");
        assert!(tracker.is_due(ws2, t0), "first tick for ws2 is due");

        tracker.record_swept(ws1, t0);
        assert!(
            !tracker.is_due(ws1, t0 + chrono::Duration::seconds(20)),
            "ws1 must not re-sweep 20s later"
        );
        assert!(
            !tracker.is_due(ws1, t0 + cooldown - chrono::Duration::milliseconds(1)),
            "ws1 stays throttled 1ms before cooldown expires"
        );
        assert!(
            tracker.is_due(ws2, t0 + chrono::Duration::seconds(20)),
            "ws2 remains independent of ws1"
        );
        assert!(
            tracker.is_due(ws1, t0 + cooldown),
            "ws1 is due again once cooldown elapses"
        );
    }
}
