//! ADR-0229 D3 · 검증 표 「접근 회수·기록」 (#7023): the conversation a managed turn hands its model
//! is held to the agent's stored channel read tier **as it stands when the turn runs**.
//!
//! The job was queued with a snapshot of the channel's recent messages (`recent_messages`) on a
//! first turn, or re-read live by `AgentWorker::hydrate_resume_context` (`src/lib.rs`) on an
//! approval resume. A tier narrowed or revoked before the turn runs must close the wide read too,
//! so the filter runs here, just before the turn reads the window — the same judgment the REST
//! gateway applies at hand-out (`agent_gateway.rs`) and the Agent Port applies to its pages:
//!
//! * the floor comes from [`momo_agent::worker_read_floor_in_tx`] — the worker role reads the tier
//!   only through the `agent_channel_read_floor_for_worker` definer function, never the table;
//! * the kept ids come from [`momo_messaging::message_ids_within_floor_in_tx`];
//! * the job's own trigger message always stays (it is the request being answered);
//! * an entry without a readable id is dropped once a floor applies;
//! * the workspace's team helper (the team AI) keeps the room it answers in — D3's helper exception;
//! * a DM, or a seat with no stored tier while the access layer is off, is untouched.

use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_messaging::ChannelPageReadFloor;
use uuid::Uuid;

use crate::payload::AgentJobPayload;

/// Hold `payload.recent_messages` to the agent's read floor in the job's channel. An error leaves the
/// payload untouched and must not be run past: the caller retries the job instead.
pub async fn hold_recent_messages_to_read_floor(
    pool: &PgPool,
    workspace_id: Uuid,
    payload: &mut AgentJobPayload,
    access_layer_enabled: bool,
) -> Result<(), DbError> {
    if payload.recent_messages.is_empty() {
        return Ok(());
    }
    let agent_member_id = payload.agent_member_id;
    let channel_id = payload.channel_id;
    let ids: Vec<Uuid> = payload
        .recent_messages
        .iter()
        .filter_map(|message| message.message_id)
        .collect();
    let readable = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let helper =
                momo_messaging::team_ai_alias::read_team_ai_member_in_tx(conn, workspace_id)
                    .await?;
            if helper.member_id == Some(agent_member_id) {
                return Ok(None);
            }
            let Some(floor) = momo_agent::worker_read_floor_in_tx(
                conn,
                workspace_id,
                channel_id,
                agent_member_id,
                access_layer_enabled,
            )
            .await?
            else {
                return Ok(None);
            };
            let floor = match floor {
                momo_agent::AgentPortReadFloor::MentionThreads => {
                    ChannelPageReadFloor::MentionThreads { agent_member_id }
                }
                momo_agent::AgentPortReadFloor::MentionThreadsOrSince(approved_at) => {
                    ChannelPageReadFloor::MentionThreadsOrSince {
                        agent_member_id,
                        approved_at,
                    }
                }
            };
            momo_messaging::message_ids_within_floor_in_tx(conn, channel_id, &ids, floor)
                .await
                .map(Some)
        })
    })
    .await?;
    if let Some(readable) = readable {
        let trigger = payload.trigger_message_id;
        payload.recent_messages.retain(|message| {
            message
                .message_id
                .is_some_and(|id| readable.contains(&id) || trigger == Some(id))
        });
    }
    Ok(())
}
