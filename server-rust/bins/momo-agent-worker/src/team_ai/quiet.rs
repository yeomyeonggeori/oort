//! The end of a turn that stays quiet (ADR-0217 증보 2026-12-29, #8097). Which turn may, and what its model is told, is
//! `momo_workspace_actions::team_ai_quiet`'s.
//!
//! Nothing is written in the conversation. The run is `cancelled` with one closed word: it did not fail, and it answered
//! nobody. As `succeeded` it would leave a ✅ under the line, and that is an answer; as `failed` it would count as a fault.
//! What may be gone on from is an agent's line (`momo_agent::dm_follow`), so it opens nothing, and the answer before it stays
//! what it was.

use momo_workspace_actions::team_ai_quiet::STAYED_QUIET;

use super::*;

impl AgentWorker {
    /// One transaction: the run's end, the eye off its line, the rail's last frame, one audit row, what the turn spent and its
    /// job. A run that is over by now, stopped by somebody or by the line being deleted, keeps the end it has.
    pub(super) async fn team_ai_stay_quiet(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        spend: Option<Spend>,
        trace: &TurnTrace,
    ) -> Settlement {
        let (workspace_id, channel_id) = (job.workspace_id, payload.channel_id);
        let agent = payload.agent_member_id;
        let detail = trace.audit_detail(spend, STAYED_QUIET);
        let (claim, spent) = (job.clone(), self.spend.of(job));
        let ended = with_result_tx(&self.pool, job, move |conn| {
            let (claim, spent, detail) = (claim.clone(), spent.clone(), detail.clone());
            Box::pin(async move {
                let word = json!({"code": STAYED_QUIET});
                if momo_agent::cancel_run_in_tx(conn, workspace_id, run_id, &word).await? {
                    momo_messaging::status_reaction::on_run_terminal_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                    )
                    .await?;
                    emit_terminal_agent_status(
                        conn,
                        workspace_id,
                        channel_id,
                        agent,
                        run_id,
                        RunStatus::Cancelled,
                    )
                    .await?;
                    audit::write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "team_ai.turn")
                            .by(agent)
                            .run(run_id)
                            .with_schema("momo.team_ai_turn.v1", detail),
                    )
                    .await?;
                }
                end_request_in_tx(conn, &claim, spent.as_ref(), Some(STAYED_QUIET)).await?;
                Ok(())
            })
        })
        .await;
        match ended {
            Ok(()) => {
                self.spend.written(job);
                self.settle_done(job, Some(STAYED_QUIET)).await;
                Settlement::Skipped
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                self.settle_retryable(
                    job,
                    &format!("team ai quiet end failed: {error}"),
                    &crate::personal::neutral_endpoint(),
                )
                .await
            }
        }
    }
}
