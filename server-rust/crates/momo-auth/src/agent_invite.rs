//! ADR-0162 증보 18 — the ledger of pre-approved agent invites (#8079).
//!
//! An invite is one human approval written down before the agent exists on the wire: one channel, a
//! closed set of scopes, the inviter and a one-hour deadline. This module owns every statement that
//! touches `agent_invite` and the invite arm of `hosted_agent_connection`; who may do what, the
//! audit rows, the arrival line and the notices are the server crate's (`routes::agent_invites`).
//!
//! ## Lock order
//!
//! Every path takes the **connection, then the invite, then the connection's tokens, then the
//! dedicated member**, and several connections in id order. What precedes the connection (the
//! workspace membership lock, the inviter's rows, the channel) belongs to the callers. The first
//! connection also takes `channel_seq` *between* the connection and the invite
//! ([`lock_invite_channel_seq_in_tx`]): a message send holds `channel_seq` while it writes a row
//! naming the agent, so waiting for `channel_seq` with the agent's `member` row locked deadlocks.
//!
//! ## Time
//!
//! Deadlines are judged with `clock_timestamp()`, never `now()`: `now()` is the start of the
//! transaction, and a transaction that waited for a lock would judge a past deadline as still open.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::hosted_connection::{
    hosted_identity_is_live_in_tx, invalidate_hosted_lifecycle_in_tx, HOSTED_AGENT_SCOPES,
};
use crate::{mint_agent_bearer, HOSTED_AGENT_PORT_AUDIENCE};

/// The envelope of an invite code. It is a credential nowhere: only the redeem door reads it.
pub const AGENT_INVITE_CODE_PREFIX: &str = "momo_ainv_v1";
/// A code works for one hour from the moment the invite was made (IV2).
pub const AGENT_INVITE_TTL_SECONDS: i64 = 60 * 60;
/// A redeemed credential must make its first connection within ten minutes (IV3).
pub const AGENT_INVITE_FIRST_CONNECT_TTL_SECONDS: i64 = 10 * 60;
/// Open invites one person may have at a time.
pub const AGENT_INVITE_OPEN_LIMIT: i64 = 10;
/// Dedicated agents one person may create by invite in 24 hours without any of them entering.
pub const AGENT_INVITE_DAILY_AGENT_LIMIT: i64 = 50;
/// The closed five an invite grants unless its maker chose everything (IV6).
pub const AGENT_INVITE_DIRECT_SCOPES: [&str; 5] = [
    "agent:port:connect",
    "agent:inbox:read",
    "agent:jobs:read",
    "agent:runs:callback",
    "messages:write",
];
const SECRET_BYTES: usize = 32;
const SECRET_CHARS: usize = 43;

/// The two sets an invite may carry straight in (IV6, ADR-0162 증보 20 SY1). Nothing between them: migration 342 holds
/// the same two, and any other set is refused before a row is made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentInviteGrant {
    /// [`AGENT_INVITE_DIRECT_SCOPES`]: hear what calls it, and answer.
    Basic,
    /// [`HOSTED_AGENT_SCOPES`]: the five, reading the conversation of the channels it is seated in, and proposing.
    Full,
}

impl AgentInviteGrant {
    pub const ALL: [Self; 2] = [Self::Basic, Self::Full];

    pub const fn scopes(self) -> &'static [&'static str] {
        match self {
            Self::Basic => &AGENT_INVITE_DIRECT_SCOPES,
            Self::Full => &HOSTED_AGENT_SCOPES,
        }
    }

    /// The set these scopes are, in any order — exactly, so one more, one fewer or one twice is none.
    pub fn of<S: AsRef<str>>(scopes: &[S]) -> Option<Self> {
        Self::ALL.into_iter().find(|grant| {
            let set = grant.scopes();
            scopes.len() == set.len()
                && set
                    .iter()
                    .all(|scope| scopes.iter().any(|given| given.as_ref() == *scope))
        })
    }
}

/// What the person who makes an invite chooses for it. A renewed invite is made with the same.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentInviteChoices {
    pub grant: AgentInviteGrant,
    /// 「내 비서예요」 (ADR-0162 증보 22, #8092): the agent works for the person who makes this invite. It widens
    /// nothing; it is one of the three facts behind `work.askedByInviter`.
    pub is_my_assistant: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentInviteStatus {
    Pending,
    NumberPending,
    Redeemed,
    Entered,
    Expired,
    Cancelled,
    Closed,
}

impl AgentInviteStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::NumberPending => "number_pending",
            Self::Redeemed => "redeemed",
            Self::Entered => "entered",
            Self::Expired => "expired",
            Self::Cancelled => "cancelled",
            Self::Closed => "closed",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        Some(match raw {
            "pending" => Self::Pending,
            "number_pending" => Self::NumberPending,
            "redeemed" => Self::Redeemed,
            "entered" => Self::Entered,
            "expired" => Self::Expired,
            "cancelled" => Self::Cancelled,
            "closed" => Self::Closed,
            _ => return None,
        })
    }

    /// Not entered and not ended: the credential may still be handed out or used.
    pub const fn is_open(self) -> bool {
        matches!(self, Self::Pending | Self::NumberPending | Self::Redeemed)
    }
}

/// Why the server ended an invite. `number_declined` belongs to number matching (IV8).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentInviteClosedReason {
    ReusedBeforeEntry,
    FirstConnectTimeout,
    InviterNotEligible,
    ChannelNotEligible,
    AgentNotEligible,
    Disabled,
}

impl AgentInviteClosedReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReusedBeforeEntry => "reused_before_entry",
            Self::FirstConnectTimeout => "first_connect_timeout",
            Self::InviterNotEligible => "inviter_not_eligible",
            Self::ChannelNotEligible => "channel_not_eligible",
            Self::AgentNotEligible => "agent_not_eligible",
            Self::Disabled => "disabled",
        }
    }
}

/// How an open invite ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentInviteEnd {
    Expired,
    Cancelled,
    Closed(AgentInviteClosedReason),
}

impl AgentInviteEnd {
    pub const fn status(self) -> AgentInviteStatus {
        match self {
            Self::Expired => AgentInviteStatus::Expired,
            Self::Cancelled => AgentInviteStatus::Cancelled,
            Self::Closed(_) => AgentInviteStatus::Closed,
        }
    }

    pub const fn closed_reason(self) -> Option<&'static str> {
        match self {
            Self::Closed(reason) => Some(reason.as_str()),
            _ => None,
        }
    }
}

/// One invite as stored. There is no field for the code, the credential or a digest of either.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentInvite {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub connection_id: Uuid,
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub invited_by_member_id: Uuid,
    pub approved_scopes: Vec<String>,
    pub is_my_assistant: bool,
    /// Its maker's own agent, called by them alone (ADR-0162 증보 13 · 18, #8092). Not a column of the invite: it is what the
    /// dedicated agent is (`agent.personal_external_owner_id`), so what an invite says and what every delivery path reads
    /// cannot disagree, and a renewed invite, being for the same agent, says the same.
    pub personal: bool,
    pub entry: String,
    pub status: AgentInviteStatus,
    pub closed_reason: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub redeemed_at_ms: Option<i64>,
    pub entered_at_ms: Option<i64>,
    pub reused_at_ms: Option<i64>,
    /// The deadline of an open invite passed (the code's hour, or the first connection's ten
    /// minutes) by the database's clock at the read. Always `false` on one that is not open.
    pub overdue: bool,
}

impl AgentInvite {
    /// How an open invite whose deadline passed ends.
    pub const fn overdue_end(&self) -> AgentInviteEnd {
        match self.status {
            AgentInviteStatus::Pending => AgentInviteEnd::Expired,
            _ => AgentInviteEnd::Closed(AgentInviteClosedReason::FirstConnectTimeout),
        }
    }

    /// What a person is told: a row whose deadline passed already reads as ended, whether or not a
    /// later transaction has moved it.
    pub fn shown(&self) -> (&'static str, Option<String>) {
        if self.overdue && self.status.is_open() {
            let end = self.overdue_end();
            return (
                end.status().as_str(),
                end.closed_reason().map(str::to_string),
            );
        }
        (self.status.as_str(), self.closed_reason.clone())
    }

    /// Which of the two sets the stored approval is.
    pub fn grant(&self) -> Option<AgentInviteGrant> {
        AgentInviteGrant::of(&self.approved_scopes)
    }

    /// What its maker chose, for the invite that renews it. `None` when the stored approval is neither set.
    pub fn choices(&self) -> Option<AgentInviteChoices> {
        Some(AgentInviteChoices {
            grant: self.grant()?,
            is_my_assistant: self.is_my_assistant,
        })
    }
}

/// The workspace an invite code *claims*, or `None` when the string is not exactly one invite
/// envelope. The claim only says where to look; the (invite id, digest) pair must match there.
pub fn agent_invite_code_workspace_id(raw: &str) -> Option<Uuid> {
    let mut parts = raw.split('.');
    let (prefix, workspace, secret) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some()
        || prefix != AGENT_INVITE_CODE_PREFIX
        || secret.len() != SECRET_CHARS
        || !secret
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    let id = Uuid::parse_str(workspace).ok()?;
    (id.to_string() == workspace).then_some(id)
}

fn mint_code(workspace_id: Uuid) -> Result<String, sqlx::Error> {
    let mut secret = [0_u8; SECRET_BYTES];
    getrandom::getrandom(&mut secret)
        .map_err(|_| sqlx::Error::Protocol("credential entropy unavailable".to_string()))?;
    Ok(format!(
        "{AGENT_INVITE_CODE_PREFIX}.{workspace_id}.{}",
        URL_SAFE_NO_PAD.encode(secret)
    ))
}

/// `i` = agent_invite, `hc` = its connection, `a` = its dedicated agent.
const COLUMNS: &str = "i.id, i.workspace_id, i.connection_id, i.agent_member_id, i.channel_id, \
    i.invited_by_member_id, i.approved_scopes, i.is_my_assistant, \
    (a.personal_external_owner_id IS NOT NULL) AS personal, i.entry, i.status, i.closed_reason, \
    (EXTRACT(EPOCH FROM i.created_at) * 1000)::bigint AS created_at_ms, \
    (EXTRACT(EPOCH FROM i.expires_at) * 1000)::bigint AS expires_at_ms, \
    (EXTRACT(EPOCH FROM i.redeemed_at) * 1000)::bigint AS redeemed_at_ms, \
    (EXTRACT(EPOCH FROM i.entered_at) * 1000)::bigint AS entered_at_ms, \
    (EXTRACT(EPOCH FROM i.reused_at) * 1000)::bigint AS reused_at_ms, \
    COALESCE(CASE i.status \
      WHEN 'pending' THEN i.expires_at <= clock_timestamp() \
      WHEN 'number_pending' THEN i.expires_at <= clock_timestamp() \
      WHEN 'redeemed' THEN hc.pairing_expires_at <= clock_timestamp() \
      ELSE false END, true) AS overdue";
const FROM: &str = "FROM agent_invite i JOIN hosted_agent_connection hc \
    ON hc.workspace_id = i.workspace_id AND hc.id = i.connection_id \
    JOIN agent a ON a.workspace_id = i.workspace_id AND a.member_id = i.agent_member_id";

fn decode(row: &sqlx::postgres::PgRow) -> Result<AgentInvite, sqlx::Error> {
    let status: String = row.try_get("status")?;
    Ok(AgentInvite {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        connection_id: row.try_get("connection_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        channel_id: row.try_get("channel_id")?,
        invited_by_member_id: row.try_get("invited_by_member_id")?,
        approved_scopes: row.try_get("approved_scopes")?,
        is_my_assistant: row.try_get("is_my_assistant")?,
        personal: row.try_get("personal")?,
        entry: row.try_get("entry")?,
        status: AgentInviteStatus::parse(&status)
            .ok_or_else(|| sqlx::Error::Protocol("unknown agent_invite status".to_string()))?,
        closed_reason: row.try_get("closed_reason")?,
        created_at_ms: row.try_get("created_at_ms")?,
        expires_at_ms: row.try_get("expires_at_ms")?,
        redeemed_at_ms: row.try_get("redeemed_at_ms")?,
        entered_at_ms: row.try_get("entered_at_ms")?,
        reused_at_ms: row.try_get("reused_at_ms")?,
        overdue: row.try_get("overdue")?,
    })
}

// ---------------------------------------------------------------------------
// making
// ---------------------------------------------------------------------------

/// The waiting connection of an invite: `pairing_pending`, static bearer, `entry_path = 'invite'`
/// and **no pairing hash**, so nothing the pairing doors accept can ever match it.
pub async fn create_invite_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    created_by: Uuid,
    product: Option<&str>,
) -> Result<Uuid, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO hosted_agent_connection \
           (workspace_id, agent_member_id, auth_mode, entry_path, pairing_expires_at, created_by, product) \
         VALUES ($1, $2, 'static_bearer', 'invite', now() + ($3::bigint * interval '1 second'), $4, $5) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(AGENT_INVITE_TTL_SECONDS)
    .bind(created_by)
    .bind(product)
    .fetch_one(&mut *conn)
    .await
}

/// Write one invite and return it with its raw code — the only time the code exists.
pub async fn insert_agent_invite_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    invited_by_member_id: Uuid,
    choices: AgentInviteChoices,
) -> Result<(AgentInvite, String), sqlx::Error> {
    let raw = mint_code(workspace_id)?;
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_invite \
           (workspace_id, connection_id, agent_member_id, channel_id, invited_by_member_id, \
            approved_scopes, entry, code_hash, expires_at, is_my_assistant) \
         VALUES ($1, $2, $3, $4, $5, $6, 'direct', digest($7::text, 'sha256'), \
                 now() + ($8::bigint * interval '1 second'), $9) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(invited_by_member_id)
    .bind(
        choices
            .grant
            .scopes()
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<String>>(),
    )
    .bind(&raw)
    .bind(AGENT_INVITE_TTL_SECONDS)
    .bind(choices.is_my_assistant)
    .fetch_one(&mut *conn)
    .await?;
    let invite = get_agent_invite_in_tx(conn, workspace_id, id)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    Ok((invite, raw))
}

/// Return a never-entered invite connection to `pairing_pending` for a new invite. The caller holds
/// the connection `FOR UPDATE` and has ended its open invite. `false` = it was entered or
/// disconnected (nothing written).
pub async fn reopen_invite_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    product: Option<&str>,
) -> Result<bool, sqlx::Error> {
    sqlx::query(
        "UPDATE token SET revoked_at = clock_timestamp() \
          WHERE workspace_id = $1 AND hosted_connection_id = $2 AND revoked_at IS NULL \
            AND EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                         WHERE hc.workspace_id = $1 AND hc.id = $2 AND hc.entry_path = 'invite' \
                           AND hc.proved_at IS NULL AND hc.status IN ('pairing_pending', 'expired'))",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    let reopened = sqlx::query(
        "UPDATE hosted_agent_connection SET status = 'pairing_pending', product = COALESCE($4, product), \
           pairing_expires_at = now() + ($3::bigint * interval '1 second'), \
           pairing_consumed_at = NULL, detected_at = NULL, detected_by = NULL, \
           confirmed_by = NULL, confirmed_at = NULL, approved_scopes = '{}', \
           approved_channel_ids = '{}', approved_dm_channel_ids = '{}', active_token_id = NULL, \
           updated_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND entry_path = 'invite' AND proved_at IS NULL \
            AND status IN ('pairing_pending', 'expired')",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(AGENT_INVITE_TTL_SECONDS)
    .bind(product)
    .execute(&mut *conn)
    .await?;
    Ok(reopened.rows_affected() == 1)
}

/// Invites of this person that are open and not past their deadline, other than on `except`.
/// Counted after the inviter's `workspace_membership` row is locked, so two requests cannot both
/// see room for the last one.
pub async fn count_open_agent_invites_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    invited_by_member_id: Uuid,
    except_connection: Option<Uuid>,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(&format!(
        "SELECT count(*) {FROM} \
          WHERE i.workspace_id = $1 AND i.invited_by_member_id = $2 \
            AND ($3::uuid IS NULL OR i.connection_id <> $3) \
            AND ((i.status IN ('pending', 'number_pending') AND i.expires_at > clock_timestamp()) \
              OR (i.status = 'redeemed' AND hc.pairing_expires_at > clock_timestamp()))"
    ))
    .bind(workspace_id)
    .bind(invited_by_member_id)
    .bind(except_connection)
    .fetch_one(&mut *conn)
    .await
}

/// Dedicated agents this person made by invite in the last 24 hours that never entered.
pub async fn count_recent_unentered_invite_agents_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    invited_by_member_id: Uuid,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT count(*) FROM hosted_agent_connection hc \
          WHERE hc.workspace_id = $1 AND hc.created_by = $2 AND hc.entry_path = 'invite' \
            AND hc.proved_at IS NULL AND hc.created_at > clock_timestamp() - interval '24 hours'",
    )
    .bind(workspace_id)
    .bind(invited_by_member_id)
    .fetch_one(&mut *conn)
    .await
}

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

pub async fn get_agent_invite_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    invite_id: Uuid,
) -> Result<Option<AgentInvite>, sqlx::Error> {
    sqlx::query(&format!(
        "SELECT {COLUMNS} {FROM} WHERE i.workspace_id = $1 AND i.id = $2"
    ))
    .bind(workspace_id)
    .bind(invite_id)
    .fetch_optional(&mut *conn)
    .await?
    .as_ref()
    .map(decode)
    .transpose()
}

/// The invites `viewer` may see: the ones they made, the ones to a channel they are a live member
/// of, and the ones a notice was sent to them about. That the viewer is a workspace admin **now**
/// is the caller's check. `only` narrows to one invite, so the list and the single read cannot
/// disagree on who sees what.
///
/// An invite of somebody's own agent is seen by its maker alone, as that agent's connection is (ADR-0229 R04, #8092).
pub async fn list_visible_agent_invites_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    channel: Option<Uuid>,
    only: Option<Uuid>,
) -> Result<Vec<AgentInvite>, sqlx::Error> {
    sqlx::query(&format!(
        "SELECT {COLUMNS} {FROM} \
          WHERE i.workspace_id = $1 \
            AND ($3::uuid IS NULL OR i.channel_id = $3) \
            AND ($4::uuid IS NULL OR i.id = $4) \
            AND (a.personal_external_owner_id IS NULL OR i.invited_by_member_id = $2) \
            AND (i.invited_by_member_id = $2 \
              OR EXISTS (SELECT 1 FROM membership ms \
                          WHERE ms.workspace_id = i.workspace_id AND ms.channel_id = i.channel_id \
                            AND ms.member_id = $2 AND ms.left_at IS NULL) \
              OR EXISTS (SELECT 1 FROM agent_owner_notification n \
                           JOIN audit_log al ON al.id = n.audit_log_id \
                          WHERE n.workspace_id = i.workspace_id AND n.recipient_member_id = $2 \
                            AND n.agent_member_id = i.agent_member_id \
                            AND n.action IN ('invite_entered', 'invite_reused') \
                            AND al.workspace_id = i.workspace_id \
                            AND al.target_type = 'agent_invite' AND al.target_id = i.id)) \
          ORDER BY i.created_at DESC, i.id DESC LIMIT 50"
    ))
    .bind(workspace_id)
    .bind(viewer)
    .bind(channel)
    .bind(only)
    .fetch_all(&mut *conn)
    .await?
    .iter()
    .map(decode)
    .collect()
}

/// The newest invite of each of these connections: `(connection, invite)`.
pub async fn newest_invites_of_connections_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_ids: &[Uuid],
) -> Result<Vec<(Uuid, Uuid)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT DISTINCT ON (connection_id) connection_id, id FROM agent_invite \
          WHERE workspace_id = $1 AND connection_id = ANY($2) \
          ORDER BY connection_id, created_at DESC, id DESC",
    )
    .bind(workspace_id)
    .bind(connection_ids)
    .fetch_all(&mut *conn)
    .await
}

/// Was this connection made by an invite? Such a connection has no pairing doors.
pub async fn connection_is_invite_managed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM hosted_agent_connection \
                         WHERE workspace_id = $1 AND id = $2 AND entry_path = 'invite')",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_one(&mut *conn)
    .await
}

/// The invite this code opens, by the (id, digest) pair, **without a lock**. The first step of the
/// redeem door, so a wrong or finished code never locks a row.
pub async fn peek_agent_invite_by_code_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    invite_id: Uuid,
    raw_code: &str,
) -> Result<Option<AgentInvite>, sqlx::Error> {
    sqlx::query(&format!(
        "SELECT {COLUMNS} {FROM} \
          WHERE i.workspace_id = $1 AND i.id = $2 AND i.code_hash = digest($3::text, 'sha256')"
    ))
    .bind(workspace_id)
    .bind(invite_id)
    .bind(raw_code)
    .fetch_optional(&mut *conn)
    .await?
    .as_ref()
    .map(decode)
    .transpose()
}

/// The invite a credential's first connection must go through, **without a lock**: the connection
/// was made by an invite, is `detected`, and names this very credential. `None` for every other
/// call, so an `active` connection takes no new lock.
pub async fn peek_invite_awaiting_entry_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    token_id: Uuid,
) -> Result<Option<AgentInvite>, sqlx::Error> {
    sqlx::query(&format!(
        "SELECT {COLUMNS} {FROM} \
          WHERE hc.workspace_id = $1 AND hc.id = $2 AND hc.entry_path = 'invite' \
            AND hc.status = 'detected' AND hc.active_token_id = $3 \
            AND i.credential_token_id = $3 AND i.status = 'redeemed'"
    ))
    .bind(workspace_id)
    .bind(connection_id)
    .bind(token_id)
    .fetch_optional(&mut *conn)
    .await?
    .as_ref()
    .map(decode)
    .transpose()
}

// ---------------------------------------------------------------------------
// locking
// ---------------------------------------------------------------------------

/// The connection's status, locked `FOR UPDATE` — always the first of this ledger's locks.
pub async fn lock_invite_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT status::text FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2 AND entry_path = 'invite' FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await
}

/// `channel_seq` of the invite's channel, in the strength a message send takes. Only the first
/// connection calls this, right after the connection's lock (module docs).
pub async fn lock_invite_channel_seq_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let seq: Option<i64> = sqlx::query_scalar(
        "SELECT last_seq FROM channel_seq WHERE channel_id = $1 FOR NO KEY UPDATE",
    )
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(seq.is_some())
}

/// The invite row `FOR UPDATE`, as it is after the wait. The caller holds its connection.
pub async fn lock_agent_invite_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    invite_id: Uuid,
) -> Result<Option<AgentInvite>, sqlx::Error> {
    let locked: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM agent_invite WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(invite_id)
    .fetch_optional(&mut *conn)
    .await?;
    if locked.is_none() {
        return Ok(None);
    }
    get_agent_invite_in_tx(conn, workspace_id, invite_id).await
}

/// The connection's credentials, then its dedicated member, `FOR UPDATE`. Returns whether that
/// member may still answer: active, not deleted, **not archived**.
pub async fn lock_invite_credentials_and_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, sqlx::Error> {
    lock_invite_credentials_in_tx(conn, workspace_id, connection_id).await?;
    hosted_identity_is_live_in_tx(conn, workspace_id, agent_member_id).await
}

async fn lock_invite_credentials_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT id FROM token WHERE workspace_id = $1 AND hosted_connection_id = $2 \
          ORDER BY id FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The open invite of one connection the caller has locked, if any.
pub async fn lock_open_invite_of_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Option<AgentInvite>, sqlx::Error> {
    let open: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM agent_invite WHERE workspace_id = $1 AND connection_id = $2 \
            AND status IN ('pending', 'number_pending', 'redeemed') FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    match open {
        Some(id) => get_agent_invite_in_tx(conn, workspace_id, id).await,
        None => Ok(None),
    }
}

/// Whose change ends invites (IV4's table).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentInviteParty {
    /// Every open invite this person made.
    Inviter(Uuid),
    /// Every open invite this person made to this channel.
    InviterInChannel { inviter: Uuid, channel: Uuid },
    /// The invites of this dedicated agent.
    Agent(Uuid),
}

/// Lock the never-entered invite connections this party stands behind — connections in id order,
/// then their open invites, then their credentials — and return the open invites.
///
/// For [`AgentInviteParty::Agent`] a connection is locked even when it has no open invite, so a
/// renewal of that agent's invite waits and then sees the change.
pub async fn lock_open_invites_of_party_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    party: AgentInviteParty,
) -> Result<Vec<AgentInvite>, sqlx::Error> {
    let (inviter, channel, agent) = match party {
        AgentInviteParty::Inviter(inviter) => (Some(inviter), None, None),
        AgentInviteParty::InviterInChannel { inviter, channel } => {
            (Some(inviter), Some(channel), None)
        }
        AgentInviteParty::Agent(agent) => (None, None, Some(agent)),
    };
    let connections: Vec<Uuid> = sqlx::query_scalar(
        "SELECT hc.id FROM hosted_agent_connection hc \
          WHERE hc.workspace_id = $1 AND hc.entry_path = 'invite' AND hc.proved_at IS NULL \
            AND hc.status IN ('pairing_pending', 'detected', 'expired') \
            AND (hc.agent_member_id = $4 \
              OR EXISTS (SELECT 1 FROM agent_invite i \
                          WHERE i.workspace_id = hc.workspace_id AND i.connection_id = hc.id \
                            AND i.status IN ('pending', 'number_pending', 'redeemed') \
                            AND i.invited_by_member_id = $2 \
                            AND ($3::uuid IS NULL OR i.channel_id = $3))) \
          ORDER BY hc.id FOR UPDATE OF hc",
    )
    .bind(workspace_id)
    .bind(inviter)
    .bind(channel)
    .bind(agent)
    .fetch_all(&mut *conn)
    .await?;
    let mut open = Vec::new();
    for connection_id in &connections {
        if let Some(invite) =
            lock_open_invite_of_connection_in_tx(conn, workspace_id, *connection_id).await?
        {
            open.push(invite);
        }
    }
    for connection_id in &connections {
        lock_invite_credentials_in_tx(conn, workspace_id, *connection_id).await?;
    }
    Ok(open)
}

/// This person's open invites whose deadline passed, locked like every other path.
pub async fn lock_overdue_invites_of_inviter_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    invited_by_member_id: Uuid,
) -> Result<Vec<AgentInvite>, sqlx::Error> {
    let connections: Vec<Uuid> = sqlx::query_scalar(
        "SELECT hc.id FROM hosted_agent_connection hc \
          WHERE hc.workspace_id = $1 AND hc.entry_path = 'invite' \
            AND EXISTS (SELECT 1 FROM agent_invite i \
                         WHERE i.workspace_id = hc.workspace_id AND i.connection_id = hc.id \
                           AND i.invited_by_member_id = $2 \
                           AND ((i.status IN ('pending', 'number_pending') \
                                 AND i.expires_at <= clock_timestamp()) \
                             OR (i.status = 'redeemed' \
                                 AND hc.pairing_expires_at <= clock_timestamp()))) \
          ORDER BY hc.id FOR UPDATE OF hc",
    )
    .bind(workspace_id)
    .bind(invited_by_member_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut overdue = Vec::new();
    for connection_id in connections {
        if let Some(invite) =
            lock_open_invite_of_connection_in_tx(conn, workspace_id, connection_id).await?
        {
            if invite.overdue {
                overdue.push(invite);
            }
        }
    }
    Ok(overdue)
}

// ---------------------------------------------------------------------------
// moving
// ---------------------------------------------------------------------------

/// End one open invite: its row, every credential of its connection, the connection and the agent's
/// pause, together. The caller holds the connection and the invite. Never called on an entered
/// one; the database refuses that too.
pub async fn end_agent_invite_in_tx(
    conn: &mut PgConnection,
    invite: &AgentInvite,
    end: AgentInviteEnd,
) -> Result<(), sqlx::Error> {
    end_invite_row_in_tx(conn, invite, end).await?;
    invalidate_hosted_lifecycle_in_tx(
        conn,
        invite.workspace_id,
        invite.connection_id,
        invite.agent_member_id,
    )
    .await
}

/// The invite half of [`end_agent_invite_in_tx`], for the disconnect that retires the connection
/// itself in the same transaction (D7).
pub async fn end_invite_row_in_tx(
    conn: &mut PgConnection,
    invite: &AgentInvite,
    end: AgentInviteEnd,
) -> Result<(), sqlx::Error> {
    let moved = sqlx::query(
        "UPDATE agent_invite SET status = $3, closed_reason = $4, ended_at = clock_timestamp() \
          WHERE workspace_id = $1 AND id = $2 \
            AND status IN ('pending', 'number_pending', 'redeemed')",
    )
    .bind(invite.workspace_id)
    .bind(invite.id)
    .bind(end.status().as_str())
    .bind(end.closed_reason())
    .execute(&mut *conn)
    .await?;
    if moved.rows_affected() == 1 {
        Ok(())
    } else {
        Err(sqlx::Error::RowNotFound)
    }
}

/// The one credential an invite buys.
#[derive(Clone, PartialEq, Eq)]
pub struct AgentInviteCredential {
    pub token_id: Uuid,
    pub credential: String,
    pub connect_before_ms: i64,
}

impl std::fmt::Debug for AgentInviteCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentInviteCredential")
            .field("token_id", &self.token_id)
            .field("credential", &"[REDACTED]")
            .field("connect_before_ms", &self.connect_before_ms)
            .finish()
    }
}

/// Consume a `pending` invite whose locks the caller holds and whose every condition it has judged.
/// The credential carries the **stored** scopes; the approved channel set stays empty until entry.
pub async fn redeem_agent_invite_in_tx(
    conn: &mut PgConnection,
    invite: &AgentInvite,
) -> Result<AgentInviteCredential, sqlx::Error> {
    let raw = mint_agent_bearer(invite.workspace_id)
        .map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token (workspace_id, actor_member_id, kind, token_hash, scopes, label, \
                            credential_class, hosted_connection_id, audience, created_by) \
         SELECT i.workspace_id, i.agent_member_id, 'agent_bearer', digest($3::text, 'sha256'), \
                i.approved_scopes, 'hosted agent port', 'hosted_active', i.connection_id, $4, \
                i.invited_by_member_id \
           FROM agent_invite i WHERE i.workspace_id = $1 AND i.id = $2 AND i.status = 'pending' \
         RETURNING id",
    )
    .bind(invite.workspace_id)
    .bind(invite.id)
    .bind(&raw)
    .bind(HOSTED_AGENT_PORT_AUDIENCE)
    .fetch_one(&mut *conn)
    .await?;
    let connect_before_ms: i64 = sqlx::query_scalar(
        "UPDATE hosted_agent_connection hc SET status = 'detected', \
           pairing_consumed_at = clock_timestamp(), detected_at = clock_timestamp(), \
           detected_by = hc.agent_member_id, confirmed_by = i.invited_by_member_id, \
           confirmed_at = i.created_at, approved_scopes = i.approved_scopes, active_token_id = $3, \
           pairing_expires_at = clock_timestamp() + ($4::bigint * interval '1 second'), \
           updated_at = now() \
          FROM agent_invite i \
         WHERE i.workspace_id = $1 AND i.id = $2 AND hc.workspace_id = i.workspace_id \
           AND hc.id = i.connection_id AND hc.status = 'pairing_pending' \
           AND hc.entry_path = 'invite' \
         RETURNING (EXTRACT(EPOCH FROM hc.pairing_expires_at) * 1000)::bigint",
    )
    .bind(invite.workspace_id)
    .bind(invite.id)
    .bind(token_id)
    .bind(AGENT_INVITE_FIRST_CONNECT_TTL_SECONDS)
    .fetch_one(&mut *conn)
    .await?;
    let moved = sqlx::query(
        "UPDATE agent_invite SET status = 'redeemed', redeemed_at = clock_timestamp(), \
           credential_token_id = $3 WHERE workspace_id = $1 AND id = $2 AND status = 'pending'",
    )
    .bind(invite.workspace_id)
    .bind(invite.id)
    .bind(token_id)
    .execute(&mut *conn)
    .await?;
    if moved.rows_affected() != 1 {
        return Err(sqlx::Error::RowNotFound);
    }
    Ok(AgentInviteCredential {
        token_id,
        credential: raw,
        connect_before_ms,
    })
}

/// `redeemed → entered`.
pub async fn mark_agent_invite_entered_in_tx(
    conn: &mut PgConnection,
    invite: &AgentInvite,
) -> Result<(), sqlx::Error> {
    let moved = sqlx::query(
        "UPDATE agent_invite SET status = 'entered', entered_at = clock_timestamp() \
          WHERE workspace_id = $1 AND id = $2 AND status = 'redeemed'",
    )
    .bind(invite.workspace_id)
    .bind(invite.id)
    .execute(&mut *conn)
    .await?;
    if moved.rows_affected() == 1 {
        Ok(())
    } else {
        Err(sqlx::Error::RowNotFound)
    }
}

/// Record the second use once. `false` = it was already recorded.
pub async fn mark_agent_invite_reused_in_tx(
    conn: &mut PgConnection,
    invite: &AgentInvite,
) -> Result<bool, sqlx::Error> {
    let moved = sqlx::query(
        "UPDATE agent_invite SET reused_at = clock_timestamp() \
          WHERE workspace_id = $1 AND id = $2 AND reused_at IS NULL",
    )
    .bind(invite.workspace_id)
    .bind(invite.id)
    .execute(&mut *conn)
    .await?;
    Ok(moved.rows_affected() == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_exact_invite_envelope_names_a_workspace() {
        let workspace = Uuid::from_u128(0x31);
        let raw = mint_code(workspace).expect("entropy");
        assert_eq!(agent_invite_code_workspace_id(&raw), Some(workspace));
        assert_eq!(agent_invite_code_workspace_id(&format!("{raw}a")), None);
        assert_eq!(agent_invite_code_workspace_id(&raw[..raw.len() - 1]), None);
        assert_eq!(agent_invite_code_workspace_id(&format!("{raw}.x")), None);
        for other in ["momo_agent_v1", "momo_pair_v1", "momo_aclm_v1"] {
            assert_eq!(
                agent_invite_code_workspace_id(&raw.replace(AGENT_INVITE_CODE_PREFIX, other)),
                None
            );
        }
        // The other envelopes' readers do not take an invite code either.
        assert_eq!(crate::agent_bearer_workspace_id(&raw), None);
        assert_eq!(crate::pairing_workspace_id(&raw), None);
        assert_eq!(crate::hosted_oauth_access_workspace_id(&raw), None);
    }

    /// Exactly one of two sets, however it is ordered; every neighbour of either is none.
    #[test]
    fn an_invite_carries_one_of_two_exact_sets() {
        for grant in AgentInviteGrant::ALL {
            let mut set = grant.scopes().to_vec();
            assert_eq!(AgentInviteGrant::of(&set), Some(grant));
            set.reverse();
            assert_eq!(AgentInviteGrant::of(&set), Some(grant));
            for at in 0..set.len() {
                let mut fewer = set.clone();
                fewer.remove(at);
                assert_eq!(AgentInviteGrant::of(&fewer), None, "{fewer:?}");
                let mut twice = set.clone();
                twice[at] = set[(at + 1) % set.len()];
                assert_eq!(AgentInviteGrant::of(&twice), None, "{twice:?}");
            }
            for more in HOSTED_AGENT_SCOPES.into_iter().chain(["admin:everything"]) {
                let mut wider = set.clone();
                wider.push(more);
                assert_eq!(AgentInviteGrant::of(&wider), None, "{wider:?}");
            }
        }
        assert_eq!(AgentInviteGrant::of::<&str>(&[]), None);
    }
}
