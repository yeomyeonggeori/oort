//! Read state — the per-(channel, member) read cursor, unread arithmetic, and
//! the mention ledger that feeds it (ADR-0109, B1.2).
//!
//! Ports Swift `ReadStateRoutes.swift` (:22-215) and `ReadStateMentions.swift`
//! (:18-150).
//!
//! ## The cursor is a `seq`, never a clock
//!
//! `read_state.last_read_seq` is a `message.seq` — the same gapless per-channel
//! counter [`crate::message`] hands out — and unread is the *arithmetic*
//! `latest_seq - last_read_seq`. That is the whole design:
//!
//! * `seq` is dense and monotone per channel, so a subtraction is an exact
//!   count. A timestamp cursor cannot count anything without a second query, and
//!   would miscount whenever two messages share a millisecond.
//! * Clocks move backwards (NTP, DST, a client's wall clock). A cursor that
//!   moved backwards would resurrect read messages as unread.
//! * The cursor is clamped to `[current, latest]` and merged with `GREATEST`,
//!   so a stale client cannot rewind a cursor another device already advanced.
//!
//! `d2_b12_2_read_cursor_is_seq_based` in the conformance suite is the red test
//! for exactly this: swap the cursor for a clock and it fails.
//!
//! ## Mentions
//!
//! [`record_mentions_in_tx`] runs in the **same transaction as the message
//! insert** (Swift `MessageRoutes.swift:187`), writing the parsed member ids to
//! the server-owned `message.props.mention_member_ids` and bumping
//! `read_state.mention_count` for each recipient whose cursor is behind the new
//! message. Storing ids (not handles) is what keeps a past mention correct after
//! someone renames themselves.
//!
//! That number knows nothing of who keeps away from whom (ADR-0241 D6, #8175): the lines of whoever this
//! member blocked are left out when it is **read** (`heard_mentions_sql`), as the inbox leaves out their rows.
//! So a block and taking it back write nothing here, a line that was on its way meanwhile is counted right
//! either way, and sending asks nothing about it.
//!
//! ADR-0148 routes **quotes** through this same pass rather than adding a
//! notification kind beside it: the quoted message's author is appended to the
//! same recipient set an `@handle` produces, so every downstream consumer
//! (badge recount, push judgment) keeps working without being told that
//! quoting exists. See [`record_mentions_in_tx`].
//!
//! **Uppercase is a wire contract, not a style choice.** Swift writes
//! `UUID.uuidString`, which Foundation renders uppercase, into
//! `props.mention_member_ids`, and its recount matches with the same uppercase
//! rendering. Rust's `Uuid::to_string()` is lowercase, so every id this module
//! puts in — or looks for in — that array is explicitly uppercased. Get this
//! wrong and the two servers each count only their own mentions on rows the
//! other wrote (see [`mention_id_token`]).

use chrono::Utc;
use momo_db::DbError;
use momo_outbox::{emit_outbox, OutboxKind};
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// The server-owned `message.props` key holding the save-time mention decision.
/// A client may never supply it (the route strips it before persisting).
pub const MENTION_PROPS_KEY: &str = "mention_member_ids";

/// One channel's read state for one member (Swift `ReadStateDTO`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadState {
    pub channel_id: Uuid,
    pub last_read_seq: i64,
    /// The channel's current head (`channel_seq.last_seq`).
    pub latest_seq: i64,
    pub unread_count: i64,
    pub mention_count: i32,
    /// ADR-0178 D2 mark-unread signal: "unread from this seq onward", or
    /// `None` when the member has left no mark.
    ///
    /// Deliberately **raw**. The server does not fold this into
    /// `unread_count`, and no consumer here composes it with the cursor: D3
    /// puts the composition `min(mark, last_read + 1)` in exactly one
    /// `momo-core` function so that badge, divider, pill and ⌥↑↓ navigation
    /// cannot drift apart by each doing their own arithmetic.
    pub marked_unread_before_seq: Option<i64>,
}

/// One row of `GET read-state`: the member's [`ReadState`] plus what ADR-0177 증보 D8 adds so the
/// client can decide whether a DM shows (#4227).
///
/// A separate type, not two more fields on [`ReadState`], on purpose: `ReadState` is also the
/// `PUT read-state` result and the realtime `read_state` frame, and ADR-0177 D10 forbids a closure
/// event — a frame that carried `closed_at_seq` would be a closure event by the back door, and a PUT
/// response without it would read as "not closed". Only the list projection says these two things.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadStateProjection {
    pub state: ReadState,
    /// `channel_seq.last_readable_seq` (D9): the newest seq worth reading — tool calls, system lines
    /// and work-session cards do not count. `0` when nothing readable has been sent. The head the
    /// client compares the watermark against; `state.latest_seq` still counts everything.
    pub latest_readable_seq: i64,
    /// The **requester's own** `dm_closure.closed_at_seq` (D6/D8), or `None` when this member has not
    /// closed the channel (and for every non-DM channel). The join that fills it carries
    /// `member_id = <requester>`; another member's closure is never visible here.
    pub closed_at_seq: Option<i64>,
    /// ADR-0124 증보 4 (#5667): the unread replies in the threads the requester **follows** in this
    /// channel — the sum of the thread summary's `unread_reply_count` over those threads
    /// ([`crate::thread_follow::followed_unread_by_channel_in_tx`]). `0` when they follow nothing here
    /// or have read it all. Like the two fields above, only the list projection says it.
    pub followed_unread_reply_count: i64,
    /// ADR-0177 증보 D18 (#5822): the **requester's own** `membership.history_from_seq` — "I read this
    /// channel from this seq on" after leaving a 1:1 — or `None` (full history). Read off the
    /// requester's own membership row, which is the row this projection is built from, so another
    /// member's floor can never ride it. Like the closure watermark, only the list projection says
    /// it (no frame, no PUT response).
    pub history_from_seq: Option<i64>,
}

/// Why a read-state advertisement was sent (ADR-0178 D4).
///
/// ## This enum exists because the seq alone cannot tell you
///
/// Before it, `PUT read-state` carried one integer, and three different events
/// produced byte-identical requests: the reader **opening** the channel, a
/// message **arriving** while it stayed open, and a client **flushing** a
/// coalesced cursor on its way out (including the phone's
/// `AppState != active` flush). D4 needs the first to clear a mark and the
/// other two to leave it alone, so the intent has to be *stated*, not inferred.
///
/// Every seq-derived guess was tried and each one breaks a red proof:
///
/// * *"clear when the cursor advanced"* — re-opening a channel whose head has
///   not moved does not advance, so the mark would survive an explicit read;
///   and a message arriving while the channel is open does advance, so the
///   mark would die on arrival.
/// * *"clear when the advertised seq is at or past the mark"* — D3's
///   composition only does work when `mark <= last_read_seq`, so *every* device
///   replaying its own cursor satisfies this. It clears the mark on exactly the
///   stale re-advertisement D4 exists to survive.
///
/// [`ReadIntent::Background`] is the [`Default`] on purpose: an older client
/// (or the retiring Swift server) that has never heard of this field sends
/// nothing, and a mark that lingers is something the reader can undo, while a
/// mark that vanishes silently is the multi-device bug the whole ADR is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ReadIntent {
    /// The interaction that *is* viewing the channel: opening it, switching to
    /// it, or pressing an explicit "mark read". Clears the mark (D4).
    ExplicitOpen,
    /// Everything else — auto-advance on arrival, coalesced flush on leave,
    /// app-background transitions, another device replaying its cursor. Never
    /// touches the mark.
    #[default]
    Background,
}

/// What a read-state write does to `marked_unread_before_seq`.
///
/// There is no `Clear` variant, and that is ADR-0178 D5 in the type system:
/// "해제는 별도 동사 없이 D4의 열람 경로가 수행" — the only way to drop a mark is
/// to actually read the channel. A caller cannot spell "unmark" directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MarkUnreadWrite {
    /// Leave the mark exactly as it is.
    #[default]
    Leave,
    /// Set the mark to this seq. Validated against the channel first: a seq
    /// that is in the future, or that never existed here, is rejected rather
    /// than stored (D5).
    Set(i64),
}

/// The three ways a read-state write can end.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadCursorOutcome {
    Updated(ReadCursorUpdate),
    /// Not a live member of the channel — Swift's 403. An authorization
    /// outcome, not a failure, so it must not roll the transaction back.
    NotAMember,
    /// [`MarkUnreadWrite::Set`] named a seq this channel has never handed out
    /// (or has not reached yet) — a 400. Returned **before any write**, so the
    /// rejected request leaves nothing behind.
    MarkSeqNotInChannel(i64),
}

/// Outcome of [`update_read_cursor_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadCursorUpdate {
    pub state: ReadState,
    /// `true` when this call moved the cursor forward. A mark-only write still
    /// emits a broadcast (`outbox_id` is Some) even when this is false — marking
    /// unread behind an already-advanced cursor is the normal case.
    pub advanced: bool,
    /// The `outbox.id` of the emitted read-state broadcast, or `None` when
    /// neither the cursor nor the mark changed.
    pub outbox_id: Option<i64>,
}

/// The cursor a write actually lands on: never behind where it already is,
/// never ahead of the channel (Swift `ReadStateRoutes.effectiveCursor`).
///
/// The `min(requested, latest)` half is what makes "the client sent a
/// timestamp" harmless-but-visible: the value is clamped to the head instead of
/// being stored as a seq from the future that would hide every later message.
pub fn effective_cursor(current: i64, requested: i64, latest: i64) -> i64 {
    current.max(requested.min(latest))
}

/// Unread = the seq distance to the head, floored at zero (Swift `unreadCount`).
pub fn unread_count(latest: i64, last_read: i64) -> i64 {
    (latest - last_read).max(0)
}

/// The per-member realtime channel a read-state update is published on
/// (Swift `ReadStateRoutes.personalChannel`). Uppercase to match Foundation's
/// `UUID.uuidString`, exactly like [`crate::message::cent_channel`].
pub fn read_state_channel(member_id: Uuid) -> String {
    format!("user:read-state#{}", member_id.to_string().to_uppercase())
}

/// How a member id appears inside `props.mention_member_ids` — Foundation's
/// uppercase `UUID.uuidString`. Both the writer and the recount use this, so the
/// two servers agree on rows either of them wrote.
pub fn mention_id_token(member_id: Uuid) -> String {
    member_id.to_string().to_uppercase()
}

/// Build the `outbox.payload` for a read-state update, matching Swift
/// `ReadStateRoutes.broadcastPayload` (:233-263). No `version` key — a read
/// cursor is not an ordered channel event; its idempotency key carries the seq.
pub fn build_read_state_payload(
    workspace_id: Uuid,
    member_id: Uuid,
    state: &ReadState,
    timestamp_ms: i64,
) -> Value {
    let channel = read_state_channel(member_id);
    let channel_id = state.channel_id.to_string().to_uppercase();
    let data = json!({
        "type": "read_state",
        "v": 1,
        "ts": timestamp_ms,
        "payload": {
            "workspace_id": workspace_id.to_string().to_uppercase(),
            "member_id": member_id.to_string().to_uppercase(),
            "channel_id": channel_id,
            "last_read_seq": state.last_read_seq,
            "latest_seq": state.latest_seq,
            "unread_count": state.unread_count,
            "mention_count": state.mention_count,
            // ADR-0178: the realtime projection carries the same fields the GET
            // projection does. Omitting the mark here would let a second device
            // apply a read-state frame that silently un-marks the channel on
            // that surface until the next full fetch disagreed with it.
            "marked_unread_before_seq": state.marked_unread_before_seq,
        },
    });
    let envelope = BroadcastPayload {
        channel: channel.clone(),
        data,
        version: None,
        // The mark is part of the key because a mark can change while the
        // cursor does not (marking unread behind an already-advanced cursor is
        // the *normal* case). Keyed on the seq alone, that frame would collide
        // with the previous one and be deduped away.
        idempotency_key: Some(format!(
            "{channel}:{channel_id}:{}:{}",
            state.last_read_seq,
            match state.marked_unread_before_seq {
                Some(seq) => seq.to_string(),
                None => "-".to_string(),
            }
        )),
    };
    serde_json::to_value(envelope).expect("read-state payload serializes")
}

fn decode_read_state(row: &sqlx::postgres::PgRow) -> Result<ReadState, sqlx::Error> {
    Ok(ReadState {
        channel_id: row.try_get("channel_id")?,
        last_read_seq: row.try_get("last_read_seq")?,
        latest_seq: row.try_get("latest_seq")?,
        unread_count: row.try_get("unread_count")?,
        mention_count: row.try_get("mention_count")?,
        marked_unread_before_seq: row.try_get("marked_unread_before_seq")?,
    })
}

/// Every channel the member is in, with its cursor, head, unread and mention
/// counts (Swift `ReadStateRoutes.list`, :35-62).
///
/// A channel with no `read_state` row reads as cursor 0 — i.e. everything
/// unread — rather than being omitted, so a client's first sync is complete.
///
/// This is the cursor-only view; the route serves [`list_read_state_projection`], which adds the
/// two ADR-0177 D8 fields on top of exactly these rows.
pub async fn list_read_state(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<ReadState>, DbError> {
    Ok(list_read_state_projection(conn, workspace_id, member_id)
        .await?
        .into_iter()
        .map(|row| row.state)
        .collect())
}

/// The mention count of the `read_state` row `rs` as its member hears it: without the lines of whoever they blocked
/// (ADR-0241 D6, #8175). Only a row that has a count, of a member who blocked somebody, is counted from its messages. The
/// first branch also keeps a channel without a row (`rs` is a `LEFT JOIN`) from the question, which refuses a NULL.
macro_rules! heard_mentions_sql {
    () => {
        "CASE WHEN COALESCE(rs.mention_count, 0) = 0 THEN 0 \
              WHEN (SELECT momo_block_private.has_blocks(rs.workspace_id, rs.member_id)) \
              THEN (SELECT count(*)::int FROM message m \
                     WHERE m.channel_id = rs.channel_id AND m.seq > rs.last_read_seq AND m.deleted_at IS NULL \
                       AND jsonb_typeof(m.props->'mention_member_ids') = 'array' \
                       AND jsonb_exists(m.props->'mention_member_ids', upper(rs.member_id::text)) \
                       AND NOT EXISTS (SELECT 1 FROM momo_block_private.blocked_among( \
                                         rs.workspace_id, ARRAY[rs.member_id], ARRAY[m.id]))) \
              ELSE rs.mention_count END"
    };
}

/// The `list_read_state_projection` query.
///
/// A `CASE WHEN` gates `dm_is_group(c)` behind the cheap column checks
/// (`COALESCE(cs.last_readable_seq, 0) = 0`, `c.kind = 'dm'`,
/// `c.created_by IS DISTINCT FROM $2`): PostgreSQL guarantees `CASE` does not
/// evaluate `THEN` when `WHEN` is false, so active rooms and non-DM channels
/// never invoke `dm_is_group(c)` (#6585).
const LIST_READ_STATE_PROJECTION_SQL: &str = concat!(
    "SELECT c.id AS channel_id, \
                COALESCE(rs.last_read_seq, 0)::bigint AS last_read_seq, \
                COALESCE(cs.last_seq, 0)::bigint AS latest_seq, \
                GREATEST(COALESCE(cs.last_seq, 0) - COALESCE(rs.last_read_seq, 0), 0)::bigint \
                  AS unread_count, \
                ",
    heard_mentions_sql!(),
    " AS mention_count, \
                rs.marked_unread_before_seq, \
                COALESCE(cs.last_readable_seq, 0)::bigint AS latest_readable_seq, \
                dc.closed_at_seq, \
                ms.history_from_seq \
           FROM membership ms \
           JOIN channel c \
             ON c.id = ms.channel_id \
            AND c.workspace_id = $1 \
            AND c.archived_at IS NULL \
           JOIN channel_seq cs \
             ON cs.channel_id = c.id \
            AND cs.workspace_id = $1 \
           LEFT JOIN read_state rs \
             ON rs.channel_id = c.id \
            AND rs.member_id = $2 \
            AND rs.workspace_id = $1 \
           LEFT JOIN dm_closure dc \
             ON dc.channel_id = c.id \
            AND dc.member_id = $2 \
            AND dc.workspace_id = $1 \
          WHERE ms.member_id = $2 \
            AND ms.left_at IS NULL \
            AND CASE \
              WHEN COALESCE(cs.last_readable_seq, 0) = 0 \
               AND c.kind = 'dm' \
               AND c.created_by IS DISTINCT FROM $2 \
              THEN NOT dm_is_group(c) \
              ELSE TRUE \
            END \
          ORDER BY ms.joined_at, c.id"
);

/// [`list_read_state`] plus `latest_readable_seq` and the requester's own `closed_at_seq`
/// (ADR-0177 증보 D8, #4227).
///
/// The `dm_closure` join is a `LEFT JOIN` on (workspace, channel, member = the requester). RLS
/// only separates workspaces, so that member predicate is the whole of the member boundary: without
/// it one member's closure would ride another member's rows (and a second closer would duplicate the
/// row). `dm_closure`'s primary key `(member_id, channel_id)` makes the join at most one row.
///
/// ADR-0124 증보 4 (#5667) adds `followed_unread_reply_count` from a **second statement** that owns
/// the `thread_follow` side ([`crate::thread_follow::followed_unread_by_channel_in_tx`]), so the
/// statement above — and every value it returns — stays exactly as it was. Only channels that have a
/// line here get a number: a channel the member left, or that is archived, counts nowhere.
pub async fn list_read_state_projection(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<ReadStateProjection>, DbError> {
    let rows = sqlx::query(LIST_READ_STATE_PROJECTION_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_all(&mut *conn)
        .await?;
    let followed_unread =
        crate::thread_follow::followed_unread_by_channel_in_tx(&mut *conn, workspace_id, member_id)
            .await?;
    rows.iter()
        .map(|row| {
            let state = decode_read_state(row)?;
            let followed_unread_reply_count =
                followed_unread.get(&state.channel_id).copied().unwrap_or(0);
            Ok(ReadStateProjection {
                state,
                latest_readable_seq: row.try_get("latest_readable_seq")?,
                closed_at_seq: row.try_get("closed_at_seq")?,
                followed_unread_reply_count,
                history_from_seq: row.try_get("history_from_seq")?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(DbError::from)
}

/// Advance the caller's read cursor in `channel_id` and re-derive its unread /
/// mention counts, emitting the read-state broadcast in the same transaction.
///
/// Returns `Ok(None)` when the caller is not a live member of the channel
/// (Swift's 403) — an authorization outcome, not a failure, so it must not roll
/// the transaction back.
///
/// This is the pre-ADR-0178 shape, kept because it is the *safe* one: it leaves
/// any mark-unread signal untouched ([`MarkUnreadWrite::Leave`]) and advertises
/// itself as [`ReadIntent::Background`]. Callers that actually know why the
/// cursor moved use [`update_read_cursor_with_intent_in_tx`].
pub async fn update_read_cursor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
    requested_last_read_seq: i64,
) -> Result<Option<ReadCursorUpdate>, DbError> {
    match update_read_cursor_with_intent_in_tx(
        conn,
        workspace_id,
        channel_id,
        member_id,
        requested_last_read_seq,
        MarkUnreadWrite::Leave,
        ReadIntent::Background,
    )
    .await?
    {
        ReadCursorOutcome::Updated(update) => Ok(Some(update)),
        ReadCursorOutcome::NotAMember => Ok(None),
        // Unreachable by construction: validation only runs for
        // `MarkUnreadWrite::Set`, which this wrapper never passes.
        ReadCursorOutcome::MarkSeqNotInChannel(seq) => {
            unreachable!("Leave cannot reject a mark seq ({seq})")
        }
    }
}

/// The full ADR-0178 read-state write: advance the cursor, optionally set the
/// mark-unread signal, and — only for an explicit open — clear it.
///
/// The membership row is taken `FOR UPDATE` first: it is the per-(member,
/// channel) serialization key that exists even before a `read_state` row does,
/// which is what stops two concurrent first-writes from both deciding they
/// advanced the cursor and emitting two broadcasts.
///
/// ## The three writes, and why they are independent
///
/// `last_read_seq` merges with `GREATEST` and never moves backwards (D1). The
/// mark is written by plain assignment and is *not* part of that merge — that
/// independence is the entire mechanism: a stale device replaying an old cursor
/// loses the `GREATEST` race, and because it carries no mark instruction and no
/// explicit-open intent, it also leaves the mark exactly where it was.
///
/// When a request both sets a mark and claims an explicit open, **the set
/// wins.** Setting a mark is a thing a person just did on purpose; clearing is
/// an inference drawn from their having opened the channel. The deliberate act
/// outranks the inference.
#[allow(clippy::too_many_arguments)]
pub async fn update_read_cursor_with_intent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
    requested_last_read_seq: i64,
    mark: MarkUnreadWrite,
    intent: ReadIntent,
) -> Result<ReadCursorOutcome, DbError> {
    let head_row = sqlx::query(
        "SELECT cs.last_seq \
           FROM membership ms \
           JOIN channel c \
             ON c.id = ms.channel_id \
            AND c.workspace_id = $1 \
            AND c.archived_at IS NULL \
           JOIN channel_seq cs \
             ON cs.channel_id = c.id \
            AND cs.workspace_id = $1 \
          WHERE ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
          LIMIT 1 \
          FOR UPDATE OF ms",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(head_row) = head_row else {
        return Ok(ReadCursorOutcome::NotAMember);
    };
    let latest_seq: i64 = head_row.try_get("last_seq").map_err(DbError::from)?;
    let bounded = effective_cursor(0, requested_last_read_seq, latest_seq);

    // D5 validation runs BEFORE the first write, so a rejected mark leaves the
    // cursor untouched too. One `EXISTS` covers both refusals the ADR names:
    // a future seq has no row yet, and a seq this channel never handed out has
    // no row at all. Soft-deleted messages still count — the seq was really
    // issued here, it is a real position in the ordering, and refusing it would
    // turn "someone deleted the message you marked from" into a 400 on a
    // boundary the reader legitimately chose.
    if let MarkUnreadWrite::Set(seq) = mark {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 FROM message \
                WHERE channel_id = $1 AND seq = $2 \
             )",
        )
        .bind(channel_id)
        .bind(seq)
        .fetch_one(&mut *conn)
        .await?;
        if !exists {
            return Ok(ReadCursorOutcome::MarkSeqNotInChannel(seq));
        }
    }

    let previous = sqlx::query(
        "SELECT last_read_seq, marked_unread_before_seq FROM read_state \
          WHERE channel_id = $1 AND member_id = $2 \
          FOR UPDATE",
    )
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let (previous_seq, previous_mark): (i64, Option<i64>) = match previous {
        Some(row) => (
            row.try_get("last_read_seq").map_err(DbError::from)?,
            row.try_get("marked_unread_before_seq")
                .map_err(DbError::from)?,
        ),
        None => (0, None),
    };

    // What this write means for the mark. Note the third arm: `Leave` +
    // `Background` is the overwhelmingly common request and it must be a no-op
    // on this column no matter what seq it carries.
    let next_mark: Option<i64> = match (mark, intent) {
        (MarkUnreadWrite::Set(seq), _) => Some(seq),
        (MarkUnreadWrite::Leave, ReadIntent::ExplicitOpen) => None,
        (MarkUnreadWrite::Leave, ReadIntent::Background) => previous_mark,
    };

    let effective_seq: i64 = sqlx::query_scalar(
        "INSERT INTO read_state \
           (workspace_id, channel_id, member_id, last_read_seq, \
            last_read_at, mention_count, updated_at, marked_unread_before_seq) \
         VALUES ($1, $2, $3, $4, now(), 0, now(), $5) \
         ON CONFLICT (channel_id, member_id) DO UPDATE \
            SET last_read_seq = GREATEST(read_state.last_read_seq, EXCLUDED.last_read_seq), \
                last_read_at = CASE \
                  WHEN EXCLUDED.last_read_seq > read_state.last_read_seq THEN now() \
                  ELSE read_state.last_read_at END, \
                updated_at = CASE \
                  WHEN EXCLUDED.last_read_seq > read_state.last_read_seq \
                    OR EXCLUDED.marked_unread_before_seq IS DISTINCT FROM \
                       read_state.marked_unread_before_seq THEN now() \
                  ELSE read_state.updated_at END, \
                marked_unread_before_seq = EXCLUDED.marked_unread_before_seq \
         RETURNING last_read_seq",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .bind(bounded)
    .bind(next_mark)
    .fetch_one(&mut *conn)
    .await?;

    // Re-derive rather than decrement: the count is "mentions still ahead of my
    // cursor", so recomputing it from the messages themselves cannot drift the
    // way a running total can. `jsonb_exists(x, y)` is the function spelling of
    // the `x ? y` operator Swift uses — identical semantics, no `?` in a string
    // that also carries bind placeholders.
    let mention_count =
        recount_mentions_in_tx(&mut *conn, workspace_id, channel_id, member_id).await?;

    let state = ReadState {
        channel_id,
        last_read_seq: effective_seq,
        latest_seq,
        unread_count: unread_count(latest_seq, effective_seq),
        mention_count,
        marked_unread_before_seq: next_mark,
    };

    let advanced = effective_seq > previous_seq;
    // A mark change is worth publishing even when the cursor stood still: it is
    // precisely the case where another device is showing a stale surface.
    let mark_changed = next_mark != previous_mark;
    let outbox_id = if advanced || mark_changed {
        let payload = build_read_state_payload(
            workspace_id,
            member_id,
            &state,
            Utc::now().timestamp_millis(),
        );
        Some(
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::Broadcast,
                "publish",
                &payload,
                Some(member_id),
            )
            .await?,
        )
    } else {
        None
    };

    // ADR-0109 D6 (#7494): when the cursor actually advanced (reducing unread_count), enqueue a
    // silent badge-only push on the existing `push_system` feed if and only if this human member
    // holds at least one live iOS push token. Desktop-only users, agents, mark-only edits and
    // no-op/rewind requests write zero extra outbox rows.
    if advanced {
        let has_ios_token: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 \
                 FROM push_token t \
                 JOIN device d \
                   ON d.id = t.device_id \
                  AND d.workspace_id = $1 \
                  AND d.platform = 'ios' \
                 JOIN member mem \
                   ON mem.id = t.member_id \
                  AND mem.workspace_id = $1 \
                  AND mem.status = 'active' \
                  AND mem.deleted_at IS NULL \
                  AND mem.kind = 'human' \
                WHERE t.workspace_id = $1 \
                  AND t.member_id = $2 \
                  AND t.invalidated_at IS NULL \
             )",
        )
        .bind(workspace_id)
        .bind(member_id)
        .fetch_one(&mut *conn)
        .await?;
        if has_ios_token {
            let ref_id = Uuid::new_v4();
            let collapse_id = format!("b:{}", ref_id.hyphenated());
            momo_outbox::emit_push_system(
                &mut *conn,
                workspace_id,
                momo_outbox::PushSystemReason::BadgeSync,
                member_id,
                None,
                ref_id,
                &collapse_id,
            )
            .await?;
        }
    }

    Ok(ReadCursorOutcome::Updated(ReadCursorUpdate {
        state,
        advanced,
        outbox_id,
    }))
}

/// 부르기 수를 글에서 다시 세어 적어요. 적는 수는 차단을 모르고, 돌려주는 수는 이 사람이 차단한 쪽의 글을 뺀 것이에요(`heard_mentions_sql`).
async fn recount_mentions_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<i32, DbError> {
    Ok(sqlx::query_scalar(concat!(
        "UPDATE read_state rs SET mention_count = ( \
           SELECT count(*)::int \
             FROM message m \
            WHERE m.channel_id = $2 \
              AND m.seq > rs.last_read_seq \
              AND m.deleted_at IS NULL \
              AND jsonb_typeof(m.props->'mention_member_ids') = 'array' \
              AND jsonb_exists(m.props->'mention_member_ids', $4)) \
          WHERE rs.workspace_id = $1 AND rs.channel_id = $2 AND rs.member_id = $3 \
          RETURNING ",
        heard_mentions_sql!()
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .bind(mention_id_token(member_id))
    .fetch_one(&mut *conn)
    .await?)
}

/// Record the server's mention decision for a just-inserted message.
///
/// Returns the mentioned member ids (empty when the body mentions nobody). Two
/// writes, both in the caller's transaction:
///   1. `message.props.mention_member_ids` — ids, so a later rename cannot
///      un-mention someone;
///   2. `read_state.mention_count` +1 for each recipient whose cursor is still
///      behind this message (a member who has already read past it is not
///      notified about it).
///
/// 이 글의 쪽을 차단한 사람의 수도 올려요. 빼는 것은 그 사람이 수를 읽을 때예요(ADR-0241 D6, `heard_mentions_sql`). 글에 적는 번호와
/// 돌려주는 목록에서도 안 빼요. 빼면 부른 사람에게 차단이 드러나요.
///
/// Candidates are the channel's live members **except the author** — Swift's
/// `m.id <> author` — so nobody can raise their own badge.
///
/// ## Quoting is naming (ADR-0148 규칙 5)
///
/// `reply_to_id` widens the recipient set by exactly one member: the quoted
/// message's author. It does **not** open a second ledger, a second props key
/// or a second push reason — the quoted author lands in the very same
/// `mention_member_ids` array, so `momo_push::judge_targets` reports `mention`
/// and `update_read_cursor_in_tx` clears the badge without either of them
/// learning that quotes exist. That is the whole point of routing it here: a
/// notification kind is a thing every consumer must be taught, and this one
/// needed teaching nowhere.
///
/// The quoted author still has to clear the same three bars an `@handle`
/// recipient does — an active member, still in the channel, and not the author
/// — because they are read from the same candidate query. Quoting yourself
/// therefore notifies nobody, exactly like mentioning yourself.
#[allow(clippy::too_many_arguments)]
pub async fn record_mentions_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    message_seq: i64,
    author_member_id: Uuid,
    body: Option<&str>,
    reply_to_id: Option<Uuid>,
) -> Result<Vec<Uuid>, DbError> {
    record_call_in_tx(
        &crate::called::room::Call::Original,
        conn,
        workspace_id,
        channel_id,
        message_id,
        message_seq,
        author_member_id,
        body,
        reply_to_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_call_in_tx(
    call: &crate::called::room::Call,
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    message_seq: i64,
    author_member_id: Uuid,
    body: Option<&str>,
    reply_to_id: Option<Uuid>,
) -> Result<Vec<Uuid>, DbError> {
    let called = match call {
        crate::called::room::Call::Name(id) => Some(*id),
        _ => None,
    };
    let body = body.filter(|text| !text.is_empty());

    // Resolved before the candidate scan so the loop below stays a single pass.
    // The channel predicate is 규칙 2 restated: a target outside this channel
    // (or outside this tenant, which RLS already hid) names nobody.
    let quoted_author: Option<Uuid> = match reply_to_id {
        Some(reply_to_id) => {
            sqlx::query_scalar(
                "SELECT author_member_id FROM message \
              WHERE id = $1 AND channel_id = $2 \
              LIMIT 1",
            )
            .bind(reply_to_id)
            .bind(channel_id)
            .fetch_optional(&mut *conn)
            .await?
        }
        None => None,
    };

    // A quote with an empty body still names someone, so the early exit tests
    // both inputs rather than the body alone.
    if body.is_none() && quoted_author.is_none() && called.is_none() {
        return Ok(Vec::new());
    }

    // `aliases` (ADR-0201 증보 v2 H2-6): the member's live aliases, minus any a
    // real member's handle has since taken (the real member wins at read time
    // too, H2-4).
    let rows = sqlx::query(
        "SELECT m.id, m.handle, m.display_name, \
                COALESCE((SELECT array_agg(a.alias_norm ORDER BY a.alias_norm) \
                            FROM member_handle_alias a \
                           WHERE a.workspace_id = m.workspace_id AND a.member_id = m.id \
                             AND NOT EXISTS (SELECT 1 FROM member o \
                                              WHERE o.workspace_id = a.workspace_id \
                                                AND o.id <> a.member_id \
                                                AND o.deleted_at IS NULL \
                                                AND lower(o.handle) = a.alias_norm)), \
                         '{}'::text[]) AS aliases \
           FROM membership ms \
           JOIN member m \
             ON m.id = ms.member_id \
            AND m.workspace_id = $1 \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          WHERE ms.channel_id = $2 \
            AND ms.left_at IS NULL \
            AND m.id <> $3 \
          ORDER BY m.id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(author_member_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut recipients: Vec<Uuid> = Vec::new();
    for row in &rows {
        let id: Uuid = row.try_get("id").map_err(DbError::from)?;
        let handle: String = row.try_get("handle").map_err(DbError::from)?;
        let display_name: String = row.try_get("display_name").map_err(DbError::from)?;
        let aliases: Vec<String> = row.try_get("aliases").map_err(DbError::from)?;
        let named_in_body = body.is_some_and(|body| {
            contains_mention_with_aliases(body, &handle, &display_name, id, &aliases)
        });
        // `||` rather than a second pass: a message that both quotes someone and
        // `@`s them names them once. The list feeds a jsonb array the recount
        // asks membership questions of, and a duplicate id there would let one
        // utterance raise two badges.
        if called == Some(id) || named_in_body || quoted_author == Some(id) {
            recipients.push(id);
        }
    }
    if recipients.is_empty() {
        return Ok(Vec::new());
    }

    let tokens: Vec<String> = recipients.iter().copied().map(mention_id_token).collect();
    sqlx::query(
        "UPDATE message \
            SET props = jsonb_set(COALESCE(props, '{}'::jsonb), '{mention_member_ids}', \
                                  to_jsonb($1::text[]), true) \
          WHERE id = $2 AND workspace_id = $3 AND channel_id = $4",
    )
    .bind(&tokens)
    .bind(message_id)
    .bind(workspace_id)
    .bind(channel_id)
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "INSERT INTO read_state \
           (workspace_id, channel_id, member_id, last_read_seq, \
            last_read_at, mention_count, updated_at) \
         SELECT $1, $2, mentioned.member_id, 0, now(), 1, now() \
           FROM unnest($3::uuid[]) AS mentioned(member_id) \
         ON CONFLICT (channel_id, member_id) DO UPDATE \
            SET mention_count = read_state.mention_count \
                  + CASE WHEN read_state.last_read_seq < $4 THEN 1 ELSE 0 END, \
                updated_at = CASE \
                  WHEN read_state.last_read_seq < $4 THEN now() \
                  ELSE read_state.updated_at END",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(&recipients)
    .bind(message_seq)
    .execute(&mut *conn)
    .await?;

    Ok(recipients)
}

/// Whether `text` mentions the member (Swift `ReadStateMentions.containsMention`).
///
/// Three spellings, in Swift's order: `@handle` / `<@handle>` (case-insensitive,
/// because handles are), `@Display Name` / `<@Display Name>` (case-**sensitive**,
/// because display names are free text where case carries meaning), and the raw
/// id `<@uuid>` / `@uuid` (case-insensitive).
///
/// A match must end on a boundary, so `@bob` does not fire on `@bobby`. Only the
/// trailing side is checked — matching Swift — which is what lets `hey@bob` and
/// `(@bob)` both count.
pub fn contains_mention(text: &str, handle: &str, display_name: &str, member_id: Uuid) -> bool {
    contains_mention_with_aliases(text, handle, display_name, member_id, &[])
}

/// [`contains_mention`] plus the member's **aliases** (ADR-0201 증보 v2 H2-6,
/// `member_handle_alias`): `@alias` / `<@alias>` under the handle's own rules —
/// case-insensitive, same trailing boundary. This is the one parser; the alias
/// list is just more spellings of the same member, and what is stored as the
/// mention is still the member id.
///
/// The boundary rule is what keeps an alias from firing inside a longer name:
/// `@oort-helper` does not mention `oort` (`-` is not a boundary), and
/// `@오르트야` does not mention `오르트` (a hangul syllable is alphanumeric).
pub fn contains_mention_with_aliases(
    text: &str,
    handle: &str,
    display_name: &str,
    member_id: Uuid,
    aliases: &[String],
) -> bool {
    for alias in aliases {
        let alias = alias.trim();
        if !alias.is_empty()
            && (contains_mention_token(text, &format!("@{alias}"), true)
                || contains_mention_token(text, &format!("<@{alias}>"), true))
        {
            return true;
        }
    }
    let trimmed_handle = handle.trim();
    let trimmed_name = display_name.trim();
    let id = member_id.to_string().to_lowercase();

    if !trimmed_handle.is_empty()
        && (contains_mention_token(text, &format!("@{trimmed_handle}"), true)
            || contains_mention_token(text, &format!("<@{trimmed_handle}>"), true))
    {
        return true;
    }
    if !trimmed_name.is_empty()
        && (contains_mention_token(text, &format!("@{trimmed_name}"), false)
            || contains_mention_token(text, &format!("<@{trimmed_name}>"), false))
    {
        return true;
    }
    contains_mention_token(text, &format!("<@{id}>"), true)
        || contains_mention_token(text, &format!("@{id}"), true)
}

fn contains_mention_token(text: &str, marker: &str, case_insensitive: bool) -> bool {
    let haystack = if case_insensitive {
        text.to_lowercase()
    } else {
        text.to_string()
    };
    let needle = if case_insensitive {
        marker.to_lowercase()
    } else {
        marker.to_string()
    };
    if needle.is_empty() {
        return false;
    }

    let mut search_start = 0usize;
    while let Some(offset) = haystack[search_start..].find(&needle) {
        let end = search_start + offset + needle.len();
        match haystack[end..].chars().next() {
            None => return true,
            Some(next) if is_mention_boundary(next) => return true,
            Some(_) => search_start = end,
        }
    }
    false
}

/// Whom a message speaks to besides `listener`, an agent (ADR-0245 CQ8, #8097).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SpeaksToAnother {
    /// It calls somebody else with an `@`.
    pub calls: bool,
    /// It quotes somebody else's message.
    pub quotes: bool,
    /// It calls the listener — also as [`contains_mention`] does not read it, 「@이름아」.
    pub calls_listener: bool,
}

impl SpeaksToAnother {
    /// Somebody else is called or quoted, whoever else is.
    pub fn at_all(self) -> bool {
        self.calls || self.quotes
    }
}

/// Does `message_id` call, or quote, somebody who is neither its author nor `listener`?
///
/// Not `props.mention_member_ids`: that list is whom to **notify**, so it holds live members of the room and
/// nobody else. Whom a line is said to does not depend on who will hear it. Here the names are the
/// workspace's — people and agents, in the room or not, suspended or not — and they are read as a person
/// writes them (`calls_one_of`).
pub async fn speaks_to_another_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    listener: Uuid,
) -> Result<SpeaksToAnother, DbError> {
    let found: Option<(Option<String>, Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT m.body, m.author_member_id, quoted.author_member_id \
           FROM message m \
           LEFT JOIN message quoted \
             ON quoted.workspace_id = m.workspace_id AND quoted.id = m.reply_to_id \
          WHERE m.workspace_id = $1 AND m.id = $2",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((body, author, quoted)) = found else {
        return Ok(SpeaksToAnother::default());
    };
    let mut found = SpeaksToAnother {
        quotes: quoted.is_some_and(|quoted| ![author, listener].contains(&quoted)),
        ..SpeaksToAnother::default()
    };
    let Some(body) = body.filter(|body| body.contains('@')) else {
        return Ok(found);
    };
    let roster = names_of_the_workspace_in_tx(conn, workspace_id).await?;
    let (mut listeners, mut authors, mut theirs) = (Vec::new(), Vec::new(), Vec::new());
    for (id, handle, display_name, aliases) in roster {
        let names = if id == listener {
            &mut listeners
        } else if id == author {
            &mut authors
        } else {
            &mut theirs
        };
        names.extend([id.to_string(), handle, display_name]);
        names.extend(aliases);
    }
    found.calls = calls_one_of(&body, &theirs, &[listeners.as_slice(), &authors].concat());
    found.calls_listener = calls_one_of(&body, &listeners, &[theirs, authors].concat());
    Ok(found)
}

/// The id, the handle, the display name and the aliases of everybody in the workspace.
async fn names_of_the_workspace_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<(Uuid, String, String, Vec<String>)>, DbError> {
    Ok(sqlx::query_as(
        "SELECT m.id, m.handle, m.display_name, \
                COALESCE((SELECT array_agg(a.alias_norm) FROM member_handle_alias a \
                           WHERE a.workspace_id = m.workspace_id AND a.member_id = m.id), \
                         '{}'::text[]) \
           FROM member m WHERE m.workspace_id = $1 AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?)
}

/// Whom of `listeners` (each with their names) does `text` call first with an `@`, words attached to the name or not:
/// 「@코메토야」 (#8097)?
///
/// The same reading as [`speaks_to_another_in_tx`]: where a longer name of somebody else in the workspace stands there,
/// that one was called. The workspace is asked for its names only when one of the listeners' follows an `@`.
pub async fn first_called_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    text: &str,
    listeners: &[(Uuid, Vec<String>)],
) -> Result<Option<Uuid>, DbError> {
    let ids: Vec<Uuid> = listeners.iter().map(|(id, _)| *id).collect();
    if first_called(text, listeners, &ids).is_none() {
        return Ok(None);
    }
    let everybody: Vec<(Uuid, Vec<String>)> = names_of_the_workspace_in_tx(conn, workspace_id)
        .await?
        .into_iter()
        .map(|(id, handle, display_name, mut names)| {
            names.extend([handle, display_name]);
            (id, names)
        })
        .collect();
    Ok(first_called(text, &everybody, &ids))
}

/// The first `@` in `text` that calls one of `listeners`. The longest of the names that fit was called; where a listener
/// shares it with somebody, the listener was, as [`calls_one_of`] has it.
fn first_called(text: &str, names: &[(Uuid, Vec<String>)], listeners: &[Uuid]) -> Option<Uuid> {
    let text = text.to_lowercase();
    let names: Vec<(Uuid, String)> = names
        .iter()
        .flat_map(|(id, names)| names.iter().map(|name| (*id, name.trim().to_lowercase())))
        .filter(|(_, name)| !name.is_empty())
        .collect();
    text.match_indices('@').find_map(|(at, _)| {
        names
            .iter()
            .filter(|(_, name)| starts_with_name(&text[at + 1..], name))
            .max_by_key(|(id, name)| (name.len(), listeners.contains(id)))
            .map(|(id, _)| *id)
            .filter(|id| listeners.contains(id))
    })
}

/// Is one of `theirs` called with an `@` in `text`? `others` are the names of everybody else.
///
/// Looser than [`contains_mention`] in one way: words may be attached to the name, as in 「@민수님」 or
/// 「@민수에게」. So a name can be found inside a longer one, and where one of `others` is the longer it is
/// the one that was called: 「@민수봇아」 is no call of 민수.
fn calls_one_of(text: &str, theirs: &[String], others: &[String]) -> bool {
    let text = text.to_lowercase();
    let lower = |names: &[String]| -> Vec<String> {
        names
            .iter()
            .map(|name| name.trim().to_lowercase())
            .collect()
    };
    let (theirs, others) = (lower(theirs), lower(others));
    text.match_indices('@').any(|(at, _)| {
        let called = &text[at + 1..];
        let longest = |names: &[String]| {
            names
                .iter()
                .filter(|name| !name.is_empty() && starts_with_name(called, name))
                .map(String::len)
                .max()
        };
        longest(&theirs).is_some_and(|name| Some(name) >= longest(&others))
    })
}

/// `text` begins with `name`, and the name ends there: at a mention's boundary, or where a script that writes
/// particles and titles onto a name goes on.
pub(crate) fn starts_with_name(text: &str, name: &str) -> bool {
    text.strip_prefix(name).is_some_and(|rest| {
        rest.chars().next().is_none_or(|next| {
            is_mention_boundary(next)
                || matches!(next, '\u{3040}'..='\u{30FF}' | '\u{3400}'..='\u{9FFF}' | '\u{AC00}'..='\u{D7A3}')
        })
    })
}

/// Swift's boundary rule: every scalar of the following character must be
/// non-alphanumeric and neither `_` nor `-`.
pub(crate) fn is_mention_boundary(character: char) -> bool {
    !(character.is_alphanumeric() || character == '_' || character == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR-0201 증보 v2 H2-6: an alias is one more spelling under the handle's
    /// rules — and the boundary keeps it out of longer names.
    #[test]
    fn an_alias_mentions_its_member_only_on_a_boundary() {
        let id = Uuid::from_u128(42);
        let aliases = vec![
            "oort".to_string(),
            "오르트".to_string(),
            "claude".to_string(),
        ];
        for text in [
            "@oort 안녕",
            "@OORT 안녕",
            "<@oort> 안녕",
            "@오르트 이거 봐줘",
            "끝에 @오르트",
            "@claude 요약해 줘",
            "(@oort)",
        ] {
            assert!(
                contains_mention_with_aliases(text, "oort-helper", "oort 도우미", id, &aliases),
                "{text}"
            );
        }
        for text in [
            "@oort-helper 안녕",
            "@oortly",
            "@오르트야 안녕",
            "@claudebot",
            "oort 혼자",
            "@grokbot 해 줘",
        ] {
            assert!(
                !contains_mention_with_aliases(text, "zz-handle", "zz", id, &aliases),
                "{text}"
            );
        }
        // No aliases: exactly `contains_mention`.
        assert!(!contains_mention_with_aliases(
            "@oort",
            "zz-handle",
            "zz",
            id,
            &[]
        ));
        assert!(contains_mention("@oort-helper", "oort-helper", "x", id));
    }

    /// ADR-0245 CQ8 (#8097): who is called, as a person writes it.
    #[test]
    fn a_name_is_called_with_words_attached_and_the_longest_name_wins() {
        let names =
            |names: &[&str]| -> Vec<String> { names.iter().map(|name| name.to_string()).collect() };
        let theirs = names(&["minsu", "민수", "Alice Kim", "oort", " "]);
        let others = names(&["oort-helper", "oort 도우미", "민수봇", "jieun", "지은"]);
        for text in [
            "@minsu 급여표",
            "@MINSU 급여표",
            "<@minsu> 급여표",
            "끝에 @민수",
            "@민수님 급여표",
            "@민수에게 보낼게요",
            "@minsu님 급여표",
            "@alice kim, 급여표",
            "@alice kimさん",
            "@민수봇 이거랑 @민수 급여표",
        ] {
            assert!(calls_one_of(text, &theirs, &others), "{text}");
        }
        for text in [
            "급여표 민수",
            "@minsuk 급여표",
            "@minsu2 급여표",
            "@minsu-old 급여표",
            "@oort-helper 급여표",
            "@oort 도우미야 급여표",
            "@민수봇아 급여표",
            "@지은 내가 할게",
            "@ 급여표",
            "@",
        ] {
            assert!(!calls_one_of(text, &theirs, &others), "{text}");
        }
        // One line may call both.
        let both = "@oort-helper야 @민수에게 보낼 안내";
        assert!(calls_one_of(both, &theirs, &others) && calls_one_of(both, &others, &theirs));
        // Two members of one name: either may be meant.
        assert!(calls_one_of(
            "@지은 급여표",
            &names(&["지은"]),
            &names(&["지은"])
        ));
    }

    /// #8097: of several agents one message wakes one, the one it calls first.
    #[test]
    fn the_first_of_the_listeners_that_is_called_is_the_one() {
        let [cometto, luna, bot, author] = [1, 2, 3, 4].map(Uuid::from_u128);
        let everybody: Vec<(Uuid, Vec<String>)> = [
            (cometto, vec!["코메토", "oort-helper", "oort"]),
            (luna, vec!["루나", "luna", " "]),
            (bot, vec!["코메토비서", "secretary"]),
            (author, vec!["지은"]),
        ]
        .map(|(id, names)| (id, names.into_iter().map(str::to_string).collect()))
        .into();
        for (text, called) in [
            ("@코메토야 내일은?", Some(cometto)),
            // An `@` is put there to call, so no ending is looked at. Without one, 「코메토아」 calls nobody.
            ("@코메토아 이거 봐", Some(cometto)),
            ("@코메토가 봐 줘", Some(cometto)),
            ("이거 봐 줘 @oort야", Some(cometto)),
            ("@지은 말고 @루나야 네가 해 줘", Some(luna)),
            ("@루나야 @코메토야", Some(luna)),
            ("@코메토비서야 내일은?", None),
            ("@코메토비서야 말고 @코메토야", Some(cometto)),
            ("코메토야 내일은?", None),
            ("@아무도아님 봐", None),
            ("@", None),
        ] {
            assert_eq!(
                first_called(text, &everybody, &[luna, cometto]),
                called,
                "{text}"
            );
        }
    }

    #[test]
    fn the_cursor_never_rewinds_and_never_overruns_the_head() {
        // A stale device replaying an old cursor cannot un-read messages.
        assert_eq!(effective_cursor(7, 3, 10), 7);
        // A client that guesses too high is clamped to the channel head …
        assert_eq!(effective_cursor(0, 999, 10), 10);
        // … including the case that motivates the clamp: a millisecond
        // timestamp sent where a seq belongs.
        assert_eq!(effective_cursor(0, 1_764_547_200_000, 10), 10);
        assert_eq!(effective_cursor(2, 5, 10), 5);
    }

    #[test]
    fn unread_is_seq_arithmetic_floored_at_zero() {
        assert_eq!(unread_count(10, 4), 6);
        assert_eq!(unread_count(10, 10), 0);
        // Cursor ahead of the head (possible only if a clock ever wrote it)
        // must not report a negative badge.
        assert_eq!(unread_count(10, 12), 0);
    }

    /// The two servers must produce byte-identical ids in `mention_member_ids`;
    /// Foundation renders uppercase, Rust lowercase by default.
    #[test]
    fn mention_ids_are_uppercase_like_foundation() {
        let id = Uuid::from_u128(0x1234_5678_9abc_def0_1234_5678_9abc_def0);
        let token = mention_id_token(id);
        assert_eq!(token, id.to_string().to_uppercase());
        assert_ne!(
            token,
            id.to_string(),
            "lowercase would not match Swift rows"
        );
        assert!(read_state_channel(id).ends_with(&token));
        assert!(read_state_channel(id).starts_with("user:read-state#"));
    }

    #[test]
    fn the_read_state_payload_matches_the_swift_envelope() {
        let ws = Uuid::from_u128(1);
        let member = Uuid::from_u128(2);
        let state = ReadState {
            channel_id: Uuid::from_u128(3),
            last_read_seq: 5,
            latest_seq: 9,
            unread_count: 4,
            mention_count: 2,
            marked_unread_before_seq: None,
        };
        let payload = build_read_state_payload(ws, member, &state, 1234);

        assert_eq!(payload["channel"], json!(read_state_channel(member)));
        assert_eq!(payload["data"]["type"], json!("read_state"));
        assert_eq!(payload["data"]["v"], json!(1));
        assert_eq!(payload["data"]["ts"], json!(1234));
        let inner = &payload["data"]["payload"];
        assert_eq!(inner["last_read_seq"], json!(5));
        assert_eq!(inner["latest_seq"], json!(9));
        assert_eq!(inner["unread_count"], json!(4));
        assert_eq!(inner["mention_count"], json!(2));
        assert!(
            inner.get("marked_unread_before_seq").is_some(),
            "the realtime projection carries the mark key: {inner}"
        );
        assert!(inner["marked_unread_before_seq"].is_null());
        assert_eq!(
            inner["channel_id"],
            json!(state.channel_id.to_string().to_uppercase())
        );
        assert_eq!(
            payload["idempotency_key"],
            json!(format!(
                "{}:{}:5:-",
                read_state_channel(member),
                state.channel_id.to_string().to_uppercase()
            ))
        );
        // A read cursor is not an ordered channel event — Swift emits no
        // `version`, and BroadcastPayload omits a None.
        assert!(payload.get("version").is_none());
    }

    #[test]
    fn a_mark_change_gets_its_own_idempotency_key() {
        let ws = Uuid::from_u128(1);
        let member = Uuid::from_u128(2);
        let unmarked = ReadState {
            channel_id: Uuid::from_u128(3),
            last_read_seq: 5,
            latest_seq: 9,
            unread_count: 4,
            mention_count: 0,
            marked_unread_before_seq: None,
        };
        let marked = ReadState {
            marked_unread_before_seq: Some(3),
            ..unmarked.clone()
        };
        let without = build_read_state_payload(ws, member, &unmarked, 1);
        let with = build_read_state_payload(ws, member, &marked, 1);
        assert_ne!(
            without["idempotency_key"], with["idempotency_key"],
            "a mark behind an unchanged cursor must not collide with the previous frame"
        );
        assert_eq!(
            with["data"]["payload"]["marked_unread_before_seq"],
            json!(3)
        );
        assert_eq!(
            with["data"]["payload"]["unread_count"],
            json!(4),
            "D3: the server projection does not fold the mark into unread_count"
        );
    }

    #[test]
    fn read_intent_defaults_to_background() {
        assert_eq!(ReadIntent::default(), ReadIntent::Background);
        assert_eq!(MarkUnreadWrite::default(), MarkUnreadWrite::Leave);
    }

    #[test]
    fn a_handle_mention_matches_case_insensitively_on_a_boundary() {
        let id = Uuid::from_u128(4);
        assert!(contains_mention(
            "hey @Bob can you look",
            "bob",
            "Bob Kim",
            id
        ));
        assert!(contains_mention("<@bob> ping", "bob", "Bob Kim", id));
        assert!(contains_mention("ends with @bob", "bob", "Bob Kim", id));
        // Prefix of a longer handle must NOT fire.
        assert!(!contains_mention("hi @bobby", "bob", "Bob Kim", id));
        assert!(!contains_mention("hi @bob-ross", "bob", "Bob Kim", id));
    }

    #[test]
    fn a_display_name_mention_is_case_sensitive() {
        let id = Uuid::from_u128(5);
        assert!(contains_mention("cc @Bob Kim", "zzz", "Bob Kim", id));
        assert!(
            !contains_mention("cc @bob kim", "zzz", "Bob Kim", id),
            "display names are free text; lowercasing them would mention the wrong person"
        );
    }

    #[test]
    fn a_raw_id_mention_matches_either_case() {
        let id = Uuid::from_u128(0xabcd);
        assert!(contains_mention(
            &format!("<@{}>", id.to_string().to_uppercase()),
            "",
            "",
            id
        ));
        assert!(contains_mention(&format!("@{id} hi"), "", "", id));
        assert!(!contains_mention("no mention here", "", "", id));
    }

    /// An empty handle/display name must not turn every `@` into a mention.
    #[test]
    fn empty_identity_fields_never_match() {
        let id = Uuid::from_u128(6);
        assert!(!contains_mention("@ hello", "", "", id));
        assert!(!contains_mention("<@> hello", "   ", "  ", id));
    }

    /// #6585 Acceptance #2: `LIST_READ_STATE_PROJECTION_SQL` must gate
    /// `dm_is_group(c)` inside a `CASE WHEN` whose cheap
    /// `COALESCE(cs.last_readable_seq, 0) = 0` check runs first.
    #[test]
    fn read_state_guard_checks_readable_seq_before_dm_is_group() {
        let case_pos = LIST_READ_STATE_PROJECTION_SQL
            .find("AND CASE")
            .expect("LIST_READ_STATE_PROJECTION_SQL must guard dm_is_group(c) with CASE WHEN");
        let guard = &LIST_READ_STATE_PROJECTION_SQL[case_pos..];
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
            LIST_READ_STATE_PROJECTION_SQL
                .matches("dm_is_group")
                .count(),
            1,
            "dm_is_group must not appear outside the guarded THEN branch"
        );
    }
}
