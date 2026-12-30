//! The end of a turn that stays quiet (ADR-0217 증보 2026-12-29, #8097). Which turn may, and what its model is told, is
//! `momo_workspace_actions::team_ai_quiet`'s.
//!
//! Nothing is written in the conversation. The run is `cancelled` with one closed word: it did not fail, and it answered
//! nobody. As `succeeded` it would leave a ✅ under the line, and that is an answer; as `failed` it would count as a fault.
//! What may be gone on from is an agent's line (`momo_agent::dm_follow`), so it opens nothing, and the answer before it stays
//! what it was.
//!
//! A turn that nobody had called for ([`super::listen`]) ends this way whatever went wrong with it, and leaves its closed
//! reason in the audit.

use momo_agent::dm_listen::{Heard, WhyNot};
use momo_workspace_actions::team_ai_quiet::STAYED_QUIET;

use super::*;

/// Whose turn it is that ends without a word, and what is written of it.
#[derive(Clone)]
pub(super) struct Quietly {
    pub(super) channel_id: Uuid,
    pub(super) agent: Uuid,
    pub(super) run_id: Uuid,
    /// The audit row of the turn. `None`: it asked its model nothing.
    pub(super) turn: Option<Value>,
    /// Nobody had called for it: the line it was about, and why nothing is said to that.
    pub(super) unasked: Option<(Heard, WhyNot)>,
}

impl Quietly {
    /// The run's end, the eye off its line, the rail's last frame and the audit, in the caller's transaction, which ends the
    /// job right after. A run that is over by now, stopped by somebody or by the line being deleted, keeps the end it has.
    /// One that never began was never on the rail, and leaves nothing there.
    pub(super) async fn write_in_tx(
        &self,
        conn: &mut PgConnection,
        workspace_id: Uuid,
    ) -> Result<(), DbError> {
        let run_id = self.run_id;
        let was = momo_agent::team_ai_task::run_status_in_tx(conn, workspace_id, run_id).await?;
        let word = json!({"code": STAYED_QUIET});
        if momo_agent::cancel_run_in_tx(conn, workspace_id, run_id, &word).await? {
            momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id)
                .await?;
            if was != Some(RunStatus::Queued) {
                emit_terminal_agent_status(
                    conn,
                    workspace_id,
                    self.channel_id,
                    self.agent,
                    run_id,
                    RunStatus::Cancelled,
                )
                .await?;
            }
            if let Some(turn) = &self.turn {
                audit::write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "team_ai.turn")
                        .by(self.agent)
                        .run(run_id)
                        .with_schema("momo.team_ai_turn.v1", turn.clone()),
                )
                .await?;
            }
        }
        if let Some((heard, why)) = &self.unasked {
            listen::skipped_in_tx(conn, heard, Some(run_id), *why).await?;
        }
        Ok(())
    }
}

impl AgentWorker {
    /// The turn's model has nothing to say.
    pub(super) async fn team_ai_stay_quiet(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        spend: Option<Spend>,
        trace: &TurnTrace,
    ) -> Settlement {
        let quietly = Quietly {
            channel_id: payload.channel_id,
            agent: payload.agent_member_id,
            run_id,
            turn: Some(trace.audit_detail(spend, STAYED_QUIET)),
            unasked: None,
        };
        match self.end_quietly(job, quietly).await {
            Ok(settlement) => settlement,
            Err(error) => {
                self.settle_retryable(
                    job,
                    &format!("team ai quiet end failed: {error}"),
                    &crate::personal::neutral_endpoint(),
                )
                .await
            }
        }
    }

    /// One transaction, and the end of the job. `Err`: the database said no, and nothing has ended.
    pub(super) async fn end_quietly(
        &self,
        job: &ClaimedAgentJob,
        quietly: Quietly,
    ) -> Result<Settlement, DbError> {
        let run_id = quietly.run_id;
        let (claim, spent) = (job.clone(), self.spend.of(job));
        let ended = with_result_tx(&self.pool, job, move |conn| {
            let (claim, spent, quietly) = (claim.clone(), spent.clone(), quietly.clone());
            Box::pin(async move {
                quietly.write_in_tx(conn, claim.workspace_id).await?;
                end_request_in_tx(conn, &claim, spent.as_ref(), Some(STAYED_QUIET)).await?;
                Ok(())
            })
        })
        .await;
        match ended {
            Ok(()) => {
                self.spend.written(job);
                self.settle_done(job, Some(STAYED_QUIET)).await;
                Ok(Settlement::Skipped)
            }
            Err(JobTxError::NotMine) => Ok(self.job_was_lost(job, run_id)),
            Err(JobTxError::Db(error)) => Err(error),
        }
    }
}
