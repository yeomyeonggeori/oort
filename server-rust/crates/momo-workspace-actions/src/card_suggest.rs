//! Shared transaction-time gate for `momo.command_suggest` cards (#6481).
//!
//! Every door that posts a suggestion card inside a tenant transaction builds its `message.props`
//! through [`command_suggest_props_in_tx`] instead of calling
//! `momo_messaging::wallpaper_attachment_allowed_in_tx` and `momo_agent::command_suggest_props`
//! separately. Opening `appearance.wallpaper` to a new door (such as the team AI helper) then
//! routes through one provenance check (ADR-0174 M6).

use momo_agent::card_suggest::{
    command_suggest_props, wallpaper_attachment_id, SuggestionRefusal, ValidatedSuggestion,
};
use momo_db::{DbError, PgConnection};
use serde_json::Value;
use uuid::Uuid;

/// Verify every transaction-scoped precondition of `suggestion` (today: `appearance.wallpaper`
/// `attachment:<id>` provenance, ADR-0174 M6) and assemble its `momo.command_suggest` props.
///
/// Returns `Ok(Err(SuggestionRefusal::InvalidArguments))` when an `appearance.wallpaper`
/// attachment reference does not name a completed live image uploaded by `requester_member_id`
/// or `agent_member_id` in `channel_id`.
pub async fn command_suggest_props_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    requester_member_id: Uuid,
    agent_member_id: Uuid,
    suggestion: &ValidatedSuggestion,
) -> Result<Result<Value, SuggestionRefusal>, DbError> {
    if let Some(attachment_id) = wallpaper_attachment_id(suggestion) {
        if !momo_messaging::wallpaper_attachment_allowed_in_tx(
            conn,
            workspace_id,
            requester_member_id,
            agent_member_id,
            channel_id,
            attachment_id,
        )
        .await?
        {
            return Ok(Err(SuggestionRefusal::InvalidArguments));
        }
    }
    Ok(Ok(command_suggest_props(suggestion, requester_member_id)))
}
