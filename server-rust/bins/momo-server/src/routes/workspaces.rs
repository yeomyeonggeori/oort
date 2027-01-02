//! Workspace identity read (B4.1).
//!
//!   `GET /v1/workspaces/{ws}`
//!
//! Ports Swift `WorkspaceRoutes.get` (`WorkspaceRoutes.swift:259-286`). This is
//! the **settings panel's first read** (`clients/web/src/features/settings/api.ts:399`,
//! `fetchWorkspace`): the name at the top of the panel, and the `updatedAtMs`
//! token a later rename must present. Without it the whole settings surface
//! opens in an error state, which is what `docs/planning/2026-08-01-b4-contract-diff.md`
//! recorded as D-3.
//!
//! **B4.2 adds the write B4.1 deliberately left out**: `POST /v1/workspaces`,
//! tenant provisioning (`settings/api.ts:389`, `createWorkspace`). B4.1's note
//! said provisioning "must not arrive as a side effect of a read batch" — this
//! is the batch that owns it, and it arrives with the instance-operator gate
//! (MOMO-583) the surface has always required.
//!
//! Still absent: nothing on this file's write surface. `PATCH /v1/workspaces/{ws}`
//! (ADR-0185 E1 / #2331) is the rename write the settings panel's `updatedAtMs`
//! token was always for. Slug is immutable. The web onboarding stage that calls
//! it is SH-12b-w, out of this ticket.
//!
//! **403 vs 404 is a contract, not a detail.** A live workspace the caller is
//! not in answers 403; a workspace that does not exist answers 404. Collapsing
//! them would leave a client unable to tell a stale bookmark from a permissions
//! problem — and the pair is safe here because the route already required the
//! path workspace to equal the credential's before asking anything.

use crate::session_end::end_member_sessions_in_tx;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_messaging::{
    active_workspace_role, read_workspace_for_active_member, RevocationCause, WorkspaceIdentity,
    WorkspaceRead, WorkspaceRole,
};
use momo_settings::{
    create_workspace_in_tx, lock_membership_mutation, normalized_workspace_name,
    normalized_workspace_slug, rename_workspace_in_tx, revoke_member_tokens_in_tx,
    terminate_workspace_membership_in_tx, workspace_has_another_active_owner,
    WorkspaceProvisionRejected, WorkspaceRenameRejected,
};

use crate::dto::{
    CreateWorkspaceRequest, CreateWorkspaceResponse, MembershipLifecycleResponse,
    RenameWorkspaceRequest, WorkspaceDto, WorkspaceResponse,
};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, require_human, require_instance_operator, settle_db,
    workspace_scope, DbRejectable,
};
use crate::AppState;

/// Human-only, stated once. An agent's name for a workspace is not this path.
const HUMANS_RENAME_WORKSPACES: &str = "only a human member can rename a workspace";

fn workspace_dto(
    workspace: &WorkspaceIdentity,
    subscription_agents_enabled: bool,
    agent_invites_enabled: bool,
    app_runs_enabled: bool,
    group_dm_enabled: bool,
    doorbell_enabled: bool,
    operator_contact_url: Option<String>,
) -> WorkspaceDto {
    WorkspaceDto {
        id: workspace.id.to_string(),
        slug: workspace.slug.clone(),
        name: workspace.name.clone(),
        updated_at_ms: workspace.updated_at_ms,
        // The content path with the media id as an immutable version token
        // (ADR-0161 D5). It changes on replacement, so a cached avatar is never
        // stale; absent when the workspace has no avatar (rail shows the initial).
        avatar_url: workspace.avatar_media_id.map(|media_id| {
            format!(
                "/v1/workspaces/{}/avatar/content?v={}",
                workspace.id, media_id
            )
        }),
        role_labels: workspace.role_labels.clone(),
        welcome_agent_member_id: workspace.welcome_agent_member_id.map(|id| id.to_string()),
        welcome_prompt: workspace
            .welcome_prompt
            .clone()
            .unwrap_or_else(|| momo_agent::DEFAULT_WELCOME_PROMPT.to_string()),
        subscription_agents_enabled,
        agent_invites_enabled,
        agent_invite_classifications: agent_invites_enabled
            .then_some(super::agent_invites::CLASSIFICATIONS),
        hosted_agent_products: super::agent_invites::PRODUCTS,
        agent_product_editable: true,
        agent_avatar_editable: true,
        doorbell_enabled,
        app_runs_enabled,
        group_dm_enabled,
        operator_contact_url,
        default_appearance: workspace.default_appearance.clone(),
    }
}

pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<WorkspaceResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;

    let outcome: DbRejectable<WorkspaceIdentity> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match read_workspace_for_active_member(conn, workspace_id, principal.member_id)
                    .await?
                {
                    WorkspaceRead::Found(workspace) => Ok(Ok(workspace)),
                    WorkspaceRead::NotMember => {
                        Ok(Err(ApiError::forbidden("not a workspace member")))
                    }
                    WorkspaceRead::NotFound => Ok(Err(ApiError::not_found("workspace not found"))),
                }
            })
        })
        .await;

    let workspace = settle_db("workspaces.get", outcome)?;
    Ok(Json(WorkspaceResponse {
        workspace: workspace_dto(
            &workspace,
            state.agent_port.config.subscription_agents_enabled,
            state.agent_invites_open(),
            state.app_runs_enabled,
            state.group_dm_enabled,
            state.webhook.doorbell_enabled,
            state.operator_contact_url.clone(),
        ),
    }))
}

/// `PATCH /v1/workspaces/{ws}` — rename the workspace (ADR-0185 E1 / #2331).
///
/// Human owner/admin only. Body `{name, updatedAtMs}`. Name reuses
/// [`normalized_workspace_name`] (1..=80, control characters refused). The
/// concurrency token is the `updatedAtMs` GET already returns; a mismatch is
/// 409. Slug is not in the SET list. Success writes `workspace.renamed` and
/// answers with the same envelope GET does.
pub async fn rename(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<RenameWorkspaceRequest>,
) -> Result<Json<WorkspaceResponse>, ApiError> {
    require_human(&principal, HUMANS_RENAME_WORKSPACES)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let name = normalized_workspace_name(&request.name)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    let expected_updated_at_ms = request.updated_at_ms;
    let member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<WorkspaceIdentity> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let previous = match rename_workspace_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    &name,
                    expected_updated_at_ms,
                )
                .await?
                {
                    Ok(applied) => applied,
                    Err(WorkspaceRenameRejected::NotFound) => {
                        return Ok(Err(ApiError::not_found("workspace not found")))
                    }
                    Err(WorkspaceRenameRejected::NotMember) => {
                        return Ok(Err(ApiError::forbidden("not a workspace member")))
                    }
                    Err(WorkspaceRenameRejected::NotOperator) => {
                        return Ok(Err(ApiError::forbidden(
                            WorkspaceRenameRejected::NotOperator.to_string(),
                        )))
                    }
                    Err(WorkspaceRenameRejected::Stale) => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            WorkspaceRenameRejected::Stale.to_string(),
                        )))
                    }
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "workspace.renamed")
                        .by(member_id)
                        .target("workspace", workspace_id)
                        .via_token(via_token_id)
                        .with_schema(
                            "momo.workspace.renamed.v1",
                            serde_json::json!({
                                "old": previous.previous_name,
                                "new": name,
                            }),
                        ),
                )
                .await?;
                match read_workspace_for_active_member(conn, workspace_id, member_id).await? {
                    WorkspaceRead::Found(workspace) => Ok(Ok(workspace)),
                    WorkspaceRead::NotMember => {
                        Ok(Err(ApiError::forbidden("not a workspace member")))
                    }
                    WorkspaceRead::NotFound => Ok(Err(ApiError::not_found("workspace not found"))),
                }
            })
        })
        .await;

    let workspace = settle_db("workspaces.rename", outcome)?;
    Ok(Json(WorkspaceResponse {
        workspace: workspace_dto(
            &workspace,
            state.agent_port.config.subscription_agents_enabled,
            state.agent_invites_open(),
            state.app_runs_enabled,
            state.group_dm_enabled,
            state.webhook.doorbell_enabled,
            state.operator_contact_url.clone(),
        ),
    }))
}

/// `POST /v1/workspaces` — provision a tenant (Swift `WorkspaceRoutes.create`,
/// MOMO-589 / ADR-0117 §D1-A).
///
/// **Gated on the instance operator, not on workspace ownership.** Provisioning
/// mints a tenant on the shared instance, so it reuses the same MOMO-583
/// authority as the instance-global provider link: a `platform:read` token, or a
/// workspace owner/admin whose verified email is listed in
/// `PLATFORM_ADMIN_EMAILS`. An ordinary workspace owner cannot create tenants,
/// which is the whole reason the split exists.
///
/// The new workspace is seeded with the operator's own identity as its owner
/// (same email, same password hash, copied inside SQL) plus a `#general` channel
/// — so the caller can log into the result immediately instead of receiving an
/// id they have no way to enter.
pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<CreateWorkspaceRequest>,
) -> Result<Response, ApiError> {
    require_instance_operator(&state, &principal).await?;

    let slug = normalized_workspace_slug(&request.slug)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    let name = normalized_workspace_name(&request.name)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;

    let operator_workspace = principal.workspace_id;
    let operator_member = principal.member_id;
    let default_identity_seat_enabled = state.default_identity_seat_enabled;
    let gateway_enabled = state.agent_gateway.enabled();
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let subscription_agents_enabled = state.agent_port.config.subscription_agents_enabled;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;

    // One transaction provisions the whole tenant. It opens under the operator's
    // home workspace so the identity snapshot passes RLS, then rebinds
    // `app.workspace_id` to the NEW workspace for every seed INSERT.
    let outcome: DbRejectable<(momo_settings::CreatedWorkspace, bool)> =
        agent_tenant_tx(&state.pool, operator_workspace, move |conn| {
            Box::pin(async move {
                let created = match create_workspace_in_tx(
                    conn,
                    operator_workspace,
                    operator_member,
                    &slug,
                    &name,
                )
                .await?
                {
                    Ok(created) => created,
                    Err(WorkspaceProvisionRejected::OperatorMissing) => {
                        return Ok(Err(ApiError::forbidden("operator account not found")))
                    }
                    Err(WorkspaceProvisionRejected::SlugTaken) => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "workspace slug already exists",
                        )))
                    }
                };

                // Attributed to the NEW owner inside the NEW workspace — the GUC
                // is already rebound, and an audit row must live in the tenant it
                // describes. `via_token_id` stays NULL because the authorizing
                // token belongs to a different workspace and the FK would reject
                // it; the acting operator is named in `detail` instead.
                write_audit(
                    conn,
                    &AuditEntry::new(created.workspace_id, "workspace.created")
                        .by(created.owner_member_id)
                        .target("workspace", created.workspace_id)
                        .via_token(None)
                        .with_schema(
                            "momo.workspace.created.v1",
                            serde_json::json!({
                                "slug": created.slug,
                                "default_channel": "general",
                                "source": "momo-rest",
                                "created_by_workspace_id": operator_workspace.to_string(),
                                "created_by_member_id": operator_member.to_string(),
                            }),
                        ),
                )
                .await?;
                momo_agent::team_memory_grant::initialize_default_in_tx(conn, created.workspace_id)
                    .await?;
                // #6772: seat the default identity in the new tenant (the GUC is already rebound),
                // then queue the new owner's first welcome — this path had no trigger for it. Off
                // (`MOMO_DEFAULT_IDENTITY_SEAT`), the workspace is born exactly as before. A
                // database error inside the seat is rolled back to its savepoint (one audit row)
                // and the workspace is still created; the welcome is then asked for as it is when
                // the handle was taken, and finds no team AI to speak (no job).
                let mut seated = false;
                if default_identity_seat_enabled {
                    seated = crate::routes::roster::seat_outcome_is_seated(
                        momo_workspace_actions::team_ai::seat_default_identity_guarded_in_tx(
                            conn,
                            created.workspace_id,
                            created.owner_member_id,
                        )
                        .await?,
                        created.workspace_id,
                    );
                    crate::routes::welcome::enqueue_welcome_kickoff_in_tx(
                        conn,
                        created.workspace_id,
                        created.owner_member_id,
                        gateway_enabled,
                        hosted_delivery_enabled,
                        subscription_agents_enabled,
                        claude_subscription_agents_enabled,
                        None,
                    )
                    .await?;
                }
                Ok(Ok((created, seated)))
            })
        })
        .await;

    let (created, seated) = settle_db("workspaces.create", outcome)?;
    // #6772: the first verdict the roster's `asleep` reads — once, after the commit.
    if seated {
        crate::routes::roster::record_seat_time_key_verdict(&state, created.workspace_id).await;
    }
    Ok((
        StatusCode::CREATED,
        Json(CreateWorkspaceResponse {
            schema: "momo.workspace.created.v1",
            workspace_id: created.workspace_id.to_string(),
            slug: created.slug,
            name: created.name,
        }),
    )
        .into_response())
}

/// `DELETE /v1/workspaces/{ws}/members/me` — self-leave (ADR-0161 D4, Swift
/// `MemberLifecycleRoutes.leaveWorkspace`).
///
/// The last owner cannot leave: ownership must transfer first, so a workspace is
/// never orphaned. That refusal is a **409** (a precondition violation), distinct
/// from a non-member's 403 — and distinct in copy from *channel* leave, which is
/// the lower-scoped act (D4, "혼동 금지").
///
/// Every rejection is produced BEFORE the first write, because the tenant-tx's
/// `Ok(Err(_))` channel commits (shared.rs `DbRejectable`): the advisory lock,
/// the role read, and the last-owner check all run first, then the deletes.
pub async fn leave(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<MembershipLifecycleResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    // Only a person resigns from a workspace; an agent is operated, not a member
    // who leaves (parity with Swift `requireHumanPrincipal`).
    require_human(&principal, "only a human member can leave a workspace")?;
    let member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let handoff_notifications_enabled = state.work_item_handoff_notifications_enabled;

    let outcome: DbRejectable<MembershipLifecycleResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // First statement: serialize against concurrent membership
                // mutations so two owners cannot both pass the last-owner check.
                lock_membership_mutation(conn, workspace_id).await?;

                // The workspace is the caller's own (workspace_scope enforced it),
                // so a missing membership means they already left: 403, not 404.
                let role = match active_workspace_role(conn, workspace_id, member_id).await? {
                    Some(role) => role,
                    None => return Ok(Err(ApiError::forbidden("not a workspace member"))),
                };
                if role == WorkspaceRole::Owner
                    && !workspace_has_another_active_owner(conn, workspace_id, member_id).await?
                {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "workspace must retain at least one owner",
                    )));
                }

                // Past every refusal: now write.
                let revoked = revoke_member_tokens_in_tx(conn, workspace_id, member_id).await?;
                // Every session just ended; so does every push registration
                // (#2677) and device key (#3022) made under them.
                end_member_sessions_in_tx(conn, workspace_id, member_id, RevocationCause::Left)
                    .await?;
                // ADR-0162 증보 18 IV4: the leaver's invites nobody entered end with them. Before the
                // connections below: an invite of their own agent stands on one of those, and a connection
                // that is retired first takes its invite out of reach (#8092).
                super::agent_invites::close_invites_of_departed_inviter_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    None,
                )
                .await?;
                // ADR-0162 증보 13 PX1 (#6760): the leaving owner's own external connections stop
                // in this same transaction.
                super::hosted_agent_connections::retire_departed_owner_connections_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    member_id,
                    via_token_id,
                    super::hosted_agent_connections::OwnerDeparture::Left,
                )
                .await?;
                // ADR-0243 D3: and so do the ones they made for people.
                super::invites::end_invites_beyond_standing_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    None,
                    None,
                    super::invites::StandingChange::Left,
                    member_id,
                    via_token_id,
                )
                .await?;
                // ADR-0228 D3 (#7757): leaving team subscription login owner stops new & waiting
                // turns on their login and notifies workspace admins in the same transaction.
                super::team_subscription_turns::handle_member_unavailable_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    member_id,
                    via_token_id,
                    momo_agent::team_subscription::TeamSubscriptionDepartureReason::OwnerLeft,
                )
                .await?;
                // ADR-0208 D14 point 3: a member who left has nobody to re-read a held
                // schedule; what they armed is cancelled, its body erased.
                momo_messaging::cancel_member_schedules_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    RevocationCause::Left,
                )
                .await?;
                let left_channels =
                    terminate_workspace_membership_in_tx(conn, workspace_id, member_id).await?;
                momo_messaging::dm::emit_dm_members_changed_in_tx(
                    conn,
                    workspace_id,
                    &left_channels,
                )
                .await?;
                // ADR-0236 D8 (#8191): what their tools hold is let go of.
                super::work_item_take::let_go_for_member_in_tx(conn, workspace_id, member_id)
                    .await?;
                super::webhooks::pause_webhooks_and_notify_admins_in_tx(
                    conn,
                    workspace_id,
                    None,
                    member_id,
                    momo_webhook::AssigneePauseReason::WorkspaceLeft,
                    member_id,
                    via_token_id,
                )
                .await?;
                let departure_id = write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "workspace.left")
                        .by(member_id)
                        .target("member", member_id)
                        .via_token(via_token_id)
                        .with_schema(
                            "momo.workspace.member_left.v1",
                            serde_json::json!({
                                "old": "active",
                                "new": "deleted",
                                "tokens_revoked": revoked.total.to_string(),
                                "agent_credentials_revoked": revoked.agent_bearers.to_string(),
                            }),
                        ),
                )
                .await?;
                momo_webhook::reconcile_subscriptions_after_admin_loss_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    None,
                )
                .await?;
                // ADR-0222 증보 F1 · ADR-0229 R62 (#6499): record one pending handoff per open
                // work item still assigned to the departing member and notify each home channel's
                // eligible managers (or post one title-free line if none). Ships off by default.
                super::work_item_handoffs::record_departure_handoffs_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    departure_id,
                    super::work_item_handoffs::DepartureKind::WorkspaceLeft,
                    handoff_notifications_enabled,
                )
                .await?;
                Ok(Ok(MembershipLifecycleResponse {
                    member_id: member_id.to_string(),
                    status: "deleted".to_string(),
                }))
            })
        })
        .await;

    Ok(Json(super::work_item_handoffs::settle_work_item_db(
        "workspaces.leave",
        outcome,
    )?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use momo_auth::PrincipalKind;
    use uuid::Uuid;

    fn principal(kind: PrincipalKind) -> Principal {
        Principal {
            member_id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            token_id: Some(Uuid::from_u128(3)),
            scopes: vec![],
            kind,
        }
    }

    #[test]
    fn an_agent_principal_is_refused_before_any_write() {
        let error = require_human(&principal(PrincipalKind::Agent), HUMANS_RENAME_WORKSPACES)
            .expect_err("403");
        assert_eq!(error.status, StatusCode::FORBIDDEN);
        assert_eq!(error.message, HUMANS_RENAME_WORKSPACES);
        assert!(require_human(&principal(PrincipalKind::Human), HUMANS_RENAME_WORKSPACES).is_ok());
    }

    /// `fetchWorkspace` throws when `res.workspace` is missing, so the envelope
    /// is load-bearing — and `updatedAtMs` must survive as a number, since the
    /// rename endpoint compares it for optimistic concurrency.
    #[test]
    fn the_response_keeps_its_envelope_and_its_concurrency_token() {
        let json = serde_json::to_value(WorkspaceResponse {
            workspace: workspace_dto(
                &WorkspaceIdentity {
                    id: Uuid::from_u128(1),
                    slug: "momo".into(),
                    name: "모모".into(),
                    updated_at_ms: 1_700_000_000_123,
                    avatar_media_id: None,
                    role_labels: serde_json::json!({}),
                    welcome_agent_member_id: None,
                    welcome_prompt: None,
                    default_appearance: None,
                },
                false,
                false,
                false,
                false,
                false,
                None,
            ),
        })
        .expect("serialize");
        assert!(json.get("workspace").is_some(), "{json}");
        assert_eq!(json["workspace"]["slug"], "momo");
        assert_eq!(json["workspace"]["name"], "모모");
        assert_eq!(json["workspace"]["updatedAtMs"], 1_700_000_000_123_i64);
        // No avatar → the key is absent, not null (skip_serializing_if).
        assert!(json["workspace"].get("avatarUrl").is_none(), "{json}");
        // No default appearance → the key is absent, not null (ADR-0174 W2).
        assert!(
            json["workspace"].get("defaultAppearance").is_none(),
            "{json}"
        );
        assert_eq!(json["workspace"]["roleLabels"], serde_json::json!({}));
        assert_eq!(
            json["workspace"]["welcomeAgentMemberId"],
            serde_json::Value::Null
        );
        assert_eq!(
            json["workspace"]["welcomePrompt"],
            momo_agent::DEFAULT_WELCOME_PROMPT
        );
        assert!(
            json["workspace"].get("settings").is_none(),
            "identity must not grow a settings bag: {json}"
        );
        // ADR-0193 D6 (#2815): the operator's switch is served, never omitted,
        // so a client can tell "off" from "an older server".
        assert_eq!(json["workspace"]["subscriptionAgentsEnabled"], false);
        // ADR-0238 증보 1 (#8174): off is said out loud too.
        assert_eq!(json["workspace"]["appRunsEnabled"], false);
        // ADR-0221 (#5394): an app opens the new-conversation screen only when this is `true`.
        assert_eq!(json["workspace"]["groupDmEnabled"], false);
        // ADR-0241 D2 (#8175): a server without an address says nothing, and the app says that there is none.
        assert!(
            json["workspace"].get("operatorContactUrl").is_none(),
            "{json}"
        );
    }

    /// ADR-0238 증보 1 (#8174): an app may meet a server that is older than the field. The contract
    /// must not promise the field, and must say how its absence is read.
    #[test]
    fn the_contract_reads_a_missing_switch_as_off() {
        let spec = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read docs/api/openapi.yaml");
        let (_, schema) = spec
            .split_once("\n    WorkspaceDto:\n")
            .expect("WorkspaceDto");
        let (schema, _) = schema
            .split_once("\n    WorkspaceResponse:\n")
            .expect("the end of WorkspaceDto");
        let required = schema
            .lines()
            .find(|line| line.trim_start().starts_with("required:"))
            .expect("required fields");
        for switch in ["appRunsEnabled", "groupDmEnabled"] {
            assert!(!required.contains(switch), "{required}");
            let (_, field) = schema
                .split_once(&format!("\n        {switch}:\n"))
                .expect("the field is documented");
            // The next property starts at the same indent: read this one only.
            let field: String = field
                .lines()
                .take_while(|line| line.starts_with("          "))
                .collect::<Vec<_>>()
                .join(" ");
            let said = field.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(
                said.contains("Absent on older servers, and absent means the same as false."),
                "{switch}: {said}"
            );
        }
    }

    /// A set avatar surfaces as a versioned content path — the `?v={media}` is
    /// what makes the cached bytes immutable and busts on replacement (D5).
    #[test]
    fn a_set_avatar_is_a_versioned_content_path() {
        let dto = workspace_dto(
            &WorkspaceIdentity {
                id: Uuid::from_u128(1),
                slug: "momo".into(),
                name: "모모".into(),
                updated_at_ms: 1_700_000_000_123,
                avatar_media_id: Some(Uuid::from_u128(42)),
                role_labels: serde_json::json!({"owner": "마스터"}),
                welcome_agent_member_id: None,
                welcome_prompt: None,
                default_appearance: Some(serde_json::json!({
                    "theme": "catalog:nord",
                    "accent": "seongun",
                    "wallpaper": "saebyeok"
                })),
            },
            true,
            false,
            true,
            true,
            true,
            Some("mailto:operator@example.com".into()),
        );
        let url = dto.avatar_url.as_deref().expect("avatar url present");
        assert!(url.starts_with("/v1/workspaces/"), "{url}");
        assert!(url.contains("/avatar/content?v="), "{url}");
        assert!(url.ends_with(&Uuid::from_u128(42).to_string()), "{url}");
        assert_eq!(dto.role_labels, serde_json::json!({"owner": "마스터"}));
        let serialized = serde_json::to_value(&dto).expect("serialize dto");
        assert_eq!(
            serialized["defaultAppearance"],
            serde_json::json!({
                "theme": "catalog:nord",
                "accent": "seongun",
                "wallpaper": "saebyeok"
            })
        );
        assert_eq!(serialized["appRunsEnabled"], true);
        assert_eq!(serialized["groupDmEnabled"], true);
        assert_eq!(serialized["doorbellEnabled"], true);
        assert_eq!(
            serialized["operatorContactUrl"],
            "mailto:operator@example.com"
        );
        assert!(serialized.get("settings").is_none(), "{serialized}");
    }
}
