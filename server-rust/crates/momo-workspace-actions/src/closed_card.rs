//! What a card that registered nothing leaves behind, taken back in the transaction that closes it.
//!
//! One place for every way an approval ends without an approval: a person's rejection and a tap after the
//! deadline (`momo-server`'s decision route), and the deadline nobody answered in an installation that
//! runs no notifier (`momo-agent-worker`'s stand-in sweep, #8197).
use momo_agent::actions::{
    ACTION_EXPRESSION_CREATE, ACTION_EXPRESSION_SET_CREATE, ACTION_TYPE_WORKSPACE_ACTION,
};
use momo_agent::approval::LockedApproval;
use momo_db::{DbError, PgConnection};
use momo_expressions::set::Retire;
use serde_json::Value;
use uuid::Uuid;

/// Take back what the closing `approval` offered. The caller holds the approval's row.
///
/// * `expression.create` — the candidates' pictures go and the agent's words in them are blanked; the
///   rows stay as the record of what was offered and why a receive failed (ADR-0186 v8 X8-2).
/// * `expression.set.create` — the same for its drafts, and its head moves `proposed → expired`, so no
///   end of an approval can leave a head that blocks the agent's next set (ADR-0218 §12 L8-3).
/// * an avatar proposal — its **staged** image is deleted (ADR-0186 증보 v3 V3-2a). An applied one is
///   never touched.
///
/// Any other approval has nothing to give back.
pub async fn reclaim_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    end: Retire,
) -> Result<(), DbError> {
    if approval.action_type != ACTION_TYPE_WORKSPACE_ACTION {
        return Ok(());
    }
    let (workspace, id) = (approval.workspace_id, approval.id);
    match approval
        .payload
        .pointer("/action/id")
        .and_then(Value::as_str)
    {
        Some(ACTION_EXPRESSION_CREATE) => {
            momo_expressions::action::reclaim_in_tx(conn, workspace, id)
                .await
                .map_err(expression_error)?;
        }
        Some(ACTION_EXPRESSION_SET_CREATE) => {
            momo_expressions::set::retire_proposed_in_tx(conn, workspace, id, end)
                .await
                .map_err(expression_error)?;
        }
        _ => {}
    }
    let avatar = approval.payload.pointer("/action/args/avatar");
    let staged = avatar
        .filter(|avatar| avatar.get("source").and_then(Value::as_str) == Some("staged"))
        .and_then(|avatar| avatar.get("imageId"))
        .and_then(Value::as_str)
        .and_then(|id| Uuid::parse_str(id).ok());
    if let Some(image_id) = staged {
        momo_messaging::delete_staged_avatar_image_in_tx(conn, workspace, image_id).await?;
    }
    Ok(())
}

fn expression_error(error: momo_expressions::Error) -> DbError {
    match error {
        momo_expressions::Error::Db(error) => error,
        other => DbError::Sqlx(sqlx::Error::Protocol(other.to_string())),
    }
}
