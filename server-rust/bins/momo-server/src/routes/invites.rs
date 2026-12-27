//! The 초대 surface (B4.2 + #1769).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/invites              owner/admin list
//! POST   /v1/workspaces/{ws}/invites              owner/admin create → 201 + raw code
//! GET    /v1/workspaces/{ws}/invites/{invite}     owner/admin redeem status
//! DELETE /v1/workspaces/{ws}/invites/{invite}     owner/admin revoke (#1769 verb)
//! POST   /v1/workspaces/{ws}/invites/{invite}/revoke
//! POST   /v1/workspaces/{ws}/invites/{invite}/regenerate
//! POST   /v1/workspaces/{ws}/invites/redeem       member self-redeem
//! ```
//!
//! Ports Swift `Routes/InviteRoutes.swift`. Client create/list:
//! `clients/web/src/features/settings/api.ts:442,449`.
//!
//! **The code leaves the server exactly once per mint.** Create and regenerate
//! answer 201 with the raw code; nothing else ever can, because the durable
//! record is a sha256 written by `momo_invite_code_hash()` inside the statement.
//!
//! **Who may make what** is `momo_settings::create_invite`'s to say (ADR-0243 D3): an
//! invite that brings an admin in is an owner's, for one person and seven days; any
//! other stands thirty days at most. Whoever stops being able to make an invite
//! leaves none behind: [`end_invites_beyond_standing_in_tx`] runs in the transaction
//! that changes their standing.
//!
//! **Guest invites are paused** until channel-scoped invites exist (ADR-0128 D1,
//! ADR-0219 GS-0; the switch is `momo_settings::GUEST_INVITES_ENABLED`). Create,
//! regenerate (which copies the role of the code it replaces) and member-self
//! redeem each answer `400 guest_invites_paused`, the answer the public join gives.

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal, WorkspaceRole};
use momo_db::audit::{write_audit, AuditEntry};
use momo_settings::{
    clamp_invite_list_limit, create_invite, list_invite_redemptions, list_invites,
    normalized_invite_code, normalized_invite_role, normalized_revoke_reason, read_invite,
    redeem_invite_for_member, regenerate_invite, revoke_invite, validated_expires_at_ms,
    validated_max_uses, InviteCard, InviteCode, InviteMutationInvalid, InviteOrder,
    InviteOrderRefused, InviteRedeemInvalid, InviteRedemption, InviteSpecInvalid,
    GUEST_INVITES_PAUSED_CODE, GUEST_INVITES_PAUSED_MESSAGE, INVITE_CREATED_AUDIT_ACTION,
    INVITE_CREATED_AUDIT_SCHEMA, INVITE_ENDED_WITH_STANDING,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::dto::{
    CreateInviteRequest, CreateInviteResponse, InviteCodeDto, InviteListResponse,
    InviteRedemptionDto, InviteStatusResponse, RedeemInviteRequest, RedeemInviteResponse,
    RegenerateInviteRequest, RevokeInviteRequest,
};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
    DbRejectable,
};
use crate::AppState;

/// Swift reads both spellings of the flag (`InviteRoutes.swift:121`), and only
/// the literal `"true"` counts — the same `include_archived` convention the
/// channel list follows.
#[derive(Debug, Deserialize)]
pub struct InviteListQuery {
    #[serde(default)]
    include_revoked: Option<String>,
    #[serde(default, rename = "includeRevoked")]
    include_revoked_camel: Option<String>,
    #[serde(default)]
    limit: Option<String>,
}

impl InviteListQuery {
    fn include_revoked(&self) -> bool {
        self.include_revoked.as_deref() == Some("true")
            || self.include_revoked_camel.as_deref() == Some("true")
    }
}

fn invite_dto(invite: InviteCode) -> InviteCodeDto {
    InviteCodeDto {
        id: invite.id.to_string(),
        workspace_id: invite.workspace_id.to_string(),
        code_preview: invite.code_preview,
        role: invite.role,
        max_uses: invite.max_uses,
        used_count: invite.used_count,
        expires_at_ms: invite.expires_at_ms,
        revoked_at_ms: invite.revoked_at_ms,
        revoked_by: invite.revoked_by.map(|id| id.to_string()),
        revocation_reason: invite.revocation_reason,
        created_by: invite.created_by.to_string(),
        created_at_ms: invite.created_at_ms,
        updated_at_ms: invite.updated_at_ms,
    }
}

/// The new invite, its code this once, and what the app builds its link from (ADR-0243 D1 · D11).
fn created_response(
    state: &AppState,
    created: momo_settings::CreatedInvite,
) -> CreateInviteResponse {
    CreateInviteResponse {
        invite: invite_dto(created.invite),
        code: created.code,
        join_page: state.join_page_enabled.then_some(true),
        public_base_url: state.t3.ready_public_base_url(),
    }
}

/// A request-shape refusal as the wire carries it: `400`, and the refusals that
/// name themselves (`error.code`) keep their code.
fn spec_error(error: InviteSpecInvalid) -> ApiError {
    match error.code() {
        Some(code) => ApiError::coded(StatusCode::BAD_REQUEST, code, error.to_string()),
        None => ApiError::bad_request(error.to_string()),
    }
}

/// What a refused order is on the wire: `403` for who is asking, `400` for what is asked.
fn order_refused(refused: InviteOrderRefused) -> ApiError {
    match (refused, refused.code()) {
        (InviteOrderRefused::Spec(invalid), _) => spec_error(invalid),
        (_, Some(code)) => ApiError::coded(StatusCode::FORBIDDEN, code, refused.to_string()),
        (_, None) => ApiError::forbidden(refused.to_string()),
    }
}

/// Guest invites are paused (ADR-0128 D1, ADR-0219 GS-0): the one answer create,
/// regenerate and redeem give, the same status, code and sentence the public join
/// gives (`momo_settings::JoinRejection::GuestInvitesPaused`).
fn guest_invites_paused() -> ApiError {
    ApiError::coded(
        StatusCode::BAD_REQUEST,
        GUEST_INVITES_PAUSED_CODE,
        GUEST_INVITES_PAUSED_MESSAGE,
    )
}

pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<InviteListQuery>,
) -> Result<Json<InviteListResponse>, ApiError> {
    require_human(&principal, "human operator required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let include_revoked = query.include_revoked();
    let limit = clamp_invite_list_limit(query.limit.as_deref());

    let outcome: DbRejectable<Vec<InviteCode>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_admin(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                Ok(Ok(list_invites(conn, include_revoked, limit).await?))
            })
        })
        .await;

    let invites = settle_db("invites.list", outcome)?;
    Ok(Json(InviteListResponse {
        invites: invites.into_iter().map(invite_dto).collect(),
    }))
}

pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateInviteRequest>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human operator required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    // Shape first: a bad role, an out-of-range use count, or an expiry already in
    // the past never reaches a statement.
    let role = normalized_invite_role(request.role.as_deref()).map_err(spec_error)?;
    let max_uses = validated_max_uses(request.max_uses).map_err(spec_error)?;
    let expires_at_ms =
        validated_expires_at_ms(request.expires_at_ms, chrono::Utc::now().timestamp_millis())
            .map_err(spec_error)?;
    let card = InviteCard::from_request(request.locale.as_deref(), request.time_zone.as_deref())
        .map_err(spec_error)?;

    let outcome: DbRejectable<momo_settings::CreatedInvite> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_admin(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let order = InviteOrder {
                    role,
                    max_uses,
                    expires_at_ms,
                    card,
                };
                let created = match create_invite(conn, workspace_id, member_id, order).await? {
                    Ok(created) => created,
                    Err(refused) => return Ok(Err(order_refused(refused))),
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, INVITE_CREATED_AUDIT_ACTION)
                        .by(member_id)
                        .target("invite_code", created.invite.id)
                        .via_token(via_token)
                        .with_schema(
                            INVITE_CREATED_AUDIT_SCHEMA,
                            // Role and reach only. Never the code, never its
                            // hash, never the preview — an audit row is read by
                            // more people than the response is.
                            serde_json::json!({"role": role, "max_uses": max_uses}),
                        ),
                )
                .await?;
                Ok(Ok(created))
            })
        })
        .await;

    let created = settle_db("invites.create", outcome)?;
    Ok((StatusCode::CREATED, Json(created_response(&state, created))).into_response())
}

pub async fn get_one(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, invite)): Path<(String, String)>,
) -> Result<Json<InviteStatusResponse>, ApiError> {
    require_human(&principal, "human operator required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let invite_id = path_uuid(&invite, "invalid invite id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<(InviteCode, Vec<InviteRedemption>)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_admin(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(invite) = read_invite(conn, invite_id).await? else {
                    return Ok(Err(ApiError::not_found("invite code not found")));
                };
                let redemptions = list_invite_redemptions(conn, invite_id).await?;
                Ok(Ok((invite, redemptions)))
            })
        })
        .await;

    let (invite, redemptions) = settle_db("invites.get", outcome)?;
    Ok(Json(InviteStatusResponse {
        invite: invite_dto(invite),
        redemptions: redemptions.into_iter().map(redemption_dto).collect(),
    }))
}

pub async fn revoke(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, invite)): Path<(String, String)>,
    body: Bytes,
) -> Result<Json<InviteCodeDto>, ApiError> {
    require_human(&principal, "human operator required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let invite_id = path_uuid(&invite, "invalid invite id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let reason = decode_revoke_reason(&body)?;
    let reason_for_sql = reason.clone();

    let outcome: DbRejectable<InviteCode> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_admin(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let revoked =
                    match revoke_invite(conn, invite_id, member_id, reason_for_sql.as_deref())
                        .await?
                    {
                        Ok(revoked) => revoked,
                        Err(InviteMutationInvalid::NotFound) => {
                            return Ok(Err(ApiError::not_found(
                                InviteMutationInvalid::NotFound.to_string(),
                            )));
                        }
                        Err(InviteMutationInvalid::AlreadyConsumed) => {
                            return Ok(Err(ApiError::new(
                                StatusCode::CONFLICT,
                                InviteMutationInvalid::AlreadyConsumed.to_string(),
                            )));
                        }
                        Err(InviteMutationInvalid::NotFoundOrRevoked) => {
                            return Ok(Err(ApiError::new(
                                StatusCode::CONFLICT,
                                InviteMutationInvalid::NotFoundOrRevoked.to_string(),
                            )));
                        }
                        // Only regenerate answers this one; the arm keeps the match closed.
                        Err(InviteMutationInvalid::Order(refused)) => {
                            return Ok(Err(order_refused(refused)));
                        }
                    };
                if revoked.newly_revoked {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "invite.revoked")
                            .by(member_id)
                            .target("invite_code", invite_id)
                            .via_token(via_token)
                            .with_schema(
                                "momo.invite.revoked.v1",
                                serde_json::json!({"reason": reason_for_sql}),
                            ),
                    )
                    .await?;
                }
                Ok(Ok(revoked.invite))
            })
        })
        .await;

    let invite = settle_db("invites.revoke", outcome)?;
    Ok(Json(invite_dto(invite)))
}

pub async fn regenerate(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, invite)): Path<(String, String)>,
    body: Bytes,
) -> Result<Response, ApiError> {
    require_human(&principal, "human operator required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let invite_id = path_uuid(&invite, "invalid invite id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let card = decode_regenerate_card(&body)?;

    let outcome: DbRejectable<momo_settings::CreatedInvite> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_admin(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let created = match regenerate_invite(
                    conn,
                    workspace_id,
                    invite_id,
                    member_id,
                    card,
                )
                .await?
                {
                    Ok(created) => created,
                    // The replacement has the role of the code it replaces, so it is
                    // refused with the create's answer; the old code is left as it was.
                    Err(InviteMutationInvalid::Order(refused)) => {
                        return Ok(Err(order_refused(refused)));
                    }
                    Err(error) => {
                        return Ok(Err(ApiError::new(StatusCode::CONFLICT, error.to_string())));
                    }
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "invite.regenerated")
                        .by(member_id)
                        .target("invite_code", invite_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.invite.regenerated.v1",
                            serde_json::json!({
                                "new_invite_id": created.invite.id,
                                "role": created.invite.role,
                                "max_uses": created.invite.max_uses,
                            }),
                        ),
                )
                .await?;
                Ok(Ok(created))
            })
        })
        .await;

    let created = settle_db("invites.regenerate", outcome)?;
    Ok((StatusCode::CREATED, Json(created_response(&state, created))).into_response())
}

/// ADR-0181: redeem does not create a member, so it does not enqueue a welcome
/// kickoff. First-entry triggers are `POST /v1/join` (`createdMember: true`)
/// and owner-claim completion.
pub async fn redeem(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<RedeemInviteRequest>,
) -> Result<Json<RedeemInviteResponse>, ApiError> {
    require_human(&principal, "human operator required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let code = normalized_invite_code(&request.code)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    let email = request
        .email
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    let outcome: DbRejectable<momo_settings::RedeemedInvite> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_member(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                match redeem_invite_for_member(
                    conn,
                    workspace_id,
                    member_id,
                    &code,
                    email.as_deref(),
                )
                .await?
                {
                    Ok(redeemed) => Ok(Ok(redeemed)),
                    Err(InviteRedeemInvalid::Banned) => Ok(Err(ApiError::forbidden(
                        InviteRedeemInvalid::Banned.to_string(),
                    ))),
                    Err(InviteRedeemInvalid::NotMember) => Ok(Err(ApiError::forbidden(
                        InviteRedeemInvalid::NotMember.to_string(),
                    ))),
                    Err(InviteRedeemInvalid::Unusable) => Ok(Err(ApiError::bad_request(
                        InviteRedeemInvalid::Unusable.to_string(),
                    ))),
                    Err(InviteRedeemInvalid::GuestInvitesPaused) => Ok(Err(guest_invites_paused())),
                }
            })
        })
        .await;

    let redeemed = settle_db("invites.redeem", outcome)?;
    Ok(Json(RedeemInviteResponse {
        invite: invite_dto(redeemed.invite),
        redemption_id: redeemed.redemption_id.to_string(),
    }))
}

fn redemption_dto(row: InviteRedemption) -> InviteRedemptionDto {
    InviteRedemptionDto {
        id: row.id.to_string(),
        member_id: row.member_id.to_string(),
        email: row.email,
        redeemed_at_ms: row.redeemed_at_ms,
    }
}

fn decode_revoke_reason(body: &Bytes) -> Result<Option<String>, ApiError> {
    if body.is_empty() {
        return Ok(None);
    }
    let parsed: RevokeInviteRequest =
        serde_json::from_slice(body).map_err(|_| ApiError::bad_request("invalid revoke body"))?;
    Ok(normalized_revoke_reason(parsed.reason.as_deref()))
}

fn decode_regenerate_card(body: &Bytes) -> Result<InviteCard, ApiError> {
    if body.is_empty() {
        return Ok(InviteCard::default());
    }
    let parsed: RegenerateInviteRequest = serde_json::from_slice(body)
        .map_err(|_| ApiError::bad_request("invalid regenerate body"))?;
    InviteCard::from_request(parsed.locale.as_deref(), parsed.time_zone.as_deref())
        .map_err(spec_error)
}

/// What changed somebody's standing, in the word the audit row of an invite it ended carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StandingChange {
    RoleChanged,
    Suspended,
    Reinstated,
    Removed,
    Left,
}

impl StandingChange {
    fn as_str(self) -> &'static str {
        match self {
            StandingChange::RoleChanged => "role_changed",
            StandingChange::Suspended => "suspended",
            StandingChange::Reinstated => "reinstated",
            StandingChange::Removed => "removed",
            StandingChange::Left => "left",
        }
    }
}

/// A person's standing in the workspace changed: end what they made and may not make on both sides
/// of the change (ADR-0243 D3, [`momo_settings::end_invites_beyond_standing_in_tx`]), and say so
/// once for each. It sits beside [`super::agent_invites::close_invites_of_departed_inviter_in_tx`]
/// wherever standing changes, and unlike it runs for a change that gives standing back too: an
/// invite does not come back with the person.
///
/// Why, and for whom, is in the audit row. The code is nowhere in it, nor its hash or preview.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn end_invites_beyond_standing_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    maker: Uuid,
    before: Option<WorkspaceRole>,
    after: Option<WorkspaceRole>,
    change: StandingChange,
    actor: Uuid,
    via_token: Option<Uuid>,
) -> Result<(), momo_db::DbError> {
    let ended = momo_settings::end_invites_beyond_standing_in_tx(
        conn,
        workspace_id,
        maker,
        before,
        after,
        actor,
    )
    .await?;
    for invite in ended {
        write_audit(
            conn,
            &AuditEntry::new(workspace_id, "invite.revoked")
                .by(actor)
                .about(maker)
                .target("invite_code", invite.id)
                .via_token(via_token)
                .with_schema(
                    "momo.invite.revoked.v1",
                    serde_json::json!({
                        "reason": INVITE_ENDED_WITH_STANDING,
                        "change": change.as_str(),
                        "role": invite.role,
                    }),
                ),
        )
        .await?;
    }
    Ok(())
}

/// Invite management is workspace authority, not channel authority (ADR-0128) —
/// `active_workspace_role` is the single place that decides it.
///
/// `pub(crate)` for ADR-0186 D2: the decision route judges an `invite.create`
/// approver with 「기존 `require_admin`과 같은 판정」, and the only way two gates
/// cannot drift is for them to be one function. Widening an owner/admin rule in
/// one place and not the other is exactly the failure this avoids.
pub(crate) async fn require_admin(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    let role = active_workspace_role(conn, workspace_id, member_id).await?;
    Ok(match role {
        Some(role) if role.is_admin() => Ok(()),
        Some(_) => Err(ApiError::forbidden("workspace admin required")),
        None => Err(ApiError::forbidden("not a workspace member")),
    })
}

/// The gate of an approval whose invite brings an admin in (`GatePlan::Owner`): the approver is
/// its maker, and only an owner makes one (ADR-0243 D3). `create_invite` judges the same again
/// under the membership lock.
pub(crate) async fn require_owner(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    Ok(
        match active_workspace_role(conn, workspace_id, member_id).await? {
            Some(WorkspaceRole::Owner) => Ok(()),
            Some(_) => Err(order_refused(InviteOrderRefused::OwnerRequired)),
            None => Err(order_refused(InviteOrderRefused::NotMember)),
        },
    )
}

/// Swift `requireWorkspaceMember` (:510-517) — any active membership, not admin.
async fn require_member(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    let role = active_workspace_role(conn, workspace_id, member_id).await?;
    Ok(match role {
        Some(_) => Ok(()),
        None => Err(ApiError::forbidden("not a workspace member")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only the literal `"true"` opens the revoked rows — `1`/`yes` do not, the
    /// same convention `include_archived` follows on the channel list.
    #[test]
    fn include_revoked_accepts_one_spelling_in_two_cases() {
        let query = |snake: Option<&str>, camel: Option<&str>| InviteListQuery {
            include_revoked: snake.map(str::to_string),
            include_revoked_camel: camel.map(str::to_string),
            limit: None,
        };
        assert!(query(Some("true"), None).include_revoked());
        assert!(query(None, Some("true")).include_revoked());
        assert!(!query(Some("1"), None).include_revoked());
        assert!(!query(Some("yes"), None).include_revoked());
        assert!(!query(None, None).include_revoked());
    }

    /// The paused role is a 400 that names itself, whichever step of the request
    /// notices it, and so are the ceilings and the two words of the card (ADR-0243 D3);
    /// the refusals from before them stay code-less 400s.
    #[test]
    fn a_paused_role_is_a_400_that_names_itself_at_every_door() {
        let at_create = spec_error(InviteSpecInvalid::GuestInvitesPaused);
        assert_eq!(at_create.status, StatusCode::BAD_REQUEST);
        assert_eq!(at_create.code, Some("guest_invites_paused"));
        for (other, code) in [
            (InviteSpecInvalid::Role, None),
            (InviteSpecInvalid::MaxUses, None),
            (InviteSpecInvalid::ExpiresAtMs, None),
            (
                InviteSpecInvalid::ExpiresTooFar,
                Some("invite_expiry_too_far"),
            ),
            (
                InviteSpecInvalid::AdminMaxUses,
                Some("admin_invite_one_person"),
            ),
            (
                InviteSpecInvalid::AdminExpiresAtMs,
                Some("admin_invite_expiry_too_far"),
            ),
            (InviteSpecInvalid::Locale, Some("invite_locale_unknown")),
            (
                InviteSpecInvalid::TimeZone,
                Some("invite_time_zone_unknown"),
            ),
        ] {
            let api = order_refused(other.into());
            assert_eq!(api.status, StatusCode::BAD_REQUEST, "{other:?}");
            assert_eq!(api.code, code, "{other:?}");
        }
        // Regenerate and redeem notice it later, in the domain, and answer the same.
        for later in [
            order_refused(InviteSpecInvalid::GuestInvitesPaused.into()),
            guest_invites_paused(),
        ] {
            assert_eq!(later.status, at_create.status);
            assert_eq!(later.code, at_create.code);
            assert_eq!(later.message, at_create.message);
        }
    }

    /// Who may not make it is a 403 whoever they are; the sentence says what would.
    #[test]
    fn somebody_who_may_not_make_the_invite_is_told_who_may() {
        for (refused, sentence, code) in [
            (
                InviteOrderRefused::NotMember,
                "not a workspace member",
                None,
            ),
            (
                InviteOrderRefused::AdminRequired,
                "workspace admin required",
                None,
            ),
            (
                InviteOrderRefused::OwnerRequired,
                "workspace owner required",
                Some("invite_owner_required"),
            ),
        ] {
            let api = order_refused(refused);
            assert_eq!(api.status, StatusCode::FORBIDDEN, "{refused:?}");
            assert_eq!(api.message, sentence);
            assert_eq!(api.code, code, "{refused:?}");
        }
    }

    /// Installed apps send no body here.
    #[test]
    fn a_regenerate_without_a_body_has_a_blank_card() {
        for body in ["", "{}", "{\"other\":1}"] {
            assert_eq!(
                decode_regenerate_card(&Bytes::from_static(body.as_bytes())).expect("no card"),
                InviteCard::default(),
                "{body}"
            );
        }
        let card = decode_regenerate_card(&Bytes::from_static(
            b"{\"locale\":\"fr-FR\",\"timeZone\":\"Europe/Paris\"}",
        ))
        .expect("a card");
        assert_eq!(card.locale(), Some("fr-FR"));
        assert_eq!(card.time_zone(), Some("Europe/Paris"));
        for refused in ["[", "{\"locale\":\"xx\"}", "{\"locale\":1}"] {
            let error = decode_regenerate_card(&Bytes::from_static(refused.as_bytes()))
                .expect_err("refused");
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{refused}");
        }
    }

    /// The wire contract names the refusal: each of the four operations that answer it, and
    /// the registry of error codes a client branches on, say `guest_invites_paused`. There is
    /// no YAML crate here, so an operation is the stretch from its `operationId:` line to the
    /// next one; if the spec stops naming the code on a door, this goes red with the door's name.
    #[test]
    fn the_openapi_names_the_paused_code_on_every_door_that_answers_it() {
        let spec = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read openapi.yaml");
        for operation in [
            "createWorkspaceInvite",
            "regenerateWorkspaceInvite",
            "redeemWorkspaceInvite",
            "publicJoin",
        ] {
            let header = format!("operationId: {operation}\n");
            let start = spec
                .find(&header)
                .unwrap_or_else(|| panic!("openapi.yaml has no `{operation}`"));
            let rest = &spec[start + header.len()..];
            let end = rest.find("operationId:").unwrap_or(rest.len());
            assert!(
                rest[..end].contains(GUEST_INVITES_PAUSED_CODE),
                "`{operation}` must name `{GUEST_INVITES_PAUSED_CODE}`"
            );
        }
        let registry = spec
            .find("Stable machine code for a refusal a client branches on")
            .expect("openapi.yaml has the error-code registry");
        let end = spec[registry..]
            .find("dev_cannot_decide")
            .map_or(spec.len(), |at| registry + at);
        assert!(
            spec[registry..end].contains(GUEST_INVITES_PAUSED_CODE),
            "the error-code registry must list `{GUEST_INVITES_PAUSED_CODE}`"
        );
    }

    /// The languages of an invite's card are one list: what is taken here is what the contract lists.
    #[test]
    fn the_openapi_lists_the_languages_a_card_may_be_in() {
        let spec = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read openapi.yaml");
        let listed = format!(
            "    InviteCardLocale:\n      type: string\n      enum: [{}]\n",
            momo_settings::INVITE_CARD_LOCALES.join(", ")
        );
        assert!(spec.contains(&listed), "{listed}");
    }

    /// The preview is a recognition hint. The wire must never grow a field that
    /// could redeem the invite.
    #[test]
    fn the_projection_carries_a_preview_and_nothing_redeemable() {
        let json = serde_json::to_value(invite_dto(InviteCode {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            code_preview: "aB3-x9".into(),
            role: "member".into(),
            max_uses: 5,
            used_count: 1,
            expires_at_ms: 1_700_000_000_000,
            revoked_at_ms: None,
            revoked_by: None,
            revocation_reason: None,
            created_by: Uuid::from_u128(3),
            created_at_ms: 1_600_000_000_000,
            updated_at_ms: 1_600_000_000_000,
        }))
        .expect("serialize");
        assert_eq!(json["codePreview"], "aB3-x9");
        assert_eq!(json["usedCount"], 1);
        assert!(json.get("code").is_none(), "{json}");
        assert!(json.get("codeHash").is_none(), "{json}");
        assert!(
            json.get("revokedAtMs").is_none(),
            "a live invite omits the revocation trio rather than sending nulls"
        );
    }

    #[test]
    fn an_empty_revoke_body_is_a_revoke_with_no_reason() {
        assert_eq!(decode_revoke_reason(&Bytes::new()).expect("empty"), None);
        assert_eq!(
            decode_revoke_reason(&Bytes::from_static(b"{}")).expect("object"),
            None
        );
        assert_eq!(
            decode_revoke_reason(&Bytes::from_static(b"{\"reason\":\" leaked \"}"))
                .expect("reason")
                .as_deref(),
            Some("leaked")
        );
    }
}
