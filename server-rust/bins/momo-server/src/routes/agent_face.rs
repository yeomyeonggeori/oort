//! ADR-0162 증보 28 PR1 (#8092) — a person says what an agent is, after it has come in.
//!
//! ```text
//! PUT /v1/workspaces/{ws}/agents/{agent}/product   {"product": "dots" | … | null}
//! ```
//!
//! The choice an invite already takes (ADR-0193 D28), for an agent that is here. It is for the face alone: no permission, no
//! call and no waking reads it. Nothing is guessed from a name, a handle, what a client calls itself or the address it signed
//! in from, and an agent's own credential cannot choose.
//!
//! An agent's picture has the same people behind it: [`super::member_avatar`].

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::{choose_agent_product_in_tx, Principal};
use momo_db::audit::{write_audit, AuditEntry};
use momo_messaging::{announce_member_face_changed_in_tx, AvatarActor};
use serde_json::{json, Value};

use crate::auth::FullPersonSession;
use crate::dto::AgentProductResponse;
use crate::error::ApiError;
use crate::routes::agent_invites::PRODUCTS;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
    DbRejectable,
};
use crate::AppState;

/// The agent has no connection to choose for: a team agent, a Hermes of this server, the team AI.
pub(crate) const CODE_NO_CONNECTION: &str = "agent_has_no_connection";

/// A person, in their own app session: no agent, no developer connection, no narrow token.
pub(crate) fn person_in_the_app(
    principal: &Principal,
    session: Option<Extension<FullPersonSession>>,
) -> Result<AvatarActor, ApiError> {
    require_human(principal, "human agent owner or workspace admin required")?;
    if session.is_none() {
        return Err(ApiError::forbidden("a person's own session is required"));
    }
    Ok(AvatarActor {
        member_id: principal.member_id,
        via_token_id: audit_via_token_id(principal),
    })
}

/// A closed object with `product` in it. `null` takes the choice back; a body without the key is a mistake, not that.
fn parse_choice(body: &[u8]) -> Result<Option<&'static str>, ApiError> {
    let value: Value = serde_json::from_slice(body)
        .map_err(|_| ApiError::bad_request("the body must be a JSON object"))?;
    let product = match value.as_object() {
        Some(object) if object.len() == 1 => object.get("product"),
        _ => None,
    }
    .ok_or_else(|| ApiError::bad_request("the body takes product and nothing else"))?;
    if product.is_null() {
        return Ok(None);
    }
    PRODUCTS
        .into_iter()
        .find(|known| product.as_str() == Some(known))
        .map(Some)
        .ok_or_else(|| ApiError::bad_request("unknown product"))
}

/// `PUT /v1/workspaces/{ws}/agents/{agent}/product`: whoever may rename the agent says what it is. An agent whose connection
/// ended has a face too. Choosing what is chosen already changes nothing and tells nobody.
pub async fn put_product(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    session: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
    body: Bytes,
) -> Result<Json<AgentProductResponse>, ApiError> {
    let actor = person_in_the_app(&principal, session)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_id = path_uuid(&agent, "invalid agent id")?;
    let product = parse_choice(&body)?;

    let outcome: DbRejectable<()> = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(refused) = super::agents::require_agent_editor_in_tx(
                conn,
                workspace_id,
                agent_id,
                actor.member_id,
            )
            .await?
            {
                return Ok(Err(refused));
            }
            let Some(before) =
                choose_agent_product_in_tx(conn, workspace_id, agent_id, product).await?
            else {
                return Ok(Err(ApiError::coded(
                    StatusCode::CONFLICT,
                    CODE_NO_CONNECTION,
                    "this agent has no outside connection",
                )));
            };
            if before.as_deref() == product {
                return Ok(Ok(()));
            }
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "agent.product.set")
                    .by(actor.member_id)
                    .about(agent_id)
                    .target("member", agent_id)
                    .via_token(actor.via_token_id)
                    .with_schema(
                        "momo.agent.product.set.v1",
                        json!({ "old": before, "new": product }),
                    ),
            )
            .await?;
            announce_member_face_changed_in_tx(conn, workspace_id, agent_id).await?;
            Ok(Ok(()))
        })
    })
    .await;
    settle_db("agent_face.put_product", outcome)?;
    Ok(Json(AgentProductResponse { product }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PR-T2: a closed object, and `null` is an answer while a missing key is none.
    #[test]
    fn the_body_is_one_known_product_or_null() {
        for product in PRODUCTS {
            let body = json!({ "product": product }).to_string();
            assert_eq!(parse_choice(body.as_bytes()).ok(), Some(Some(product)));
        }
        assert_eq!(parse_choice(br#"{"product":null}"#).ok(), Some(None));
        for body in [
            "",
            "null",
            "[]",
            "{}",
            r#"{"product":"Dots"}"#,
            r#"{"product":"chatgpt"}"#,
            r#"{"product":""}"#,
            r#"{"product":1}"#,
            r#"{"product":"dots","name":"x"}"#,
            r#"{"Product":"dots"}"#,
        ] {
            let refused = parse_choice(body.as_bytes()).expect_err(body);
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{body}");
        }
    }
}
