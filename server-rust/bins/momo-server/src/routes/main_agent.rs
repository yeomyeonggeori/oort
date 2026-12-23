//! ADR-0239 D7 (#8125) — the agent a person put on their 「부르기」 button, the same on every device.
//!
//! ```text
//! GET | PUT /v1/workspaces/{ws}/members/me/main-agent   {agentMemberId: uuid | null}
//! ```
//!
//! * **A person's full app session, about themselves.** `/members/me` is the whole address, the body has no member
//!   field, and the table's policy binds the owner too.
//! * **It chooses a face.** Calling, reading and cost are judged where they were; nothing else reads the choice.
//! * **Judged on the way in and on every way out** ([`shown_to`]): an active team agent on the caller's own roster
//!   now. Anything else is one 404 when choosing and `null` when reading, so neither says that an agent the caller cannot
//!   see is still here. A resting agent stays the answer: the client draws the default until it is back.
//! * No event and no audit row, like the sidebar's layout: other devices read it when they come to the front.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::{Extension, Json};
use momo_agent::{
    is_agent_archived_in_tx, load_agent_read_facts_in_tx, AgentClassification,
    CALLABLE_BY_OWNER_ONLY,
};
use momo_auth::{active_workspace_role, Principal};
use momo_db::{sqlx, DbError, PgConnection};
use momo_messaging::{main_agent_in_tx, members_visible_to_viewer_in_tx, set_main_agent_in_tx};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{MainAgentResponse, SetMainAgentRequest};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, path_uuid, require_human, settle_db, workspace_scope,
};
use crate::AppState;

const APP_SESSION_ONLY: &str = "choosing an agent needs a person's app session";
const NOT_A_MEMBER: &str = "active human membership required";
const BAD_BODY: &str = "body must be {agentMemberId: uuid or null} and nothing else";
const AGENT_NOT_FOUND: &str = "agent not found";

fn person(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, APP_SESSION_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(APP_SESSION_ONLY));
    }
    Ok(())
}

/// May `viewer` have `agent` on the button now: on their roster (a guest's is who shares a channel with them),
/// active, not archived, and the team's rather than somebody's own.
async fn shown_to(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    agent: Uuid,
) -> Result<bool, DbError> {
    if members_visible_to_viewer_in_tx(conn, workspace_id, viewer, &[agent])
        .await?
        .is_empty()
        || is_agent_archived_in_tx(conn, workspace_id, agent).await?
    {
        return Ok(false);
    }
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member WHERE workspace_id = $1 AND id = $2 AND status = 'active')",
    )
    .bind(workspace_id)
    .bind(agent)
    .fetch_one(&mut *conn)
    .await?;
    let facts = load_agent_read_facts_in_tx(conn, workspace_id, &[agent]).await?;
    Ok(active
        && facts.first().is_some_and(|facts| {
            facts.axes.classification != Some(AgentClassification::Personal)
                && facts.callable_by != CALLABLE_BY_OWNER_ONLY
        }))
}

/// `GET …/members/me/main-agent`. `null`: the workspace's default.
pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<MainAgentResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let me = principal.member_id;
    let agent = settle_db(
        "main_agent.get",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, me)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden(NOT_A_MEMBER)));
                }
                let chosen = main_agent_in_tx(conn, workspace_id, me).await?;
                Ok(Ok(match chosen {
                    Some(agent) if shown_to(conn, workspace_id, me, agent).await? => Some(agent),
                    _ => None,
                }))
            })
        })
        .await,
    )?;
    Ok(Json(MainAgentResponse {
        agent_member_id: agent.map(|id| id.to_string()),
    }))
}

/// `PUT …/members/me/main-agent`.
pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Result<Json<SetMainAgentRequest>, JsonRejection>,
) -> Result<Json<MainAgentResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_BODY))?;
    let agent = request
        .agent_member_id
        .as_deref()
        .map(|raw| path_uuid(raw, BAD_BODY))
        .transpose()?;
    let me = principal.member_id;
    settle_db(
        "main_agent.put",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, me)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden(NOT_A_MEMBER)));
                }
                if let Some(agent) = agent {
                    if !shown_to(conn, workspace_id, me, agent).await? {
                        return Ok(Err(ApiError::not_found(AGENT_NOT_FOUND)));
                    }
                }
                set_main_agent_in_tx(conn, workspace_id, me, agent).await?;
                Ok(Ok(()))
            })
        })
        .await,
    )?;
    Ok(Json(MainAgentResponse {
        agent_member_id: agent.map(|id| id.to_string()),
    }))
}
