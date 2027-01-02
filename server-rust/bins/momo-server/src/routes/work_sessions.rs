//! Work-session lifecycle (ADR-0114 ledger + ADR-0140 T3 billing) — Swift
//! `WorkSessionRoutes.swift:119-124` parity for the four routes that batch names.
//!
//! ```text
//! POST  /v1/workspaces/{ws}/work-sessions                    create
//! PATCH /v1/workspaces/{ws}/work-sessions/{session}          end   (status="ended")
//! POST  /v1/workspaces/{ws}/work-sessions/{session}/resume   resume
//! GET   /v1/workspaces/{ws}/work-sessions?active=0|1         list
//! ```
//!
//! ## The one rule this module exists to keep
//!
//! **Settlement happens in `t3_terminate` and nowhere else.** The end path calls
//! [`momo_t3::terminate_in_tx`] (which is a single `SELECT t3_terminate(…)`) and
//! then performs the ordinary, tier-agnostic `status = 'ended'` write that a
//! T1/T2 session performs too. There is no `settled_at`, `active_seconds` or
//! `credit_entry` statement anywhere in this crate; if one appeared, migration
//! 053's `work_host_usage_settlement_guard` would refuse it at runtime — which
//! is exactly what the smoke's red assertion proves.
//!
//! ## Transaction shape
//!
//! Every mutation runs inside ONE transaction that took the ADR-0140 D2 ladder
//! first ([`momo_t3::with_t3_lifecycle_tx`]) when a cloud host is involved, and a
//! plain tenant transaction when one is not — the same branch Swift makes with
//! `withTenantLifecycleTransactionUnwrapped(cloudHostID: nil)`. The cloud-host id
//! is pre-resolved without a lock, then re-read inside the transaction and
//! compared; a difference is a 409 (`revalidateT3CloudHost`, :642-691), never a
//! write under the wrong advisory.
//!
//! Authorization checks inside those transactions return through
//! [`Rejectable`](crate::routes::shared::Rejectable) and **always precede the
//! first write**, so a rejected request commits a read-only transaction — the
//! same effect Swift gets by throwing out of the closure.
//!
//! ## Named parity (#1777 closed the host-signed session arms)
//!
//! * Host-signed `POST …/work-sessions` (`controlId` ↔ dispatched spawn) and
//!   `PATCH` idle/running + `bindRemotePTY` are served (#1777). Observation is
//!   the human-owner PATCH (#1778). ACP event ingestion is the host-signed
//!   PATCH `event` arm (#1785).
//! * `resume` drops **one** Swift step now: the audit row (see the crate-level
//!   note on `momo_db::audit`). The two that mattered are back — the
//!   `work_tier_policy` gate with `requireResumeTarget` (:1855-1871, #1139) and
//!   the `work_control` spawn dispatch that tells a daemon to actually restart
//!   the tool (:1940-1959, #1138's fourth measurement). Both were absences a
//!   client could not compensate for: the first made the client-side target
//!   filter the *only* check in the system, and the second made 「인수」 a
//!   promise about a ledger row rather than about a running tool.

use std::collections::HashSet;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal, PrincipalKind};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx;
use momo_messaging::{
    cent_channel, find_message_in_tx, send_line_or_skip_in_tx, DmWriter, MessageType, NewMessage,
};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_t3::session_name::call_is_deleted_in_tx;
use momo_t3::work_control::{
    control_event_payload, dispatched_spawn_owner_in_tx, insert_work_control_in_tx,
    record_host_last_used_in_tx, resume_target_rejection_in_tx, spawn_call_in_tx,
    target_work_host_in_tx, work_target_in_tx, NewWorkControl, ResumeTargetRejection, KIND_SPAWN,
    STATUS_DISPATCHED,
};
use momo_t3::work_notice::{
    is_failed_end, kill_requested_in_tx, post_session_notice_guarded_in_tx, WorkNotice,
};
use momo_t3::work_permission::{
    bridgeable_options, cancel_pending_for_session_in_tx, insert_permission_request_in_tx,
    withdraw_permission_request_in_tx, NewPermissionRequest,
};
use momo_t3::{
    acquire_slot_in_tx, allocate_uuid_v7, card_props, close_control_window_in_tx,
    cloud_host_id_for_host, cloud_host_id_for_host_in_tx, cloud_host_id_for_session_in_tx,
    create_local_pty_work_session_with_id_in_tx, create_resumed_work_session_in_tx,
    create_work_session_with_id_in_tx, end_work_session_in_tx, is_active_channel_member_in_tx,
    lifecycle_payload, list_work_session_details_in_tx, lock_work_session_detail_in_tx,
    mark_work_session_resumed_in_tx, parse_remote_pty_binding, pause_usage_in_tx,
    remote_pty_host_status_in_tx, resolve_cloud_host_id, session_author_in_tx,
    set_session_persona_in_tx, set_work_session_observation_in_tx, start_usage_in_tx,
    terminate_in_tx, tool_lifecycle_payload, transition_tool_lifecycle_in_tx, turn_timing_in_tx,
    update_session_card_props_in_tx, work_session_scope_in_tx, work_tool_is_enabled_in_tx,
    write_remote_pty_binding_in_tx, ControlWindowEndReason, NewWorkSession, RemotePtyBinding,
    RemotePtyHostStatus, T3Error, T3LockLadder, TerminationReason, WorkSessionDetail,
};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::dto::{
    CreateWorkSessionRequest, ResumeWorkSessionRequest, UpdateWorkSessionRequest,
    WorkSessionAcpEvent, WorkSessionDto, WorkSessionListQuery, WorkSessionListResponse,
    WorkSessionResponse,
};
use crate::error::ApiError;
use crate::routes::shared::{
    audit_via_token_id, lifecycle_body, local_session_control_refusal, path_uuid, require_human,
    require_human_or_work_host, settle, t3_error, tenant_tx, workspace_scope, Rejectable,
};
use crate::work_host_auth::signed_request_unauthorized;
use crate::AppState;

// ---------------------------------------------------------------------------
// validation + wire shaping
// ---------------------------------------------------------------------------

/// `WorkToolProfileRoutes.validatedToolKey` (:247-253): `^[a-z0-9][a-z0-9._-]{1,63}$`.
fn validated_tool(raw: &str) -> Result<String, ApiError> {
    let value = raw.trim().to_lowercase();
    let mut characters = value.chars();
    let first_ok = characters
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let rest: Vec<char> = characters.collect();
    let rest_ok = (1..=63).contains(&rest.len())
        && rest
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "._-".contains(*c));
    if first_ok && rest_ok {
        Ok(value)
    } else {
        Err(ApiError::bad_request("invalid work tool key"))
    }
}

/// Web wire + openapi `UpdateWorkSessionObservationRequest`: `open` | `owner_only`.
fn validated_observation(raw: &str) -> Result<&'static str, ApiError> {
    match raw {
        "open" => Ok("open"),
        "owner_only" => Ok("owner_only"),
        _ => Err(ApiError::bad_request(
            "observation must be open or owner_only",
        )),
    }
}

/// `validatedLabel` (:2099-2105).
fn validated_label(raw: &str) -> Result<String, ApiError> {
    let value = raw.trim().to_string();
    let length = value.chars().count();
    if (1..=120).contains(&length) {
        Ok(value)
    } else {
        Err(ApiError::bad_request(
            "label must contain 1...120 characters",
        ))
    }
}

/// ADR-0190 D4 (#2793): the names a shared local pane may carry. The server
/// holds a display name and the folder's **last path element** — never a path —
/// so a separator or a control character is refused here (friendly 400) and by
/// 113's CHECKs (the row cannot say it either).
fn validated_local_text(raw: &str, what: &str, max: usize) -> Result<String, ApiError> {
    let value = raw.trim().to_string();
    let length = value.chars().count();
    if !(1..=max).contains(&length) {
        return Err(ApiError::bad_request(format!(
            "{what} must contain 1...{max} characters"
        )));
    }
    if value
        .chars()
        .any(|c| c == '/' || c == '\\' || c.is_control())
    {
        return Err(ApiError::bad_request(format!(
            "{what} must not contain a path separator or control character"
        )));
    }
    Ok(value)
}

/// The `origin` a create request names: `host` (default) or `local_pty`.
fn requested_origin_is_local(request: &CreateWorkSessionRequest) -> Result<bool, ApiError> {
    match request.origin.as_deref() {
        None | Some("host") => {
            if request.folder_label.is_some() {
                return Err(ApiError::bad_request(
                    "folderLabel requires origin local_pty",
                ));
            }
            Ok(false)
        }
        Some("local_pty") => Ok(true),
        Some(_) => Err(ApiError::bad_request("origin must be host or local_pty")),
    }
}

/// `activeFilter` (:2107-2113): absent/`"0"`/`"1"`, anything else is a 400.
fn active_filter(raw: Option<&str>) -> Result<bool, ApiError> {
    match raw {
        None | Some("0") => Ok(false),
        Some("1") => Ok(true),
        _ => Err(ApiError::bad_request("active must be 0 or 1")),
    }
}

fn session_dto(detail: WorkSessionDetail) -> WorkSessionDto {
    WorkSessionDto {
        id: detail.id.to_string(),
        workspace_id: detail.workspace_id.to_string(),
        channel_id: detail.channel_id.to_string(),
        member_id: detail.member_id.to_string(),
        host_id: detail.host_id.to_string(),
        root_message_id: detail.root_message_id.to_string(),
        tool: detail.tool,
        label: detail.label,
        status: detail.status,
        observation: detail.observation,
        observer_grant_count: detail.observer_grant_count,
        remote_attach_available: detail.remote_attach_available,
        remote_display_available: detail.remote_display_available,
        control_started_at: detail.control_started_at_ms,
        started_at_ms: detail.started_at_ms,
        ended_at_ms: detail.ended_at_ms,
        exit_code: detail.exit_code,
        end_reason: detail.end_reason,
        resumed_from_session_id: detail.resumed_from_session_id.map(|id| id.to_string()),
        origin: detail.origin,
        folder_label: detail.folder_label,
    }
}

// `card_props` and `lifecycle_payload` moved to `momo_t3::lifecycle` when goal
// SRV-T1 gave work-session control a **second** caller: the agent's
// `work.session.end` tool, executed by momo-agent-worker once a human approves
// it. Both callers now render one card and one envelope. Keeping them private
// here would have meant the worker growing its own copy, and two builders for
// one card is how a session ends in the database while the timeline still shows
// it running.

/// Reject the request shapes this batch does not serve, by name (ADR-0134 D1).
fn reject_unsupported_create(request: &CreateWorkSessionRequest) -> Result<(), ApiError> {
    if request.control_id.is_some() {
        return Err(ApiError::bad_request(
            "controlId is reserved for work host dispatch",
        ));
    }
    if request.pty_id.is_some() || request.attach_endpoint.is_some() {
        return Err(ApiError::bad_request(
            "remote PTY binding requires work host signature",
        ));
    }
    // LIVE-1's pair, refused the same way and for a stronger reason: unlike the
    // PTY arm, this server *does* serve a display binding — on
    // `POST …/work-sessions/{session}/display-binding`, work-host-signed. So the
    // refusal here is not "unported", it is a boundary: a human bearer may not
    // tell the ledger what is on a machine's screen.
    if request.display_id.is_some() || request.display_endpoint.is_some() {
        return Err(ApiError::bad_request(
            "display binding requires work host signature",
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

/// #3431 (ADR-0193 D18): the one refusal every work-session entry answers when
/// Claude Code is asked for on a shared host while the Claude opt-in is off.
pub(crate) fn claude_shared_host_paused() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        momo_t3::work_control::REFUSAL_CLAUDE_SUBSCRIPTION_PAUSED,
        momo_t3::work_control::CLAUDE_SHARED_HOST_PAUSED_MESSAGE,
    )
}

/// #7238 (ADR-0188 §8.14 X4): the one refusal every work-session entry answers
/// when Grok Build or Antigravity is asked for on a shared host.
pub(crate) fn personal_host_only_tool_refused() -> ApiError {
    ApiError::coded(
        StatusCode::FORBIDDEN,
        momo_t3::work_control::REFUSAL_PERSONAL_HOST_ONLY_TOOL,
        momo_t3::work_control::PERSONAL_HOST_ONLY_TOOL_MESSAGE,
    )
}

/// `POST /v1/workspaces/{ws}/work-sessions` → 201 (Swift `create`, :126-326).
pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateWorkSessionRequest>,
) -> Result<impl IntoResponse, ApiError> {
    require_human_or_work_host(&principal, "work sessions require a human or work host")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let host_signed = principal.kind == PrincipalKind::WorkHost;
    let local_pty = requested_origin_is_local(&request)?;
    if local_pty {
        // ADR-0190 D4: the person shares their own pane. A host never
        // registers one on their behalf, and nothing a host binds (control,
        // PTY, display) rides on it.
        if host_signed {
            return Err(ApiError::forbidden(
                "a shared local session is registered by the person, not a work host",
            ));
        }
        reject_unsupported_create(&request)?;
        let tool = validated_tool(&request.tool)?;
        let label = validated_local_text(&request.label, "label", 120)?;
        let folder_label = request
            .folder_label
            .as_deref()
            .map(|raw| validated_local_text(raw, "folderLabel", 80))
            .transpose()?;
        let (channel_id, host_id, member_id) =
            (request.channel_id, request.host_id, principal.member_id);
        let detail = settle(
            "work_sessions.create_local",
            tenant_tx(
                &state.pool,
                workspace_id,
                lifecycle_body(move |conn: &mut momo_db::PgConnection| {
                    Box::pin(async move {
                        create_local_in_tx(
                            conn,
                            workspace_id,
                            member_id,
                            channel_id,
                            host_id,
                            &tool,
                            &label,
                            folder_label.as_deref(),
                        )
                        .await
                    }) as _
                }),
            )
            .await,
        )?;
        return Ok((
            StatusCode::CREATED,
            Json(WorkSessionResponse {
                work_session: session_dto(detail),
            }),
        ));
    }
    if host_signed {
        let Some(signing_host) = principal.token_id else {
            return Err(signed_request_unauthorized());
        };
        if request.host_id != signing_host || request.control_id.is_none() {
            return Err(ApiError::forbidden("work host session binding is invalid"));
        }
        if request.display_id.is_some() || request.display_endpoint.is_some() {
            return Err(ApiError::bad_request(
                "display binding requires work host signature",
            ));
        }
    } else {
        reject_unsupported_create(&request)?;
    }
    let tool = validated_tool(&request.tool)?;
    let label = validated_label(&request.label)?;
    let remote_pty = parse_remote_pty_binding(
        request.pty_id.as_deref(),
        request.attach_endpoint.as_deref(),
    )
    .map_err(|error| ApiError::bad_request(error.message()))?;
    let channel_id = request.channel_id;
    let host_id = request.host_id;
    let control_id = request.control_id;
    let member_id = principal.member_id;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;

    // No lock: the id only chooses which advisory the transaction takes, and the
    // transaction re-reads it under the ladder.
    let cloud_host_id = cloud_host_id_for_host(&state.pool, workspace_id, host_id)
        .await
        .map_err(|error| t3_error("work_sessions.create.resolve", error))?;

    let body = lifecycle_body(move |conn: &mut momo_db::PgConnection| {
        Box::pin(async move {
            create_in_tx(
                conn,
                workspace_id,
                member_id,
                channel_id,
                host_id,
                cloud_host_id,
                &tool,
                &label,
                control_id,
                remote_pty,
                claude_subscription_agents_enabled,
            )
            .await
        }) as _
    });

    let detail = settle(
        "work_sessions.create",
        match cloud_host_id {
            // T3: the host advisory + the work_pool rung (slot admission writes
            // to the workspace axis) exactly as Swift asks for
            // (`lockWorkPool: targetCloudHostID != nil`, :165).
            Some(cloud_host_id) => {
                momo_t3::with_t3_lifecycle_tx(
                    &state.pool,
                    workspace_id,
                    T3LockLadder::host(cloud_host_id).with_work_pool(),
                    body,
                )
                .await
            }
            // T1/T2: no cloud host exists, so there is no advisory to take.
            None => tenant_tx(&state.pool, workspace_id, body).await,
        },
    )?;

    Ok((
        StatusCode::CREATED,
        Json(WorkSessionResponse {
            work_session: session_dto(detail),
        }),
    ))
}

/// The code for a share that is not on the person's own registered desktop.
const CODE_LOCAL_SHARE_REQUIRES_HOST: &str = "local_share_requires_registered_host";
/// The code for a member already sharing [`MAX_ACTIVE_LOCAL_SESSIONS`] panes.
const CODE_LOCAL_SHARE_LIMIT: &str = "local_share_limit";
/// A shared pane takes no pool slot, so something else bounds how many a member
/// can open (each one posts a card into a shared channel). Generous for a
/// terminal dock's worth of panes, small enough to stop a loop.
const MAX_ACTIVE_LOCAL_SESSIONS: i64 = 32;

/// ADR-0190 D4 (#2793): record a shared local pane.
///
/// Sharing is off by default: no row exists until the person asks, and it is
/// allowed only once their desktop is a registered, unrevoked `app` host that
/// they own (ADR-0188 R1 등록 GUI, #2778). Missing, revoked, someone else's and
/// non-desktop hosts collapse to one non-disclosing refusal. No slot is taken
/// (the machine is the person's own, not the pool's) and no usage ledger opens.
#[allow(clippy::too_many_arguments)]
async fn create_local_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    channel_id: Uuid,
    host_id: Uuid,
    tool: &str,
    label: &str,
    folder_label: Option<&str>,
) -> Rejectable<WorkSessionDetail> {
    // ---- rejections first (nothing is written above this line) -------------
    let own_desktop = target_work_host_in_tx(conn, workspace_id, host_id)
        .await?
        .is_some_and(|host| {
            host.host_type == "app" && host.scope == "member" && host.owner_member_id == member_id
        });
    if !own_desktop {
        return Ok(Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_LOCAL_SHARE_REQUIRES_HOST,
            "sharing a local pane requires your own registered desktop",
        )));
    }
    if !is_active_channel_member_in_tx(conn, workspace_id, channel_id, member_id).await? {
        return Ok(Err(ApiError::forbidden(
            "active channel membership required",
        )));
    }
    let active: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_session \
          WHERE workspace_id = $1 AND member_id = $2 AND origin = 'local_pty' \
            AND status IN ('running', 'idle', 'orphaned')",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(T3Error::from)?;
    if active >= MAX_ACTIVE_LOCAL_SESSIONS {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_LOCAL_SHARE_LIMIT,
            "too many shared local sessions are active; end one first",
        )));
    }

    // ---- writes ------------------------------------------------------------
    let session_id = allocate_uuid_v7(conn).await?;
    let props = card_props(session_id, tool, label, "running", None, None, None, None);
    let card = send_line_or_skip_in_tx(
        conn,
        workspace_id,
        NewMessage {
            channel_id,
            author_member_id: member_id,
            message_type: MessageType::System,
            body: None,
            props,
            root_id: None,
            reply_to_id: None,
            client_msg_id: Some(session_id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
        DmWriter::Person,
    )
    .await
    .map_err(T3Error::from)?;
    // ADR-0241 D6 (#8175): no session without its card, and the card is the first thing written.
    let Some(card) = card else {
        return Ok(Err(crate::routes::messages::dm_unavailable_refusal()));
    };
    let session = create_local_pty_work_session_with_id_in_tx(
        conn,
        workspace_id,
        session_id,
        NewWorkSession {
            channel_id,
            member_id,
            host_id,
            root_message_id: card.message.id,
            tool: tool.to_string(),
            label: label.to_string(),
        },
        folder_label,
    )
    .await?;
    let detail = lock_work_session_detail_in_tx(conn, workspace_id, session.id)
        .await?
        .ok_or(T3Error::SessionNotFound)?;
    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &lifecycle_payload(
            &cent_channel(workspace_id, channel_id),
            "work.session.started",
            &detail.0,
            card.message.seq,
        ),
        Some(channel_id),
    )
    .await
    .map_err(|error| T3Error::from(momo_db::DbError::from(error)))?;
    Ok(Ok(detail.0))
}

#[allow(clippy::too_many_arguments)]
async fn create_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    channel_id: Uuid,
    host_id: Uuid,
    expected_cloud_host_id: Option<Uuid>,
    tool: &str,
    label: &str,
    control_id: Option<Uuid>,
    remote_pty: Option<RemotePtyBinding>,
    claude_subscription_agents_enabled: bool,
) -> Rejectable<WorkSessionDetail> {
    // ---- rejections first (nothing is written above this line) -------------
    if cloud_host_id_for_host_in_tx(conn, workspace_id, host_id).await? != expected_cloud_host_id {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work host cloud lifecycle changed; retry",
        )));
    }
    if !work_tool_is_enabled_in_tx(conn, workspace_id, tool).await? {
        return Ok(Err(ApiError::bad_request(
            "work tool is not registered or enabled",
        )));
    }
    // #3431 (ADR-0193 D18): no Claude Code session on a shared host while the
    // Claude opt-in is off — a human-made row and a host-signed one alike.
    if !claude_subscription_agents_enabled
        && momo_t3::work_control::shared_host_refuses_claude_in_tx(
            conn,
            workspace_id,
            host_id,
            tool,
        )
        .await?
    {
        return Ok(Err(claude_shared_host_paused()));
    }
    // Host-signed create: the owner is the requesting agent's human, never the
    // host's own member_id. Human create keeps the bearer as owner.
    let session_owner_member_id = if let Some(control_id) = control_id {
        match dispatched_spawn_owner_in_tx(
            conn,
            workspace_id,
            control_id,
            channel_id,
            host_id,
            tool,
            label,
        )
        .await?
        {
            Some(owner) => owner,
            None => {
                return Ok(Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "spawn control is not dispatchable by this host",
                )))
            }
        }
    } else {
        member_id
    };
    // #7238 (ADR-0188 §8.14 X4): no Grok Build or Antigravity session on a
    // shared host or on a member host the session's owner does not own,
    // whatever the Claude opt-in says.
    if momo_t3::work_control::host_refuses_personal_tool_in_tx(
        conn,
        workspace_id,
        host_id,
        session_owner_member_id,
        tool,
    )
    .await?
    {
        return Ok(Err(personal_host_only_tool_refused()));
    }
    // ADR-0188 D3: compare the server-derived session owner, including on
    // signed creates. Keep the more specific #7238 refusal above.
    let Some((_, allowed)) =
        work_target_in_tx(conn, workspace_id, host_id, session_owner_member_id).await?
    else {
        return Ok(Err(ApiError::forbidden("work host not found")));
    };
    if !allowed {
        return Ok(Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            momo_t3::work_control::REFUSAL_REMOTE_HOST_OWNER_REQUIRED,
            "개인 실행 자리에서는 주인만 세션을 만들 수 있어요.",
        )));
    }
    if remote_pty.is_some() {
        match remote_pty_host_status_in_tx(conn, workspace_id, host_id).await? {
            RemotePtyHostStatus::Capable => {}
            RemotePtyHostStatus::NotFound => {
                return Ok(Err(ApiError::forbidden("work host not found")))
            }
            RemotePtyHostStatus::NotCapable => {
                return Ok(Err(ApiError::forbidden(
                    "work host does not support terminal attach",
                )))
            }
        }
    }
    if !is_active_channel_member_in_tx(conn, workspace_id, channel_id, session_owner_member_id)
        .await?
    {
        return Ok(Err(ApiError::forbidden(
            "active channel membership required",
        )));
    }
    // Slot admission (`WorkPoolRoutes.acquireSlot`). Its 409 vocabulary is the
    // Swift one, not the domain error's Display.
    if let Err(error) =
        acquire_slot_in_tx(conn, workspace_id, session_owner_member_id, host_id).await
    {
        return Ok(Err(match error {
            T3Error::SlotsExhausted { .. } => ApiError::new(StatusCode::CONFLICT, "pool_exhausted"),
            T3Error::MemberSlotLimit { .. } => ApiError::new(StatusCode::CONFLICT, "member_limit"),
            other => return Err(other),
        }));
    }

    // ---- writes ------------------------------------------------------------
    // ADR-0198 증보 1 「T5 확정」 6 (#3592): a session the owner called with a
    // signed spawn speaks as the personal agent that was named, and its card
    // quotes the owner's message it was called from. Both come from the control
    // row the owner signed — the host sends neither.
    let call = match control_id {
        Some(control_id) => {
            spawn_call_in_tx(conn, workspace_id, control_id, session_owner_member_id).await?
        }
        None => None,
    };
    let persona_member_id = call.and_then(|call| call.persona_member_id);
    let card_author_member_id = persona_member_id.unwrap_or(session_owner_member_id);
    if !momo_messaging::dm::dm_agent_can_speak_in_tx(
        conn,
        workspace_id,
        channel_id,
        card_author_member_id,
    )
    .await?
    {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            "dm_agent_consent_required",
            "this agent cannot start work in this group DM without consent",
        )));
    }
    let session_id = allocate_uuid_v7(conn).await?;
    let props = card_props(session_id, tool, label, "running", None, None, None, None);

    // The card message goes through the messaging write path, so the seq bump,
    // the message row and its `message.new` broadcast keep exactly one
    // implementation (invariant #3/#4). `client_msg_id = session_id` is Swift's
    // (:244) — it makes the card idempotent per session.
    // A session with a control was called for by an agent, or by a person who was asked about it when they called.
    let by = match control_id {
        Some(_) => DmWriter::AgentOrServer,
        None => DmWriter::Person,
    };
    let card = send_line_or_skip_in_tx(
        conn,
        workspace_id,
        NewMessage {
            channel_id,
            author_member_id: card_author_member_id,
            message_type: MessageType::System,
            body: None,
            props: props.clone(),
            root_id: None,
            // The quote is ADR-0148's: a persistent pointer at the message the
            // owner called from, so the card reads as the answer to it.
            reply_to_id: call.and_then(|call| call.origin_message_id),
            client_msg_id: Some(session_id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
        by,
    )
    .await
    .map_err(T3Error::from)?;
    // ADR-0241 D6 (#8175): no session without its card. Nothing was written before it.
    let Some(card) = card else {
        return Ok(Err(crate::routes::messages::dm_unavailable_refusal()));
    };

    let session = create_work_session_with_id_in_tx(
        conn,
        workspace_id,
        session_id,
        NewWorkSession {
            channel_id,
            member_id: session_owner_member_id,
            host_id,
            root_message_id: card.message.id,
            tool: tool.to_string(),
            label: label.to_string(),
        },
    )
    .await?;

    if let Some(persona_member_id) = persona_member_id {
        set_session_persona_in_tx(conn, workspace_id, session.id, persona_member_id).await?;
    }

    if let Some(binding) = remote_pty.as_ref() {
        if !write_remote_pty_binding_in_tx(conn, workspace_id, session.id, binding).await? {
            return Ok(Err(ApiError::new(
                StatusCode::CONFLICT,
                "work session state changed; retry",
            )));
        }
    }

    // Opens the T3 ledger + first `active` interval and moves the cloud host to
    // `running`. `None` = a T1/T2 host: same call site, no ledger.
    start_usage_in_tx(conn, workspace_id, session.id, host_id).await?;

    let detail = lock_work_session_detail_in_tx(conn, workspace_id, session.id)
        .await?
        .ok_or(T3Error::SessionNotFound)?;
    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &lifecycle_payload(
            &cent_channel(workspace_id, channel_id),
            "work.session.started",
            &detail.0,
            card.message.seq,
        ),
        Some(channel_id),
    )
    .await
    .map_err(|error| T3Error::from(momo_db::DbError::from(error)))?;

    Ok(Ok(detail.0))
}

// ---------------------------------------------------------------------------
// end
// ---------------------------------------------------------------------------

/// `PATCH /v1/workspaces/{ws}/work-sessions/{session}` (Swift `end`, :328-601).
///
/// Dispatcher: bindRemotePTY, ACP (#1785), observation (human owner, #1778),
/// idle/running, then the `status: "ended"` arm.
pub async fn end(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, session)): Path<(String, String)>,
    Json(request): Json<UpdateWorkSessionRequest>,
) -> Result<Json<WorkSessionResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let session_id = path_uuid(&session, "invalid work session id")?;

    if request.display_id.is_some() || request.display_endpoint.is_some() {
        return Err(ApiError::bad_request(
            "display binding requires work host signature",
        ));
    }
    if request.pty_id.is_some() || request.attach_endpoint.is_some() {
        if request.status.is_some()
            || request.exit_code.is_some()
            || request.observation.is_some()
            || request.event.is_some()
        {
            return Err(ApiError::bad_request(
                "remote PTY binding cannot be combined with lifecycle fields",
            ));
        }
        // Human unsigned path stays 400 (regression lock). A signed host is
        // dispatched into bindRemotePTY.
        if principal.kind != PrincipalKind::WorkHost {
            return Err(ApiError::bad_request(
                "remote PTY binding requires work host signature",
            ));
        }
        return bind_remote_pty(state, principal, workspace_id, session_id, &request).await;
    }
    if let Some(event) = request.event {
        if request.status.is_some() || request.exit_code.is_some() || request.observation.is_some()
        {
            return Err(ApiError::bad_request(
                "event cannot be combined with lifecycle fields",
            ));
        }
        // Unsigned keeps the current 400 sentence (regression lock). Swift's
        // in-handler check is 403 "ACP events require work host signature";
        // #1777 kept the existing unsigned 400 for the other host-only arms.
        if principal.kind != PrincipalKind::WorkHost {
            return Err(ApiError::bad_request(
                "ACP event ingestion requires work host signature",
            ));
        }
        return record_acp_event(state, principal, workspace_id, session_id, event).await;
    }
    if let Some(observation) = request.observation.as_deref() {
        if request.status.is_some() || request.exit_code.is_some() {
            return Err(ApiError::bad_request(
                "observation cannot be combined with lifecycle fields",
            ));
        }
        return update_observation(state, principal, workspace_id, session_id, observation).await;
    }
    match request.status.as_deref() {
        Some("ended") => {}
        Some("idle") => {
            if principal.kind != PrincipalKind::WorkHost {
                return Err(ApiError::forbidden(
                    "tool lifecycle transitions require work host signature",
                ));
            }
            let Some(exit_code) = request.exit_code else {
                return Err(ApiError::bad_request("idle transition requires exitCode"));
            };
            return transition_lifecycle(
                state,
                principal,
                workspace_id,
                session_id,
                "idle",
                Some(exit_code),
            )
            .await;
        }
        Some("running") => {
            if principal.kind != PrincipalKind::WorkHost {
                return Err(ApiError::forbidden(
                    "tool lifecycle transitions require work host signature",
                ));
            }
            if request.exit_code.is_some() {
                return Err(ApiError::bad_request(
                    "running transition does not accept exitCode",
                ));
            }
            return transition_lifecycle(
                state,
                principal,
                workspace_id,
                session_id,
                "running",
                None,
            )
            .await;
        }
        _ => {
            return Err(ApiError::bad_request(
                "status must be idle, running, or ended",
            ))
        }
    }

    let member_id = principal.member_id;
    let signing_host_id = match principal.kind {
        PrincipalKind::WorkHost => {
            Some(principal.token_id.ok_or_else(signed_request_unauthorized)?)
        }
        _ => None,
    };
    let exit_code = request.exit_code;
    let message_refs_enabled = state.message_refs_enabled;
    let cloud_host_id = resolve_cloud_host_id(&state.pool, workspace_id, session_id)
        .await
        .map_err(|error| t3_error("work_sessions.end.resolve", error))?;

    let body = lifecycle_body(move |conn: &mut momo_db::PgConnection| {
        Box::pin(async move {
            end_in_tx(
                conn,
                workspace_id,
                member_id,
                signing_host_id,
                session_id,
                cloud_host_id,
                exit_code,
                message_refs_enabled,
            )
            .await
        }) as _
    });

    let detail = settle(
        "work_sessions.end",
        match cloud_host_id {
            // `with_workspace_credit` because this transaction may reach
            // `t3_terminate`, which appends a `credit_entry` and therefore
            // arrives at the same workspace row from the other direction.
            Some(cloud_host_id) => {
                momo_t3::with_t3_lifecycle_tx(
                    &state.pool,
                    workspace_id,
                    T3LockLadder::host(cloud_host_id).with_workspace_credit(),
                    body,
                )
                .await
            }
            None => tenant_tx(&state.pool, workspace_id, body).await,
        },
    )?;

    Ok(Json(WorkSessionResponse {
        work_session: session_dto(detail),
    }))
}

#[allow(clippy::too_many_arguments)]
async fn end_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    signing_host_id: Option<Uuid>,
    session_id: Uuid,
    expected_cloud_host_id: Option<Uuid>,
    exit_code: Option<i32>,
    message_refs_enabled: bool,
) -> Rejectable<WorkSessionDetail> {
    if cloud_host_id_for_session_in_tx(conn, workspace_id, session_id).await?
        != expected_cloud_host_id
    {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work session cloud lifecycle changed; retry",
        )));
    }

    if expected_cloud_host_id.is_some() {
        // Authorization WITHOUT the session row lock (Swift :441-443):
        // `t3_terminate` owns the `usage → session` rungs and must take them
        // after the prelude's `credit → cloud host`. Taking the session row here
        // would invert that order.
        let Some((owner_member_id, host_id, channel_id)) =
            work_session_scope_in_tx(conn, workspace_id, session_id).await?
        else {
            return Ok(Err(ApiError::not_found("work session not found")));
        };
        if let Some(signing_host_id) = signing_host_id {
            if host_id != signing_host_id {
                return Ok(Err(ApiError::forbidden(
                    "work host cannot end another host session",
                )));
            }
        } else if owner_member_id != member_id {
            return Ok(Err(ApiError::forbidden(
                "only the session owner can end it",
            )));
        }
        if !is_active_channel_member_in_tx(conn, workspace_id, channel_id, owner_member_id).await? {
            return Ok(Err(ApiError::forbidden(
                "active channel membership required",
            )));
        }
        // ---- the ONE settlement statement ---------------------------------
        terminate_in_tx(conn, workspace_id, session_id, TerminationReason::Ended).await?;
    }

    let Some((existing, root_seq)) =
        lock_work_session_detail_in_tx(conn, workspace_id, session_id).await?
    else {
        return Ok(Err(ApiError::not_found("work session not found")));
    };
    if let Some(signing_host_id) = signing_host_id {
        if existing.host_id != signing_host_id {
            return Ok(Err(ApiError::forbidden(
                "work host cannot end another host session",
            )));
        }
    } else if existing.member_id != member_id {
        return Ok(Err(ApiError::forbidden(
            "only the session owner can end it",
        )));
    }
    if !is_active_channel_member_in_tx(conn, workspace_id, existing.channel_id, existing.member_id)
        .await?
    {
        return Ok(Err(ApiError::forbidden(
            "active channel membership required",
        )));
    }
    // Already ended: idempotent 200 with the row as it stands (Swift :530-541).
    //
    // The window still gets closed on the way out, and that is not belt-and-
    // braces. A session can reach `ended` by paths that do not run the block
    // below — the offline sweep and `t3_terminate` settle the ledger and leave
    // the control window to the lease backstop — and a window left open on a
    // finished session is a row that says a person holds a keyboard on a screen
    // that no longer exists. Idempotent 재종료 is where the ledger gets to be
    // honest about that, at the cost of one UPDATE that almost always matches
    // nothing.
    if existing.status == "ended" {
        close_control_window_for_ended_session_in_tx(
            conn,
            workspace_id,
            existing.channel_id,
            session_id,
            message_refs_enabled,
        )
        .await?;
        return Ok(Ok(existing));
    }

    let Some(ended) = end_work_session_in_tx(conn, workspace_id, session_id, exit_code).await?
    else {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work session state changed; retry",
        )));
    };

    // The third close of ADR-0004 증보 3's control window (076): the session
    // ended underneath somebody's keyboard.
    close_control_window_for_ended_session_in_tx(
        conn,
        workspace_id,
        ended.channel_id,
        session_id,
        message_refs_enabled,
    )
    .await?;
    // ADR-0188 D5: a request the ended session was waiting on can no longer
    // be answered by anyone (#3000).
    cancel_pending_for_session_in_tx(conn, workspace_id, session_id).await?;

    // #5594 (ADR-0188 D8 「실패」, ADR-0220 P2 ④): the Mac ended the session with an
    // error nobody asked for — one line in its thread, and the owner is pushed (the
    // judgment's `work_notice` arm). A person's own end and a requested kill are not
    // failures. The line is guarded (#5614 H1): if it cannot be written the end still
    // commits — the Mac must always be able to say the session is over.
    if let Some(exit_code) = exit_code {
        let host_signed = signing_host_id.is_some();
        let kill_requested =
            host_signed && kill_requested_in_tx(conn, workspace_id, session_id).await?;
        if is_failed_end(host_signed, Some(exit_code), kill_requested) {
            post_session_notice_guarded_in_tx(
                conn,
                workspace_id,
                session_id,
                &WorkNotice::Failed {
                    session_id,
                    owner_member_id: ended.member_id,
                    exit_code,
                },
            )
            .await?;
        }
    }

    let props = card_props(
        ended.id,
        &ended.tool,
        &ended.label,
        "ended",
        ended.ended_at_ms,
        ended.exit_code,
        None,
        None,
    );
    update_session_card_props_in_tx(
        conn,
        workspace_id,
        ended.root_message_id,
        &props.to_string(),
    )
    .await?;

    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &lifecycle_payload(
            &cent_channel(workspace_id, ended.channel_id),
            "work.session.ended",
            &ended,
            root_seq,
        ),
        Some(ended.channel_id),
    )
    .await
    .map_err(|error| T3Error::from(momo_db::DbError::from(error)))?;

    Ok(Ok(ended))
}

/// Close the control window a session leaves behind, and announce it.
///
/// The `session_ended` arm of ADR-0004 증보 3's three closes, shared by every
/// lifecycle path in this module that takes a session away from underneath a
/// person's keyboard: the end, the idempotent 재종료 of a session something else
/// already ended, and the resume that retires a source session.
///
/// It runs in the SAME transaction as the write that ended the session, because
/// a window left open on a finished session keeps the `work_controls` gate
/// refusing forever on a session nobody can control — an agent blocked by a
/// person who is no longer there.
///
/// The boundary event still goes out. 「재개」 is not literally what happens when
/// the session is over, but the fact an agent and a surface both need is that
/// the window closed and why, and `end_reason: session_ended` is that. No actor
/// is named: the session's own lifecycle closed it, and recording the person as
/// having *returned* control would be an act they did not perform.
///
/// Idempotent, like the underlying close: on the overwhelmingly common path
/// there was no window and this is one UPDATE that matches nothing.
///
/// The close is written **before** `emit_control_closed_in_tx` resumes, which is
/// this path's half of the lock order in
/// `momo_agent::run::lock_driver_runs_in_tx`: the run rows are taken last, after
/// the session row this caller already holds and after the window row on the
/// line above.
async fn close_control_window_for_ended_session_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    session_id: Uuid,
    message_refs_enabled: bool,
) -> Result<(), T3Error> {
    let Some(window) = close_control_window_in_tx(
        conn,
        workspace_id,
        session_id,
        ControlWindowEndReason::SessionEnded,
    )
    .await?
    else {
        return Ok(());
    };
    crate::routes::display_attach::emit_control_closed_in_tx(
        conn,
        workspace_id,
        channel_id,
        None,
        None,
        &window,
        message_refs_enabled,
    )
    .await
}

// ---------------------------------------------------------------------------
// observation (human owner, #1778)
// ---------------------------------------------------------------------------

/// Swift `updateObservation` (`WorkSessionRoutes.swift:1662-1761`).
///
/// Human session owner only. `open` ↔ `owner_only` is the existing consent
/// model (ADR-0126 D1 / ADR-0004 증보 3 D3: 인간 observer는 이 토글 그대로).
/// Closing to `owner_only` revokes live observer grants. Host-signed callers
/// stay out — that arm is #1777's and does not speak observation.
async fn update_observation(
    state: AppState,
    principal: Principal,
    workspace_id: Uuid,
    session_id: Uuid,
    raw: &str,
) -> Result<Json<WorkSessionResponse>, ApiError> {
    require_human(&principal, "observation requires a human bearer")?;
    let observation = validated_observation(raw)?;
    let member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let detail = settle(
        "work_sessions.observation",
        tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                update_observation_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    via_token_id,
                    session_id,
                    observation,
                )
                .await
            })
        })
        .await,
    )?;

    Ok(Json(WorkSessionResponse {
        work_session: session_dto(detail),
    }))
}

async fn update_observation_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    session_id: Uuid,
    observation: &'static str,
) -> Rejectable<WorkSessionDetail> {
    if active_workspace_role(conn, workspace_id, member_id)
        .await
        .map_err(|error| T3Error::from(momo_db::DbError::from(error)))?
        .is_none()
    {
        return Ok(Err(ApiError::forbidden("not an active workspace member")));
    }

    let Some((existing, _)) =
        lock_work_session_detail_in_tx(conn, workspace_id, session_id).await?
    else {
        return Ok(Err(ApiError::not_found("work session not found")));
    };
    if existing.member_id != member_id {
        return Ok(Err(ApiError::forbidden(
            "only the session owner can change observation",
        )));
    }
    if !is_active_channel_member_in_tx(conn, workspace_id, existing.channel_id, member_id).await? {
        return Ok(Err(ApiError::forbidden(
            "active channel membership required",
        )));
    }

    let Some(updated) =
        set_work_session_observation_in_tx(conn, workspace_id, session_id, observation).await?
    else {
        return Ok(Err(ApiError::internal(
            "work_sessions.observation",
            "work session observation update failed",
        )));
    };

    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "work.session.observation")
            .by(member_id)
            .target("work_session", session_id)
            .via_token(via_token_id)
            .with_schema(
                "momo.work.session.observation.v1",
                json!({
                    "session_id": session_id.to_string(),
                    "observation": observation,
                }),
            ),
    )
    .await
    .map_err(T3Error::from)?;

    Ok(Ok(updated))
}

// ---------------------------------------------------------------------------
// ACP event relay (host-signed, #1785)
// ---------------------------------------------------------------------------

const ACP_EVENT_RATE_WINDOW_SECONDS: u64 = 60;
const MAXIMUM_ACP_EVENTS_PER_WINDOW: u32 = 240;
const MAXIMUM_ACP_EVENT_BYTES: usize = 65_536;

const FORBIDDEN_ACP_KEY_NEEDLES: &[&str] = &[
    "_meta",
    "credential",
    "token",
    "secret",
    "environment",
    "env",
    "command",
    "output",
    "cwd",
    "path",
    "raw",
];

#[derive(Debug)]
pub(crate) struct ValidatedAcpEvent {
    channel_id: Uuid,
    body: String,
    safe_payload: Value,
    props: Value,
    /// #3118: an `approval.requested`'s host-built preview and its hash,
    /// checked against each other. Stored on the request row for the session
    /// owner; the broadcast `safe_payload` keeps only the hash (ADR-0188 D5:
    /// 「채널로 방송하지 않는다」).
    permission_preview: Option<(Value, String)>,
}

/// Swift `recordACPEvent` (`WorkSessionRoutes.swift:1400-1555`).
async fn record_acp_event(
    state: AppState,
    principal: Principal,
    workspace_id: Uuid,
    session_id: Uuid,
    event: WorkSessionAcpEvent,
) -> Result<Json<WorkSessionResponse>, ApiError> {
    let Some(signing_host_id) = principal.token_id else {
        return Err(signed_request_unauthorized());
    };
    let encoded = serde_json::to_vec(&event)
        .map_err(|_| ApiError::bad_request("invalid ACP event envelope"))?;
    if encoded.len() > MAXIMUM_ACP_EVENT_BYTES {
        return Err(ApiError::bad_request("ACP event exceeds 65536 bytes"));
    }
    let normalized = validated_acp_event(&event, session_id)?;
    // #3000 review M-2: a host can only WITHDRAW a bridged permission request.
    // An `approval.decided` naming one must say `rejected`; an approved event
    // bound to a request is the server's alone (the owner's decision route).
    if event.event_type == "approval.decided"
        && event.payload.get("request_event_id").is_some()
        && event.payload.get("status").and_then(Value::as_str) != Some("rejected")
    {
        return Err(ApiError::bad_request(
            "a host may only withdraw a permission request",
        ));
    }
    let key = format!("work-acp:{workspace_id}:{session_id}");
    if !state
        .rate_limit
        .limiter
        .check(
            &key,
            MAXIMUM_ACP_EVENTS_PER_WINDOW,
            Duration::from_secs(ACP_EVENT_RATE_WINDOW_SECONDS),
        )
        .allowed
    {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "ACP event rate limit exceeded",
        ));
    }

    let detail = settle(
        "work_sessions.record_acp_event",
        tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                record_acp_event_in_tx(
                    conn,
                    workspace_id,
                    session_id,
                    signing_host_id,
                    &event,
                    &normalized,
                )
                .await
            })
        })
        .await,
    )?;
    Ok(Json(WorkSessionResponse {
        work_session: session_dto(detail),
    }))
}

const AUDIT_PERMISSION_AUTO_ALLOWED: &str = "work.permission.auto_allowed";
const SCHEMA_PERMISSION_AUTO_ALLOWED: &str = "momo.work_permission.auto_allowed.v1";

async fn record_acp_event_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
    signing_host_id: Uuid,
    event: &WorkSessionAcpEvent,
    normalized: &ValidatedAcpEvent,
) -> Rejectable<WorkSessionDetail> {
    let Some((existing, _)) =
        lock_work_session_detail_in_tx(conn, workspace_id, session_id).await?
    else {
        return Ok(Err(ApiError::not_found("work session not found")));
    };
    if existing.host_id != signing_host_id {
        return Ok(Err(ApiError::forbidden(
            "work host cannot relay another host session",
        )));
    }
    // ADR-0190 D4: a shared local pane carries a name, a folder label and a
    // status. An ACP stream is transcript content and a permission request is
    // a control surface; neither belongs on it.
    if existing.origin == "local_pty" {
        return Ok(Err(local_session_control_refusal()));
    }
    if existing.status != "running" {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work session is not running",
        )));
    }
    if normalized.channel_id != existing.channel_id {
        return Ok(Err(ApiError::bad_request(
            "ACP event channel does not match session",
        )));
    }
    if !is_active_channel_member_in_tx(conn, workspace_id, existing.channel_id, existing.member_id)
        .await?
    {
        return Ok(Err(ApiError::forbidden(
            "active channel membership required",
        )));
    }

    let line =
        publish_session_event_in_tx(conn, workspace_id, &existing, event, normalized).await?;

    // ADR-0188 D5 (#3000): a relayed permission request becomes a decidable
    // row, keyed by this event's id — the host-issued nonce the decision must
    // name. Only the options the bridge can choose are kept; a request that
    // offers neither `allow_once` nor `reject_once` records nothing to decide.
    // A retried event (deduped message) records nothing new, and neither does a request that was
    // put up nowhere (ADR-0241 D6, #8175): nobody can answer it, and the host stops waiting by itself.
    if line == EventLine::Published && event.event_type == "approval.requested" {
        let options = bridgeable_options(
            normalized
                .safe_payload
                .get("options")
                .unwrap_or(&Value::Null),
        );
        if !options.is_empty() {
            insert_permission_request_in_tx(
                conn,
                workspace_id,
                &NewPermissionRequest {
                    work_session_id: session_id,
                    host_id: existing.host_id,
                    channel_id: existing.channel_id,
                    request_event_id: event.event_id,
                    options,
                    preview: normalized.permission_preview.clone(),
                },
            )
            .await?;
        }
    }
    // The host answered the agent itself (its wait ran out, the turn was
    // cancelled): the request it names can no longer be decided. A host can
    // only withdraw — never approve — through this path.
    if line != EventLine::AlreadyThere && event.event_type == "approval.auto_allowed" {
        // #3095: a request the host answered from the owner's signed 「이 세션
        // 동안」 grant, without asking. It never reaches the decision route,
        // so this is the only server-side audit of it (a retried event
        // records nothing new).
        {
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, AUDIT_PERMISSION_AUTO_ALLOWED)
                    .by(existing.member_id)
                    .about(existing.member_id)
                    .target("work_session", session_id)
                    .with_schema(
                        SCHEMA_PERMISSION_AUTO_ALLOWED,
                        json!({
                            "event_id": event.event_id.to_string(),
                            "work_session_id": session_id.to_string(),
                            "host_id": existing.host_id.to_string(),
                            "tool_kind": normalized.safe_payload.get("tool_kind"),
                            "preview_sha256": normalized.safe_payload.get("preview_sha256"),
                            "scope": "session",
                        }),
                    ),
            )
            .await
            .map_err(T3Error::from)?;
        }
    }
    if event.event_type == "approval.decided" {
        if let Some(request_event_id) = normalized
            .safe_payload
            .get("request_event_id")
            .and_then(Value::as_str)
            .and_then(|raw| Uuid::parse_str(raw).ok())
        {
            withdraw_permission_request_in_tx(conn, workspace_id, session_id, request_event_id)
                .await?;
        }
    }

    Ok(Ok(existing))
}

/// What became of the line of a session event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EventLine {
    Published,
    /// The event id was already recorded (a retry).
    AlreadyThere,
    /// The conversation takes nothing new (ADR-0241 D6, #8175). The work itself goes on.
    LeftOut,
}

/// Record one session event as a System message in the session's thread and
/// broadcast it — the ingestion path and the server's own session events
/// (`approval.decided` from the permission decision route, #3000) share it.
///
/// Where nothing new can be said there is no line, and nobody hears of the event
/// ([`EventLine::LeftOut`]) — with one exception: a decision closes a card that
/// is already there, on every screen that has it open.
pub(crate) async fn publish_session_event_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    existing: &WorkSessionDetail,
    event: &WorkSessionAcpEvent,
    normalized: &ValidatedAcpEvent,
) -> Result<EventLine, T3Error> {
    // The progress and the answer speak as the personal agent that was called
    // (T5 확정 6); the owner stays the session's owner everywhere else.
    let author_member_id =
        session_author_in_tx(conn, workspace_id, existing.id, existing.member_id).await?;
    // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요. 같은 말이 카드 칸과 바로 가는 사건에도 실려서 함께
    // 가려요.
    let words = momo_messaging::word_filter_in_tx(conn, workspace_id).await?;
    let mut line = NewMessage {
        channel_id: existing.channel_id,
        author_member_id,
        message_type: MessageType::System,
        body: Some(normalized.body.clone()),
        props: normalized.props.clone(),
        root_id: Some(existing.root_message_id),
        reply_to_id: None,
        client_msg_id: Some(event.event_id),
        run_id: None,
        hlc_ts: None,
        hlc_count: None,
    };
    momo_messaging::mask_line(&words, &mut line);
    let mut safe_payload = normalized.safe_payload.clone();
    for told in [Some(&mut safe_payload), line.props.get_mut("event")] {
        mask_event_words(&words, told);
    }
    let sent = send_line_or_skip_in_tx(conn, workspace_id, line, DmWriter::AgentOrServer)
        .await
        .map_err(T3Error::from)?;

    // Where the frame points: at the line, or — for a decision that has none — at the session's card.
    let (line, message_id, seq) = match sent {
        Some(sent) if sent.deduped => return Ok(EventLine::AlreadyThere),
        Some(sent) => (EventLine::Published, sent.message.id, sent.message.seq),
        None if event.event_type == "approval.decided" => {
            let card = existing.root_message_id;
            let Some(root) = find_message_in_tx(conn, existing.channel_id, card).await? else {
                return Ok(EventLine::LeftOut);
            };
            (EventLine::LeftOut, root.id, root.seq)
        }
        None => return Ok(EventLine::LeftOut),
    };
    {
        let channel = cent_channel(workspace_id, existing.channel_id);
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &acp_event_payload(
                &channel,
                event,
                &safe_payload,
                message_id,
                existing.root_message_id,
                seq,
            ),
            Some(existing.channel_id),
        )
        .await
        .map_err(|error| T3Error::from(momo_db::DbError::from(error)))?;
    }
    Ok(line)
}

/// 작업 사건에서 사람이 읽는 말이에요: 카드의 말과, 답이 자라는 조각(`text_delta`).
///
/// 조각은 저마다 안에서만 봐요. 이 길에는 다 쓴 글의 사건이 따로 없고([`validated_acp_event`]의 다섯뿐이에요) 조각이 곧 방에
/// 남는 글이라서, 조각을 안 내보내면 답이 통째로 없어져요. 그래서 두 조각에 나뉜 낱말은 못 가려요 (ADR-0241 10절).
fn mask_event_words(words: &momo_settings::WordFilter, event: Option<&mut Value>) {
    let Some(event) = event else {
        return;
    };
    momo_messaging::mask_card(words, event);
    if let Some(Value::String(text)) = event.get_mut("text_delta") {
        if let Some(masked) = words.masked_body(text) {
            *text = masked;
        }
    }
}

/// Swift `validatedACPEvent` (`WorkSessionRoutes.swift:2203-2291`).
pub(crate) fn validated_acp_event(
    event: &WorkSessionAcpEvent,
    session_id: Uuid,
) -> Result<ValidatedAcpEvent, ApiError> {
    let Some(payload) = event.payload.as_object() else {
        return Err(ApiError::bad_request("invalid ACP event envelope"));
    };
    if event.v != 1 || event.ts < 0 || contains_forbidden_acp_key(&event.payload) {
        return Err(ApiError::bad_request("invalid ACP event envelope"));
    }
    let Some(channel_id) = payload
        .get("channel_id")
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
    else {
        return Err(ApiError::bad_request(
            "ACP event session binding is invalid",
        ));
    };
    if !uuid_field_eq(payload.get("run_id"), session_id)
        || !uuid_field_eq(payload.get("work_session_id"), session_id)
    {
        return Err(ApiError::bad_request(
            "ACP event session binding is invalid",
        ));
    }

    let mut allowed: HashSet<&str> = ["run_id", "work_session_id", "channel_id", "agent_member_id"]
        .into_iter()
        .collect();
    let mut permission_preview = None;
    let body = match event.event_type.as_str() {
        "agent.partial" => {
            allowed.insert("text_delta");
            let Some(text) = payload.get("text_delta").and_then(Value::as_str) else {
                return Err(ApiError::bad_request("invalid ACP progress text"));
            };
            if text.is_empty() || text.len() > 4_096 {
                return Err(ApiError::bad_request("invalid ACP progress text"));
            }
            text.to_string()
        }
        "agent.status" => {
            allowed.extend([
                "phase",
                "run_status",
                "detail",
                "tool_call_name",
                "has_plan",
                "plan",
                "terminal_event",
                "exit_code",
            ]);
            let phase = payload.get("phase").and_then(Value::as_str);
            let run_status = payload.get("run_status").and_then(Value::as_str);
            if !matches!(phase, Some("thinking") | Some("streaming"))
                || run_status != Some("running")
            {
                return Err(ApiError::bad_request("invalid ACP status projection"));
            }
            if let Some(detail) = payload.get("detail").and_then(Value::as_str) {
                if detail.len() > 4_096 {
                    return Err(ApiError::bad_request("ACP status detail is too large"));
                }
            }
            if let Some(terminal) = payload.get("terminal_event").and_then(Value::as_str) {
                if terminal != "created" && terminal != "ended" {
                    return Err(ApiError::bad_request("invalid ACP terminal event"));
                }
            }
            payload
                .get("detail")
                .and_then(Value::as_str)
                .unwrap_or("ACP session update")
                .to_string()
        }
        "approval.requested" => {
            allowed.extend([
                "action",
                "action_type",
                "status",
                "options",
                "preview",
                "preview_sha256",
            ]);
            // #3118: the host's preview and its hash come together or not at
            // all, and agree. (That proves an honest row is consistent; the
            // host's own comparison is what stops a dishonest server.)
            match (payload.get("preview"), payload.get("preview_sha256")) {
                (None, None) => {}
                (Some(preview), Some(Value::String(hash))) => {
                    if momo_wire::permission_preview::check_relayed_preview(preview, hash).is_err()
                    {
                        return Err(ApiError::bad_request("invalid ACP permission preview"));
                    }
                    permission_preview = Some((preview.clone(), hash.clone()));
                }
                _ => return Err(ApiError::bad_request("invalid ACP permission preview")),
            }
            let Some(options) = payload.get("options").and_then(Value::as_array) else {
                return Err(ApiError::bad_request("invalid ACP approval request"));
            };
            if payload.get("action").and_then(Value::as_str) != Some("requested")
                || payload.get("action_type").and_then(Value::as_str) != Some("tool_call")
                || payload.get("status").and_then(Value::as_str) != Some("pending")
                || options.is_empty()
                || options.len() > 16
            {
                return Err(ApiError::bad_request("invalid ACP approval request"));
            }
            let option_allowed: HashSet<&str> = ["option_id", "name", "kind"].into_iter().collect();
            for option in options {
                let Some(item) = option.as_object() else {
                    return Err(ApiError::bad_request("invalid ACP approval option"));
                };
                let option_keys: HashSet<&str> = item.keys().map(String::as_str).collect();
                let option_id = item.get("option_id").and_then(Value::as_str);
                let name = item.get("name").and_then(Value::as_str);
                if !option_keys.is_subset(&option_allowed)
                    || !option_id.is_some_and(|id| !id.is_empty() && id.len() <= 128)
                    || !name.is_some_and(|name| !name.is_empty() && name.len() <= 256)
                {
                    return Err(ApiError::bad_request("invalid ACP approval option"));
                }
            }
            "Approval requested".to_string()
        }
        "approval.decided" => {
            // `request_event_id` (#3000): which `approval.requested` this
            // decision closes — named by the server's own decision event and
            // by a host that withdrew a request it answered itself.
            allowed.extend(["action", "status", "option_id", "request_event_id"]);
            // #3095: the verified scope of the owner's decision (the server's
            // own event).
            allowed.extend(["scope"]);
            if let Some(request) = payload.get("request_event_id") {
                let parsed = request.as_str().map(Uuid::parse_str);
                if !matches!(parsed, Some(Ok(_))) {
                    return Err(ApiError::bad_request("invalid ACP approval decision"));
                }
            }
            let status = payload.get("status").and_then(Value::as_str);
            if payload.get("action").and_then(Value::as_str) != Some("decided")
                || !matches!(status, Some("approved") | Some("rejected"))
            {
                return Err(ApiError::bad_request("invalid ACP approval decision"));
            }
            if let Some(scope) = payload.get("scope") {
                if !matches!(scope.as_str(), Some("once") | Some("session")) {
                    return Err(ApiError::bad_request("invalid ACP approval scope"));
                }
            }
            if status == Some("approved") {
                "Approval granted".to_string()
            } else {
                "Approval rejected".to_string()
            }
        }
        "approval.auto_allowed" => {
            // #3095: the host answered a permission request from the owner's
            // signed 「이 세션 동안」 grant, without asking. A record for the
            // person and the audit trail — deliberately NOT `approval.decided`,
            // which every client reads as "the pending card was answered".
            allowed.extend(["action", "status", "scope", "tool_kind", "preview_sha256"]);
            let hash_ok = payload
                .get("preview_sha256")
                .and_then(Value::as_str)
                .is_some_and(|hash| {
                    hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                });
            let kind_ok = payload
                .get("tool_kind")
                .and_then(Value::as_str)
                .is_some_and(|kind| !kind.is_empty() && kind.len() <= 32);
            if payload.get("action").and_then(Value::as_str) != Some("auto_allowed")
                || payload.get("status").and_then(Value::as_str) != Some("approved")
                || payload.get("scope").and_then(Value::as_str) != Some("session")
                || !hash_ok
                || !kind_ok
            {
                return Err(ApiError::bad_request("invalid ACP automatic approval"));
            }
            "Approval granted for this session".to_string()
        }
        _ => return Err(ApiError::bad_request("unsupported ACP event type")),
    };

    let keys: HashSet<&str> = payload.keys().map(String::as_str).collect();
    if !keys.is_subset(&allowed) {
        return Err(ApiError::bad_request(
            "ACP event contains non-summary fields",
        ));
    }

    // The preview is the owner's (D5): it is stored on the request row, never
    // broadcast or kept in the thread message. Its hash stays.
    let mut broadcast = payload.clone();
    broadcast.remove("preview");
    let safe_payload = Value::Object(broadcast);
    let props = json!({
        "kind": "work_session_event",
        "schema": "momo.work_session.acp_event.v1",
        "source": "acp",
        "event_id": event.event_id.to_string(),
        "event_type": event.event_type,
        "event_ts": event.ts,
        "event": safe_payload.clone(),
    });
    Ok(ValidatedAcpEvent {
        channel_id,
        body,
        safe_payload,
        props,
        permission_preview,
    })
}

/// Swift `acpEventPayload` (`WorkSessionRoutes.swift:2293-2317`).
fn acp_event_payload(
    channel: &str,
    event: &WorkSessionAcpEvent,
    safe_payload: &Value,
    message_id: Uuid,
    root_message_id: Uuid,
    seq: i64,
) -> Value {
    let mut payload = match safe_payload {
        Value::Object(object) => object.clone(),
        _ => Map::new(),
    };
    payload.insert("event_id".into(), json!(event.event_id.to_string()));
    payload.insert("message_id".into(), json!(message_id.to_string()));
    payload.insert("root_message_id".into(), json!(root_message_id.to_string()));
    json!({
        "channel": channel,
        "data": {
            "type": event.event_type,
            "v": 1,
            "ts": event.ts,
            "seq": seq,
            "payload": payload,
        },
        "idempotency_key": format!("{channel}:acp:{}", event.event_id),
    })
}

fn uuid_field_eq(value: Option<&Value>, expected: Uuid) -> bool {
    value
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
        == Some(expected)
}

fn contains_forbidden_acp_key(value: &Value) -> bool {
    match value {
        Value::Object(object) => object.iter().any(|(key, child)| {
            let lowered = key.to_ascii_lowercase();
            FORBIDDEN_ACP_KEY_NEEDLES
                .iter()
                .any(|needle| lowered.contains(needle))
                || contains_forbidden_acp_key(child)
        }),
        Value::Array(array) => array.iter().any(contains_forbidden_acp_key),
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// bindRemotePTY (host-signed)
// ---------------------------------------------------------------------------

/// Swift `bindRemotePTY` (`WorkSessionRoutes.swift:1567-1660`).
async fn bind_remote_pty(
    state: AppState,
    principal: Principal,
    workspace_id: Uuid,
    session_id: Uuid,
    request: &UpdateWorkSessionRequest,
) -> Result<Json<WorkSessionResponse>, ApiError> {
    let Some(signing_host_id) = principal.token_id else {
        return Err(signed_request_unauthorized());
    };
    let binding = parse_remote_pty_binding(
        request.pty_id.as_deref(),
        request.attach_endpoint.as_deref(),
    )
    .map_err(|error| ApiError::bad_request(error.message()))?
    .ok_or_else(|| ApiError::bad_request("ptyId and attachEndpoint must be provided together"))?;

    let detail = settle(
        "work_sessions.bind_remote_pty",
        tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                bind_remote_pty_in_tx(conn, workspace_id, session_id, signing_host_id, &binding)
                    .await
            })
        })
        .await,
    )?;
    Ok(Json(WorkSessionResponse {
        work_session: session_dto(detail),
    }))
}

async fn bind_remote_pty_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
    signing_host_id: Uuid,
    binding: &RemotePtyBinding,
) -> Rejectable<WorkSessionDetail> {
    let Some((existing, _)) =
        lock_work_session_detail_in_tx(conn, workspace_id, session_id).await?
    else {
        return Ok(Err(ApiError::not_found("work session not found")));
    };
    if existing.host_id != signing_host_id {
        return Ok(Err(ApiError::forbidden(
            "work host cannot bind another host session",
        )));
    }
    // ADR-0190 D4: a shared local pane carries no PTY binding (113's CHECK and
    // `write_remote_pty_binding_in_tx` say the same).
    if existing.origin == "local_pty" {
        return Ok(Err(local_session_control_refusal()));
    }
    if existing.status != "running" && existing.status != "idle" {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "remote PTY binding requires a running or idle session",
        )));
    }
    // Idempotent identical republish; a different pair is 409.
    if existing.remote_attach_available {
        let stored = sqlx::query(
            "SELECT pty_id, attach_endpoint FROM work_session \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(session_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(T3Error::from)?;
        let pty_id: Option<String> =
            sqlx::Row::try_get(&stored, "pty_id").map_err(T3Error::from)?;
        let attach_endpoint: Option<String> =
            sqlx::Row::try_get(&stored, "attach_endpoint").map_err(T3Error::from)?;
        if pty_id.as_deref() != Some(binding.pty_id.as_str())
            || attach_endpoint.as_deref() != Some(binding.attach_endpoint.as_str())
        {
            return Ok(Err(ApiError::new(
                StatusCode::CONFLICT,
                "work session already has a different remote PTY binding",
            )));
        }
        return Ok(Ok(existing));
    }
    match remote_pty_host_status_in_tx(conn, workspace_id, existing.host_id).await? {
        RemotePtyHostStatus::Capable => {}
        RemotePtyHostStatus::NotFound => {
            return Ok(Err(ApiError::forbidden("work host not found")))
        }
        RemotePtyHostStatus::NotCapable => {
            return Ok(Err(ApiError::forbidden(
                "work host does not support terminal attach",
            )))
        }
    }
    if !write_remote_pty_binding_in_tx(conn, workspace_id, session_id, binding).await? {
        return Ok(Err(ApiError::internal(
            "work_sessions.bind_remote_pty",
            "remote PTY binding update failed",
        )));
    }
    let Some((updated, _)) = lock_work_session_detail_in_tx(conn, workspace_id, session_id).await?
    else {
        return Ok(Err(ApiError::internal(
            "work_sessions.bind_remote_pty",
            "remote PTY binding update failed",
        )));
    };
    Ok(Ok(updated))
}

// ---------------------------------------------------------------------------
// idle / running (host-signed)
// ---------------------------------------------------------------------------

/// Swift `transitionToolLifecycle` (`WorkSessionRoutes.swift:693-1036`).
async fn transition_lifecycle(
    state: AppState,
    principal: Principal,
    workspace_id: Uuid,
    session_id: Uuid,
    target_status: &'static str,
    exit_code: Option<i32>,
) -> Result<Json<WorkSessionResponse>, ApiError> {
    let Some(signing_host_id) = principal.token_id else {
        return Err(signed_request_unauthorized());
    };
    let cloud_host_id = resolve_cloud_host_id(&state.pool, workspace_id, session_id)
        .await
        .map_err(|error| t3_error("work_sessions.transition.resolve", error))?;

    let body = lifecycle_body(move |conn: &mut momo_db::PgConnection| {
        Box::pin(async move {
            transition_lifecycle_in_tx(
                conn,
                workspace_id,
                signing_host_id,
                session_id,
                cloud_host_id,
                target_status,
                exit_code,
            )
            .await
        }) as _
    });

    let detail = settle(
        "work_sessions.transition",
        match cloud_host_id {
            Some(cloud_host_id) => {
                momo_t3::with_t3_lifecycle_tx(
                    &state.pool,
                    workspace_id,
                    T3LockLadder::host(cloud_host_id),
                    body,
                )
                .await
            }
            None => tenant_tx(&state.pool, workspace_id, body).await,
        },
    )?;
    Ok(Json(WorkSessionResponse {
        work_session: session_dto(detail),
    }))
}

async fn transition_lifecycle_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    signing_host_id: Uuid,
    session_id: Uuid,
    expected_cloud_host_id: Option<Uuid>,
    target_status: &str,
    exit_code: Option<i32>,
) -> Rejectable<WorkSessionDetail> {
    if cloud_host_id_for_session_in_tx(conn, workspace_id, session_id).await?
        != expected_cloud_host_id
    {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work session cloud lifecycle changed; retry",
        )));
    }
    let Some((existing, root_seq)) =
        lock_work_session_detail_in_tx(conn, workspace_id, session_id).await?
    else {
        return Ok(Err(ApiError::not_found("work session not found")));
    };
    if existing.host_id != signing_host_id {
        return Ok(Err(ApiError::forbidden(
            "work host cannot update another host session",
        )));
    }
    if !is_active_channel_member_in_tx(conn, workspace_id, existing.channel_id, existing.member_id)
        .await?
    {
        return Ok(Err(ApiError::forbidden(
            "active channel membership required",
        )));
    }
    if existing.status == target_status {
        return Ok(Ok(existing));
    }
    let expected = if target_status == "idle" {
        "running"
    } else {
        "idle"
    };
    if existing.status != expected {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            format!(
                "work session cannot transition from {} to {target_status}",
                existing.status
            ),
        )));
    }

    // T3: a paused daemon cannot ask to be woken (Swift :1083-1088). Idle
    // pauses the usage ledger only — the provider pause/intent prelude is
    // not ported (T1 workd never has a cloud host).
    if let Some(cloud_host_id) = expected_cloud_host_id {
        if target_status == "running" {
            return Ok(Err(ApiError::new(
                StatusCode::CONFLICT,
                "paused oort Cloud sessions must be resumed by the human cloud resume endpoint",
            )));
        }
        pause_usage_in_tx(conn, workspace_id, existing.host_id, Some(session_id)).await?;
        let _ = cloud_host_id;
    }

    let Some(updated) =
        transition_tool_lifecycle_in_tx(conn, workspace_id, session_id, target_status, exit_code)
            .await?
    else {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work session state changed; retry",
        )));
    };
    // ADR-0188 D5 (#3000): the turn is over, so a permission request it was
    // waiting on is too — a later turn is a different question.
    if target_status == "idle" {
        cancel_pending_for_session_in_tx(conn, workspace_id, session_id).await?;
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(updated.started_at_ms);
    let props = card_props(
        updated.id,
        &updated.tool,
        &updated.label,
        target_status,
        None,
        updated.exit_code,
        None,
        None,
    );
    update_session_card_props_in_tx(
        conn,
        workspace_id,
        updated.root_message_id,
        &props.to_string(),
    )
    .await?;

    let channel = cent_channel(workspace_id, updated.channel_id);
    let (event_type, event_seq, discriminator) = if target_status == "idle" {
        // #3341 / ADR-0120 부록 A: the card carries the length of the turn that
        // just ended, measured here. Judgment reads these two numbers and nothing
        // else about timing — it never looks at the session row again.
        let (turn_started_ms, ran_ms) = turn_timing_in_tx(conn, workspace_id, session_id).await?;
        let idle_author_member_id =
            session_author_in_tx(conn, workspace_id, updated.id, updated.member_id).await?;
        let idle_card = send_line_or_skip_in_tx(
            conn,
            workspace_id,
            NewMessage {
                channel_id: updated.channel_id,
                author_member_id: idle_author_member_id,
                message_type: MessageType::System,
                body: Some("작업 완료 — idle 대기".into()),
                props: json!({
                    "kind": "work_session_idle",
                    "session_id": updated.id.to_string(),
                    "owner_member_id": updated.member_id.to_string(),
                    "turn_started_ms": turn_started_ms,
                    "ran_ms": ran_ms,
                }),
                root_id: Some(updated.root_message_id),
                reply_to_id: None,
                client_msg_id: None,
                run_id: None,
                hlc_ts: Some(now_ms),
                hlc_count: None,
            },
            DmWriter::AgentOrServer,
        )
        .await
        .map_err(T3Error::from)?;
        // Without a line (ADR-0241 D6, #8175) the event stands on the session's card, as the other one does.
        match idle_card {
            Some(card) => (
                "work.session.idle",
                card.message.seq,
                card.message.id.to_string(),
            ),
            None => ("work.session.idle", root_seq, now_ms.to_string()),
        }
    } else {
        (
            "work.session.resumed-to-running",
            root_seq,
            now_ms.to_string(),
        )
    };

    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &tool_lifecycle_payload(
            &channel,
            event_type,
            &updated,
            event_seq,
            now_ms,
            &discriminator,
        ),
        Some(updated.channel_id),
    )
    .await
    .map_err(|error| T3Error::from(momo_db::DbError::from(error)))?;

    write_audit(
        conn,
        &AuditEntry::new(workspace_id, event_type)
            .by(updated.member_id)
            .target("work_session", session_id)
            .with_schema(
                if target_status == "idle" {
                    "momo.work.session.idle.v1"
                } else {
                    "momo.work.session.resumed_to_running.v1"
                },
                {
                    let mut detail = json!({
                        "session_id": session_id.to_string(),
                        "host_id": updated.host_id.to_string(),
                    });
                    if let Some(exit_code) = exit_code {
                        detail["exit_code"] = json!(exit_code);
                    }
                    detail
                },
            ),
    )
    .await
    .map_err(T3Error::from)?;

    Ok(Ok(updated))
}

// ---------------------------------------------------------------------------
// resume
// ---------------------------------------------------------------------------

/// The status each resume-target refusal answers with (#1139).
///
/// Three of the four are Swift's own 409s (`requireResumeTarget` :2538-2552):
/// the host is gone, or the tier policy points somewhere else — states that
/// change under a card that is minutes old, which is what a conflict means.
///
/// **`OtherMemberHost` deviates from Swift and answers 403.** Swift says 409
/// there, but Swift's *own* sibling check for the identical fact — a
/// member-scoped host that is not yours — answers 403
/// (`WorkControlRoutes.validateTargetHostScope` :990-1005), and so does this
/// server's spawn path (`work_controls::create_in_tx`). Someone else's laptop is
/// not a race you can retry; it is a permission you do not have, and one server
/// answering the same sentence with two codes is how a client ends up writing
/// two branches for one refusal.
fn resume_target_status(rejection: ResumeTargetRejection) -> ApiError {
    match rejection {
        ResumeTargetRejection::HostUnavailable => ApiError::new(
            StatusCode::CONFLICT,
            "target work host is unavailable or revoked",
        ),
        ResumeTargetRejection::OtherMemberHost => ApiError::coded(
            StatusCode::FORBIDDEN,
            momo_t3::work_control::REFUSAL_REMOTE_HOST_OWNER_REQUIRED,
            "target work host belongs to another member",
        ),
        ResumeTargetRejection::AutoPolicyRequiresCloud => ApiError::new(
            StatusCode::CONFLICT,
            "auto policy requires a cloud work host",
        ),
        ResumeTargetRejection::OutsideAutoPolicy => ApiError::new(
            StatusCode::CONFLICT,
            "target work host is outside auto policy",
        ),
        ResumeTargetRejection::SameAsSourceHost => ApiError::new(
            StatusCode::CONFLICT,
            "resume target must differ from the source host",
        ),
    }
}

/// `POST /v1/workspaces/{ws}/work-sessions/{session}/resume` → 201
/// (Swift `resume`, :1763-2025), minus the audit row named in the module docs.
pub async fn resume(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, session)): Path<(String, String)>,
    Json(request): Json<ResumeWorkSessionRequest>,
) -> Result<impl IntoResponse, ApiError> {
    require_human(&principal, "work session resume requires a human bearer")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let source_session_id = path_uuid(&session, "invalid work session id")?;
    let target_host_id = request.target_host_id;
    let member_id = principal.member_id;
    let settings = state.device_keys.clone();
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;
    // #3027: the successor id and the signature over it travel together.
    if request.session_id.is_some() != request.human_signature.is_some() {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_RESUME_SIGNATURE_INCOMPLETE,
            "sessionId and humanSignature are sent together",
        ));
    }
    let signed =
        request
            .session_id
            .zip(request.human_signature)
            .map(|(successor_id, signature)| SignedResume {
                successor_id,
                signature,
            });

    let source_cloud_host_id = resolve_cloud_host_id(&state.pool, workspace_id, source_session_id)
        .await
        .map_err(|error| t3_error("work_sessions.resume.resolve", error))?;
    let target_cloud_host_id = cloud_host_id_for_host(&state.pool, workspace_id, target_host_id)
        .await
        .map_err(|error| t3_error("work_sessions.resume.resolve", error))?;
    let lifecycle_hosts: Vec<Uuid> = [source_cloud_host_id, target_cloud_host_id]
        .into_iter()
        .flatten()
        .collect();

    let message_refs_enabled = state.message_refs_enabled;
    let consent = super::ai_consent::Config::from_state(&state);
    let body = lifecycle_body(move |conn: &mut momo_db::PgConnection| {
        Box::pin(async move {
            resume_in_tx(
                conn,
                workspace_id,
                member_id,
                source_session_id,
                source_cloud_host_id,
                target_host_id,
                target_cloud_host_id,
                &settings,
                signed.as_ref(),
                &consent,
                claude_subscription_agents_enabled,
                message_refs_enabled,
            )
            .await
        }) as _
    });

    let detail = settle(
        "work_sessions.resume",
        if lifecycle_hosts.is_empty() {
            tenant_tx(&state.pool, workspace_id, body).await
        } else {
            // Both hosts, in ascending id order (the ladder sorts them), plus
            // work_pool for admission and workspace_credit because the source's
            // settlement will append a credit entry.
            let mut ladder = T3LockLadder::hosts(lifecycle_hosts).with_work_pool();
            if source_cloud_host_id.is_some() {
                ladder = ladder.with_workspace_credit();
            }
            momo_t3::with_t3_lifecycle_tx(&state.pool, workspace_id, ladder, body).await
        },
    )?;

    Ok((
        StatusCode::CREATED,
        Json(WorkSessionResponse {
            work_session: session_dto(detail),
        }),
    ))
}

/// 400 when a resume sends `sessionId` without `humanSignature` or the other
/// way round (#3027).
pub const CODE_RESUME_SIGNATURE_INCOMPLETE: &str = "resume_signature_incomplete";
/// 409 when the signed successor session id is already taken (#3027).
pub const CODE_RESUME_SESSION_TAKEN: &str = "resume_session_id_taken";

/// 403 when a signed resume names an agent other than the resumed session's
/// (or the session names none the server can vouch for) (#3154).
pub const CODE_RESUME_AGENT_MISMATCH: &str = "resume_agent_mismatch";

/// A resume the owner signed (#3027): the successor id is the statement's
/// session line.
struct SignedResume {
    successor_id: Uuid,
    signature: crate::dto::HumanSignatureRequest,
}

/// The successor a signed resume already created, when this request is its
/// retry (#3154). `None` for anything that is not exactly that.
async fn signed_resume_replay_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    source_session_id: Uuid,
    target_host_id: Uuid,
    channel_id: Uuid,
    signed: &SignedResume,
) -> Result<Option<WorkSessionDetail>, T3Error> {
    let Some((existing, _)) =
        lock_work_session_detail_in_tx(conn, workspace_id, signed.successor_id).await?
    else {
        return Ok(None);
    };
    if existing.member_id != member_id
        || existing.host_id != target_host_id
        || existing.resumed_from_session_id != Some(source_session_id)
    {
        return Ok(None);
    }
    // The same person may only be told about a session of a room they are in.
    if !is_active_channel_member_in_tx(conn, workspace_id, channel_id, member_id).await? {
        return Ok(None);
    }
    let carries_nonce: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM work_control \
          WHERE workspace_id = $1 AND session_id = $2 AND kind = 'spawn' \
            AND requester_member_id = $3 AND human_nonce = $4)",
    )
    .bind(workspace_id)
    .bind(signed.successor_id)
    .bind(member_id)
    .bind(signed.signature.nonce)
    .fetch_one(&mut *conn)
    .await
    .map_err(momo_db::DbError::from)?;
    Ok(carries_nonce.then_some(existing))
}

// 새 일을 맡길 때 남긴 서명을 먼저 보고, 없으면 기기가 이 세션에서 알린 대상을 봐요.
pub(super) async fn session_agent_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    source_session_id: Uuid,
    root_message_id: Uuid,
) -> Result<Option<Uuid>, T3Error> {
    let from_control: Option<Uuid> = sqlx::query_scalar(
        "SELECT human_spawn_agent_member_id FROM work_control \
          WHERE workspace_id = $1 AND session_id = $2 AND kind = 'spawn' \
            AND human_spawn_agent_member_id IS NOT NULL \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(workspace_id)
    .bind(source_session_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(momo_db::DbError::from)?;
    let recorded = match from_control {
        Some(agent) => Some(agent),
        None => {
            let reported: Option<String> = sqlx::query_scalar(
                "SELECT props->'event'->>'agent_member_id' FROM message \
                  WHERE workspace_id = $1 AND root_id = $2 \
                    AND props->>'kind' = 'work_session_event' \
                    AND props->'event'->>'agent_member_id' IS NOT NULL \
                  ORDER BY seq DESC LIMIT 1",
            )
            .bind(workspace_id)
            .bind(root_message_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)?;
            reported.and_then(|raw| Uuid::parse_str(raw.trim()).ok())
        }
    };
    Ok(recorded)
}

/// Whether `signed_agent` is the agent of the session being resumed (#3154).
///
/// The session row names no agent, so the server's own record is read, in
/// order of trust: the agent an earlier **signed** spawn of this session
/// named (a resume of a resume — the owner's own statement), else the latest
/// agent id the host reported on the session's events. Either way the id must
/// be a live `agent` member of this workspace. A session with neither, or a
/// request that names another agent, is refused: the only client that signs a
/// resume already refuses to sign without an agent read from the session's
/// events (`RESUME_AGENT_UNKNOWN_LINE`), so nothing that works today breaks.
async fn signed_agent_matches_source_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    source_session_id: Uuid,
    root_message_id: Uuid,
    signed_agent: Option<Uuid>,
) -> Result<bool, T3Error> {
    let Some(signed_agent) = signed_agent else {
        return Ok(false);
    };
    let recorded =
        session_agent_in_tx(conn, workspace_id, source_session_id, root_message_id).await?;
    if recorded != Some(signed_agent) {
        return Ok(false);
    }
    let live_agent: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member \
          WHERE workspace_id = $1 AND id = $2 AND kind = 'agent' AND deleted_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(signed_agent)
    .fetch_one(&mut *conn)
    .await
    .map_err(momo_db::DbError::from)?;
    Ok(live_agent)
}

#[allow(clippy::too_many_arguments)]
async fn resume_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    source_session_id: Uuid,
    expected_source_cloud_host_id: Option<Uuid>,
    target_host_id: Uuid,
    expected_target_cloud_host_id: Option<Uuid>,
    settings: &crate::config::DeviceKeySettings,
    signed: Option<&SignedResume>,
    consent: &super::ai_consent::Config,
    claude_subscription_agents_enabled: bool,
    message_refs_enabled: bool,
) -> Rejectable<WorkSessionDetail> {
    if cloud_host_id_for_session_in_tx(conn, workspace_id, source_session_id).await?
        != expected_source_cloud_host_id
    {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work session cloud lifecycle changed; retry",
        )));
    }
    if cloud_host_id_for_host_in_tx(conn, workspace_id, target_host_id).await?
        != expected_target_cloud_host_id
    {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work host cloud lifecycle changed; retry",
        )));
    }

    let Some((source, source_seq)) =
        lock_work_session_detail_in_tx(conn, workspace_id, source_session_id).await?
    else {
        return Ok(Err(ApiError::not_found("work session not found")));
    };
    // ADR-0190 D4: resume is a spawn control carrying the session; a shared
    // local pane takes none, so there is nothing to hand over.
    if source.origin == "local_pty" {
        return Ok(Err(local_session_control_refusal()));
    }
    // #3154: a retry of a signed resume that already went through. The
    // client keeps the same successor id and signature after a lost response
    // (#3153); by then the source is `ended`, so without this the retry meets
    // "only an orphaned work session can resume" and a resume that worked is
    // reported as failed. The successor must be this member's, on this
    // target, resumed from this very source, and its spawn must carry this
    // very nonce — nothing else is answered with an existing session. No
    // writes, no re-verification: the nonce was spent by the first request.
    if let Some(signed) = signed {
        if let Some(existing) = signed_resume_replay_in_tx(
            conn,
            workspace_id,
            member_id,
            source_session_id,
            target_host_id,
            source.channel_id,
            signed,
        )
        .await?
        {
            return Ok(Ok(existing));
        }
    }
    if !work_tool_is_enabled_in_tx(conn, workspace_id, &source.tool).await? {
        return Ok(Err(ApiError::bad_request(
            "work tool is not registered or enabled",
        )));
    }
    // Nor one whose call was deleted (ADR-0241 D7 ④, #8175): it is over, and so is its name.
    if source.status != "orphaned"
        || call_is_deleted_in_tx(conn, workspace_id, source_session_id).await?
    {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "only an orphaned work session can resume",
        )));
    }
    // ADR-0143 D2/D3: continuity belongs to the workstream, not to the Run's
    // actor. Eligibility is therefore active membership of the anchor channel —
    // the source `member_id` stays an execution record and is never transferred.
    if !is_active_channel_member_in_tx(conn, workspace_id, source.channel_id, member_id).await? {
        return Ok(Err(ApiError::forbidden(
            "active channel membership required",
        )));
    }

    // ---- the target, at last (#1139) ---------------------------------------
    // Until this batch the Rust port asked nothing at all about `target_host_id`
    // — it went straight from membership to `acquire_slot_in_tx`, which cares
    // about capacity and not about permission. The client core's
    // `workSessionResumeTargets` filter was therefore the only place the
    // question "may this lineage go there?" was ever asked, which is exactly the
    // fail-open #1138 measured and #1139 exists to close. A filter in a browser
    // is a convenience; this is the check.
    //
    // `load_tier_policy` is momo-settings' — the same read the tier settings
    // surface uses, so the policy that governs a resume and the policy a person
    // edits are one row and not two interpretations of it.
    let policy = momo_settings::load_tier_policy(
        conn,
        workspace_id,
        momo_settings::TierScope::Member(member_id),
    )
    .await
    .map_err(T3Error::from)?;
    if policy.mode == "t1_only" {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "tier policy does not allow resume",
        )));
    }
    if let Some(rejection) = resume_target_rejection_in_tx(
        conn,
        workspace_id,
        member_id,
        target_host_id,
        source.host_id,
        &policy.mode,
        policy.auto_target.as_deref(),
    )
    .await?
    {
        return Ok(Err(resume_target_status(rejection)));
    }
    // ADR-0188 D6 (R0) — 원격 shell 금지. A takeover writes a `spawn` control
    // (below), so it is a spawn like any other and a remote (member-scoped)
    // target refuses a shell here too — even for the lineage's own person,
    // because the invariant is about the tool, not about who asks.
    if momo_t3::work_control::remote_host_refuses_tool_in_tx(
        conn,
        workspace_id,
        target_host_id,
        &source.tool,
    )
    .await?
    {
        return Ok(Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            momo_t3::work_control::REFUSAL_REMOTE_HOST_SHELL,
            "a shell cannot be resumed onto a member-scoped work host",
        )));
    }
    // #7238 (ADR-0188 §8.14 X4): nor Grok Build or Antigravity, ever, unless
    // the target is the resuming person's own member host.
    if momo_t3::work_control::host_refuses_personal_tool_in_tx(
        conn,
        workspace_id,
        target_host_id,
        member_id,
        &source.tool,
    )
    .await?
    {
        return Ok(Err(personal_host_only_tool_refused()));
    }
    // #3431 (ADR-0193 D18): a takeover is a spawn control too, so a shared
    // target does not take Claude Code while the opt-in is off.
    if !claude_subscription_agents_enabled
        && momo_t3::work_control::shared_host_refuses_claude_in_tx(
            conn,
            workspace_id,
            target_host_id,
            &source.tool,
        )
        .await?
    {
        return Ok(Err(claude_shared_host_paused()));
    }
    // #3154 (ADR-0146 「서명 재개」 남은 것): the agent the owner signs for is
    // the agent of the session being resumed. Before the slot and before the
    // nonce, so a refused agent spends neither.
    if let Some(signed) = signed {
        if !signed_agent_matches_source_in_tx(
            conn,
            workspace_id,
            source_session_id,
            source.root_message_id,
            signed.signature.agent_member_id,
        )
        .await?
        {
            return Ok(Err(ApiError::coded(
                StatusCode::FORBIDDEN,
                CODE_RESUME_AGENT_MISMATCH,
                "the signed agent is not the agent of the session being resumed",
            )));
        }
    }
    // ADR-0251 5절: 다른 기기에서 이어 가도 처음 부탁이 다시 나가요.
    if consent.is_on_in_tx(conn, workspace_id).await? {
        let agent = match signed {
            Some(signed) => signed.signature.agent_member_id,
            None => {
                session_agent_in_tx(
                    conn,
                    workspace_id,
                    source_session_id,
                    source.root_message_id,
                )
                .await?
            }
        };
        if let Err(error) = consent
            .device_in_tx(conn, workspace_id, member_id, target_host_id, agent)
            .await?
        {
            return Ok(Err(error));
        }
    }
    if let Err(error) = acquire_slot_in_tx(conn, workspace_id, member_id, target_host_id).await {
        return Ok(Err(match error {
            T3Error::SlotsExhausted { .. } => ApiError::new(StatusCode::CONFLICT, "pool_exhausted"),
            T3Error::MemberSlotLimit { .. } => ApiError::new(StatusCode::CONFLICT, "member_limit"),
            other => return Err(other),
        }));
    }

    // ADR-0146 개정 D-8 (#3023 → #3027). With signed instructions required, a
    // spawn onto a member host carries the owner's device signature. v2 gives
    // the spawn a session line: the owner signs the successor id and the
    // server creates the session under exactly that id, so it cannot choose
    // which session the owner's words join (#3024 M2) — and the statement
    // binds the tool and the channel the host will act on. The last refusal
    // before the writes, because it spends the nonce.
    if let Some(signed) = signed {
        if work_session_scope_in_tx(conn, workspace_id, signed.successor_id)
            .await?
            .is_some()
        {
            return Ok(Err(ApiError::coded(
                StatusCode::CONFLICT,
                CODE_RESUME_SESSION_TAKEN,
                "the signed successor session id is already taken",
            )));
        }
    }
    let target_is_member =
        momo_t3::work_control::remote_host_owner_in_tx(conn, workspace_id, target_host_id)
            .await?
            .is_some();
    let verified = match crate::human_control::authorize_human_control_in_tx(
        conn,
        settings,
        &momo_auth::human_control::ControlTarget {
            workspace_id,
            member_id,
            host_id: target_host_id,
            session_id: signed.map(|signed| signed.successor_id),
            subject: momo_auth::human_control::ControlSubject::Spawn {
                first_prompt: &source.label,
                tool: &source.tool,
                channel_id: source.channel_id,
            },
        },
        signed.map(|signed| &signed.signature),
        settings.human_control_signature_required && target_is_member,
    )
    .await?
    {
        Ok(verified) => verified,
        Err(refusal) => return Ok(Err(refusal)),
    };

    // ---- writes ------------------------------------------------------------
    // The source's ledger is settled as `orphaned`: the host it was running on
    // is gone, which ADR-0140 calls the most common billing end, not an
    // exceptional one.
    if expected_source_cloud_host_id.is_some() {
        terminate_in_tx(
            conn,
            workspace_id,
            source_session_id,
            TerminationReason::Orphaned,
        )
        .await?;
    }

    let resumed_session_id = match signed {
        Some(signed) => signed.successor_id,
        None => allocate_uuid_v7(conn).await?,
    };
    let resumed = create_resumed_work_session_in_tx(
        conn,
        workspace_id,
        resumed_session_id,
        &source,
        member_id,
        target_host_id,
    )
    .await?;
    start_usage_in_tx(conn, workspace_id, resumed.id, target_host_id).await?;

    let Some(ended_source) =
        mark_work_session_resumed_in_tx(conn, workspace_id, source_session_id).await?
    else {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work session state changed; retry",
        )));
    };

    // The source session just became `ended`, so whatever window stood on it
    // closes here for the same reason it closes on the ordinary end path. This
    // is not a hypothetical shape: a session is orphaned because its host went
    // away, and the person watching that happen is precisely the person who was
    // most likely holding its screen. Without this the takeover would leave an
    // open window on a dead session forever — no producer can renew it (the host
    // is gone) so it would eventually lapse, but until it did the agent's run
    // path would be refused on a session that no longer exists, and the ledger
    // would claim someone held a keyboard the whole time.
    //
    // The window belongs to the SOURCE. It is deliberately not carried over to
    // the successor: control is a person's act on one live screen (증보 3 D1),
    // the successor has a different host, a different screen and no display
    // binding yet, and the person retakes control there by asking for it.
    close_control_window_for_ended_session_in_tx(
        conn,
        workspace_id,
        source.channel_id,
        source_session_id,
        message_refs_enabled,
    )
    .await?;

    // The instruction that makes 인수 mean something (#1138's fourth
    // measurement, Swift :1940-1959). Without this row the takeover produced a
    // ledger entry and a card, and the tool never restarted anywhere — which is
    // why `HANDOFF_COPY.takeover.lead` could only promise "가져옵니다".
    //
    // It is written `dispatched` directly rather than through the
    // approval→approved→dispatched ladder, and that is not a shortcut: the
    // person asking IS the authority this ledger asks for, they named the host
    // themselves, and the four checks above already judged that choice. Routing
    // a human's own explicit act through an approval card would ask them to
    // approve their own click.
    //
    // The session is pre-allocated (`resumed.id`), so the control is bound to it
    // from the first write — the same order Swift uses, and the reason
    // `spawn_ack_session_matches_in_tx` has a human-requester arm: the daemon's
    // ack lands on a session that already exists.
    let control = insert_work_control_in_tx(
        conn,
        workspace_id,
        NewWorkControl {
            channel_id: source.channel_id,
            requester_member_id: member_id,
            target_host_id,
            session_id: Some(resumed.id),
            kind: KIND_SPAWN.to_string(),
            payload: serde_json::json!({"tool": resumed.tool, "label": resumed.label}),
            status: STATUS_DISPATCHED.to_string(),
            human: verified
                .as_ref()
                .map(crate::human_control::signature_columns),
        },
    )
    .await?;
    if let Some(verified) = &verified {
        crate::human_control::record_control_provenance_in_tx(
            conn,
            workspace_id,
            control.id,
            verified,
        )
        .await?;
    }

    // ADR-0125 D6-A "마지막 사용" (migration 061): a takeover is the most
    // deliberate host choice there is — the person picked the machine their work
    // moves to. Recorded for the caller, who is both the chooser and the owner
    // of the successor session.
    record_host_last_used_in_tx(conn, workspace_id, member_id, target_host_id).await?;

    let props = card_props(
        resumed.id,
        &resumed.tool,
        &resumed.label,
        "running",
        None,
        None,
        None,
        Some(source_session_id),
    );
    update_session_card_props_in_tx(
        conn,
        workspace_id,
        resumed.root_message_id,
        &props.to_string(),
    )
    .await?;

    for payload in [
        lifecycle_payload(
            &cent_channel(workspace_id, source.channel_id),
            "work.session.ended",
            &ended_source,
            source_seq,
        ),
        lifecycle_payload(
            &cent_channel(workspace_id, resumed.channel_id),
            "work.session.started",
            &resumed,
            source_seq,
        ),
        // Same outbox, same partition key, one transaction: the room learns the
        // lineage moved and the host learns to start the tool in the order they
        // happened. The daemon does not depend on this frame arriving (it polls
        // `pending-controls`), which is why the ledger row is written first.
        control_event_payload(
            &cent_channel(workspace_id, control.channel_id),
            "work.control.dispatched",
            &control,
            None,
            None,
        ),
    ] {
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &payload,
            Some(source.channel_id),
        )
        .await
        .map_err(|error| T3Error::from(momo_db::DbError::from(error)))?;
    }

    Ok(Ok(resumed))
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

/// `GET /v1/workspaces/{ws}/work-sessions?active=0|1` (Swift `list`, :2027-2093).
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<WorkSessionListQuery>,
) -> Result<Json<WorkSessionListResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let active_only = active_filter(query.active.as_deref())?;
    let member_id = principal.member_id;

    let sessions = settle(
        "work_sessions.list",
        tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                Ok(Ok(list_work_session_details_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    active_only,
                )
                .await?))
            })
        })
        .await,
    )?;

    Ok(Json(WorkSessionListResponse {
        work_sessions: sessions.into_iter().map(session_dto).collect(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detail() -> WorkSessionDetail {
        WorkSessionDetail {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            channel_id: Uuid::from_u128(3),
            member_id: Uuid::from_u128(4),
            host_id: Uuid::from_u128(5),
            root_message_id: Uuid::from_u128(6),
            tool: "claude".into(),
            label: "run".into(),
            status: "running".into(),
            observation: "open".into(),
            observer_grant_count: 0,
            remote_attach_available: false,
            remote_display_available: false,
            control_started_at_ms: None,
            started_at_ms: 1_700_000_000_000,
            ended_at_ms: None,
            exit_code: None,
            end_reason: None,
            resumed_from_session_id: None,
            origin: "host".into(),
            folder_label: None,
        }
    }

    #[test]
    fn tool_and_label_validation_matches_swift() {
        assert_eq!(validated_tool(" Claude ").unwrap(), "claude");
        assert_eq!(validated_tool("open-code.v2").unwrap(), "open-code.v2");
        assert!(validated_tool("c").is_err(), "at least two characters");
        assert!(validated_tool("-nope").is_err(), "must start alphanumeric");
        assert!(validated_tool("has space").is_err());
        assert!(validated_label("").is_err());
        assert!(validated_label(&"x".repeat(120)).is_ok());
        assert!(validated_label(&"x".repeat(121)).is_err());
        assert_eq!(validated_observation("open").unwrap(), "open");
        assert_eq!(validated_observation("owner_only").unwrap(), "owner_only");
        assert!(validated_observation("closed").is_err());
        assert!(validated_observation("ownerOnly").is_err());
    }

    #[test]
    fn active_filter_is_strict() {
        assert!(!active_filter(None).unwrap());
        assert!(!active_filter(Some("0")).unwrap());
        assert!(active_filter(Some("1")).unwrap());
        assert_eq!(
            active_filter(Some("true")).unwrap_err().status,
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn card_props_carry_the_client_contract() {
        let props = card_props(
            Uuid::from_u128(1),
            "claude",
            "run",
            "running",
            None,
            None,
            None,
            None,
        );
        assert_eq!(props["kind"], "work_session");
        assert_eq!(props["status"], "running");
        assert!(props.get("ended_at").is_none());

        let ended = card_props(
            Uuid::from_u128(1),
            "claude",
            "run",
            "ended",
            Some(9),
            Some(0),
            None,
            None,
        );
        assert_eq!(ended["ended_at"], 9);
        assert_eq!(ended["exit_code"], 0);
    }

    #[test]
    fn lifecycle_payload_has_no_version_and_a_per_event_idempotency_key() {
        let mut session = detail();
        let channel = cent_channel(session.workspace_id, session.channel_id);
        let started = lifecycle_payload(&channel, "work.session.started", &session, 12);
        assert!(
            started.get("version").is_none(),
            "the card's message.new owns this seq; a second version would make \
             the relay stale-skip one of the two envelopes"
        );
        assert_eq!(started["data"]["type"], "work.session.started");
        assert_eq!(started["data"]["seq"], 12);
        assert_eq!(
            started["data"]["payload"]["started_at"],
            1_700_000_000_000i64
        );
        let channel = cent_channel(session.workspace_id, session.channel_id);
        assert_eq!(started["channel"], channel);
        assert_eq!(
            started["idempotency_key"],
            format!("{channel}:work.session.started:{}", session.id)
        );

        session.status = "ended".into();
        session.ended_at_ms = Some(1_700_000_009_000);
        session.exit_code = Some(0);
        let ended = lifecycle_payload(
            &cent_channel(session.workspace_id, session.channel_id),
            "work.session.ended",
            &session,
            12,
        );
        assert_eq!(ended["data"]["ts"], 1_700_000_009_000i64);
        assert_eq!(ended["data"]["payload"]["ended_at"], 1_700_000_009_000i64);
        assert_eq!(ended["data"]["payload"]["exit_code"], 0);
        assert!(
            ended["data"]["payload"].get("started_at").is_none(),
            "the ended envelope carries the end timestamps, not the start"
        );
        assert_ne!(
            ended["idempotency_key"], started["idempotency_key"],
            "started and ended must not collapse onto one idempotency key"
        );
    }

    #[test]
    fn acp_event_validation_and_no_version_projection() {
        assert_eq!(MAXIMUM_ACP_EVENTS_PER_WINDOW, 240);
        assert_eq!(ACP_EVENT_RATE_WINDOW_SECONDS, 60);
        assert_eq!(MAXIMUM_ACP_EVENT_BYTES, 65_536);

        let session_id = Uuid::from_u128(0x0000_0000_0000_7000_8000_0000_0000_0531);
        let channel_id = Uuid::from_u128(0x0000_0000_0000_7000_8000_0000_0000_0202);
        let event_id = Uuid::from_u128(0x0000_0000_0000_7000_8000_0000_0000_0546);
        let event = WorkSessionAcpEvent {
            event_id,
            event_type: "agent.status".into(),
            v: 1,
            ts: 1_784_678_400_000,
            payload: json!({
                "run_id": session_id,
                "work_session_id": session_id,
                "channel_id": channel_id,
                "phase": "thinking",
                "run_status": "running",
                "detail": "Plan ready",
                "has_plan": true,
                "plan": [{"content": "Implement relay"}],
            }),
        };
        let validated = validated_acp_event(&event, session_id).expect("valid status");
        assert_eq!(validated.channel_id, channel_id);
        assert_eq!(validated.body, "Plan ready");
        assert_eq!(validated.props["kind"], "work_session_event");
        assert_eq!(validated.props["schema"], "momo.work_session.acp_event.v1");

        let payload = acp_event_payload(
            "ch:ws00000000-0000-7000-8000-000000000001.00000000-0000-7000-8000-000000000202",
            &event,
            &validated.safe_payload,
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            77,
        );
        assert!(
            payload.get("version").is_none(),
            "message.new owns this seq; a second version would stale-skip one envelope"
        );
        assert_eq!(payload["data"]["type"], "agent.status");
        assert_eq!(payload["data"]["seq"], 77);
        assert_eq!(payload["data"]["v"], 1);

        let forbidden = WorkSessionAcpEvent {
            event_id: Uuid::new_v4(),
            event_type: "agent.partial".into(),
            v: 1,
            ts: 1,
            payload: json!({
                "run_id": session_id,
                "work_session_id": session_id,
                "channel_id": channel_id,
                "text_delta": "safe",
                "_meta": {"acp": {"raw": "forbidden"}},
            }),
        };
        assert_eq!(
            validated_acp_event(&forbidden, session_id)
                .unwrap_err()
                .message,
            "invalid ACP event envelope"
        );
    }

    #[test]
    fn work_host_only_create_fields_are_refused_by_name() {
        let base = || CreateWorkSessionRequest {
            channel_id: Uuid::nil(),
            host_id: Uuid::nil(),
            tool: "claude".into(),
            label: "run".into(),
            control_id: None,
            pty_id: None,
            attach_endpoint: None,
            display_id: None,
            display_endpoint: None,
            origin: None,
            folder_label: None,
        };
        assert!(reject_unsupported_create(&base()).is_ok());
        let mut with_control = base();
        with_control.control_id = Some(Uuid::nil());
        assert_eq!(
            reject_unsupported_create(&with_control)
                .unwrap_err()
                .message,
            "controlId is reserved for work host dispatch"
        );
        let mut with_pty = base();
        with_pty.pty_id = Some("pty".into());
        assert!(reject_unsupported_create(&with_pty).is_err());

        // LIVE-1: each half alone is refused, so a client cannot discover which
        // one this server "really" reads by sending them one at a time.
        let mutations: [fn(&mut CreateWorkSessionRequest); 2] = [
            |request| request.display_id = Some("display".into()),
            |request| request.display_endpoint = Some("wss://host.example/signal".into()),
        ];
        for mutate in mutations {
            let mut with_display = base();
            mutate(&mut with_display);
            assert_eq!(
                reject_unsupported_create(&with_display)
                    .unwrap_err()
                    .message,
                "display binding requires work host signature"
            );
        }
    }

    /// #5340: the push judgment (`momo_push::judgment`, the `work_permission` arm) reads exactly
    /// these paths of the System message an `approval.requested` becomes — the event's kind, its
    /// id (the request's id on the push), the session it names and the option **kinds** (never
    /// their names). The notifier's conformance writes this shape by hand, so this is the
    /// producer's half of that contract: rename a key here and the push silently stops.
    #[test]
    fn an_approval_requested_message_carries_the_paths_the_push_judgment_reads() {
        let session_id = Uuid::from_u128(0x5340);
        let channel_id = Uuid::from_u128(0x202);
        let event_id = Uuid::from_u128(0x5341);
        let event = WorkSessionAcpEvent {
            event_id,
            event_type: "approval.requested".into(),
            v: 1,
            ts: 1_784_678_400_000,
            payload: json!({
                "run_id": session_id, "work_session_id": session_id, "channel_id": channel_id,
                "action": "requested", "action_type": "tool_call", "status": "pending",
                "options": [
                    {"option_id": "allow-once", "kind": "allow_once", "name": "Allow once"},
                    {"option_id": "reject-once", "kind": "reject_once", "name": "Reject"},
                ],
            }),
        };
        let validated = validated_acp_event(&event, session_id).expect("a valid request");
        let props = &validated.props;
        assert_eq!(props["kind"], "work_session_event");
        assert_eq!(props["event_type"], "approval.requested");
        assert_eq!(props["event_id"], json!(event_id.to_string()));
        assert_eq!(
            props["event"]["work_session_id"],
            json!(session_id.to_string())
        );
        let kinds: Vec<&str> = props["event"]["options"]
            .as_array()
            .expect("the options survive into the message")
            .iter()
            .filter_map(|option| option["kind"].as_str())
            .collect();
        assert_eq!(kinds, ["allow_once", "reject_once"]);
    }

    /// #3118: an `approval.requested` may carry the host's preview and its
    /// hash — together and agreeing — and the broadcast payload keeps only
    /// the hash (ADR-0188 D5: the preview is the owner's).
    #[test]
    fn a_permission_preview_is_checked_stored_aside_and_never_broadcast() {
        use momo_wire::permission_preview::{preview_sha256, PermissionPreview};
        let session_id = Uuid::from_u128(0x531);
        let channel_id = Uuid::from_u128(0x202);
        let preview = PermissionPreview {
            kind: "execute".into(),
            title: "Run `git push --force`".into(),
            locations: String::new(),
            input: r#"{"command":"git push --force"}"#.into(),
            truncated: false,
        }
        .to_value();
        let hash = preview_sha256(&preview).unwrap();
        let event = |extra: Value| {
            let mut payload = json!({
                "run_id": session_id, "work_session_id": session_id, "channel_id": channel_id,
                "action": "requested", "action_type": "tool_call", "status": "pending",
                "options": [{"option_id": "allow-once", "kind": "allow_once", "name": "Allow once"}],
            });
            payload
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            WorkSessionAcpEvent {
                event_id: Uuid::from_u128(0x546),
                event_type: "approval.requested".into(),
                v: 1,
                ts: 1_784_678_400_000,
                payload,
            }
        };
        let validated = validated_acp_event(
            &event(json!({"preview": preview, "preview_sha256": hash})),
            session_id,
        )
        .expect("a consistent preview is accepted");
        assert_eq!(
            validated.permission_preview,
            Some((preview.clone(), hash.clone()))
        );
        assert!(validated.safe_payload.get("preview").is_none());
        assert_eq!(validated.safe_payload["preview_sha256"], json!(hash));
        assert!(validated.props["event"].get("preview").is_none());
        assert!(!validated.props.to_string().contains("git push --force"));

        // Without a preview: as before.
        let bare = validated_acp_event(&event(json!({})), session_id).unwrap();
        assert_eq!(bare.permission_preview, None);

        let mut swapped = preview.clone();
        swapped["title"] = json!("Read README.md");
        for (what, extra) in [
            (
                "a preview under another hash",
                json!({"preview": swapped, "preview_sha256": hash}),
            ),
            ("a preview alone", json!({"preview": preview})),
            ("a hash alone", json!({"preview_sha256": hash})),
            (
                "an open preview",
                json!({"preview": {"kind": "execute"}, "preview_sha256": hash}),
            ),
        ] {
            assert!(
                validated_acp_event(&event(extra), session_id).is_err(),
                "{what} must be refused"
            );
        }
    }
}
