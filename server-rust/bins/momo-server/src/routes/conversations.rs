//! ADR-0239 (#8126) — the newest line of each conversation, for the phone's first screen.
//!
//! ```text
//! GET /v1/workspaces/{ws}/conversations/latest?limit=  → 200 {conversations: [{channelId, lastMessage}]}
//! ```
//!
//! * **A person's full app session only, twice over.** The path is in no agent, developer-token, signed-host or push
//!   route table, and the handler asks for [`FullPersonSession`] as well. It is a route of its own because the channel
//!   list is open to a connection that was allowed to see channels and not messages (ADR-0216 L3).
//! * **What is read and how a body becomes a line** is `momo_messaging::conversation_latest`'s. A conversation with
//!   nothing to show is not in the answer (ADR-0221 D8), and the answer is never stored.
//! * A read that takes too long is a 503 the client answers with the screen it already has.

use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::{sqlx, DbError};
use momo_messaging::{
    latest_lines_in_tx, list_message_ref_stubs_for_viewer_in_tx, LatestLine, MessageRefStub,
    LATEST_LIMIT_MAX,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    ConversationLatestDto, ConversationLineAttachmentsDto, ConversationLineDto,
    ConversationsLatestResponse,
};
use crate::error::ApiError;
use crate::routes::messages::ref_stub_dtos;
use crate::routes::shared::{agent_tenant_tx, epoch_ms, require_human, settle_db, workspace_scope};
use crate::AppState;

const APP_SESSION_ONLY: &str = "the first screen's lines need a person's app session";
pub const CODE_BUSY: &str = "conversations_busy";
const RETRY_AFTER_SECONDS: u64 = 5;
/// Postgres `query_canceled`: the statement ran past its own limit.
const QUERY_CANCELED: &str = "57014";

#[derive(Debug, Default, Deserialize)]
pub struct LatestQuery {
    /// Lenient like the channel list's: an unreadable number is the default.
    #[serde(default)]
    pub limit: Option<String>,
}

impl LatestQuery {
    fn limit(&self) -> i64 {
        let asked = self
            .limit
            .as_deref()
            .and_then(|raw| raw.trim().parse().ok());
        asked.unwrap_or(LATEST_LIMIT_MAX).clamp(1, LATEST_LIMIT_MAX)
    }
}

fn line_dto(line: LatestLine, refs: Option<&Vec<MessageRefStub>>) -> ConversationLatestDto {
    let any = line.images + line.videos + line.files > 0;
    ConversationLatestDto {
        channel_id: line.channel_id.to_string(),
        last_message: ConversationLineDto {
            id: line.message_id.to_string(),
            seq: line.seq,
            author_member_id: line.author_member_id.to_string(),
            message_type: line.message_type,
            card_kind: line.card_kind,
            text: line.text,
            edited: line.edited,
            attachments: any.then_some(ConversationLineAttachmentsDto {
                images: line.images,
                videos: line.videos,
                files: line.files,
            }),
            created_at_ms: epoch_ms(line.created_at),
            refs: ref_stub_dtos(refs),
        },
    }
}

/// `GET /v1/workspaces/{ws}/conversations/latest`.
pub async fn latest(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<LatestQuery>,
) -> Result<Response, ApiError> {
    require_human(&principal, APP_SESSION_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(APP_SESSION_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let viewer = principal.member_id;
    let limit = query.limit();
    let with_refs = state.message_refs_enabled;
    let outcome = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if momo_auth::active_workspace_role(conn, workspace_id, viewer)
                .await?
                .is_none()
            {
                return Ok(Err(ApiError::forbidden("not a workspace member")));
            }
            let lines = latest_lines_in_tx(conn, workspace_id, viewer, limit).await?;
            // 앞 문장이 세운 시간 제한은 이 문장에도 걸려요.
            let ids: Vec<Uuid> = lines
                .iter()
                .filter(|_| with_refs)
                .map(|line| line.message_id)
                .collect();
            let refs =
                list_message_ref_stubs_for_viewer_in_tx(conn, workspace_id, viewer, &ids).await?;
            Ok(Ok((lines, refs)))
        })
    })
    .await;
    if let Err(DbError::Sqlx(sqlx::Error::Database(db))) = &outcome {
        if db.code().as_deref() == Some(QUERY_CANCELED) {
            tracing::warn!(%workspace_id, "conversations.latest ran past its time limit");
            return Err(ApiError::coded(
                StatusCode::SERVICE_UNAVAILABLE,
                CODE_BUSY,
                "the conversations took too long to read; try again shortly",
            )
            .with_retry_after(RETRY_AFTER_SECONDS));
        }
    }
    let (lines, refs) = settle_db("conversations.latest", outcome)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(ConversationsLatestResponse {
            conversations: lines
                .into_iter()
                .map(|line| {
                    let refs = refs.get(&line.message_id);
                    line_dto(line, refs)
                })
                .collect(),
        }),
    )
        .into_response())
}
