//! Silent iOS app-icon badge sync (`badge_sync`, ADR-0109 D6, #7494).
//!
//! When a member reads messages on another device, `update_read_cursor_with_intent_in_tx` enqueues
//! a `push_system` row (`reason = "badge_sync"`, `channel_id` absent). This module drains those
//! rows with three guards so rapid reading never floods APNs or sends redundant silent pushes:
//!
//! 1. **Same-badge suppression** — each `(workspace_id, member_id, token_id)` remembers the last
//!    badge number APNs accepted (200), updated by regular pushes, test pushes, and badge syncs
//!    alike. If the member's fresh `unread_badge` equals that number for every iOS token, zero
//!    dispatches are sent (and the member's rate window is not consumed).
//! 2. **Per-member coalescing window (`BADGE_SYNC_COALESCE_WINDOW_SECS = 5`)** — within 5 seconds
//!    of a sent badge sync for `(workspace_id, member_id)`, the first follow-up row is deferred to
//!    the end of the window (`momo_outbox::defer_push_system`, without spending a retry) so the
//!    phone always converges to the final unread count, and any further rows inside the same
//!    window are coalesced immediately.
//! 3. **Best-effort bounds** — active human iOS tokens only (`momo_push::ios_badge_sync_targets`,
//!    capped at `SYSTEM_PUSH_MAX_TARGETS`), shared server-wide per-minute budget
//!    (`BulkLayer::try_spend_for("badge_sync")`), 5-minute max age (`BADGE_SYNC_MAX_AGE_SECS`), no
//!    `push_dispatch_log` writes (so an old relay returning 400 never pollutes diagnostics and
//!    reading does not bloat the log), and dead-token invalidation on APNs 410 / `BadDeviceToken`
//!    / `DeviceTokenNotForTopic`.

use std::collections::HashMap;
use std::sync::Mutex;

use momo_db::with_tenant_tx;
use momo_outbox::{defer_push_system, ClaimedPushSystem, PushSystemPayload, PushSystemReason};
use momo_push::{
    badge_sync_dispatch_target, dead_token_reason, invalidate_dead_token_if_needed,
    ios_badge_sync_targets, unread_badge, DispatchOutcome, PushDispatch, SettleOutcome,
    SystemTarget, BADGE_SYNC_MAX_AGE_SECS,
};
use uuid::Uuid;

use super::{DrainStats, PushDrain};
use crate::bulk::{self, Cause, Clock};

/// Minimum seconds between silent badge-sync sends for one `(workspace_id, member_id)` (ADR-0109
/// D6, #7494). Within this window, one trailing row is deferred to the window edge so rapid
/// channel reads produce at most 1 send inside the window and still converge to the final badge.
pub const BADGE_SYNC_COALESCE_WINDOW_SECS: i64 = 5;

/// Upper bounds for in-memory tracking maps so long-running processes cannot grow unboundedly.
const MAX_TRACKED_TOKENS: usize = 65_536;
const MAX_TRACKED_MEMBERS: usize = 16_384;

/// Decision for one `badge_sync` row against the member's coalescing window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WindowAction {
    /// Outside the cooldown window — proceed to read `unread_badge` and dispatch if changed.
    Allow,
    /// Inside the cooldown window and no trailing row is scheduled yet — defer this row by
    /// `delay_secs` so the final unread count is synced once the window expires.
    Defer { delay_secs: i64 },
    /// Inside the cooldown window and a trailing row is already scheduled — coalesce (drop) now.
    Coalesce,
}

#[derive(Debug, Clone, Copy)]
struct MemberWindow {
    next_allowed_at: i64,
    deferred_pending: bool,
}

#[derive(Default)]
struct TrackerState {
    last_sent_badge: HashMap<(Uuid, Uuid, Uuid), i64>,
    member_windows: HashMap<(Uuid, Uuid), MemberWindow>,
}

/// Process-local memory for silent badge-sync deduplication and per-member coalescing.
///
/// Keyed with `workspace_id` everywhere so cross-tenant state can never collide. On process
/// restart the cache starts empty, which fails open to one sync on the next read and then
/// suppresses duplicates again.
pub(crate) struct BadgeSyncTracker {
    clock: Clock,
    window_secs: i64,
    state: Mutex<TrackerState>,
}

impl BadgeSyncTracker {
    pub(crate) fn new() -> Self {
        Self::with_window(bulk::system_clock(), BADGE_SYNC_COALESCE_WINDOW_SECS)
    }

    pub(crate) fn with_clock(clock: Clock) -> Self {
        Self::with_window(clock, BADGE_SYNC_COALESCE_WINDOW_SECS)
    }

    fn with_window(clock: Clock, window_secs: i64) -> Self {
        BadgeSyncTracker {
            clock,
            window_secs: window_secs.max(1),
            state: Mutex::new(TrackerState::default()),
        }
    }

    /// Record the badge number APNs accepted (HTTP 200) for one token — called after regular
    /// pushes, test pushes, and silent badge syncs so a subsequent read knows what the phone icon
    /// currently displays.
    pub(crate) fn record_sent(
        &self,
        workspace_id: Uuid,
        member_id: Uuid,
        token_id: Uuid,
        badge: i64,
    ) {
        let mut state = self.state.lock().expect("badge sync tracker");
        if state.last_sent_badge.len() >= MAX_TRACKED_TOKENS
            && !state
                .last_sent_badge
                .contains_key(&(workspace_id, member_id, token_id))
        {
            state.last_sent_badge.clear();
        }
        state
            .last_sent_badge
            .insert((workspace_id, member_id, token_id), badge);
    }

    /// Remove a dead token from the cache after APNs invalidated it.
    pub(crate) fn forget_token(&self, workspace_id: Uuid, member_id: Uuid, token_id: Uuid) {
        let mut state = self.state.lock().expect("badge sync tracker");
        state
            .last_sent_badge
            .remove(&(workspace_id, member_id, token_id));
    }

    /// The last badge APNs accepted for this token, or `None` if unknown since boot.
    pub(crate) fn last_sent(
        &self,
        workspace_id: Uuid,
        member_id: Uuid,
        token_id: Uuid,
    ) -> Option<i64> {
        self.state
            .lock()
            .expect("badge sync tracker")
            .last_sent_badge
            .get(&(workspace_id, member_id, token_id))
            .copied()
    }

    /// Check the member's coalescing window for an incoming `badge_sync` row.
    pub(crate) fn check_window(&self, workspace_id: Uuid, member_id: Uuid) -> WindowAction {
        let now = (self.clock)();
        let mut state = self.state.lock().expect("badge sync tracker");
        let Some(entry) = state.member_windows.get_mut(&(workspace_id, member_id)) else {
            return WindowAction::Allow;
        };
        if now >= entry.next_allowed_at {
            entry.deferred_pending = false;
            return WindowAction::Allow;
        }
        if entry.deferred_pending {
            return WindowAction::Coalesce;
        }
        entry.deferred_pending = true;
        WindowAction::Defer {
            delay_secs: (entry.next_allowed_at - now).max(1),
        }
    }

    /// Roll back `deferred_pending` if deferring the outbox row in Postgres failed.
    pub(crate) fn cancel_deferred(&self, workspace_id: Uuid, member_id: Uuid) {
        let mut state = self.state.lock().expect("badge sync tracker");
        if let Some(entry) = state.member_windows.get_mut(&(workspace_id, member_id)) {
            entry.deferred_pending = false;
        }
    }

    /// Open (or renew) the member's coalescing window right before dispatching silent badge syncs.
    pub(crate) fn open_window(&self, workspace_id: Uuid, member_id: Uuid) {
        let now = (self.clock)();
        let mut state = self.state.lock().expect("badge sync tracker");
        if state.member_windows.len() >= MAX_TRACKED_MEMBERS
            && !state
                .member_windows
                .contains_key(&(workspace_id, member_id))
        {
            state
                .member_windows
                .retain(|_, window| now < window.next_allowed_at);
            if state.member_windows.len() >= MAX_TRACKED_MEMBERS {
                state.member_windows.clear();
            }
        }
        state.member_windows.insert(
            (workspace_id, member_id),
            MemberWindow {
                next_allowed_at: now + self.window_secs,
                deferred_pending: false,
            },
        );
    }
}

/// Terminal disposition of one `badge_sync` outbox row.
pub(crate) enum BadgeSyncOutcome {
    /// Finished (dispatched or skipped with no further action); mark the outbox row `done`.
    Done(Option<String>),
    /// Deferred to the end of the member's coalescing window; already returned to `pending`.
    Deferred,
}

impl PushDrain {
    /// Process one claimed `badge_sync` row from `push_system`.
    ///
    /// Returns `Err` only on a database error on our side (which requeues the row). Every relay
    /// outcome is best-effort and finishes the row.
    pub(crate) async fn process_badge_sync(
        &self,
        row: &ClaimedPushSystem,
        payload: &PushSystemPayload,
        stats: &mut DrainStats,
    ) -> Result<BadgeSyncOutcome, String> {
        let workspace_id = row.workspace_id;
        let member_id = payload.member_id;

        if row.age_secs > BADGE_SYNC_MAX_AGE_SECS as f64 {
            self.bulk
                .count_for(PushSystemReason::BadgeSync.as_str(), Cause::Expired);
            stats.held_back += 1;
            return Ok(BadgeSyncOutcome::Done(Some(format!(
                "expired: {}s old, badge_sync is not sent after {BADGE_SYNC_MAX_AGE_SECS}s",
                row.age_secs as i64
            ))));
        }

        match self.badge_sync.check_window(workspace_id, member_id) {
            WindowAction::Allow => {}
            WindowAction::Defer { delay_secs } => {
                match defer_push_system(&self.pool, row.id, delay_secs).await {
                    Ok(true) => {
                        stats.deferred += 1;
                        return Ok(BadgeSyncOutcome::Deferred);
                    }
                    Ok(false) => {
                        self.badge_sync.cancel_deferred(workspace_id, member_id);
                        return Ok(BadgeSyncOutcome::Deferred);
                    }
                    Err(error) => {
                        self.badge_sync.cancel_deferred(workspace_id, member_id);
                        return Err(format!("defer badge_sync failed: {error}"));
                    }
                }
            }
            WindowAction::Coalesce => {
                self.bulk
                    .count_for(PushSystemReason::BadgeSync.as_str(), Cause::Window);
                stats.held_back += 1;
                return Ok(BadgeSyncOutcome::Done(Some("coalesced".to_string())));
            }
        }

        let (targets, badge) = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let targets = ios_badge_sync_targets(conn, workspace_id, member_id).await?;
                if targets.is_empty() {
                    return Ok((targets, 0));
                }
                let badge = unread_badge(conn, workspace_id, member_id).await?;
                Ok((targets, badge))
            })
        })
        .await
        .map_err(|error| format!("badge_sync target/badge read failed: {error}"))?;

        if targets.is_empty() {
            return Ok(BadgeSyncOutcome::Done(None));
        }

        let pending_targets: Vec<&SystemTarget> = targets
            .iter()
            .filter(|target| {
                self.badge_sync
                    .last_sent(workspace_id, member_id, target.token_id)
                    != Some(badge)
            })
            .collect();

        if pending_targets.is_empty() {
            return Ok(BadgeSyncOutcome::Done(Some("unchanged_badge".to_string())));
        }

        self.badge_sync.open_window(workspace_id, member_id);

        for target in pending_targets {
            if !self
                .bulk
                .try_spend_for(PushSystemReason::BadgeSync.as_str())
            {
                stats.held_back += 1;
                continue;
            }
            let dispatch = PushDispatch::new(&badge_sync_dispatch_target(
                &self.config.server_id,
                workspace_id,
                target,
                &payload.collapse_id,
                badge,
            ));
            let outcome = self.dispatcher.dispatch(&dispatch).await;
            match outcome {
                DispatchOutcome::Accepted {
                    apns_status,
                    apns_reason,
                } => {
                    stats.dispatched += 1;
                    if apns_status == 200 {
                        self.badge_sync.record_sent(
                            workspace_id,
                            member_id,
                            target.token_id,
                            badge,
                        );
                    } else if dead_token_reason(apns_status, apns_reason.as_deref()).is_some() {
                        self.invalidate_badge_sync_token(
                            workspace_id,
                            member_id,
                            target.token_id,
                            apns_status,
                            apns_reason,
                        )
                        .await;
                    }
                }
                DispatchOutcome::PermanentFailure {
                    relay_http_status,
                    reason,
                } => {
                    // Best-effort & safe against an older relay that does not yet know
                    // `badge_sync`: never retry, never invalidate the token, never write
                    // `push_dispatch_log` (so diagnostics do not report `last_delivery_failed`).
                    tracing::warn!(
                        collapse_id = %payload.collapse_id,
                        relay_http_status,
                        reason = %reason,
                        "badge_sync refused by the relay; skipped without retrying"
                    );
                    stats.held_back += 1;
                }
                DispatchOutcome::TransientFailure(ref reason) => {
                    if outcome.is_relay_rate_limited() {
                        self.bulk
                            .count_for(PushSystemReason::BadgeSync.as_str(), Cause::Relay429);
                    }
                    tracing::debug!(
                        collapse_id = %payload.collapse_id,
                        reason = %reason,
                        "badge_sync transient failure; skipped without retrying"
                    );
                    stats.held_back += 1;
                }
            }
        }

        Ok(BadgeSyncOutcome::Done(None))
    }

    async fn invalidate_badge_sync_token(
        &self,
        workspace_id: Uuid,
        member_id: Uuid,
        token_id: Uuid,
        apns_status: i32,
        apns_reason: Option<String>,
    ) {
        let result = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                invalidate_dead_token_if_needed(
                    conn,
                    workspace_id,
                    token_id,
                    apns_status,
                    apns_reason.as_deref(),
                )
                .await
            })
        })
        .await;
        match result {
            Ok(SettleOutcome::Invalidated(reason)) => {
                self.badge_sync
                    .forget_token(workspace_id, member_id, token_id);
                tracing::warn!(
                    %token_id,
                    apns_status,
                    reason = reason.as_str(),
                    "APNs says the push token is dead during badge_sync; invalidated"
                );
            }
            Ok(SettleOutcome::InvalidationFailed { reason, error }) => tracing::error!(
                %token_id,
                apns_status,
                reason = reason.as_str(),
                error = %error,
                "APNs says the push token is dead during badge_sync but invalidating it failed"
            ),
            Ok(SettleOutcome::NoLiveToken(_) | SettleOutcome::Settled) => {}
            Err(error) => tracing::error!(
                %token_id,
                error = %error,
                "failed to open transaction to invalidate dead push token during badge_sync"
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Arc;

    fn tracker_at(now: Arc<AtomicI64>) -> BadgeSyncTracker {
        BadgeSyncTracker::with_clock(Arc::new(move || now.load(Ordering::SeqCst)))
    }

    #[test]
    fn same_badge_is_remembered_per_tenant_member_and_token() {
        let now = Arc::new(AtomicI64::new(1_800_000_000));
        let tracker = tracker_at(now);
        let ws_a = Uuid::from_u128(1);
        let ws_b = Uuid::from_u128(2);
        let member = Uuid::from_u128(10);
        let token_1 = Uuid::from_u128(100);
        let token_2 = Uuid::from_u128(101);

        assert_eq!(tracker.last_sent(ws_a, member, token_1), None);
        tracker.record_sent(ws_a, member, token_1, 6);
        assert_eq!(tracker.last_sent(ws_a, member, token_1), Some(6));
        assert_eq!(
            tracker.last_sent(ws_a, member, token_2),
            None,
            "a second token has its own badge state"
        );
        assert_eq!(
            tracker.last_sent(ws_b, member, token_1),
            None,
            "another workspace must never share badge state"
        );

        tracker.record_sent(ws_a, member, token_1, 0);
        assert_eq!(tracker.last_sent(ws_a, member, token_1), Some(0));
        tracker.forget_token(ws_a, member, token_1);
        assert_eq!(tracker.last_sent(ws_a, member, token_1), None);
    }

    #[test]
    fn rapid_reads_inside_five_seconds_defer_one_and_coalesce_the_rest() {
        let now = Arc::new(AtomicI64::new(1_800_000_000));
        let tracker = tracker_at(now.clone());
        let ws = Uuid::from_u128(1);
        let member = Uuid::from_u128(10);
        let other = Uuid::from_u128(20);

        // First read opens the 5-second window.
        assert_eq!(tracker.check_window(ws, member), WindowAction::Allow);
        tracker.open_window(ws, member);

        // 1 s later: first follow-up defers to window end (4 s remaining).
        now.fetch_add(1, Ordering::SeqCst);
        assert_eq!(
            tracker.check_window(ws, member),
            WindowAction::Defer { delay_secs: 4 }
        );

        // 2 s later: a trailing row is already deferred, so further reads coalesce immediately.
        now.fetch_add(1, Ordering::SeqCst);
        assert_eq!(tracker.check_window(ws, member), WindowAction::Coalesce);

        // Another member is never throttled by this member's window.
        assert_eq!(tracker.check_window(ws, other), WindowAction::Allow);

        // At t = +5 s (window boundary): allowed again.
        now.fetch_add(3, Ordering::SeqCst);
        assert_eq!(tracker.check_window(ws, member), WindowAction::Allow);
    }

    #[test]
    fn cancelling_a_failed_defer_lets_the_next_row_schedule_the_trailing_sync() {
        let now = Arc::new(AtomicI64::new(1_800_000_000));
        let tracker = tracker_at(now.clone());
        let ws = Uuid::from_u128(1);
        let member = Uuid::from_u128(10);

        tracker.open_window(ws, member);
        now.fetch_add(2, Ordering::SeqCst);
        assert_eq!(
            tracker.check_window(ws, member),
            WindowAction::Defer { delay_secs: 3 }
        );
        tracker.cancel_deferred(ws, member);
        assert_eq!(
            tracker.check_window(ws, member),
            WindowAction::Defer { delay_secs: 3 }
        );
    }
}
