//! Direct messages — idempotent 1:1 channel opening and discovery (B1.2).
//!
//! Ports Swift `DMRoutes.swift` (:60-237 open, :249-306 list). A DM is an
//! ordinary `channel` row with `kind='dm'` and a `dm_key`; the messaging spine
//! ([`crate::message`]) then serves it unchanged — there is no second write path
//! for direct messages, which is why this module adds *only* opening and
//! listing.
//!
//! ## What makes "one channel per pair" true
//!
//! Three things, in the order they run, and each is load-bearing:
//!
//! 1. **Canonical key.** [`canonical_participants`] sorts the two member ids, so
//!    (A,B) and (B,A) hash to the same `dm_key`
//!    (`encode(digest(key,'sha256'),'hex')`, computed in Postgres exactly like
//!    Swift so a channel opened by either server is found by the other).
//! 2. **`pg_advisory_xact_lock`** on `workspace:pair` — serializes only this
//!    pair before the INSERT takes its snapshot, so an `ON CONFLICT` loser can
//!    *see* the winner's committed row instead of returning zero rows.
//! 3. **The partial unique index** `channel_dm_uniq (workspace_id, dm_key) WHERE
//!    kind='dm'` (`001_init.sql:114-116`) — the data authority. The lock is an
//!    optimization for the read-back; the index is what makes a duplicate
//!    impossible even if the lock were removed.
//!
//! The whole open is one statement inside one tenant transaction: channel +
//! `channel_seq` seed + both memberships, or nothing. A half-created DM (a
//! channel with no `channel_seq` row) could never accept a message, so the final
//! `SELECT` refuses to return a row unless every part landed.

use std::collections::BTreeSet;

use momo_db::DbError;
use momo_outbox::{emit_outbox_batch, OutboxKind};
use momo_wire::payload::BroadcastPayload;
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory, UnicodeGeneralCategory};
use uuid::Uuid;

use crate::channel::ChannelKind;
use crate::dm_door::{dm_unavailable_in_tx, may_not_gather_in_tx, DmWriter};
use crate::identity::WorkspaceRole;
use crate::message::{send_line_or_skip_in_tx, send_message_in_tx, MessageType, NewMessage};
use crate::read_state::read_state_channel;

/// ADR-0124 D11: call once after the transaction's last seat change. ANY and membership_uniq
/// yield one row per (room, person) even when several changes name the same room.
/// The seats are read, not locked: a group leave holds `channel_seq` and a workspace departure
/// does not, so two of them locking each other's seat would wait in a circle. The frame names
/// the conversation only, so someone leaving at the same moment learns nothing from it.
pub async fn emit_dm_members_changed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_ids: &[Uuid],
) -> Result<(), DbError> {
    if channel_ids.is_empty() {
        return Ok(());
    }
    let recipients: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT ms.channel_id, ms.member_id \
           FROM membership ms \
           JOIN channel c ON c.workspace_id = ms.workspace_id AND c.id = ms.channel_id \
           JOIN member m ON m.workspace_id = ms.workspace_id AND m.id = ms.member_id \
          WHERE ms.workspace_id = $1 AND ms.channel_id = ANY($2) AND ms.left_at IS NULL \
            AND c.kind = 'dm' AND c.archived_at IS NULL \
            AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
          ORDER BY ms.channel_id, ms.member_id",
    )
    .bind(workspace_id)
    .bind(channel_ids)
    .fetch_all(&mut *conn)
    .await?;
    let frames = recipients
        .into_iter()
        .map(|(room, member)| {
            let frame = BroadcastPayload {
                channel: read_state_channel(member),
                data: json!({
                    "type": "dm.members.changed",
                    "payload": {"channel_id": room.to_string().to_uppercase()},
                }),
                version: None,
                idempotency_key: Some(Uuid::new_v4().to_string()),
            };
            (json!(frame), Some(member))
        })
        .collect::<Vec<_>>();
    emit_outbox_batch(
        conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &frames,
    )
    .await?;
    Ok(())
}

/// The same seat check as the INSERT trigger, for server notices that can be
/// omitted after departure. Lock in send/removal order; retain it through the
/// subsequent INSERT so removal cannot overtake the check.
pub async fn dm_agent_can_speak_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query("SELECT 1 FROM channel_seq WHERE workspace_id=$1 AND channel_id=$2 FOR UPDATE")
        .bind(workspace_id)
        .bind(channel_id)
        .execute(&mut *conn)
        .await?;
    Ok(sqlx::query_scalar("SELECT dm_agent_can_speak($1,$2,$3)")
        .bind(workspace_id)
        .bind(channel_id)
        .bind(agent_member_id)
        .fetch_one(&mut *conn)
        .await?)
}

/// The maximum DM list page Swift serves (`DMRoutes.swift:300`).
pub const DM_LIST_LIMIT: i64 = 500;
/// Minimum recipients (excluding creator) for a new group DM (ADR-0221 D2).
pub const GROUP_DM_MIN_RECIPIENTS: usize = 2;
/// Maximum recipients (excluding creator) for a new group DM (ADR-0221 D2 · D4: 10 total).
pub const GROUP_DM_MAX_RECIPIENTS: usize = 9;
/// Maximum active participants (creator + recipients + agents) in any DM (ADR-0221 D4).
pub const GROUP_DM_MAX_MEMBERS: usize = 10;
/// Maximum Unicode code points in a group DM name after trim + NFC (ADR-0221 D3).
pub const GROUP_DM_NAME_MAX_CHARS: usize = 60;
/// Maximum ASCII bytes in a group DM `clientRequestId` (ADR-0221 D2).
pub const GROUP_DM_CLIENT_REQUEST_ID_MAX_LEN: usize = 128;
/// Default group DM creation cap per creator per 1-hour window (ADR-0221 D2 ①·④).
pub const GROUP_DM_DEFAULT_MAX_PER_HOUR: u32 = 20;
/// Default group DM creation cap per creator per 24-hour window (ADR-0221 D2 ①).
pub const GROUP_DM_DEFAULT_MAX_PER_DAY: u32 = 60;
/// Default group DM creation cap per (creator, recipient) pair per 24 hours (ADR-0221 D2 ②).
pub const GROUP_DM_DEFAULT_MAX_PAIR_PER_DAY: u32 = 5;
/// Default cap on distinct live DM rooms with pending agent admission requests per creator (ADR-0221 D2 ③).
pub const GROUP_DM_DEFAULT_MAX_PENDING_ADMISSION_ROOMS: u32 = 3;
/// How long a call into a DM that already exists waits for the people there: a day (ADR-0217 증보 2, #8126).
pub const DM_CALL_WAIT: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
/// How long the request for an agent chosen while a group is being made waits (ADR-0221 D6).
pub const GROUP_DM_CREATION_CALL_WAIT: std::time::Duration =
    std::time::Duration::from_secs(15 * 60);
/// Where a DM agent request was raised: this key of its approvals' payload, written by the server alone. A request
/// without it was raised while its group was made, or before the key was there.
pub const DM_ADMISSION_RAISED_IN_KEY: &str = "raised_in";
/// [`DM_ADMISSION_RAISED_IN_KEY`] of a request raised in a DM that existed: by `@`, without a message, or asked again.
pub const DM_ADMISSION_RAISED_IN_CONVERSATION: &str = "conversation";
/// Window width of the hourly group DM creation cap in seconds (1 hour).
pub const GROUP_DM_HOURLY_WINDOW_SECS: u64 = 3600;
/// Window width of the daily and pair group DM creation caps in seconds (24 hours).
pub const GROUP_DM_DAILY_WINDOW_SECS: u64 = 86_400;

/// Group DM lifecycle system-line `props.kind` values (ADR-0221 D12).
///
/// Single source of truth shared between the writers (`commit_group_dm_in_tx`,
/// `rename_group_dm_in_tx`, and follow-up admission/leave writers) and the DM
/// push judgment filter (`momo-push/src/judgment.rs`).
pub const DM_SYSTEM_KIND_GROUP_CREATED: &str = "group_created";
pub const DM_SYSTEM_KIND_MEMBER_LEFT: &str = "member_left";
pub const DM_SYSTEM_KIND_RENAMED: &str = "renamed";
pub const DM_SYSTEM_KIND_AGENT_INVITED: &str = "agent_invited";

/// ADR-0221 group DM lifecycle system-line `props.kind` values that record
/// outcomes and produce 0 DM push rows (ADR-0221 D12).
pub const GROUP_DM_SILENT_SYSTEM_KINDS: &[&str] = &[
    DM_SYSTEM_KIND_GROUP_CREATED,
    DM_SYSTEM_KIND_MEMBER_LEFT,
    DM_SYSTEM_KIND_RENAMED,
    DM_SYSTEM_KIND_AGENT_INVITED,
];

/// ADR-0217 DM agent membership outcome-line `props.kind` and `props.event`
/// values shared between `routes::dm_agents` and `momo-push` DM judgment.
pub const DM_SYSTEM_KIND_AGENT_MEMBERSHIP: &str = "dm_agent_membership";
pub const DM_AGENT_MEMBERSHIP_EVENT_JOINED: &str = "joined";
pub const DM_AGENT_MEMBERSHIP_EVENT_REMOVED: &str = "removed";
/// Somebody chose when a seated agent answers in this conversation (증보 2026-12-28, #8097).
pub const DM_AGENT_MEMBERSHIP_EVENT_ANSWER_MODE: &str = "answer_mode";
/// Somebody chose which agent answers here without being called, or that none does (증보 3, #8097).
pub const DM_AGENT_MEMBERSHIP_EVENT_SPEAKER: &str = "speaker";
pub const DM_AGENT_MEMBERSHIP_SILENT_EVENTS: &[&str] = &[
    DM_AGENT_MEMBERSHIP_EVENT_JOINED,
    DM_AGENT_MEMBERSHIP_EVENT_REMOVED,
    DM_AGENT_MEMBERSHIP_EVENT_ANSWER_MODE,
    DM_AGENT_MEMBERSHIP_EVENT_SPEAKER,
];

/// A direct-message channel as the DM surface projects it (Swift `ChannelDTO`
/// built by `DMRoutes`).
///
/// `archived_at` is deliberately absent: Swift emits `archivedAtMs: NULL` on
/// both DM routes because `list` filters `archived_at IS NULL` and `open`
/// un-archives before returning. Carrying a field that is always null would
/// invite a caller to believe it means something.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectMessage {
    pub id: Uuid,
    pub workspace_id: Uuid,
    /// Always [`ChannelKind::Dm`]; kept so the DTO can render `kind` from the
    /// row rather than from an assumption.
    pub kind: ChannelKind,
    pub name: Option<String>,
    pub topic: Option<String>,
    pub dm_key: String,
    /// Whether this DM is a group DM (`dm_is_group(c)`, ADR-0221 D1).
    pub is_group: bool,
    /// Active participants. On `open` this is the canonical pair; on `list` it
    /// is every member whose `membership.left_at IS NULL`.
    pub member_ids: Vec<Uuid>,
    pub created_by: Option<Uuid>,
    /// The **calling** member's push-suppression preference for this channel
    /// (`notification_pref`, migration 018) — not a channel-wide flag.
    pub muted: bool,
    /// End of the calling member's timed mute, epoch ms — set only while a timed mute is in
    /// progress (ADR-0206 D12, #4343); an open-ended or expired mute has none.
    pub muted_until_ms: Option<i64>,
}

/// Outcome of [`open_direct_message_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenedDirectMessage {
    /// The target id is not an active, non-deleted member of this workspace
    /// (Swift 404 `active workspace member not found`).
    TargetNotFound,
    /// The pair's channel, and whether *this* call created it. Swift answers
    /// 201 when `created`, 200 otherwise.
    Opened {
        channel: DirectMessage,
        created: bool,
    },
    /// ADR-0241 D6 (#8175): there is no such conversation yet and it would take nothing new, so none was made. One that is
    /// there opens.
    Unavailable,
}

/// Why [`validate_direct_message_target`] refused before any DB access.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DirectMessageTargetInvalid {
    /// Swift `DMRoutes.validateTargetMember` (:243-247) — 400.
    #[error("direct message target must be another member")]
    SelfTarget,
}

/// A member may not open a DM with itself (Swift `validateTargetMember`).
pub fn validate_direct_message_target(
    actor_id: Uuid,
    target_id: Uuid,
) -> Result<(), DirectMessageTargetInvalid> {
    if actor_id == target_id {
        return Err(DirectMessageTargetInvalid::SelfTarget);
    }
    Ok(())
}

/// The two participants in canonical order — the ordering that makes (A,B) and
/// (B,A) the same DM.
///
/// Swift sorts by `uuidString.lowercased()`; `Uuid::to_string()` is already the
/// lowercase hyphenated form, and because that rendering is the 16 bytes in
/// order as hex with hyphens at fixed positions, string order and byte order
/// agree. Sorting the strings anyway keeps the parity argument literal.
pub fn canonical_participants(first: Uuid, second: Uuid) -> [Uuid; 2] {
    let mut pair = [first, second];
    pair.sort_by_key(|id| id.to_string());
    pair
}

/// The pre-hash participant key: canonical ids joined by `:`, lowercased
/// (Swift `DMRoutes.swift:68`). Hashed to `dm_key` **in Postgres**, so both
/// servers derive the same key from the same pair.
pub fn dm_participant_key(participants: [Uuid; 2]) -> String {
    format!("{}:{}", participants[0], participants[1]).to_lowercase()
}

/// The advisory-lock key for one workspace/pair (Swift `DMRoutes.swift:103`).
pub fn dm_lock_key(workspace_id: Uuid, participant_key: &str) -> String {
    format!(
        "{}:{}",
        workspace_id.to_string().to_lowercase(),
        participant_key
    )
}

fn decode_direct_message(row: &sqlx::postgres::PgRow) -> Result<DirectMessage, sqlx::Error> {
    let kind_label: String = row.try_get("kind")?;
    let kind = ChannelKind::from_db_label(&kind_label).ok_or_else(|| {
        sqlx::Error::Decode(format!("unknown channel_kind '{kind_label}'").into())
    })?;
    Ok(DirectMessage {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        kind,
        name: row.try_get("name")?,
        topic: row.try_get("topic")?,
        dm_key: row.try_get("dm_key")?,
        is_group: row.try_get("is_group")?,
        member_ids: row.try_get("member_ids")?,
        created_by: row.try_get("created_by")?,
        muted: row.try_get("muted")?,
        muted_until_ms: row.try_get("muted_until_ms")?,
    })
}

/// Open (or find) the 1:1 DM between `actor_member_id` and `target_member_id`.
///
/// Idempotent by construction: calling it twice — in either argument order, from
/// either server, concurrently — yields one channel. The second call reports
/// `created: false`.
///
/// Runs on a caller-supplied connection so the membership authorization and this
/// write share one tenant transaction, matching Swift's
/// `withTenantTransaction` block.
///
/// ADR-0241 D6 (#8175): a conversation that would take nothing new is not made ([`OpenedDirectMessage::Unavailable`]). It is
/// made first and judged as it stands, by the function every line in it is judged by, and undone; a second way to work out who
/// may talk to whom could disagree with it. Whether the other one is active is asked before that: the other way round the
/// answer would tell whether somebody who is suspended had blocked the caller.
pub async fn open_direct_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    target_member_id: Uuid,
) -> Result<OpenedDirectMessage, DbError> {
    let target_active: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM member m \
            WHERE m.id = $1 \
              AND m.workspace_id = $2 \
              AND m.status = 'active' \
              AND m.deleted_at IS NULL)",
    )
    .bind(target_member_id)
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?;
    if !target_active {
        return Ok(OpenedDirectMessage::TargetNotFound);
    }

    let participants = canonical_participants(actor_member_id, target_member_id);
    let participant_key = dm_participant_key(participants);
    let lock_key = dm_lock_key(workspace_id, &participant_key);

    // Serialize only this workspace/pair before the INSERT below takes its
    // snapshot, so an ON CONFLICT loser can read the winner's committed channel.
    // The partial unique index remains the data authority.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
        .bind(&lock_key)
        .execute(&mut *conn)
        .await?;

    sqlx::query("SAVEPOINT new_direct_message")
        .execute(&mut *conn)
        .await?;
    let row = sqlx::query(
        "WITH requested AS ( \
           SELECT encode(digest($2::text, 'sha256'), 'hex') AS dm_key \
         ), \
         inserted_channel AS ( \
           INSERT INTO channel (id, workspace_id, kind, name, topic, dm_key, created_by) \
           SELECT uuidv7(), $1, 'dm'::channel_kind, NULL, NULL, requested.dm_key, $3 \
             FROM requested \
           ON CONFLICT (workspace_id, dm_key) WHERE kind = 'dm' \
           DO NOTHING \
           RETURNING channel.*, true AS created \
         ), \
         selected_channel AS ( \
           SELECT inserted_channel.* FROM inserted_channel \
           UNION ALL \
           SELECT existing.*, false AS created \
             FROM channel existing \
             JOIN requested ON requested.dm_key = existing.dm_key \
            WHERE existing.workspace_id = $1 \
              AND existing.kind = 'dm' \
              AND NOT EXISTS (SELECT 1 FROM inserted_channel) \
           LIMIT 1 \
         ), \
         reopened_channel AS ( \
           UPDATE channel reopened \
              SET archived_at = NULL, updated_at = now() \
             FROM selected_channel \
            WHERE reopened.id = selected_channel.id \
              AND reopened.archived_at IS NOT NULL \
           RETURNING reopened.id \
         ), \
         ensured_seq AS ( \
           INSERT INTO channel_seq (channel_id, workspace_id, last_seq) \
           SELECT id, workspace_id, 0 FROM selected_channel \
           ON CONFLICT (channel_id) DO NOTHING \
           RETURNING channel_id \
         ), \
         upserted_memberships AS ( \
           INSERT INTO membership (workspace_id, channel_id, member_id, role) \
           SELECT selected_channel.workspace_id, selected_channel.id, \
                  participant.member_id, 'member'::membership_role \
             FROM selected_channel \
             CROSS JOIN LATERAL unnest(ARRAY[$4, $5]::uuid[]) AS participant(member_id) \
           ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL \
           RETURNING channel_id, old.id IS NULL OR old.left_at IS NOT NULL AS joined \
         ) \
         SELECT selected_channel.id, \
                selected_channel.workspace_id, \
                selected_channel.kind::text AS kind, \
                selected_channel.name, \
                selected_channel.topic, \
                selected_channel.dm_key, \
                false AS is_group, \
                selected_channel.created_by, \
                selected_channel.created, \
                EXISTS (SELECT 1 FROM upserted_memberships WHERE joined) AS members_changed, \
                ARRAY[$4, $5]::uuid[] AS member_ids, \
                EXISTS ( \
                  SELECT 1 FROM notification_pref np \
                   WHERE np.workspace_id = selected_channel.workspace_id \
                     AND np.channel_id = selected_channel.id \
                     AND np.member_id = $3 \
                     AND (np.muted_until IS NULL OR np.muted_until > now()) \
                ) AS muted, \
                ( SELECT floor(extract(epoch from np.muted_until) * 1000)::bigint \
                    FROM notification_pref np \
                   WHERE np.workspace_id = selected_channel.workspace_id \
                     AND np.channel_id = selected_channel.id \
                     AND np.member_id = $3 \
                     AND np.muted_until > now() \
                ) AS muted_until_ms \
           FROM selected_channel \
          WHERE ( \
                  EXISTS (SELECT 1 FROM channel_seq seq WHERE seq.channel_id = selected_channel.id) \
                  OR EXISTS (SELECT 1 FROM ensured_seq \
                              WHERE ensured_seq.channel_id = selected_channel.id) \
                ) \
            AND ( \
                  selected_channel.archived_at IS NULL \
                  OR EXISTS (SELECT 1 FROM reopened_channel \
                              WHERE reopened_channel.id = selected_channel.id) \
                ) \
            AND ( \
                  SELECT count(*) FROM upserted_memberships \
                   WHERE upserted_memberships.channel_id = selected_channel.id \
                ) = 2",
    )
    .bind(workspace_id)
    .bind(&participant_key)
    .bind(actor_member_id)
    .bind(participants[0])
    .bind(participants[1])
    .fetch_optional(&mut *conn)
    .await?;

    // Swift throws a 500 here: every guard in the WHERE clause is something the
    // same statement just made true, so a missing row means the invariant broke
    // rather than that the caller asked for something impossible.
    let row = row.ok_or_else(|| DbError::from(sqlx::Error::RowNotFound))?;
    let created: bool = row.try_get("created").map_err(DbError::from)?;
    let channel = decode_direct_message(&row).map_err(DbError::from)?;
    if created && dm_unavailable_in_tx(conn, workspace_id, channel.id, DmWriter::Person).await? {
        sqlx::query("ROLLBACK TO SAVEPOINT new_direct_message")
            .execute(&mut *conn)
            .await?;
        return Ok(OpenedDirectMessage::Unavailable);
    }
    sqlx::query("RELEASE SAVEPOINT new_direct_message")
        .execute(&mut *conn)
        .await?;
    if row.try_get("members_changed")? {
        emit_dm_members_changed_in_tx(conn, workspace_id, &[channel.id]).await?;
    }
    Ok(OpenedDirectMessage::Opened { channel, created })
}

/// ADR-0216 증보 D22: whether [`open_direct_message_in_tx`] for this pair would **change
/// state** — make a room, restore an archived one, or put back a seat either side had left.
/// `false` when an open room with both seats present already exists (a pure find), or when the
/// target is not an active member (the open refuses, nothing changes).
///
/// Takes the pair's advisory lock first (re-entrant within the transaction), so the answer still
/// holds when the open runs later in the same transaction.
pub async fn direct_message_open_changes_state_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    target_member_id: Uuid,
) -> Result<bool, DbError> {
    // A target that is not an active member changes nothing: the open answers 404.
    let target_active: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member m WHERE m.id = $1 AND m.workspace_id = $2 \
           AND m.status = 'active' AND m.deleted_at IS NULL)",
    )
    .bind(target_member_id)
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?;
    if !target_active {
        return Ok(false);
    }
    let participants = canonical_participants(actor_member_id, target_member_id);
    let participant_key = dm_participant_key(participants);
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
        .bind(dm_lock_key(workspace_id, &participant_key))
        .execute(&mut *conn)
        .await?;
    let found_open: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM channel c \
            WHERE c.workspace_id = $1 \
              AND c.kind = 'dm' \
              AND c.dm_key = encode(digest($2::text, 'sha256'), 'hex') \
              AND c.archived_at IS NULL \
              AND ( SELECT count(*) FROM membership ms \
                     WHERE ms.channel_id = c.id \
                       AND ms.member_id = ANY(ARRAY[$3, $4]::uuid[]) \
                       AND ms.left_at IS NULL ) = 2)",
    )
    .bind(workspace_id)
    .bind(&participant_key)
    .bind(participants[0])
    .bind(participants[1])
    .fetch_one(&mut *conn)
    .await?;
    Ok(!found_open)
}

/// The pair's DM as [`lock_direct_message_seq_in_tx`] found it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockedDirectMessage {
    pub channel_id: Uuid,
    /// Unarchived, both members live, `channel_seq` present: opening it again would change nothing,
    /// so a caller may skip [`open_direct_message_in_tx`] — whose upsert takes **both membership
    /// rows exclusively even when it changes nothing**, the very rows the hosted inbox fan-out of
    /// every send and every decision share-locks before it asks for `channel_seq`.
    pub open: bool,
}

/// Take the row lock a send into the pair's DM takes **first** — its `channel_seq` row — when that
/// DM already exists, and say whether it is already open (`None`: no DM yet, so nothing to lock and
/// nobody who could be sending into it).
///
/// For a transaction that will write a message into a DM **after** it has taken other locks
/// (ADR-0186 증보 v5 U-a, review L8). A person's send into a DM takes `channel_seq` first and then
/// reads — and for a hosted agent share-locks — the DM's membership rows and the agent's hosted rows.
/// [`open_direct_message_in_tx`] updates both membership rows (exclusively, even when nothing
/// changes), so a producer that opened the DM and only afterwards wrote its card — which needs
/// `channel_seq` — would be the other half of an AB/BA pair with that send. Taking `channel_seq` here,
/// before the open, makes the order the same as the person's. The lock is held to the end of the
/// caller's transaction and `send_message_in_tx` re-takes it as a no-op.
pub async fn lock_direct_message_seq_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    first_member_id: Uuid,
    second_member_id: Uuid,
) -> Result<Option<LockedDirectMessage>, DbError> {
    let participants = canonical_participants(first_member_id, second_member_id);
    let participant_key = dm_participant_key(participants);
    let channel: Option<Uuid> = sqlx::query_scalar(
        "SELECT c.id FROM channel c \
          WHERE c.workspace_id = $1 AND c.kind = 'dm' \
            AND c.dm_key = encode(digest($2::text, 'sha256'), 'hex')",
    )
    .bind(workspace_id)
    .bind(&participant_key)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(channel_id) = channel else {
        return Ok(None);
    };
    let seq_present = sqlx::query_scalar::<_, Uuid>(
        "SELECT channel_id FROM channel_seq WHERE channel_id = $1 FOR UPDATE",
    )
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?
    .is_some();
    // Read after the lock, plain: nobody can be writing into the room between the lock and here.
    let open: bool = seq_present
        && sqlx::query_scalar(
            "SELECT c.archived_at IS NULL \
                    AND (SELECT count(*) FROM membership m \
                          WHERE m.workspace_id = c.workspace_id AND m.channel_id = c.id \
                            AND m.member_id = ANY($2) AND m.left_at IS NULL) = 2 \
               FROM channel c WHERE c.workspace_id = $1 AND c.id = $3",
        )
        .bind(workspace_id)
        .bind(participants.to_vec())
        .bind(channel_id)
        .fetch_one(&mut *conn)
        .await?;
    Ok(Some(LockedDirectMessage { channel_id, open }))
}

/// The `list_direct_messages` query.
///
/// A `CASE WHEN` gates the D8 hide check's `dm_is_group(c)` behind the cheap
/// column checks (`COALESCE(cs.last_readable_seq, 0) = 0`, `c.kind = 'dm'`,
/// `c.created_by IS DISTINCT FROM $2`) so active DMs and the creator's own
/// empty DMs skip the `WHERE`-side `dm_is_group(c)` call (#6585).
///
/// Ordered by recent readable activity first (falling back to room creation
/// timestamp when no readable message exists) and capped at [`DM_LIST_LIMIT`]
/// (500) so newer inactive rooms cannot push older active conversations past
/// the list cap (ADR-0221 두 명 가정 표, #5390).
const LIST_DIRECT_MESSAGES_SQL: &str = "SELECT c.id, \
                c.workspace_id, \
                c.kind::text AS kind, \
                c.name, \
                c.topic, \
                c.dm_key, \
                dm_is_group(c) AS is_group, \
                c.created_by, \
                COALESCE(( \
                  SELECT array_agg(participant.member_id ORDER BY participant.member_id::text) \
                    FROM membership participant \
                   WHERE participant.channel_id = c.id \
                     AND participant.left_at IS NULL \
                ), '{}'::uuid[]) AS member_ids, \
                EXISTS ( \
                  SELECT 1 FROM notification_pref np \
                   WHERE np.workspace_id = c.workspace_id \
                     AND np.channel_id = c.id \
                     AND np.member_id = $2 \
                     AND (np.muted_until IS NULL OR np.muted_until > now()) \
                ) AS muted, \
                ( SELECT floor(extract(epoch from np.muted_until) * 1000)::bigint \
                    FROM notification_pref np \
                   WHERE np.workspace_id = c.workspace_id \
                     AND np.channel_id = c.id \
                     AND np.member_id = $2 \
                     AND np.muted_until > now() \
                ) AS muted_until_ms \
           FROM channel c \
           JOIN membership actor_membership \
             ON actor_membership.channel_id = c.id \
            AND actor_membership.member_id = $2 \
            AND actor_membership.left_at IS NULL \
           LEFT JOIN channel_seq cs \
             ON cs.workspace_id = c.workspace_id \
            AND cs.channel_id = c.id \
           LEFT JOIN message last_readable \
             ON last_readable.workspace_id = c.workspace_id \
            AND last_readable.channel_id = c.id \
            AND cs.last_readable_seq > 0 \
            AND last_readable.seq = cs.last_readable_seq \
          WHERE c.workspace_id = $1 \
            AND c.kind = 'dm' \
            AND c.archived_at IS NULL \
            AND CASE \
              WHEN COALESCE(cs.last_readable_seq, 0) = 0 \
               AND c.kind = 'dm' \
               AND c.created_by IS DISTINCT FROM $2 \
              THEN NOT dm_is_group(c) \
              ELSE TRUE \
            END \
          ORDER BY COALESCE(last_readable.created_at, c.created_at) DESC, \
                   c.created_at DESC, \
                   c.id \
          LIMIT $3";

/// The caller's live DM channels, ordered by recent readable activity first
/// (falling back to room creation timestamp when no readable message exists).
///
/// Archived DMs are omitted; `member_ids` lists the participants who have not
/// left. Capped at [`DM_LIST_LIMIT`] (500) so newer inactive rooms cannot push
/// older active conversations past the list cap (ADR-0221 두 명 가정 표, #5390).
pub async fn list_direct_messages(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<DirectMessage>, DbError> {
    let rows = sqlx::query(LIST_DIRECT_MESSAGES_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(DM_LIST_LIMIT)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(decode_direct_message)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

// ---------------------------------------------------------------------------
// Group DMs (ADR-0221 D1~D5 · D8 · D11, #6454)
// ---------------------------------------------------------------------------

/// Why a group DM request's static shape was refused before touching the DB.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum GroupDmSpecInvalid {
    #[error("group DM requires 2 to 9 recipients")]
    RecipientCount,
    #[error("clientRequestId must be 1 to 128 characters of [A-Za-z0-9_-]")]
    ClientRequestId,
    #[error("group DM name must not be empty")]
    NameEmpty,
    #[error("group DM name must be 60 characters or fewer")]
    NameTooLong,
    #[error("group DM name must not contain control or format characters")]
    NameForbiddenChars,
}

/// Abuse-control caps enforced on new group DM creations (ADR-0221 D2 ①~④, #5390).
///
/// Any zero field falls back to its ADR-0221 default (fail-closed) via [`Self::effective`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupDmCreationCaps {
    /// Max new group DMs per creator per 1 hour (in-process front-end + DB hard cap, default 20).
    pub max_per_hour: u32,
    /// Max new group DMs per creator per 24 hours (in-process front-end + DB backstop, default 60).
    pub max_per_day: u32,
    /// Max new group DMs per (creator, recipient) pair per 24 hours (DB-backed, default 5).
    pub max_pair_per_day: u32,
    /// Max distinct live DM rooms in which the creator currently has a pending
    /// `dm_agent_admission` request (DB-backed, default 3).
    pub max_pending_admission_rooms: u32,
}

impl Default for GroupDmCreationCaps {
    fn default() -> Self {
        Self {
            max_per_hour: GROUP_DM_DEFAULT_MAX_PER_HOUR,
            max_per_day: GROUP_DM_DEFAULT_MAX_PER_DAY,
            max_pair_per_day: GROUP_DM_DEFAULT_MAX_PAIR_PER_DAY,
            max_pending_admission_rooms: GROUP_DM_DEFAULT_MAX_PENDING_ADMISSION_ROOMS,
        }
    }
}

impl GroupDmCreationCaps {
    /// Normalize zero fields to their fail-closed ADR-0221 defaults.
    pub fn effective(self) -> Self {
        let defaults = Self::default();
        Self {
            max_per_hour: if self.max_per_hour == 0 {
                defaults.max_per_hour
            } else {
                self.max_per_hour
            },
            max_per_day: if self.max_per_day == 0 {
                defaults.max_per_day
            } else {
                self.max_per_day
            },
            max_pair_per_day: if self.max_pair_per_day == 0 {
                defaults.max_pair_per_day
            } else {
                self.max_pair_per_day
            },
            max_pending_admission_rooms: if self.max_pending_admission_rooms == 0 {
                defaults.max_pending_admission_rooms
            } else {
                self.max_pending_admission_rooms
            },
        }
    }
}

/// Which group DM creation cap refused the request (ADR-0221 D2, #5390).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupDmCapKind {
    /// In-process creator 1-hour sliding window front-end (D2 ①).
    CreatorHourly,
    /// In-process creator 24-hour sliding window front-end (D2 ①).
    CreatorDaily,
    /// DB-backed 1-hour creator hard cap (D2 ④, restart/replica-safe).
    DbHourly,
    /// DB-backed 24-hour creator backstop (D2 ①·④, restart/replica-safe).
    DbDaily,
    /// DB-backed 24-hour (creator, recipient) pair cap (D2 ②).
    PairDaily,
    /// DB-backed concurrent pending-admission rooms cap (D2 ③).
    PendingAdmissionRooms,
}

impl GroupDmCapKind {
    /// Stable `detail.surface` label for `rate_limit.exceeded` audit rows.
    pub const fn audit_surface(self) -> &'static str {
        match self {
            Self::CreatorHourly => "group_dm_create_hourly",
            Self::CreatorDaily => "group_dm_create_daily",
            Self::DbHourly => "group_dm_create_db_hourly",
            Self::DbDaily => "group_dm_create_db_daily",
            Self::PairDaily => "group_dm_create_pair_daily",
            Self::PendingAdmissionRooms => "group_dm_create_pending_rooms",
        }
    }
}

/// Details of a group DM creation rate-limit refusal (429 + `Retry-After` + audit).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupDmCapExceeded {
    pub kind: GroupDmCapKind,
    pub limit: u32,
    pub window_seconds: u64,
    pub retry_after_seconds: u64,
}

/// Pick whichever refusal has the longer `Retry-After` so retrying after the
/// advertised delay does not immediately hit a second exhausted window.
pub fn pick_stricter_group_dm_cap(
    first: Option<GroupDmCapExceeded>,
    second: Option<GroupDmCapExceeded>,
) -> Option<GroupDmCapExceeded> {
    match (first, second) {
        (Some(a), Some(b)) => {
            if b.retry_after_seconds > a.retry_after_seconds {
                Some(b)
            } else {
                Some(a)
            }
        }
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

/// Validated, rate-limit-checked group DM creation plan ready to commit in the
/// same transaction (after the caller proves any selected `agent_ids`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadyGroupDm {
    pub workspace_id: Uuid,
    pub actor_member_id: Uuid,
    /// Validated active non-guest human recipients (excluding creator), sorted.
    pub human_ids: Vec<Uuid>,
    /// Validated active agent recipients (not inserted into `membership` — require
    /// unanimous pre-admission consent per ADR-0221 D6), sorted.
    pub agent_ids: Vec<Uuid>,
    pub normalized_name: Option<String>,
    pub client_request_id: String,
    pub fingerprint: String,
}

/// Outcome of [`prepare_group_dm_in_tx`] — zero writes performed yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreparedGroupDm {
    /// Creator lock held, replay missed, rate limits and recipient identities passed.
    /// The caller must prove `ready.agent_ids` (if non-empty) before calling
    /// [`commit_group_dm_in_tx`] so a rejected agent commits zero writes.
    Ready(ReadyGroupDm),
    /// An identical retry with the same `clientRequestId` and fingerprint (`200 OK`, `created: false`).
    Replayed { channel: DirectMessage },
    /// Same `clientRequestId` was already used with a different recipient set or normalized name (`409`).
    RequestConflict,
    /// Same `clientRequestId` and fingerprint, but the creator left or the room is archived (`409`, no room info).
    ReplayUnavailable,
    /// Self, duplicate, inactive, suspended, deleted, nonexistent, foreign, or workspace guest (`404`, uniform).
    RecipientNotFound,
    /// No human recipient present (`400`).
    NoHumanRecipient,
    /// A group DM abuse-control limit refused creating a new room (`429`, zero writes).
    RateLimited(GroupDmCapExceeded),
}

/// Result of [`commit_group_dm_in_tx`]: the newly created room (humans only) and
/// the creator's display name for any subsequent `agent_invited` system lines.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedGroupDm {
    pub channel: DirectMessage,
    pub creator_name: String,
}

/// Outcome of [`rename_group_dm_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenamedGroupDm {
    /// Unknown id, non-DM, archived, or caller is not an active participant (`404`, checked before 1:1).
    NotFound,
    /// Caller is an active participant, but the room is a 1:1 DM (`400`).
    NotGroupDm,
    /// ADR-0241 D6 (#8175): the conversation takes nothing new, and a name is something people read. Nothing was written.
    Unavailable,
    /// Requested name equals the stored name (`200`, no write, no system line, no audit).
    Unchanged { channel: DirectMessage },
    /// Name was updated or cleared (`200`, 1 system line written in-tx).
    Renamed {
        previous_name: Option<String>,
        channel: DirectMessage,
    },
}

fn is_control_or_format(c: char) -> bool {
    matches!(
        c.general_category(),
        GeneralCategory::Control | GeneralCategory::Format
    )
}

/// Validate `clientRequestId` (ADR-0221 D2): 1..=128 ASCII chars of `[A-Za-z0-9_-]`.
pub fn validate_client_request_id(raw: &str) -> Result<&str, GroupDmSpecInvalid> {
    if raw.is_empty()
        || raw.len() > GROUP_DM_CLIENT_REQUEST_ID_MAX_LEN
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(GroupDmSpecInvalid::ClientRequestId);
    }
    Ok(raw)
}

/// Validate recipient slice length (ADR-0221 D2 · D4): 2..=9 recipients (3..=10 members total).
pub fn validate_group_dm_recipient_count(member_ids: &[Uuid]) -> Result<(), GroupDmSpecInvalid> {
    if !(GROUP_DM_MIN_RECIPIENTS..=GROUP_DM_MAX_RECIPIENTS).contains(&member_ids.len()) {
        return Err(GroupDmSpecInvalid::RecipientCount);
    }
    Ok(())
}

/// Normalize and validate a non-null group DM name (ADR-0221 D3).
///
/// Control (`Cc`) and format (`Cf`) characters are rejected before trimming so
/// edge `\n`/`\r`/`\t` or directional/zero-width marks cannot slip past `trim()`.
/// Remaining leading/trailing whitespace is trimmed, NFC-normalized, and checked
/// for 1..=60 Unicode scalar values.
pub fn normalize_group_dm_name(raw: &str) -> Result<String, GroupDmSpecInvalid> {
    if raw.chars().any(is_control_or_format) {
        return Err(GroupDmSpecInvalid::NameForbiddenChars);
    }
    let normalized: String = raw.trim().nfc().collect();
    if normalized.chars().any(is_control_or_format) {
        return Err(GroupDmSpecInvalid::NameForbiddenChars);
    }
    let len = normalized.chars().count();
    if len == 0 {
        return Err(GroupDmSpecInvalid::NameEmpty);
    }
    if len > GROUP_DM_NAME_MAX_CHARS {
        return Err(GroupDmSpecInvalid::NameTooLong);
    }
    Ok(normalized)
}

/// Deterministic SHA-256 hex fingerprint of a group DM creation request (ADR-0221 D2).
///
/// Sorts `member_ids` canonically and pairs them with the D3-normalized optional
/// name so equivalent retries (reordered recipients, untrimmed/NFD-equivalent name)
/// produce the exact same fingerprint while any change in recipients or name differs.
pub fn group_dm_request_fingerprint(member_ids: &[Uuid], normalized_name: Option<&str>) -> String {
    let mut sorted: Vec<String> = member_ids
        .iter()
        .map(|id| id.to_string().to_lowercase())
        .collect();
    sorted.sort();
    let mut hasher = Sha256::new();
    hasher.update(b"momo.group_dm.create.v1\n");
    hasher.update(sorted.len().to_string().as_bytes());
    hasher.update(b":");
    for (idx, id) in sorted.iter().enumerate() {
        if idx > 0 {
            hasher.update(b",");
        }
        hasher.update(id.as_bytes());
    }
    hasher.update(b"\n");
    match normalized_name {
        Some(name) => {
            hasher.update(b"1:");
            hasher.update(name.len().to_string().as_bytes());
            hasher.update(b":");
            hasher.update(name.as_bytes());
        }
        None => {
            hasher.update(b"0:");
        }
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn group_dm_creator_lock_key(workspace_id: Uuid, actor_member_id: Uuid) -> String {
    format!(
        "group-dm-create:{}:{}",
        workspace_id.to_string().to_lowercase(),
        actor_member_id.to_string().to_lowercase(),
    )
}

/// DB-backed 1-hour hard cap and 24-hour backstop on group DM creations by one
/// creator in one workspace (ADR-0221 D2 ①·④, #5390).
///
/// Must run under the creator's transaction advisory lock (`group-dm-create:{ws}:{actor}`).
/// Counts every group DM created via `POST …/dms/groups` (`client_request_id IS NOT NULL`),
/// including rooms later archived or converted to `admitted:`, so leaving/archiving
/// cannot reset the cap.
async fn check_group_dm_db_window_caps_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    caps: GroupDmCreationCaps,
) -> Result<Option<GroupDmCapExceeded>, DbError> {
    let hour_offset = i64::from(caps.max_per_hour.saturating_sub(1));
    let day_offset = i64::from(caps.max_per_day.saturating_sub(1));
    let row = sqlx::query(
        "WITH recent AS ( \
           SELECT c.created_at \
             FROM channel c \
            WHERE c.workspace_id = $1 \
              AND c.kind = 'dm' \
              AND c.created_by = $2 \
              AND c.client_request_id IS NOT NULL \
              AND c.created_at >= now() - interval '24 hours' \
         ), \
         hourly AS ( \
           SELECT created_at \
             FROM recent \
            WHERE created_at >= now() - interval '1 hour' \
            ORDER BY created_at DESC \
         ), \
         daily AS ( \
           SELECT created_at \
             FROM recent \
            ORDER BY created_at DESC \
         ) \
         SELECT \
           (SELECT count(*)::bigint FROM hourly) AS hour_count, \
           (SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (created_at + interval '1 hour' - now()))))::bigint \
              FROM hourly OFFSET $3 LIMIT 1) AS hour_retry_after, \
           (SELECT count(*)::bigint FROM daily) AS day_count, \
           (SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (created_at + interval '24 hours' - now()))))::bigint \
              FROM daily OFFSET $4 LIMIT 1) AS day_retry_after",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(hour_offset)
    .bind(day_offset)
    .fetch_one(&mut *conn)
    .await?;

    let hour_count: i64 = row.try_get("hour_count")?;
    let hour_retry_after: Option<i64> = row.try_get("hour_retry_after")?;
    let day_count: i64 = row.try_get("day_count")?;
    let day_retry_after: Option<i64> = row.try_get("day_retry_after")?;

    let hour_hit = (hour_count >= i64::from(caps.max_per_hour)).then(|| GroupDmCapExceeded {
        kind: GroupDmCapKind::DbHourly,
        limit: caps.max_per_hour,
        window_seconds: GROUP_DM_HOURLY_WINDOW_SECS,
        retry_after_seconds: hour_retry_after
            .unwrap_or(GROUP_DM_HOURLY_WINDOW_SECS as i64)
            .clamp(1, GROUP_DM_HOURLY_WINDOW_SECS as i64) as u64,
    });
    let day_hit = (day_count >= i64::from(caps.max_per_day)).then(|| GroupDmCapExceeded {
        kind: GroupDmCapKind::DbDaily,
        limit: caps.max_per_day,
        window_seconds: GROUP_DM_DAILY_WINDOW_SECS,
        retry_after_seconds: day_retry_after
            .unwrap_or(GROUP_DM_DAILY_WINDOW_SECS as i64)
            .clamp(1, GROUP_DM_DAILY_WINDOW_SECS as i64) as u64,
    });
    Ok(pick_stricter_group_dm_cap(hour_hit, day_hit))
}

/// DB-backed cap on distinct live DM rooms where `actor_member_id` currently has
/// a pending `dm_agent_admission` request (ADR-0221 D2 ③, #5390).
///
/// Matches `routes::dm_agents::propose_in_tx`'s pending-request definition and
/// filters on `requested_by = actor_member_id` so another member's pending
/// request in an old room cannot DoS this creator.
///
/// Only what making a group raises counts (#8126, ADR-0217 증보 2): a call in a DM that exists waits a day
/// ([`DM_CALL_WAIT`]), and three of those would keep their caller from making any group for that day.
async fn check_group_dm_pending_admission_rooms_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    max_pending_rooms: u32,
) -> Result<Option<GroupDmCapExceeded>, DbError> {
    let offset = i64::from(max_pending_rooms.saturating_sub(1));
    let row = sqlx::query(
        "WITH pending_rooms AS ( \
           SELECT d.channel_id, \
                  MAX(d.expires_at) AS room_expires_at \
             FROM dm_agent_admission d \
             JOIN channel c \
               ON c.workspace_id = d.workspace_id \
              AND c.id = d.channel_id \
              AND c.kind = 'dm' \
              AND c.archived_at IS NULL \
            WHERE d.workspace_id = $1 \
              AND d.requested_by = $2 \
              AND d.admitted_at IS NULL \
              AND d.revoked_at IS NULL \
              AND d.expires_at > now() \
              AND NOT EXISTS ( \
                SELECT 1 FROM approval a \
                 WHERE a.workspace_id = d.workspace_id \
                   AND a.channel_id = d.channel_id \
                   AND a.payload->>'dm_admission_id' = d.id::text \
                   AND (a.status IN ('rejected', 'expired', 'cancelled') \
                        OR a.payload->>$4 = $5) \
              ) \
            GROUP BY d.channel_id \
         ), \
         ordered AS ( \
           SELECT room_expires_at \
             FROM pending_rooms \
            ORDER BY room_expires_at DESC \
         ) \
         SELECT \
           (SELECT count(*)::bigint FROM ordered) AS room_count, \
           (SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (room_expires_at - now()))))::bigint \
              FROM ordered OFFSET $3 LIMIT 1) AS retry_after",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(offset)
    .bind(DM_ADMISSION_RAISED_IN_KEY)
    .bind(DM_ADMISSION_RAISED_IN_CONVERSATION)
    .fetch_one(&mut *conn)
    .await?;

    let room_count: i64 = row.try_get("room_count")?;
    let retry_after: Option<i64> = row.try_get("retry_after")?;
    if room_count >= i64::from(max_pending_rooms) {
        return Ok(Some(GroupDmCapExceeded {
            kind: GroupDmCapKind::PendingAdmissionRooms,
            limit: max_pending_rooms,
            window_seconds: 0,
            retry_after_seconds: retry_after.unwrap_or(60).max(1) as u64,
        }));
    }
    Ok(None)
}

/// DB-backed 24-hour cap per `(creator, recipient)` pair (ADR-0221 D2 ②, #5390).
///
/// Counts all group DMs created by `actor_member_id` in the last 24 hours that
/// include any recipient in `recipient_ids`, regardless of whether that recipient
/// later left or the room was archived (so leaving spam rooms never resets the cap).
async fn check_group_dm_pair_cap_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    recipient_ids: &[Uuid],
    max_pair_per_day: u32,
) -> Result<Option<GroupDmCapExceeded>, DbError> {
    let limit = i64::from(max_pair_per_day);
    let retry_after: Option<i64> = sqlx::query_scalar(
        "WITH pair_rows AS ( \
           SELECT m.member_id, \
                  c.created_at, \
                  row_number() OVER (PARTITION BY m.member_id ORDER BY c.created_at DESC) AS rn, \
                  count(*) OVER (PARTITION BY m.member_id) AS cnt \
             FROM channel c \
             JOIN membership m \
               ON m.workspace_id = c.workspace_id \
              AND m.channel_id = c.id \
            WHERE c.workspace_id = $1 \
              AND c.kind = 'dm' \
              AND c.created_by = $2 \
              AND c.client_request_id IS NOT NULL \
              AND c.created_at >= now() - interval '24 hours' \
              AND m.member_id = ANY($3::uuid[]) \
         ) \
         SELECT MAX(GREATEST(1, CEIL(EXTRACT(EPOCH FROM (created_at + interval '24 hours' - now())))))::bigint \
                AS retry_after \
           FROM pair_rows \
          WHERE cnt >= $4 \
            AND rn = $4",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(recipient_ids)
    .bind(limit)
    .fetch_one(&mut *conn)
    .await?;

    Ok(retry_after.map(|secs| GroupDmCapExceeded {
        kind: GroupDmCapKind::PairDaily,
        limit: max_pair_per_day,
        window_seconds: GROUP_DM_DAILY_WINDOW_SECS,
        retry_after_seconds: secs.clamp(1, GROUP_DM_DAILY_WINDOW_SECS as i64) as u64,
    }))
}

async fn load_direct_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    channel_id: Uuid,
) -> Result<DirectMessage, DbError> {
    let row = sqlx::query(
        "SELECT c.id, \
                c.workspace_id, \
                c.kind::text AS kind, \
                c.name, \
                c.topic, \
                c.dm_key, \
                dm_is_group(c) AS is_group, \
                c.created_by, \
                COALESCE(( \
                  SELECT array_agg(participant.member_id ORDER BY participant.member_id::text) \
                    FROM membership participant \
                   WHERE participant.workspace_id = c.workspace_id \
                     AND participant.channel_id = c.id \
                     AND participant.left_at IS NULL \
                ), '{}'::uuid[]) AS member_ids, \
                EXISTS ( \
                  SELECT 1 FROM notification_pref np \
                   WHERE np.workspace_id = c.workspace_id \
                     AND np.channel_id = c.id \
                     AND np.member_id = $2 \
                     AND (np.muted_until IS NULL OR np.muted_until > now()) \
                ) AS muted, \
                ( SELECT floor(extract(epoch from np.muted_until) * 1000)::bigint \
                    FROM notification_pref np \
                   WHERE np.workspace_id = c.workspace_id \
                     AND np.channel_id = c.id \
                     AND np.member_id = $2 \
                     AND np.muted_until > now() \
                ) AS muted_until_ms \
           FROM channel c \
          WHERE c.workspace_id = $1 \
            AND c.id = $3 \
            AND c.kind = 'dm'",
    )
    .bind(workspace_id)
    .bind(viewer_member_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    decode_direct_message(&row).map_err(DbError::from)
}

/// Phase 1 of creating a group DM inside one tenant transaction (ADR-0221
/// D1~D7 · D11, #6454 · #5390 · #5391): takes the creator advisory lock, checks
/// replay by `client_request_id`, enforces all abuse-control caps, and validates
/// recipients (partitioning humans and agents) **without writing any row**.
///
/// The caller must already have validated `recipient_ids` count (2..=9),
/// `client_request_id` format, and `normalized_name` (D3), and confirmed
/// the caller is an active human principal with `actor_role`.
///
/// `check_in_process_caps` runs **after** the creator advisory lock and replay
/// lookup miss so idempotent `clientRequestId` retries neither check nor consume
/// creation limits, while new creations are stopped by the in-process front-end
/// before the DB count/recipient queries and backed by DB hard caps under the
/// same advisory lock.
///
/// When [`PreparedGroupDm::Ready`] is returned, the caller proves every agent in
/// `ready.agent_ids` (D7) before calling [`commit_group_dm_in_tx`] so a rejected
/// agent produces zero writes.
#[allow(clippy::too_many_arguments)]
pub async fn prepare_group_dm_in_tx<F>(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    actor_role: WorkspaceRole,
    recipient_ids: &[Uuid],
    normalized_name: Option<&str>,
    client_request_id: &str,
    caps: GroupDmCreationCaps,
    check_in_process_caps: F,
) -> Result<PreparedGroupDm, DbError>
where
    F: FnOnce() -> Option<GroupDmCapExceeded>,
{
    let caps = caps.effective();
    let fingerprint = group_dm_request_fingerprint(recipient_ids, normalized_name);

    // Serialize all group DM creations and retries for `(workspace, creator)`
    // (same pattern as ADR-0208 `lock_member_schedules_in_tx`): concurrent
    // identical retries produce one room + one `created=false` replay, and
    // concurrent distinct creates cannot race past the DB hard caps.
    let lock_key = group_dm_creator_lock_key(workspace_id, actor_member_id);
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
        .bind(&lock_key)
        .execute(&mut *conn)
        .await?;

    // Check replay FIRST: a valid retry after another member left still returns
    // 200 (the stored fingerprint is compared, not current membership) and
    // consumes 0 rate-limit budget even when the creator is currently at cap.
    let existing = sqlx::query(
        "SELECT c.id, \
                c.request_fingerprint, \
                (c.archived_at IS NOT NULL) AS archived, \
                EXISTS ( \
                  SELECT 1 FROM membership ms \
                   WHERE ms.workspace_id = c.workspace_id \
                     AND ms.channel_id = c.id \
                     AND ms.member_id = $2 \
                     AND ms.left_at IS NULL \
                ) AS actor_live \
           FROM channel c \
          WHERE c.workspace_id = $1 \
            AND c.kind = 'dm' \
            AND c.created_by = $2 \
            AND c.client_request_id = $3",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(client_request_id)
    .fetch_optional(&mut *conn)
    .await?;

    if let Some(row) = existing {
        let existing_id: Uuid = row.try_get("id")?;
        let stored_fp: Option<String> = row.try_get("request_fingerprint")?;
        let archived: bool = row.try_get("archived")?;
        let actor_live: bool = row.try_get("actor_live")?;

        if stored_fp.as_deref() != Some(fingerprint.as_str()) {
            return Ok(PreparedGroupDm::RequestConflict);
        }
        if archived || !actor_live {
            return Ok(PreparedGroupDm::ReplayUnavailable);
        }
        let channel =
            load_direct_message_in_tx(&mut *conn, workspace_id, actor_member_id, existing_id)
                .await?;
        return Ok(PreparedGroupDm::Replayed { channel });
    }

    // Pre-ADR-0219 guest rule (ADR-0221 D11): until `visible_person` lands,
    // creator and every human recipient must be non-guest by workspace role.
    if actor_role == WorkspaceRole::Guest {
        return Ok(PreparedGroupDm::RecipientNotFound);
    }

    // D2 ①: in-process hourly/daily front-end (runs only for non-replay attempts).
    if let Some(exceeded) = check_in_process_caps() {
        return Ok(PreparedGroupDm::RateLimited(exceeded));
    }

    // D2 ④ (and ① daily backstop): DB-backed 1h hard cap + 24h backstop under
    // the creator advisory lock — survives restarts and multi-replica deploys.
    if let Some(exceeded) =
        check_group_dm_db_window_caps_in_tx(&mut *conn, workspace_id, actor_member_id, caps).await?
    {
        return Ok(PreparedGroupDm::RateLimited(exceeded));
    }

    // D2 ③: concurrent rooms with pending agent admission requests per creator.
    if let Some(exceeded) = check_group_dm_pending_admission_rooms_in_tx(
        &mut *conn,
        workspace_id,
        actor_member_id,
        caps.max_pending_admission_rooms,
    )
    .await?
    {
        return Ok(PreparedGroupDm::RateLimited(exceeded));
    }

    // Self or duplicate recipient ids answer the same uniform 404 as unknown/inactive ids.
    let mut unique = BTreeSet::new();
    for &id in recipient_ids {
        if id == actor_member_id || !unique.insert(id) {
            return Ok(PreparedGroupDm::RecipientNotFound);
        }
    }

    let recipient_vec: Vec<Uuid> = unique.iter().copied().collect();
    let rows = sqlx::query(
        "SELECT m.id, \
                m.kind::text AS kind, \
                wm.role::text AS workspace_role \
           FROM member m \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id \
            AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.id = ANY($2::uuid[]) \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(&recipient_vec)
    .fetch_all(&mut *conn)
    .await?;

    if rows.len() != recipient_vec.len() {
        return Ok(PreparedGroupDm::RecipientNotFound);
    }

    let mut human_ids = Vec::new();
    let mut agent_ids = Vec::new();
    for row in &rows {
        let id: Uuid = row.try_get("id")?;
        let kind: String = row.try_get("kind")?;
        let ws_role: Option<String> = row.try_get("workspace_role")?;
        if kind == "agent" {
            agent_ids.push(id);
        } else {
            match ws_role.as_deref() {
                Some("owner" | "admin" | "member") => human_ids.push(id),
                // Workspace guest (`workspace_membership.role = 'guest'`) or missing membership.
                _ => return Ok(PreparedGroupDm::RecipientNotFound),
            }
        }
    }
    human_ids.sort();
    agent_ids.sort();

    if human_ids.is_empty() {
        return Ok(PreparedGroupDm::NoHumanRecipient);
    }

    // D2 ②: 24-hour cap per (creator, recipient) pair — runs on validated
    // deduplicated recipients under the creator advisory lock.
    if let Some(exceeded) = check_group_dm_pair_cap_in_tx(
        &mut *conn,
        workspace_id,
        actor_member_id,
        &recipient_vec,
        caps.max_pair_per_day,
    )
    .await?
    {
        return Ok(PreparedGroupDm::RateLimited(exceeded));
    }

    Ok(PreparedGroupDm::Ready(ReadyGroupDm {
        workspace_id,
        actor_member_id,
        human_ids,
        agent_ids,
        normalized_name: normalized_name.map(str::to_string),
        client_request_id: client_request_id.to_string(),
        fingerprint,
    }))
}

/// Phase 2 of creating a group DM inside the same tenant transaction (ADR-0221
/// D2 · D4 · D6 · D8): inserts the channel (`group:<id>`), `channel_seq`,
/// **human-only** `membership` rows (selected agents are never seated before
/// unanimous consent), and the `group_created` system line.
///
/// `None` (ADR-0241 D6, #8175): the creator and somebody they chose may not write to each other, and nothing was written.
/// Asked here and not in [`prepare_group_dm_in_tx`], last of all: a refusal that came before the agents are proved could be
/// had over and over without ever making a room.
pub async fn commit_group_dm_in_tx(
    conn: &mut PgConnection,
    ready: &ReadyGroupDm,
) -> Result<Option<CommittedGroupDm>, DbError> {
    let workspace_id = ready.workspace_id;
    let actor_member_id = ready.actor_member_id;
    if may_not_gather_in_tx(&mut *conn, workspace_id, actor_member_id, &ready.human_ids).await? {
        return Ok(None);
    }

    // Create channel with `dm_key = 'group:' || id::text` from birth.
    let channel_id: Uuid = sqlx::query_scalar(
        "INSERT INTO channel \
           (id, workspace_id, kind, name, topic, dm_key, created_by, \
            client_request_id, request_fingerprint) \
         SELECT v.id, $1, 'dm'::channel_kind, $2, NULL, 'group:' || v.id::text, $3, $4, $5 \
           FROM (SELECT uuidv7() AS id) v \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(ready.normalized_name.as_deref())
    .bind(actor_member_id)
    .bind(&ready.client_request_id)
    .bind(&ready.fingerprint)
    .fetch_one(&mut *conn)
    .await?;

    // Insert `channel_seq` BEFORE `membership` so the D4 member-cap trigger finds
    // and locks it in the standard order (`channel_seq` -> `membership`).
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(workspace_id)
        .execute(&mut *conn)
        .await?;

    // ADR-0221 D6: only humans are seated at creation; selected agents stay out
    // of `membership` until every other human consents.
    let mut human_members: Vec<Uuid> = Vec::with_capacity(ready.human_ids.len() + 1);
    human_members.push(actor_member_id);
    human_members.extend_from_slice(&ready.human_ids);
    human_members.sort_by_key(|id| id.to_string());

    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         SELECT $1, $2, participant.member_id, 'member'::membership_role \
           FROM unnest($3::uuid[]) AS participant(member_id)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(&human_members)
    .execute(&mut *conn)
    .await?;

    let creator_name: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(actor_member_id)
            .fetch_one(&mut *conn)
            .await?;

    // System line stays in the same transaction; migration 146 keeps
    // `channel_seq.last_readable_seq = 0`, so non-creators do not see the room
    // until the first readable message (or pre-admission approval card) lands
    // (ADR-0221 D2 · D8).
    send_message_in_tx(
        &mut *conn,
        workspace_id,
        NewMessage {
            channel_id,
            author_member_id: actor_member_id,
            message_type: MessageType::System,
            body: Some(format!("{creator_name}님이 이 대화를 만들었어요")),
            props: json!({
                "kind": DM_SYSTEM_KIND_GROUP_CREATED,
                "actor_member_id": actor_member_id,
            }),
            root_id: None,
            reply_to_id: None,
            client_msg_id: None,
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;

    let channel =
        load_direct_message_in_tx(&mut *conn, workspace_id, actor_member_id, channel_id).await?;
    emit_dm_members_changed_in_tx(conn, workspace_id, &[channel_id]).await?;
    Ok(Some(CommittedGroupDm {
        channel,
        creator_name,
    }))
}

/// Rename (or clear the name of) a group DM inside one tenant transaction (ADR-0221 D3).
///
/// Order of checks is load-bearing (D3 L-3):
/// 1. Active participant of a live DM (`404` otherwise — non-participants and
///    departed members never learn whether an id is a 1:1 DM).
/// 2. Group DM check (`dm_is_group(c)` — `400` if the caller is in a 1:1 DM).
/// 3. Lock `channel_seq FOR NO KEY UPDATE` first (same order as send/leave/admission),
///    then `channel FOR NO KEY UPDATE OF c`, re-verify, update `channel.name`, and post
///    the `renamed` system line in the same transaction. Neither `channel_seq.last_seq`
///    nor `channel.name`/`updated_at` modifies a key column, so PostgreSQL never upgrades
///    the lock, concurrent renames/sends/archives stay serialized, and child-table FK
///    `FOR KEY SHARE` locks are not blocked.
pub async fn rename_group_dm_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    channel_id: Uuid,
    new_name: Option<&str>,
) -> Result<RenamedGroupDm, DbError> {
    let pre = sqlx::query(
        "SELECT dm_is_group(c) AS is_group \
           FROM channel c \
           JOIN membership ms \
             ON ms.workspace_id = c.workspace_id \
            AND ms.channel_id = c.id \
            AND ms.member_id = $2 \
            AND ms.left_at IS NULL \
          WHERE c.workspace_id = $1 \
            AND c.id = $3 \
            AND c.kind = 'dm' \
            AND c.archived_at IS NULL",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(pre) = pre else {
        return Ok(RenamedGroupDm::NotFound);
    };
    let is_group: bool = pre.try_get("is_group")?;
    if !is_group {
        return Ok(RenamedGroupDm::NotGroupDm);
    }

    // Lock `channel_seq` first (before `channel`) so concurrent sends cannot deadlock.
    let seq_locked = sqlx::query_scalar::<_, Uuid>(
        "SELECT channel_id FROM channel_seq \
          WHERE workspace_id = $1 AND channel_id = $2 FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    if seq_locked.is_none() {
        return Ok(RenamedGroupDm::NotFound);
    }

    let locked = sqlx::query(
        "SELECT c.name, dm_is_group(c) AS is_group \
           FROM channel c \
           JOIN membership ms \
             ON ms.workspace_id = c.workspace_id \
            AND ms.channel_id = c.id \
            AND ms.member_id = $2 \
            AND ms.left_at IS NULL \
          WHERE c.workspace_id = $1 \
            AND c.id = $3 \
            AND c.kind = 'dm' \
            AND c.archived_at IS NULL \
          FOR NO KEY UPDATE OF c",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(locked) = locked else {
        return Ok(RenamedGroupDm::NotFound);
    };
    let is_group_after_lock: bool = locked.try_get("is_group")?;
    if !is_group_after_lock {
        return Ok(RenamedGroupDm::NotGroupDm);
    }
    let previous_name: Option<String> = locked.try_get("name")?;

    if dm_unavailable_in_tx(&mut *conn, workspace_id, channel_id, DmWriter::Person).await? {
        return Ok(RenamedGroupDm::Unavailable);
    }
    if previous_name.as_deref() == new_name {
        let channel =
            load_direct_message_in_tx(&mut *conn, workspace_id, actor_member_id, channel_id)
                .await?;
        return Ok(RenamedGroupDm::Unchanged { channel });
    }

    sqlx::query(
        "UPDATE channel SET name = $3, updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(new_name)
    .execute(&mut *conn)
    .await?;

    let actor_name: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(actor_member_id)
            .fetch_one(&mut *conn)
            .await?;

    let body = match new_name {
        Some(name) => format!("{actor_name}님이 이름을 \"{name}\"로 바꿨어요"),
        None => format!("{actor_name}님이 대화 이름을 지웠어요"),
    };

    send_message_in_tx(
        &mut *conn,
        workspace_id,
        NewMessage {
            channel_id,
            author_member_id: actor_member_id,
            message_type: MessageType::System,
            body: Some(body),
            props: json!({
                "kind": DM_SYSTEM_KIND_RENAMED,
                "actor_member_id": actor_member_id,
                "old_name": previous_name,
                "new_name": new_name,
            }),
            root_id: None,
            reply_to_id: None,
            client_msg_id: None,
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;

    let channel =
        load_direct_message_in_tx(&mut *conn, workspace_id, actor_member_id, channel_id).await?;
    Ok(RenamedGroupDm::Renamed {
        previous_name,
        channel,
    })
}

/// Server-authored Korean copy for the group DM departure system line (ADR-0221 D9).
pub fn group_dm_member_left_body(actor_name: &str) -> String {
    format!("{actor_name}님이 나갔어요")
}

/// Append the server-authored `member_left` system line inside the group DM
/// leave transaction (ADR-0221 D9 · D12).
///
/// The caller must already hold the room's `channel_seq` row lock (`FOR UPDATE`).
/// Migration 146 keeps `channel_seq.last_readable_seq` unchanged for `system`
/// lines, and `GROUP_DM_SILENT_SYSTEM_KINDS` suppresses DM push rows.
///
/// ADR-0241 D6 (#8175): where the two who are left may not write to each other the line is left out, and the leaving stands.
pub async fn post_group_dm_member_left_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
    actor_name: &str,
) -> Result<(), DbError> {
    send_line_or_skip_in_tx(
        &mut *conn,
        workspace_id,
        NewMessage {
            channel_id,
            author_member_id: actor_member_id,
            message_type: MessageType::System,
            body: Some(group_dm_member_left_body(actor_name)),
            props: json!({
                "kind": DM_SYSTEM_KIND_MEMBER_LEFT,
                "actor_member_id": actor_member_id,
            }),
            root_id: None,
            reply_to_id: None,
            client_msg_id: None,
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
        DmWriter::AgentOrServer,
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The property the whole DM surface rests on: argument order must not
    /// change the key. Remove the sort and this goes red.
    #[test]
    fn the_pair_key_is_order_independent() {
        let a = Uuid::from_u128(0xaaaa_0000_0000_0000_0000_0000_0000_0001);
        let b = Uuid::from_u128(0xbbbb_0000_0000_0000_0000_0000_0000_0002);
        assert_eq!(
            dm_participant_key(canonical_participants(a, b)),
            dm_participant_key(canonical_participants(b, a)),
        );
        assert_eq!(canonical_participants(b, a), [a, b]);
    }

    /// Swift lowercases the joined key before hashing; an uppercase rendering
    /// would hash to a different `dm_key` and silently fork the pair's channel
    /// between the Swift and Rust servers.
    #[test]
    fn the_pair_key_is_lowercase_ids_joined_by_colon() {
        let a = Uuid::from_u128(1);
        let b = Uuid::from_u128(2);
        let pair = canonical_participants(a, b);
        let key = dm_participant_key(pair);
        assert_eq!(key, format!("{a}:{b}"));
        assert_eq!(key, key.to_lowercase());
        assert!(key.contains(':'));
    }

    #[test]
    fn the_lock_key_namespaces_the_pair_by_workspace() {
        let ws = Uuid::from_u128(9);
        let other_ws = Uuid::from_u128(10);
        let pair = canonical_participants(Uuid::from_u128(1), Uuid::from_u128(2));
        let key = dm_participant_key(pair);
        assert_ne!(
            dm_lock_key(ws, &key),
            dm_lock_key(other_ws, &key),
            "two tenants opening the same member-id pair must not serialize on one lock"
        );
        assert!(dm_lock_key(ws, &key).starts_with(&ws.to_string()));
    }

    #[test]
    fn a_member_cannot_dm_itself() {
        let member = Uuid::from_u128(3);
        assert_eq!(
            validate_direct_message_target(member, member),
            Err(DirectMessageTargetInvalid::SelfTarget)
        );
        assert!(validate_direct_message_target(member, Uuid::from_u128(4)).is_ok());
    }

    #[test]
    fn group_dm_recipient_count_accepts_2_to_9_and_refuses_1_or_10() {
        let ids = |n: usize| {
            (1..=n)
                .map(|i| Uuid::from_u128(i as u128))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            validate_group_dm_recipient_count(&ids(0)),
            Err(GroupDmSpecInvalid::RecipientCount)
        );
        assert_eq!(
            validate_group_dm_recipient_count(&ids(1)),
            Err(GroupDmSpecInvalid::RecipientCount)
        );
        assert!(validate_group_dm_recipient_count(&ids(2)).is_ok());
        assert!(validate_group_dm_recipient_count(&ids(9)).is_ok());
        assert_eq!(
            validate_group_dm_recipient_count(&ids(10)),
            Err(GroupDmSpecInvalid::RecipientCount)
        );
    }

    #[test]
    fn group_dm_client_request_id_enforces_charset_and_length() {
        assert_eq!(
            validate_client_request_id(""),
            Err(GroupDmSpecInvalid::ClientRequestId)
        );
        assert!(validate_client_request_id("a").is_ok());
        assert!(validate_client_request_id("req_01-AZ_9").is_ok());
        assert!(validate_client_request_id(&"x".repeat(128)).is_ok());
        assert_eq!(
            validate_client_request_id(&"x".repeat(129)),
            Err(GroupDmSpecInvalid::ClientRequestId)
        );
        for bad in [
            "req with space",
            "req:1",
            "req/1",
            "req.1",
            "요청1",
            "req\n1",
        ] {
            assert_eq!(
                validate_client_request_id(bad),
                Err(GroupDmSpecInvalid::ClientRequestId),
                "must refuse {bad:?}"
            );
        }
    }

    #[test]
    fn group_dm_name_trims_nfc_bounds_60_and_refuses_cc_cf() {
        // Trim + NFC of decomposed Hangul (가 = U+1100 U+1161).
        let nfd = "  \u{1100}\u{1161} 회의  ";
        assert_eq!(normalize_group_dm_name(nfd), Ok("가 회의".to_string()));
        // Exact 60 chars passes; 61 chars fails.
        assert_eq!(
            normalize_group_dm_name(&"가".repeat(60)),
            Ok("가".repeat(60))
        );
        assert_eq!(
            normalize_group_dm_name(&"가".repeat(61)),
            Err(GroupDmSpecInvalid::NameTooLong)
        );
        // Empty and whitespace-only fail.
        assert_eq!(
            normalize_group_dm_name(""),
            Err(GroupDmSpecInvalid::NameEmpty)
        );
        assert_eq!(
            normalize_group_dm_name("   \u{3000}  "),
            Err(GroupDmSpecInvalid::NameEmpty)
        );
        // Control (Cc) — including leading/trailing newline/tab — and Format (Cf) fail.
        for bad in [
            "a\nb",
            "\nhello",
            "hello\t",
            "a\u{0000}b",
            "a\u{200B}b", // ZWSP (Cf)
            "a\u{202E}b", // RLO bidi override (Cf)
            "\u{FEFF}hi", // BOM (Cf)
        ] {
            assert_eq!(
                normalize_group_dm_name(bad),
                Err(GroupDmSpecInvalid::NameForbiddenChars),
                "must refuse control/format char in {bad:?}"
            );
        }
    }

    #[test]
    fn group_dm_request_fingerprint_is_order_independent_and_body_sensitive() {
        let a = Uuid::from_u128(1);
        let b = Uuid::from_u128(2);
        let c = Uuid::from_u128(3);
        let fp1 = group_dm_request_fingerprint(&[a, b], Some("팀 회의"));
        let fp2 = group_dm_request_fingerprint(&[b, a], Some("팀 회의"));
        assert_eq!(fp1, fp2, "reordered recipients share a fingerprint");
        assert_eq!(fp1.len(), 64, "SHA-256 hex digest is 64 chars");

        assert_ne!(
            fp1,
            group_dm_request_fingerprint(&[a, c], Some("팀 회의")),
            "different recipients change the fingerprint"
        );
        assert_ne!(
            fp1,
            group_dm_request_fingerprint(&[a, b], Some("다른 회의")),
            "different name changes the fingerprint"
        );
        assert_ne!(
            fp1,
            group_dm_request_fingerprint(&[a, b], None),
            "present vs absent name changes the fingerprint"
        );
    }

    #[test]
    fn group_dm_creation_caps_defaults_and_zero_fallback_are_fail_closed() {
        let defaults = GroupDmCreationCaps::default();
        assert_eq!(defaults.max_per_hour, 20);
        assert_eq!(defaults.max_per_day, 60);
        assert_eq!(defaults.max_pair_per_day, 5);
        assert_eq!(defaults.max_pending_admission_rooms, 3);

        let zeroed = GroupDmCreationCaps {
            max_per_hour: 0,
            max_per_day: 0,
            max_pair_per_day: 0,
            max_pending_admission_rooms: 0,
        };
        assert_eq!(
            zeroed.effective(),
            defaults,
            "zero caps must fall back to ADR-0221 defaults rather than unbounding creation"
        );

        let custom = GroupDmCreationCaps {
            max_per_hour: 4,
            max_per_day: 12,
            max_pair_per_day: 2,
            max_pending_admission_rooms: 1,
        };
        assert_eq!(custom.effective(), custom);
    }

    #[test]
    fn group_dm_creator_lock_key_namespaces_workspace_and_creator() {
        let ws_a = Uuid::from_u128(1);
        let ws_b = Uuid::from_u128(2);
        let alice = Uuid::from_u128(10);
        let bob = Uuid::from_u128(11);
        assert_ne!(
            group_dm_creator_lock_key(ws_a, alice),
            group_dm_creator_lock_key(ws_b, alice),
            "different workspaces must not share a creator advisory lock"
        );
        assert_ne!(
            group_dm_creator_lock_key(ws_a, alice),
            group_dm_creator_lock_key(ws_a, bob),
            "different creators must not serialize against each other"
        );
    }

    #[test]
    fn group_dm_cap_picker_prefers_longer_retry_after_and_audit_surfaces_are_distinct() {
        let hourly = GroupDmCapExceeded {
            kind: GroupDmCapKind::DbHourly,
            limit: 20,
            window_seconds: GROUP_DM_HOURLY_WINDOW_SECS,
            retry_after_seconds: 1200,
        };
        let daily = GroupDmCapExceeded {
            kind: GroupDmCapKind::DbDaily,
            limit: 60,
            window_seconds: GROUP_DM_DAILY_WINDOW_SECS,
            retry_after_seconds: 40_000,
        };
        assert_eq!(
            pick_stricter_group_dm_cap(Some(hourly), Some(daily)),
            Some(daily)
        );
        assert_eq!(
            pick_stricter_group_dm_cap(Some(daily), Some(hourly)),
            Some(daily)
        );
        assert_eq!(pick_stricter_group_dm_cap(Some(hourly), None), Some(hourly));
        assert_eq!(pick_stricter_group_dm_cap(None, Some(daily)), Some(daily));
        assert_eq!(pick_stricter_group_dm_cap(None, None), None);

        let surfaces: BTreeSet<&str> = [
            GroupDmCapKind::CreatorHourly,
            GroupDmCapKind::CreatorDaily,
            GroupDmCapKind::DbHourly,
            GroupDmCapKind::DbDaily,
            GroupDmCapKind::PairDaily,
            GroupDmCapKind::PendingAdmissionRooms,
        ]
        .into_iter()
        .map(GroupDmCapKind::audit_surface)
        .collect();
        assert_eq!(
            surfaces.len(),
            6,
            "every group DM cap kind must emit a distinct rate_limit.exceeded surface"
        );
    }

    #[test]
    fn dm_silent_outcome_system_kinds_match_adr0221_d12_contract() {
        let kinds: BTreeSet<&str> = GROUP_DM_SILENT_SYSTEM_KINDS.iter().copied().collect();
        assert_eq!(
            kinds,
            BTreeSet::from(["group_created", "member_left", "renamed", "agent_invited"]),
            "GROUP_DM_SILENT_SYSTEM_KINDS must contain exactly the four ADR-0221 D12 lifecycle kinds"
        );
        assert_eq!(kinds.len(), GROUP_DM_SILENT_SYSTEM_KINDS.len());

        assert_eq!(DM_SYSTEM_KIND_AGENT_MEMBERSHIP, "dm_agent_membership");
        let events: BTreeSet<&str> = DM_AGENT_MEMBERSHIP_SILENT_EVENTS.iter().copied().collect();
        assert_eq!(
            events,
            BTreeSet::from(["joined", "removed", "answer_mode", "speaker"]),
            "DM_AGENT_MEMBERSHIP_SILENT_EVENTS must contain exactly the four ADR-0217 outcome events"
        );
        assert_eq!(events.len(), DM_AGENT_MEMBERSHIP_SILENT_EVENTS.len());
    }

    /// #6585 Acceptance #2: `LIST_DIRECT_MESSAGES_SQL`'s WHERE hide predicate
    /// must gate `dm_is_group(c)` inside a `CASE WHEN` whose cheap
    /// `COALESCE(cs.last_readable_seq, 0) = 0` check runs first.
    #[test]
    fn dm_list_guard_checks_readable_seq_before_dm_is_group() {
        let where_pos = LIST_DIRECT_MESSAGES_SQL
            .find("WHERE c.workspace_id = $1")
            .expect("LIST_DIRECT_MESSAGES_SQL must have outer WHERE clause");
        let where_clause = &LIST_DIRECT_MESSAGES_SQL[where_pos..];
        let case_pos = where_clause
            .find("AND CASE")
            .expect("LIST_DIRECT_MESSAGES_SQL WHERE must guard dm_is_group(c) with CASE WHEN");
        let guard = &where_clause[case_pos..];
        let readable_pos = guard
            .find("WHEN COALESCE(cs.last_readable_seq, 0) = 0")
            .expect("CASE WHEN must check last_readable_seq = 0 first");
        let kind_pos = guard
            .find("AND c.kind = 'dm'")
            .expect("CASE WHEN must narrow to c.kind = 'dm'");
        let creator_pos = guard
            .find("AND c.created_by IS DISTINCT FROM $2")
            .expect("CASE WHEN must exclude creator before calling dm_is_group(c)");
        let then_pos = guard
            .find("THEN NOT dm_is_group(c)")
            .expect("dm_is_group(c) must sit in the THEN branch");
        let else_pos = guard
            .find("ELSE TRUE")
            .expect("CASE must fall through to ELSE TRUE");
        assert!(readable_pos < kind_pos);
        assert!(kind_pos < creator_pos);
        assert!(creator_pos < then_pos);
        assert!(then_pos < else_pos);
        assert_eq!(
            where_clause.matches("dm_is_group").count(),
            1,
            "dm_is_group must not appear outside the guarded THEN branch in WHERE"
        );
    }

    #[test]
    fn group_dm_member_left_body_matches_adr_0221_copy() {
        assert_eq!(group_dm_member_left_body("민수"), "민수님이 나갔어요");
        assert_eq!(group_dm_member_left_body("Alice"), "Alice님이 나갔어요");
    }
}
