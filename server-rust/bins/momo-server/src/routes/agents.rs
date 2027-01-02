//! Agent creation + profile read — "에이전트 초대" (B5.2).
//!
//! ```text
//! POST /v1/workspaces/{ws}/agents                    (AgentRoutes.create)
//! GET  /v1/workspaces/{ws}/agents/{agent}/profile    (AgentProfileRoutes.get)
//! ```
//!
//! There is no bot to install in momo: inviting an agent is creating a `member`
//! with `kind='agent'` (invariant #5), which is why the created agent shows up in
//! `GET …/roster` beside the humans on the very next request and becomes
//! mentionable as soon as it is added to a channel.
//!
//! ## Three orderings this module is responsible for
//!
//! 1. **Human admin, checked before anything is written.** Swift requires a
//!    human principal *and* an owner/admin workspace role (:24-52). Creating an
//!    agent mints an identity that can post into channels, so it is not a
//!    member-level act.
//! 2. **Shape errors before the transaction opens** (MOMO-362): the base-URL
//!    gate, the credential-shaped-field walk and the profile validation are all
//!    pure, so a malformed body costs no connection and leaves no half-written
//!    member behind.
//! 3. **Handle ban, then insert.** `momo_settings::is_handle_banned_in_tx` is the
//!    single owner of `workspace_ban`; asking it here is what stops a banned
//!    handle from re-entering the workspace as an agent.
//!
//! ## B5.3a — the operating surface beside the creating one
//!
//! ```text
//! PUT  /v1/workspaces/{ws}/agents/{agent}/profile         (AgentProfileRoutes.put)
//! PUT  /v1/workspaces/{ws}/agents/{agent}/pause           (AgentProfileRoutes.putPause)
//! GET  /v1/workspaces/{ws}/agents/{agent}/allowed-models  (AgentProfileRoutes.allowedModels)
//! ```
//!
//! B5.2 shipped creation and the profile *read*, and deliberately stopped there
//! ("shipping a model-picker endpoint with no picker"). What it left behind was
//! an agent whose behaviour could be set exactly once, at birth: `paused` was
//! read and respected by the mention path with nothing able to write it, and the
//! instructions an operator got wrong on the create form were permanent.
//!
//! The three endpoints carry **two different authorities**, and the split is
//! Swift's (:369-406 vs :40-60):
//!
//! | endpoint | who | why |
//! |---|---|---|
//! | `PUT …/profile`, `PUT …/pause` | the agent's owner **or** a workspace admin | a profile carries the instructions an operator wrote; pause stops the agent acting for everyone |
//! | `GET …/allowed-models` | any active workspace member | it is the picker's vocabulary, and refusing it would leave a teammate guessing which models a `routing` block may name |
//!
//! No credential is issued anywhere here (Swift's create stops at the identity
//! boundary too, ADR-0004).

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::{
    agent_editor_authorizes, authorize_agent_registration, create_agent_identity_in_tx,
    decide_personal_agent_pause, decide_team_agent_lifecycle, default_enabled_tools,
    load_agent_edit_subject_in_tx, load_agent_model_policy_in_tx, load_agent_profile_in_tx,
    load_agent_subject_any_status_in_tx, lock_agent_pause_state_in_tx,
    lock_team_agent_lifecycle_in_tx, member_qualification_in_tx, normalized_model,
    normalized_system_prompt, set_agent_model_only_in_tx, set_agent_model_source_in_tx,
    set_agent_paused_with_admin_flag_in_tx, set_agent_thread_reply_wake_in_tx,
    sync_team_agent_rest_lifecycle_in_tx, upsert_agent_profile_in_tx, validate_agent_profile,
    validated_config, AgentClassification, AgentClassificationStatus, AgentCreation, AgentProfile,
    AgentProfileSpec, AgentRegistrationPlan, AgentSpecInvalid, ModelSource, NewAgentMember,
    PersonalPauseDecision, RegistrationCallerRole, RegistrationRefusal, TeamAgentLifecycleAction,
    TeamAgentLifecycleDecision, CODE_PERSONAL_AGENT_ADMIN_PAUSED,
    CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY, CODE_TEAM_AGENT_ARCHIVED,
    CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE,
};
use momo_auth::{is_hosted_agent_activated_in_tx, Principal, HOSTED_CONNECTION_MANAGED_CODE};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::PgConnection;
use momo_messaging::name_guard::{
    conflicts_with_roster, has_invisible_or_control_characters, RosterName,
};
use momo_messaging::{
    active_workspace_role, load_roster_names_in_tx, lock_display_name_namespace_in_tx,
    rename_agent_display_name_in_tx, WorkspaceRole,
};
use momo_settings::{
    is_handle_banned_in_tx, normalized_join_display_name, normalized_requested_handle,
    validated_base_url,
};
use serde_json::json;
use uuid::Uuid;

use crate::dto::{
    AgentMemberDto, AgentPauseInput, AgentPauseProfileDto, AgentPauseResponse, AgentProfileDto,
    AgentProfileInput, AgentProfileResponse, AllowedAgentModelsResponse, CreateAgentRequest,
    CreateAgentResponse, MemberDto, RedactedAgentPauseProfileDto, RenameAgentRequest,
    SelfMemberResponse,
};
use crate::error::ApiError;
use crate::routes::agent_owner_notifications::{
    merge_owner_notice_audit_fields, record_personal_agent_owner_notification_in_tx,
    record_team_agent_owner_notification_in_tx, record_team_profile_owner_notification_in_tx,
    resolve_owner_notification_target_in_tx, resolve_team_agent_owner_notification_target_in_tx,
    resolve_team_profile_owner_notification_target_in_tx, OwnerNoticeAction,
    TeamProfileChangedItem,
};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
    DbRejectable,
};
use crate::AppState;

fn spec_error(invalid: AgentSpecInvalid) -> ApiError {
    ApiError::bad_request(invalid.to_string())
}

/// Compute which profile facets actually changed between the pre-write state
/// and the stored `AgentProfile` (#7681). Returns an empty vector on a no-op
/// save so duplicate/unchanged PUTs emit 0 owner notifications.
fn diff_agent_profile_changes(
    before: Option<&AgentProfile>,
    before_agent_flags: Option<&(ModelSource, bool, Option<String>)>,
    after: &AgentProfile,
) -> Vec<TeamProfileChangedItem> {
    let default_triggers = json!({ "mention": true });
    let (
        prev_instructions,
        prev_model_pref,
        prev_effort_pref,
        prev_tools,
        prev_triggers,
        prev_model_source,
        prev_wake,
        prev_reactions,
    ) = match before {
        Some(prev) => (
            prev.instructions.as_str(),
            prev.model_pref.as_deref(),
            prev.effort_pref.as_deref(),
            prev.enabled_tools.as_slice(),
            &prev.triggers,
            prev.model_source,
            prev.thread_reply_wake,
            prev.agent_reactions.as_deref(),
        ),
        None => {
            let (src, wake, react) = match before_agent_flags {
                Some((src, wake, react)) => (*src, *wake, react.as_deref()),
                None => (after.model_source, after.thread_reply_wake, None),
            };
            ("", None, None, &[][..], &default_triggers, src, wake, react)
        }
    };
    let mut items = Vec::new();
    if prev_instructions != after.instructions.as_str() {
        items.push(TeamProfileChangedItem::Instructions);
    }
    if prev_model_pref != after.model_pref.as_deref()
        || prev_effort_pref != after.effort_pref.as_deref()
        || before.is_some_and(|prev| prev.model_only != after.model_only)
    {
        items.push(TeamProfileChangedItem::Model);
    }
    if prev_model_source != after.model_source {
        items.push(TeamProfileChangedItem::Connection);
    }
    let prev_tool_set: std::collections::BTreeSet<&str> =
        prev_tools.iter().map(String::as_str).collect();
    let after_tool_set: std::collections::BTreeSet<&str> =
        after.enabled_tools.iter().map(String::as_str).collect();
    if prev_tool_set != after_tool_set {
        items.push(TeamProfileChangedItem::Tools);
    }
    if prev_triggers != &after.triggers {
        items.push(TeamProfileChangedItem::Triggers);
    }
    if prev_wake != after.thread_reply_wake {
        items.push(TeamProfileChangedItem::ThreadReplyWake);
    }
    if prev_reactions != after.agent_reactions.as_deref() {
        items.push(TeamProfileChangedItem::Reactions);
    }
    items
}

fn profile_dto(profile: &AgentProfile) -> AgentProfileDto {
    AgentProfileDto {
        agent_member_id: profile.agent_member_id.to_string(),
        workspace_id: profile.workspace_id.to_string(),
        instructions: profile.instructions.clone(),
        model_pref: profile.model_pref.clone(),
        effort_pref: profile.effort_pref.clone(),
        enabled_tools: profile.enabled_tools.clone(),
        triggers: profile.triggers.clone(),
        paused: profile.paused,
        paused_by_admin: profile.paused_by_admin,
        version: profile.version,
        updated_by: profile.updated_by.to_string(),
        updated_at_ms: profile.updated_at_ms,
        model_source: profile.model_source.as_str(),
        thread_reply_wake: profile.thread_reply_wake,
        agent_reactions: profile.agent_reactions.clone(),
        model_only: profile.model_only,
    }
}

/// #6651 (ADR-0229 D1-3 · R04): project a pause response according to whether
/// the caller is authorized to read/edit this agent's full profile. Non-owner
/// workspace administrators stopping, lifting, or retrying a personal agent
/// receive only identity and pause state — zero owner-only fields.
fn pause_profile_dto(profile: &AgentProfile, can_read_full_profile: bool) -> AgentPauseProfileDto {
    if can_read_full_profile {
        AgentPauseProfileDto::Full(Box::new(profile_dto(profile)))
    } else {
        AgentPauseProfileDto::Redacted(RedactedAgentPauseProfileDto {
            agent_member_id: profile.agent_member_id.to_string(),
            workspace_id: profile.workspace_id.to_string(),
            paused: profile.paused,
            paused_by_admin: profile.paused_by_admin,
            version: profile.version,
        })
    }
}

/// #3147: the closed `modelSource` vocabulary, or a 400.
fn parse_model_source(raw: &str) -> Result<ModelSource, ApiError> {
    ModelSource::parse(raw)
        .ok_or_else(|| ApiError::bad_request("modelSource must be one of agent, instance_default"))
}

/// #6470: closed registration classification, defaulting to `team` when
/// omitted so existing admin callers keep working unchanged.
fn parse_requested_classification(raw: Option<&str>) -> Result<AgentClassification, ApiError> {
    match raw {
        None => Ok(AgentClassification::Team),
        Some(value) => AgentClassification::parse(value)
            .ok_or_else(|| ApiError::bad_request("classification must be one of personal, team")),
    }
}

fn registration_caller_role(role: WorkspaceRole) -> RegistrationCallerRole {
    match role {
        WorkspaceRole::Owner => RegistrationCallerRole::Owner,
        WorkspaceRole::Admin => RegistrationCallerRole::Admin,
        WorkspaceRole::Member => RegistrationCallerRole::Member,
        WorkspaceRole::Guest => RegistrationCallerRole::Guest,
    }
}

fn registration_refusal_error(refusal: RegistrationRefusal) -> ApiError {
    match refusal {
        RegistrationRefusal::WorkspaceAdminRequired => {
            ApiError::forbidden("workspace admin required")
        }
        RegistrationRefusal::PersonalRequiresOwnerOnlyRoute => ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY,
            "personal classification requires an owner-only agent registration route",
        ),
    }
}

/// Preserves the pre-#6470 workspace-admin gate for all callers and refuses
/// `classification: personal` on this workspace-scoped server-agent route.
fn authorize_create_request(
    role: Option<WorkspaceRole>,
    actor_member_id: Uuid,
    requested_classification: AgentClassification,
    requested_owner_human_id: Option<Uuid>,
) -> Result<AgentRegistrationPlan, ApiError> {
    authorize_agent_registration(
        role.map(registration_caller_role),
        actor_member_id,
        requested_classification,
        requested_owner_human_id,
    )
    .map_err(registration_refusal_error)
}

/// Validate a profile body. `omitted_tools` is what an absent `enabledTools`
/// means at this call site: the create default, or `[]` on a PUT (GC-8).
fn validated_profile(
    input: &AgentProfileInput,
    omitted_tools: &[String],
) -> Result<AgentProfileSpec, ApiError> {
    validate_agent_profile(
        &input.instructions,
        input.model_pref.as_deref(),
        input.effort_pref.as_deref(),
        input.enabled_tools.as_deref().unwrap_or(omitted_tools),
        input.triggers.as_ref(),
    )
    .map_err(spec_error)
}

/// The profile a create writes (GC-8, #2949): the body's own, with an omitted
/// `enabledTools` read as [`default_enabled_tools`], or — when the body has no
/// profile at all — an empty-instruction profile carrying only that default.
/// Every agent a create makes therefore has a row the hub can show and an
/// operator can switch off.
fn create_profile(input: Option<&AgentProfileInput>) -> Result<AgentProfileSpec, ApiError> {
    let defaults = default_enabled_tools();
    match input {
        Some(input) => validated_profile(input, &defaults),
        None => validate_agent_profile("", None, None, &defaults, None).map_err(spec_error),
    }
}

/// `POST /v1/workspaces/{ws}/agents`.
pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateAgentRequest>,
) -> Result<(StatusCode, Json<CreateAgentResponse>), ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;

    // ---- pure validation, all of it, before a connection is taken ----
    let display_name = normalized_join_display_name(&request.display_name).map_err(|invalid| {
        // The join surface's own sentence; a second vocabulary for the same
        // rule would be a second contract for clients to learn.
        ApiError::bad_request(invalid.to_string())
    })?;
    let handle = normalized_requested_handle(Some(request.handle.as_str()))
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?
        .ok_or_else(|| ApiError::bad_request("handle is required"))?;
    let model = normalized_model(&request.model).map_err(spec_error)?;
    let model_source = match request.model_source.as_deref() {
        Some(raw) => parse_model_source(raw)?,
        None => ModelSource::Agent,
    };
    let base_url = validated_base_url(
        &request.base_url,
        &state.settings.environment,
        state.settings.env_provider.allow_local_loopback,
    )
    .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let system_prompt =
        normalized_system_prompt(request.system_prompt.as_deref()).map_err(spec_error)?;
    let config = validated_config(request.config.as_ref()).map_err(spec_error)?;
    let requested_classification =
        parse_requested_classification(request.classification.as_deref())?;
    let profile = Some(create_profile(request.profile.as_ref())?);

    let actor_member_id = principal.member_id;
    let requested_owner_human_id = request.owner_human_id;
    let via_token_id = audit_via_token_id(&principal);
    let gateway_enabled = state.agent_gateway.enabled();
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let subscription_agents_enabled = state.agent_port.config.subscription_agents_enabled;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;

    let agent = settle_db(
        "agents.create",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor_member_id).await?;
                let plan = match authorize_create_request(
                    role,
                    actor_member_id,
                    requested_classification,
                    requested_owner_human_id,
                ) {
                    Ok(plan) => plan,
                    Err(error) => return Ok(Err(error)),
                };
                if is_handle_banned_in_tx(conn, &handle).await? {
                    return Ok(Err(ApiError::forbidden(
                        "member is banned from this workspace",
                    )));
                }

                let input = NewAgentMember {
                    display_name,
                    handle,
                    model,
                    model_source,
                    base_url,
                    system_prompt,
                    config,
                    owner_human_id: plan.owner_human_id,
                    registration: plan.metadata,
                };
                let created = create_agent_identity_in_tx(conn, workspace_id, &input).await?;
                let agent = match created {
                    AgentCreation::InvalidOwner => {
                        return Ok(Err(ApiError::bad_request(
                            "ownerHumanId must reference an active human in this workspace",
                        )))
                    }
                    AgentCreation::DuplicateHandle => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "agent handle already exists",
                        )))
                    }
                    AgentCreation::Created(agent) => agent,
                };

                if let Some(profile) = profile.as_ref() {
                    // The allow-list gate is paid only when a preference is
                    // present, and it runs against the model this very
                    // transaction just stored — so a create can never leave a
                    // profile naming a model the workspace forbids.
                    if let Some(model_pref) = profile.model_pref.as_deref() {
                        let policy =
                            load_agent_model_policy_in_tx(conn, workspace_id, agent.id).await?;
                        if !policy.is_some_and(|policy| policy.may_hold(model_pref, None)) {
                            return Ok(Err(spec_error(AgentSpecInvalid::ModelPrefNotAllowed)));
                        }
                    }
                    let stored = upsert_agent_profile_in_tx(
                        conn,
                        workspace_id,
                        agent.id,
                        actor_member_id,
                        profile,
                    )
                    .await?;
                    if let Some(stored) = stored {
                        write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "agent.profile.created")
                                .by(actor_member_id)
                                .about(agent.id)
                                .target("agent_profile", agent.id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.agent_profile.updated.v1",
                                    json!({
                                        "version": stored.version,
                                        "enabled_tool_count": stored.enabled_tools.len(),
                                        "has_model_pref": stored.model_pref.is_some(),
                                        "has_effort_pref": stored.effort_pref.is_some(),
                                        "mention_enabled": true,
                                    }),
                                ),
                        )
                        .await?;
                    }
                }

                // ADR-0185 D-C (c2): first native agent that can speak kicks off
                // the owner. `#general` membership is only the opener speaker.
                let channel_memberships_created =
                    crate::routes::welcome::enqueue_owner_welcome_kickoff_in_tx(
                        conn,
                        workspace_id,
                        Some(agent.id),
                        gateway_enabled,
                        hosted_delivery_enabled,
                        subscription_agents_enabled,
                        claude_subscription_agents_enabled,
                    )
                    .await?;

                let default_reading = momo_agent::team_memory_grant::memory_on_join_in_tx(
                    conn,
                    workspace_id,
                    agent.id,
                    actor_member_id,
                    state.memory_operator_switches.agent_default_enabled,
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "agent.created")
                        .by(actor_member_id)
                        .about(agent.id)
                        .target("agent", agent.id)
                        .via_token(via_token_id)
                        .with_schema(
                            "momo.agent.created.v1",
                            json!({
                                "reads_by_default": default_reading,
                                "handle": agent.handle,
                                "model": input.model,
                                "model_source": input.model_source.as_str(),
                                "endpoint_label": input.base_url,
                                "owner_human_id": input.owner_human_id.to_string(),
                                "classification": input.registration.classification.as_str(),
                                "channel_memberships_created": channel_memberships_created,
                            }),
                        ),
                )
                .await?;

                Ok(Ok(agent))
            })
        })
        .await,
    )?;

    Ok((
        StatusCode::CREATED,
        Json(CreateAgentResponse {
            agent: AgentMemberDto {
                id: agent.id.to_string(),
                handle: agent.handle,
                display_name: agent.display_name,
            },
        }),
    ))
}

/// Swift `AgentProfileRoutes.requireEditor` (:369-406) — a human that is the
/// agent's **owner** or a workspace owner/admin.
///
/// Not every member, and not the agent itself. A profile carries the
/// instructions an operator wrote (and, since B5.3a, the switch that stops the
/// agent acting), while the roster already serves the parts a teammate needs —
/// name, handle, model. An agent that could edit its own profile could also
/// unpause itself, which is the one thing pause exists to prevent.
///
/// The order of the two refusals is Swift's and it matters: a caller who is not
/// in the workspace at all is told so (403) before any agent id is resolved, so
/// this endpoint cannot be used to probe which agent ids exist in a workspace
/// the caller has no part in.
///
/// Runs inside the caller's transaction so the authorization and the write it
/// guards share one commit boundary.
pub(crate) async fn require_profile_editor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    let Some(qual) = member_qualification_in_tx(conn, workspace_id, actor_member_id).await? else {
        return Ok(Err(ApiError::forbidden("not an active workspace member")));
    };
    if !qual.is_human || !qual.is_active || !qual.is_not_deleted || qual.role.is_none() {
        return Ok(Err(ApiError::forbidden("not an active workspace member")));
    }
    let Some(subject) = load_agent_edit_subject_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(ApiError::not_found("active agent not found")));
    };
    if !agent_editor_authorizes(&subject, actor_member_id, Some(qual)) {
        let message = if subject.is_personal() {
            "agent owner required"
        } else {
            "agent owner or workspace admin required"
        };
        return Ok(Err(ApiError::forbidden(message)));
    }
    Ok(Ok(()))
}

/// [`require_profile_editor_in_tx`] for the writes that name an agent: its name, its product, its picture. That one answers 404
/// before it looks at the caller's authority. Only an admin may be told an id is not a live agent; anyone else gets the same 403
/// whether the id is an agent, a human or nothing.
pub(crate) async fn require_agent_editor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> DbRejectable<()> {
    let Err(rejection) =
        require_profile_editor_in_tx(conn, workspace_id, agent_member_id, actor_member_id).await?
    else {
        return Ok(Ok(()));
    };
    if rejection.status == StatusCode::NOT_FOUND {
        let is_admin = active_workspace_role(conn, workspace_id, actor_member_id)
            .await?
            .is_some_and(|role| role.is_admin());
        if !is_admin {
            return Ok(Err(ApiError::forbidden(
                "agent owner or workspace admin required",
            )));
        }
    }
    Ok(Err(rejection))
}

/// `PATCH /v1/workspaces/{ws}/agents/{agent}` — rename an agent (ADR-0186 증보 V4).
///
/// The agent's **owner or a workspace admin** (`require_profile_editor_in_tx`, the
/// judgement the profile routes use); an agent bearer is refused by
/// `require_human` and by the middleware, which does not list this route.
///
/// The person's choice is judged by the **join rule** (`normalized_join_display_name`)
/// — 「김 인턴 (비서)」 is allowed — plus the one rule that protects everybody
/// else: the name's skeleton may not equal another non-deleted member's display
/// name or handle (a name is a mention target). The strict agent-proposal
/// alphabet is deliberately *not* applied here: it exists because nobody typed
/// that name with a keyboard they own.
///
/// Goes through `rename_agent_display_name_in_tx`, the same write the approved
/// `agent.rename` action uses.
pub async fn rename(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, agent)): Path<(String, String)>,
    Json(request): Json<RenameAgentRequest>,
) -> Result<Json<SelfMemberResponse>, ApiError> {
    require_human(&principal, "human agent owner or workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let display_name = normalized_join_display_name(&request.display_name)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    // A person's choice may use any characters the join rule allows — except the
    // ones that hide, reorder or break lines: this name is read by other people on
    // cards and in voice lines, and a hidden character is the one thing they
    // cannot see to object to.
    if has_invisible_or_control_characters(&display_name) {
        return Err(ApiError::bad_request(
            "displayName must not contain invisible or control characters",
        ));
    }
    let actor_member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<SelfMemberResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) =
                    require_agent_editor_in_tx(conn, workspace_id, agent_member_id, actor_member_id)
                        .await?
                {
                    return Ok(Err(rejection));
                }
                lock_display_name_namespace_in_tx(conn, workspace_id).await?;
                let roster = load_roster_names_in_tx(conn, workspace_id, agent_member_id).await?;
                let names: Vec<RosterName<'_>> = roster
                    .iter()
                    .map(|(member_id, display_name, handle)| RosterName {
                        member_id: *member_id,
                        display_name,
                        handle,
                    })
                    .collect();
                if conflicts_with_roster(&display_name, agent_member_id, &names) {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "display name is already in use",
                    )));
                }
                let applied = match rename_agent_display_name_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    &display_name,
                )
                .await?
                {
                    Ok(Some(applied)) => applied,
                    Ok(None) => return Ok(Err(ApiError::not_found("active agent not found"))),
                    // ADR-0201 증보 v3 B10-5: the team AI may not wear a reserved word
                    // (`all`, `admin`, `모두`, …) — the write refused it before touching anything.
                    Err(rejected) => return Ok(Err(ApiError::bad_request(rejected.to_string()))),
                };
                let name_changed = applied.previous_display_name != applied.member.display_name;
                let team_notice_target = if name_changed {
                    Some(
                        resolve_team_profile_owner_notification_target_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                        )
                        .await?,
                    )
                } else {
                    None
                };
                let mut detail = json!({
                    "old": applied.previous_display_name,
                    "new": applied.member.display_name,
                    "kind": "agent",
                });
                // B10-6: the helper's aliases moved with its name in this transaction; say how.
                if let Some(alias) = &applied.alias_sync {
                    detail["alias"] = alias.audit_detail();
                }
                if let Some(target) = &team_notice_target {
                    merge_owner_notice_audit_fields(&mut detail, target);
                }
                let audit_log_id = write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "member.renamed")
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("member", agent_member_id)
                        .via_token(via_token)
                        .with_schema("momo.member.renamed.v1", detail),
                )
                .await?;
                if let Some(target) = &team_notice_target {
                    record_team_profile_owner_notification_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        actor_member_id,
                        audit_log_id,
                        target,
                        &[TeamProfileChangedItem::DisplayName {
                            before: applied.previous_display_name,
                            after: applied.member.display_name.clone(),
                        }],
                    )
                    .await?;
                }
                Ok(Ok(SelfMemberResponse {
                    member: MemberDto {
                        id: applied.member.id.to_string(),
                        workspace_id: applied.member.workspace_id.to_string(),
                        kind: applied.member.kind.as_db_label().to_string(),
                        display_name: applied.member.display_name,
                        handle: applied.member.handle,
                    },
                }))
            })
        })
        .await;
    Ok(Json(settle_db("agents.rename", outcome)?))
}

/// `GET /v1/workspaces/{ws}/agents/{agent}/profile`.
pub async fn get_profile(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<AgentProfileResponse>, ApiError> {
    require_human(&principal, "human agent owner or workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;

    let profile = settle_db(
        "agents.get_profile",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !momo_messaging::members_visible_to_viewer_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    &[agent_member_id],
                )
                .await?
                .contains(&agent_member_id)
                {
                    return Ok(Err(ApiError::not_found("active agent not found")));
                }
                if let Err(rejection) = require_profile_editor_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                )
                .await?
                {
                    return Ok(Err(rejection));
                }
                Ok(Ok(load_agent_profile_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                )
                .await?))
            })
        })
        .await,
    )?;

    let profile = profile.ok_or_else(|| ApiError::not_found("agent profile not found"))?;
    Ok(Json(AgentProfileResponse {
        profile: profile_dto(&profile),
    }))
}

/// `PUT /v1/workspaces/{ws}/agents/{agent}/profile` — Swift
/// `AgentProfileRoutes.put` (:75-94).
///
/// Ordering, and every step of it earns its place:
///
/// 1. **Body validation before the transaction** (MOMO-362). All of it is pure —
///    lengths, the tool list, the closed-world `triggers` — so a malformed body
///    costs no connection.
/// 2. **Editor check, then the allow-list, then the write**, in one transaction.
/// 3. **`model_pref` is gated at write time** (ADR-0131 D2), and the sentence is
///    the create path's, from the same `allowed_agent_models` helper the run
///    gates use. Writing a preference is an explicit act, so a violation is a
///    visible 400 — while the *same* stored value later becoming unusable is
///    silently ignored at run time. That asymmetry is the decision (ADR-0134 D3),
///    not an inconsistency.
///
/// The upsert bumps `version`, which is what a hub UI reads as "edited N times"
/// and what `load_mention_candidates_in_tx` uses to tell "no profile" from "a
/// profile with empty instructions".
pub async fn put_profile(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<crate::auth::FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
    Json(request): Json<AgentProfileInput>,
) -> Result<Json<AgentProfileResponse>, ApiError> {
    require_human(&principal, "human agent owner or workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let spec = validated_profile(&request, &[])?;
    let model_source = request
        .model_source
        .as_deref()
        .map(parse_model_source)
        .transpose()?;
    let thread_reply_wake = request.thread_reply_wake;
    let model_only = request.model_only;
    // ADR-0200 증보 8 L10 (#6067): the agent's own reaction switch — one of three words or null
    // (follow the workspace). Taken only from a person's full app session; a value wider than the
    // workspace's is stored as sent and read narrowed (LA5), never refused for being wider.
    let agent_reactions = match request.agent_reactions.clone() {
        None => None,
        Some(value) => {
            if full_person_session.is_none() {
                return Err(ApiError::forbidden(
                    "agentReactions can only be changed from a person's app session",
                ));
            }
            match value.as_deref() {
                None => Some(None),
                Some(word) => match momo_settings::AgentReactionsMode::from_wire(word) {
                    Some(mode) => Some(Some(mode.as_wire())),
                    None => {
                        return Err(ApiError::bad_request(
                            "agentReactions must be one of off, status, free, or null",
                        ))
                    }
                },
            }
        }
    };
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let runner_models = state.shared_runner_allowed_models.clone();

    let profile = settle_db(
        "agents.put_profile",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_profile_editor_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                )
                .await?
                {
                    return Ok(Err(rejection));
                }
                let is_shared_runner =
                    momo_agent::is_shared_runner_profile_in_tx(conn, workspace_id, agent_member_id)
                        .await?;
                if is_shared_runner && !spec.enabled_tools.is_empty() {
                    return Ok(Err(ApiError::coded(
                        StatusCode::BAD_REQUEST,
                        crate::routes::shared_runner_profiles::CODE_TOOLS_FORBIDDEN,
                        "shared runner personal profiles do not allow tools or arbitrary code",
                    )));
                }
                let previous_profile =
                    load_agent_profile_in_tx(conn, workspace_id, agent_member_id).await?;
                let previous_agent_flags = if previous_profile.is_none() {
                    momo_db::sqlx::query_as::<_, (String, bool, Option<String>)>(
                        "SELECT model_source, thread_reply_wake, agent_reactions \
                           FROM agent WHERE workspace_id = $1 AND member_id = $2",
                    )
                    .bind(workspace_id)
                    .bind(agent_member_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)?
                    .map(|(src, wake, react)| (ModelSource::from_column(&src), wake, react))
                } else {
                    None
                };
                if let Some(model_pref) = spec.model_pref.as_deref() {
                    let Some(policy) =
                        load_agent_model_policy_in_tx(conn, workspace_id, agent_member_id).await?
                    else {
                        return Ok(Err(ApiError::not_found("agent profile target not found")));
                    };
                    let before = previous_profile.as_ref();
                    let before = before.and_then(|profile| profile.model_pref.as_deref());
                    if is_shared_runner {
                        if !momo_agent::shared_runner_model_is_allowed(
                            model_pref,
                            &runner_models,
                            &policy.settings,
                        ) {
                            return Ok(Err(ApiError::coded(
                                StatusCode::BAD_REQUEST,
                                crate::routes::shared_runner_profiles::CODE_MODEL_NOT_ALLOWED,
                                "model is not offered by the shared runner",
                            )));
                        }
                        momo_db::sqlx::query(
                            "UPDATE agent SET model = $3, updated_at = now() \
                              WHERE workspace_id = $1 AND member_id = $2",
                        )
                        .bind(workspace_id)
                        .bind(agent_member_id)
                        .bind(model_pref)
                        .execute(&mut *conn)
                        .await
                        .map_err(momo_db::DbError::from)?;
                    } else if !policy.may_hold(model_pref, before) {
                        return Ok(Err(spec_error(AgentSpecInvalid::ModelPrefNotAllowed)));
                    }
                }
                if let Some(source) = model_source {
                    if !set_agent_model_source_in_tx(conn, workspace_id, agent_member_id, source)
                        .await?
                    {
                        return Ok(Err(ApiError::not_found("agent profile target not found")));
                    }
                }
                if let Some(only) = model_only {
                    if !set_agent_model_only_in_tx(conn, workspace_id, agent_member_id, only)
                        .await?
                    {
                        return Ok(Err(ApiError::not_found("agent profile target not found")));
                    }
                }
                // ADR-0162 증보 5 W3 (#3851): the owner's 「끌 수 있다」 switch, by
                // the same editor check as everything else on this route.
                if let Some(enabled) = thread_reply_wake {
                    if !set_agent_thread_reply_wake_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        enabled,
                    )
                    .await?
                    {
                        return Ok(Err(ApiError::not_found("agent profile target not found")));
                    }
                }
                if let Some(value) = agent_reactions {
                    let updated = momo_db::sqlx::query(
                        "UPDATE agent SET agent_reactions = $3 \
                          WHERE workspace_id = $1 AND member_id = $2",
                    )
                    .bind(workspace_id)
                    .bind(agent_member_id)
                    .bind(value)
                    .execute(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)?;
                    if updated.rows_affected() == 0 {
                        return Ok(Err(ApiError::not_found("agent profile target not found")));
                    }
                }
                let Some(stored) = upsert_agent_profile_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    &spec,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found("agent profile target not found")));
                };
                let changed_items = diff_agent_profile_changes(
                    previous_profile.as_ref(),
                    previous_agent_flags.as_ref(),
                    &stored,
                );
                let team_notice_target = if !changed_items.is_empty() {
                    Some(
                        resolve_team_profile_owner_notification_target_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                        )
                        .await?,
                    )
                } else {
                    None
                };
                // Swift :247 — the action is derived from the version the write
                // returned, so an operator reading the audit log can tell the
                // first configuration from the tenth edit.
                let action = if stored.version == 1 {
                    "agent.profile.created"
                } else {
                    "agent.profile.updated"
                };
                let changed_keys: Vec<&'static str> = changed_items
                    .iter()
                    .map(TeamProfileChangedItem::audit_key)
                    .collect();
                let mut detail = json!({
                    "version": stored.version,
                    "enabled_tool_count": stored.enabled_tools.len(),
                    "has_model_pref": stored.model_pref.is_some(),
                    "has_effort_pref": stored.effort_pref.is_some(),
                    "model_source": stored.model_source.as_str(),
                    "mention_enabled": true,
                    "thread_reply_wake": stored.thread_reply_wake,
                    "model_only": stored.model_only,
                    "agent_reactions_changed": agent_reactions.is_some(),
                    "changed_fields": changed_keys,
                });
                if let Some(target) = &team_notice_target {
                    merge_owner_notice_audit_fields(&mut detail, target);
                }
                let audit_log_id = write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, action)
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("agent_profile", agent_member_id)
                        .via_token(via_token_id)
                        .with_schema("momo.agent_profile.updated.v1", detail),
                )
                .await?;
                if let Some(target) = &team_notice_target {
                    record_team_profile_owner_notification_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        actor_member_id,
                        audit_log_id,
                        target,
                        &changed_items,
                    )
                    .await?;
                }
                Ok(Ok(stored))
            })
        })
        .await,
    )?;

    Ok(Json(AgentProfileResponse {
        profile: profile_dto(&profile),
    }))
}

/// `PUT /v1/workspaces/{ws}/agents/{agent}/pause` — Swift
/// `AgentProfileRoutes.putPause` (:96-113).
///
/// **This is the write half of the flag B5.2 could only read.** The mention path
/// has respected `agent_profile.paused` since B5.2 — a mention of a paused agent
/// starts no run and answers with a visible Korean system line — but nothing
/// could set it, so the only way to stop an agent was to remove it from every
/// channel it was in.
///
/// Pause is workspace-wide and **visible**: silence would be indistinguishable
/// from a broken agent, which is why the mention path posts a line rather than
/// swallowing the turn. Removing the agent from a channel
/// (`DELETE …/channels/{ch}/members/{member}`) is the local, silent alternative;
/// the two exist because they say different things to the team.
pub async fn put_pause(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, agent)): Path<(String, String)>,
    Json(request): Json<AgentPauseInput>,
) -> Result<Json<AgentPauseResponse>, ApiError> {
    require_human(&principal, "human agent owner or workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let paused = request.paused;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let (profile, can_read_full_profile) = settle_db(
        "agents.put_pause",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(actor_qual) =
                    member_qualification_in_tx(conn, workspace_id, actor_member_id).await?
                else {
                    return Ok(Err(ApiError::forbidden("not an active workspace member")));
                };
                if !actor_qual.is_human
                    || !actor_qual.is_active
                    || !actor_qual.is_not_deleted
                    || actor_qual.role.is_none()
                {
                    return Ok(Err(ApiError::forbidden("not an active workspace member")));
                }
                let Some(locked) =
                    lock_team_agent_lifecycle_in_tx(conn, workspace_id, agent_member_id).await?
                else {
                    return Ok(Err(ApiError::not_found("active agent not found")));
                };

                // Classified Team agents share the exact R17 lifecycle state machine
                // with `POST .../rest` and `POST .../wake` (#7658): authorization is
                // checked before archived/higher-stop state, transferred former owners
                // cannot bypass, admin stop (`paused_by_admin`) and `member_suspended`
                // cannot be cleared by a non-admin co-owner, `team_agent_lifecycle`
                // stays synchronized, and admin actions notify the active co-owner.
                if locked.snapshot.classification_status == AgentClassificationStatus::Classified
                    && locked.snapshot.classification == Some(AgentClassification::Team)
                {
                    let action = if paused {
                        TeamAgentLifecycleAction::Rest
                    } else {
                        TeamAgentLifecycleAction::Wake
                    };
                    let decision = decide_team_agent_lifecycle(
                        &locked.snapshot,
                        actor_member_id,
                        Some(actor_qual),
                        action,
                    );
                    let can_read_full_profile =
                        load_agent_subject_any_status_in_tx(conn, workspace_id, agent_member_id)
                            .await?
                            .is_some_and(|subject| {
                                agent_editor_authorizes(&subject, actor_member_id, Some(actor_qual))
                            });
                    let (target_paused, set_admin_flag, notify_co_owner, notice_action) =
                        match decision {
                            TeamAgentLifecycleDecision::ApplyRest {
                                set_admin_stop,
                                notify_co_owner,
                            } => (
                                true,
                                set_admin_stop,
                                notify_co_owner,
                                OwnerNoticeAction::Paused,
                            ),
                            TeamAgentLifecycleDecision::ApplyWake { notify_co_owner } => {
                                (false, false, notify_co_owner, OwnerNoticeAction::Resumed)
                            }
                            TeamAgentLifecycleDecision::NoOp => {
                                if let Some(existing) =
                                    load_agent_profile_in_tx(conn, workspace_id, agent_member_id)
                                        .await?
                                {
                                    return Ok(Ok((existing, can_read_full_profile)));
                                }
                                let Some(mutation) = set_agent_paused_with_admin_flag_in_tx(
                                    conn,
                                    workspace_id,
                                    agent_member_id,
                                    actor_member_id,
                                    locked.snapshot.paused,
                                    locked.snapshot.paused_by_admin,
                                )
                                .await?
                                else {
                                    return Ok(Err(ApiError::not_found(
                                        "agent profile target not found",
                                    )));
                                };
                                return Ok(Ok((mutation.profile, can_read_full_profile)));
                            }
                            TeamAgentLifecycleDecision::RefusedArchived => {
                                return Ok(Err(ApiError::coded(
                                    StatusCode::CONFLICT,
                                    CODE_TEAM_AGENT_ARCHIVED,
                                    "team agent is archived; restore it first",
                                )));
                            }
                            TeamAgentLifecycleDecision::RefusedHigherStopActive => {
                                return Ok(Err(ApiError::coded(
                                    StatusCode::CONFLICT,
                                    CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE,
                                    "a higher-level stop is active on this team agent",
                                )));
                            }
                            TeamAgentLifecycleDecision::RefusedForbidden
                            | TeamAgentLifecycleDecision::RefusedNotTeam
                            | TeamAgentLifecycleDecision::RefusedClassificationPending
                            | TeamAgentLifecycleDecision::ApplyArchive { .. }
                            | TeamAgentLifecycleDecision::ApplyRestore { .. } => {
                                return Ok(Err(ApiError::forbidden(
                                    "workspace admin or active co-managing owner required",
                                )));
                            }
                        };
                    if !target_paused
                        && matches!(
                            is_hosted_agent_activated_in_tx(conn, workspace_id, agent_member_id)
                                .await?,
                            Some(false)
                        )
                    {
                        write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "hosted_agent.connection.resume_denied")
                                .by(actor_member_id)
                                .about(agent_member_id)
                                .target("agent_profile", agent_member_id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.hosted_agent.connection.resume_denied.v1",
                                    json!({ "code": HOSTED_CONNECTION_MANAGED_CODE }),
                                ),
                        )
                        .await?;
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            HOSTED_CONNECTION_MANAGED_CODE,
                        )));
                    }
                    let Some(mutation) = set_agent_paused_with_admin_flag_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        actor_member_id,
                        target_paused,
                        set_admin_flag,
                    )
                    .await?
                    else {
                        return Ok(Err(ApiError::not_found("agent profile target not found")));
                    };
                    sync_team_agent_rest_lifecycle_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        actor_member_id,
                        target_paused,
                    )
                    .await?;
                    let notice_target = if notify_co_owner {
                        Some(
                            resolve_team_agent_owner_notification_target_in_tx(
                                conn,
                                workspace_id,
                                agent_member_id,
                                actor_member_id,
                            )
                            .await?,
                        )
                    } else {
                        None
                    };
                    let mut detail = json!({
                        "paused": target_paused,
                        "paused_by_admin": mutation.profile.paused_by_admin,
                        "version": mutation.profile.version,
                    });
                    if let Some(extra) = notice_target
                        .as_ref()
                        .and_then(|target| target.audit_fields())
                    {
                        if let (Some(dst), Some(src)) = (detail.as_object_mut(), extra.as_object())
                        {
                            for (key, value) in src {
                                dst.insert(key.clone(), value.clone());
                            }
                        }
                    }
                    let audit_log_id = write_audit(
                        conn,
                        &AuditEntry::new(
                            workspace_id,
                            if target_paused {
                                "agent.profile.paused"
                            } else {
                                "agent.profile.resumed"
                            },
                        )
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("agent_profile", agent_member_id)
                        .via_token(via_token_id)
                        .with_schema("momo.agent_profile.pause.v1", detail),
                    )
                    .await?;
                    if let Some(target) = &notice_target {
                        record_team_agent_owner_notification_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                            notice_action,
                            audit_log_id,
                            target,
                        )
                        .await?;
                    }
                    return Ok(Ok((mutation.profile, can_read_full_profile)));
                }

                // Personal / Pending agents keep their existing active-only lookup.
                let Some(subject) =
                    load_agent_edit_subject_in_tx(conn, workspace_id, agent_member_id).await?
                else {
                    return Ok(Err(ApiError::not_found("active agent not found")));
                };
                let can_read_full_profile =
                    agent_editor_authorizes(&subject, actor_member_id, Some(actor_qual));

                let Some(current_pause) =
                    lock_agent_pause_state_in_tx(conn, workspace_id, agent_member_id).await?
                else {
                    return Ok(Err(ApiError::not_found("active agent not found")));
                };

                if subject.is_personal() {
                    let owner_role = match subject.owner_human_id {
                        Some(owner_id) => member_qualification_in_tx(conn, workspace_id, owner_id)
                            .await?
                            .and_then(|q| q.role),
                        None => None,
                    };
                    let decision = decide_personal_agent_pause(
                        &subject,
                        actor_member_id,
                        Some(actor_qual),
                        owner_role,
                        current_pause.paused,
                        current_pause.paused_by_admin,
                        paused,
                    );
                    let (target_paused, set_admin_flag, notify_owner) = match decision {
                        PersonalPauseDecision::ApplyOwnerPause => (true, false, false),
                        PersonalPauseDecision::ApplyOwnerResume => (false, false, false),
                        PersonalPauseDecision::ApplyAdminPause => (true, true, true),
                        PersonalPauseDecision::ApplyAdminLift => (false, false, false),
                        PersonalPauseDecision::NoOp => {
                            if let Some(existing) =
                                load_agent_profile_in_tx(conn, workspace_id, agent_member_id)
                                    .await?
                            {
                                return Ok(Ok((existing, can_read_full_profile)));
                            }
                            let Some(mutation) = set_agent_paused_with_admin_flag_in_tx(
                                conn,
                                workspace_id,
                                agent_member_id,
                                actor_member_id,
                                current_pause.paused,
                                current_pause.paused_by_admin,
                            )
                            .await?
                            else {
                                return Ok(Err(ApiError::not_found(
                                    "agent profile target not found",
                                )));
                            };
                            return Ok(Ok((mutation.profile, can_read_full_profile)));
                        }
                        PersonalPauseDecision::RefusedAdminPaused => {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                CODE_PERSONAL_AGENT_ADMIN_PAUSED,
                                "this personal agent was stopped by a workspace administrator",
                            )));
                        }
                        PersonalPauseDecision::RefusedHierarchy => {
                            return Ok(Err(ApiError::forbidden(
                                "cannot manage an equal or higher role",
                            )));
                        }
                        PersonalPauseDecision::RefusedForbidden => {
                            return Ok(Err(ApiError::forbidden("agent owner required")));
                        }
                    };
                    if !target_paused
                        && matches!(
                            is_hosted_agent_activated_in_tx(conn, workspace_id, agent_member_id)
                                .await?,
                            Some(false)
                        )
                    {
                        write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "hosted_agent.connection.resume_denied")
                                .by(actor_member_id)
                                .about(agent_member_id)
                                .target("agent_profile", agent_member_id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.hosted_agent.connection.resume_denied.v1",
                                    json!({ "code": HOSTED_CONNECTION_MANAGED_CODE }),
                                ),
                        )
                        .await?;
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            HOSTED_CONNECTION_MANAGED_CODE,
                        )));
                    }
                    let Some(mutation) = set_agent_paused_with_admin_flag_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        actor_member_id,
                        target_paused,
                        set_admin_flag,
                    )
                    .await?
                    else {
                        return Ok(Err(ApiError::not_found("agent profile target not found")));
                    };
                    if mutation.changed {
                        let notice_target = if notify_owner {
                            Some(
                                resolve_owner_notification_target_in_tx(
                                    conn,
                                    workspace_id,
                                    agent_member_id,
                                    actor_member_id,
                                )
                                .await?,
                            )
                        } else {
                            None
                        };
                        let mut detail = json!({
                            "paused": target_paused,
                            "paused_by_admin": mutation.profile.paused_by_admin,
                            "version": mutation.profile.version,
                        });
                        if let Some(extra) = notice_target
                            .as_ref()
                            .and_then(|target| target.audit_fields())
                        {
                            if let (Some(dst), Some(src)) =
                                (detail.as_object_mut(), extra.as_object())
                            {
                                for (key, value) in src {
                                    dst.insert(key.clone(), value.clone());
                                }
                            }
                        }
                        let audit_log_id = write_audit(
                            conn,
                            &AuditEntry::new(
                                workspace_id,
                                if target_paused {
                                    "agent.profile.paused"
                                } else {
                                    "agent.profile.resumed"
                                },
                            )
                            .by(actor_member_id)
                            .about(agent_member_id)
                            .target("agent_profile", agent_member_id)
                            .via_token(via_token_id)
                            .with_schema("momo.agent_profile.pause.v1", detail),
                        )
                        .await?;
                        if let Some(target) = &notice_target {
                            record_personal_agent_owner_notification_in_tx(
                                conn,
                                workspace_id,
                                agent_member_id,
                                actor_member_id,
                                OwnerNoticeAction::Paused,
                                audit_log_id,
                                target,
                            )
                            .await?;
                        }
                    }
                    return Ok(Ok((mutation.profile, can_read_full_profile)));
                }

                // Team / Pending agents preserve existing edit authorization.
                if !can_read_full_profile {
                    return Ok(Err(ApiError::forbidden(
                        "agent owner or workspace admin required",
                    )));
                }
                if !paused
                    && matches!(
                        is_hosted_agent_activated_in_tx(conn, workspace_id, agent_member_id)
                            .await?,
                        Some(false)
                    )
                {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "hosted_agent.connection.resume_denied")
                            .by(actor_member_id)
                            .about(agent_member_id)
                            .target("agent_profile", agent_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                "momo.hosted_agent.connection.resume_denied.v1",
                                json!({ "code": HOSTED_CONNECTION_MANAGED_CODE }),
                            ),
                    )
                    .await?;
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        HOSTED_CONNECTION_MANAGED_CODE,
                    )));
                }
                let Some(mutation) = set_agent_paused_with_admin_flag_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    paused,
                    false,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found("agent profile target not found")));
                };
                if mutation.changed {
                    write_audit(
                        conn,
                        &AuditEntry::new(
                            workspace_id,
                            if paused {
                                "agent.profile.paused"
                            } else {
                                "agent.profile.resumed"
                            },
                        )
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("agent_profile", agent_member_id)
                        .via_token(via_token_id)
                        .with_schema(
                            "momo.agent_profile.pause.v1",
                            json!({ "paused": paused, "version": mutation.profile.version }),
                        ),
                    )
                    .await?;
                }
                Ok(Ok((mutation.profile, can_read_full_profile)))
            })
        })
        .await,
    )?;

    Ok(Json(AgentPauseResponse {
        profile: pause_profile_dto(&profile, can_read_full_profile),
    }))
}

/// `GET /v1/workspaces/{ws}/agents/{agent}/allowed-models` — Swift
/// `AgentProfileRoutes.allowedModels` (:40-73).
///
/// The **only** read on the agent surface that any active workspace member may
/// make, and the widening is deliberate: this is the vocabulary of the composer's
/// model picker and of every `routing.model` a teammate may name. Gating it to
/// owners would leave everyone else guessing which values the send path accepts,
/// and a guess that is wrong is a 400 on a message someone meant to send.
///
/// What it must NOT become is a `workspace.settings` read. That JSON is an
/// extensible bag and may later hold keys not every member should see; this
/// answer is derived from it by the same `allowed_agent_models` helper the two
/// enforcement paths use, so the picker and the gate cannot disagree about a
/// model string.
///
/// SRV-B3 widened what that helper answers for a workspace that never
/// configured an allow-list — see its doc comment for the rule and why it is
/// fail-closed. The route is unchanged: it still asks the one helper, and still
/// carries nothing but the list.
pub async fn allowed_models(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<AllowedAgentModelsResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;
    let runner_models = state.shared_runner_allowed_models.clone();

    let models = settle_db(
        "agents.allowed_models",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, actor_member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden("not an active workspace member")));
                }
                // ADR-0229 D1-6 · R12 (#7424): apply the shared reader verdict before any subject
                // lookup so a hidden agent returns the same 404 as an absent id.
                if !momo_messaging::members_visible_to_viewer_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    &[agent_member_id],
                )
                .await?
                .contains(&agent_member_id)
                {
                    return Ok(Err(ApiError::not_found("agent profile target not found")));
                }
                let Some(subject) =
                    load_agent_edit_subject_in_tx(conn, workspace_id, agent_member_id).await?
                else {
                    return Ok(Err(ApiError::not_found("agent profile target not found")));
                };
                // #6651 (ADR-0229 R04): a personal agent's model setting is
                // readable by its owner only (non-owner admin & teammate refused).
                if subject.is_personal() {
                    let qual =
                        member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
                    if !agent_editor_authorizes(&subject, actor_member_id, qual) {
                        return Ok(Err(ApiError::forbidden("agent owner required")));
                    }
                }
                let Some(policy) =
                    load_agent_model_policy_in_tx(conn, workspace_id, agent_member_id).await?
                else {
                    return Ok(Err(ApiError::not_found("agent profile target not found")));
                };
                if momo_agent::is_shared_runner_profile_in_tx(conn, workspace_id, agent_member_id)
                    .await?
                {
                    return Ok(Ok(momo_agent::shared_runner_allowed_models(
                        &runner_models,
                        &policy.settings,
                    )));
                }
                Ok(Ok(policy.allowed()))
            })
        })
        .await,
    )?;

    // Sorted so the wire result is deterministic; the gates compare membership,
    // not order, so this changes nothing they enforce (Swift :65-73).
    let mut allowed_agent_models = models;
    allowed_agent_models.sort();
    Ok(Json(AllowedAgentModelsResponse {
        allowed_agent_models,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_agent::AgentSpecInvalid;

    /// Every refusal keeps the Swift sentence, because a client that already
    /// renders the Swift server's errors must not have to learn a second
    /// vocabulary for the same rule.
    #[test]
    fn spec_errors_keep_their_own_sentence_and_are_all_400() {
        for (invalid, expected) in [
            (
                AgentSpecInvalid::Model,
                "model must contain 1...200 characters",
            ),
            (
                AgentSpecInvalid::ModelPrefNotAllowed,
                "modelPref is not in workspace.settings.allowed_agent_models",
            ),
            (
                AgentSpecInvalid::CredentialShaped("config.apiKey".into()),
                "credential-shaped field is forbidden at config.apiKey",
            ),
        ] {
            let error = spec_error(invalid);
            assert_eq!(error.status, StatusCode::BAD_REQUEST);
            assert_eq!(error.message, expected);
        }
    }

    /// The create body is closed-world: an unknown key is a 400, so a caller
    /// cannot slip an unrecognised field past the credential walk by inventing a
    /// name for it.
    #[test]
    fn an_unknown_create_field_is_refused_by_the_decoder() {
        let body = json!({
            "displayName": "hermes", "handle": "hermes", "model": "hermes-agent",
            "baseUrl": "https://gw.example/v1", "bearer": "sk-live-oops"
        });
        assert!(
            serde_json::from_value::<CreateAgentRequest>(body).is_err(),
            "deny_unknown_fields must refuse a smuggled credential field"
        );
    }

    /// …and the accepted `config` is then walked, so the credential policy does
    /// not depend on the field name being unknown.
    ///
    /// The body is spelled the way the Swift client spells it (camelCase), which
    /// is also what pins the wire contract: a `rename_all` regression here would
    /// make every real request 400 with "unknown field `displayName`".
    #[test]
    fn a_credential_inside_config_is_refused_by_the_walk() {
        let request: CreateAgentRequest = serde_json::from_value(json!({
            "displayName": "hermes", "handle": "hermes", "model": "hermes-agent",
            "baseUrl": "https://gw.example/v1",
            "config": {"nested": {"api_key": "sk-live-oops"}}
        }))
        .expect("a well-shaped body");
        let error = validated_config(request.config.as_ref()).expect_err("credential-shaped");
        assert!(
            matches!(error, AgentSpecInvalid::CredentialShaped(_)),
            "{error}"
        );
    }

    /// The pause body is one key and closed-world: a request that also carried
    /// `instructions` must not half-apply, and `{"paused": "true"}` is a typo
    /// worth a 400 rather than a truthy string.
    #[test]
    fn the_pause_request_is_one_boolean_and_nothing_else() {
        let parsed: AgentPauseInput =
            serde_json::from_value(json!({"paused": true})).expect("paused");
        assert!(parsed.paused);
        for bad in [
            json!({}),
            json!({"paused": "true"}),
            json!({"paused": true, "instructions": "…"}),
        ] {
            assert!(
                serde_json::from_value::<AgentPauseInput>(bad.clone()).is_err(),
                "{bad} must be refused"
            );
        }
    }

    /// The picker's answer carries the model list and **nothing else** — no
    /// workspace settings, no agent metadata — under the camelCase key the Swift
    /// client reads.
    #[test]
    fn the_allowed_models_answer_is_a_bare_sorted_list() {
        let json = serde_json::to_value(AllowedAgentModelsResponse {
            allowed_agent_models: vec!["hermes-agent".into(), "hermes-fast".into()],
        })
        .expect("serialize");
        assert_eq!(
            json,
            json!({"allowedAgentModels": ["hermes-agent", "hermes-fast"]}),
            "one key, camelCase, and no settings bag: {json}"
        );
    }

    /// A profile edit is judged by the same validator the create form uses, so
    /// the two cannot drift into accepting different profiles.
    #[test]
    fn a_profile_edit_is_validated_exactly_like_a_created_one() {
        let unusable = AgentProfileInput {
            instructions: "be terse".into(),
            model_pref: Some("hermes-fast".into()),
            effort_pref: Some("max".into()),
            enabled_tools: Some(vec![]),
            triggers: None,
            model_source: None,
            thread_reply_wake: None,
            agent_reactions: None,
            model_only: None,
        };
        let error = validated_profile(&unusable, &[]).expect_err("hermes-fast cannot do max");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert_eq!(
            error.message,
            "effortPref 'max' is not supported by modelPref 'hermes-fast'"
        );
    }

    /// A profile is optional on create, and its defaults must be the ones the
    /// mention trigger depends on (`triggers.mention = true`).
    #[test]
    fn an_initial_profile_defaults_to_a_mention_trigger() {
        let input = AgentProfileInput {
            instructions: "be terse".into(),
            model_pref: None,
            effort_pref: None,
            enabled_tools: Some(vec![]),
            triggers: None,
            model_source: None,
            thread_reply_wake: None,
            agent_reactions: None,
            model_only: None,
        };
        let spec = validated_profile(&input, &[]).expect("valid");
        assert_eq!(spec.triggers, json!({"mention": true}));
        assert_eq!(spec.instructions, "be terse");
    }

    /// GC-8 (#2949): a created agent starts with `card_suggest` on unless its
    /// creator said otherwise, and an explicit list — `[]` included — is the
    /// operator's switch. A PUT that omits the key does **not** re-apply the
    /// default, so an operator's 「끔」 survives an instructions-only edit.
    #[test]
    fn a_created_profile_defaults_card_suggest_on_and_an_explicit_list_turns_it_off() {
        let card = vec![momo_agent::tools::CARD_SUGGEST.to_string()];
        // No profile in the body: a row is still written, carrying the default.
        let bare = create_profile(None).expect("default profile");
        assert_eq!(bare.enabled_tools, card);
        assert_eq!(bare.instructions, "");
        assert_eq!(bare.triggers, json!({"mention": true}));
        // The web form's shape: instructions only.
        let form: AgentProfileInput =
            serde_json::from_value(json!({"instructions": "be terse"})).expect("form body");
        assert_eq!(
            create_profile(Some(&form)).expect("form").enabled_tools,
            card
        );
        // The operator's switch.
        let off: AgentProfileInput =
            serde_json::from_value(json!({"instructions": "x", "enabledTools": []}))
                .expect("off body");
        assert!(create_profile(Some(&off))
            .expect("off")
            .enabled_tools
            .is_empty());
        // A PUT that omits the key means `[]`, not the default.
        assert!(validated_profile(&form, &[])
            .expect("put")
            .enabled_tools
            .is_empty());
    }

    #[test]
    fn requested_classification_defaults_to_team_and_rejects_unknown_values() {
        assert_eq!(
            parse_requested_classification(None).expect("default"),
            AgentClassification::Team
        );
        assert_eq!(
            parse_requested_classification(Some("personal")).expect("personal"),
            AgentClassification::Personal
        );
        assert_eq!(
            parse_requested_classification(Some("team")).expect("team"),
            AgentClassification::Team
        );
        for bad in ["pending", "owner_only", "workspace", ""] {
            let err = parse_requested_classification(Some(bad)).expect_err("must reject");
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{bad}");
        }
    }

    #[test]
    fn create_agent_authorization_requires_admin_403_for_any_classification_and_refuses_admin_personal_400(
    ) {
        let admin = Uuid::from_u128(1);
        let member = Uuid::from_u128(2);
        let guest = Uuid::from_u128(3);

        // Non-admin callers (member, guest, non-member) always get the existing
        // 403 regardless of requested classification (omitted/team/personal).
        for (role, actor) in [
            (Some(WorkspaceRole::Member), member),
            (Some(WorkspaceRole::Guest), guest),
            (None, member),
        ] {
            for raw in [None, Some("team"), Some("personal")] {
                let class = parse_requested_classification(raw).expect("valid closed token");
                let err = authorize_create_request(role, actor, class, None)
                    .expect_err("non-admin must be refused");
                assert_eq!(err.status, StatusCode::FORBIDDEN, "{role:?} {raw:?}");
                assert_eq!(err.code, None, "{role:?} {raw:?}");
                assert_eq!(err.message, "workspace admin required", "{role:?} {raw:?}");
            }
        }

        // Admin requesting `personal` on this workspace-scoped server-agent route
        // gets a closed-code 400 (both self and proxy ownerHumanId).
        for role in [WorkspaceRole::Owner, WorkspaceRole::Admin] {
            for target_owner in [None, Some(admin), Some(member)] {
                let err = authorize_create_request(
                    Some(role),
                    admin,
                    AgentClassification::Personal,
                    target_owner,
                )
                .expect_err("server agent route refuses personal");
                assert_eq!(err.status, StatusCode::BAD_REQUEST, "{role:?}");
                assert_eq!(
                    err.code,
                    Some(CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY),
                    "{role:?}"
                );
            }
        }

        // Admin requesting `team` (explicit or omitted default) succeeds.
        let plan_default = authorize_create_request(
            Some(WorkspaceRole::Admin),
            admin,
            parse_requested_classification(None).expect("default"),
            None,
        )
        .expect("admin default team");
        assert_eq!(plan_default.owner_human_id, admin);
        assert_eq!(
            plan_default.metadata.classification,
            AgentClassification::Team
        );
        assert_eq!(plan_default.metadata.co_managing_owner_id, Some(admin));

        let plan_explicit = authorize_create_request(
            Some(WorkspaceRole::Owner),
            admin,
            parse_requested_classification(Some("team")).expect("team"),
            Some(member),
        )
        .expect("owner explicit team");
        assert_eq!(plan_explicit.owner_human_id, member);
        assert_eq!(
            plan_explicit.metadata.classification,
            AgentClassification::Team
        );
        assert_eq!(plan_explicit.metadata.co_managing_owner_id, Some(member));
    }

    #[test]
    fn pause_profile_dto_redacts_owner_only_fields_for_non_editor_and_preserves_for_editor() {
        let profile = AgentProfile {
            agent_member_id: Uuid::from_u128(10),
            workspace_id: Uuid::from_u128(20),
            instructions: "owner-only secret prompt".to_string(),
            model_pref: Some("claude-sonnet-secret".to_string()),
            effort_pref: Some("high".to_string()),
            enabled_tools: vec!["web_search".to_string()],
            triggers: json!({ "mention": true }),
            paused: true,
            paused_by_admin: true,
            version: 7,
            updated_by: Uuid::from_u128(30),
            updated_at_ms: 1_700_000_000_000,
            model_source: ModelSource::Agent,
            thread_reply_wake: false,
            agent_reactions: Some("free".to_string()),
            model_only: true,
        };

        let non_editor = serde_json::to_value(AgentPauseResponse {
            profile: pause_profile_dto(&profile, false),
        })
        .expect("serialize redacted pause response");
        let redacted_text = non_editor.to_string();
        assert!(!redacted_text.contains("owner-only secret prompt"));
        assert!(!redacted_text.contains("claude-sonnet-secret"));
        let p = non_editor["profile"].as_object().expect("profile object");
        assert_eq!(p.get("paused"), Some(&json!(true)));
        assert_eq!(p.get("pausedByAdmin"), Some(&json!(true)));
        assert_eq!(p.get("version"), Some(&json!(7)));
        for forbidden_key in [
            "instructions",
            "modelPref",
            "effortPref",
            "enabledTools",
            "triggers",
            "modelSource",
            "threadReplyWake",
            "agentReactions",
            "modelOnly",
            "updatedBy",
            "updatedAtMs",
        ] {
            assert!(
                !p.contains_key(forbidden_key),
                "non-editor pause response must omit {forbidden_key}: {non_editor}"
            );
        }

        let editor = serde_json::to_value(AgentPauseResponse {
            profile: pause_profile_dto(&profile, true),
        })
        .expect("serialize full pause response");
        assert_eq!(
            editor["profile"]["instructions"],
            json!("owner-only secret prompt")
        );
        assert_eq!(
            editor["profile"]["modelPref"],
            json!("claude-sonnet-secret")
        );
        assert_eq!(editor["profile"]["effortPref"], json!("high"));
        assert_eq!(editor["profile"]["enabledTools"], json!(["web_search"]));
        assert_eq!(editor["profile"]["modelSource"], json!("agent"));
        assert_eq!(editor["profile"]["paused"], json!(true));
        assert_eq!(editor["profile"]["pausedByAdmin"], json!(true));
    }

    #[test]
    fn diff_agent_profile_changes_detects_each_facet_and_returns_empty_on_noop() {
        let base = AgentProfile {
            agent_member_id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            instructions: "초기 지시".into(),
            model_pref: Some("model-a".into()),
            effort_pref: Some("medium".into()),
            enabled_tools: vec!["search".into(), "read".into()],
            triggers: json!({ "mention": true }),
            paused: false,
            paused_by_admin: false,
            version: 1,
            updated_by: Uuid::from_u128(3),
            updated_at_ms: 1_700_000_000_000,
            model_source: ModelSource::Agent,
            thread_reply_wake: true,
            agent_reactions: None,
            model_only: false,
        };

        // Identical (including reordered tools) -> empty diff (0 notifications).
        let mut reordered = base.clone();
        reordered.enabled_tools = vec!["read".into(), "search".into()];
        assert!(diff_agent_profile_changes(Some(&base), None, &reordered).is_empty());

        // Changing instructions + model + model_source + reactions detects every facet.
        let mut edited = base.clone();
        edited.instructions = "새 지시".into();
        edited.model_pref = Some("model-b".into());
        edited.model_source = ModelSource::InstanceDefault;
        edited.agent_reactions = Some("status".into());
        assert_eq!(
            diff_agent_profile_changes(Some(&base), None, &edited),
            vec![
                TeamProfileChangedItem::Instructions,
                TeamProfileChangedItem::Model,
                TeamProfileChangedItem::Connection,
                TeamProfileChangedItem::Reactions,
            ]
        );
    }
}
