//! The Messenger Map in the worker's turns (ADR-0230 D3 · 증보 2026-12-30, #8097): one call, looked up and counted in one
//! short transaction. What the tools are and how much a piece of work gets is
//! [`momo_workspace_actions::messenger_map_tools`]'s; each loop decides only whether it offers them.

use momo_db::{with_tenant_tx, DbError};
use momo_workspace_actions::messenger_map_tools::{self as map, MapCall, MapReply};
use serde_json::Value;
use uuid::Uuid;

use crate::AgentWorker;

/// A turn of an agent that goes on asking for the guide after it was told there is no more ends with this.
pub(crate) const NO_MORE_REPLY: &str = "안내를 더 찾아볼 수 없어서 여기서 마쳤어요.";

impl AgentWorker {
    pub(crate) async fn map_answer(
        &self,
        workspace_id: Uuid,
        run_id: Uuid,
        agent_member_id: Uuid,
        tool: &str,
        args: Value,
    ) -> Result<MapReply, DbError> {
        let settings = self.config.messenger_map.clone();
        let tool = tool.to_owned();
        let call = MapCall {
            workspace_id,
            run_id,
            agent_member_id,
            via_token: None,
        };
        let reply = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move { map::answer_in_tx(conn, call, &settings, &tool, &args).await })
        })
        .await?;
        tracing::info!(run_id = %run_id, code = reply.code.as_str(), "messenger map looked up");
        Ok(reply)
    }
}
