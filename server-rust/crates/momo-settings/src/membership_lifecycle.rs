//! ADR-0128 D2/D3 membership lifecycle mutations.
//!
//! Port of Swift `MemberLifecycleRoutes` domain writes. Authorization is judged
//! here — actor and target roles are loaded in the same tenant transaction —
//! so a route-layer admin check is never the authority (#1798 pattern).
//!
//! ## The order inside a mutation (#4636)
//!
//! 1. **A caller who may not do this at all is refused first, by a read that takes no lock.**
//!    Suspending, reinstating, removing and changing a role take the workspace's membership
//!    lock exclusively, and the doors anyone can knock on (login, join) do not wait for that
//!    lock: they answer 503 while it is held. A request that is going to be refused anyway
//!    must therefore not be able to hold it, or any member could keep every new sign-in of
//!    the workspace waiting just by sending requests that fail. The refusal is the one the
//!    authoritative check below would give, from the same function.
//! 2. **The lock is taken, and then the same check is made again under it**, with the rows
//!    locked. That second answer is the one that counts: it is the first statement that
//!    can rely on what it read, because nothing can change the workspace's membership
//!    underneath it.
//!
//! A route that takes the lock itself, because it has rows of its own to lock before the mutation's,
//! owes step 1 too: `precheck_member_status_change_in_tx` / `precheck_member_removal_in_tx` first.
//!
//! What remains refusable *under* the lock — hierarchy, last owner, the status already
//! being what was asked — is reachable only by someone who may manage members.

use momo_auth::{
    active_workspace_role, active_workspace_role_for_update, revoke_member_dev_access_in_tx,
    WorkspaceRole,
};
use momo_db::{DbError, PgConnection};
use sqlx::Row;
use uuid::Uuid;

use crate::join::{normalized_join_email, normalized_requested_handle, JoinSpecInvalid};
use crate::workspace::{
    lock_membership_mutation, revoke_member_tokens_in_tx, terminate_workspace_membership_in_tx,
    workspace_has_another_active_owner, RevokedTokens,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MembershipLifecycleError {
    NotActiveMember,
    WorkspaceAdminRequired,
    ChannelAdminRequired,
    CannotManageSelf,
    CannotManageEqualOrHigher,
    AdminsCannotGrantAdminOrOwner,
    MemberNotFound,
    ChannelMembershipNotFound,
    BanNotFound,
    DirectMessageLeaveForbidden,
    LastOwner,
    StatusMustBe(&'static str),
    BanExists,
    InvalidStoredRole,
    EmailOrHandleRequired,
    InvalidEmail,
    InvalidHandle,
    AgentRoleImmutable,
    OwnerDisabledCannotAdminReinstate,
}

impl MembershipLifecycleError {
    pub fn as_swift_message(&self) -> &'static str {
        match self {
            Self::NotActiveMember => "not an active workspace member",
            Self::WorkspaceAdminRequired => "workspace admin required",
            Self::ChannelAdminRequired => "channel admin required",
            Self::CannotManageSelf => "members cannot manage themselves",
            Self::CannotManageEqualOrHigher => "cannot manage an equal or higher role",
            Self::AdminsCannotGrantAdminOrOwner => "admins cannot grant admin or owner",
            Self::MemberNotFound => "workspace member not found",
            Self::ChannelMembershipNotFound => "active channel membership not found",
            Self::BanNotFound => "ban not found",
            Self::DirectMessageLeaveForbidden => "direct message channels cannot be left",
            Self::LastOwner => "workspace must retain at least one owner",
            Self::StatusMustBe("active") => "member status must be active",
            Self::StatusMustBe("suspended") => "member status must be suspended",
            Self::StatusMustBe(_) => "member status must be active",
            Self::BanExists => "matching workspace ban already exists",
            Self::InvalidStoredRole => "invalid stored workspace role",
            Self::EmailOrHandleRequired => "email or handle is required",
            Self::InvalidEmail => "email is invalid",
            Self::InvalidHandle => "handle must be 2-32 chars of a-z, 0-9, _ or -",
            Self::AgentRoleImmutable => "agent roles are fixed to member",
            Self::OwnerDisabledCannotAdminReinstate => {
                "cannot reinstate a personal agent disabled by its owner"
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusTransition {
    Suspend,
    Reinstate,
}

impl StatusTransition {
    pub fn expected(self) -> &'static str {
        match self {
            Self::Suspend => "active",
            Self::Reinstate => "suspended",
        }
    }

    pub fn next(self) -> &'static str {
        match self {
            Self::Suspend => "suspended",
            Self::Reinstate => "active",
        }
    }

    pub fn action(self) -> &'static str {
        match self {
            Self::Suspend => "member.suspended",
            Self::Reinstate => "member.reinstated",
        }
    }
}

#[derive(Debug, Clone)]
pub struct MembershipTarget {
    pub membership_id: Uuid,
    pub role: WorkspaceRole,
    pub kind: String,
    pub status: String,
    pub email: Option<String>,
    pub handle: String,
}

#[derive(Debug, Clone)]
pub struct RoleChangeApplied {
    pub membership_id: Uuid,
    pub old_role: WorkspaceRole,
    pub new_role: WorkspaceRole,
}

#[derive(Debug, Clone)]
pub struct ChannelRoleApplied {
    pub membership_id: Uuid,
    pub channel_id: Uuid,
    pub old_role: WorkspaceRole,
    pub new_role: WorkspaceRole,
}

#[derive(Debug, Clone)]
pub struct StatusChangeApplied {
    pub old_status: String,
    pub new_status: String,
    pub revoked: RevokedTokens,
}

#[derive(Debug, Clone)]
pub struct RemoveApplied {
    pub left_channels: Vec<Uuid>,
    pub old_status: String,
    pub banned: bool,
    pub revoked: RevokedTokens,
}

#[derive(Debug, Clone)]
pub struct BanRecord {
    pub id: Uuid,
    pub email: Option<String>,
    pub handle: Option<String>,
    pub created_by: Uuid,
    pub reason: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct ChannelLeaveApplied {
    pub membership_id: Uuid,
    pub channel_id: Uuid,
    pub kind: String,
    pub archived: bool,
}

pub fn normalized_reason(raw: Option<&str>) -> Option<String> {
    let value = raw?.trim();
    if value.is_empty() {
        return None;
    }
    Some(value.chars().take(500).collect())
}

pub fn normalize_ban_identity(
    email: Option<&str>,
    handle: Option<&str>,
) -> Result<(Option<String>, Option<String>), MembershipLifecycleError> {
    let email = match email {
        Some(raw) => Some(normalized_join_email(raw).map_err(|error| match error {
            JoinSpecInvalid::Email => MembershipLifecycleError::InvalidEmail,
            _ => MembershipLifecycleError::InvalidEmail,
        })?),
        None => None,
    };
    let handle = match handle {
        Some(raw) => normalized_requested_handle(Some(raw)).map_err(|error| match error {
            JoinSpecInvalid::Handle => MembershipLifecycleError::InvalidHandle,
            _ => MembershipLifecycleError::InvalidHandle,
        })?,
        None => None,
    };
    if email.is_none() && handle.is_none() {
        return Err(MembershipLifecycleError::EmailOrHandleRequired);
    }
    Ok((email, handle))
}

async fn require_active_member(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    for_update: bool,
) -> Result<Result<WorkspaceRole, MembershipLifecycleError>, DbError> {
    let role = if for_update {
        active_workspace_role_for_update(conn, workspace_id, member_id).await?
    } else {
        active_workspace_role(conn, workspace_id, member_id).await?
    };
    Ok(match role {
        Some(role) => Ok(role),
        None => Err(MembershipLifecycleError::NotActiveMember),
    })
}

async fn require_workspace_admin(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    for_update: bool,
) -> Result<Result<WorkspaceRole, MembershipLifecycleError>, DbError> {
    Ok(
        match require_active_member(conn, workspace_id, member_id, for_update).await? {
            Ok(role) if role.is_admin() => Ok(role),
            Ok(_) => Err(MembershipLifecycleError::WorkspaceAdminRequired),
            Err(error) => Err(error),
        },
    )
}

async fn load_target(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<MembershipTarget, MembershipLifecycleError>, DbError> {
    // Lock `wm` `FOR UPDATE` (removal deletes it), but keep `m` at `FOR NO KEY UPDATE`:
    // lifecycle writes only touch non-key `member` columns (`status`, `updated_at`), so
    // concurrent mutations/reads stay serialized while child-table FK `FOR KEY SHARE`
    // (`message.author_member_id -> member(id)`) is not blocked when the same transaction
    // posts a no-admin channel notice (`channel_seq`).
    let row = sqlx::query(
        "SELECT wm.id, wm.role::text, m.kind::text, m.status::text, h.email, m.handle \
           FROM workspace_membership wm \
           JOIN member m ON m.workspace_id = wm.workspace_id AND m.id = wm.member_id \
           LEFT JOIN human h ON h.workspace_id = m.workspace_id AND h.member_id = m.id \
          WHERE wm.workspace_id = $1 AND wm.member_id = $2 \
          FOR UPDATE OF wm \
          FOR NO KEY UPDATE OF m",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Err(MembershipLifecycleError::MemberNotFound));
    };
    let role_raw: String = row.try_get("role")?;
    let Some(role) = WorkspaceRole::from_db_label(&role_raw) else {
        return Ok(Err(MembershipLifecycleError::InvalidStoredRole));
    };
    Ok(Ok(MembershipTarget {
        membership_id: row.try_get("id")?,
        role,
        kind: row.try_get("kind")?,
        status: row.try_get("status")?,
        email: row.try_get("email")?,
        handle: row.try_get("handle")?,
    }))
}

/// Ownership & disable facts for a `Classified + Personal` agent target,
/// loaded inside the membership-lifecycle transaction (#6651 · R05 · R06).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PersonalAgentLifecycleFacts {
    owner_human_id: Option<Uuid>,
    owner_role: Option<WorkspaceRole>,
    owner_is_active_human: bool,
    owner_disabled: bool,
}

async fn load_personal_agent_lifecycle_facts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<PersonalAgentLifecycleFacts>, DbError> {
    let row = sqlx::query(
        "SELECT a.owner_human_id, \
                (a.personal_disabled_at IS NOT NULL) AS owner_disabled, \
                owm.role::text AS owner_role, \
                (om.id IS NOT NULL AND om.kind = 'human' AND om.status = 'active' \
                 AND om.deleted_at IS NULL) AS owner_is_active_human \
           FROM agent a \
           LEFT JOIN member om \
             ON om.workspace_id = a.workspace_id AND om.id = a.owner_human_id \
           LEFT JOIN workspace_membership owm \
             ON owm.workspace_id = a.workspace_id AND owm.member_id = a.owner_human_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
            AND a.classification_status = 'classified' \
            AND a.classification = 'personal'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let owner_role_raw: Option<String> = row.try_get("owner_role")?;
    Ok(Some(PersonalAgentLifecycleFacts {
        owner_human_id: row.try_get("owner_human_id")?,
        owner_role: owner_role_raw
            .as_deref()
            .and_then(WorkspaceRole::from_db_label),
        owner_is_active_human: row.try_get("owner_is_active_human")?,
        owner_disabled: row.try_get("owner_disabled")?,
    }))
}

/// Pure ADR-0128 hierarchy check for a non-owner workspace admin suspending,
/// reinstating, or removing another member's `Personal` agent (ADR-0229 R06).
fn require_can_manage_personal_agent_owner(
    actor_id: Uuid,
    actor_role: WorkspaceRole,
    owner_human_id: Option<Uuid>,
    owner_role: Option<WorkspaceRole>,
) -> Result<(), MembershipLifecycleError> {
    if owner_human_id == Some(actor_id) {
        return Ok(());
    }
    if let Some(owner_role) = owner_role {
        if !actor_role.can_suspend(owner_role) || !actor_role.can_remove(owner_role) {
            return Err(MembershipLifecycleError::CannotManageEqualOrHigher);
        }
    }
    Ok(())
}

/// Pure check for whether `StatusTransition` may proceed on a target whose
/// current `member.status` is `target_status` and optional personal-agent
/// `owner_disabled` flag is known (#6651 · R05 · R06).
fn validate_personal_status_transition(
    actor_id: Uuid,
    transition: StatusTransition,
    target_status: &str,
    personal: Option<PersonalAgentLifecycleFacts>,
) -> Result<(), MembershipLifecycleError> {
    match transition {
        StatusTransition::Suspend => {
            if target_status == "active" {
                Ok(())
            } else if target_status == "suspended"
                && personal.is_some_and(|facts| facts.owner_disabled)
            {
                // Escalating an owner-applied alias disable into an admin
                // suspend clears `personal_disabled_at` via migration 123's
                // trigger so owner alias re-enable is now refused.
                Ok(())
            } else {
                Err(MembershipLifecycleError::StatusMustBe(
                    transition.expected(),
                ))
            }
        }
        StatusTransition::Reinstate => {
            if target_status != transition.expected() {
                return Err(MembershipLifecycleError::StatusMustBe(
                    transition.expected(),
                ));
            }
            if let Some(facts) = personal {
                if facts.owner_disabled && facts.owner_human_id != Some(actor_id) {
                    return Err(MembershipLifecycleError::OwnerDisabledCannotAdminReinstate);
                }
            }
            Ok(())
        }
    }
}

fn require_can_manage(
    actor_id: Uuid,
    actor_role: WorkspaceRole,
    target_id: Uuid,
    target_role: WorkspaceRole,
    requested_role: Option<WorkspaceRole>,
) -> Result<(), MembershipLifecycleError> {
    if actor_id == target_id {
        return Err(MembershipLifecycleError::CannotManageSelf);
    }
    let allowed = if requested_role.is_some() {
        actor_role.can_change_role_of(target_role)
    } else {
        actor_role.can_suspend(target_role) && actor_role.can_remove(target_role)
    };
    if !allowed {
        return Err(MembershipLifecycleError::CannotManageEqualOrHigher);
    }
    if let Some(requested) = requested_role {
        if !actor_role.can_grant_role(requested) {
            return Err(MembershipLifecycleError::AdminsCannotGrantAdminOrOwner);
        }
    }
    Ok(())
}

async fn refuse_last_owner(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    excluding: Uuid,
) -> Result<Result<(), MembershipLifecycleError>, DbError> {
    if workspace_has_another_active_owner(conn, workspace_id, excluding).await? {
        Ok(Ok(()))
    } else {
        Ok(Err(MembershipLifecycleError::LastOwner))
    }
}

pub async fn change_workspace_role_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
    target_id: Uuid,
    requested: WorkspaceRole,
) -> Result<Result<RoleChangeApplied, MembershipLifecycleError>, DbError> {
    if let Err(error) = require_workspace_admin(conn, workspace_id, actor_id, false).await? {
        return Ok(Err(error));
    }
    lock_membership_mutation(conn, workspace_id).await?;
    let actor_role = match require_workspace_admin(conn, workspace_id, actor_id, true).await? {
        Ok(role) => role,
        Err(error) => return Ok(Err(error)),
    };
    let target = match load_target(conn, workspace_id, target_id).await? {
        Ok(target) => target,
        Err(error) => return Ok(Err(error)),
    };
    if target.kind == "agent" {
        return Ok(Err(MembershipLifecycleError::AgentRoleImmutable));
    }
    if target.role == WorkspaceRole::Owner && requested != WorkspaceRole::Owner {
        if let Err(error) = refuse_last_owner(conn, workspace_id, target_id).await? {
            return Ok(Err(error));
        }
    }
    if let Err(error) = require_can_manage(
        actor_id,
        actor_role,
        target_id,
        target.role,
        Some(requested),
    ) {
        return Ok(Err(error));
    }
    sqlx::query(
        "UPDATE workspace_membership \
            SET role = $3::membership_role, updated_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(target_id)
    .bind(requested.as_db_label())
    .execute(&mut *conn)
    .await?;
    // ADR-0216 증보 D13 · D29: becoming a guest ends every developer connection and pending
    // browser-login code of the person in this transaction (under the membership lock already
    // held, then the #3109 sweep lock). A connection issued as a member may carry write
    // scopes; revoked here, it cannot come back if the person is made a member again.
    if requested == WorkspaceRole::Guest && target.role != WorkspaceRole::Guest {
        revoke_member_dev_access_in_tx(conn, workspace_id, target_id).await?;
    }
    // ADR-0241 D2 (#8175): whoever runs the workspace now can seat administrators of their own, and those must not see
    // what was reported about this person before. This is the only place that changes the role of somebody who is here
    // already (`one_place_changes_the_role_of_somebody_who_is_here`). It answers nothing, so the role change does not
    // tell whether there was a report.
    if matches!(requested, WorkspaceRole::Owner | WorkspaceRole::Admin) {
        momo_db::moderation::freeze_cases_in_tx(conn, workspace_id, target_id).await?;
    }
    Ok(Ok(RoleChangeApplied {
        membership_id: target.membership_id,
        old_role: target.role,
        new_role: requested,
    }))
}

/// What a channel role change needs of its actor, judged from one read: an active workspace
/// member who is a workspace admin or an admin of this channel, and a live channel membership
/// to change. `for_update` is the authoritative judgment, under the membership lock, with the
/// member rows and the target's channel row locked; without it this is the read that refuses
/// before the lock. The refusals come in the same order in both.
///
/// On success: the target's channel membership row, the target's role in the channel, and the
/// role the actor acts with.
async fn judge_channel_role_actor(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_id: Uuid,
    target_id: Uuid,
    for_update: bool,
) -> Result<
    Result<(sqlx::postgres::PgRow, WorkspaceRole, WorkspaceRole), MembershipLifecycleError>,
    DbError,
> {
    let workspace_role =
        match require_active_member(conn, workspace_id, actor_id, for_update).await? {
            Ok(role) => role,
            Err(error) => return Ok(Err(error)),
        };
    let lock = if for_update {
        " FOR UPDATE OF target"
    } else {
        ""
    };
    let row = sqlx::query(&format!(
        "SELECT target.id, target.role::text, actor.role::text AS actor_channel_role \
           FROM membership target \
           JOIN channel c \
             ON c.id = target.channel_id AND c.workspace_id = target.workspace_id \
           LEFT JOIN membership actor \
             ON actor.channel_id = target.channel_id \
            AND actor.member_id = $3 \
            AND actor.left_at IS NULL \
          WHERE target.workspace_id = $1 \
            AND target.channel_id = $2 \
            AND target.member_id = $4 \
            AND target.left_at IS NULL \
            AND c.archived_at IS NULL{lock}"
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .bind(actor_id)
    .bind(target_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Err(MembershipLifecycleError::ChannelMembershipNotFound));
    };
    let target_raw: String = row.try_get("role")?;
    let Some(target_role) = WorkspaceRole::from_db_label(&target_raw) else {
        return Ok(Err(MembershipLifecycleError::InvalidStoredRole));
    };
    let actor_role = if workspace_role.is_admin() {
        workspace_role
    } else {
        let channel_raw: Option<String> = row.try_get("actor_channel_role")?;
        match channel_raw
            .as_deref()
            .and_then(WorkspaceRole::from_db_label)
        {
            Some(channel_role) if channel_role.is_admin() => channel_role,
            _ => return Ok(Err(MembershipLifecycleError::ChannelAdminRequired)),
        }
    };
    Ok(Ok((row, target_role, actor_role)))
}

pub async fn change_channel_role_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_id: Uuid,
    target_id: Uuid,
    requested: WorkspaceRole,
) -> Result<Result<ChannelRoleApplied, MembershipLifecycleError>, DbError> {
    // Refused by a read that takes no lock when the caller may not do this (module docs).
    if let Err(error) =
        judge_channel_role_actor(conn, workspace_id, channel_id, actor_id, target_id, false).await?
    {
        return Ok(Err(error));
    }
    lock_membership_mutation(conn, workspace_id).await?;
    let (row, target_role, actor_role) =
        match judge_channel_role_actor(conn, workspace_id, channel_id, actor_id, target_id, true)
            .await?
        {
            Ok(judged) => judged,
            Err(error) => return Ok(Err(error)),
        };
    if let Err(error) = require_can_manage(
        actor_id,
        actor_role,
        target_id,
        target_role,
        Some(requested),
    ) {
        return Ok(Err(error));
    }
    let membership_id: Uuid = row.try_get("id")?;
    sqlx::query("UPDATE membership SET role = $2::membership_role WHERE id = $1")
        .bind(membership_id)
        .bind(requested.as_db_label())
        .execute(&mut *conn)
        .await?;
    Ok(Ok(ChannelRoleApplied {
        membership_id,
        channel_id,
        old_role: target_role,
        new_role: requested,
    }))
}

/// Step 1 of the module's order for suspending and reinstating, for a caller that must hold the
/// membership lock before it calls [`set_member_status_in_tx`] (it has rows of its own to lock
/// between the two). Takes no lock. A pass is not permission: the function decides again under it.
pub async fn precheck_member_status_change_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
) -> Result<Result<(), MembershipLifecycleError>, DbError> {
    Ok(require_workspace_admin(conn, workspace_id, actor_id, false)
        .await?
        .map(|_| ()))
}

/// The same for removal, before [`remove_workspace_member_in_tx`]: refuse non-admins (#4636) unless
/// the caller is the active human owner removing their own `Personal` agent without a ban
/// (#6651 R05).
pub async fn precheck_member_removal_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
    target_id: Uuid,
    ban: bool,
) -> Result<Result<(), MembershipLifecycleError>, DbError> {
    let role = match require_active_member(conn, workspace_id, actor_id, false).await? {
        Ok(role) => role,
        Err(error) => return Ok(Err(error)),
    };
    if !role.is_admin() {
        let owns_personal = !ban
            && load_personal_agent_lifecycle_facts_in_tx(conn, workspace_id, target_id)
                .await?
                .is_some_and(|facts| {
                    facts.owner_human_id == Some(actor_id) && facts.owner_is_active_human
                });
        if !owns_personal {
            return Ok(Err(MembershipLifecycleError::WorkspaceAdminRequired));
        }
    }
    Ok(Ok(()))
}

pub async fn set_member_status_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
    target_id: Uuid,
    transition: StatusTransition,
) -> Result<Result<StatusChangeApplied, MembershipLifecycleError>, DbError> {
    if let Err(error) = precheck_member_status_change_in_tx(conn, workspace_id, actor_id).await? {
        return Ok(Err(error));
    }
    lock_membership_mutation(conn, workspace_id).await?;
    let actor_role = match require_workspace_admin(conn, workspace_id, actor_id, true).await? {
        Ok(role) => role,
        Err(error) => return Ok(Err(error)),
    };
    let target = match load_target(conn, workspace_id, target_id).await? {
        Ok(target) => target,
        Err(error) => return Ok(Err(error)),
    };
    if target.role == WorkspaceRole::Owner && transition.next() != "active" {
        if let Err(error) = refuse_last_owner(conn, workspace_id, target_id).await? {
            return Ok(Err(error));
        }
    }
    if let Err(error) = require_can_manage(actor_id, actor_role, target_id, target.role, None) {
        return Ok(Err(error));
    }
    let personal = if target.kind == "agent" {
        load_personal_agent_lifecycle_facts_in_tx(conn, workspace_id, target_id).await?
    } else {
        None
    };
    if let Some(facts) = personal {
        if let Err(error) = require_can_manage_personal_agent_owner(
            actor_id,
            actor_role,
            facts.owner_human_id,
            facts.owner_role,
        ) {
            return Ok(Err(error));
        }
    }
    if let Err(error) =
        validate_personal_status_transition(actor_id, transition, &target.status, personal)
    {
        return Ok(Err(error));
    }
    sqlx::query("UPDATE member SET status = $2::member_status, updated_at = now() WHERE id = $1")
        .bind(target_id)
        .bind(transition.next())
        .execute(&mut *conn)
        .await?;
    let revoked = if transition == StatusTransition::Suspend {
        revoke_member_tokens_in_tx(conn, workspace_id, target_id).await?
    } else {
        RevokedTokens::default()
    };
    Ok(Ok(StatusChangeApplied {
        old_status: target.status,
        new_status: transition.next().to_string(),
        revoked,
    }))
}

pub async fn remove_workspace_member_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
    target_id: Uuid,
    ban: bool,
    reason: Option<&str>,
) -> Result<Result<RemoveApplied, MembershipLifecycleError>, DbError> {
    if let Err(error) =
        precheck_member_removal_in_tx(conn, workspace_id, actor_id, target_id, ban).await?
    {
        return Ok(Err(error));
    }
    lock_membership_mutation(conn, workspace_id).await?;
    let actor_role = match require_active_member(conn, workspace_id, actor_id, true).await? {
        Ok(role) => role,
        Err(error) => return Ok(Err(error)),
    };
    let target = match load_target(conn, workspace_id, target_id).await? {
        Ok(target) => target,
        Err(error) => return Ok(Err(error)),
    };
    let personal = if target.kind == "agent" {
        load_personal_agent_lifecycle_facts_in_tx(conn, workspace_id, target_id).await?
    } else {
        None
    };
    if actor_role.is_admin() {
        if target.role == WorkspaceRole::Owner {
            if let Err(error) = refuse_last_owner(conn, workspace_id, target_id).await? {
                return Ok(Err(error));
            }
        }
        if let Err(error) = require_can_manage(actor_id, actor_role, target_id, target.role, None) {
            return Ok(Err(error));
        }
        if let Some(facts) = personal {
            if let Err(error) = require_can_manage_personal_agent_owner(
                actor_id,
                actor_role,
                facts.owner_human_id,
                facts.owner_role,
            ) {
                return Ok(Err(error));
            }
        }
    } else {
        let owns_personal = !ban
            && personal.is_some_and(|facts| {
                facts.owner_human_id == Some(actor_id) && facts.owner_is_active_human
            });
        if !owns_personal {
            return Ok(Err(MembershipLifecycleError::WorkspaceAdminRequired));
        }
    }
    if ban {
        if let Err(error) = insert_ban(
            conn,
            workspace_id,
            actor_id,
            target.email.as_deref(),
            Some(target.handle.as_str()),
            normalized_reason(reason).as_deref(),
        )
        .await?
        {
            return Ok(Err(error));
        }
    }
    let revoked = revoke_member_tokens_in_tx(conn, workspace_id, target_id).await?;
    let left_channels = terminate_workspace_membership_in_tx(conn, workspace_id, target_id).await?;
    Ok(Ok(RemoveApplied {
        left_channels,
        old_status: target.status,
        banned: ban,
        revoked,
    }))
}

pub async fn create_workspace_ban_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
    email: Option<&str>,
    handle: Option<&str>,
    reason: Option<&str>,
) -> Result<Result<BanRecord, MembershipLifecycleError>, DbError> {
    let actor_role = match require_workspace_admin(conn, workspace_id, actor_id, true).await? {
        Ok(role) => role,
        Err(error) => return Ok(Err(error)),
    };
    if !actor_role.can_ban() {
        return Ok(Err(MembershipLifecycleError::WorkspaceAdminRequired));
    }
    insert_ban(
        conn,
        workspace_id,
        actor_id,
        email,
        handle,
        normalized_reason(reason).as_deref(),
    )
    .await
}

pub async fn list_workspace_bans_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
) -> Result<Result<Vec<BanRecord>, MembershipLifecycleError>, DbError> {
    let actor_role = match require_workspace_admin(conn, workspace_id, actor_id, false).await? {
        Ok(role) => role,
        Err(error) => return Ok(Err(error)),
    };
    if !actor_role.can_ban() {
        return Ok(Err(MembershipLifecycleError::WorkspaceAdminRequired));
    }
    let rows = sqlx::query(
        "SELECT id, email_norm, handle_norm, created_by, reason, \
                (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms \
           FROM workspace_ban \
          WHERE workspace_id = $1 \
          ORDER BY created_at DESC, id \
          LIMIT 500",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut bans = Vec::with_capacity(rows.len());
    for row in rows {
        bans.push(decode_ban(&row)?);
    }
    Ok(Ok(bans))
}

pub async fn delete_workspace_ban_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
    ban_id: Uuid,
) -> Result<Result<BanRecord, MembershipLifecycleError>, DbError> {
    let actor_role = match require_workspace_admin(conn, workspace_id, actor_id, true).await? {
        Ok(role) => role,
        Err(error) => return Ok(Err(error)),
    };
    if !actor_role.can_ban() {
        return Ok(Err(MembershipLifecycleError::WorkspaceAdminRequired));
    }
    let row = sqlx::query(
        "DELETE FROM workspace_ban \
          WHERE workspace_id = $1 AND id = $2 \
        RETURNING id, email_norm, handle_norm, created_by, reason, \
                  (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms",
    )
    .bind(workspace_id)
    .bind(ban_id)
    .fetch_optional(&mut *conn)
    .await?;
    match row {
        Some(row) => Ok(Ok(decode_ban(&row)?)),
        None => Ok(Err(MembershipLifecycleError::BanNotFound)),
    }
}

pub async fn leave_channel_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<Result<ChannelLeaveApplied, MembershipLifecycleError>, DbError> {
    // 1. Refuse before taking the workspace membership lock (module docs).
    if let Err(error) = require_active_member(conn, workspace_id, member_id, false).await? {
        return Ok(Err(error));
    }
    let preflight: Option<(Uuid, String)> = sqlx::query_as(
        "SELECT ms.id, c.kind::text \
           FROM membership ms \
           JOIN channel c \
             ON c.id = ms.channel_id \
            AND c.workspace_id = ms.workspace_id \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
            AND c.archived_at IS NULL",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((_, preflight_kind)) = preflight else {
        return Ok(Err(MembershipLifecycleError::ChannelMembershipNotFound));
    };
    if preflight_kind == "dm" {
        return Ok(Err(MembershipLifecycleError::DirectMessageLeaveForbidden));
    }

    // 2. Serialize with workspace departures, role changes, and channel removals
    // (`L0: lock_membership_mutation` -> `L1: membership` -> `L2: member`, #6564).
    lock_membership_mutation(conn, workspace_id).await?;

    // Keep `c` at `FOR NO KEY UPDATE`: auto-archive only updates non-key columns
    // (`archived_at`, `updated_at`), so concurrent channel sends taking `channel_seq` then
    // `message.channel_id` FK `FOR KEY SHARE` are not blocked when this tx posts a no-admin
    // notice (`momo-messaging/src/dm.rs` `rename_group_dm_in_tx` precedent).
    let row = sqlx::query(
        "SELECT ms.id, c.kind::text \
           FROM membership ms \
           JOIN channel c \
             ON c.id = ms.channel_id \
            AND c.workspace_id = ms.workspace_id \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
            AND c.archived_at IS NULL \
          FOR UPDATE OF ms \
          FOR NO KEY UPDATE OF c",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Err(error) = require_active_member(conn, workspace_id, member_id, true).await? {
        return Ok(Err(error));
    }
    let Some(row) = row else {
        return Ok(Err(MembershipLifecycleError::ChannelMembershipNotFound));
    };
    let membership_id: Uuid = row.try_get("id")?;
    let kind: String = row.try_get("kind")?;
    if kind == "dm" {
        return Ok(Err(MembershipLifecycleError::DirectMessageLeaveForbidden));
    }
    sqlx::query("UPDATE membership SET left_at = now() WHERE id = $1")
        .bind(membership_id)
        .execute(&mut *conn)
        .await?;
    momo_outbox::emit_room_release_in_tx(conn, workspace_id, channel_id, member_id).await?;
    let mut archived = false;
    if kind == "private" {
        let remaining: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 FROM membership \
                WHERE workspace_id = $1 \
                  AND channel_id = $2 \
                  AND left_at IS NULL)",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .fetch_one(&mut *conn)
        .await?;
        if !remaining {
            sqlx::query(
                "UPDATE channel \
                    SET archived_at = COALESCE(archived_at, now()), updated_at = now() \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(channel_id)
            .execute(&mut *conn)
            .await?;
            archived = true;
        }
    }
    Ok(Ok(ChannelLeaveApplied {
        membership_id,
        channel_id,
        kind,
        archived,
    }))
}

async fn insert_ban(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    created_by: Uuid,
    email: Option<&str>,
    handle: Option<&str>,
    reason: Option<&str>,
) -> Result<Result<BanRecord, MembershipLifecycleError>, DbError> {
    let duplicate: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM workspace_ban \
            WHERE workspace_id = $1 \
              AND (($2::text IS NOT NULL AND email_norm = $2) \
                OR ($3::text IS NOT NULL AND handle_norm = $3)))",
    )
    .bind(workspace_id)
    .bind(email)
    .bind(handle)
    .fetch_one(&mut *conn)
    .await?;
    if duplicate {
        return Ok(Err(MembershipLifecycleError::BanExists));
    }
    let row = sqlx::query(
        "INSERT INTO workspace_ban (workspace_id, email_norm, handle_norm, created_by, reason) \
         VALUES ($1, $2, $3, $4, $5) \
         RETURNING id, email_norm, handle_norm, created_by, reason, \
                   (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms",
    )
    .bind(workspace_id)
    .bind(email)
    .bind(handle)
    .bind(created_by)
    .bind(reason)
    .fetch_one(&mut *conn)
    .await?;
    Ok(Ok(decode_ban(&row)?))
}

fn decode_ban(row: &sqlx::postgres::PgRow) -> Result<BanRecord, sqlx::Error> {
    Ok(BanRecord {
        id: row.try_get("id")?,
        email: row.try_get("email_norm")?,
        handle: row.try_get("handle_norm")?,
        created_by: row.try_get("created_by")?,
        reason: row.try_get("reason")?,
        created_at_ms: row.try_get("created_at_ms")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #8175: every statement of the server that writes a workspace role. All but one seat somebody who was not in the
    /// workspace, or an agent, and an agent is never an administrator. The one that changes the role of somebody who is
    /// here freezes the reports about them.
    ///
    /// Revert: change a role in a second place, and the administrators whom that person seats next read what was reported
    /// about them before (ADR-0241 D2).
    #[test]
    fn one_place_changes_the_role_of_somebody_who_is_here() {
        fn walk(dir: &std::path::Path, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).expect("read a folder") {
                let path = entry.expect("an entry").path();
                if path.is_dir() {
                    walk(&path, found);
                } else if path.extension().is_some_and(|kind| kind == "rs") {
                    let text = std::fs::read_to_string(&path).expect("read a file");
                    let code: String = text
                        .lines()
                        .filter(|line| !line.trim_start().starts_with("//"))
                        .collect::<Vec<_>>()
                        .join(" ")
                        .replace("public.", "")
                        .replace('\\', " ");
                    let words: Vec<&str> = code.split_whitespace().collect();
                    for (at, pair) in words.windows(2).enumerate() {
                        let verb = pair[0].trim_start_matches('"');
                        if !matches!(verb, "UPDATE" | "INTO") || pair[1] != "workspace_membership" {
                            continue;
                        }
                        let statement = words[at..words.len().min(at + 40)].join(" ");
                        assert!(!statement.contains("DO UPDATE"), "{path:?}: {statement}");
                        let file = path.components().rev().take(3).collect::<Vec<_>>();
                        let name = |n: usize| file[n].as_os_str().to_string_lossy().into_owned();
                        found.push(format!("{} {}/{}", verb, name(2), name(0)));
                    }
                }
            }
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut found = Vec::new();
        for group in ["bins", "crates"] {
            for unit in std::fs::read_dir(root.join(group)).expect("read a group") {
                let unit = unit.expect("a crate");
                if unit.file_name() != "momo-test-support" && unit.path().join("src").is_dir() {
                    walk(&unit.path().join("src"), &mut found);
                }
            }
        }
        found.sort();
        assert_eq!(
            found,
            [
                "INTO momo-agent-worker/team_ai.rs", // a test's own workspace
                "INTO momo-agent/provisioning.rs",
                "INTO momo-settings/join.rs",
                "INTO momo-settings/workspace.rs",
                "INTO momo-workspace-actions/team_ai.rs",
                "UPDATE momo-settings/membership_lifecycle.rs",
            ]
        );
    }

    #[test]
    fn agent_role_immutable_sentence_is_closed() {
        assert_eq!(
            MembershipLifecycleError::AgentRoleImmutable.as_swift_message(),
            "agent roles are fixed to member"
        );
    }

    #[test]
    fn personal_agent_lifecycle_enforces_owner_hierarchy_and_owner_disable_boundary() {
        let owner = Uuid::from_u128(1);
        let admin = Uuid::from_u128(2);
        // ADR-0128 hierarchy on personal agent's owner role.
        assert!(require_can_manage_personal_agent_owner(
            admin,
            WorkspaceRole::Admin,
            Some(owner),
            Some(WorkspaceRole::Member)
        )
        .is_ok());
        assert!(require_can_manage_personal_agent_owner(
            admin,
            WorkspaceRole::Admin,
            Some(owner),
            None
        )
        .is_ok());
        assert_eq!(
            require_can_manage_personal_agent_owner(
                admin,
                WorkspaceRole::Admin,
                Some(owner),
                Some(WorkspaceRole::Owner)
            ),
            Err(MembershipLifecycleError::CannotManageEqualOrHigher)
        );
        assert_eq!(
            require_can_manage_personal_agent_owner(
                admin,
                WorkspaceRole::Admin,
                Some(owner),
                Some(WorkspaceRole::Admin)
            ),
            Err(MembershipLifecycleError::CannotManageEqualOrHigher)
        );
        assert!(require_can_manage_personal_agent_owner(
            owner,
            WorkspaceRole::Admin,
            Some(owner),
            Some(WorkspaceRole::Admin)
        )
        .is_ok());

        let base_facts = PersonalAgentLifecycleFacts {
            owner_human_id: Some(owner),
            owner_role: Some(WorkspaceRole::Member),
            owner_is_active_human: true,
            owner_disabled: true,
        };
        let owner_disabled_facts = Some(base_facts);
        let admin_suspended_facts = Some(PersonalAgentLifecycleFacts {
            owner_disabled: false,
            ..base_facts
        });
        // Escalating an owner-disabled agent to admin-suspend is allowed once;
        // repeating suspend on an already admin-suspended agent is refused (StatusMustBe).
        assert!(validate_personal_status_transition(
            admin,
            StatusTransition::Suspend,
            "suspended",
            owner_disabled_facts
        )
        .is_ok());
        assert_eq!(
            validate_personal_status_transition(
                admin,
                StatusTransition::Suspend,
                "suspended",
                admin_suspended_facts
            ),
            Err(MembershipLifecycleError::StatusMustBe("active"))
        );
        // Non-owner admin cannot reinstate a personal agent that was disabled by its owner.
        assert_eq!(
            validate_personal_status_transition(
                admin,
                StatusTransition::Reinstate,
                "suspended",
                owner_disabled_facts
            ),
            Err(MembershipLifecycleError::OwnerDisabledCannotAdminReinstate)
        );
        // Admin CAN reinstate an agent suspended by an admin.
        assert!(validate_personal_status_transition(
            admin,
            StatusTransition::Reinstate,
            "suspended",
            admin_suspended_facts
        )
        .is_ok());
    }
}
