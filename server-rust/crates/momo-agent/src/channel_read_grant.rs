//! Three-tier channel read access storage, legacy team migration, pure
//! message-read verdict, and R24/R30 authorization judgments (#6646 · 접1).
//!
//! Grounded in `docs/adr/0229-who-can-do-what.md` (Accepted 2026-12-03):
//! * D1-5 (inviting/seating/calling alone does not open past history)
//! * D3 「읽는 단계」 & 「처음 값은 꺼짐」
//! * R24 (channel manager / in-channel workspace admin authority; downgrade)
//! * R25 ~ R27 (three read tiers: ① mention+thread, ② since approved, ③ history)
//! * R30 (direct channel add with chosen tier for team agents)
//! * R31 (legacy team seat migration)
//!
//! ## Scope boundary
//!
//! This slice stores and judges `(tier, approved_at, revoked_at)` and provides
//! the single pure message-read verdict [`can_agent_read_channel_message`].
//! Wiring the verdict into existing read paths (generic bearer history, model
//! context, Agent Port tools, inbox) belongs to the next slice. The Agent Port
//! conversation read is wired through [`agent_port_read_floor`] (#6982).

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::classification::RegistrationCallerRole;

/// Audit action when a direct channel add creates a channel read grant (R30).
pub const AUDIT_CHANNEL_READ_GRANT_APPROVED: &str = "channel.agent_read_grant.approved";
pub const AUDIT_CHANNEL_READ_GRANT_APPROVED_SCHEMA: &str =
    "momo.channel.agent_read_grant.approved.v1";

/// Audit action when an authorized manager downgrades a channel read grant (R24).
pub const AUDIT_CHANNEL_READ_GRANT_DOWNGRADED: &str = "channel.agent_read_grant.downgraded";
pub const AUDIT_CHANNEL_READ_GRANT_DOWNGRADED_SCHEMA: &str =
    "momo.channel.agent_read_grant.downgraded.v1";

/// Audit action when an authorized channel approver or the target agent's current
/// owner directly revokes a channel read grant (ADR-0229 D2 R28, #7758).
pub const AUDIT_CHANNEL_READ_GRANT_REVOKED: &str = "channel.agent_read_grant.revoked";
pub const AUDIT_CHANNEL_READ_GRANT_REVOKED_SCHEMA: &str =
    "momo.channel.agent_read_grant.revoked.v1";

/// Machine error codes for channel read grant refusals.
pub const CODE_CHANNEL_ACCESS_LAYER_DISABLED: &str = "channel_access_layer_disabled";
pub const CODE_CHANNEL_ARCHIVED: &str = "channel_archived";
pub const CODE_PERSONAL_AGENT_DIRECT_GRANT_FORBIDDEN: &str =
    "personal_agent_direct_grant_forbidden";
pub const CODE_READ_GRANT_ALREADY_EXISTS: &str = "read_grant_already_exists";
pub const CODE_READ_TIER_UPGRADE_NOT_ALLOWED: &str = "read_tier_upgrade_not_allowed";
pub const CODE_CHANNEL_READ_GRANT_REVOKED: &str = "channel_read_grant_revoked";

// ---------------------------------------------------------------------------
// Closed vocabulary: tiers and grant sources (ADR-0229 D3 · R25~R27 · R30 · R31)
// ---------------------------------------------------------------------------

/// How far back an agent may read in a channel (ADR-0229 D3 「읽는 단계」).
///
/// Ordered from narrowest (`MentionThread`) to widest (`History`) so downgrade
/// and upgrade checks compare values directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ChannelReadTier {
    /// ① Mentioned message and its thread only (default; also the remaining
    /// scope after revocation).
    MentionThread = 1,
    /// ② Channel messages created at or after `approved_at` (while preserving
    /// ①'s mention-thread context, R26).
    SinceApproved = 2,
    /// ③ Past channel message history (files remain gated by the separate
    /// file-bundle ADR, R27 · R34).
    History = 3,
}

impl ChannelReadTier {
    pub const ALL: [Self; 3] = [Self::MentionThread, Self::SinceApproved, Self::History];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MentionThread => "mention_thread",
            Self::SinceApproved => "since_approved",
            Self::History => "history",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "mention_thread" => Some(Self::MentionThread),
            "since_approved" => Some(Self::SinceApproved),
            "history" => Some(Self::History),
            _ => None,
        }
    }
}

/// How a stored `agent_channel_read_grant` row was created.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ChannelReadGrantSource {
    /// Backfilled once for a classified team agent already seated in the
    /// channel on rollout day (R31).
    LegacyTeamMigration,
    /// Approved directly by an authorized workspace admin while adding a team
    /// agent to a channel (R30).
    DirectChannelAdd,
    /// Approved by an authorized channel/workspace admin via an in-channel
    /// access request card (R23 · R24, #7663).
    AccessRequest,
}

impl ChannelReadGrantSource {
    pub const ALL: [Self; 3] = [
        Self::LegacyTeamMigration,
        Self::DirectChannelAdd,
        Self::AccessRequest,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LegacyTeamMigration => "legacy_team_migration",
            Self::DirectChannelAdd => "direct_channel_add",
            Self::AccessRequest => "access_request",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "legacy_team_migration" => Some(Self::LegacyTeamMigration),
            "direct_channel_add" => Some(Self::DirectChannelAdd),
            "access_request" => Some(Self::AccessRequest),
            _ => None,
        }
    }
}

/// One persisted row of `agent_channel_read_grant`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentChannelReadGrant {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    pub tier: ChannelReadTier,
    pub grant_source: ChannelReadGrantSource,
    pub approved_by_member_id: Option<Uuid>,
    pub approved_at: DateTime<Utc>,
    pub approved_at_ms: i64,
    pub revoked_by_member_id: Option<Uuid>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub revoked_at_ms: Option<i64>,
}

/// Current read-grant view for one `(channel_id, agent_member_id)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelReadGrantSnapshot {
    pub effective_tier: ChannelReadTier,
    pub live_grant: Option<AgentChannelReadGrant>,
    pub last_revoked_at_ms: Option<i64>,
}

// ---------------------------------------------------------------------------
// Pure message-read verdict (ADR-0229 D3 · R25 ~ R27)
// ---------------------------------------------------------------------------

/// Effective `(tier, approved_at)` fed into [`can_agent_read_channel_message`].
///
/// An absent row or a revoked row collapses to `(MentionThread, None)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EffectiveChannelReadGrant {
    pub tier: ChannelReadTier,
    pub approved_at: Option<DateTime<Utc>>,
}

impl EffectiveChannelReadGrant {
    pub const DEFAULT_MENTION_THREAD: Self = Self {
        tier: ChannelReadTier::MentionThread,
        approved_at: None,
    };

    /// Derive the effective grant from an optional persisted row.
    ///
    /// A revoked row (`revoked_at.is_some()`) immediately narrows to ① and
    /// drops its approval window.
    pub fn from_stored(stored: Option<&AgentChannelReadGrant>) -> Self {
        match stored {
            Some(grant) if grant.revoked_at.is_none() => Self {
                tier: grant.tier,
                approved_at: Some(grant.approved_at),
            },
            _ => Self::DEFAULT_MENTION_THREAD,
        }
    }
}

/// Active mention / invocation context for tier ① (and preserved under tier ②,
/// ADR-0229 R25 · R26).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MentionThreadContext {
    pub channel_id: Uuid,
    /// The message that explicitly called the agent.
    pub trigger_message_id: Uuid,
    /// Root of the thread the call belongs to (`trigger_message_id` for a
    /// top-level mention, or the trigger message's `root_id` for a reply).
    pub thread_root_id: Uuid,
}

/// Minimal per-message facts required to judge channel read visibility.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChannelMessageReadCandidate {
    pub channel_id: Uuid,
    pub message_id: Uuid,
    /// `None` for a top-level channel message; `Some(root_id)` for a reply.
    pub root_id: Option<Uuid>,
    /// Message creation timestamp (`message.created_at`).
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelReadAllowReason {
    /// ① Triggering message or another message in the same thread (R25; kept in ②, R26).
    MentionThreadContext,
    /// ② Channel message created at or after `approved_at` (R26).
    SinceApprovedWindow,
    /// ③ Past channel message history (R27).
    FullChannelHistory,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelReadDenyReason {
    /// Message belongs to a different channel than the grant.
    DifferentChannel,
    /// Tier ① does not allow messages outside the calling message and its thread.
    OutsideMentionThread,
    /// Tier ② or ③ cannot pass without a valid `approved_at` timestamp (fail closed).
    MissingApprovedTimestamp,
    /// Tier ② refuses messages created strictly before `approved_at`.
    BeforeApprovedAt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelReadVerdict {
    Allow(ChannelReadAllowReason),
    Deny(ChannelReadDenyReason),
}

impl ChannelReadVerdict {
    pub const fn is_allowed(self) -> bool {
        matches!(self, Self::Allow(_))
    }
}

fn is_in_mention_thread(
    message: &ChannelMessageReadCandidate,
    mention_context: Option<MentionThreadContext>,
) -> bool {
    let Some(ctx) = mention_context else {
        return false;
    };
    if ctx.channel_id != message.channel_id {
        return false;
    }
    message.message_id == ctx.trigger_message_id
        || message.message_id == ctx.thread_root_id
        || message.root_id == Some(ctx.thread_root_id)
}

/// Judge whether an agent holding `grant` on `grant_channel_id` may read
/// `message` under optional `mention_context` (ADR-0229 D3 · R25 ~ R27).
///
/// * Cross-channel messages are always refused (`DifferentChannel`).
/// * ① (`MentionThread`): allows only the calling message and messages in its
///   thread (`trigger_message_id`, `thread_root_id`, or `root_id == Some(thread_root_id)`).
///   Any other message or sibling thread in the same channel is refused.
/// * ② (`SinceApproved`): preserves ①'s mention-thread context (R26) and
///   allows channel messages with `message.created_at >= approved_at`; messages
///   strictly before `approved_at` are refused (`BeforeApprovedAt`). Missing
///   `approved_at` fails closed (`MissingApprovedTimestamp`).
/// * ③ (`History`): allows past channel messages when a valid `approved_at` is
///   present; missing `approved_at` fails closed.
pub fn can_agent_read_channel_message(
    grant_channel_id: Uuid,
    grant: EffectiveChannelReadGrant,
    mention_context: Option<MentionThreadContext>,
    message: &ChannelMessageReadCandidate,
) -> ChannelReadVerdict {
    if grant_channel_id != message.channel_id {
        return ChannelReadVerdict::Deny(ChannelReadDenyReason::DifferentChannel);
    }

    match grant.tier {
        ChannelReadTier::History => {
            if grant.approved_at.is_none() {
                return ChannelReadVerdict::Deny(ChannelReadDenyReason::MissingApprovedTimestamp);
            }
            ChannelReadVerdict::Allow(ChannelReadAllowReason::FullChannelHistory)
        }
        ChannelReadTier::SinceApproved => {
            if is_in_mention_thread(message, mention_context) {
                return ChannelReadVerdict::Allow(ChannelReadAllowReason::MentionThreadContext);
            }
            let Some(approved_at) = grant.approved_at else {
                return ChannelReadVerdict::Deny(ChannelReadDenyReason::MissingApprovedTimestamp);
            };
            if message.created_at < approved_at {
                return ChannelReadVerdict::Deny(ChannelReadDenyReason::BeforeApprovedAt);
            }
            ChannelReadVerdict::Allow(ChannelReadAllowReason::SinceApprovedWindow)
        }
        ChannelReadTier::MentionThread => {
            if is_in_mention_thread(message, mention_context) {
                ChannelReadVerdict::Allow(ChannelReadAllowReason::MentionThreadContext)
            } else {
                ChannelReadVerdict::Deny(ChannelReadDenyReason::OutsideMentionThread)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Pure authorization & transition judgments (ADR-0229 R24 · R30)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelReadGrantChannelKind {
    Public,
    Private,
    Dm,
}

impl ChannelReadGrantChannelKind {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "public" => Some(Self::Public),
            "private" => Some(Self::Private),
            "dm" => Some(Self::Dm),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelReadGrantAccessVerdict {
    Allowed,
    Forbidden,
    NotFound,
}

/// R30: Direct channel add with an initial read-tier grant requires BOTH
/// direct-add authority (workspace owner/admin) AND approval authority on this
/// channel (R24: seated in the channel, or public channel with zero in-channel
/// approvers).
///
/// * A channel-only admin (workspace `member` with channel `admin`) lacks
///   direct-add authority and is refused (`Forbidden`).
/// * A workspace admin seated in a public or private channel is allowed.
/// * A workspace admin outside a private channel gets `NotFound` (zero
///   existence leak).
/// * A workspace admin outside a public channel is allowed only when the
///   channel has zero active in-channel approvers (R24 fallback); otherwise
///   `Forbidden`.
pub fn judge_direct_add_grant_authority(
    workspace_role: RegistrationCallerRole,
    channel_kind: ChannelReadGrantChannelKind,
    actor_in_channel: bool,
    channel_has_in_channel_approver: bool,
) -> ChannelReadGrantAccessVerdict {
    if !workspace_role.is_admin() {
        return ChannelReadGrantAccessVerdict::Forbidden;
    }
    match channel_kind {
        ChannelReadGrantChannelKind::Dm => ChannelReadGrantAccessVerdict::NotFound,
        ChannelReadGrantChannelKind::Private => {
            if actor_in_channel {
                ChannelReadGrantAccessVerdict::Allowed
            } else {
                ChannelReadGrantAccessVerdict::NotFound
            }
        }
        ChannelReadGrantChannelKind::Public => {
            if actor_in_channel || !channel_has_in_channel_approver {
                ChannelReadGrantAccessVerdict::Allowed
            } else {
                ChannelReadGrantAccessVerdict::Forbidden
            }
        }
    }
}

/// R24: Authority to inspect or downgrade an agent's channel read grant.
///
/// * Guests are always `Forbidden`, even if a stale channel membership carries
///   an admin role.
/// * DMs are `NotFound`.
/// * Seated members of this channel are allowed when they are either a
///   workspace admin (`owner`/`admin`) or an admin of **this** channel
///   (`owner`/`admin`); ordinary channel members (including admins of a
///   neighboring channel) are `Forbidden`.
/// * Non-members of a private channel are `NotFound` (zero existence leak).
/// * Non-members of a public channel are allowed only when they are a
///   workspace admin AND the channel has zero active in-channel approvers
///   (R24 fallback); otherwise `Forbidden`.
pub fn judge_channel_read_grant_manager_access(
    workspace_role: RegistrationCallerRole,
    channel_kind: ChannelReadGrantChannelKind,
    actor_channel_role: Option<RegistrationCallerRole>,
    channel_has_in_channel_approver: bool,
) -> ChannelReadGrantAccessVerdict {
    if channel_kind == ChannelReadGrantChannelKind::Dm {
        return ChannelReadGrantAccessVerdict::NotFound;
    }
    if workspace_role == RegistrationCallerRole::Guest {
        return ChannelReadGrantAccessVerdict::Forbidden;
    }
    if let Some(channel_role) = actor_channel_role {
        if workspace_role.is_admin() || channel_role.is_admin() {
            return ChannelReadGrantAccessVerdict::Allowed;
        }
        return ChannelReadGrantAccessVerdict::Forbidden;
    }
    match channel_kind {
        ChannelReadGrantChannelKind::Private => ChannelReadGrantAccessVerdict::NotFound,
        ChannelReadGrantChannelKind::Public => {
            if workspace_role.is_admin() && !channel_has_in_channel_approver {
                ChannelReadGrantAccessVerdict::Allowed
            } else {
                ChannelReadGrantAccessVerdict::Forbidden
            }
        }
        ChannelReadGrantChannelKind::Dm => ChannelReadGrantAccessVerdict::NotFound,
    }
}

/// R28: Direct channel read-grant revocation authority verdict (#7758).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelReadGrantRevokeAuthority {
    /// Authorized via R24 channel approval authority (this channel's admin,
    /// an in-channel workspace admin, or a workspace admin fallback when no
    /// active in-channel approver remains).
    ChannelApprover,
    /// Authorized as the target agent's current active non-guest human owner.
    AgentOwner,
    Forbidden,
    NotFound,
}

impl ChannelReadGrantRevokeAuthority {
    pub const fn audit_label(self) -> Option<&'static str> {
        match self {
            Self::ChannelApprover => Some("channel_approver"),
            Self::AgentOwner => Some("agent_owner"),
            Self::Forbidden | Self::NotFound => None,
        }
    }
}

/// R28: Decide whether an active human member may directly revoke an agent's
/// channel read grant without inserting a replacement row (#7758).
///
/// * DMs are `NotFound`.
/// * Guests are always `Forbidden`, even if they own a personal agent (R28 ×, R05).
/// * Channel approvers follow R24 ([`judge_channel_read_grant_manager_access`]);
///   in addition, an active workspace admin may revoke a grant on an archived
///   private channel whose last human approver left (ADR-0229 「채널 보관」)
///   when the agent is seated or holds a grant there.
/// * The target agent's current active non-guest human owner may revoke their
///   agent's grant on a public channel, on any private channel they are seated
///   in, or on a private channel where their agent is seated or holds a grant;
///   unrelated private channels return `NotFound` to prevent existence leaks.
#[allow(clippy::too_many_arguments)]
pub fn judge_channel_read_grant_revoke_access(
    workspace_role: RegistrationCallerRole,
    channel_kind: ChannelReadGrantChannelKind,
    channel_archived: bool,
    actor_channel_role: Option<RegistrationCallerRole>,
    channel_has_in_channel_approver: bool,
    actor_is_current_agent_owner: bool,
    agent_known_in_channel: bool,
) -> ChannelReadGrantRevokeAuthority {
    if channel_kind == ChannelReadGrantChannelKind::Dm {
        return ChannelReadGrantRevokeAuthority::NotFound;
    }
    if workspace_role == RegistrationCallerRole::Guest {
        return ChannelReadGrantRevokeAuthority::Forbidden;
    }
    let manager_verdict = judge_channel_read_grant_manager_access(
        workspace_role,
        channel_kind,
        actor_channel_role,
        channel_has_in_channel_approver,
    );
    if manager_verdict == ChannelReadGrantAccessVerdict::Allowed {
        return ChannelReadGrantRevokeAuthority::ChannelApprover;
    }
    if channel_kind == ChannelReadGrantChannelKind::Private
        && channel_archived
        && !channel_has_in_channel_approver
        && workspace_role.is_admin()
        && agent_known_in_channel
    {
        return ChannelReadGrantRevokeAuthority::ChannelApprover;
    }
    if actor_is_current_agent_owner {
        match channel_kind {
            ChannelReadGrantChannelKind::Public => {
                return ChannelReadGrantRevokeAuthority::AgentOwner;
            }
            ChannelReadGrantChannelKind::Private => {
                if actor_channel_role.is_some() || agent_known_in_channel {
                    return ChannelReadGrantRevokeAuthority::AgentOwner;
                }
                return ChannelReadGrantRevokeAuthority::NotFound;
            }
            ChannelReadGrantChannelKind::Dm => return ChannelReadGrantRevokeAuthority::NotFound,
        }
    }
    match manager_verdict {
        ChannelReadGrantAccessVerdict::Allowed => ChannelReadGrantRevokeAuthority::ChannelApprover,
        ChannelReadGrantAccessVerdict::Forbidden => ChannelReadGrantRevokeAuthority::Forbidden,
        ChannelReadGrantAccessVerdict::NotFound => ChannelReadGrantRevokeAuthority::NotFound,
    }
}

/// Verdict for a downgrade request comparing `current` and `requested` tiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelReadTierTransition {
    Downgrade,
    NoOp,
    UpgradeForbidden,
}

pub fn judge_tier_downgrade(
    current: ChannelReadTier,
    requested: ChannelReadTier,
) -> ChannelReadTierTransition {
    if requested < current {
        ChannelReadTierTransition::Downgrade
    } else if requested == current {
        ChannelReadTierTransition::NoOp
    } else {
        ChannelReadTierTransition::UpgradeForbidden
    }
}

// ---------------------------------------------------------------------------
// Tenant-scoped DB operations (RLS enforced, sqlx runtime queries)
// ---------------------------------------------------------------------------

fn decode_grant_row(row: &sqlx::postgres::PgRow) -> Result<AgentChannelReadGrant, DbError> {
    let tier_raw: String = row.try_get("tier")?;
    let tier = ChannelReadTier::parse(&tier_raw).ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            format!("unknown agent_channel_read_grant.tier '{tier_raw}'").into(),
        ))
    })?;
    let source_raw: String = row.try_get("grant_source")?;
    let grant_source = ChannelReadGrantSource::parse(&source_raw).ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            format!("unknown agent_channel_read_grant.grant_source '{source_raw}'").into(),
        ))
    })?;
    let approved_at: DateTime<Utc> = row.try_get("approved_at")?;
    let revoked_at: Option<DateTime<Utc>> = row.try_get("revoked_at")?;
    Ok(AgentChannelReadGrant {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        channel_id: row.try_get("channel_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        tier,
        grant_source,
        approved_by_member_id: row.try_get("approved_by_member_id")?,
        approved_at_ms: approved_at.timestamp_millis(),
        approved_at,
        revoked_by_member_id: row.try_get("revoked_by_member_id")?,
        revoked_at_ms: revoked_at.map(|ts| ts.timestamp_millis()),
        revoked_at,
    })
}

/// Run the one-time, idempotent legacy team-seat migration for `workspace_id`
/// inside an already tenant-scoped transaction (`SET LOCAL app.workspace_id`).
///
/// Returns the number of newly created legacy team grants (always `0` on the
/// second run and for any team seat added after the first migration).
pub async fn migrate_workspace_agent_channel_read_grants_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<i64, DbError> {
    let inserted: i64 =
        sqlx::query_scalar("SELECT public.backfill_workspace_agent_channel_read_grants($1)")
            .bind(workspace_id)
            .fetch_one(&mut *conn)
            .await?;
    Ok(inserted)
}

/// Load the current live read grant (if any), effective tier, and latest
/// revocation timestamp for `(channel_id, agent_member_id)`.
pub async fn load_channel_read_grant_state_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<ChannelReadGrantSnapshot, DbError> {
    let live_row = sqlx::query(
        "SELECT id, workspace_id, channel_id, agent_member_id, tier, grant_source, \
                approved_by_member_id, approved_at, revoked_by_member_id, revoked_at \
           FROM agent_channel_read_grant \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND agent_member_id = $3 \
            AND revoked_at IS NULL",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let live_grant = live_row.as_ref().map(decode_grant_row).transpose()?;
    let last_revoked_at: Option<DateTime<Utc>> = sqlx::query_scalar(
        "SELECT revoked_at \
           FROM agent_channel_read_grant \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND agent_member_id = $3 \
            AND revoked_at IS NOT NULL \
          ORDER BY revoked_at DESC, id DESC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let effective = EffectiveChannelReadGrant::from_stored(live_grant.as_ref());
    Ok(ChannelReadGrantSnapshot {
        effective_tier: effective.tier,
        live_grant,
        last_revoked_at_ms: last_revoked_at.map(|ts| ts.timestamp_millis()),
    })
}

/// Raw read-grant classification for ADR-0162 증보 17 quick-add (#7505):
/// never panics or turns an unknown/corrupt stored row into a 500 — instead
/// returns [`Self::Unresolvable`] so quick-add fails closed (`409
/// read_tier_unresolvable`, excluded from one-tap candidates).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawChannelReadGrantState {
    NeverTiered,
    RevokedOnly,
    Live {
        id: Uuid,
        tier: ChannelReadTier,
        approved_at_ms: i64,
    },
    Unresolvable,
}

/// Raw columns of a live `agent_channel_read_grant` row fed into
/// [`classify_raw_channel_read_grant`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RawLiveChannelReadGrant<'a> {
    pub id: Uuid,
    pub tier: Option<&'a str>,
    pub approved_at: Option<DateTime<Utc>>,
}

/// Pure classifier over raw DB columns `(live_row, has_revoked)`.
pub fn classify_raw_channel_read_grant(
    live: Option<RawLiveChannelReadGrant<'_>>,
    has_revoked: bool,
) -> RawChannelReadGrantState {
    match live {
        Some(RawLiveChannelReadGrant {
            id,
            tier: Some(raw_tier),
            approved_at: Some(approved_at),
        }) => match ChannelReadTier::parse(raw_tier) {
            Some(tier) => RawChannelReadGrantState::Live {
                id,
                tier,
                approved_at_ms: approved_at.timestamp_millis(),
            },
            None => RawChannelReadGrantState::Unresolvable,
        },
        Some(_) => RawChannelReadGrantState::Unresolvable,
        None if has_revoked => RawChannelReadGrantState::RevokedOnly,
        None => RawChannelReadGrantState::NeverTiered,
    }
}

/// Pure classifier over set-aggregated `agent_channel_read_grant` columns
/// (e.g., from a `LEFT JOIN LATERAL` in inbox list/count queries), matching
/// [`load_raw_channel_read_grant_for_quick_add_in_tx`] identically without per-row
/// round-trips.
pub fn classify_aggregated_channel_read_grant(
    live_count: i64,
    live_id: Option<Uuid>,
    live_tier: Option<&str>,
    live_approved_at: Option<DateTime<Utc>>,
    has_revoked: bool,
) -> RawChannelReadGrantState {
    if live_count > 1 {
        return RawChannelReadGrantState::Unresolvable;
    }
    if live_count == 1 {
        let Some(id) = live_id else {
            return RawChannelReadGrantState::Unresolvable;
        };
        return classify_raw_channel_read_grant(
            Some(RawLiveChannelReadGrant {
                id,
                tier: live_tier,
                approved_at: live_approved_at,
            }),
            false,
        );
    }
    if live_count < 0 {
        return RawChannelReadGrantState::Unresolvable;
    }
    classify_raw_channel_read_grant(None, has_revoked)
}

/// Load (and optionally `FOR UPDATE`-lock) the raw read-grant state for
/// `(channel_id, agent_member_id)` for ADR-0162 증보 17 quick-add (#7505).
///
/// When `lock_live_for_update` is `true`, takes `FOR UPDATE` on any live row
/// (lock order step ⑤, matching [`lock_live_channel_read_grant_in_tx`]).
pub async fn load_raw_channel_read_grant_for_quick_add_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    lock_live_for_update: bool,
) -> Result<RawChannelReadGrantState, DbError> {
    let live_sql = if lock_live_for_update {
        "SELECT id, tier, approved_at \
           FROM agent_channel_read_grant \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND agent_member_id = $3 \
            AND revoked_at IS NULL \
          FOR UPDATE"
    } else {
        "SELECT id, tier, approved_at \
           FROM agent_channel_read_grant \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND agent_member_id = $3 \
            AND revoked_at IS NULL"
    };
    let live_rows = sqlx::query(live_sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(agent_member_id)
        .fetch_all(&mut *conn)
        .await?;
    if live_rows.len() > 1 {
        return Ok(RawChannelReadGrantState::Unresolvable);
    }
    if let Some(row) = live_rows.first() {
        let id: Uuid = row.try_get("id")?;
        let tier: Option<String> = row.try_get("tier")?;
        let approved_at: Option<DateTime<Utc>> = row.try_get("approved_at")?;
        return Ok(classify_raw_channel_read_grant(
            Some(RawLiveChannelReadGrant {
                id,
                tier: tier.as_deref(),
                approved_at,
            }),
            false,
        ));
    }
    let has_revoked: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 \
              FROM agent_channel_read_grant \
             WHERE workspace_id = $1 \
               AND channel_id = $2 \
               AND agent_member_id = $3 \
               AND revoked_at IS NOT NULL \
         )",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(classify_raw_channel_read_grant(None, has_revoked))
}

/// Lock (`FOR UPDATE`) the live read grant for `(channel_id, agent_member_id)`,
/// if one exists.
pub async fn lock_live_channel_read_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentChannelReadGrant>, DbError> {
    let row = sqlx::query(
        "SELECT id, workspace_id, channel_id, agent_member_id, tier, grant_source, \
                approved_by_member_id, approved_at, revoked_by_member_id, revoked_at \
           FROM agent_channel_read_grant \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND agent_member_id = $3 \
            AND revoked_at IS NULL \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_grant_row).transpose()
}

/// Whether approving a personal external agent seat request must persist an
/// initial ① (`mention_thread`) floor row in `agent_channel_read_grant` inside
/// the same transaction (ADR-0162 N2 · 증보 13 PX2, ADR-0229 D3).
///
/// * `NeverTiered` → `true`: persist ① so turning off the channel access layer
///   later never reopens the seat to unrestricted channel history.
/// * `Live { .. }` → `false`: preserve any existing separate read grant.
/// * `RevokedOnly` → `false`: preserve any existing revocation (already
///   enforces ① even when the access layer is off).
/// * `Unresolvable` → `false`: never mask a corrupt grant row.
pub const fn should_persist_initial_personal_seat_tier1(state: RawChannelReadGrantState) -> bool {
    matches!(state, RawChannelReadGrantState::NeverTiered)
}

/// Persist an initial ① (`mention_thread`) channel read floor for a newly
/// approved personal seat inside the approval transaction, **only** when the
/// `(channel_id, agent_member_id)` seat has no prior live or revoked rows in
/// `agent_channel_read_grant` (ADR-0162 N2 · 증보 13 PX2, ADR-0229 D3).
///
/// Preserves any existing separate approval (`Live`) or revocation
/// (`RevokedOnly`) untouched (`WHERE NOT EXISTS (...)`). Returns `Some(grant)`
/// if the ① floor row was inserted, or `None` if a row already existed.
pub async fn ensure_initial_mention_thread_read_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    approved_by_member_id: Uuid,
) -> Result<Option<AgentChannelReadGrant>, DbError> {
    let row = sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         SELECT $1, $2, $3, $4, $5, $6, clock_timestamp() \
          WHERE NOT EXISTS ( \
            SELECT 1 \
              FROM agent_channel_read_grant g \
             WHERE g.workspace_id = $1 \
               AND g.channel_id = $2 \
               AND g.agent_member_id = $3 \
          ) \
         RETURNING id, workspace_id, channel_id, agent_member_id, tier, grant_source, \
                   approved_by_member_id, approved_at, revoked_by_member_id, revoked_at",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(ChannelReadTier::MentionThread.as_str())
    .bind(ChannelReadGrantSource::DirectChannelAdd.as_str())
    .bind(approved_by_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_grant_row).transpose()
}

/// Insert one direct-add channel read grant (R30). Caller has already verified
/// permissions, team classification, channel liveness, and absence of an
/// existing live grant inside the same tenant transaction.
pub async fn insert_direct_add_channel_read_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    tier: ChannelReadTier,
    approved_by_member_id: Uuid,
) -> Result<AgentChannelReadGrant, DbError> {
    let row = sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp()) \
         RETURNING id, workspace_id, channel_id, agent_member_id, tier, grant_source, \
                   approved_by_member_id, approved_at, revoked_by_member_id, revoked_at",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(tier.as_str())
    .bind(ChannelReadGrantSource::DirectChannelAdd.as_str())
    .bind(approved_by_member_id)
    .fetch_one(&mut *conn)
    .await?;
    decode_grant_row(&row)
}

/// Insert one channel read grant created by approving an in-channel access
/// request card (R23 · R24, #7663).
///
/// Caller has already verified permissions, channel liveness, agent seating,
/// and superseded any narrower live grant inside the same tenant transaction.
pub async fn insert_access_request_channel_read_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    tier: ChannelReadTier,
    approved_by_member_id: Uuid,
) -> Result<AgentChannelReadGrant, DbError> {
    let row = sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp()) \
         RETURNING id, workspace_id, channel_id, agent_member_id, tier, grant_source, \
                   approved_by_member_id, approved_at, revoked_by_member_id, revoked_at",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(tier.as_str())
    .bind(ChannelReadGrantSource::AccessRequest.as_str())
    .bind(approved_by_member_id)
    .fetch_one(&mut *conn)
    .await?;
    decode_grant_row(&row)
}

/// Downgrade a locked live read grant's `tier` without touching `approved_at`
/// or `approved_by_member_id` (ADR-0229 D3 · R24).
pub async fn downgrade_channel_read_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    grant_id: Uuid,
    expected_current_tier: ChannelReadTier,
    new_tier: ChannelReadTier,
) -> Result<Option<AgentChannelReadGrant>, DbError> {
    debug_assert!(
        new_tier < expected_current_tier,
        "downgrade_channel_read_grant_in_tx requires strictly narrower tier"
    );
    let row = sqlx::query(
        "UPDATE agent_channel_read_grant \
            SET tier = $4, \
                updated_at = now() \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND revoked_at IS NULL \
            AND tier = $3 \
         RETURNING id, workspace_id, channel_id, agent_member_id, tier, grant_source, \
                   approved_by_member_id, approved_at, revoked_by_member_id, revoked_at",
    )
    .bind(workspace_id)
    .bind(grant_id)
    .bind(expected_current_tier.as_str())
    .bind(new_tier.as_str())
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_grant_row).transpose()
}

/// Revoke the live read grant (if any) for `(channel_id, agent_member_id)` inside
/// the caller's tenant transaction (ADR-0229 D3 · R28, #7437).
///
/// Called when an agent leaves or is removed from a channel, when a wider grant
/// supersedes an earlier tier, or when an authorized channel approver or agent
/// owner directly revokes the grant (#7758).
/// `GREATEST(clock_timestamp(), approved_at)` preserves the table's
/// `revoked_at >= approved_at` check constraint even within the same microsecond.
pub async fn revoke_channel_read_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    revoked_by_member_id: Option<Uuid>,
) -> Result<Option<AgentChannelReadGrant>, DbError> {
    let row = sqlx::query(
        "UPDATE agent_channel_read_grant \
            SET revoked_at = GREATEST(clock_timestamp(), approved_at), \
                revoked_by_member_id = $4, \
                updated_at = now() \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND agent_member_id = $3 \
            AND revoked_at IS NULL \
         RETURNING id, workspace_id, channel_id, agent_member_id, tier, grant_source, \
                   approved_by_member_id, approved_at, revoked_by_member_id, revoked_at",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(revoked_by_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_grant_row).transpose()
}

/// Returns `true` when a wider (`since_approved` or `history`) channel read
/// grant for `(channel_id, agent_member_id)` on a public or private channel was
/// revoked strictly after `since` (typically `agent_run.created_at`).
///
/// Used right before publishing a gateway or Agent Port reply (#7758 · R28) so
/// an in-flight run that started under a wider tier cannot post after the grant
/// is revoked, while a fresh run started after revocation keeps tier ①.
pub async fn was_wider_channel_read_grant_revoked_since_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    since: DateTime<Utc>,
) -> Result<bool, DbError> {
    let revoked: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM agent_channel_read_grant g \
             JOIN channel c \
               ON c.workspace_id = g.workspace_id \
              AND c.id = g.channel_id \
              AND c.kind IN ('public', 'private') \
            WHERE g.workspace_id = $1 \
              AND g.channel_id = $2 \
              AND g.agent_member_id = $3 \
              AND g.tier IN ('since_approved', 'history') \
              AND g.revoked_at IS NOT NULL \
              AND g.revoked_at > $4 \
         )",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(since)
    .fetch_one(&mut *conn)
    .await?;
    Ok(revoked)
}

/// Resolve whether `agent_member_id` exists in `workspace_id` and, if so, who
/// its current active non-guest human owner is (ADR-0229 R28 · R29, #7758).
///
/// * `None` — no agent row with that id exists in `workspace_id`.
/// * `Some(owner)` — agent exists; `owner` is `Some(member_id)` when an active,
///   non-deleted, non-guest human currently owns (`Personal` / `Pending`) or
///   co-manages (`Team`) the agent, and `None` otherwise (e.g. team-only after
///   transfer, `owner_mismatch`, guest/suspended/departed owner).
pub async fn load_agent_current_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Option<Uuid>>, DbError> {
    let row = sqlx::query(
        "SELECT a.classification, \
                a.classification_status, \
                a.classification_pending_reason, \
                CASE WHEN a.owner_human_id IS NOT NULL \
                      AND EXISTS ( \
                        SELECT 1 \
                          FROM member om \
                          JOIN workspace_membership owm \
                            ON owm.workspace_id = om.workspace_id \
                           AND owm.member_id = om.id \
                         WHERE om.workspace_id = a.workspace_id \
                           AND om.id = a.owner_human_id \
                           AND om.kind = 'human' \
                           AND om.status = 'active' \
                           AND om.deleted_at IS NULL \
                           AND owm.role <> 'guest' \
                      ) \
                     THEN a.owner_human_id \
                     ELSE NULL \
                END AS active_owner_human_id \
           FROM member m \
           JOIN agent a \
             ON a.workspace_id = m.workspace_id \
            AND a.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.id = $2 \
            AND m.kind = 'agent'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };
    let class_raw: Option<String> = row.try_get("classification")?;
    let status_raw: String = row.try_get("classification_status")?;
    let pending_reason: Option<String> = row.try_get("classification_pending_reason")?;
    let active_owner: Option<Uuid> = row.try_get("active_owner_human_id")?;
    let classification = class_raw
        .as_deref()
        .and_then(crate::classification::AgentClassification::parse);
    let classification_status =
        crate::classification::AgentClassificationStatus::parse(&status_raw)
            .unwrap_or(crate::classification::AgentClassificationStatus::Pending);
    let active_co_owner = if classification_status
        == crate::classification::AgentClassificationStatus::Classified
        && classification == Some(crate::classification::AgentClassification::Team)
    {
        crate::classification::active_co_managing_owner_in_tx(conn, workspace_id, agent_member_id)
            .await?
    } else {
        None
    };
    let current_owner = crate::team_memory_grant::resolve_effective_team_memory_owner(
        classification_status,
        classification,
        pending_reason.as_deref(),
        active_owner,
        active_co_owner,
    );
    Ok(Some(current_owner))
}

// ---------------------------------------------------------------------------
// Agent Port read floor (ADR-0229 D3 · R25 ~ R27 · R31, #6982)
// ---------------------------------------------------------------------------

/// A narrowed Agent Port channel read (#6982); see [`agent_port_read_floor`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentPortReadFloor {
    /// ① The messages that call the agent and their threads (R25).
    MentionThreads,
    /// ② ①, plus every message created at or after the approval time (R26).
    MentionThreadsOrSince(DateTime<Utc>),
}

/// The floor an Agent Port channel read (`oort_conversation_read` and the conversation a job
/// carries) is held to, or `None` for the whole channel.
///
/// * A live stored row is enforced as stored whatever the access-layer switch says: the switch
///   gates new issuance, and a floor already applied is kept (D3 「처음 값은 꺼짐」).
///   ③ → `None`, ② → ① plus messages since `approved_at`, ① → ①.
/// * Only revoked rows → ① (D3 「회수 후에는 … ①만 남는다」).
/// * No row at all: while the access layer is off the seat reads what it read before the layer
///   existed (`None`); once it is on, the seat starts at ① (D3 「기존 개인 자리는 접근 층을 켜면
///   ①로 시작한다」). Team seats that existed on rollout day carry an ③ row from the R31 migration.
/// * ② or ③ without an approval time fails closed to ①, like [`can_agent_read_channel_message`].
pub fn agent_port_read_floor(
    snapshot: &ChannelReadGrantSnapshot,
    access_layer_enabled: bool,
) -> Option<AgentPortReadFloor> {
    let never_tiered = snapshot.live_grant.is_none() && snapshot.last_revoked_at_ms.is_none();
    read_floor_from_grant(
        EffectiveChannelReadGrant::from_stored(snapshot.live_grant.as_ref()),
        never_tiered,
        access_layer_enabled,
    )
}

/// The managed worker's read floor for one seat (#7023, ADR-0229 D3 · 검증 표 「접근 회수·기록」): the
/// same judgment as [`agent_port_read_floor`], fed by the stored facts the worker may read through
/// `public.agent_channel_read_floor_for_worker` (the worker role holds no privilege on the table).
/// A tier string this build does not know fails closed to ①.
pub fn worker_read_floor(
    live_tier: Option<&str>,
    live_approved_at: Option<DateTime<Utc>>,
    has_revoked: bool,
    access_layer_enabled: bool,
) -> Option<AgentPortReadFloor> {
    let grant = match (live_tier, live_approved_at) {
        (Some(raw), Some(approved_at)) => match ChannelReadTier::parse(raw) {
            Some(tier) => EffectiveChannelReadGrant {
                tier,
                approved_at: Some(approved_at),
            },
            None => EffectiveChannelReadGrant::DEFAULT_MENTION_THREAD,
        },
        _ => EffectiveChannelReadGrant::DEFAULT_MENTION_THREAD,
    };
    let never_tiered = live_tier.is_none() && !has_revoked;
    read_floor_from_grant(grant, never_tiered, access_layer_enabled)
}

/// The managed worker's floor for `agent_member_id` in `channel_id` (#7023), read inside the job's
/// tenant transaction. Only public and private channels carry a stored tier; a DM reads as before
/// (`None`), like the Agent Port's floor.
pub async fn worker_read_floor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    access_layer_enabled: bool,
) -> Result<Option<AgentPortReadFloor>, DbError> {
    let tiered: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM channel \
          WHERE workspace_id = $1 AND id = $2 AND kind IN ('public', 'private'))",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    if !tiered {
        return Ok(None);
    }
    let (live_tier, live_approved_at, has_revoked): (Option<String>, Option<DateTime<Utc>>, bool) =
        sqlx::query_as(
            "SELECT live_tier, live_approved_at, has_revoked \
               FROM public.agent_channel_read_floor_for_worker($1, $2, $3)",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(agent_member_id)
        .fetch_one(&mut *conn)
        .await?;
    Ok(worker_read_floor(
        live_tier.as_deref(),
        live_approved_at,
        has_revoked,
        access_layer_enabled,
    ))
}

/// The one floor rule both doors share: a seat that was never tiered reads as before while the
/// access layer is off; otherwise ③ reads the whole channel, ② adds what came after its approval,
/// and anything else (①, a revoked seat, a tier without an approval time) is ①.
fn read_floor_from_grant(
    grant: EffectiveChannelReadGrant,
    never_tiered: bool,
    access_layer_enabled: bool,
) -> Option<AgentPortReadFloor> {
    if never_tiered && !access_layer_enabled {
        return None;
    }
    match (grant.tier, grant.approved_at) {
        (ChannelReadTier::History, Some(_)) => None,
        (ChannelReadTier::SinceApproved, Some(approved_at)) => {
            Some(AgentPortReadFloor::MentionThreadsOrSince(approved_at))
        }
        _ => Some(AgentPortReadFloor::MentionThreads),
    }
}

#[cfg(test)]
mod tests {
    use chrono::Duration;

    use super::*;

    const CH_A: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0001);
    const CH_B: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0002);
    const MSG_TRIGGER: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0010);
    const MSG_REPLY_SAME: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0011);
    const MSG_OTHER_ROOT: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0020);
    const MSG_OTHER_REPLY: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0021);
    const MSG_BEFORE: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0030);
    const MSG_EXACT: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0031);
    const MSG_AFTER: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0032);

    fn base_time() -> DateTime<Utc> {
        DateTime::from_timestamp_millis(1_796_000_000_000).expect("valid timestamp")
    }

    #[test]
    fn tier_two_denies_message_just_before_approved_at_and_allows_just_after() {
        let approved_at = base_time();
        let grant = EffectiveChannelReadGrant {
            tier: ChannelReadTier::SinceApproved,
            approved_at: Some(approved_at),
        };

        let just_before = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_BEFORE,
            root_id: None,
            created_at: approved_at - Duration::milliseconds(1),
        };
        let exact = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_EXACT,
            root_id: None,
            created_at: approved_at,
        };
        let just_after = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_AFTER,
            root_id: None,
            created_at: approved_at + Duration::milliseconds(1),
        };

        assert_eq!(
            can_agent_read_channel_message(CH_A, grant, None, &just_before),
            ChannelReadVerdict::Deny(ChannelReadDenyReason::BeforeApprovedAt),
            "tier ② must refuse a message created strictly before approved_at"
        );
        assert_eq!(
            can_agent_read_channel_message(CH_A, grant, None, &exact),
            ChannelReadVerdict::Allow(ChannelReadAllowReason::SinceApprovedWindow),
            "tier ② allows a message at exact approved_at"
        );
        assert_eq!(
            can_agent_read_channel_message(CH_A, grant, None, &just_after),
            ChannelReadVerdict::Allow(ChannelReadAllowReason::SinceApprovedWindow),
            "tier ② allows a message created just after approved_at"
        );

        // Fail closed when approved_at is absent.
        let broken_grant = EffectiveChannelReadGrant {
            tier: ChannelReadTier::SinceApproved,
            approved_at: None,
        };
        assert_eq!(
            can_agent_read_channel_message(CH_A, broken_grant, None, &just_after),
            ChannelReadVerdict::Deny(ChannelReadDenyReason::MissingApprovedTimestamp)
        );
    }

    #[test]
    fn tier_one_allows_calling_message_and_its_thread_and_denies_other_threads() {
        let t0 = base_time();
        let grant = EffectiveChannelReadGrant::DEFAULT_MENTION_THREAD;
        let ctx = MentionThreadContext {
            channel_id: CH_A,
            trigger_message_id: MSG_TRIGGER,
            thread_root_id: MSG_TRIGGER,
        };

        let trigger = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_TRIGGER,
            root_id: None,
            created_at: t0,
        };
        let same_thread_reply = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_REPLY_SAME,
            root_id: Some(MSG_TRIGGER),
            created_at: t0 + Duration::seconds(5),
        };
        let other_root = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_OTHER_ROOT,
            root_id: None,
            created_at: t0 + Duration::seconds(10),
        };
        let other_thread_reply = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_OTHER_REPLY,
            root_id: Some(MSG_OTHER_ROOT),
            created_at: t0 + Duration::seconds(15),
        };

        assert_eq!(
            can_agent_read_channel_message(CH_A, grant, Some(ctx), &trigger),
            ChannelReadVerdict::Allow(ChannelReadAllowReason::MentionThreadContext)
        );
        assert_eq!(
            can_agent_read_channel_message(CH_A, grant, Some(ctx), &same_thread_reply),
            ChannelReadVerdict::Allow(ChannelReadAllowReason::MentionThreadContext)
        );
        assert_eq!(
            can_agent_read_channel_message(CH_A, grant, Some(ctx), &other_root),
            ChannelReadVerdict::Deny(ChannelReadDenyReason::OutsideMentionThread)
        );
        assert_eq!(
            can_agent_read_channel_message(CH_A, grant, Some(ctx), &other_thread_reply),
            ChannelReadVerdict::Deny(ChannelReadDenyReason::OutsideMentionThread)
        );
        // Without a mention context, tier ① denies every channel message.
        assert_eq!(
            can_agent_read_channel_message(CH_A, grant, None, &trigger),
            ChannelReadVerdict::Deny(ChannelReadDenyReason::OutsideMentionThread)
        );

        // When invoked from a thread reply, both the root message and sibling replies
        // in that same thread are allowed, while another thread is denied.
        let reply_ctx = MentionThreadContext {
            channel_id: CH_A,
            trigger_message_id: MSG_REPLY_SAME,
            thread_root_id: MSG_TRIGGER,
        };
        assert!(
            can_agent_read_channel_message(CH_A, grant, Some(reply_ctx), &trigger).is_allowed()
        );
        assert!(
            can_agent_read_channel_message(CH_A, grant, Some(reply_ctx), &same_thread_reply)
                .is_allowed()
        );
        assert!(
            !can_agent_read_channel_message(CH_A, grant, Some(reply_ctx), &other_thread_reply)
                .is_allowed()
        );
    }

    #[test]
    fn tier_three_allows_past_messages_and_downgrade_to_two_immediately_denies_before_approved_at()
    {
        let approved_at = base_time();
        let past_message = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_BEFORE,
            root_id: None,
            created_at: approved_at - Duration::hours(24),
        };
        let after_message = ChannelMessageReadCandidate {
            channel_id: CH_A,
            message_id: MSG_AFTER,
            root_id: None,
            created_at: approved_at + Duration::seconds(1),
        };

        let mut stored = AgentChannelReadGrant {
            id: Uuid::from_u128(100),
            workspace_id: Uuid::from_u128(1),
            channel_id: CH_A,
            agent_member_id: Uuid::from_u128(2),
            tier: ChannelReadTier::History,
            grant_source: ChannelReadGrantSource::LegacyTeamMigration,
            approved_by_member_id: None,
            approved_at,
            approved_at_ms: approved_at.timestamp_millis(),
            revoked_by_member_id: None,
            revoked_at: None,
            revoked_at_ms: None,
        };

        let eff_three = EffectiveChannelReadGrant::from_stored(Some(&stored));
        assert_eq!(
            can_agent_read_channel_message(CH_A, eff_three, None, &past_message),
            ChannelReadVerdict::Allow(ChannelReadAllowReason::FullChannelHistory)
        );
        // Cross-channel message is still denied even under tier ③.
        let foreign_channel_msg = ChannelMessageReadCandidate {
            channel_id: CH_B,
            ..past_message
        };
        assert_eq!(
            can_agent_read_channel_message(CH_A, eff_three, None, &foreign_channel_msg),
            ChannelReadVerdict::Deny(ChannelReadDenyReason::DifferentChannel)
        );

        // Downgrade ③ → ② keeping approved_at unchanged.
        stored.tier = ChannelReadTier::SinceApproved;
        let eff_two = EffectiveChannelReadGrant::from_stored(Some(&stored));
        assert_eq!(eff_two.approved_at, Some(approved_at));
        assert_eq!(
            can_agent_read_channel_message(CH_A, eff_two, None, &past_message),
            ChannelReadVerdict::Deny(ChannelReadDenyReason::BeforeApprovedAt)
        );
        assert_eq!(
            can_agent_read_channel_message(CH_A, eff_two, None, &after_message),
            ChannelReadVerdict::Allow(ChannelReadAllowReason::SinceApprovedWindow)
        );

        // Revoked grant collapses to ① and denies both past and after messages outside mention context.
        stored.revoked_at = Some(approved_at + Duration::minutes(5));
        let eff_revoked = EffectiveChannelReadGrant::from_stored(Some(&stored));
        assert_eq!(
            eff_revoked,
            EffectiveChannelReadGrant::DEFAULT_MENTION_THREAD
        );
        assert_eq!(
            can_agent_read_channel_message(CH_A, eff_revoked, None, &after_message),
            ChannelReadVerdict::Deny(ChannelReadDenyReason::OutsideMentionThread)
        );
    }

    #[test]
    fn r30_direct_add_requires_both_workspace_admin_and_channel_approval_authority() {
        use ChannelReadGrantAccessVerdict::*;
        use ChannelReadGrantChannelKind::*;
        use RegistrationCallerRole::*;

        // Channel-only admin (workspace member) cannot direct-add with a tier grant.
        assert_eq!(
            judge_direct_add_grant_authority(Member, Public, true, true),
            Forbidden
        );
        assert_eq!(
            judge_direct_add_grant_authority(Member, Private, true, true),
            Forbidden
        );
        assert_eq!(
            judge_direct_add_grant_authority(Guest, Public, true, true),
            Forbidden
        );

        // Workspace owner/admin inside the channel succeeds on public and private channels.
        for admin in [Owner, Admin] {
            assert_eq!(
                judge_direct_add_grant_authority(admin, Public, true, true),
                Allowed
            );
            assert_eq!(
                judge_direct_add_grant_authority(admin, Private, true, true),
                Allowed
            );
            // Outside a private channel: 404 (no existence leak).
            assert_eq!(
                judge_direct_add_grant_authority(admin, Private, false, false),
                NotFound
            );
            assert_eq!(
                judge_direct_add_grant_authority(admin, Private, false, true),
                NotFound
            );
            // Outside a public channel: allowed only when no in-channel approver exists (R24).
            assert_eq!(
                judge_direct_add_grant_authority(admin, Public, false, true),
                Forbidden
            );
            assert_eq!(
                judge_direct_add_grant_authority(admin, Public, false, false),
                Allowed
            );
            // DMs are never channel-grant targets.
            assert_eq!(
                judge_direct_add_grant_authority(admin, Dm, true, true),
                NotFound
            );
        }
    }

    #[test]
    fn r24_downgrade_matrix_matches_channel_admin_in_channel_ws_admin_and_refusals() {
        use ChannelReadGrantAccessVerdict::*;
        use ChannelReadGrantChannelKind::*;
        use RegistrationCallerRole::*;

        // Positive: this channel's admin (workspace member + channel admin/owner).
        for ch_admin in [Owner, Admin] {
            assert_eq!(
                judge_channel_read_grant_manager_access(Member, Public, Some(ch_admin), true),
                Allowed
            );
            assert_eq!(
                judge_channel_read_grant_manager_access(Member, Private, Some(ch_admin), true),
                Allowed
            );
        }

        // Positive: workspace admin seated in the channel (even as plain channel member).
        for ws_admin in [Owner, Admin] {
            assert_eq!(
                judge_channel_read_grant_manager_access(ws_admin, Public, Some(Member), true),
                Allowed
            );
            assert_eq!(
                judge_channel_read_grant_manager_access(ws_admin, Private, Some(Member), true),
                Allowed
            );
            // Outside public channel: forbidden when in-channel approver exists, allowed when none.
            assert_eq!(
                judge_channel_read_grant_manager_access(ws_admin, Public, None, true),
                Forbidden
            );
            assert_eq!(
                judge_channel_read_grant_manager_access(ws_admin, Public, None, false),
                Allowed
            );
            // Outside private channel: 404.
            assert_eq!(
                judge_channel_read_grant_manager_access(ws_admin, Private, None, false),
                NotFound
            );
        }

        // Negative: ordinary member (seated or outside) and neighbor-channel admin (not admin here).
        assert_eq!(
            judge_channel_read_grant_manager_access(Member, Public, Some(Member), true),
            Forbidden
        );
        assert_eq!(
            judge_channel_read_grant_manager_access(Member, Private, Some(Member), true),
            Forbidden
        );
        assert_eq!(
            judge_channel_read_grant_manager_access(Member, Public, None, false),
            Forbidden
        );
        assert_eq!(
            judge_channel_read_grant_manager_access(Member, Private, None, false),
            NotFound
        );

        // Negative: guest is always forbidden even with a stale channel admin role.
        assert_eq!(
            judge_channel_read_grant_manager_access(Guest, Public, Some(Admin), true),
            Forbidden
        );
        assert_eq!(
            judge_channel_read_grant_manager_access(Guest, Private, Some(Owner), true),
            Forbidden
        );

        // Negative: DMs are never managed by channel read grants.
        assert_eq!(
            judge_channel_read_grant_manager_access(Owner, Dm, Some(Owner), true),
            NotFound
        );
    }

    #[test]
    fn tier_downgrade_transition_allows_narrowing_only_and_refuses_widening() {
        use ChannelReadTier::*;
        use ChannelReadTierTransition::*;

        assert_eq!(judge_tier_downgrade(History, SinceApproved), Downgrade);
        assert_eq!(judge_tier_downgrade(History, MentionThread), Downgrade);
        assert_eq!(
            judge_tier_downgrade(SinceApproved, MentionThread),
            Downgrade
        );

        assert_eq!(judge_tier_downgrade(History, History), NoOp);
        assert_eq!(judge_tier_downgrade(SinceApproved, SinceApproved), NoOp);
        assert_eq!(judge_tier_downgrade(MentionThread, MentionThread), NoOp);

        assert_eq!(
            judge_tier_downgrade(MentionThread, SinceApproved),
            UpgradeForbidden
        );
        assert_eq!(
            judge_tier_downgrade(MentionThread, History),
            UpgradeForbidden
        );
        assert_eq!(
            judge_tier_downgrade(SinceApproved, History),
            UpgradeForbidden
        );
    }

    /// #6982: the Agent Port read floor. A stored row is enforced whatever the access-layer
    /// switch says; only a seat with no row at all depends on the switch.
    #[test]
    fn agent_port_read_floor_follows_the_stored_tier_and_the_switch_only_for_untiered_seats() {
        let agent = Uuid::from_u128(2);
        let approved_at = base_time();
        let row = |tier| AgentChannelReadGrant {
            id: Uuid::from_u128(100),
            workspace_id: Uuid::from_u128(1),
            channel_id: CH_A,
            agent_member_id: agent,
            tier,
            grant_source: ChannelReadGrantSource::DirectChannelAdd,
            approved_by_member_id: Some(Uuid::from_u128(3)),
            approved_at,
            approved_at_ms: approved_at.timestamp_millis(),
            revoked_by_member_id: None,
            revoked_at: None,
            revoked_at_ms: None,
        };
        let live = |tier| ChannelReadGrantSnapshot {
            effective_tier: tier,
            live_grant: Some(row(tier)),
            last_revoked_at_ms: None,
        };
        let one = Some(AgentPortReadFloor::MentionThreads);
        let two = Some(AgentPortReadFloor::MentionThreadsOrSince(approved_at));
        for layer in [false, true] {
            assert_eq!(
                agent_port_read_floor(&live(ChannelReadTier::History), layer),
                None
            );
            assert_eq!(
                agent_port_read_floor(&live(ChannelReadTier::SinceApproved), layer),
                two
            );
            assert_eq!(
                agent_port_read_floor(&live(ChannelReadTier::MentionThread), layer),
                one
            );
            let revoked_only = ChannelReadGrantSnapshot {
                effective_tier: ChannelReadTier::MentionThread,
                live_grant: None,
                last_revoked_at_ms: Some(approved_at.timestamp_millis() + 1),
            };
            assert_eq!(agent_port_read_floor(&revoked_only, layer), one);
        }
        let untiered = ChannelReadGrantSnapshot {
            effective_tier: ChannelReadTier::MentionThread,
            live_grant: None,
            last_revoked_at_ms: None,
        };
        assert_eq!(agent_port_read_floor(&untiered, false), None);
        assert_eq!(agent_port_read_floor(&untiered, true), one);
    }

    /// #7526 High 1 (ADR-0162 N2 · PX2, ADR-0229 D3): a newly approved personal
    /// seat with no prior rows must persist ① (`mention_thread`) so turning off
    /// the access layer later still enforces ①, while existing separate grants
    /// and revocations are preserved untouched.
    #[test]
    fn initial_personal_seat_tier1_persistence_targets_never_tiered_only_and_survives_layer_off() {
        let approved_at = base_time();
        assert!(should_persist_initial_personal_seat_tier1(
            RawChannelReadGrantState::NeverTiered
        ));
        for tier in ChannelReadTier::ALL {
            assert!(!should_persist_initial_personal_seat_tier1(
                RawChannelReadGrantState::Live {
                    id: Uuid::from_u128(10),
                    tier,
                    approved_at_ms: approved_at.timestamp_millis(),
                }
            ));
        }
        assert!(!should_persist_initial_personal_seat_tier1(
            RawChannelReadGrantState::RevokedOnly
        ));
        assert!(!should_persist_initial_personal_seat_tier1(
            RawChannelReadGrantState::Unresolvable
        ));

        let persisted_tier1 = ChannelReadGrantSnapshot {
            effective_tier: ChannelReadTier::MentionThread,
            live_grant: Some(AgentChannelReadGrant {
                id: Uuid::from_u128(200),
                workspace_id: Uuid::from_u128(1),
                channel_id: CH_A,
                agent_member_id: Uuid::from_u128(2),
                tier: ChannelReadTier::MentionThread,
                grant_source: ChannelReadGrantSource::DirectChannelAdd,
                approved_by_member_id: Some(Uuid::from_u128(3)),
                approved_at,
                approved_at_ms: approved_at.timestamp_millis(),
                revoked_by_member_id: None,
                revoked_at: None,
                revoked_at_ms: None,
            }),
            last_revoked_at_ms: None,
        };
        assert_eq!(
            agent_port_read_floor(&persisted_tier1, false),
            Some(AgentPortReadFloor::MentionThreads)
        );
        assert_eq!(
            agent_port_read_floor(&persisted_tier1, true),
            Some(AgentPortReadFloor::MentionThreads)
        );
    }

    /// #7023 — the worker's floor is the Agent Port's floor, read from the definer function's three
    /// columns: no row + layer off → whole channel; no row + layer on → ①; ③ → whole; ② keeps the
    /// approval time; a revoked-only seat → ① even with the layer off; an unknown tier → ①.
    #[test]
    fn the_worker_floor_follows_the_same_rule_as_the_agent_port_floor() {
        let approved_at = base_time();
        assert_eq!(worker_read_floor(None, None, false, false), None);
        assert_eq!(
            worker_read_floor(None, None, false, true),
            Some(AgentPortReadFloor::MentionThreads)
        );
        assert_eq!(
            worker_read_floor(Some("history"), Some(approved_at), false, true),
            None
        );
        assert_eq!(
            worker_read_floor(Some("since_approved"), Some(approved_at), true, false),
            Some(AgentPortReadFloor::MentionThreadsOrSince(approved_at))
        );
        assert_eq!(
            worker_read_floor(Some("mention_thread"), Some(approved_at), false, false),
            Some(AgentPortReadFloor::MentionThreads)
        );
        assert_eq!(
            worker_read_floor(None, None, true, false),
            Some(AgentPortReadFloor::MentionThreads)
        );
        assert_eq!(
            worker_read_floor(Some("everything"), Some(approved_at), false, false),
            Some(AgentPortReadFloor::MentionThreads)
        );
    }

    #[test]
    fn raw_channel_read_grant_fails_closed_on_unknown_tier_or_missing_approved_at() {
        let id = Uuid::from_u128(42);
        let approved_at = base_time();
        assert_eq!(
            classify_raw_channel_read_grant(
                Some(RawLiveChannelReadGrant {
                    id,
                    tier: Some("history"),
                    approved_at: Some(approved_at),
                }),
                false
            ),
            RawChannelReadGrantState::Live {
                id,
                tier: ChannelReadTier::History,
                approved_at_ms: approved_at.timestamp_millis(),
            }
        );
        assert_eq!(
            classify_raw_channel_read_grant(
                Some(RawLiveChannelReadGrant {
                    id,
                    tier: Some("since_approved"),
                    approved_at: Some(approved_at),
                }),
                false
            ),
            RawChannelReadGrantState::Live {
                id,
                tier: ChannelReadTier::SinceApproved,
                approved_at_ms: approved_at.timestamp_millis(),
            }
        );
        assert_eq!(
            classify_raw_channel_read_grant(
                Some(RawLiveChannelReadGrant {
                    id,
                    tier: Some("unknown_tier"),
                    approved_at: Some(approved_at),
                }),
                false
            ),
            RawChannelReadGrantState::Unresolvable
        );
        assert_eq!(
            classify_raw_channel_read_grant(
                Some(RawLiveChannelReadGrant {
                    id,
                    tier: Some("history"),
                    approved_at: None,
                }),
                false
            ),
            RawChannelReadGrantState::Unresolvable
        );
        assert_eq!(
            classify_raw_channel_read_grant(
                Some(RawLiveChannelReadGrant {
                    id,
                    tier: None,
                    approved_at: Some(approved_at),
                }),
                false
            ),
            RawChannelReadGrantState::Unresolvable
        );
        assert_eq!(
            classify_raw_channel_read_grant(None, true),
            RawChannelReadGrantState::RevokedOnly
        );
        assert_eq!(
            classify_raw_channel_read_grant(None, false),
            RawChannelReadGrantState::NeverTiered
        );
    }

    #[test]
    fn classify_aggregated_channel_read_grant_matches_single_row_fail_closed_rules() {
        let id = Uuid::from_u128(0x7526_0000_0000_4000_8000_0000_0000_0001);
        let approved_at = base_time();
        assert_eq!(
            classify_aggregated_channel_read_grant(0, None, None, None, false),
            RawChannelReadGrantState::NeverTiered
        );
        assert_eq!(
            classify_aggregated_channel_read_grant(0, None, None, None, true),
            RawChannelReadGrantState::RevokedOnly
        );
        assert_eq!(
            classify_aggregated_channel_read_grant(
                1,
                Some(id),
                Some("since_approved"),
                Some(approved_at),
                false,
            ),
            RawChannelReadGrantState::Live {
                id,
                tier: ChannelReadTier::SinceApproved,
                approved_at_ms: approved_at.timestamp_millis(),
            }
        );
        // Duplicate live rows, corrupt tier, missing id/approved_at, or negative count fail closed.
        assert_eq!(
            classify_aggregated_channel_read_grant(
                2,
                Some(id),
                Some("mention_thread"),
                Some(approved_at),
                false,
            ),
            RawChannelReadGrantState::Unresolvable
        );
        assert_eq!(
            classify_aggregated_channel_read_grant(
                1,
                Some(id),
                Some("unknown_corrupt_tier"),
                Some(approved_at),
                false,
            ),
            RawChannelReadGrantState::Unresolvable
        );
        assert_eq!(
            classify_aggregated_channel_read_grant(
                1,
                None,
                Some("mention_thread"),
                Some(approved_at),
                false,
            ),
            RawChannelReadGrantState::Unresolvable
        );
        assert_eq!(
            classify_aggregated_channel_read_grant(-1, None, None, None, false,),
            RawChannelReadGrantState::Unresolvable
        );
    }

    #[test]
    fn r28_revoke_authority_allows_channel_approver_and_current_owner_and_blocks_others() {
        use ChannelReadGrantChannelKind::*;
        use ChannelReadGrantRevokeAuthority::*;
        use RegistrationCallerRole::*;

        // Channel approvers: this channel's admin and in-channel workspace admin.
        assert_eq!(
            judge_channel_read_grant_revoke_access(
                Member,
                Public,
                false,
                Some(Admin),
                true,
                false,
                true
            ),
            ChannelApprover
        );
        assert_eq!(
            judge_channel_read_grant_revoke_access(
                Admin,
                Private,
                false,
                Some(Member),
                true,
                false,
                true
            ),
            ChannelApprover
        );
        // Out-of-channel workspace admin fallback when zero in-channel approvers on public channel.
        assert_eq!(
            judge_channel_read_grant_revoke_access(Admin, Public, false, None, false, false, true),
            ChannelApprover
        );
        // Out-of-channel workspace admin on auto-archived private channel with 0 approvers.
        assert_eq!(
            judge_channel_read_grant_revoke_access(Admin, Private, true, None, false, false, true),
            ChannelApprover
        );
        // Live private channel outside workspace admin stays NotFound (no existence leak).
        assert_eq!(
            judge_channel_read_grant_revoke_access(Admin, Private, false, None, false, false, true),
            NotFound
        );

        // Current active non-guest agent owner: allowed in public, in-channel private, or
        // private channel where their agent is seated / holds a grant.
        assert_eq!(
            judge_channel_read_grant_revoke_access(Member, Public, false, None, true, true, true),
            AgentOwner
        );
        assert_eq!(
            judge_channel_read_grant_revoke_access(Member, Private, false, None, true, true, true),
            AgentOwner
        );
        // Owner probing an unrelated private channel where neither owner nor agent is present.
        assert_eq!(
            judge_channel_read_grant_revoke_access(Member, Private, false, None, true, true, false),
            NotFound
        );

        // Negative controls: ordinary member, neighbor-channel admin, guest (even owner),
        // out-of-channel ws admin while in-channel approver exists, and DM.
        assert_eq!(
            judge_channel_read_grant_revoke_access(
                Member,
                Public,
                false,
                Some(Member),
                true,
                false,
                true
            ),
            Forbidden
        );
        assert_eq!(
            judge_channel_read_grant_revoke_access(Admin, Public, false, None, true, false, true),
            Forbidden
        );
        assert_eq!(
            judge_channel_read_grant_revoke_access(
                Guest,
                Public,
                false,
                Some(Admin),
                true,
                true,
                true
            ),
            Forbidden
        );
        assert_eq!(
            judge_channel_read_grant_revoke_access(Owner, Dm, false, Some(Owner), true, true, true),
            NotFound
        );
    }
}
