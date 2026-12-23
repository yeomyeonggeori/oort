//! ADR-0240 D1 (#8158) — which of the agents a person may call has really come back with a picture.
//!
//! ```text
//! GET /v1/workspaces/{ws}/agents/makers?for=expression  → 200 {agents: [{agentMemberId, makes: "yes"|"no"|"unknown"}]}
//! ```
//!
//! * **`yes` is something that happened**: the last request of this kind came back with a picture, lately and over the
//!   connection the agent has now (`momo_agent::drawing`). **`no` is structure**: there is no road by which this agent
//!   could answer with a card. Everything else is `unknown`, and nothing here is read from a setting.
//! * **It guides a choice and decides nothing.** An `unknown` agent may be asked, and the doors are judged when the
//!   request runs.
//! * A person's full app session, not a guest's (a guest registers no expression). The path is in no agent,
//!   developer-token, signed-host or push route table.
//! * Only agents on the caller's roster whom the caller may call. When it happened, who asked and how often are not said.

use axum::extract::{Path, Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_agent::drawing::{drew_lately_in_tx, DrawingPurpose};
use momo_agent::{
    load_agent_read_facts_in_tx, AgentExecutionPlace, AgentReadFacts, CALLABLE_BY_OWNER_ONLY,
};
use momo_auth::{active_workspace_role, Principal, WorkspaceRole};
use momo_db::sqlx;
use momo_messaging::members_visible_to_viewer_in_tx;
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{Makes, PictureMakerDto, PictureMakersResponse};
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, require_human, settle_db, workspace_scope};
use crate::AppState;

const APP_SESSION_ONLY: &str = "asking which agents make pictures needs a person's app session";
const NOT_A_MEMBER: &str = "active non-guest membership required";
const BAD_PURPOSE: &str = "for must be expression";

#[derive(Debug, Default, Deserialize)]
pub struct MakersQuery {
    #[serde(default, rename = "for")]
    pub purpose: Option<String>,
}

/// Is there a road by which an agent running **there** can answer a request for an expression with a card?
fn expression_road(place: AgentExecutionPlace) -> bool {
    match place {
        // The server takes the picture out of the co-hosted Hermes' answer.
        AgentExecutionPlace::SameServer => true,
        // It may raise the card itself over the Agent Port; whether its tools draw is nothing this server sees.
        AgentExecutionPlace::ExternalConnection | AgentExecutionPlace::LocalMachine => true,
        // The server's own worker calls a model for it and takes words back. The default identity is one of these.
        AgentExecutionPlace::SharedRunner | AgentExecutionPlace::DedicatedRunner => false,
    }
}

fn may_call(facts: &AgentReadFacts, viewer: Uuid) -> bool {
    facts.callable_by != CALLABLE_BY_OWNER_ONLY
        || facts
            .owner
            .as_ref()
            .is_some_and(|(owner, _)| *owner == viewer)
}

/// `GET /v1/workspaces/{ws}/agents/makers?for=`.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<MakersQuery>,
) -> Result<Response, ApiError> {
    require_human(&principal, APP_SESSION_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(APP_SESSION_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let purpose = query
        .purpose
        .as_deref()
        .and_then(DrawingPurpose::parse)
        .ok_or_else(|| ApiError::bad_request(BAD_PURPOSE))?;
    let viewer = principal.member_id;
    let agents = settle_db(
        "makers.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match active_workspace_role(conn, workspace_id, viewer).await? {
                    None | Some(WorkspaceRole::Guest) => {
                        return Ok(Err(ApiError::forbidden(NOT_A_MEMBER)))
                    }
                    Some(_) => {}
                }
                let working: Vec<Uuid> = sqlx::query_scalar(
                    "SELECT m.id FROM member m \
                      WHERE m.workspace_id = $1 AND m.kind = 'agent' AND m.status = 'active' \
                        AND m.deleted_at IS NULL \
                        AND NOT EXISTS (SELECT 1 FROM team_agent_lifecycle tal \
                                         WHERE tal.workspace_id = m.workspace_id \
                                           AND tal.agent_member_id = m.id AND tal.state = 'archived') \
                      ORDER BY m.id",
                )
                .bind(workspace_id)
                .fetch_all(&mut *conn)
                .await?;
                let visible =
                    members_visible_to_viewer_in_tx(conn, workspace_id, viewer, &working).await?;
                let visible: Vec<Uuid> = working
                    .into_iter()
                    .filter(|agent| visible.contains(agent))
                    .collect();
                let mut facts = load_agent_read_facts_in_tx(conn, workspace_id, &visible).await?;
                facts.sort_by_key(|facts| facts.agent_member_id);
                let drew = drew_lately_in_tx(conn, workspace_id, purpose).await?;
                Ok(Ok(facts
                    .iter()
                    .filter(|facts| may_call(facts, viewer))
                    .map(|facts| PictureMakerDto {
                        agent_member_id: facts.agent_member_id.to_string(),
                        makes: if !expression_road(facts.axes.execution_place) {
                            Makes::No
                        } else if drew.contains(&facts.agent_member_id) {
                            Makes::Yes
                        } else {
                            Makes::Unknown
                        },
                    })
                    .collect::<Vec<_>>()))
            })
        })
        .await,
    )?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(PictureMakersResponse { agents }),
    )
        .into_response())
}
