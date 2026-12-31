//! Cometto's one-turn placement request (ADR-0148, 2026-12-31). No address comes from the model.

use super::*;
use crate::job_tx::with_job_tx;
use momo_agent::tools::{normalize, ToolDefinition};
use momo_outbox::hold_claimed_job_in_tx;

pub(super) const NAME: &str = "reply_in_thread";

pub(super) fn definition() -> ToolDefinition {
    ToolDefinition {
        name: NAME,
        description: "이번 부탁에서 사람이 명시적으로 답글·스레드로 달라고 할 때만, 답하기 전에 한 번 써. \
                      이 답만 부른 글 밑에 달려. Reply in thread · スレッドで返信 · 在话题中回复 · 在討論串回覆 · \
                      responde en el hilo · réponds dans le fil.",
        parameters: json!({"type":"object", "properties":{}, "required":[], "additionalProperties":false}),
    }
}

/// Coalesce repeated calls. Never take an address, even alongside a valid call.
pub(super) fn take(calls: &mut Vec<ProviderToolCall>) -> Option<bool> {
    let mut valid = None;
    calls.retain(|call| {
        if normalize(&call.name) != NAME {
            return true;
        }
        valid = Some(valid.unwrap_or(true) && call.arguments_json() == json!({}));
        false
    });
    valid
}

/// Recheck Cometto's identity and roll back the choice if another worker took the job.
pub(super) async fn choose(
    pool: &momo_db::PgPool,
    job: &ClaimedAgentJob,
    run_id: Uuid,
    agent: Uuid,
) -> Result<ToolOutcome, JobTxError> {
    let workspace_id = job.workspace_id;
    let claim = job.clone();
    with_job_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            if !cometto_persona::is_default_identity_in_tx(conn, workspace_id, agent).await? {
                return Ok(ToolOutcome::NotAllowed);
            }
            if !momo_agent::run::request_cometto_reply_in_tx(conn, workspace_id, run_id, agent)
                .await?
            {
                return Ok(ToolOutcome::Data(
                    "자리를 바꿀 수 없어. 원래 자리에서 답해.".into(),
                ));
            }
            hold_claimed_job_in_tx(conn, &claim, None).await?;
            Ok(ToolOutcome::Data("이번 답은 스레드에 달려.".into()))
        })
    })
    .await
}
