//! Member-owned synced appearance document (ADR-0174 증보 2026-11-30 S1 ~ S4 · 증보 A S9 2, #6667).
//!
//! ```text
//! GET | PUT | DELETE /v1/workspaces/{ws}/members/me/appearance
//! ```
//!
//! Stores at most one closed-schema appearance JSON document (<= 16 KiB) per
//! `(workspace_id, member_id)` for a person who opted in to cross-device sync.
//!
//! Security boundaries:
//! - **Human app session only, two layers.**
//!   1. Layer 1 (allowlists): this route is absent from `momo_auth::required_agent_scope`,
//!      `momo_auth::dev_token::DEV_ROUTE_TABLE`, `work_host_auth::is_allowed_signed_path`,
//!      and both narrow push route tables. Agent bearers, developer tokens, signed work hosts,
//!      and narrow push tokens are refused before routing.
//!   2. Layer 2 (handler): [`require_human_app_session`] enforces BOTH [`require_human`] AND
//!      [`FullPersonSession`] inside every verb handler, so widening any route table alone
//!      cannot open this surface to non-human or narrow/developer credentials.
//! - **Self-only addressing + workspace/member FORCE RLS.** `/members/me` is the entire path;
//!   `member_id` is always `principal.member_id`, and `member_appearance`'s FORCE RLS policy
//!   binds both `app.workspace_id` and `app.requester_member_id`. Even workspace admins and
//!   installation operators cannot read or write another member's document.
//! - **Optimistic concurrency (`baseRev`).** `PUT` writes only when the stored `rev` matches
//!   `baseRev`, bumping `rev` atomically; mismatches return `409 Conflict` carrying the current
//!   server document and `rev` without overwriting it.
//! - **Zero side channels.** No outbox/realtime event, no audit log row, and no appearance value
//!   is ever logged or echoed in an error response.

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal};
use momo_messaging::{
    delete_member_appearance_in_tx, get_member_appearance_in_tx,
    parse_put_appearance_request_bytes, put_member_appearance_in_tx, AppearanceDocInvalid,
    AppearanceWriteOutcome, StoredMemberAppearance,
};

use crate::auth::FullPersonSession;
use crate::dto::{
    MemberAppearanceConflictError, MemberAppearanceConflictResponse, MemberAppearanceResponse,
};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

const HUMAN_ONLY: &str = "member appearance requires a human app session";
const APP_SESSION_ONLY: &str = "member appearance requires a full human app session";
const MEMBERSHIP_REQUIRED: &str = "active human membership required";
pub const CODE_FULL_SESSION_REQUIRED: &str = "appearance_full_session_required";
pub const CODE_REV_CONFLICT: &str = "appearance_rev_conflict";

/// Layer 2 handler guard: both `PrincipalKind::Human` and `FullPersonSession` are required.
///
/// Checking both independently ensures that:
/// - removing `require_human` fails direct non-human checks (agent / work host);
/// - removing the `FullPersonSession` check fails developer-token / narrow-token checks.
fn require_human_app_session(
    principal: &Principal,
    full_session: Option<&FullPersonSession>,
) -> Result<(), ApiError> {
    require_human(principal, HUMAN_ONLY)?;
    if full_session.is_none() {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_FULL_SESSION_REQUIRED,
            APP_SESSION_ONLY,
        ));
    }
    Ok(())
}

fn appearance_response(stored: StoredMemberAppearance) -> MemberAppearanceResponse {
    MemberAppearanceResponse {
        doc: stored.doc,
        rev: stored.rev,
        updated_at_ms: stored.updated_at_ms,
    }
}

fn conflict_response(current: StoredMemberAppearance) -> Response {
    (
        StatusCode::CONFLICT,
        Json(MemberAppearanceConflictResponse {
            error: MemberAppearanceConflictError {
                message: "appearance revision conflict",
                code: CODE_REV_CONFLICT,
            },
            doc: current.doc,
            rev: current.rev,
            updated_at_ms: current.updated_at_ms,
        }),
    )
        .into_response()
}

fn invalid_doc_error(err: AppearanceDocInvalid) -> ApiError {
    ApiError::coded(StatusCode::BAD_REQUEST, err.code(), err.to_string())
}

/// `GET /v1/workspaces/{ws}/members/me/appearance` — read the caller's own synced document.
///
/// When the caller has never synced (or deleted their document), answers `200 {"rev": 0}`
/// without inserting a row (ADR-0174 S4 · S8 · S9 2).
pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<MemberAppearanceResponse>, ApiError> {
    require_human_app_session(&principal, full_session.as_ref().map(|Extension(s)| s))?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<StoredMemberAppearance> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden(MEMBERSHIP_REQUIRED)));
                }
                Ok(Ok(get_member_appearance_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                )
                .await?))
            })
        })
        .await;

    let stored = settle_db("member_appearance.get", outcome)?;
    Ok(Json(appearance_response(stored)))
}

/// `PUT /v1/workspaces/{ws}/members/me/appearance` — write the caller's own document with
/// optimistic `baseRev` comparison.
///
/// Validates raw `doc` byte length (<= 16,384 bytes) and closed keys/values before opening a
/// database transaction: every invalid payload answers `400` with zero DB writes and zero
/// echoed values. Stale `baseRev` answers `409 Conflict` with the current server document.
pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    require_human_app_session(&principal, full_session.as_ref().map(|Extension(s)| s))?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let validated = parse_put_appearance_request_bytes(&body).map_err(invalid_doc_error)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<AppearanceWriteOutcome> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden(MEMBERSHIP_REQUIRED)));
                }
                Ok(Ok(put_member_appearance_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    &validated.doc,
                    validated.base_rev,
                )
                .await?))
            })
        })
        .await;

    // No audit row and no outbox event (ADR-0174 S4).
    match settle_db("member_appearance.put", outcome)? {
        AppearanceWriteOutcome::Written(stored) => {
            Ok((StatusCode::OK, Json(appearance_response(stored))).into_response())
        }
        AppearanceWriteOutcome::Conflict(current) => Ok(conflict_response(current)),
    }
}

/// `DELETE /v1/workspaces/{ws}/members/me/appearance` — delete the caller's own synced document.
///
/// Idempotent: answers `204 No Content` whether a row existed or not.
pub async fn delete(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<StatusCode, ApiError> {
    require_human_app_session(&principal, full_session.as_ref().map(|Extension(s)| s))?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<()> = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if active_workspace_role(conn, workspace_id, member_id)
                .await?
                .is_none()
            {
                return Ok(Err(ApiError::forbidden(MEMBERSHIP_REQUIRED)));
            }
            let _ = delete_member_appearance_in_tx(conn, workspace_id, member_id).await?;
            Ok(Ok(()))
        })
    })
    .await;

    settle_db("member_appearance.delete", outcome)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_auth::PrincipalKind;
    use serde_json::json;
    use uuid::Uuid;

    fn sample_principal(kind: PrincipalKind) -> Principal {
        Principal {
            kind,
            member_id: Uuid::from_u128(10),
            workspace_id: Uuid::from_u128(1),
            token_id: Some(Uuid::from_u128(20)),
            scopes: vec!["messages:write".to_string()],
        }
    }

    #[test]
    fn layer_two_guard_accepts_only_human_with_full_app_session() {
        let human = sample_principal(PrincipalKind::Human);
        assert!(require_human_app_session(&human, Some(&FullPersonSession)).is_ok());

        // Human principal without FullPersonSession (developer token, push token) is refused.
        let dev_err = require_human_app_session(&human, None)
            .expect_err("human without FullPersonSession must be refused");
        assert_eq!(dev_err.status, StatusCode::FORBIDDEN);
        assert_eq!(dev_err.code, Some(CODE_FULL_SESSION_REQUIRED));

        // Agent and signed work host are refused even if FullPersonSession were forged.
        for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
            let err = require_human_app_session(&sample_principal(kind), Some(&FullPersonSession))
                .expect_err("non-human must be refused");
            assert_eq!(err.status, StatusCode::FORBIDDEN);
            assert_eq!(err.message, HUMAN_ONLY);
        }
    }

    #[test]
    fn empty_get_response_omits_doc_and_timestamp_with_rev_zero() {
        let body =
            serde_json::to_value(appearance_response(StoredMemberAppearance::empty())).unwrap();
        assert_eq!(body, json!({ "rev": 0 }));
        assert!(body.get("doc").is_none());
        assert!(body.get("updatedAtMs").is_none());
    }

    #[test]
    fn stored_get_response_serializes_doc_rev_and_timestamp() {
        let body = serde_json::to_value(appearance_response(StoredMemberAppearance {
            doc: Some(json!({ "scheme": "dark", "theme": "dawnsky" })),
            rev: 3,
            updated_at_ms: Some(1_765_200_000_000),
        }))
        .unwrap();
        assert_eq!(body["rev"], 3);
        assert_eq!(body["doc"]["scheme"], "dark");
        assert_eq!(body["doc"]["theme"], "dawnsky");
        assert_eq!(body["updatedAtMs"], 1_765_200_000_000i64);
    }

    #[test]
    fn conflict_response_carries_error_code_and_current_server_doc() {
        let dto = MemberAppearanceConflictResponse {
            error: MemberAppearanceConflictError {
                message: "appearance revision conflict",
                code: CODE_REV_CONFLICT,
            },
            doc: Some(json!({ "scheme": "light" })),
            rev: 2,
            updated_at_ms: Some(1_765_200_000_123),
        };
        let body = serde_json::to_value(dto).unwrap();
        assert_eq!(body["error"]["code"], CODE_REV_CONFLICT);
        assert_eq!(body["doc"]["scheme"], "light");
        assert_eq!(body["rev"], 2);
        assert_eq!(body["updatedAtMs"], 1_765_200_000_123i64);
    }
}
