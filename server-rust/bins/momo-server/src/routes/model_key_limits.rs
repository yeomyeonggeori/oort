//! Per-key optional spend limits and workspace-recorded period spend estimates
//! (ADR-0147 증보 2026-12-02 D1 · 로18 ①, #6510).
//!
//! ```text
//! GET /v1/workspaces/{ws}/model-key-limits
//! PUT /v1/workspaces/{ws}/model-key-limits/{keyRefId}
//! ```
//!
//! ## Authorization & atomicity contract
//!
//! 1. **Human full app session only.** Agents, developer tokens, and narrow push tokens are
//!    refused.
//! 2. **Strict workspace-scoped authority — NEVER installation-operator elevated.**
//!    This module deliberately avoids the shared operator gates that accept `platform:read`.
//!    * Team key (`keyScope: "team"`): ONLY an active `Owner` or `Admin` of `{ws}`.
//!    * Personal key (`keyScope: "personal"`): ONLY the active non-guest human owner in `{ws}`.
//! 3. **Single-transaction write + audit.** `PUT` runs inside `momo_db::with_tenant_tx_prelude`
//!    with `E = KeyLimitWriteError`, so ANY failure (including `audit_log` insertion failure)
//!    rolls back the entire transaction — zero limit changes survive without an audit row.
//! 4. **Zero secrets, zero fingerprints, zero provider-wide "actual balance".** Responses report
//!    only this workspace's recorded spend estimates (`scopeNote: "workspace_recorded_estimate_only"`).

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::{
    active_workspace_role, active_workspace_role_for_update, Principal, WorkspaceRole,
};
use momo_db::{DbError, PgConnection, PgPool};
use momo_settings::{
    list_model_key_limits_with_spend_in_tx, set_model_key_limit_with_audit_in_tx, KeyLimitInvalid,
    KeyLimitScope, KeyLimitWriteError, LimitWriteActor, LimitWriteDenied, ModelKeyLimitRecord,
    ModelKeyLimitWithSpend, OptionalKeyLimit, SetModelKeyLimitInput, WorkspaceKeyPeriodBalance,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, futures_box, has_platform_read_scope, path_uuid,
    require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

pub const MODEL_KEY_LIMIT_SCHEMA: &str = "momo.model_key_limit.v0";
pub const MODEL_KEY_LIMITS_SCHEMA: &str = "momo.model_key_limits.v0";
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

fn dto_from_row(row: &ModelKeyLimitWithSpend) -> ModelKeyLimitDto {
    dto_from_parts(&row.limit, &row.balance)
}

fn denied_code(denied: LimitWriteDenied) -> &'static str {
    match denied {
        LimitWriteDenied::HumanFullSessionRequired => "model_key_limit_full_session_required",
        LimitWriteDenied::WorkspaceMismatch => "model_key_limit_workspace_mismatch",
        LimitWriteDenied::TeamAdminRequired => "model_key_limit_team_admin_required",
        LimitWriteDenied::PersonalOwnerRequired => "model_key_limit_personal_owner_required",
    }
}

pub(crate) fn map_write_error(error: KeyLimitWriteError) -> ApiError {
    match error {
        KeyLimitWriteError::Denied(denied) => ApiError::coded(
            StatusCode::FORBIDDEN,
            denied_code(denied),
            denied.to_string(),
        ),
        KeyLimitWriteError::Invalid(invalid) => {
            let code = match invalid {
                KeyLimitInvalid::LimitOutOfRange => "model_key_limit_out_of_range",
                KeyLimitInvalid::InvalidKeyScope => "model_key_limit_invalid_scope",
                KeyLimitInvalid::InvalidTimeZone => "model_key_limit_invalid_timezone",
                KeyLimitInvalid::OwnerScopeMismatch => "model_key_limit_owner_scope_mismatch",
                KeyLimitInvalid::ImmutableScopeOrOwner => "model_key_limit_immutable_scope",
            };
            ApiError::coded(StatusCode::BAD_REQUEST, code, invalid.to_string())
        }
        KeyLimitWriteError::Db(db_error) => ApiError::internal("model_key_limits.put", db_error),
    }
}

/// Tenant transaction for `PUT` where EVERY error (domain denial, invalid input, or DB/audit
/// failure) returns `Err(...)` and rolls back the transaction cleanly.
async fn key_limit_write_tx<T, F>(
    pool: &PgPool,
    workspace_id: Uuid,
    body: F,
) -> Result<T, KeyLimitWriteError>
where
    T: Send,
    F: for<'c> FnOnce(
            &'c mut PgConnection,
        ) -> futures_box::BoxFuture<'c, Result<T, KeyLimitWriteError>>
        + Send,
{
    momo_db::with_tenant_tx_prelude(
        pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        body,
    )
    .await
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
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            denied_code(LimitWriteDenied::HumanFullSessionRequired),
            LimitWriteDenied::HumanFullSessionRequired.to_string(),
        ));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<Vec<ModelKeyLimitWithSpend>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, member_id)
                    .await
                    .map_err(DbError::from)?;
                let include_team_keys = match role {
                    Some(WorkspaceRole::Owner | WorkspaceRole::Admin) => true,
                    Some(WorkspaceRole::Member) => false,
                    Some(WorkspaceRole::Guest) | None => {
                        return Ok(Err(ApiError::forbidden(
                            "active non-guest workspace membership required",
                        )));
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
/// Sets or clears one key's optional monthly spend limit (integer micro-USD) and optional IANA
/// period time zone, writing one `model_key_limit.updated` audit entry in the same transaction.
pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, raw_key_ref_id)): Path<(String, String)>,
    Json(request): Json<PutModelKeyLimitRequest>,
) -> Result<Json<ModelKeyLimitDto>, ApiError> {
    require_human(&principal, "model key limits require a human bearer")?;
    if full_person_session.is_none() {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            denied_code(LimitWriteDenied::HumanFullSessionRequired),
            LimitWriteDenied::HumanFullSessionRequired.to_string(),
        ));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let key_ref_id = path_uuid(&raw_key_ref_id, "invalid keyRefId")?;

    let key_scope = KeyLimitScope::parse(&request.key_scope)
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

    let owner_member_id = match key_scope {
        KeyLimitScope::Team => None,
        KeyLimitScope::Personal => Some(principal.member_id),
    };

    let principal_workspace_id = principal.workspace_id;
    let actor_member_id = principal.member_id;
    let is_installation_operator = has_platform_read_scope(&principal);
    let via_token = audit_via_token_id(&principal);

    let input = SetModelKeyLimitInput {
        key_ref_id,
        key_scope,
        owner_member_id,
        optional_limit,
        period_tz,
    };

    let outcome = key_limit_write_tx(&state.pool, workspace_id, move |conn| {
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
    })
    .await
    .map_err(map_write_error)?;

    Ok(Json(dto_from_parts(&outcome.limit, &outcome.balance)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};
    use momo_settings::MAX_KEY_LIMIT_MICRO_USD;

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
        let denied = map_write_error(KeyLimitWriteError::Denied(
            LimitWriteDenied::TeamAdminRequired,
        ));
        assert_eq!(denied.status, StatusCode::FORBIDDEN);
        assert_eq!(denied.code, Some("model_key_limit_team_admin_required"));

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
}
