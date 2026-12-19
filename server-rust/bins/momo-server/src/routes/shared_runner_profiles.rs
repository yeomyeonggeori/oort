//! Shared-runner personal profile creator designations (#7702 앞 절반 · ADR-0228 D2 · ADR-0229 R73).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/shared-runner/profile-creators
//! PUT    /v1/workspaces/{ws}/shared-runner/profile-creators/{member}
//! DELETE /v1/workspaces/{ws}/shared-runner/profile-creators/{member}
//! ```
//!
//! Workspace admins (`owner` / `admin`, full human app session only) designate or revoke active
//! non-guest human members who may create a personal profile on the shared runner. Pure
//! installation operators, channel admins, ordinary members, guests, and agents are refused with
//! 403 and zero writes. Listing stays readable while `MOMO_SHARED_RUNNER_PROFILES_ENABLED` is off.

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_agent::{member_qualification_in_tx, MemberQualificationFacts, RegistrationCallerRole};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope,
};
use crate::AppState;

const ADMIN_SESSION_ONLY: &str = "workspace admin full human app session required";
const SCHEMA_LIST: &str = "momo.shared_runner.profile_creators.v1";
const SCHEMA_MUTATION: &str = "momo.shared_runner.profile_creator.v1";
pub const AUDIT_ACTION_DESIGNATED: &str = "shared_runner.profile_creator.designated";
pub const AUDIT_ACTION_REVOKED: &str = "shared_runner.profile_creator.revoked";
pub const CODE_INVALID_CREATOR_TARGET: &str = "invalid_shared_runner_profile_creator";

fn no_store_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers
}

/// Pure R73 gate: only an active, non-deleted workspace owner or admin human may manage creators.
pub fn caller_can_manage_creators(qual: Option<MemberQualificationFacts>) -> bool {
    qual.is_some_and(|q| {
        q.is_active_non_guest_human() && q.role.is_some_and(RegistrationCallerRole::is_admin)
    })
}

/// Pure R73 target gate: only an active, non-deleted, non-guest human in the same workspace.
pub fn target_eligible_for_creator(qual: Option<MemberQualificationFacts>) -> bool {
    qual.is_some_and(MemberQualificationFacts::is_active_non_guest_human)
}

fn require_full_human_workspace(
    principal: &Principal,
    full_person_session: Option<&Extension<FullPersonSession>>,
    workspace: &str,
) -> Result<Uuid, ApiError> {
    require_human(principal, ADMIN_SESSION_ONLY)?;
    if full_person_session.is_none() {
        return Err(ApiError::forbidden(ADMIN_SESSION_ONLY));
    }
    workspace_scope(workspace, principal)
}

async fn require_workspace_admin_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    let qual = member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
    if !caller_can_manage_creators(qual) {
        return Ok(Err(ApiError::forbidden("workspace admin required")));
    }
    Ok(Ok(()))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRunnerProfileCreatorDto {
    pub member_id: String,
    pub display_name: String,
    pub handle: String,
    pub designated_by_member_id: Option<String>,
    pub designated_at_ms: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRunnerProfileCreatorListResponse {
    pub schema: &'static str,
    pub creation_enabled: bool,
    pub items: Vec<SharedRunnerProfileCreatorDto>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRunnerProfileCreatorMutationResponse {
    pub schema: &'static str,
    pub member_id: String,
    pub designated: bool,
    pub changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub designated_at_ms: Option<i64>,
}

/// `GET /v1/workspaces/{ws}/shared-runner/profile-creators`
pub async fn list_creators(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<(HeaderMap, Json<SharedRunnerProfileCreatorListResponse>), ApiError> {
    let workspace_id =
        require_full_human_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    let actor_member_id = principal.member_id;
    let creation_enabled = state.shared_runner_profiles_enabled;

    let items = settle_db(
        "shared_runner_profiles.list_creators",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(err) =
                    require_workspace_admin_in_tx(conn, workspace_id, actor_member_id).await?
                {
                    return Ok(Err(err));
                }
                let rows = sqlx::query(
                    "SELECT c.member_id, c.designated_by_member_id, c.designated_at, \
                            m.display_name, m.handle \
                       FROM shared_runner_profile_creator c \
                       JOIN member m ON m.workspace_id = c.workspace_id AND m.id = c.member_id \
                       JOIN workspace_membership wm \
                         ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
                      WHERE c.workspace_id = $1 AND c.revoked_at IS NULL \
                        AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
                        AND wm.role <> 'guest' \
                      ORDER BY c.designated_at ASC, c.member_id ASC",
                )
                .bind(workspace_id)
                .fetch_all(&mut *conn)
                .await?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    let member_id: Uuid = row.try_get("member_id")?;
                    let designated_by: Option<Uuid> = row.try_get("designated_by_member_id")?;
                    let designated_at: DateTime<Utc> = row.try_get("designated_at")?;
                    out.push(SharedRunnerProfileCreatorDto {
                        member_id: member_id.to_string(),
                        display_name: row.try_get("display_name")?,
                        handle: row.try_get("handle")?,
                        designated_by_member_id: designated_by.map(|id| id.to_string()),
                        designated_at_ms: epoch_ms(designated_at),
                    });
                }
                Ok(Ok(out))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(SharedRunnerProfileCreatorListResponse {
            schema: SCHEMA_LIST,
            creation_enabled,
            items,
        }),
    ))
}

/// `PUT /v1/workspaces/{ws}/shared-runner/profile-creators/{member}`
pub async fn designate_creator(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, member)): Path<(String, String)>,
) -> Result<(HeaderMap, Json<SharedRunnerProfileCreatorMutationResponse>), ApiError> {
    let workspace_id =
        require_full_human_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    let target_member_id = path_uuid(&member, "invalid member id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let (changed, designated_at) = settle_db(
        "shared_runner_profiles.designate_creator",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(err) =
                    require_workspace_admin_in_tx(conn, workspace_id, actor_member_id).await?
                {
                    return Ok(Err(err));
                }
                let target_qual =
                    member_qualification_in_tx(conn, workspace_id, target_member_id).await?;
                if target_qual.is_none() {
                    return Ok(Err(ApiError::not_found("member not found")));
                }
                if !target_eligible_for_creator(target_qual) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::BAD_REQUEST,
                        CODE_INVALID_CREATOR_TARGET,
                        "shared runner profile creator must be an active non-guest human in this workspace",
                    )));
                }
                let inserted: Option<DateTime<Utc>> = sqlx::query_scalar(
                    "INSERT INTO shared_runner_profile_creator \
                       (workspace_id, member_id, designated_by_member_id, designated_at, \
                        revoked_at, revoked_by_member_id) \
                     VALUES ($1, $2, $3, now(), NULL, NULL) \
                     ON CONFLICT (workspace_id, member_id) DO UPDATE \
                       SET designated_by_member_id = EXCLUDED.designated_by_member_id, \
                           designated_at = now(), \
                           revoked_at = NULL, \
                           revoked_by_member_id = NULL \
                       WHERE shared_runner_profile_creator.revoked_at IS NOT NULL \
                     RETURNING designated_at",
                )
                .bind(workspace_id)
                .bind(target_member_id)
                .bind(actor_member_id)
                .fetch_optional(&mut *conn)
                .await?;
                if let Some(ts) = inserted {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ACTION_DESIGNATED)
                            .by(actor_member_id)
                            .about(target_member_id)
                            .target("member", target_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                SCHEMA_MUTATION,
                                json!({ "member_id": target_member_id.to_string(), "designated": true }),
                            ),
                    )
                    .await?;
                    return Ok(Ok((true, Some(ts))));
                }
                let existing: Option<DateTime<Utc>> = sqlx::query_scalar(
                    "SELECT designated_at FROM shared_runner_profile_creator \
                      WHERE workspace_id = $1 AND member_id = $2 AND revoked_at IS NULL",
                )
                .bind(workspace_id)
                .bind(target_member_id)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(Ok((false, existing)))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(SharedRunnerProfileCreatorMutationResponse {
            schema: SCHEMA_MUTATION,
            member_id: target_member_id.to_string(),
            designated: true,
            changed,
            designated_at_ms: designated_at.map(epoch_ms),
        }),
    ))
}

/// `DELETE /v1/workspaces/{ws}/shared-runner/profile-creators/{member}`
pub async fn revoke_creator(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, member)): Path<(String, String)>,
) -> Result<(HeaderMap, Json<SharedRunnerProfileCreatorMutationResponse>), ApiError> {
    let workspace_id =
        require_full_human_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    let target_member_id = path_uuid(&member, "invalid member id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let changed = settle_db(
        "shared_runner_profiles.revoke_creator",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(err) =
                    require_workspace_admin_in_tx(conn, workspace_id, actor_member_id).await?
                {
                    return Ok(Err(err));
                }
                let revoked: Option<DateTime<Utc>> = sqlx::query_scalar(
                    "UPDATE shared_runner_profile_creator \
                        SET revoked_at = now(), revoked_by_member_id = $3 \
                      WHERE workspace_id = $1 AND member_id = $2 AND revoked_at IS NULL \
                     RETURNING revoked_at",
                )
                .bind(workspace_id)
                .bind(target_member_id)
                .bind(actor_member_id)
                .fetch_optional(&mut *conn)
                .await?;
                if revoked.is_some() {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ACTION_REVOKED)
                            .by(actor_member_id)
                            .about(target_member_id)
                            .target("member", target_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                SCHEMA_MUTATION,
                                json!({ "member_id": target_member_id.to_string(), "designated": false }),
                            ),
                    )
                    .await?;
                    return Ok(Ok(true));
                }
                Ok(Ok(false))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(SharedRunnerProfileCreatorMutationResponse {
            schema: SCHEMA_MUTATION,
            member_id: target_member_id.to_string(),
            designated: false,
            changed,
            designated_at_ms: None,
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::parse_shared_runner_profiles_enabled;

    fn facts(
        is_human: bool,
        is_active: bool,
        is_not_deleted: bool,
        role: Option<RegistrationCallerRole>,
    ) -> Option<MemberQualificationFacts> {
        Some(MemberQualificationFacts {
            is_human,
            is_active,
            is_not_deleted,
            role,
        })
    }

    #[test]
    fn r73_caller_gate_allows_only_active_workspace_owner_or_admin() {
        assert!(caller_can_manage_creators(facts(
            true,
            true,
            true,
            Some(RegistrationCallerRole::Owner)
        )));
        assert!(caller_can_manage_creators(facts(
            true,
            true,
            true,
            Some(RegistrationCallerRole::Admin)
        )));
        for denied in [
            None,
            facts(true, true, true, Some(RegistrationCallerRole::Member)),
            facts(true, true, true, Some(RegistrationCallerRole::Guest)),
            facts(false, true, true, Some(RegistrationCallerRole::Admin)),
            facts(true, false, true, Some(RegistrationCallerRole::Owner)),
            facts(true, true, false, Some(RegistrationCallerRole::Owner)),
            facts(true, true, true, None),
        ] {
            assert!(!caller_can_manage_creators(denied));
        }
    }

    #[test]
    fn r73_target_gate_allows_only_active_non_guest_humans() {
        for allowed_role in [
            RegistrationCallerRole::Owner,
            RegistrationCallerRole::Admin,
            RegistrationCallerRole::Member,
        ] {
            assert!(target_eligible_for_creator(facts(
                true,
                true,
                true,
                Some(allowed_role)
            )));
        }
        for denied in [
            None,
            facts(true, true, true, Some(RegistrationCallerRole::Guest)),
            facts(false, true, true, Some(RegistrationCallerRole::Member)),
            facts(true, false, true, Some(RegistrationCallerRole::Member)),
            facts(true, true, false, Some(RegistrationCallerRole::Member)),
            facts(true, true, true, None),
        ] {
            assert!(!target_eligible_for_creator(denied));
        }
    }

    #[test]
    fn shared_runner_profiles_switch_defaults_off_and_accepts_only_exact_true() {
        for off in [
            None,
            Some(""),
            Some("false"),
            Some("1"),
            Some("TRUE"),
            Some("yes"),
        ] {
            assert!(!parse_shared_runner_profiles_enabled(off));
        }
        assert!(parse_shared_runner_profiles_enabled(Some("true")));
        assert!(parse_shared_runner_profiles_enabled(Some(" true ")));
    }
}
