//! Per-key optional spend limits and workspace-recorded period spend estimates
//! (ADR-0147 증보 2026-12-02 D1 · 로18 ①, #6510).
//!
//! ```text
//! GET  /v1/workspaces/{ws}/model-key-limits
//! PUT  /v1/workspaces/{ws}/model-key-limits/{keyRefId}
//! GET  /v1/workspaces/{ws}/model-key-monthly-cap
//! PUT  /v1/workspaces/{ws}/model-key-monthly-cap
//! GET  /v1/workspaces/{ws}/model-key-unknown-holds
//! POST /v1/workspaces/{ws}/model-key-unknown-holds/{holdId}/confirm
//! GET  /v1/workspaces/{ws}/model-key-unknown-attempts
//! POST /v1/workspaces/{ws}/model-key-unknown-attempts/{attemptId}/close
//! ```
//!
//! ## Authorization & atomicity contract
//!
//! 1. **Human full app session only.** Agents, developer tokens, and narrow push tokens are
//!    refused.
//! 2. **Strict workspace-scoped authority — NEVER installation-operator elevated.**
//!    This module deliberately avoids the shared operator gates that accept `platform:read`.
//!    Authoritative scope and owner are resolved strictly server-side from persisted key records
//!    (`provider_link.credential_id`, `provider_link_chain.id`, `personal_provider_link.id`),
//!    never from client claims:
//!    * Team key: ONLY an active `Owner` or `Admin` of `{ws}`.
//!    * Personal key: ONLY the active non-guest human owner recorded on the key in `{ws}`.
//!    * Missing, cross-workspace, and inaccessible references all receive one identical `404`
//!      response (`model_key_key_not_found`) so existence and scope never leak.
//! 3. **Plain tenant transactions only — NEVER enables installation-operator session settings.**
//!    `GET` runs inside `momo_db::with_tenant_tx` and `PUT` runs inside
//!    `momo_db::with_tenant_tx_prelude` with `E = KeyLimitWriteError`, locking membership via
//!    `active_workspace_role_for_update` and checking team key existence solely through the narrow
//!    read-only `SECURITY DEFINER` function `public.model_key_team_ref_exists(uuid, boolean)`.
//!    Any failure (including `audit_log` insertion failure) rolls back the entire transaction so
//!    zero limit changes survive without an audit row.
//! 4. **Zero secrets, zero provider-wide "actual balance".** Responses report only this
//!    workspace's recorded spend estimates (`scopeNote: "workspace_recorded_estimate_only"`) and
//!    only for keys the caller is authorized to view.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::{
    active_workspace_role, active_workspace_role_for_update, Principal, WorkspaceRole,
};
use momo_db::{with_tenant_tx, with_tenant_tx_prelude, DbError};
use momo_settings::{
    authorize_unknown_attempt_close_in_tx, authorize_workspace_monthly_cap_access,
    close_authorized_unknown_attempt_in_tx, confirm_model_key_unknown_hold_with_audit_in_tx,
    list_model_key_limits_with_spend_in_tx, list_model_key_unknown_attempts_in_tx,
    list_model_key_unknown_holds_and_alerts_in_tx, read_workspace_monthly_cap_in_tx,
    set_model_key_limit_with_audit_in_tx, set_workspace_monthly_cap_with_audit_in_tx,
    CloseUnknownAttemptError, CloseUnknownAttemptInput, CloseUnknownAttemptInvalid,
    ConfirmUnknownHoldError, KeyLimitInvalid, KeyLimitScope, KeyLimitWriteError, LimitWriteActor,
    LimitWriteDenied, ModelKeyLimitRecord, ModelKeyLimitWithSpend, ModelKeyUnknownAlertRecord,
    ModelKeyUnknownAttemptRecord, ModelKeyUnknownHoldRecord, ModelKeyUnknownHoldsAndAlerts,
    OptionalKeyLimit, SetModelKeyLimitInput, UnknownAttemptCloseEvidence,
    WorkspaceKeyPeriodBalance, WorkspaceMonthlyCapRecord,
};
use serde::{Deserialize, Serialize};

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    audit_via_token_id, has_platform_read_scope, path_uuid, require_human, settle_db,
    workspace_scope, DbRejectable,
};
use crate::AppState;

pub const MODEL_KEY_LIMIT_SCHEMA: &str = "momo.model_key_limit.v0";
pub const MODEL_KEY_LIMITS_SCHEMA: &str = "momo.model_key_limits.v0";
pub const WORKSPACE_MODEL_KEY_MONTHLY_CAP_SCHEMA: &str = "momo.workspace_model_key_monthly_cap.v0";
pub const WORKSPACE_MONTHLY_CAP_UNAVAILABLE_CODE: &str = "workspace_monthly_cap_unavailable";
pub const MODEL_KEY_UNKNOWN_HOLDS_SCHEMA: &str = "momo.model_key_unknown_holds.v0";
pub const MODEL_KEY_UNKNOWN_HOLD_CONFIRM_SCHEMA: &str = "momo.model_key_unknown_hold_confirm.v0";
pub const MODEL_KEY_UNKNOWN_ATTEMPTS_SCHEMA: &str = "momo.model_key_unknown_attempts.v0";
pub const MODEL_KEY_UNKNOWN_ATTEMPT_CLOSE_SCHEMA: &str = "momo.model_key_unknown_attempt_close.v0";
pub const WORKSPACE_SPEND_SCOPE_NOTE: &str = "workspace_recorded_estimate_only";

/// Required nullable integer field: omitting `optionalLimitMicroUsd` from JSON is rejected
/// (cannot silently erase an existing cap), whereas explicit `null` means "no limit" and `0`
/// means an explicit zero limit (#6510 AC1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequiredOptionalLimit(pub Option<i64>);

impl<'de> Deserialize<'de> for RequiredOptionalLimit {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct Visitor;

        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = RequiredOptionalLimit;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("an integer micro-USD amount or explicit JSON null")
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                Ok(RequiredOptionalLimit(None))
            }

            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                Ok(RequiredOptionalLimit(Some(v)))
            }

            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                let signed = i64::try_from(v)
                    .map_err(|_| E::custom("optionalLimitMicroUsd exceeds i64 range"))?;
                Ok(RequiredOptionalLimit(Some(signed)))
            }
        }

        // Using `deserialize_any` (not `deserialize_option`) ensures serde's
        // MissingFieldDeserializer errors out when the key is omitted, while explicit
        // JSON `null` invokes `visit_unit` -> `RequiredOptionalLimit(None)`.
        deserializer.deserialize_any(Visitor)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutModelKeyLimitRequest {
    pub key_scope: String,
    pub optional_limit_micro_usd: RequiredOptionalLimit,
    /// Optional IANA time zone name (e.g. `"Asia/Seoul"`). Omitted preserves the existing value
    /// (defaulting to `"UTC"` on first write).
    #[serde(default)]
    pub period_tz: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelKeyLimitListResponse {
    pub schema: &'static str,
    pub scope_note: &'static str,
    pub limits: Vec<ModelKeyLimitDto>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelKeyLimitDto {
    pub schema: &'static str,
    pub scope_note: &'static str,
    pub key_ref_id: String,
    pub key_scope: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_member_id: Option<String>,
    /// Explicitly emitted as `null` when unlimited so clients never confuse absence with `0`.
    pub optional_limit_micro_usd: Option<i64>,
    pub period_tz: String,
    pub limit_version: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
    pub updated_at_ms: i64,
    pub workspace_spend_estimate: WorkspaceSpendEstimateDto,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSpendEstimateDto {
    pub period_tz: String,
    pub period_start_ms: i64,
    pub period_end_ms: i64,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
    pub unpriced_attempt_count: i32,
}

pub fn dto_from_parts(
    limit: &ModelKeyLimitRecord,
    balance: &WorkspaceKeyPeriodBalance,
) -> ModelKeyLimitDto {
    ModelKeyLimitDto {
        schema: MODEL_KEY_LIMIT_SCHEMA,
        scope_note: WORKSPACE_SPEND_SCOPE_NOTE,
        key_ref_id: limit.key_ref_id.to_string(),
        key_scope: limit.key_scope.as_str(),
        owner_member_id: limit.owner_member_id.map(|id| id.to_string()),
        optional_limit_micro_usd: limit.optional_limit.as_opt_micro_usd(),
        period_tz: limit.period_tz.clone(),
        limit_version: limit.limit_version,
        updated_by: limit.updated_by.map(|id| id.to_string()),
        updated_at_ms: limit.updated_at.timestamp_millis(),
        workspace_spend_estimate: WorkspaceSpendEstimateDto {
            period_tz: balance.period_tz.clone(),
            period_start_ms: balance.period_start.timestamp_millis(),
            period_end_ms: balance.period_end.timestamp_millis(),
            confirmed_spent_micro_usd: balance.confirmed_spent_micro_usd,
            active_reserved_micro_usd: balance.active_reserved_micro_usd,
            unknown_reserved_micro_usd: balance.unknown_reserved_micro_usd,
            unpriced_attempt_count: balance.unpriced_attempt_count,
        },
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceModelKeyMonthlyCapDto {
    pub schema: &'static str,
    pub workspace_id: String,
    /// Explicitly emitted as `null` when uncapped so clients never confuse absence with `0`.
    pub monthly_cap_micro_usd: Option<i64>,
    pub updated_at_ms: i64,
}

pub fn workspace_cap_dto_from_record(
    record: &WorkspaceMonthlyCapRecord,
) -> WorkspaceModelKeyMonthlyCapDto {
    WorkspaceModelKeyMonthlyCapDto {
        schema: WORKSPACE_MODEL_KEY_MONTHLY_CAP_SCHEMA,
        workspace_id: record.workspace_id.to_string(),
        monthly_cap_micro_usd: record.monthly_cap.as_opt_micro_usd(),
        updated_at_ms: record.updated_at.timestamp_millis(),
    }
}

/// Strictly parse `PUT /v1/workspaces/{ws}/model-key-monthly-cap` JSON body (#7737):
/// accepts only `{"monthlyCapMicroUsd": <integer 0..=1e12 | null>}` and rejects decimals,
/// negatives, out-of-range integers, missing fields, and unknown fields with closed 400 codes.
pub fn parse_put_workspace_monthly_cap_request(
    body: &serde_json::Value,
) -> Result<OptionalKeyLimit, ApiError> {
    let Some(map) = body.as_object() else {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "workspace_monthly_cap_invalid_request",
            "request body must be a JSON object",
        ));
    };
    if map.keys().any(|key| key != "monthlyCapMicroUsd") {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "workspace_monthly_cap_invalid_request",
            "unknown field in workspace monthly cap request",
        ));
    }
    let Some(raw) = map.get("monthlyCapMicroUsd") else {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "workspace_monthly_cap_missing",
            "monthlyCapMicroUsd is required (integer micro-USD or null)",
        ));
    };
    match raw {
        serde_json::Value::Null => Ok(OptionalKeyLimit::Unlimited),
        serde_json::Value::Number(num) => {
            if let Some(signed) = num.as_i64() {
                OptionalKeyLimit::from_opt_micro_usd(Some(signed))
                    .map_err(|err| map_write_error(KeyLimitWriteError::Invalid(err)))
            } else if num.as_u64().is_some() {
                Err(map_write_error(KeyLimitWriteError::Invalid(
                    KeyLimitInvalid::LimitOutOfRange,
                )))
            } else {
                Err(ApiError::coded(
                    StatusCode::BAD_REQUEST,
                    "workspace_monthly_cap_not_integer",
                    "monthlyCapMicroUsd must be an integer micro-USD amount or null",
                ))
            }
        }
        _ => Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "workspace_monthly_cap_not_integer",
            "monthlyCapMicroUsd must be an integer micro-USD amount or null",
        )),
    }
}

/// Cut-over guard (#7994 · #7737): the default outbound send path (`live_key_failover_enabled = false`)
/// does not reserve against the model-key ledger and cap-reached admin notifications are not wired
/// yet. Refuse setting or changing any numeric workspace monthly cap until enforcement is ready,
/// while keeping explicit `null` (`OptionalKeyLimit::Unlimited`) open so an operator can clear a
/// pre-existing cap.
pub fn check_workspace_monthly_cap_write_allowed(
    requested: OptionalKeyLimit,
) -> Result<(), ApiError> {
    if matches!(requested, OptionalKeyLimit::Capped(_)) {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            WORKSPACE_MONTHLY_CAP_UNAVAILABLE_CODE,
            "workspace monthly cap enforcement is not ready yet; setting or changing a cap is unavailable",
        ));
    }
    Ok(())
}

fn dto_from_row(row: &ModelKeyLimitWithSpend) -> ModelKeyLimitDto {
    dto_from_parts(&row.limit, &row.balance)
}

fn map_denied(denied: LimitWriteDenied) -> ApiError {
    match denied {
        LimitWriteDenied::HumanFullSessionRequired => ApiError::coded(
            StatusCode::FORBIDDEN,
            "model_key_limit_full_session_required",
            denied.to_string(),
        ),
        LimitWriteDenied::WorkspaceMismatch => ApiError::coded(
            StatusCode::FORBIDDEN,
            "model_key_limit_workspace_mismatch",
            denied.to_string(),
        ),
        LimitWriteDenied::ActiveMemberRequired => ApiError::coded(
            StatusCode::FORBIDDEN,
            "model_key_limit_active_member_required",
            denied.to_string(),
        ),
        LimitWriteDenied::WorkspaceAdminRequired => ApiError::coded(
            StatusCode::FORBIDDEN,
            "model_key_workspace_cap_admin_required",
            denied.to_string(),
        ),
        LimitWriteDenied::KeyNotAccessible => ApiError::coded(
            StatusCode::NOT_FOUND,
            "model_key_key_not_found",
            denied.to_string(),
        ),
    }
}

pub(crate) fn map_write_error(error: KeyLimitWriteError) -> ApiError {
    match error {
        KeyLimitWriteError::Denied(denied) => map_denied(denied),
        KeyLimitWriteError::Invalid(invalid) => {
            let code = match invalid {
                KeyLimitInvalid::LimitOutOfRange => "model_key_limit_out_of_range",
                KeyLimitInvalid::InvalidKeyScope => "model_key_limit_invalid_scope",
                KeyLimitInvalid::InvalidTimeZone => "model_key_limit_invalid_timezone",
                KeyLimitInvalid::ScopeMismatch => "model_key_limit_scope_mismatch",
                KeyLimitInvalid::OwnerScopeMismatch => "model_key_limit_owner_scope_mismatch",
                KeyLimitInvalid::ImmutableScopeOrOwner => "model_key_limit_immutable_scope",
            };
            ApiError::coded(StatusCode::BAD_REQUEST, code, invalid.to_string())
        }
        KeyLimitWriteError::Db(db_error) => ApiError::internal("model_key_limits.put", db_error),
    }
}

/// `GET /v1/workspaces/{ws}/model-key-limits`
///
/// Active workspace owner/admin sees this workspace's team key limits plus their own personal key
/// limits; an active regular member sees only their own personal key limits. Guests and
/// non-members are refused (403).
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<ModelKeyLimitListResponse>, ApiError> {
    require_human(&principal, "model key limits require a human bearer")?;
    if full_person_session.is_none() {
        return Err(map_denied(LimitWriteDenied::HumanFullSessionRequired));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<Vec<ModelKeyLimitWithSpend>> =
        with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, member_id)
                    .await
                    .map_err(DbError::from)?;
                let include_team_keys = match role {
                    Some(WorkspaceRole::Owner | WorkspaceRole::Admin) => true,
                    Some(WorkspaceRole::Member) => false,
                    Some(WorkspaceRole::Guest) | None => {
                        return Ok(Err(map_denied(LimitWriteDenied::ActiveMemberRequired)));
                    }
                };
                let rows = list_model_key_limits_with_spend_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    include_team_keys,
                )
                .await?;
                Ok(Ok(rows))
            })
        })
        .await;

    let rows = settle_db("model_key_limits.list", outcome)?;
    Ok(Json(ModelKeyLimitListResponse {
        schema: MODEL_KEY_LIMITS_SCHEMA,
        scope_note: WORKSPACE_SPEND_SCOPE_NOTE,
        limits: rows.iter().map(dto_from_row).collect(),
    }))
}

/// `PUT /v1/workspaces/{ws}/model-key-limits/{keyRefId}`
///
/// Resolves `keyRefId` server-side from persisted key records, verifies authority against the
/// server-resolved scope and owner, sets or clears the optional monthly spend limit (integer
/// micro-USD) and optional IANA period time zone, and writes one `model_key_limit.updated` audit
/// entry in the same transaction.
pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, raw_key_ref_id)): Path<(String, String)>,
    Json(request): Json<PutModelKeyLimitRequest>,
) -> Result<Json<ModelKeyLimitDto>, ApiError> {
    require_human(&principal, "model key limits require a human bearer")?;
    if full_person_session.is_none() {
        return Err(map_denied(LimitWriteDenied::HumanFullSessionRequired));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let key_ref_id = path_uuid(&raw_key_ref_id, "invalid keyRefId")?;

    let expected_key_scope = KeyLimitScope::parse(&request.key_scope)
        .ok_or_else(|| ApiError::bad_request("keyScope must be team or personal"))?;
    let optional_limit = OptionalKeyLimit::from_opt_micro_usd(request.optional_limit_micro_usd.0)
        .map_err(|err| map_write_error(KeyLimitWriteError::Invalid(err)))?;
    let period_tz = match request.period_tz {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 64 {
                return Err(map_write_error(KeyLimitWriteError::Invalid(
                    KeyLimitInvalid::InvalidTimeZone,
                )));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };

    let principal_workspace_id = principal.workspace_id;
    let actor_member_id = principal.member_id;
    let is_installation_operator = has_platform_read_scope(&principal);
    let via_token = audit_via_token_id(&principal);

    let input = SetModelKeyLimitInput {
        key_ref_id,
        expected_key_scope: Some(expected_key_scope),
        optional_limit,
        period_tz,
    };

    let outcome = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let workspace_role =
                    active_workspace_role_for_update(conn, workspace_id, actor_member_id)
                        .await
                        .map_err(DbError::from)?;
                let actor = LimitWriteActor {
                    is_human: true,
                    has_full_person_session: true,
                    principal_workspace_id,
                    actor_member_id,
                    workspace_role,
                    is_installation_operator,
                };
                set_model_key_limit_with_audit_in_tx(conn, workspace_id, &actor, via_token, &input)
                    .await
            })
        },
    )
    .await
    .map_err(map_write_error)?;

    Ok(Json(dto_from_parts(&outcome.limit, &outcome.balance)))
}

/// `GET /v1/workspaces/{ws}/model-key-monthly-cap`
///
/// Reads the workspace-wide monthly team-key spend cap (`workspace.model_key_monthly_cap_micro_usd`).
/// Strictly limited to an active `Owner` or `Admin` of `{ws}` on a human full app session.
pub async fn get_workspace_cap(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<WorkspaceModelKeyMonthlyCapDto>, ApiError> {
    require_human(&principal, "workspace monthly cap requires a human bearer")?;
    if full_person_session.is_none() {
        return Err(map_denied(LimitWriteDenied::HumanFullSessionRequired));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let principal_workspace_id = principal.workspace_id;
    let actor_member_id = principal.member_id;
    let is_installation_operator = has_platform_read_scope(&principal);

    let outcome: DbRejectable<WorkspaceMonthlyCapRecord> =
        with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let workspace_role = active_workspace_role(conn, workspace_id, actor_member_id)
                    .await
                    .map_err(DbError::from)?;
                let actor = LimitWriteActor {
                    is_human: true,
                    has_full_person_session: true,
                    principal_workspace_id,
                    actor_member_id,
                    workspace_role,
                    is_installation_operator,
                };
                match read_workspace_monthly_cap_in_tx(conn, workspace_id, &actor).await {
                    Ok(Some(record)) => Ok(Ok(record)),
                    Ok(None) => Ok(Err(ApiError::not_found("workspace not found"))),
                    Err(KeyLimitWriteError::Db(db_err)) => Err(db_err),
                    Err(other) => Ok(Err(map_write_error(other))),
                }
            })
        })
        .await;

    let record = settle_db("model_key_monthly_cap.get", outcome)?;
    Ok(Json(workspace_cap_dto_from_record(&record)))
}

/// `PUT /v1/workspaces/{ws}/model-key-monthly-cap`
///
/// Clears `workspace.model_key_monthly_cap_micro_usd` (with one
/// `workspace_model_key_monthly_cap.updated` audit entry in the same tenant transaction when the
/// stored value changes, #7737) and refuses setting or changing any numeric cap with
/// `400 workspace_monthly_cap_unavailable` until default-path ledger reservation and admin
/// notification enforcement are ready (#7994).
/// Strictly limited to an active `Owner` or `Admin` of `{ws}` on a human full app session.
pub async fn put_workspace_cap(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Json(raw_body): Json<serde_json::Value>,
) -> Result<Json<WorkspaceModelKeyMonthlyCapDto>, ApiError> {
    require_human(&principal, "workspace monthly cap requires a human bearer")?;
    if full_person_session.is_none() {
        return Err(map_denied(LimitWriteDenied::HumanFullSessionRequired));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let principal_workspace_id = principal.workspace_id;
    let actor_member_id = principal.member_id;
    let is_installation_operator = has_platform_read_scope(&principal);
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<WorkspaceMonthlyCapRecord> =
        with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let workspace_role =
                    active_workspace_role_for_update(conn, workspace_id, actor_member_id)
                        .await
                        .map_err(DbError::from)?;
                let actor = LimitWriteActor {
                    is_human: true,
                    has_full_person_session: true,
                    principal_workspace_id,
                    actor_member_id,
                    workspace_role,
                    is_installation_operator,
                };
                if let Err(denied) = authorize_workspace_monthly_cap_access(&actor, workspace_id) {
                    return Ok(Err(map_denied(denied)));
                }
                let new_cap = match parse_put_workspace_monthly_cap_request(&raw_body) {
                    Ok(cap) => cap,
                    Err(err) => return Ok(Err(err)),
                };
                if let Err(err) = check_workspace_monthly_cap_write_allowed(new_cap) {
                    return Ok(Err(err));
                }
                match set_workspace_monthly_cap_with_audit_in_tx(
                    conn,
                    workspace_id,
                    &actor,
                    via_token,
                    new_cap,
                )
                .await
                {
                    Ok(Some(saved)) => Ok(Ok(saved.record)),
                    Ok(None) => Ok(Err(ApiError::not_found("workspace not found"))),
                    Err(KeyLimitWriteError::Db(db_err)) => Err(db_err),
                    Err(other) => Ok(Err(map_write_error(other))),
                }
            })
        })
        .await;

    let record = settle_db("model_key_monthly_cap.put", outcome)?;
    Ok(Json(workspace_cap_dto_from_record(&record)))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelKeyUnknownHoldDto {
    pub id: String,
    pub workspace_id: String,
    pub key_ref_id: String,
    pub key_scope: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requester_member_id: Option<String>,
    pub trigger_attempt_id: String,
    pub held_at_ms: i64,
    pub confirmed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_by: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelKeyUnknownAlertDto {
    pub id: String,
    pub workspace_id: String,
    pub key_ref_id: String,
    pub key_scope: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requester_member_id: Option<String>,
    pub reason: &'static str,
    pub target_audience: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hold_id: Option<String>,
    pub period_start_ms: Option<i64>,
    pub pending_unknown_count: i32,
    pub unknown_reserved_micro_usd: i64,
    pub created_at_ms: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelKeyUnknownHoldListResponse {
    pub schema: &'static str,
    pub holds: Vec<ModelKeyUnknownHoldDto>,
    pub alerts: Vec<ModelKeyUnknownAlertDto>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmModelKeyUnknownHoldResponse {
    pub schema: &'static str,
    pub outcome: &'static str,
    pub changed: bool,
    pub hold: ModelKeyUnknownHoldDto,
}

pub fn unknown_hold_dto_from_record(rec: &ModelKeyUnknownHoldRecord) -> ModelKeyUnknownHoldDto {
    ModelKeyUnknownHoldDto {
        id: rec.id.to_string(),
        workspace_id: rec.workspace_id.to_string(),
        key_ref_id: rec.key_ref_id.to_string(),
        key_scope: rec.key_scope.as_str(),
        owner_member_id: rec.owner_member_id.map(|id| id.to_string()),
        requester_member_id: rec.requester_member_id.map(|id| id.to_string()),
        trigger_attempt_id: rec.trigger_attempt_id.to_string(),
        held_at_ms: rec.held_at.timestamp_millis(),
        confirmed_at_ms: rec.confirmed_at.map(|ts| ts.timestamp_millis()),
        confirmed_by: rec.confirmed_by.map(|id| id.to_string()),
    }
}

pub fn unknown_alert_dto_from_record(rec: &ModelKeyUnknownAlertRecord) -> ModelKeyUnknownAlertDto {
    ModelKeyUnknownAlertDto {
        id: rec.id.to_string(),
        workspace_id: rec.workspace_id.to_string(),
        key_ref_id: rec.key_ref_id.to_string(),
        key_scope: rec.key_scope.as_str(),
        owner_member_id: rec.owner_member_id.map(|id| id.to_string()),
        requester_member_id: rec.requester_member_id.map(|id| id.to_string()),
        reason: rec.reason.as_str(),
        target_audience: rec.target_audience.as_str(),
        hold_id: rec.hold_id.map(|id| id.to_string()),
        period_start_ms: rec.period_start.map(|ts| ts.timestamp_millis()),
        pending_unknown_count: rec.pending_unknown_count,
        unknown_reserved_micro_usd: rec.unknown_reserved_micro_usd,
        created_at_ms: rec.created_at.timestamp_millis(),
    }
}

pub(crate) fn map_confirm_hold_error(error: ConfirmUnknownHoldError) -> ApiError {
    match error {
        ConfirmUnknownHoldError::Denied(LimitWriteDenied::KeyNotAccessible) => ApiError::coded(
            StatusCode::NOT_FOUND,
            "model_key_unknown_hold_not_found",
            "model key unknown hold not found",
        ),
        ConfirmUnknownHoldError::Denied(denied) => map_denied(denied),
        ConfirmUnknownHoldError::PendingUnresolved { .. } => ApiError::coded(
            StatusCode::CONFLICT,
            "model_key_unknown_hold_pending_unresolved",
            error.to_string(),
        ),
        ConfirmUnknownHoldError::Db(db_error) => {
            ApiError::internal("model_key_unknown_holds.confirm", db_error)
        }
    }
}

/// `GET /v1/workspaces/{ws}/model-key-unknown-holds`
///
/// Lists persisted 4-unknown confirmation holds and deduplicated alerts visible to the caller in
/// `{ws}` (#7792): workspace owners/admins see team keys + their own personal keys; active
/// regular members see only their own personal keys; guests, agents, non-full sessions, and
/// installation-operator-only callers are refused (403).
pub async fn list_unknown_holds(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<ModelKeyUnknownHoldListResponse>, ApiError> {
    require_human(&principal, "model key unknown holds require a human bearer")?;
    if full_person_session.is_none() {
        return Err(map_denied(LimitWriteDenied::HumanFullSessionRequired));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<ModelKeyUnknownHoldsAndAlerts> =
        with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, member_id)
                    .await
                    .map_err(DbError::from)?;
                let include_team_keys = match role {
                    Some(WorkspaceRole::Owner | WorkspaceRole::Admin) => true,
                    Some(WorkspaceRole::Member) => false,
                    Some(WorkspaceRole::Guest) | None => {
                        return Ok(Err(map_denied(LimitWriteDenied::ActiveMemberRequired)));
                    }
                };
                let rows = list_model_key_unknown_holds_and_alerts_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    include_team_keys,
                )
                .await?;
                Ok(Ok(rows))
            })
        })
        .await;

    let data = settle_db("model_key_unknown_holds.list", outcome)?;
    Ok(Json(ModelKeyUnknownHoldListResponse {
        schema: MODEL_KEY_UNKNOWN_HOLDS_SCHEMA,
        holds: data
            .holds
            .iter()
            .map(unknown_hold_dto_from_record)
            .collect(),
        alerts: data
            .alerts
            .iter()
            .map(unknown_alert_dto_from_record)
            .collect(),
    }))
}

/// `POST /v1/workspaces/{ws}/model-key-unknown-holds/{holdId}/confirm`
///
/// Confirms (clears) one persisted 4-unknown confirmation hold once pending unknown attempts are
/// below 4 (#7792, ADR-0147 389·444·538줄, ADR-0228 281줄, R77). Team keys require an active
/// workspace owner/admin; personal keys require the active human key owner. Touches 0 balances
/// and replays 0 stopped/queued runs; concurrent repeats confirm once and return `already_confirmed`.
pub async fn confirm_unknown_hold(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, raw_hold_id)): Path<(String, String)>,
) -> Result<Json<ConfirmModelKeyUnknownHoldResponse>, ApiError> {
    require_human(
        &principal,
        "confirming a model key unknown hold requires a human bearer",
    )?;
    if full_person_session.is_none() {
        return Err(map_denied(LimitWriteDenied::HumanFullSessionRequired));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let hold_id = path_uuid(&raw_hold_id, "invalid holdId")?;

    let principal_workspace_id = principal.workspace_id;
    let actor_member_id = principal.member_id;
    let is_installation_operator = has_platform_read_scope(&principal);
    let via_token = audit_via_token_id(&principal);

    let result = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let workspace_role =
                    active_workspace_role_for_update(conn, workspace_id, actor_member_id)
                        .await
                        .map_err(DbError::from)?;
                let actor = LimitWriteActor {
                    is_human: true,
                    has_full_person_session: true,
                    principal_workspace_id,
                    actor_member_id,
                    workspace_role,
                    is_installation_operator,
                };
                confirm_model_key_unknown_hold_with_audit_in_tx(
                    conn,
                    workspace_id,
                    &actor,
                    via_token,
                    hold_id,
                )
                .await
            })
        },
    )
    .await
    .map_err(map_confirm_hold_error)?;

    Ok(Json(ConfirmModelKeyUnknownHoldResponse {
        schema: MODEL_KEY_UNKNOWN_HOLD_CONFIRM_SCHEMA,
        outcome: result.outcome.as_str(),
        changed: result.changed,
        hold: unknown_hold_dto_from_record(&result.hold),
    }))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelKeyUnknownAttemptDto {
    pub id: String,
    pub workspace_id: String,
    pub run_id: String,
    pub key_ref_id: String,
    pub key_scope: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requester_member_id: Option<String>,
    pub model: String,
    pub period_tz: String,
    pub period_start_ms: i64,
    pub period_end_ms: i64,
    pub max_reserved_micro_usd: i64,
    pub unknown_marked_at_ms: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelKeyUnknownAttemptListResponse {
    pub schema: &'static str,
    pub attempts: Vec<ModelKeyUnknownAttemptDto>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloseModelKeyUnknownAttemptResponse {
    pub schema: &'static str,
    pub outcome: &'static str,
    pub changed: bool,
    pub attempt_id: String,
    pub period_start_ms: i64,
    pub confirmed_spent_micro_usd: i64,
    pub active_reserved_micro_usd: i64,
    pub unknown_reserved_micro_usd: i64,
}

pub fn unknown_attempt_dto_from_record(
    rec: &ModelKeyUnknownAttemptRecord,
) -> ModelKeyUnknownAttemptDto {
    ModelKeyUnknownAttemptDto {
        id: rec.id.to_string(),
        workspace_id: rec.workspace_id.to_string(),
        run_id: rec.run_id.to_string(),
        key_ref_id: rec.key_ref_id.to_string(),
        key_scope: rec.key_scope.as_str(),
        owner_member_id: rec.owner_member_id.map(|id| id.to_string()),
        requester_member_id: rec.requester_member_id.map(|id| id.to_string()),
        model: rec.model.clone(),
        period_tz: rec.period_tz.clone(),
        period_start_ms: rec.period_start.timestamp_millis(),
        period_end_ms: rec.period_end.timestamp_millis(),
        max_reserved_micro_usd: rec.max_reserved_micro_usd,
        unknown_marked_at_ms: rec.unknown_marked_at.timestamp_millis(),
    }
}

/// Strictly parse `POST /v1/workspaces/{ws}/model-key-unknown-attempts/{attemptId}/close` JSON
/// body (#7995): accepts only `evidence` (`"billed"` | `"not_billed"`), `evidenceRef`
/// (`^[A-Za-z0-9._:#/-]{1,200}$`), and `actualCostMicroUsd` (`0..=1e12` integer for `billed`,
/// omitted or `null` for `not_billed`). Rejects unknown fields, decimals, and out-of-range values.
pub fn parse_close_unknown_attempt_request(
    body: &serde_json::Value,
) -> Result<CloseUnknownAttemptInput, ApiError> {
    let Some(map) = body.as_object() else {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "model_key_unknown_attempt_invalid_request",
            "request body must be a JSON object",
        ));
    };
    if map.keys().any(|key| {
        !matches!(
            key.as_str(),
            "evidence" | "evidenceRef" | "actualCostMicroUsd"
        )
    }) {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "model_key_unknown_attempt_invalid_request",
            "unknown field in close unknown attempt request",
        ));
    }
    let evidence = map
        .get("evidence")
        .and_then(serde_json::Value::as_str)
        .and_then(UnknownAttemptCloseEvidence::parse)
        .ok_or_else(|| map_close_attempt_invalid(CloseUnknownAttemptInvalid::InvalidEvidence))?;
    let evidence_ref = map
        .get("evidenceRef")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| map_close_attempt_invalid(CloseUnknownAttemptInvalid::InvalidEvidenceRef))?;
    let actual_cost_micro_usd = match map.get("actualCostMicroUsd") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::Number(num)) => {
            if let Some(signed) = num.as_i64() {
                Some(signed)
            } else {
                return Err(map_close_attempt_invalid(
                    CloseUnknownAttemptInvalid::InvalidActualCost,
                ));
            }
        }
        Some(_) => {
            return Err(map_close_attempt_invalid(
                CloseUnknownAttemptInvalid::InvalidActualCost,
            ));
        }
    };
    CloseUnknownAttemptInput::new(evidence, evidence_ref, actual_cost_micro_usd)
        .map_err(map_close_attempt_invalid)
}

fn map_close_attempt_invalid(invalid: CloseUnknownAttemptInvalid) -> ApiError {
    let code = match invalid {
        CloseUnknownAttemptInvalid::InvalidEvidence => "model_key_unknown_attempt_invalid_evidence",
        CloseUnknownAttemptInvalid::InvalidEvidenceRef => {
            "model_key_unknown_attempt_invalid_evidence_ref"
        }
        CloseUnknownAttemptInvalid::InvalidActualCost => {
            "model_key_unknown_attempt_invalid_actual_cost"
        }
    };
    ApiError::coded(StatusCode::BAD_REQUEST, code, invalid.to_string())
}

pub(crate) fn map_close_attempt_error(error: CloseUnknownAttemptError) -> ApiError {
    match error {
        CloseUnknownAttemptError::Denied(LimitWriteDenied::KeyNotAccessible) => ApiError::coded(
            StatusCode::NOT_FOUND,
            "model_key_unknown_attempt_not_found",
            "model key unknown attempt not found",
        ),
        CloseUnknownAttemptError::Denied(denied) => map_denied(denied),
        CloseUnknownAttemptError::Invalid(invalid) => map_close_attempt_invalid(invalid),
        CloseUnknownAttemptError::NotUnknown => ApiError::coded(
            StatusCode::CONFLICT,
            "model_key_unknown_attempt_not_unknown",
            "only an unknown attempt can be closed",
        ),
        CloseUnknownAttemptError::Db(db_error) => {
            ApiError::internal("model_key_unknown_attempts.close", db_error)
        }
    }
}

enum CloseAttemptTxError {
    Api(ApiError),
    Db(DbError),
}

impl From<DbError> for CloseAttemptTxError {
    fn from(err: DbError) -> Self {
        Self::Db(err)
    }
}

impl From<CloseUnknownAttemptError> for CloseAttemptTxError {
    fn from(err: CloseUnknownAttemptError) -> Self {
        Self::Api(map_close_attempt_error(err))
    }
}

/// `GET /v1/workspaces/{ws}/model-key-unknown-attempts`
///
/// Lists pending `status = 'unknown'` model-key attempts visible to the caller in `{ws}`
/// (#7995, ADR-0147 389·392·536줄, ADR-0228 281줄, R77): workspace owners/admins see team-key
/// unknown attempts plus their own personal-key unknown attempts; active regular members see only
/// their own personal-key unknown attempts. Guests, agents, non-full sessions, foreign callers,
/// and installation-operator-only callers are refused (403).
pub async fn list_unknown_attempts(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<ModelKeyUnknownAttemptListResponse>, ApiError> {
    require_human(
        &principal,
        "model key unknown attempts require a human bearer",
    )?;
    if full_person_session.is_none() {
        return Err(map_denied(LimitWriteDenied::HumanFullSessionRequired));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<Vec<ModelKeyUnknownAttemptRecord>> =
        with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, member_id)
                    .await
                    .map_err(DbError::from)?;
                let include_team_keys = match role {
                    Some(WorkspaceRole::Owner | WorkspaceRole::Admin) => true,
                    Some(WorkspaceRole::Member) => false,
                    Some(WorkspaceRole::Guest) | None => {
                        return Ok(Err(map_denied(LimitWriteDenied::ActiveMemberRequired)));
                    }
                };
                let rows = list_model_key_unknown_attempts_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    include_team_keys,
                )
                .await?;
                Ok(Ok(rows))
            })
        })
        .await;

    let rows = settle_db("model_key_unknown_attempts.list", outcome)?;
    Ok(Json(ModelKeyUnknownAttemptListResponse {
        schema: MODEL_KEY_UNKNOWN_ATTEMPTS_SCHEMA,
        attempts: rows.iter().map(unknown_attempt_dto_from_record).collect(),
    }))
}

/// `POST /v1/workspaces/{ws}/model-key-unknown-attempts/{attemptId}/close`
///
/// Closes one pending `unknown` model-key attempt with verified billing evidence through
/// `public.model_key_ledger_close_unknown` (#7252 · #7995, ADR-0147 389·392·535–540줄,
/// ADR-0228 281줄, R77). Team-key attempts require an active human owner/admin of `{ws}`;
/// personal-key attempts require the active non-guest human owner of that personal key.
/// Missing, cross-workspace, and inaccessible attempts return an identical 404 before body
/// validation. Does NOT clear any persisted 4-unknown hold — callers confirm the hold separately
/// once pending unknowns drop below 4.
pub async fn close_unknown_attempt(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, raw_attempt_id)): Path<(String, String)>,
    Json(raw_body): Json<serde_json::Value>,
) -> Result<Json<CloseModelKeyUnknownAttemptResponse>, ApiError> {
    require_human(
        &principal,
        "closing a model key unknown attempt requires a human bearer",
    )?;
    if full_person_session.is_none() {
        return Err(map_denied(LimitWriteDenied::HumanFullSessionRequired));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let attempt_id = path_uuid(&raw_attempt_id, "invalid attemptId")?;

    let principal_workspace_id = principal.workspace_id;
    let actor_member_id = principal.member_id;
    let is_installation_operator = has_platform_read_scope(&principal);

    let result = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let workspace_role =
                    active_workspace_role_for_update(conn, workspace_id, actor_member_id)
                        .await
                        .map_err(DbError::from)?;
                let actor = LimitWriteActor {
                    is_human: true,
                    has_full_person_session: true,
                    principal_workspace_id,
                    actor_member_id,
                    workspace_role,
                    is_installation_operator,
                };
                let target =
                    authorize_unknown_attempt_close_in_tx(conn, workspace_id, &actor, attempt_id)
                        .await?;
                let input = parse_close_unknown_attempt_request(&raw_body)
                    .map_err(CloseAttemptTxError::Api)?;
                momo_messaging::bind_owner_guc(conn, actor_member_id).await?;
                close_authorized_unknown_attempt_in_tx(conn, target, &input)
                    .await
                    .map_err(CloseAttemptTxError::from)
            })
        },
    )
    .await
    .map_err(|err| match err {
        CloseAttemptTxError::Api(api) => api,
        CloseAttemptTxError::Db(db) => ApiError::internal("model_key_unknown_attempts.close", db),
    })?;

    Ok(Json(CloseModelKeyUnknownAttemptResponse {
        schema: MODEL_KEY_UNKNOWN_ATTEMPT_CLOSE_SCHEMA,
        outcome: result.outcome.as_str(),
        changed: result.changed,
        attempt_id: result.attempt_id.to_string(),
        period_start_ms: result.period_start.timestamp_millis(),
        confirmed_spent_micro_usd: result.confirmed_spent_micro_usd,
        active_reserved_micro_usd: result.active_reserved_micro_usd,
        unknown_reserved_micro_usd: result.unknown_reserved_micro_usd,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};
    use momo_settings::MAX_KEY_LIMIT_MICRO_USD;
    use uuid::Uuid;

    #[test]
    fn put_request_distinguishes_null_from_zero_and_rejects_omission_or_unknown_fields() {
        // Explicit null -> Unlimited (None).
        let unlimited: PutModelKeyLimitRequest =
            serde_json::from_str(r#"{"keyScope":"team","optionalLimitMicroUsd":null}"#)
                .expect("explicit null parses");
        assert_eq!(
            unlimited.optional_limit_micro_usd,
            RequiredOptionalLimit(None)
        );
        assert_eq!(
            OptionalKeyLimit::from_opt_micro_usd(unlimited.optional_limit_micro_usd.0),
            Ok(OptionalKeyLimit::Unlimited)
        );

        // Explicit 0 -> Capped(0), distinct from Unlimited.
        let zero: PutModelKeyLimitRequest = serde_json::from_str(
            r#"{"keyScope":"team","optionalLimitMicroUsd":0,"periodTz":"Asia/Seoul"}"#,
        )
        .expect("explicit zero parses");
        assert_eq!(
            zero.optional_limit_micro_usd,
            RequiredOptionalLimit(Some(0))
        );
        assert_eq!(
            OptionalKeyLimit::from_opt_micro_usd(zero.optional_limit_micro_usd.0),
            Ok(OptionalKeyLimit::Capped(0))
        );
        assert_eq!(zero.period_tz.as_deref(), Some("Asia/Seoul"));

        // Omitting optionalLimitMicroUsd MUST fail so a partial PATCH-like body cannot wipe a cap.
        let missing: Result<PutModelKeyLimitRequest, _> =
            serde_json::from_str(r#"{"keyScope":"team"}"#);
        assert!(missing.is_err(), "missing optionalLimitMicroUsd must fail");

        // Unknown fields (e.g., apiKey or actualBalance) are strictly rejected.
        let unknown: Result<PutModelKeyLimitRequest, _> = serde_json::from_str(
            r#"{"keyScope":"team","optionalLimitMicroUsd":1000000,"apiKey":"sk-secret"}"#,
        );
        assert!(unknown.is_err(), "unknown fields must be rejected");

        // Out-of-range caps rejected.
        assert_eq!(
            OptionalKeyLimit::from_opt_micro_usd(Some(-1)),
            Err(KeyLimitInvalid::LimitOutOfRange)
        );
        assert_eq!(
            OptionalKeyLimit::from_opt_micro_usd(Some(MAX_KEY_LIMIT_MICRO_USD + 1)),
            Err(KeyLimitInvalid::LimitOutOfRange)
        );
        assert_eq!(
            OptionalKeyLimit::from_opt_micro_usd(Some(MAX_KEY_LIMIT_MICRO_USD)),
            Ok(OptionalKeyLimit::Capped(MAX_KEY_LIMIT_MICRO_USD))
        );
    }

    #[test]
    fn dto_emits_explicit_null_vs_zero_and_never_exposes_secrets_or_provider_balance() {
        let ws = Uuid::from_u128(0xaaaa);
        let key = Uuid::from_u128(0xbbbb);
        let admin = Uuid::from_u128(0xcccc);
        let start = Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap();
        let end = Utc.with_ymd_and_hms(2027, 1, 1, 0, 0, 0).unwrap();

        let balance = WorkspaceKeyPeriodBalance {
            workspace_id: ws,
            key_ref_id: key,
            period_tz: "UTC".to_string(),
            period_start: start,
            period_end: end,
            confirmed_spent_micro_usd: 8_000_000,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            unpriced_attempt_count: 0,
        };

        let unlimited_dto = dto_from_parts(
            &ModelKeyLimitRecord {
                workspace_id: ws,
                key_ref_id: key,
                key_scope: KeyLimitScope::Team,
                owner_member_id: None,
                optional_limit: OptionalKeyLimit::Unlimited,
                period_tz: "UTC".to_string(),
                limit_version: 1,
                updated_by: Some(admin),
                updated_at: start,
            },
            &balance,
        );
        let unlimited_json = serde_json::to_value(&unlimited_dto).expect("serialize unlimited");
        assert!(unlimited_json.get("optionalLimitMicroUsd").is_some());
        assert!(unlimited_json["optionalLimitMicroUsd"].is_null());
        assert_eq!(
            unlimited_json["scopeNote"],
            serde_json::json!("workspace_recorded_estimate_only")
        );
        assert!(unlimited_json.get("ownerMemberId").is_none());

        let zero_dto = dto_from_parts(
            &ModelKeyLimitRecord {
                workspace_id: ws,
                key_ref_id: key,
                key_scope: KeyLimitScope::Team,
                owner_member_id: None,
                optional_limit: OptionalKeyLimit::Capped(0),
                period_tz: "Asia/Seoul".to_string(),
                limit_version: 2,
                updated_by: Some(admin),
                updated_at: start,
            },
            &balance,
        );
        let zero_json = serde_json::to_value(&zero_dto).expect("serialize zero");
        assert_eq!(zero_json["optionalLimitMicroUsd"], serde_json::json!(0));

        for rendered in [unlimited_json.to_string(), zero_json.to_string()] {
            for forbidden in [
                "apiKey",
                "api_key",
                "bearer",
                "ciphertext",
                "fingerprint",
                "remainingBalance",
                "actualBalance",
                "providerBalance",
                "accountBalance",
                "creditBalance",
            ] {
                assert!(
                    !rendered.contains(forbidden),
                    "response JSON must not contain `{forbidden}`"
                );
            }
        }
    }

    #[test]
    fn write_errors_map_cleanly_without_leaking_db_details() {
        let not_accessible = map_write_error(KeyLimitWriteError::Denied(
            LimitWriteDenied::KeyNotAccessible,
        ));
        assert_eq!(not_accessible.status, StatusCode::NOT_FOUND);
        assert_eq!(not_accessible.code, Some("model_key_key_not_found"));
        assert_eq!(not_accessible.message, "model key not found");

        let guest_denied = map_write_error(KeyLimitWriteError::Denied(
            LimitWriteDenied::ActiveMemberRequired,
        ));
        assert_eq!(guest_denied.status, StatusCode::FORBIDDEN);
        assert_eq!(
            guest_denied.code,
            Some("model_key_limit_active_member_required")
        );

        let scope_mismatch =
            map_write_error(KeyLimitWriteError::Invalid(KeyLimitInvalid::ScopeMismatch));
        assert_eq!(scope_mismatch.status, StatusCode::BAD_REQUEST);
        assert_eq!(scope_mismatch.code, Some("model_key_limit_scope_mismatch"));

        let invalid = map_write_error(KeyLimitWriteError::Invalid(
            KeyLimitInvalid::InvalidTimeZone,
        ));
        assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
        assert_eq!(invalid.code, Some("model_key_limit_invalid_timezone"));

        let internal = map_write_error(KeyLimitWriteError::Db(DbError::Sqlx(
            momo_db::sqlx::Error::Protocol("sensitive-table-name sk-live-secret".to_string()),
        )));
        assert_eq!(internal.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!internal.message.contains("sensitive-table-name"));
        assert!(!internal.message.contains("sk-live-secret"));
    }

    #[test]
    fn route_module_never_uses_instance_operator_shortcuts_or_secret_helpers() {
        let src = include_str!("model_key_limits.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("production half");
        for forbidden in [
            "require_workspace_operator",
            "require_instance_operator",
            "with_tenant_tx_conditional_provider_link_read",
            "with_provider_link_admin_tx",
            "with_provider_link_admin_readonly_tx",
            "provider_link_admin",
            "bind_admin_guc",
            "set_config",
            "bearer_ciphertext",
            "open_bearer",
            "seal_bearer",
            "key_fingerprint",
        ] {
            assert!(
                !src.contains(forbidden),
                "routes/model_key_limits.rs must not reference `{forbidden}`"
            );
        }
    }

    #[tokio::test]
    async fn workspace_monthly_cap_request_parses_null_zero_max_and_rejects_decimals_negatives_overflow(
    ) {
        use axum::response::IntoResponse;

        assert_eq!(
            parse_put_workspace_monthly_cap_request(&serde_json::json!({
                "monthlyCapMicroUsd": null
            }))
            .expect("null clears cap"),
            OptionalKeyLimit::Unlimited
        );
        assert_eq!(
            parse_put_workspace_monthly_cap_request(&serde_json::json!({
                "monthlyCapMicroUsd": 0
            }))
            .expect("zero is distinct from null"),
            OptionalKeyLimit::Capped(0)
        );
        assert_eq!(
            parse_put_workspace_monthly_cap_request(&serde_json::json!({
                "monthlyCapMicroUsd": MAX_KEY_LIMIT_MICRO_USD
            }))
            .expect("max cap passes"),
            OptionalKeyLimit::Capped(MAX_KEY_LIMIT_MICRO_USD)
        );

        for (label, body, expected_code) in [
            (
                "negative",
                serde_json::json!({"monthlyCapMicroUsd": -1}),
                "model_key_limit_out_of_range",
            ),
            (
                "above CHECK upper bound",
                serde_json::json!({"monthlyCapMicroUsd": MAX_KEY_LIMIT_MICRO_USD + 1}),
                "model_key_limit_out_of_range",
            ),
            (
                "decimal",
                serde_json::json!({"monthlyCapMicroUsd": 1.5}),
                "workspace_monthly_cap_not_integer",
            ),
            (
                "whole float",
                serde_json::json!({"monthlyCapMicroUsd": 10.0}),
                "workspace_monthly_cap_not_integer",
            ),
            (
                "string",
                serde_json::json!({"monthlyCapMicroUsd": "10"}),
                "workspace_monthly_cap_not_integer",
            ),
            (
                "missing field",
                serde_json::json!({}),
                "workspace_monthly_cap_missing",
            ),
            (
                "unknown field",
                serde_json::json!({"monthlyCapMicroUsd": 10, "extra": true}),
                "workspace_monthly_cap_invalid_request",
            ),
        ] {
            let err = parse_put_workspace_monthly_cap_request(&body)
                .expect_err(&format!("{label} must fail"));
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{label}");
            assert_eq!(err.code, Some(expected_code), "{label}");
            let response = err.into_response();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{label}");
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .expect("read error response body");
            let wire: serde_json::Value =
                serde_json::from_slice(&bytes).expect("parse wire error JSON");
            assert_eq!(
                wire["error"]["code"], expected_code,
                "{label} wire error.code"
            );
            assert!(
                wire["error"]["message"].is_string(),
                "{label} wire error.message"
            );
        }

        let ws = Uuid::from_u128(0xaaaa);
        let ts = Utc.with_ymd_and_hms(2026, 12, 20, 4, 0, 0).unwrap();
        let dto = workspace_cap_dto_from_record(&WorkspaceMonthlyCapRecord {
            workspace_id: ws,
            monthly_cap: OptionalKeyLimit::Unlimited,
            updated_at: ts,
        });
        let val = serde_json::to_value(&dto).expect("serialize workspace cap dto");
        assert_eq!(val["schema"], WORKSPACE_MODEL_KEY_MONTHLY_CAP_SCHEMA);
        assert!(val
            .get("monthlyCapMicroUsd")
            .is_some_and(serde_json::Value::is_null));
    }

    #[tokio::test]
    async fn workspace_monthly_cap_cut_refuses_numeric_caps_and_allows_explicit_null() {
        use axum::response::IntoResponse;

        // Positive control: explicit `null` (clear to unlimited) stays allowed so a workspace with
        // a pre-existing cap can still clear it.
        let cleared = parse_put_workspace_monthly_cap_request(&serde_json::json!({
            "monthlyCapMicroUsd": null
        }))
        .expect("null parses");
        assert_eq!(cleared, OptionalKeyLimit::Unlimited);
        assert!(
            check_workspace_monthly_cap_write_allowed(cleared).is_ok(),
            "clearing workspace monthly cap with null must remain allowed"
        );

        // Negative controls: any numeric cap (0, small positive, typical cap, max bound) must be
        // refused with closed 400 `workspace_monthly_cap_unavailable`.
        for (label, amount) in [
            ("zero", 0_i64),
            ("one_micro_usd", 1_i64),
            ("ten_usd", 10_000_000_i64),
            ("max_bound", MAX_KEY_LIMIT_MICRO_USD),
        ] {
            let parsed = parse_put_workspace_monthly_cap_request(&serde_json::json!({
                "monthlyCapMicroUsd": amount
            }))
            .expect("valid numeric cap parses before cut-over guard");
            assert_eq!(parsed, OptionalKeyLimit::Capped(amount), "{label}");
            let err = check_workspace_monthly_cap_write_allowed(parsed)
                .expect_err(&format!("{label} numeric cap must be refused"));
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{label}");
            assert_eq!(
                err.code,
                Some(WORKSPACE_MONTHLY_CAP_UNAVAILABLE_CODE),
                "{label}"
            );
            let response = err.into_response();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{label}");
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .expect("read error response body");
            let wire: serde_json::Value =
                serde_json::from_slice(&bytes).expect("parse wire error JSON");
            assert_eq!(
                wire["error"]["code"], WORKSPACE_MONTHLY_CAP_UNAVAILABLE_CODE,
                "{label} wire error.code"
            );
            assert!(
                wire["error"]["message"].is_string(),
                "{label} wire error.message"
            );
        }

        // Handler wiring guard: `put_workspace_cap` must call `check_workspace_monthly_cap_write_allowed`
        // BEFORE `set_workspace_monthly_cap_with_audit_in_tx` so no numeric cap can be persisted.
        let prod_src = include_str!("model_key_limits.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("production half");
        let put_fn_start = prod_src
            .find("pub async fn put_workspace_cap(")
            .expect("put_workspace_cap exists");
        let put_fn_body = &prod_src[put_fn_start..];
        let guard_pos = put_fn_body
            .find("check_workspace_monthly_cap_write_allowed(new_cap)")
            .expect("put_workspace_cap must invoke check_workspace_monthly_cap_write_allowed");
        let persist_pos = put_fn_body
            .find("set_workspace_monthly_cap_with_audit_in_tx(")
            .expect("put_workspace_cap persists after guard");
        assert!(
            guard_pos < persist_pos,
            "cut-over guard must execute before set_workspace_monthly_cap_with_audit_in_tx"
        );
    }

    #[tokio::test]
    async fn close_unknown_attempt_request_parser_enforces_billing_evidence_contract() {
        use axum::response::IntoResponse;

        let billed = parse_close_unknown_attempt_request(&serde_json::json!({
            "evidence": "billed",
            "evidenceRef": "inv-2026-12/42",
            "actualCostMicroUsd": 1_250_000
        }))
        .expect("valid billed request parses");
        assert_eq!(billed.evidence, UnknownAttemptCloseEvidence::Billed);
        assert_eq!(billed.evidence_ref, "inv-2026-12/42");
        assert_eq!(billed.actual_cost_micro_usd, Some(1_250_000));

        let billed_zero = parse_close_unknown_attempt_request(&serde_json::json!({
            "evidence": "billed",
            "evidenceRef": "inv:0",
            "actualCostMicroUsd": 0
        }))
        .expect("billed zero parses");
        assert_eq!(billed_zero.actual_cost_micro_usd, Some(0));

        let not_billed_null = parse_close_unknown_attempt_request(&serde_json::json!({
            "evidence": "not_billed",
            "evidenceRef": "usage-log#9",
            "actualCostMicroUsd": null
        }))
        .expect("not_billed with explicit null parses");
        assert_eq!(
            not_billed_null.evidence,
            UnknownAttemptCloseEvidence::NotBilled
        );
        assert_eq!(not_billed_null.actual_cost_micro_usd, None);

        let not_billed_omitted = parse_close_unknown_attempt_request(&serde_json::json!({
            "evidence": "not_billed",
            "evidenceRef": "usage-log#10"
        }))
        .expect("not_billed with omitted actualCostMicroUsd parses");
        assert_eq!(not_billed_omitted.actual_cost_micro_usd, None);

        for (label, body, expected_code) in [
            (
                "non-object",
                serde_json::json!([]),
                "model_key_unknown_attempt_invalid_request",
            ),
            (
                "unknown field",
                serde_json::json!({
                    "evidence": "not_billed",
                    "evidenceRef": "ref-1",
                    "extra": true
                }),
                "model_key_unknown_attempt_invalid_request",
            ),
            (
                "missing evidence",
                serde_json::json!({"evidenceRef": "ref-1"}),
                "model_key_unknown_attempt_invalid_evidence",
            ),
            (
                "unknown evidence",
                serde_json::json!({"evidence": "waived", "evidenceRef": "ref-1"}),
                "model_key_unknown_attempt_invalid_evidence",
            ),
            (
                "empty evidenceRef",
                serde_json::json!({"evidence": "not_billed", "evidenceRef": ""}),
                "model_key_unknown_attempt_invalid_evidence_ref",
            ),
            (
                "evidenceRef with space",
                serde_json::json!({"evidence": "not_billed", "evidenceRef": "bad ref"}),
                "model_key_unknown_attempt_invalid_evidence_ref",
            ),
            (
                "billed missing actual",
                serde_json::json!({"evidence": "billed", "evidenceRef": "inv-1"}),
                "model_key_unknown_attempt_invalid_actual_cost",
            ),
            (
                "billed null actual",
                serde_json::json!({
                    "evidence": "billed",
                    "evidenceRef": "inv-1",
                    "actualCostMicroUsd": null
                }),
                "model_key_unknown_attempt_invalid_actual_cost",
            ),
            (
                "billed negative actual",
                serde_json::json!({
                    "evidence": "billed",
                    "evidenceRef": "inv-1",
                    "actualCostMicroUsd": -1
                }),
                "model_key_unknown_attempt_invalid_actual_cost",
            ),
            (
                "billed over max actual",
                serde_json::json!({
                    "evidence": "billed",
                    "evidenceRef": "inv-1",
                    "actualCostMicroUsd": MAX_KEY_LIMIT_MICRO_USD + 1
                }),
                "model_key_unknown_attempt_invalid_actual_cost",
            ),
            (
                "billed decimal actual",
                serde_json::json!({
                    "evidence": "billed",
                    "evidenceRef": "inv-1",
                    "actualCostMicroUsd": 1.5
                }),
                "model_key_unknown_attempt_invalid_actual_cost",
            ),
            (
                "not_billed with cost",
                serde_json::json!({
                    "evidence": "not_billed",
                    "evidenceRef": "usage-1",
                    "actualCostMicroUsd": 0
                }),
                "model_key_unknown_attempt_invalid_actual_cost",
            ),
        ] {
            let err = parse_close_unknown_attempt_request(&body)
                .expect_err(&format!("{label} must fail"));
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{label}");
            assert_eq!(err.code, Some(expected_code), "{label}");
            let response = err.into_response();
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .expect("read error response body");
            let wire: serde_json::Value =
                serde_json::from_slice(&bytes).expect("parse wire error JSON");
            assert_eq!(wire["error"]["code"], expected_code, "{label}");
        }

        // Error mapping: NotUnknown -> 409, KeyNotAccessible -> 404, non-full session -> 403.
        assert_eq!(
            map_close_attempt_error(CloseUnknownAttemptError::NotUnknown).status,
            StatusCode::CONFLICT
        );
        assert_eq!(
            map_close_attempt_error(CloseUnknownAttemptError::Denied(
                LimitWriteDenied::KeyNotAccessible
            ))
            .status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            map_close_attempt_error(CloseUnknownAttemptError::Denied(
                LimitWriteDenied::HumanFullSessionRequired
            ))
            .status,
            StatusCode::FORBIDDEN
        );
    }
}
