//! #8092 — the window a model is asked with is the one there is when it is asked. The job was queued with it, or a resume read
//! it again before its tool ran; [`momo_messaging::refresh_context_windows_in_tx`] says what is brought up to date.

use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_messaging::ContextEntry;
use uuid::Uuid;

use crate::payload::{AgentJobPayload, RecentMessage};

impl ContextEntry for RecentMessage {
    fn message_id(&self) -> Option<Uuid> {
        self.message_id
    }

    fn set_body(&mut self, body: String) {
        self.body = Some(body);
    }
}

/// Bring `payload.recent_messages` up to date. After an error the turn is not to go on: its job is tried again.
pub(crate) async fn refresh_recent_messages(
    pool: &PgPool,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    payload: &mut AgentJobPayload,
) -> Result<(), DbError> {
    let mut window = std::mem::take(&mut payload.recent_messages);
    if window.is_empty() {
        return Ok(());
    }
    payload.recent_messages = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            momo_messaging::refresh_context_windows_in_tx(conn, agent_member_id, vec![&mut window])
                .await?;
            Ok(window)
        })
    })
    .await?;
    Ok(())
}
