//! ADR-0241 D6 (#8175) — the people a person does not want to hear from, in this workspace.
//!
//! ```text
//! GET    /v1/workspaces/{ws}/members/me/blocks             -> my list
//! PUT    /v1/workspaces/{ws}/members/me/blocks/{member}    -> the line, whether it is new or was there
//! DELETE /v1/workspaces/{ws}/members/me/blocks/{member}    -> 204, whether or not it was there
//! ```
//!
//! * **A person's full app session**, guests included. An agent, a developer token and the narrow tokens have no row here,
//!   and the three routes are `no-store`.
//! * **Nobody else learns of it**: no audit row, no log line, no frame to a room or to the other person. The caller's own
//!   apps are told to read again ([`read_again_in_tx`]), in the frame that says nothing about what changed.
//! * What it does to the conversations of the two is not here. It is asked where something is said, of one function
//!   (`momo_messaging::dm_door`), which answers the same for this and for somebody who left or is suspended.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::member_block::{
    block_in_tx, my_block_of_in_tx, my_blocks_in_tx, unblock_in_tx, BlockOutcome, MemberBlock,
};
use momo_db::{sqlx, with_tenant_tx_prelude, PgConnection};
use momo_messaging::{active_workspace_role, members_visible_to_viewer_in_tx};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{MemberBlockDto, MemberBlocksResponse};
use crate::error::ApiError;
use crate::moderation_notice::read_again_in_tx;
use crate::routes::moderation::{person, stopped, Stopped};
use crate::routes::shared::{path_uuid, workspace_scope};
use crate::AppState;

/// How long a press waits for what is being said between the two at that moment.
const LOCK_WAIT: &str = "5s";

fn dto(block: MemberBlock) -> MemberBlockDto {
    MemberBlockDto {
        member_id: block.member_id.to_string(),
        blocked_at_ms: block.blocked_at_ms,
    }
}

fn no_such_member() -> ApiError {
    ApiError::not_found("member not found")
}

fn may_not_be_blocked(code: &'static str, message: &'static str) -> ApiError {
    ApiError::coded(StatusCode::UNPROCESSABLE_ENTITY, code, message)
}

async fn active_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    me: Uuid,
) -> Result<(), Stopped> {
    match active_workspace_role(conn, workspace_id, me).await? {
        Some(_) => Ok(()),
        None => Err(ApiError::forbidden("active human membership required").into()),
    }
}

/// `GET …/members/me/blocks`.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<MemberBlocksResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let me = principal.member_id;
    let blocks = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                active_in_tx(conn, workspace_id, me).await?;
                Ok(my_blocks_in_tx(conn, workspace_id, me).await?)
            })
        },
    )
    .await
    .map_err(|why| stopped("member_blocks.list", why))?;
    Ok(Json(MemberBlocksResponse {
        blocks: blocks.into_iter().map(dto).collect(),
    }))
}

/// `PUT …/members/me/blocks/{member}`.
pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, member)): Path<(String, String)>,
) -> Result<Json<MemberBlockDto>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let whom = path_uuid(&member, "invalid member id")?;
    let me = principal.member_id;
    if whom == me {
        return Err(may_not_be_blocked(
            "block_target_is_you",
            "you cannot block yourself",
        ));
    }
    let block = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                sqlx::query("SELECT set_config('lock_timeout', $1, true)")
                    .bind(LOCK_WAIT)
                    .execute(&mut *conn)
                    .await?;
                // Before anything of these two is locked: whoever leaves holds it alone, and on their way out asks about
                // the same pairs while their list is taken away.
                momo_settings::lock_membership_state_shared(conn, workspace_id).await?;
                active_in_tx(conn, workspace_id, me).await?;
                // Somebody who left since, or whom a guest shares no channel with any more, is on the list all the same.
                if let Some(block) = my_block_of_in_tx(conn, workspace_id, me, whom).await? {
                    return Ok(block);
                }
                if members_visible_to_viewer_in_tx(conn, workspace_id, me, &[whom])
                    .await?
                    .is_empty()
                {
                    return Err(no_such_member().into());
                }
                let is_person: bool = sqlx::query_scalar(
                    "SELECT kind = 'human' FROM member WHERE workspace_id = $1 AND id = $2",
                )
                .bind(workspace_id)
                .bind(whom)
                .fetch_one(&mut *conn)
                .await?;
                if !is_person {
                    return Err(may_not_be_blocked(
                        "block_target_is_agent",
                        "only a person can be blocked",
                    )
                    .into());
                }
                match block_in_tx(conn, workspace_id, me, whom).await? {
                    BlockOutcome::Listed { block, added } => {
                        if added {
                            read_again_in_tx(conn, workspace_id, &[me]).await?;
                        }
                        Ok(block)
                    }
                    BlockOutcome::Full => Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "block_limit_reached",
                        "you cannot block more people",
                    )
                    .into()),
                }
            })
        },
    )
    .await
    .map_err(|why| stopped("member_blocks.put", why))?;
    Ok(Json(dto(block)))
}

/// `DELETE …/members/me/blocks/{member}`.
pub async fn delete(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, member)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let whom = path_uuid(&member, "invalid member id")?;
    let me = principal.member_id;
    with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                active_in_tx(conn, workspace_id, me).await?;
                if unblock_in_tx(conn, workspace_id, me, whom).await? {
                    read_again_in_tx(conn, workspace_id, &[me]).await?;
                }
                Ok::<_, Stopped>(())
            })
        },
    )
    .await
    .map_err(|why| stopped("member_blocks.delete", why))?;
    Ok(StatusCode::NO_CONTENT)
}
