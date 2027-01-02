//! ADR-0162 hosted-agent admin lifecycle. This surface provisions a dedicated
//! paused identity with either the static-bearer pairing/activation state
//! machine or — ADR-0162 증보 11 OA1, only while the operator's OAuth switch is
//! on — a waiting `oauth` connection that carries no secret and is completed by
//! the resource owner's consent and the code exchange (`agent_port_oauth`).

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_agent::{
    agent_connection_manager_authorizes, create_agent_identity_in_tx,
    ensure_initial_mention_thread_read_grant_in_tx, load_agent_subject_any_status_in_tx,
    load_raw_channel_read_grant_for_quick_add_in_tx, member_qualification_in_tx,
    set_agent_paused_in_tx, should_persist_initial_personal_seat_tier1, AgentCreation,
    NewAgentMember, RawChannelReadGrantState,
};
use momo_auth::{
    acknowledge_hosted_artifact_in_tx, active_workspace_role, active_workspace_role_for_update,
    artifact_audit_detail, complete_hosted_disconnect_in_tx, confirm_hosted_connection_in_tx,
    count_unresolved_required_artifacts_in_tx, create_hosted_connection_in_tx,
    create_hosted_oauth_connection_in_tx, evaluate_personal_seat_scopes_and_read_tier,
    expire_stale_oauth_pending_in_tx, get_hosted_connection_in_tx, list_hosted_artifacts_in_tx,
    list_hosted_connections_in_tx, lock_hosted_connection_auth_mode_in_tx,
    reconcile_hosted_connection_in_tx, regenerate_pairing_in_tx, start_hosted_disconnect_in_tx,
    validate_artifact_evidence, validate_artifact_seeds, validate_artifact_status,
    validate_channel_ids, validate_hosted_scopes, HostedArtifact, HostedArtifactAck,
    HostedArtifactAcknowledgement, HostedArtifactSeed, HostedConnection,
    HostedDisconnectCompletion, HostedDisconnectStart, HostedDisconnectStarted, HostedMutation,
    Principal, QuickAddScopeError,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_settings::{
    is_handle_banned_in_tx, normalized_join_display_name, normalized_requested_handle,
};
use momo_webhook::agent_events::{end_event_subscription_in_tx, EndReason};
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    AcknowledgeHostedCleanupArtifactRequest, AcknowledgeHostedCleanupArtifactResponse,
    AgentLivenessDto, CompleteHostedAgentDisconnectResponse, ConfirmHostedAgentConnectionRequest,
    ConfirmHostedAgentConnectionResponse, CreateHostedAgentConnectionRequest,
    CreateHostedAgentConnectionResponse, CreateHostedOauthAgentConnectionResponse,
    DisconnectHostedAgentConnectionRequest, DisconnectHostedAgentConnectionResponse,
    HostedAgentConnectionDto, HostedAgentConnectionListResponse, HostedAgentConnectionResponse,
    HostedCleanupArtifactDto,
};
use crate::error::ApiError;
use crate::routes::hosted_team_quick_add::{
    map_raw_read_grant, CODE_CONNECTION_NOT_READY, CODE_READ_TIER_UNRESOLVABLE,
    CODE_SCOPE_COMBINATION_NOT_ELIGIBLE,
};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
};
use crate::AppState;

pub(crate) fn dto(connection: HostedConnection) -> HostedAgentConnectionDto {
    // ADR-0162 증보 11 OA1: only a waiting OAuth connection reports a deadline
    // (for its consent). A static row's pairing deadline stays unreported.
    let authorization_expires_at_ms =
        if connection.auth_mode == "oauth" && connection.status == "pairing_pending" {
            connection.pairing_expires_at_ms
        } else {
            None
        };
    HostedAgentConnectionDto {
        id: connection.id.to_string(),
        agent_member_id: connection.agent_member_id.to_string(),
        status: connection.status,
        auth_mode: connection.auth_mode,
        audience: connection.audience,
        approved_channel_ids: connection
            .approved_channel_ids
            .into_iter()
            .map(|id| id.to_string())
            .collect(),
        approved_scopes: connection.approved_scopes,
        active_credential_id: connection.active_token_id.map(|id| id.to_string()),
        created_at_ms: connection.created_at_ms,
        updated_at_ms: connection.updated_at_ms,
        authorization_expires_at_ms,
        invite_id: None,
        doorbell_url: None,
        doorbell_secret_masked: None,
        doorbell_last_fired_at_ms: None,
        doorbell_last_status: None,
        invocation_scope: None,
        subscription_harness: None,
        brain: None,
        callable_by: None,
        owner: None,
        host_online: None,
        brain_unavailable_reason: None,
        subscription_retired: None,
        classification: None,
        classification_status: None,
        execution_place: None,
        auth_location: None,
        liveness: None,
    }
}

/// ADR-0193 D4 (#2815) — stamp each connection's agent scope onto its DTO.
///
/// One read for the whole page; an agent the read did not return (it cannot
/// happen: the connection's FK is the agent row) leaves the fields omitted
/// rather than guessing "workspace".
async fn attach_invocation_scopes(
    conn: &mut momo_db::PgConnection,
    workspace_id: uuid::Uuid,
    dtos: &mut [HostedAgentConnectionDto],
    claude_enabled: bool,
) -> Result<(), momo_db::DbError> {
    let ids: Vec<uuid::Uuid> = dtos
        .iter()
        .filter_map(|dto| uuid::Uuid::parse_str(&dto.agent_member_id).ok())
        .collect();
    let scopes = momo_agent::load_invocation_scopes_in_tx(conn, workspace_id, &ids).await?;
    let facts = momo_agent::load_agent_read_facts_in_tx(conn, workspace_id, &ids).await?;
    // #6760: a personal external connection is stored with 089's `workspace` value; its
    // reader must never show that as "anyone may call".
    let personal: Vec<Uuid> = momo_db::sqlx::query_scalar(
        "SELECT member_id FROM agent \
          WHERE workspace_id = $1 AND member_id = ANY($2) \
            AND personal_external_owner_id IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(momo_db::DbError::from)?;
    // ADR-0162 증보 18: a connection an invite made names its newest invite.
    let connection_ids: Vec<Uuid> = dtos
        .iter()
        .filter_map(|dto| Uuid::parse_str(&dto.id).ok())
        .collect();
    let invites: std::collections::HashMap<String, String> =
        momo_auth::newest_invites_of_connections_in_tx(conn, workspace_id, &connection_ids)
            .await?
            .into_iter()
            .map(|(connection, invite)| (connection.to_string(), invite.to_string()))
            .collect();
    for dto in dtos.iter_mut() {
        dto.invite_id = invites.get(&dto.id).cloned();
        if let Some((_, scope, harness)) = scopes
            .iter()
            .find(|(id, _, _)| id.to_string() == dto.agent_member_id)
        {
            dto.invocation_scope = Some(scope.clone());
            dto.subscription_harness = harness.clone();
        }
        if personal
            .iter()
            .any(|id| id.to_string() == dto.agent_member_id)
        {
            dto.invocation_scope =
                Some(momo_agent::teammate_call::INVOCATION_SCOPE_OWNER_CHANNELS.to_string());
        }
        if let Some(fact) = facts
            .iter()
            .find(|fact| fact.agent_member_id.to_string() == dto.agent_member_id)
        {
            dto.apply_read_facts(fact, claude_enabled);
        }
    }
    Ok(())
}

/// The closed refusal for an `oauth` create that also asks for the
/// subscription (`owner_only`) path (ADR-0162 증보 11 OA1 opens the team arm).
pub(crate) const CODE_OAUTH_REQUIRES_WORKSPACE_SCOPE: &str = "oauth_requires_workspace_scope";

/// #6958 — the create refusal of every `authMode` but `static_bearer` while the
/// operator's OAuth switch is off. The sentence stays the one it always was; the
/// code lets a client tell "this server takes no address (OAuth) connection" from
/// a name or handle refusal. Answered only after the admin check, so a caller
/// who may not create still learns nothing about the switch.
pub(crate) const CODE_HOSTED_OAUTH_DISABLED: &str = "hosted_oauth_disabled";

/// #6958 — the create refusal of a `displayName` outside the join rule (trimmed,
/// 1–100 characters). The sentence is the join sentence.
pub(crate) const CODE_DISPLAY_NAME_INVALID: &str = "display_name_invalid";

/// #6958 — the create refusal of a `handle` outside the join rule (2–32 of
/// a-z, 0-9, `_`, `-`). The sentence is the join sentence.
pub(crate) const CODE_HANDLE_INVALID: &str = "handle_invalid";

/// The create body's `authMode`: `Ok(false)` = static bearer, `Ok(true)` =
/// a waiting OAuth connection (ADR-0162 증보 11 OA1).
///
/// With the operator's OAuth switch off there is no OAuth arm: every value but
/// `static_bearer` — `oauth` included — is refused with exactly the sentence
/// it was refused with before the arm existed, before anything is written
/// (after the caller's admin check, which reads only). Since #6958 that one
/// refusal also carries [`CODE_HOSTED_OAUTH_DISABLED`] — the same bytes for every
/// such value, so `oauth` still answers like a mode that does not exist.
fn requested_oauth_mode(
    auth_mode: &str,
    oauth: &crate::config::AgentPortOauthConfig,
) -> Result<bool, ApiError> {
    match auth_mode {
        "static_bearer" => Ok(false),
        "oauth" if oauth.is_enabled() => Ok(true),
        _ if oauth.is_enabled() => Err(ApiError::bad_request(
            "authMode must be static_bearer or oauth",
        )),
        _ => Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_HOSTED_OAUTH_DISABLED,
            "authMode must equal static_bearer",
        )),
    }
}

/// The create body's `displayName`, normalized by the join rule. A refusal keeps
/// the join sentence and names itself with [`CODE_DISPLAY_NAME_INVALID`].
pub(crate) fn requested_display_name(raw: &str) -> Result<String, ApiError> {
    normalized_join_display_name(raw).map_err(|error| {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_DISPLAY_NAME_INVALID,
            error.to_string(),
        )
    })
}

/// The create body's `handle`, normalized by the join rule. A refusal keeps the
/// join sentence and names itself with [`CODE_HANDLE_INVALID`].
pub(crate) fn requested_handle(raw: &str) -> Result<String, ApiError> {
    let invalid =
        |message: String| ApiError::coded(StatusCode::BAD_REQUEST, CODE_HANDLE_INVALID, message);
    normalized_requested_handle(Some(raw))
        .map_err(|error| invalid(error.to_string()))?
        .ok_or_else(|| invalid("handle is required".to_string()))
}

/// The create body's scope, validated before the creating transaction opens.
///
/// `Ok(None)` = a workspace agent (the existing path). `Ok(Some(harness))` =
/// the subscription path. Every other combination is a 400: a harness without
/// `owner_only` would be a subscription agent anyone could call, and an
/// `owner_only` without a harness has no true offline sentence.
fn requested_owner_only(
    request: &CreateHostedAgentConnectionRequest,
) -> Result<Option<momo_agent::SubscriptionHarness>, ApiError> {
    match (
        request.invocation_scope.as_deref(),
        request.subscription_harness.as_deref(),
    ) {
        (None | Some(momo_agent::INVOCATION_SCOPE_WORKSPACE), None) => Ok(None),
        (Some(momo_agent::INVOCATION_SCOPE_OWNER_ONLY), Some(harness)) => {
            momo_agent::SubscriptionHarness::parse_hosted(harness)
                .map(Some)
                .ok_or_else(|| {
                    ApiError::bad_request("subscriptionHarness must be claude_code or codex")
                })
        }
        (Some(momo_agent::INVOCATION_SCOPE_OWNER_ONLY), None) => Err(ApiError::bad_request(
            "invocationScope owner_only requires subscriptionHarness",
        )),
        (None | Some(momo_agent::INVOCATION_SCOPE_WORKSPACE), Some(_)) => Err(
            ApiError::bad_request("subscriptionHarness requires invocationScope owner_only"),
        ),
        (Some(_), _) => Err(ApiError::bad_request(
            "invocationScope must be workspace or owner_only",
        )),
    }
}

/// #6470 (ADR-0229 R01 · R02): closed classification for hosted connection
/// creation. Defaults to `personal` for `owner_only` subscription agents and
/// `team` otherwise; refuses both contradictory pairs (`owner_only` + `team`,
/// `workspace` + `personal`) with closed 400 codes so no new agent starts as
/// `personal` with `workspace` invocation scope.
fn requested_hosted_classification(
    request: &CreateHostedAgentConnectionRequest,
    owner_only: Option<momo_agent::SubscriptionHarness>,
) -> Result<momo_agent::AgentClassification, ApiError> {
    let classification = match request.classification.as_deref() {
        None => {
            if owner_only.is_some() {
                momo_agent::AgentClassification::Personal
            } else {
                momo_agent::AgentClassification::Team
            }
        }
        Some(raw) => momo_agent::AgentClassification::parse(raw)
            .ok_or_else(|| ApiError::bad_request("classification must be one of personal, team"))?,
    };
    if owner_only.is_some() && classification == momo_agent::AgentClassification::Team {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            momo_agent::CODE_OWNER_ONLY_REQUIRES_PERSONAL_CLASSIFICATION,
            "owner_only subscription agent must have personal classification",
        ));
    }
    if owner_only.is_none() && classification == momo_agent::AgentClassification::Personal {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            momo_agent::CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY,
            "personal classification requires invocationScope owner_only",
        ));
    }
    Ok(classification)
}

/// The calls the beat is estimated from. A beat is something to SHOW, so a read that failed or
/// timed out (the loader runs it in a savepoint, see `load_agent_call_times_in_tx`) reads
/// `unknown` instead of failing the route: the admin reaches "disconnect" through these GETs.
pub(super) async fn cadence_calls(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    agent_ids: &[Uuid],
    now: chrono::DateTime<chrono::Utc>,
    params: &momo_agent::CadenceParams,
) -> Result<std::collections::HashMap<Uuid, Vec<chrono::DateTime<chrono::Utc>>>, momo_db::DbError> {
    match momo_agent::load_agent_call_times_in_tx(
        conn,
        workspace_id,
        agent_ids,
        now - params.window,
        params.max_calls,
    )
    .await?
    {
        Ok(calls) => Ok(calls),
        Err(error) => {
            tracing::warn!(?error, "agent cadence read failed; the beat reads unknown");
            Ok(std::collections::HashMap::new())
        }
    }
}

/// The beat of one agent: derived from its admitted Agent Port calls, and only for a connection
/// that `comes` by itself: an active one that nothing wakes when it is called (ADR-0162 증보 22 WK9).
/// Anything else is `unknown`, never a promise. The ONE place that rule lives. The routes also skip
/// the read for the others (no wasted query), so a route-level test cannot tell the two apart:
/// `an_inactive_connection_is_promised_no_beat_whatever_it_did` pins this check on its own.
pub(super) fn cadence_for(
    now: chrono::DateTime<chrono::Utc>,
    comes: bool,
    calls: Option<&Vec<chrono::DateTime<chrono::Utc>>>,
    params: &momo_agent::CadenceParams,
) -> momo_agent::Cadence {
    if !comes {
        return momo_agent::Cadence::unknown();
    }
    momo_agent::derive_cadence(now, calls.map_or(&[][..], Vec::as_slice), params)
}

/// ADR-0200 D4 (#3742): stamp each connection's derived liveness onto its DTO.
///
/// One read of `hosted_agent_liveness` for the whole page; the doorbell fact is the one
/// `attach_doorbell` already put on the DTO (call it first), and "work waiting" is the
/// claim's own predicate asked for one job — the same definition the queue position uses.
///
/// `wake_on`: wake addresses are open on this server. What something wakes when it is called is then said so (`wake`, ADR-0162
/// 증보 22 WK9), and is promised no beat.
pub(crate) async fn attach_liveness(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    dtos: &mut [HostedAgentConnectionDto],
    thresholds: &momo_agent::LivenessThresholds,
    wake_on: bool,
) -> Result<(), momo_db::DbError> {
    let ids: Vec<Uuid> = dtos
        .iter()
        .filter_map(|dto| Uuid::parse_str(&dto.id).ok())
        .collect();
    let rows = momo_agent::load_liveness_rows_in_tx(conn, workspace_id, &ids).await?;
    let woken = super::agent_wake::woken_in_tx(wake_on, conn, workspace_id, &ids).await?;
    let is_woken = |id: &str| Uuid::parse_str(id).is_ok_and(|id| woken.contains_key(&id));
    let now = chrono::Utc::now();
    // ADR-0200 증보 6 (#4621): the beat. Who may be promised one is decided in `cadence_for` and
    // nowhere else, so the read below is for every agent on the page.
    let cadence_params = momo_agent::CadenceParams::default();
    let agent_ids: Vec<Uuid> = dtos
        .iter()
        .filter(|dto| dto.status == "active" && !is_woken(&dto.id))
        .filter_map(|dto| Uuid::parse_str(&dto.agent_member_id).ok())
        .collect();
    let calls = cadence_calls(conn, workspace_id, &agent_ids, now, &cadence_params).await?;
    for dto in dtos.iter_mut() {
        let (Ok(id), Ok(agent)) = (
            Uuid::parse_str(&dto.id),
            Uuid::parse_str(&dto.agent_member_id),
        ) else {
            continue;
        };
        let active = dto.status == "active";
        let waiting_since = if active {
            momo_outbox::list_claimable_hosted_jobs_in_tx(conn, workspace_id, agent, 1)
                .await
                .map_err(momo_db::DbError::from)?
                .first()
                .map(|job| job.created_at)
        } else {
            None
        };
        let doorbell = momo_agent::DoorbellFact {
            last_fired_at: dto
                .doorbell_last_fired_at_ms
                .and_then(chrono::DateTime::from_timestamp_millis),
            last_status: dto.doorbell_last_status.clone(),
        };
        let liveness = momo_agent::derive_liveness(
            now,
            active,
            rows.get(&id),
            &doorbell,
            waiting_since,
            thresholds,
            woken.contains_key(&id),
        );
        dto.liveness = Some(crate::dto::HostedLivenessDto {
            state: liveness.state.as_wire().to_string(),
            last_signal_at_ms: liveness.last_signal_at.map(super::shared::epoch_ms),
            last_work_signal_at_ms: liveness.last_work_signal_at.map(super::shared::epoch_ms),
            last_ping_at_ms: liveness.last_ping_at.map(super::shared::epoch_ms),
            last_ping_state: liveness.last_ping_state,
            last_tool_error_at_ms: liveness.last_tool_error_at.map(super::shared::epoch_ms),
            last_tool_error_code: liveness.last_tool_error_code,
            work_waiting: waiting_since.is_some(),
            oldest_waiting_at_ms: waiting_since.map(super::shared::epoch_ms),
            cadence: crate::dto::AgentCadenceDto::from(&cadence_for(
                now,
                active && !woken.contains_key(&id),
                calls.get(&agent),
                &cadence_params,
            )),
            wake: woken.get(&id).map(|woken| woken.to_managers()),
        });
    }
    Ok(())
}

pub(crate) fn attach_doorbell(
    mut dto: HostedAgentConnectionDto,
    doorbell: Option<momo_webhook::DoorbellProjection>,
) -> HostedAgentConnectionDto {
    if let Some(doorbell) = doorbell {
        dto.doorbell_url = Some(doorbell.url);
        dto.doorbell_secret_masked = Some(doorbell.secret_masked);
        dto.doorbell_last_fired_at_ms = doorbell.last_fired_at.map(super::shared::epoch_ms);
        dto.doorbell_last_status = doorbell.last_status;
    }
    dto
}

fn artifact_dto(artifact: HostedArtifact) -> HostedCleanupArtifactDto {
    HostedCleanupArtifactDto {
        id: artifact.id.to_string(),
        kind: artifact.kind,
        external_ref: artifact.external_ref,
        expected_action: artifact.expected_action,
        current_status: artifact.current_status,
        disposition: artifact.disposition,
        resolved: artifact.resolved,
        required: artifact.required,
        source: artifact.source,
        acknowledged_by: artifact.acknowledged_by.map(|id| id.to_string()),
        acknowledged_at_ms: artifact.acknowledged_at_ms,
        evidence: artifact.evidence,
        updated_at_ms: artifact.updated_at_ms,
    }
}

fn artifact_dtos(artifacts: Vec<HostedArtifact>) -> Vec<HostedCleanupArtifactDto> {
    artifacts.into_iter().map(artifact_dto).collect()
}

pub(crate) fn no_store<T: serde::Serialize>(status: StatusCode, body: T) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

pub(crate) async fn require_admin(
    conn: &mut momo_db::PgConnection,
    workspace_id: uuid::Uuid,
    actor_member_id: uuid::Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    if active_workspace_role(conn, workspace_id, actor_member_id)
        .await?
        .is_some_and(|role| role.is_admin())
    {
        Ok(Ok(()))
    } else {
        Ok(Err(ApiError::forbidden("workspace admin required")))
    }
}

/// Unified connection-management gate (#6651 · ADR-0229 D1-3 · R04):
///
/// * `(Classified, Personal)`: **ONLY** the active, non-deleted, non-guest
///   human owner may read or mutate the connection (non-owner workspace admins
///   and teammates are refused with 403).
/// * `(Classified, Team)` / `(Pending, None)`: active workspace admin only.
/// * Non-existence oracle defense: a non-admin caller naming a missing or
///   foreign connection receives 403 (`workspace admin required`), while an
///   admin receives 404 (`hosted connection not found`).
///
/// This is also the gate of a member's own external connection (#6760 ·
/// ADR-0162 증보 13 PX1): registration stores it as `(Classified, Personal)`
/// with `owner_human_id` = the registering member, so read · disconnect ·
/// regenerate · confirm on it pass for that owner only. Personal is judged by
/// the classification, not by `agent.personal_external_owner_id` alone, so a
/// personal agent without that column (a subscription harness, a personal key)
/// stays owner-only too. A workspace admin's acts on someone else's personal
/// connection are stopping and removing the agent (ADR-0229 R06), each with its
/// owner notice and audit row — not reading or disconnecting it here.
pub(crate) async fn require_hosted_connection_manager_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<Uuid, ApiError>, momo_db::DbError> {
    let Some(qual) = member_qualification_in_tx(conn, workspace_id, actor_member_id).await? else {
        return Ok(Err(ApiError::forbidden("not an active workspace member")));
    };
    if !qual.is_human || !qual.is_active || !qual.is_not_deleted {
        return Ok(Err(ApiError::forbidden("not an active workspace member")));
    }
    let Some(role) = qual.role else {
        return Ok(Err(ApiError::forbidden("not an active workspace member")));
    };
    let agent_member_id: Option<Uuid> = momo_db::sqlx::query_scalar(
        "SELECT agent_member_id \
           FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(agent_member_id) = agent_member_id else {
        if role.is_admin() {
            return Ok(Err(ApiError::not_found("hosted connection not found")));
        }
        return Ok(Err(ApiError::forbidden("workspace admin required")));
    };
    let Some(subject) =
        load_agent_subject_any_status_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        if role.is_admin() {
            return Ok(Err(ApiError::not_found("hosted connection not found")));
        }
        return Ok(Err(ApiError::forbidden("workspace admin required")));
    };
    if !agent_connection_manager_authorizes(&subject, actor_member_id, Some(qual)) {
        let message = if subject.is_personal() {
            "agent owner required"
        } else {
            "workspace admin required"
        };
        return Ok(Err(ApiError::forbidden(message)));
    }
    Ok(Ok(agent_member_id))
}

/// ADR-0162 증보 18: a connection an invite made has only the invite's way in. The pairing doors
/// (regenerate · confirm) refuse it before they touch anything.
async fn refuse_invite_managed_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    if momo_auth::connection_is_invite_managed_in_tx(conn, workspace_id, connection_id).await? {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            crate::routes::agent_invites::CODE_MANAGED,
            "this connection is managed by its agent invite",
        )));
    }
    Ok(Ok(()))
}

/// What [`provision_hosted_agent_in_tx`] decided.
pub(crate) enum Provisioned {
    Created(
        momo_agent::AgentMember,
        Box<momo_auth::HostedPairingIssuance>,
    ),
    DuplicateHandle,
    Rejected(ApiError),
}

/// The one place a dedicated hosted identity is born: member + agent row, paused
/// profile, the optional `owner_only` mark (ADR-0193 D4), the pairing connection
/// and its audit row — one transaction supplied by the caller.
///
/// Both `POST …/hosted-agent-connections` and the register-after-login endpoint
/// (#3392) call it, so a subscription agent made by either path gets exactly the
/// same guarantees (owner = the creating human, scope recorded in the same
/// transaction as the identity, so there is no window in which it is a team
/// agent). `device_id` is recorded on `owner_only` agents only.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn provision_hosted_agent_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: uuid::Uuid,
    actor_member_id: uuid::Uuid,
    via_token_id: Option<uuid::Uuid>,
    display_name: String,
    handle: String,
    owner_only: Option<momo_agent::SubscriptionHarness>,
    device_id: Option<&str>,
    classification: momo_agent::AgentClassification,
) -> Result<Provisioned, momo_db::DbError> {
    let member = match provision_paused_identity_in_tx(
        conn,
        workspace_id,
        actor_member_id,
        display_name,
        handle,
        owner_only,
        classification,
    )
    .await?
    {
        Ok(member) => member,
        Err(refused) => return Ok(refused),
    };
    let issuance =
        create_hosted_connection_in_tx(conn, workspace_id, member.id, actor_member_id).await?;
    write_connection_created_audit(
        conn,
        workspace_id,
        actor_member_id,
        via_token_id,
        member.id,
        issuance.connection.id,
        "static_bearer",
        owner_only,
        classification,
    )
    .await?;
    if let (Some(harness), Some(device_id)) = (owner_only, device_id) {
        let _ = harness;
        if !momo_agent::set_subscription_device_in_tx(conn, workspace_id, member.id, device_id)
            .await?
        {
            return Err(momo_db::DbError::from(momo_db::sqlx::Error::RowNotFound));
        }
    }
    Ok(Provisioned::Created(member, Box::new(issuance)))
}

struct OauthIdentity {
    display_name: String,
    handle: String,
    product: Option<String>,
}

/// ADR-0162 증보 11 OA1 — the same dedicated paused identity as
/// [`provision_hosted_agent_in_tx`], born beside a waiting `oauth` connection
/// instead of a pairing challenge. One transaction supplied by the caller; no
/// secret is minted, so there is none to return, store, audit or log.
async fn provision_hosted_oauth_agent_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: uuid::Uuid,
    actor_member_id: uuid::Uuid,
    via_token_id: Option<uuid::Uuid>,
    identity: OauthIdentity,
    classification: momo_agent::AgentClassification,
) -> Result<Result<momo_auth::HostedOauthPendingIssuance, Provisioned>, momo_db::DbError> {
    let member = match provision_paused_identity_in_tx(
        conn,
        workspace_id,
        actor_member_id,
        identity.display_name,
        identity.handle,
        None,
        classification,
    )
    .await?
    {
        Ok(member) => member,
        Err(refused) => return Ok(Err(refused)),
    };
    let issuance = create_hosted_oauth_connection_in_tx(
        conn,
        workspace_id,
        member.id,
        actor_member_id,
        identity.product.as_deref(),
    )
    .await?;
    write_connection_created_audit(
        conn,
        workspace_id,
        actor_member_id,
        via_token_id,
        member.id,
        issuance.connection.id,
        "oauth",
        None,
        classification,
    )
    .await?;
    Ok(Ok(issuance))
}

/// The `hosted_agent.connection.created` row both arms write. Mode, state,
/// scope and classification only — never a secret or a digest.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_connection_created_audit(
    conn: &mut momo_db::PgConnection,
    workspace_id: uuid::Uuid,
    actor_member_id: uuid::Uuid,
    via_token_id: Option<uuid::Uuid>,
    agent_member_id: uuid::Uuid,
    connection_id: uuid::Uuid,
    auth_mode: &'static str,
    owner_only: Option<momo_agent::SubscriptionHarness>,
    classification: momo_agent::AgentClassification,
) -> Result<(), momo_db::DbError> {
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "hosted_agent.connection.created")
            .by(actor_member_id)
            .about(agent_member_id)
            .target("hosted_agent_connection", connection_id)
            .via_token(via_token_id)
            .with_schema(
                "momo.hosted_agent.connection.created.v1",
                json!({
                    "auth_mode": auth_mode,
                    "status": "pairing_pending",
                    "invocation_scope": if owner_only.is_some() {
                        momo_agent::INVOCATION_SCOPE_OWNER_ONLY
                    } else {
                        momo_agent::INVOCATION_SCOPE_WORKSPACE
                    },
                    "classification": classification.as_str(),
                }),
            ),
    )
    .await?;
    Ok(())
}

/// ADR-0162 증보 11 OA1 — move every waiting `oauth` connection past its
/// deadline to `expired` and write one audit row per connection moved. No
/// actor: the deadline expired it, not the caller who happened to look.
///
/// Route handlers do not call this directly: they call
/// [`expire_waiting_oauth_connections_as_admin_in_tx`], so the sweep runs only
/// on a request that passed the workspace-admin check.
pub(crate) async fn expire_waiting_oauth_connections_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: uuid::Uuid,
) -> Result<(), momo_db::DbError> {
    for expired in expire_stale_oauth_pending_in_tx(conn, workspace_id).await? {
        write_audit(
            conn,
            &AuditEntry::new(workspace_id, "hosted_agent.connection.expired")
                .about(expired.agent_member_id)
                .target("hosted_agent_connection", expired.connection_id)
                .with_schema(
                    "momo.hosted_agent.connection.expired.v1",
                    json!({
                        "auth_mode": "oauth",
                        "status": "expired",
                        "trigger": "authorization_deadline",
                    }),
                ),
        )
        .await?;
    }
    Ok(())
}

/// The sweep above, run only when the caller is an active workspace
/// owner/admin (#6651). The surfaces that show or decide a waiting connection
/// (list, detail, consent preview and decision) call this after their own
/// gate. Those gates also admit a non-admin personal owner and refuse others
/// with an answer that still commits the transaction; neither may write the
/// workspace-wide sweep or its audit rows. Their reads stay correct without it:
/// the candidate list and the approve/deny ledger already compare the deadline
/// themselves. Returns whether the caller is an admin.
pub(crate) async fn expire_waiting_oauth_connections_as_admin_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: uuid::Uuid,
    actor_member_id: uuid::Uuid,
) -> Result<bool, momo_db::DbError> {
    let is_admin = active_workspace_role(conn, workspace_id, actor_member_id)
        .await?
        .is_some_and(|role| role.is_admin());
    if is_admin {
        expire_waiting_oauth_connections_in_tx(conn, workspace_id).await?;
    }
    Ok(is_admin)
}

/// The identity half both arms share: member + agent row, paused profile and
/// the optional `owner_only` mark, in the caller's transaction.
pub(crate) async fn provision_paused_identity_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: uuid::Uuid,
    actor_member_id: uuid::Uuid,
    display_name: String,
    handle: String,
    owner_only: Option<momo_agent::SubscriptionHarness>,
    classification: momo_agent::AgentClassification,
) -> Result<Result<momo_agent::AgentMember, Provisioned>, momo_db::DbError> {
    let registration = match classification {
        momo_agent::AgentClassification::Personal => {
            momo_agent::AgentRegistrationMetadata::personal_self(actor_member_id)
        }
        momo_agent::AgentClassification::Team => {
            momo_agent::AgentRegistrationMetadata::team(actor_member_id, Some(actor_member_id))
        }
    };
    // The non-routable sentinel is display metadata only. Hosted
    // execution never dereferences agent.base_url (#1364 guard).
    let member = match create_agent_identity_in_tx(
        conn,
        workspace_id,
        &NewAgentMember {
            display_name,
            handle,
            model: momo_auth::HOSTED_AGENT_MODEL.to_string(),
            model_source: momo_agent::ModelSource::Agent,
            base_url: momo_auth::HOSTED_AGENT_INERT_BASE_URL.to_string(),
            system_prompt: None,
            config: json!({"execution_mode":"hosted_dial_in"}),
            owner_human_id: actor_member_id,
            registration,
        },
    )
    .await?
    {
        AgentCreation::Created(member) => member,
        AgentCreation::DuplicateHandle => return Ok(Err(Provisioned::DuplicateHandle)),
        AgentCreation::InvalidOwner => {
            return Ok(Err(Provisioned::Rejected(ApiError::forbidden(
                "active human owner required",
            ))))
        }
    };
    if set_agent_paused_in_tx(conn, workspace_id, member.id, actor_member_id, true)
        .await?
        .is_none()
    {
        return Err(momo_db::DbError::from(momo_db::sqlx::Error::RowNotFound));
    }
    // ADR-0193 D4 — the owner is the human creating it
    // (`owner_human_id` above), and the scope is recorded in the
    // same transaction as the identity, so there is no window in
    // which the new agent exists as a team agent.
    if let Some(harness) = owner_only {
        if !momo_agent::mark_agent_owner_only_in_tx(conn, workspace_id, member.id, harness).await? {
            return Err(momo_db::DbError::from(momo_db::sqlx::Error::RowNotFound));
        }
    }
    Ok(Ok(member))
}

pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateHostedAgentConnectionRequest>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    // #6760 (ADR-0162 증보 13 PX1 · ADR-0229 R87 · R88): a member's own external connection.
    // Dispatched before the admin gate below, because any active non-guest member may
    // register one (create_personal_external checks that, and the workspace switch, in its
    // own transaction). The personal arm is static bearer only.
    if request.invocation_scope.as_deref()
        == Some(momo_agent::teammate_call::INVOCATION_SCOPE_OWNER_CHANNELS)
    {
        if request.auth_mode != "static_bearer" {
            return Err(ApiError::bad_request("authMode must equal static_bearer"));
        }
        if request.product.is_some() {
            return Err(ApiError::bad_request("product requires oauth"));
        }
        return create_personal_external(state, principal, workspace_id, request).await;
    }
    let actor_member_id = principal.member_id;
    // Permission before input: a caller who may not create is told only that.
    // Several refusals below depend on this server's switches (the OAuth arm,
    // subscription agents), so answering them first would tell a non-admin how
    // the server is configured. A read-only check; the creating transaction
    // checks again, so a role lost in between still refuses.
    settle_db(
        "hosted_agent_connections.create.admin",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move { require_admin(conn, workspace_id, actor_member_id).await })
        })
        .await,
    )?;
    let oauth = requested_oauth_mode(&request.auth_mode, &state.agent_port.config.oauth)?;
    if let Some(product) = &request.product {
        if !oauth || product != "dots" {
            return Err(ApiError::bad_request(
                "only dots with oauth accepts product",
            ));
        }
    }
    let owner_only = requested_owner_only(&request)?;
    // ADR-0162 증보 11 OA1 opens the OAuth arm for the team connection only. A
    // subscription agent dials in from the owner's own device with a pairing
    // challenge; an `owner_only` OAuth connection is not a decided shape.
    if oauth && owner_only.is_some() {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_OAUTH_REQUIRES_WORKSPACE_SCOPE,
            "authMode oauth requires invocationScope workspace",
        ));
    }
    let classification = requested_hosted_classification(&request, owner_only)?;
    // ADR-0193 D6 — with the operator's switch off, the subscription path does
    // not exist: refused before the creating transaction opens, so no agent, connection
    // or pairing credential is ever written for it.
    if owner_only.is_some() && !state.agent_port.config.subscription_agents_enabled {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "subscription agents are disabled on this server",
        ));
    }
    // #3397 결재 (security review F1): the Claude opt-in covers EVERY creation
    // path, not just the register-after-login endpoint — otherwise this legacy
    // route would register what the default-off decision closed.
    if owner_only == Some(momo_agent::SubscriptionHarness::ClaudeCode)
        && !state.agent_port.config.claude_subscription_agents_enabled
    {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            momo_agent::CLAUDE_SUBSCRIPTION_AGENT_PAUSED,
            "claude subscription agents are paused on this server",
        ));
    }
    let display_name = requested_display_name(&request.display_name)?;
    let handle = requested_handle(&request.handle)?;
    let via_token_id = audit_via_token_id(&principal);
    if oauth {
        return create_oauth(
            &state,
            workspace_id,
            actor_member_id,
            via_token_id,
            OauthIdentity {
                display_name,
                handle,
                product: request.product,
            },
            classification,
        )
        .await;
    }
    let issuance = settle_db(
        "hosted_agent_connections.create",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(error) = require_admin(conn, workspace_id, actor_member_id).await? {
                    return Ok(Err(error));
                }
                if is_handle_banned_in_tx(conn, &handle).await? {
                    return Ok(Err(ApiError::forbidden(
                        "member is banned from this workspace",
                    )));
                }
                match provision_hosted_agent_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    via_token_id,
                    display_name,
                    handle,
                    owner_only,
                    None,
                    classification,
                )
                .await?
                {
                    Provisioned::Created(_, issuance) => Ok(Ok(*issuance)),
                    Provisioned::DuplicateHandle => Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "agent handle already exists",
                    ))),
                    Provisioned::Rejected(error) => Ok(Err(error)),
                }
            })
        })
        .await,
    )?;
    let mut connection = dto(issuance.connection);
    connection.invocation_scope = Some(
        if owner_only.is_some() {
            momo_agent::INVOCATION_SCOPE_OWNER_ONLY
        } else {
            momo_agent::INVOCATION_SCOPE_WORKSPACE
        }
        .to_string(),
    );
    connection.subscription_harness = owner_only.map(|harness| harness.as_str().to_string());
    connection.classification = Some(classification.as_str().to_string());
    connection.classification_status = Some(
        momo_agent::AgentClassificationStatus::Classified
            .as_str()
            .to_string(),
    );
    connection.execution_place = Some(
        momo_agent::AgentExecutionPlace::ExternalConnection
            .as_str()
            .to_string(),
    );
    connection.auth_location = Some(
        if owner_only.is_some() {
            momo_agent::AgentAuthLocation::LocalDevice
        } else {
            momo_agent::AgentAuthLocation::ExternalProvider
        }
        .as_str()
        .to_string(),
    );
    Ok(no_store(
        StatusCode::CREATED,
        CreateHostedAgentConnectionResponse {
            connection,
            pairing_credential: issuance.pairing_credential,
            pairing_expires_at_ms: issuance.pairing_expires_at_ms,
        },
    ))
}

/// `POST …/hosted-agent-connections` with `authMode: "oauth"` (ADR-0162 증보 11
/// OA1). The same admin and handle checks as the static arm, one transaction,
/// and an answer with no secret in it: the connection waits for consent.
async fn create_oauth(
    state: &AppState,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
    identity: OauthIdentity,
    classification: momo_agent::AgentClassification,
) -> Result<Response, ApiError> {
    let issuance = settle_db(
        "hosted_agent_connections.create_oauth",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(error) = require_admin(conn, workspace_id, actor_member_id).await? {
                    return Ok(Err(error));
                }
                if is_handle_banned_in_tx(conn, &identity.handle).await? {
                    return Ok(Err(ApiError::forbidden(
                        "member is banned from this workspace",
                    )));
                }
                match provision_hosted_oauth_agent_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    via_token_id,
                    identity,
                    classification,
                )
                .await?
                {
                    Ok(issuance) => Ok(Ok(issuance)),
                    Err(Provisioned::DuplicateHandle) => Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "agent handle already exists",
                    ))),
                    Err(Provisioned::Rejected(error)) => Ok(Err(error)),
                    // Unreachable: the identity half never answers `Created`.
                    Err(Provisioned::Created(..)) => Ok(Err(ApiError::internal(
                        "hosted_agent_connections.create_oauth",
                        "identity provisioning answered Created",
                    ))),
                }
            })
        })
        .await,
    )?;
    let mut connection = dto(issuance.connection);
    connection.invocation_scope = Some(momo_agent::INVOCATION_SCOPE_WORKSPACE.to_string());
    connection.classification = Some(classification.as_str().to_string());
    connection.classification_status = Some(
        momo_agent::AgentClassificationStatus::Classified
            .as_str()
            .to_string(),
    );
    connection.execution_place = Some(
        momo_agent::AgentExecutionPlace::ExternalConnection
            .as_str()
            .to_string(),
    );
    connection.auth_location = Some(
        momo_agent::AgentAuthLocation::ExternalProvider
            .as_str()
            .to_string(),
    );
    Ok(no_store(
        StatusCode::CREATED,
        CreateHostedOauthAgentConnectionResponse {
            connection,
            authorization_expires_at_ms: issuance.authorization_expires_at_ms,
        },
    ))
}

/// The one refusal of somebody's own external agent while the workspace's switch R87 is off.
pub(crate) fn personal_external_disabled() -> ApiError {
    ApiError::coded(
        StatusCode::FORBIDDEN,
        momo_agent::teammate_call::CODE_PERSONAL_EXTERNAL_DISABLED,
        "this workspace does not let members register their own external connections",
    )
}

/// The row beside `hosted_agent.connection.created` that says whose own agent this is.
pub(crate) async fn write_personal_registered_audit(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    via_token_id: Option<Uuid>,
    agent_member_id: Uuid,
    connection_id: Uuid,
) -> Result<(), DbError> {
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "hosted_agent.connection.personal_registered")
            .by(owner_member_id)
            .about(agent_member_id)
            .target("hosted_agent_connection", connection_id)
            .via_token(via_token_id)
            .with_schema(
                "momo.hosted_agent.connection.personal_registered.v1",
                json!({
                    "classification": "personal",
                    "invocation": momo_agent::teammate_call::INVOCATION_SCOPE_OWNER_CHANNELS,
                    "owner_member_id": owner_member_id,
                }),
            ),
    )
    .await?;
    Ok(())
}

/// `POST …/hosted-agent-connections` with `invocationScope: "owner_channels"` (#6760).
///
/// Any active non-guest member — admin or not — registers an external connection as
/// **their own**: classification `personal`, owner = the caller, no channel seated (the
/// owner only requests seats; another approver seats them, PX2). Refused, with nothing
/// written, unless the workspace switch R87 is on. The body has no owner field, so an
/// admin cannot register one in someone else's name. The stored `invocation_scope` stays
/// `workspace` (089's two values); `agent.personal_external_owner_id` is what every
/// delivery path reads, and it closes to the owner until a channel value says otherwise.
async fn create_personal_external(
    state: AppState,
    principal: Principal,
    workspace_id: Uuid,
    request: CreateHostedAgentConnectionRequest,
) -> Result<Response, ApiError> {
    if request.subscription_harness.is_some() {
        return Err(ApiError::bad_request(
            "subscriptionHarness requires invocationScope owner_only",
        ));
    }
    match request.classification.as_deref() {
        None | Some("personal") => {}
        Some("team") => {
            return Err(ApiError::coded(
                StatusCode::BAD_REQUEST,
                momo_agent::teammate_call::CODE_OWNER_CHANNELS_REQUIRES_PERSONAL,
                "invocationScope owner_channels requires personal classification",
            ))
        }
        Some(_) => {
            return Err(ApiError::bad_request(
                "classification must be one of personal, team",
            ))
        }
    }
    let display_name = requested_display_name(&request.display_name)?;
    let handle = requested_handle(&request.handle)?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let classification = momo_agent::AgentClassification::Personal;
    let issuance = settle_db(
        "hosted_agent_connections.create_personal_external",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match active_workspace_role(conn, workspace_id, actor_member_id).await? {
                    Some(role) if role != momo_auth::WorkspaceRole::Guest => {}
                    _ => {
                        return Ok(Err(ApiError::forbidden(
                            "non-guest workspace member required",
                        )))
                    }
                }
                let settings = momo_settings::read_workspace_settings(conn, workspace_id).await?;
                if !momo_settings::member_personal_hosted_connections_enabled(settings.as_ref()) {
                    return Ok(Err(personal_external_disabled()));
                }
                if is_handle_banned_in_tx(conn, &handle).await? {
                    return Ok(Err(ApiError::forbidden(
                        "member is banned from this workspace",
                    )));
                }
                let issuance = match provision_hosted_agent_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    via_token_id,
                    display_name,
                    handle,
                    None,
                    None,
                    classification,
                )
                .await?
                {
                    Provisioned::Created(member, issuance) => {
                        if !momo_agent::teammate_call::mark_personal_external_in_tx(
                            conn,
                            workspace_id,
                            member.id,
                        )
                        .await?
                        {
                            return Err(momo_db::DbError::from(momo_db::sqlx::Error::RowNotFound));
                        }
                        *issuance
                    }
                    Provisioned::DuplicateHandle => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "agent handle already exists",
                        )))
                    }
                    Provisioned::Rejected(error) => return Ok(Err(error)),
                };
                write_personal_registered_audit(
                    conn,
                    workspace_id,
                    actor_member_id,
                    via_token_id,
                    issuance.connection.agent_member_id,
                    issuance.connection.id,
                )
                .await?;
                Ok(Ok(issuance))
            })
        })
        .await,
    )?;
    let mut connection = dto(issuance.connection);
    connection.invocation_scope =
        Some(momo_agent::teammate_call::INVOCATION_SCOPE_OWNER_CHANNELS.to_string());
    connection.classification = Some(classification.as_str().to_string());
    connection.classification_status = Some(
        momo_agent::AgentClassificationStatus::Classified
            .as_str()
            .to_string(),
    );
    connection.execution_place = Some(
        momo_agent::AgentExecutionPlace::ExternalConnection
            .as_str()
            .to_string(),
    );
    connection.auth_location = Some(
        momo_agent::AgentAuthLocation::ExternalProvider
            .as_str()
            .to_string(),
    );
    Ok(no_store(
        StatusCode::CREATED,
        CreateHostedAgentConnectionResponse {
            connection,
            pairing_credential: issuance.pairing_credential,
            pairing_expires_at_ms: issuance.pairing_expires_at_ms,
        },
    ))
}

/// `PUT …/hosted-agent-connections/{connection}/channels/{channel}/teammate-call` (#6760).
///
/// Body `{"value": "owner_only" | "teammates" | "confirm_first"}`. The connection's active
/// owner alone sets it, for a channel the connection is seated in; every change leaves an
/// audit row. The answer carries what the owner must see when opening a seat (T2): the
/// request goes to the external host, and the owner's subscription pays.
///
/// The teammate values open only while the teammate-job guard (PX5: read intersection · seven
/// tools · reply place) is in the server ([`TEAMMATE_CALL_GUARD_READY`]); with it off they
/// answer 409 `teammate_call_guard_pending` and change nothing.
pub async fn put_teammate_call(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection, channel)): Path<(String, String, String)>,
    Json(request): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_human(&principal, "the connection's owner is required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let value = request
        .get("value")
        .and_then(serde_json::Value::as_str)
        .and_then(momo_agent::teammate_call::TeammateCallValue::from_wire)
        .ok_or_else(|| {
            ApiError::bad_request("value must be one of owner_only, teammates, confirm_first")
        })?;
    if request.as_object().is_some_and(|object| object.len() != 1) {
        return Err(ApiError::bad_request("only value may be sent"));
    }
    if value != momo_agent::teammate_call::TeammateCallValue::OwnerOnly
        && !TEAMMATE_CALL_GUARD_READY
    {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            TEAMMATE_CALL_GUARD_PENDING,
            "teammate calls open once the teammate-job guard is in this server",
        ));
    }
    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let before = settle_db(
        "hosted_agent_connections.put_teammate_call",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(row) =
                    get_hosted_connection_in_tx(conn, workspace_id, connection_id).await?
                else {
                    return Ok(Err(ApiError::not_found("hosted connection not found")));
                };
                use momo_agent::teammate_call::SetValueOutcome;
                match momo_agent::teammate_call::set_channel_call_value_in_tx(
                    conn,
                    workspace_id,
                    row.agent_member_id,
                    channel_id,
                    actor,
                    value,
                )
                .await?
                {
                    SetValueOutcome::Applied {
                        before,
                        cancelled_forwards,
                    } => {
                        let audit_id = write_audit(
                            conn,
                            &AuditEntry::new(
                                workspace_id,
                                momo_agent::teammate_call::TEAMMATE_CALL_VALUE_CHANGED_ACTION,
                            )
                            .by(actor)
                            .about(row.agent_member_id)
                            .target("hosted_agent_connection", connection_id)
                            .via_token(via_token_id)
                            .with_schema(
                                momo_agent::teammate_call::TEAMMATE_CALL_VALUE_SCHEMA,
                                json!({
                                    "channel_id": channel_id,
                                    "before": before.as_wire(),
                                    "after": value.as_wire(),
                                    "cancelled_forwards": cancelled_forwards,
                                }),
                            ),
                        )
                        .await?;
                        // #7381 AC5 · AC6 (ADR-0196 증보 「허용 뒤 팀원 호출을 켬」):
                        // When a granted personal agent's owner turns teammate calling on
                        // (owner_only -> teammates/confirm_first), notify the granting admin once
                        // in the same transaction. Re-saving the same value or turning off emits 0.
                        let turned_on =
                            before == momo_agent::teammate_call::TeammateCallValue::OwnerOnly
                                && value != momo_agent::teammate_call::TeammateCallValue::OwnerOnly;
                        if let Some(notice) =
                            momo_agent::notify_granter_on_teammate_call_enabled_in_tx(
                                conn,
                                workspace_id,
                                row.agent_member_id,
                                actor,
                                turned_on,
                                &format!("channel:{channel_id}:{audit_id}"),
                            )
                            .await?
                        {
                            crate::routes::agent_team_memory_grants::emit_team_memory_admin_notification_frame_in_tx(
                                conn,
                                &notice,
                            )
                            .await?;
                        }
                        Ok(Ok(before))
                    }
                    SetValueOutcome::NotOwner => {
                        Ok(Err(ApiError::not_found("hosted connection not found")))
                    }
                    SetValueOutcome::NotSeated => Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "the connection is not seated in this channel",
                    ))),
                    SetValueOutcome::OwnerNotInChannel => Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "confirm_first needs the owner in this channel",
                    ))),
                }
            })
        })
        .await,
    )?;
    Ok(Json(json!({
        "channelId": channel_id,
        "value": value.as_wire(),
        "before": before.as_wire(),
        // ADR-0193 D19 증보 T2: what the owner sees when a seat opens to teammates.
        "disclosure": {
            "requestsGoToExternalHost": true,
            "usesOwnerSubscription": true,
            "ownerHostMayHoldOtherContext": true,
        },
    })))
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/teammate-calls` (#6760 fix2, ADR-0193 D19 증보 T1).
///
/// The per-channel teammate-call value of every member's own external connection seated in this
/// channel — what the owner's settings screen and the mention picker read. Only a person who reads
/// this channel now (an active non-guest member of it, the channel not archived) gets an answer;
/// anyone else — a guest included, so no owner is named to a guest — gets the not-found answer a
/// missing channel gets. Each entry is the agent, its owner and the value: nothing else (no
/// connection, no counts, no seat state beyond "seated here").
pub async fn get_channel_teammate_calls(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_human(&principal, "a member of this channel is required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let actor = principal.member_id;
    let access_layer_enabled = state.channel_access_layer_enabled;
    let values = settle_db(
        "hosted_agent_connections.get_channel_teammate_calls",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !momo_agent::teammate_call::member_reads_channel_now_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    actor,
                )
                .await?
                {
                    return Ok(Err(ApiError::not_found("channel not found")));
                }
                let values = momo_agent::teammate_call::channel_call_values_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                )
                .await?;
                let mut said = Vec::with_capacity(values.len());
                for entry in values {
                    let tier = said_read_tier_in_tx(
                        conn,
                        workspace_id,
                        entry.agent_member_id,
                        channel_id,
                        access_layer_enabled,
                    )
                    .await?;
                    said.push((entry, tier));
                }
                Ok(Ok(said))
            })
        })
        .await,
    )?;
    Ok(Json(json!({
        "channelId": channel_id,
        "agents": values
            .iter()
            .map(|(entry, read_tier)| {
                // #6976 (ADR-0193 D19 증보 T2): what THIS reader's call would do here — the
                // app-attached owner gate, the agent's seat, then the mention pass's own
                // `teammate_route` — never the reason a call is closed.
                let call = momo_agent::teammate_call::reader_call(entry, actor);
                json!({
                    "agentMemberId": entry.agent_member_id,
                    "ownerMemberId": entry.owner_member_id,
                    "value": entry.value.as_wire(),
                    "canCall": call.can_call,
                    "confirmFirst": call.confirm_first,
                    "readTier": read_tier.as_str(),
                })
            })
            .collect::<Vec<_>>(),
    })))
}

/// `GET /v1/workspaces/{ws}/members/me/personal-external-registration` (#7092, ADR-0162 증보 14
/// EN5 · ADR-0229 R87 · R88).
///
/// One boolean for the caller (may I register an external connection of my own here now) and one
/// optional cell after it (#7247, below). The boolean is
/// the same two checks the personal create runs, in the same order — an active non-guest member,
/// then the workspace switch read through the same fail-closed reader — so the entry the screen
/// locks and the create the server refuses cannot disagree. A guest, an agent bearer and another
/// workspace are refused (403). The switch itself, who set it and when are not part of it.
///
/// #7247: it also carries the one fact the conversation's connect door needs, so the door is not
/// judged from the admin list (which a member reads without `oauthAvailable`) — see
/// [`personal_registration_body`].
pub async fn personal_registration(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_human(&principal, "a person reads their own registration")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let oauth_switch_on = state.agent_port.config.oauth.is_enabled();
    let can_register = settle_db(
        "hosted_agent_connections.personal_registration",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let standing = active_workspace_role(conn, workspace_id, member_id).await?;
                if !matches!(standing, Some(role) if role != momo_auth::WorkspaceRole::Guest) {
                    return Ok(Err(ApiError::forbidden(
                        "non-guest workspace member required",
                    )));
                }
                let settings = momo_settings::read_workspace_settings(conn, workspace_id).await?;
                let open =
                    momo_settings::member_personal_hosted_connections_enabled(settings.as_ref());
                Ok(Ok(open))
            })
        })
        .await,
    )?;
    Ok(Json(personal_registration_body(
        can_register,
        oauth_switch_on,
        PERSONAL_OAUTH_CREATE_OPEN,
    )))
}

/// #7247 (ADR-0162 증보 14 EN3): does the personal create take `authMode: oauth`? Not yet — the
/// personal arm of [`create`] is static bearer only. The server slot that opens a member's own OAuth
/// registration sets this to `true` in the same change. Until then the member read never says the
/// OAuth arm is usable, so a door it opens is not one the create then refuses.
pub const PERSONAL_OAUTH_CREATE_OPEN: bool = false;

/// The member read's body. `oauthAvailable` (ADR-0162 증보 11 P2: once personal registration is
/// open, a non-guest who may register reads it too) is attached only when this caller may register
/// here now, the server's OAuth switch is on and the personal create takes OAuth. Absent — not
/// `false` — otherwise, so a disabled server's answer is byte for byte what it was. It is this
/// caller's value, not a server listing: the admin list keeps its own cell for an admin only.
fn personal_registration_body(
    can_register: bool,
    oauth_switch_on: bool,
    personal_oauth_open: bool,
) -> serde_json::Value {
    let mut body = json!({ "canRegister": can_register });
    if can_register && oauth_switch_on && personal_oauth_open {
        body["oauthAvailable"] = json!(true);
    }
    body
}

/// `GET /v1/workspaces/{ws}/hosted-agent-connections/{connection}/teammate-calls` (#6976,
/// ADR-0193 D19 증보 T1).
///
/// The owner's settings card: every channel the connection is seated in now (an active
/// connection's approved set, live public/private channels only) with its value. Only the
/// connection's active non-guest owner gets an answer — anyone else, an admin included, gets the
/// not-found answer a missing connection gets (the same as setting a value). `readTier` is sent
/// only for a channel the owner reads now. No channel name, no counts.
pub async fn get_connection_teammate_calls(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_human(&principal, "the connection's owner is required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let actor = principal.member_id;
    let access_layer_enabled = state.channel_access_layer_enabled;
    let channels = settle_db(
        "hosted_agent_connections.get_connection_teammate_calls",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(channels) = momo_agent::teammate_call::connection_channel_values_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found("hosted connection not found")));
                };
                let mut said = Vec::with_capacity(channels.len());
                for entry in channels {
                    let tier = said_read_tier_in_tx(
                        conn,
                        workspace_id,
                        entry.agent_member_id,
                        entry.channel_id,
                        access_layer_enabled,
                    )
                    .await?;
                    said.push((entry, tier));
                }
                Ok(Ok(said))
            })
        })
        .await,
    )?;
    Ok(Json(json!({
        "connectionId": connection_id,
        "channels": channels
            .iter()
            .map(|(entry, read_tier)| {
                let mut value = json!({
                    "channelId": entry.channel_id,
                    "value": entry.value.as_wire(),
                    "ownerInChannel": entry.owner_reads_now,
                });
                if entry.owner_reads_now {
                    value["readTier"] = json!(read_tier.as_str());
                }
                value
            })
            .collect::<Vec<_>>(),
    })))
}

/// The `readTier` the two teammate-call reads and an approving seat (ADR-0162 증보 20) say for one
/// seat (#7085): the floor the Agent Port reads enforce there
/// ([`crate::routes::agent_port_tools::agent_port_floor_in_tx`] — the same judgment, the same
/// access-layer switch), in tier words.
pub(crate) async fn said_read_tier_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    access_layer_enabled: bool,
) -> Result<momo_agent::ChannelReadTier, momo_db::DbError> {
    let floor = crate::routes::agent_port_tools::agent_port_floor_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        channel_id,
        access_layer_enabled,
    )
    .await?;
    Ok(momo_agent::teammate_call::reported_read_tier(floor))
}

/// `message.props.source` of the seat-request card a personal connection's owner raises (PX2).
pub const SEAT_REQUEST_CARD_SOURCE: &str = "server.hosted_seat_request.v1";
const SEAT_REQUEST_CARD_PENDING_BODY: &str =
    "개인 에이전트를 이 채널에 앉히는 요청이에요. 공간 관리자가 결정해요.";
const SEAT_REQUEST_CARD_WITHDRAWN_BODY: &str = "개인 에이전트를 이 채널에 앉히는 요청을 거뒀어요.";
const SEAT_REQUEST_CARD_APPROVED_BODY: &str = "개인 에이전트를 이 채널에 앉히는 요청이 승인됐어요.";
const SEAT_REQUEST_CARD_DECLINED_BODY: &str = "개인 에이전트를 이 채널에 앉히는 요청이 거부됐어요.";

/// Ask for a seat of somebody's own agent in one channel (R91): the pending row and, when it is new, the one card in that
/// channel and its audit row. `actor` is the connection's owner. Whoever asks by the route and an agent that came in by its
/// maker's own invite (ADR-0162 증보 18, #8092) leave the same words.
pub(crate) async fn raise_seat_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    channel_id: Uuid,
    actor: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<momo_agent::teammate_call::SeatRequestOutcome, DbError> {
    use momo_agent::teammate_call::SeatRequestOutcome;
    let outcome = momo_agent::teammate_call::request_seat_in_tx(
        conn,
        workspace_id,
        connection_id,
        channel_id,
        actor,
    )
    .await?;
    let SeatRequestOutcome::Created { id, has_guests } = outcome else {
        return Ok(outcome);
    };
    // The request above locked this row, so it is there.
    let agent_member_id = get_hosted_connection_in_tx(conn, workspace_id, connection_id)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?
        .agent_member_id;
    momo_messaging::send_thread_notice_in_tx(
        conn,
        workspace_id,
        momo_messaging::NewMessage {
            channel_id,
            author_member_id: actor,
            message_type: momo_messaging::MessageType::System,
            body: Some(SEAT_REQUEST_CARD_PENDING_BODY.to_string()),
            props: json!({
                "source": SEAT_REQUEST_CARD_SOURCE,
                "seat_request_id": id,
                "connection_id": connection_id,
                "agent_member_id": agent_member_id,
                "requested_by_member_id": actor,
                "has_guests": has_guests,
                "status": momo_agent::teammate_call::SEAT_REQUEST_STATUS_PENDING,
                "decided_at": serde_json::Value::Null,
            }),
            root_id: None,
            reply_to_id: None,
            client_msg_id: Some(id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "hosted_agent.seat.requested")
            .by(actor)
            .about(agent_member_id)
            .target("hosted_agent_connection", connection_id)
            .via_token(via_token_id)
            .with_schema(
                "momo.hosted_agent.seat_request.v1",
                json!({
                    "seat_request_id": id,
                    "channel_id": channel_id,
                    "has_guests": has_guests,
                }),
            ),
    )
    .await?;
    Ok(outcome)
}

/// `POST /v1/workspaces/{ws}/hosted-agent-connections/{connection}/seat-requests` (#6760,
/// ADR-0162 증보 13 PX2 · ADR-0229 R91).
///
/// Body `{"channelId": "…"}`. The connection's active non-guest owner, an active member of
/// that live non-DM channel, **requests** a seat — nothing more: the approved set, the inbox
/// and the jobs are untouched until another approver decides ([`decide_seat_request`]). One
/// card in the channel shows the request (with `hasGuests` when the room has a guest); the
/// same request again answers the pending one.
pub async fn request_seat(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
    Json(request): Json<serde_json::Value>,
) -> Result<Response, ApiError> {
    require_human(&principal, "the connection's owner is required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let Some(channel_id) = request
        .get("channelId")
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
    else {
        return Err(ApiError::bad_request("channelId is required"));
    };
    if request.as_object().is_some_and(|object| object.len() != 1) {
        return Err(ApiError::bad_request("only channelId may be sent"));
    }
    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let (status, id, has_guests) = settle_db(
        "hosted_agent_connections.request_seat",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                use momo_agent::teammate_call::SeatRequestOutcome;
                match raise_seat_request_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    channel_id,
                    actor,
                    via_token_id,
                )
                .await?
                {
                    SeatRequestOutcome::Created { id, has_guests } => {
                        Ok(Ok((StatusCode::CREATED, id, Some(has_guests))))
                    }
                    SeatRequestOutcome::AlreadyPending { id } => Ok(Ok((StatusCode::OK, id, None))),
                    SeatRequestOutcome::NotOwner | SeatRequestOutcome::ChannelNotEligible => {
                        Ok(Err(ApiError::not_found(
                            "hosted connection or channel not found",
                        )))
                    }
                    SeatRequestOutcome::AlreadySeated => Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "the connection is already seated in this channel",
                    ))),
                    SeatRequestOutcome::ConnectionNotReady => Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "the connection is not detected or active",
                    ))),
                }
            })
        })
        .await,
    )?;
    let mut body = json!({ "seatRequestId": id, "channelId": channel_id, "status": "pending" });
    if let Some(has_guests) = has_guests {
        body["hasGuests"] = json!(has_guests);
    }
    Ok((status, Json(body)).into_response())
}

/// `GET /v1/workspaces/{ws}/hosted-agent-connections/{connection}/seat-requests` (#7108,
/// ADR-0229 R97).
///
/// The requester's own seat requests on this connection — pending and decided, newest first:
/// channel, status, when it was made and when it was decided. Only the connection's active
/// non-guest owner gets an answer, and only rows they requested in channels they are an active
/// member of now; anyone else — an admin included — gets the not-found answer a missing
/// connection gets. No decider, no channel name, no count beyond the listed rows.
pub async fn list_own_seat_requests(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_human(&principal, "the connection's owner is required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let actor = principal.member_id;
    let requests = settle_db(
        "hosted_agent_connections.list_own_seat_requests",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match momo_agent::teammate_call::own_seat_requests_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?
                {
                    Some(requests) => Ok(Ok(requests)),
                    None => Ok(Err(ApiError::not_found("hosted connection not found"))),
                }
            })
        })
        .await,
    )?;
    Ok(Json(json!({
        "connectionId": connection_id,
        "seatRequests": requests
            .iter()
            .map(|request| json!({
                "seatRequestId": request.id,
                "channelId": request.channel_id,
                "status": request.status,
                "requestedAt": request
                    .created_at
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                "decidedAt": request
                    .decided_at
                    .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
            }))
            .collect::<Vec<_>>(),
    })))
}

#[derive(Debug)]
enum WithdrawSeatTxError {
    Api(ApiError),
    Db(momo_db::DbError),
}

impl From<momo_db::DbError> for WithdrawSeatTxError {
    fn from(err: momo_db::DbError) -> Self {
        Self::Db(err)
    }
}

/// Strictly accept either an empty request body or an empty JSON object `{}`.
/// Rejects any extra keys (for example batch arrays or override flags) with `400 invalid_request`.
pub(crate) fn parse_withdraw_seat_request_body(bytes: &[u8]) -> Result<(), ApiError> {
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(());
    }
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "withdraw request body must be empty or an empty JSON object",
        )
    })?;
    let Some(object) = value.as_object() else {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "withdraw request body must be empty or an empty JSON object",
        ));
    };
    if !object.is_empty() {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "withdraw request accepts no body fields",
        ));
    }
    Ok(())
}

/// `POST /v1/workspaces/{ws}/hosted-agent-connections/{connection}/seat-requests/{request}/withdraw`
/// (#7527, AI-E3).
///
/// The requester withdraws **one** of their own still-pending personal seat requests.
/// Checks full person session (`FullPersonSession`), workspace, connection id, current active
/// non-guest connection owner, requester id, and request id. Locks the single `hosted_seat_request`
/// row (`FOR UPDATE OF r`), transitions only `pending` -> `withdrawn` with `decided_by_member_id =
/// NULL` and `decided_at = now()`, updates that request's in-channel card in place (zero new
/// messages, zero notifications, zero jobs, zero membership/permission changes), and writes one
/// audit row. Withdrawing the same already-`withdrawn` request a second time is idempotent (0 DB
/// writes, 0 extra audits); an already `approved`/`declined`/`cancelled` request returns
/// `409 seat_request_already_decided` without altering the settled decision.
pub async fn withdraw_own_seat_request(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, connection, seat_request)): Path<(String, String, String)>,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_human(&principal, "the connection's owner is required")?;
    if full_person_session.is_none() {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            "forbidden",
            "a full human session is required",
        ));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let request_id = path_uuid(&seat_request, "invalid seat request id")?;
    parse_withdraw_seat_request_body(&body)?;

    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let message_refs_enabled = state.message_refs_enabled;

    let outcome = momo_db::with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                use momo_agent::teammate_call::{
                    WithdrawSeatRequestOutcome, CODE_SEAT_REQUEST_ALREADY_DECIDED,
                    SEAT_REQUEST_STATUS_WITHDRAWN,
                };
                match momo_agent::teammate_call::withdraw_own_seat_request_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    request_id,
                    actor,
                )
                .await?
                {
                    WithdrawSeatRequestOutcome::Withdrawn(row) => {
                        momo_messaging::settle_hosted_seat_request_card_in_tx(
                            conn,
                            workspace_id,
                            row.channel_id,
                            row.id,
                            SEAT_REQUEST_STATUS_WITHDRAWN,
                            row.decided_at,
                            Some(SEAT_REQUEST_CARD_WITHDRAWN_BODY),
                            momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
                        )
                        .await?;
                        write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "hosted_agent.seat.withdrawn")
                                .by(actor)
                                .about(row.agent_member_id)
                                .target("hosted_agent_connection", connection_id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.hosted_agent.seat_withdraw.v1",
                                    json!({
                                        "seat_request_id": row.id,
                                        "channel_id": row.channel_id,
                                    }),
                                ),
                        )
                        .await?;
                        Ok(row)
                    }
                    WithdrawSeatRequestOutcome::AlreadyWithdrawn(row) => Ok(row),
                    WithdrawSeatRequestOutcome::AlreadyDecided { .. } => {
                        Err(WithdrawSeatTxError::Api(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_SEAT_REQUEST_ALREADY_DECIDED,
                            "this seat request has already been decided",
                        )))
                    }
                    WithdrawSeatRequestOutcome::NotFound => Err(WithdrawSeatTxError::Api(
                        ApiError::not_found("seat request not found"),
                    )),
                }
            })
        },
    )
    .await;

    let row = match outcome {
        Ok(row) => row,
        Err(WithdrawSeatTxError::Api(err)) => return Err(err),
        Err(WithdrawSeatTxError::Db(err)) => {
            return Err(settle_db::<()>(
                "hosted_agent_connections.withdraw_own_seat_request",
                Err(err),
            )
            .unwrap_err());
        }
    };

    Ok(Json(json!({
        "seatRequestId": row.id,
        "channelId": row.channel_id,
        "status": momo_agent::teammate_call::SEAT_REQUEST_STATUS_WITHDRAWN,
        "decidedAt": row
            .decided_at
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    })))
}

/// `POST /v1/workspaces/{ws}/hosted-seat-requests/{request}/decision` (#6760, ADR-0162 증보 13
/// PX2 · ADR-0229 R92).
///
/// Body `{"approve": true | false}`. The decider is today's channel approver, unchanged (증보 5
/// G2 · G3): a **workspace admin who is an active member of that channel**. Someone outside the
/// channel — an admin included — gets the not-found answer; a member who is not a workspace
/// admin (a channel admin role alone included) is refused; the connection's owner and the
/// requester cannot decide their own request (자기 승인 0). Approval seats exactly that one
/// channel through the existing writer (`grant_hosted_channels_in_tx`); a connection that is not
/// active, or a channel the agent may not be seated in, answers 409 and changes nothing.
/// #7526 (AI-E2 AC 2 & AC 4): confirm actual permissions (active proved
/// connection, live active token, active unpaused agent with standing owner,
/// valid scopes, and resolvable channel read tier) before approving a personal
/// seat request. Fails closed (`409`, zero writes) whenever actual permissions
/// cannot be confirmed.
async fn verify_personal_seat_permissions_for_approval_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    access_layer_enabled: bool,
) -> Result<Result<RawChannelReadGrantState, ApiError>, DbError> {
    let conn_row = sqlx::query(
        "SELECT status::text AS status, \
                (proved_at IS NOT NULL) AS proved, \
                approved_scopes, \
                active_token_id \
           FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2 AND agent_member_id = $3 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(conn_row) = conn_row else {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CONNECTION_NOT_READY,
            "the connection is not active or cannot be seated in this channel",
        )));
    };
    let status: String = conn_row.try_get("status")?;
    let proved: bool = conn_row.try_get("proved")?;
    let approved_scopes: Vec<String> = conn_row.try_get("approved_scopes")?;
    let active_token_id: Option<Uuid> = conn_row.try_get("active_token_id")?;
    if active_token_id.is_none() {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CONNECTION_NOT_READY,
            "the connection has no active credential; cannot confirm actual permissions",
        )));
    }
    if status != "active" || !proved {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CONNECTION_NOT_READY,
            "the connection is not active or cannot be seated in this channel",
        )));
    }
    let token_scopes: Option<Vec<String>> = sqlx::query_scalar(concat!(
        "SELECT t.scopes \
           FROM hosted_agent_connection hc \
           JOIN token t ON t.workspace_id = hc.workspace_id AND t.id = hc.active_token_id \
          WHERE hc.workspace_id = $1 AND hc.id = $2 AND hc.agent_member_id = $3 \
            AND ",
        momo_wire::hosted_attached_sql!(),
        " \
          FOR SHARE OF t",
    ))
    .bind(workspace_id)
    .bind(connection_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(token_scopes) = token_scopes else {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CONNECTION_NOT_READY,
            "the connection credential is inactive; cannot confirm actual permissions",
        )));
    };
    let agent_ready: Option<bool> = sqlx::query_scalar(
        "SELECT ( \
           m.kind = 'agent' \
           AND m.status = 'active' \
           AND m.deleted_at IS NULL \
           AND wm.member_id IS NOT NULL \
           AND COALESCE(ap.paused, true) = false \
           AND a.personal_external_owner_id IS NOT NULL \
           AND EXISTS ( \
             SELECT 1 FROM member om \
               JOIN workspace_membership owm \
                 ON owm.workspace_id = om.workspace_id \
                AND owm.member_id = om.id \
              WHERE om.workspace_id = m.workspace_id \
                AND om.id = a.personal_external_owner_id \
                AND om.kind = 'human' \
                AND om.status = 'active' \
                AND om.deleted_at IS NULL \
                AND owm.role <> 'guest' \
           ) \
         ) \
           FROM member m \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
           LEFT JOIN agent a \
             ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
           LEFT JOIN agent_profile ap \
             ON ap.workspace_id = m.workspace_id AND ap.agent_member_id = m.id \
          WHERE m.workspace_id = $1 AND m.id = $2 \
          FOR SHARE OF m",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if agent_ready != Some(true) {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CONNECTION_NOT_READY,
            "the personal agent or its owner is not currently active",
        )));
    }
    let raw_read_state = load_raw_channel_read_grant_for_quick_add_in_tx(
        conn,
        workspace_id,
        channel_id,
        agent_member_id,
        true,
    )
    .await?;
    match evaluate_personal_seat_scopes_and_read_tier(
        &approved_scopes,
        &token_scopes,
        map_raw_read_grant(raw_read_state),
        access_layer_enabled,
    ) {
        Ok(_) => Ok(Ok(raw_read_state)),
        Err(QuickAddScopeError::ReadTierUnresolvable) => Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_READ_TIER_UNRESOLVABLE,
            "actual channel read tier cannot be confirmed; approval refused",
        ))),
        Err(QuickAddScopeError::ScopeCombinationNotEligible) => Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_SCOPE_COMBINATION_NOT_ELIGIBLE,
            "actual connection scopes or initial read-tier floor cannot be confirmed; approval refused",
        ))),
    }
}

pub async fn decide_seat_request(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, seat_request)): Path<(String, String)>,
    Json(request): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_human(&principal, "a workspace admin in this channel is required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let request_id = path_uuid(&seat_request, "invalid seat request id")?;
    let Some(approve) = request.get("approve").and_then(serde_json::Value::as_bool) else {
        return Err(ApiError::bad_request("approve must be true or false"));
    };
    if request.as_object().is_some_and(|object| object.len() != 1) {
        return Err(ApiError::bad_request("only approve may be sent"));
    }
    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let access_layer_enabled = state.channel_access_layer_enabled;
    let message_refs_enabled = state.message_refs_enabled;
    let status = settle_db(
        "hosted_agent_connections.decide_seat_request",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                use momo_agent::teammate_call::SeatDecider;
                // Lock order (deadlock-free with remove_member, leave_channel_in_tx,
                // lock_channel_archive_target_in_tx, hosted_team_quick_add,
                // terminate_workspace_membership_in_tx, change_workspace_role_in_tx, and
                // retire_personal_external_connections_for_departed_owner_in_tx):
                //   L0: workspace membership state lock (`lock_membership_state_shared`,
                //       serializes against exclusive `lock_membership_mutation` while
                //       staying concurrent with peer seat decisions)
                //   L1: decider's channel `membership` (`FOR SHARE`)
                //   L2: decider's `workspace_membership` (`FOR UPDATE`) + `member` (`FOR NO KEY UPDATE`)
                //   L3: target `channel` (`FOR SHARE`, on approve — serializes with archive/auto-archive)
                //   L4: `hosted_agent_connection` (`FOR UPDATE`, on approve)
                //   L5: `hosted_seat_request` (`FOR UPDATE`)
                //   L6: target agent's `membership` (`FOR NO KEY UPDATE OF m` inside
                //       `grant_hosted_channels_in_tx` for private/unlisted channels)
                // Holding L0 + L1 + L2 across the full transaction guarantees a concurrent leave,
                // channel removal, suspension, workspace removal, or demotion cannot commit
                // underneath a pending approval.
                // Holding L3 across the approval transaction guarantees a concurrent channel
                // archive cannot commit underneath a pending approval (ADR-0229 D1-8 · R24).
                let Some((target_channel_id, target_connection_id)) =
                    momo_agent::teammate_call::peek_pending_seat_request_target_in_tx(
                        conn,
                        workspace_id,
                        request_id,
                    )
                    .await?
                else {
                    return Ok(Err(ApiError::not_found("seat request not found")));
                };
                momo_settings::lock_membership_state_shared(conn, workspace_id).await?;
                let actor_in_channel_locked =
                    momo_agent::teammate_call::lock_actor_channel_membership_in_tx(
                        conn,
                        workspace_id,
                        target_channel_id,
                        actor,
                    )
                    .await?;
                if !actor_in_channel_locked {
                    return Ok(Err(ApiError::not_found("seat request not found")));
                }
                let locked_role = active_workspace_role_for_update(conn, workspace_id, actor)
                    .await
                    .map_err(momo_db::DbError::from)?;
                let actor_is_active_human: bool = sqlx::query_scalar(
                    "SELECT EXISTS ( \
                        SELECT 1 FROM member \
                         WHERE workspace_id = $1 AND id = $2 \
                           AND kind = 'human' AND status = 'active' AND deleted_at IS NULL \
                     )",
                )
                .bind(workspace_id)
                .bind(actor)
                .fetch_one(&mut *conn)
                .await?;
                let is_admin =
                    actor_is_active_human && locked_role.is_some_and(|role| role.is_admin());
                if !is_admin {
                    return Ok(Err(ApiError::forbidden(
                        "a workspace admin in this channel is required",
                    )));
                }
                let channel_archived = if approve {
                    let archived = momo_messaging::channel_archived_share_in_tx(
                        conn,
                        workspace_id,
                        target_channel_id,
                    )
                    .await?;
                    let _ = sqlx::query_scalar::<_, Uuid>(
                        "SELECT id FROM hosted_agent_connection \
                          WHERE workspace_id = $1 AND id = $2 \
                          FOR UPDATE",
                    )
                    .bind(workspace_id)
                    .bind(target_connection_id)
                    .fetch_optional(&mut *conn)
                    .await?;
                    archived
                } else {
                    false
                };
                let Some((seat, actor_in_channel, owner)) =
                    momo_agent::teammate_call::lock_pending_seat_request_in_tx(
                        conn,
                        workspace_id,
                        request_id,
                        actor,
                    )
                    .await?
                else {
                    return Ok(Err(ApiError::not_found("seat request not found")));
                };
                match momo_agent::teammate_call::seat_decider(
                    actor,
                    actor_in_channel && actor_in_channel_locked,
                    is_admin,
                    owner,
                    seat.requested_by_member_id,
                ) {
                    SeatDecider::Hidden => {
                        return Ok(Err(ApiError::not_found("seat request not found")))
                    }
                    SeatDecider::NotAdmin => {
                        return Ok(Err(ApiError::forbidden(
                            "a workspace admin in this channel is required",
                        )))
                    }
                    SeatDecider::SelfApproval => {
                        return Ok(Err(ApiError::coded(
                            StatusCode::FORBIDDEN,
                            momo_agent::teammate_call::CODE_SEAT_REQUEST_SELF_APPROVAL,
                            "another approver decides a seat for your own connection",
                        )))
                    }
                    SeatDecider::Allowed => {}
                }
                if approve
                    && momo_agent::invocation_widening_blocked_in_tx(
                        conn,
                        workspace_id,
                        seat.agent_member_id,
                    )
                    .await?
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        momo_agent::CODE_CLASSIFICATION_PENDING,
                        "agent classification is pending; resolve classification before widening the connection channel range",
                    )));
                }
                let status = if approve {
                    // ADR-0229 D1-8 · R24 (#7526 r3 High 1): refuse new seat approvals on
                    // archived channels BEFORE any write using the post-wait locked channel
                    // state (`L3` above; re-lock defensively if `seat.channel_id` ever differed).
                    let archived = if seat.channel_id == target_channel_id {
                        channel_archived
                    } else {
                        momo_messaging::channel_archived_share_in_tx(
                            conn,
                            workspace_id,
                            seat.channel_id,
                        )
                        .await?
                    };
                    if archived {
                        return Ok(Err(crate::routes::messages::channel_archived_refusal()));
                    }
                    let raw_read_state = match verify_personal_seat_permissions_for_approval_in_tx(
                        conn,
                        workspace_id,
                        seat.connection_id,
                        seat.agent_member_id,
                        seat.channel_id,
                        access_layer_enabled,
                    )
                    .await?
                    {
                        Ok(state) => state,
                        Err(err) => return Ok(Err(err)),
                    };
                    let granted = momo_auth::grant_hosted_channels_in_tx(
                        conn,
                        workspace_id,
                        seat.connection_id,
                        seat.agent_member_id,
                        &[seat.channel_id],
                    )
                    .await
                    .map_err(momo_db::DbError::from)?;
                    if granted.is_none() {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "the connection is not active or cannot be seated in this channel",
                        )));
                    }
                    // ADR-0162 N2 · 증보 13 PX2 · ADR-0229 D3 (#7526 High 1): persist the
                    // initial ① (`mention_thread`) floor in the same transaction for seats
                    // with no prior read-grant rows so turning off the access layer later
                    // never reopens past channel history. Existing live grants and revocations
                    // are preserved untouched.
                    if should_persist_initial_personal_seat_tier1(raw_read_state) {
                        ensure_initial_mention_thread_read_grant_in_tx(
                            conn,
                            workspace_id,
                            seat.channel_id,
                            seat.agent_member_id,
                            actor,
                        )
                        .await?;
                    }
                    "approved"
                } else {
                    "declined"
                };
                let Some(decided_at) = momo_agent::teammate_call::settle_seat_request_in_tx(
                    conn,
                    workspace_id,
                    &seat,
                    actor,
                    status,
                )
                .await?
                else {
                    return Err(momo_db::DbError::from(momo_db::sqlx::Error::RowNotFound));
                };
                momo_messaging::settle_hosted_seat_request_card_in_tx(
                    conn,
                    workspace_id,
                    seat.channel_id,
                    seat.id,
                    status,
                    decided_at,
                    Some(if approve {
                        SEAT_REQUEST_CARD_APPROVED_BODY
                    } else {
                        SEAT_REQUEST_CARD_DECLINED_BODY
                    }),
                    momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(
                        workspace_id,
                        if approve {
                            "hosted_agent.seat.approved"
                        } else {
                            "hosted_agent.seat.declined"
                        },
                    )
                    .by(actor)
                    .about(seat.agent_member_id)
                    .target("hosted_agent_connection", seat.connection_id)
                    .via_token(via_token_id)
                    .with_schema(
                        "momo.hosted_agent.seat_decision.v1",
                        json!({
                            "seat_request_id": seat.id,
                            "channel_id": seat.channel_id,
                            "requested_by_member_id": seat.requested_by_member_id,
                        }),
                    ),
                )
                .await?;
                Ok(Ok(status))
            })
        })
        .await,
    )?;
    Ok(Json(
        json!({ "seatRequestId": request_id, "status": status }),
    ))
}

/// `POST /v1/workspaces/{ws}/teammate-forwards/{forward}/decision` (#6760, ADR-0193 D19 증보 T3 ·
/// ADR-0229 R90).
///
/// Body `{"forward": true | false}`. The connection's active owner alone decides; anyone else —
/// the requester, an admin, another member — gets the not-found answer. Just before forwarding
/// the server re-checks the five facts (connection active · seat valid · value still 「확인 뒤
/// 전달」 · requester still a non-guest member · channel not archived) and then the mention's own
/// gate chain; only then is **exactly one** job made, under the trigger's run key, carrying the
/// requester and the forwarding owner. Not forwarding, a passed deadline (closed quietly — the
/// deadline is judged here, nothing sweeps it), a failed re-check, or a called message edited
/// since the request (its body is pinned on the request; audit outcome `body_changed`) makes zero. The same decision
/// sent again changes nothing. Every outcome leaves one teammate-call audit row (PX6), never the
/// request text.
pub async fn decide_teammate_forward(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, forward)): Path<(String, String)>,
    Json(request): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_human(&principal, "the connection's owner is required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let forward_id = path_uuid(&forward, "invalid forward id")?;
    let Some(forward) = request.get("forward").and_then(serde_json::Value::as_bool) else {
        return Err(ApiError::bad_request("forward must be true or false"));
    };
    if request.as_object().is_some_and(|object| object.len() != 1) {
        return Err(ApiError::bad_request("only forward may be sent"));
    }
    let actor = principal.member_id;
    let job_state = state.clone();
    let status = settle_db(
        "hosted_agent_connections.decide_teammate_forward",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                use momo_agent::teammate_call::{ForwardDecision, TeammateCallValue};
                let decision = momo_agent::teammate_call::decide_forward_in_tx(
                    conn,
                    workspace_id,
                    forward_id,
                    actor,
                    forward,
                )
                .await?;
                let (request, outcome) = match decision {
                    ForwardDecision::NotFound => {
                        return Ok(Err(ApiError::not_found("forward request not found")))
                    }
                    ForwardDecision::AlreadyDecided => return Ok(Ok("decided")),
                    ForwardDecision::Expired(request) => (request, "expired"),
                    ForwardDecision::Declined(request) => (request, "declined"),
                    ForwardDecision::Stale(request) => (request, "stale_zero"),
                    ForwardDecision::Forwarded(request) => {
                        use crate::routes::agent_mentions::ForwardedJob;
                        let job =
                            crate::routes::agent_mentions::enqueue_forwarded_teammate_job_in_tx(
                                conn,
                                &job_state,
                                workspace_id,
                                &request,
                            )
                            .await?;
                        if let ForwardedJob::Queued(_) = job {
                            (request, "forwarded")
                        } else {
                            momo_agent::teammate_call::close_forward_without_job_in_tx(
                                conn,
                                workspace_id,
                                request.id,
                            )
                            .await?;
                            // 「글이 바뀜」: what the owner confirmed is not what would leave.
                            if job == ForwardedJob::BodyChanged {
                                (request, "body_changed")
                            } else {
                                (request, "stale_zero")
                            }
                        }
                    }
                };
                momo_agent::teammate_call::record_teammate_call_in_tx(
                    conn,
                    workspace_id,
                    request.requester_member_id,
                    request.channel_id,
                    request.agent_member_id,
                    Some(request.connection_id),
                    Some(TeammateCallValue::ConfirmFirst),
                    outcome,
                    // The row's actor is the requester; the owner's token is not theirs.
                    None,
                )
                .await?;
                // #6760 fix2 (T3): the teammate is told once when their call ends without being
                // forwarded — not forwarded, past its deadline, or the called message changed.
                if let Some(end) = crate::routes::agent_mentions::ForwardEnd::from_outcome(outcome)
                {
                    crate::routes::agent_mentions::forward_end_notice_in_tx(
                        conn,
                        workspace_id,
                        &request,
                        end,
                    )
                    .await?;
                }
                Ok(Ok(match outcome {
                    "forwarded" => "forwarded",
                    "declined" => "declined",
                    "expired" => "expired",
                    _ => "cancelled",
                }))
            })
        })
        .await,
    )?;
    Ok(Json(json!({ "forwardId": forward_id, "status": status })))
}

/// #6760: the teammate-job guard (ADR-0162 증보 13 PX5 ① ② ③) is in this server — the closed
/// tool list (`agent_port_tools::teammate_job_tool_gate`), the read intersection
/// (`oort_conversation_read` · the claim's and `oort_job_start`'s content check · the claim
/// predicate's caller-membership arm) and the reply place (`oort_message_post`). So all three
/// values may be chosen. Setting this back to `false` closes the two teammate values again.
const TEAMMATE_CALL_GUARD_READY: bool = true;
/// 409 code while [`TEAMMATE_CALL_GUARD_READY`] is false.
pub(crate) const TEAMMATE_CALL_GUARD_PENDING: &str = "teammate_call_guard_pending";

pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<HostedAgentConnectionListResponse>, ApiError> {
    require_human(&principal, "human workspace member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor = principal.member_id;
    let doorbell_enabled = state.webhook.doorbell_enabled;
    let claude_enabled = state.agent_port.config.claude_subscription_agents_enabled;
    let liveness_thresholds = crate::config::liveness_thresholds();
    let wake_on = state.agent_wake.is_some();
    // ADR-0162 증보 11 OA1 · P2: the one cell that tells the admin screen whether
    // to offer the OAuth arm. Absent — not `false` — while the switch is off, so
    // a disabled server's list is byte for byte what it was. A server setting,
    // so it is attached for an admin caller only (#6651): a non-admin member
    // reads their own personal connections and nothing about the server.
    let oauth_switch_on = state.agent_port.config.oauth.is_enabled();
    let (dtos, caller_is_admin) = settle_db(
        "hosted_agent_connections.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(qual) = member_qualification_in_tx(conn, workspace_id, actor).await?
                else {
                    return Ok(Err(ApiError::forbidden("not an active workspace member")));
                };
                if !qual.is_active_non_guest_human() {
                    return Ok(Err(ApiError::forbidden(
                        "active non-guest workspace member required",
                    )));
                }
                let caller_is_admin =
                    expire_waiting_oauth_connections_as_admin_in_tx(conn, workspace_id, actor)
                        .await?;
                let all_rows = list_hosted_connections_in_tx(conn, workspace_id).await?;
                // #6651 (ADR-0229 D1-3 · R04 · Acceptance #2 · #7): filter rows
                // BEFORE attaching doorbell/liveness so non-owner admins and
                // teammates receive 0 personal connections belonging to others,
                // while personal owners (even non-admin members) see their own.
                let mut rows = Vec::with_capacity(all_rows.len());
                for row in all_rows {
                    let Some(subject) = load_agent_subject_any_status_in_tx(
                        conn,
                        workspace_id,
                        row.agent_member_id,
                    )
                    .await?
                    else {
                        continue;
                    };
                    if agent_connection_manager_authorizes(&subject, actor, Some(qual)) {
                        rows.push(row);
                    }
                }
                let doorbells = if doorbell_enabled && !rows.is_empty() {
                    momo_webhook::list_doorbell_projections_in_tx(conn, workspace_id).await?
                } else {
                    Vec::new()
                };
                let mut doorbells = doorbells
                    .into_iter()
                    .collect::<std::collections::HashMap<_, _>>();
                let mut dtos: Vec<HostedAgentConnectionDto> = rows
                    .into_iter()
                    .map(|row| {
                        let id = row.id;
                        attach_doorbell(dto(row), doorbells.remove(&id))
                    })
                    .collect();
                attach_invocation_scopes(conn, workspace_id, &mut dtos, claude_enabled).await?;
                let thresholds = &liveness_thresholds;
                attach_liveness(conn, workspace_id, &mut dtos, thresholds, wake_on).await?;
                Ok(Ok((dtos, caller_is_admin)))
            })
        })
        .await,
    )?;
    Ok(Json(HostedAgentConnectionListResponse {
        connections: dtos,
        oauth_available: (oauth_switch_on && caller_is_admin).then_some(true),
    }))
}

pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<Json<HostedAgentConnectionResponse>, ApiError> {
    require_human(&principal, "human workspace member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let actor = principal.member_id;
    let doorbell_enabled = state.webhook.doorbell_enabled;
    let claude_enabled = state.agent_port.config.claude_subscription_agents_enabled;
    let liveness_thresholds = crate::config::liveness_thresholds();
    let wake_on = state.agent_wake.is_some();
    let (connection, artifacts) = settle_db(
        "hosted_agent_connections.get",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(error) = require_hosted_connection_manager_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?
                {
                    return Ok(Err(error));
                }
                expire_waiting_oauth_connections_as_admin_in_tx(conn, workspace_id, actor).await?;
                let Some(row) =
                    get_hosted_connection_in_tx(conn, workspace_id, connection_id).await?
                else {
                    return Ok(Err(ApiError::not_found("hosted connection not found")));
                };
                let artifacts =
                    list_hosted_artifacts_in_tx(conn, workspace_id, connection_id).await?;
                let doorbell = if doorbell_enabled {
                    momo_webhook::load_doorbell_projection_in_tx(conn, workspace_id, connection_id)
                        .await?
                } else {
                    None
                };
                let mut projected = [attach_doorbell(dto(row), doorbell)];
                attach_invocation_scopes(conn, workspace_id, &mut projected, claude_enabled)
                    .await?;
                let thresholds = &liveness_thresholds;
                attach_liveness(conn, workspace_id, &mut projected, thresholds, wake_on).await?;
                let [projected] = projected;
                Ok(Ok((projected, artifacts)))
            })
        })
        .await,
    )?;
    Ok(Json(HostedAgentConnectionResponse {
        connection,
        cleanup_artifacts: artifact_dtos(artifacts),
    }))
}

/// `GET /v1/workspaces/{ws}/agents/{agent}/liveness` (ADR-0200 D4, #3742).
///
/// What a member's roster row and the agent header read to say "responded n minutes ago /
/// woke but did not collect / no response", in place of "connected". Any active human
/// member who shares a channel with the agent may ask; the answer is the label and when
/// the agent last spoke — never the error code, the doorbell or the ping detail (those
/// are the admin's, on the connection). An agent with no hosted connection and an agent
/// the caller shares no channel with are the same 404, so the route is no probe for
/// "is that agent hosted".
pub async fn agent_liveness(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<AgentLivenessDto>, ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_id = path_uuid(&agent, "invalid agent id")?;
    let viewer = principal.member_id;
    let doorbell_enabled = state.webhook.doorbell_enabled;
    let thresholds = crate::config::liveness_thresholds();
    let cadence_params = momo_agent::CadenceParams::default();
    let wake_on = state.agent_wake.is_some();
    let dto = settle_db(
        "hosted_agent_connections.agent_liveness",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // Taken inside the transaction: a wait for a pool connection must not age it.
                let now = chrono::Utc::now();
                let Some((connection_id, active)) = momo_agent::liveness_target_for_viewer_in_tx(
                    conn,
                    workspace_id,
                    agent_id,
                    viewer,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found("agent not found")));
                };
                // #6651 (ADR-0229 R04 · ADR-0162 N1): connection liveness of a
                // personal agent is visible to its active non-guest owner only;
                // non-owners receive the same non-disclosing 404. The subject is read
                // whatever the agent's own status (a paused, suspended or removed
                // personal agent keeps the owner-only rule), and an agent row that
                // cannot be read closes the door instead of skipping the check.
                let Some(subject) =
                    load_agent_subject_any_status_in_tx(conn, workspace_id, agent_id).await?
                else {
                    return Ok(Err(ApiError::not_found("agent not found")));
                };
                if subject.is_personal() {
                    let qual = member_qualification_in_tx(conn, workspace_id, viewer).await?;
                    if !agent_connection_manager_authorizes(&subject, viewer, qual) {
                        return Ok(Err(ApiError::not_found("agent not found")));
                    }
                }
                let rows =
                    momo_agent::load_liveness_rows_in_tx(conn, workspace_id, &[connection_id])
                        .await?;
                let doorbell = if doorbell_enabled {
                    momo_webhook::load_doorbell_projection_in_tx(conn, workspace_id, connection_id)
                        .await?
                } else {
                    None
                };
                let waiting_since = if active {
                    momo_outbox::list_claimable_hosted_jobs_in_tx(conn, workspace_id, agent_id, 1)
                        .await
                        .map_err(momo_db::DbError::from)?
                        .first()
                        .map(|job| job.created_at)
                } else {
                    None
                };
                let ids = [connection_id];
                let woken = super::agent_wake::woken_in_tx(wake_on, conn, workspace_id, &ids)
                    .await?
                    .remove(&connection_id);
                let fact = momo_agent::DoorbellFact {
                    last_fired_at: doorbell.as_ref().and_then(|bell| bell.last_fired_at),
                    last_status: doorbell.and_then(|bell| bell.last_status),
                };
                let liveness = momo_agent::derive_liveness(
                    now,
                    active,
                    rows.get(&connection_id),
                    &fact,
                    waiting_since,
                    &thresholds,
                    woken.is_some(),
                );
                // ADR-0200 증보 6 (#4621): the beat, from the agent's admitted Agent Port calls.
                // `cadence_for` alone decides whether this connection may be promised one.
                let comes = active && woken.is_none();
                let calls = if comes {
                    cadence_calls(conn, workspace_id, &[agent_id], now, &cadence_params).await?
                } else {
                    std::collections::HashMap::new()
                };
                let cadence = cadence_for(now, comes, calls.get(&agent_id), &cadence_params);
                Ok(Ok(AgentLivenessDto {
                    agent_member_id: agent_id.to_string(),
                    state: liveness.state.as_wire().to_string(),
                    last_signal_at_ms: liveness.last_signal_at.map(super::shared::epoch_ms),
                    cadence: crate::dto::AgentCadenceDto::from(&cadence),
                    wake: woken.map(|woken| woken.to_members()),
                }))
            })
        })
        .await,
    )?;
    Ok(Json(dto))
}

/// What follows a disconnect start that changed something, in the same tenant transaction
/// (HAP-E6): work already handed out to the agent stops here (jobs suppressed, leases
/// released), the eye of a run no longer taken comes off, and one `disconnect_started` audit
/// row names the trigger. Shared by the operator's disconnect and the owner-departure retire
/// below, so the two cannot drift.
async fn settle_disconnect_started_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    started: &HostedDisconnectStarted,
    actor: Uuid,
    via_token_id: Option<Uuid>,
    trigger: &str,
) -> Result<(), momo_db::DbError> {
    let agent_member_id = started.connection.agent_member_id;
    let suppression = take_back_agent_work_in_tx(conn, workspace_id, agent_member_id).await?;
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "hosted_agent.connection.disconnect_started")
            .by(actor)
            .about(agent_member_id)
            .target("hosted_agent_connection", started.connection.id)
            .via_token(via_token_id)
            .with_schema(
                "momo.hosted_agent.connection.disconnect_started.v1",
                json!({
                    "status": "cleanup_pending",
                    "revoked_credential_count": started.revoked_credential_count,
                    "suppressed_job_count": suppression.suppressed_jobs,
                    "released_lease_count": suppression.released_leases,
                    "artifact_count": started.artifacts.len(),
                    "trigger": trigger
                }),
            ),
    )
    .await?;
    Ok(())
}

/// The work already handed out to an agent that is no longer connected: jobs suppressed, leases
/// released, and the eye of a run no longer taken off (ADR-0200 증보 8 L3, #6067).
async fn take_back_agent_work_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<momo_outbox::HostedWorkSuppression, momo_db::DbError> {
    let suppression =
        momo_outbox::suppress_hosted_agent_jobs_in_tx(conn, workspace_id, agent_member_id)
            .await
            .map_err(momo_db::DbError::from)?;
    momo_messaging::status_reaction::on_agent_jobs_released_in_tx(
        conn,
        workspace_id,
        agent_member_id,
    )
    .await?;
    Ok(suppression)
}

/// End an `active` connection that stands on nothing any more, by nobody's hand (HAP-E6): its host
/// revoked the sign-in (`host_revoked`), or a call came in on a credential that is no longer good
/// (`credential_invalidated`). The same end as a disconnect start, in the caller's transaction, with
/// `trigger` in the one audit row.
///
/// The event subscription goes first: the change of state takes its row away, and with it the name of
/// the host its last line has to say ([`end_event_subscription_in_tx`]).
///
/// Returns how many live credentials were revoked. `None`: the connection was not `active`, and it is
/// left as it was.
pub(crate) async fn end_fallen_connection_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    trigger: &str,
) -> Result<Option<u64>, momo_db::DbError> {
    end_event_subscription_in_tx(
        conn,
        workspace_id,
        connection_id,
        EndReason::GrantRevoked,
        None,
    )
    .await?;
    let Some(ended) = reconcile_hosted_connection_in_tx(conn, workspace_id, connection_id)
        .await
        .map_err(momo_db::DbError::from)?
    else {
        return Ok(None);
    };
    let suppression = take_back_agent_work_in_tx(conn, workspace_id, ended.agent_member_id).await?;
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "hosted_agent.connection.disconnect_started")
            .about(ended.agent_member_id)
            .target("hosted_agent_connection", connection_id)
            .with_schema(
                "momo.hosted_agent.connection.disconnect_started.v1",
                json!({
                    "status": "cleanup_pending",
                    "suppressed_job_count": suppression.suppressed_jobs,
                    "released_lease_count": suppression.released_leases,
                    "trigger": trigger
                }),
            ),
    )
    .await?;
    Ok(Some(ended.revoked_credential_count))
}

/// Why a personal external connection's owner stopped being an active non-guest member
/// (ADR-0162 증보 13 PX1 끝 문장, #6760).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OwnerDeparture {
    /// The owner left the workspace (`DELETE …/members/me`).
    Left,
    /// An admin removed the owner (`DELETE …/members/{member}`).
    Removed,
    /// An admin suspended the owner (`POST …/members/{member}/suspend`).
    Suspended,
    /// An admin made the owner a guest (`PATCH …/members/{member}/role` to `guest`).
    MadeGuest,
}

impl OwnerDeparture {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Left => "owner_left",
            Self::Removed => "owner_removed",
            Self::Suspended => "owner_suspended",
            Self::MadeGuest => "owner_made_guest",
        }
    }
}

/// `audit_log.action` of one owner departure that retired at least one personal connection or
/// closed at least one waiting request.
pub(crate) const OWNER_DEPARTED_ACTION: &str = "hosted_agent.personal_external.owner_departed";

/// ADR-0162 증보 13 PX1 끝 문장 (#6760): the owner of a member's own external connection stops
/// being an active non-guest member — in **the same transaction** as that change, every such
/// connection of theirs stops:
///
/// * `detected` / `active` → the operator's own disconnect start (`start_hosted_disconnect_in_tx`):
///   every credential of the connection revoked (static bearer and OAuth access · refresh alike,
///   they all carry `hosted_connection_id`), the dedicated agent paused, the doorbell cleared, the
///   connection `cleanup_pending` with its manifest, then [`settle_disconnect_started_in_tx`]
///   (jobs suppressed, leases released, one audit row with this cause as its trigger). An
///   authorization code not yet exchanged dies with it: the exchange needs a `detected` connection.
/// * `pairing_pending` → the pairing lifecycle's own retire (`invalidate_hosted_lifecycle_in_tx`,
///   under the connection's `FOR UPDATE`): `expired`, so the pairing value can never be used.
/// * every waiting 「확인 뒤 전달」 and seat request of the owner's agents → `cancelled` (no job).
///
/// Nothing here comes back on its own: a reinstated or re-promoted owner finds a connection that
/// is `cleanup_pending` / `expired`, and turning one on again is the owner's own act (a new
/// connection). Any failure rolls the whole membership change back with it (`?`, no savepoint).
/// Selection is by `agent.personal_external_owner_id` only — a team connection an admin made is
/// never touched by its maker leaving. Returns how many connections were retired.
pub(crate) async fn retire_departed_owner_connections_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
    cause: OwnerDeparture,
) -> Result<u64, momo_db::DbError> {
    let live: Vec<(Uuid, Uuid, String)> = momo_db::sqlx::query_as(
        "SELECT hc.id, hc.agent_member_id, hc.status::text \
           FROM hosted_agent_connection hc \
           JOIN agent a ON a.workspace_id = hc.workspace_id AND a.member_id = hc.agent_member_id \
          WHERE hc.workspace_id = $1 AND a.personal_external_owner_id = $2 \
            AND hc.status IN ('pairing_pending', 'detected', 'active') \
          ORDER BY hc.id",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(momo_db::DbError::from)?;
    let mut retired: Vec<serde_json::Value> = Vec::with_capacity(live.len());
    for (connection_id, agent_member_id, status) in live {
        let mut revoked_credential_count = 0_i64;
        let mut changed = false;
        end_event_subscription_in_tx(
            conn,
            workspace_id,
            connection_id,
            EndReason::Disconnected,
            Some(actor_member_id),
        )
        .await?;
        if status == "pairing_pending" {
            let locked: Option<String> = momo_db::sqlx::query_scalar(
                "SELECT status::text FROM hosted_agent_connection \
                  WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
            )
            .bind(workspace_id)
            .bind(connection_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)?;
            if locked.as_deref() == Some("pairing_pending") {
                momo_auth::hosted_connection::invalidate_hosted_lifecycle_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    agent_member_id,
                )
                .await
                .map_err(momo_db::DbError::from)?;
                changed = true;
            }
        } else if let HostedDisconnectStart::Applied(started) =
            start_hosted_disconnect_in_tx(conn, workspace_id, connection_id, actor_member_id, &[])
                .await
                .map_err(momo_db::DbError::from)?
        {
            if started.changed {
                revoked_credential_count = started.revoked_credential_count;
                settle_disconnect_started_in_tx(
                    conn,
                    workspace_id,
                    &started,
                    actor_member_id,
                    via_token_id,
                    cause.as_str(),
                )
                .await?;
                changed = true;
            }
        }
        if changed {
            retired.push(json!({
                "connection_id": connection_id,
                "agent_member_id": agent_member_id,
                "previous_status": status,
                "revoked_credential_count": revoked_credential_count,
            }));
        }
    }
    let (cancelled_forwards, cancelled_seat_requests) =
        momo_agent::teammate_call::close_owner_pending_requests_in_tx(
            conn,
            workspace_id,
            owner_member_id,
        )
        .await?;
    let count = retired.len() as u64;
    if count > 0 || cancelled_forwards > 0 || cancelled_seat_requests > 0 {
        write_audit(
            conn,
            &AuditEntry::new(workspace_id, OWNER_DEPARTED_ACTION)
                .by(actor_member_id)
                .about(owner_member_id)
                .target("member", owner_member_id)
                .via_token(via_token_id)
                .with_schema(
                    "momo.hosted_agent.personal_external_owner_departed.v1",
                    json!({
                        "cause": cause.as_str(),
                        "connections": retired,
                        "cancelled_forwards": cancelled_forwards,
                        "cancelled_seat_requests": cancelled_seat_requests,
                    }),
                ),
        )
        .await?;
    }
    Ok(count)
}

/// `POST /v1/workspaces/{ws}/hosted-agent-connections/{connection}/disconnect`.
///
/// One transaction, five effects (ADR-0162 HAP-E6): the connection's live
/// bearer is revoked, the connection becomes `cleanup_pending`, the dedicated
/// agent is paused, every open gateway job of that agent is suppressed with its
/// lease released, and the cleanup manifest is seeded. A failure anywhere rolls
/// the whole set back, because a revoked credential beside a runnable agent —
/// or a paused agent beside a live credential — is a worse state than either
/// end of the transition.
///
/// A retry repeats none of that: no second revoke, no second pause, no second
/// `disconnect_started` audit row. It does still MERGE any artifacts the body
/// names into the existing manifest (#1386 F4) — a cleanup runs for hours and
/// the item found on the second pass is the one most likely to be missed — and
/// audits that as `cleanup_manifest_extended`, which is what it is.
pub async fn disconnect(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
    request: Option<Json<DisconnectHostedAgentConnectionRequest>>,
) -> Result<Json<DisconnectHostedAgentConnectionResponse>, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let requested = request.map(|Json(body)| body).unwrap_or_default();
    let seeds: Vec<HostedArtifactSeed> = requested
        .artifacts
        .into_iter()
        .map(|item| HostedArtifactSeed {
            kind: item.kind,
            external_ref: item.external_ref,
        })
        .collect();
    let seeds = validate_artifact_seeds(&seeds)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let (connection_row, artifacts, remaining, started_now) = settle_db(
        "hosted_agent_connections.disconnect",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(error) = require_hosted_connection_manager_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?
                {
                    return Ok(Err(error));
                }
                // ADR-0162 증보 18: the invite is locked right after its connection, before the
                // credentials and the member the start below locks.
                let open_invite = crate::routes::agent_invites::lock_invite_for_disconnect_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                )
                .await?;
                end_event_subscription_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    EndReason::Disconnected,
                    Some(actor),
                )
                .await?;
                let started = match start_hosted_disconnect_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                    &seeds,
                )
                .await?
                {
                    HostedDisconnectStart::Applied(started) => *started,
                    HostedDisconnectStart::NotFound => {
                        return Ok(Err(ApiError::not_found("hosted connection not found")))
                    }
                    HostedDisconnectStart::AlreadyTerminal(_) => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "hosted connection is already disconnected",
                        )))
                    }
                    HostedDisconnectStart::WrongState => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "hosted connection cannot disconnect",
                        )))
                    }
                };
                if started.changed {
                    if let Some(invite) = &open_invite {
                        crate::routes::agent_invites::cancel_disconnected_invite_in_tx(
                            conn,
                            invite,
                            actor,
                            via_token_id,
                        )
                        .await?;
                    }
                    settle_disconnect_started_in_tx(
                        conn,
                        workspace_id,
                        &started,
                        actor,
                        via_token_id,
                        "operator",
                    )
                    .await?;
                } else if started.merged_artifact_count > 0 {
                    // A retry that named an artifact the manifest did not hold
                    // (#1386 F4). It is audited under its own action rather
                    // than as a second `disconnect_started`, because the
                    // transition happened once and saying otherwise would make
                    // the log claim a revoke and a pause that did not repeat.
                    // No job suppression either: the disconnect already
                    // suppressed, and the connection has held no credential
                    // since.
                    write_audit(
                        conn,
                        &AuditEntry::new(
                            workspace_id,
                            "hosted_agent.connection.cleanup_manifest_extended",
                        )
                        .by(actor)
                        .about(started.connection.agent_member_id)
                        .target("hosted_agent_connection", connection_id)
                        .via_token(via_token_id)
                        .with_schema(
                            "momo.hosted_agent.connection.cleanup_manifest_extended.v1",
                            json!({
                                "status": "cleanup_pending",
                                "added_artifact_count": started.merged_artifact_count,
                                "artifact_count": started.artifacts.len(),
                                "trigger": "operator"
                            }),
                        ),
                    )
                    .await?;
                }
                let remaining =
                    count_unresolved_required_artifacts_in_tx(conn, workspace_id, connection_id)
                        .await?;
                Ok(Ok((
                    started.connection,
                    started.artifacts,
                    remaining,
                    started.changed,
                )))
            })
        })
        .await,
    )?;

    Ok(Json(DisconnectHostedAgentConnectionResponse {
        connection: dto(connection_row),
        cleanup_artifacts: artifact_dtos(artifacts),
        remaining_required: remaining,
        started_now,
    }))
}

/// `POST /v1/workspaces/{ws}/hosted-agent-connections/{connection}/cleanup-artifacts/{artifact}/acknowledge`.
///
/// The manual half of cleanup confirmation. `source` is never read from the
/// request: this route writes `manual` and nothing else, so a client cannot
/// promote its own claim to the `server_verified` provenance the disconnect
/// reserved for the credential it revoked itself.
pub async fn acknowledge_cleanup_artifact(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection, artifact)): Path<(String, String, String)>,
    Json(request): Json<AcknowledgeHostedCleanupArtifactRequest>,
) -> Result<Json<AcknowledgeHostedCleanupArtifactResponse>, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let artifact_id = path_uuid(&artifact, "invalid cleanup artifact id")?;
    validate_artifact_status(&request.current_status)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    // A decision needs evidence; a bare observation does not, because an
    // observation resolves nothing.
    let evidence = match request.disposition.as_deref() {
        Some(_) => Some(
            validate_artifact_evidence(request.evidence.as_deref())
                .map_err(|error| ApiError::bad_request(error.to_string()))?,
        ),
        None => None,
    };
    let disposition = request.disposition;
    let current_status = request.current_status;
    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let acknowledged = settle_db(
        "hosted_agent_connections.acknowledge_cleanup_artifact",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(error) = require_hosted_connection_manager_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?
                {
                    return Ok(Err(error));
                }
                let acknowledged = match acknowledge_hosted_artifact_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    HostedArtifactAcknowledgement {
                        artifact_id,
                        actor_member_id: actor,
                        current_status: &current_status,
                        disposition: disposition.as_deref(),
                        evidence: evidence.as_deref(),
                    },
                )
                .await?
                {
                    HostedArtifactAck::Applied(acknowledged) => *acknowledged,
                    HostedArtifactAck::NotFound => {
                        return Ok(Err(ApiError::not_found("cleanup artifact not found")))
                    }
                    HostedArtifactAck::WrongState => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "hosted connection is not awaiting cleanup",
                        )))
                    }
                    HostedArtifactAck::AlreadyResolved => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "cleanup artifact is already resolved",
                        )))
                    }
                    HostedArtifactAck::IllegalDisposition => {
                        return Ok(Err(ApiError::bad_request(
                            "disposition is not legal for this artifact kind",
                        )))
                    }
                };
                if acknowledged.changed {
                    write_audit(
                        conn,
                        &AuditEntry::new(
                            workspace_id,
                            "hosted_agent.connection.cleanup_artifact_acknowledged",
                        )
                        .by(actor)
                        .target("hosted_agent_connection", connection_id)
                        .via_token(via_token_id)
                        .with_schema(
                            "momo.hosted_agent.connection.cleanup_artifact_acknowledged.v1",
                            artifact_audit_detail(&acknowledged.artifact),
                        ),
                    )
                    .await?;
                }
                Ok(Ok(acknowledged))
            })
        })
        .await,
    )?;

    Ok(Json(AcknowledgeHostedCleanupArtifactResponse {
        artifact: artifact_dto(acknowledged.artifact),
        remaining_required: acknowledged.remaining_required,
        changed: acknowledged.changed,
    }))
}

/// `POST /v1/workspaces/{ws}/hosted-agent-connections/{connection}/disconnect/complete`.
///
/// The terminal transition, refused while anything required is unresolved and
/// performed at most once. A replay answers 200 with `disconnectedNow: false`
/// and writes no audit row.
pub async fn complete_disconnect(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<Json<CompleteHostedAgentDisconnectResponse>, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let (connection_row, artifacts, disconnected_now) = settle_db(
        "hosted_agent_connections.complete_disconnect",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(error) = require_hosted_connection_manager_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?
                {
                    return Ok(Err(error));
                }
                let (row, changed) =
                    match complete_hosted_disconnect_in_tx(conn, workspace_id, connection_id)
                        .await?
                    {
                        HostedDisconnectCompletion::Applied(row) => (*row, true),
                        HostedDisconnectCompletion::AlreadyTerminal(row) => (*row, false),
                        HostedDisconnectCompletion::NotFound => {
                            return Ok(Err(ApiError::not_found("hosted connection not found")))
                        }
                        HostedDisconnectCompletion::WrongState => {
                            return Ok(Err(ApiError::new(
                                StatusCode::CONFLICT,
                                "hosted connection is not awaiting cleanup",
                            )))
                        }
                        HostedDisconnectCompletion::Unresolved { .. }
                        // One answer for both, because they are the same
                        // refusal from a caller's side — the manifest does not
                        // say this connection is clean — and separating them
                        // would tell an unauthorized prober whether a
                        // disconnect had ever started.
                        | HostedDisconnectCompletion::ManifestMissing => {
                            return Ok(Err(ApiError::new(
                                StatusCode::CONFLICT,
                                "hosted connection has unresolved cleanup artifacts",
                            )))
                        }
                        HostedDisconnectCompletion::LocalRevokeIncomplete => {
                            return Ok(Err(ApiError::new(
                                StatusCode::CONFLICT,
                                "hosted connection local revoke is not confirmed",
                            )))
                        }
                    };
                if changed {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "hosted_agent.connection.disconnected")
                            .by(actor)
                            .about(row.agent_member_id)
                            .target("hosted_agent_connection", connection_id)
                            .via_token(via_token_id)
                            .with_schema(
                                "momo.hosted_agent.connection.disconnected.v1",
                                json!({"status": "disconnected", "history_preserved": true}),
                            ),
                    )
                    .await?;
                }
                let artifacts =
                    list_hosted_artifacts_in_tx(conn, workspace_id, connection_id).await?;
                Ok(Ok((row, artifacts, changed)))
            })
        })
        .await,
    )?;

    Ok(Json(CompleteHostedAgentDisconnectResponse {
        connection: dto(connection_row),
        cleanup_artifacts: artifact_dtos(artifacts),
        disconnected_now,
    }))
}

pub async fn regenerate(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let issuance = settle_db(
        "hosted_agent_connections.regenerate",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(error) = require_hosted_connection_manager_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?
                {
                    return Ok(Err(error));
                }
                if let Err(error) =
                    refuse_invite_managed_in_tx(conn, workspace_id, connection_id).await?
                {
                    return Ok(Err(error));
                }
                // ADR-0162 증보 11 OA1: the mode is chosen once. An `oauth`
                // connection has no pairing challenge to hand out, in any state.
                if lock_hosted_connection_auth_mode_in_tx(conn, workspace_id, connection_id)
                    .await?
                    .is_some_and(|mode| mode != "static_bearer")
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        momo_auth::HOSTED_OAUTH_NO_PAIRING_CODE,
                        "an oauth connection has no pairing challenge",
                    )));
                }
                match regenerate_pairing_in_tx(conn, workspace_id, connection_id).await? {
                    HostedMutation::Applied(value) => {
                        write_audit(
                            conn,
                            &AuditEntry::new(
                                workspace_id,
                                "hosted_agent.connection.pairing_regenerated",
                            )
                            .by(actor)
                            .about(value.connection.agent_member_id)
                            .target("hosted_agent_connection", connection_id)
                            .via_token(via_token_id)
                            .with_schema(
                                "momo.hosted_agent.connection.pairing_regenerated.v1",
                                json!({"status":"pairing_pending"}),
                            ),
                        )
                        .await?;
                        Ok(Ok(value))
                    }
                    HostedMutation::NotFound => {
                        Ok(Err(ApiError::not_found("hosted connection not found")))
                    }
                    HostedMutation::WrongState
                    | HostedMutation::InvalidApproval
                    | HostedMutation::Expired => Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "hosted connection cannot regenerate",
                    ))),
                }
            })
        })
        .await,
    )?;
    Ok(no_store(
        StatusCode::OK,
        CreateHostedAgentConnectionResponse {
            connection: dto(issuance.connection),
            pairing_credential: issuance.pairing_credential,
            pairing_expires_at_ms: issuance.pairing_expires_at_ms,
        },
    ))
}

pub async fn confirm(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
    Json(request): Json<ConfirmHostedAgentConnectionRequest>,
) -> Result<Response, ApiError> {
    // ADR-0185 D-C (c2): confirm leaves the row `detected` and the agent
    // paused. The owner kickoff is enqueued on the later `active` proof in
    // `auth::authenticate_and_admit_agent_port_credential` (and the OAuth
    // code exchange), which is the first moment resolve_welcome_target
    // can return Some for this agent.
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    if request.auth_mode != "static_bearer" {
        return Err(ApiError::bad_request("authMode must equal static_bearer"));
    }
    if request.audience != momo_auth::HOSTED_AGENT_PORT_AUDIENCE {
        return Err(ApiError::bad_request(
            "audience must equal /v1/mcp/agent-port",
        ));
    }
    validate_channel_ids(&request.approved_channel_ids)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    let channels = request.approved_channel_ids;
    let actor = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let issuance = settle_db(
        "hosted_agent_connections.confirm",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(error) = require_hosted_connection_manager_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?
                {
                    return Ok(Err(error));
                }
                // Before the ledger runs: its deadline sweep would expire the connection and leave
                // the invite behind.
                if let Err(error) =
                    refuse_invite_managed_in_tx(conn, workspace_id, connection_id).await?
                {
                    return Ok(Err(error));
                }
                // #6760 (PX2): the owner's confirm writes no channel into the approval
                // set — a personal connection is seated only through another approver.
                if !channels.is_empty()
                    && momo_agent::teammate_call::personal_external_owner_in_tx(
                        conn,
                        workspace_id,
                        request.agent_member_id,
                    )
                    .await?
                    .is_some()
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::BAD_REQUEST,
                        momo_agent::teammate_call::CODE_PERSONAL_CHANNELS_ARE_REQUESTS,
                        "a personal connection's channels are seat requests, not approvals",
                    )));
                }
                // #6581 (ADR-0198 증보 3 D8): a pending-classification agent keeps the
                // channel range it held; confirm may not write a new one.
                if !channels.is_empty()
                    && momo_agent::invocation_widening_blocked_in_tx(
                        conn,
                        workspace_id,
                        request.agent_member_id,
                    )
                    .await?
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        momo_agent::CODE_CLASSIFICATION_PENDING,
                        "agent classification is pending; resolve classification before widening the connection channel range",
                    )));
                }
                let scopes = match validate_hosted_scopes(&request.approved_scopes) {
                    Ok(scopes) => scopes,
                    Err(error) => {
                        write_audit(
                            conn,
                            &AuditEntry::new(
                                workspace_id,
                                "hosted_agent.connection.confirm_scope_denied",
                            )
                            .by(actor)
                            .target("hosted_agent_connection", connection_id)
                            .via_token(via_token_id)
                            .with_schema(
                                "momo.hosted_agent.connection.confirm_scope_denied.v1",
                                json!({
                                    "code": "scope_not_allowed",
                                    "requested_scope_count": request.approved_scopes.len()
                                }),
                            ),
                        )
                        .await?;
                        return Ok(Err(ApiError::bad_request(error.to_string())));
                    }
                };
                let approval = momo_auth::HostedConnectionApproval {
                    agent_member_id: request.agent_member_id,
                    auth_mode: request.auth_mode,
                    audience: request.audience,
                    channel_ids: channels,
                    scopes,
                };
                let issuance = match confirm_hosted_connection_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                    &approval,
                )
                .await?
                {
                    HostedMutation::Applied(value) => value,
                    HostedMutation::NotFound => {
                        return Ok(Err(ApiError::not_found("hosted connection not found")))
                    }
                    HostedMutation::InvalidApproval => {
                        return Ok(Err(ApiError::bad_request(
                            "approved channels are not eligible",
                        )))
                    }
                    HostedMutation::WrongState | HostedMutation::Expired => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "hosted connection is not detected",
                        )))
                    }
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "hosted_agent.connection.confirmed")
                        .by(actor)
                        .about(issuance.connection.agent_member_id)
                        .target("hosted_agent_connection", connection_id)
                        .via_token(via_token_id)
                        .with_schema(
                            "momo.hosted_agent.connection.confirmed.v1",
                            json!({
                                "channel_count": approval.channel_ids.len(),
                                "scopes": approval.scopes,
                                "audience": "/v1/mcp/agent-port"
                            }),
                        ),
                )
                .await?;
                Ok(Ok(issuance))
            })
        })
        .await,
    )?;
    Ok(no_store(
        StatusCode::CREATED,
        ConfirmHostedAgentConnectionResponse {
            connection: dto(issuance.connection),
            credential_id: issuance.credential_id.to_string(),
            credential: issuance.credential,
            token_type: "Bearer",
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #7247: the member read names OAuth only when all three hold; drop any one and the cell is
    /// gone while `canRegister` stays the plain value.
    #[test]
    fn the_member_read_names_oauth_only_for_a_registrant_on_an_open_oauth_server() {
        assert_eq!(
            personal_registration_body(true, true, true),
            json!({ "canRegister": true, "oauthAvailable": true })
        );
        for (can, on, open) in [
            (false, true, true),
            (true, false, true),
            (true, true, false),
            (false, false, false),
        ] {
            assert_eq!(
                personal_registration_body(can, on, open),
                json!({ "canRegister": can }),
                "can={can} switch={on} personal_oauth={open}"
            );
        }
    }

    #[test]
    fn secret_responses_are_forced_no_store() {
        let response = no_store(
            StatusCode::CREATED,
            serde_json::json!({"credential":"redacted"}),
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[header::PRAGMA], "no-cache");
    }

    /// #4621: the beat is read from the rows the Agent Port's authentication writes. The reader
    /// (`momo-agent`) cannot import the writer's constants (`momo-auth`), so it restates them;
    /// this is where the two are made one. A renamed action or audience that this test did not
    /// catch would leave every agent reading `unknown` with nothing red.
    #[test]
    fn the_cadence_reads_exactly_the_rows_the_agent_port_writes() {
        assert_eq!(
            momo_agent::AGENT_PORT_CALL_ACTION,
            momo_auth::AUDIT_ACTION_USED
        );
        assert_eq!(
            momo_agent::AGENT_PORT_CALL_PATH,
            momo_auth::HOSTED_AGENT_PORT_AUDIENCE
        );
    }

    /// The guard that stands even when a caller reads anyway: a perfect 15-minute history on a
    /// connection that is not active is `unknown`; the same history on an active one is a routine.
    /// (The routes no longer read for an inactive connection, so only this test sees the guard.)
    #[test]
    fn an_inactive_connection_is_promised_no_beat_whatever_it_did() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-10-27T12:00:00Z")
            .expect("time")
            .with_timezone(&chrono::Utc);
        // six single-call wakes, 15 minutes apart, the newest two minutes ago
        let calls: Vec<_> = (0..6)
            .map(|k| now - chrono::Duration::minutes(2 + 15 * k))
            .collect();
        let params = momo_agent::CadenceParams::default();
        let active = cadence_for(now, true, Some(&calls), &params);
        assert_eq!(active.kind, momo_agent::CadenceKind::Routine, "{active:?}");
        assert_eq!(
            cadence_for(now, false, Some(&calls), &params),
            momo_agent::Cadence::unknown()
        );
    }

    fn dto_of(cadence: &momo_agent::Cadence) -> serde_json::Value {
        serde_json::to_value(crate::dto::AgentCadenceDto::from(cadence)).expect("serialize")
    }

    /// The wire carries the closed vocabulary and nothing else: `routine` has all three
    /// measurements, `realtime` and `unknown` have none (not `null`, absent), and no key outside
    /// the four exists on any of them.
    #[test]
    fn the_cadence_wire_is_closed_and_only_a_routine_carries_numbers() {
        let at = chrono::DateTime::parse_from_rfc3339("2026-10-27T12:00:00Z")
            .expect("time")
            .with_timezone(&chrono::Utc);
        let routine = momo_agent::Cadence {
            kind: momo_agent::CadenceKind::Routine,
            typical_minutes: Some(15),
            expected_check_at: Some(at),
            late: true,
            intervals: 5,
        };
        let json = dto_of(&routine);
        assert_eq!(
            json,
            serde_json::json!({
                "kind": "routine",
                "typicalMinutes": 15,
                "expectedCheckAtMs": at.timestamp_millis(),
                "late": true,
            })
        );
        // a count of intervals is the server's working, not the wire's
        assert!(json.get("intervals").is_none(), "{json}");

        for cadence in [
            momo_agent::Cadence::unknown(),
            momo_agent::Cadence {
                kind: momo_agent::CadenceKind::Realtime,
                ..momo_agent::Cadence::unknown()
            },
        ] {
            let json = dto_of(&cadence);
            let object = json.as_object().expect("object");
            assert_eq!(object.len(), 1, "only `kind`: {json}");
            assert_eq!(object["kind"], cadence.kind.as_wire());
        }
    }

    /// ADR-0162 증보 11 OA1 · OA-T1 — with the switch off, `oauth` is refused with
    /// the exact sentence every non-static mode got before the arm existed; with
    /// it on, only the exact `oauth` opens it. Red if the `is_enabled` guard on
    /// the `oauth` arm goes, or if the disabled sentence moves. #6958: the
    /// switch-off refusal carries `hosted_oauth_disabled` and a malformed mode on
    /// an enabled server does not — red if the code moves to either side.
    #[test]
    fn requested_oauth_mode_is_closed_while_the_switch_is_off() {
        let off = crate::config::AgentPortOauthConfig::default();
        let on = crate::config::AgentPortOauthConfig::for_tests(
            "https://oort.example",
            "https://app.oort.example/oauth/consent",
            vec![crate::config::RegisteredOauthClient {
                client_id: "a-client".to_string(),
                redirect_uris: vec!["https://client.example/callback".to_string()],
            }],
        );
        assert!(!off.is_enabled() && on.is_enabled());
        for mode in ["oauth", "OAUTH", "oauth ", "", "static_bearer_or_oauth"] {
            let error = requested_oauth_mode(mode, &off).expect_err("closed while off");
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{mode:?}");
            assert_eq!(
                error.message, "authMode must equal static_bearer",
                "{mode:?}"
            );
            assert_eq!(error.code, Some("hosted_oauth_disabled"), "{mode:?}");
        }
        assert_eq!(
            requested_oauth_mode("static_bearer", &off).ok(),
            Some(false)
        );
        assert_eq!(requested_oauth_mode("static_bearer", &on).ok(), Some(false));
        assert_eq!(requested_oauth_mode("oauth", &on).ok(), Some(true));
        for mode in ["OAUTH", "oauth ", "", "static_bearer_or_oauth"] {
            let error = requested_oauth_mode(mode, &on).expect_err("malformed while on");
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{mode:?}");
            assert_eq!(error.code, None, "{mode:?} is malformed, not switched off");
        }
    }

    /// #6958 — the create body's name and handle refusals keep the join sentences
    /// and name themselves with their own code; a valid value passes normalized.
    /// Red if either helper drops its code, swaps the two codes, or rewords the
    /// sentence a status-only client (and core's rename copy) still reads.
    #[test]
    fn create_name_and_handle_refusals_carry_their_own_codes() {
        for raw in ["", "   ", &"모".repeat(101)] {
            let error = requested_display_name(raw).expect_err("name outside the rule");
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{raw:?}");
            assert_eq!(error.code, Some("display_name_invalid"), "{raw:?}");
            assert_eq!(error.message, "displayName is required", "{raw:?}");
        }
        assert_eq!(
            requested_display_name("  Hosted  ").expect("a valid name"),
            "Hosted"
        );
        for raw in ["H!", "", "a", "-", &"a".repeat(33), "한글"] {
            let error = requested_handle(raw).expect_err("handle outside the rule");
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{raw:?}");
            assert_eq!(error.code, Some("handle_invalid"), "{raw:?}");
            assert_eq!(
                error.message, "handle must be 2-32 chars of a-z, 0-9, _ or -",
                "{raw:?}"
            );
        }
        assert_eq!(
            requested_handle("  Hosted-Agent ").expect("a valid handle"),
            "hosted-agent"
        );
    }

    #[test]
    fn requested_hosted_classification_defaults_by_scope_and_refuses_scope_mismatch() {
        let req = |scope: Option<&str>, harness: Option<&str>, class: Option<&str>| {
            CreateHostedAgentConnectionRequest {
                display_name: "테스트".into(),
                handle: "test-agent".into(),
                product: None,
                auth_mode: "static_bearer".into(),
                invocation_scope: scope.map(str::to_string),
                subscription_harness: harness.map(str::to_string),
                classification: class.map(str::to_string),
            }
        };
        assert_eq!(
            requested_hosted_classification(&req(None, None, None), None).expect("default team"),
            momo_agent::AgentClassification::Team
        );
        assert_eq!(
            requested_hosted_classification(&req(Some("workspace"), None, Some("team")), None)
                .expect("explicit team"),
            momo_agent::AgentClassification::Team
        );
        assert_eq!(
            requested_hosted_classification(
                &req(Some("owner_only"), Some("codex"), None),
                Some(momo_agent::SubscriptionHarness::Codex),
            )
            .expect("default personal for owner_only"),
            momo_agent::AgentClassification::Personal
        );
        assert_eq!(
            requested_hosted_classification(
                &req(Some("owner_only"), Some("codex"), Some("personal")),
                Some(momo_agent::SubscriptionHarness::Codex),
            )
            .expect("explicit personal for owner_only"),
            momo_agent::AgentClassification::Personal
        );
        // Workspace scope + personal classification is refused with closed 400 code.
        for scope in [None, Some("workspace")] {
            let err = requested_hosted_classification(&req(scope, None, Some("personal")), None)
                .expect_err("workspace + personal must be refused");
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{scope:?}");
            assert_eq!(
                err.code,
                Some(momo_agent::CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY),
                "{scope:?}"
            );
        }
        // Owner-only scope + team classification is refused with closed 400 code.
        let owner_only_team = requested_hosted_classification(
            &req(Some("owner_only"), Some("codex"), Some("team")),
            Some(momo_agent::SubscriptionHarness::Codex),
        )
        .expect_err("contradictory owner_only + team");
        assert_eq!(owner_only_team.status, StatusCode::BAD_REQUEST);
        assert_eq!(
            owner_only_team.code,
            Some(momo_agent::CODE_OWNER_ONLY_REQUIRES_PERSONAL_CLASSIFICATION)
        );
        assert_eq!(
            requested_hosted_classification(&req(None, None, Some("pending")), None)
                .expect_err("invalid enum")
                .status,
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn withdraw_seat_request_body_accepts_only_empty_or_empty_object() {
        // Positive controls: empty, whitespace, or `{}`.
        parse_withdraw_seat_request_body(b"").expect("empty body");
        parse_withdraw_seat_request_body(b"  \n\t ").expect("whitespace body");
        parse_withdraw_seat_request_body(b"{}").expect("empty object");
        parse_withdraw_seat_request_body(b" { } ").expect("spaced empty object");

        // Negative controls: any field (e.g. batch ids, flags) or non-object JSON is 400.
        for bad in [
            br#"{"requestIds":["a"]}"#.as_slice(),
            br#"{"all":true}"#.as_slice(),
            br#"{"approve":false}"#.as_slice(),
            br#"[]"#.as_slice(),
            br#"null"#.as_slice(),
            br#""withdraw""#.as_slice(),
            br#"{"#.as_slice(),
        ] {
            let err = parse_withdraw_seat_request_body(bad).expect_err("must reject");
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{bad:?}");
            assert_eq!(err.code, Some("invalid_request"), "{bad:?}");
        }
    }
}
