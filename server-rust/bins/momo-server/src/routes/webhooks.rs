//! 인바운드 웹훅 설치 — the four management operations (#1222 / T13, ADR-0115).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/webhooks                  list
//! POST   /v1/workspaces/{ws}/webhooks                  create   201 + one-time credential
//! POST   /v1/workspaces/{ws}/webhooks/{id}/rotate      rotate   200 + one-time credential
//! DELETE /v1/workspaces/{ws}/webhooks/{id}             revoke   200
//! ```
//!
//! Ports Swift `Routes/WebhookRoutes.swift:43-445`. The client contract is
//! already written and already deployed — `packages/momo-core/src/features/webhooks/api.ts`
//! (four calls) and `clients/web/src/features/settings/WebhookSection.tsx` — so
//! nothing here invents wire.
//!
//! ## What is NOT here
//!
//! The **public ingress** half (`POST /v1/webhooks/{ws}/{id}`,
//! `POST /hooks/{token}`) lives in [`crate::routes::webhook_ingress`].
//!
//! ## The secret discipline, restated where it is enforced
//!
//! Exactly two of these four responses can carry a credential. Both are answered
//! with `Cache-Control: no-store` + `Pragma: no-cache` by [`no_store`], because
//! the server refuses to persist the value and asking the browser's cache to
//! hold it would undo that. Nothing in this module logs a request, a body or a
//! failure — a `tracing::warn!(?body)` on a create error is enough to put a
//! one-time secret into a log aggregator that outlives the panel.

use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal};
use momo_messaging::{
    begin_preview_snapshot, read_state_channel, send_message_in_tx, MessageType, NewMessage,
};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_webhook::{
    agent_eligible_for_webhook_channel, apply_assignee_decision_in_tx,
    channel_accepts_installation_by, check_assignee_decision_actor, create_installation,
    default_automation_stage, human_eligible_for_webhook_channel, ingress_gate_for_signal,
    insert_ingress_log, list_ingress_logs, list_installations_visible_to,
    load_agent_owner_human_id, load_installation_channel_id, load_installation_for_update,
    load_readable_raw_payload_in_tx, normalized_label, pause_webhooks_for_ineligible_member_in_tx,
    receive_url, resolve_assignee_update, revoke_installation, rotate_installation_secret,
    sanitize_plain_text, update_installation_settings, validated_group_key_path,
    validated_max_prs_per_day, validated_max_runs_per_day, validated_max_runs_per_hour,
    validated_overlap_seconds, validated_pr_deny_paths, AddressGateState, AssigneeDecision,
    AssigneeDecisionError, AssigneePauseReason, AssigneePlanInput, AutomationStage, IngressGate,
    IngressLogRow, IngressStatus, InstallationRow, InstallationSettingsUpdate, NewIngressLog,
    NewInstallation, PausedWebhookNotice, ReceiptOutcome, SignalAddress, SignalSeverity,
    SignalType, StoredRawPayload, WebhookMode, RECEIPT_LOG_LIMIT, SIGNAL_PRS_PER_ADDRESS_DAILY,
    SIGNAL_RUNS_PER_ADDRESS_DAILY, SIGNAL_RUNS_PER_ADDRESS_HOURLY, WEBHOOK_AUTOMATION_PAUSED_EVENT,
    WEBHOOK_SETTINGS_NOTICE_KIND, WEBHOOK_TEST_PROPS_KEY,
};
use momo_wire::payload::BroadcastPayload;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    CreateWebhookRequest, RotateWebhookRequest, UpdateWebhookRequest,
    WebhookAssigneeDecisionRequest, WebhookAssigneeDecisionResponse, WebhookInstallationDto,
    WebhookInstallationListResponse, WebhookRawPayloadResponse, WebhookReceiptDto,
    WebhookReceiptListResponse, WebhookRequestExampleDto, WebhookRevokeResponse,
    WebhookSecretResponse, WebhookTestResponse, WebhookUpdateResponse,
};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope, DbRejectable,
};
use crate::AppState;

const SIGNATURE_VERSION: &str = "v1";
const ALGORITHM: &str = "HMAC-SHA256";
const WEBHOOK_RAW_PAYLOAD_PERSON_ONLY: &str = "webhook payload requires a person's app session";
const WEBHOOK_AUTOMATION_UNAVAILABLE_CODE: &str = "webhook_automation_unavailable";

fn installation_dto(row: InstallationRow) -> WebhookInstallationDto {
    let effective_pr_deny_paths = row.effective_pr_deny_paths().effective_paths();
    let external_payload_confirmed = row.external_payload_confirmed();
    let unrestricted_tools_confirmed = row.unrestricted_tools_confirmed();
    WebhookInstallationDto {
        id: row.id.to_string(),
        channel_id: row.channel_id.to_string(),
        author_member_id: row.author_member_id.to_string(),
        mode: row.mode,
        label: row.label,
        status: row.status,
        ingress_status: row.ingress_status.as_db_label().to_string(),
        automation_paused: row.automation_paused,
        assigned_agent_id: row.assigned_agent_id.map(|id| id.to_string()),
        signal_type: row.signal_type.as_db_label().to_string(),
        signal_severity: row.signal_severity.as_db_label().to_string(),
        group_key_path: row.group_key_path,
        automation_stage: row.automation_stage.as_db_label().to_string(),
        created_by: row.created_by.to_string(),
        assignee_member_id: row.assignee_member_id.map(|id| id.to_string()),
        assignee_accepted_at_ms: row.assignee_accepted_at.map(epoch_ms),
        pending_assignee_member_id: row.pending_assignee_member_id.map(|id| id.to_string()),
        pending_assignee_nominated_at_ms: row.pending_assignee_nominated_at.map(epoch_ms),
        pr_deny_paths: row.pr_deny_paths,
        effective_pr_deny_paths,
        max_runs_per_hour: row.max_runs_per_hour,
        max_runs_per_day: row.max_runs_per_day,
        max_prs_per_day: row.max_prs_per_day,
        external_payload_confirmed,
        unrestricted_tools_confirmed,
        external_payload_confirmed_at_ms: external_payload_confirmed
            .then_some(row.external_payload_confirmed_at)
            .flatten()
            .map(epoch_ms),
        unrestricted_tools_confirmed_at_ms: unrestricted_tools_confirmed
            .then_some(row.unrestricted_tools_confirmed_at)
            .flatten()
            .map(epoch_ms),
        created_at_ms: epoch_ms(row.created_at),
        updated_at_ms: epoch_ms(row.updated_at),
    }
}

/// Emit thin personal realtime broadcasts to active workspace admins inside the signal channel
/// when assignee disqualification, decline, or withdrawal pauses automation (ADR-0235 D2 · D9).
async fn emit_webhook_pause_notifications_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    notices: &[PausedWebhookNotice],
) -> Result<(), momo_db::DbError> {
    let ts = chrono::Utc::now().timestamp_millis();
    for notice in notices {
        for &admin_id in &notice.admin_member_ids {
            let channel = read_state_channel(admin_id);
            let data = serde_json::json!({
                "type": WEBHOOK_AUTOMATION_PAUSED_EVENT,
                "v": 1,
                "ts": ts,
                "payload": {
                    "workspace_id": workspace_id.to_string(),
                    "installation_id": notice.installation_id.to_string(),
                    "channel_id": notice.channel_id.to_string(),
                    "reason": notice.reason.as_db_label(),
                    "affected_member_id": notice.affected_member_id.to_string(),
                },
            });
            let envelope = BroadcastPayload {
                idempotency_key: Some(format!(
                    "{channel}:webhook_automation_paused:{}:{}:{}:{ts}",
                    notice.installation_id,
                    notice.reason.as_db_label(),
                    admin_id,
                )),
                channel,
                data,
                version: None,
            };
            let payload = serde_json::to_value(envelope)
                .expect("webhook automation paused broadcast serializes");
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::Broadcast,
                "publish",
                &payload,
                Some(admin_id),
            )
            .await?;
        }
    }
    Ok(())
}

/// Called inside membership/status/role mutation transactions after a human leaves a channel,
/// leaves or is removed from the workspace, is suspended, or becomes a guest (ADR-0235 D2 · D9).
pub(crate) async fn pause_webhooks_and_notify_admins_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    channel_id: Option<Uuid>,
    affected_member_id: Uuid,
    reason: AssigneePauseReason,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<(), momo_db::DbError> {
    let notices = pause_webhooks_for_ineligible_member_in_tx(
        conn,
        workspace_id,
        channel_id,
        affected_member_id,
        reason,
        actor_member_id,
        via_token_id,
    )
    .await?;
    emit_webhook_pause_notifications_in_tx(conn, workspace_id, &notices).await
}

/// The workspace owner/admin gate every operation in this file takes, run inside
/// the caller's transaction so a role change cannot land between the check and
/// the write.
async fn authorize(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    let role = active_workspace_role(conn, workspace_id, member_id).await?;
    Ok(match role {
        Some(role) if role.is_admin() => Ok(()),
        _ => Err(ApiError::forbidden("human workspace admin required")),
    })
}

/// The two headers a one-time credential response must carry. The server keeps
/// no copy of the value; a cached response would be the copy it refused to keep.
///
/// `pub(crate)` since ADR-0186 D4: the approval decision route answers with a
/// one-time invite link (부록 C `result.secretOnce`) and inherits this
/// discipline rather than writing a second pair of header inserts — 「기존
/// `routes/webhooks.rs` 규율 승계」. One writer means a rotation of the policy
/// (a third header, a different directive) cannot land on one surface only.
pub(crate) fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<WebhookInstallationListResponse>, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<Vec<InstallationRow>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                // R79 · R19: only addresses on channels this caller may manage.
                Ok(Ok(list_installations_visible_to(
                    conn,
                    workspace_id,
                    member_id,
                )
                .await?))
            })
        })
        .await;

    let rows = settle_db("webhooks.list", outcome)?;
    Ok(Json(WebhookInstallationListResponse {
        installations: rows.into_iter().map(installation_dto).collect(),
    }))
}

pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateWebhookRequest>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    // Shape first, outside the transaction: a malformed channel id, an unknown
    // mode or an over-long label is a 400 and never reaches a lock.
    let channel_id = path_uuid(&request.channel_id, "invalid channelId")?;
    let mode = WebhookMode::parse(&request.mode).ok_or_else(|| {
        ApiError::bad_request("mode must be native, slack_compatible, or raw_json")
    })?;
    let label = normalized_label(request.label.as_deref())
        .ok_or_else(|| ApiError::bad_request("label must contain 1...80 printable characters"))?;

    // The credential is minted here, before the transaction, so the row and the
    // response are provably built from ONE value: a second `random_reference()`
    // inside the closure would be a second secret, and the one the caller was
    // shown would be the one that does not work.
    let (secret_ref, slack_token) = if mode.is_url_token_mode() {
        (None, Some(momo_webhook::slack_token(workspace_id)))
    } else {
        (Some(momo_webhook::random_reference()), None)
    };
    let token_hash = slack_token.as_deref().map(momo_webhook::token_hash);

    let created = {
        let secret_ref = secret_ref.clone();
        let token_hash = token_hash.clone();
        let label = label.clone();
        let outcome: DbRejectable<momo_webhook::CreatedInstallation> =
            agent_tenant_tx(&state.pool, workspace_id, move |conn| {
                Box::pin(async move {
                    if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                        return Ok(Err(rejection));
                    }
                    // R79: the role gate above (403), then the target channel in
                    // the same transaction. A DM, an archived or foreign channel
                    // and a private channel the caller is not in share one 404.
                    // #7134: the channel row stays shared-locked until commit, so
                    // an archive lands wholly before this check or after the write.
                    if !momo_webhook::installations::channel_accepts_new_installation_by(
                        conn,
                        workspace_id,
                        channel_id,
                        member_id,
                    )
                    .await?
                    {
                        return Ok(Err(ApiError::not_found("active channel not found")));
                    }
                    let created = create_installation(
                        conn,
                        workspace_id,
                        NewInstallation {
                            channel_id,
                            mode,
                            label: &label,
                            secret_ref: secret_ref.as_deref(),
                            token_hash: token_hash.as_deref(),
                            actor_member_id: member_id,
                            via_token_id: via_token,
                        },
                    )
                    .await?;
                    Ok(Ok(created))
                })
            })
            .await;
        settle_db("webhooks.create", outcome)?
    };

    let body = secret_response(
        &state.webhook.ingress_master_key,
        workspace_id,
        installation_dto(created.installation),
        created.key_id,
        mode,
        secret_ref.as_deref(),
        slack_token.as_deref(),
        None,
    );
    Ok(no_store((StatusCode::CREATED, Json(body)).into_response()))
}

pub async fn rotate(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, installation)): Path<(String, String)>,
    Json(request): Json<RotateWebhookRequest>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let installation_id = path_uuid(&installation, "invalid installation id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let overlap_seconds = validated_overlap_seconds(request.overlap_seconds).ok_or_else(|| {
        ApiError::bad_request(format!(
            "overlapSeconds must be between 0 and {}",
            momo_webhook::MAX_ROTATION_OVERLAP_SECONDS
        ))
    })?;

    // Both credential shapes are minted up front for the same reason as create;
    // only the one matching the installation's mode is used or revealed.
    let new_secret_ref = momo_webhook::random_reference();
    let new_slack_token = momo_webhook::slack_token(workspace_id);

    let outcome: DbRejectable<(InstallationRow, Uuid, WebhookMode)> = {
        let new_secret_ref = new_secret_ref.clone();
        let new_slack_token = new_slack_token.clone();
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(row) =
                    load_installation_for_update(conn, workspace_id, installation_id).await?
                else {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                };
                // R79 · R19, before the revoked 409 so that answer cannot tell an
                // outside admin the address exists: same 404 as a missing one.
                if !channel_accepts_installation_by(conn, workspace_id, row.channel_id, member_id)
                    .await?
                {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                }
                let Some(mode) = WebhookMode::parse(&row.mode)
                    .filter(|_| row.is_active() && row.ingress_status != IngressStatus::Revoked)
                else {
                    // A revoked installation is a 409, not a 404: it exists, and
                    // saying so is what tells the panel to stop offering rotate.
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "webhook installation is revoked",
                    )));
                };
                let (secret_ref, token_hash) = if mode.is_url_token_mode() {
                    (None, Some(momo_webhook::token_hash(&new_slack_token)))
                } else {
                    (Some(new_secret_ref.as_str()), None)
                };
                let key_id = rotate_installation_secret(
                    conn,
                    workspace_id,
                    installation_id,
                    mode,
                    secret_ref,
                    token_hash.as_deref(),
                    overlap_seconds,
                    member_id,
                    via_token,
                )
                .await?;
                Ok(Ok((row, key_id, mode)))
            })
        })
        .await
    };

    let (row, key_id, mode) = settle_db("webhooks.rotate", outcome)?;
    let body = secret_response(
        &state.webhook.ingress_master_key,
        workspace_id,
        installation_dto(row),
        key_id,
        mode,
        matches!(mode, WebhookMode::Native).then_some(new_secret_ref.as_str()),
        mode.is_url_token_mode().then_some(new_slack_token.as_str()),
        Some(overlap_seconds),
    );
    Ok(no_store(Json(body).into_response()))
}

pub async fn revoke(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, installation)): Path<(String, String)>,
) -> Result<Json<WebhookRevokeResponse>, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let installation_id = path_uuid(&installation, "invalid installation id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<InstallationRow> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(row) =
                    load_installation_for_update(conn, workspace_id, installation_id).await?
                else {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                };
                // R79 · R19, before the already-revoked 200 (which echoes the row).
                let reachable =
                    channel_accepts_installation_by(conn, workspace_id, row.channel_id, member_id)
                        .await?;
                if !reachable {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                }
                // Already revoked: answer the existing state rather than write a
                // second audit line for an action nobody performed. Swift does
                // the same, and it is what makes DELETE safely repeatable.
                if !row.is_active() {
                    return Ok(Ok(row));
                }
                Ok(Ok(revoke_installation(
                    conn,
                    workspace_id,
                    &row,
                    member_id,
                    via_token,
                )
                .await?))
            })
        })
        .await;

    let row = settle_db("webhooks.revoke", outcome)?;
    Ok(Json(WebhookRevokeResponse {
        installation: installation_dto(row),
        revoked: true,
    }))
}

fn requires_eligible_assignee(
    next_automation_paused: bool,
    next_assigned_agent: Option<Uuid>,
    next_automation_stage: AutomationStage,
) -> bool {
    !next_automation_paused
        && next_assigned_agent.is_some()
        && next_automation_stage != AutomationStage::NotifyOnly
}

/// #7987 (끊기 점검, #7675): ingress keeps `switches_on = false`, so saving an execution
/// stage (`open_work` / `pull_request`) or resuming `automation_paused` would accept settings
/// that never start a run. Refuse both while keeping receive and `notify_only` settings writable.
fn check_webhook_automation_change_allowed(
    current_stage: AutomationStage,
    requested_stage: Option<AutomationStage>,
    target_agent: Option<Option<Uuid>>,
    next_stage: AutomationStage,
    requested_automation_paused: Option<bool>,
) -> Result<(), ApiError> {
    if requested_automation_paused == Some(false) {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            WEBHOOK_AUTOMATION_UNAVAILABLE_CODE,
            "incoming webhook automatic execution is unavailable; resuming automation is not permitted",
        ));
    }
    let requests_execution_stage =
        requested_stage.is_some_and(|stage| stage != AutomationStage::NotifyOnly);
    let assigns_into_execution_stage =
        target_agent.is_some() && next_stage != AutomationStage::NotifyOnly;
    let raises_to_execution_stage =
        next_stage != AutomationStage::NotifyOnly && next_stage.rank() > current_stage.rank();
    if requests_execution_stage || assigns_into_execution_stage || raises_to_execution_stage {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            WEBHOOK_AUTOMATION_UNAVAILABLE_CODE,
            "incoming webhook automatic execution is unavailable; only notify_only stage is permitted",
        ));
    }
    Ok(())
}

pub async fn update(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, installation)): Path<(String, String)>,
    Json(request): Json<UpdateWebhookRequest>,
) -> Result<Json<WebhookUpdateResponse>, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let installation_id = path_uuid(&installation, "invalid installation id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let target_status = match request.ingress_status.as_deref() {
        Some("active") => Some(IngressStatus::Active),
        Some("paused") => Some(IngressStatus::Paused),
        Some(_) => {
            return Err(ApiError::bad_request(
                "ingressStatus must be active or paused",
            ))
        }
        None => None,
    };
    let target_auto = request.automation_paused;
    let target_agent = match request.assigned_agent_id {
        None => None,
        Some(None) => Some(None),
        Some(Some(raw)) => Some(Some(path_uuid(&raw, "invalid assignedAgentId")?)),
    };
    let target_type = match request.signal_type.as_deref() {
        None => None,
        Some(raw) => Some(SignalType::parse(raw).ok_or_else(|| {
            ApiError::bad_request("signalType must be feedback, support, alert, or other")
        })?),
    };
    let target_severity = match request.signal_severity.as_deref() {
        None => None,
        Some(raw) => Some(SignalSeverity::parse(raw).ok_or_else(|| {
            ApiError::bad_request("signalSeverity must be info, normal, or urgent")
        })?),
    };
    let target_path = match request.group_key_path {
        None => None,
        Some(None) => Some(None),
        Some(Some(raw)) => {
            Some(Some(validated_group_key_path(&raw).ok_or_else(|| {
                ApiError::bad_request("invalid groupKeyPath")
            })?))
        }
    };
    let target_stage = match request.automation_stage.as_deref() {
        None => None,
        Some(raw) => {
            let parsed = AutomationStage::parse(raw).ok_or_else(|| {
                ApiError::bad_request(
                    "automationStage must be notify_only, open_work, or pull_request",
                )
            })?;
            Some(parsed)
        }
    };
    let target_assignee = match request.assignee_member_id {
        None => None,
        Some(None) => Some(None),
        Some(Some(raw)) => Some(Some(path_uuid(&raw, "invalid assigneeMemberId")?)),
    };
    let target_pr_deny_paths = match request.pr_deny_paths {
        None => None,
        Some(None) => Some(Vec::new()),
        Some(Some(raw)) => Some(
            validated_pr_deny_paths(&raw)
                .ok_or_else(|| ApiError::bad_request("invalid prDenyPaths"))?,
        ),
    };
    let target_max_runs_per_hour = match request.max_runs_per_hour {
        None => None,
        Some(None) => Some(SIGNAL_RUNS_PER_ADDRESS_HOURLY as i32),
        Some(Some(raw)) => Some(validated_max_runs_per_hour(raw).ok_or_else(|| {
            ApiError::coded(
                StatusCode::BAD_REQUEST,
                "invalid_signal_limits",
                format!("maxRunsPerHour must be between 1 and {SIGNAL_RUNS_PER_ADDRESS_HOURLY}"),
            )
        })?),
    };
    let target_max_runs_per_day = match request.max_runs_per_day {
        None => None,
        Some(None) => Some(SIGNAL_RUNS_PER_ADDRESS_DAILY as i32),
        Some(Some(raw)) => Some(validated_max_runs_per_day(raw).ok_or_else(|| {
            ApiError::coded(
                StatusCode::BAD_REQUEST,
                "invalid_signal_limits",
                format!("maxRunsPerDay must be between 1 and {SIGNAL_RUNS_PER_ADDRESS_DAILY}"),
            )
        })?),
    };
    let target_max_prs_per_day = match request.max_prs_per_day {
        None => None,
        Some(None) => Some(SIGNAL_PRS_PER_ADDRESS_DAILY as i32),
        Some(Some(raw)) => Some(validated_max_prs_per_day(raw).ok_or_else(|| {
            ApiError::coded(
                StatusCode::BAD_REQUEST,
                "invalid_signal_limits",
                format!("maxPrsPerDay must be between 1 and {SIGNAL_PRS_PER_ADDRESS_DAILY}"),
            )
        })?),
    };
    let target_ext_confirm = request.confirm_external_payload;
    let target_tools_confirm = request.confirm_unrestricted_tools;
    if target_status.is_none()
        && target_auto.is_none()
        && target_agent.is_none()
        && target_type.is_none()
        && target_severity.is_none()
        && target_path.is_none()
        && target_stage.is_none()
        && target_assignee.is_none()
        && target_pr_deny_paths.is_none()
        && target_max_runs_per_hour.is_none()
        && target_max_runs_per_day.is_none()
        && target_max_prs_per_day.is_none()
        && target_ext_confirm.is_none()
        && target_tools_confirm.is_none()
    {
        return Err(ApiError::bad_request(
            "at least one setting must be provided",
        ));
    }

    let outcome: DbRejectable<InstallationRow> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(row) =
                    load_installation_for_update(conn, workspace_id, installation_id).await?
                else {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                };
                if !channel_accepts_installation_by(conn, workspace_id, row.channel_id, member_id)
                    .await?
                {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                }
                if !row.is_active() || row.ingress_status == IngressStatus::Revoked {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "webhook installation is revoked",
                    )));
                }
                if let Some(Some(agent_id)) = target_agent {
                    if !agent_eligible_for_webhook_channel(
                        conn,
                        workspace_id,
                        row.channel_id,
                        agent_id,
                    )
                    .await?
                    {
                        return Ok(Err(ApiError::coded(
                            StatusCode::BAD_REQUEST,
                            "invalid_assigned_agent",
                            "assigned agent is not eligible for this channel",
                        )));
                    }
                }
                if let Some(Some(assignee_id)) = target_assignee {
                    if !human_eligible_for_webhook_channel(
                        conn,
                        workspace_id,
                        row.channel_id,
                        assignee_id,
                    )
                    .await?
                    {
                        return Ok(Err(ApiError::coded(
                            StatusCode::BAD_REQUEST,
                            "invalid_assignee_person",
                            "assignee person must be an active non-guest member of this channel",
                        )));
                    }
                }
                let next_status = target_status.unwrap_or(row.ingress_status);
                let next_auto = target_auto.unwrap_or(row.automation_paused);
                let next_agent = target_agent.unwrap_or(row.assigned_agent_id);
                let next_type = target_type.unwrap_or(row.signal_type);
                let next_severity = target_severity.unwrap_or(row.signal_severity);
                let next_path = target_path.unwrap_or_else(|| row.group_key_path.clone());
                let next_stage = match target_stage {
                    Some(stage) => stage,
                    None if target_agent.is_some() => default_automation_stage(next_agent),
                    None => row.automation_stage,
                };
                if let Err(rejection) = check_webhook_automation_change_allowed(
                    row.automation_stage,
                    target_stage,
                    target_agent,
                    next_stage,
                    target_auto,
                ) {
                    return Ok(Err(rejection));
                }
                let assigned_agent_changed = next_agent != row.assigned_agent_id;
                let needs_default_resolution = target_assignee == Some(None)
                    || (target_assignee.is_none()
                        && assigned_agent_changed
                        && next_agent.is_some()
                        && row.pending_assignee_member_id.is_none()
                        && (row.assignee_member_id == Some(row.created_by)
                            || row.assignee_member_id.is_none()));
                let eligible_agent_owner = if needs_default_resolution {
                    if let Some(agent_id) = next_agent {
                        match load_agent_owner_human_id(conn, workspace_id, agent_id).await? {
                            Some(owner_id)
                                if human_eligible_for_webhook_channel(
                                    conn,
                                    workspace_id,
                                    row.channel_id,
                                    owner_id,
                                )
                                .await? =>
                            {
                                Some(owner_id)
                            }
                            _ => None,
                        }
                    } else {
                        None
                    }
                } else {
                    None
                };
                let creator_eligible = if target_assignee == Some(None) {
                    human_eligible_for_webhook_channel(
                        conn,
                        workspace_id,
                        row.channel_id,
                        row.created_by,
                    )
                    .await?
                } else {
                    true
                };
                let assignee_plan = resolve_assignee_update(AssigneePlanInput {
                    created_by: row.created_by,
                    actor_member_id: member_id,
                    current_assignee: row.assignee_member_id,
                    current_pending: row.pending_assignee_member_id,
                    requested_assignee: target_assignee,
                    assigned_agent_changed,
                    next_agent_present: next_agent.is_some(),
                    eligible_agent_owner,
                    creator_eligible,
                });
                if requires_eligible_assignee(next_auto, next_agent, next_stage) {
                    let assignee_ok = match assignee_plan.assignee_member_id {
                        Some(aid) => {
                            human_eligible_for_webhook_channel(
                                conn,
                                workspace_id,
                                row.channel_id,
                                aid,
                            )
                            .await?
                        }
                        None => false,
                    };
                    if !assignee_ok {
                        return Ok(Err(ApiError::coded(
                            StatusCode::BAD_REQUEST,
                            "assignee_person_required",
                            "an eligible accepted assignee person is required for active automation",
                        )));
                    }
                }
                let now = chrono::Utc::now();
                let next_assignee = assignee_plan.assignee_member_id;
                let next_accepted_at = match next_assignee {
                    None => None,
                    Some(_) if assignee_plan.accepted_now => Some(now),
                    Some(_) => row.assignee_accepted_at.or(Some(now)),
                };
                let next_pending = assignee_plan.pending_assignee_member_id;
                let next_nominated_at = match next_pending {
                    None => None,
                    Some(_) if assignee_plan.nominated_now => Some(now),
                    Some(_) => row.pending_assignee_nominated_at.or(Some(now)),
                };
                let next_nominated_by = match next_pending {
                    None => None,
                    Some(_) if assignee_plan.nominated_now => Some(member_id),
                    Some(_) => row.pending_assignee_nominated_by.or(Some(member_id)),
                };
                let next_pr_deny_paths =
                    target_pr_deny_paths.unwrap_or_else(|| row.pr_deny_paths.clone());
                let next_max_runs_per_hour =
                    target_max_runs_per_hour.unwrap_or(row.max_runs_per_hour);
                let next_max_runs_per_day =
                    target_max_runs_per_day.unwrap_or(row.max_runs_per_day);
                let next_max_prs_per_day =
                    target_max_prs_per_day.unwrap_or(row.max_prs_per_day);
                let (next_ext_confirm, next_tools_confirm) = if next_agent.is_none() {
                    if target_ext_confirm == Some(true) || target_tools_confirm == Some(true) {
                        return Ok(Err(ApiError::coded(
                            StatusCode::BAD_REQUEST,
                            "execution_site_confirmation_requires_agent",
                            "execution site confirmation requires an assigned agent",
                        )));
                    }
                    (false, false)
                } else {
                    let base_ext = if assigned_agent_changed {
                        false
                    } else {
                        row.external_payload_confirmed()
                    };
                    let base_tools = if assigned_agent_changed {
                        false
                    } else {
                        row.unrestricted_tools_confirmed()
                    };
                    (
                        target_ext_confirm.unwrap_or(base_ext),
                        target_tools_confirm.unwrap_or(base_tools),
                    )
                };
                if next_status == row.ingress_status
                    && next_auto == row.automation_paused
                    && next_agent == row.assigned_agent_id
                    && next_type == row.signal_type
                    && next_severity == row.signal_severity
                    && next_path == row.group_key_path
                    && next_stage == row.automation_stage
                    && next_assignee == row.assignee_member_id
                    && next_pending == row.pending_assignee_member_id
                    && next_pr_deny_paths == row.pr_deny_paths
                    && next_max_runs_per_hour == row.max_runs_per_hour
                    && next_max_runs_per_day == row.max_runs_per_day
                    && next_max_prs_per_day == row.max_prs_per_day
                    && next_ext_confirm == row.external_payload_confirmed()
                    && next_tools_confirm == row.unrestricted_tools_confirmed()
                {
                    return Ok(Ok(row));
                }
                let updated = update_installation_settings(
                    conn,
                    workspace_id,
                    &row,
                    &InstallationSettingsUpdate {
                        ingress_status: next_status,
                        automation_paused: next_auto,
                        assigned_agent_id: next_agent,
                        signal_type: next_type,
                        signal_severity: next_severity,
                        group_key_path: next_path.as_deref(),
                        automation_stage: next_stage,
                        assignee_member_id: next_assignee,
                        assignee_accepted_at: next_accepted_at,
                        pending_assignee_member_id: next_pending,
                        pending_assignee_nominated_at: next_nominated_at,
                        pending_assignee_nominated_by: next_nominated_by,
                        pr_deny_paths: &next_pr_deny_paths,
                        max_runs_per_hour: next_max_runs_per_hour,
                        max_runs_per_day: next_max_runs_per_day,
                        max_prs_per_day: next_max_prs_per_day,
                        external_payload_confirmed: next_ext_confirm,
                        unrestricted_tools_confirmed: next_tools_confirm,
                    },
                    member_id,
                    via_token,
                )
                .await?;
                if next_agent != row.assigned_agent_id
                    || next_stage.rank() > row.automation_stage.rank()
                {
                    send_message_in_tx(
                        conn,
                        workspace_id,
                        NewMessage {
                            channel_id: row.channel_id,
                            author_member_id: member_id,
                            message_type: MessageType::System,
                            body: None,
                            props: serde_json::json!({
                                "kind": WEBHOOK_SETTINGS_NOTICE_KIND,
                                "installation_id": row.id.to_string(),
                                "actor_member_id": member_id.to_string(),
                                "from_assigned_agent_id": row.assigned_agent_id.map(|id| id.to_string()),
                                "to_assigned_agent_id": next_agent.map(|id| id.to_string()),
                                "from_automation_stage": row.automation_stage.as_db_label(),
                                "to_automation_stage": next_stage.as_db_label(),
                            }),
                            root_id: None,
                            reply_to_id: None,
                            client_msg_id: None,
                            run_id: None,
                            hlc_ts: None,
                            hlc_count: None,
                        },
                    )
                    .await?;
                }
                Ok(Ok(updated))
            })
        })
        .await;

    let row = settle_db("webhooks.update", outcome)?;
    Ok(Json(WebhookUpdateResponse {
        installation: installation_dto(row),
    }))
}

/// `POST /v1/workspaces/{ws}/webhooks/{installation}/assignee-decision` (#7760, ADR-0235 D2 · D9,
/// ADR-0229 R81): nominated or assigned person accepts, declines, or withdraws for themselves.
/// Admin proxy acceptance is always refused (`403 assignee_self_decision_required`).
pub async fn decide_assignee(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, installation)): Path<(String, String)>,
    Json(request): Json<WebhookAssigneeDecisionRequest>,
) -> Result<Json<WebhookAssigneeDecisionResponse>, ApiError> {
    require_human(&principal, "human app session required")?;
    if full.is_none() {
        return Err(ApiError::forbidden("human app session required"));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let installation_id = path_uuid(&installation, "invalid installation id")?;
    let decision = AssigneeDecision::parse(&request.decision)
        .ok_or_else(|| ApiError::bad_request("decision must be accept, decline, or withdraw"))?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<InstallationRow> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(row) =
                    load_installation_for_update(conn, workspace_id, installation_id).await?
                else {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                };
                let is_self_subject = row.pending_assignee_member_id == Some(member_id)
                    || row.assignee_member_id == Some(member_id);
                if !is_self_subject
                    && !channel_accepts_installation_by(
                        conn,
                        workspace_id,
                        row.channel_id,
                        member_id,
                    )
                    .await?
                {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                }
                if let Err(AssigneeDecisionError::NotTargetMember) = check_assignee_decision_actor(
                    decision,
                    member_id,
                    row.assignee_member_id,
                    row.pending_assignee_member_id,
                ) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::FORBIDDEN,
                        "assignee_self_decision_required",
                        "only the nominated or assigned member may make this decision",
                    )));
                }
                if !row.is_active() || row.ingress_status == IngressStatus::Revoked {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "webhook installation is revoked",
                    )));
                }
                if decision == AssigneeDecision::Accept
                    && !human_eligible_for_webhook_channel(
                        conn,
                        workspace_id,
                        row.channel_id,
                        member_id,
                    )
                    .await?
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::FORBIDDEN,
                        "assignee_not_eligible",
                        "assignee person must be an active non-guest member of the signal channel",
                    )));
                }
                let applied = apply_assignee_decision_in_tx(
                    conn,
                    workspace_id,
                    &row,
                    decision,
                    member_id,
                    via_token,
                )
                .await?;
                if let Some(notice) = applied.pause_notice {
                    emit_webhook_pause_notifications_in_tx(conn, workspace_id, &[notice]).await?;
                }
                Ok(Ok(applied.installation))
            })
        })
        .await;

    let row = settle_db("webhooks.decide_assignee", outcome)?;
    Ok(Json(WebhookAssigneeDecisionResponse {
        installation_id: row.id.to_string(),
        channel_id: row.channel_id.to_string(),
        decision: decision.as_db_label().to_string(),
        assignee_member_id: row.assignee_member_id.map(|id| id.to_string()),
        assignee_accepted_at_ms: row.assignee_accepted_at.map(epoch_ms),
        pending_assignee_member_id: row.pending_assignee_member_id.map(|id| id.to_string()),
        pending_assignee_nominated_at_ms: row.pending_assignee_nominated_at.map(epoch_ms),
        automation_paused: row.automation_paused,
    }))
}

fn receipt_dto(row: IngressLogRow) -> WebhookReceiptDto {
    WebhookReceiptDto {
        received_at_ms: epoch_ms(row.received_at),
        outcome: row.outcome.as_db_label().to_string(),
        body_bytes: row.body_bytes,
        redacted_count: row.redacted_count,
        signal_id: row.signal_id.map(|id| id.to_string()),
    }
}

/// `GET /v1/workspaces/{ws}/webhooks/{installation}/receipts` (#7740, ADR-0115 증보 1 · ADR-0235 D2 · D10).
/// Newest 50 receive-log rows (accepted + post-auth rejections), five metadata fields only.
pub async fn list_receipts(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, installation)): Path<(String, String)>,
) -> Result<Json<WebhookReceiptListResponse>, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let installation_id = path_uuid(&installation, "invalid installation id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<Vec<IngressLogRow>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(channel_id) =
                    load_installation_channel_id(conn, workspace_id, installation_id).await?
                else {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                };
                let receipt_channel_visible =
                    channel_accepts_installation_by(conn, workspace_id, channel_id, member_id)
                        .await?;
                if !receipt_channel_visible {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                }
                Ok(Ok(list_ingress_logs(
                    conn,
                    workspace_id,
                    installation_id,
                    RECEIPT_LOG_LIMIT,
                )
                .await?))
            })
        })
        .await;

    let rows = settle_db("webhooks.list_receipts", outcome)?;
    Ok(Json(WebhookReceiptListResponse {
        receipts: rows.into_iter().map(receipt_dto).collect(),
    }))
}

fn webhook_request_example(
    workspace_id: Uuid,
    installation_id: Uuid,
    mode: WebhookMode,
) -> WebhookRequestExampleDto {
    let mut headers = std::collections::BTreeMap::new();
    headers.insert("Content-Type".into(), "application/json".into());
    match mode {
        WebhookMode::Native => {
            for (k, v) in [
                ("X-Momo-Signature-Version", SIGNATURE_VERSION),
                ("X-Momo-Key-Id", "<key-id>"),
                ("X-Momo-Timestamp", "<unix-timestamp>"),
                ("X-Momo-Delivery-Id", "<delivery-id>"),
                ("X-Momo-Signature", "<hmac-sha256-hex>"),
            ] {
                headers.insert(k.into(), v.into());
            }
            WebhookRequestExampleDto {
                method: "POST",
                path: receive_url(workspace_id, installation_id, None),
                headers,
                body: serde_json::json!({"text": "Test signal from oort", "event_type": "test"}),
            }
        }
        WebhookMode::SlackCompatible => WebhookRequestExampleDto {
            method: "POST",
            path: "/hooks/<webhook-token>".into(),
            headers,
            body: serde_json::json!({"text": "Test signal from oort"}),
        },
        WebhookMode::RawJson => WebhookRequestExampleDto {
            method: "POST",
            path: "/hooks/<webhook-token>".into(),
            headers,
            body: serde_json::json!({"event": "test", "message": "Test signal from oort"}),
        },
    }
}

/// `POST /v1/workspaces/{ws}/webhooks/{installation}/test` (#7754, ADR-0115 증보 1 · ADR-0235 D10).
/// Posts one server-marked test signal to the bound channel and logs `outcome = test`; 0 runs/work/PRs.
pub async fn send_test(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, installation)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let installation_id = path_uuid(&installation, "invalid installation id")?;
    let member_id = principal.member_id;
    let signal_runtime = crate::routes::webhook_ingress::SignalDispatchRuntime::from_state(&state);

    let outcome: DbRejectable<WebhookTestResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(row) =
                    load_installation_for_update(conn, workspace_id, installation_id).await?
                else {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                };
                if !momo_webhook::installations::channel_accepts_new_installation_by(
                    conn,
                    workspace_id,
                    row.channel_id,
                    member_id,
                )
                .await?
                {
                    return Ok(Err(ApiError::not_found("webhook installation not found")));
                }
                let gate_state = AddressGateState {
                    ingress_status: row.ingress_status,
                    automation_paused: row.automation_paused,
                    assigned_agent_id: row.assigned_agent_id,
                    automation_stage: row.automation_stage,
                };
                if !row.is_active() || row.ingress_status == IngressStatus::Revoked {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "webhook installation is revoked",
                    )));
                }
                if ingress_gate_for_signal(&gate_state, true) == IngressGate::Reject {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "webhook installation is paused",
                    )));
                }
                let Some(mode) = WebhookMode::parse(&row.mode) else {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "webhook installation is revoked",
                    )));
                };
                let example = webhook_request_example(workspace_id, row.id, mode);
                let body_bytes = i32::try_from(
                    serde_json::to_vec(&example.body)
                        .map(|v| v.len())
                        .unwrap_or(0),
                )
                .unwrap_or(i32::MAX);
                let body = format!("[{}] Test signal", sanitize_plain_text(&row.label, 80));
                let sent = send_message_in_tx(
                    conn,
                    workspace_id,
                    NewMessage {
                        channel_id: row.channel_id,
                        author_member_id: row.author_member_id,
                        message_type: MessageType::Text,
                        body: Some(body.clone()),
                        props: serde_json::json!({
                            "source": "external_webhook",
                            "webhook_installation_id": row.id.to_string(),
                            "webhook_mode": mode.as_db_label(),
                            "webhook_label": &row.label,
                            WEBHOOK_TEST_PROPS_KEY: true,
                        }),
                        root_id: None,
                        reply_to_id: None,
                        client_msg_id: None,
                        run_id: None,
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await?;
                crate::routes::webhook_ingress::signal_run_for_signal_in_tx(
                    conn,
                    SignalAddress {
                        workspace_id,
                        address_id: row.id,
                        channel_id: row.channel_id,
                    },
                    crate::routes::webhook_ingress::SignalMessageContext {
                        signal_id: Uuid::new_v4(),
                        message_id: sent.message.id,
                        message_seq: sent.message.seq,
                        author_member_id: row.author_member_id,
                        body: &body,
                        hlc_ts: sent.message.hlc_ts,
                        group_key: "test",
                        self_reentry: false,
                    },
                    &gate_state,
                    crate::routes::webhook_ingress::UNANSWERED_CHECKS,
                    &signal_runtime,
                    true,
                )
                .await?;
                insert_ingress_log(
                    conn,
                    workspace_id,
                    NewIngressLog {
                        installation_id: row.id,
                        outcome: ReceiptOutcome::Test,
                        body_bytes,
                        redacted_count: 0,
                        signal_id: None,
                    },
                )
                .await?;
                Ok(Ok(WebhookTestResponse {
                    installation_id: row.id.to_string(),
                    channel_id: row.channel_id.to_string(),
                    message_id: sent.message.id.to_string(),
                    seq: sent.message.seq,
                    test: true,
                    request_example: example,
                }))
            })
        })
        .await;

    let body = settle_db("webhooks.send_test", outcome)?;
    Ok((StatusCode::CREATED, Json(body)).into_response())
}

/// `GET /v1/workspaces/{ws}/messages/{id}/webhook-payload` (#6711).
///
/// Returns the redacted raw JSON payload stored for a `raw_json` webhook
/// message. Open ONLY to a signed-in person's full app session who is an active
/// workspace member AND a **current** member (`left_at IS NULL`) of the
/// message's channel (subject to `history_from_seq` and `expires_at > now()`).
/// Absent from agent, developer-token, push-fetch, and push-action route tables.
pub async fn get_raw_payload(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, message)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_human(&principal, WEBHOOK_RAW_PAYLOAD_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(WEBHOOK_RAW_PAYLOAD_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let message_id = path_uuid(&message, "invalid message id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<StoredRawPayload> = momo_db::with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |conn| Box::pin(begin_preview_snapshot(conn)),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden(
                        "active workspace membership required",
                    )));
                }
                let Some(payload) =
                    load_readable_raw_payload_in_tx(conn, workspace_id, message_id, member_id)
                        .await?
                else {
                    return Ok(Err(ApiError::not_found("webhook payload not found")));
                };
                Ok(Ok(payload))
            })
        },
    )
    .await;

    let payload = settle_db("webhooks.get_raw_payload", outcome)?;
    let body = WebhookRawPayloadResponse {
        id: payload.id.to_string(),
        message_id: payload.message_id.to_string(),
        channel_id: payload.channel_id.to_string(),
        installation_id: payload.installation_id.to_string(),
        receipt_id: payload.receipt_id.to_string(),
        payload: payload.payload_json,
        payload_bytes: payload.payload_bytes,
        redacted_count: payload.redacted_count,
        truncated_string_count: payload.truncated_string_count,
        created_at_ms: epoch_ms(payload.created_at),
        expires_at_ms: epoch_ms(payload.expires_at),
    };
    Ok(no_store(Json(body).into_response()))
}

/// Build the one-time reveal for whichever dialect this installation speaks.
///
/// Native mode derives the secret from `WEBHOOK_INGRESS_MASTER_KEY` + the
/// stored reference. Swift's `WebhookRoutes` was handed `config.jwtHMAC` for
/// this (`App.swift:265`) and so was this server until #2066; ADR-0004 증보 4
/// split the derivation root off so a JWT rotation stops invalidating issued
/// webhook secrets. Credentials issued before the split keep verifying because
/// the generator backfills the new key as a copy of the value in use, so
/// **this must read the same key `receive_native` verifies with** — a divergence
/// here mints secrets no delivery can ever satisfy. Slack-compatible mode has no
/// separate secret: the credential IS the URL, which is why `secret` is omitted
/// and `signatureVersion`/`algorithm` are too.
#[allow(clippy::too_many_arguments)]
fn secret_response(
    ingress_master_key: &str,
    workspace_id: Uuid,
    installation: WebhookInstallationDto,
    key_id: Uuid,
    mode: WebhookMode,
    secret_ref: Option<&str>,
    slack_token: Option<&str>,
    overlap_seconds: Option<i64>,
) -> WebhookSecretResponse {
    let installation_id = installation
        .id
        .parse::<Uuid>()
        .unwrap_or(Uuid::from_u128(0));
    match mode {
        WebhookMode::Native => WebhookSecretResponse {
            installation,
            key_id: key_id.to_string(),
            secret: secret_ref
                .map(|reference| momo_webhook::native_secret(ingress_master_key, reference)),
            url: receive_url(workspace_id, installation_id, None),
            signature_version: Some(SIGNATURE_VERSION.to_string()),
            algorithm: Some(ALGORITHM.to_string()),
            overlap_seconds,
        },
        WebhookMode::SlackCompatible | WebhookMode::RawJson => WebhookSecretResponse {
            installation,
            key_id: key_id.to_string(),
            secret: None,
            url: receive_url(workspace_id, installation_id, slack_token),
            signature_version: None,
            algorithm: None,
            overlap_seconds,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// The inbound derivation's master key is the app JWT secret (Swift
    /// `App.swift:265`), so the projection test needs that string and nothing
    /// else — no state, no pool, no runtime.
    const JWT_SECRET: &str = "test-master-key";

    fn dto() -> WebhookInstallationDto {
        WebhookInstallationDto {
            id: Uuid::from_u128(2).to_string(),
            channel_id: Uuid::from_u128(3).to_string(),
            author_member_id: Uuid::from_u128(4).to_string(),
            mode: "native".into(),
            label: "CI".into(),
            status: "active".into(),
            ingress_status: "active".into(),
            automation_paused: false,
            assigned_agent_id: None,
            signal_type: "other".into(),
            signal_severity: "normal".into(),
            group_key_path: None,
            automation_stage: "notify_only".into(),
            created_by: Uuid::from_u128(5).to_string(),
            assignee_member_id: Some(Uuid::from_u128(5).to_string()),
            assignee_accepted_at_ms: Some(1),
            pending_assignee_member_id: None,
            pending_assignee_nominated_at_ms: None,
            pr_deny_paths: vec![],
            effective_pr_deny_paths: momo_webhook::SERVER_FIXED_PR_DENY_PATHS
                .iter()
                .map(|path| (*path).to_string())
                .collect(),
            max_runs_per_hour: 6,
            max_runs_per_day: 30,
            max_prs_per_day: 5,
            external_payload_confirmed: false,
            unrestricted_tools_confirmed: false,
            external_payload_confirmed_at_ms: None,
            unrestricted_tools_confirmed_at_ms: None,
            created_at_ms: 1,
            updated_at_ms: 2,
        }
    }

    /// The list row is the shape a panel renders many of, and the one most
    /// likely to be spread into a log line. It must have no field a credential
    /// could occupy.
    #[test]
    fn a_list_row_has_nowhere_to_put_a_secret() {
        let json: Value = serde_json::to_value(WebhookInstallationListResponse {
            installations: vec![dto()],
        })
        .expect("serialize");
        let row = &json["installations"][0];
        for forbidden in ["secret", "url", "keyId", "secretRef", "tokenHash"] {
            assert!(
                row.get(forbidden).is_none(),
                "the list contract promises no credential material, found {forbidden}: {json}"
            );
        }
        assert_eq!(row["authorMemberId"], Uuid::from_u128(4).to_string());
        assert_eq!(row["ingressStatus"], "active");
        assert_eq!(row["automationPaused"], false);
        assert_eq!(row["createdAtMs"], 1);
    }

    /// Native reveals a secret and a signature contract; Slack-compatible
    /// reveals neither, because the credential is inside the URL. An emitted
    /// `"secret": null` would be a contract change, so the field is *absent*.
    #[test]
    fn the_two_dialects_reveal_different_things() {
        let native = serde_json::to_value(secret_response(
            JWT_SECRET,
            Uuid::from_u128(1),
            dto(),
            Uuid::from_u128(9),
            WebhookMode::Native,
            Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
            None,
            None,
        ))
        .expect("serialize");
        assert_eq!(
            native["secret"],
            "momo_whsec_v1.ZkAKc81cBF2YwDtDQs9byd5Ohj_zUPOMIyEiKA_iyP0",
            "the inbound secret is derived from JWT_HMAC — a Swift-issued credential must still verify"
        );
        assert_eq!(native["signatureVersion"], "v1");
        assert_eq!(native["algorithm"], "HMAC-SHA256");
        assert_eq!(
            native["url"],
            "/v1/webhooks/00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000002"
        );
        assert!(native.get("overlapSeconds").is_none());

        let mut slack_dto = dto();
        slack_dto.mode = "slack_compatible".into();
        let slack = serde_json::to_value(secret_response(
            JWT_SECRET,
            Uuid::from_u128(1),
            slack_dto,
            Uuid::from_u128(9),
            WebhookMode::SlackCompatible,
            None,
            Some("momo_hook_v1.ws.ref"),
            Some(86_400),
        ))
        .expect("serialize");
        assert!(
            slack.get("secret").is_none(),
            "an emitted null is a contract change; the field must be absent: {slack}"
        );
        assert!(slack.get("signatureVersion").is_none());
        assert_eq!(slack["url"], "/hooks/momo_hook_v1.ws.ref");
        assert_eq!(slack["overlapSeconds"], 86_400);

        let mut raw_dto = dto();
        raw_dto.mode = "raw_json".into();
        let raw = serde_json::to_value(secret_response(
            JWT_SECRET,
            Uuid::from_u128(1),
            raw_dto,
            Uuid::from_u128(9),
            WebhookMode::RawJson,
            None,
            Some("momo_hook_v1.ws.rawref"),
            None,
        ))
        .expect("serialize");
        assert!(
            raw.get("secret").is_none(),
            "raw_json uses the URL-secret model like slack_compatible: {raw}"
        );
        assert!(raw.get("signatureVersion").is_none());
        assert!(raw.get("algorithm").is_none());
        assert_eq!(raw["url"], "/hooks/momo_hook_v1.ws.rawref");
    }

    /// Every reveal must be uncacheable. A browser cache holding the one value
    /// the server refuses to hold is the whole failure this header prevents.
    #[test]
    fn a_reveal_is_never_cacheable() {
        let response = no_store((StatusCode::CREATED, "x").into_response());
        assert_eq!(
            response.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        assert_eq!(response.headers().get(header::PRAGMA).unwrap(), "no-cache");
    }

    #[test]
    fn update_request_accepts_signal_settings_and_rejects_multi_agent_or_unknown() {
        let ok: UpdateWebhookRequest = serde_json::from_str(
            r#"{"ingressStatus":"paused","automationPaused":true,"assignedAgentId":null,"signalType":"feedback","signalSeverity":"urgent","groupKeyPath":["ticket","id"],"automationStage":"open_work","prDenyPaths":["infra/**"],"maxRunsPerHour":2,"maxRunsPerDay":10,"maxPrsPerDay":3,"confirmExternalPayload":true,"confirmUnrestrictedTools":false}"#,
        )
        .expect("valid settings");
        assert_eq!(ok.ingress_status.as_deref(), Some("paused"));
        assert_eq!(ok.automation_paused, Some(true));
        assert_eq!(ok.assigned_agent_id, Some(None));
        assert_eq!(ok.signal_type.as_deref(), Some("feedback"));
        assert_eq!(ok.signal_severity.as_deref(), Some("urgent"));
        assert_eq!(
            ok.group_key_path,
            Some(Some(vec!["ticket".into(), "id".into()]))
        );
        assert_eq!(ok.automation_stage.as_deref(), Some("open_work"));
        assert_eq!(ok.pr_deny_paths, Some(Some(vec!["infra/**".into()])));
        assert_eq!(ok.max_runs_per_hour, Some(Some(2)));
        assert_eq!(ok.max_runs_per_day, Some(Some(10)));
        assert_eq!(ok.max_prs_per_day, Some(Some(3)));
        assert_eq!(ok.confirm_external_payload, Some(true));
        assert_eq!(ok.confirm_unrestricted_tools, Some(false));

        let cleared: UpdateWebhookRequest = serde_json::from_str(
            r#"{"prDenyPaths":null,"maxRunsPerHour":null,"maxPrsPerDay":null}"#,
        )
        .expect("null clears");
        assert_eq!(cleared.pr_deny_paths, Some(None));
        assert_eq!(cleared.max_runs_per_hour, Some(None));
        assert_eq!(cleared.max_runs_per_day, None);
        assert_eq!(cleared.max_prs_per_day, Some(None));

        let absent: UpdateWebhookRequest =
            serde_json::from_str(r#"{"signalType":"alert"}"#).expect("partial");
        assert_eq!(absent.assigned_agent_id, None);
        assert_eq!(absent.group_key_path, None);
        assert_eq!(absent.pr_deny_paths, None);
        assert_eq!(absent.max_runs_per_hour, None);
        assert_eq!(absent.max_runs_per_day, None);
        assert_eq!(absent.max_prs_per_day, None);
        assert_eq!(absent.confirm_external_payload, None);
        assert_eq!(absent.confirm_unrestricted_tools, None);

        for bad in [
            r#"{"ingressStatus":"paused","extra":1}"#,
            r#"{"effectivePrDenyPaths":[]}"#,
            r#"{"assignedAgentId":["00000000-0000-0000-0000-000000000001","00000000-0000-0000-0000-000000000002"]}"#,
            r#"{"assignedAgentIds":["00000000-0000-0000-0000-000000000001","00000000-0000-0000-0000-000000000002"]}"#,
            r#"{"confirmExternalPayload":"true"}"#,
            r#"{"confirmUnrestrictedTools":1}"#,
        ] {
            assert!(
                serde_json::from_str::<UpdateWebhookRequest>(bad).is_err(),
                "must reject: {bad}"
            );
        }
    }

    #[test]
    fn receipt_dto_exposes_only_five_metadata_fields_and_zero_body_or_secrets() {
        let allowed = [
            "receivedAtMs",
            "outcome",
            "bodyBytes",
            "redactedCount",
            "signalId",
        ];
        let without_signal = serde_json::to_value(WebhookReceiptListResponse {
            receipts: vec![receipt_dto(IngressLogRow {
                received_at: chrono::DateTime::from_timestamp_millis(1_700_000_000_123).unwrap(),
                outcome: momo_webhook::ReceiptOutcome::Paused,
                body_bytes: 42,
                redacted_count: 0,
                signal_id: None,
            })],
        })
        .expect("serialize");
        let row = without_signal["receipts"][0].as_object().expect("object");
        assert!(row.keys().all(|k| allowed.contains(&k.as_str())), "{row:?}");
        assert_eq!(row.len(), 4);
        assert!(row.get("signalId").is_none());
        for forbidden in ["body", "payload", "headers", "token", "url", "secret"] {
            assert!(row.get(forbidden).is_none(), "forbidden {forbidden}");
        }

        let sig = Uuid::from_u128(0x7740);
        let with_signal = serde_json::to_value(receipt_dto(IngressLogRow {
            received_at: chrono::DateTime::from_timestamp_millis(1_700_000_000_456).unwrap(),
            outcome: momo_webhook::ReceiptOutcome::Accepted,
            body_bytes: 128,
            redacted_count: 2,
            signal_id: Some(sig),
        }))
        .expect("serialize");
        let obj = with_signal.as_object().expect("object");
        assert!(obj.keys().all(|k| allowed.contains(&k.as_str())), "{obj:?}");
        assert_eq!(obj.len(), 5);
        assert_eq!(obj["receivedAtMs"], 1_700_000_000_456_i64);
        assert_eq!(obj["outcome"], "accepted");
        assert_eq!(obj["bodyBytes"], 128);
        assert_eq!(obj["redactedCount"], 2);
        assert_eq!(obj["signalId"], sig.to_string());
    }

    #[test]
    fn secret_response_debug_never_prints_credentials_in_logs() {
        let (ws, key) = (Uuid::from_u128(1), Uuid::from_u128(9));
        let cases = [
            (WebhookMode::Native, Some("sample-ref"), None),
            (WebhookMode::SlackCompatible, None, Some("momo_hook_v1.w.s")),
            (WebhookMode::RawJson, None, Some("momo_hook_v1.w.r")),
        ];
        for (mode, sref, tok) in cases {
            let resp = secret_response(JWT_SECRET, ws, dto(), key, mode, sref, tok, Some(86_400));
            let dbg = format!("{resp:?}");
            let shown = resp.secret.as_deref().unwrap_or(resp.url.as_str());
            assert!(!dbg.contains(shown) && dbg.contains("<redacted>"));
        }
    }

    #[test]
    fn request_example_matches_each_dialect_and_contains_no_credentials() {
        let (ws, inst) = (Uuid::from_u128(1), Uuid::from_u128(2));
        for mode in [
            WebhookMode::Native,
            WebhookMode::SlackCompatible,
            WebhookMode::RawJson,
        ] {
            let ex = webhook_request_example(ws, inst, mode);
            let bytes = serde_json::to_vec(&ex.body).unwrap();
            let raw = serde_json::to_string(&ex).unwrap();
            assert_eq!(ex.method, "POST");
            assert!(!raw.contains("momo_whsec_v1") && !raw.contains("momo_hook_v1"));
            match mode {
                WebhookMode::Native => {
                    assert_eq!(ex.path, receive_url(ws, inst, None));
                    assert!(ex.headers.contains_key("X-Momo-Signature"));
                    assert!(momo_webhook::parse_native(&bytes).is_ok());
                }
                WebhookMode::SlackCompatible => {
                    assert_eq!(ex.path, "/hooks/<webhook-token>");
                    assert!(momo_webhook::parse_slack_compatible(&bytes).is_ok());
                }
                WebhookMode::RawJson => {
                    assert_eq!(ex.path, "/hooks/<webhook-token>");
                    assert!(momo_webhook::parse_raw_json(&bytes, "t").is_ok());
                }
            }
        }
    }

    #[test]
    fn assignee_update_and_decision_requests_refuse_multi_person_and_proxy_fields() {
        let u1 = Uuid::from_u128(1).to_string();
        let u2 = Uuid::from_u128(2).to_string();
        for bad_update in [
            serde_json::json!({"assigneeMemberId": [u1, u2]}),
            serde_json::json!({"assigneeMemberIds": [u1]}),
            serde_json::json!({"pendingAssigneeMemberId": u1}),
        ] {
            assert!(
                serde_json::from_value::<UpdateWebhookRequest>(bad_update.clone()).is_err(),
                "must reject {bad_update}"
            );
        }
        let parsed: UpdateWebhookRequest =
            serde_json::from_value(serde_json::json!({"assigneeMemberId": format!("{u1},{u2}")}))
                .expect("string decodes");
        let raw = parsed.assignee_member_id.flatten().expect("present");
        assert!(path_uuid(&raw, "invalid assigneeMemberId").is_err());

        for bad_decision in [
            serde_json::json!({"decision": "accept", "memberId": u1}),
            serde_json::json!({"decision": "accept", "assigneeMemberId": u1}),
            serde_json::json!({"decision": "accept", "onBehalfOf": u1}),
        ] {
            assert!(
                serde_json::from_value::<WebhookAssigneeDecisionRequest>(bad_decision.clone())
                    .is_err(),
                "decision body must refuse proxy field {bad_decision}"
            );
        }
    }

    #[test]
    fn active_automation_always_requires_eligible_assignee_even_without_explicit_unpause() {
        let ag = Some(Uuid::from_u128(99));
        assert!(requires_eligible_assignee(
            false,
            ag,
            AutomationStage::OpenWork
        ));
        assert!(!requires_eligible_assignee(
            true,
            ag,
            AutomationStage::OpenWork
        ));
        assert!(!requires_eligible_assignee(
            false,
            None,
            AutomationStage::OpenWork
        ));
        assert!(!requires_eligible_assignee(
            false,
            ag,
            AutomationStage::NotifyOnly
        ));
    }

    #[test]
    fn webhook_automation_cut_refuses_execution_stages_and_resume_while_keeping_notify_open() {
        let ag = Uuid::from_u128(0x7987);
        let assert_refused = |res: Result<(), ApiError>, why: &str| {
            let err = res.expect_err(why);
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{why}");
            assert_eq!(err.code, Some(WEBHOOK_AUTOMATION_UNAVAILABLE_CODE), "{why}");
        };

        // Negative controls: explicit execution stage, implicit agent->open_work, and resume.
        for current in [
            AutomationStage::NotifyOnly,
            AutomationStage::OpenWork,
            AutomationStage::PullRequest,
        ] {
            for target in [AutomationStage::OpenWork, AutomationStage::PullRequest] {
                assert_refused(
                    check_webhook_automation_change_allowed(
                        current,
                        Some(target),
                        None,
                        target,
                        None,
                    ),
                    "explicit execution stage must be refused",
                );
                assert_refused(
                    check_webhook_automation_change_allowed(
                        current,
                        Some(target),
                        None,
                        target,
                        Some(true),
                    ),
                    "explicit execution stage with pause must still be refused",
                );
            }
            assert_refused(
                check_webhook_automation_change_allowed(
                    current,
                    None,
                    Some(Some(ag)),
                    default_automation_stage(Some(ag)),
                    None,
                ),
                "assigning agent without notify_only raises to open_work and must be refused",
            );
            assert_refused(
                check_webhook_automation_change_allowed(current, None, None, current, Some(false)),
                "resuming automation (automationPaused=false) must be refused",
            );
            assert_refused(
                check_webhook_automation_change_allowed(
                    current,
                    Some(AutomationStage::NotifyOnly),
                    None,
                    AutomationStage::NotifyOnly,
                    Some(false),
                ),
                "automationPaused=false alongside notify_only must still be refused",
            );
        }

        // Positive controls: receive/notify edits, pausing, lowering to notify_only, clearing agent,
        // and assigning an agent explicitly in notify_only stay allowed even on pre-existing rows.
        for current in [
            AutomationStage::NotifyOnly,
            AutomationStage::OpenWork,
            AutomationStage::PullRequest,
        ] {
            assert!(
                check_webhook_automation_change_allowed(current, None, None, current, None).is_ok(),
                "receive/metadata update on {current:?} must stay allowed"
            );
            assert!(
                check_webhook_automation_change_allowed(current, None, None, current, Some(true))
                    .is_ok(),
                "pausing automation on {current:?} must stay allowed"
            );
            assert!(
                check_webhook_automation_change_allowed(
                    current,
                    Some(AutomationStage::NotifyOnly),
                    None,
                    AutomationStage::NotifyOnly,
                    None,
                )
                .is_ok(),
                "setting/lowering to notify_only from {current:?} must stay allowed"
            );
            assert!(
                check_webhook_automation_change_allowed(
                    current,
                    Some(AutomationStage::NotifyOnly),
                    Some(Some(ag)),
                    AutomationStage::NotifyOnly,
                    None,
                )
                .is_ok(),
                "assigning agent in notify_only from {current:?} must stay allowed"
            );
            assert!(
                check_webhook_automation_change_allowed(
                    current,
                    None,
                    Some(None),
                    default_automation_stage(None),
                    None,
                )
                .is_ok(),
                "clearing agent from {current:?} must stay allowed"
            );
        }

        // Acceptance 2 invariant: ingress switches remain closed so stored rows never start runs.
        const {
            assert!(!crate::routes::webhook_ingress::UNANSWERED_CHECKS.switches_on);
        }
    }
}
