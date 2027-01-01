//! Direct messages — discovery, 1:1 idempotent open, and group DMs (B1.2, ADR-0221).
//!
//! Paths:
//!   * `GET   /v1/workspaces/{ws}/dms`
//!   * `POST  /v1/workspaces/{ws}/dms`          `{ "memberId": "…" }`
//!   * `POST  /v1/workspaces/{ws}/dms/groups`   `{ "memberIds": […], "name"?: "…", "clientRequestId": "…" }` (behind `MOMO_GROUP_DM_ENABLED`)
//!   * `PATCH /v1/workspaces/{ws}/dms/{ch}`     `{ "name": "…" | null }` (behind `MOMO_GROUP_DM_ENABLED`)
//!
//! This module owns **no SQL**: `momo_messaging::dm` holds every statement, and
//! every write runs inside one `with_tenant_tx`, so a half-created DM cannot
//! exist.
//!
//! 1:1 `POST …/dms` outcomes:
//!   * **400** — a member DM-ing itself.
//!   * **403** — the caller is not an active member of `{ws}`.
//!   * **404** — the *target* is not an active member of `{ws}`.
//!   * **201 / 200** — created now, or already existed.
//!
//! Group DM `POST …/dms/groups` and `PATCH …/dms/{ch}` require a **full human
//! app session twice over** (absent from agent, work-host, dev-token, and
//! push-token allow-lists, and `require_full_human_session` checks both
//! `PrincipalKind::Human` and `FullPersonSession` first in each handler) and
//! stay off (`404`) unless `MOMO_GROUP_DM_ENABLED=true`.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_messaging::{
    active_workspace_role, commit_group_dm_in_tx, direct_message_open_changes_state_in_tx,
    list_direct_messages, normalize_group_dm_name, open_direct_message_in_tx,
    prepare_group_dm_in_tx, rename_group_dm_in_tx, validate_client_request_id,
    validate_direct_message_target, validate_group_dm_recipient_count, DirectMessage,
    GroupDmCapExceeded, OpenedDirectMessage, PreparedGroupDm, RenamedGroupDm,
};
use serde_json::{json, Value};

use crate::auth::FullPersonSession;
use crate::dev_credential::DevCredential;
use crate::dto::{
    ChannelDto, CreateGroupDirectMessageRequest, CreateGroupDirectMessageResponse,
    GroupDmAgentRequestDto, OpenDirectMessageRequest, OpenDirectMessageResponse,
    UpdateGroupDirectMessageResponse, WorkspaceChannelsResponse,
};
use crate::error::ApiError;
use crate::rate_limit::{record_group_dm_denial, too_many_requests};
use crate::routes::dm_agents::PreAdmissionCreated;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope, DbRejectable,
};
use crate::AppState;

const CREATE_HUMAN_ONLY: &str = "creating a group DM requires a human bearer";
const RENAME_HUMAN_ONLY: &str = "renaming a group DM requires a human bearer";
const AUDIT_GROUP_DM_CREATED: &str = "dm.group.created";
const AUDIT_GROUP_DM_RENAMED: &str = "dm.group.renamed";
/// ADR-0216 증보 D22 · D25: a developer token changed DM state (a new room, an archived room
/// restored, a left seat restored). The room and the token only — no counterpart, no text.
const AUDIT_DM_OPENED_VIA_DEV: &str = "dm.opened_via_dev";
const GROUP_DM_AGENT_NOT_CALLABLE_CODE: &str = "group_dm_agent_not_callable";
const GROUP_DM_AGENT_NOT_CALLABLE_MESSAGE: &str =
    "one or more selected agents cannot be invited to this conversation";

/// Uniform refusal for any active workspace agent the creator cannot currently
/// invoke (personal agent, non-owner `owner_only`/connector agent, paused,
/// pending classification, stopped trial, disconnected/unconfirmed hosted —
/// ADR-0221 D7). Byte-identical so callers cannot probe another person's agent.
fn agent_not_callable_error() -> ApiError {
    ApiError::coded(
        StatusCode::BAD_REQUEST,
        GROUP_DM_AGENT_NOT_CALLABLE_CODE,
        GROUP_DM_AGENT_NOT_CALLABLE_MESSAGE,
    )
}

fn agent_request_dto(request: &PreAdmissionCreated) -> GroupDmAgentRequestDto {
    GroupDmAgentRequestDto {
        admission_id: request.admission_id.to_string(),
        agent_member_id: request.agent_member_id.to_string(),
        approval_ids: request
            .approval_ids
            .iter()
            .map(|id| id.to_string())
            .collect(),
        expires_at_ms: epoch_ms(request.expires_at),
    }
}

/// Second layer behind the closed route tables: refuse non-human principals
/// and narrow human tokens (`push_action`, `push_fetch`, developer tokens) that
/// do not carry `FullPersonSession`.
fn require_full_human_session(
    principal: &Principal,
    full_session: Option<Extension<FullPersonSession>>,
    message: &'static str,
) -> Result<(), ApiError> {
    require_human(principal, message)?;
    if full_session.is_none() {
        return Err(ApiError::forbidden(message));
    }
    Ok(())
}

/// Swift's 403 wording for a non-member of the workspace.
fn not_a_workspace_member() -> ApiError {
    ApiError::forbidden("not a workspace member")
}

/// Projection for `GET …/dms`, `POST …/dms/groups`, and `PATCH …/dms/{ch}`:
/// carries the additive `isGroup` boolean (ADR-0221 D1).
fn channel_dto(channel: &DirectMessage) -> ChannelDto {
    channel_dto_with_group(channel, Some(channel.is_group))
}

/// Projection for 1:1 `POST …/dms`: omits `isGroup` so 1:1 open/reopen bytes
/// stay identical to pre-ADR-0221 golden fixtures (ADR-0221 D1 ①).
fn channel_dto_open(channel: &DirectMessage) -> ChannelDto {
    channel_dto_with_group(channel, None)
}

fn channel_dto_with_group(channel: &DirectMessage, is_group: Option<bool>) -> ChannelDto {
    ChannelDto {
        id: channel.id.to_string(),
        workspace_id: channel.workspace_id.to_string(),
        kind: channel.kind.as_db_label().to_string(),
        name: channel.name.clone(),
        topic: channel.topic.clone(),
        dm_key: Some(channel.dm_key.clone()),
        is_group,
        member_ids: Some(channel.member_ids.iter().map(|id| id.to_string()).collect()),
        created_by: channel.created_by.map(|id| id.to_string()),
        archived_at_ms: None,
        // A DM is never listed in channel browse nor a default channel — the
        // `channel` CHECKs allow both only on a public channel (ADR-0224 D2·D6).
        browse_listed: false,
        is_default: false,
        muted: channel.muted,
        muted_until_ms: channel.muted_until_ms,
        // ADR-0122 증보 D-H6 is projected on the channel list (DMs included); this surface does
        // not read it and omits the key rather than claim "no huddle".
        active_huddle: None,
        // DMs never carry a channel icon (ADR-0225 I2); omit the key so DM wire bytes stay unchanged.
        icon: None,
    }
}

/// Parse `PATCH /v1/workspaces/{ws}/dms/{ch}` body: exact `{ "name": string | null }`.
fn parse_group_dm_rename_body(
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Option<String>, ApiError> {
    let Json(value) = body.map_err(|_| ApiError::bad_request("invalid group DM rename body"))?;
    let Some(map) = value.as_object() else {
        return Err(ApiError::bad_request("request body must be a JSON object"));
    };
    if map.len() != 1 || !map.contains_key("name") {
        return Err(ApiError::bad_request(
            "request body must contain only the 'name' field",
        ));
    }
    match map.get("name") {
        Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => normalize_group_dm_name(raw)
            .map(Some)
            .map_err(|invalid| ApiError::bad_request(invalid.to_string())),
        _ => Err(ApiError::bad_request("name must be a string or null")),
    }
}

/// Audit detail for `dm.group.renamed`: records only whether a name existed
/// before/after and each character length — never the raw room name text.
fn group_dm_rename_audit_detail(previous_name: Option<&str>, new_name: Option<&str>) -> Value {
    json!({
        "had_name": previous_name.is_some(),
        "old_len": previous_name.map_or(0, |s| s.chars().count()),
        "has_name": new_name.is_some(),
        "new_len": new_name.map_or(0, |s| s.chars().count()),
    })
}

/// `GET /v1/workspaces/{ws}/dms` — the caller's live DM channels, ordered by
/// latest readable message timestamp (falling back to creation timestamp), capped at 500.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<WorkspaceChannelsResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;

    let outcome: DbRejectable<Vec<DirectMessage>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, principal.member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(not_a_workspace_member()));
                }
                let channels =
                    list_direct_messages(conn, workspace_id, principal.member_id).await?;
                Ok(Ok(channels))
            })
        })
        .await;

    let channels = settle_db("dms.list", outcome)?;
    Ok(Json(WorkspaceChannelsResponse {
        channels: channels.iter().map(channel_dto).collect(),
    }))
}

/// `POST /v1/workspaces/{ws}/dms` — open (or find) the 1:1 DM with `memberId`.
///
/// **A developer token (ADR-0216 증보 D17 L12 · D22)**: the body is `memberId` alone (any other
/// key is 400 `dev_field_not_allowed`, nothing stored); a token limited to chosen channels is
/// refused; a call that changes state spends the per-token new-DM cap first (429, nothing
/// written) and leaves one audit row; a call that only finds an open room spends and writes
/// neither.
pub async fn open(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    dev_credential: Option<Extension<DevCredential>>,
    Json(request): Json<OpenDirectMessageRequest>,
) -> Result<(StatusCode, Json<OpenDirectMessageResponse>), ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let dev = dev_credential.map(|Extension(credential)| credential);
    if let Some(credential) = dev.as_ref() {
        if !request.other_keys.is_empty() {
            return Err(ApiError::coded(
                StatusCode::BAD_REQUEST,
                "dev_field_not_allowed",
                "a developer token may open a direct message only with memberId",
            ));
        }
        if credential.is_channel_restricted() {
            return Err(ApiError::forbidden(
                "a connection limited to chosen channels cannot open a direct message",
            ));
        }
    }
    let target_id = request.member_id;
    validate_direct_message_target(principal.member_id, target_id)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let dev_token_id = dev.as_ref().map(|credential| credential.token_id);
    // The cap counts the connection (a login lineage survives its refreshes), not this token.
    let dev_connection_id = dev.as_ref().map(|credential| credential.connection_id);

    // Authorization and the write share one transaction, like Swift's
    // `withTenantTransaction` block: a caller removed from the workspace
    // mid-flight cannot still open a DM inside it.
    let outcome: DbRejectable<(DirectMessage, bool)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, principal.member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(not_a_workspace_member()));
                }
                if !momo_messaging::members_visible_to_viewer_in_tx(
                    conn,
                    workspace_id,
                    principal.member_id,
                    &[target_id],
                )
                .await?
                .contains(&target_id)
                {
                    return Ok(Err(ApiError::not_found(
                        "active workspace member not found",
                    )));
                }
                // 증보 D22: judged before any write, so a refusal stores nothing.
                let mut changes_state = false;
                if let Some(connection_id) = dev_connection_id {
                    changes_state = direct_message_open_changes_state_in_tx(
                        conn,
                        workspace_id,
                        principal.member_id,
                        target_id,
                    )
                    .await?;
                    if changes_state {
                        if let Err(retry) = crate::dev_access::spend_new_dm_budget(connection_id) {
                            return Ok(Err(ApiError::new(
                                StatusCode::TOO_MANY_REQUESTS,
                                "rate limit exceeded",
                            )
                            .with_retry_after(retry)));
                        }
                    }
                }
                match open_direct_message_in_tx(conn, workspace_id, principal.member_id, target_id)
                    .await?
                {
                    OpenedDirectMessage::TargetNotFound => Ok(Err(ApiError::not_found(
                        "active workspace member not found",
                    ))),
                    // ADR-0241 D6 (#8175): nothing was made. The transaction commits the room it undid.
                    OpenedDirectMessage::Unavailable => {
                        Ok(Err(crate::routes::messages::dm_unavailable_refusal()))
                    }
                    OpenedDirectMessage::Opened { channel, created } => {
                        if changes_state {
                            write_audit(
                                conn,
                                &AuditEntry::new(workspace_id, AUDIT_DM_OPENED_VIA_DEV)
                                    .by(principal.member_id)
                                    .target("channel", channel.id)
                                    .via_token(dev_token_id),
                            )
                            .await?;
                        }
                        Ok(Ok((channel, created)))
                    }
                }
            })
        })
        .await;

    let (channel, created) = settle_db("dms.open", outcome)?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        Json(OpenDirectMessageResponse {
            channel: channel_dto_open(&channel),
            created,
        }),
    ))
}

/// `POST /v1/workspaces/{ws}/dms/groups` — create a new group DM (ADR-0221 D2).
///
/// Full-human-session only twice over: absent from agent/work-host/dev-token/
/// push-token allow-lists and `require_full_human_session` runs first here.
/// Closed (empty 404) when `group_dm_enabled` is off.
pub async fn create_group(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Result<Json<CreateGroupDirectMessageRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    if !state.group_dm_enabled {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    require_full_human_session(&principal, full_session, CREATE_HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request("invalid group DM request body"))?;
    validate_client_request_id(&request.client_request_id)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    validate_group_dm_recipient_count(&request.member_ids)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let normalized_name = request
        .name
        .as_deref()
        .map(normalize_group_dm_name)
        .transpose()
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;

    let member_ids = request.member_ids;
    let client_request_id = request.client_request_id;
    let via_token_id = audit_via_token_id(&principal);
    let caps = state.rate_limit.config.group_dm_creation_caps();
    let rate_limit = state.rate_limit.clone();
    let state_tx = state.clone();
    let actor_member_id = principal.member_id;

    enum CreateGroupTxOutcome {
        Settled {
            channel: DirectMessage,
            created: bool,
            agent_requests: Vec<PreAdmissionCreated>,
        },
        RateLimited(GroupDmCapExceeded),
        /// ADR-0241 D6 (#8175): nothing was made, and it counts like a group that was.
        Unavailable,
        /// 고른 개인 에이전트의 주인이 만드는 사람을 차단했어요. 부를 수 없는 에이전트와 같은 답이고, 떠보지 못하게 만든 것처럼 한도에 세요.
        AgentNotCallable,
    }

    let outcome: DbRejectable<CreateGroupTxOutcome> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(actor_role) =
                    active_workspace_role(conn, workspace_id, actor_member_id).await?
                else {
                    return Ok(Err(not_a_workspace_member()));
                };
                match prepare_group_dm_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    actor_role,
                    &member_ids,
                    normalized_name.as_deref(),
                    &client_request_id,
                    caps,
                    || {
                        rate_limit
                            .group_dm
                            .check_exhausted(workspace_id, actor_member_id, caps)
                    },
                )
                .await?
                {
                    PreparedGroupDm::Ready(ready) => {
                        // ADR-0221 D7: prove EVERY selected agent before the first write so
                        // any invocation refusal commits 0 rooms, 0 memberships, and 0 requests.
                        let proved_agents =
                            match crate::routes::agent_mentions::prove_group_dm_agents_in_tx(
                                conn,
                                &state_tx,
                                workspace_id,
                                actor_member_id,
                                &ready.agent_ids,
                            )
                            .await?
                            {
                                Some(agents) => agents,
                                None => return Ok(Err(agent_not_callable_error())),
                            };
                        if crate::routes::agent_mentions::an_owner_keeps_away_from_in_tx(
                            conn,
                            workspace_id,
                            actor_member_id,
                            &proved_agents,
                        )
                        .await?
                        {
                            return Ok(Ok(CreateGroupTxOutcome::AgentNotCallable));
                        }
                        let Some(committed) = commit_group_dm_in_tx(conn, &ready).await? else {
                            return Ok(Ok(CreateGroupTxOutcome::Unavailable));
                        };
                        let mut agent_requests = Vec::with_capacity(proved_agents.len());
                        for agent in &proved_agents {
                            let req = crate::routes::dm_agents::propose_pre_admission_in_tx(
                                conn,
                                workspace_id,
                                committed.channel.id,
                                actor_member_id,
                                &committed.creator_name,
                                agent,
                            )
                            .await?;
                            agent_requests.push(req);
                        }
                        write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, AUDIT_GROUP_DM_CREATED)
                                .by(actor_member_id)
                                .target("channel", committed.channel.id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.dm.group.created.v1",
                                    json!({
                                        "member_count": committed.channel.member_ids.len(),
                                        "has_name": committed.channel.name.is_some(),
                                    }),
                                ),
                        )
                        .await?;
                        Ok(Ok(CreateGroupTxOutcome::Settled {
                            channel: committed.channel,
                            created: true,
                            agent_requests,
                        }))
                    }
                    PreparedGroupDm::Replayed { channel } => {
                        let agent_requests = crate::routes::dm_agents::load_pre_admissions_in_tx(
                            conn,
                            workspace_id,
                            channel.id,
                            actor_member_id,
                        )
                        .await?;
                        Ok(Ok(CreateGroupTxOutcome::Settled {
                            channel,
                            created: false,
                            agent_requests,
                        }))
                    }
                    PreparedGroupDm::RateLimited(exceeded) => {
                        Ok(Ok(CreateGroupTxOutcome::RateLimited(exceeded)))
                    }
                    PreparedGroupDm::RequestConflict => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "group_dm_request_conflict",
                        "clientRequestId was already used with a different request",
                    ))),
                    PreparedGroupDm::ReplayUnavailable => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "group_dm_replay_unavailable",
                        "group conversation is no longer accessible",
                    ))),
                    PreparedGroupDm::RecipientNotFound => Ok(Err(ApiError::not_found(
                        "active workspace member not found",
                    ))),
                    PreparedGroupDm::NoHumanRecipient => Ok(Err(ApiError::bad_request(
                        "group DM requires at least one other human recipient",
                    ))),
                }
            })
        })
        .await;

    match settle_db("dms.create_group", outcome)? {
        CreateGroupTxOutcome::RateLimited(exceeded) => {
            record_group_dm_denial(&state, &principal, exceeded).await;
            Ok(too_many_requests(exceeded.retry_after_seconds))
        }
        CreateGroupTxOutcome::Unavailable => {
            state
                .rate_limit
                .group_dm
                .record_created(workspace_id, principal.member_id);
            Err(crate::routes::messages::dm_unavailable_refusal())
        }
        CreateGroupTxOutcome::AgentNotCallable => {
            state
                .rate_limit
                .group_dm
                .record_created(workspace_id, principal.member_id);
            Err(agent_not_callable_error())
        }
        CreateGroupTxOutcome::Settled {
            channel,
            created,
            agent_requests,
        } => {
            if created {
                state
                    .rate_limit
                    .group_dm
                    .record_created(workspace_id, principal.member_id);
            }
            let status = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            Ok((
                status,
                Json(CreateGroupDirectMessageResponse {
                    channel: channel_dto(&channel),
                    created,
                    agent_requests: agent_requests.iter().map(agent_request_dto).collect(),
                }),
            )
                .into_response())
        }
    }
}

/// `PATCH /v1/workspaces/{ws}/dms/{ch}` — rename or clear the name of a group DM (ADR-0221 D3).
///
/// Full-human-session only twice over: absent from agent/work-host/dev-token/
/// push-token allow-lists and `require_full_human_session` runs first here.
/// Closed (empty 404) when `group_dm_enabled` is off. Participant check (404)
/// runs before 1:1 refusal (400).
pub async fn rename_group(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_session: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Response, ApiError> {
    if !state.group_dm_enabled {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    require_full_human_session(&principal, full_session, RENAME_HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let new_name = parse_group_dm_rename_body(body)?;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<DirectMessage> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, principal.member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(not_a_workspace_member()));
                }
                match rename_group_dm_in_tx(
                    conn,
                    workspace_id,
                    principal.member_id,
                    channel_id,
                    new_name.as_deref(),
                )
                .await?
                {
                    RenamedGroupDm::NotFound => Ok(Err(ApiError::not_found("dm not found"))),
                    RenamedGroupDm::NotGroupDm => Ok(Err(ApiError::bad_request(
                        "one-to-one direct messages cannot be renamed",
                    ))),
                    RenamedGroupDm::Unavailable => {
                        Ok(Err(crate::routes::messages::dm_unavailable_refusal()))
                    }
                    RenamedGroupDm::Unchanged { channel } => Ok(Ok(channel)),
                    RenamedGroupDm::Renamed {
                        previous_name,
                        channel,
                    } => {
                        write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, AUDIT_GROUP_DM_RENAMED)
                                .by(principal.member_id)
                                .target("channel", channel_id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.dm.group.renamed.v1",
                                    group_dm_rename_audit_detail(
                                        previous_name.as_deref(),
                                        channel.name.as_deref(),
                                    ),
                                ),
                        )
                        .await?;
                        Ok(Ok(channel))
                    }
                }
            })
        })
        .await;

    let channel = settle_db("dms.rename_group", outcome)?;
    Ok((
        StatusCode::OK,
        Json(UpdateGroupDirectMessageResponse {
            channel: channel_dto(&channel),
        }),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_auth::PrincipalKind;
    use momo_messaging::ChannelKind;
    use uuid::Uuid;

    fn direct_message(is_group: bool) -> DirectMessage {
        DirectMessage {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            kind: ChannelKind::Dm,
            name: None,
            topic: None,
            dm_key: if is_group {
                format!("group:{}", Uuid::from_u128(1))
            } else {
                "deadbeef".into()
            },
            is_group,
            member_ids: vec![Uuid::from_u128(3), Uuid::from_u128(4)],
            created_by: Some(Uuid::from_u128(3)),
            muted: false,
            muted_until_ms: None,
        }
    }

    fn lazy_state(group_dm_enabled: bool) -> AppState {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("lazy pool never dials");
        AppState::new(
            pool,
            "test-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
        .with_group_dm_enabled(group_dm_enabled)
    }

    fn principal(kind: PrincipalKind) -> Principal {
        Principal {
            member_id: Uuid::from_u128(3),
            workspace_id: Uuid::from_u128(2),
            token_id: Some(Uuid::from_u128(99)),
            scopes: vec![],
            kind,
        }
    }

    /// A DM has no name/topic, and Swift omits null optionals. A client reading
    /// `name` as a required string would break on an emitted `null`.
    #[test]
    fn a_dm_channel_omits_its_null_fields() {
        let json = serde_json::to_value(channel_dto(&direct_message(false))).expect("serialize");
        assert_eq!(json["kind"], "dm");
        assert_eq!(json["dmKey"], "deadbeef");
        assert_eq!(json["isGroup"], false);
        assert_eq!(json["memberIds"].as_array().expect("array").len(), 2);
        assert_eq!(json["muted"], false);
        assert!(json.get("name").is_none(), "{json}");
        assert!(json.get("topic").is_none(), "{json}");
        assert!(
            json.get("archivedAtMs").is_none(),
            "the DM surface never returns an archived channel: {json}"
        );
        assert!(
            json.get("mutedUntilMs").is_none(),
            "no timed mute in progress, no end — the key is omitted, never `null`: {json}"
        );
    }

    /// ADR-0221 D1 ①: 1:1 `POST …/dms` omits `isGroup` so its wire bytes stay
    /// identical to pre-ADR-0221 golden responses, while `GET …/dms` and group
    /// routes carry `isGroup: true/false`.
    #[test]
    fn open_1_to_1_omits_is_group_while_group_projection_emits_it() {
        let open_json =
            serde_json::to_value(channel_dto_open(&direct_message(false))).expect("serialize");
        assert!(open_json.get("isGroup").is_none(), "{open_json}");

        let group_json =
            serde_json::to_value(channel_dto(&direct_message(true))).expect("serialize");
        assert_eq!(group_json["isGroup"], true);
    }

    #[test]
    fn the_request_accepts_both_key_spellings() {
        let camel: OpenDirectMessageRequest =
            serde_json::from_value(serde_json::json!({"memberId": Uuid::from_u128(9)}))
                .expect("camelCase");
        let snake: OpenDirectMessageRequest =
            serde_json::from_value(serde_json::json!({"member_id": Uuid::from_u128(9)}))
                .expect("snake_case");
        assert_eq!(camel.member_id, snake.member_id);
    }

    #[test]
    fn a_self_dm_is_refused_before_any_db_access() {
        let member = Uuid::from_u128(5);
        let error = validate_direct_message_target(member, member)
            .map_err(|invalid| ApiError::bad_request(invalid.to_string()))
            .expect_err("self DM");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(
            error.message.contains("another member"),
            "{}",
            error.message
        );
    }

    /// ADR-0221 D2 · D3 (human-only handler second layer): calling `create_group`
    /// or `rename_group` directly — bypassing the auth middleware allow-list —
    /// MUST refuse Agent and WorkHost principals with 403 before touching the DB,
    /// even if a `FullPersonSession` marker were somehow present. Removing
    /// `require_human` in either handler makes this test go red.
    #[tokio::test]
    async fn direct_handler_calls_refuse_agent_and_work_host_principals() {
        let ws = Uuid::from_u128(2).to_string();
        let ch = Uuid::from_u128(1).to_string();
        let state = lazy_state(true);

        for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
            for full_session in [None, Some(Extension(FullPersonSession))] {
                let create_err = create_group(
                    State(state.clone()),
                    Extension(principal(kind)),
                    full_session,
                    Path(ws.clone()),
                    Ok(Json(CreateGroupDirectMessageRequest {
                        member_ids: vec![Uuid::from_u128(10), Uuid::from_u128(11)],
                        name: Some("회의".to_string()),
                        client_request_id: "req-1".to_string(),
                    })),
                )
                .await
                .expect_err("non-human create_group must fail");
                assert_eq!(create_err.status, StatusCode::FORBIDDEN, "{kind:?}");

                let rename_err = rename_group(
                    State(state.clone()),
                    Extension(principal(kind)),
                    full_session,
                    Path((ws.clone(), ch.clone())),
                    Ok(Json(json!({"name": "새 이름"}))),
                )
                .await
                .expect_err("non-human rename_group must fail");
                assert_eq!(rename_err.status, StatusCode::FORBIDDEN, "{kind:?}");
            }
        }
    }

    /// #6485 Acceptance #6: narrow human tokens (`push_action`, `push_fetch`,
    /// developer tokens) authenticate as `PrincipalKind::Human` without
    /// `FullPersonSession`. Both routes MUST be absent from every narrow door
    /// table AND both handlers MUST refuse a `Human` principal lacking
    /// `FullPersonSession` with 403 before touching the DB (removing the
    /// `full_session.is_none()` check in `require_full_human_session` makes this
    /// test go red). Positive controls verify both the door matchers and that a
    /// full human session passes the gate to body validation (400).
    #[tokio::test]
    async fn narrow_human_tokens_refused_at_door_tables_and_direct_handlers() {
        let ws_id = Uuid::from_u128(2);
        let ch_id = Uuid::from_u128(1);
        let ws = ws_id.to_string();
        let ch = ch_id.to_string();
        let create_path = format!("/v1/workspaces/{ws_id}/dms/groups");
        let rename_path = format!("/v1/workspaces/{ws_id}/dms/{ch_id}");

        // Layer 1: closed route tables for dev, push_action, and push_fetch tokens.
        assert_eq!(
            momo_auth::required_dev_scope("POST", "/v1/workspaces/{ws}/dms/groups"),
            None
        );
        assert_eq!(
            momo_auth::required_dev_scope("PATCH", "/v1/workspaces/{ws}/dms/{ch}"),
            None
        );
        assert!(!momo_auth::push_action_route_allowed(
            "POST",
            &create_path,
            ws_id
        ));
        assert!(!momo_auth::push_action_route_allowed(
            "PATCH",
            &rename_path,
            ws_id
        ));
        assert!(!momo_auth::push_fetch_route_allowed(
            "POST",
            &create_path,
            ws_id
        ));
        assert!(!momo_auth::push_fetch_route_allowed(
            "PATCH",
            &rename_path,
            ws_id
        ));
        // Positive controls on the door matchers so broken matchers cannot pass vacuously.
        assert!(
            momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some(),
            "dev table positive control"
        );
        assert!(
            momo_auth::push_action_route_allowed(
                "POST",
                &format!("/v1/workspaces/{ws_id}/approvals/{ch_id}/decision"),
                ws_id,
            ),
            "push_action matcher positive control"
        );
        assert!(
            momo_auth::push_fetch_route_allowed(
                "GET",
                &format!("/v1/workspaces/{ws_id}/roster"),
                ws_id,
            ),
            "push_fetch matcher positive control"
        );

        // Layer 1b (#6547 Acceptance #2): `auth::verify_narrow_push_token_at_door`
        // (called by `require_principal` before the DB) MUST refuse signed
        // `push_action` and `push_fetch` JWTs with 403 AND each door's distinct
        // refusal reason (NOT the Layer 2 handler message), while still admitting
        // their own allowed routes (positive controls).
        let state = lazy_state(true);
        let member_id = Uuid::from_u128(3);
        let push_action = momo_auth::sign_push_action(member_id, ws_id, "test-secret")
            .expect("sign push_action")
            .token;
        let push_fetch = momo_auth::sign_push_fetch(member_id, ws_id, "test-secret")
            .expect("sign push_fetch")
            .token;
        for (label, token, expected_reason) in [
            (
                "push_action",
                &push_action,
                "push-action token is not allowed for this route",
            ),
            (
                "push_fetch",
                &push_fetch,
                "push-fetch token is not allowed for this route",
            ),
        ] {
            for (method, path, handler_msg) in [
                ("POST", &create_path, CREATE_HUMAN_ONLY),
                ("PATCH", &rename_path, RENAME_HUMAN_ONLY),
            ] {
                let err = crate::auth::verify_narrow_push_token_at_door(
                    token,
                    method,
                    path,
                    "test-secret",
                    true,
                )
                .expect_err("narrow push token must be refused at the door");
                assert_eq!(
                    err.status,
                    StatusCode::FORBIDDEN,
                    "{label} {method} {path}: {err:?}"
                );
                assert_eq!(
                    err.message, expected_reason,
                    "{label} {method} {path} must carry the door refusal reason"
                );
                assert_ne!(
                    err.message, handler_msg,
                    "{label} {method} {path} must be refused at the door, not Layer 2"
                );
            }
        }
        // Positive controls on the real door verifier: allowed routes still pass.
        let (_, action_kind) = crate::auth::verify_narrow_push_token_at_door(
            &push_action,
            "POST",
            &format!("/v1/workspaces/{ws_id}/approvals/{ch_id}/decision"),
            "test-secret",
            false,
        )
        .expect("push_action allowed route positive control");
        assert_eq!(action_kind, crate::auth::NarrowToken::PushAction);
        let (_, fetch_kind) = crate::auth::verify_narrow_push_token_at_door(
            &push_fetch,
            "GET",
            &format!("/v1/workspaces/{ws_id}/roster"),
            "test-secret",
            false,
        )
        .expect("push_fetch allowed route positive control");
        assert_eq!(fetch_kind, crate::auth::NarrowToken::PushFetch);

        // Layer 2: direct handler calls with `PrincipalKind::Human` but NO `FullPersonSession`.
        let create_err = create_group(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            None,
            Path(ws.clone()),
            Ok(Json(CreateGroupDirectMessageRequest {
                member_ids: vec![],
                name: None,
                client_request_id: String::new(),
            })),
        )
        .await
        .expect_err("narrow human create_group must be 403 before body validation");
        assert_eq!(create_err.status, StatusCode::FORBIDDEN);
        assert_eq!(create_err.message, CREATE_HUMAN_ONLY);

        let rename_err = rename_group(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            None,
            Path((ws.clone(), ch.clone())),
            Ok(Json(json!({"name": ""}))),
        )
        .await
        .expect_err("narrow human rename_group must be 403 before body validation");
        assert_eq!(rename_err.status, StatusCode::FORBIDDEN);
        assert_eq!(rename_err.message, RENAME_HUMAN_ONLY);

        // Positive control: the exact same invalid bodies with `FullPersonSession` pass
        // the session gate and reach 400 body validation.
        let create_full_err = create_group(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
            Ok(Json(CreateGroupDirectMessageRequest {
                member_ids: vec![],
                name: None,
                client_request_id: String::new(),
            })),
        )
        .await
        .expect_err("full session passes gate to body validation");
        assert_eq!(create_full_err.status, StatusCode::BAD_REQUEST);

        let rename_full_err = rename_group(
            State(state),
            Extension(principal(PrincipalKind::Human)),
            Some(Extension(FullPersonSession)),
            Path((ws, ch)),
            Ok(Json(json!({"name": ""}))),
        )
        .await
        .expect_err("full session passes gate to body validation");
        assert_eq!(rename_full_err.status, StatusCode::BAD_REQUEST);
    }

    /// Default-off server switch: when `group_dm_enabled == false`, both handlers
    /// return empty 404 before principal or body inspection.
    #[tokio::test]
    async fn handlers_return_empty_404_when_group_dm_switch_is_off() {
        let ws = Uuid::from_u128(2).to_string();
        let ch = Uuid::from_u128(1).to_string();
        let state = lazy_state(false);

        let create_resp = create_group(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
            Ok(Json(CreateGroupDirectMessageRequest {
                member_ids: vec![Uuid::from_u128(10), Uuid::from_u128(11)],
                name: None,
                client_request_id: "req-off".to_string(),
            })),
        )
        .await
        .expect("switch off answers 404 response");
        assert_eq!(create_resp.status(), StatusCode::NOT_FOUND);

        let rename_resp = rename_group(
            State(state),
            Extension(principal(PrincipalKind::Human)),
            Some(Extension(FullPersonSession)),
            Path((ws, ch)),
            Ok(Json(json!({"name": "이름"}))),
        )
        .await
        .expect("switch off answers 404 response");
        assert_eq!(rename_resp.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn rename_body_accepts_null_and_valid_name_and_refuses_bad_shapes() {
        assert_eq!(
            parse_group_dm_rename_body(Ok(Json(json!({"name": null})))).expect("null clears"),
            None
        );
        assert_eq!(
            parse_group_dm_rename_body(Ok(Json(json!({"name": "  디자인 리뷰  "}))))
                .expect("trimmed"),
            Some("디자인 리뷰".to_string())
        );
        for bad in [
            json!({}),
            json!({"name": "ok", "extra": 1}),
            json!({"name": ""}),
            json!({"name": "   "}),
            json!({"name": "가".repeat(61)}),
            json!({"name": "a\nb"}),
            json!({"name": "a\u{202E}b"}),
            json!({"name": 123}),
            json!(["name"]),
        ] {
            let err = parse_group_dm_rename_body(Ok(Json(bad.clone())))
                .expect_err(&format!("must refuse {bad}"));
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{bad}");
        }
    }

    #[test]
    fn rename_audit_detail_records_presence_and_lengths_without_raw_name() {
        let set_detail = group_dm_rename_audit_detail(None, Some("출시 준비"));
        assert_eq!(
            set_detail,
            json!({
                "had_name": false,
                "old_len": 0,
                "has_name": true,
                "new_len": 5,
            })
        );
        assert!(set_detail.get("old").is_none() && set_detail.get("new").is_none());
        assert!(!set_detail.to_string().contains("출시 준비"));

        let swap_detail = group_dm_rename_audit_detail(Some("옛 방"), Some("새 방 이름"));
        assert_eq!(
            swap_detail,
            json!({
                "had_name": true,
                "old_len": 3,
                "has_name": true,
                "new_len": 6,
            })
        );
        assert!(!swap_detail.to_string().contains("옛 방"));
        assert!(!swap_detail.to_string().contains("새 방 이름"));

        let clear_detail = group_dm_rename_audit_detail(Some("출시 준비"), None);
        assert_eq!(
            clear_detail,
            json!({
                "had_name": true,
                "old_len": 5,
                "has_name": false,
                "new_len": 0,
            })
        );
        assert!(!clear_detail.to_string().contains("출시 준비"));
    }

    #[test]
    fn group_dm_routes_are_absent_from_agent_and_work_host_allowlists() {
        let ws = Uuid::from_u128(2);
        let ch = Uuid::from_u128(1);
        let create_path = format!("/v1/workspaces/{ws}/dms/groups");
        let rename_path = format!("/v1/workspaces/{ws}/dms/{ch}");

        assert_eq!(momo_auth::required_agent_scope("POST", &create_path), None);
        assert_eq!(momo_auth::required_agent_scope("PATCH", &rename_path), None);
        assert!(!crate::work_host_auth::is_allowed_signed_path(
            &axum::http::Method::POST,
            &create_path,
        ));
        assert!(!crate::work_host_auth::is_allowed_signed_path(
            &axum::http::Method::PATCH,
            &rename_path,
        ));
    }

    #[test]
    fn openapi_declares_group_dm_routes_is_group_and_schemas() {
        let spec = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read docs/api/openapi.yaml");
        for needle in [
            "/v1/workspaces/{workspaceId}/dms/groups:",
            "operationId: createGroupDm",
            "/v1/workspaces/{workspaceId}/dms/{channelId}:",
            "operationId: renameGroupDm",
            "isGroup:",
            "CreateGroupDirectMessageRequest:",
            "CreateGroupDirectMessageResponse:",
            "GroupDmAgentRequest:",
            "group_dm_agent_not_callable",
            "UpdateGroupDirectMessageRequest:",
            "UpdateGroupDirectMessageResponse:",
            "RATE_LIMIT_GROUP_DM_CREATE_PER_MEMBER",
            "RATE_LIMIT_GROUP_DM_RENAME_PER_MEMBER",
        ] {
            assert!(spec.contains(needle), "openapi.yaml missing {needle}");
        }
    }

    /// ADR-0221 D2 ⑤ (#5390): both group DM write routes must mount their own
    /// `member_write` route layer in `lib.rs` (removing either layer turns this red).
    #[test]
    fn group_dm_routes_mount_member_write_layers_in_router_builder() {
        let lib_src = include_str!("../lib.rs");
        let compact: String = lib_src.chars().filter(|c| !c.is_whitespace()).collect();
        assert!(
            compact.contains(
                "post(routes::dms::create_group).route_layer(member_write(rate_limit::MemberWrite::GroupDmCreate))"
            ),
            "POST …/dms/groups must mount MemberWrite::GroupDmCreate"
        );
        assert!(
            compact.contains(
                "patch(routes::dms::rename_group).route_layer(member_write(rate_limit::MemberWrite::GroupDmRename))"
            ),
            "PATCH …/dms/{{ch}} must mount MemberWrite::GroupDmRename"
        );
    }
}
