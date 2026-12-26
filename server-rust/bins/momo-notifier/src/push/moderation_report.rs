//! The notice that a report waits (`moderation_report`, ADR-0241 D7, #8175).
//!
//! One fixed sentence for whoever may see the case. The row names the person and nothing about the case, so this process, which
//! skips the row policies, learns nothing either: whether there still is something to look at is the app's to find out.
//!
//! It is retried like an invite's notice and stands outside the bulk budget, and two things keep it from being noise:
//!
//! * **A pause is a pause** (ADR-0206 I6). The exception for the invite notices is theirs alone. What was not pushed is not
//!   pushed later: the case waits at the desk, and an open one is announced once more before its day is over.
//! * **One an hour for each person**, counted from the last that arrived. The first says all there is to say.
//!
//! Both are asked at the moment of sending and again on every retry ([`claim_report_push_in_tx`]).

use momo_db::with_tenant_tx;
use momo_outbox::{ClaimedPushSystem, PushSystemPayload};
use momo_push::{
    claim_report_push_in_tx, system_targets, PushReason, ReportPushGate,
    MODERATION_REPORT_PUSH_MAX_AGE_SECS,
};

use super::{DrainStats, PushDrain};

impl PushDrain {
    /// `Ok(None)` = finished, `Ok(Some(note))` = finished without sending, `Err` = try the row again.
    pub(super) async fn deliver_report_notice(
        &self,
        row: &ClaimedPushSystem,
        payload: &PushSystemPayload,
        stats: &mut DrainStats,
    ) -> Result<Option<String>, String> {
        if row.age_secs > MODERATION_REPORT_PUSH_MAX_AGE_SECS as f64 {
            stats.held_back += 1;
            return Ok(Some(format!(
                "expired: {}s old, a notice about reports is not pushed after \
                 {MODERATION_REPORT_PUSH_MAX_AGE_SECS}s",
                row.age_secs as i64
            )));
        }
        let (workspace_id, member_id) = (row.workspace_id, payload.member_id);
        let collapse = payload.collapse_id.clone();
        let (gate, targets) = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let targets = system_targets(conn, workspace_id, member_id).await?;
                let gate =
                    claim_report_push_in_tx(conn, workspace_id, member_id, &collapse, &targets)
                        .await?;
                Ok((gate, targets))
            })
        })
        .await
        .map_err(|error| format!("claiming a notice about reports failed: {error}"))?;
        let held = match gate {
            ReportPushGate::Go => {
                return self
                    .send_notices(
                        workspace_id,
                        payload,
                        PushReason::ModerationReport,
                        &targets,
                        stats,
                    )
                    .await
                    .map(|()| None)
            }
            ReportPushGate::AnotherOnItsWay => {
                return Err("another notice about reports is on its way to this person".into())
            }
            ReportPushGate::Paused => "held: notifications are paused",
            ReportPushGate::ToldThisHour => "held: one an hour",
            ReportPushGate::NotTheirs => "held: not an owner or administrator any more",
        };
        stats.held_back += 1;
        Ok(Some(held.to_string()))
    }
}
