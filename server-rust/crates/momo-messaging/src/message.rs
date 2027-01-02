//! Message write path — the spine of the messenger (D1 §3, D2 #1/#3/#4/#5).
//!
//! [`send_message_in_tx`] is the whole invariant story in one function, and it
//! mirrors Swift `MessageRoutes.swift:123-282` step for step:
//!
//! 1. **gapless seq (invariant #4).** Row-locks the channel's `channel_seq` row
//!    (`SELECT last_seq FROM channel_seq WHERE channel_id = $1 FOR NO KEY UPDATE`),
//!    attempts the idempotent message insert with `last_seq + 1`, and advances
//!    `channel_seq.last_seq` **only when a new row was inserted**.
//!    The row lock serializes concurrent sends to one channel, so seqs are
//!    contiguous and a deduped retry never bumps `channel_seq.last_seq`;
//!    `message_seq_uniq UNIQUE(channel_id, seq)` (`001_init.sql:184`) is the DB
//!    backstop if anyone ever swaps the lock for a non-serial scheme.
//! 2. **idempotency.** `ON CONFLICT (channel_id, author_member_id, client_msg_id)
//!    DO NOTHING` makes a retried send a no-op; on a 0-row insert we leave
//!    `channel_seq.last_seq` untouched, re-select the prior row and return its
//!    original seq (exactly-once *effect*). A retry emits no second broadcast.
//! 3. **single write path + atomicity (invariant #3).** The broadcast is enqueued
//!    through [`momo_outbox::emit_outbox`] — the workspace's only sanctioned
//!    outbox egress — on the *same* connection/transaction as the message insert.
//!    This crate contains no `INSERT INTO outbox` of its own. Roll the
//!    transaction back and the message and its outbox row vanish together.
//! 4. **PG = SoT (invariant #1).** Everything above writes to Postgres only. This
//!    crate never calls Centrifugo; fan-out is `momo-relay`'s job draining the
//!    outbox (invariant #2, out of scope here).
//! 5. **agent = member (invariant #5).** `author_member_id` is any `member.id`,
//!    human or agent alike — there is no agent branch in this path.
//!
//! [`send_message`] wraps the spine in [`momo_db::with_tenant_tx`], the sole RLS
//! GUC seam (invariant #6). The `*_in_tx` seam is public so a route layer can
//! compose several domain writes in one transaction.
//!
//! **B1.2** adds one step *between* 2 and 3, and only for the REST send path
//! ([`send_message_with_mentions_in_tx`]): the mention pass
//! ([`crate::read_state::record_mentions_in_tx`]). It sits there because Swift's
//! broadcast payload carries `props.mention_member_ids`
//! (`MessageRoutes.swift:184-201, 253-259`) — building the payload first would
//! publish a message whose mention decision the DB row already contradicts. The
//! spine's own statement is unchanged; the step is a composition, which is why
//! [`send_message_in_tx`] and every non-REST producer behave exactly as in B1.
//!
//! **ADR-0151** adds one more step in the same place and for the same reason:
//! the attachment binding ([`crate::attachment::link_attachments_in_tx`]) runs
//! between the insert and the broadcast, because Swift's payload carries
//! `attachments` too (`MessageRoutes.swift:174-183, 205, 251`). Putting it there
//! also makes the refusal atomic — a message whose attachment cannot be bound is
//! not sent at all, rather than sent without the file its author attached.

use chrono::{DateTime, Utc};
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::BlockedWords;
use momo_wire::payload::BroadcastPayload;
use momo_wire::{
    record_provenance, EntityRef, MessageContent, ProvenanceError, SignedAction, Signer,
    ENTITY_MESSAGE,
};
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::attachment::{
    decode_paged_attachments, link_attachments_for_message_send_in_tx, link_attachments_in_tx,
    message_attachments_in_tx, message_attachments_without_media_in_tx, AttachmentLinkRejected,
    MessageAttachment, PAGED_ATTACHMENT_COL, PAGED_ATTACHMENT_JOIN,
};
use crate::dm_door::DmWriter;
use crate::error::{MessagingError, ProvenanceRejected};
use crate::interaction::{opening_stream_props, STREAM_PROPS_KEY};
use crate::message_ref::MessageRefStub;

/// `message_type` enum (`001_init.sql:15`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageType {
    Text,
    ToolCall,
    ToolResult,
    Diff,
    Artifact,
    ApprovalRequest,
    System,
}

impl MessageType {
    pub fn as_db_label(self) -> &'static str {
        match self {
            MessageType::Text => "text",
            MessageType::ToolCall => "tool_call",
            MessageType::ToolResult => "tool_result",
            MessageType::Diff => "diff",
            MessageType::Artifact => "artifact",
            MessageType::ApprovalRequest => "approval_request",
            MessageType::System => "system",
        }
    }

    pub fn from_db_label(label: &str) -> Option<Self> {
        match label {
            "text" => Some(MessageType::Text),
            "tool_call" => Some(MessageType::ToolCall),
            "tool_result" => Some(MessageType::ToolResult),
            "diff" => Some(MessageType::Diff),
            "artifact" => Some(MessageType::Artifact),
            "approval_request" => Some(MessageType::ApprovalRequest),
            "system" => Some(MessageType::System),
            _ => None,
        }
    }
}

/// How a message was sent, when the server has to say so (`message.sent_via`, ADR-0216
/// D8, #4660).
///
/// A closed set that matches `message_sent_via_ck` (migrations 152 · 245) value for value. The
/// column is written by the server from the **authenticated credential** of the request
/// that sent the message, or by a server route that writes a fixed template in a person's
/// name — never from anything in the request body — so a client can neither forge the
/// marker nor strip it. `NULL` (no variant) is every other message sent through the app,
/// by an agent, or by the server itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SentVia {
    /// Sent with a person's developer token (the clients say 「명령줄에서」). Not the tool's
    /// name: the tool a token was made "for" is the maker's unverified choice (D8).
    Dev,
    /// A fixed text the server wrote in a person's name (ADR-0222 증보 2026-12-14 H2 · 검수 r1
    /// M3, #7263): the call that brings an agent added to a work item. The person did not type
    /// it, so a run it wakes has **no requester** wherever one is derived.
    ServerTemplate,
}

impl SentVia {
    pub fn as_db_label(self) -> &'static str {
        match self {
            SentVia::Dev => "dev",
            SentVia::ServerTemplate => "server_template",
        }
    }

    pub fn from_db_label(label: &str) -> Option<Self> {
        match label {
            "dev" => Some(SentVia::Dev),
            "server_template" => Some(SentVia::ServerTemplate),
            _ => None,
        }
    }
}

/// A message to write. `props` defaults to an empty object; `hlc_ts`/`hlc_count`
/// default to a fresh wall-clock stamp with logical counter 0 (single-node HLC,
/// matching `MessageRoutes.swift:50-54`). `client_msg_id` drives idempotency —
/// two sends with the same `(channel, author, client_msg_id)` collapse to one
/// message. A `None` `client_msg_id` disables dedup (Postgres treats NULLs as
/// distinct, matching the Swift behaviour).
#[derive(Debug, Clone)]
pub struct NewMessage {
    pub channel_id: Uuid,
    pub author_member_id: Uuid,
    pub message_type: MessageType,
    pub body: Option<String>,
    pub props: Value,
    pub root_id: Option<Uuid>,
    pub reply_to_id: Option<Uuid>,
    pub client_msg_id: Option<Uuid>,
    pub run_id: Option<Uuid>,
    pub hlc_ts: Option<i64>,
    pub hlc_count: Option<i32>,
}

impl NewMessage {
    /// A plain text message with default props/HLC and no threading.
    pub fn text(channel_id: Uuid, author_member_id: Uuid, body: impl Into<String>) -> Self {
        NewMessage {
            channel_id,
            author_member_id,
            message_type: MessageType::Text,
            body: Some(body.into()),
            props: json!({}),
            root_id: None,
            reply_to_id: None,
            client_msg_id: None,
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        }
    }

    /// Set the idempotency key.
    pub fn with_client_msg_id(mut self, client_msg_id: Uuid) -> Self {
        self.client_msg_id = Some(client_msg_id);
        self
    }
}

/// A persisted message row (`message`, `001_init.sql:155`). Minimal projection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredMessage {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub seq: i64,
    pub hlc_ts: i64,
    pub hlc_count: i32,
    pub author_member_id: Uuid,
    pub message_type: MessageType,
    pub state: String,
    pub body: Option<String>,
    pub props: Value,
    pub root_id: Option<Uuid>,
    /// The message this one **points at** (ADR-0148).
    ///
    /// Not a second spelling of [`Self::root_id`]: `root_id` is *belonging*
    /// ("this message is part of that conversation"), `reply_to_id` is *aim*
    /// ("this message quotes that one"). A message may carry both — quoting one
    /// particular reply from inside its own thread is the ordinary case — so
    /// nothing here treats them as exclusive.
    pub reply_to_id: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    /// When the author last rewrote the body (`NULL` = never edited).
    ///
    /// B11: projected because Swift's history projects `m.edited_at` /
    /// `m.deleted_at` on every row (`MessageRoutes.swift:391-393`) and a client
    /// that cannot see them has no way to draw "(수정됨)" or a tombstone after a
    /// reload — the edit would look like the original text, and the deletion
    /// would look like a hole in `seq`.
    pub edited_at: Option<DateTime<Utc>>,
    /// Soft-delete stamp. The row stays, `body` is NULL'd; see
    /// [`crate::interaction::delete_message_in_tx`].
    pub deleted_at: Option<DateTime<Utc>>,
    /// ADR-0216 D8 (#4660) — `message.sent_via`: `Some(SentVia::Dev)` for a message sent
    /// with a developer token, `None` for everything else. Written once by the insert and
    /// never by an edit (`edit_message_in_tx` sets `body`/`state`/`edited_at` only), so the
    /// marker outlives its author's later edits.
    pub sent_via: Option<SentVia>,
    /// ADR-0148 증보 2026-10-31 (#4887) — a thread reply its sender also sent to the channel's
    /// main flow (`message.also_in_channel`, migration 162).
    ///
    /// `true` only on a reply (`root_id` is set — the table's CHECK holds that even if a caller
    /// forgets), chosen **once, at send**: no `UPDATE` in this crate names the column, so an edit
    /// or a delete keeps it. The same message shows in two places — the thread and the main flow —
    /// so it is one row, one `seq`, and one count in the thread's rollup.
    pub also_in_channel: bool,
}

/// How many faces a thread summary carries (#4877). The rest of the thread's repliers are only
/// counted ([`ThreadRollup::participant_count`]).
pub const THREAD_SUMMARY_PARTICIPANTS: usize = 3;

/// The reply rollup a client draws as "3 replies" under a root message
/// (`thread`, `001_init.sql:202`; Swift `ThreadRollupDTO`, `DTOs.swift:186-197`).
///
/// Only ever present for a **root** message with at least one reply: a reply
/// carries no rollup of its own (momo threads are one level, like Slack's), and
/// a root with `reply_count = 0` carries none either, because the badge's
/// absence is what "no thread here" looks like.
///
/// Not `Copy` since #4877: the faces are a list. Every producer of the wire shape — the history
/// page, the send echo and `thread.updated` — builds it through [`thread_rollup`], so the shape
/// cannot differ between them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadRollup {
    pub reply_count: i32,
    pub last_reply_seq: i64,
    pub last_reply_at_ms: i64,
    /// Who replied, **most recent replier first**, at most [`THREAD_SUMMARY_PARTICIPANTS`]. A
    /// member who left or was deleted keeps its id here — the client draws the existing 「알 수 없는
    /// 사람」 for it. Agents are members and are listed by the same rule.
    pub participant_ids: Vec<Uuid>,
    /// How many **distinct** members have replied (no upper bound), so a client can write "+2"
    /// after the faces. `participant_ids.len()` is `min(participant_count, 3)`.
    pub participant_count: i32,
    /// #4889 stage 2 — the **viewer's** count of replies they have not read (owner 10-31 23:49):
    /// `Some(n)` only for a thread the viewer follows (`auto` / `followed`; `0` is a real answer),
    /// `None` for a thread they do not follow and everywhere the summary is not built for one reader.
    ///
    /// **Not part of the shared rollup.** [`thread_rollup`] always leaves it `None`, and the one
    /// producer that fills it is the history page for a reader
    /// ([`crate::thread_follow::attach_unread_reply_counts`]). `thread.updated` is one publication on
    /// the channel for everybody ([`build_thread_updated_payload`]), so it cannot carry a number that
    /// differs per person and never does — a client that wants the live value re-reads the page.
    pub unread_reply_count: Option<i64>,
}

/// Swift `MessageRoutes.threadRollup` (:990-1006): all three parts or nothing.
/// A `reply_count` without a `last_reply_seq` is a half-written rollup, and
/// emitting it would put a badge on a thread a client cannot then open.
///
/// `participants` is `thread.participant_ids` **as stored**: every distinct replier, the one who
/// replied last at the **end** ([`bump_thread_rollup_in_tx`] moves a repeat replier there). The
/// wire order and the cap are decided here and nowhere else — newest first, three of them — so
/// the page, the send echo and `thread.updated` agree by construction. A missing array reads as
/// no faces rather than as a missing rollup: the badge is the reply count's, not the faces'.
fn thread_rollup(
    reply_count: Option<i32>,
    last_reply_seq: Option<i64>,
    last_reply_at_ms: Option<i64>,
    participants: Option<Vec<Uuid>>,
) -> Option<ThreadRollup> {
    match (reply_count, last_reply_seq, last_reply_at_ms) {
        (Some(reply_count), Some(last_reply_seq), Some(last_reply_at_ms)) if reply_count > 0 => {
            let participants = participants.unwrap_or_default();
            Some(ThreadRollup {
                reply_count,
                last_reply_seq,
                last_reply_at_ms,
                unread_reply_count: None,
                participant_count: i32::try_from(participants.len()).unwrap_or(i32::MAX),
                participant_ids: participants
                    .into_iter()
                    .rev()
                    .take(THREAD_SUMMARY_PARTICIPANTS)
                    .collect(),
            })
        }
        _ => None,
    }
}

/// Outcome of [`send_message`] / [`send_message_in_tx`].
#[derive(Debug, Clone)]
pub struct SentMessage {
    /// The server's pre-broadcast decision, for routing this insert only.
    pub call: crate::called::room::Call,
    /// Internal routing hint read under the channel counter. Never part of the broadcast.
    pub dm_speaker: Option<Uuid>,
    pub message: StoredMessage,
    /// `true` when the send hit the idempotency guard and returned an existing
    /// message rather than inserting a new one (no broadcast emitted).
    pub deduped: bool,
    /// The `outbox.id` of the broadcast enqueued for this send, or `None` on a
    /// deduped retry (which emits nothing).
    pub outbox_id: Option<i64>,
    /// The rollup for THIS message's own thread, present only when it is a root
    /// that already has replies (Swift computes it for `rootID == nil` only,
    /// `MessageRoutes.swift:326-333`). A reply never reports the thread it just
    /// joined here — the `thread.updated` broadcast does that.
    pub thread: Option<ThreadRollup>,
    /// The completed attachments bound to this message (ADR-0151 D1).
    ///
    /// Filled only under [`AttachmentPolicy::Project`] — the REST send — and
    /// only with `status = 'complete'` rows. Empty for every non-REST producer,
    /// matching Swift: a work-session event card has no attachment to project,
    /// and reading for one would put a query on the hot path of every system
    /// message.
    pub attachments: Vec<MessageAttachment>,
}

/// The `message.*` column list shared by insert-RETURNING and read queries, so a
/// single [`decode_stored`] reads every row shape.
///
/// `sent_via` (ADR-0216 D8) and `also_in_channel` (ADR-0148 증보, #4887) are in this list and in
/// its two siblings — [`PAGED_COLS`] and `interaction::INTERACTION_COLS` — because
/// [`decode_stored`] reads them from every row shape. A statement that forgets one fails loudly in
/// its first test (`try_get` finds no such column) rather than quietly answering `false`.
const STORED_COLS: &str = "id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
     author_member_id, type::text AS message_type, state::text AS state, body, props, \
     root_id, reply_to_id, created_at, edited_at, deleted_at, sent_via, also_in_channel";

/// [`decode_stored`] for the sibling modules that project the same columns with
/// extras beside them (`interaction::INTERACTION_COLS`). Crate-private: the
/// column list and the decoder are one contract, and a caller outside this crate
/// has no way to honour it.
pub(crate) fn decode_stored_row(row: &sqlx::postgres::PgRow) -> Result<StoredMessage, sqlx::Error> {
    decode_stored(row)
}

fn decode_stored(row: &sqlx::postgres::PgRow) -> Result<StoredMessage, sqlx::Error> {
    let type_label: String = row.try_get("message_type")?;
    let message_type = MessageType::from_db_label(&type_label).ok_or_else(|| {
        sqlx::Error::Decode(format!("unknown message_type '{type_label}'").into())
    })?;
    // Fail closed on a label this build does not know, exactly like `message_type`:
    // `message_sent_via_ck` admits `dev` and `server_template` only, so an unknown value means the schema moved
    // ahead of the code, and guessing would put a wrong marker on the wire.
    let sent_via = match row.try_get::<Option<String>, _>("sent_via")? {
        None => None,
        Some(label) => Some(
            SentVia::from_db_label(&label)
                .ok_or_else(|| sqlx::Error::Decode(format!("unknown sent_via '{label}'").into()))?,
        ),
    };
    Ok(StoredMessage {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        channel_id: row.try_get("channel_id")?,
        seq: row.try_get("seq")?,
        hlc_ts: row.try_get("hlc_ts")?,
        hlc_count: row.try_get("hlc_count")?,
        author_member_id: row.try_get("author_member_id")?,
        message_type,
        state: row.try_get("state")?,
        body: row.try_get("body")?,
        props: row.try_get("props")?,
        root_id: row.try_get("root_id")?,
        reply_to_id: row.try_get("reply_to_id")?,
        created_at: row.try_get("created_at")?,
        edited_at: row.try_get("edited_at")?,
        deleted_at: row.try_get("deleted_at")?,
        sent_via,
        also_in_channel: row.try_get("also_in_channel")?,
    })
}

/// The `message.new` / `message.edited` key that carries [`StoredMessage::also_in_channel`]
/// (ADR-0148 증보 2026-10-31, #4887). snake_case like every other key of the payload.
pub(crate) const ALSO_IN_CHANNEL_PAYLOAD_KEY: &str = "also_in_channel";

/// Put the 「대화에도 보내기」 flag on a realtime message payload — **only when it is on**.
///
/// Omitted rather than `false`, for the reason [`insert_sent_via`] gives: an outbox row is
/// written for every message and replayed forever, and every message sent before the column
/// existed (or without the flag) must keep exactly the bytes it had. A client therefore reads
/// the key as `=== true`; absence is "off". `message.edited` carries it too — an edit re-publishes
/// the whole message, and a frame that said nothing would read as "off" and could drop an
/// also-in-channel reply out of the main flow.
pub(crate) fn insert_also_in_channel(payload: &mut Map<String, Value>, also_in_channel: bool) {
    if also_in_channel {
        payload.insert(ALSO_IN_CHANNEL_PAYLOAD_KEY.into(), Value::Bool(true));
    }
}

/// The `message.new` / `message.edited` key that carries [`SentVia`] (ADR-0216 D8).
///
/// snake_case like every other key of the realtime message payload (the clients map
/// `reply_to_id` → `replyToId` the same way); the REST DTO spells it `sentVia`.
pub(crate) const SENT_VIA_PAYLOAD_KEY: &str = "sent_via";

/// Put the marker on a realtime message payload — **only when there is one**.
///
/// Omitted rather than `null` for the reason `props` and `attachments` are omitted when
/// empty: an outbox row is written for every message and replayed forever, and every
/// message sent before (or without) a developer token must keep exactly the bytes it had.
pub(crate) fn insert_sent_via(payload: &mut Map<String, Value>, sent_via: Option<SentVia>) {
    if let Some(sent_via) = sent_via {
        payload.insert(
            SENT_VIA_PAYLOAD_KEY.into(),
            Value::String(sent_via.as_db_label().into()),
        );
    }
}

/// The `message.new` / `message.edited` key that carries [`MessageRefStub`] placeholders
/// (ADR-0226 D5, #6366). Stubs carry only `id`, `role`, and `kind` — never a target id,
/// excerpt, name, or `on_behalf_of_member_id` (I1 ②).
pub(crate) const REFS_PAYLOAD_KEY: &str = "refs";

/// Put the reference stubs on a realtime message payload — **only when non-empty**.
///
/// Omitted when empty so messages without references (and sends when the operator switch is off)
/// keep byte-identical payloads.
pub(crate) fn insert_message_ref_stubs(payload: &mut Map<String, Value>, refs: &[MessageRefStub]) {
    if !refs.is_empty() {
        payload.insert(REFS_PAYLOAD_KEY.into(), json!(refs));
    }
}

/// [`build_broadcast_payload`] for a stored message, with its [`SentVia`] marker,
/// `also_in_channel` flag, and [`MessageRefStub`] placeholders on the inner payload when present
/// (ADR-0216 D8 · ADR-0148 · ADR-0226 D5). The send spine's own builder; the positional one stays
/// as it was for its other callers and tests.
fn stored_broadcast_payload(
    workspace_id: Uuid,
    message: &StoredMessage,
    attachments: &[MessageAttachment],
    refs: &[MessageRefStub],
) -> Value {
    let mut payload = build_broadcast_payload(
        workspace_id,
        message.channel_id,
        message.id,
        message.seq,
        message.message_type,
        message.body.as_deref(),
        message.author_member_id,
        message.hlc_ts,
        message.hlc_count,
        message.root_id,
        message.reply_to_id,
        &message.props,
        attachments,
    );
    if let Some(inner) = payload
        .pointer_mut("/data/payload")
        .and_then(Value::as_object_mut)
    {
        insert_sent_via(inner, message.sent_via);
        // ADR-0148 증보 — same rule, same place: on only when on.
        insert_also_in_channel(inner, message.also_in_channel);
        // ADR-0226 D5 (#6366) — stubs only (`id`, `role`, `kind`), never resolved fields.
        insert_message_ref_stubs(inner, refs);
    }
    payload
}

/// The Centrifugo channel string for a workspace's channel, byte-for-byte with
/// Swift `MessageRoutes.swift:246` (`ch:ws<WORKSPACE>.<CHANNEL>`, uppercase UUIDs
/// — Foundation `UUID.uuidString` is uppercase). Relay/client subscribe to this;
/// the outbox payload carries it so the relay publishes verbatim.
pub fn cent_channel(workspace_id: Uuid, channel_id: Uuid) -> String {
    format!(
        "ch:ws{}.{}",
        workspace_id.to_string().to_uppercase(),
        channel_id.to_string().to_uppercase()
    )
}

/// Build the `outbox.payload` for a broadcast, matching the envelope Swift emits
/// (`MessageRoutes.broadcastPayload`, :2927-2975):
/// `{channel, data:{type:"message.new", v:1, ts, seq, payload:{…}}, version:seq,
/// idempotency_key:"<channel>:<seq>"}`. Reuses the shared [`BroadcastPayload`]
/// DTO so the server and the relay/workd consumers can never drift.
///
/// **`reply_to_id` travels as an id and never as a rendered quote** (ADR-0148
/// 규칙 3). An outbox row is written once and replayed forever; embedding the
/// quoted body here would mint exactly the snapshot the ADR forbids — a copy
/// that keeps saying what the original said after it was edited, and keeps
/// saying anything at all after it was deleted. The resolved quote is a *read*
/// projection ([`PagedMessage::reply_to`]), rebuilt from the live row on every
/// fetch.
///
/// **`attachments`, by contrast, IS embedded** (Swift `broadcastPayload`
/// :2944-2953) — and the two are not in tension. An attachment row is immutable
/// once complete: its name, mime and size cannot be edited and it can never be
/// re-bound to another message, so the array is a statement of fact that stays
/// true for as long as the outbox row does. A quote is a pointer at something
/// that keeps changing; an attachment is not.
#[allow(clippy::too_many_arguments)]
pub fn build_broadcast_payload(
    workspace_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    seq: i64,
    message_type: MessageType,
    body: Option<&str>,
    author_member_id: Uuid,
    hlc_ts: i64,
    hlc_count: i32,
    root_id: Option<Uuid>,
    reply_to_id: Option<Uuid>,
    props: &Value,
    attachments: &[MessageAttachment],
) -> Value {
    let channel = cent_channel(workspace_id, channel_id);

    let mut message_payload = Map::new();
    message_payload.insert("id".into(), json!(message_id));
    message_payload.insert("channel_id".into(), json!(channel_id));
    message_payload.insert("seq".into(), json!(seq));
    message_payload.insert("type".into(), json!(message_type.as_db_label()));
    message_payload.insert("body".into(), json!(body));
    message_payload.insert("author_member_id".into(), json!(author_member_id));
    message_payload.insert("hlc_ts".into(), json!(hlc_ts));
    message_payload.insert("hlc_count".into(), json!(hlc_count));
    message_payload.insert("root_id".into(), json!(root_id));
    message_payload.insert("reply_to_id".into(), json!(reply_to_id));
    // Swift only carries attachments when non-empty, and the key order below
    // matches its dictionary literal: attachments before props.
    if !attachments.is_empty() {
        message_payload.insert("attachments".into(), json!(attachments));
    }
    // Swift only carries props when non-empty.
    if let Some(obj) = props.as_object() {
        if !obj.is_empty() {
            message_payload.insert("props".into(), Value::Object(obj.clone()));
        }
    }

    let data = json!({
        "type": "message.new",
        "v": 1,
        "ts": hlc_ts,
        "seq": seq,
        "payload": Value::Object(message_payload),
    });

    let envelope = BroadcastPayload {
        channel: channel.clone(),
        data,
        version: Some(seq),
        idempotency_key: Some(format!("{channel}:{seq}")),
    };
    // Infallible: BroadcastPayload is a plain struct of JSON-native fields.
    serde_json::to_value(envelope).expect("broadcast payload serializes")
}

/// Whether a send maintains the `thread` rollup (B4.1). Private for the same
/// reason as [`MentionPolicy`]: the caller chooses by picking an entry point.
///
/// **Measured, and the reason the spine keeps `Skip`:** in the Swift server the
/// only `INSERT INTO thread` in the whole codebase is inside
/// `MessageRoutes.send` (`MessageRoutes.swift:215`). The non-REST producers —
/// work-session event cards, gateway completions — write messages that *do*
/// carry a `root_id` and deliberately do **not** bump the rollup, because a
/// session's event log is not a conversation someone replied to. Making the
/// spine maintain the rollup would put a "1,283 replies" badge on every work
/// session card. So this is Swift parity, not a shortcut.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ThreadPolicy {
    /// The B1 spine's behaviour, unchanged: no rollup write, no `thread.updated`
    /// publication, no rollup on the response.
    Skip,
    /// Swift `MessageRoutes.send`: bump the root's rollup, publish
    /// `thread.updated` beside the reply, and answer a root send with its own
    /// current rollup.
    Maintain,
}

/// Whether a send parses `@mentions` out of its body before broadcasting
/// (B1.2). Private because it is an internal composition detail: callers choose
/// by picking [`send_message_in_tx`] or [`send_message_with_mentions_in_tx`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MentionPolicy<'a> {
    /// The B1 spine's behaviour, unchanged: no mention parsing. Used by the
    /// non-REST producers (work-session cards, gateway completions) whose Swift
    /// counterparts also decide mentions separately.
    Skip,
    /// Swift `MessageRoutes.send` (:184-201): on a first insert of a `text`
    /// message, parse mentions, write them to the server-owned props, bump the
    /// recipients' `mention_count` — and only then build the broadcast, so the
    /// realtime payload carries the mention decision the DB row now holds.
    Record(&'a crate::called::room::Call),
}

/// Whether a send binds and projects attachments (ADR-0151 D1). Private for the
/// same reason as its two siblings: a caller chooses by picking an entry point.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AttachmentPolicy {
    /// The B1 spine's behaviour: no binding, no projection, no `attachments` key
    /// on the payload. Every non-REST producer — work-session cards, gateway
    /// completions, agent replies — takes this, exactly as in Swift, where
    /// `linkAttachments`/`fetchAttachments` are called from `MessageRoutes.send`
    /// and nowhere else.
    Skip,
    /// Swift `MessageRoutes.send`: bind `attachmentIds` on a first insert, then
    /// project the message's completed attachments onto both the response and
    /// the broadcast.
    Project,
    /// [`Project`](Self::Project) for a caller whose database role cannot read `attachment_media`
    /// (the agent-worker's answer, ADR-0151 증보 8 W9): the same projection without the video
    /// summary ([`message_attachments_without_media_in_tx`]).
    ProjectWithoutMedia,
}

/// The REST send's optional extras — the two things `MessageRoutes.send` can
/// carry that the spine has no opinion about.
///
/// A struct rather than two more positional parameters because both are
/// *optional* and both are refusable, and a call site that has to write
/// `None, &[], None` to mean "an ordinary send" is a call site that will
/// eventually pass them in the wrong order.
#[derive(Debug, Default, Clone, Copy)]
pub struct SendExtras<'a> {
    /// ADR-0146 provenance. `None` takes the unchanged unsigned path.
    pub signature: Option<&'a MessageSignature>,
    /// ADR-0151 `attachmentIds`. Empty is the unchanged path — no lock is taken
    /// and no query is issued.
    pub attachment_ids: &'a [Uuid],
    /// `audit_log.via_token_id` for the attachment-binding audit rows. `None`
    /// for a host-signed action (see `momo_db::audit`).
    pub via_token_id: Option<Uuid>,
    /// #1173 — this send is the **opening write of a growing answer**, and the
    /// insert carries [`crate::opening_stream_props`] on its props.
    ///
    /// `false` is the unchanged path: an ordinary message says nothing about
    /// streams. `true` is what an out-of-process producer (prime, hermes) needs
    /// in order to be the same shape as the in-process one — the marker rides
    /// the insert, because a turn that dies between the opening write and its
    /// first slice otherwise leaves a half sentence wearing a finished answer's
    /// clothes, unfindable by [`crate::open_stream_message_for_run_in_tx`].
    ///
    /// It is a flag rather than a caller-supplied props key on purpose: the
    /// marker is server-owned (the staleness guard reads its `rev` back), so the
    /// wire says *that* a stream is being opened and this crate says *what* that
    /// means.
    pub opens_stream: bool,
    /// ADR-0193 D6 (#2815) — the operator's subscription-agent kill switch is
    /// **engaged**. Named for the non-default state on purpose: `Default` must
    /// mean the shipped default (the path on), so every existing caller that
    /// builds `SendExtras::default()` keeps its hosted fan-out unchanged.
    pub subscription_agents_disabled: bool,
    /// #3397 (결재 2026-10-03) — the Claude subscription opt-in is **off**
    /// (the shipped default). Named for the non-default state like the field
    /// above, but `SendExtras::default()` therefore means the opt-in is *on*;
    /// every real send path sets it from `AgentPortConfig`.
    pub claude_subscription_agents_disabled: bool,
    /// ADR-0148 증보 2026-10-31 (#4887) — the sender chose 「대화에도 보내기」: this thread reply
    /// is also part of the channel's main flow.
    ///
    /// A field of the extras rather than of [`NewMessage`] for `sent_via`'s reason: `NewMessage` is
    /// built as a literal by dozens of producers and a field there is one more thing each of
    /// them could set, whereas only the REST send — a person choosing — has an opinion about
    /// this. `false` (the `Default`) is the unchanged path for every other caller.
    ///
    /// **Not judged here.** "Only a reply may turn it on" is decided before the transaction (the
    /// route answers 400) and held by the table's CHECK (`message_also_in_channel_reply_ck`) for
    /// any path that skipped that check; a send that reaches the INSERT with `true` and no
    /// `root_id` is therefore refused by the database, not silently stored as `false`.
    pub also_in_channel: bool,
    /// ADR-0241 D6 (#8175) — a person says this. Only a 1:1 whose other side left makes a difference of it: a person's words
    /// are refused there, and what an agent or the server still has to write is taken ([`DmWriter`]).
    ///
    /// A person's words are also held against the word filter (D8) and refused, and so is whatever carries a signature. An agent's are masked by whoever sends them
    /// ([`crate::word_filter::mask_agent_line_in_tx`]), and the server's are not read.
    pub by_person: bool,
    /// Read the chosen agent alongside a new top-level DM by a person (ADR-0217 증보 3).
    pub read_dm_speaker: bool,
}

/// Why a REST send was refused before it could commit.
///
/// Both halves must roll the transaction back, and they are one type so a caller
/// cannot handle one and forget the other.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SendRejected {
    #[error("{0}")]
    Provenance(#[from] ProvenanceRejected),
    #[error("{0}")]
    Attachment(#[from] AttachmentLinkRejected),
    /// ADR-0177 증보 D17 (#5822): a retry whose `client_msg_id` names a message this sender can no
    /// longer read — it is below the floor they set by leaving the 1:1. Nothing was inserted (the
    /// idempotency conflict proves the row exists), `channel_seq.last_seq` was not advanced, and
    /// the transaction rolls back like every other refusal.
    #[error("the retried message is from before this conversation was left")]
    BeforeHistoryFloor,
    /// ADR-0229 R22 (#6666): the channel is an archived public or private channel. Refused before
    /// the insert when the archive was already visible, or right after it when the archive
    /// committed while this send waited on the channel row — either way the transaction must roll
    /// back (`crate::archive_guard`).
    #[error("this channel is archived and takes no new writes")]
    ChannelArchived,
    /// ADR-0241 D6 (#8175): the conversation takes nothing new from this writer. Nothing was written
    /// ([`crate::dm_door`]).
    #[error("nothing new can be said in this conversation right now")]
    DmUnavailable,
    /// ADR-0241 D8 (#8175): 사람의 글이 금칙어에 걸렸어요. 아무것도 저장하지 않았고, 걸린 조각은 쓴 사람에게만 돌려줘요.
    #[error("this message has a word that is not allowed here")]
    WordBlocked(BlockedWords),
}

/// What the idempotent insert found.
enum Inserted {
    /// The row — freshly written (`false`) or the earlier send of the same `client_msg_id` (`true`).
    Row(Box<StoredMessage>, bool, Option<Uuid>),
    /// The `client_msg_id` conflicted with a row the transaction cannot read (ADR-0177 증보 D17).
    HiddenDuplicate,
    /// ADR-0229 R22 (#6666): the channel is archived. See [`insert_message_in_tx`].
    ChannelArchived,
    /// ADR-0241 D6 (#8175): the DM takes nothing new. Judged before the insert, so nothing was written.
    DmUnavailable,
    /// ADR-0241 D8 (#8175): 사람의 글이 금칙어에 걸렸어요. 넣기 전에 봐서 적힌 것이 없어요.
    WordBlocked(BlockedWords),
}

/// Who says it, as the way in knows, and what that way found before the channel's counter was taken.
struct Saying {
    by: DmWriter,
    read_dm_speaker: bool,
    /// 사람의 글에서 걸린 금칙어예요 (ADR-0241 D8). 서버가 쓰는 줄은 보지 않고, 에이전트의 글은 이미 가려서 와요.
    blocked: Option<BlockedWords>,
}

impl From<DmWriter> for Saying {
    fn from(by: DmWriter) -> Self {
        Saying {
            by,
            read_dm_speaker: false,
            blocked: None,
        }
    }
}

impl Inserted {
    /// The paths that have no rejection channel keep the answer they always gave for an unreadable
    /// duplicate: `RowNotFound`.
    fn into_row(self) -> Result<(StoredMessage, bool), DbError> {
        match self {
            Inserted::Row(message, deduped, _) => Ok((*message, deduped)),
            Inserted::HiddenDuplicate => Err(DbError::from(sqlx::Error::RowNotFound)),
            // ADR-0229 R22 (#6666): the paths with no rejection channel (server-composed lines, an
            // agent's answer, a run line) fail exactly as a send into an unknown channel does —
            // an error the caller propagates, so its transaction rolls back and nothing lands.
            Inserted::ChannelArchived => Err(DbError::from(sqlx::Error::RowNotFound)),
            // ADR-0241 D6 (#8175): the same. A caller whose line may be left out asks
            // [`send_line_or_skip_in_tx`] instead.
            Inserted::DmUnavailable => Err(DbError::from(sqlx::Error::RowNotFound)),
            // 금칙어는 거절을 돌려줄 수 있는 길에서만 물어요.
            Inserted::WordBlocked(_) => Err(DbError::from(sqlx::Error::RowNotFound)),
        }
    }
}

/// Take the channel's counter now, for a transaction that writes its line in the room last and other messages, or the
/// jobs of a run, before it (ADR-0245 CQ2-7). Whatever is written in a room begins with this lock; one that comes to it
/// late, holding a row that such a write needs, and that write wait for each other. The insert takes the same lock again.
pub async fn lock_channel_counter_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT 1 FROM channel_seq WHERE channel_id = $1 FOR NO KEY UPDATE")
        .bind(channel_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Steps 1+2 of the spine: row-locked seq allocation and idempotent insert,
/// advancing `channel_seq.last_seq` only when a new row is actually inserted.
/// Returns the stored row and whether it was a dedup hit.
///
/// Split out of [`send_message_in_tx`] (B1.2) so a caller can interleave work
/// between the insert and the broadcast — specifically the mention pass, which
/// must run *before* the payload is built because Swift's payload carries
/// `props.mention_member_ids`. Also carries `sent_via` (ADR-0216 D8): `NULL` —
/// the column's own default — for every caller but the developer-token send, so
/// nothing any other path writes changes.
///
/// Why the seq bump is conditional instead of a data-modifying CTE (#6719):
/// in PostgreSQL a `WITH bumped AS (UPDATE channel_seq ...)` CTE always runs
/// to completion even when the outer `INSERT ... ON CONFLICT DO NOTHING` inserts
/// 0 rows. Committing a deduped retry after that CTE leaves `channel_seq.last_seq`
/// ahead of `MAX(message.seq)`, which inflates other members' unread counts and
/// creates seq gaps for subsequent messages. Locking `channel_seq` first with
/// `FOR NO KEY UPDATE` keeps the exact same per-channel serialization and lock
/// order, while updating `last_seq` only in the `Some(row)` arm keeps retries
/// side-effect-free.
///
/// `sent_via` is a parameter of the spine rather than a field of [`NewMessage`] on
/// purpose. `NewMessage` is built as a literal by dozens of producers, and a field there
/// would be one more thing a producer *could* set; the marker is the server's statement
/// about the credential, so only the send composition that knows the credential passes it.
///
/// `also_in_channel` (ADR-0148 증보, #4887) is the second such parameter, for the same reason: it
/// is the sender's choice and only the REST send carries one, so every other caller passes
/// `false` and writes exactly the row it always did. A `true` with no `root_id` fails the
/// table's `message_also_in_channel_reply_ck` — the statement does not paper over it.
///
/// `by` (ADR-0241 D6, #8175) is the third: whether a person says this is the server's knowledge about the way in, never
/// something the message says of itself. A DM is asked about once the counter is held, so a third person who is leaving has
/// left or is still there, and before the insert, so a refusal writes nothing.
async fn insert_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
    sent_via: Option<SentVia>,
    also_in_channel: bool,
    saying: Saying,
) -> Result<Inserted, DbError> {
    let Saying {
        by,
        read_dm_speaker,
        blocked,
    } = saying;
    // ADR-0229 R22 (#6666) — an archived public/private channel takes no message, from any
    // producer. Read first so a refused send writes nothing at all (not even the seq bump), and
    // read again after the insert below (see there).
    let door = crate::archive_guard::channel_door_in_tx(&mut *conn, input.channel_id).await?;
    if door.archived {
        return Ok(Inserted::ChannelArchived);
    }
    let channel_id = input.channel_id;

    let hlc_ts = input
        .hlc_ts
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let hlc_count = input.hlc_count.unwrap_or(0);

    // Step 1: Row-lock `channel_seq` before inserting, without advancing `last_seq` yet.
    // `FOR NO KEY UPDATE` matches the lock strength the old `UPDATE` acquired, serializing
    // concurrent sends and concurrent retries on the same channel (under READ COMMITTED,
    // waiting callers re-read the committed `last_seq` via EvalPlanQual on wake-up).
    let current_seq: Option<i64> = sqlx::query_scalar(
        "SELECT last_seq FROM channel_seq WHERE channel_id = $1 FOR NO KEY UPDATE",
    )
    .bind(input.channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(current_seq) = current_seq else {
        return Err(DbError::from(sqlx::Error::RowNotFound));
    };
    let next_seq = current_seq + 1;

    // ADR-0241 D6 (#8175): what was already said is given back whatever happened since; a retry that failed would look
    // like a message that was never sent.
    if door.dm
        && crate::dm_door::dm_unavailable_in_tx(&mut *conn, workspace_id, channel_id, by).await?
        && !already_said_in_tx(&mut *conn, &input).await?
    {
        return Ok(Inserted::DmUnavailable);
    }
    // ADR-0241 D8 (#8175): 이미 간 글을 다시 보낸 것이면 그 사이에 금칙어가 생겼어도 그 글을 돌려줘요.
    if let Some(words) = blocked {
        if !already_said_in_tx(&mut *conn, &input).await? {
            return Ok(Inserted::WordBlocked(words));
        }
    }

    // Step 2: Idempotent insert with the candidate seq. A duplicate
    // `(channel_id, author_member_id, client_msg_id)` hits `ON CONFLICT DO NOTHING`,
    // inserts 0 rows, fires no `AFTER INSERT` triggers, and leaves `channel_seq.last_seq`
    // unchanged.
    // The choice and the counter are serialized. Read it in the statement after taking the lock,
    // so a send that waited for a choice sees it, even when its agent is suspended.
    let speaker = if read_dm_speaker && door.dm && by == DmWriter::Person && input.root_id.is_none()
    {
        "(SELECT agent_member_id FROM dm_speaker WHERE workspace_id = $2 AND channel_id = $1)"
    } else {
        "NULL::uuid"
    };
    let insert_sql = format!(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, \
            type, body, props, root_id, reply_to_id, client_msg_id, run_id, sent_via, \
            also_in_channel) \
         VALUES ($2, $1, $15, $3, $4, $5, $6::message_type, $7, $8, $9, $10, $11, $12, $13, $14) \
         ON CONFLICT (channel_id, author_member_id, client_msg_id) DO NOTHING \
         RETURNING {STORED_COLS}, {speaker} AS dm_speaker"
    );
    let inserted = sqlx::query(&insert_sql)
        .bind(input.channel_id)
        .bind(workspace_id)
        .bind(hlc_ts)
        .bind(hlc_count)
        .bind(input.author_member_id)
        .bind(input.message_type.as_db_label())
        .bind(&input.body)
        .bind(&input.props)
        .bind(input.root_id)
        .bind(input.reply_to_id)
        .bind(input.client_msg_id)
        .bind(input.run_id)
        .bind(sent_via.map(SentVia::as_db_label))
        .bind(also_in_channel)
        .bind(next_seq)
        .fetch_optional(&mut *conn)
        .await?;

    let inserted = match inserted {
        Some(row) => {
            // Step 3: Commit the seq bump ONLY when a row was actually inserted.
            // `message_last_readable_seq_trg` (AFTER INSERT) has already updated
            // `last_readable_seq`; updating only `last_seq` preserves it.
            sqlx::query("UPDATE channel_seq SET last_seq = $2 WHERE channel_id = $1")
                .bind(input.channel_id)
                .bind(next_seq)
                .execute(&mut *conn)
                .await?;
            Inserted::Row(
                Box::new(decode_stored(&row)?),
                false,
                row.try_get("dm_speaker")?,
            )
        }
        None => {
            // 0 rows → idempotency hit: re-select the prior message and return
            // its original seq (exactly-once effect). Only reachable with a
            // non-NULL client_msg_id (NULL never conflicts). `channel_seq` was
            // locked in Step 1 and never bumped.
            let select_sql = format!(
                "SELECT {STORED_COLS} FROM message \
                  WHERE channel_id = $1 AND author_member_id = $2 AND client_msg_id = $3"
            );
            let existing = sqlx::query(&select_sql)
                .bind(input.channel_id)
                .bind(input.author_member_id)
                .bind(input.client_msg_id)
                .fetch_optional(&mut *conn)
                .await?;
            match existing {
                Some(row) => Inserted::Row(Box::new(decode_stored(&row)?), true, None),
                None => {
                    // `channel_seq` existed in Step 1 (unknown channels already
                    // returned `RowNotFound`), so the insert DID conflict and the
                    // earlier row is hidden from this transaction by a `message`
                    // read policy (ADR-0177 증보 D17: a retry from before the
                    // sender left the 1:1).
                    Inserted::HiddenDuplicate
                }
            }
        }
    };

    // ADR-0229 R22 (#6666) — the second read, and the one that closes the race. The insert's
    // `message.channel_id` foreign key took `KEY SHARE` on the channel row, which conflicts with
    // the `FOR UPDATE` an archive holds (`lock_channel_archive_target_in_tx`). So either the archive
    // committed before that lock was granted — and this new statement sees it — or the archive is
    // now waiting for this transaction and will land after the message. The caller gets the
    // refusal and must roll back (every caller propagates it).
    if crate::archive_guard::channel_archived_in_tx(&mut *conn, channel_id).await? {
        return Ok(Inserted::ChannelArchived);
    }

    Ok(inserted)
}

/// Is this the retry of a message that is there?
async fn already_said_in_tx(conn: &mut PgConnection, input: &NewMessage) -> Result<bool, DbError> {
    let Some(client_msg_id) = input.client_msg_id else {
        return Ok(false);
    };
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM message \
          WHERE channel_id = $1 AND author_member_id = $2 AND client_msg_id = $3)",
    )
    .bind(input.channel_id)
    .bind(input.author_member_id)
    .bind(client_msg_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Source tag stamped on server-composed subscription / personal-agent notices
/// (`momo_agent::SUBSCRIPTION_NOTICE_SOURCE`).
pub const SUBSCRIPTION_NOTICE_SOURCE: &str = "server.subscription_agent.notice.v1";

/// Guest-safe nameless copy for a `non_owner` personal-agent notice (#6521).
/// Carries 0 chars of owner display name or owner id.
pub const GUEST_NON_OWNER_NOTICE_BODY: &str =
    "개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요.";

/// Guest-safe nameless copy for a `connector_non_owner` notice (#6521).
/// Carries 0 chars of owner display name or owner id.
pub const GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY: &str =
    "이 에이전트는 주인의 앱 권한으로 움직여서, 주인만 부를 수 있어요.";

/// Returns the guest-safe nameless notice sentence for a server-written
/// subscription/connector non-owner notice `kind`, or `None` for any other kind.
pub fn guest_redacted_subscription_notice_body_by_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "non_owner" => Some(GUEST_NON_OWNER_NOTICE_BODY),
        "connector_non_owner" => Some(GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY),
        _ => None,
    }
}

/// If `props` marks a server-written non-owner notice that names an owner in
/// `message.body`, returns the guest-safe nameless replacement body (#6521).
pub fn guest_redacted_subscription_notice_body(props: &Value) -> Option<&'static str> {
    if props.get("source").and_then(Value::as_str) != Some(SUBSCRIPTION_NOTICE_SOURCE) {
        return None;
    }
    props
        .get("subscription_notice")
        .and_then(Value::as_str)
        .and_then(guest_redacted_subscription_notice_body_by_kind)
}

/// Apply guest-viewer owner-name redaction in place across a history/replies page
/// (covering both each message's own body and any quoted `reply_to` body).
/// Deleted tombstones remain untouched (`body = None`).
pub fn redact_paged_messages_for_guest(messages: &mut [PagedMessage]) {
    for paged in messages {
        if paged.message.deleted_at.is_none() && paged.message.state != "deleted" {
            if let Some(redacted) = guest_redacted_subscription_notice_body(&paged.message.props) {
                paged.message.body = Some(redacted.to_string());
            }
        }
        if let Some(quoted) = paged.reply_to.as_mut() {
            if quoted.deleted_at.is_none() && quoted.state != "deleted" {
                if let Some(redacted) = quoted
                    .subscription_notice_kind
                    .as_deref()
                    .and_then(guest_redacted_subscription_notice_body_by_kind)
                {
                    quoted.body = Some(redacted.to_string());
                }
            }
        }
    }
}

/// The page an agent, or a tool that reads as a person, gets: an invite in it says that one was posted and never
/// what it was ([`crate::invite_link::for_model`]). `props` are the message as well: whoever posts one writes them.
pub fn redact_paged_messages_for_model(messages: &mut [PagedMessage]) {
    for PagedMessage { message, .. } in messages {
        message.body = crate::invite_link::for_model(message.body.take(), &message.props);
        crate::invite_link::mask_links_in(&mut message.props);
    }
}

/// Step 3 (+ the optional B1.2 mention pass): finish a send by enqueuing the
/// broadcast through the single outbox egress, on the same connection and
/// therefore inside the same transaction as the insert.
///
/// A deduped retry emits nothing and records no mentions: the message it
/// returns already exists, so re-running either would double-count a badge and
/// double-publish a message the client has seen.
#[allow(clippy::too_many_arguments)]
async fn finish_send_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    mut message: StoredMessage,
    deduped: bool,
    mentions: MentionPolicy<'_>,
    threads: ThreadPolicy,
    attachments_policy: AttachmentPolicy,
    refs: &[MessageRefStub],
    broadcast_body_override: Option<&str>,
) -> Result<SentMessage, DbError> {
    if deduped {
        // A retry still reports the root's rollup: the caller asked "what is
        // this message", and the answer includes the thread hanging under it,
        // whether or not this particular call created anything.
        let thread = own_thread_rollup(&mut *conn, &message, threads).await?;
        // …and, for the same reason, the attachments already on it. Swift reads
        // them unconditionally after the insert branch
        // (`MessageRoutes.swift:205`), so a retried send echoes the same file
        // cards the first one did instead of an empty message.
        let attachments = match attachments_policy {
            AttachmentPolicy::Skip => Vec::new(),
            AttachmentPolicy::Project => message_attachments_in_tx(&mut *conn, message.id).await?,
            AttachmentPolicy::ProjectWithoutMedia => {
                message_attachments_without_media_in_tx(&mut *conn, workspace_id, message.id)
                    .await?
            }
        };
        return Ok(SentMessage {
            call: Default::default(),
            dm_speaker: None,
            message,
            deduped,
            outbox_id: None,
            thread,
            attachments,
        });
    }

    if let (MentionPolicy::Record(call), MessageType::Text) = (mentions, message.message_type) {
        let recipients = crate::read_state::record_call_in_tx(
            call,
            &mut *conn,
            workspace_id,
            message.channel_id,
            message.id,
            message.seq,
            message.author_member_id,
            message.body.as_deref(),
            // ADR-0148 규칙 5 — being quoted is being named. The quoted author
            // joins the same recipient set an `@handle` produces, so the badge,
            // the unread arithmetic and the push reason are all the *existing*
            // mention path rather than a sixth notification kind.
            message.reply_to_id,
        )
        .await?;
        if !recipients.is_empty() {
            // Mirror the DB row the statement above just wrote, so the payload
            // built below describes what was persisted (Swift's
            // `responsePropsJSON`) rather than what was requested.
            let tokens: Vec<Value> = recipients
                .iter()
                .copied()
                .map(|id| json!(crate::read_state::mention_id_token(id)))
                .collect();
            match message.props.as_object_mut() {
                Some(object) => {
                    object.insert(
                        crate::read_state::MENTION_PROPS_KEY.into(),
                        Value::Array(tokens),
                    );
                }
                None => {
                    message.props = json!({
                        crate::read_state::MENTION_PROPS_KEY: Value::Array(tokens),
                    });
                }
            }
        }
    }

    // The rollup is bumped BEFORE the broadcast is enqueued, so the
    // `thread.updated` row that follows describes a `thread` row that already
    // exists in this transaction — and so a rolled-back reply takes its rollup
    // increment with it. Swift's order exactly (`MessageRoutes.swift:209-281`).
    let updated_thread = match (threads, message.root_id) {
        (ThreadPolicy::Maintain, Some(root_id)) => Some(
            bump_thread_rollup_in_tx(
                &mut *conn,
                workspace_id,
                message.channel_id,
                root_id,
                message.seq,
                message.created_at,
                message.author_member_id,
            )
            .await?,
        ),
        _ => None,
    };

    // ADR-0206 증보 1 F2 — a reply the thread counts follows the thread (same tx, one call).
    crate::thread_follow::auto_follow_in_tx(
        &mut *conn,
        workspace_id,
        &message,
        threads == ThreadPolicy::Maintain,
    )
    .await?;

    // Read AFTER the binding the caller performed and BEFORE the payload is
    // built, which is the only ordering that makes the broadcast describe the
    // row: an earlier read would publish a message with no files, and a later
    // one would publish files the outbox row does not mention.
    let attachments = match attachments_policy {
        AttachmentPolicy::Skip => Vec::new(),
        AttachmentPolicy::Project => message_attachments_in_tx(&mut *conn, message.id).await?,
        AttachmentPolicy::ProjectWithoutMedia => {
            message_attachments_without_media_in_tx(&mut *conn, workspace_id, message.id).await?
        }
    };

    // ADR-0216 D8 · ADR-0226 D5 — the payload describes the row, marker and ref stubs included.
    // #6521: when a non-owner notice is posted into a channel with an active guest,
    // `broadcast_body_override` emits the nameless sentence on the shared channel
    // realtime stream while Postgres keeps the member sentence for non-guest reads.
    let payload = match broadcast_body_override {
        Some(redacted_body) => {
            let mut broadcast_message = message.clone();
            broadcast_message.body = Some(redacted_body.to_string());
            stored_broadcast_payload(workspace_id, &broadcast_message, &attachments, refs)
        }
        None => stored_broadcast_payload(workspace_id, &message, &attachments, refs),
    };
    let outbox_id = emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(message.channel_id),
    )
    .await?;

    // #7720 (ADR-0233 D2 · D3 · D4): single Rust outbox chokepoint for `message.created`,
    // in the same transaction as the message insert. No-op when the switch is off.
    if message.message_type == MessageType::Text {
        momo_outbox::enqueue_message_created_in_tx(
            &mut *conn,
            workspace_id,
            message.id,
            message.channel_id,
            message.seq,
            message.created_at,
            momo_outbox::message_created_enabled_from_env(),
        )
        .await?;
    }

    // Additive second publication on the same channel, same partition key, so
    // the relay keeps it behind the reply it describes.
    if let (Some(root_id), Some(rollup)) = (message.root_id, updated_thread) {
        let thread_payload =
            build_thread_updated_payload(workspace_id, message.channel_id, root_id, &rollup);
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &thread_payload,
            Some(message.channel_id),
        )
        .await?;
    }

    // #5667 — the thread's followers (the ones `auto_follow_in_tx` just pulled in included) hear that
    // their channel's followed-thread total moved. AFTER the reply's own `message.new` and
    // `thread.updated` rows: the relay drains by outbox id, so a thread with many followers never
    // holds the reply itself behind their personal frames.
    crate::thread_follow::signal_followers_of_reply_in_tx(
        &mut *conn,
        workspace_id,
        &message,
        threads == ThreadPolicy::Maintain,
    )
    .await?;

    let thread = own_thread_rollup(&mut *conn, &message, threads).await?;
    Ok(SentMessage {
        call: Default::default(),
        dm_speaker: None,
        message,
        deduped,
        outbox_id: Some(outbox_id),
        thread,
        attachments,
    })
}

/// The rollup a send answers with: the message's OWN thread, and only when the
/// message is a root (Swift `responseThread`, :326-333).
async fn own_thread_rollup(
    conn: &mut PgConnection,
    message: &StoredMessage,
    threads: ThreadPolicy,
) -> Result<Option<ThreadRollup>, DbError> {
    match (threads, message.root_id) {
        (ThreadPolicy::Maintain, None) => fetch_thread_rollup_in_tx(conn, message.id).await,
        _ => Ok(None),
    }
}

/// The write-path spine, running on a caller-supplied connection so it composes
/// inside one tenant transaction with other domain writes. See the module docs
/// for the invariant-by-invariant walkthrough.
pub async fn send_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
) -> Result<SentMessage, DbError> {
    send_line_or_skip_in_tx(conn, workspace_id, input, DmWriter::AgentOrServer)
        .await?
        .ok_or_else(|| DbError::from(sqlx::Error::RowNotFound))
}

/// [`send_message_in_tx`], answering `None` where the conversation takes nothing new (ADR-0241 D6, #8175): nothing was
/// written and the transaction is as it was. For a line that only tells of something: the caller leaves it out and finishes
/// what it does. A caller for whom the line is the point of it all undoes the rest instead.
pub async fn send_line_or_skip_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
    by: DmWriter,
) -> Result<Option<SentMessage>, DbError> {
    let (message, deduped) =
        match insert_message_in_tx(conn, workspace_id, input, None, false, by.into()).await? {
            Inserted::DmUnavailable => return Ok(None),
            inserted => inserted.into_row()?,
        };
    finish_send_in_tx(
        conn,
        workspace_id,
        message,
        deduped,
        MentionPolicy::Skip,
        ThreadPolicy::Skip,
        AttachmentPolicy::Skip,
        &[],
        None,
    )
    .await
    .map(Some)
}

/// A server-composed line **in a thread**, on the raw spine (#2815).
///
/// [`send_message_in_tx`] with one difference: when `input.root_id` is set, the
/// root's rollup is bumped and `thread.updated` is published beside the reply —
/// the same `ThreadPolicy::Maintain` the product spine uses — so a reply a
/// client never sent still shows up as a reply. Everything else stays on the
/// raw spine's side of the line, deliberately:
///
/// * **no mention pass** — the body is server copy. ADR-0193's notices name the
///   agent's owner by display name, and re-reading that as a mention would badge
///   the owner every time somebody else called their agent;
/// * **no hosted-inbox fan-out** — a notice is not something any other hosted
///   runtime should be woken to answer.
///
/// The caller must have validated the root (it is the trigger's own thread, or
/// the trigger itself).
///
/// Since #4622 this is also the spine of an agent's **final answer** — the gateway completion, the
/// managed worker's opening and committing writes, the team AI — because an answer to a request made
/// inside a thread is a reply the thread has to count. Those callers meet the root contract through
/// `GatewayRunSnapshot::trigger_root_id`, which only ever names a live top-level message of the run's
/// channel. The two bullets above still describe them and are not regressions: the gateway completion
/// fans its answer out to the hosted inboxes itself, beside this call
/// (`complete_gateway_run_in_tx`), and the worker and the team AI never did, on either spine.
pub async fn send_thread_notice_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
) -> Result<SentMessage, DbError> {
    send_thread_notice_with_broadcast_body_in_tx(conn, workspace_id, input, None).await
}

/// [`send_thread_notice_in_tx`], answering `None` where the conversation takes nothing new (ADR-0241 D6, #8175), as
/// [`send_line_or_skip_in_tx`] does. A line that is there already is given back.
pub async fn send_thread_notice_or_skip_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
) -> Result<Option<SentMessage>, DbError> {
    thread_notice_in_tx(conn, workspace_id, input, None).await
}

/// [`send_thread_notice_in_tx`] with an optional `broadcast_body_override`
/// emitted in the channel `message.new` outbox payload (#6521: keeps the stored
/// member sentence in Postgres while preventing guest subscribers on a channel
/// from receiving an owner display name over realtime).
pub async fn send_thread_notice_with_broadcast_body_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
    broadcast_body_override: Option<&str>,
) -> Result<SentMessage, DbError> {
    thread_notice_in_tx(conn, workspace_id, input, broadcast_body_override)
        .await?
        .ok_or_else(|| DbError::from(sqlx::Error::RowNotFound))
}

async fn thread_notice_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
    broadcast_body_override: Option<&str>,
) -> Result<Option<SentMessage>, DbError> {
    let by = DmWriter::AgentOrServer;
    let (message, deduped) =
        match insert_message_in_tx(conn, workspace_id, input, None, false, by.into()).await? {
            Inserted::DmUnavailable => return Ok(None),
            inserted => inserted.into_row()?,
        };
    finish_send_in_tx(
        conn,
        workspace_id,
        message,
        deduped,
        MentionPolicy::Skip,
        ThreadPolicy::Maintain,
        AttachmentPolicy::Skip,
        &[],
        broadcast_body_override,
    )
    .await
    .map(Some)
}

/// An agent's **final answer carrying the pictures its run wrote** (ADR-0151 증보 8 W9, #5371):
/// [`send_thread_notice_in_tx`] plus the one thing that spine never did — bind attachments and project
/// them, **before** the broadcast, so the `message.new` payload and the history carry `attachments`.
///
/// The attachment ids are **not the caller's**: they are the ids this run's write tokens recorded
/// ([`crate::run_picture_ids_in_tx`], keyed by `input.run_id`), in slot order. A picture
/// another run wrote, in the same channel by the same agent and still unbound, is not in that record
/// and is not bound (security review L2). A run that wrote none behaves exactly like
/// [`send_thread_notice_in_tx`] apart from the projection.
///
/// A refusal of the binding travels in the `Ok` half; **the caller must roll back** (a savepoint taken
/// before this call) and send the answer again without pictures — a message that shipped without the
/// picture it promised is worse than one that says the picture failed. A retried send (`deduped`)
/// binds nothing again.
pub async fn send_thread_notice_with_run_pictures_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
) -> Result<Result<SentMessage, AttachmentLinkRejected>, DbError> {
    let run_id = input.run_id;
    let channel_id = input.channel_id;
    let author_member_id = input.author_member_id;
    let by = DmWriter::AgentOrServer;
    let (message, deduped) =
        insert_message_in_tx(conn, workspace_id, input, None, false, by.into())
            .await?
            .into_row()?;
    if !deduped {
        if let Some(run_id) = run_id {
            let attachment_ids =
                crate::agent_picture::run_picture_ids_in_tx(conn, workspace_id, run_id).await?;
            if !attachment_ids.is_empty() {
                if let Err(rejected) = link_attachments_in_tx(
                    &mut *conn,
                    workspace_id,
                    channel_id,
                    message.id,
                    message.seq,
                    author_member_id,
                    None,
                    &attachment_ids,
                )
                .await?
                {
                    return Ok(Err(rejected));
                }
            }
        }
    }
    Ok(Ok(finish_send_in_tx(
        conn,
        workspace_id,
        message,
        deduped,
        MentionPolicy::Skip,
        ThreadPolicy::Maintain,
        AttachmentPolicy::ProjectWithoutMedia,
        &[],
        None,
    )
    .await?))
}

/// Does a reply of this type count toward its thread's 「답글 N개」? The product's one counting rule:
/// `text` and `approval_request` do, every other type does not. Core `countsAsReply`
/// (`packages/momo-core/src/features/timeline/threadSummary.ts`) is this rule on the client, and the
/// two have to agree or a reload shows a different number than the live view did — a `system` or
/// tool line the server counted and the client did not (the work-session event lines are the standing
/// example: they carry a `root_id` on the Skip spine for exactly this reason).
pub fn counts_as_thread_reply(message_type: MessageType) -> bool {
    matches!(
        message_type,
        MessageType::Text | MessageType::ApprovalRequest
    )
}

/// One **line of an agent run** in its place (#4646, ADR-0148 증보 2026-11-05): a server-written line that
/// may stand under a thread root, on the spine whose rollup follows the counting rule above.
///
/// * a `text` or `approval_request` line (the answer, a card) goes through [`send_thread_notice_in_tx`]:
///   the root's rollup moves and `thread.updated` is published, so the number a reload reads is the
///   number the live view showed;
/// * any other line (`tool_call`, `tool_result`, a `system` notice) goes through [`send_message_in_tx`]
///   with the same `root_id`: it belongs to the thread and shows in it, but is not counted, exactly as
///   the client does not count it.
///
/// With no `root_id` the two spines are the same write, so a caller that may or may not have a place
/// does not branch.
pub async fn send_run_line_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
) -> Result<SentMessage, DbError> {
    send_run_line_or_skip_in_tx(conn, workspace_id, input)
        .await?
        .ok_or_else(|| DbError::from(sqlx::Error::RowNotFound))
}

/// [`send_run_line_in_tx`], answering `None` where the conversation takes nothing new (ADR-0241 D6, #8175).
pub async fn send_run_line_or_skip_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
) -> Result<Option<SentMessage>, DbError> {
    if counts_as_thread_reply(input.message_type) {
        send_thread_notice_or_skip_in_tx(conn, workspace_id, input).await
    } else {
        send_line_or_skip_in_tx(conn, workspace_id, input, DmWriter::AgentOrServer).await
    }
}

/// The REST send path's spine (B1.2): [`send_message_in_tx`] plus the mention
/// pass, with an optional provenance assertion — one function because Swift's
/// `MessageRoutes.send` is one path, and because the three steps have an order
/// that must not be re-arranged by a caller:
///
/// 1. **insert** — assigns `seq` and `message.id`, and carries the stream's
///    opening marker when [`SendExtras::opens_stream`] is set (#1173). On this
///    statement and no later one: a marker that waited for a second write would
///    be missing for exactly the turns that die before it;
/// 2. **provenance** (when signed) — verified over the props **as inserted**, so
///    a client can sign what it sent. Recording after the mention pass would
///    make every mentioning message fail verification, since no client can
///    predict the ids the server is about to add;
/// 3. **attachment binding** (ADR-0151, when `attachmentIds` is non-empty and
///    the insert was real) — before the mention pass because it is the step that
///    can still refuse the whole send, and refusing early means the mention
///    badges of a message that will not exist are never written;
/// 4. **mentions, then the thread rollup, then the attachment read, then
///    broadcast** — the payload carries `props.mention_member_ids` and
///    `attachments` exactly like Swift's, so a realtime client highlights a
///    mention and draws a file card without a second fetch; and when the send is
///    a reply, the root's rollup is bumped first so the `thread.updated`
///    publication committed beside the reply describes a row that already
///    exists.
///
/// The caller must have validated the `root_id` (see
/// [`validate_thread_root_in_tx`]) before calling this: the rollup bump takes
/// the root's row lock and would happily create one for a root in another
/// channel.
///
/// A rejection travels in the `Ok` half (see [`SendRejected`]); the caller must
/// roll the transaction back, so neither a refused assertion nor a refused
/// attachment can leave the message behind as if it had been sent plain.
pub async fn send_message_with_mentions_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
    extras: SendExtras<'_>,
) -> Result<Result<SentMessage, SendRejected>, DbError> {
    send_message_with_mentions_via_in_tx(conn, workspace_id, input, extras, None).await
}

/// Data determined after the real insert, before the mention ledger and outbox.
#[derive(Default)]
pub struct BeforeBroadcast {
    pub refs: Vec<MessageRefStub>,
    pub call: crate::called::room::Call,
}

impl From<Vec<MessageRefStub>> for BeforeBroadcast {
    fn from(refs: Vec<MessageRefStub>) -> Self {
        Self {
            refs,
            ..Self::default()
        }
    }
}

/// Boxed future returned by the pre-broadcast hook of [`send_message_with_mentions_and_refs_in_tx`].
pub type BeforeBroadcastFuture<'c, E, T = Vec<MessageRefStub>> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, E>> + Send + 'c>>;

/// [`send_message_with_mentions_in_tx`], recording **how** the message was sent
/// (`message.sent_via`, ADR-0216 D8 · R12, #4660).
///
/// `sent_via` is the caller's statement about the request's *authenticated credential* —
/// `Some(SentVia::Dev)` exactly when a developer token sent it — and must never be derived
/// from anything the request carries. It rides the same insert as the text (so the
/// marker exists from the first byte any reader can see) and the `message.new` payload
/// built from that row. A deduped retry answers the stored row, marker and all: the
/// marker says how the message was *made*, not how it was last asked for.
///
/// `None` is [`send_message_with_mentions_in_tx`] exactly, which is how every other
/// producer keeps writing `NULL`.
pub async fn send_message_with_mentions_via_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
    extras: SendExtras<'_>,
    sent_via: Option<SentVia>,
) -> Result<Result<SentMessage, SendRejected>, DbError> {
    send_message_with_mentions_and_refs_in_tx(
        conn,
        workspace_id,
        input,
        extras,
        sent_via,
        |_conn, _message, _deduped| Box::pin(async move { Ok::<_, DbError>(Vec::new()) }),
    )
    .await
}

/// [`send_message_with_mentions_via_in_tx`] with a caller hook that runs **after** the message
/// insert and attachment binding and **before** mentions and `message.new` broadcast
/// (ADR-0226 D5, #6366).
///
/// Used by `oort_message_post` to write its `origin` row into `message_ref` in the same
/// transaction: if the per-run limit refuses the post (`Err`), the caller's error rolls back the
/// entire send before any mention badge, thread rollup, outbox row, or hosted-inbox entry is
/// written; if it succeeds, the returned [`MessageRefStub`] list (or empty when the display switch
/// is off) rides the `message.new` outbox payload.
pub async fn send_message_with_mentions_and_refs_in_tx<E, F, T>(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
    extras: SendExtras<'_>,
    sent_via: Option<SentVia>,
    before_broadcast: F,
) -> Result<Result<SentMessage, SendRejected>, E>
where
    E: From<DbError> + Send,
    F: for<'c> FnOnce(
        &'c mut PgConnection,
        &'c StoredMessage,
        bool,
    ) -> BeforeBroadcastFuture<'c, E, T>,
    T: Into<BeforeBroadcast>,
{
    let SendExtras {
        signature,
        attachment_ids,
        via_token_id,
        opens_stream,
        subscription_agents_disabled,
        claude_subscription_agents_disabled,
        also_in_channel,
        by_person,
        read_dm_speaker,
    } = extras;
    if let Some(signature) = signature {
        if input.client_msg_id.is_none() {
            return Ok(Err(ProvenanceRejected::MissingClientMsgId.into()));
        }
        if signature.signer_member_id != input.author_member_id {
            return Ok(Err(ProvenanceRejected::SignerIsNotAuthor.into()));
        }
        // #1173 — the marker below lands on the very props this signature is
        // about to be verified over, so the pair is refused by name rather than
        // left to fail as a bad signature. See `ProvenanceRejected`.
        if opens_stream {
            return Ok(Err(ProvenanceRejected::SignedStreamOpen.into()));
        }
    }

    // #1173 — before the insert, because the whole point of the marker is that
    // it rides the same statement as the opening text. Written here rather than
    // by the caller because the key is server-owned: the route strips
    // `momo.stream` from client props exactly so this is its only writer.
    let input = if opens_stream {
        opening_stream_input(input)
    } else {
        input
    };

    let channel_id = input.channel_id;
    let author_member_id = input.author_member_id;
    let by = if by_person {
        DmWriter::Person
    } else {
        DmWriter::AgentOrServer
    };
    // ADR-0241 D8 (#8175): 채널의 순번을 잡기 전에 읽고 견줘요. 긴 글이 다른 사람의 보내기를 기다리게 하지 않아요.
    // 서명한 글은 누가 썼든 거절이에요: 가리면 서명한 그 글이 아니고, 서명을 빼고 저장하면 보낸 쪽이 모르게 돼요.
    let blocked = if by_person || signature.is_some() {
        let filter = crate::word_filter::word_filter_in_tx(conn, workspace_id).await?;
        crate::word_filter::blocked_words(&filter, input.body.as_deref(), &input.props)
    } else {
        None
    };
    let (message, deduped, dm_speaker) = match insert_message_in_tx(
        conn,
        workspace_id,
        input,
        sent_via,
        also_in_channel,
        Saying {
            by,
            read_dm_speaker,
            blocked,
        },
    )
    .await?
    {
        Inserted::Row(message, deduped, speaker) => (*message, deduped, speaker),
        Inserted::HiddenDuplicate => return Ok(Err(SendRejected::BeforeHistoryFloor)),
        Inserted::ChannelArchived => return Ok(Err(SendRejected::ChannelArchived)),
        Inserted::DmUnavailable => return Ok(Err(SendRejected::DmUnavailable)),
        Inserted::WordBlocked(words) => return Ok(Err(SendRejected::WordBlocked(words))),
    };

    if let Some(signature) = signature {
        // `client_msg_id` was checked above; the stored row is the digest's
        // subject, so re-read it from the message rather than the request.
        let client_msg_id = match client_msg_id_of(&mut *conn, &message).await? {
            Some(id) => id,
            None => return Ok(Err(ProvenanceRejected::MissingClientMsgId.into())),
        };
        if let Err(rejected) =
            record_message_provenance(&mut *conn, workspace_id, &message, client_msg_id, signature)
                .await?
        {
            return Ok(Err(rejected.into()));
        }
    }

    // `!deduped` is Swift's `if didInsert` guard (`MessageRoutes.swift:174`) and
    // it is what makes a retried send safe: binding again would find the
    // attachment already linked — to this very message — and refuse a request
    // that had in fact succeeded.
    if !deduped && !attachment_ids.is_empty() {
        if let Err(rejected) = link_attachments_for_message_send_in_tx(
            &mut *conn,
            workspace_id,
            channel_id,
            message.id,
            message.seq,
            author_member_id,
            via_token_id,
            attachment_ids,
        )
        .await?
        {
            return Ok(Err(rejected.into()));
        }
    }

    // ADR-0226 D5 (#6366): caller records any structured ref rows (and may refuse the whole send
    // via `Err`) before mentions, thread rollup, and the `message.new` broadcast are emitted.
    let BeforeBroadcast { refs, call } = before_broadcast(conn, &message, deduped).await?.into();

    let mut sent = finish_send_in_tx(
        conn,
        workspace_id,
        message,
        deduped,
        MentionPolicy::Record(&call),
        ThreadPolicy::Maintain,
        AttachmentPolicy::Project,
        &refs,
        None,
    )
    .await?;

    sent.dm_speaker = dm_speaker;
    sent.call = call;

    // 5. **the hosted inbox projection** (ADR-0162 / HAP-E5) — in this
    //    transaction, after the broadcast, and on the product send spine rather
    //    than on `finish_send_in_tx`.
    //
    //    On the spine it would also project every internal system line this
    //    server writes through the raw path (a paused-agent notice, a gateway
    //    answer) and would silently change what HAP-E4's own conformance suite
    //    is asserting about `send_message_in_tx`. Here it covers exactly the two
    //    doors a person or an adapter actually speaks through — REST send and
    //    the Agent Port's `oort_message_post` — and the gateway completion adds
    //    its own call for the answer it writes.
    //
    //    A deduped retry is a no-op twice over: the reference append is itself
    //    idempotent on `(connection, message)` and consumes no sequence.
    crate::hosted_inbox::fan_out_message_reference_in_tx(
        conn,
        workspace_id,
        sent.message.channel_id,
        sent.message.id,
        sent.message.author_member_id,
        !subscription_agents_disabled,
        !claude_subscription_agents_disabled,
    )
    .await?;
    Ok(Ok(sent))
}

/// The send's props with the stream's opening marker stamped in (#1173).
///
/// The same object [`crate::opening_stream_props`] gives the in-process producer
/// (`momo-agent-worker`'s `stream.rs`), under the same key, so a message opened
/// over REST and one opened in-process are indistinguishable to every reader —
/// including [`crate::open_stream_message_for_run_in_tx`], which is what can
/// still close a half-written answer whose producer died.
///
/// A non-object `props` is not a shape this crate's callers produce (the route
/// builds an object or nothing), and if one ever arrives, losing it costs less
/// than losing the marker — the same trade `stream.rs::opening_props` makes.
fn opening_stream_input(mut input: NewMessage) -> NewMessage {
    let mut object = match input.props {
        Value::Object(object) => object,
        _ => Map::new(),
    };
    object.insert(STREAM_PROPS_KEY.to_string(), opening_stream_props());
    input.props = Value::Object(object);
    input
}

/// The stored row's `client_msg_id` — the value the provenance digest binds.
///
/// Read back from the row rather than taken from the request because on a
/// deduped retry the *stored* message is the assertion's subject, and its key is
/// the one already in the unique index.
async fn client_msg_id_of(
    conn: &mut PgConnection,
    message: &StoredMessage,
) -> Result<Option<Uuid>, DbError> {
    let id: Option<Uuid> = sqlx::query_scalar("SELECT client_msg_id FROM message WHERE id = $1")
        .bind(message.id)
        .fetch_one(&mut *conn)
        .await?;
    Ok(id)
}

/// A provenance assertion accompanying a message send (ADR-0146).
///
/// `signer_pubkey_b64` is the key **the server resolved** for `signer_member_id`
/// — never one the request supplied. A client-supplied key verifies its own
/// signature and proves nothing, so the resolution step is where the trust
/// actually lives; see [`crate::identity::resolve_member_signing_key`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageSignature {
    pub signer_member_id: Uuid,
    /// Base64 32-byte Ed25519 public key, from the registry.
    pub signer_pubkey_b64: String,
    /// Base64 64-byte Ed25519 signature over the
    /// `momo.provenance.message.v1` bytes.
    pub signature_b64: String,
}

/// Send a message **with** an actor signature, recording provenance in the same
/// transaction as the write (ADR-0146 §범위 1).
///
/// This is additive, and deliberately a second function rather than a parameter
/// on [`send_message_in_tx`]: the unsigned path is byte-for-byte unchanged, so
/// "unsigned actions keep working" is a property of the code shape rather than
/// of a branch someone has to keep correct.
///
/// ## Two-stage, in order
///
/// 1. The actor signed *content* — channel, author, `client_msg_id`, type, body
///    and props — before this server assigned anything.
/// 2. The write happens (or dedups). Only now does `message.id` exist.
/// 3. `record_provenance` re-derives the stage-1 bytes **from the stored row**,
///    verifies the signature over them, and writes the sidecar keyed by that
///    `message.id`. Deriving from the stored row rather than from the request is
///    what makes the digest describe what was actually persisted: a client that
///    signed over props the server strips fails here, visibly.
///
/// A deduped retry still records: the assertion is about the same message, and
/// `action_signature_signature_uniq` collapses the repeat to one row.
///
/// Rejections travel in the `Ok` half (see [`ProvenanceRejected`]) so this fits
/// the `with_tenant_tx` closure. The caller must roll the transaction back on a
/// rejection — that is what stops a refused signature from leaving the message
/// behind as if it had been sent unsigned.
pub async fn send_signed_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewMessage,
    signature: &MessageSignature,
) -> Result<Result<SentMessage, ProvenanceRejected>, DbError> {
    let Some(client_msg_id) = input.client_msg_id else {
        return Ok(Err(ProvenanceRejected::MissingClientMsgId));
    };
    if signature.signer_member_id != input.author_member_id {
        return Ok(Err(ProvenanceRejected::SignerIsNotAuthor));
    }

    let sent = send_message_in_tx(conn, workspace_id, input).await?;
    match record_message_provenance(conn, workspace_id, &sent.message, client_msg_id, signature)
        .await?
    {
        Ok(()) => Ok(Ok(sent)),
        Err(rejected) => Ok(Err(rejected)),
    }
}

/// Verify one signature over a stored message and write the provenance sidecar.
///
/// Canonical props = the **stored** jsonb, serialized compactly with sorted keys
/// (`serde_json::Map` is a `BTreeMap` in this build, and jsonb already
/// normalizes key order), so the digest describes the row rather than the
/// request. Shared by [`send_signed_message_in_tx`] and
/// [`send_message_with_mentions_in_tx`] so the two signed paths cannot drift
/// into signing different bytes.
async fn record_message_provenance(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message: &StoredMessage,
    client_msg_id: Uuid,
    signature: &MessageSignature,
) -> Result<Result<(), ProvenanceRejected>, DbError> {
    let props_json = serde_json::to_string(&message.props).map_err(|error| {
        DbError::from(sqlx::Error::Decode(
            format!("stored props are not serializable: {error}").into(),
        ))
    })?;
    let action = SignedAction::Message(MessageContent {
        workspace_id,
        channel_id: message.channel_id,
        author_member_id: message.author_member_id,
        client_msg_id,
        message_type: message.message_type.as_db_label(),
        body: message.body.as_deref(),
        props_json: &props_json,
    });

    match record_provenance(
        conn,
        workspace_id,
        &EntityRef::new(ENTITY_MESSAGE, message.id),
        &Signer::member(&signature.signer_pubkey_b64, signature.signer_member_id),
        &signature.signature_b64,
        &action,
    )
    .await
    {
        Ok(_) => Ok(Ok(())),
        Err(ProvenanceError::SignatureRejected { .. }) => {
            Ok(Err(ProvenanceRejected::SignatureRejected))
        }
        Err(ProvenanceError::Db(error)) => Err(DbError::from(error)),
    }
}

/// Send a message: the spine wrapped in the tenant transaction (sole RLS GUC
/// seam). Commits on success; a mid-flight error rolls back the message *and* its
/// outbox row together (invariant #3).
pub async fn send_message(
    pool: &PgPool,
    workspace_id: Uuid,
    input: NewMessage,
) -> Result<SentMessage, MessagingError> {
    let sent = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { send_message_in_tx(conn, workspace_id, input).await })
    })
    .await?;
    Ok(sent)
}

/// Look a message up by the idempotency triple, without writing anything
/// (B2.6).
///
/// This is the read half of the `(channel_id, author_member_id, client_msg_id)`
/// unique index that [`send_message_in_tx`] writes against — the same predicate,
/// so a caller can ask *"has this idempotency key already produced a message?"*
/// **before** deciding whether a send is legal, instead of learning it from the
/// send's `deduped` flag afterwards.
///
/// The gateway completion needs exactly that ordering (Swift
/// `AgentGatewayRoutes.existingFinalMessage`, :1305-1326): on an already-terminal
/// run it must *replay* the final message when one exists and *refuse* with a 409
/// when one does not. Calling [`send_message_in_tx`] first would insert one in
/// the second case, silently turning a cancelled run into a completed one.
///
/// `deleted_at` is deliberately **not** filtered: the row still occupies the
/// unique index, so pretending it is absent would let a caller "re-send" into a
/// constraint violation.
pub async fn find_client_message_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    author_member_id: Uuid,
    client_msg_id: Uuid,
) -> Result<Option<StoredMessage>, DbError> {
    let sql = format!(
        "SELECT {STORED_COLS} FROM message \
          WHERE channel_id = $1 AND author_member_id = $2 AND client_msg_id = $3 \
          LIMIT 1"
    );
    let row = sqlx::query(&sql)
        .bind(channel_id)
        .bind(author_member_id)
        .bind(client_msg_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_stored)
        .transpose()
        .map_err(DbError::from)
}

/// Find one live read projection without widening the caller's message RLS.
pub async fn find_message_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    message_id: Uuid,
) -> Result<Option<StoredMessage>, DbError> {
    let sql = format!("SELECT {STORED_COLS} FROM message WHERE channel_id=$1 AND id=$2 LIMIT 1");
    let row = sqlx::query(&sql)
        .bind(channel_id)
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_stored)
        .transpose()
        .map_err(DbError::from)
}

/// [`find_message_in_tx`], and the message stays as it is until this transaction ends. For whoever makes a run out of a
/// message that was said earlier: a delete in between would leave its words behind in the new run (ADR-0241 D7 ④). One that
/// is under way is waited for, and one that comes later finds the run.
pub async fn hold_message_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    message_id: Uuid,
) -> Result<Option<StoredMessage>, DbError> {
    let sql =
        format!("SELECT {STORED_COLS} FROM message WHERE channel_id=$1 AND id=$2 FOR KEY SHARE");
    let row = sqlx::query(&sql)
        .bind(channel_id)
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_stored)
        .transpose()
        .map_err(DbError::from)
}

/// Shallow-merge a patch into a stored message's `props` (Swift
/// `ApprovalDecisionRoutes.patchApprovalRequestMessage` :668-693).
///
/// Lives here because it is `message` SQL and this crate is where that lives —
/// `momo-agent` owns the `approval` row and deliberately owns no message
/// statement, so an approval decision that needs to re-render its card comes
/// through this door rather than growing a second `UPDATE message` elsewhere.
///
/// `||` is a **shallow** merge on purpose: the patch replaces the keys it names
/// and leaves every other key the producer wrote (`tool_name`, `arguments`,
/// `call_id`, …) untouched. A whole-object replace would blank the card.
///
/// A deleted message is left alone, here and in every other writer of `props`: what a card says must
/// not come back onto one that was taken down (ADR-0241 D7, #8175).
///
/// Emits no broadcast: the caller publishes its updated full row explicitly.
/// Approval settlement uses `settle_approval_card_in_tx` (ADR-0186 v6 R-b),
/// which updates props and body together and emits `message.edited`; timelines
/// do not consume `approval.decided`.
pub async fn patch_message_props_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    patch: &Value,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE message \
            SET props = COALESCE(props, '{}'::jsonb) || $3 \
          WHERE id = $2 AND workspace_id = $1 AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(patch)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// [`patch_message_props_in_tx`] plus a list of keys to **remove**.
///
/// The shallow `||` merge cannot delete: writing `{"k": null}` leaves the key
/// present holding a JSON null, and a reader that asks `"k" in props` still
/// sees it. That difference is load-bearing wherever a props key means "this
/// happened" by its **presence** — ADR-0186's `last_attempt` is the first such
/// key (a decision refused for want of authority sets it; the decision that
/// follows must make it gone, not null).
///
/// `- text[]` is the jsonb delete operator, applied after the merge so one
/// statement can set some keys and drop others without reading the object
/// first — a read-modify-write here would race the other writers of this row.
/// Removing a key that was never there is a no-op, which is why the decision
/// route can prune unconditionally instead of branching on card kind.
///
/// Emits no broadcast, for the same reason [`patch_message_props_in_tx`] does
/// not.
pub async fn patch_and_prune_message_props_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    patch: &Value,
    prune: &[&str],
) -> Result<bool, DbError> {
    let prune: Vec<String> = prune.iter().map(|key| (*key).to_string()).collect();
    let updated = sqlx::query(
        "UPDATE message \
            SET props = (COALESCE(props, '{}'::jsonb) || $3) - $4::text[] \
          WHERE id = $2 AND workspace_id = $1 AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(patch)
    .bind(&prune)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// Take the words of a call out of what the runs it called posted. The worker writes an excerpt of the call into the
/// `props` of every answer (`source_attribution`, `momo_agent::mention::message_source`), so a call that was taken down
/// would still be quoted there (ADR-0241 D7 ④, #8175).
///
/// Only the server's own copy goes: what an agent repeats in its answer is the answer's. No app draws the excerpt, so
/// nothing is published, and the answer does not count as edited.
pub async fn forget_quoted_call_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    called_run_ids: &[Uuid],
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE message SET props = props #- '{source_attribution,excerpt}' \
          WHERE workspace_id = $1 AND run_id = ANY($2) \
            AND props #> '{source_attribution,excerpt}' IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(called_run_ids)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Patch the in-channel system card (`props.source = "server.hosted_seat_request.v1"`)
/// for a single `hosted_seat_request` (`#7527 AI-E3`) when it settles (`withdrawn`,
/// `approved`, or `declined`) and re-publish the card in place via `message.edited`.
///
/// No new message row, no `channel_seq` increment, no `inbox_item`, and no push
/// candidate is emitted.
#[allow(clippy::too_many_arguments)]
pub async fn settle_hosted_seat_request_card_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    seat_request_id: Uuid,
    status: &str,
    decided_at: chrono::DateTime<chrono::Utc>,
    body: Option<&str>,
    refs_policy: crate::EditedFrameRefs,
) -> Result<bool, DbError> {
    let decided_at_rfc3339 = decided_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let patch = serde_json::json!({
        "status": status,
        "decided_at": decided_at_rfc3339,
    });
    let message_id: Option<Uuid> = sqlx::query_scalar(
        "UPDATE message \
            SET props = COALESCE(props, '{}'::jsonb) || $4::jsonb, \
                body = COALESCE($5, body) \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND client_msg_id = $3 \
            AND type = 'system' \
            AND props->>'source' = 'server.hosted_seat_request.v1' \
            AND props->>'seat_request_id' = $3::text \
            AND deleted_at IS NULL \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(seat_request_id)
    .bind(&patch)
    .bind(body)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(message_id) = message_id else {
        return Ok(false);
    };
    crate::emit_message_edited_in_tx(conn, workspace_id, message_id, refs_policy).await?;
    Ok(true)
}

/// List a channel's live messages in ascending `seq` order (the authoritative
/// per-channel order), capped at `limit`.
pub async fn list_messages(
    conn: &mut PgConnection,
    channel_id: Uuid,
    limit: i64,
) -> Result<Vec<StoredMessage>, DbError> {
    let sql = format!(
        "SELECT {STORED_COLS} FROM message \
          WHERE channel_id = $1 AND deleted_at IS NULL \
          ORDER BY seq ASC \
          LIMIT $2"
    );
    let rows = sqlx::query(&sql)
        .bind(channel_id)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(decode_stored)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// Which page of a channel's history to read (Swift `MessageRoutes.history`
/// cursors, `MessageRoutes.swift:363-370`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryCursor {
    /// No cursor — newest messages first (`ORDER BY seq DESC`).
    Newest,
    /// `before=<seq>`: strictly older messages, newest-first.
    Before(i64),
    /// `after=<seq>`: the realtime-recovery backfill — strictly newer messages
    /// in ASCENDING order. Takes precedence over `before` when both are given
    /// (Swift checks `after` first).
    After(i64),
}

impl HistoryCursor {
    /// Resolve the `before`/`after` query pair the way Swift does: `after` wins.
    pub fn from_query(before: Option<i64>, after: Option<i64>) -> Self {
        match (after, before) {
            (Some(after), _) => HistoryCursor::After(after),
            (None, Some(before)) => HistoryCursor::Before(before),
            (None, None) => HistoryCursor::Newest,
        }
    }
}

/// Default history page size (Swift `?? 50`).
pub const HISTORY_LIMIT_DEFAULT: i64 = 50;
/// Maximum history page size (Swift `min(max(…, 1), 200)`).
pub const HISTORY_LIMIT_MAX: i64 = 200;

/// Clamp a client-supplied page size to `1..=200`, defaulting to 50 — byte-for-
/// byte the Swift clamp so a client cannot widen the page by asking.
pub fn clamp_history_limit(limit: Option<i64>) -> i64 {
    limit
        .unwrap_or(HISTORY_LIMIT_DEFAULT)
        .clamp(1, HISTORY_LIMIT_MAX)
}

/// A history row plus the reply rollup that rides with it (Swift's history
/// `LEFT JOIN thread`, `MessageRoutes.swift:397-398`).
///
/// The rollup travels on the page rather than behind a second request because
/// the alternative is one round trip per visible root message just to decide
/// whether to draw a badge — the "2-hop closure" the web client's `Message`
/// type is written against (`clients/web/src/lib/api.ts:165-171`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PagedMessage {
    pub message: StoredMessage,
    /// Present only for a root message with replies.
    pub thread: Option<ThreadRollup>,
    /// The quoted message, resolved (ADR-0148 규칙 3). Present whenever
    /// [`StoredMessage::reply_to_id`] is set — a tombstoned target still
    /// resolves, as a tombstone.
    pub reply_to: Option<QuotedMessage>,
    /// The completed attachments on this message (ADR-0151 D1), resolved in the
    /// **same statement** as the page — see [`PAGED_ATTACHMENT_JOIN`].
    pub attachments: Vec<MessageAttachment>,
}

/// The quoted message a client draws above a reply (ADR-0148 규칙 3/4).
///
/// **A reference, resolved at read time — never a snapshot.** Nothing is copied
/// into the quoting message's own row, so an edit of the original changes every
/// quote of it on the next fetch and a deletion turns every quote of it into a
/// tombstone. Persisting the quoted text would create a copy that outlives the
/// author's decision to delete, which is precisely what the ADR refuses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuotedMessage {
    pub id: Uuid,
    pub seq: i64,
    pub author_member_id: Uuid,
    pub message_type: MessageType,
    /// `NULL` on a tombstone, because [`crate::interaction::delete_message_in_tx`]
    /// NULLs the column. The quote block therefore has nothing to render but
    /// "삭제된 메시지" — the deletion is enforced by the absence of the text, not
    /// by a client agreeing to hide it.
    pub body: Option<String>,
    pub state: String,
    pub edited_at: Option<DateTime<Utc>>,
    pub deleted_at: Option<DateTime<Utc>>,
    /// 규칙 4 — the quoted message *itself* quotes something. A **marker, not a
    /// second level**: expanding the inner quote would grow one step of a
    /// staircase per hop, so the id is deliberately not projected here. A client
    /// draws "↳ 인용" and stops.
    pub quotes_another: bool,
    /// The quoted row's `props.kind`, and **nothing else from its props**
    /// (#1510).
    ///
    /// A card message rides an ordinary row: `type = 'text'`, `body IS NULL`,
    /// and the card itself in `props` (`props.kind = 'completion_report'`, the
    /// shape #1454 commits). The quote block's tombstone belt reads "a text with
    /// no body is deleted" — true for every row until that commit landed, and a
    /// lie about every card since. The signal that separates them has to cross
    /// the wire, because no client can tell a card from a tombstone out of the
    /// four fields above.
    ///
    /// One key, not the props object: the props of a card hold its whole payload
    /// (summary, bullets, gate rows), and shipping that beside a two-line quote
    /// would be both the snapshot 규칙 3 refuses and the "펼치지 않는다" 미결 2
    /// answers. `NULL` for a tombstone as well — a deleted row keeps its props,
    /// and the deletion is allowed to leave nothing behind but the fact of it.
    ///
    /// **A non-empty JSON string, or nothing.** `props` is free-form `jsonb` and
    /// only the REST send path narrows it to strings (`props_value`); workers and
    /// `momo-t3` write `serde_json::Value` straight in, so `"kind": 12` is
    /// reachable. `->>` would stringify that to `"12"` and `""` would ride as a
    /// present-but-empty kind — either one is a row the client would call a card
    /// on the refetch path while its own `presentPropsKind` (string, non-empty)
    /// calls it a tombstone locally, so the same original would read two ways
    /// depending on which path resolved it. The projection therefore states the
    /// client's predicate in SQL rather than trusting the writers.
    pub props_kind: Option<String>,
    /// Server-stamped `props->>'subscription_notice'` when `props->>'source'`
    /// matches [`SUBSCRIPTION_NOTICE_SOURCE`] on a live quoted row (#6521).
    /// Internal read metadata used for guest redaction; never serialized.
    pub subscription_notice_kind: Option<String>,
}

/// The history/replies column list with the rollup join attached. Column names
/// are unqualified in the result set, so [`decode_stored`] reads it unchanged.
const PAGED_COLS: &str = "m.id, m.workspace_id, m.channel_id, m.seq, m.hlc_ts, m.hlc_count, \
     m.author_member_id, m.type::text AS message_type, m.state::text AS state, m.body, m.props, \
     m.root_id, m.reply_to_id, m.created_at, m.edited_at, m.deleted_at, m.sent_via, \
     m.also_in_channel, \
     t.reply_count, t.last_reply_seq, \
     CASE WHEN t.last_reply_at IS NULL THEN NULL \
          ELSE floor(extract(epoch from t.last_reply_at) * 1000)::bigint \
     END AS last_reply_at_ms, \
     t.participant_ids AS thread_participant_ids, \
     q.id AS quote_id, q.seq AS quote_seq, q.author_member_id AS quote_author_member_id, \
     q.type::text AS quote_message_type, q.state::text AS quote_state, q.body AS quote_body, \
     q.edited_at AS quote_edited_at, q.deleted_at AS quote_deleted_at, \
     (q.reply_to_id IS NOT NULL) AS quote_quotes_another, \
     CASE WHEN q.state::text <> 'deleted' \
           AND jsonb_typeof(q.props->'kind') = 'string' \
           AND (q.props->>'kind') <> '' \
          THEN q.props->>'kind' \
     END AS quote_props_kind, \
     CASE WHEN q.state::text <> 'deleted' \
           AND q.deleted_at IS NULL \
           AND q.props->>'source' = 'server.subscription_agent.notice.v1' \
          THEN q.props->>'subscription_notice' \
     END AS quote_subscription_notice_kind";

/// [`PAGED_COLS`] plus the attachment aggregate. A second constant rather than
/// an extension of the first because `interaction.rs` keeps its own column list
/// (`INTERACTION_COLS`) and does not carry either join. That list is a **sibling,
/// not a derivative**: it selects no `q.*` at all and its rows are decoded by
/// [`decode_stored_row`], never by [`decode_quoted`] — so the quote columns added
/// here cannot be missing from a statement that tries to read them (#1510 review).
fn paged_cols_with_attachments() -> String {
    format!("{PAGED_COLS}, {PAGED_ATTACHMENT_COL}")
}

/// The join predicate. `m.root_id IS NULL` is not redundant with
/// `t.root_id = m.id`: a reply's id could in principle key its own `thread` row,
/// and this clause is what keeps momo threads one level deep in the projection
/// as well as in the write path.
const PAGED_THREAD_JOIN: &str =
    "LEFT JOIN thread t ON t.root_id = m.id AND m.root_id IS NULL AND t.reply_count > 0";

/// The quote join (ADR-0148 §3-2).
///
/// **This is the whole N+1 answer.** The alternative — reading `reply_to_id` off
/// each row and then fetching the targets — costs one round trip per quoted
/// message, so a 100-row page of an argument would issue 100 extra queries. A
/// `LEFT JOIN` costs the same one query whether the page contains no quotes or
/// a hundred, and it reads the target through the *same* snapshot as the page,
/// so a quote cannot show a version of the original that never coexisted with
/// the reply.
///
/// `q.channel_id = m.channel_id` restates 규칙 2 in the read path. The write
/// path already refuses a cross-channel target
/// ([`validate_quote_target_in_tx`]), so this predicate is not what keeps the
/// rule — it is what keeps a *pre-existing* or hand-written row from projecting
/// a message the reader may have no right to see.
const PAGED_QUOTE_JOIN: &str =
    "LEFT JOIN message q ON q.id = m.reply_to_id AND q.channel_id = m.channel_id";

fn decode_quoted(row: &sqlx::postgres::PgRow) -> Result<Option<QuotedMessage>, sqlx::Error> {
    // A NULL `quote_id` is the join finding nothing: either the row carries no
    // `reply_to_id` at all, or it points outside this channel (which the write
    // path refuses). Both render as "no quote" rather than as a broken one.
    let Some(id): Option<Uuid> = row.try_get("quote_id")? else {
        return Ok(None);
    };
    let type_label: String = row.try_get("quote_message_type")?;
    let message_type = MessageType::from_db_label(&type_label).ok_or_else(|| {
        sqlx::Error::Decode(format!("unknown quoted message_type '{type_label}'").into())
    })?;
    Ok(Some(QuotedMessage {
        id,
        seq: row.try_get("quote_seq")?,
        author_member_id: row.try_get("quote_author_member_id")?,
        message_type,
        // A quoted line is a copy: the link stays on the message it was posted in (#4965).
        body: crate::invite_link::mask_body(row.try_get("quote_body")?),
        state: row.try_get("quote_state")?,
        edited_at: row.try_get("quote_edited_at")?,
        deleted_at: row.try_get("quote_deleted_at")?,
        quotes_another: row.try_get("quote_quotes_another")?,
        props_kind: row.try_get("quote_props_kind")?,
        subscription_notice_kind: row.try_get("quote_subscription_notice_kind")?,
    }))
}

fn decode_paged(row: &sqlx::postgres::PgRow) -> Result<PagedMessage, sqlx::Error> {
    Ok(PagedMessage {
        message: decode_stored(row)?,
        thread: thread_rollup(
            row.try_get("reply_count")?,
            row.try_get("last_reply_seq")?,
            row.try_get("last_reply_at_ms")?,
            row.try_get("thread_participant_ids")?,
        ),
        reply_to: decode_quoted(row)?,
        attachments: decode_paged_attachments(row)?,
    })
}

/// The history page's statement, as a value.
///
/// Split out of [`list_channel_page`] so the shape of the read is assertable
/// without a database — specifically, that both the rollup and the quote are
/// resolved **inside this one statement**. See
/// `one_page_is_one_statement_however_many_quotes_it_holds`.
fn channel_page_sql(cursor: HistoryCursor) -> String {
    let (predicate, order) = match cursor {
        HistoryCursor::Newest => ("", "DESC"),
        HistoryCursor::Before(_) => ("AND m.seq < $3 ", "DESC"),
        HistoryCursor::After(_) => ("AND m.seq > $3 ", "ASC"),
    };
    let cols = paged_cols_with_attachments();
    format!(
        "SELECT {cols} FROM message m {PAGED_THREAD_JOIN} {PAGED_QUOTE_JOIN} \
         {PAGED_ATTACHMENT_JOIN} \
          WHERE m.channel_id = $1 {predicate}\
          ORDER BY m.seq {order} \
          LIMIT $2"
    )
}

/// The statement [`list_channel_page`] sends for the newest page. Public so a plan test can look
/// at the read the history route really runs (ADR-0177 증보 D17: the read floor is looked up once
/// per statement, however many floors the table holds).
pub fn newest_channel_page_sql() -> String {
    channel_page_sql(HistoryCursor::Newest)
}

/// The thread-replies page's statement, as a value — same reason as
/// [`channel_page_sql`].
fn thread_replies_sql() -> String {
    let cols = paged_cols_with_attachments();
    format!(
        "SELECT {cols} FROM message m {PAGED_THREAD_JOIN} {PAGED_QUOTE_JOIN} \
         {PAGED_ATTACHMENT_JOIN} \
          WHERE m.channel_id = $1 AND m.root_id = $2 AND m.seq > $3 \
          ORDER BY m.seq ASC \
          LIMIT $4"
    )
}

/// Read one page of a channel's history with Swift's ordering and cursor
/// semantics ([`HistoryCursor`]).
///
/// Differs from [`list_messages`] in exactly the ways the REST contract
/// requires: newest-first by default, seq-cursor paging, and **tombstones stay
/// visible** (no `deleted_at IS NULL` filter) so a client that reconnects
/// converges on deletions instead of silently keeping a deleted message.
pub async fn list_channel_page(
    conn: &mut PgConnection,
    channel_id: Uuid,
    cursor: HistoryCursor,
    limit: i64,
) -> Result<Vec<PagedMessage>, DbError> {
    let sql = channel_page_sql(cursor);
    let mut query = sqlx::query(&sql).bind(channel_id).bind(limit);
    match cursor {
        HistoryCursor::Newest => {}
        HistoryCursor::Before(seq) | HistoryCursor::After(seq) => query = query.bind(seq),
    }
    let rows = query.fetch_all(&mut *conn).await?;
    rows.iter()
        .map(decode_paged)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// A read floor an agent's channel read adds to [`list_channel_page`] (ADR-0229 D3 읽는 단계,
/// #6982). `None` at the call site is the whole channel (③, or a seat the access layer has not
/// reached yet). The floor lives in the statement, so a page is full of readable rows and its
/// cursor never steps over a row the agent may not see.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelPageReadFloor {
    /// ①: only threads holding a valid call of `agent_member_id` (a human's message naming it in
    /// `props.mention_member_ids` that triggered one of its runs, #6996) — the call, its root and
    /// every reply of that thread.
    MentionThreads { agent_member_id: Uuid },
    /// ②: ①, plus every message created at or after `approved_at` (R26 keeps ①'s threads).
    MentionThreadsOrSince {
        agent_member_id: Uuid,
        approved_at: DateTime<Utc>,
    },
}

impl ChannelPageReadFloor {
    /// The agent whose floor this is, and ②'s approval time.
    fn parts(self) -> (Uuid, Option<DateTime<Utc>>) {
        match self {
            Self::MentionThreads { agent_member_id } => (agent_member_id, None),
            Self::MentionThreadsOrSince {
                agent_member_id,
                approved_at,
            } => (agent_member_id, Some(approved_at)),
        }
    }
}

/// The read floor as one SQL condition on the row `m` (ADR-0229 D3, #6982 · #6996): the ONE
/// spelling both floored reads use — the conversation page and the queued snapshot a job carries —
/// so the two cannot drift. `channel` is the channel both statements read (the same value as
/// `m.channel_id`), `token` the agent's mention token, `agent` its member id and `since` the
/// approval time (read for ② only). The call threads are one uncorrelated set, so the planner
/// hashes it once per statement instead of probing it per row (#6996: 200 000 rows, ② newest
/// page 0.2 ms).
///
/// ①'s thread opens only for a **valid call** (#6996 M-3) or an **assigned signal** (ADR-0229 D3 ·
/// R84 · ADR-0235 D4, #7755): either a human's message naming the agent in server-written
/// `props.mention_member_ids` that triggered one of its runs, OR a webhook-authored signal message
/// (`webhook_installation.author_member_id`) that triggered one of its `wake_reason = 'signal'`
/// runs. A mention that made no run, another agent's call/signal, or a run still held for an
/// in-place channel grant (`input.hold = 'channel_grant'`, #7085 D) do not open a thread.
fn agent_read_floor_predicate(
    floor: ChannelPageReadFloor,
    channel: &str,
    token: &str,
    agent: &str,
    since: &str,
) -> String {
    let since = match floor {
        ChannelPageReadFloor::MentionThreads { .. } => String::new(),
        ChannelPageReadFloor::MentionThreadsOrSince { .. } => format!("OR m.created_at >= {since}"),
    };
    format!(
        "(COALESCE(m.root_id, m.id) IN ( \
            SELECT COALESCE(call_msg.root_id, call_msg.id) FROM message call_msg \
              JOIN member call_author ON call_author.id = call_msg.author_member_id \
             WHERE call_msg.channel_id = {channel} \
               AND EXISTS (SELECT 1 FROM agent_run call_run \
                            WHERE call_run.workspace_id = call_msg.workspace_id \
                              AND call_run.trigger_message_id = call_msg.id \
                              AND call_run.agent_member_id = {agent} \
                              AND call_run.channel_id = call_msg.channel_id \
                              AND call_run.input->>'hold' IS DISTINCT FROM 'channel_grant' \
                              AND ((call_author.kind = 'human' \
                                    AND jsonb_typeof(call_msg.props->'mention_member_ids') = 'array' \
                                    AND jsonb_exists(call_msg.props->'mention_member_ids', {token})) \
                                OR (call_run.input->>'wake_reason' = 'signal' \
                                    AND EXISTS (SELECT 1 FROM webhook_installation sig_wi \
                                                 WHERE sig_wi.workspace_id = call_msg.workspace_id \
                                                   AND sig_wi.channel_id = call_msg.channel_id \
                                                   AND sig_wi.author_member_id = call_msg.author_member_id))))) \
         {since})"
    )
}

/// [`channel_page_sql`] plus a [`ChannelPageReadFloor`]. `$3` is always the cursor seq (bound
/// even for the newest page, where the statement does not read it); the floor reads `$4`
/// (the agent's mention token), `$5` (the agent's member id) and, for ②, `$6` (the approval
/// time).
fn channel_page_within_floor_sql(cursor: HistoryCursor, floor: ChannelPageReadFloor) -> String {
    let (predicate, order) = match cursor {
        HistoryCursor::Newest => ("", "DESC"),
        HistoryCursor::Before(_) => ("AND m.seq < $3 ", "DESC"),
        HistoryCursor::After(_) => ("AND m.seq > $3 ", "ASC"),
    };
    let floor = agent_read_floor_predicate(floor, "$1", "$4", "$5", "$6");
    let cols = paged_cols_with_attachments();
    format!(
        "SELECT {cols} FROM message m {PAGED_THREAD_JOIN} {PAGED_QUOTE_JOIN} \
         {PAGED_ATTACHMENT_JOIN} \
          WHERE m.channel_id = $1 {predicate}\
            AND {floor} \
          ORDER BY m.seq {order} \
          LIMIT $2"
    )
}

/// The members of `message_ids` (all of `channel_id`) that `floor` lets the agent read — the
/// filter for the conversation snapshot a job carries (`work.recentMessages`, #6996). Same
/// condition as [`list_channel_page_within_floor`]; an id that is not a message of this channel
/// is not returned.
pub async fn message_ids_within_floor_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    message_ids: &[Uuid],
    floor: ChannelPageReadFloor,
) -> Result<std::collections::HashSet<Uuid>, DbError> {
    if message_ids.is_empty() {
        return Ok(std::collections::HashSet::new());
    }
    let predicate = agent_read_floor_predicate(floor, "$1", "$3", "$4", "$5");
    let sql = format!(
        "SELECT m.id FROM message m \
          WHERE m.channel_id = $1 AND m.id = ANY($2) AND {predicate}"
    );
    let (agent_member_id, approved_at) = floor.parts();
    let mut query = sqlx::query_scalar::<_, Uuid>(&sql)
        .bind(channel_id)
        .bind(message_ids)
        .bind(crate::read_state::mention_id_token(agent_member_id))
        .bind(agent_member_id);
    if let Some(approved_at) = approved_at {
        query = query.bind(approved_at);
    }
    Ok(query.fetch_all(&mut *conn).await?.into_iter().collect())
}

/// [`list_channel_page`] held to `floor` (ADR-0229 D3, #6982). Same ordering, cursor and
/// tombstone rules; rows outside the floor are simply not in the page, so a refused range reads
/// exactly like a range with no messages.
pub async fn list_channel_page_within_floor(
    conn: &mut PgConnection,
    channel_id: Uuid,
    cursor: HistoryCursor,
    limit: i64,
    floor: ChannelPageReadFloor,
) -> Result<Vec<PagedMessage>, DbError> {
    let sql = channel_page_within_floor_sql(cursor, floor);
    let seq = match cursor {
        HistoryCursor::Newest => 0,
        HistoryCursor::Before(seq) | HistoryCursor::After(seq) => seq,
    };
    let (agent_member_id, approved_at) = floor.parts();
    let mut query = sqlx::query(&sql)
        .bind(channel_id)
        .bind(limit)
        .bind(seq)
        .bind(crate::read_state::mention_id_token(agent_member_id))
        .bind(agent_member_id);
    if let Some(approved_at) = approved_at {
        query = query.bind(approved_at);
    }
    let rows = query.fetch_all(&mut *conn).await?;
    rows.iter()
        .map(decode_paged)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// [`channel_page_sql`] narrowed in SQL to a single signal thread (`m.id = $3 OR m.root_id = $3`,
/// ADR-0235 D8 · ADR-0229 R84 · #7755). Filtering inside the SQL `WHERE` clause before `LIMIT`
/// ensures the page fills with signal-thread rows and `nextBefore` never leaks sequence numbers
/// of hidden messages outside the thread.
fn channel_page_for_thread_sql(cursor: HistoryCursor) -> String {
    let (predicate, order) = match cursor {
        HistoryCursor::Newest => ("", "DESC"),
        HistoryCursor::Before(_) => ("AND m.seq < $4 ", "DESC"),
        HistoryCursor::After(_) => ("AND m.seq > $4 ", "ASC"),
    };
    let cols = paged_cols_with_attachments();
    format!(
        "SELECT {cols} FROM message m {PAGED_THREAD_JOIN} {PAGED_QUOTE_JOIN} \
         {PAGED_ATTACHMENT_JOIN} \
          WHERE m.channel_id = $1 \
            AND (m.id = $3 OR m.root_id = $3) \
            {predicate}\
          ORDER BY m.seq {order} \
          LIMIT $2"
    )
}

/// [`list_channel_page`] narrowed in SQL to one thread (`thread_root_id` itself and its replies).
pub async fn list_channel_page_for_thread(
    conn: &mut PgConnection,
    channel_id: Uuid,
    thread_root_id: Uuid,
    cursor: HistoryCursor,
    limit: i64,
) -> Result<Vec<PagedMessage>, DbError> {
    let sql = channel_page_for_thread_sql(cursor);
    let mut query = sqlx::query(&sql)
        .bind(channel_id)
        .bind(limit)
        .bind(thread_root_id);
    match cursor {
        HistoryCursor::Newest => {}
        HistoryCursor::Before(seq) | HistoryCursor::After(seq) => query = query.bind(seq),
    }
    let rows = query.fetch_all(&mut *conn).await?;
    rows.iter()
        .map(decode_paged)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// The members of `message_ids` (all of `channel_id`) that belong to `thread_root_id`
/// (`m.id = thread_root_id OR m.root_id = thread_root_id`). Explicitly scoped to the transaction's
/// `app.workspace_id` so `BYPASSRLS` callers (`momo-agent-worker`) cannot cross workspaces.
pub async fn message_ids_in_thread_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    thread_root_id: Uuid,
    message_ids: &[Uuid],
) -> Result<std::collections::HashSet<Uuid>, DbError> {
    if message_ids.is_empty() {
        return Ok(std::collections::HashSet::new());
    }
    let rows = sqlx::query_scalar::<_, Uuid>(
        "SELECT m.id FROM message m \
          WHERE m.channel_id = $1 \
            AND m.id = ANY($2) \
            AND (m.id = $3 OR m.root_id = $3) \
            AND m.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid",
    )
    .bind(channel_id)
    .bind(message_ids)
    .bind(thread_root_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// [`thread_replies_sql`] plus a [`ChannelPageReadFloor`] (#7437, ADR-0229 D3).
/// Splices the same [`agent_read_floor_predicate`] used by [`list_channel_page_within_floor`]
/// and [`message_ids_within_floor_in_tx`] directly into the SQL `WHERE` clause so rows outside
/// the floor are filtered *before* `LIMIT` and `next_cursor` are decided.
fn thread_replies_within_floor_sql(floor: ChannelPageReadFloor) -> String {
    let floor = agent_read_floor_predicate(floor, "$1", "$5", "$6", "$7");
    let cols = paged_cols_with_attachments();
    format!(
        "SELECT {cols} FROM message m {PAGED_THREAD_JOIN} {PAGED_QUOTE_JOIN} \
         {PAGED_ATTACHMENT_JOIN} \
          WHERE m.channel_id = $1 AND m.root_id = $2 AND m.seq > $3 \
            AND {floor} \
          ORDER BY m.seq ASC \
          LIMIT $4"
    )
}

/// [`list_thread_replies`] held to `floor` (ADR-0229 D3, #7437). Filters in SQL before
/// over-reading `limit + 1`, so the returned page fills with readable replies and `next_cursor`
/// is `None` whenever no further readable reply exists.
pub async fn list_thread_replies_within_floor(
    conn: &mut PgConnection,
    channel_id: Uuid,
    root_id: Uuid,
    cursor: Option<i64>,
    limit: i64,
    floor: ChannelPageReadFloor,
) -> Result<ThreadReplyPage, DbError> {
    let sql = thread_replies_within_floor_sql(floor);
    let (agent_member_id, approved_at) = floor.parts();
    let mut query = sqlx::query(&sql)
        .bind(channel_id)
        .bind(root_id)
        .bind(cursor.unwrap_or(0))
        .bind(limit + 1)
        .bind(crate::read_state::mention_id_token(agent_member_id))
        .bind(agent_member_id);
    if let Some(approved_at) = approved_at {
        query = query.bind(approved_at);
    }
    let rows = query.fetch_all(&mut *conn).await?;

    let has_more = rows.len() as i64 > limit;
    let messages: Vec<PagedMessage> = rows
        .iter()
        .take(limit as usize)
        .map(decode_paged)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)?;
    let next_cursor = if has_more {
        messages.last().map(|paged| paged.message.seq)
    } else {
        None
    };
    Ok(ThreadReplyPage {
        messages,
        next_cursor,
    })
}

// ---------------------------------------------------------------------------
// threads (B4.1 — Swift `MessageRoutes.replies` + the send's rootId branch)
// ---------------------------------------------------------------------------

/// Why a `rootId` was refused (Swift `MessageRoutes.swift:109-121` and
/// `validateRepliesRoot`, :976-984).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ThreadRootInvalid {
    /// No such message **in this channel**. Deliberately indistinguishable from
    /// a root that exists in another channel: making those two answers differ
    /// would turn the send endpoint into a cross-channel existence oracle for
    /// anyone who can post anywhere in the workspace.
    #[error("thread root not found")]
    NotFound,
    /// The root is a tombstone. Replying under a deleted message would resurrect
    /// a conversation the author ended.
    #[error("thread root is deleted")]
    Deleted,
    /// The root is itself a reply. momo threads are one level (Slack's model):
    /// allowing a second level would make "the thread" ambiguous for every
    /// reader and every rollup.
    #[error("thread root must be a top-level message")]
    NotTopLevel,
}

/// What a `rootId` actually resolves to in a channel. One read, two different
/// questions asked of it — see [`validate_thread_root_in_tx`] (writing) and
/// [`validate_replies_root_in_tx`] (reading).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThreadRootState {
    /// No such message in this channel.
    Missing,
    /// It exists but is a tombstone.
    Deleted,
    /// It exists but is itself a reply.
    Reply,
    /// A live top-level message.
    Live,
}

/// Why a `replyToId` was refused (ADR-0148 규칙 2).
///
/// Deliberately **not** [`ThreadRootInvalid`] with one arm unused: the two
/// devices refuse different things, and sharing a type would invite a later
/// reader to conclude that whatever `root_id` rejects `reply_to_id` rejects too.
/// The difference that matters is the arm that is *absent* here — a quote target
/// is allowed to be a reply.
///
/// **Each arm carries its own sentence, and the sentence is English** — the
/// packet asked for Korean, the exemplar it named
/// (`routes::messages::thread_root_rejection` → "thread root not found") is
/// English, and so is every one of the 317 `ApiError` sentences this server
/// serves. A single Korean rejection beside them would be a new shape, not a
/// neighbour; the deviation is recorded in the PR body for the orchestrator to
/// settle in one pass over the whole vocabulary rather than one endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum QuoteTargetInvalid {
    /// No such message **in this channel** — 규칙 2. A target in another channel
    /// is answered identically to one that does not exist, for the same reason
    /// [`ThreadRootInvalid::NotFound`] is: distinguishing them would turn the
    /// send endpoint into a cross-channel existence oracle. Cross-*tenant* never
    /// reaches this decision at all: the row is invisible under RLS, so it
    /// resolves as missing.
    #[error("quoted message not found in this channel")]
    NotFound,
    /// The target is a tombstone. Quoting a message whose author already
    /// retracted it would re-point at what they withdrew — and since the body is
    /// gone, the quote could only ever render as "삭제된 메시지", which is not a
    /// quote anyone chose to make.
    ///
    /// The read path is deliberately looser (see [`QuotedMessage`]): a quote
    /// made while the target was alive keeps resolving after the target dies.
    /// Ending a message stops new quotes of it; it does not rewrite the ones
    /// already made.
    #[error("a deleted message cannot be quoted")]
    Deleted,
}

/// The **write** side's reading of a quote target (ADR-0148 규칙 2).
///
/// Reuses [`thread_root_state_in_tx`] — one read, a third question asked of it —
/// and answers that question differently in exactly one place:
/// [`ThreadRootState::Reply`] is **accepted**. 규칙 1 says a message may carry
/// `root_id` and `reply_to_id` at once, and the ADR's own example is quoting one
/// particular reply from inside its thread; refusing a reply here would forbid
/// the case the feature was asked for.
pub async fn validate_quote_target_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    reply_to_id: Uuid,
) -> Result<Result<(), QuoteTargetInvalid>, DbError> {
    Ok(
        match thread_root_state_in_tx(conn, channel_id, reply_to_id).await? {
            ThreadRootState::Live | ThreadRootState::Reply => Ok(()),
            ThreadRootState::Missing => Err(QuoteTargetInvalid::NotFound),
            ThreadRootState::Deleted => Err(QuoteTargetInvalid::Deleted),
        },
    )
}

/// Resolve a `rootId` inside the caller's transaction. The channel predicate is
/// the non-disclosure boundary; see [`ThreadRootInvalid::NotFound`].
///
/// `Deleted` outranks `Reply` because that is Swift's check order
/// (`MessageRoutes.swift:115-120`) and the two can co-occur.
pub async fn thread_root_state_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    root_id: Uuid,
) -> Result<ThreadRootState, DbError> {
    let row = sqlx::query(
        "SELECT state::text AS state, deleted_at, root_id \
           FROM message \
          WHERE id = $1 AND channel_id = $2 \
          LIMIT 1",
    )
    .bind(root_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(ThreadRootState::Missing);
    };
    let state: String = row.try_get("state")?;
    let deleted_at: Option<DateTime<Utc>> = row.try_get("deleted_at")?;
    let parent_root: Option<Uuid> = row.try_get("root_id")?;
    Ok(if state == "deleted" || deleted_at.is_some() {
        ThreadRootState::Deleted
    } else if parent_root.is_some() {
        ThreadRootState::Reply
    } else {
        ThreadRootState::Live
    })
}

/// The **write** side's reading of a root: a reply may only be attached to a
/// live top-level message (Swift `MessageRoutes.send`, :95-121).
pub async fn validate_thread_root_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    root_id: Uuid,
) -> Result<Result<(), ThreadRootInvalid>, DbError> {
    Ok(
        match thread_root_state_in_tx(conn, channel_id, root_id).await? {
            ThreadRootState::Live => Ok(()),
            ThreadRootState::Missing => Err(ThreadRootInvalid::NotFound),
            ThreadRootState::Deleted => Err(ThreadRootInvalid::Deleted),
            ThreadRootState::Reply => Err(ThreadRootInvalid::NotTopLevel),
        },
    )
}

/// The **read** side's reading of the same root, and it is deliberately looser:
/// a tombstoned root still has legible replies (Swift `validateRepliesRoot`,
/// :976-984, checks existence and top-level-ness and nothing else). Deleting a
/// root ends the conversation; it does not erase what was said under it.
pub async fn validate_replies_root_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    root_id: Uuid,
) -> Result<Result<(), ThreadRootInvalid>, DbError> {
    Ok(
        match thread_root_state_in_tx(conn, channel_id, root_id).await? {
            ThreadRootState::Live | ThreadRootState::Deleted => Ok(()),
            ThreadRootState::Missing => Err(ThreadRootInvalid::NotFound),
            ThreadRootState::Reply => Err(ThreadRootInvalid::NotTopLevel),
        },
    )
}

/// Increment a root's rollup and return the post-increment state (Swift's
/// `INSERT INTO thread … ON CONFLICT (root_id) DO UPDATE`, :213-239).
///
/// `ON CONFLICT DO UPDATE` takes the root row's lock, which is what makes
/// concurrent replies serialize: two simultaneous replies cannot both read
/// `reply_count = 4` and both write 5.
///
/// **`participant_ids` is a set ordered by recency (#4877).** The author is taken out of the
/// array (`array_remove`) and put back at the end (`array_append`) in the same statement, so a
/// first reply appends, a repeat reply moves the author to the end, and the array stays a set
/// without a second read. The member who replied **last is therefore last**; the wire shows the
/// newest three, newest first ([`thread_rollup`]). A row written before this change keeps the
/// first-reply order it has until its next reply — no backfill.
async fn bump_thread_rollup_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    root_id: Uuid,
    reply_seq: i64,
    reply_at: DateTime<Utc>,
    author_member_id: Uuid,
) -> Result<ThreadRollup, DbError> {
    let row = sqlx::query(
        "INSERT INTO thread \
           (root_id, workspace_id, channel_id, reply_count, last_reply_seq, \
            last_reply_at, participant_ids) \
         VALUES ($1, $2, $3, 1, $4, $5, ARRAY[$6]::uuid[]) \
         ON CONFLICT (root_id) DO UPDATE \
           SET reply_count = thread.reply_count + 1, \
               last_reply_seq = EXCLUDED.last_reply_seq, \
               last_reply_at = EXCLUDED.last_reply_at, \
               participant_ids = array_append( \
                 array_remove(thread.participant_ids, EXCLUDED.participant_ids[1]), \
                 EXCLUDED.participant_ids[1]) \
         RETURNING reply_count, last_reply_seq, \
                   floor(extract(epoch from last_reply_at) * 1000)::bigint AS last_reply_at_ms, \
                   participant_ids",
    )
    .bind(root_id)
    .bind(workspace_id)
    .bind(channel_id)
    .bind(reply_seq)
    .bind(reply_at)
    .bind(author_member_id)
    .fetch_one(&mut *conn)
    .await?;

    thread_rollup(
        row.try_get("reply_count")?,
        row.try_get("last_reply_seq")?,
        row.try_get("last_reply_at_ms")?,
        row.try_get("participant_ids")?,
    )
    .ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            "thread rollup update returned an incomplete row".into(),
        ))
    })
}

/// The current rollup for one root, or `None` when it has no replies.
pub async fn fetch_thread_rollup_in_tx(
    conn: &mut PgConnection,
    root_id: Uuid,
) -> Result<Option<ThreadRollup>, DbError> {
    let row = sqlx::query(
        "SELECT reply_count, last_reply_seq, \
                floor(extract(epoch from last_reply_at) * 1000)::bigint AS last_reply_at_ms, \
                participant_ids \
           FROM thread \
          WHERE root_id = $1 AND reply_count > 0 \
          LIMIT 1",
    )
    .bind(root_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    Ok(thread_rollup(
        row.try_get("reply_count")?,
        row.try_get("last_reply_seq")?,
        row.try_get("last_reply_at_ms")?,
        row.try_get("participant_ids")?,
    ))
}

/// The additive `thread.updated` publication committed beside a reply (Swift
/// `threadUpdatedPayload`, :2889-2924).
///
/// **No `version` key, deliberately.** The rollup reuses the reply's own seq,
/// and Centrifugo silently drops a publish whose version is not strictly greater
/// than the channel's stored version — which the reply's `message.new` has
/// already claimed. Idempotency therefore rides on the key alone.
///
/// **The rollup keys are the history page's, key for key** (#4877): `reply_count`,
/// `last_reply_seq`, `last_reply_at`, and now `participant_ids` (newest replier first, at most
/// three) and `participant_count`. A client that keeps a root's summary live applies this
/// payload over the `Message.thread` it holds, so the two must not differ in shape. The member
/// ids are lowercase strings, like every member id on the wire; only `channel_id` and `root_id`
/// keep Swift's uppercase `uuidString` spelling (clients compare ids case-insensitively).
pub fn build_thread_updated_payload(
    workspace_id: Uuid,
    channel_id: Uuid,
    root_id: Uuid,
    rollup: &ThreadRollup,
) -> Value {
    let channel = cent_channel(workspace_id, channel_id);
    let participant_ids: Vec<String> = rollup.participant_ids.iter().map(Uuid::to_string).collect();
    let data = json!({
        "type": "thread.updated",
        "v": 1,
        "ts": rollup.last_reply_at_ms,
        "seq": rollup.last_reply_seq,
        "payload": {
            "channel_id": channel_id.to_string().to_uppercase(),
            "root_id": root_id.to_string().to_uppercase(),
            "reply_count": rollup.reply_count,
            "last_reply_seq": rollup.last_reply_seq,
            "last_reply_at": rollup.last_reply_at_ms,
            "participant_ids": participant_ids,
            "participant_count": rollup.participant_count,
        },
    });
    let envelope = BroadcastPayload {
        channel: channel.clone(),
        data,
        version: None,
        idempotency_key: Some(format!(
            "{channel}:thread.updated:{}:{}",
            root_id.to_string().to_uppercase(),
            rollup.last_reply_seq
        )),
    };
    serde_json::to_value(envelope).expect("thread.updated payload serializes")
}

/// Default replies page size (Swift `?? 50`).
pub const REPLIES_LIMIT_DEFAULT: i64 = 50;
/// Maximum replies page size (Swift `min(max(…, 1), 200)`).
pub const REPLIES_LIMIT_MAX: i64 = 200;

/// Clamp a replies page size to `1..=200`, defaulting to 50.
pub fn clamp_replies_limit(limit: Option<i64>) -> i64 {
    limit
        .unwrap_or(REPLIES_LIMIT_DEFAULT)
        .clamp(1, REPLIES_LIMIT_MAX)
}

/// A malformed `?cursor=` (Swift `repliesCursor`, :967-975).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("cursor must be a non-negative message seq")]
pub struct RepliesCursorInvalid;

/// Parse `?cursor=`. **Strict, unlike `limit`** — and the asymmetry is Swift's,
/// for a reason: a bad page size has a safe default, a bad cursor does not.
/// Silently restarting from 0 would replay a whole thread as if it were new.
pub fn parse_replies_cursor(raw: Option<&str>) -> Result<Option<i64>, RepliesCursorInvalid> {
    let Some(raw) = raw else { return Ok(None) };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    match trimmed.parse::<i64>() {
        Ok(cursor) if cursor >= 0 => Ok(Some(cursor)),
        _ => Err(RepliesCursorInvalid),
    }
}

/// One oldest-first page of a thread's replies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadReplyPage {
    pub messages: Vec<PagedMessage>,
    /// The seq to pass as the next `?cursor=`, or `None` at the end of the
    /// thread. Present only when a further page exists — it is computed by
    /// over-reading one row, never by guessing from `messages.len() == limit`.
    pub next_cursor: Option<i64>,
}

/// Read one ascending page of `root_id`'s replies (Swift `MessageRoutes.replies`
/// SQL, :564-617). The caller must have validated the root
/// ([`validate_thread_root_in_tx`]) and the caller's channel membership.
///
/// Ascending, unlike history: a thread is read from its beginning, because its
/// first reply is the one that gives the rest their context.
pub async fn list_thread_replies(
    conn: &mut PgConnection,
    channel_id: Uuid,
    root_id: Uuid,
    cursor: Option<i64>,
    limit: i64,
) -> Result<ThreadReplyPage, DbError> {
    // Over-read by one: "is there more" must be a fact, not an inference from a
    // full page (a thread with exactly `limit` replies would otherwise advertise
    // a next page that is empty).
    let sql = thread_replies_sql();
    let rows = sqlx::query(&sql)
        .bind(channel_id)
        .bind(root_id)
        .bind(cursor.unwrap_or(0))
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?;

    let has_more = rows.len() as i64 > limit;
    let messages: Vec<PagedMessage> = rows
        .iter()
        .take(limit as usize)
        .map(decode_paged)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)?;
    let next_cursor = if has_more {
        messages.last().map(|paged| paged.message.seq)
    } else {
        None
    };
    Ok(ThreadReplyPage {
        messages,
        next_cursor,
    })
}

// ---------------------------------------------------------------------------
// the agent context window (MOMO-302, consumed by B5.2's mention routing)
// ---------------------------------------------------------------------------

/// How long a projected body may be before it is elided (Swift
/// `recentMessageBody` :1928-1932). Characters, not bytes — a Korean history
/// window must not be cut mid-codepoint.
const CONTEXT_BODY_MAX_CHARS: usize = 2_000;

/// The same-channel history window an agent turn is assembled from — Swift
/// `MessageRoutes.loadRecentMessages` (:1753-1858) and
/// `recentMessageProjection` (:1865-1893).
///
/// It lives in this crate because it is a **`message` read**, and this crate owns
/// every `message` statement (`momo-agent` deliberately owns none). It returns
/// the wire projection rather than a domain struct for the same reason
/// [`build_broadcast_payload`] does: the shape is a contract with a consumer
/// outside this process (`momo_agent_worker::payload::RecentMessage`), so it is
/// built once, here, instead of being re-assembled by every caller.
///
/// ## Two rules the ordering encodes
///
/// * **A thread is the session boundary.** When the trigger sits inside a
///   thread, the root and its replies are taken first and only the leftover
///   budget is filled from the channel — otherwise a busy channel would push the
///   conversation the agent was actually asked about out of its own window.
/// * **The window is replayed oldest-first.** Rows are selected `DESC` (so the
///   `LIMIT` keeps the *newest* N) and then sorted `ASC`, because a chat
///   completion reads a transcript forwards.
///
/// `type='system'` and deleted messages are excluded: a system line is momo
/// talking to the user, not a turn in the conversation.
pub async fn agent_context_window_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    trigger_message_id: Uuid,
    max_messages: i64,
) -> Result<Vec<Value>, DbError> {
    agent_context_window_for_member_in_tx(conn, channel_id, trigger_message_id, max_messages, None)
        .await
}

/// ADR-0217: each agent has its own DM history floor; never share a window across agents.
///
/// #7398 (ADR-0219): every statement scopes `message` explicitly to the transaction's
/// `app.workspace_id` and enforces `membership.history_from_seq` (for the requester, the agent
/// itself, and any active human guest in the room) so `BYPASSRLS` callers such as
/// `momo-agent-worker` cannot cross workspaces or read below the first turn's history floor.
pub async fn agent_context_window_for_member_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    trigger_message_id: Uuid,
    max_messages: i64,
    agent_member_id: Option<Uuid>,
) -> Result<Vec<Value>, DbError> {
    agent_context_window_for_chain_in_tx(
        conn,
        channel_id,
        trigger_message_id,
        max_messages,
        agent_member_id,
        None,
    )
    .await
}

/// [`agent_context_window_for_member_in_tx`] for a delegated run or a resumed one (ADR-0222 증보 N4,
/// #8096): the history start of `first_person` joins the ones already counted and the latest wins, so
/// naming a person can only shorten the window.
pub async fn agent_context_window_for_chain_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    trigger_message_id: Uuid,
    max_messages: i64,
    agent_member_id: Option<Uuid>,
    first_person: Option<Uuid>,
) -> Result<Vec<Value>, DbError> {
    if max_messages <= 0 {
        return Ok(Vec::new());
    }
    const CONTEXT_WORKSPACE_FILTER: &str =
        "m.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid";
    let trigger_sql = format!(
        "SELECT m.root_id, COALESCE(r.on_behalf_of_member_id, m.author_member_id) AS requester_member_id \
           FROM message m \
           LEFT JOIN agent_run r \
             ON r.id = m.run_id \
            AND r.workspace_id = m.workspace_id \
          WHERE m.id = $1 \
            AND m.channel_id = $2 \
            AND {CONTEXT_WORKSPACE_FILTER} \
          LIMIT 1"
    );
    let trigger_row = sqlx::query(&trigger_sql)
        .bind(trigger_message_id)
        .bind(channel_id)
        .fetch_optional(&mut *conn)
        .await?;
    let (root_id, trigger_requester_id): (Option<Uuid>, Option<Uuid>) = match trigger_row {
        Some(row) => (
            row.try_get("root_id").map_err(DbError::from)?,
            row.try_get("requester_member_id").map_err(DbError::from)?,
        ),
        None => (None, None),
    };
    let history_floor = context_history_floor_in_tx(
        conn,
        channel_id,
        trigger_requester_id,
        agent_member_id,
        first_person,
    )
    .await?;

    const CONTEXT_COLS: &str = "m.seq, m.id, m.author_member_id, mem.kind::text AS author_kind, \
         mem.display_name, m.type::text AS message_type, m.body, m.props";
    const CONTEXT_FILTER: &str = "m.type <> 'system' AND m.state <> 'deleted' \
         AND m.deleted_at IS NULL";

    let mut rows = Vec::new();
    match root_id {
        Some(root_id) => {
            let thread_sql = format!(
                "SELECT {CONTEXT_COLS} FROM message m \
                   JOIN member mem ON mem.id = m.author_member_id AND mem.workspace_id = m.workspace_id \
                  WHERE m.channel_id = $1 AND (m.root_id = $2 OR m.id = $2) \
                    AND {CONTEXT_WORKSPACE_FILTER} \
                    AND {CONTEXT_FILTER} \
                    AND ($4::uuid IS NULL OR dm_agent_message_visible(m.workspace_id, m.channel_id, $4, m.id, m.created_at, m.seq)) \
                    AND ($5::bigint IS NULL OR m.seq >= $5) \
                  ORDER BY m.seq DESC LIMIT $3"
            );
            let thread_rows = sqlx::query(&thread_sql)
                .bind(channel_id)
                .bind(root_id)
                .bind(max_messages)
                .bind(agent_member_id)
                .bind(history_floor)
                .fetch_all(&mut *conn)
                .await?;
            let remaining = max_messages - thread_rows.len() as i64;
            rows.extend(thread_rows);
            if remaining > 0 {
                let fill_sql = format!(
                    "SELECT {CONTEXT_COLS} FROM message m \
                       JOIN member mem ON mem.id = m.author_member_id AND mem.workspace_id = m.workspace_id \
                      WHERE m.channel_id = $1 AND m.id <> $2 \
                        AND m.root_id IS DISTINCT FROM $2 \
                        AND {CONTEXT_WORKSPACE_FILTER} \
                        AND {CONTEXT_FILTER} \
                        AND ($4::uuid IS NULL OR dm_agent_message_visible(m.workspace_id, m.channel_id, $4, m.id, m.created_at, m.seq)) \
                        AND ($5::bigint IS NULL OR m.seq >= $5) \
                      ORDER BY m.seq DESC LIMIT $3"
                );
                rows.extend(
                    sqlx::query(&fill_sql)
                        .bind(channel_id)
                        .bind(root_id)
                        .bind(remaining)
                        .bind(agent_member_id)
                        .bind(history_floor)
                        .fetch_all(&mut *conn)
                        .await?,
                );
            }
        }
        None => {
            let sql = format!(
                "SELECT {CONTEXT_COLS} FROM message m \
                   JOIN member mem ON mem.id = m.author_member_id AND mem.workspace_id = m.workspace_id \
                  WHERE m.channel_id = $1 \
                    AND {CONTEXT_WORKSPACE_FILTER} \
                    AND {CONTEXT_FILTER} \
                    AND ($3::uuid IS NULL OR dm_agent_message_visible(m.workspace_id, m.channel_id, $3, m.id, m.created_at, m.seq)) \
                    AND ($4::bigint IS NULL OR m.seq >= $4) \
                  ORDER BY m.seq DESC LIMIT $2"
            );
            rows.extend(
                sqlx::query(&sql)
                    .bind(channel_id)
                    .bind(max_messages)
                    .bind(agent_member_id)
                    .bind(history_floor)
                    .fetch_all(&mut *conn)
                    .await?,
            );
        }
    }

    // Dedupe by id (a thread row wins over its channel-fill twin), then replay
    // oldest-first.
    let mut seen: Vec<Uuid> = Vec::with_capacity(rows.len());
    let mut ordered: Vec<(i64, Value)> = Vec::with_capacity(rows.len());
    for row in &rows {
        let id: Uuid = row.try_get("id").map_err(DbError::from)?;
        if seen.contains(&id) {
            continue;
        }
        seen.push(id);
        let seq: i64 = row.try_get("seq").map_err(DbError::from)?;
        let message_type: String = row.try_get("message_type").map_err(DbError::from)?;
        let body: Option<String> = row.try_get("body").map_err(DbError::from)?;
        let props: Value = row.try_get("props").map_err(DbError::from)?;
        let author_member_id: Uuid = row.try_get("author_member_id").map_err(DbError::from)?;
        let author_kind: String = row.try_get("author_kind").map_err(DbError::from)?;
        let author_display: String = row.try_get("display_name").map_err(DbError::from)?;
        ordered.push((
            seq,
            json!({
                "message_id": id.to_string().to_uppercase(),
                "channel_id": channel_id.to_string().to_uppercase(),
                "seq": seq,
                "author_member_id": author_member_id.to_string().to_uppercase(),
                "author_kind": author_kind,
                "author_display": author_display,
                "type": message_type,
                "body": context_message_body(&message_type, body.as_deref(), &props),
                "source_id": format!("msg_{}", id.to_string().to_uppercase()),
            }),
        ));
    }
    ordered.sort_by_key(|(seq, _)| *seq);
    Ok(ordered.into_iter().map(|(_, value)| value).collect())
}

/// Signal-only context window (ADR-0235 D8 · ADR-0229 R84 · #7755): returns ONLY the signal
/// trigger message and replies inside its own thread (`COALESCE(trigger.root_id, trigger.id)`),
/// never filling remaining slots with other threads or other addresses' signals in the channel.
pub async fn agent_signal_thread_context_window_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    trigger_message_id: Uuid,
    max_messages: i64,
) -> Result<Vec<Value>, DbError> {
    if max_messages <= 0 {
        return Ok(Vec::new());
    }
    const CONTEXT_WORKSPACE_FILTER: &str =
        "m.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid";
    const CONTEXT_COLS: &str = "m.seq, m.id, m.author_member_id, mem.kind::text AS author_kind, \
         mem.display_name, m.type::text AS message_type, m.body, m.props";
    const CONTEXT_FILTER: &str = "m.type <> 'system' AND m.state <> 'deleted' \
         AND m.deleted_at IS NULL";

    let thread_root: Option<Uuid> = sqlx::query_scalar(&format!(
        "SELECT COALESCE(m.root_id, m.id) \
           FROM message m \
          WHERE m.id = $1 \
            AND m.channel_id = $2 \
            AND {CONTEXT_WORKSPACE_FILTER} \
            AND m.deleted_at IS NULL \
          LIMIT 1"
    ))
    .bind(trigger_message_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(thread_root_id) = thread_root else {
        return Ok(Vec::new());
    };
    let sql = format!(
        "SELECT {CONTEXT_COLS} FROM message m \
           JOIN member mem ON mem.id = m.author_member_id AND mem.workspace_id = m.workspace_id \
          WHERE m.channel_id = $1 \
            AND (m.id = $2 OR m.root_id = $2) \
            AND {CONTEXT_WORKSPACE_FILTER} \
            AND {CONTEXT_FILTER} \
          ORDER BY m.seq DESC LIMIT $3"
    );
    let rows = sqlx::query(&sql)
        .bind(channel_id)
        .bind(thread_root_id)
        .bind(max_messages)
        .fetch_all(&mut *conn)
        .await?;
    let mut ordered: Vec<(i64, Value)> = Vec::with_capacity(rows.len());
    for row in &rows {
        let id: Uuid = row.try_get("id").map_err(DbError::from)?;
        let seq: i64 = row.try_get("seq").map_err(DbError::from)?;
        let message_type: String = row.try_get("message_type").map_err(DbError::from)?;
        let body: Option<String> = row.try_get("body").map_err(DbError::from)?;
        let props: Value = row.try_get("props").map_err(DbError::from)?;
        let author_member_id: Uuid = row.try_get("author_member_id").map_err(DbError::from)?;
        let author_kind: String = row.try_get("author_kind").map_err(DbError::from)?;
        let author_display: String = row.try_get("display_name").map_err(DbError::from)?;
        ordered.push((
            seq,
            json!({
                "message_id": id.to_string().to_uppercase(),
                "channel_id": channel_id.to_string().to_uppercase(),
                "seq": seq,
                "author_member_id": author_member_id.to_string().to_uppercase(),
                "author_kind": author_kind,
                "author_display": author_display,
                "type": message_type,
                "body": context_message_body(&message_type, body.as_deref(), &props),
                "source_id": format!("msg_{}", id.to_string().to_uppercase()),
            }),
        ));
    }
    ordered.sort_by_key(|(seq, _)| *seq);
    Ok(ordered.into_iter().map(|(_, value)| value).collect())
}

/// #7398 (ADR-0219): the `membership.history_from_seq` lower bound for a channel context window
/// inside the current tenant transaction.
///
/// Matches the first turn's `dm_leave_history_floor` policy (migration 180/183) for the requester
/// even under `BYPASSRLS` roles (the agent worker on approval resume and A2A turns), and also
/// applies any floor on the agent's own membership row or any active human guest sitting in the
/// room (ADR-0219 D2/D8, same predicate as `mem_answer_floor_ok`).
async fn context_history_floor_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    trigger_requester_id: Option<Uuid>,
    agent_member_id: Option<Uuid>,
    first_person: Option<Uuid>,
) -> Result<Option<i64>, DbError> {
    // Keep the pre-run window's optional actors (including the first person) and role
    // predicate. Only the combination of known bounds is shared with ADR-0249.
    let (people, agent, guests): (Option<i64>, Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT max(ms.history_from_seq) FILTER (WHERE ms.member_id = COALESCE( \
                    NULLIF(current_setting('app.requester_member_id', true), '')::uuid, $2) \
                    OR ms.member_id = $4), \
                max(ms.history_from_seq) FILTER (WHERE ms.member_id = $3), \
                max(ms.history_from_seq) FILTER (WHERE ms.left_at IS NULL \
                    AND mm.kind = 'human' AND mm.status = 'active' AND mm.deleted_at IS NULL \
                    AND (ms.role = 'guest' OR EXISTS ( \
                      SELECT 1 FROM workspace_membership wm \
                       WHERE wm.workspace_id = ms.workspace_id AND wm.member_id = ms.member_id \
                         AND wm.role = 'guest'))) \
           FROM membership ms \
           JOIN member mm ON mm.id = ms.member_id AND mm.workspace_id = ms.workspace_id \
          WHERE ms.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid \
            AND ms.channel_id = $1 AND ms.history_from_seq IS NOT NULL",
    )
    .bind(channel_id)
    .bind(trigger_requester_id)
    .bind(agent_member_id)
    .bind(first_person)
    .fetch_one(&mut *conn)
    .await?;
    Ok(momo_db::guest::latest_history_start(people, agent, guests))
}

/// The G2 counter: how many auto replies this agent has made since a human last
/// spoke in the channel (B7.2).
///
/// Swift `LoopGuards.loadSnapshot` (:202-222), ported query-for-query. It lives
/// here for the same reason [`agent_context_window_in_tx`] does — it is a
/// `message` read, and `momo-agent` owns none — and the caller
/// (`momo_agent::evaluate_a2a_spawn`) takes the number as an argument.
///
/// Four semantics are encoded in the predicate rather than in the caller, and
/// each one is a decision:
///
/// * **a human utterance resets the counter — structurally.** There is no
///   stored counter to reset: the count is bounded to `seq > last_human_seq`,
///   so "사람 개입 리셋" (§3.4) cannot be missed by a writer that forgot to
///   zero a column;
/// * **one count per run**, not per message (`DISTINCT run_id`), so an agent
///   that answers in three parts has taken one turn, not three. A message
///   without a `run_id` falls back to its own id, which counts it once;
/// * **only `type='text'` counts.** `tool_call`/`tool_result` are turn plumbing,
///   and `system` is excluded deliberately: the guard-trip notice this very gate
///   writes is a system line, and counting it would let a trip amplify itself;
/// * **other agents neither count nor reset.** In an A→B→A→B chain each agent
///   trips at its own cap, which is what makes the gate hold for a round-robin
///   the way it holds for a single runaway.
pub async fn agent_auto_reply_streak_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<i32, DbError> {
    let streak: i32 = sqlx::query_scalar(
        "WITH last_human AS ( \
             SELECT COALESCE(max(m.seq), 0) AS seq \
               FROM message m \
               JOIN member mem ON mem.id = m.author_member_id \
              WHERE m.channel_id = $1 \
                AND m.deleted_at IS NULL \
                AND mem.kind = 'human' \
         ) \
         SELECT count(DISTINCT COALESCE(m.run_id::text, m.id::text))::int \
           FROM message m, last_human h \
          WHERE m.channel_id = $1 \
            AND m.deleted_at IS NULL \
            AND m.author_member_id = $2 \
            AND m.type = 'text' \
            AND m.seq > h.seq \
            AND NOT EXISTS ( \
                  SELECT 1 FROM agent_run r \
                   WHERE r.id = m.run_id \
                     AND r.workspace_id = m.workspace_id \
                     AND r.idempotency_key LIKE 'welcome:%' \
                )",
    )
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(streak)
}

/// Render a display body for the window — Swift `recentMessageBody` (:1898-1934).
///
/// Structured types carry their payload in `props` with `body = NULL`, so they
/// collapse to a terse summary rather than projecting an **empty** chat turn:
/// several OpenAI-compatible endpoints reject a message with empty `content`,
/// which would fail the whole turn over a tool call that happened to be in the
/// window. Raw `props` JSON is never put into the transcript.
pub fn context_message_body(message_type: &str, body: Option<&str>, props: &Value) -> String {
    let prop_str = |key: &str| {
        props
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    match message_type {
        "tool_call" => match prop_str("name") {
            Some(name) => format!("[tool_call: {name}]"),
            None => "[tool_call]".to_string(),
        },
        "tool_result" => "[tool_result]".to_string(),
        "diff" => match prop_str("path") {
            Some(path) => format!("[diff: {path}]"),
            None => "[diff]".to_string(),
        },
        "artifact" => match prop_str("title") {
            Some(title) => format!("[artifact: {title}]"),
            None => "[artifact]".to_string(),
        },
        "approval_request" => "[approval_request]".to_string(),
        // ADR-0201 증보 v3 B4-2 / B13-I2: the team AI's invite-link message is text in a channel,
        // and this projection is what every agent's job payload (the helper's included) and every
        // later window is built from. The model-bound copy says that a link was posted and never
        // what it was.
        _ if crate::invite_link::is_marked(props) => crate::invite_link::PLACEHOLDER.to_string(),
        // Any other invite in the words goes the same way, by its shape (#8079), before the cut.
        _ => {
            let text = crate::invite_link::mask_links(body.unwrap_or_default());
            if text.chars().count() > CONTEXT_BODY_MAX_CHARS {
                let mut truncated: String = text.chars().take(CONTEXT_BODY_MAX_CHARS).collect();
                truncated.push('…');
                truncated
            } else {
                text.into_owned()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    /// #4646 — the thread-counting rule, as a table over every type: only `text` and `approval_request`
    /// are replies the thread counts (core `countsAsReply` says the same on the client). Each row is a
    /// type a server-written line can have; moving one flips the number a reload shows against the live one.
    #[test]
    fn only_text_and_approval_request_count_as_thread_replies() {
        use super::{counts_as_thread_reply, MessageType};
        for (message_type, counted) in [
            (MessageType::Text, true),
            (MessageType::ApprovalRequest, true),
            (MessageType::ToolCall, false),
            (MessageType::ToolResult, false),
            (MessageType::System, false),
            (MessageType::Diff, false),
            (MessageType::Artifact, false),
        ] {
            assert_eq!(
                counts_as_thread_reply(message_type),
                counted,
                "{}",
                message_type.as_db_label()
            );
        }
    }

    use super::*;

    /// ADR-0201 증보 v3 B13-I2: the team AI's invite-link message reaches a model as a
    /// placeholder, by its marker — whatever the body says — and an invite in an unmarked message by
    /// its shape (#8079), wherever the length cut falls.
    #[test]
    fn no_invite_projects_into_what_an_agent_is_given() {
        let body = crate::invite_link::body("https://oort.example/join?code=Ab3-_xQ7zK9");
        let projected = context_message_body("text", Some(&body), &crate::invite_link::props());
        assert_eq!(projected, crate::invite_link::PLACEHOLDER);
        assert!(!projected.contains("Ab3"));
        assert_eq!(
            context_message_body("text", Some(&body), &json!({})),
            crate::invite_link::body(crate::invite_link::PLACEHOLDER)
        );
        let half = "Zq7-_kW2mN8vB4xC6lJ1hG5fD3sA9pO0iU7yT2rE4w1";
        for lead in CONTEXT_BODY_MAX_CHARS - 200..CONTEXT_BODY_MAX_CHARS {
            let text = format!(
                "{} https://oort.example/v1/agent-invites/x#momo_ainv_v1.{}.{half} 끝",
                "가".repeat(lead),
                Uuid::nil()
            );
            let given = context_message_body("text", Some(&text), &json!({}));
            assert!(!given.contains("momo_"), "{lead}: {given}");
        }
        // A person's invite, in every shape the app takes for one (ADR-0243 D12).
        let given = |text: &str| context_message_body("text", Some(text), &json!({}));
        let shown = momo_test_support::shapes_shown_by(given);
        assert_eq!(shown, Vec::<String>::new());
        assert_eq!(
            context_message_body("text", Some("안녕"), &json!({"kind": "something_else"})),
            "안녕"
        );
        assert_eq!(
            context_message_body("text", Some("안녕"), &json!({})),
            "안녕"
        );
    }

    /// A structured message must never project as empty content: several
    /// OpenAI-compatible gateways answer 400 for an empty `content`, so one tool
    /// call in the window would otherwise fail the whole turn.
    #[test]
    fn structured_types_summarize_instead_of_projecting_nothing() {
        assert_eq!(
            context_message_body("tool_call", None, &json!({"name": "read_file"})),
            "[tool_call: read_file]"
        );
        assert_eq!(
            context_message_body("tool_call", None, &json!({})),
            "[tool_call]"
        );
        assert_eq!(
            context_message_body("tool_result", None, &json!({})),
            "[tool_result]"
        );
        assert_eq!(
            context_message_body("diff", None, &json!({"path": "src/lib.rs"})),
            "[diff: src/lib.rs]"
        );
        assert_eq!(
            context_message_body("artifact", None, &json!({"title": "plan"})),
            "[artifact: plan]"
        );
        assert_eq!(
            context_message_body("approval_request", None, &json!({})),
            "[approval_request]"
        );
        for rendered in [
            context_message_body("tool_call", None, &json!({"secret": "sk-live"})),
            context_message_body("diff", None, &json!({"patch": "sk-live"})),
        ] {
            assert!(
                !rendered.contains("sk-live"),
                "raw props must not reach the transcript: {rendered}"
            );
        }
    }

    /// The elision is by CHARACTER: a byte cut would split a Korean codepoint.
    #[test]
    fn a_long_text_body_is_elided_by_characters() {
        let long = "가".repeat(CONTEXT_BODY_MAX_CHARS + 5);
        let rendered = context_message_body("text", Some(&long), &json!({}));
        assert_eq!(rendered.chars().count(), CONTEXT_BODY_MAX_CHARS + 1);
        assert!(rendered.ends_with('…'));

        assert_eq!(
            context_message_body("text", Some("안녕"), &json!({})),
            "안녕"
        );
        assert_eq!(context_message_body("text", None, &json!({})), "");
    }

    #[test]
    fn history_cursor_prefers_after_over_before() {
        assert_eq!(
            HistoryCursor::from_query(Some(10), Some(3)),
            HistoryCursor::After(3),
            "backfill (after) takes precedence, matching Swift"
        );
        assert_eq!(
            HistoryCursor::from_query(Some(10), None),
            HistoryCursor::Before(10)
        );
        assert_eq!(HistoryCursor::from_query(None, None), HistoryCursor::Newest);
    }

    #[test]
    fn history_limit_clamps_to_swift_bounds() {
        assert_eq!(clamp_history_limit(None), 50);
        assert_eq!(clamp_history_limit(Some(0)), 1);
        assert_eq!(clamp_history_limit(Some(-5)), 1);
        assert_eq!(clamp_history_limit(Some(75)), 75);
        assert_eq!(clamp_history_limit(Some(10_000)), 200);
    }

    #[test]
    fn message_type_labels_round_trip() {
        for ty in [
            MessageType::Text,
            MessageType::ToolCall,
            MessageType::ToolResult,
            MessageType::Diff,
            MessageType::Artifact,
            MessageType::ApprovalRequest,
            MessageType::System,
        ] {
            assert_eq!(MessageType::from_db_label(ty.as_db_label()), Some(ty));
        }
        assert_eq!(MessageType::from_db_label("nope"), None);
    }

    #[test]
    fn cent_channel_matches_swift_uppercase_format() {
        let ws = Uuid::from_u128(0x0000_1111_2222_3333_4444_5555_6666_7777);
        let ch = Uuid::from_u128(0x8888_9999_aaaa_bbbb_cccc_dddd_eeee_ffff);
        let got = cent_channel(ws, ch);
        assert_eq!(
            got,
            format!(
                "ch:ws{}.{}",
                ws.to_string().to_uppercase(),
                ch.to_string().to_uppercase()
            )
        );
        assert!(got.starts_with("ch:ws"));
        // Uppercase parity with Foundation UUID.uuidString.
        assert_eq!(got, got.to_uppercase().replace("CH:WS", "ch:ws"));
    }

    #[test]
    fn broadcast_payload_matches_swift_envelope() {
        let ws = Uuid::from_u128(1);
        let ch = Uuid::from_u128(2);
        let msg = Uuid::from_u128(3);
        let author = Uuid::from_u128(4);
        let payload = build_broadcast_payload(
            ws,
            ch,
            msg,
            7,
            MessageType::Text,
            Some("hello"),
            author,
            1234,
            0,
            None,
            None,
            &json!({}),
            &[],
        );

        // Envelope shape (BroadcastPayload).
        assert_eq!(payload["channel"], json!(cent_channel(ws, ch)));
        assert_eq!(payload["version"], json!(7));
        assert_eq!(
            payload["idempotency_key"],
            json!(format!("{}:7", cent_channel(ws, ch)))
        );

        // data envelope (L4 §5.2).
        assert_eq!(payload["data"]["type"], json!("message.new"));
        assert_eq!(payload["data"]["v"], json!(1));
        assert_eq!(payload["data"]["ts"], json!(1234));
        assert_eq!(payload["data"]["seq"], json!(7));

        // inner message payload.
        let inner = &payload["data"]["payload"];
        assert_eq!(inner["id"], json!(msg));
        assert_eq!(inner["channel_id"], json!(ch));
        assert_eq!(inner["seq"], json!(7));
        assert_eq!(inner["type"], json!("text"));
        assert_eq!(inner["body"], json!("hello"));
        assert_eq!(inner["author_member_id"], json!(author));
        assert_eq!(inner["hlc_ts"], json!(1234));
        assert_eq!(inner["hlc_count"], json!(0));
        assert_eq!(inner["root_id"], Value::Null);
        assert_eq!(inner["reply_to_id"], Value::Null);
        // Empty props are omitted, matching Swift.
        assert!(inner.get("props").is_none());
    }

    fn stored_text(sent_via: Option<SentVia>) -> StoredMessage {
        StoredMessage {
            id: Uuid::from_u128(3),
            workspace_id: Uuid::from_u128(1),
            channel_id: Uuid::from_u128(2),
            seq: 7,
            hlc_ts: 1234,
            hlc_count: 0,
            author_member_id: Uuid::from_u128(4),
            message_type: MessageType::Text,
            state: "sent".into(),
            body: Some("배포 끝났어요".into()),
            props: json!({}),
            root_id: None,
            reply_to_id: None,
            created_at: DateTime::from_timestamp_millis(1234).expect("timestamp"),
            edited_at: None,
            deleted_at: None,
            sent_via,
            also_in_channel: false,
        }
    }

    /// ADR-0216 D8 — the label set is `message_sent_via_ck`'s, and nothing else decodes.
    #[test]
    fn sent_via_labels_are_the_check_constraints_values() {
        assert_eq!(SentVia::Dev.as_db_label(), "dev");
        assert_eq!(SentVia::from_db_label("dev"), Some(SentVia::Dev));
        assert_eq!(SentVia::ServerTemplate.as_db_label(), "server_template");
        assert_eq!(
            SentVia::from_db_label("server_template"),
            Some(SentVia::ServerTemplate)
        );
        for unknown in ["", "Dev", "cli", "app", "agent", "server", "template"] {
            assert_eq!(SentVia::from_db_label(unknown), None, "{unknown:?}");
        }
    }

    /// ADR-0216 D8 — the send spine's payload is the old envelope byte for byte when the
    /// row has no marker (the key is absent, not `null`), and carries `sent_via: "dev"`
    /// on the inner message payload when it has one.
    #[test]
    fn the_message_new_payload_carries_the_marker_only_when_the_row_has_one() {
        let plain = stored_text(None);
        let plain_payload = stored_broadcast_payload(plain.workspace_id, &plain, &[], &[]);
        assert_eq!(
            plain_payload,
            build_broadcast_payload(
                plain.workspace_id,
                plain.channel_id,
                plain.id,
                plain.seq,
                plain.message_type,
                plain.body.as_deref(),
                plain.author_member_id,
                plain.hlc_ts,
                plain.hlc_count,
                plain.root_id,
                plain.reply_to_id,
                &plain.props,
                &[],
            ),
            "a message without a marker publishes exactly what it always did"
        );
        assert!(
            plain_payload["data"]["payload"]
                .get(SENT_VIA_PAYLOAD_KEY)
                .is_none(),
            "{plain_payload}"
        );

        let dev = stored_text(Some(SentVia::Dev));
        let dev_payload = stored_broadcast_payload(dev.workspace_id, &dev, &[], &[]);
        assert_eq!(dev_payload["data"]["payload"]["sent_via"], json!("dev"));
        assert_eq!(
            dev_payload["data"]["payload"]["body"],
            json!("배포 끝났어요")
        );
    }

    /// **The realtime wire carries the quote's ADDRESS, never its text**
    /// (ADR-0148 규칙 3).
    ///
    /// An outbox row is written once and replayed to every late subscriber, so
    /// a rendered quote embedded here would be a snapshot: still quoting the
    /// pre-edit text after an edit, and still quoting a deleted message after
    /// its author deleted it. Put a body in this payload and this test goes red.
    #[test]
    fn the_broadcast_carries_the_quote_id_and_no_copy_of_it() {
        let quoted = Uuid::from_u128(0xbeef);
        let payload = build_broadcast_payload(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            9,
            MessageType::Text,
            Some("그건 아니지"),
            Uuid::from_u128(4),
            1234,
            0,
            None,
            Some(quoted),
            &json!({}),
            &[],
        );
        let inner = &payload["data"]["payload"];
        assert_eq!(inner["reply_to_id"], json!(quoted));
        // Nothing here may describe the quoted message beyond its id.
        for forbidden in ["reply_to", "quote", "quoted_body", "reply_to_body"] {
            assert!(
                inner.get(forbidden).is_none(),
                "the realtime payload must not snapshot the quoted message: {payload}"
            );
        }
    }

    /// 규칙 1 — the two devices are independent, so a message may carry both.
    /// A payload that dropped one when the other was present would make
    /// "quoting a reply inside its own thread" unrepresentable on the wire.
    #[test]
    fn a_message_can_broadcast_a_thread_root_and_a_quote_at_once() {
        let root = Uuid::from_u128(0xaaa);
        let quoted = Uuid::from_u128(0xbbb);
        let payload = build_broadcast_payload(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            9,
            MessageType::Text,
            Some("이 답글 말이야"),
            Uuid::from_u128(4),
            1234,
            0,
            Some(root),
            Some(quoted),
            &json!({}),
            &[],
        );
        let inner = &payload["data"]["payload"];
        assert_eq!(inner["root_id"], json!(root));
        assert_eq!(inner["reply_to_id"], json!(quoted));
    }

    #[test]
    fn replies_limit_clamps_and_the_cursor_refuses_garbage() {
        assert_eq!(clamp_replies_limit(None), REPLIES_LIMIT_DEFAULT);
        assert_eq!(clamp_replies_limit(Some(0)), 1);
        assert_eq!(clamp_replies_limit(Some(10_000)), REPLIES_LIMIT_MAX);

        assert_eq!(parse_replies_cursor(None), Ok(None));
        assert_eq!(parse_replies_cursor(Some("  ")), Ok(None));
        assert_eq!(parse_replies_cursor(Some(" 12 ")), Ok(Some(12)));
        assert_eq!(parse_replies_cursor(Some("0")), Ok(Some(0)));
        // A bad cursor has no safe default: restarting from 0 would replay the
        // whole thread as new.
        assert_eq!(parse_replies_cursor(Some("-1")), Err(RepliesCursorInvalid));
        assert_eq!(
            parse_replies_cursor(Some("nope")),
            Err(RepliesCursorInvalid)
        );
    }

    /// A half-written rollup must not produce a badge a client cannot open.
    #[test]
    fn a_rollup_needs_all_three_parts_and_a_reply() {
        let who = Uuid::from_u128(0xA1);
        assert_eq!(
            thread_rollup(Some(2), Some(9), Some(1_700_000_000_000), Some(vec![who])),
            Some(ThreadRollup {
                reply_count: 2,
                last_reply_seq: 9,
                last_reply_at_ms: 1_700_000_000_000,
                participant_ids: vec![who],
                participant_count: 1,
                unread_reply_count: None,
            })
        );
        assert_eq!(thread_rollup(Some(0), Some(9), Some(1), None), None);
        assert_eq!(thread_rollup(None, Some(9), Some(1), None), None);
        assert_eq!(thread_rollup(Some(2), None, Some(1), None), None);
        assert_eq!(thread_rollup(Some(2), Some(9), None, None), None);
    }

    /// #4877 — the wire order and the cap are decided in one function. The stored array runs
    /// oldest replier → newest replier; the summary shows the newest three, **newest first**, and
    /// counts every distinct replier. Goes red if the cap leaves `thread_rollup` (a fourth face
    /// appears), if the reversal does (the oldest repliers are shown), or if the count is taken from
    /// the capped list instead of the stored one.
    #[test]
    fn the_summary_shows_the_newest_three_repliers_newest_first_and_counts_all() {
        let ids: Vec<Uuid> = (1..=5).map(Uuid::from_u128).collect();
        let rollup = thread_rollup(Some(9), Some(40), Some(1), Some(ids.clone()))
            .expect("a thread with replies has a rollup");
        assert_eq!(
            rollup.participant_ids,
            vec![ids[4], ids[3], ids[2]],
            "newest first, and only three"
        );
        assert_eq!(
            rollup.participant_count, 5,
            "the count is every distinct replier, not the faces shown"
        );

        // Fewer than the cap: every face, still newest first.
        let two =
            thread_rollup(Some(2), Some(7), Some(1), Some(vec![ids[0], ids[1]])).expect("rollup");
        assert_eq!(two.participant_ids, vec![ids[1], ids[0]]);
        assert_eq!(two.participant_count, 2);

        // An array the join did not find reads as no faces, not as a missing badge.
        let none = thread_rollup(Some(1), Some(7), Some(1), None).expect("rollup");
        assert!(none.participant_ids.is_empty());
        assert_eq!(none.participant_count, 0);
    }

    /// ADR-0148 증보 — the 「대화에도 보내기」 flag rides the realtime payload **only when it is on**,
    /// so every message sent without it keeps the bytes it always had (an outbox row is replayed
    /// forever), and the sender's `message.new` says `true` for a reply that chose it.
    #[test]
    fn the_message_new_payload_carries_also_in_channel_only_when_it_is_on() {
        let mut reply = stored_text(None);
        reply.root_id = Some(Uuid::from_u128(0xB0));
        let off = stored_broadcast_payload(reply.workspace_id, &reply, &[], &[]);
        assert!(
            off["data"]["payload"]
                .get(ALSO_IN_CHANNEL_PAYLOAD_KEY)
                .is_none(),
            "an ordinary reply publishes exactly what it always did: {off}"
        );

        reply.also_in_channel = true;
        let on = stored_broadcast_payload(reply.workspace_id, &reply, &[], &[]);
        assert_eq!(
            on["data"]["payload"][ALSO_IN_CHANNEL_PAYLOAD_KEY],
            json!(true)
        );
        assert_eq!(
            on["data"]["payload"]["root_id"],
            json!(Uuid::from_u128(0xB0)),
            "the flag rides beside root_id, which is what makes it legal"
        );
    }

    #[test]
    fn the_message_new_payload_carries_ref_stubs_only_when_non_empty() {
        use crate::message_ref::{MessageRefKind, MessageRefRole};

        let message = stored_text(None);
        let without = stored_broadcast_payload(message.workspace_id, &message, &[], &[]);
        assert!(without["data"]["payload"].get(REFS_PAYLOAD_KEY).is_none());

        let ref_id = Uuid::from_u128(0xAA01);
        let stub = MessageRefStub {
            id: ref_id,
            role: MessageRefRole::Origin,
            kind: MessageRefKind::Message,
            ordinal: 0,
        };
        let with = stored_broadcast_payload(message.workspace_id, &message, &[], &[stub]);
        assert_eq!(
            with["data"]["payload"][REFS_PAYLOAD_KEY],
            json!([{"id": ref_id, "role": "origin", "kind": "message", "ordinal": 0}])
        );
    }

    #[test]
    fn every_thread_root_rejection_keeps_its_own_sentence() {
        assert_eq!(
            ThreadRootInvalid::NotFound.to_string(),
            "thread root not found",
            "the web routing probe matches this sentence by shape (404) — see \
             docs/planning/2026-08-01-b4-contract-diff.md §4.1"
        );
        assert_eq!(
            ThreadRootInvalid::Deleted.to_string(),
            "thread root is deleted"
        );
        assert_eq!(
            ThreadRootInvalid::NotTopLevel.to_string(),
            "thread root must be a top-level message"
        );
    }

    /// **The N+1 answer, pinned without a database** (ADR-0148 §3-2).
    ///
    /// Both read paths resolve the quote inside the page's own statement, so a
    /// page of 100 quoting messages issues the same one query a page of none
    /// does. The assertions are deliberately about *structure*: delete the join
    /// — which is what anyone reaching for a per-row lookup would do first —
    /// and this goes red before the per-row fetch is even written.
    #[test]
    fn one_page_is_one_statement_however_many_quotes_it_holds() {
        let statements = [
            channel_page_sql(HistoryCursor::Newest),
            channel_page_sql(HistoryCursor::Before(5)),
            channel_page_sql(HistoryCursor::After(5)),
            thread_replies_sql(),
        ];
        for sql in &statements {
            assert!(
                sql.contains("LEFT JOIN message q ON q.id = m.reply_to_id"),
                "the quote must be resolved by the page's own join: {sql}"
            );
            assert!(
                sql.contains("q.channel_id = m.channel_id"),
                "규칙 2 must hold in the read path too: {sql}"
            );
            // ADR-0151 widened this from "exactly one SELECT" to "exactly one
            // top-level SELECT", because the attachment aggregate is a LATERAL
            // subquery and therefore does contain a nested one. The property
            // being defended is unchanged and is the one that matters — **one
            // round trip** — so it is now asserted directly: a single scan of
            // `message`, and every other SELECT inside a join the planner
            // resolves in the same statement.
            assert_eq!(
                sql.matches("FROM message m").count(),
                1,
                "a page is ONE statement — a second scan of `message` here is a \
                 second round trip in disguise: {sql}"
            );
            assert_eq!(
                sql.matches("SELECT").count() - sql.matches("LEFT JOIN LATERAL ( SELECT").count(),
                1,
                "every SELECT beyond the first must be inside a LATERAL join, not \
                 a statement of its own: {sql}"
            );
            assert!(
                !sql.contains(';'),
                "a page must not be a statement batch: {sql}"
            );
            // The quoted row's own quote is projected as a boolean and never as
            // an id — 규칙 4's "marker, not a second layer" begins here.
            assert!(
                sql.contains("(q.reply_to_id IS NOT NULL) AS quote_quotes_another"),
                "the second layer is a marker: {sql}"
            );
            assert!(
                !sql.contains("q.reply_to_id AS"),
                "projecting the inner target's id invites the staircase 규칙 4 \
                 forbids: {sql}"
            );
            // #1510 — the card signal is ONE key out of the quoted row's props.
            assert!(
                sql.contains("q.props->>'kind'"),
                "a quote must carry the card signal that separates a bodyless \
                 card from a tombstone: {sql}"
            );
            assert!(
                !sql.contains("q.props AS") && !sql.contains("q.props,"),
                "only the kind crosses the wire — the quoted row's payload here \
                 would be the snapshot 규칙 3 refuses: {sql}"
            );
            // A tombstone keeps its props in the row; it must not keep them on
            // the wire. 규칙 3 leaves the fact of a deletion and nothing else.
            assert!(
                sql.contains("q.state::text <> 'deleted'"),
                "a deleted original must project no card kind either: {sql}"
            );
            // The predicate is the CLIENT's, restated in SQL (#1510 review M-1).
            // `props` is free-form jsonb and only the REST path narrows it to
            // strings, so `"kind": 12` / `true` / `{}` / `""` are all reachable
            // rows. `->>` alone would stringify the first three and pass the
            // fourth, and the client's `presentPropsKind` accepts neither — the
            // same original would then read as a card after a refetch and as a
            // tombstone when resolved from a row already on screen.
            assert!(
                sql.contains("jsonb_typeof(q.props->'kind') = 'string'")
                    && sql.contains("(q.props->>'kind') <> ''"),
                "the projected kind must be a non-empty JSON string, exactly as \
                 the client asks it: {sql}"
            );
        }
    }

    /// Each refusal keeps its own sentence, and the two say different things —
    /// "there is no such message here" and "that message is gone" are different
    /// problems with different fixes.
    #[test]
    fn every_quote_target_rejection_keeps_its_own_sentence() {
        assert_eq!(
            QuoteTargetInvalid::NotFound.to_string(),
            "quoted message not found in this channel"
        );
        assert_eq!(
            QuoteTargetInvalid::Deleted.to_string(),
            "a deleted message cannot be quoted"
        );
        assert_ne!(
            QuoteTargetInvalid::NotFound.to_string(),
            QuoteTargetInvalid::Deleted.to_string()
        );
        // A quote refusal must never read as a thread refusal: the web send
        // probe reads refusals by shape, and the two devices are separate.
        for quote in [QuoteTargetInvalid::NotFound, QuoteTargetInvalid::Deleted] {
            for root in [
                ThreadRootInvalid::NotFound,
                ThreadRootInvalid::Deleted,
                ThreadRootInvalid::NotTopLevel,
            ] {
                assert_ne!(quote.to_string(), root.to_string());
            }
        }
    }

    #[test]
    fn thread_updated_payload_matches_swift_envelope() {
        let ws = Uuid::from_u128(1);
        let ch = Uuid::from_u128(2);
        let root = Uuid::from_u128(3);
        let (older, newest) = (Uuid::from_u128(0xA0), Uuid::from_u128(0xA1));
        let rollup = ThreadRollup {
            reply_count: 4,
            last_reply_seq: 11,
            last_reply_at_ms: 1_700_000_000_123,
            participant_ids: vec![newest, older],
            participant_count: 5,
            // A reader-specific value on the rollup must never leak into the one publication every
            // member of the channel receives (#4889 stage 2): asserted below.
            unread_reply_count: Some(3),
        };
        let payload = build_thread_updated_payload(ws, ch, root, &rollup);
        assert!(
            payload["data"]["payload"]
                .get("unread_reply_count")
                .is_none(),
            "thread.updated is one frame for the whole channel: it cannot say how many replies \
             one reader has not read: {payload}"
        );

        assert_eq!(payload["channel"], json!(cent_channel(ws, ch)));
        assert_eq!(payload["data"]["type"], json!("thread.updated"));
        assert_eq!(payload["data"]["v"], json!(1));
        assert_eq!(payload["data"]["seq"], json!(11));
        assert_eq!(payload["data"]["ts"], json!(1_700_000_000_123_i64));
        assert_eq!(payload["data"]["payload"]["reply_count"], json!(4));
        assert_eq!(payload["data"]["payload"]["last_reply_seq"], json!(11));
        assert_eq!(
            payload["data"]["payload"]["last_reply_at"],
            json!(1_700_000_000_123_i64)
        );
        // #4877 — the two summary keys, spelled and ordered as the history page's rollup.
        assert_eq!(
            payload["data"]["payload"]["participant_ids"],
            json!([newest.to_string(), older.to_string()]),
            "newest replier first, lowercase like every member id on the wire"
        );
        assert_eq!(payload["data"]["payload"]["participant_count"], json!(5));
        assert_eq!(
            payload["data"]["payload"]["root_id"],
            json!(root.to_string().to_uppercase()),
            "Swift writes `rootID.uuidString`, which is uppercase"
        );
        // The reply's own message.new already claimed this seq as the channel
        // version; re-claiming it would make Centrifugo drop the publish.
        assert!(
            payload.get("version").is_none(),
            "thread.updated must carry no version: {payload}"
        );
        assert_eq!(
            payload["idempotency_key"],
            json!(format!(
                "{}:thread.updated:{}:11",
                cent_channel(ws, ch),
                root.to_string().to_uppercase()
            ))
        );
    }

    #[test]
    fn broadcast_payload_carries_nonempty_props() {
        let payload = build_broadcast_payload(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            1,
            MessageType::System,
            None,
            Uuid::from_u128(4),
            9,
            0,
            None,
            None,
            &json!({"mention_member_ids": ["x"]}),
            &[],
        );
        let inner = &payload["data"]["payload"];
        assert_eq!(inner["body"], Value::Null);
        assert_eq!(inner["props"]["mention_member_ids"], json!(["x"]));
        assert!(
            inner.get("attachments").is_none(),
            "an empty array is omitted, not sent: {inner}"
        );
    }

    /// ADR-0151 — the realtime frame carries the same four keys the REST
    /// projection does. A client draws its file card straight off this frame, so
    /// a rename here is a blank card in every connected client.
    #[test]
    fn broadcast_payload_carries_attachments_with_the_wire_keys() {
        let attachment = MessageAttachment {
            id: "11111111-1111-1111-1111-111111111111".into(),
            name: "보고서.pdf".into(),
            mime: "application/pdf".into(),
            size_bytes: 2048,
            media: None,
        };
        let payload = build_broadcast_payload(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            4,
            MessageType::Text,
            Some("자료 붙였습니다"),
            Uuid::from_u128(5),
            9,
            0,
            None,
            None,
            &json!({}),
            std::slice::from_ref(&attachment),
        );
        let attachments = &payload["data"]["payload"]["attachments"];
        assert_eq!(attachments[0]["id"], json!(attachment.id));
        assert_eq!(attachments[0]["name"], json!("보고서.pdf"));
        assert_eq!(attachments[0]["mime"], json!("application/pdf"));
        assert_eq!(attachments[0]["sizeBytes"], json!(2048));
        assert!(
            attachments[0].get("size_bytes").is_none(),
            "the realtime key is camelCase like the REST one: {attachments}"
        );
        // The archive identifier and the lifecycle status are server-side facts.
        assert!(attachments[0].get("driveFileId").is_none());
        assert!(attachments[0].get("status").is_none());
    }

    /// The two page statements resolve attachments in the SAME query as the
    /// page — the N+1 answer, asserted against the SQL rather than trusted.
    #[test]
    fn one_page_is_one_statement_however_many_attachments_it_holds() {
        for sql in [
            channel_page_sql(HistoryCursor::Newest),
            channel_page_sql(HistoryCursor::Before(10)),
            thread_replies_sql(),
        ] {
            assert!(sql.contains("attachments_json"), "{sql}");
            assert!(sql.contains("a.status = 'complete'"), "{sql}");
            assert_eq!(
                sql.matches("LEFT JOIN LATERAL").count(),
                1,
                "the attachment aggregate is the page's own join, not a second \
                 query: {sql}"
            );
        }
    }

    /// #1173 — the opening marker is the **same object** the in-process producer
    /// writes, merged into whatever props the send already carried.
    ///
    /// Both halves matter. If it were a different object, a message opened over
    /// REST would be invisible to `open_stream_message_for_run_in_tx` and to
    /// every client that reads `momo.stream`; if it replaced the props instead of
    /// joining them, an adapter would lose the `run_id` that is the only way a
    /// reader can ask whether the run behind a half-written answer is still
    /// going (#1166).
    #[test]
    fn the_opening_marker_joins_the_props_a_send_already_carried() {
        let run = Uuid::from_u128(0x51ea3);
        let mut input = NewMessage::text(Uuid::from_u128(1), Uuid::from_u128(2), "답이 자");
        input.props = json!({ "run_id": run.to_string(), "source": "prime" });

        let opened = opening_stream_input(input);
        assert_eq!(
            opened.props[STREAM_PROPS_KEY],
            crate::interaction::opening_stream_props(),
            "REST and in-process must open the same shape"
        );
        assert_eq!(opened.props["source"], json!("prime"));
        assert_eq!(
            crate::interaction::open_stream_run_id(&opened.props),
            Some(run),
            "an adapter that names its run stays findable behind a half answer"
        );
    }

    /// The marker is the server's word, not the caller's: a props key that
    /// arrives spelled `momo.stream` is overwritten, never merged into.
    ///
    /// The route already strips the key from client props, which is where the
    /// rule is enforced for the wire. This asserts the second half — that no
    /// other caller of this crate can smuggle a revision in through `props` and
    /// have it survive into the row the staleness guard reads back.
    #[test]
    fn a_supplied_stream_key_does_not_survive_the_opening_marker() {
        let mut input = NewMessage::text(Uuid::from_u128(1), Uuid::from_u128(2), "답");
        input.props = json!({ STREAM_PROPS_KEY: { "rev": 9999, "streaming": false } });

        let opened = opening_stream_input(input);
        assert_eq!(
            opened.props[STREAM_PROPS_KEY]["rev"],
            json!(crate::interaction::OPENING_STREAM_REV)
        );
        assert_eq!(opened.props[STREAM_PROPS_KEY]["streaming"], json!(true));
    }

    #[test]
    fn guest_redaction_strips_owner_name_from_non_owner_notices_and_quotes() {
        let owner_name = "비공개주인별명";
        let now = DateTime::from_timestamp_millis(1_700_000_000_000).expect("ts");
        let notice_props = json!({
            "source": SUBSCRIPTION_NOTICE_SOURCE,
            "subscription_notice": "non_owner",
            "notice_for_member_id": Uuid::from_u128(9).to_string(),
        });
        let connector_props = json!({
            "source": SUBSCRIPTION_NOTICE_SOURCE,
            "subscription_notice": "connector_non_owner",
            "notice_for_member_id": Uuid::from_u128(9).to_string(),
        });
        let other_notice_props = json!({
            "source": SUBSCRIPTION_NOTICE_SOURCE,
            "subscription_notice": "disabled",
        });

        assert_eq!(
            guest_redacted_subscription_notice_body(&notice_props),
            Some(GUEST_NON_OWNER_NOTICE_BODY)
        );
        assert_eq!(
            guest_redacted_subscription_notice_body(&connector_props),
            Some(GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY)
        );
        assert_eq!(
            guest_redacted_subscription_notice_body(&other_notice_props),
            None
        );
        assert!(!GUEST_NON_OWNER_NOTICE_BODY.contains(owner_name));
        assert!(!GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY.contains(owner_name));

        let mut pages = vec![
            PagedMessage {
                message: StoredMessage {
                    id: Uuid::from_u128(1),
                    workspace_id: Uuid::from_u128(2),
                    channel_id: Uuid::from_u128(3),
                    seq: 1,
                    hlc_ts: 0,
                    hlc_count: 0,
                    author_member_id: Uuid::from_u128(4),
                    message_type: MessageType::Text,
                    state: "sent".into(),
                    body: Some(format!(
                        "{owner_name}의 개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요."
                    )),
                    props: notice_props,
                    root_id: None,
                    reply_to_id: None,
                    created_at: now,
                    edited_at: None,
                    deleted_at: None,
                    sent_via: None,
                    also_in_channel: false,
                },
                thread: None,
                reply_to: Some(QuotedMessage {
                    id: Uuid::from_u128(5),
                    seq: 0,
                    author_member_id: Uuid::from_u128(4),
                    message_type: MessageType::Text,
                    body: Some(format!(
                        "{owner_name}의 개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요."
                    )),
                    state: "sent".into(),
                    edited_at: None,
                    deleted_at: None,
                    quotes_another: false,
                    props_kind: None,
                    subscription_notice_kind: Some("non_owner".into()),
                }),
                attachments: Vec::new(),
            },
            PagedMessage {
                message: StoredMessage {
                    id: Uuid::from_u128(6),
                    workspace_id: Uuid::from_u128(2),
                    channel_id: Uuid::from_u128(3),
                    seq: 2,
                    hlc_ts: 0,
                    hlc_count: 0,
                    author_member_id: Uuid::from_u128(7),
                    message_type: MessageType::Text,
                    state: "sent".into(),
                    body: Some("일반 대화는 그대로".into()),
                    props: json!({}),
                    root_id: None,
                    reply_to_id: None,
                    created_at: now,
                    edited_at: None,
                    deleted_at: None,
                    sent_via: None,
                    also_in_channel: false,
                },
                thread: None,
                reply_to: None,
                attachments: Vec::new(),
            },
        ];

        redact_paged_messages_for_guest(&mut pages);

        let redacted_body = pages[0].message.body.as_deref().unwrap();
        assert_eq!(redacted_body, GUEST_NON_OWNER_NOTICE_BODY);
        assert!(!redacted_body.contains(owner_name));

        let redacted_quote = pages[0].reply_to.as_ref().unwrap().body.as_deref().unwrap();
        assert_eq!(redacted_quote, GUEST_NON_OWNER_NOTICE_BODY);
        assert!(!redacted_quote.contains(owner_name));

        assert_eq!(
            pages[1].message.body.as_deref(),
            Some("일반 대화는 그대로"),
            "ordinary messages stay untouched"
        );
    }

    #[test]
    fn signal_thread_page_sql_filters_thread_before_limit_for_every_cursor() {
        for (cursor, expected_cursor_clause, expected_order) in [
            (HistoryCursor::Newest, None, "ORDER BY m.seq DESC"),
            (
                HistoryCursor::Before(10),
                Some("AND m.seq < $4"),
                "ORDER BY m.seq DESC",
            ),
            (
                HistoryCursor::After(10),
                Some("AND m.seq > $4"),
                "ORDER BY m.seq ASC",
            ),
        ] {
            let sql = channel_page_for_thread_sql(cursor);
            let thread_pos = sql
                .find("AND (m.id = $3 OR m.root_id = $3)")
                .expect("thread predicate in WHERE");
            let limit_pos = sql.find("LIMIT $2").expect("LIMIT clause");
            assert!(
                thread_pos < limit_pos,
                "thread filter must precede LIMIT: {sql}"
            );
            assert!(sql.contains(expected_order), "{sql}");
            if let Some(clause) = expected_cursor_clause {
                assert!(sql.contains(clause), "{sql}");
            }
        }
    }
}
