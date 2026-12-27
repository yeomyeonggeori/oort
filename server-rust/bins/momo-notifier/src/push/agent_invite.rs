//! The two agent-invite notices (`agent_invite_entered` · `agent_invite_reused`, ADR-0162 증보 18
//! IV7, #8079).
//!
//! An invite lets in whoever uses it first; what pays for that is that the inviter is told at once.
//! So this arm differs from the test notification beside it in three ways, and each is the point:
//!
//! * **Retried** like an approval or a mention: a relay `429`/`5xx`/transport failure returns the
//!   row to the queue with the same backoff and attempt budget as a candidate. The dispatch log
//!   keeps a target that already went out from being sent again.
//! * **Outside the bulk budget.** Someone else's test pushes must not be able to spend this one
//!   away. An invite makes at most two such rows per recipient.
//! * **Not dropped after minutes.** A notifier that was stopped sends what is at most
//!   [`AGENT_INVITE_PUSH_MAX_AGE_SECS`] old.
//!
//! No judgment is read (pause, work hours, channel mute, kind switches): ADR-0206 I6's exception
//! for these two reasons. The recipient's standing and devices **are** read again on every attempt.
//!
//! [`PushDrain::send_notices`], the sending itself, also serves the notice about reports ([`super::moderation_report`]).

use momo_db::with_tenant_tx;
use momo_outbox::{ClaimedPushSystem, PushSystemPayload};
use momo_push::{
    claim_system_dispatch, notice_dispatch_target, system_targets, unread_badge, DispatchClaim,
    DispatchOutcome, PushDispatch, PushReason, SystemTarget, AGENT_INVITE_PUSH_MAX_AGE_SECS,
};
use uuid::Uuid;

use super::{DrainStats, PushDrain, TokenFacts};

impl PushDrain {
    /// `Ok(None)` = finished, `Ok(Some(note))` = finished without sending, `Err` = try the row again.
    pub(super) async fn deliver_agent_invite_notice(
        &self,
        row: &ClaimedPushSystem,
        payload: &PushSystemPayload,
        reason: PushReason,
        stats: &mut DrainStats,
    ) -> Result<Option<String>, String> {
        if row.age_secs > AGENT_INVITE_PUSH_MAX_AGE_SECS as f64 {
            return Ok(Some(format!(
                "expired: {}s old, an agent invite notice is not pushed after \
                 {AGENT_INVITE_PUSH_MAX_AGE_SECS}s",
                row.age_secs as i64
            )));
        }
        let (workspace_id, member_id) = (row.workspace_id, payload.member_id);
        let targets = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move { system_targets(conn, workspace_id, member_id).await })
        })
        .await
        .map_err(|error| format!("system targets failed: {error}"))?;
        self.send_notices(workspace_id, payload, reason, &targets, stats)
            .await
            .map(|()| None)
    }

    /// One notice to each of the person's devices. `Err`: some still have to go, try the row again.
    ///
    /// One unreachable attempt must not keep the person's other devices waiting: every target is tried, and the row is
    /// retried if any of them still has to go.
    pub(super) async fn send_notices(
        &self,
        workspace_id: Uuid,
        payload: &PushSystemPayload,
        reason: PushReason,
        targets: &[SystemTarget],
        stats: &mut DrainStats,
    ) -> Result<(), String> {
        let mut unsent = None;
        for target in targets {
            if let Err(reason) = self
                .send_notice(workspace_id, payload, reason, target, stats)
                .await
            {
                unsent = Some(reason);
            }
        }
        unsent.map_or(Ok(()), Err)
    }

    async fn send_notice(
        &self,
        workspace_id: Uuid,
        payload: &PushSystemPayload,
        reason: PushReason,
        target: &SystemTarget,
        stats: &mut DrainStats,
    ) -> Result<(), String> {
        let (member_id, token_id) = (payload.member_id, target.token_id);
        let collapse = payload.collapse_id.clone();
        let (claim, badge) = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let claim =
                    claim_system_dispatch(conn, workspace_id, member_id, token_id, &collapse)
                        .await?;
                let badge = match claim {
                    DispatchClaim::AlreadySettled => 0,
                    DispatchClaim::Claimed { .. } => {
                        unread_badge(conn, workspace_id, member_id).await?
                    }
                };
                Ok((claim, badge))
            })
        })
        .await
        .map_err(|error| format!("dispatch-log claim failed: {error}"))?;
        let log_id = match claim {
            DispatchClaim::AlreadySettled => {
                stats.skipped_already_settled += 1;
                return Ok(());
            }
            DispatchClaim::Claimed { log_id } => log_id,
        };
        let dispatch = PushDispatch::new(&notice_dispatch_target(
            &self.config.server_id,
            workspace_id,
            target,
            reason,
            payload.channel_id,
            &payload.collapse_id,
            badge,
        ));
        let token = TokenFacts::from(target);
        match self.dispatcher.dispatch(&dispatch).await {
            DispatchOutcome::Accepted {
                apns_status,
                apns_reason,
            } => {
                if apns_status == 200 {
                    self.badge_sync
                        .record_sent(workspace_id, member_id, token_id, badge);
                }
                self.settle_receipt(workspace_id, log_id, &token, apns_status, apns_reason)
                    .await;
                stats.dispatched += 1;
                Ok(())
            }
            DispatchOutcome::PermanentFailure {
                relay_http_status,
                reason: why,
            } => {
                tracing::error!(
                    collapse_id = %payload.collapse_id,
                    notice = reason.as_str(),
                    relay_http_status,
                    reason = %why,
                    "a notice was refused by the relay; settled, not retried"
                );
                self.settle_refusal(workspace_id, log_id, &token, relay_http_status, &why)
                    .await;
                stats.dispatched += 1;
                Ok(())
            }
            // The claim stays unsettled, so the retry takes it over instead of skipping the target.
            DispatchOutcome::TransientFailure(reason) => {
                Err(format!("relay transient failure: {reason}"))
            }
        }
    }
}
