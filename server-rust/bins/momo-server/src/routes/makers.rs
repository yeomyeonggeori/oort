//! ADR-0240 D1 (#8158) — which of the agents a person may call has really come back with a picture.
//!
//! ```text
//! GET /v1/workspaces/{ws}/agents/makers?for=expression|app_icon
//!   → 200 {agents: [{agentMemberId, makes: "yes"|"no"|"unknown", viaAgentMemberId?}]}
//! ```
//!
//! * **`yes` is something that happened**: the last request of this kind came back with a picture, lately and over the
//!   connection the agent has now (`momo_agent::drawing`). **`no` is structure**: there is no road by which this agent
//!   could answer with a card. Everything else is `unknown`, and nothing here is read from a setting.
//! * **It guides a choice and decides nothing.** An `unknown` agent may be asked, and the doors are judged when the
//!   request runs.
//! * A person's full app session, not a guest's (a guest registers no expression). The path is in no agent,
//!   developer-token, signed-host or push route table.
//! * **`app_icon`** (ADR-0240 D2) has two roads: the co-hosted Hermes, and the workspace's helper handing it on to that
//!   Hermes (`viaAgentMemberId`, when there is exactly one the caller could hand to and may see). While this server makes
//!   no app icons the purpose is unknown to it (400).
//! * Only agents on the caller's roster whom the caller may call: an agent that acts with its owner's apps, or is
//!   somebody's own outside connection, is named to that person alone. When it happened, who asked and how often are not said.

use axum::extract::{Path, Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_agent::drawing::{drew_lately_in_tx, helper_drew_lately_in_tx, DrawingPurpose};
use momo_agent::team_ai_roles::HERMES;
use momo_agent::{
    load_agent_read_facts_in_tx, AgentExecutionPlace, AgentReadFacts, CALLABLE_BY_OWNER_ONLY,
};
use momo_auth::{active_workspace_role, Principal, WorkspaceRole};
use momo_db::sqlx;
use momo_messaging::members_visible_to_viewer_in_tx;
use momo_workspace_actions::team_ai::TeamAiWorkspace;
use momo_workspace_actions::team_ai_hermes::{
    pinned_agents_in_tx, resolve_target, TargetResolution,
};
use momo_workspace_actions::team_ai_limits::delegation_cap;
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{Makes, PictureMakerDto, PictureMakersResponse};
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, require_human, settle_db, workspace_scope};
use crate::AppState;

const APP_SESSION_ONLY: &str = "asking which agents make pictures needs a person's app session";
const NOT_A_MEMBER: &str = "active non-guest membership required";
const BAD_PURPOSE: &str = "for must be expression or app_icon, where this server makes it";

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

/// The one agent of the workspace that can hand an app icon on, and to whom.
struct Helper {
    member_id: Uuid,
    via: Uuid,
    drew: bool,
}

/// The helper, when the workspace lets it hand work to a Hermes `viewer` could have asked. `None`: there is no road.
async fn helper_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    caps: &momo_workspace_actions::team_ai_limits::OperatorCaps,
) -> Result<Option<Helper>, momo_db::DbError> {
    let settings: Option<serde_json::Value> =
        sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
            .bind(workspace_id)
            .fetch_optional(&mut *conn)
            .await?;
    let state = settings
        .as_ref()
        .map(TeamAiWorkspace::from_settings)
        .unwrap_or_default();
    let Some(member_id) = state.member_id else {
        return Ok(None);
    };
    if !state.roles.is_on(HERMES) || delegation_cap(&state.limits, caps).is_none() {
        return Ok(None);
    }
    let pinned = pinned_agents_in_tx(conn, workspace_id, member_id).await?;
    let TargetResolution::One(target) = resolve_target(&pinned, viewer) else {
        return Ok(None);
    };
    let via = target.member_id;
    let drew = helper_drew_lately_in_tx(conn, workspace_id, member_id, via).await?;
    Ok(Some(Helper {
        member_id,
        via,
        drew,
    }))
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
        .filter(|purpose| *purpose != DrawingPurpose::AppIcon || state.app_icons)
        .ok_or_else(|| ApiError::bad_request(BAD_PURPOSE))?;
    let viewer = principal.member_id;
    let caps = state.team_ai_caps;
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
                       JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
                      WHERE m.workspace_id = $1 AND m.kind = 'agent' AND m.status = 'active' \
                        AND m.deleted_at IS NULL \
                        AND COALESCE(a.connector_owner_human_id, $2) = $2 \
                        AND COALESCE(a.personal_external_owner_id, $2) = $2 \
                        AND NOT EXISTS (SELECT 1 FROM team_agent_lifecycle tal \
                                         WHERE tal.workspace_id = m.workspace_id \
                                           AND tal.agent_member_id = m.id AND tal.state = 'archived') \
                      ORDER BY m.id",
                )
                .bind(workspace_id)
                .bind(viewer)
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
                let helper = match purpose {
                    DrawingPurpose::Expression => None,
                    DrawingPurpose::AppIcon => {
                        helper_in_tx(conn, workspace_id, viewer, &caps).await?
                    }
                };
                Ok(Ok(facts
                    .iter()
                    .filter(|facts| may_call(facts, viewer))
                    .map(|facts| {
                        let helper = helper
                            .as_ref()
                            .filter(|helper| helper.member_id == facts.agent_member_id);
                        let place = facts.axes.execution_place;
                        let road = match purpose {
                            DrawingPurpose::Expression => expression_road(place),
                            DrawingPurpose::AppIcon => {
                                helper.is_some() || place == AgentExecutionPlace::SameServer
                            }
                        };
                        let drew = helper.map_or_else(
                            || drew.contains(&facts.agent_member_id),
                            |helper| helper.drew,
                        );
                        PictureMakerDto {
                            agent_member_id: facts.agent_member_id.to_string(),
                            makes: if !road {
                                Makes::No
                            } else if drew {
                                Makes::Yes
                            } else {
                                Makes::Unknown
                            },
                            via_agent_member_id: helper
                                .filter(|helper| visible.contains(&helper.via))
                                .map(|helper| helper.via.to_string()),
                        }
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
