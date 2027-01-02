//! Message interactions — edit, delete, react, **pin** (B11; Swift
//! `MessageRoutes.swift:626-936`, "MOMO-478" — pin is 이슈 #1112, Rust-only).
//!
//! Everything here mutates a message that **already has a seq**, and that single
//! fact is what shapes the module:
//!
//! 1. **No interaction consumes a `seq` (invariant #4, gapless).** Not one
//!    statement below touches `channel_seq`; the edit/delete `UPDATE`s carry no
//!    seq column and the reaction writes do not touch `message` at all. Every
//!    broadcast reuses the **target message's own** seq, exactly as Swift does
//!    (`messageInteractionPayload` passes `message.seq`,
//!    `reactionInteractionPayload` passes the locked row's `seq`). A new seq per
//!    reaction would make a 👍 look like an unread message to every cursor in the
//!    workspace.
//! 2. **…which is why the broadcasts carry no `version`.** Centrifugo drops a
//!    publish whose version is not strictly greater than the channel's stored
//!    one, and the target's own `message.new` already claimed that number. Swift
//!    documents this at `MessageRoutes.swift:1231-1234`; the `thread.updated`
//!    payload ([`crate::build_thread_updated_payload`]) omits it for the same
//!    reason. Idempotency rides on the key alone.
//! 3. **Single write path (invariant #3).** The realtime notification is an
//!    [`momo_outbox::emit_outbox`] row on the caller's connection — the same
//!    transaction as the mutation it describes. This crate never calls
//!    Centrifugo; `momo-relay` drains the outbox (invariant #2).
//! 4. **RLS FORCE (invariant #6).** Nothing here opens a connection. Every entry
//!    point takes a `&mut PgConnection` already inside `momo_db::with_tenant_tx`,
//!    so `reaction`/`message` reads and writes are tenant-scoped by the GUC, and
//!    a message id from another workspace simply does not exist
//!    ([`InteractionRefused::NotFound`]).
//! 5. **Agent = member, no branch (invariant #5).** The only identity these
//!    functions know is a `member.id`. An agent edits, deletes and reacts through
//!    the identical statements a human does; there is no `member_kind` predicate
//!    anywhere in this file, and that absence is the invariant. (The word filter, ADR-0241 D8, treats the two apart where it
//!    lives: [`crate::word_filter`].)
//!
//! ## The guard order is Swift's, deliberately
//!
//! `lock → membership → authorship → state`. It is not the cheapest order (the
//! membership read could be skipped for a message that does not exist), but it
//! is the one that answers **404 before 403**: reversing them would tell a
//! non-member whether a given message id exists in a channel they cannot read.
//! The row lock is taken first so two concurrent edits of the same message
//! serialize rather than interleave.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use momo_db::stickers::{blocked_expression_sql, StickerBlocks};
use momo_db::DbError;
use momo_outbox::{emit_outbox, emit_outbox_batch, emit_stream_closed_push_candidate, OutboxKind};
use momo_settings::BlockedWords;
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::channel_restriction::ChannelRestriction;
use crate::dm_door::dm_unavailable_to_in_tx;
use crate::identity::is_channel_member;
use crate::message::{cent_channel, insert_message_ref_stubs, StoredMessage};
use crate::message_ref::{list_message_ref_stubs_in_tx, MessageRefStub};
use crate::server_mark::written_by_the_server;
use crate::word_filter::body_to_store_in_tx;

/// How a `message.edited` realtime frame handles `message_ref` stubs
/// (ADR-0226 addendum 2026-12-05, #6366).
///
/// Intentionally implements no `Default`: every caller that emits `message.edited`
/// must choose explicitly whether this transaction reads `message_ref` (`momo_app`
/// SELECT privilege required) or leaves `refs` absent ("refs unchanged" on the wire).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditedFrameRefs {
    /// `momo_app` path controlled by `MOMO_MESSAGE_REFS_ENABLED`.
    /// When `true`, queries `list_message_ref_stubs_in_tx` in the same tenant
    /// transaction and attaches non-empty stubs under `refs`.
    /// When `false`, skips the `message_ref` query and omits `refs`.
    IncludeIfEnabled(bool),
    /// Non-app BYPASSRLS role path (`momo_worker`, `momo_notifier`): the role has no
    /// `SELECT` privilege on `message_ref`, so no `message_ref` SQL runs and `refs`
    /// is omitted ("refs unchanged").
    OmitForNonAppRole,
    /// `momo_app` write pool inside a background process (`momo-notifier` huddle sweep)
    /// that carries no `MOMO_MESSAGE_REFS_ENABLED` switch: no `message_ref` SQL runs
    /// and `refs` is omitted ("refs unchanged").
    OmitWithoutFeatureSwitch,
}

/// The per-message reaction cap (Swift `MessageRoutes.swift:845`, `count < 200`).
///
/// Counted across **all** emoji on the message, not per emoji: the cost this
/// bounds is the row count a snapshot has to project, and that does not care
/// which emoji the rows carry.
pub const MESSAGE_REACTION_LIMIT: i64 = 200;

/// Maximum emoji length (Swift `emoji.count <= 32`).
///
/// Swift counts **grapheme clusters** and this counts **scalar values**, which
/// is never more permissive: a grapheme is one or more scalars, so
/// `chars().count() <= 32` implies `graphemes <= 32`. The bound only ever
/// rejects a subset of what Swift rejects — never the reverse — and 32 scalars
/// still clears the longest emoji anyone sends (a 4-person ZWJ family is 7).
pub const REACTION_EMOJI_MAX_CHARS: usize = 32;

/// The per-channel pin cap (이슈 #1112; migration `062_message_pin.sql`).
///
/// **The trigger in 062 is the authority**; this constant only exists so the
/// domain can refuse with a 409 before Postgres refuses with a 23514. The two
/// must agree — a change here without a migration would turn a friendly refusal
/// back into a raw constraint error.
///
/// Why 100 rather than the reaction cap's 200: the bound is on a *read* surface.
/// A channel's pins are projected into the channel header on every cold load,
/// whereas 200 reactions sit on one message nobody has to scan. 100 is Slack's
/// own per-channel limit and the length a header list can still be read at.
pub const CHANNEL_PIN_LIMIT: i64 = 100;

/// Why an emoji path segment was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ReactionEmojiInvalid {
    #[error("emoji must not be empty")]
    Empty,
    #[error("emoji must contain at most 32 characters")]
    TooLong,
    /// **Additive to Swift** (B11 packet §2-1, "제어문자 배제"). Swift accepts a
    /// control character as an emoji; it would then be stored, echoed to every
    /// client and used as a rendering key. Refusing it is a strict narrowing of
    /// the accepted set, so no emoji any client sends today stops working.
    #[error("emoji must not contain control characters")]
    ControlCharacter,
}

/// Validate a reaction emoji, returning it **unchanged**.
///
/// Untrimmed on purpose: Swift checks emptiness against the *trimmed* string but
/// persists the raw one (`MessageRoutes.emojiParameter`, :1295-1305), so `" 👍"`
/// and `"👍"` are two different reactions on both servers. Trimming here would
/// silently merge rows the macOS client already stores apart.
pub fn validate_reaction_emoji(raw: &str) -> Result<&str, ReactionEmojiInvalid> {
    if raw.trim().is_empty() {
        return Err(ReactionEmojiInvalid::Empty);
    }
    if raw.chars().any(char::is_control) {
        return Err(ReactionEmojiInvalid::ControlCharacter);
    }
    if raw.chars().count() > REACTION_EMOJI_MAX_CHARS {
        return Err(ReactionEmojiInvalid::TooLong);
    }
    Ok(raw)
}

/// Why an interaction was refused, with the client-facing sentence Swift uses.
///
/// Each variant owns its wording so the route layer only maps status codes — one
/// vocabulary, and a rename cannot drift between the two servers.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum InteractionRefused {
    #[error("message not found")]
    NotFound,
    #[error("not a member of this channel")]
    NotAMember,
    #[error("only the message author may edit")]
    NotAuthorForEdit,
    #[error("only the message author may delete")]
    NotAuthorForDelete,
    #[error("deleted messages cannot be edited")]
    EditDeleted,
    /// An approval card's `body` is the one sentence the lock screen, the notification and a
    /// card-less client show (ADR-0204 증보 6 D6-3), and the settlement rewrites it
    /// (`settle_approval_card_in_tx`). Neither edit path writes it — for anyone, its author
    /// included.
    #[error("approval cards are written by the server")]
    ApprovalCardOwned,
    /// A huddle record message (`type = 'system'` and `props.kind = 'huddle'`, ADR-0122 증보 D-H5)
    /// is written at start and rewritten in place at end by the server alone. Neither edit path
    /// writes it — for anyone, the starter who authored it included.
    #[error("huddle records are written by the server")]
    HuddleRecordOwned,
    /// Any other line of the server's (`type = 'system'`, ADR-0217 증보 2, #8126). It stands under the person or agent it is
    /// about, and neither edit path writes it, for them included.
    #[error("system messages are written by the server")]
    SystemLineOwned,
    /// A fixed text the server wrote in a person's name (`message.sent_via = 'server_template'`,
    /// ADR-0222 증보 2026-12-14 H2, #7263) — the call that brings an agent added to a work item.
    /// No caller-typed text mixes into it, so neither edit path writes it, its nominal author
    /// included.
    #[error("server template messages are written by the server")]
    ServerTemplateOwned,
    #[error("deleted messages cannot receive reactions")]
    ReactDeleted,
    #[error("message reaction limit reached")]
    ReactionLimit,
    #[error("message body must not be empty")]
    EmptyBody,
    /// Pinning a tombstone would put an empty row in the channel header that
    /// nobody can open. Unpinning one is allowed — see [`set_pin_in_tx`].
    #[error("deleted messages cannot be pinned")]
    PinDeleted,
    #[error("channel pin limit reached")]
    PinLimit,
    /// #1130 전제① — a streaming revision must be a positive integer.
    ///
    /// `0` is refused rather than accepted-as-first because a message with no
    /// stream marker reads as revision `0`; letting a writer send `0` would make
    /// "I am the first slice" and "I am a replay of nothing" the same request,
    /// and the staleness guard would have no floor to stand on.
    #[error("stream revision must be a positive integer")]
    StreamRevInvalid,
    /// ADR-0155 — an `outcome` may only ride the slice that closes the stream.
    ///
    /// The field's whole meaning is "this is how the answer ended". On a slice
    /// that is not final it would claim an ending while the writer is still
    /// promising more text, and a client reading the props could not tell which
    /// half to believe. Refusing is cheaper than teaching every renderer to
    /// arbitrate between a marked ending and a `streaming: true` beside it.
    #[error("stream outcome may only accompany the final slice")]
    StreamOutcomeNotFinal,
    /// ADR-0245 CQ-A 23 (#8097) — a slice for an answer that has ended, from a writer that asked to be told
    /// ([`StreamEdit::refuse_closed`]). The message route does not ask, so nobody hears this over the wire.
    #[error("the streamed answer has already ended")]
    StreamClosed,
    /// ADR-0229 R22 (#6666): the message lives in an archived public or private channel. Judged
    /// after [`lock_and_authorize`] (so a non-member keeps [`InteractionRefused::NotAMember`]),
    /// for edits, streamed slices and both reaction verbs.
    #[error("this channel is archived and takes no new writes")]
    ChannelArchived,
    /// ADR-0241 D6 (#8175): the conversation takes nothing new ([`crate::dm_door`]). Judged where the archive is, and for a
    /// pin that is put on. Deleting and taking a pin off stay open.
    #[error("nothing new can be said in this conversation right now")]
    DmUnavailable,
    /// ADR-0241 D8 (#8175): 사람이 고친 본문이 금칙어에 걸렸어요. 글은 그대로이고, 걸린 조각은 쓴 사람에게만 돌려줘요.
    #[error("this message has a word that is not allowed here")]
    WordBlocked(BlockedWords),
}

/// The row-locked message an interaction is about to act on (Swift
/// `LockedMessage`, :940-946).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockedMessage {
    pub channel_id: Uuid,
    pub author_member_id: Uuid,
    pub seq: i64,
    pub state: String,
    pub deleted_at: Option<DateTime<Utc>>,
    /// `message.type` as its database label (`text`, `approval_request`, …).
    pub message_type: String,
    /// `props ->> 'kind'`, when the message carries a server-owned props kind (e.g. `"huddle"`).
    pub props_kind: Option<String>,
}

impl LockedMessage {
    /// An approval card — written, and rewritten at settlement, by the server alone
    /// ([`InteractionRefused::ApprovalCardOwned`]).
    pub fn is_approval_card(&self) -> bool {
        self.message_type == crate::message::MessageType::ApprovalRequest.as_db_label()
    }

    /// A huddle record message — written at start as `type = 'system'` with `props.kind = 'huddle'`
    /// and rewritten at end by the server alone (ADR-0122 증보 D-H5, #6436,
    /// [`InteractionRefused::HuddleRecordOwned`]).
    ///
    /// Checks both `message_type` and `props_kind`, matching `parseHuddleRecord` in `momo-core`
    /// and `write_ended_record_in_tx`: a non-system row that happens to carry `props.kind = 'huddle'`
    /// is not drawn as a huddle record and stays editable by its author.
    pub fn is_huddle_record(&self) -> bool {
        self.message_type == crate::message::MessageType::System.as_db_label()
            && self.props_kind.as_deref() == Some(crate::huddle::HUDDLE_RECORD_KIND)
    }

    /// A line of the server's, a huddle record among them ([`InteractionRefused::SystemLineOwned`]).
    pub fn is_system_line(&self) -> bool {
        self.message_type == crate::message::MessageType::System.as_db_label()
    }

    /// Both halves of "deleted", because both are written and either alone is a
    /// half-tombstone: Swift's own guards read `state == "deleted" ||
    /// deletedAt != nil` every time.
    pub fn is_deleted(&self) -> bool {
        self.state == "deleted" || self.deleted_at.is_some()
    }

    /// Edit / stream-edit refusal order, shared by [`edit_message_in_tx`] and
    /// [`stream_message_body_in_tx`] so both doors answer identically (#6436):
    ///
    /// 1. authorship (`NotAuthorForEdit`, 403) — a non-author learns nothing about the message's
    ///    kind or tombstone state;
    /// 2. server-owned body (`ApprovalCardOwned`, then `HuddleRecordOwned`, then `SystemLineOwned`,
    ///    all 403) — checked before tombstone state so a deleted own approval card, huddle record or
    ///    system line keeps its ownership refusal;
    /// 3. tombstone (`EditDeleted`, 400).
    pub(crate) fn edit_refusal(&self, actor_member_id: Uuid) -> Option<InteractionRefused> {
        if self.author_member_id != actor_member_id {
            return Some(InteractionRefused::NotAuthorForEdit);
        }
        if self.is_approval_card() {
            return Some(InteractionRefused::ApprovalCardOwned);
        }
        if self.is_huddle_record() {
            return Some(InteractionRefused::HuddleRecordOwned);
        }
        if self.is_system_line() {
            return Some(InteractionRefused::SystemLineOwned);
        }
        if self.is_deleted() {
            return Some(InteractionRefused::EditDeleted);
        }
        None
    }
}

/// `SELECT … FOR UPDATE` the message an interaction targets.
///
/// No channel or workspace predicate: RLS FORCE already confines the read to the
/// transaction's tenant, so a foreign message id returns no row and the caller
/// answers 404 — the same non-disclosure `ThreadRootInvalid::NotFound` relies on.
pub async fn lock_message_in_tx(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<Option<LockedMessage>, DbError> {
    locked_message_in_tx(conn, message_id, "FOR UPDATE").await
}

/// [`lock_message_in_tx`] for the reactions the server gives in an agent's name
/// ([`crate::status_reaction`]), which leave the message's own row as it is. It waits for the same edits,
/// deletions and reactions, and they for it — but not for a row that only refers to the message, and no such row
/// waits for it.
///
/// A run is such a row (ADR-0245 CQ2-7). The second update of a run in one transaction checks its reference to the
/// asker's message again, and holds that message from then on; a transaction that raises a card does that before
/// it comes to the channel's counter. An answer to the same message has the counter by then and takes its eye off
/// last: under `FOR UPDATE` each waits for the other.
pub(crate) async fn lock_message_for_status_in_tx(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<Option<LockedMessage>, DbError> {
    locked_message_in_tx(conn, message_id, "FOR NO KEY UPDATE").await
}

async fn locked_message_in_tx(
    conn: &mut PgConnection,
    message_id: Uuid,
    strength: &'static str,
) -> Result<Option<LockedMessage>, DbError> {
    let sql = format!(
        "SELECT channel_id, author_member_id, seq, state::text AS state, deleted_at, \
                type::text AS message_type, props ->> 'kind' AS props_kind \
           FROM message \
          WHERE id = $1 \
          {strength}"
    );
    let row = sqlx::query(&sql)
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else { return Ok(None) };
    Ok(Some(LockedMessage {
        channel_id: row.try_get("channel_id")?,
        author_member_id: row.try_get("author_member_id")?,
        seq: row.try_get("seq")?,
        state: row.try_get("state")?,
        deleted_at: row.try_get("deleted_at")?,
        message_type: row.try_get("message_type")?,
        props_kind: row.try_get("props_kind")?,
    }))
}

/// The full `message` projection an interaction answers with.
///
/// [`StoredMessage`] plus the two columns the send path deliberately omits
/// (`run_id`, `client_msg_id`): Swift's `loadMessageProjection` (:1100-1136)
/// carries both in the `message.edited` broadcast, and a realtime consumer that
/// loses `client_msg_id` cannot match the edit against its own optimistic row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InteractionMessage {
    pub message: StoredMessage,
    pub run_id: Option<Uuid>,
    pub client_msg_id: Option<Uuid>,
}

/// The `message.*` columns an interaction returns, shared by the edit/delete
/// `RETURNING` clauses and the re-read of an already-deleted row.
///
/// `sent_via` (ADR-0216 D8) is read back but never written here: every `UPDATE` in this
/// module names the columns it changes, so an edit keeps a developer token's marker.
/// `also_in_channel` (ADR-0148 증보, #4887) is the same: read back so the edit frame and the
/// `PATCH` answer say what the row says, never written, so an edit keeps the sender's choice.
const INTERACTION_COLS: &str = "id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
     author_member_id, type::text AS message_type, state::text AS state, body, props, \
     root_id, reply_to_id, created_at, edited_at, deleted_at, sent_via, also_in_channel, \
     run_id, client_msg_id";

fn decode_interaction(row: &sqlx::postgres::PgRow) -> Result<InteractionMessage, sqlx::Error> {
    Ok(InteractionMessage {
        message: crate::message::decode_stored_row(row)?,
        run_id: row.try_get("run_id")?,
        client_msg_id: row.try_get("client_msg_id")?,
    })
}

/// Epoch milliseconds, the unit every `*_at_ms` wire key carries.
fn ms(at: Option<DateTime<Utc>>) -> Option<i64> {
    at.map(|at| at.timestamp_millis())
}

/// Build the outbox envelope shared by every interaction broadcast (Swift
/// `encodeInteractionPayload`, :1215-1239).
///
/// **No `version`** — see the module docs, point 2. The idempotency key carries a
/// fresh UUID exactly like Swift's, so two edits of the same message at the same
/// seq are two distinct publications rather than one silently deduped.
fn interaction_envelope(
    workspace_id: Uuid,
    channel_id: Uuid,
    event_type: &str,
    timestamp_ms: i64,
    seq: i64,
    payload: Value,
) -> Value {
    let channel = cent_channel(workspace_id, channel_id);
    let envelope = BroadcastPayload {
        idempotency_key: Some(format!(
            "{channel}:{event_type}:{}",
            Uuid::new_v4().to_string().to_uppercase()
        )),
        data: json!({
            "type": event_type,
            "v": 1,
            "ts": timestamp_ms,
            "seq": seq,
            "payload": payload,
        }),
        channel,
        version: None,
    };
    serde_json::to_value(envelope).expect("interaction payload serializes")
}

/// Test helper: [`build_message_edited_payload_with_refs`] with empty stubs.
#[cfg(test)]
fn build_message_edited_payload(workspace_id: Uuid, projection: &InteractionMessage) -> Value {
    build_message_edited_payload_with_refs(workspace_id, projection, &[])
}

/// The `message.edited` payload: the whole message, snake_case (Swift
/// `messageInteractionPayload`, :1143-1176), with non-sensitive [`MessageRefStub`]
/// placeholders attached when non-empty (ADR-0226 D2 · D5 · addendum 2026-12-05, #6366).
///
/// `props` is present even when empty — unlike `message.new`, which omits it.
/// `refs` is present when non-empty (meaning "full current stubs for this message")
/// and absent when empty or omitted (meaning "no change to refs").
pub fn build_message_edited_payload_with_refs(
    workspace_id: Uuid,
    projection: &InteractionMessage,
    refs: &[MessageRefStub],
) -> Value {
    let message = &projection.message;
    let edited_at_ms = ms(message.edited_at);
    let deleted_at_ms = ms(message.deleted_at);
    let mut payload = Map::new();
    payload.insert("id".into(), json!(message.id));
    payload.insert("channel_id".into(), json!(message.channel_id));
    payload.insert("seq".into(), json!(message.seq));
    payload.insert("hlc_ts".into(), json!(message.hlc_ts));
    payload.insert("hlc_count".into(), json!(message.hlc_count));
    payload.insert("author_member_id".into(), json!(message.author_member_id));
    payload.insert("type".into(), json!(message.message_type.as_db_label()));
    payload.insert("state".into(), json!(message.state));
    payload.insert("body".into(), json!(message.body));
    payload.insert(
        "props".into(),
        match message.props.as_object() {
            Some(object) => Value::Object(object.clone()),
            None => Value::Object(Map::new()),
        },
    );
    payload.insert("root_id".into(), json!(message.root_id));
    // ADR-0148: the id only. An edit re-publishes the whole message, and a
    // rendered quote inside it would be the snapshot 규칙 3 forbids — frozen at
    // edit time, on every client, forever.
    payload.insert("reply_to_id".into(), json!(message.reply_to_id));
    payload.insert("run_id".into(), json!(projection.run_id));
    payload.insert("client_msg_id".into(), json!(projection.client_msg_id));
    payload.insert(
        "created_at_ms".into(),
        json!(message.created_at.timestamp_millis()),
    );
    payload.insert("edited_at_ms".into(), json!(edited_at_ms));
    payload.insert("deleted_at_ms".into(), json!(deleted_at_ms));
    // ADR-0216 D8 — an edit re-publishes the whole message, so it carries the marker the
    // edit kept; absent (not null) for every message that has none, as on `message.new`.
    crate::message::insert_sent_via(&mut payload, message.sent_via);
    // ADR-0148 증보 — the same re-publish rule for the 「대화에도 보내기」 flag: on only when on, and
    // present on the edit frame so that "said nothing" is never read as "off" (a main-flow row
    // would vanish on the first edit).
    crate::message::insert_also_in_channel(&mut payload, message.also_in_channel);
    // ADR-0226 D2 · D5 (#6366) — stubs only (`id`, `role`, `kind`), omitted when empty.
    insert_message_ref_stubs(&mut payload, refs);

    interaction_envelope(
        workspace_id,
        message.channel_id,
        "message.edited",
        // Swift: editedAtMs ?? deletedAtMs ?? hlcTs.
        edited_at_ms.or(deleted_at_ms).unwrap_or(message.hlc_ts),
        message.seq,
        Value::Object(payload),
    )
}

/// The single outbox emission point for every `message.edited` realtime frame
/// (ADR-0226 addendum 2026-12-05, #6366).
///
/// Every code path that publishes `message.edited` (`edit_message_in_tx`,
/// `emit_message_edited_in_tx`, its batch form and `stream_message_body_in_tx`) routes through here.
/// `message_ref` is queried only under [`EditedFrameRefs::IncludeIfEnabled(true)`];
/// in every other arm no `message_ref` SQL runs at all, keeping BYPASSRLS roles
/// without `message_ref` SELECT privileges free of permission errors.
async fn publish_message_edited_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    projections: &[InteractionMessage],
    refs_policy: EditedFrameRefs,
) -> Result<(), DbError> {
    let refs = match refs_policy {
        EditedFrameRefs::IncludeIfEnabled(true) => {
            let ids: Vec<_> = projections.iter().map(|p| p.message.id).collect();
            list_message_ref_stubs_in_tx(conn, workspace_id, &ids).await?
        }
        EditedFrameRefs::IncludeIfEnabled(false)
        | EditedFrameRefs::OmitForNonAppRole
        | EditedFrameRefs::OmitWithoutFeatureSwitch => Default::default(),
    };
    let frame = |projection: &InteractionMessage| {
        let stubs = refs
            .get(&projection.message.id)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let payload = build_message_edited_payload_with_refs(workspace_id, projection, stubs);
        (payload, Some(projection.message.channel_id))
    };
    if let [projection] = projections {
        let (payload, channel) = frame(projection);
        emit_outbox(
            conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &payload,
            channel,
        )
        .await?;
    } else {
        let rows: Vec<_> = projections.iter().map(frame).collect();
        emit_outbox_batch(conn, workspace_id, OutboxKind::Broadcast, "publish", &rows).await?;
    }
    Ok(())
}

/// The `message.deleted` payload: the id and nothing else (Swift
/// `deleteInteractionPayload`, :1178-1191).
///
/// A tombstone must not re-broadcast the body it just erased — that would put
/// the deleted text back on every connected client's wire.
pub fn build_message_deleted_payload(workspace_id: Uuid, projection: &InteractionMessage) -> Value {
    let message = &projection.message;
    interaction_envelope(
        workspace_id,
        message.channel_id,
        "message.deleted",
        ms(message.deleted_at).unwrap_or(message.hlc_ts),
        message.seq,
        json!({ "message_id": message.id }),
    )
}

/// Which way a reaction moved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReactionAction {
    Added,
    Removed,
}

impl ReactionAction {
    /// The wire token, and also the `reaction.<action>` event suffix.
    pub fn as_wire_label(self) -> &'static str {
        match self {
            ReactionAction::Added => "added",
            ReactionAction::Removed => "removed",
        }
    }
}

/// The reaction delta a mutation answers with (Swift `ReactionDeltaDTO`).
///
/// **The ids are uppercase**, because Swift builds this DTO from
/// `UUID.uuidString` rather than from a `::text` cast — see
/// [`ReactionDelta::message_id_wire`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReactionDelta {
    pub action: ReactionAction,
    pub message_id: Uuid,
    pub member_id: Uuid,
    pub emoji: String,
    /// The target's seq, reused by the broadcast (never a new one).
    pub seq: i64,
    pub channel_id: Uuid,
    /// `false` when the row was already in the requested state — a duplicate
    /// PUT or a DELETE of a reaction that was not there. The call still
    /// **succeeds** (idempotent), but it broadcasts and audits nothing, because
    /// nothing changed.
    pub changed: bool,
}

impl ReactionDelta {
    /// The `messageId` **as Swift spells it on the wire: uppercase.**
    ///
    /// Swift's `ReactionDeltaDTO` and the reaction snapshot are the only message
    /// projections built from `UUID.uuidString` (uppercase) instead of a
    /// Postgres `id::text` cast (lowercase) — every other message id in the API
    /// is lowercase. It is an inconsistency, and it is reproduced here rather
    /// than fixed because the shipped macOS client parses these into `UUID`
    /// (case-insensitive) while a string-keyed client would break the moment the
    /// two servers disagreed. Clients that key by string must compare ids
    /// case-insensitively; `clients/web` normalises on ingest.
    pub fn message_id_wire(&self) -> String {
        self.message_id.to_string().to_uppercase()
    }

    /// The `memberId` on the wire — uppercase, for the same reason.
    pub fn member_id_wire(&self) -> String {
        self.member_id.to_string().to_uppercase()
    }
}

/// The `reaction.added` / `reaction.removed` payload (Swift
/// `reactionInteractionPayload`, :1193-1213).
///
/// `ts` is wall-clock now, not the message's: the message did not change, the
/// reaction happened now. `seq` is still the message's — see the module docs.
pub fn build_reaction_payload(workspace_id: Uuid, delta: &ReactionDelta) -> Value {
    interaction_envelope(
        workspace_id,
        delta.channel_id,
        &format!("reaction.{}", delta.action.as_wire_label()),
        Utc::now().timestamp_millis(),
        delta.seq,
        json!({
            "action": delta.action.as_wire_label(),
            "message_id": delta.message_id_wire(),
            "member_id": delta.member_id_wire(),
            "emoji": delta.emoji,
        }),
    )
}

/// Shared prologue: lock the target and run the membership gate.
///
/// Returns the refusal rather than the row when either fails, so all four entry
/// points below run the identical order (see the module docs).
async fn lock_and_authorize(
    conn: &mut PgConnection,
    message_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<LockedMessage, InteractionRefused>, DbError> {
    let Some(locked) = lock_message_in_tx(&mut *conn, message_id).await? else {
        return Ok(Err(InteractionRefused::NotFound));
    };
    if !is_channel_member(&mut *conn, locked.channel_id, actor_member_id).await? {
        return Ok(Err(InteractionRefused::NotAMember));
    }
    Ok(Ok(locked))
}

/// ADR-0229 R22 (#6666): [`lock_and_authorize`], then refuse when the message's channel is an
/// archived public or private channel. The edit, the streamed slice and both reaction verbs come
/// through here; delete and pin keep [`lock_and_authorize`] (not writes of something new).
/// `true`: the channel is a DM, and the caller asks its door.
async fn lock_and_authorize_unarchived(
    conn: &mut PgConnection,
    message_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<(LockedMessage, bool), InteractionRefused>, DbError> {
    let locked = match lock_and_authorize(&mut *conn, message_id, actor_member_id).await? {
        Ok(locked) => locked,
        Err(refused) => return Ok(Err(refused)),
    };
    let door =
        crate::archive_guard::channel_door_key_share_in_tx(&mut *conn, locked.channel_id).await?;
    if door.archived {
        return Ok(Err(InteractionRefused::ChannelArchived));
    }
    Ok(Ok((locked, door.dm)))
}

/// [`lock_and_authorize_unarchived`], then refuse in a DM that takes nothing new (ADR-0241 D6, #8175): other words in an old
/// message, and a reaction to it, are something new.
async fn lock_and_authorize_write(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<LockedMessage, InteractionRefused>, DbError> {
    let (locked, dm) =
        match lock_and_authorize_unarchived(&mut *conn, message_id, actor_member_id).await? {
            Ok(found) => found,
            Err(refused) => return Ok(Err(refused)),
        };
    if dm
        && dm_unavailable_to_in_tx(&mut *conn, workspace_id, locked.channel_id, actor_member_id)
            .await?
    {
        return Ok(Err(InteractionRefused::DmUnavailable));
    }
    Ok(Ok(locked))
}

/// Are these the words the message already has?
async fn body_is_in_tx(
    conn: &mut PgConnection,
    message_id: Uuid,
    body: &str,
) -> Result<bool, DbError> {
    let same: Option<bool> =
        sqlx::query_scalar("SELECT body IS NOT DISTINCT FROM $2 FROM message WHERE id = $1")
            .bind(message_id)
            .bind(body)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(same.unwrap_or(false))
}

/// #7263 (ADR-0222 증보 2026-12-14 H2): a server template's body is the server's. Asked after
/// [`LockedMessage::edit_refusal`], so a non-author still hears `NotAuthorForEdit` first.
async fn server_template_refusal_in_tx(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<Option<InteractionRefused>, DbError> {
    let template: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM message WHERE id = $1 AND sent_via = 'server_template')",
    )
    .bind(message_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(template.then_some(InteractionRefused::ServerTemplateOwned))
}

/// `PATCH /v1/workspaces/{ws}/messages/{id}` — rewrite a message's body.
///
/// Author-only, and the check is here rather than in the route because it is a
/// *domain* rule: an admin cannot rewrite what someone else said, and a
/// permission model that let them would make every quoted message deniable.
/// `state` becomes `'edited'` and `edited_at` is stamped with `clock_timestamp()`
/// — the statement's own wall clock, not the transaction's start, so two edits in
/// one transaction do not report the same instant.
///
/// The body is validated **before** the write (non-blank, Swift's
/// `trimmingCharacters(…).isEmpty` check) but stored **untrimmed**, exactly as
/// Swift stores `dto.body`: leading whitespace can be meaningful (a code block),
/// and the guard only exists to stop an edit from silently becoming a deletion.
///
/// Publishes the `message.edited` frame through [`publish_message_edited_in_tx`]
/// under the caller's explicit [`EditedFrameRefs`] policy (ADR-0226 addendum 2026-12-05, #6366).
pub async fn edit_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    actor_member_id: Uuid,
    body: &str,
    refs_policy: EditedFrameRefs,
) -> Result<Result<InteractionMessage, InteractionRefused>, DbError> {
    if body.trim().is_empty() {
        return Ok(Err(InteractionRefused::EmptyBody));
    }
    let locked =
        match lock_and_authorize_write(&mut *conn, workspace_id, message_id, actor_member_id)
            .await?
        {
            Ok(locked) => locked,
            Err(refused) => return Ok(Err(refused)),
        };
    if let Some(refused) = locked.edit_refusal(actor_member_id) {
        return Ok(Err(refused));
    }
    if let Some(refused) = server_template_refusal_in_tx(&mut *conn, message_id).await? {
        return Ok(Err(refused));
    }
    // ADR-0241 D8 (#8175)
    let body =
        match body_to_store_in_tx(conn, workspace_id, message_id, actor_member_id, body).await? {
            Ok(body) => body,
            Err(words) => return Ok(Err(InteractionRefused::WordBlocked(words))),
        };

    let sql = format!(
        "UPDATE message \
            SET body = $2, state = 'edited', edited_at = clock_timestamp() \
          WHERE id = $1 \
        RETURNING {INTERACTION_COLS}"
    );
    let row = sqlx::query(&sql)
        .bind(message_id)
        .bind(&*body)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(Err(InteractionRefused::NotFound));
    };
    let projection = decode_interaction(&row)?;

    publish_message_edited_in_tx(
        &mut *conn,
        workspace_id,
        std::slice::from_ref(&projection),
        refs_policy,
    )
    .await?;
    crate::memory::notify_memory_digest_regen_in_tx(
        &mut *conn,
        workspace_id,
        projection.message.channel_id,
    )
    .await?;
    Ok(Ok(projection))
}

// ---------------------------------------------------------------------------
// #1130 전제① — the growing body
// ---------------------------------------------------------------------------

/// The server-owned props key a streaming assembly writes into.
///
/// Namespaced under `momo.` because a message's `props` is otherwise the
/// producer's own dictionary, and this is the one object in it the server
/// authors. The route strips it from client-supplied props for the same reason
/// it strips `mention_member_ids`: a props key the server trusts is a props key
/// a client must not be able to write.
pub const STREAM_PROPS_KEY: &str = "momo.stream";

/// The `momo.stream` block a producer's **opening write** carries (#1161).
///
/// ## Why the marker cannot wait for the first slice
///
/// A stream's first write is a `send`, not a `PATCH` — the opening text rides
/// the insert. If the marker only appeared on the second write, a turn that died
/// between the two would leave a half sentence in the channel wearing a finished
/// answer's clothes, and [`open_stream_message_for_run_in_tx`] could not even
/// find it in order to mark it. That window is small, and it is exactly the
/// window a provider hanging up mid-answer lands in — the failure mode ADR-0155
/// exists to make legible.
///
/// `rev: 0` is the floor the strictly-greater rule already stands on, so the
/// first slice is revision 1 whether or not it found this block: no producer's
/// arithmetic changes, and a message that never streamed still reads as 0.
pub fn opening_stream_props() -> Value {
    json!({ "rev": OPENING_STREAM_REV, "streaming": true })
}

/// The revision an opening marker carries, named because two paths must agree on
/// it (#1173).
///
/// In-process, [`opening_stream_props`] writes it. Over REST, the opening `POST`
/// **declares** it — and the route refuses any other number, because the server
/// writes this one regardless and a producer whose first slice is numbered from
/// a different floor would be doing arithmetic against a row that never held its
/// value.
pub const OPENING_STREAM_REV: i64 = 0;

/// How a stream stopped, when it did not simply finish (ADR-0155).
///
/// Absent on a normal completion — an answer that arrived in full says so by
/// being final and nothing else. These two values exist because the *other* two
/// endings leave a body that stops mid-sentence, and a half-answer wearing the
/// same clothes as a whole one is the lie option C was rejected for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamCloseOutcome {
    /// A human pressed stop. The partial body stays exactly as they read it.
    Cancelled,
    /// The provider died mid-answer.
    Failed,
}

impl StreamCloseOutcome {
    /// The wire spelling, which is also what lands in the message's props.
    pub fn wire(self) -> &'static str {
        match self {
            StreamCloseOutcome::Cancelled => "cancelled",
            StreamCloseOutcome::Failed => "failed",
        }
    }

    /// Parse the wire spelling; `None` for anything else.
    ///
    /// A closed set rather than a free string: `outcome` is read by clients to
    /// choose a sentence, and an unknown value would render as either silence or
    /// a raw token in a channel. The route turns this `None` into a 400.
    pub fn from_wire(value: &str) -> Option<Self> {
        match value {
            "cancelled" => Some(StreamCloseOutcome::Cancelled),
            "failed" => Some(StreamCloseOutcome::Failed),
            _ => None,
        }
    }
}

/// What one streaming write claims about itself.
///
/// Every field belongs to the **writer**, not the server. The server owns order
/// (`seq`) and identity (`author_member_id`); a streaming producer owns the only
/// facts the server cannot derive — which of its own slices this is, and how the
/// stream ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamEdit {
    /// The writer's monotonic revision, `1` for the first slice.
    ///
    /// This is **not** a `seq`. It never leaves the message's own props, it is
    /// per-message rather than per-channel, and nothing reads it for ordering
    /// except the staleness guard below. `seq` stays the channel's authority and
    /// this path never consumes one (invariant #4) — that is the entire reason
    /// the feature is an edit rather than seventeen messages.
    pub rev: i64,
    /// `true` on the writer's last slice for this message.
    pub is_final: bool,
    /// ADR-0155 — set on the closing slice when the answer was **stopped**
    /// rather than completed. `None` is the normal ending.
    ///
    /// Only ever valid together with `is_final`; the pairing is enforced in
    /// [`stream_message_body_in_tx`] rather than in the type, because the same
    /// mistake has to be refused when it arrives over the wire from an
    /// out-of-process adapter, where no Rust type is in the loop.
    pub outcome: Option<StreamCloseOutcome>,
    /// ADR-0204 증보 1 D8-a (#3987) — a final write the writer **expects to reopen**: the
    /// worker's freeze between two attempts of a retried turn. It freezes and marks the
    /// message exactly as any close does (`streaming: false`, the `outcome`), but it is not
    /// the answer's end, so it enqueues **no** push candidate — and it says so on the message
    /// itself: the block also carries a server-owned `provisional: true`, which is what lets
    /// the readers that ask "is this answer still to be ended?" answer yes for a frozen
    /// block instead of mistaking the pause for the end: the turn's terminal close
    /// ([`open_stream_message_for_run_in_tx`]), the worker's commit, the closing write
    /// itself, the push judgment, and the team-memory summariser's "not final yet" hold.
    ///
    /// The marker lasts until the next write that is not a provisional freeze: the retry's
    /// first slice replaces the whole block (`streaming: true`, no marker), and the write
    /// that ends the turn — a close of any outcome — replaces it with a plain closed block.
    /// Without the marker a retried turn either announces the half answer at the freeze (the
    /// push settles `collapse_id`, which is per message, so the finished answer's push is
    /// skipped), or, if no later attempt reopens the stream, is never announced at all.
    ///
    /// Only meaningful together with `is_final` (ignored otherwise). The message route and
    /// every other writer say `false`, and nothing on the wire can ask for it.
    pub provisional: bool,
    /// ADR-0241 D2 (#8175) — the write came over REST, where whoever holds one of the agent's keys may send it. The
    /// message route says `true`; the worker, which writes the answer its run gave, says `false`.
    ///
    /// It matters for a line the server wrote ([`crate::server_mark`]): its `run_id` is believed, and these words are
    /// not that run's. An adapter's own streamed line has no such mark and grows over REST as it always did.
    pub over_rest: bool,
    /// ADR-0245 CQ-A 23 (#8097) — write only into an answer that is still to be ended
    /// ([`InteractionRefused::StreamClosed`] otherwise). The worker says `true` for the slices of a growing answer: one
    /// that was on its way while the answer was ended does not open it again. Everybody else says `false` and may, as
    /// ever — the message route because an adapter may go on in a message it has closed.
    pub refuse_closed: bool,
}

/// What [`stream_message_body_in_tx`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamOutcome {
    /// The body moved. One `message.edited` broadcast rode the transaction.
    Applied(InteractionMessage),
    /// The revision was not newer than the one already stored: the row was left
    /// exactly as it was, **no broadcast and no audit row were written**, and the
    /// caller gets the current projection back with a 200.
    ///
    /// This single arm is both halves of the contract at once. A retried slice
    /// (the prime spike's `RestSink` has no retry key at all today) and a slice
    /// that lost a race to its own successor are the same event to the server,
    /// and the honest answer to both is "this is already true".
    Stale(InteractionMessage),
}

impl StreamOutcome {
    pub fn message(&self) -> &InteractionMessage {
        match self {
            StreamOutcome::Applied(message) | StreamOutcome::Stale(message) => message,
        }
    }

    pub fn applied(&self) -> bool {
        matches!(self, StreamOutcome::Applied(_))
    }
}

/// The run behind a message whose stream is **still open**, `None` otherwise
/// (#1166).
///
/// Mirrors the client's `streamRunId` + `marker.streaming` narrowing
/// (`packages/momo-core/src/features/timeline/streamStop.ts`) on purpose: a page
/// read answers "did this run end?" for exactly the rows whose answer can change
/// what a reader sees, and a server that keyed the question differently from the
/// client that asks it would ship an answer nobody could use.
///
/// ## Why props and not the `run_id` column
///
/// The column is **never serialized on the wire** — `stream.rs` says so where it
/// merges the id into props for this very reason — so props is the only copy a
/// *reader* can see, and this function answers a reader's question. Both
/// producers now write both: in-process since #1161 (`MessageStream::open`), and
/// over REST since ADR-0158 D5, where a validated `runId` stamps the column and
/// this props key together (`routes::messages::bind_run_props`). Keying on the
/// column would still be the wrong choice even now that it is populated on both
/// paths, because it would answer a question about what a client can see using a
/// field it cannot.
///
/// Historical note worth keeping: before D5 the REST path refused `runId`
/// outright, so for adapter turns props was not merely the readable copy but the
/// only one. That is why this function was written against props first.
///
/// ## Why `streaming: true` only
///
/// A closed stream is already self-describing — it carries `outcome` or it
/// simply finished — so its run's state changes nothing on screen. Narrowing
/// here keeps the extra read proportional to the half-written rows on the page
/// (usually none) and keeps a client-writable `run_id` prop from turning a page
/// read into a run-status oracle for rows that have no business asking.
pub fn open_stream_run_id(props: &Value) -> Option<Uuid> {
    let stream = props.get(STREAM_PROPS_KEY)?;
    // `rev` is what proves a stream marker rather than a lookalike object, the
    // same test `streamMarker` makes client-side.
    stream.get("rev").and_then(Value::as_i64)?;
    if stream.get("streaming") != Some(&Value::Bool(true)) {
        return None;
    }
    props
        .get("run_id")
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
}

/// Is this message's `momo.stream` block still open — `streaming: true`?
///
/// The state a closing write ends. A message that never streamed has no block and so is
/// not "open"; a block that already says `streaming: false` is closed. Written only by
/// [`stream_message_body_in_tx`] (and the opening marker, [`opening_stream_props`]).
///
/// Strict on purpose — the JSON boolean `true` and nothing else. The push judgment reads the
/// same flag in SQL as text (`->>'streaming' = 'true'`), which would also accept the string
/// `"true"`; the two differ only for a value no writer produces, because the key is
/// server-owned and always written as a boolean.
fn stream_is_open(props: &Value) -> bool {
    props
        .get(STREAM_PROPS_KEY)
        .and_then(|stream| stream.get("streaming"))
        == Some(&Value::Bool(true))
}

/// Is this message's `momo.stream` block a **provisional freeze** — closed for now, with the
/// writer's own word that the stream is going to reopen?
///
/// The server-owned `provisional: true` of [`StreamEdit::provisional`]. Only a block that
/// says `streaming: false` can carry it (a slice replaces the whole block), but the check is
/// the key alone: it is never written any other way.
fn stream_is_provisional(props: &Value) -> bool {
    props
        .get(STREAM_PROPS_KEY)
        .and_then(|stream| stream.get("provisional"))
        == Some(&Value::Bool(true))
}

/// Is this message's stream still **to be ended** — open (`streaming: true`), or frozen
/// provisionally and waiting for its turn to either reopen it or end it?
///
/// What a closing write must find to count as the end of the answer, and what the turn's
/// terminal close looks for.
fn stream_awaits_its_end(props: &Value) -> bool {
    stream_is_open(props) || stream_is_provisional(props)
}

/// Is this write the one that ENDS a streamed answer — the one that earns the message its
/// closing push candidate (ADR-0204 증보 1 D8-a)?
///
/// A final write that does not call itself provisional, on a block that is still to be ended:
/// open, or frozen provisionally by an earlier attempt that no later attempt reopened. A
/// provisional freeze is final and does close the block, but the writer says the stream is
/// going to reopen, so it is not the end; nor is a slice, a final write on an already-closed
/// block, or one on a message that never streamed.
fn ends_the_answer(edit: &StreamEdit, stored_props: &Value) -> bool {
    edit.is_final && !edit.provisional && stream_awaits_its_end(stored_props)
}

/// The revision already stored on a message, `0` when it has never streamed.
fn stored_stream_rev(props: &Value) -> i64 {
    props
        .get(STREAM_PROPS_KEY)
        .and_then(|stream| stream.get("rev"))
        .and_then(Value::as_i64)
        .unwrap_or(0)
}

/// Read the props of a locked message without re-projecting the whole row.
async fn message_props_in_tx(conn: &mut PgConnection, message_id: Uuid) -> Result<Value, DbError> {
    let props: Option<Value> = sqlx::query_scalar("SELECT props FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(props.unwrap_or_else(|| json!({})))
}

/// Re-project a message without changing it — the answer a stale slice gets.
async fn reread_interaction_in_tx(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<Option<InteractionMessage>, DbError> {
    let sql = format!("SELECT {INTERACTION_COLS} FROM message WHERE id = $1");
    let row = sqlx::query(&sql)
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    match row {
        Some(row) => Ok(Some(decode_interaction(&row)?)),
        None => Ok(None),
    }
}

/// Re-emit distinct, ordered server message IDs in bounded batches. Like
/// `emit_message_edited_in_tx`, skip messages that have since been deleted.
pub async fn emit_message_edited_batch_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_ids: &[Uuid],
    refs_policy: EditedFrameRefs,
) -> Result<(), DbError> {
    let sql = format!(
        "SELECT {INTERACTION_COLS} FROM message \
                       WHERE workspace_id = $1 AND id = ANY($2) AND deleted_at IS NULL ORDER BY id"
    );
    for ids in message_ids.chunks(256) {
        let projections = sqlx::query(&sql)
            .bind(workspace_id)
            .bind(ids)
            .try_map(|row| decode_interaction(&row))
            .fetch_all(&mut *conn)
            .await?;
        publish_message_edited_in_tx(conn, workspace_id, &projections, refs_policy).await?;
    }
    Ok(())
}

/// Announce a message the **server itself** rewrote, on the frame every client
/// already applies in place.
///
/// ## Why this exists rather than a props-shaped envelope of its own
///
/// Some rows are edited by nobody: a control window opening stamps 정지 시각
/// onto the login handoff card waiting on that session
/// (`momo_t3::stamp_control_window_on_cards_in_tx`), and the session card's
/// props follow the session. Those writes are `UPDATE message SET props`, and a
/// message row that moves without a message frame is invisible until a reload —
/// the timeline the person is looking at keeps rendering the props it was given.
///
/// The frame is #1152's `message.edited`, unchanged and un-extended:
/// [`build_message_edited_payload`] already carries the **whole** row including
/// `props`, at the message's own `seq`, and both clients merge it by seq over
/// the row they hold (`reconcileMessages`). So a props-only update needs no new
/// type, no new consumer and no client change — which is the whole reason to
/// reuse it. A second envelope claiming the same row would be two frames racing
/// to describe one message.
///
/// ## What it deliberately does not touch
///
/// `state`, `edited_at` and `seq`, for [`stream_message_body_in_tx`]'s reason:
/// 「수정됨」 is a claim that a person revised what they said, and a server
/// stamping a boundary fact onto a card did not. This function only reads and
/// publishes — the write is the caller's, in the caller's transaction.
///
/// Answers `false` when the id names no row or a deleted one, so a caller that raced a delete
/// publishes nothing instead of failing.
pub async fn emit_message_edited_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    refs_policy: EditedFrameRefs,
) -> Result<bool, DbError> {
    let Some(projection) = reread_interaction_in_tx(&mut *conn, message_id).await? else {
        return Ok(false);
    };
    if projection.message.deleted_at.is_some() {
        return Ok(false);
    }
    publish_message_edited_in_tx(
        &mut *conn,
        workspace_id,
        std::slice::from_ref(&projection),
        refs_policy,
    )
    .await?;
    Ok(true)
}

/// `PATCH …/messages/{id}` with a `stream` block — **grow** a message's body.
///
/// ## Why this is an edit and not seventeen messages
///
/// 실측 (#1120 prime 스파이크, `docs/planning/research/2026-08-06-prime-agent-spike.md`
/// §2): a 3,661-character answer coalesced 30.8× still needed **17 REST writes**.
/// Through `send` that is 17 messages, 17 `seq` values and 17 rows in everyone's
/// timeline for one sentence. Through this path it is one message that grows:
/// the row keeps its `id`, its `seq` and its place, and every client already
/// applies `message.edited` in place with the whole body on board.
///
/// ## What it does *not* do, and why each absence is the design
///
/// * **No `seq`.** Same as every other interaction (module docs, point 1). A
///   growing answer must not look like 17 unread messages to a read cursor.
/// * **No `state = 'edited'`, and no `edited_at` while the answer is still arriving.**
///   This is the one place this function deliberately parts from
///   [`edit_message_in_tx`]. "수정됨" is a claim
///   that a human revised what they had already said; an answer arriving is not a
///   revision of itself. Stamping it would put the badge on every streamed
///   message from its first slice and never take it off — and it would also
///   destroy the consumer's only way to tell a stream frame from a real edit
///   (see `RealtimeSubscriptionDriver`, which drops a stale stream frame and must
///   never drop a human's edit).
/// * **`edited_at` once the words are not the run's** (ADR-0241 D2, #8175): the message is no
///   longer waiting for its end (a stream that already closed, or a message that never was
///   one), or the server wrote it and this write came over REST ([`StreamEdit::over_rest`]) —
///   then even while the answer grows, because the worker leaves a closed line alone and such
///   words would stand as the run's. Whoever asks "who had this written" must be able to see
///   that it changed. `state` stays `sent`: the badge reads `state`.
/// * **No append.** `body` is **absolute** — the whole text so far, every time.
///   The writer owns the accumulator. An append contract would double-write on
///   any retry, and the measured adapter retries without a stable key.
/// * **No new frame type.** The broadcast is the existing `message.edited`,
///   which already carries the full body at the message's own seq
///   ([`build_message_edited_payload`]), so no client re-reads anything to render
///   a slice. ADR-0148's "a quote is a reference, not a snapshot" is about the
///   quoted block inside the payload and is untouched here.
///
/// ## Ordering and idempotency, in one rule
///
/// `rev` must be **strictly greater** than the stored one or the write is a
/// no-op ([`StreamOutcome::Stale`]). The row lock makes that check a decision
/// rather than a race. That one rule covers a replay, a duplicate and a slice
/// that arrived after its own successor, and it needs no new column: the
/// revision lives in the server-owned [`STREAM_PROPS_KEY`] object, which the
/// same `UPDATE` merges shallowly so nothing else in `props` is disturbed.
///
/// ## How a stream ends (ADR-0155)
///
/// A finished answer closes with `final: true` and nothing else. An answer that
/// was **stopped** — a human pressed the button, or the provider died — closes
/// with the same slice plus [`StreamEdit::outcome`], and the body is left
/// exactly where it stopped. Freezing rather than deleting is the decision: the
/// person who pressed stop pressed it *because of* the text they had already
/// read, and a message that erases itself takes their reason with it. The
/// marking is what keeps that honest — a sentence that ends mid-word must not
/// wear the same clothes as one that finished.
///
/// `state` and `edited_at` stay untouched here too, for the same reason the
/// growing slices leave them alone: the arrival of a stop is no more a revision
/// than the arrival of an answer. (A second close of an answer that already ended is.)
///
/// ## The close is also a push candidate (ADR-0204 증보 1 D8-a, #3987)
///
/// A streamed message is INSERTed unfinished, and the 011 trigger turns that INSERT —
/// the opening slice — into the message's first push candidate. The write that **ends**
/// the stream (typically `streaming: true → false`) is an UPDATE, which the trigger never
/// sees, so this function enqueues the second candidate itself, in the same transaction
/// ([`emit_stream_closed_push_candidate`]). Push judgment holds a streamed answer back
/// while it is open and judges it, at the moment it closes, as the finished answer it now
/// is.
///
/// What is the close: a final write ([`StreamEdit::is_final`]) on a block that is still to be
/// ended — `streaming: true`, or frozen provisionally and never reopened — whatever its
/// `outcome`: a stopped or failed answer is still the end of the answer, and the asker is told
/// like for a finished one. What is not: a slice; a second final write on a block that is
/// already closed; a final write on a message that never streamed; and a
/// [`StreamEdit::provisional`] freeze, which the writer itself says is not the end (a retried
/// turn between two attempts — the block is marked, so the turn's terminal close and the push
/// judgment can tell it from an end). A retried turn therefore announces once, at the write
/// that ends it, whether or not an attempt reopened the stream in between. Should a producer
/// reopen and end a stream more than once for any other reason, each end is a candidate, and
/// the duplicates are the dispatch log's to absorb (`collapse_id` is per message), not this
/// function's.
///
/// Every other guard is [`edit_message_in_tx`]'s, unchanged: author-only,
/// channel membership, no tombstones, and RLS confines the lock to the tenant.
pub async fn stream_message_body_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    actor_member_id: Uuid,
    body: &str,
    edit: StreamEdit,
    refs_policy: EditedFrameRefs,
) -> Result<Result<StreamOutcome, InteractionRefused>, DbError> {
    grow_in_tx(
        conn,
        workspace_id,
        message_id,
        actor_member_id,
        (body, false),
        edit,
        refs_policy,
    )
    .await
}

/// [`stream_message_body_in_tx`]로 답을 닫는데, 본문의 금칙어를 부르는 쪽이 이미 가렸을 때예요 (ADR-0241 D8, #8175). 그 거래는
/// 방의 순번을 잡고 있어서, 긴 답을 여기서 다시 훑으면 같은 방의 다음 글이 그만큼 기다려요.
pub async fn close_stream_with_masked_body_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    actor_member_id: Uuid,
    body: &str,
    edit: StreamEdit,
    refs_policy: EditedFrameRefs,
) -> Result<Result<StreamOutcome, InteractionRefused>, DbError> {
    grow_in_tx(
        conn,
        workspace_id,
        message_id,
        actor_member_id,
        (body, true),
        edit,
        refs_policy,
    )
    .await
}

/// The one write behind both. `masked`: the words are as they may be stored.
async fn grow_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    actor_member_id: Uuid,
    (body, masked): (&str, bool),
    edit: StreamEdit,
    refs_policy: EditedFrameRefs,
) -> Result<Result<StreamOutcome, InteractionRefused>, DbError> {
    if edit.rev < 1 {
        return Ok(Err(InteractionRefused::StreamRevInvalid));
    }
    // ADR-0155 — "how it ended" and "more is coming" cannot both be true.
    if edit.outcome.is_some() && !edit.is_final {
        return Ok(Err(InteractionRefused::StreamOutcomeNotFinal));
    }
    if body.trim().is_empty() {
        return Ok(Err(InteractionRefused::EmptyBody));
    }
    let (locked, dm) =
        match lock_and_authorize_unarchived(&mut *conn, message_id, actor_member_id).await? {
            Ok(found) => found,
            Err(refused) => return Ok(Err(refused)),
        };
    // ADR-0241 D8 (#8175): 쓰고 있는 답은 조각마다 본문 전체가 와서 조각마다 가려요. 사람이 이 길로 고쳐도 사람의 글이라
    // 거절이고, 아래의 다른 거절들 뒤에 말해요. 있는 본문과 견주는 것도 가린 본문으로 해요.
    let to_store = if masked {
        Ok(body.into())
    } else {
        body_to_store_in_tx(&mut *conn, workspace_id, message_id, actor_member_id, body).await?
    };
    let (body, blocked) = match to_store {
        Ok(body) => (body, None),
        Err(words) => (body.into(), Some(words)),
    };
    // ADR-0241 D6 (#8175): an answer that was growing when the conversation was shut stops with the words it has. The slice
    // that closes it says nothing new and is let in; without it the message would be left writing for ever.
    let shut = dm
        && dm_unavailable_to_in_tx(&mut *conn, workspace_id, locked.channel_id, actor_member_id)
            .await?;
    if shut && !(edit.is_final && body_is_in_tx(&mut *conn, message_id, &body).await?) {
        return Ok(Err(InteractionRefused::DmUnavailable));
    }
    if let Some(refused) = locked.edit_refusal(actor_member_id) {
        return Ok(Err(refused));
    }
    if let Some(refused) = server_template_refusal_in_tx(&mut *conn, message_id).await? {
        return Ok(Err(refused));
    }
    if let Some(words) = blocked {
        return Ok(Err(InteractionRefused::WordBlocked(words)));
    }

    // Read under the lock taken above, so the compare-and-set below cannot
    // interleave with a concurrent slice of the same message.
    let stored_props = message_props_in_tx(&mut *conn, message_id).await?;
    // Before the revision is looked at: "this number is spent" would tell the writer to come back with the next one.
    if edit.refuse_closed && !stream_awaits_its_end(&stored_props) {
        return Ok(Err(InteractionRefused::StreamClosed));
    }
    let stored_rev = stored_stream_rev(&stored_props);
    // Whether THIS write is the one that ends the stream's answer: decided here, under
    // the same lock, from the state it is about to end.
    let closes_the_stream = ends_the_answer(&edit, &stored_props);
    // Where nothing new is taken a line that is closed stays as it was closed: how it ended is not told anew either.
    if edit.rev <= stored_rev || (shut && !stream_awaits_its_end(&stored_props)) {
        let Some(current) = reread_interaction_in_tx(&mut *conn, message_id).await? else {
            return Ok(Err(InteractionRefused::NotFound));
        };
        return Ok(Ok(StreamOutcome::Stale(current)));
    }

    let mut stream_props = json!({
        "rev": edit.rev,
        // The one bit a renderer needs: is more text coming? It is `false`
        // on the final slice rather than the key being removed, so a client
        // that only ever sees the last frame still learns this message was
        // assembled rather than typed.
        "streaming": !edit.is_final,
    });
    // ADR-0155 — written only when there is one. A normal completion leaves the
    // key **absent** rather than null, so "did this answer finish?" is a key
    // presence test in every reader instead of a null check nobody writes.
    if let Some(outcome) = edit.outcome {
        stream_props["outcome"] = Value::String(outcome.wire().to_string());
    }
    // ADR-0204 증보 1 D8-a — a pause, not an end: said on the message, so that every later
    // reader of the block can tell it from a close. Absent otherwise, like `outcome`.
    if edit.is_final && edit.provisional {
        stream_props["provisional"] = Value::Bool(true);
    }
    // `||` is a shallow merge — the producer's own props keys survive a slice
    // (`patch_message_props_in_tx` documents the same choice for approval cards).
    //
    // Note the merge is shallow at the *top* level: this whole `momo.stream`
    // object replaces the stored one, which is why every slice re-states `rev`
    // and `streaming` rather than patching them individually.
    let patch = json!({ STREAM_PROPS_KEY: stream_props });
    // Decided from the line as it stood before this write.
    let not_the_words_of_the_run = !stream_awaits_its_end(&stored_props)
        || (edit.over_rest && written_by_the_server(&stored_props));
    let edit_clock = if not_the_words_of_the_run {
        ", edited_at = clock_timestamp()"
    } else {
        ""
    };
    let sql = format!(
        "UPDATE message \
            SET body = $2, props = COALESCE(props, '{{}}'::jsonb) || $3{edit_clock} \
          WHERE id = $1 \
        RETURNING {INTERACTION_COLS}"
    );
    let row = sqlx::query(&sql)
        .bind(message_id)
        .bind(&*body)
        .bind(&patch)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(Err(InteractionRefused::NotFound));
    };
    let projection = decode_interaction(&row)?;

    publish_message_edited_in_tx(
        &mut *conn,
        workspace_id,
        std::slice::from_ref(&projection),
        refs_policy,
    )
    .await?;
    // ADR-0204 증보 1 D8-a (#3987): the close is when a streamed answer BECOMES the
    // answer, and it is an UPDATE — the 011 trigger judged the message once, at its
    // opening slice, and will not judge it again. So the write that ends the stream
    // enqueues the one push candidate that judges it now, in the same transaction.
    //
    // Once per stream END: `closes_the_stream` is true only for the final, non-provisional
    // write of a block that was still to be ended (open, or frozen provisionally). A slice
    // (`is_final: false`), a second final write at a higher revision, a final write on a
    // message that never streamed, and a provisional freeze all leave it false — and a stale
    // slice never reaches this line (it returned above).
    //
    // Nobody is woken for the end of an answer in a conversation that takes nothing new (#8175).
    if closes_the_stream && !shut {
        let message = &projection.message;
        emit_stream_closed_push_candidate(
            &mut *conn,
            workspace_id,
            message.id,
            message.channel_id,
            message.author_member_id,
            message.message_type.as_db_label(),
        )
        .await?;
    }
    Ok(Ok(StreamOutcome::Applied(projection)))
}

/// A message a run left mid-stream (ADR-0155) — everything needed to close it.
///
/// `body` rides along because the closing slice re-states it: `body` on this
/// path is absolute, and the whole point of the close is that the text does
/// **not** change. Reading it here rather than trusting a caller's buffer is
/// what makes the close work for an out-of-process producer, whose accumulator
/// lives in another process and may already be gone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenStreamMessage {
    pub message_id: Uuid,
    pub channel_id: Uuid,
    /// The message's own author — the only member the streaming path will accept
    /// as the actor, agent or not.
    pub author_member_id: Uuid,
    pub body: String,
    /// The revision already stored; the closing slice is this plus one.
    pub rev: i64,
    /// The block is a provisional freeze ([`StreamEdit::provisional`]), not a stream that is
    /// streaming: a turn's terminal close ends it, a second freeze has nothing to do.
    pub provisional: bool,
}

/// Find the still-open streamed message of a run, if it has one (ADR-0155).
///
/// Keyed on `run_id` rather than on a handle held in memory, because the
/// producer that opened the message may not be the process that has to close
/// it: prime and hermes stream over REST, and a worker that crashed mid-answer
/// is re-claimed by a different worker entirely. The run id is the one name all
/// three share.
///
/// "Still open" is `streaming: true` — or a provisional freeze (`provisional: true`, a retried
/// turn's pause between two attempts), which is still to be ended by the turn: if no attempt
/// reopened it, the terminal close finds it here and ends it. Either way, calling this twice
/// is harmless. Once the closing slice lands both flags are gone, so a retried cancel finds
/// nothing and writes nothing, and the first marking is never overwritten by a second one.
///
/// Returns at most one row: a turn is one message by construction (the opening
/// write is idempotent on the run id), and `ORDER BY seq` makes "at most one"
/// deterministic rather than merely expected.
pub async fn open_stream_message_for_run_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
) -> Result<Option<OpenStreamMessage>, DbError> {
    open_stream_message(conn, "run_id", run_id).await
}

/// [`open_stream_message_for_run_in_tx`] by `key`: the message's `run_id`, or its own `id`.
async fn open_stream_message(
    conn: &mut PgConnection,
    key: &'static str,
    value: Uuid,
) -> Result<Option<OpenStreamMessage>, DbError> {
    /// `(id, channel_id, author_member_id, body, rev, provisional)` as Postgres hands it back.
    type OpenStreamRow = (Uuid, Uuid, Uuid, Option<String>, Option<i64>, bool);

    let row: Option<OpenStreamRow> = sqlx::query_as(&format!(
        "SELECT id, channel_id, author_member_id, body, \
                (props -> $2 ->> 'rev')::bigint, \
                COALESCE((props -> $2 ->> 'provisional') = 'true', false) \
           FROM message \
          WHERE {key} = $1 \
            AND deleted_at IS NULL \
            AND ((props -> $2 ->> 'streaming') = 'true' \
                 OR (props -> $2 ->> 'provisional') = 'true') \
          ORDER BY seq \
          LIMIT 1"
    ))
    .bind(value)
    .bind(STREAM_PROPS_KEY)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((message_id, channel_id, author_member_id, body, rev, provisional)) = row else {
        return Ok(None);
    };
    // A streamed message always has a non-empty body (the domain refuses an
    // empty one) and always has a `rev` (it is written by the same statement
    // that sets `streaming`). Both `unwrap_or` arms are therefore unreachable
    // shapes rather than tolerated ones — but a `NOT NULL` this function cannot
    // enforce is not worth a panic in a best-effort close path.
    Ok(Some(OpenStreamMessage {
        message_id,
        channel_id,
        author_member_id,
        body: body.unwrap_or_default(),
        rev: rev.unwrap_or(0),
        provisional,
    }))
}

/// Stop what a run is writing in a conversation that takes nothing new (ADR-0241 D6, #8175): [`stop_stream_in_tx`] for the
/// message it has open. In the caller's transaction, which ends the run: whoever sees the one sees the other. The run's row is
/// locked before this is called.
pub async fn stop_stream_of_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    refs_policy: EditedFrameRefs,
) -> Result<Option<Uuid>, DbError> {
    let Some(found) = open_stream_message_for_run_in_tx(&mut *conn, run_id).await? else {
        return Ok(None);
    };
    stop_stream_in_tx(conn, workspace_id, found.message_id, refs_policy).await
}

/// Stop a message that is being written. The words it has stay, and it says no longer that more is coming. The message, or
/// `None` where it was not being written.
pub async fn stop_stream_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    refs_policy: EditedFrameRefs,
) -> Result<Option<Uuid>, DbError> {
    // A slice may be landing at this moment. With the row held, what it left is read.
    lock_message_in_tx(&mut *conn, message_id).await?;
    let Some(open) = open_stream_message(&mut *conn, "id", message_id).await? else {
        return Ok(None);
    };
    let edit = StreamEdit {
        rev: open.rev + 1,
        is_final: true,
        outcome: Some(StreamCloseOutcome::Cancelled),
        provisional: false,
        over_rest: false,
        refuse_closed: false,
    };
    let stopped = stream_message_body_in_tx(
        conn,
        workspace_id,
        open.message_id,
        open.author_member_id,
        &open.body,
        edit,
        refs_policy,
    )
    .await?;
    // Refused: its writer is not in the conversation any more, or the message is gone. There is nothing to stop.
    Ok(stopped.is_ok().then_some(open.message_id))
}

/// Outcome of [`delete_message_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeletedMessage {
    pub message: InteractionMessage,
    /// `true` when the message was **already** a tombstone. Swift returns the
    /// existing projection and records nothing (`MessageRoutes.swift:730-734`):
    /// deleting twice is idempotent, and a second `message.deleted` broadcast
    /// would only tell every client something it already applied.
    pub already_deleted: bool,
}

/// `DELETE /v1/workspaces/{ws}/messages/{id}` — soft delete.
///
/// **Soft**, and that is the whole design: the row keeps its `id` and its `seq`,
/// `body` becomes NULL and `state` becomes `'deleted'`. A hard delete would
/// punch a hole in a channel's gapless seq (invariant #4) and leave every client
/// that had already read past it unable to tell a deletion from a lost message.
/// History deliberately keeps projecting tombstones for the same reason
/// (`list_channel_page` has no `deleted_at IS NULL` filter).
///
/// The message's reactions are deleted with it (Swift :770-773). They annotate a
/// body that no longer exists, and leaving them would let the snapshot report
/// counts for text nobody can read.
pub async fn delete_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<DeletedMessage, InteractionRefused>, DbError> {
    let locked = match lock_and_authorize(&mut *conn, message_id, actor_member_id).await? {
        Ok(locked) => locked,
        Err(refused) => return Ok(Err(refused)),
    };
    if locked.author_member_id != actor_member_id {
        return Ok(Err(InteractionRefused::NotAuthorForDelete));
    }
    // A line of the server's is the server's to take away, whoever it is attributed to (ADR-0217). The record of a
    // huddle stays the starter's to delete (#6262).
    if locked.is_system_line() && !locked.is_huddle_record() {
        return Ok(Err(InteractionRefused::SystemLineOwned));
    }

    if locked.is_deleted() {
        let Some(message) = reread_interaction_in_tx(&mut *conn, message_id).await? else {
            return Ok(Err(InteractionRefused::NotFound));
        };
        return Ok(Ok(DeletedMessage {
            message,
            already_deleted: true,
        }));
    }
    let deleted = make_tombstone_in_tx(&mut *conn, workspace_id, message_id).await?;
    Ok(deleted.ok_or(InteractionRefused::NotFound))
}

/// Would [`delete_message_in_tx`] take this message down for `actor_member_id`? Without a lock and without a reason: it
/// is asked before the runs behind the message are ended, which comes before the message is locked. The delete itself
/// judges again.
pub async fn is_own_live_message_in_tx(
    conn: &mut PgConnection,
    message_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    let own: Option<Uuid> = sqlx::query_scalar(
        "SELECT channel_id FROM message \
          WHERE id = $1 AND author_member_id = $2 \
            AND (type <> 'system' OR props->>'kind' = $3) \
            AND deleted_at IS NULL AND state <> 'deleted'",
    )
    .bind(message_id)
    .bind(actor_member_id)
    .bind(crate::huddle::HUDDLE_RECORD_KIND)
    .fetch_optional(&mut *conn)
    .await?;
    match own {
        Some(channel_id) => is_channel_member(&mut *conn, channel_id, actor_member_id).await,
        None => Ok(false),
    }
}

/// Take one message down from the reports desk (ADR-0241 D7, #8175). What is left is what a delete by the author leaves. A
/// message that was deleted when a delete still kept its `props` loses them now.
///
/// **It asks nothing about the caller**, neither the seat in the room nor the authorship. Whoever calls it has just been
/// told by `momo_db::moderation::close_case_in_tx`, in this transaction, that this person takes down this message.
/// `None`: there is no such message.
pub async fn take_down_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Option<DeletedMessage>, DbError> {
    let Some(locked) = lock_message_in_tx(&mut *conn, message_id).await? else {
        return Ok(None);
    };
    if !locked.is_deleted() {
        return make_tombstone_in_tx(&mut *conn, workspace_id, message_id).await;
    }
    forget_props_in_tx(&mut *conn, message_id).await?;
    Ok(reread_interaction_in_tx(&mut *conn, message_id)
        .await?
        .map(|message| DeletedMessage {
            message,
            already_deleted: true,
        }))
}

/// Leave nothing in `props` but the closed list of [`crate::kept_props`]. The caller holds the row.
async fn forget_props_in_tx(conn: &mut PgConnection, message_id: Uuid) -> Result<(), DbError> {
    let props: Option<Value> = sqlx::query_scalar("SELECT props FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    if let Some(props) = props {
        sqlx::query("UPDATE message SET props = $2 WHERE id = $1")
            .bind(message_id)
            .bind(crate::kept_props::kept_props(&props))
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// The one place a message becomes a tombstone. The caller holds its row. Its `props` go with its body, whoever deletes it
/// (ADR-0241 D7 ①): the words of a card are in them.
async fn make_tombstone_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Option<DeletedMessage>, DbError> {
    forget_props_in_tx(&mut *conn, message_id).await?;
    let sql = format!(
        "UPDATE message \
            SET state = 'deleted', body = NULL, deleted_at = clock_timestamp() \
          WHERE id = $1 \
        RETURNING {INTERACTION_COLS}"
    );
    let row = sqlx::query(&sql)
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let projection = decode_interaction(&row)?;

    sqlx::query("DELETE FROM reaction WHERE message_id = $1")
        .bind(message_id)
        .execute(&mut *conn)
        .await?;

    // …and its pin, for the same reason (이슈 #1112). A tombstone left pinned
    // would hold a slot against `CHANNEL_PIN_LIMIT` and draw an empty row in the
    // channel header. **No `message.unpinned` is published**: the client already
    // receives `message.deleted` for this id and drops the pin on it, so a second
    // frame would describe the same event twice.
    sqlx::query("DELETE FROM message_pin WHERE message_id = $1")
        .bind(message_id)
        .execute(&mut *conn)
        .await?;

    let payload = build_message_deleted_payload(workspace_id, &projection);
    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(projection.message.channel_id),
    )
    .await?;
    crate::memory::notify_memory_digest_regen_in_tx(
        &mut *conn,
        workspace_id,
        projection.message.channel_id,
    )
    .await?;
    Ok(Some(DeletedMessage {
        message: projection,
        already_deleted: false,
    }))
}

/// `PUT`/`DELETE …/messages/{id}/reactions/{emoji}` — toggle one member's
/// reaction.
///
/// **Idempotent by construction.** Adding a reaction that already exists is a
/// success that changes nothing: the pre-read plus `ON CONFLICT
/// (message_id, member_id, emoji) DO NOTHING` means a duplicate PUT can never
/// surface the unique-violation as a 500, which is the failure mode a
/// double-tapped emoji produces in practice. Removing one that is not there is
/// the same shape.
///
/// Note the asymmetry on a tombstone: **adding** is refused, **removing** is
/// allowed. Swift's guard is `if adding, row.state == "deleted" …`
/// (:823-825), and it is right — a member must be able to withdraw a reaction
/// from a message whose author deleted it (in practice the delete already
/// removed the rows, so this only ever runs against a message tombstoned by an
/// older code path).
///
/// Author-agnostic on purpose: anyone in the channel may react. There is no
/// authorship gate here at all, and no agent branch either — an agent member
/// reacts through this exact statement (invariant #5).
///
/// `blocks` is this server's list of sticker set pictures nobody may see (ADR-0218 §23.4): one of them is
/// to an addition what a hidden expression is. Withdrawal does not ask.
pub async fn set_reaction_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    member_id: Uuid,
    emoji: &str,
    action: ReactionAction,
    blocks: &StickerBlocks,
) -> Result<Result<ReactionDelta, InteractionRefused>, DbError> {
    let locked =
        match lock_and_authorize_write(&mut *conn, workspace_id, message_id, member_id).await? {
            Ok(locked) => locked,
            Err(refused) => return Ok(Err(refused)),
        };
    if action == ReactionAction::Added && locked.is_deleted() {
        return Ok(Err(InteractionRefused::ReactDeleted));
    }
    // ADR-0218 D1, model (a): only a WHOLE, exact active name may be newly
    // added. The SHARE lock linearizes addition with immediate report/hide.
    // Withdrawal never requires the expression to remain active.
    if action == ReactionAction::Added
        && emoji.len() > 2
        && emoji.starts_with(':')
        && emoji.ends_with(':')
    {
        let name = &emoji[1..emoji.len() - 1];
        let active = sqlx::query(&format!(
            "SELECT e.id FROM expression e WHERE e.workspace_id=$1 AND e.name=$2 \
             AND e.status='active' AND NOT {} FOR SHARE OF e",
            blocked_expression_sql(3)
        ))
        .bind(workspace_id)
        .bind(name)
        .bind(blocks.keys())
        .fetch_optional(&mut *conn)
        .await?;
        if active.is_none() {
            return Ok(Err(InteractionRefused::NotFound));
        }
    }

    let changed = match action {
        ReactionAction::Added => {
            let existing: Option<i32> = sqlx::query_scalar(
                "SELECT 1 FROM reaction \
                  WHERE message_id = $1 AND member_id = $2 AND emoji = $3 \
                  LIMIT 1",
            )
            .bind(message_id)
            .bind(member_id)
            .bind(emoji)
            .fetch_optional(&mut *conn)
            .await?;
            if existing.is_some() {
                false
            } else {
                let count: i64 =
                    sqlx::query_scalar("SELECT count(*) FROM reaction WHERE message_id = $1")
                        .bind(message_id)
                        .fetch_one(&mut *conn)
                        .await?;
                if count >= MESSAGE_REACTION_LIMIT {
                    return Ok(Err(InteractionRefused::ReactionLimit));
                }
                let inserted: Option<Uuid> = sqlx::query_scalar(
                    "INSERT INTO reaction (workspace_id, message_id, member_id, emoji) \
                     VALUES ($1, $2, $3, $4) \
                     ON CONFLICT (message_id, member_id, emoji) DO NOTHING \
                     RETURNING id",
                )
                .bind(workspace_id)
                .bind(message_id)
                .bind(member_id)
                .bind(emoji)
                .fetch_optional(&mut *conn)
                .await?;
                inserted.is_some()
            }
        }
        ReactionAction::Removed => {
            let removed: Option<Uuid> = sqlx::query_scalar(
                "DELETE FROM reaction \
                  WHERE message_id = $1 AND member_id = $2 AND emoji = $3 \
                RETURNING id",
            )
            .bind(message_id)
            .bind(member_id)
            .bind(emoji)
            .fetch_optional(&mut *conn)
            .await?;
            removed.is_some()
        }
    };

    let delta = ReactionDelta {
        action,
        message_id,
        member_id,
        emoji: emoji.to_string(),
        seq: locked.seq,
        channel_id: locked.channel_id,
        changed,
    };
    if changed {
        let payload = build_reaction_payload(workspace_id, &delta);
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &payload,
            Some(locked.channel_id),
        )
        .await?;
    }
    Ok(Ok(delta))
}

/// `message id -> emoji -> member ids`, the cold-load projection (Swift
/// `reactionSnapshot`, :901-936).
///
/// Tombstoned messages are excluded: their reactions were deleted with them, so
/// a row here would be a leftover from an older code path, and reporting it
/// would draw a count on a message whose body is gone.
///
/// `BTreeMap`/sorted members rather than a hash map so the response is
/// byte-stable — the same request twice produces the same body, which is what
/// makes it cacheable and diffable. Swift gets the same ordering from its
/// `ORDER BY r.message_id, r.emoji, r.member_id`.
pub type ReactionSnapshot = BTreeMap<String, BTreeMap<String, Vec<String>>>;

/// [`set_reaction_in_tx`] for a caller limited to chosen channels (ADR-0216 증보 D18 2 · D21):
/// a message whose channel is outside the restriction — or listed but no longer joined — is
/// [`InteractionRefused::NotFound`], the answer a message that does not exist gets, before the
/// membership, archive and deleted checks can tell the two apart. Unrestricted, it is
/// [`set_reaction_in_tx`] unchanged.
#[allow(clippy::too_many_arguments)]
pub async fn set_reaction_within_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    member_id: Uuid,
    emoji: &str,
    action: ReactionAction,
    restriction: ChannelRestriction<'_>,
    blocks: &StickerBlocks,
) -> Result<Result<ReactionDelta, InteractionRefused>, DbError> {
    if restriction != ChannelRestriction::Unrestricted {
        let Some(locked) = lock_message_in_tx(&mut *conn, message_id).await? else {
            return Ok(Err(InteractionRefused::NotFound));
        };
        let member = is_channel_member(&mut *conn, locked.channel_id, member_id).await?;
        if !restriction.reaches(locked.channel_id, member) {
            return Ok(Err(InteractionRefused::NotFound));
        }
    }
    set_reaction_in_tx(
        conn,
        workspace_id,
        message_id,
        member_id,
        emoji,
        action,
        blocks,
    )
    .await
}

/// Read a channel's whole reaction snapshot. Membership is the caller's gate
/// (the route runs it inside the same transaction), matching every other
/// channel-scoped read in this crate.
pub async fn channel_reaction_snapshot(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<ReactionSnapshot, DbError> {
    let rows = sqlx::query(
        "SELECT r.message_id, r.emoji, r.member_id \
           FROM reaction r \
           JOIN message m ON m.id = r.message_id \
          WHERE m.channel_id = $1 \
            AND m.deleted_at IS NULL \
            AND m.state <> 'deleted' \
          ORDER BY r.message_id, r.emoji, r.member_id",
    )
    .bind(channel_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut snapshot: ReactionSnapshot = BTreeMap::new();
    for row in &rows {
        let message_id: Uuid = row.try_get("message_id")?;
        let emoji: String = row.try_get("emoji")?;
        let member_id: Uuid = row.try_get("member_id")?;
        snapshot
            .entry(message_id.to_string().to_uppercase())
            .or_default()
            .entry(emoji)
            .or_default()
            .push(member_id.to_string().to_uppercase());
    }
    Ok(snapshot)
}

// ---------------------------------------------------------------------------
// PIN (이슈 #1112) — reaction's shape, one axis different
// ---------------------------------------------------------------------------

/// Which way a pin moved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinAction {
    Pinned,
    Unpinned,
}

impl PinAction {
    /// The wire token, and also the `message.<action>` event suffix.
    pub fn as_wire_label(self) -> &'static str {
        match self {
            PinAction::Pinned => "pinned",
            PinAction::Unpinned => "unpinned",
        }
    }
}

/// One entry of a channel's pin list — the pin **and enough of the message to
/// draw it**.
///
/// The message half is here rather than left to a second read because the
/// surface this feeds is a header list of messages that are, by definition, not
/// the ones on screen: a pin is most useful for a message scrolled far away, so
/// a projection that carried only ids would force a lookup that misses.
///
/// The same struct is what [`build_pin_payload`] puts on the wire, which is the
/// point — a client that applies `message.pinned` ends up with byte-identical
/// state to one that re-read the list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedMessage {
    pub message_id: Uuid,
    pub channel_id: Uuid,
    /// The pinned message's own seq. The pin does not mint one — see the module
    /// docs, point 1.
    pub seq: i64,
    pub author_member_id: Uuid,
    pub message_type: String,
    pub state: String,
    /// `None` only for a row an older code path tombstoned without sweeping its
    /// pin; [`channel_pins`] filters those out.
    pub body: Option<String>,
    pub created_at: DateTime<Utc>,
    pub pinned_by: Uuid,
    pub pinned_at: DateTime<Utc>,
    /// Guest-safe nameless replacement body for server-written non-owner notices
    /// (#6521). Internal read metadata; never serialized.
    guest_redacted_body: Option<&'static str>,
}

impl PinnedMessage {
    /// Replace `body` with the guest-safe nameless sentence when this pinned row
    /// is a server-written non-owner notice (#6521).
    pub fn redact_for_guest(&mut self) {
        if let Some(redacted) = self.guest_redacted_body {
            self.body = Some(redacted.to_string());
        }
    }
    /// The wire object, snake_case like every other broadcast payload.
    ///
    /// **Ids are lowercase here**, unlike the reaction wire. That uppercase is a
    /// Swift `uuidString` legacy the reaction path reproduces for the shipped
    /// macOS client ([`ReactionDelta::message_id_wire`]); pin is a new surface
    /// with no client to keep compatible, so it uses the same lowercase form as
    /// every other message id in the API.
    fn to_wire(&self) -> Value {
        json!({
            "message_id": self.message_id,
            "channel_id": self.channel_id,
            "seq": self.seq,
            "author_member_id": self.author_member_id,
            "type": self.message_type,
            "state": self.state,
            "body": self.body,
            "created_at_ms": self.created_at.timestamp_millis(),
            "pinned_by": self.pinned_by,
            "pinned_at_ms": self.pinned_at.timestamp_millis(),
        })
    }
}

/// The pin delta a mutation answers with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinDelta {
    pub action: PinAction,
    pub message_id: Uuid,
    pub channel_id: Uuid,
    /// The pinned message's seq, reused by the broadcast (never a new one).
    pub seq: i64,
    /// `false` when the row was already in the requested state — a duplicate PUT
    /// or a DELETE of a pin that was not there. The call still **succeeds**
    /// (idempotent), but it broadcasts and audits nothing.
    pub changed: bool,
    /// The list entry, on an effective pin only. `None` for an unpin (there is
    /// nothing left to draw) and for a no-op.
    pub pinned: Option<PinnedMessage>,
}

/// The `message.pinned` / `message.unpinned` payload.
///
/// `ts` is wall-clock now, not the message's: the message did not change, the
/// pin happened now. `seq` is still the message's — see the module docs.
///
/// `message.pinned` carries the whole list entry so a header list can insert it
/// without re-reading; `message.unpinned` carries the id alone, because removal
/// needs no projection and re-broadcasting a body on the way out would be the
/// mistake [`build_message_deleted_payload`] avoids.
pub fn build_pin_payload(workspace_id: Uuid, delta: &PinDelta) -> Value {
    let payload = match (&delta.pinned, delta.action) {
        (Some(pinned), PinAction::Pinned) => pinned.to_wire(),
        _ => json!({
            "message_id": delta.message_id,
            "channel_id": delta.channel_id,
        }),
    };
    interaction_envelope(
        workspace_id,
        delta.channel_id,
        &format!("message.{}", delta.action.as_wire_label()),
        Utc::now().timestamp_millis(),
        delta.seq,
        payload,
    )
}

/// The `message`/`message_pin` columns a pin list entry is decoded from.
const PIN_COLS: &str = "p.message_id, p.channel_id, p.pinned_by, p.pinned_at, \
     m.seq, m.author_member_id, m.type::text AS message_type, m.state::text AS state, \
     m.body, m.props AS message_props, m.created_at";

fn decode_pin(row: &sqlx::postgres::PgRow) -> Result<PinnedMessage, sqlx::Error> {
    let props: Value = row.try_get("message_props")?;
    let guest_redacted_body = crate::message::guest_redacted_subscription_notice_body(&props);
    Ok(PinnedMessage {
        message_id: row.try_get("message_id")?,
        channel_id: row.try_get("channel_id")?,
        seq: row.try_get("seq")?,
        author_member_id: row.try_get("author_member_id")?,
        message_type: row.try_get("message_type")?,
        state: row.try_get("state")?,
        // The pin list is a list of copies: the link stays on the message itself (#4965).
        body: crate::invite_link::mask_body(row.try_get("body")?),
        created_at: row.try_get("created_at")?,
        pinned_by: row.try_get("pinned_by")?,
        pinned_at: row.try_get("pinned_at")?,
        guest_redacted_body,
    })
}

/// `PUT`/`DELETE …/messages/{id}/pin` — pin or unpin a message in its channel.
///
/// **A pin is the channel's fact, not the pinner's.** `message_pin` is unique on
/// `message_id` alone (not on `(message, member)` the way `reaction` is), so two
/// people pinning the same message produce one header row, and **any** channel
/// member may unpin — including one who did not pin it. Requiring the pinner
/// would strand every pin whose author left the workspace, and a pin is not
/// property. `pinned_by` records where it came from; it grants nothing.
///
/// **Idempotent by construction**, exactly like [`set_reaction_in_tx`]: the
/// insert is `ON CONFLICT (message_id) DO NOTHING` and the delete reports
/// whether a row was there. A double-tapped "고정하기" is a 200, never a
/// unique-violation 500.
///
/// Note the asymmetry on a tombstone, and it is the reaction path's: **pinning**
/// a deleted message is refused, **unpinning** one is allowed. The delete sweep
/// normally removes the row already, so the unpin branch only ever runs against
/// a pin left by an older code path — and a member must be able to clear it.
///
/// **The channel advisory is what makes the cap real.** The message row lock
/// [`lock_and_authorize`] takes serializes two pins *of the same message*, which
/// is not the race the cap has: two members pinning two *different* messages
/// would both read `count = 99` and both insert. The advisory is keyed on the
/// channel — the axis the cap is counted on — and is taken only on the insert
/// branch, so an unpin never waits behind a pin. The trigger in migration 062
/// remains the authority; this only ensures the friendly 409 is the one callers
/// actually see.
pub async fn set_pin_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    member_id: Uuid,
    action: PinAction,
) -> Result<Result<PinDelta, InteractionRefused>, DbError> {
    let locked = match lock_and_authorize(&mut *conn, message_id, member_id).await? {
        Ok(locked) => locked,
        Err(refused) => return Ok(Err(refused)),
    };
    // ADR-0241 D6 (#8175): a pin points everybody in the conversation at a line, so it is something new. Taking one off is not.
    if action == PinAction::Pinned
        && crate::archive_guard::channel_door_in_tx(&mut *conn, locked.channel_id)
            .await?
            .dm
        && dm_unavailable_to_in_tx(&mut *conn, workspace_id, locked.channel_id, member_id).await?
    {
        return Ok(Err(InteractionRefused::DmUnavailable));
    }
    if action == PinAction::Pinned && locked.is_deleted() {
        return Ok(Err(InteractionRefused::PinDeleted));
    }

    let mut pinned_entry = None;
    let changed = match action {
        PinAction::Pinned => {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
                .bind(format!("message_pin:{}", locked.channel_id))
                .execute(&mut *conn)
                .await?;

            let existing: Option<i32> =
                sqlx::query_scalar("SELECT 1 FROM message_pin WHERE message_id = $1 LIMIT 1")
                    .bind(message_id)
                    .fetch_optional(&mut *conn)
                    .await?;
            if existing.is_some() {
                false
            } else {
                let count: i64 =
                    sqlx::query_scalar("SELECT count(*) FROM message_pin WHERE channel_id = $1")
                        .bind(locked.channel_id)
                        .fetch_one(&mut *conn)
                        .await?;
                if count >= CHANNEL_PIN_LIMIT {
                    return Ok(Err(InteractionRefused::PinLimit));
                }
                let sql = format!(
                    "WITH inserted AS ( \
                       INSERT INTO message_pin (workspace_id, channel_id, message_id, pinned_by) \
                       VALUES ($1, $2, $3, $4) \
                       ON CONFLICT (message_id) DO NOTHING \
                       RETURNING message_id, channel_id, pinned_by, pinned_at \
                     ) \
                     SELECT {PIN_COLS} FROM inserted p JOIN message m ON m.id = p.message_id"
                );
                let row = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(locked.channel_id)
                    .bind(message_id)
                    .bind(member_id)
                    .fetch_optional(&mut *conn)
                    .await?;
                match row {
                    Some(row) => {
                        pinned_entry = Some(decode_pin(&row)?);
                        true
                    }
                    None => false,
                }
            }
        }
        PinAction::Unpinned => {
            let removed: Option<Uuid> =
                sqlx::query_scalar("DELETE FROM message_pin WHERE message_id = $1 RETURNING id")
                    .bind(message_id)
                    .fetch_optional(&mut *conn)
                    .await?;
            removed.is_some()
        }
    };

    let delta = PinDelta {
        action,
        message_id,
        channel_id: locked.channel_id,
        seq: locked.seq,
        changed,
        pinned: pinned_entry,
    };
    if changed {
        let payload = build_pin_payload(workspace_id, &delta);
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &payload,
            Some(locked.channel_id),
        )
        .await?;
    }
    Ok(Ok(delta))
}

/// `GET …/channels/{ch}/pins` — a channel's pin list, newest pin first.
///
/// Membership is the caller's gate (the route runs it in the same transaction),
/// matching every other channel-scoped read in this crate.
///
/// Tombstones are excluded for the same reason the reaction snapshot excludes
/// them: the delete path sweeps the pin, so a surviving row is a leftover, and
/// drawing it would put a header entry on text nobody can read.
///
/// `pinned_at DESC` — the order the channel index is built on, and the one a
/// header list wants: the thing someone just pinned is the thing being talked
/// about.
pub async fn channel_pins(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<Vec<PinnedMessage>, DbError> {
    let sql = format!(
        "SELECT {PIN_COLS} \
           FROM message_pin p \
           JOIN message m ON m.id = p.message_id \
          WHERE p.channel_id = $1 \
            AND m.deleted_at IS NULL \
            AND m.state <> 'deleted' \
          ORDER BY p.pinned_at DESC, p.message_id"
    );
    let rows = sqlx::query(&sql)
        .bind(channel_id)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(|row| decode_pin(row).map_err(DbError::from))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR-0204 증보 1 D8-a (#3987): only a block that is still `streaming: true` is a stream
    /// the next final write would CLOSE — and so only that one earns the closing push
    /// candidate. A message that never streamed, a block already closed, and lookalikes
    /// (`"true"` as text, a non-object block) are not open.
    #[test]
    fn only_a_block_that_says_streaming_true_is_an_open_stream() {
        let open = json!({ STREAM_PROPS_KEY: { "rev": 3, "streaming": true } });
        assert!(stream_is_open(&open));
        let closed = json!({ STREAM_PROPS_KEY: { "rev": 4, "streaming": false } });
        assert!(!stream_is_open(&closed));
        let stopped =
            json!({ STREAM_PROPS_KEY: { "rev": 4, "streaming": false, "outcome": "cancelled" } });
        assert!(!stream_is_open(&stopped));
        assert!(!stream_is_open(&json!({})), "a message that never streamed");
        assert!(!stream_is_open(&json!({ STREAM_PROPS_KEY: {} })), "no flag");
        assert!(!stream_is_open(
            &json!({ STREAM_PROPS_KEY: { "streaming": "true" } })
        ));
        assert!(!stream_is_open(&json!({ STREAM_PROPS_KEY: "streaming" })));
        assert!(!stream_is_open(&json!({ STREAM_PROPS_KEY: null })));
    }

    /// ADR-0204 증보 1 D8-a (#3987): a provisional freeze is a block the writer has closed
    /// for now and says it will reopen. It is told apart from a real close by one server-owned
    /// key, and only that key — `streaming: false` with `outcome: failed` is also what a turn
    /// that really failed leaves.
    #[test]
    fn a_provisional_freeze_is_the_block_that_carries_the_marker() {
        let frozen = json!({
            STREAM_PROPS_KEY: { "rev": 4, "streaming": false, "outcome": "failed", "provisional": true }
        });
        assert!(stream_is_provisional(&frozen));
        assert!(!stream_is_open(&frozen), "it is closed, not streaming");
        assert!(stream_awaits_its_end(&frozen));

        let failed_for_good = json!({
            STREAM_PROPS_KEY: { "rev": 4, "streaming": false, "outcome": "failed" }
        });
        assert!(
            !stream_is_provisional(&failed_for_good) && !stream_awaits_its_end(&failed_for_good),
            "the same words without the marker are the end of a turn that failed"
        );
        let open = json!({ STREAM_PROPS_KEY: { "rev": 3, "streaming": true } });
        assert!(!stream_is_provisional(&open) && stream_awaits_its_end(&open));
        for lookalike in [
            json!({}),
            json!({ STREAM_PROPS_KEY: {} }),
            json!({ STREAM_PROPS_KEY: { "provisional": "true" } }),
            json!({ STREAM_PROPS_KEY: { "provisional": false } }),
            json!({ STREAM_PROPS_KEY: "provisional" }),
            json!({ "provisional": true }),
        ] {
            assert!(
                !stream_is_provisional(&lookalike) && !stream_awaits_its_end(&lookalike),
                "{lookalike}"
            );
        }
    }

    /// ADR-0204 증보 1 D8-a (#3987): which writes END a streamed answer, over every write
    /// (final or not, provisional or not) against every state a block can be in. A final,
    /// non-provisional write ends the answer when the block is still to be ended — open, or
    /// frozen provisionally and never reopened — and only then. The provisional freeze of a
    /// retried turn is the case that decides the push: count it as an end and the half answer
    /// is announced between two attempts; fail to count the later close of a frozen block as
    /// an end and a turn whose retries never reopen the stream is never announced at all.
    #[test]
    fn only_a_final_non_provisional_write_of_a_block_awaiting_its_end_ends_the_answer() {
        let open = json!({ STREAM_PROPS_KEY: { "rev": 3, "streaming": true } });
        let frozen = json!({
            STREAM_PROPS_KEY: { "rev": 4, "streaming": false, "outcome": "failed", "provisional": true }
        });
        let closed = json!({ STREAM_PROPS_KEY: { "rev": 5, "streaming": false } });
        let plain = json!({ "source": "agent_worker.final_text.v0" });
        let write =
            |is_final: bool, provisional: bool, outcome: Option<StreamCloseOutcome>| StreamEdit {
                rev: 9,
                is_final,
                outcome,
                provisional,
                over_rest: false,
                refuse_closed: false,
            };

        for (name, state, ends) in [
            ("open", &open, true),
            ("provisionally frozen", &frozen, true),
            ("closed", &closed, false),
            ("never streamed", &plain, false),
        ] {
            // the end of a turn — normal, stopped or failed
            assert_eq!(
                ends_the_answer(&write(true, false, None), state),
                ends,
                "{name}"
            );
            for outcome in [StreamCloseOutcome::Cancelled, StreamCloseOutcome::Failed] {
                assert_eq!(
                    ends_the_answer(&write(true, false, Some(outcome)), state),
                    ends,
                    "{name} / {outcome:?}"
                );
            }
            // a pause is never the end, whatever it lands on
            assert!(
                !ends_the_answer(&write(true, true, Some(StreamCloseOutcome::Failed)), state),
                "{name}: a provisional freeze"
            );
            assert!(!ends_the_answer(&write(true, true, None), state), "{name}");
            // a slice is never an end
            assert!(
                !ends_the_answer(&write(false, false, None), state),
                "{name}: a slice"
            );
            assert!(
                !ends_the_answer(&write(false, true, None), state),
                "{name}: a slice"
            );
        }
    }

    /// ADR-0155 — the outcome vocabulary is closed, and its two spellings are
    /// the ones the ADR and the OpenAPI enum name.
    ///
    /// The round trip is the load-bearing half: `wire()` writes the value into a
    /// message's props and `from_wire` reads it off an incoming PATCH, so a
    /// divergence between them would let a producer set a value the server can
    /// never parse back — and every client would then render a stopped answer as
    /// a finished one.
    #[test]
    fn the_stream_outcome_vocabulary_is_two_words_and_closed() {
        assert_eq!(StreamCloseOutcome::Cancelled.wire(), "cancelled");
        assert_eq!(StreamCloseOutcome::Failed.wire(), "failed");
        for outcome in [StreamCloseOutcome::Cancelled, StreamCloseOutcome::Failed] {
            assert_eq!(StreamCloseOutcome::from_wire(outcome.wire()), Some(outcome));
        }
        // Everything else is refused rather than stored. An unknown token in a
        // message's props renders as silence in every client, which is exactly
        // the "a half-answer wearing a whole answer's clothes" failure this
        // field exists to prevent.
        for unknown in ["", "Cancelled", "abandoned", "stopped", "timed_out", "null"] {
            assert_eq!(
                StreamCloseOutcome::from_wire(unknown),
                None,
                "{unknown:?} is not part of the vocabulary"
            );
        }
    }

    fn stored(seq: i64) -> StoredMessage {
        StoredMessage {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            channel_id: Uuid::from_u128(3),
            seq,
            hlc_ts: 1_700_000_000_000,
            hlc_count: 0,
            author_member_id: Uuid::from_u128(5),
            message_type: crate::message::MessageType::Text,
            state: "edited".into(),
            body: Some("after".into()),
            props: Value::Object(Map::new()),
            root_id: None,
            reply_to_id: Some(Uuid::from_u128(9)),
            created_at: DateTime::from_timestamp_millis(1_700_000_000_000).expect("timestamp"),
            edited_at: DateTime::from_timestamp_millis(1_700_000_777_000),
            deleted_at: None,
            sent_via: None,
            also_in_channel: false,
        }
    }

    fn projection(seq: i64) -> InteractionMessage {
        InteractionMessage {
            message: stored(seq),
            run_id: None,
            client_msg_id: Some(Uuid::from_u128(9)),
        }
    }

    /// **The invariant this whole module exists under.** Every interaction
    /// broadcast reuses the target's seq — a reaction is not a message and must
    /// not advance any cursor.
    #[test]
    fn every_interaction_broadcast_reuses_the_targets_seq() {
        let workspace = Uuid::from_u128(2);
        let edited = build_message_edited_payload(workspace, &projection(41));
        assert_eq!(edited["data"]["seq"], json!(41));

        let mut deleted_projection = projection(41);
        deleted_projection.message.deleted_at = DateTime::from_timestamp_millis(1_700_000_888_000);
        let deleted = build_message_deleted_payload(workspace, &deleted_projection);
        assert_eq!(deleted["data"]["seq"], json!(41));

        let delta = ReactionDelta {
            action: ReactionAction::Added,
            message_id: Uuid::from_u128(1),
            member_id: Uuid::from_u128(5),
            emoji: "👍".into(),
            seq: 41,
            channel_id: Uuid::from_u128(3),
            changed: true,
        };
        assert_eq!(
            build_reaction_payload(workspace, &delta)["data"]["seq"],
            json!(41)
        );
    }

    /// A `version` would be silently dropped by Centrifugo (the target's own
    /// `message.new` already claimed that number), so the edit would never
    /// reach a connected client.
    #[test]
    fn no_interaction_broadcast_carries_a_version() {
        let workspace = Uuid::from_u128(2);
        for payload in [
            build_message_edited_payload(workspace, &projection(7)),
            build_message_deleted_payload(workspace, &projection(7)),
            build_reaction_payload(
                workspace,
                &ReactionDelta {
                    action: ReactionAction::Removed,
                    message_id: Uuid::from_u128(1),
                    member_id: Uuid::from_u128(5),
                    emoji: "🎉".into(),
                    seq: 7,
                    channel_id: Uuid::from_u128(3),
                    changed: true,
                },
            ),
        ] {
            assert!(
                payload.get("version").is_none(),
                "a versioned interaction publish is dropped by Centrifugo: {payload}"
            );
            assert!(
                payload["idempotency_key"].as_str().is_some(),
                "idempotency rides on the key alone: {payload}"
            );
        }
    }

    /// A tombstone must not put the erased body back on the wire.
    #[test]
    fn the_delete_payload_carries_only_the_id() {
        let payload = build_message_deleted_payload(Uuid::from_u128(2), &projection(3));
        let inner = &payload["data"]["payload"];
        assert_eq!(inner["message_id"], json!(Uuid::from_u128(1)));
        assert_eq!(
            inner.as_object().expect("object").len(),
            1,
            "the deleted body must not travel with its own tombstone: {inner}"
        );
    }

    /// `message.edited` keeps `props` even when empty — an omitted `props` on an
    /// edit is indistinguishable from an edit that cleared them.
    #[test]
    fn the_edit_payload_always_carries_props() {
        let payload = build_message_edited_payload(Uuid::from_u128(2), &projection(3));
        let inner = &payload["data"]["payload"];
        assert_eq!(inner["props"], json!({}));
        assert_eq!(inner["state"], json!("edited"));
        assert_eq!(inner["body"], json!("after"));
        assert_eq!(inner["edited_at_ms"], json!(1_700_000_777_000_i64));
        assert_eq!(inner["deleted_at_ms"], Value::Null);
        assert_eq!(
            payload["data"]["ts"],
            json!(1_700_000_777_000_i64),
            "ts is the edit's own instant, not the original hlc"
        );
    }

    /// ADR-0216 D8 — an edit re-publishes the whole message, so a developer token's marker
    /// rides it (the author's edit keeps the marker on the row and on the wire); a message
    /// without one keeps the edit frame it always had, with no `sent_via` key at all.
    #[test]
    fn the_edit_payload_keeps_the_sent_via_marker_and_adds_none_to_a_plain_message() {
        let plain = build_message_edited_payload(Uuid::from_u128(2), &projection(3));
        assert!(
            plain["data"]["payload"].get("sent_via").is_none(),
            "{plain}"
        );

        let mut marked = projection(3);
        marked.message.sent_via = Some(crate::message::SentVia::Dev);
        let payload = build_message_edited_payload(Uuid::from_u128(2), &marked);
        assert_eq!(payload["data"]["payload"]["sent_via"], json!("dev"));
        assert_eq!(payload["data"]["payload"]["body"], json!("after"));
    }

    /// #1130 전제① — a message that has never streamed reads as revision `0`,
    /// and so does one whose marker is garbage. `0` is the floor the strictly-
    /// greater rule stands on; if a malformed marker read as anything else, a
    /// producer could be locked out of its own message by junk in `props`.
    #[test]
    fn a_message_that_never_streamed_is_revision_zero() {
        assert_eq!(stored_stream_rev(&json!({})), 0);
        assert_eq!(stored_stream_rev(&json!({ "tool_name": "grep" })), 0);
        assert_eq!(stored_stream_rev(&json!({ STREAM_PROPS_KEY: {} })), 0);
        assert_eq!(
            stored_stream_rev(&json!({ STREAM_PROPS_KEY: "not an object" })),
            0
        );
        assert_eq!(
            stored_stream_rev(&json!({ STREAM_PROPS_KEY: { "rev": "3" } })),
            0,
            "a string revision is not a revision"
        );
        assert_eq!(
            stored_stream_rev(&json!({ STREAM_PROPS_KEY: { "rev": 17, "streaming": false } })),
            17
        );
    }

    /// #1166 — the page read's question, asked of props exactly as the client
    /// asks it.
    ///
    /// The three refusals are the three ways this could quietly over-answer:
    /// a row that never streamed, a row whose stream is already closed (its
    /// `outcome` is the answer, and asking the run again could contradict it),
    /// and a `run_id` that is not a run id at all.
    #[test]
    fn only_a_still_open_stream_names_a_run_to_ask_about() {
        let run = Uuid::from_u128(0x5150);
        let open = json!({
            STREAM_PROPS_KEY: { "rev": 9, "streaming": true },
            "run_id": run.to_string(),
        });
        assert_eq!(open_stream_run_id(&open), Some(run));

        assert_eq!(
            open_stream_run_id(&json!({ "run_id": run.to_string() })),
            None,
            "a turn record carries a run id and never streamed"
        );
        assert_eq!(
            open_stream_run_id(&json!({
                STREAM_PROPS_KEY: { "rev": 9, "streaming": false, "outcome": "cancelled" },
                "run_id": run.to_string(),
            })),
            None,
            "a closed stream already says how it ended"
        );
        assert_eq!(
            open_stream_run_id(&json!({
                STREAM_PROPS_KEY: { "streaming": true },
                "run_id": run.to_string(),
            })),
            None,
            "no rev is no marker — the same test `streamMarker` makes"
        );
        assert_eq!(
            open_stream_run_id(&json!({
                STREAM_PROPS_KEY: { "rev": 9, "streaming": true },
                "run_id": "not-a-uuid",
            })),
            None
        );
        assert_eq!(
            open_stream_run_id(&json!({ STREAM_PROPS_KEY: { "rev": 9, "streaming": true } })),
            None
        );
    }

    /// #1130 전제① — the growing body reuses the **existing** `message.edited`
    /// frame, whole body and all, at the message's own seq. That is the whole
    /// reason no client has to re-read anything to render a slice: were the
    /// frame body-less, seventeen slices would be seventeen history round trips
    /// per turn per connected client.
    #[test]
    fn a_stream_slice_broadcasts_the_whole_body_at_the_targets_own_seq() {
        let mut streamed = projection(41);
        streamed.message.body = Some("답이 자라는 중".into());
        streamed.message.state = "sent".into();
        streamed.message.edited_at = None;
        streamed.message.props = json!({ STREAM_PROPS_KEY: { "rev": 3, "streaming": true } });

        let payload = build_message_edited_payload(Uuid::from_u128(2), &streamed);
        let inner = &payload["data"]["payload"];
        assert_eq!(payload["data"]["type"], json!("message.edited"));
        assert_eq!(payload["data"]["seq"], json!(41), "no new seq is consumed");
        assert_eq!(inner["body"], json!("답이 자라는 중"));
        assert_eq!(
            inner["state"],
            json!("sent"),
            "a growing answer has not been edited by anyone"
        );
        assert_eq!(inner["edited_at_ms"], Value::Null);
        assert_eq!(inner["props"][STREAM_PROPS_KEY]["rev"], json!(3));
        assert_eq!(
            inner["props"][STREAM_PROPS_KEY]["streaming"],
            json!(true),
            "the one bit a renderer needs: is more text coming"
        );
        assert_eq!(
            payload["data"]["ts"],
            json!(1_700_000_000_000_i64),
            "with no edited_at the frame falls back to the message's own hlc"
        );
    }

    /// Swift builds the reaction ids from `UUID.uuidString`, which is uppercase,
    /// unlike every `id::text` elsewhere in the API. Reproduced deliberately —
    /// see [`ReactionDelta::message_id_wire`].
    #[test]
    fn reaction_ids_are_uppercase_like_swifts_uuidstring() {
        let delta = ReactionDelta {
            action: ReactionAction::Added,
            message_id: Uuid::from_u128(0x1234_5678_9abc_def0),
            member_id: Uuid::from_u128(0x0fed_cba9_8765_4321),
            emoji: "✅".into(),
            seq: 1,
            channel_id: Uuid::from_u128(3),
            changed: true,
        };
        let wire = delta.message_id_wire();
        assert_eq!(wire, wire.to_uppercase());
        assert_eq!(wire, delta.message_id.to_string().to_uppercase());
        let payload = build_reaction_payload(Uuid::from_u128(2), &delta);
        assert_eq!(payload["data"]["type"], json!("reaction.added"));
        assert_eq!(payload["data"]["payload"]["action"], json!("added"));
        assert_eq!(payload["data"]["payload"]["message_id"], json!(wire));
        assert_eq!(payload["data"]["payload"]["emoji"], json!("✅"));
    }

    /// The Centrifugo channel string is the one Swift publishes on, uppercase
    /// on both halves, or the relay fans the edit out to nobody.
    #[test]
    fn the_broadcast_channel_matches_the_message_channel() {
        let workspace = Uuid::from_u128(2);
        let payload = build_message_edited_payload(workspace, &projection(3));
        assert_eq!(
            payload["channel"],
            json!(cent_channel(workspace, Uuid::from_u128(3)))
        );
        assert!(payload["idempotency_key"]
            .as_str()
            .expect("key")
            .contains(":message.edited:"));
    }

    #[test]
    fn emoji_validation_matches_swift_and_adds_the_control_char_rule() {
        assert_eq!(validate_reaction_emoji("👍"), Ok("👍"));
        // Untrimmed on the way through: Swift stores the raw segment.
        assert_eq!(validate_reaction_emoji(" 👍"), Ok(" 👍"));
        assert_eq!(validate_reaction_emoji(":shipit:"), Ok(":shipit:"));

        assert_eq!(
            validate_reaction_emoji(""),
            Err(ReactionEmojiInvalid::Empty)
        );
        assert_eq!(
            validate_reaction_emoji("   "),
            Err(ReactionEmojiInvalid::Empty)
        );
        assert_eq!(
            validate_reaction_emoji(&"a".repeat(33)),
            Err(ReactionEmojiInvalid::TooLong)
        );
        assert_eq!(
            validate_reaction_emoji(&"a".repeat(32)),
            Ok("a".repeat(32).as_str())
        );
        // Additive to Swift, and a strict narrowing.
        assert_eq!(
            validate_reaction_emoji("\u{7}"),
            Err(ReactionEmojiInvalid::ControlCharacter)
        );
        assert_eq!(
            validate_reaction_emoji("👍\n"),
            Err(ReactionEmojiInvalid::ControlCharacter)
        );
    }

    /// Both columns are written on a delete and either alone is a
    /// half-tombstone, so both must read as deleted.
    #[test]
    fn a_message_is_deleted_by_either_half_of_the_tombstone() {
        let base = LockedMessage {
            channel_id: Uuid::from_u128(3),
            author_member_id: Uuid::from_u128(5),
            seq: 1,
            state: "sent".into(),
            deleted_at: None,
            message_type: "text".into(),
            props_kind: None,
        };
        assert!(!base.is_deleted());
        assert!(!base.is_approval_card());
        assert!(!base.is_huddle_record());
        assert!(LockedMessage {
            message_type: "approval_request".into(),
            ..base.clone()
        }
        .is_approval_card());
        assert!(LockedMessage {
            message_type: "system".into(),
            props_kind: Some("huddle".into()),
            ..base.clone()
        }
        .is_huddle_record());
        assert!(!LockedMessage {
            message_type: "text".into(),
            props_kind: Some("huddle".into()),
            ..base.clone()
        }
        .is_huddle_record());
        assert!(!LockedMessage {
            message_type: "system".into(),
            props_kind: Some("other".into()),
            ..base.clone()
        }
        .is_huddle_record());
        assert!(LockedMessage {
            state: "deleted".into(),
            ..base.clone()
        }
        .is_deleted());
        assert!(LockedMessage {
            deleted_at: DateTime::from_timestamp_millis(1),
            ..base
        }
        .is_deleted());
    }

    /// #6436 — edit refusal order is authorship → server-owned (approval card, huddle record, any
    /// other system line, #8126) → deleted, shared by both ordinary and streaming edit paths.
    #[test]
    fn edit_refusal_order_matches_approval_cards_and_keeps_non_authors_blind() {
        let author = Uuid::from_u128(5);
        let stranger = Uuid::from_u128(6);
        let base = LockedMessage {
            channel_id: Uuid::from_u128(3),
            author_member_id: author,
            seq: 1,
            state: "sent".into(),
            deleted_at: None,
            message_type: "text".into(),
            props_kind: None,
        };
        let deleted_approval = LockedMessage {
            message_type: "approval_request".into(),
            state: "deleted".into(),
            deleted_at: DateTime::from_timestamp_millis(1),
            ..base.clone()
        };
        let deleted_huddle = LockedMessage {
            message_type: "system".into(),
            props_kind: Some("huddle".into()),
            state: "deleted".into(),
            deleted_at: DateTime::from_timestamp_millis(1),
            ..base.clone()
        };
        let system_line = LockedMessage {
            message_type: "system".into(),
            props_kind: Some("agent_invited".into()),
            ..base.clone()
        };
        let deleted_system_line = LockedMessage {
            state: "deleted".into(),
            deleted_at: DateTime::from_timestamp_millis(1),
            props_kind: None,
            ..system_line.clone()
        };
        let text_with_huddle_kind = LockedMessage {
            message_type: "text".into(),
            props_kind: Some("huddle".into()),
            ..base.clone()
        };
        let deleted_text_with_huddle_kind = LockedMessage {
            state: "deleted".into(),
            deleted_at: DateTime::from_timestamp_millis(1),
            ..text_with_huddle_kind.clone()
        };

        assert_eq!(base.edit_refusal(author), None);
        assert_eq!(
            deleted_approval.edit_refusal(stranger),
            Some(InteractionRefused::NotAuthorForEdit)
        );
        assert_eq!(
            deleted_huddle.edit_refusal(stranger),
            Some(InteractionRefused::NotAuthorForEdit)
        );
        assert_eq!(
            deleted_approval.edit_refusal(author),
            Some(InteractionRefused::ApprovalCardOwned)
        );
        assert_eq!(
            deleted_huddle.edit_refusal(author),
            Some(InteractionRefused::HuddleRecordOwned)
        );
        for line in [&system_line, &deleted_system_line] {
            assert_eq!(
                line.edit_refusal(author),
                Some(InteractionRefused::SystemLineOwned)
            );
            assert_eq!(
                line.edit_refusal(stranger),
                Some(InteractionRefused::NotAuthorForEdit)
            );
        }
        assert_eq!(text_with_huddle_kind.edit_refusal(author), None);
        assert_eq!(
            deleted_text_with_huddle_kind.edit_refusal(author),
            Some(InteractionRefused::EditDeleted)
        );
    }

    /// Each refusal keeps its own sentence: "you may not edit this" and "this is
    /// deleted" are different problems with different fixes.
    #[test]
    fn every_refusal_has_its_own_sentence() {
        let sentences: Vec<String> = [
            InteractionRefused::NotFound,
            InteractionRefused::NotAMember,
            InteractionRefused::NotAuthorForEdit,
            InteractionRefused::NotAuthorForDelete,
            InteractionRefused::EditDeleted,
            InteractionRefused::ApprovalCardOwned,
            InteractionRefused::HuddleRecordOwned,
            InteractionRefused::SystemLineOwned,
            InteractionRefused::ReactDeleted,
            InteractionRefused::ReactionLimit,
            InteractionRefused::EmptyBody,
        ]
        .into_iter()
        .map(|refused| refused.to_string())
        .collect();
        let mut unique = sentences.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), sentences.len(), "{sentences:?}");
        // The wordings a shipped client may already match on.
        assert_eq!(
            InteractionRefused::NotAMember.to_string(),
            "not a member of this channel"
        );
        assert_eq!(
            InteractionRefused::NotFound.to_string(),
            "message not found"
        );
    }
}
