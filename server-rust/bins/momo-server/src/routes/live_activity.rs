//! ADR-0204 증보 8 (#7520, LA-E1): per-device Live Activity token registration
//! and single status-reduction REST surface.
//!
//! ## Routes
//! * `PUT    /v1/workspaces/{ws}/devices/{device}/live-activity`
//! * `GET    /v1/workspaces/{ws}/devices/{device}/live-activity`
//! * `DELETE /v1/workspaces/{ws}/devices/{device}/live-activity`
//!
//! ## Boundaries enforced here
//! 1. **Switch fail-closed (`MOMO_LIVE_ACTIVITY_ENABLED`, default off)**: returns
//!    `503 live_activity_disabled` before any DB access while off.
//! 2. **Subject (`FullPersonSession` human only)**: agent bearer, work host,
//!    developer token/CLI, `push_fetch`, and `push_action` are rejected with
//!    `403 forbidden` before any DB read.
//! 3. **Cache discipline**: wrapped in `no_store_middleware` so every outcome
//!    (200/201/4xx/5xx) sends `Cache-Control: no-store` and `Pragma: no-cache`.
//! 4. **Closed 4 KiB body parser**: `PUT` rejects bodies > 4096 bytes with
//!    `413 payload_too_large` and rejects any unknown/extra JSON keys with
//!    `400 invalid_request`. Raw `activityPushToken` is never echoed in responses,
//!    errors, logs, or audit rows.
//! 5. **Single status reducer**: `status` on `PUT` and `GET` is always computed via
//!    `momo_push::resolve_live_activity_status_in_tx` (with `momo_outbox` lease
//!    facts for `queued` vs `claimed`) and never embeds names or free text.

use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_agent::RunStatus;
use momo_auth::{Principal, PrincipalKind};
use momo_db::{with_tenant_tx_prelude, DbError};
use momo_push::{
    delete_live_activity_in_tx, get_active_live_activity_in_tx, resolve_live_activity_status_in_tx,
    upsert_live_activity_in_tx, validate_activity_id, LiveActivityDeleteOutcome, LiveActivityError,
    LiveActivityInput, LiveActivityInputError, LiveActivityRecord, LiveActivityRejection,
    LiveActivityStatus, LIVE_ACTIVITY_PUT_RATE_LIMIT, LIVE_ACTIVITY_PUT_RATE_WINDOW_SECS,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::audit_via_token_id;
use crate::AppState;

/// Route-level request body cap for `PUT .../live-activity` (ADR-0204 LA1-2).
pub const LIVE_ACTIVITY_MAX_BODY_BYTES: usize = 4096;

// ---------------------------------------------------------------------------
// Closed error codes (ADR-0204 증보 8 LA1-3)
// ---------------------------------------------------------------------------

pub const CODE_INVALID_REQUEST: &str = "invalid_request";
pub const CODE_TOKEN_REVOKED: &str = "token_revoked";
pub const CODE_FORBIDDEN: &str = "forbidden";
pub const CODE_LIVE_ACTIVITY_REQUESTER_ONLY: &str = "live_activity_requester_only";
pub const CODE_NOT_FOUND: &str = "not_found";
pub const CODE_DEVICE_PLATFORM_NOT_IOS: &str = "device_platform_not_ios";
pub const CODE_APNS_ENV_MISMATCH: &str = "apns_env_mismatch";
pub const CODE_RUN_ALREADY_FINISHED: &str = "run_already_finished";
pub const CODE_ACTIVITY_ALREADY_ENDED: &str = "activity_already_ended";
pub const CODE_ACTIVITY_RUN_MISMATCH: &str = "activity_run_mismatch";
pub const CODE_LIVE_ACTIVITY_TOKEN_CONFLICT: &str = "live_activity_token_conflict";
pub const CODE_CONCURRENT_LIVE_ACTIVITY_UPDATE: &str = "concurrent_live_activity_update";
pub const CODE_PAYLOAD_TOO_LARGE: &str = "payload_too_large";
pub const CODE_RATE_LIMITED: &str = "rate_limited";
pub const CODE_LIVE_ACTIVITY_DISABLED: &str = "live_activity_disabled";

/// All 15 closed error codes documented in OpenAPI.
pub const ALL_ERROR_CODES: &[&str] = &[
    CODE_INVALID_REQUEST,
    CODE_TOKEN_REVOKED,
    CODE_FORBIDDEN,
    CODE_LIVE_ACTIVITY_REQUESTER_ONLY,
    CODE_NOT_FOUND,
    CODE_DEVICE_PLATFORM_NOT_IOS,
    CODE_APNS_ENV_MISMATCH,
    CODE_RUN_ALREADY_FINISHED,
    CODE_ACTIVITY_ALREADY_ENDED,
    CODE_ACTIVITY_RUN_MISMATCH,
    CODE_LIVE_ACTIVITY_TOKEN_CONFLICT,
    CODE_CONCURRENT_LIVE_ACTIVITY_UPDATE,
    CODE_PAYLOAD_TOO_LARGE,
    CODE_RATE_LIMITED,
    CODE_LIVE_ACTIVITY_DISABLED,
];

// ---------------------------------------------------------------------------
// Response DTOs (camelCase JSON, zero names, zero free text, zero raw tokens)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityDto {
    pub id: String,
    pub device_id: String,
    pub run_id: String,
    pub activity_id: String,
    pub token_suffix: String,
    pub apns_env: String,
    pub status: LiveActivityStatus,
    pub selected_at_ms: i64,
    pub last_confirmed_at_ms: i64,
    pub expires_at_ms: i64,
    pub replaced_previous: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PutLiveActivityResponse {
    pub live_activity: LiveActivityDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GetLiveActivityResponse {
    pub live_activity: Option<LiveActivityDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteLiveActivityResponse {
    pub ended: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

#[derive(Debug, Deserialize)]
pub struct DeleteLiveActivityQuery {
    #[serde(rename = "activityId")]
    pub activity_id: Option<String>,
}

fn dto_from_record(
    record: &LiveActivityRecord,
    status: LiveActivityStatus,
    last_confirmed_at_ms: i64,
    replaced_previous: bool,
) -> LiveActivityDto {
    LiveActivityDto {
        id: record.id.to_string(),
        device_id: record.device_id.to_string(),
        run_id: record.run_id.to_string(),
        activity_id: record.activity_id.clone(),
        token_suffix: record.token_suffix.clone(),
        apns_env: record.apns_env.clone(),
        status,
        selected_at_ms: record.selected_at.timestamp_millis(),
        last_confirmed_at_ms,
        expires_at_ms: record.expires_at.timestamp_millis(),
        replaced_previous,
    }
}

// ---------------------------------------------------------------------------
// Middleware & guards
// ---------------------------------------------------------------------------

/// Enforce `Cache-Control: no-store` on every Live Activity response (success or error).
pub async fn no_store_middleware(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

fn require_live_activity_enabled(state: &AppState) -> Result<(), ApiError> {
    if !state.live_activity_enabled {
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            CODE_LIVE_ACTIVITY_DISABLED,
            "live activity is not enabled on this server",
        ));
    }
    Ok(())
}

fn require_full_human_session(
    principal: &Principal,
    full_person_session: Option<&Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    if principal.kind != PrincipalKind::Human || full_person_session.is_none() {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_FORBIDDEN,
            "a full human app session is required",
        ));
    }
    Ok(())
}

fn parse_workspace_scope(raw: &str, principal: &Principal) -> Result<Uuid, ApiError> {
    let workspace_id = Uuid::parse_str(raw).map_err(|_| {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "invalid workspace id",
        )
    })?;
    if workspace_id != principal.workspace_id {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_FORBIDDEN,
            "workspace scope mismatch",
        ));
    }
    Ok(workspace_id)
}

fn parse_uuid_param(raw: &str, label: &'static str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw)
        .map_err(|_| ApiError::coded(StatusCode::BAD_REQUEST, CODE_INVALID_REQUEST, label))
}

/// Closed JSON object parser for `PUT .../live-activity` (`additionalProperties: false`).
///
/// Rejects bodies over 4 KiB with `413 payload_too_large` and any unknown/missing/invalid
/// key with `400 invalid_request`. Never echoes the raw token value in any error message.
pub(crate) fn parse_put_body(
    bytes: &[u8],
    ios_bundle_id: &str,
) -> Result<LiveActivityInput, ApiError> {
    if bytes.len() > LIVE_ACTIVITY_MAX_BODY_BYTES {
        return Err(ApiError::coded(
            StatusCode::PAYLOAD_TOO_LARGE,
            CODE_PAYLOAD_TOO_LARGE,
            "request body exceeds 4 KiB limit",
        ));
    }
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "request body must be a valid JSON object",
        )
    })?;
    let Some(obj) = value.as_object() else {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "request body must be a JSON object",
        ));
    };

    const ALLOWED_KEYS: [&str; 5] = [
        "runId",
        "activityId",
        "activityPushToken",
        "apnsEnv",
        "apnsTopic",
    ];
    if obj.len() != ALLOWED_KEYS.len() || !ALLOWED_KEYS.iter().all(|k| obj.contains_key(*k)) {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "request body must contain only runId, activityId, activityPushToken, apnsEnv, and apnsTopic",
        ));
    }

    let str_field = |key: &'static str| -> Result<&str, ApiError> {
        obj.get(key)
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                ApiError::coded(
                    StatusCode::BAD_REQUEST,
                    CODE_INVALID_REQUEST,
                    format!("{key} must be a string"),
                )
            })
    };

    let run_id = str_field("runId")?;
    let activity_id = str_field("activityId")?;
    let activity_push_token = str_field("activityPushToken")?;
    let apns_env = str_field("apnsEnv")?;
    let apns_topic = str_field("apnsTopic")?;

    LiveActivityInput::parse(
        run_id,
        activity_id,
        activity_push_token,
        apns_env,
        apns_topic,
        ios_bundle_id,
    )
    .map_err(map_input_error)
}

fn map_input_error(error: LiveActivityInputError) -> ApiError {
    ApiError::coded(
        StatusCode::BAD_REQUEST,
        CODE_INVALID_REQUEST,
        error.to_string(),
    )
}

fn map_rejection(rejection: LiveActivityRejection) -> ApiError {
    match rejection {
        LiveActivityRejection::NotActiveHuman => ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_FORBIDDEN,
            "member is not active in this workspace",
        ),
        LiveActivityRejection::SessionEnded => ApiError::coded(
            StatusCode::UNAUTHORIZED,
            CODE_TOKEN_REVOKED,
            "token has been revoked",
        ),
        LiveActivityRejection::DeviceNotFound => {
            ApiError::coded(StatusCode::NOT_FOUND, CODE_NOT_FOUND, "device not found")
        }
        LiveActivityRejection::DeviceOwnedByAnotherMember => ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_FORBIDDEN,
            "device belongs to another member",
        ),
        LiveActivityRejection::DevicePlatformNotIos => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_DEVICE_PLATFORM_NOT_IOS,
            "live activity requires an ios device",
        ),
        LiveActivityRejection::ApnsEnvMismatch => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_APNS_ENV_MISMATCH,
            "apns environment does not match device or server configuration",
        ),
        LiveActivityRejection::RunNotFound => {
            ApiError::coded(StatusCode::NOT_FOUND, CODE_NOT_FOUND, "agent run not found")
        }
        LiveActivityRejection::RequesterOnly => ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_LIVE_ACTIVITY_REQUESTER_ONLY,
            "only the run requester may register a live activity",
        ),
        LiveActivityRejection::RunAlreadyFinished => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_RUN_ALREADY_FINISHED,
            "agent run has already finished",
        ),
        LiveActivityRejection::ActivityAlreadyEnded | LiveActivityRejection::ActivityExpired => {
            ApiError::coded(
                StatusCode::CONFLICT,
                CODE_ACTIVITY_ALREADY_ENDED,
                "live activity has already ended",
            )
        }
        LiveActivityRejection::SessionMismatch => ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_FORBIDDEN,
            "live activity belongs to another session",
        ),
        LiveActivityRejection::ActivityRunMismatch => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_ACTIVITY_RUN_MISMATCH,
            "activityId is already bound to a different run",
        ),
        // Opaque fixed message: never distinguishes same-workspace, other-workspace, or push_token collision.
        LiveActivityRejection::TokenConflict => opaque_token_conflict_error(),
    }
}

fn opaque_token_conflict_error() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        CODE_LIVE_ACTIVITY_TOKEN_CONFLICT,
        "activity push token cannot be registered",
    )
}

enum TxFailure {
    Api(ApiError),
    Db(DbError),
}

impl From<DbError> for TxFailure {
    fn from(error: DbError) -> Self {
        TxFailure::Db(error)
    }
}

impl From<LiveActivityError> for TxFailure {
    fn from(error: LiveActivityError) -> Self {
        match error {
            LiveActivityError::TokenConflict => TxFailure::Api(opaque_token_conflict_error()),
            LiveActivityError::ConcurrentUpdate => TxFailure::Api(ApiError::coded(
                StatusCode::CONFLICT,
                CODE_CONCURRENT_LIVE_ACTIVITY_UPDATE,
                "concurrent live activity update; retry",
            )),
            LiveActivityError::Db(db) => TxFailure::Db(db),
        }
    }
}

fn settle_tx<T>(context: &str, result: Result<T, TxFailure>) -> Result<T, ApiError> {
    match result {
        Ok(value) => Ok(value),
        Err(TxFailure::Api(api)) => Err(api),
        Err(TxFailure::Db(db)) => Err(ApiError::internal(context, db)),
    }
}

async fn resolve_job_leased_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    run_status: RunStatus,
) -> Result<bool, DbError> {
    if run_status != RunStatus::Queued {
        return Ok(false);
    }
    let facts = momo_outbox::pending_job_facts_for_runs_in_tx(
        conn,
        workspace_id,
        &[(run_id, agent_member_id)],
    )
    .await
    .map_err(DbError::from)?;
    Ok(facts
        .into_iter()
        .find(|f| f.run_id == run_id)
        .is_some_and(|f| f.leased))
}

/// Build the per-(workspace, caller, device) rate-limit key so another member's
/// rejected requests cannot exhaust the device owner's budget.
pub fn live_activity_rate_limit_key(
    workspace_id: Uuid,
    member_id: Uuid,
    device_id: Uuid,
) -> String {
    format!("la:{workspace_id}:{member_id}:{device_id}")
}

enum PutTxOutcome {
    Upserted { created: bool, dto: LiveActivityDto },
    ExpiredScrubbed,
}

// ---------------------------------------------------------------------------
// PUT /v1/workspaces/{ws}/devices/{device}/live-activity
// ---------------------------------------------------------------------------

pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, device)): Path<(String, String)>,
    body: Bytes,
) -> Result<impl IntoResponse, ApiError> {
    require_live_activity_enabled(&state)?;
    require_full_human_session(&principal, full_person_session.as_ref())?;
    let workspace_id = parse_workspace_scope(&workspace, &principal)?;
    let device_id = parse_uuid_param(&device, "invalid device id")?;
    let input = parse_put_body(&body, &state.apns_ios_bundle_id)?;

    let member_id = principal.member_id;

    // Per-(caller, device) rate limit (ADR-0204 LA1-3: default 20/min).
    let rate_key = live_activity_rate_limit_key(workspace_id, member_id, device_id);
    let verdict = state.live_activity_rate_limiter.check(
        &rate_key,
        LIVE_ACTIVITY_PUT_RATE_LIMIT,
        Duration::from_secs(LIVE_ACTIVITY_PUT_RATE_WINDOW_SECS),
    );
    if !verdict.allowed {
        return Err(ApiError::coded(
            StatusCode::TOO_MANY_REQUESTS,
            CODE_RATE_LIMITED,
            "too many live activity updates; retry shortly",
        )
        .with_retry_after(verdict.retry_after_seconds));
    }

    let via_token_id = audit_via_token_id(&principal);
    let configured_apns_env = state.apns_env.clone();

    let tx_outcome = settle_tx(
        "live_activity.put",
        with_tenant_tx_prelude(
            &state.pool,
            workspace_id,
            |_conn| Box::pin(async move { Ok(()) }),
            |_conn| Box::pin(async move { Ok(()) }),
            move |conn| {
                Box::pin(async move {
                    let outcome = match upsert_live_activity_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        via_token_id,
                        device_id,
                        &input,
                        configured_apns_env.as_deref(),
                    )
                    .await
                    .map_err(TxFailure::from)?
                    {
                        Ok(outcome) => outcome,
                        // Commit the lazy `ttl_expired` token scrub without storing the new token.
                        Err(LiveActivityRejection::ActivityExpired) => {
                            return Ok(PutTxOutcome::ExpiredScrubbed);
                        }
                        Err(rej) => return Err(TxFailure::Api(map_rejection(rej))),
                    };

                    let job_leased = resolve_job_leased_in_tx(
                        conn,
                        workspace_id,
                        outcome.record.run_id,
                        outcome.agent_member_id,
                        outcome.run_status,
                    )
                    .await?;

                    let resolved = resolve_live_activity_status_in_tx(
                        conn,
                        workspace_id,
                        outcome.record.run_id,
                        member_id,
                        job_leased,
                    )
                    .await?
                    .ok_or_else(|| {
                        TxFailure::Api(map_rejection(LiveActivityRejection::RunNotFound))
                    })?;

                    let last_confirmed_at_ms = outcome
                        .record
                        .last_confirmed_at
                        .max(resolved.last_confirmed_at)
                        .timestamp_millis();
                    let dto = dto_from_record(
                        &outcome.record,
                        resolved.status,
                        last_confirmed_at_ms,
                        outcome.replaced_previous,
                    );
                    Ok(PutTxOutcome::Upserted {
                        created: outcome.created,
                        dto,
                    })
                })
            },
        )
        .await,
    )?;

    let (created, dto) = match tx_outcome {
        PutTxOutcome::Upserted { created, dto } => (created, dto),
        PutTxOutcome::ExpiredScrubbed => {
            return Err(map_rejection(LiveActivityRejection::ActivityExpired));
        }
    };

    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(PutLiveActivityResponse { live_activity: dto })))
}

// ---------------------------------------------------------------------------
// GET /v1/workspaces/{ws}/devices/{device}/live-activity
// ---------------------------------------------------------------------------

pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, device)): Path<(String, String)>,
) -> Result<Json<GetLiveActivityResponse>, ApiError> {
    require_live_activity_enabled(&state)?;
    require_full_human_session(&principal, full_person_session.as_ref())?;
    let workspace_id = parse_workspace_scope(&workspace, &principal)?;
    let device_id = parse_uuid_param(&device, "invalid device id")?;
    let member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let live_activity = settle_tx(
        "live_activity.get",
        with_tenant_tx_prelude(
            &state.pool,
            workspace_id,
            |_conn| Box::pin(async move { Ok(()) }),
            |_conn| Box::pin(async move { Ok(()) }),
            move |conn| {
                Box::pin(async move {
                    let lookup = get_active_live_activity_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        via_token_id,
                        device_id,
                    )
                    .await
                    .map_err(TxFailure::from)?
                    .map_err(|rej| TxFailure::Api(map_rejection(rej)))?;

                    let Some(lookup) = lookup else {
                        return Ok(None);
                    };

                    let job_leased = resolve_job_leased_in_tx(
                        conn,
                        workspace_id,
                        lookup.record.run_id,
                        lookup.agent_member_id,
                        lookup.run_status,
                    )
                    .await?;

                    let Some(resolved) = resolve_live_activity_status_in_tx(
                        conn,
                        workspace_id,
                        lookup.record.run_id,
                        member_id,
                        job_leased,
                    )
                    .await?
                    else {
                        // Fail-closed: viewer lost visibility of channel/run (offline recovery R3).
                        return Ok(None);
                    };

                    let last_confirmed_at_ms = lookup
                        .record
                        .last_confirmed_at
                        .max(resolved.last_confirmed_at)
                        .timestamp_millis();
                    Ok(Some(dto_from_record(
                        &lookup.record,
                        resolved.status,
                        last_confirmed_at_ms,
                        false,
                    )))
                })
            },
        )
        .await,
    )?;

    Ok(Json(GetLiveActivityResponse { live_activity }))
}

// ---------------------------------------------------------------------------
// DELETE /v1/workspaces/{ws}/devices/{device}/live-activity
// ---------------------------------------------------------------------------

pub async fn delete(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, device)): Path<(String, String)>,
    Query(query): Query<DeleteLiveActivityQuery>,
) -> Result<Json<DeleteLiveActivityResponse>, ApiError> {
    require_live_activity_enabled(&state)?;
    require_full_human_session(&principal, full_person_session.as_ref())?;
    let workspace_id = parse_workspace_scope(&workspace, &principal)?;
    let device_id = parse_uuid_param(&device, "invalid device id")?;
    let validated_activity_id = match query.activity_id.as_deref() {
        Some(raw) => Some(validate_activity_id(raw).map_err(map_input_error)?),
        None => None,
    };
    let member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let outcome = settle_tx(
        "live_activity.delete",
        with_tenant_tx_prelude(
            &state.pool,
            workspace_id,
            |_conn| Box::pin(async move { Ok(()) }),
            |_conn| Box::pin(async move { Ok(()) }),
            move |conn| {
                Box::pin(async move {
                    delete_live_activity_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        via_token_id,
                        device_id,
                        validated_activity_id.as_deref(),
                    )
                    .await
                    .map_err(TxFailure::from)?
                    .map_err(|rej| TxFailure::Api(map_rejection(rej)))
                })
            },
        )
        .await,
    )?;

    let response = match outcome {
        LiveActivityDeleteOutcome::Ended {
            activity_id,
            end_reason,
        } => DeleteLiveActivityResponse {
            ended: true,
            activity_id: Some(activity_id),
            end_reason: Some(end_reason),
            reason: None,
        },
        LiveActivityDeleteOutcome::AlreadyEndedOrReplaced => DeleteLiveActivityResponse {
            ended: false,
            activity_id: None,
            end_reason: None,
            reason: Some("already_ended_or_replaced"),
        },
        LiveActivityDeleteOutcome::NoActiveRegistration => DeleteLiveActivityResponse {
            ended: false,
            activity_id: None,
            end_reason: None,
            reason: None,
        },
    };
    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_push::DEFAULT_IOS_BUNDLE_ID;
    use serde_json::json;

    #[test]
    fn put_body_parser_rejects_extra_keys_oversize_and_never_echoes_raw_token() {
        let valid_token = "0".repeat(56) + "1234abcd";
        let run_id = Uuid::from_u128(0x5555).to_string();
        let valid_json = serde_json::to_vec(&json!({
            "runId": run_id,
            "activityId": "act-01",
            "activityPushToken": valid_token,
            "apnsEnv": "production",
            "apnsTopic": "app.momo.ios.push-type.liveactivity"
        }))
        .unwrap();

        let parsed = parse_put_body(&valid_json, DEFAULT_IOS_BUNDLE_ID).expect("valid body");
        assert_eq!(parsed.token_suffix(), "1234abcd");

        // Oversize (> 4 KiB) rejected with 413 payload_too_large before parsing.
        let oversized = vec![b' '; LIVE_ACTIVITY_MAX_BODY_BYTES + 1];
        let err = parse_put_body(&oversized, DEFAULT_IOS_BUNDLE_ID).unwrap_err();
        assert_eq!(err.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(err.code, Some(CODE_PAYLOAD_TOO_LARGE));

        // Extra unknown key rejected with 400 invalid_request (closed object).
        let extra = serde_json::to_vec(&json!({
            "runId": run_id,
            "activityId": "act-01",
            "activityPushToken": valid_token,
            "apnsEnv": "production",
            "apnsTopic": "app.momo.ios.push-type.liveactivity",
            "displayName": "should-be-rejected"
        }))
        .unwrap();
        let err = parse_put_body(&extra, DEFAULT_IOS_BUNDLE_ID).unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert_eq!(err.code, Some(CODE_INVALID_REQUEST));
        assert!(!err.message.contains(&valid_token));

        // Invalid token never echoed in error message.
        let bad_token = "not-a-hex-secret-token-value-1234567890";
        let bad = serde_json::to_vec(&json!({
            "runId": run_id,
            "activityId": "act-01",
            "activityPushToken": bad_token,
            "apnsEnv": "production",
            "apnsTopic": "app.momo.ios.push-type.liveactivity"
        }))
        .unwrap();
        let err = parse_put_body(&bad, DEFAULT_IOS_BUNDLE_ID).unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(!err.message.contains(bad_token));
    }

    #[test]
    fn require_full_human_session_blocks_agents_and_non_full_human_tokens() {
        let ws = Uuid::from_u128(1);
        let member = Uuid::from_u128(2);

        let human = Principal {
            workspace_id: ws,
            member_id: member,
            kind: PrincipalKind::Human,
            token_id: Some(Uuid::from_u128(3)),
            scopes: vec!["user".to_string()],
        };
        assert!(require_full_human_session(&human, None).is_err());
        assert!(require_full_human_session(&human, Some(&Extension(FullPersonSession))).is_ok());

        let agent = Principal {
            workspace_id: ws,
            member_id: member,
            kind: PrincipalKind::Agent,
            token_id: Some(Uuid::from_u128(4)),
            scopes: vec!["agent:port:connect".to_string()],
        };
        assert!(require_full_human_session(&agent, Some(&Extension(FullPersonSession))).is_err());
    }

    #[test]
    fn response_dtos_contain_only_closed_codes_and_timestamps_with_zero_names_or_free_text() {
        let dto = LiveActivityDto {
            id: "019b2c10-4b2a-7c10-8a11-000000000001".to_string(),
            device_id: "22222222-2222-2222-2222-222222222222".to_string(),
            run_id: "55555555-5555-5555-5555-555555555555".to_string(),
            activity_id: "8F6E2A1C-4B2D-4C11-9E02-112233445566".to_string(),
            token_suffix: "00000001".to_string(),
            apns_env: "production".to_string(),
            status: LiveActivityStatus::AwaitingApproval,
            selected_at_ms: 1_797_340_800_000,
            last_confirmed_at_ms: 1_797_340_800_000,
            expires_at_ms: 1_797_369_600_000,
            replaced_previous: false,
        };
        let value = serde_json::to_value(PutLiveActivityResponse { live_activity: dto }).unwrap();
        let inner = value["liveActivity"].as_object().unwrap();
        let keys: std::collections::BTreeSet<&str> = inner.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            std::collections::BTreeSet::from([
                "activityId",
                "apnsEnv",
                "deviceId",
                "expiresAtMs",
                "id",
                "lastConfirmedAtMs",
                "replacedPrevious",
                "runId",
                "selectedAtMs",
                "status",
                "tokenSuffix",
            ])
        );
        for forbidden in [
            "activityPushToken",
            "agentName",
            "displayName",
            "channelName",
            "approvalId",
            "stage",
            "body",
            "logoUrl",
        ] {
            assert!(!inner.contains_key(forbidden), "forbidden key {forbidden}");
        }
    }

    #[test]
    fn rate_limit_key_isolates_callers_so_other_members_cannot_exhaust_owner_quota() {
        let ws = Uuid::from_u128(1);
        let owner = Uuid::from_u128(2);
        let attacker = Uuid::from_u128(3);
        let device = Uuid::from_u128(4);

        let owner_key = live_activity_rate_limit_key(ws, owner, device);
        let attacker_key = live_activity_rate_limit_key(ws, attacker, device);
        assert_ne!(
            owner_key, attacker_key,
            "different callers targeting the same device must use separate rate-limit buckets"
        );

        let limiter = crate::rate_limit::SlidingWindowRateLimiter::new();
        let window = Duration::from_secs(LIVE_ACTIVITY_PUT_RATE_WINDOW_SECS);
        for _ in 0..LIVE_ACTIVITY_PUT_RATE_LIMIT {
            assert!(
                limiter
                    .check(&attacker_key, LIVE_ACTIVITY_PUT_RATE_LIMIT, window)
                    .allowed
            );
        }
        assert!(
            !limiter
                .check(&attacker_key, LIVE_ACTIVITY_PUT_RATE_LIMIT, window)
                .allowed,
            "attacker must be rate-limited after exhausting own bucket"
        );
        assert!(
            limiter
                .check(&owner_key, LIVE_ACTIVITY_PUT_RATE_LIMIT, window)
                .allowed,
            "device owner's bucket must remain untouched after attacker's rejected requests"
        );
    }

    #[test]
    fn session_mismatch_and_expired_rejections_map_to_closed_codes() {
        let mismatch = map_rejection(LiveActivityRejection::SessionMismatch);
        assert_eq!(mismatch.status, StatusCode::FORBIDDEN);
        assert_eq!(mismatch.code, Some(CODE_FORBIDDEN));

        let expired = map_rejection(LiveActivityRejection::ActivityExpired);
        assert_eq!(expired.status, StatusCode::CONFLICT);
        assert_eq!(expired.code, Some(CODE_ACTIVITY_ALREADY_ENDED));
    }
}
