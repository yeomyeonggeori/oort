//! The workspace channel list (B4).
//!
//!   `GET /v1/workspaces/{ws}/channels[?limit=&include_archived=]`
//!
//! Ports Swift `ChannelRoutes.list` (`ChannelRoutes.swift:41-73`). This is the
//! **first call a signed-in client makes after login** — `useChannels`
//! (`clients/web/src/features/workspace/useWorkspace.ts:85-98`) feeds the whole
//! sidebar from it, and without it the web client lands in a workspace with no
//! way into a conversation. That is why it is in this batch and channel
//! *creation* is not: the read is on the dogfooding path, the write is not.
//!
//! Two boundaries this module keeps:
//!   * **membership is the query, not a filter applied afterwards.** The SQL
//!     (`momo_messaging::list_workspace_channels`) inner-joins the caller's live
//!     `membership`, so there is no branch here that could return a channel the
//!     caller has left. The workspace-role check in front of it is Swift's 403
//!     for someone who is not in the workspace at all.
//!   * **`muted` is the caller's own preference** (`notification_pref`,
//!     ADR-0124), not a channel attribute. It travels per row because the
//!     sidebar draws it per row; it must never be read as "this channel is
//!     muted for everyone".
//!
//! **B4.1** adds the two writes beside the read:
//!   * `POST /v1/workspaces/{ws}/channels` — the D-7 gap. Until it existed a
//!     dogfooding workspace could never grow past its seeded channels, which is
//!     the point at which internal use stops being use.
//!   * `PUT …/channels/{ch}/notification-pref` — the write half of the `muted`
//!     flag every row above already reports. A read-only `muted` is a setting
//!     that can be shown and never changed. It also takes an optional end
//!     (`mutedUntilMs`, ADR-0206 D12), which the same rows report back — only
//!     while that timed mute is in progress.
//!
//! **B5.3a** adds the membership pair, and it is the hinge of agent onboarding
//! rather than a CRUD convenience:
//!   * `POST …/channels/{ch}/members` — an agent created by `POST …/agents` is a
//!     workspace member with no room to speak in; this is what makes an
//!     `@handle` resolve to a run instead of an audited
//!     `agent_not_channel_member` no-op.
//!   * `DELETE …/channels/{ch}/members/{member}` — the local, silent counterpart
//!     to the workspace-wide `pause` switch.

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::{Extension, Json};
use chrono::SecondsFormat;
use momo_agent::{
    downgrade_channel_read_grant_in_tx, insert_direct_add_channel_read_grant_in_tx,
    judge_channel_read_grant_manager_access, judge_channel_read_grant_revoke_access,
    judge_direct_add_grant_authority, judge_tier_downgrade, load_agent_current_owner_in_tx,
    load_channel_read_grant_state_in_tx, lock_live_channel_read_grant_in_tx,
    revoke_channel_read_grant_in_tx, AgentChannelReadGrant, AgentClassification,
    AgentClassificationStatus, ChannelReadGrantAccessVerdict, ChannelReadGrantChannelKind,
    ChannelReadGrantRevokeAuthority, ChannelReadTier, ChannelReadTierTransition,
    RegistrationCallerRole, AUDIT_CHANNEL_READ_GRANT_APPROVED,
    AUDIT_CHANNEL_READ_GRANT_APPROVED_SCHEMA, AUDIT_CHANNEL_READ_GRANT_DOWNGRADED,
    AUDIT_CHANNEL_READ_GRANT_DOWNGRADED_SCHEMA, AUDIT_CHANNEL_READ_GRANT_REVOKED,
    AUDIT_CHANNEL_READ_GRANT_REVOKED_SCHEMA, CODE_CHANNEL_ACCESS_LAYER_DISABLED,
    CODE_CHANNEL_ARCHIVED, CODE_CLASSIFICATION_PENDING, CODE_PERSONAL_AGENT_DIRECT_GRANT_FORBIDDEN,
    CODE_READ_GRANT_ALREADY_EXISTS, CODE_READ_TIER_UPGRADE_NOT_ALLOWED,
};
use momo_auth::{lock_live_hosted_connection_in_tx, Principal, PrincipalKind};
use momo_db::sqlx::{self, Row};
use momo_messaging::{
    active_expression_name_in_tx, active_workspace_role, add_channel_member_in_tx,
    archive_channel_in_tx, channel_icon_audit_detail, channel_summary_in_tx,
    check_channel_default_change_in_tx, clamp_browse_limit, clamp_channel_list_limit,
    create_channel_detailed_in_tx, db_now_in_tx, is_channel_name_conflict, judge_browse_person,
    list_browsable_channels_in_tx, list_workspace_channels_within,
    lock_channel_archive_target_in_tx, lock_channel_edit_target_in_tx, normalize_channel_kind,
    normalize_channel_name, normalize_channel_topic, normalize_membership_role,
    parse_channel_icon_json, remove_channel_member_in_tx, rename_channel_in_tx,
    self_join_channel_in_tx, set_channel_browse_listed_in_tx, set_channel_default_in_tx,
    set_channel_icon_in_tx, set_notification_pref_in_tx, unarchive_channel_in_tx,
    validate_channel_mute, ActiveHuddleSummary, BrowsableChannel, BrowseAfter, BrowseListedChange,
    BrowsePersonRefusal, ChannelArchiveLockOutcome, ChannelArchiveOutcome, ChannelCreateOutcome,
    ChannelIcon, ChannelIconChange, ChannelMembership, ChannelMute, ChannelRenameOutcome,
    ChannelRestriction, ChannelSummary, ChannelUnarchiveOutcome, CreatedChannel,
    DefaultChannelCheck, MutedUntilInvalid, NewChannel, SelfJoin,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dev_credential::DevCredential;
use crate::dto::{
    ActiveHuddleDto, AddChannelMemberRequest, BrowseChannelDto, BrowseChannelsQuery,
    BrowseChannelsResponse, ChannelDto, ChannelIconDto, ChannelJoinResponse, ChannelMembershipDto,
    ChannelMembershipResponse, ChannelReadGrantDto, ChannelReadGrantResponse, CreateChannelRequest,
    CreateChannelResponse, DowngradeChannelReadGrantRequest, DowngradeChannelReadGrantResponse,
    NotificationPrefResponse, RevokeChannelReadGrantResponse, UpdateChannelResponse,
    UpdateNotificationPrefRequest, WorkspaceChannelsResponse,
};
use crate::error::ApiError;
use crate::routes::hosted_seat_approval::{self, Seat, SeatApproval, Seating};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, once_more_if_deadlocked, path_uuid, require_human,
    settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

/// `GET …/channels` query string. Parsed leniently like `HistoryQuery`: a
/// garbage `limit` falls back to the default rather than 400-ing, matching
/// Swift's `Int($0) ?? 200`.
#[derive(Debug, Deserialize)]
pub struct ChannelListQuery {
    #[serde(default)]
    pub limit: Option<String>,
    /// Swift accepts both spellings (`ChannelRoutes.swift:45-46`).
    #[serde(default)]
    pub include_archived: Option<String>,
    #[serde(default, rename = "includeArchived")]
    pub include_archived_camel: Option<String>,
}

impl ChannelListQuery {
    fn limit(&self) -> i64 {
        clamp_channel_list_limit(self.limit.as_deref().and_then(|raw| raw.parse().ok()))
    }

    /// Swift compares against the literal `"true"` and nothing else, so `1`/`yes`
    /// are NOT archived-inclusive here either — a client that means it says so.
    fn include_archived(&self) -> bool {
        self.include_archived.as_deref() == Some("true")
            || self.include_archived_camel.as_deref() == Some("true")
    }
}

fn channel_icon_dto(icon: &ChannelIcon) -> ChannelIconDto {
    match icon {
        ChannelIcon::Emoji { value } => ChannelIconDto::Emoji {
            value: value.clone(),
        },
        ChannelIcon::Icon { name, tone } => ChannelIconDto::Icon {
            name: name.clone(),
            tone: tone.as_str().to_string(),
        },
        ChannelIcon::Expression { id } => ChannelIconDto::Expression { id: id.to_string() },
    }
}

fn channel_dto(channel: &ChannelSummary) -> ChannelDto {
    ChannelDto {
        id: channel.id.to_string(),
        workspace_id: channel.workspace_id.to_string(),
        kind: channel.kind.as_db_label().to_string(),
        name: channel.name.clone(),
        topic: channel.topic.clone(),
        dm_key: channel.dm_key.clone(),
        is_group: Some(channel.is_group),
        // Swift emits `[]` for a non-DM rather than omitting the key; the client
        // reads `memberIds ?? []` either way, and an empty array is the honest
        // rendering of "this projection does not carry a roster".
        member_ids: Some(
            channel
                .member_ids
                .iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>(),
        ),
        created_by: channel.created_by.map(|id| id.to_string()),
        archived_at_ms: channel.archived_at_ms,
        browse_listed: channel.browse_listed,
        is_default: channel.is_default,
        muted: channel.muted,
        muted_until_ms: channel.muted_until_ms,
        active_huddle: Some(channel.active_huddle.as_ref().map(active_huddle_dto)),
        icon: channel.icon.as_ref().map(channel_icon_dto),
    }
}

fn active_huddle_dto(huddle: &ActiveHuddleSummary) -> ActiveHuddleDto {
    ActiveHuddleDto {
        huddle_id: huddle.huddle_id.to_string(),
        started_at: huddle
            .started_at
            .to_rfc3339_opts(SecondsFormat::Millis, true),
        participant_count: huddle.participant_count,
        member_ids: huddle.member_ids.iter().map(|id| id.to_string()).collect(),
    }
}

pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<ChannelListQuery>,
    // ADR-0216 (#4660): present only for a developer token, and only able to narrow.
    dev_credential: Option<Extension<DevCredential>>,
) -> Result<Json<WorkspaceChannelsResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let limit = query.limit();
    let include_archived = query.include_archived();
    // ADR-0216 D4 · R11 — a developer token's channel restriction, owned so the
    // transaction can carry it. `None` (a person's session, or a token with no
    // restriction) is the unchanged list.
    let connection = dev_credential.is_some();
    let restricted_to: Option<Vec<Uuid>> =
        dev_credential.and_then(|Extension(credential)| credential.channel_ids);

    let outcome: DbRejectable<Vec<ChannelSummary>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, principal.member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                }
                // The restriction rides the statement beside its membership join, so the
                // list is the token's channels ∩ today's memberships and `limit` counts
                // only what the caller may see (a channel outside it is simply absent —
                // the list never says it exists).
                let channels = list_workspace_channels_within(
                    conn,
                    workspace_id,
                    principal.member_id,
                    include_archived,
                    limit,
                    ChannelRestriction::from_channel_ids(restricted_to.as_deref()),
                )
                .await?;
                Ok(Ok(channels))
            })
        })
        .await;

    let mut channels = settle_db("channels.list", outcome)?;
    if connection {
        // A tool reads it: a topic says that an invite is there and not which (ADR-0243 D12).
        for channel in &mut channels {
            channel.topic = momo_messaging::invite_link::mask_body(channel.topic.take());
        }
    }
    Ok(Json(WorkspaceChannelsResponse {
        channels: channels.iter().map(channel_dto).collect(),
    }))
}

fn membership_dto(membership: &ChannelMembership) -> ChannelMembershipDto {
    ChannelMembershipDto {
        id: membership.id.to_string(),
        workspace_id: membership.workspace_id.to_string(),
        channel_id: membership.channel_id.to_string(),
        member_id: membership.member_id.to_string(),
        role: membership.role.clone(),
        joined_at_ms: membership.joined_at_ms,
        left_at_ms: membership.left_at_ms,
    }
}

/// `POST /v1/workspaces/{ws}/channels` — create a public/private channel
/// (Swift `ChannelRoutes.create`, :76-166).
///
/// Three refusals, in this order, and the order is the contract:
///   1. **400** on a malformed spec, *before* any DB access. The name rules are
///      the client's own (`CreateChannelInput` normalises first,
///      `lib/api.ts:736-742`), so a 400 here means the two disagreed.
///   2. **403** unless the caller is a workspace owner/admin. Channel creation is
///      workspace authority (ADR-0128), not channel authority — a member who can
///      post everywhere still cannot mint a room.
///   3. **409** when a live non-DM channel already carries the same folded name
///      (ADR-0225 D3 · D6, plain 409) or when the folded name is the locked
///      `general` channel (ADR-0225 D10, 409 `general_channel_locked`, so
///      archiving `general` never frees the name for another channel). A
///      per-workspace advisory lock plus `channel_name_uniq` ensure two
///      concurrent creates cannot both win.
pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateChannelRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let spec = NewChannel {
        kind: normalize_channel_kind(&request.kind)
            .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?,
        name: normalize_channel_name(&request.name)
            .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?,
        topic: normalize_channel_topic(request.topic.as_deref())
            .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?,
        created_by: principal.member_id,
    };

    // Authorization and the write share one transaction (Swift parity in effect
    // even though Swift takes two): an admin demoted mid-flight cannot still
    // create the channel their check passed for.
    let outcome: DbRejectable<CreatedChannel> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(role) =
                    active_workspace_role(conn, workspace_id, principal.member_id).await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                if !role.is_admin() {
                    return Ok(Err(ApiError::forbidden(
                        "workspace owner or admin role required",
                    )));
                }
                match create_channel_detailed_in_tx(conn, workspace_id, &spec).await? {
                    ChannelCreateOutcome::Created(created) => Ok(Ok(*created)),
                    ChannelCreateOutcome::NameTaken => Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "channel name already exists",
                    ))),
                    ChannelCreateOutcome::GeneralLocked => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "general_channel_locked",
                        "the general channel cannot be renamed or taken as a name",
                    ))),
                }
            })
        })
        .await;

    // Defense in depth: if two requests race at the DB unique index, map 23505 to 409.
    let outcome = match outcome {
        Err(error) if is_channel_name_conflict(&error) => Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "channel name already exists",
        ))),
        other => other,
    };
    let created = settle_db("channels.create", outcome)?;
    Ok((
        StatusCode::CREATED,
        Json(CreateChannelResponse {
            channel: channel_dto(&created.channel),
            creator_membership: membership_dto(&created.creator_membership),
        }),
    ))
}

/// The fields `PATCH …/channels/{ch}` knows. A body is a partial update: only
/// the keys present change, an unknown key is a 400 (never silently ignored),
/// and a body with no known key is a 400. A later piece adds its key to
/// [`KNOWN_CHANNEL_PATCH_FIELDS`], to [`ChannelPatch`] and to the transaction in
/// [`update`] — judged before the first write, applied after.
const KNOWN_CHANNEL_PATCH_FIELDS: &[&str] = &["name", "browseListed", "isDefault", "icon"];

/// Single 400 error message for every invalid `icon` value (including unknown,
/// cross-workspace, hidden, or deleted team expression ids — byte-for-byte
/// identical across all four expression refusals, ADR-0225 I1).
const CHANNEL_ICON_INVALID: &str = "invalid channel icon";

#[derive(Debug)]
struct ChannelPatch {
    /// Already folded and judged by the same function the create route uses.
    name: Option<String>,
    /// ADR-0224 D2 — shown in channel browse or not.
    browse_listed: Option<bool>,
    /// ADR-0224 D6 — a person joining by invite lands in this channel.
    is_default: Option<bool>,
    /// ADR-0225 증보 I1·I2 — `None` = omit/leave unchanged, `Some(None)` = clear
    /// to default marker (`null`), `Some(Some(icon))` = validated closed icon.
    icon: Option<Option<ChannelIcon>>,
}

fn parse_channel_patch(body: &serde_json::Value) -> Result<ChannelPatch, ApiError> {
    let Some(object) = body.as_object() else {
        return Err(ApiError::bad_request("request body must be a JSON object"));
    };
    // The key is the caller's own text: it is not sent back (the repo's other
    // unknown-field refusals name no key either).
    if object
        .keys()
        .any(|key| !KNOWN_CHANNEL_PATCH_FIELDS.contains(&key.as_str()))
    {
        return Err(ApiError::bad_request("unknown channel field"));
    }
    let mut patch = ChannelPatch {
        name: None,
        browse_listed: None,
        is_default: None,
        icon: None,
    };
    if let Some(raw) = object.get("name") {
        let raw = raw
            .as_str()
            .ok_or_else(|| ApiError::bad_request("channel name must be a string"))?;
        patch.name = Some(
            normalize_channel_name(raw)
                .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?,
        );
    }
    if let Some(raw) = object.get("browseListed") {
        patch.browse_listed = Some(
            raw.as_bool()
                .ok_or_else(|| ApiError::bad_request("browseListed must be a boolean"))?,
        );
    }
    if let Some(raw) = object.get("isDefault") {
        patch.is_default = Some(
            raw.as_bool()
                .ok_or_else(|| ApiError::bad_request("isDefault must be a boolean"))?,
        );
    }
    if let Some(raw) = object.get("icon") {
        patch.icon = Some(if raw.is_null() {
            None
        } else {
            Some(
                parse_channel_icon_json(raw)
                    .map_err(|_| ApiError::bad_request(CHANNEL_ICON_INVALID))?,
            )
        });
    }
    if patch.name.is_none()
        && patch.browse_listed.is_none()
        && patch.is_default.is_none()
        && patch.icon.is_none()
    {
        return Err(ApiError::bad_request("no channel field to update"));
    }
    Ok(patch)
}

/// The one 404 of the channel PATCH: unknown id, another workspace's, outside the
/// target condition, and a DM or archived channel for `name` — byte for byte.
const CHANNEL_EDIT_NOT_FOUND: &str = "channel not found";

/// `PATCH /v1/workspaces/{ws}/channels/{ch}` — rename a public or private
/// channel (ADR-0225 D10) and/or switch whether a public channel is shown in
/// channel browse (ADR-0224 D2, `browseListed`). Human only (`require_human`,
/// and the route is on no agent / developer-token / narrow-token table),
/// workspace owner or admin only (ADR-0128).
///
/// **One target condition** ([`lock_channel_edit_target_in_tx`]): a channel the
/// caller is a live member of, or one open to people (public, not archived,
/// listed in browse). Every other id — a private channel or a browse-off public
/// channel the caller does not sit in included — is the same 404 as an unknown
/// id, for every field.
///
/// Refusals, in order: 400 (body shape, name rule — before any DB access), 403
/// (not admin), 404 (outside the target condition; a DM or archived channel for
/// `name`), 409 `channel_not_listable` (`browseListed` on a private, DM or
/// archived channel inside the target condition), 409 `general_channel_locked`,
/// 409 `channel name already exists`. Every piece is judged before the first
/// write, so a refused request changes nothing; `name` and `browseListed`
/// together are one transaction. A value the channel already has is a 200 with
/// no write and no audit row. Audit `channel.renamed` / `channel.browse_listed`;
/// no message, no realtime event. The answer is the channel in the channel
/// list's shape.
///
/// `isDefault` (ADR-0224 D6): 409 `channel_not_defaultable` on a private, DM or
/// archived channel, 409 `last_default_channel` when it would turn off the
/// workspace's last live default channel; audit `channel.default`.
///
/// `icon` (ADR-0225 증보 2026-11-30 I1·I2·I3): closed channel icon visible to
/// every member (`emoji`, curated `icon` + theme `tone`, or active workspace
/// `expression` id), or `null` to clear. Live public and private channels only
/// (`general` allowed; DMs, group DMs, and archived channels answer the same
/// 404 as an unknown id). Invalid closed values and unknown/foreign/hidden/
/// deleted expression ids answer the same 400 (`CHANNEL_ICON_INVALID`) before
/// any write. Audit `channel.icon` (`momo.channel.icon.v1`).
pub async fn update(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<UpdateChannelResponse>, ApiError> {
    require_human(&principal, "only a human member can edit a channel")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let patch = parse_channel_patch(&body)?;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<ChannelSummary> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(role) =
                    active_workspace_role(conn, workspace_id, principal.member_id).await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                if !role.is_admin() {
                    return Ok(Err(ApiError::forbidden(
                        "workspace owner or admin role required",
                    )));
                }
                let Some(target) = lock_channel_edit_target_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    principal.member_id,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found(CHANNEL_EDIT_NOT_FOUND)));
                };
                // Judge every piece before the first write: a rejection commits.
                if patch.name.is_some() && !target.renamable() {
                    return Ok(Err(ApiError::not_found(CHANNEL_EDIT_NOT_FOUND)));
                }
                if patch.icon.is_some() && !target.iconable() {
                    return Ok(Err(ApiError::not_found(CHANNEL_EDIT_NOT_FOUND)));
                }
                if patch.browse_listed.is_some() && !target.listable() {
                    return Ok(Err(channel_not_listable()));
                }
                // ADR-0225 I1 — verify a referenced team expression is alive
                // (`status = 'active'`) in this workspace before the first write.
                // Nonexistent, foreign-workspace, hidden, and deleted ids all
                // return the exact same 400 (`CHANNEL_ICON_INVALID`).
                let icon_expression_name = match patch.icon.as_ref() {
                    Some(Some(ChannelIcon::Expression { id })) => {
                        let Some(name) =
                            active_expression_name_in_tx(conn, workspace_id, *id).await?
                        else {
                            return Ok(Err(ApiError::bad_request(CHANNEL_ICON_INVALID)));
                        };
                        Some(name)
                    }
                    _ => None,
                };
                // The `isDefault` piece is judged here, before any write; its write
                // comes last. It takes a per-workspace lock after the row lock above.
                let default_change = match patch.is_default {
                    None => None,
                    Some(wanted) => {
                        match check_channel_default_change_in_tx(conn, &target, wanted).await? {
                            DefaultChannelCheck::NotDefaultable => {
                                return Ok(Err(channel_not_defaultable()))
                            }
                            DefaultChannelCheck::LastDefault => {
                                return Ok(Err(last_default_channel()))
                            }
                            DefaultChannelCheck::Unchanged => None,
                            DefaultChannelCheck::Change { previous } => Some((wanted, previous)),
                        }
                    }
                };
                // The `name` piece. Its own refusals come before its only write.
                if let Some(new_name) = patch.name.as_deref() {
                    match rename_channel_in_tx(conn, &target, new_name).await? {
                        ChannelRenameOutcome::NotFound => {
                            return Ok(Err(ApiError::not_found(CHANNEL_EDIT_NOT_FOUND)))
                        }
                        ChannelRenameOutcome::GeneralLocked => {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                "general_channel_locked",
                                "the general channel cannot be renamed or taken as a name",
                            )))
                        }
                        ChannelRenameOutcome::NameTaken => {
                            return Ok(Err(ApiError::new(
                                StatusCode::CONFLICT,
                                "channel name already exists",
                            )))
                        }
                        ChannelRenameOutcome::Unchanged(_) => {}
                        ChannelRenameOutcome::Renamed {
                            previous_name,
                            channel,
                        } => {
                            momo_db::audit::write_audit(
                                conn,
                                &momo_db::audit::AuditEntry::new(workspace_id, "channel.renamed")
                                    .by(principal.member_id)
                                    .target("channel", channel_id)
                                    .via_token(via_token_id)
                                    .with_schema(
                                        "momo.channel.renamed.v1",
                                        serde_json::json!({
                                            "old": previous_name,
                                            "new": channel.name,
                                        }),
                                    ),
                            )
                            .await?;
                        }
                    }
                }
                // The `browseListed` piece (ADR-0224 D2). Memberships stay as they are.
                if let Some(listed) = patch.browse_listed {
                    match set_channel_browse_listed_in_tx(conn, &target, listed).await? {
                        BrowseListedChange::NotListable => return Ok(Err(channel_not_listable())),
                        BrowseListedChange::Unchanged => {}
                        BrowseListedChange::Changed { previous } => {
                            momo_db::audit::write_audit(
                                conn,
                                &momo_db::audit::AuditEntry::new(
                                    workspace_id,
                                    "channel.browse_listed",
                                )
                                .by(principal.member_id)
                                .target("channel", channel_id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.channel.browse_listed.v1",
                                    serde_json::json!({
                                        "old": previous,
                                        "new": listed,
                                    }),
                                ),
                            )
                            .await?;
                        }
                    }
                }
                // The `isDefault` piece (ADR-0224 D6). Memberships stay as they are:
                // only people who join later land in a default channel.
                if let Some((wanted, previous)) = default_change {
                    set_channel_default_in_tx(conn, &target, wanted).await?;
                    momo_db::audit::write_audit(
                        conn,
                        &momo_db::audit::AuditEntry::new(workspace_id, "channel.default")
                            .by(principal.member_id)
                            .target("channel", channel_id)
                            .via_token(via_token_id)
                            .with_schema(
                                "momo.channel.default.v1",
                                serde_json::json!({
                                    "old": previous,
                                    "new": wanted,
                                }),
                            ),
                    )
                    .await?;
                }
                // The `icon` piece (ADR-0225 증보 I1·I2). Same value = 0 writes, 0 audit.
                if let Some(desired_icon) = patch.icon.as_ref() {
                    match set_channel_icon_in_tx(conn, &target, desired_icon).await? {
                        ChannelIconChange::NotEditable => {
                            return Ok(Err(ApiError::not_found(CHANNEL_EDIT_NOT_FOUND)));
                        }
                        ChannelIconChange::Unchanged => {}
                        ChannelIconChange::Changed {
                            previous,
                            previous_rejected,
                        } => {
                            momo_db::audit::write_audit(
                                conn,
                                &momo_db::audit::AuditEntry::new(workspace_id, "channel.icon")
                                    .by(principal.member_id)
                                    .target("channel", channel_id)
                                    .via_token(via_token_id)
                                    .with_schema(
                                        "momo.channel.icon.v1",
                                        channel_icon_audit_detail(
                                            previous.as_ref(),
                                            desired_icon.as_ref(),
                                            icon_expression_name.as_deref(),
                                            previous_rejected,
                                        ),
                                    ),
                            )
                            .await?;
                        }
                    }
                }
                // The row the channel list shows, read without the list's membership
                // join: an admin may edit a channel open to people without sitting in it.
                match channel_summary_in_tx(conn, workspace_id, principal.member_id, channel_id)
                    .await?
                {
                    Some(summary) => Ok(Ok(summary)),
                    None => Ok(Err(ApiError::internal(
                        "channels.update",
                        "edited channel is missing",
                    ))),
                }
            })
        })
        .await;

    // Two requests racing for one name: the loser fails at the unique index.
    let outcome = match outcome {
        Err(error) if is_channel_name_conflict(&error) => Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "channel name already exists",
        ))),
        other => other,
    };
    let summary = settle_db("channels.update", outcome)?;
    Ok(Json(UpdateChannelResponse {
        channel: channel_dto(&summary),
    }))
}

/// `browseListed` on a channel inside the target condition that is not a live
/// public channel (ADR-0224 D2): the caller already sees it, so a 409 tells them
/// nothing new.
fn channel_not_listable() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        "channel_not_listable",
        "only a live public channel can be shown in channel browse",
    )
}

/// `isDefault` on a channel inside the target condition that is not a live
/// public channel (ADR-0224 D6).
fn channel_not_defaultable() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        "channel_not_defaultable",
        "only a live public channel can be a default channel",
    )
}

/// Turning off the workspace's last live default channel (ADR-0224 D6).
fn last_default_channel() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        "last_default_channel",
        "the last default channel cannot be turned off",
    )
}

// ---------------------------------------------------------------------------
// ADR-0229 D1-8 · R19 (#6457) — archive and unarchive public/private channels
// ---------------------------------------------------------------------------

const CHANNEL_ARCHIVE_HUMAN_ONLY: &str = "only a human member can archive or unarchive a channel";
const CHANNEL_ARCHIVE_ADMIN_REQUIRED: &str = "workspace admin or channel admin role required";

fn require_channel_archive_session(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, CHANNEL_ARCHIVE_HUMAN_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(CHANNEL_ARCHIVE_HUMAN_ONLY));
    }
    Ok(())
}

fn channel_name_conflict() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        "channel_name_conflict",
        "channel name already exists; provide a new name to unarchive",
    )
}

fn channel_not_archived() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        "channel_not_archived",
        "channel is not archived",
    )
}

fn default_channel_not_archivable() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        "default_channel_not_archivable",
        "a default channel cannot be archived",
    )
}

/// Parse the optional JSON body of `POST …/channels/{ch}/unarchive`.
///
/// An empty body, `{}` or `{"name": null}` requests restoring under the stored
/// name. Any other field is refused 400 (never silently ignored), and a
/// supplied `name` goes through [`normalize_channel_name`] (ADR-0225) before
/// any database access.
fn parse_unarchive_name(body: &[u8]) -> Result<Option<String>, ApiError> {
    if body.iter().all(|byte| byte.is_ascii_whitespace()) {
        return Ok(None);
    }
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|_| ApiError::bad_request("invalid unarchive request body"))?;
    let Some(object) = value.as_object() else {
        return Err(ApiError::bad_request("request body must be a JSON object"));
    };
    if object.keys().any(|key| key != "name") {
        return Err(ApiError::bad_request("unknown unarchive field"));
    }
    let Some(raw) = object.get("name") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let raw = raw
        .as_str()
        .ok_or_else(|| ApiError::bad_request("channel name must be a string"))?;
    let normalized = normalize_channel_name(raw)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    Ok(Some(normalized))
}

/// `POST /v1/workspaces/{ws}/channels/{ch}/archive` — archive a public or
/// private channel while keeping human and agent memberships, messages, and
/// existing approvals intact (ADR-0229 D1-8 · R19).
///
/// Default-off behind `state.channel_archive_enabled` (`MOMO_CHANNEL_ARCHIVE_ENABLED`).
/// Full human app session only; authorized for workspace owner/admin or a live
/// channel owner/admin of **this** channel. Duplicate archive is idempotent
/// (200, 0 writes, 0 extra audit rows). DMs, group DMs, and private channels
/// the caller does not sit in answer the same 404 as an unknown id.
pub async fn archive(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<UpdateChannelResponse>, ApiError> {
    if !state.channel_archive_enabled {
        return Err(ApiError::not_found("not found"));
    }
    require_channel_archive_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<ChannelSummary> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let target = match lock_channel_archive_target_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    principal.member_id,
                )
                .await?
                {
                    ChannelArchiveLockOutcome::NotWorkspaceMember => {
                        return Ok(Err(ApiError::forbidden("not a workspace member")));
                    }
                    ChannelArchiveLockOutcome::Forbidden => {
                        return Ok(Err(ApiError::forbidden(CHANNEL_ARCHIVE_ADMIN_REQUIRED)));
                    }
                    ChannelArchiveLockOutcome::NotFound => {
                        return Ok(Err(ApiError::not_found(CHANNEL_EDIT_NOT_FOUND)));
                    }
                    ChannelArchiveLockOutcome::Authorized(target) => target,
                };

                match archive_channel_in_tx(conn, &target).await? {
                    ChannelArchiveOutcome::AlreadyArchived { .. } => {}
                    ChannelArchiveOutcome::DefaultChannelLocked => {
                        return Ok(Err(default_channel_not_archivable()));
                    }
                    ChannelArchiveOutcome::Archived { name } => {
                        // ADR-0204 증보 8 R3 (#7520): close active Live Activities in this archived channel.
                        momo_push::end_channel_live_activities_in_tx(
                            conn,
                            workspace_id,
                            channel_id,
                        )
                        .await?;
                        momo_db::audit::write_audit(
                            conn,
                            &momo_db::audit::AuditEntry::new(workspace_id, "channel.archived")
                                .by(principal.member_id)
                                .target("channel", channel_id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.channel.archived.v1",
                                    serde_json::json!({
                                        "old": name,
                                        "new": name,
                                    }),
                                ),
                        )
                        .await?;
                    }
                }

                match channel_summary_in_tx(conn, workspace_id, principal.member_id, channel_id)
                    .await?
                {
                    Some(summary) => Ok(Ok(summary)),
                    None => Ok(Err(ApiError::internal(
                        "channels.archive",
                        "archived channel is missing",
                    ))),
                }
            })
        })
        .await;

    let summary = super::work_item_handoffs::settle_work_item_db("channels.archive", outcome)?;
    Ok(Json(UpdateChannelResponse {
        channel: channel_dto(&summary),
    }))
}

/// `POST /v1/workspaces/{ws}/channels/{ch}/unarchive` — restore an archived
/// public or private channel under its same id and memberships (ADR-0229 D1-8 · R19).
///
/// If another live non-DM channel took the stored name while archived, calling
/// without `name` answers 409 `channel_name_conflict` without touching the live
/// channel; supplying a valid, available `name` restores the archived channel
/// under that new name and audits both `old` and `new` names in the same
/// transaction. Two concurrent unarchives racing for the same name are
/// serialised by `channel_name_uniq` so at most one succeeds.
pub async fn unarchive(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    body: Bytes,
) -> Result<Json<UpdateChannelResponse>, ApiError> {
    if !state.channel_archive_enabled {
        return Err(ApiError::not_found("not found"));
    }
    require_channel_archive_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let requested_name = parse_unarchive_name(&body)?;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<ChannelSummary> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let target = match lock_channel_archive_target_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    principal.member_id,
                )
                .await?
                {
                    ChannelArchiveLockOutcome::NotWorkspaceMember => {
                        return Ok(Err(ApiError::forbidden("not a workspace member")));
                    }
                    ChannelArchiveLockOutcome::Forbidden => {
                        return Ok(Err(ApiError::forbidden(CHANNEL_ARCHIVE_ADMIN_REQUIRED)));
                    }
                    ChannelArchiveLockOutcome::NotFound => {
                        return Ok(Err(ApiError::not_found(CHANNEL_EDIT_NOT_FOUND)));
                    }
                    ChannelArchiveLockOutcome::Authorized(target) => target,
                };

                match unarchive_channel_in_tx(conn, &target, requested_name.as_deref()).await? {
                    ChannelUnarchiveOutcome::NotArchived => {
                        return Ok(Err(channel_not_archived()));
                    }
                    ChannelUnarchiveOutcome::GeneralLocked => {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            "general_channel_locked",
                            "the general channel cannot be renamed or taken as a name",
                        )));
                    }
                    ChannelUnarchiveOutcome::NameConflict => {
                        return Ok(Err(channel_name_conflict()));
                    }
                    ChannelUnarchiveOutcome::Unarchived {
                        previous_name,
                        new_name,
                    } => {
                        momo_db::audit::write_audit(
                            conn,
                            &momo_db::audit::AuditEntry::new(workspace_id, "channel.unarchived")
                                .by(principal.member_id)
                                .target("channel", channel_id)
                                .via_token(via_token_id)
                                .with_schema(
                                    "momo.channel.unarchived.v1",
                                    serde_json::json!({
                                        "old": previous_name,
                                        "new": new_name,
                                    }),
                                ),
                        )
                        .await?;
                    }
                }

                match channel_summary_in_tx(conn, workspace_id, principal.member_id, channel_id)
                    .await?
                {
                    Some(summary) => Ok(Ok(summary)),
                    None => Ok(Err(ApiError::internal(
                        "channels.unarchive",
                        "unarchived channel is missing",
                    ))),
                }
            })
        })
        .await;

    // Two concurrent unarchives racing for one name: the loser fails at `channel_name_uniq`.
    let outcome = match outcome {
        Err(error) if is_channel_name_conflict(&error) => Ok(Err(channel_name_conflict())),
        other => other,
    };
    let summary = super::work_item_handoffs::settle_work_item_db("channels.unarchive", outcome)?;
    Ok(Json(UpdateChannelResponse {
        channel: channel_dto(&summary),
    }))
}

// ---------------------------------------------------------------------------
// ADR-0224 D3·D4 — browse the public channels and join one yourself
// ---------------------------------------------------------------------------

/// Refusal of a non-human bearer on the two browse routes (same 403 as every
/// human-only route; the agent and developer-token doors refuse earlier still).
const BROWSE_HUMAN_ONLY: &str = "only a human member can browse or join channels";
/// The one 404 of the join: private, DM, browse off, archived, unknown, another
/// workspace's — all of them, byte for byte.
const BROWSE_CHANNEL_NOT_FOUND: &str = "channel not found";
/// Longest `q` the browse list takes, in characters.
const BROWSE_FILTER_MAX_CHARS: usize = 100;
/// Longest `cursor` the browse list takes, in bytes (a uuid, a dot and the hex of a
/// lower-cased channel name).
const BROWSE_CURSOR_MAX_BYTES: usize = 1024;

fn browse_person_http(refusal: BrowsePersonRefusal) -> ApiError {
    match refusal {
        BrowsePersonRefusal::NotActive => ApiError::forbidden("not a workspace member"),
        BrowsePersonRefusal::Guest => {
            ApiError::forbidden("guests cannot browse or join public channels")
        }
    }
}

/// `q` → the text to look for, or `None` for "no filter". Trimmed; empty is no filter.
fn browse_filter(raw: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(text) = raw.map(str::trim).filter(|text| !text.is_empty()) else {
        return Ok(None);
    };
    if text.chars().count() > BROWSE_FILTER_MAX_CHARS || text.contains('\0') {
        return Err(ApiError::bad_request("invalid browse filter"));
    }
    Ok(Some(text.to_string()))
}

/// The cursor is the last row's sort key itself (`{id}.{hex(lower(name))}`), not an id
/// the server looks up: a lookup would answer differently for a channel that exists
/// but is hidden, and a channel turned off between two pages would break the walk.
fn encode_browse_cursor(row: &BrowsableChannel) -> String {
    let mut cursor = String::with_capacity(37 + row.sort_name.len() * 2);
    cursor.push_str(&row.id.to_string());
    cursor.push('.');
    for byte in row.sort_name.as_bytes() {
        cursor.push_str(&format!("{byte:02x}"));
    }
    cursor
}

fn decode_browse_cursor(raw: &str) -> Option<BrowseAfter> {
    if raw.len() > BROWSE_CURSOR_MAX_BYTES {
        return None;
    }
    let (id, hex) = raw.split_once('.')?;
    let id = Uuid::parse_str(id).ok()?;
    if hex.len() % 2 != 0 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let bytes = (0..hex.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).ok())
        .collect::<Option<Vec<u8>>>()?;
    let sort_name = String::from_utf8(bytes).ok()?;
    if sort_name.contains('\0') {
        return None;
    }
    Some(BrowseAfter { sort_name, id })
}

fn browse_dto(row: &BrowsableChannel) -> BrowseChannelDto {
    BrowseChannelDto {
        id: row.id.to_string(),
        name: row.name.clone(),
        // Whoever reads this list need not be in the room: a topic says that an invite is there and not which
        // (ADR-0243 D12).
        topic: momo_messaging::invite_link::mask_body(row.topic.clone()),
        member_count: row.member_count,
        is_member: row.is_member,
        is_default: row.is_default,
        icon: row.icon.as_ref().map(channel_icon_dto),
    }
}

/// `GET /v1/workspaces/{ws}/channels/browse?q=&cursor=&limit=` — the public channels a
/// person may find and join (ADR-0224 D3): not archived, `browse_listed` on. Ordered by
/// `lower(name)` then id; `isMember` says whether the caller is in it already, so a
/// screen groups the rows itself. Owners and admins get the same list as everyone else.
///
/// Refusals, in order, all before a channel is read: 403 non-human bearer, 403
/// workspace scope, 400 bad `q`/`cursor`, 403 not an active member (suspended
/// included), 403 guest.
pub async fn browse(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<BrowseChannelsQuery>,
) -> Result<Json<BrowseChannelsResponse>, ApiError> {
    require_human(&principal, BROWSE_HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let limit = clamp_browse_limit(
        query
            .limit
            .as_deref()
            .and_then(|raw| raw.trim().parse().ok()),
    );
    let filter = browse_filter(query.q.as_deref())?;
    let after = match query.cursor.as_deref() {
        None | Some("") => None,
        Some(raw) => Some(
            decode_browse_cursor(raw)
                .ok_or_else(|| ApiError::bad_request("invalid browse cursor"))?,
        ),
    };
    let member_id = principal.member_id;

    let outcome: DbRejectable<(Vec<BrowsableChannel>, bool)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, member_id).await?;
                if let Err(refusal) = judge_browse_person(role) {
                    return Ok(Err(browse_person_http(refusal)));
                }
                let mut rows = list_browsable_channels_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    filter.as_deref(),
                    after.as_ref(),
                    limit + 1,
                )
                .await?;
                let more = rows.len() as i64 > limit;
                rows.truncate(usize::try_from(limit).unwrap_or(0));
                Ok(Ok((rows, more)))
            })
        })
        .await;

    let (rows, more) = settle_db("channels.browse", outcome)?;
    let next_cursor = if more {
        rows.last().map(encode_browse_cursor)
    } else {
        None
    };
    Ok(Json(BrowseChannelsResponse {
        channels: rows.iter().map(browse_dto).collect(),
        next_cursor,
    }))
}

/// `POST /v1/workspaces/{ws}/channels/{ch}/members/me` — join a public channel from the
/// browse list (ADR-0224 D4·D9). The pair of `DELETE …/members/me`.
///
/// Refusals, in order: 403 non-human bearer, 403 workspace scope, 400 malformed id, 403
/// not an active member, 403 guest — all before the channel is read — then one 404 for
/// every id that is not a channel open to people (private, DM, browse off, archived,
/// unknown, another workspace's), even for a caller already seated there.
///
/// A new or left membership becomes a live `member` (a former channel owner comes back
/// as `member`), the read position moves to the channel's end so it starts with nothing
/// unread, and `channel.joined` is audited. A caller who is already a member gets 200
/// with `newlyJoined: false` and nothing written: role, read position and audit stay.
pub async fn join_channel(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<ChannelJoinResponse>, ApiError> {
    require_human(&principal, BROWSE_HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<(ChannelSummary, bool)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, member_id).await?;
                if let Err(refusal) = judge_browse_person(role) {
                    return Ok(Err(browse_person_http(refusal)));
                }
                let (membership_id, admitted, rejoined) =
                    match self_join_channel_in_tx(conn, workspace_id, channel_id, member_id).await?
                    {
                        SelfJoin::NotFound => {
                            return Ok(Err(ApiError::not_found(BROWSE_CHANNEL_NOT_FOUND)))
                        }
                        SelfJoin::Member {
                            membership_id,
                            admitted,
                            rejoined,
                        } => (membership_id, admitted, rejoined),
                    };
                if admitted {
                    momo_db::audit::write_audit(
                        conn,
                        &momo_db::audit::AuditEntry::new(workspace_id, "channel.joined")
                            .by(member_id)
                            .target("channel", channel_id)
                            .via_token(via_token)
                            .with_schema(
                                "momo.membership.channel_joined.v1",
                                serde_json::json!({
                                    "kind": "public",
                                    "membership_id": membership_id.to_string(),
                                    "rejoined": rejoined.to_string(),
                                }),
                            ),
                    )
                    .await?;
                }
                // The row the channel list would show for it now, so the shapes cannot drift.
                let ids = [channel_id];
                let mut rows = list_workspace_channels_within(
                    conn,
                    workspace_id,
                    member_id,
                    false,
                    1,
                    ChannelRestriction::from_channel_ids(Some(&ids)),
                )
                .await?;
                match rows.pop() {
                    Some(summary) => Ok(Ok((summary, admitted))),
                    None => Ok(Err(ApiError::internal(
                        "channels.join",
                        "joined channel is missing from the channel list",
                    ))),
                }
            })
        })
        .await;

    let (summary, newly_joined) = settle_db("channels.join", outcome)?;
    Ok(Json(ChannelJoinResponse {
        channel: channel_dto(&summary),
        newly_joined,
    }))
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/preview` — read a public channel before joining it
/// (ADR-0224 D5): the channel's name, topic and member count and its newest top-level
/// messages, each with only body, author name and kind, time, edited/deleted marks, reply
/// count and attachment names. Read-only: no read position, membership, audit or outbox
/// row is written, and no realtime subscription is granted.
///
/// The gate is the join's, in the join's order: 403 non-human bearer, 403 workspace scope,
/// 400 malformed id, 403 not an active member, 403 guest — all before the channel is read —
/// then the join's one 404 for every id that is not a channel open to people (private, DM,
/// browse off, archived, unknown, another workspace's), even for a caller seated there. A
/// caller who is already a member gets the same narrow shape, with `isMember: true`.
pub async fn preview(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<crate::dto::ChannelPreviewResponse>, ApiError> {
    require_human(&principal, BROWSE_HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<(
        momo_messaging::PreviewChannel,
        Vec<momo_messaging::PreviewMessage>,
    )> = momo_db::with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |conn| Box::pin(momo_messaging::begin_preview_snapshot(conn)),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, member_id).await?;
                if let Err(refusal) = judge_browse_person(role) {
                    return Ok(Err(browse_person_http(refusal)));
                }
                match momo_messaging::preview_channel_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    member_id,
                )
                .await?
                {
                    None => Ok(Err(ApiError::not_found(BROWSE_CHANNEL_NOT_FOUND))),
                    Some(preview) => Ok(Ok(preview)),
                }
            })
        },
    )
    .await;

    let (channel, messages) = settle_db("channels.preview", outcome)?;
    Ok(Json(crate::dto::ChannelPreviewResponse {
        channel: crate::dto::PreviewChannelDto {
            id: channel.id.to_string(),
            name: channel.name,
            // As in the list above (ADR-0243 D12).
            topic: momo_messaging::invite_link::mask_body(channel.topic),
            member_count: channel.member_count,
            is_member: channel.is_member,
        },
        messages: messages
            .into_iter()
            .map(|message| crate::dto::PreviewMessageDto {
                id: message.id.to_string(),
                body: message.body,
                author: crate::dto::PreviewAuthorDto {
                    display_name: message.author_display_name,
                    kind: message.author_kind,
                },
                created_at_ms: message.created_at_ms,
                edited: message.edited,
                deleted: message.deleted,
                reply_count: message.reply_count,
                attachment_names: message.attachment_names,
                hidden: message.hidden,
            })
            .collect(),
    }))
}

/// A refused mute window as the wire says it: 400, with the machine code a client branches on
/// when the refusal has one (`muted_until_in_past`, `muted_until_too_far`; ADR-0206 D12).
fn muted_until_error(invalid: MutedUntilInvalid) -> ApiError {
    match invalid.code() {
        Some(code) => ApiError::coded(StatusCode::BAD_REQUEST, code, invalid.to_string()),
        None => ApiError::bad_request(invalid.to_string()),
    }
}

/// `PUT /v1/workspaces/{ws}/channels/{ch}/notification-pref` — mute or unmute
/// this channel **for the calling member** (Swift `updateNotificationPref`,
/// :238-316; ADR-0124), optionally until a moment (`mutedUntilMs`, ADR-0206 D12).
///
/// There is deliberately no actor field in the body: the preference's owner is
/// the authenticated principal and nothing else. A `memberId` parameter here
/// would let one member silence another.
///
/// The answer is the mute **as it now reads**, not an echo: `mutedUntilMs` is present only
/// while a timed mute is in progress. The deadline is judged on the database clock, before the
/// first write, so a refused window leaves no row and no audit behind.
pub async fn notification_pref(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    Json(request): Json<UpdateNotificationPrefRequest>,
) -> Result<Json<NotificationPrefResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let muted = request.muted;
    let muted_until_ms = request.muted_until_ms;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<ChannelMute> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // The window is the database's call: `muted_until > now()` is what every reader
                // evaluates, so a deadline this accepts is one they will all see as in progress.
                let now = db_now_in_tx(conn).await?;
                let write = match validate_channel_mute(muted, muted_until_ms, now) {
                    Ok(write) => write,
                    Err(invalid) => return Ok(Err(muted_until_error(invalid))),
                };
                let Some(mute) = set_notification_pref_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    principal.member_id,
                    write,
                )
                .await?
                else {
                    return Ok(Err(ApiError::forbidden(
                        "active channel membership required",
                    )));
                };
                // The audit row shares the preference's transaction, so it can never
                // record a mute that rolled back (`momo_db::audit` module docs). It records the
                // mute as stored: `mutedUntilMs` is `null` for an open-ended mute or an un-mute.
                momo_db::audit::write_audit(
                    conn,
                    &momo_db::audit::AuditEntry::new(workspace_id, "notification_pref.updated")
                        .by(principal.member_id)
                        .target("channel", channel_id)
                        .via_token(via_token_id)
                        .with_schema(
                            "momo.notification_pref.updated.v1",
                            serde_json::json!({
                                "muted": mute.muted,
                                "mutedUntilMs": mute.muted_until_ms,
                            }),
                        ),
                )
                .await?;
                Ok(Ok(mute))
            })
        })
        .await;

    let mute = settle_db("channels.notification_pref", outcome)?;
    Ok(Json(NotificationPrefResponse {
        muted: mute.muted,
        muted_until_ms: mute.muted_until_ms,
    }))
}

const CHANNEL_READ_GRANT_HUMAN_ONLY: &str =
    "channel read grants require a person's full app session";
const CHANNEL_READ_GRANT_NOT_FOUND: &str = "channel or agent not found";
const CHANNEL_READ_GRANT_FORBIDDEN: &str = "channel approval authority required";

fn require_channel_read_grant_session(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, CHANNEL_READ_GRANT_HUMAN_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(CHANNEL_READ_GRANT_HUMAN_ONLY));
    }
    Ok(())
}

fn to_registration_caller_role(role: momo_auth::WorkspaceRole) -> RegistrationCallerRole {
    match role {
        momo_auth::WorkspaceRole::Owner => RegistrationCallerRole::Owner,
        momo_auth::WorkspaceRole::Admin => RegistrationCallerRole::Admin,
        momo_auth::WorkspaceRole::Member => RegistrationCallerRole::Member,
        momo_auth::WorkspaceRole::Guest => RegistrationCallerRole::Guest,
    }
}

fn channel_read_grant_dto(grant: &AgentChannelReadGrant) -> ChannelReadGrantDto {
    ChannelReadGrantDto {
        id: grant.id.to_string(),
        workspace_id: grant.workspace_id.to_string(),
        channel_id: grant.channel_id.to_string(),
        agent_member_id: grant.agent_member_id.to_string(),
        tier: grant.tier.as_str().to_string(),
        grant_source: grant.grant_source.as_str().to_string(),
        approved_by_member_id: grant.approved_by_member_id.map(|id| id.to_string()),
        approved_at_ms: grant.approved_at_ms,
        revoked_by_member_id: grant.revoked_by_member_id.map(|id| id.to_string()),
        revoked_at_ms: grant.revoked_at_ms,
    }
}

fn parse_read_tier_param(raw: &str) -> Result<ChannelReadTier, ApiError> {
    ChannelReadTier::parse(raw.trim()).ok_or_else(|| {
        ApiError::bad_request(
            "invalid read tier; expected mention_thread, since_approved, or history",
        )
    })
}

/// `POST /v1/workspaces/{ws}/channels/{ch}/members` — put a member (human **or**
/// agent) into a channel (Swift `ChannelRoutes.addMember`, :168-236), and
/// optionally stamp an initial channel read-tier grant when adding a classified
/// team agent (ADR-0229 R30, #6646).
///
/// When `readTier` is omitted, behavior is unchanged: workspace owner/admin
/// adds any active member (human or agent) with 0 read-grant rows.
///
/// Either way, seating a team's outside agent by somebody who could approve the
/// 「이 채널에서 쓰기」 card of its first call here **is** that approval (ADR-0162 증보 20
/// SY2, #8092): the same transaction approves the channel for its connection, and
/// `hostedApproval` says so — or says why the seat approved nothing.
/// See [`super::hosted_seat_approval`].
///
/// When `readTier` is supplied:
/// * Requires a person's full app session and `state.channel_access_layer_enabled`.
/// * Requires both direct-add authority (workspace owner/admin) and approval
///   authority on the target channel (R30 + R24). A channel-only admin is
///   refused 403 with 0 writes and 0 audit rows.
/// * Refuses archived channels (`409 channel_archived`), non-agent targets
///   (`400`), pending-classification agents (`409 classification_pending`),
///   personal agents (`409 personal_agent_direct_grant_forbidden`), and agents
///   that already hold a live grant in the channel (`409 read_grant_already_exists`).
/// * Commits membership, exactly one `agent_channel_read_grant` row, and
///   exactly one audit row (`channel.agent_read_grant.approved`) in a single
///   tenant transaction.
pub async fn add_member(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    Json(request): Json<AddChannelMemberRequest>,
) -> Result<Json<ChannelMembershipResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    // Shape before connection (MOMO-362): a bad role or tier costs no transaction.
    let role = normalize_membership_role(request.role.as_deref())
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let chosen_tier = match request.read_tier.as_deref() {
        Some(raw) => Some(parse_read_tier_param(raw)?),
        None => None,
    };
    let member_id = request.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let seating = Seating {
        seat: Seat {
            workspace_id,
            channel_id,
            agent_member_id: member_id,
            actor_member_id: principal.member_id,
            via_token_id,
        },
        as_guest: role == "guest",
        full_session: principal.kind == PrincipalKind::Human && full.is_some(),
        door_open: state.agent_port.config.hosted_delivery_enabled
            && state.mentions.hosted_inplace_grant_enabled,
        access_layer_enabled: state.channel_access_layer_enabled,
    };

    if chosen_tier.is_some() {
        require_channel_read_grant_session(&principal, full)?;
        if !state.channel_access_layer_enabled {
            return Err(ApiError::coded(
                StatusCode::CONFLICT,
                CODE_CHANNEL_ACCESS_LAYER_DISABLED,
                "channel access layer is currently disabled",
            ));
        }
    }

    type Seated = (
        ChannelMembership,
        Option<AgentChannelReadGrant>,
        SeatApproval,
    );
    let outcome: DbRejectable<Seated> = once_more_if_deadlocked(|| {
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(tier) = chosen_tier else {
                    // Legacy membership-only path (0 read-grant rows).
                    let Some(role_of_actor) =
                        active_workspace_role(conn, workspace_id, principal.member_id).await?
                    else {
                        return Ok(Err(ApiError::forbidden("not a workspace member")));
                    };
                    if !role_of_actor.is_admin() {
                        return Ok(Err(ApiError::forbidden(
                            "workspace owner or admin role required",
                        )));
                    }
                    let held = hosted_seat_approval::hold_in_tx(conn, &seating).await?;
                    let Some(membership) =
                        add_channel_member_in_tx(conn, workspace_id, channel_id, member_id, role)
                            .await?
                    else {
                        return Ok(Err(ApiError::not_found("channel or member not found")));
                    };
                    let approval =
                        hosted_seat_approval::settle_in_tx(conn, &seating, held, false).await?;
                    return Ok(Ok((membership, None, approval)));
                };

                // R30 direct add with initial read-tier grant.
                // Lock order: workspace_membership -> channel -> hosted connection
                // -> member/agent -> grant.
                let Some(ws_role_raw) = momo_auth::active_workspace_role_for_update(
                    conn,
                    workspace_id,
                    principal.member_id,
                )
                .await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                let ws_role = to_registration_caller_role(ws_role_raw);
                if !ws_role.is_admin() {
                    return Ok(Err(ApiError::forbidden(
                        "workspace owner or admin role required",
                    )));
                }

                let ch_row = sqlx::query(
                    "SELECT c.kind::text AS kind, \
                            (c.archived_at IS NOT NULL) AS archived, \
                            (actor_ms.id IS NOT NULL) AS actor_in_channel, \
                            EXISTS ( \
                              SELECT 1 \
                                FROM membership cm \
                                JOIN member m \
                                  ON m.workspace_id = cm.workspace_id \
                                 AND m.id = cm.member_id \
                                 AND m.kind = 'human' \
                                 AND m.status = 'active' \
                                 AND m.deleted_at IS NULL \
                                JOIN workspace_membership wm \
                                  ON wm.workspace_id = m.workspace_id \
                                 AND wm.member_id = m.id \
                               WHERE cm.workspace_id = c.workspace_id \
                                 AND cm.channel_id = c.id \
                                 AND cm.left_at IS NULL \
                                 AND wm.role <> 'guest' \
                                 AND (cm.role IN ('owner', 'admin') OR wm.role IN ('owner', 'admin')) \
                            ) AS channel_has_in_channel_approver \
                       FROM channel c \
                       LEFT JOIN membership actor_ms \
                         ON actor_ms.workspace_id = c.workspace_id \
                        AND actor_ms.channel_id = c.id \
                        AND actor_ms.member_id = $3 \
                        AND actor_ms.left_at IS NULL \
                      WHERE c.workspace_id = $1 \
                        AND c.id = $2 \
                        AND c.kind IN ('public', 'private') \
                      FOR UPDATE OF c",
                )
                .bind(workspace_id)
                .bind(channel_id)
                .bind(principal.member_id)
                .fetch_optional(&mut *conn)
                .await?;

                let Some(ch_row) = ch_row else {
                    return Ok(Err(ApiError::not_found("channel or member not found")));
                };
                let kind_raw: String = ch_row.try_get("kind")?;
                let Some(kind) = ChannelReadGrantChannelKind::parse(&kind_raw) else {
                    return Ok(Err(ApiError::not_found("channel or member not found")));
                };
                let archived: bool = ch_row.try_get("archived")?;
                let actor_in_channel: bool = ch_row.try_get("actor_in_channel")?;
                let has_approver: bool = ch_row.try_get("channel_has_in_channel_approver")?;

                match judge_direct_add_grant_authority(
                    ws_role,
                    kind,
                    actor_in_channel,
                    has_approver,
                ) {
                    ChannelReadGrantAccessVerdict::Allowed => {}
                    ChannelReadGrantAccessVerdict::NotFound => {
                        return Ok(Err(ApiError::not_found("channel or member not found")));
                    }
                    ChannelReadGrantAccessVerdict::Forbidden => {
                        return Ok(Err(ApiError::forbidden(CHANNEL_READ_GRANT_FORBIDDEN)));
                    }
                }

                if archived {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_CHANNEL_ARCHIVED,
                        "cannot create a new channel read grant on an archived channel",
                    )));
                }

                let held = hosted_seat_approval::hold_in_tx(conn, &seating).await?;
                let target_row = sqlx::query(
                    "SELECT m.kind::text AS kind, \
                            a.classification, \
                            a.classification_status \
                       FROM member m \
                       JOIN workspace_membership wm \
                         ON wm.workspace_id = m.workspace_id \
                        AND wm.member_id = m.id \
                       LEFT JOIN agent a \
                         ON a.workspace_id = m.workspace_id \
                        AND a.member_id = m.id \
                      WHERE m.workspace_id = $1 \
                        AND m.id = $2 \
                        AND m.status = 'active' \
                        AND m.deleted_at IS NULL \
                      FOR SHARE OF m",
                )
                .bind(workspace_id)
                .bind(member_id)
                .fetch_optional(&mut *conn)
                .await?;

                let Some(target_row) = target_row else {
                    return Ok(Err(ApiError::not_found("channel or member not found")));
                };
                let target_kind: String = target_row.try_get("kind")?;
                if target_kind != "agent" {
                    return Ok(Err(ApiError::bad_request(
                        "readTier is only allowed when adding a team agent",
                    )));
                }
                let class_status_raw: Option<String> =
                    target_row.try_get("classification_status")?;
                let class_raw: Option<String> = target_row.try_get("classification")?;
                let class_status = class_status_raw
                    .as_deref()
                    .and_then(AgentClassificationStatus::parse)
                    .unwrap_or(AgentClassificationStatus::Pending);
                let classification = class_raw.as_deref().and_then(AgentClassification::parse);
                if class_status != AgentClassificationStatus::Classified {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_CLASSIFICATION_PENDING,
                        "agent classification is pending; resolve classification before granting channel read access",
                    )));
                }
                if classification != Some(AgentClassification::Team) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_PERSONAL_AGENT_DIRECT_GRANT_FORBIDDEN,
                        "direct channel read grant on add is only allowed for team agents",
                    )));
                }

                if lock_live_channel_read_grant_in_tx(conn, workspace_id, channel_id, member_id)
                    .await?
                    .is_some()
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_READ_GRANT_ALREADY_EXISTS,
                        "a live channel read grant already exists for this agent in this channel",
                    )));
                }

                // R30 applies only while putting an agent into the channel; an agent
                // already seated in the room cannot widen its tier via `POST .../members`.
                let already_seated: bool = sqlx::query_scalar(
                    "SELECT EXISTS ( \
                       SELECT 1 \
                         FROM membership ms \
                        WHERE ms.workspace_id = $1 \
                          AND ms.channel_id = $2 \
                          AND ms.member_id = $3 \
                          AND ms.left_at IS NULL \
                     )",
                )
                .bind(workspace_id)
                .bind(channel_id)
                .bind(member_id)
                .fetch_one(&mut *conn)
                .await?;
                if already_seated {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_READ_TIER_UPGRADE_NOT_ALLOWED,
                        "agent is already a member of this channel; direct-add readTier cannot widen an existing seat",
                    )));
                }

                let Some(membership) =
                    add_channel_member_in_tx(conn, workspace_id, channel_id, member_id, role)
                        .await?
                else {
                    return Ok(Err(ApiError::not_found("channel or member not found")));
                };

                let grant = insert_direct_add_channel_read_grant_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    member_id,
                    tier,
                    principal.member_id,
                )
                .await?;

                momo_db::audit::write_audit(
                    conn,
                    &momo_db::audit::AuditEntry::new(
                        workspace_id,
                        AUDIT_CHANNEL_READ_GRANT_APPROVED,
                    )
                    .by(principal.member_id)
                    .about(member_id)
                    .target("channel", channel_id)
                    .via_token(via_token_id)
                    .with_schema(
                        AUDIT_CHANNEL_READ_GRANT_APPROVED_SCHEMA,
                        serde_json::json!({
                            "grantId": grant.id,
                            "channelId": channel_id,
                            "agentMemberId": member_id,
                            "tier": grant.tier.as_str(),
                            "grantSource": grant.grant_source.as_str(),
                            "approvedAtMs": grant.approved_at_ms,
                        }),
                    ),
                )
                .await?;

                // The tier chosen above is the one the answer and the audit row say.
                let approval =
                    hosted_seat_approval::settle_in_tx(conn, &seating, held, false).await?;
                Ok(Ok((membership, Some(grant), approval)))
            })
        })
    })
    .await;

    let (membership, read_grant, mut approval) = settle_db("channels.add_member", outcome)?;
    if let SeatApproval::CardWaits {
        approval_id,
        read_tier,
    } = approval
    {
        approval =
            hosted_seat_approval::settle_waiting_card(&state, seating, approval_id, read_tier)
                .await;
    }
    Ok(Json(ChannelMembershipResponse {
        membership: membership_dto(&membership),
        read_grant: read_grant.as_ref().map(channel_read_grant_dto),
        hosted_approval: approval.dto(),
    }))
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant` — inspect
/// an agent's current effective channel read tier and stored grant row
/// (ADR-0229 D3 · R24 · R31, #6646).
///
/// Preserved even while `channel_access_layer_enabled` is off so already-stored
/// tiers and revocations remain inspectable without losing state.
pub async fn get_agent_read_grant(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel, agent)): Path<(String, String, String)>,
) -> Result<Json<ChannelReadGrantResponse>, ApiError> {
    require_channel_read_grant_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let agent_id = path_uuid(&agent, "invalid agent id")?;

    let outcome: DbRejectable<ChannelReadGrantResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(ws_role_raw) =
                    momo_auth::active_workspace_role(conn, workspace_id, principal.member_id)
                        .await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                let ws_role = to_registration_caller_role(ws_role_raw);
                if ws_role == RegistrationCallerRole::Guest {
                    return Ok(Err(ApiError::forbidden(CHANNEL_READ_GRANT_FORBIDDEN)));
                }

                let ch_row = sqlx::query(
                    "SELECT c.kind::text AS kind, \
                            actor_ms.role::text AS actor_channel_role, \
                            EXISTS ( \
                              SELECT 1 \
                                FROM membership cm \
                                JOIN member m \
                                  ON m.workspace_id = cm.workspace_id \
                                 AND m.id = cm.member_id \
                                 AND m.kind = 'human' \
                                 AND m.status = 'active' \
                                 AND m.deleted_at IS NULL \
                                JOIN workspace_membership wm \
                                  ON wm.workspace_id = m.workspace_id \
                                 AND wm.member_id = m.id \
                               WHERE cm.workspace_id = c.workspace_id \
                                 AND cm.channel_id = c.id \
                                 AND cm.left_at IS NULL \
                                 AND wm.role <> 'guest' \
                                 AND (cm.role IN ('owner', 'admin') OR wm.role IN ('owner', 'admin')) \
                            ) AS channel_has_in_channel_approver \
                       FROM channel c \
                       LEFT JOIN membership actor_ms \
                         ON actor_ms.workspace_id = c.workspace_id \
                        AND actor_ms.channel_id = c.id \
                        AND actor_ms.member_id = $3 \
                        AND actor_ms.left_at IS NULL \
                      WHERE c.workspace_id = $1 \
                        AND c.id = $2 \
                        AND c.kind IN ('public', 'private')",
                )
                .bind(workspace_id)
                .bind(channel_id)
                .bind(principal.member_id)
                .fetch_optional(&mut *conn)
                .await?;

                let Some(ch_row) = ch_row else {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                };
                let kind_raw: String = ch_row.try_get("kind")?;
                let Some(kind) = ChannelReadGrantChannelKind::parse(&kind_raw) else {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                };
                let actor_channel_role_raw: Option<String> =
                    ch_row.try_get("actor_channel_role")?;
                let actor_channel_role = actor_channel_role_raw
                    .as_deref()
                    .and_then(RegistrationCallerRole::parse);
                let has_approver: bool = ch_row.try_get("channel_has_in_channel_approver")?;

                match judge_channel_read_grant_manager_access(
                    ws_role,
                    kind,
                    actor_channel_role,
                    has_approver,
                ) {
                    ChannelReadGrantAccessVerdict::Allowed => {}
                    ChannelReadGrantAccessVerdict::NotFound => {
                        return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                    }
                    ChannelReadGrantAccessVerdict::Forbidden => {
                        return Ok(Err(ApiError::forbidden(CHANNEL_READ_GRANT_FORBIDDEN)));
                    }
                }

                let agent_exists: bool = sqlx::query_scalar(
                    "SELECT EXISTS ( \
                       SELECT 1 \
                         FROM member m \
                         JOIN agent a \
                           ON a.workspace_id = m.workspace_id \
                          AND a.member_id = m.id \
                        WHERE m.workspace_id = $1 \
                          AND m.id = $2 \
                          AND m.kind = 'agent' \
                     )",
                )
                .bind(workspace_id)
                .bind(agent_id)
                .fetch_one(&mut *conn)
                .await?;
                if !agent_exists {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                }

                let snapshot =
                    load_channel_read_grant_state_in_tx(conn, workspace_id, channel_id, agent_id)
                        .await?;
                Ok(Ok(ChannelReadGrantResponse {
                    channel_id: channel_id.to_string(),
                    agent_member_id: agent_id.to_string(),
                    effective_tier: snapshot.effective_tier.as_str().to_string(),
                    grant: snapshot.live_grant.as_ref().map(channel_read_grant_dto),
                    last_revoked_at_ms: snapshot.last_revoked_at_ms,
                }))
            })
        })
        .await;

    let response = settle_db("channels.get_agent_read_grant", outcome)?;
    Ok(Json(response))
}

/// `PATCH /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant` —
/// downgrade an agent's channel read-grant tier (ADR-0229 D3 · R24, #6646).
///
/// * Full human app session only (agent bearers, work hosts, and developer
///   tokens are refused 403 before touching the database).
/// * Authorized only for a live admin of **this** channel or a workspace admin
///   seated in **this** channel (with R24's fallback to workspace admin when
///   neither exists on a public channel). Ordinary members, neighbor-channel
///   admins, guests, and the agent itself are refused with 0 writes and 0 audit
///   rows.
/// * Allowed on archived channels (narrowing safety action); widening is always
///   refused with 0 writes and 0 audit rows.
/// * Preserves `approved_at` and `approved_by_member_id` verbatim, and writes
///   exactly one audit row (`channel.agent_read_grant.downgraded`) when the
///   tier actually narrows.
pub async fn downgrade_agent_read_grant(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel, agent)): Path<(String, String, String)>,
    Json(request): Json<DowngradeChannelReadGrantRequest>,
) -> Result<Json<DowngradeChannelReadGrantResponse>, ApiError> {
    require_channel_read_grant_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let agent_id = path_uuid(&agent, "invalid agent id")?;
    let requested_tier = parse_read_tier_param(&request.tier)?;
    let access_layer_enabled = state.channel_access_layer_enabled;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<DowngradeChannelReadGrantResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // Lock order: workspace_membership -> channel -> live grant.
                let Some(ws_role_raw) = momo_auth::active_workspace_role_for_update(
                    conn,
                    workspace_id,
                    principal.member_id,
                )
                .await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                let ws_role = to_registration_caller_role(ws_role_raw);
                if ws_role == RegistrationCallerRole::Guest {
                    return Ok(Err(ApiError::forbidden(CHANNEL_READ_GRANT_FORBIDDEN)));
                }

                let ch_row = sqlx::query(
                    "SELECT c.kind::text AS kind, \
                            (c.archived_at IS NOT NULL) AS archived, \
                            actor_ms.role::text AS actor_channel_role, \
                            EXISTS ( \
                              SELECT 1 \
                                FROM membership cm \
                                JOIN member m \
                                  ON m.workspace_id = cm.workspace_id \
                                 AND m.id = cm.member_id \
                                 AND m.kind = 'human' \
                                 AND m.status = 'active' \
                                 AND m.deleted_at IS NULL \
                                JOIN workspace_membership wm \
                                  ON wm.workspace_id = m.workspace_id \
                                 AND wm.member_id = m.id \
                               WHERE cm.workspace_id = c.workspace_id \
                                 AND cm.channel_id = c.id \
                                 AND cm.left_at IS NULL \
                                 AND wm.role <> 'guest' \
                                 AND (cm.role IN ('owner', 'admin') OR wm.role IN ('owner', 'admin')) \
                            ) AS channel_has_in_channel_approver \
                       FROM channel c \
                       LEFT JOIN membership actor_ms \
                         ON actor_ms.workspace_id = c.workspace_id \
                        AND actor_ms.channel_id = c.id \
                        AND actor_ms.member_id = $3 \
                        AND actor_ms.left_at IS NULL \
                      WHERE c.workspace_id = $1 \
                        AND c.id = $2 \
                        AND c.kind IN ('public', 'private') \
                      FOR UPDATE OF c",
                )
                .bind(workspace_id)
                .bind(channel_id)
                .bind(principal.member_id)
                .fetch_optional(&mut *conn)
                .await?;

                let Some(ch_row) = ch_row else {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                };
                let kind_raw: String = ch_row.try_get("kind")?;
                let Some(kind) = ChannelReadGrantChannelKind::parse(&kind_raw) else {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                };
                let archived: bool = ch_row.try_get("archived")?;
                let actor_channel_role_raw: Option<String> =
                    ch_row.try_get("actor_channel_role")?;
                let actor_channel_role = actor_channel_role_raw
                    .as_deref()
                    .and_then(RegistrationCallerRole::parse);
                let has_approver: bool = ch_row.try_get("channel_has_in_channel_approver")?;

                match judge_channel_read_grant_manager_access(
                    ws_role,
                    kind,
                    actor_channel_role,
                    has_approver,
                ) {
                    ChannelReadGrantAccessVerdict::Allowed => {}
                    ChannelReadGrantAccessVerdict::NotFound => {
                        return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                    }
                    ChannelReadGrantAccessVerdict::Forbidden => {
                        return Ok(Err(ApiError::forbidden(CHANNEL_READ_GRANT_FORBIDDEN)));
                    }
                }

                let agent_exists: bool = sqlx::query_scalar(
                    "SELECT EXISTS ( \
                       SELECT 1 \
                         FROM member m \
                         JOIN agent a \
                           ON a.workspace_id = m.workspace_id \
                          AND a.member_id = m.id \
                        WHERE m.workspace_id = $1 \
                          AND m.id = $2 \
                          AND m.kind = 'agent' \
                     )",
                )
                .bind(workspace_id)
                .bind(agent_id)
                .fetch_one(&mut *conn)
                .await?;
                if !agent_exists {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                }

                let live_grant =
                    lock_live_channel_read_grant_in_tx(conn, workspace_id, channel_id, agent_id)
                        .await?;
                let current_tier = live_grant
                    .as_ref()
                    .map(|g| g.tier)
                    .unwrap_or(ChannelReadTier::MentionThread);

                match judge_tier_downgrade(current_tier, requested_tier) {
                    ChannelReadTierTransition::UpgradeForbidden => {
                        if !access_layer_enabled {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                CODE_CHANNEL_ACCESS_LAYER_DISABLED,
                                "channel access layer is currently disabled",
                            )));
                        }
                        if archived {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                CODE_CHANNEL_ARCHIVED,
                                "cannot widen a channel read grant on an archived channel",
                            )));
                        }
                        Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_READ_TIER_UPGRADE_NOT_ALLOWED,
                            "this endpoint only lowers a channel read tier",
                        )))
                    }
                    ChannelReadTierTransition::NoOp => {
                        Ok(Ok(DowngradeChannelReadGrantResponse {
                            channel_id: channel_id.to_string(),
                            agent_member_id: agent_id.to_string(),
                            previous_tier: current_tier.as_str().to_string(),
                            effective_tier: current_tier.as_str().to_string(),
                            changed: false,
                            grant: live_grant.as_ref().map(channel_read_grant_dto),
                        }))
                    }
                    ChannelReadTierTransition::Downgrade => {
                        let Some(grant) = live_grant else {
                            return Ok(Err(ApiError::internal(
                                "channels.downgrade_agent_read_grant",
                                "downgrade transition without live grant row",
                            )));
                        };
                        let Some(updated) = downgrade_channel_read_grant_in_tx(
                            conn,
                            workspace_id,
                            grant.id,
                            current_tier,
                            requested_tier,
                        )
                        .await?
                        else {
                            return Ok(Err(ApiError::internal(
                                "channels.downgrade_agent_read_grant",
                                "locked read grant vanished before downgrade update",
                            )));
                        };

                        momo_db::audit::write_audit(
                            conn,
                            &momo_db::audit::AuditEntry::new(
                                workspace_id,
                                AUDIT_CHANNEL_READ_GRANT_DOWNGRADED,
                            )
                            .by(principal.member_id)
                            .about(agent_id)
                            .target("channel", channel_id)
                            .via_token(via_token_id)
                            .with_schema(
                                AUDIT_CHANNEL_READ_GRANT_DOWNGRADED_SCHEMA,
                                serde_json::json!({
                                    "grantId": updated.id,
                                    "channelId": channel_id,
                                    "agentMemberId": agent_id,
                                    "previousTier": current_tier.as_str(),
                                    "newTier": updated.tier.as_str(),
                                    "approvedAtMs": updated.approved_at_ms,
                                }),
                            ),
                        )
                        .await?;

                        Ok(Ok(DowngradeChannelReadGrantResponse {
                            channel_id: channel_id.to_string(),
                            agent_member_id: agent_id.to_string(),
                            previous_tier: current_tier.as_str().to_string(),
                            effective_tier: updated.tier.as_str().to_string(),
                            changed: true,
                            grant: Some(channel_read_grant_dto(&updated)),
                        }))
                    }
                }
            })
        })
        .await;

    let response = settle_db("channels.downgrade_agent_read_grant", outcome)?;
    Ok(Json(response))
}

/// `DELETE /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant` —
/// directly revoke an agent's live channel read grant without inserting a
/// replacement row (ADR-0229 D2 R28 · D3, #7758).
///
/// * Full human app session only (agent bearers, work hosts, and narrow/dev
///   tokens are refused 403 before touching the database).
/// * Authorized for either this channel's approver (R24: channel admin,
///   in-channel workspace admin, or workspace admin fallback when zero active
///   in-channel approvers remain) OR the target agent's current active
///   non-guest human owner (resolved via [`load_agent_current_owner_in_tx`]:
///   `Personal` -> `owner_human_id`, `Team` -> active co-managing owner).
///   Ordinary members, neighbor-channel admins,
///   guests (including guest owners), agents, former owners after transfer,
///   and cross-workspace callers are refused with 0 writes and 0 audit rows.
/// * Allowed on archived channels and while `channel_access_layer_enabled` is
///   off (narrowing safety action).
/// * Idempotent when no live grant exists (`changed: false`, 0 writes, 0 audit).
/// * When a live grant is revoked, closes it via [`revoke_channel_read_grant_in_tx`]
///   and writes one `channel.agent_read_grant.revoked` audit row in the same tx.
pub async fn revoke_agent_read_grant(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel, agent)): Path<(String, String, String)>,
) -> Result<Json<RevokeChannelReadGrantResponse>, ApiError> {
    require_channel_read_grant_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let agent_id = path_uuid(&agent, "invalid agent id")?;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<RevokeChannelReadGrantResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // Lock order: workspace_membership -> channel -> live grant.
                let Some(ws_role_raw) = momo_auth::active_workspace_role_for_update(
                    conn,
                    workspace_id,
                    principal.member_id,
                )
                .await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                let ws_role = to_registration_caller_role(ws_role_raw);
                if ws_role == RegistrationCallerRole::Guest {
                    return Ok(Err(ApiError::forbidden(CHANNEL_READ_GRANT_FORBIDDEN)));
                }

                let ch_row = sqlx::query(
                    "SELECT c.kind::text AS kind, \
                            (c.archived_at IS NOT NULL) AS archived, \
                            actor_ms.role::text AS actor_channel_role, \
                            EXISTS ( \
                              SELECT 1 \
                                FROM membership cm \
                                JOIN member m \
                                  ON m.workspace_id = cm.workspace_id \
                                 AND m.id = cm.member_id \
                                 AND m.kind = 'human' \
                                 AND m.status = 'active' \
                                 AND m.deleted_at IS NULL \
                                JOIN workspace_membership wm \
                                  ON wm.workspace_id = m.workspace_id \
                                 AND wm.member_id = m.id \
                               WHERE cm.workspace_id = c.workspace_id \
                                 AND cm.channel_id = c.id \
                                 AND cm.left_at IS NULL \
                                 AND wm.role <> 'guest' \
                                 AND (cm.role IN ('owner', 'admin') OR wm.role IN ('owner', 'admin')) \
                            ) AS channel_has_in_channel_approver, \
                            ( \
                              EXISTS ( \
                                SELECT 1 \
                                  FROM membership am \
                                 WHERE am.workspace_id = c.workspace_id \
                                   AND am.channel_id = c.id \
                                   AND am.member_id = $4 \
                                   AND am.left_at IS NULL \
                              ) OR EXISTS ( \
                                SELECT 1 \
                                  FROM agent_channel_read_grant g \
                                 WHERE g.workspace_id = c.workspace_id \
                                   AND g.channel_id = c.id \
                                   AND g.agent_member_id = $4 \
                              ) \
                            ) AS agent_known_in_channel \
                       FROM channel c \
                       LEFT JOIN membership actor_ms \
                         ON actor_ms.workspace_id = c.workspace_id \
                        AND actor_ms.channel_id = c.id \
                        AND actor_ms.member_id = $3 \
                        AND actor_ms.left_at IS NULL \
                      WHERE c.workspace_id = $1 \
                        AND c.id = $2 \
                        AND c.kind IN ('public', 'private') \
                      FOR UPDATE OF c",
                )
                .bind(workspace_id)
                .bind(channel_id)
                .bind(principal.member_id)
                .bind(agent_id)
                .fetch_optional(&mut *conn)
                .await?;

                let Some(ch_row) = ch_row else {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                };
                let kind_raw: String = ch_row.try_get("kind")?;
                let Some(kind) = ChannelReadGrantChannelKind::parse(&kind_raw) else {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                };
                let archived: bool = ch_row.try_get("archived")?;
                let actor_channel_role_raw: Option<String> =
                    ch_row.try_get("actor_channel_role")?;
                let actor_channel_role = actor_channel_role_raw
                    .as_deref()
                    .and_then(RegistrationCallerRole::parse);
                let has_approver: bool = ch_row.try_get("channel_has_in_channel_approver")?;
                let agent_known_in_channel: bool = ch_row.try_get("agent_known_in_channel")?;

                let owner_lookup =
                    load_agent_current_owner_in_tx(conn, workspace_id, agent_id).await?;
                let actor_is_current_owner =
                    owner_lookup.flatten() == Some(principal.member_id);

                let authority = judge_channel_read_grant_revoke_access(
                    ws_role,
                    kind,
                    archived,
                    actor_channel_role,
                    has_approver,
                    actor_is_current_owner,
                    agent_known_in_channel,
                );
                let Some(authority_label) = authority.audit_label() else {
                    return Ok(Err(match authority {
                        ChannelReadGrantRevokeAuthority::NotFound => {
                            ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)
                        }
                        _ => ApiError::forbidden(CHANNEL_READ_GRANT_FORBIDDEN),
                    }));
                };
                if owner_lookup.is_none() {
                    return Ok(Err(ApiError::not_found(CHANNEL_READ_GRANT_NOT_FOUND)));
                }

                let live_grant =
                    lock_live_channel_read_grant_in_tx(conn, workspace_id, channel_id, agent_id)
                        .await?;
                let Some(live) = live_grant else {
                    let snapshot = load_channel_read_grant_state_in_tx(
                        conn,
                        workspace_id,
                        channel_id,
                        agent_id,
                    )
                    .await?;
                    return Ok(Ok(RevokeChannelReadGrantResponse {
                        channel_id: channel_id.to_string(),
                        agent_member_id: agent_id.to_string(),
                        previous_tier: ChannelReadTier::MentionThread.as_str().to_string(),
                        effective_tier: ChannelReadTier::MentionThread.as_str().to_string(),
                        changed: false,
                        revoked_grant: None,
                        last_revoked_at_ms: snapshot.last_revoked_at_ms,
                    }));
                };

                let Some(revoked) = revoke_channel_read_grant_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_id,
                    Some(principal.member_id),
                )
                .await?
                else {
                    return Ok(Err(ApiError::internal(
                        "channels.revoke_agent_read_grant",
                        "locked read grant vanished before revoke update",
                    )));
                };

                momo_db::audit::write_audit(
                    conn,
                    &momo_db::audit::AuditEntry::new(
                        workspace_id,
                        AUDIT_CHANNEL_READ_GRANT_REVOKED,
                    )
                    .by(principal.member_id)
                    .about(agent_id)
                    .target("channel", channel_id)
                    .via_token(via_token_id)
                    .with_schema(
                        AUDIT_CHANNEL_READ_GRANT_REVOKED_SCHEMA,
                        serde_json::json!({
                            "grantId": revoked.id,
                            "channelId": channel_id,
                            "agentMemberId": agent_id,
                            "previousTier": live.tier.as_str(),
                            "effectiveTier": ChannelReadTier::MentionThread.as_str(),
                            "approvedAtMs": revoked.approved_at_ms,
                            "revokedAtMs": revoked.revoked_at_ms,
                            "authority": authority_label,
                        }),
                    ),
                )
                .await?;

                Ok(Ok(RevokeChannelReadGrantResponse {
                    channel_id: channel_id.to_string(),
                    agent_member_id: agent_id.to_string(),
                    previous_tier: live.tier.as_str().to_string(),
                    effective_tier: ChannelReadTier::MentionThread.as_str().to_string(),
                    changed: true,
                    revoked_grant: Some(channel_read_grant_dto(&revoked)),
                    last_revoked_at_ms: revoked.revoked_at_ms,
                }))
            })
        })
        .await;

    let response = settle_db("channels.revoke_agent_read_grant", outcome)?;
    Ok(Json(response))
}

/// `DELETE /v1/workspaces/{ws}/channels/{ch}/members/{member}` — the other half
/// (Swift `ChannelRoutes.removeMember`, :318-373).
///
/// Removing an agent is how an operator says "not in this room" without pausing
/// it everywhere: `pause` is workspace-wide and answers every mention with a
/// visible system line, while leaving a channel is silent and local. Both exist
/// because they are different statements to the team.
///
/// An outside agent's approval for this channel ends with its seat (ADR-0162 증보 20 SY4,
/// #8092): the next seat here is asked for again.
///
/// 404 — not 204 — when there is no live membership: "already gone" and "you
/// named the wrong channel" must not look identical to the caller.
pub async fn remove_member(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel, member)): Path<(String, String, String)>,
) -> Result<Json<ChannelMembershipResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let member_id = path_uuid(&member, "invalid member id")?;
    let handoff_notifications_enabled = state.work_item_handoff_notifications_enabled;
    let message_refs_enabled = state.message_refs_enabled;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<ChannelMembership> = once_more_if_deadlocked(|| {
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // 1. Refuse unauthorized callers before taking the workspace membership lock.
                let Some(role_of_actor) =
                    active_workspace_role(conn, workspace_id, principal.member_id).await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                if !role_of_actor.is_admin() {
                    return Ok(Err(ApiError::forbidden(
                        "workspace owner or admin role required",
                    )));
                }
                // 2. Serialize with workspace departures, channel leaves, and role changes (#6564).
                momo_settings::lock_membership_mutation(conn, workspace_id).await?;
                let Some(role_of_actor) =
                    active_workspace_role(conn, workspace_id, principal.member_id).await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                if !role_of_actor.is_admin() {
                    return Ok(Err(ApiError::forbidden(
                        "workspace owner or admin role required",
                    )));
                }
                // 3. A result or a stop takes its run before the counter, then the hosted
                // connection and membership. Keep that order while the seat is still live.
                let agent: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM member WHERE workspace_id = $1 AND id = $2 AND kind = 'agent')",
                )
                .bind(workspace_id)
                .bind(member_id)
                .fetch_one(&mut *conn)
                .await?;
                if agent {
                    super::agent_runs::lock_seat_runs_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        channel_id,
                        true,
                    )
                    .await?;
                    momo_messaging::lock_channel_counter_in_tx(conn, channel_id).await?;
                }
                let connection =
                    lock_live_hosted_connection_in_tx(conn, workspace_id, member_id).await?;
                if agent {
                    // A refusal commits, so prove and lock the exact removable seat before
                    // writing anything. The hosted stop reference still needs this seat.
                    let seated = sqlx::query(
                        "SELECT 1 FROM membership ms JOIN channel c ON c.workspace_id = ms.workspace_id AND c.id = ms.channel_id \
                          WHERE ms.workspace_id = $1 AND ms.channel_id = $2 AND ms.member_id = $3 AND ms.left_at IS NULL \
                            AND c.kind IN ('public','private') AND c.archived_at IS NULL \
                          FOR SHARE OF c FOR UPDATE OF ms",
                    )
                    .bind(workspace_id)
                    .bind(channel_id)
                    .bind(member_id)
                    .fetch_optional(&mut *conn)
                    .await?;
                    if seated.is_none() {
                        return Ok(Err(ApiError::not_found("active channel membership not found")));
                    }
                    super::agent_runs::cancel_agent_runs_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        Some(channel_id),
                        true,
                        principal.member_id,
                        message_refs_enabled,
                    )
                    .await?;
                }
                match remove_channel_member_in_tx(conn, workspace_id, channel_id, member_id).await?
                {
                    Some(membership) => {
                        if let Some(connection) = &connection {
                            let seat = Seat {
                                workspace_id,
                                channel_id,
                                agent_member_id: member_id,
                                actor_member_id: principal.member_id,
                                via_token_id,
                            };
                            hosted_seat_approval::end_with_seat_in_tx(conn, &seat, connection)
                                .await?;
                        }
                        // ADR-0229 D3 · R28 (#7437): revoking any live channel read grant on
                        // removal keeps re-joining without a tier from reviving an earlier grant
                        // and lets a subsequent direct-add with a chosen tier succeed.
                        revoke_channel_read_grant_in_tx(
                            conn,
                            workspace_id,
                            channel_id,
                            member_id,
                            Some(principal.member_id),
                        )
                        .await?;
                        // ADR-0162 증보 18 IV4: the removed member's unentered invites to this
                        // channel end in this transaction.
                        super::agent_invites::close_invites_of_departed_inviter_in_tx(
                            conn,
                            workspace_id,
                            member_id,
                            Some(channel_id),
                        )
                        .await?;
                        // ADR-0204 증보 8 R3 (#7520): close removed member's active Live Activities in this channel.
                        momo_push::end_channel_member_live_activities_in_tx(
                            conn,
                            workspace_id,
                            channel_id,
                            member_id,
                        )
                        .await?;
                        super::webhooks::pause_webhooks_and_notify_admins_in_tx(
                            conn,
                            workspace_id,
                            Some(channel_id),
                            member_id,
                            momo_webhook::AssigneePauseReason::ChannelLeft,
                            principal.member_id,
                            via_token_id,
                        )
                        .await?;
                        momo_webhook::reconcile_subscriptions_after_admin_loss_in_tx(
                            conn,
                            workspace_id,
                            member_id,
                            Some(channel_id),
                        )
                        .await?;
                        super::work_item_handoffs::ensure_no_admin_notices_after_manager_loss_in_tx(
                            conn,
                            workspace_id,
                            member_id,
                            uuid::Uuid::new_v4(),
                            Some(channel_id),
                            handoff_notifications_enabled,
                        )
                        .await?;
                        Ok(Ok(membership))
                    }
                    None => Ok(Err(ApiError::not_found(
                        "active channel membership not found",
                    ))),
                }
            })
        })
    })
    .await;

    let membership =
        super::work_item_handoffs::settle_work_item_db("channels.remove_member", outcome)?;
    Ok(Json(ChannelMembershipResponse {
        membership: membership_dto(&membership),
        read_grant: None,
        hosted_approval: None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_messaging::{ChannelKind, CHANNEL_LIST_LIMIT_DEFAULT, CHANNEL_LIST_LIMIT_MAX};
    use uuid::Uuid;

    fn query(limit: Option<&str>, archived: Option<&str>) -> ChannelListQuery {
        ChannelListQuery {
            limit: limit.map(str::to_string),
            include_archived: archived.map(str::to_string),
            include_archived_camel: None,
        }
    }

    #[test]
    fn the_limit_falls_back_rather_than_rejecting() {
        assert_eq!(query(None, None).limit(), CHANNEL_LIST_LIMIT_DEFAULT);
        assert_eq!(
            query(Some("nope"), None).limit(),
            CHANNEL_LIST_LIMIT_DEFAULT
        );
        assert_eq!(query(Some("25"), None).limit(), 25);
        assert_eq!(query(Some("9999"), None).limit(), CHANNEL_LIST_LIMIT_MAX);
    }

    #[test]
    fn archived_channels_stay_out_unless_asked_for_by_name() {
        assert!(!query(None, None).include_archived());
        assert!(!query(None, Some("1")).include_archived());
        assert!(query(None, Some("true")).include_archived());
        let camel = ChannelListQuery {
            limit: None,
            include_archived: None,
            include_archived_camel: Some("true".to_string()),
        };
        assert!(camel.include_archived(), "Swift accepts both spellings");
    }

    /// A public channel must not grow a roster it did not fetch, and a live
    /// channel must not carry an `archivedAtMs`. Both are fields the sidebar
    /// branches on.
    #[test]
    fn a_public_channel_carries_no_roster_and_no_archive_stamp() {
        let summary = ChannelSummary {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            kind: ChannelKind::Public,
            name: Some("general".into()),
            topic: None,
            dm_key: None,
            is_group: false,
            member_ids: vec![],
            created_by: Some(Uuid::from_u128(3)),
            archived_at_ms: None,
            browse_listed: true,
            is_default: true,
            muted: false,
            muted_until_ms: None,
            active_huddle: None,
            icon: None,
        };
        let json = serde_json::to_value(channel_dto(&summary)).expect("serialize");
        assert_eq!(json["kind"], "public");
        assert_eq!(json["name"], "general");
        assert_eq!(json["memberIds"].as_array().expect("array").len(), 0);
        assert_eq!(json["muted"], false);
        // ADR-0224 D2·D6: both marks travel on every row, by these names.
        assert_eq!(json["browseListed"], true);
        assert_eq!(json["isDefault"], true);
        assert!(json.get("topic").is_none(), "null optionals are omitted");
        assert!(json.get("dmKey").is_none());
        assert!(
            json.get("icon").is_none(),
            "unset channel icon omits the key rather than emitting null: {json}"
        );
        assert!(
            json.get("archivedAtMs").is_none(),
            "the web sidebar filters on `archivedAtMs === undefined`: {json}"
        );
        assert!(
            json.get("mutedUntilMs").is_none(),
            "no timed mute in progress, no end — the key is omitted, never `null`: {json}"
        );
    }

    /// A freshly created channel is described exactly like a listed one, plus
    /// the creator's membership — the client reads `CreatedChannel` as
    /// `{channel, creatorMembership}` and renders the channel from the first
    /// half without re-listing.
    #[test]
    fn a_created_channel_answers_with_the_creators_membership() {
        let channel = ChannelSummary {
            id: Uuid::from_u128(11),
            workspace_id: Uuid::from_u128(2),
            kind: ChannelKind::Private,
            name: Some("dogfood".into()),
            topic: Some("도그푸딩 1차".into()),
            dm_key: None,
            is_group: false,
            member_ids: vec![],
            created_by: Some(Uuid::from_u128(7)),
            archived_at_ms: None,
            browse_listed: false,
            is_default: false,
            muted: false,
            muted_until_ms: None,
            active_huddle: None,
            icon: None,
        };
        let membership = ChannelMembership {
            id: Uuid::from_u128(12),
            workspace_id: Uuid::from_u128(2),
            channel_id: Uuid::from_u128(11),
            member_id: Uuid::from_u128(7),
            role: "owner".into(),
            joined_at_ms: 1_700_000_000_000,
            left_at_ms: None,
        };
        let json = serde_json::to_value(CreateChannelResponse {
            channel: channel_dto(&channel),
            creator_membership: membership_dto(&membership),
        })
        .expect("serialize");

        assert_eq!(json["channel"]["kind"], "private");
        assert_eq!(json["channel"]["name"], "dogfood");
        assert_eq!(
            json["channel"]["muted"], false,
            "nobody can have muted a channel that did not exist"
        );
        assert!(
            json["channel"].get("archivedAtMs").is_none(),
            "a new channel is not archived: {json}"
        );
        assert_eq!(
            json["creatorMembership"]["role"], "owner",
            "the creator owns the channel it just made"
        );
        assert_eq!(
            json["creatorMembership"]["memberId"],
            Uuid::from_u128(7).to_string()
        );
        assert!(
            json["creatorMembership"].get("leftAtMs").is_none(),
            "{json}"
        );
    }

    /// The mute body is closed-world and carries no actor: a `memberId` here
    /// would let one member silence another.
    #[test]
    fn the_mute_request_names_only_the_flag() {
        let parsed: UpdateNotificationPrefRequest =
            serde_json::from_value(serde_json::json!({"muted": true})).expect("muted");
        assert!(parsed.muted);
        assert_eq!(parsed.muted_until_ms, None, "the old body has no end");
        assert!(
            serde_json::from_value::<UpdateNotificationPrefRequest>(
                serde_json::json!({"muted": true, "memberId": Uuid::from_u128(9)})
            )
            .is_err(),
            "a caller must not be able to mute someone else"
        );
        assert_eq!(
            serde_json::to_value(NotificationPrefResponse {
                muted: false,
                muted_until_ms: None,
            })
            .expect("serialize"),
            serde_json::json!({"muted": false})
        );
    }

    /// ADR-0206 D12 (#4343): the end is one optional int64 beside `muted`. Absent and `null` are
    /// both open-ended, so every body an older client sends parses as it always did; `level` is
    /// the channel-level slice's and stays an unknown field here.
    #[test]
    fn the_mute_request_takes_an_optional_end_and_not_a_level_yet() {
        let parse =
            |body: serde_json::Value| serde_json::from_value::<UpdateNotificationPrefRequest>(body);
        assert_eq!(
            parse(serde_json::json!({"muted": true, "mutedUntilMs": 1_800_000_000_000_i64}))
                .expect("timed")
                .muted_until_ms,
            Some(1_800_000_000_000)
        );
        assert_eq!(
            parse(serde_json::json!({"muted": true, "mutedUntilMs": null}))
                .expect("null end")
                .muted_until_ms,
            None
        );
        assert!(
            parse(serde_json::json!({"muted": true, "level": "none"})).is_err(),
            "`level` is not opened by this slice"
        );
        assert!(
            parse(serde_json::json!({"muted": true, "muted_until_ms": 5})).is_err(),
            "the wire spelling is camelCase only"
        );
        for not_an_int in [
            serde_json::json!("soon"),
            serde_json::json!(1.5),
            serde_json::json!(true),
        ] {
            assert!(
                parse(serde_json::json!({"muted": true, "mutedUntilMs": not_an_int})).is_err(),
                "the end is an integer or nothing"
            );
        }
    }

    /// The answer names its end only while a timed mute runs: an open-ended mute and an un-mute
    /// answer exactly what they always did, with no `mutedUntilMs` key (never `null`).
    #[test]
    fn the_mute_response_names_its_end_only_when_there_is_one() {
        assert_eq!(
            serde_json::to_value(NotificationPrefResponse {
                muted: true,
                muted_until_ms: None,
            })
            .expect("serialize"),
            serde_json::json!({"muted": true})
        );
        assert_eq!(
            serde_json::to_value(NotificationPrefResponse {
                muted: true,
                muted_until_ms: Some(1_800_000_000_000),
            })
            .expect("serialize"),
            serde_json::json!({"muted": true, "mutedUntilMs": 1_800_000_000_000_i64})
        );
    }

    /// A refused window is a 400; the two a client branches on carry their machine code, the
    /// deadline-on-an-un-mute does not.
    #[test]
    fn a_refused_mute_window_is_a_400_with_the_code_a_client_branches_on() {
        let past = muted_until_error(MutedUntilInvalid::InPast);
        assert_eq!(past.status, StatusCode::BAD_REQUEST);
        assert_eq!(past.code, Some("muted_until_in_past"));
        let far = muted_until_error(MutedUntilInvalid::TooFar);
        assert_eq!(far.status, StatusCode::BAD_REQUEST);
        assert_eq!(far.code, Some("muted_until_too_far"));
        let not_muted = muted_until_error(MutedUntilInvalid::NotMuted);
        assert_eq!(not_muted.status, StatusCode::BAD_REQUEST);
        assert_eq!(not_muted.code, None);
    }

    /// The create body is closed-world too: a dropped `kind` would create a
    /// public channel someone asked to be private.
    #[test]
    fn the_create_request_refuses_keys_it_would_have_to_drop() {
        let parsed: CreateChannelRequest =
            serde_json::from_value(serde_json::json!({"kind": "public", "name": "general"}))
                .expect("minimal body");
        assert_eq!(parsed.kind, "public");
        assert!(parsed.topic.is_none());
        assert!(
            serde_json::from_value::<CreateChannelRequest>(
                serde_json::json!({"kind": "public", "name": "g", "memberIds": ["x"]})
            )
            .is_err(),
            "an unknown key is a 400, never a silently dropped intent"
        );
    }

    /// Swift's decoder accepts both spellings of the id and defaults the role,
    /// and the body stays closed-world otherwise.
    #[test]
    fn the_add_member_request_takes_either_spelling_of_the_id() {
        let member = Uuid::from_u128(42);
        let camel: AddChannelMemberRequest =
            serde_json::from_value(serde_json::json!({"memberId": member})).expect("camelCase");
        assert_eq!(camel.member_id, member);
        assert!(camel.role.is_none(), "an absent role means `member`");
        assert_eq!(
            normalize_membership_role(camel.role.as_deref()),
            Ok("member")
        );

        let snake: AddChannelMemberRequest =
            serde_json::from_value(serde_json::json!({"member_id": member, "role": "guest"}))
                .expect("Swift decodes member_id too");
        assert_eq!(snake.member_id, member);
        assert_eq!(
            normalize_membership_role(snake.role.as_deref()),
            Ok("guest")
        );

        assert!(
            serde_json::from_value::<AddChannelMemberRequest>(
                serde_json::json!({"memberId": member, "notify": false})
            )
            .is_err(),
            "an unknown key is a 400, never a silently dropped intent"
        );
        assert!(
            serde_json::from_value::<AddChannelMemberRequest>(serde_json::json!({"role": "admin"}))
                .is_err(),
            "there is no default member to add"
        );

        let with_camel_tier: AddChannelMemberRequest = serde_json::from_value(
            serde_json::json!({"memberId": member, "readTier": "since_approved"}),
        )
        .expect("camelCase readTier");
        assert_eq!(with_camel_tier.read_tier.as_deref(), Some("since_approved"));

        let with_snake_tier: AddChannelMemberRequest = serde_json::from_value(
            serde_json::json!({"member_id": member, "read_tier": "history"}),
        )
        .expect("snake_case read_tier");
        assert_eq!(with_snake_tier.read_tier.as_deref(), Some("history"));

        let dg: DowngradeChannelReadGrantRequest =
            serde_json::from_value(serde_json::json!({"tier": "mention_thread"}))
                .expect("downgrade payload");
        assert_eq!(dg.tier, "mention_thread");
        assert!(
            serde_json::from_value::<DowngradeChannelReadGrantRequest>(
                serde_json::json!({"tier": "since_approved", "approvedAtMs": 0})
            )
            .is_err(),
            "downgrade request must reject approvedAtMs and any unknown key"
        );
    }

    /// The removal answers with the closed row, so a client can render the
    /// departure without a re-read — and `leftAtMs` is what distinguishes it
    /// from an add.
    #[test]
    fn a_removed_membership_answers_with_its_departure_stamp() {
        let membership = ChannelMembership {
            id: Uuid::from_u128(21),
            workspace_id: Uuid::from_u128(2),
            channel_id: Uuid::from_u128(11),
            member_id: Uuid::from_u128(7),
            role: "member".into(),
            joined_at_ms: 1_700_000_000_000,
            left_at_ms: Some(1_700_000_100_000),
        };
        let json = serde_json::to_value(ChannelMembershipResponse {
            membership: membership_dto(&membership),
            read_grant: None,
            hosted_approval: None,
        })
        .expect("serialize");
        assert!(
            json.get("readGrant").is_none() && json.get("hostedApproval").is_none(),
            "membership-only responses omit readGrant and hostedApproval for wire parity"
        );
        assert_eq!(
            json["membership"]["memberId"],
            Uuid::from_u128(7).to_string()
        );
        assert_eq!(
            json["membership"]["leftAtMs"],
            serde_json::json!(1_700_000_100_000_i64)
        );
        assert_eq!(json["membership"]["role"], "member");
    }

    #[test]
    fn a_dm_row_carries_its_pair_and_key() {
        let summary = ChannelSummary {
            id: Uuid::from_u128(4),
            workspace_id: Uuid::from_u128(2),
            kind: ChannelKind::Dm,
            name: None,
            topic: None,
            dm_key: Some("deadbeef".into()),
            is_group: false,
            member_ids: vec![Uuid::from_u128(5), Uuid::from_u128(6)],
            created_by: None,
            archived_at_ms: None,
            browse_listed: false,
            is_default: false,
            muted: true,
            muted_until_ms: Some(1_800_000_000_000),
            active_huddle: None,
            icon: None,
        };
        let json = serde_json::to_value(channel_dto(&summary)).expect("serialize");
        assert_eq!(json["kind"], "dm");
        assert_eq!(json["dmKey"], "deadbeef");
        assert_eq!(json["isGroup"], false);
        assert_eq!(json["memberIds"].as_array().expect("array").len(), 2);
        assert_eq!(json["muted"], true);
        assert_eq!(
            json["browseListed"], false,
            "present and false, never omitted: {json}"
        );
        assert_eq!(json["isDefault"], false, "present and false: {json}");
        assert_eq!(
            json["mutedUntilMs"],
            serde_json::json!(1_800_000_000_000_i64),
            "a timed mute in progress travels with its row"
        );
    }

    #[test]
    fn unarchive_body_parser_accepts_empty_and_valid_names_and_refuses_bad_shapes() {
        assert_eq!(parse_unarchive_name(b"").unwrap(), None);
        assert_eq!(parse_unarchive_name(b"   \n\t ").unwrap(), None);
        assert_eq!(parse_unarchive_name(b"{}").unwrap(), None);
        assert_eq!(parse_unarchive_name(br#"{"name": null}"#).unwrap(), None);
        assert_eq!(
            parse_unarchive_name(r#"{"name": " 디자인 리뷰 2 "}"#.as_bytes()).unwrap(),
            Some("디자인-리뷰-2".to_string())
        );

        for invalid in [
            b"not json".as_slice(),
            b"[]",
            b"123",
            br#"{"extra": true}"#,
            br#"{"name": "ok", "extra": 1}"#,
            br#"{"name": 42}"#,
            br#"{"name": ""}"#,
            br#"{"name": "   "}"#,
            br#"{"name": "-bad"}"#,
            br#"{"name": "bad!name"}"#,
        ] {
            let err = parse_unarchive_name(invalid).expect_err("must reject invalid body");
            assert_eq!(
                err.status,
                StatusCode::BAD_REQUEST,
                "invalid input {:?} must return 400",
                String::from_utf8_lossy(invalid)
            );
        }
    }

    #[test]
    fn channel_archive_session_gate_requires_human_and_full_person_session() {
        use momo_auth::PrincipalKind;

        let make = |kind| Principal {
            workspace_id: Uuid::from_u128(1),
            member_id: Uuid::from_u128(2),
            kind,
            token_id: Some(Uuid::from_u128(3)),
            scopes: vec![],
        };
        assert!(require_channel_archive_session(
            &make(PrincipalKind::Human),
            Some(Extension(FullPersonSession)),
        )
        .is_ok());

        for (kind, full) in [
            (PrincipalKind::Human, None),
            (PrincipalKind::Agent, Some(Extension(FullPersonSession))),
            (PrincipalKind::Agent, None),
            (PrincipalKind::WorkHost, Some(Extension(FullPersonSession))),
            (PrincipalKind::WorkHost, None),
        ] {
            let err = require_channel_archive_session(&make(kind), full)
                .expect_err("non-full or non-human session must be refused");
            assert_eq!(err.status, StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn channel_patch_parser_accepts_closed_icons_and_null_and_refuses_bad_values() {
        let valid_uuid = Uuid::from_u128(0x0195_0000_0000_7000_8000_0000_0000_0007);

        let emoji = parse_channel_patch(&serde_json::json!({
            "icon": {"kind": "emoji", "value": "\u{1F680}"}
        }))
        .expect("valid emoji patch");
        assert_eq!(
            emoji.icon,
            Some(Some(ChannelIcon::Emoji {
                value: "\u{1F680}".to_string()
            }))
        );

        let expr = parse_channel_patch(&serde_json::json!({
            "icon": {"kind": "expression", "id": valid_uuid.to_string()}
        }))
        .expect("valid expression patch");
        assert_eq!(
            expr.icon,
            Some(Some(ChannelIcon::Expression { id: valid_uuid }))
        );

        let clear = parse_channel_patch(&serde_json::json!({"icon": null}))
            .expect("clearing icon with null");
        assert_eq!(clear.icon, Some(None));

        for bad in [
            serde_json::json!({"icon": "<svg/>"}),
            serde_json::json!({"icon": "https://example.test/icon.png"}),
            serde_json::json!({"icon": {"kind": "icon", "name": "rocket", "tone": "#FF0000"}}),
            serde_json::json!({"icon": {"kind": "svg", "value": "<svg/>"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F680}", "extra": 1}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "a".repeat(260)}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F680}a"}}),
            serde_json::json!({"icon": {"kind": "icon", "name": "rocket", "tone": "signal"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F512}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F512}\u{FE0F}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F511}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F5DD}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F5DD}\u{FE0F}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F6E1}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F6E1}\u{FE0F}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0075}\u{E0073}\u{E0074}\u{E0078}\u{E007F}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0047}\u{E0042}\u{E0045}\u{E004E}\u{E0047}\u{E007F}"}}),
            serde_json::json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0020}\u{E007F}"}}),
        ] {
            let err = parse_channel_patch(&bad).expect_err("must reject invalid icon");
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "input: {bad}");
            assert_eq!(err.message, CHANNEL_ICON_INVALID, "input: {bad}");
        }
    }

    #[test]
    fn channel_and_browse_dtos_emit_icon_only_when_present() {
        let icon = ChannelIcon::Emoji {
            value: "\u{1F680}".to_string(),
        };
        let with_icon = ChannelSummary {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            kind: ChannelKind::Public,
            name: Some("launch".into()),
            topic: None,
            dm_key: None,
            is_group: false,
            member_ids: vec![],
            created_by: None,
            archived_at_ms: None,
            browse_listed: true,
            is_default: false,
            muted: false,
            muted_until_ms: None,
            active_huddle: None,
            icon: Some(icon.clone()),
        };
        let json_ch = serde_json::to_value(channel_dto(&with_icon)).expect("serialize channel");
        assert_eq!(
            json_ch["icon"],
            serde_json::json!({"kind": "emoji", "value": "\u{1F680}"})
        );

        let browse_with = BrowsableChannel {
            id: Uuid::from_u128(1),
            name: "launch".into(),
            topic: None,
            member_count: 3,
            is_member: true,
            is_default: false,
            icon: Some(icon),
            sort_name: "launch".into(),
        };
        let json_browse = serde_json::to_value(browse_dto(&browse_with)).expect("serialize browse");
        assert_eq!(
            json_browse["icon"],
            serde_json::json!({"kind": "emoji", "value": "\u{1F680}"})
        );

        let browse_without = BrowsableChannel {
            icon: None,
            ..browse_with
        };
        let json_browse_none =
            serde_json::to_value(browse_dto(&browse_without)).expect("serialize browse");
        assert!(json_browse_none.get("icon").is_none());
    }
}
